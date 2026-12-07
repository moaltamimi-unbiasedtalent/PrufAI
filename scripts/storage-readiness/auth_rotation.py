"""Synthetic, owned-resource JWT cutover proof; never an operational rotation tool."""

import argparse
import hashlib
import json
import os
import re
import secrets
import stat
import sys
from contextlib import ExitStack, redirect_stderr, redirect_stdout
from pathlib import Path
from urllib.parse import urlsplit

ROOT = Path(__file__).resolve().parents[2]
NAME = "auth-rotation-readiness"
CHECKS = (
    "ownership",
    "migration",
    "real_services",
    "key_a_login_access_refresh",
    "key_b_rejects_key_a_access",
    "persisted_refresh_positive_control",
    "fixture_revocation",
    "revoked_access_and_refresh_denied",
    "unrelated_session_survives",
    "fresh_key_b_login",
    "rollback_revoked_sessions_denied",
    "fresh_key_a_login_logout",
    "cleanup",
)
BOUNDARIES = {
    "formal_findings": "OPEN",
    "p1_acceptance": "OPEN",
    "h10": "OPEN",
    "e03a": "BLOCKED",
    "historical_causes": "UNRESOLVED",
    "production_readiness": "NO",
    "pilot_launch": "NOT_AUTHORIZED",
    "pre_revocation_backup_restore": "NOT_RUN",
}


class Discard:
    def write(self, value):
        return len(value)

    def flush(self):
        pass


def require(condition):
    if not condition:
        raise ValueError("rehearsal condition failed")


def report():
    return {
        "schema": "prufai-auth-rotation-rehearsal-v1",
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


def output_directory(path):
    # Never overwrite existing evidence or follow a supplied symlink, including ancestors.
    absolute = Path(os.path.abspath(path))
    for component in (absolute, *absolute.parents):
        require(not component.is_symlink())
    info = absolute.stat()
    require(stat.S_ISDIR(info.st_mode) and info.st_uid == os.getuid())
    require(not info.st_mode & 0o022)
    require(absolute != ROOT and ROOT not in absolute.parents and absolute not in ROOT.parents)
    for suffix in (".json", ".sha256"):
        require(not os.path.lexists(absolute / (NAME + suffix)))
    return absolute


def save(out, evidence):
    # Only these fixed fields and machine identities can reach the public artifact.
    required = {"schema", "profile", "status", "phase", "checks", "boundaries"}
    optional = {"source_sha", "source_tree", "workflow_run", "workflow_attempt", "migration_head"}
    require(required <= evidence.keys() <= required | optional)
    require(evidence["schema"] == report()["schema"])
    require(evidence["profile"] == "SYNTHETIC_TEST" and evidence["status"] in {"PASS", "FAIL"})
    require(evidence["phase"] in (*CHECKS, "preflight", "complete"))
    require(evidence["boundaries"] == BOUNDARIES)
    require(evidence["checks"].keys() == dict.fromkeys(CHECKS).keys())
    require(all(value in {"PASS", "NOT_RUN"} for value in evidence["checks"].values()))
    if evidence["status"] == "PASS":
        require(evidence["phase"] == "complete")
        require(all(value == "PASS" for value in evidence["checks"].values()))
        require(optional <= evidence.keys())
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


def owned_container(rig, name, volume, port):
    require(name.startswith(rig.mark + "-") and volume.startswith(rig.mark + "-"))
    obj = rig.owned("container", name)
    rig.owned("volume", volume)
    require(len(obj["Mounts"]) == 1)
    require(obj["Mounts"][0]["Type"] == "volume" and obj["Mounts"][0]["Name"] == volume)
    bindings = obj["NetworkSettings"]["Ports"][port]
    require(bool(bindings) and all(row["HostIp"] in {"127.0.0.1", "::1"} for row in bindings))
    return obj


def guard_database(rig, database):
    require(database.rig is rig)
    require(database.name == "o1b2_auth_rotation_" + rig.mark.removeprefix("o1b2-"))
    obj = owned_container(rig, database.container, database.volume, "5432/tcp")
    url = urlsplit(database.url)
    require(url.hostname == "127.0.0.1" and url.path == "/" + database.name)
    require(
        str(url.port) in {row["HostPort"] for row in obj["NetworkSettings"]["Ports"]["5432/tcp"]}
    )
    require(database.sql("select current_database()").decode().strip() == database.name)


def preflight(args):
    require(__debug__ and args.profile == "SYNTHETIC_TEST")
    require(not (ROOT / ".env").exists() and not (ROOT / "services/api/.env").exists())
    local = bool(args.local_image)
    if local:
        require(os.getenv("PRUFAI_DISPOSABLE_OPERATIONS_TEST") == "1" and bool(args.local_decoder))
    else:
        require(os.getenv("GITHUB_ACTIONS") == "true" and not args.local_decoder)
    return local


def exercise(args, out, evidence):
    local = preflight(args)
    # Lazy imports keep the safe diagnostic boundary outside helpers and driver exceptions.
    import httpx
    from alembic.config import Config
    from alembic.script import ScriptDirectory
    from app.auth.security import TokenService
    from app.auth.service import AuthenticationService
    from app.config import Settings
    from app.models import AuditEvent, AuthSession
    from app.models.enums import AuthSessionStatus
    from app.operations.readiness import CANARY_BYTES, CANARY_KEY, measure_storage
    from app.services.identity import IdentityService
    from check import Database, Rig, Storage, provenance, run
    from operations import end, launch_api, launch_redis, port, settings
    from recovery import engine_for
    from sqlalchemy import func, select
    from sqlalchemy.orm import Session

    if local:
        image = json.loads(run("docker", "image", "inspect", args.local_image))[0]["Id"]
        decoder = json.loads(run("docker", "image", "inspect", args.local_decoder))[0]["Id"]
    else:
        image = json.loads((out / "minio-source.identity.json").read_text())["image_id"]
        decoder = json.loads((out / "decoder.identity.json").read_text())["image_id"]
    require(all(re.fullmatch(r"sha256:[0-9a-f]{64}", item) for item in (image, decoder)))
    evidence.update(
        source_sha=run("git", "rev-parse", "HEAD").decode().strip(),
        source_tree=run("git", "rev-parse", "HEAD^{tree}").decode().strip(),
        workflow_run=os.environ.get("GITHUB_RUN_ID", "LOCAL"),
        workflow_attempt=os.environ.get("GITHUB_RUN_ATTEMPT", "LOCAL"),
    )
    with ExitStack() as stack:
        rig = Rig(stack, image)
        phase(evidence, "ownership")
        database = Database(rig, "auth_rotation", published_port=port())
        storage = Storage(rig, "auth-rotation")
        redis_name, redis_url, redis_ready = launch_redis(rig)

        def ownership():
            guard_database(rig, database)
            owned_container(rig, storage.container, storage.volume, "9000/tcp")
            rig.owned("network", storage.network)
            owned_container(rig, redis_name, rig.mark + "-ops-redis-state", "6379/tcp")

        ownership()
        provenance(rig, storage, out, local)
        passed(evidence, "ownership")
        phase(evidence, "migration")
        applied = database.migrate()
        config = Config(str(ROOT / "services/api/alembic.ini"))
        config.set_main_option("script_location", str(ROOT / "services/api/alembic"))
        require(ScriptDirectory.from_config(config).get_heads() == [applied])
        evidence["migration_head"] = applied
        passed(evidence, "migration")
        engine = engine_for(database)
        stack.callback(engine.dispose)
        key_a, key_b = secrets.token_hex(64), secrets.token_hex(64)
        require(key_a != key_b)
        password = "Synthetic!" + secrets.token_hex(20)
        emails = ("rotation-target@example.invalid", "rotation-control@example.invalid")
        with Session(engine) as session:
            service = AuthenticationService(
                Settings(_env_file=None, environment="test", auth_jwt_secret=key_a)
            )
            users = [IdentityService.create_user(session, email=email) for email in emails]
            for user in users:
                service.set_password(session, user, password)
            session.commit()
            target_id, control_id = (user.id for user in users)
        storage.operator().put_object(Bucket=storage.bucket, Key=CANARY_KEY, Body=CANARY_BYTES)
        listener = port()

        def start(key):
            ownership()
            env = settings(database, storage, redis_url, decoder, key)
            return launch_api(rig, env, listener=listener)

        def request(client, method, path, status=200, **kwargs):
            response = client.request(method, "/api/v1/auth/" + path, **kwargs)
            require(response.status_code == status)
            return response

        def login(client, email=emails[0]):
            return request(
                client, "POST", "login", json={"email": email, "password": password}
            ).json()["access_token"]

        def access(client, token, status=200):
            response = request(
                client, "GET", "me", status, headers={"Authorization": "Bearer " + token}
            )
            if status == 200:
                body = response.json()
                require(body["memberships"] == [] and body["platform_permissions"] == [])
                require(body["platform_scope"] is False)
                return body["id"]
            return None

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

        def revoke(expected):
            ownership()
            with Session(engine) as session:
                service = AuthenticationService(
                    Settings(_env_file=None, environment="test", auth_jwt_secret=key_a)
                )
                require(
                    service.revoke_all(session, target_id, reason="synthetic_key_cutover")
                    == expected
                )
                require(service.revoke_all(session, target_id, reason="synthetic_key_cutover") == 0)
                require(
                    session.scalar(
                        select(func.count())
                        .select_from(AuthSession)
                        .where(
                            AuthSession.user_id == target_id,
                            AuthSession.status == AuthSessionStatus.ACTIVE,
                        )
                    )
                    == 0
                )
                require(
                    session.scalar(
                        select(func.count())
                        .select_from(AuthSession)
                        .where(
                            AuthSession.user_id == control_id,
                            AuthSession.status == AuthSessionStatus.ACTIVE,
                        )
                    )
                    == 1
                )
                return session.scalar(
                    select(func.count())
                    .select_from(AuditEvent)
                    .where(
                        AuditEvent.event_type == "auth.session.revoked",
                        AuditEvent.actor_id == target_id,
                    )
                )

        process, url = start(key_a)
        clients = [
            stack.enter_context(
                httpx.Client(base_url=url, timeout=10, trust_env=False, follow_redirects=False)
            )
            for _ in range(4)
        ]
        first, second, control, fresh = clients
        phase(evidence, "real_services")
        require(redis_ready())
        ready = first.get("/ready")
        require(ready.status_code == 200)
        capability = measure_storage(
            Settings(
                _env_file=None,
                **{
                    key.lower(): value
                    for key, value in settings(database, storage, redis_url, decoder, key_a).items()
                    if key not in {"PATH", "HOME", "DOCKER_HOST", "PYTHONPATH"}
                },
            )
        )
        require(capability.health == "HEALTHY" and capability.canary == "VERIFIED")
        require(capability.guard_health_challenge == "PASSED")
        passed(evidence, "real_services")
        phase(evidence, "key_a_login_access_refresh")
        token_a = login(first)
        require(access(first, token_a) == str(target_id))
        token_a = refresh(first)
        require(access(first, token_a) == str(target_id))
        second_a = login(second)
        login(control, emails[1])
        with Session(engine) as session:
            original_sessions = set(
                session.scalars(select(AuthSession.id).where(AuthSession.user_id == target_id))
            )
            require(len(original_sessions) == 2)
        passed(evidence, "key_a_login_access_refresh")
        end(process)
        process, _ = start(key_b)
        phase(evidence, "key_b_rejects_key_a_access")
        access(first, token_a, 401)
        access(second, second_a, 401)
        passed(evidence, "key_b_rejects_key_a_access")
        phase(evidence, "persisted_refresh_positive_control")
        token_b = refresh(first)
        require(access(first, token_b) == str(target_id))
        with Session(engine) as session:
            require(
                set(session.scalars(select(AuthSession.id).where(AuthSession.user_id == target_id)))
                == original_sessions
            )
            require(
                all(
                    row.status == AuthSessionStatus.ACTIVE
                    for row in session.scalars(
                        select(AuthSession).where(AuthSession.user_id == target_id)
                    )
                )
            )
        passed(evidence, "persisted_refresh_positive_control")
        phase(evidence, "fixture_revocation")
        require(revoke(2) == 2)
        passed(evidence, "fixture_revocation")
        phase(evidence, "revoked_access_and_refresh_denied")
        require(
            TokenService(
                Settings(_env_file=None, environment="test", auth_jwt_secret=key_b)
            ).decode_access_token(token_b)
        )
        access(first, token_b, 401)
        refresh(first, 401)
        refresh(second, 401)
        passed(evidence, "revoked_access_and_refresh_denied")
        phase(evidence, "unrelated_session_survives")
        require(access(control, refresh(control)) == str(control_id))
        passed(evidence, "unrelated_session_survives")
        phase(evidence, "fresh_key_b_login")
        fresh_b = login(fresh)
        require(access(fresh, fresh_b) == str(target_id))
        require(revoke(1) == 3)
        passed(evidence, "fresh_key_b_login")
        end(process)
        process, _ = start(key_a)
        phase(evidence, "rollback_revoked_sessions_denied")
        validator_a = TokenService(
            Settings(_env_file=None, environment="test", auth_jwt_secret=key_a)
        )
        require(validator_a.decode_access_token(token_a))
        require(validator_a.decode_access_token(second_a))
        access(
            first, token_a, 401
        )  # Its original signing key is valid again; its DB session is not.
        access(second, second_a, 401)
        access(fresh, fresh_b, 401)
        for client in (first, second, fresh):
            refresh(client, 401)
        require(access(control, refresh(control)) == str(control_id))
        require(revoke(0) == 3)
        passed(evidence, "rollback_revoked_sessions_denied")
        phase(evidence, "fresh_key_a_login_logout")
        latest = login(fresh)
        require(access(fresh, latest) == str(target_id))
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
        passed(evidence, "fresh_key_a_login_logout")
        end(process)
        phase(evidence, "cleanup")
    passed(evidence, "cleanup")


def main(argv=None, *, perform=exercise):
    os.umask(0o077)
    evidence, out = report(), None
    succeeded = False
    # Includes imported helper diagnostics, parser errors and cleanup failures.
    with redirect_stdout(Discard()), redirect_stderr(Discard()):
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
            require(all(value == "PASS" for value in evidence["checks"].values()))
            evidence.update(status="PASS", phase="complete")
            save(out, evidence)
            succeeded = True
        except BaseException:
            evidence["status"] = "FAIL"
            if out is not None:
                try:
                    save(out, evidence)
                except BaseException:
                    pass
    print("AUTH_ROTATION_REHEARSAL = " + ("PASS" if succeeded else "FAIL"))
    return 0 if succeeded else 1


if __name__ == "__main__":
    sys.exit(main())
