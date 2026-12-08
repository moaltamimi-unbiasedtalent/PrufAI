"""O03 synthetic-only older-backup recovery; never a production restore command."""

import argparse
import hashlib
import json
import os
import re
import secrets
import stat
import subprocess
import sys
from contextlib import ExitStack, redirect_stderr, redirect_stdout
from dataclasses import dataclass
from pathlib import Path
from threading import Lock
from urllib.parse import urlsplit

import auth_rotation as safe

ROOT = safe.ROOT
NAME = "auth-restore-readiness"
ROLES = ("auth_restore_source", "auth_restore_one", "auth_restore_two")
REASON = "synthetic_restore_invalidation"
CHECKS = (
    "ownership",
    "migration",
    "real_services",
    "initial_authentication",
    "encrypted_pre_revocation_backup",
    "backup_negative_controls",
    "source_scoped_revocation",
    "restored_active_sessions",
    "quarantined_authentication_risk",
    "startup_refused",
    "committed_invalidation",
    "independent_verification",
    "same_key_session_denial",
    "unrelated_session_continuity",
    "fresh_authentication",
    "stale_receipt_refused",
    "second_target_recovery",
    "cleanup",
)
BOUNDARIES = {
    "formal_findings": "OPEN",
    "p1_acceptance": "OPEN",
    "h10": "OPEN",
    "review_exceptions": "OPEN",
    "e03a": "BLOCKED",
    "historical_causes": "UNRESOLVED",
    "o02_production_verification": "OPEN",
    "o03_operational_verification": "OPEN",
    "production_readiness": "NO",
    "pilot_launch": "NOT_AUTHORIZED",
}
require = safe.require


def report():
    return {
        "schema": "prufai-auth-restore-rehearsal-v1",
        "profile": "SYNTHETIC_TEST",
        "status": "FAIL",
        "phase": "preflight",
        "checks": dict.fromkeys(CHECKS, "NOT_RUN"),
        "boundaries": dict(BOUNDARIES),
    }


def phase(evidence, name):
    require(name in CHECKS)
    evidence["phase"] = name


def passed(evidence, name):
    require(evidence["phase"] == name)
    evidence["checks"][name] = "PASS"


def save(out, evidence):
    required = {"schema", "profile", "status", "phase", "checks", "boundaries"}
    optional = {"source_sha", "source_tree", "workflow_run", "workflow_attempt", "migration_head"}
    require(required <= evidence.keys() <= required | optional)
    require(evidence["schema"] == report()["schema"] and evidence["profile"] == "SYNTHETIC_TEST")
    require(evidence["status"] in {"PASS", "FAIL"})
    require(evidence["phase"] in (*CHECKS, "preflight", "complete"))
    require(evidence["checks"].keys() == dict.fromkeys(CHECKS).keys())
    require(all(v in {"PASS", "NOT_RUN"} for v in evidence["checks"].values()))
    require(evidence["boundaries"] == BOUNDARIES)
    if evidence["status"] == "PASS":
        require(evidence["phase"] == "complete" and optional <= evidence.keys())
        require(all(v == "PASS" for v in evidence["checks"].values()))
    for key in ("source_sha", "source_tree"):
        if key in evidence:
            require(re.fullmatch(r"[0-9a-f]{40}", evidence[key]) is not None)
    for key in ("workflow_run", "workflow_attempt"):
        if key in evidence:
            require(re.fullmatch(r"[0-9]{1,20}|LOCAL", evidence[key]) is not None)
    if "migration_head" in evidence:
        require(re.fullmatch(r"[0-9]{4}_[a-z_]{1,60}", evidence["migration_head"]) is not None)
    data = (json.dumps(evidence, sort_keys=True, indent=2) + "\n").encode()
    receipt = f"{hashlib.sha256(data).hexdigest()}  {NAME}.json\n".encode()
    for suffix, value in ((".json", data), (".sha256", receipt)):
        fd = os.open(
            out / (NAME + suffix), os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600
        )
        with os.fdopen(fd, "wb") as stream:
            stream.write(value)


def output_directory(path):
    out = Path(os.path.abspath(path))
    for component in (out, *out.parents):
        require(not component.is_symlink())
    info = out.stat()
    require(stat.S_ISDIR(info.st_mode) and info.st_uid == os.getuid())
    require(not info.st_mode & 0o022)
    require(out != ROOT and ROOT not in out.parents and out not in ROOT.parents)
    for suffix in (".json", ".sha256"):
        require(not os.path.lexists(out / (NAME + suffix)))
    return out


def guard_database(rig, database, role):
    require(role in ROLES and database.rig is rig)
    require(database.name == f"o1b2_{role}_{rig.mark.removeprefix('o1b2-')}")
    obj = safe.owned_container(rig, database.container, database.volume, "5432/tcp")
    url = urlsplit(database.url)
    require(url.hostname == "127.0.0.1" and url.path == "/" + database.name)
    require(str(url.port) in {x["HostPort"] for x in obj["NetworkSettings"]["Ports"]["5432/tcp"]})
    require(database.sql("select current_database()").decode().strip() == database.name)


@dataclass(repr=False)
class Fixture:
    target: object
    unrelated: object
    sessions: dict
    audit: dict
    users: dict


def fingerprint(row):
    return hashlib.sha256(json.dumps(row, sort_keys=True, default=str).encode()).hexdigest()


def snapshot(database):
    from app.models import AuditEvent, AuthSession, OrganisationMembership, User
    from recovery import engine_for
    from sqlalchemy import func, select, text
    from sqlalchemy.orm import Session

    roles = [
        role
        for role in ROLES
        if database.name == f"o1b2_{role}_{database.rig.mark.removeprefix('o1b2-')}"
    ]
    require(len(roles) == 1)
    guard_database(database.rig, database, roles[0])
    engine = engine_for(database)
    try:
        with Session(engine) as db:
            db.execute(text("SET TRANSACTION READ ONLY"))
            db.execute(text("SET LOCAL statement_timeout = '1500ms'"))
            user_rows: list[User] = list(db.scalars(select(User)))
            session_rows: list[AuthSession] = list(db.scalars(select(AuthSession)))
            audit_rows: list[AuditEvent] = list(db.scalars(select(AuditEvent)))
            users = {u.id: (u.email, u.status.value) for u in user_rows}
            rows = {
                s.id: (
                    s.user_id,
                    s.status.value,
                    s.refresh_token_hash,
                    s.refresh_generation,
                    s.revoked_at,
                    s.revocation_reason,
                )
                for s in session_rows
            }
            audits = {
                a.id: fingerprint(
                    {
                        c.name: getattr(a, c.key)
                        for c in AuditEvent.__table__.columns
                        if c.name != "metadata"
                    }
                    | {"metadata": a.metadata_json}
                )
                for a in audit_rows
            }
            revoked = [
                (a.actor_id, a.entity_id, (a.metadata_json or {}).get("reason"))
                for a in audit_rows
                if a.event_type == "auth.session.revoked"
            ]
            memberships = db.scalar(select(func.count()).select_from(OrganisationMembership))
            return {
                "users": users,
                "sessions": rows,
                "audit": audits,
                "revoked": revoked,
                "memberships": memberships,
            }
    finally:
        engine.dispose()


def validate_inventory(state, fixture):
    require(fixture.target != fixture.unrelated)
    require(set(fixture.users) == {fixture.target, fixture.unrelated})
    require(state["users"] == fixture.users and len(fixture.users) == 2)
    require(state["memberships"] == 0)
    require(state["sessions"].keys() == fixture.sessions.keys() and len(fixture.sessions) == 3)
    for sid, row in state["sessions"].items():
        original = fixture.sessions[sid]
        require(row[0] == original[0] and row[2:4] == original[2:4])
    require(all(state["audit"].get(k) == v for k, v in fixture.audit.items()))


def verify_state(rig, database, role, fixture, head, *, recovered):
    guard_database(rig, database, role)
    require(database.sql("select version_num from alembic_version").decode().split() == [head])
    state = snapshot(database)
    validate_inventory(state, fixture)
    target = {sid: row for sid, row in state["sessions"].items() if row[0] == fixture.target}
    unrelated = [row for row in state["sessions"].values() if row[0] == fixture.unrelated]
    require(len(target) == 2 and len(unrelated) == 1 and unrelated[0][1] == "ACTIVE")
    if recovered:
        require(
            all(
                row[1] == "REVOKED" and row[4] is not None and row[5] == REASON
                for row in target.values()
            )
        )
        require(set(state["revoked"]) == {(fixture.target, str(sid), REASON) for sid in target})
        require(len(state["revoked"]) == 2 and len(state["audit"]) == len(fixture.audit) + 2)
    else:
        require(
            all(row[1] == "ACTIVE" and row[4] is None and row[5] is None for row in target.values())
        )
        require(state["audit"] == fixture.audit)
    return state


class Barrier:
    """Private harness gate; receipts and cached PASS values never authorize startup."""

    def __init__(self, verify, invalidate):
        self.verify = verify
        self.invalidate = invalidate
        self.lock = Lock()

    def recover(self):
        with self.lock:
            self.invalidate()
            self.verify()  # A separate connection must observe committed state.

    def start(self, launch, *, previous_receipt=None):
        with self.lock:
            self.verify()  # Always re-read this target; previous_receipt is intentionally unused.
            return launch()


def invalidate(rig, database, role, fixture, key, *, reason):
    from app.auth.service import AuthenticationService
    from app.config import Settings
    from recovery import engine_for
    from sqlalchemy.orm import Session

    guard_database(rig, database, role)
    validate_inventory(snapshot(database), fixture)
    engine = engine_for(database)
    try:
        with Session(engine) as db:
            auth = AuthenticationService(
                Settings(_env_file=None, environment="test", auth_jwt_secret=key)
            )
            count = auth.revoke_all(db, fixture.target, reason=reason)
            require(count in {0, 2})
            require(auth.revoke_all(db, fixture.target, reason=reason) == 0)
            return count
    finally:
        engine.dispose()


def refused(action):
    try:
        action()
    except (ValueError, AssertionError):
        return
    raise ValueError("required refusal was not observed")


def observe():
    """Private pipe-only child; never starts an API or commits authentication state."""
    from app.auth.security import hash_token
    from app.auth.service import AuthenticationService
    from app.config import Settings
    from check import Database, Rig
    from recovery import engine_for
    from sqlalchemy import text
    from sqlalchemy.orm import Session

    raw = sys.stdin.buffer.read(65537)
    require(len(raw) <= 65536)
    payload = json.loads(raw)
    require(
        set(payload)
        == {
            "mark",
            "role",
            "database",
            "url",
            "container",
            "volume",
            "key",
            "target",
            "credentials",
        }
    )
    require(re.fullmatch(r"o1b2-[0-9a-f]{12}", payload["mark"]) is not None)
    require(payload["role"] in ROLES[1:] and len(payload["credentials"]) == 2)
    from uuid import UUID

    with ExitStack() as stack:
        rig = Rig(stack, "unused-read-only-observer")
        rig.mark = payload["mark"]
        database = Database.__new__(Database)
        database.rig, database.name, database.url = rig, payload["database"], payload["url"]
        database.container, database.volume = payload["container"], payload["volume"]
        database.username = "synthetic_operator"
        guard_database(rig, database, payload["role"])
        engine = engine_for(database)
        try:
            auth = AuthenticationService(
                Settings(_env_file=None, environment="test", auth_jwt_secret=payload["key"])
            )
            for token, refresh_value in payload["credentials"]:
                claims = auth.tokens.decode_access_token(token)
                with Session(engine) as db:
                    db.execute(text("SET TRANSACTION READ ONLY"))
                    db.execute(text("SET LOCAL statement_timeout = '1500ms'"))
                    with db.no_autoflush:
                        session = auth.validate_session(db, claims.session_id)
                        require(session.user_id == UUID(payload["target"]))
                        require(session.refresh_token_hash == hash_token(refresh_value))
                    db.rollback()
        finally:
            engine.dispose()


def exercise(args, out, evidence):
    local = safe.preflight(args)
    import httpx
    from alembic.config import Config
    from alembic.script import ScriptDirectory
    from app.auth.service import AuthenticationService
    from app.config import Settings
    from app.operations.readiness import CANARY_BYTES, CANARY_KEY, measure_storage
    from app.services.identity import IdentityService
    from check import Database, Rig, Storage, provenance, run
    from encrypted_backup import BackupRejected, seal, verify
    from operations import end, launch_api, launch_redis, port, settings
    from recovery import engine_for
    from sqlalchemy.orm import Session

    if local:
        image = json.loads(run("docker", "image", "inspect", args.local_image))[0]["Id"]
        decoder = json.loads(run("docker", "image", "inspect", args.local_decoder))[0]["Id"]
    else:
        image = json.loads((out / "minio-source.identity.json").read_text())["image_id"]
        decoder = json.loads((out / "decoder.identity.json").read_text())["image_id"]
    require(all(re.fullmatch(r"sha256:[0-9a-f]{64}", x) for x in (image, decoder)))
    evidence.update(
        source_sha=run("git", "rev-parse", "HEAD").decode().strip(),
        source_tree=run("git", "rev-parse", "HEAD^{tree}").decode().strip(),
        workflow_run=os.getenv("GITHUB_RUN_ID", "LOCAL"),
        workflow_attempt=os.getenv("GITHUB_RUN_ATTEMPT", "LOCAL"),
    )
    with ExitStack() as stack:
        rig = Rig(stack, image)
        phase(evidence, "ownership")
        source = Database(rig, ROLES[0], published_port=port())
        storage = Storage(rig, "auth-restore")
        redis_name, redis_url, redis_ready = launch_redis(rig)

        def ownership(database, role):
            guard_database(rig, database, role)
            safe.owned_container(rig, storage.container, storage.volume, "9000/tcp")
            rig.owned("network", storage.network)
            safe.owned_container(rig, redis_name, rig.mark + "-ops-redis-state", "6379/tcp")

        ownership(source, ROLES[0])
        provenance(rig, storage, out, local)
        passed(evidence, "ownership")
        phase(evidence, "migration")
        head = source.migrate()
        config = Config(str(ROOT / "services/api/alembic.ini"))
        config.set_main_option("script_location", str(ROOT / "services/api/alembic"))
        require(ScriptDirectory.from_config(config).get_heads() == [head])
        evidence["migration_head"] = head
        passed(evidence, "migration")
        key, encryption_key = secrets.token_hex(64), secrets.token_bytes(32)
        password = "Synthetic!" + secrets.token_hex(20)
        emails = ("restore-target@example.invalid", "restore-unrelated@example.invalid")
        auth = AuthenticationService(
            Settings(_env_file=None, environment="test", auth_jwt_secret=key)
        )
        engine = engine_for(source)
        try:
            with Session(engine) as db:
                users = [IdentityService.create_user(db, email=email) for email in emails]
                for user in users:
                    auth.set_password(db, user, password)
                db.commit()
                target_id, unrelated_id = (u.id for u in users)
        finally:
            engine.dispose()
        storage.operator().put_object(Bucket=storage.bucket, Key=CANARY_KEY, Body=CANARY_BYTES)

        def start(database, role):
            ownership(database, role)
            return launch_api(rig, settings(database, storage, redis_url, decoder, key))

        def request(client, method, path, status=200, **kwargs):
            response = client.request(method, "/api/v1/auth/" + path, **kwargs)
            require(response.status_code == status)
            return response

        def login(client, email=emails[0]):
            return request(
                client, "POST", "login", json={"email": email, "password": password}
            ).json()["access_token"]

        def access(client, token, status=200):
            claims = auth.tokens.decode_access_token(
                token
            )  # Denial must not be caused by expiry/key drift.
            response = request(
                client, "GET", "me", status, headers={"Authorization": "Bearer " + token}
            )
            if status == 200:
                profile = response.json()
                require(profile["id"] == str(claims.user_id) and profile["memberships"] == [])
                require(
                    profile["platform_permissions"] == [] and profile["platform_scope"] is False
                )

        def refresh(client, status=200):
            response = request(
                client,
                "POST",
                "refresh",
                status,
                headers={"X-PrufAI-CSRF": client.cookies["prufai_csrf"]},
                json={},
            )
            return response.json()["access_token"] if status == 200 else None

        def client(url):
            return stack.enter_context(
                httpx.Client(base_url=url, timeout=10, trust_env=False, follow_redirects=False)
            )

        process, url = start(source, ROLES[0])
        first, second, unrelated = (client(url) for _ in range(3))
        phase(evidence, "real_services")
        require(redis_ready() and first.get("/ready").status_code == 200)
        env = settings(source, storage, redis_url, decoder, key)
        capability = measure_storage(
            Settings(
                _env_file=None,
                **{
                    k.lower(): v
                    for k, v in env.items()
                    if k not in {"PATH", "HOME", "DOCKER_HOST", "PYTHONPATH"}
                },
            )
        )
        require(
            capability.health == "HEALTHY"
            and capability.canary == "VERIFIED"
            and capability.guard_health_challenge == "PASSED"
        )
        passed(evidence, "real_services")
        phase(evidence, "initial_authentication")
        token_one = login(first)
        access(first, token_one)
        token_one = refresh(first)
        access(first, token_one)
        token_two = login(second)
        unrelated_token = login(unrelated, emails[1])
        access(unrelated, unrelated_token)
        credentials = [
            (token_one, first.cookies["prufai_refresh"]),
            (token_two, second.cookies["prufai_refresh"]),
        ]
        end(process)
        state = snapshot(source)
        fixture = Fixture(
            target_id, unrelated_id, state["sessions"], state["audit"], state["users"]
        )
        verify_state(rig, source, ROLES[0], fixture, head, recovered=False)
        passed(evidence, "initial_authentication")
        phase(evidence, "encrypted_pre_revocation_backup")
        ownership(source, ROLES[0])
        dump = source.dump()
        envelope = seal(dump, {}, head, encryption_key)
        verified = verify(envelope, encryption_key, head)
        require(verified.dump == dump and verified.objects == {})
        del dump, verified
        passed(evidence, "encrypted_pre_revocation_backup")
        phase(evidence, "backup_negative_controls")
        for data, secret, migration in (
            (envelope, secrets.token_bytes(32), head),
            (envelope[:-1] + bytes([envelope[-1] ^ 1]), encryption_key, head),
            (envelope, encryption_key, "wrong_head"),
        ):
            try:
                verify(data, secret, migration)
            except BackupRejected:
                continue
            raise ValueError("backup refusal missing")
        passed(evidence, "backup_negative_controls")
        phase(evidence, "source_scoped_revocation")
        ownership(source, ROLES[0])
        require(
            invalidate(rig, source, ROLES[0], fixture, key, reason="synthetic_source_revocation")
            == 2
        )
        process, new_url = start(source, ROLES[0])
        # Reuse original cookie jars on the new loopback listener without serializing them.
        for current, token in ((first, token_one), (second, token_two)):
            current.base_url = new_url
            access(current, token, 401)
            refresh(current, 401)
        unrelated.base_url = new_url
        access(unrelated, unrelated_token)
        end(process)
        passed(evidence, "source_scoped_revocation")
        previous = None
        for index, role in enumerate(ROLES[1:]):
            destination = Database(rig, role, published_port=port())
            ownership(destination, role)
            backup = verify(envelope, encryption_key, head)
            destination.restore(backup.dump)
            del backup
            if index == 0:
                phase(evidence, "restored_active_sessions")
            verify_state(rig, destination, role, fixture, head, recovered=False)
            if index == 0:
                passed(evidence, "restored_active_sessions")
                phase(evidence, "quarantined_authentication_risk")
                before = snapshot(destination)
                observer_payload = {
                    "mark": rig.mark,
                    "role": role,
                    "database": destination.name,
                    "url": destination.url,
                    "container": destination.container,
                    "volume": destination.volume,
                    "key": key,
                    "target": str(fixture.target),
                    "credentials": credentials,
                }
                observer_env = settings(destination, storage, redis_url, decoder, key)
                observer_env["PYTHONPATH"] = (
                    str(ROOT / "scripts/storage-readiness")
                    + os.pathsep
                    + str(ROOT / "services/api")
                )
                subprocess.run(
                    [sys.executable, "-c", "from auth_restore import observe; observe()"],
                    input=json.dumps(observer_payload).encode(),
                    env=observer_env,
                    cwd=ROOT,
                    stdout=subprocess.DEVNULL,
                    stderr=subprocess.DEVNULL,
                    timeout=30,
                    check=True,
                )
                del observer_payload, observer_env
                require(snapshot(destination) == before)
                passed(evidence, "quarantined_authentication_risk")
            else:
                phase(evidence, "stale_receipt_refused")

            def verified_current(destination=destination, role=role):
                ownership(destination, role)
                return verify_state(rig, destination, role, fixture, head, recovered=True)

            def revoke_current(destination=destination, role=role):
                ownership(destination, role)
                validate_inventory(snapshot(destination), fixture)
                return invalidate(rig, destination, role, fixture, key, reason=REASON)

            barrier = Barrier(verified_current, revoke_current)
            launches: list[bool] = []
            if index == 0:
                phase(evidence, "startup_refused")
            refused(
                lambda barrier=barrier, previous=previous, launches=launches: barrier.start(
                    lambda launches=launches: launches.append(True), previous_receipt=previous
                )
            )
            require(launches == [])
            if index == 0:
                passed(evidence, "startup_refused")
                phase(evidence, "committed_invalidation")
            barrier.recover()
            barrier.recover()
            if index == 0:
                passed(evidence, "committed_invalidation")
                phase(evidence, "independent_verification")
                verified_current()
                passed(evidence, "independent_verification")
            else:
                passed(evidence, "stale_receipt_refused")
                phase(evidence, "second_target_recovery")
            process, restored_url = barrier.start(
                lambda destination=destination, role=role: start(destination, role),
                previous_receipt=previous,
            )
            a, b, control = (client(restored_url) for _ in range(3))
            for current, original in ((a, first), (b, second), (control, unrelated)):
                current.cookies.update(original.cookies)
            if index == 0:
                phase(evidence, "same_key_session_denial")
            for current, token in ((a, token_one), (b, token_two)):
                access(current, token, 401)
                refresh(current, 401)
            if index == 0:
                passed(evidence, "same_key_session_denial")
                phase(evidence, "unrelated_session_continuity")
            access(control, unrelated_token)
            access(control, refresh(control))
            if index == 0:
                passed(evidence, "unrelated_session_continuity")
                phase(evidence, "fresh_authentication")
            fresh = client(restored_url)
            latest = login(fresh)
            access(fresh, latest)
            latest = refresh(fresh)
            access(fresh, latest)
            request(
                fresh,
                "POST",
                "logout",
                204,
                headers={
                    "Authorization": "Bearer " + latest,
                    "X-PrufAI-CSRF": fresh.cookies["prufai_csrf"],
                },
            )
            access(fresh, latest, 401)
            end(process)
            if index == 0:
                passed(evidence, "fresh_authentication")
                previous = {
                    "status": "PASS",
                    "target": destination.name,
                    "migration": head,
                    "invalidated_sessions": 2,
                }
            else:
                passed(evidence, "second_target_recovery")
        del envelope, encryption_key, credentials
        phase(evidence, "cleanup")
    passed(evidence, "cleanup")


def main(argv=None, *, perform=exercise):
    os.umask(0o077)
    evidence, out, success = report(), None, False
    with redirect_stdout(safe.Discard()), redirect_stderr(safe.Discard()):
        try:
            require(__debug__)
            parser = argparse.ArgumentParser()
            parser.add_argument("evidence", type=Path)
            parser.add_argument("--profile", required=True, choices=("SYNTHETIC_TEST",))
            parser.add_argument("--local-image")
            parser.add_argument("--local-decoder")
            args = parser.parse_args(argv)
            out = output_directory(args.evidence)
            perform(args, out, evidence)
            require(all(v == "PASS" for v in evidence["checks"].values()))
            evidence.update(status="PASS", phase="complete")
            save(out, evidence)
            success = True
        except BaseException:
            evidence["status"] = "FAIL"
            if out is not None:
                try:
                    save(out, evidence)
                except BaseException:
                    pass
    print("AUTH_RESTORE_REHEARSAL = " + ("PASS" if success else "FAIL"))
    return 0 if success else 1


if __name__ == "__main__":
    sys.exit(main())
