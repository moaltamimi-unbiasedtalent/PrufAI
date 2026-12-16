"""Synthetic result-revocation recovery. No production recovery authority."""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import re
import secrets
import stat
import sys
from contextlib import contextmanager, redirect_stderr, redirect_stdout
from dataclasses import dataclass, replace
from pathlib import Path
from uuid import UUID, uuid4

import auth_restore
import auth_rotation as safe
import privacy_restore as disposable
from encrypted_backup import seal, verify

ROOT = safe.ROOT
require = safe.require
NAME = "result-restore-readiness"
CHECKS = (
    "ownership_and_services",
    "migration",
    "reviewed_releases_and_isolation",
    "encrypted_backup_a",
    "committed_revocation_and_withholding",
    "independent_reference",
    "encrypted_backup_b",
    "invalid_archives_refused",
    "quarantined_released_state",
    "stale_start_refused",
    "invalid_references_refused",
    "verified_current_start",
    "candidate_confidentiality",
    "release_replay_refused",
    "idempotent_revocation",
    "unrelated_release_preserved",
    "repeat_verification_and_history",
    "second_target_receipt_refused",
    "storage_unchanged",
    "cleanup",
)
BOUNDARIES = {
    **auth_restore.BOUNDARIES,
    "o06_operational_verification": "OPEN",
    "recovery_authority": "SYNTHETIC_PROCESS_ONLY",
    "legal_authorization": "NOT_GRANTED",
}


@contextmanager
def step(evidence, name):
    require(name in CHECKS)
    evidence["phase"] = name
    yield
    evidence["checks"][name] = "PASS"


def report():
    return {
        "schema": "prufai-result-restore-rehearsal-v1",
        "profile": "SYNTHETIC_TEST",
        "status": "FAIL",
        "phase": "preflight",
        "checks": dict.fromkeys(CHECKS, "NOT_RUN"),
        "boundaries": dict(BOUNDARIES),
    }


def save(out, evidence):
    fixed = report()
    fields = {
        "source_sha": r"[0-9a-f]{40}",
        "source_tree": r"[0-9a-f]{40}",
        "workflow_run": r"LOCAL|[1-9][0-9]{0,19}",
        "workflow_attempt": r"LOCAL|[1-9][0-9]{0,19}",
        "migration_head": r"[0-9]{4}_[a-z_]{1,60}",
    }
    require(fixed.keys() <= evidence.keys() <= fixed.keys() | fields.keys())
    for key in ("schema", "profile", "boundaries"):
        require(evidence[key] == fixed[key])
    for key, pattern in fields.items():
        if key in evidence:
            require(re.fullmatch(pattern, evidence[key]))
    require(evidence["phase"] in ("preflight", *CHECKS, "complete"))
    require(evidence["status"] in ("PASS", "FAIL"))
    checks = evidence["checks"]
    require(checks.keys() == fixed["checks"].keys())
    require(all(v in ("PASS", "NOT_RUN") for v in checks.values()))
    if evidence["status"] == "PASS":
        require(fields.keys() <= evidence.keys() and evidence["phase"] == "complete")
        require((evidence["workflow_run"] == "LOCAL") == (evidence["workflow_attempt"] == "LOCAL"))
        require(all(v == "PASS" for v in checks.values()))
    data = (json.dumps(evidence, sort_keys=True, indent=2) + "\n").encode()
    receipt = f"{hashlib.sha256(data).hexdigest()}  {NAME}.json\n".encode()
    for suffix, value in ((".json", data), (".sha256", receipt)):
        fd = os.open(
            out / (NAME + suffix), os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600
        )
        with os.fdopen(fd, "wb") as stream:
            stream.write(value)


@dataclass(frozen=True, repr=False)
class Reference:
    head: str
    organisation: UUID
    candidate: UUID
    attempt: UUID
    result: UUID
    version: UUID
    run: UUID
    run_checksum: str
    release: UUID
    status: str
    statement: str
    history: str
    audit: str
    revocation: str | None


def digest(value):
    return hashlib.sha256(
        json.dumps(value, sort_keys=True, separators=(",", ":")).encode()
    ).hexdigest()


def observe(db, paths, revocation):
    """New connection, one read-only snapshot. Never use the API to inspect a stale DB."""
    from app.models import (
        AssessmentResult,
        AuditEvent,
        ExamVersion,
        ResultRelease,
        ResultVersion,
        ScoringRun,
        StatementOfResults,
    )
    from app.result_release.service import ResultReleaseService
    from ops_recovery import session_for
    from sqlalchemy import select, text

    with session_for(db) as session:
        session.execute(text("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY"))
        require(session.scalar(text("SHOW transaction_read_only")) == "on")
        require(session.scalar(text("SELECT current_database()")) == db.name)
        head = session.execute(text("SELECT version_num FROM alembic_version")).scalar_one()
        release = session.get(ResultRelease, UUID(paths["release"].split("/")[-1]))
        version = session.get(ResultVersion, release.result_version_id)
        result = session.get(AssessmentResult, version.result_id)
        run = session.get(ScoringRun, version.scoring_run_id)
        exam = session.get(ExamVersion, result.exam_version_id)
        ResultReleaseService._check_release(release, version, result, run, exam)
        require(
            str(run.id) == paths["scoring_run"]["id"]
            and run.status.value == "COMPLETED"
            and run.checksum == version.scoring_run_checksum == paths["scoring_run"]["checksum"]
            and run.response_set_checksum == version.response_set_checksum
            and run.attempt_id == result.attempt_id
            and run.organisation_id == result.organisation_id
            and run.candidate_user_id == result.candidate_user_id
            and version.status.value == "RELEASED"
            and version.approved_by_user_id is not None
            and release.operation_id == paths["release_operation"]["operation_id"]
            and paths["legacy"].endswith("/" + str(result.id))
            and paths["publish"].endswith(f"/{version.id}/release")
            and paths["private"].endswith(f"/{result.attempt_id}/lid-practice-result")
        )
        statement = session.scalars(
            select(StatementOfResults).filter_by(release_id=release.id)
        ).one()
        ResultReleaseService._artifact_scope(statement, release)
        require(
            statement.checksum == digest(statement.payload)
            and statement.payload["release_checksum"] == release.checksum
            and statement.payload["result_checksum"] == version.checksum
        )

        def event(kind, owner):
            return session.scalars(
                select(AuditEvent).filter_by(event_type=kind, entity_id=str(owner.id))
            ).one_or_none()

        for kind, owner in (("statement.created", statement), ("result.release_created", release)):
            record = event(kind, owner)
            require(
                record.organisation_id == release.organisation_id
                and record.metadata_json["checksum"] == owner.checksum
            )
        revoked = event("result.release_revoked", release)
        if revoked is None:
            require(release.status.value == "RELEASED")
        else:
            require(
                release.status.value == "REVOKED"
                and revoked.organisation_id == release.organisation_id
                and revoked.actor_id == release.released_by_user_id
                and revoked.reason == revocation["reason"]
                and revoked.metadata_json
                == {
                    "operation_id": revocation["operation_id"],
                    "status": "REVOKED",
                    "checksum": release.checksum,
                }
            )

        # Only authentication audit grows on fresh login. Bind every domain event,
        # both users' complete assessment history and the full release inventory.
        tables = (
            *disposable.HISTORY,
            "assessment_results",
            "statements_of_results",
            "scoring_response_snapshots",
            "item_scores",
            "scoring_components",
        )
        rows = []
        for table in tables:
            values = session.scalars(
                text(f"SELECT to_jsonb(t)::text FROM {table} t ORDER BY t.id")
            ).all()
            require(bool(values))
            rows.append(values)
        audit = session.scalars(
            text(
                "SELECT to_jsonb(t)::text FROM audit_events t "
                "WHERE event_type NOT LIKE 'auth.%' ORDER BY t.id"
            )
        ).all()
        # Only the target status may change between A and B. Bind all other fields.
        releases = session.scalars(
            text(
                "SELECT CASE WHEN t.id=:target THEN to_jsonb(t)-'status' ELSE to_jsonb(t) END "
                "FROM result_releases t ORDER BY t.id"
            ),
            {"target": release.id},
        ).all()
        rows.append(releases)
        return Reference(
            head,
            result.organisation_id,
            result.candidate_user_id,
            result.attempt_id,
            result.id,
            version.id,
            run.id,
            run.checksum,
            release.id,
            release.status.value,
            statement.checksum,
            digest(rows),
            digest(audit),
            digest([str(revoked.id), revoked.metadata_json]) if revoked else None,
        )


def start(current, read, callback, *, previous_receipt=None):
    """No cached authorization. The current reference comes only from the source."""
    require(previous_receipt is None and isinstance(current, Reference))
    require(current.status == "REVOKED")
    require(isinstance(current.head, str) and re.fullmatch(r"[0-9]{4}_[a-z_]{1,60}", current.head))
    for identity in (
        current.organisation,
        current.candidate,
        current.attempt,
        current.result,
        current.version,
        current.run,
        current.release,
    ):
        require(isinstance(identity, UUID) and identity.int != 0)
    for value in (
        current.run_checksum,
        current.statement,
        current.history,
        current.audit,
        current.revocation,
    ):
        require(isinstance(value, str) and re.fullmatch("[0-9a-f]{64}", value))
    observed = read()
    require(isinstance(observed, Reference) and observed == current)
    return callback()


def refusals(current, read):
    calls = []

    def launch():
        calls.append(True)

    for field in ("organisation", "candidate", "attempt", "result", "version", "run", "release"):
        wrong = replace(current, **{field: uuid4()})
        auth_restore.refused(lambda ref=wrong: start(ref, read, launch))
    for field in ("run_checksum", "statement", "history", "audit", "revocation"):
        wrong = replace(current, **{field: "0" * 64})
        auth_restore.refused(lambda ref=wrong: start(ref, read, launch))
    for invalid in (
        None,
        replace(current, status="RELEASED"),
        replace(current, revocation=None),
        replace(current, head="0000_invalid"),
    ):
        auth_restore.refused(lambda ref=invalid: start(ref, read, launch))

    def interrupted():
        raise InterruptedError

    try:
        start(current, interrupted, launch)
    except InterruptedError:
        pass
    else:
        raise ValueError
    require(not calls)


FOREIGN = "result-outsider@example.invalid"
PEER = "history@demo.prufai.local"


def identities(source, password):
    from app.auth.service import AuthenticationService
    from app.config import Settings
    from app.models import MembershipRole, Organisation, OrganisationMembership, Role, User
    from app.models.enums import OrganisationType, RoleScope
    from app.scripts.seed_demo import GOLDEN_CANDIDATE_EMAIL, demo_id
    from ops_recovery import session_for
    from sqlalchemy import select
    from v1_release import ADMIN, CANDIDATE_EMAIL

    with session_for(source) as session:
        other = Organisation(
            slug="result-foreign",
            name="Synthetic",
            organisation_type=OrganisationType.LANGUAGE_SCHOOL,
        )
        outsider = User(email=FOREIGN, normalized_email=FOREIGN)
        session.add_all([other, outsider])
        session.flush()
        AuthenticationService(Settings(_env_file=None, environment="test")).set_password(
            session, outsider, password
        )
        membership = OrganisationMembership(organisation_id=other.id, user_id=outsider.id)
        session.add(membership)
        session.flush()
        role = session.scalars(select(Role).filter_by(key="EXAMINER", scope=RoleScope.TENANT)).one()
        session.add(MembershipRole(membership_id=membership.id, role_id=role.id))
        session.commit()
        emails = (CANDIDATE_EMAIL, GOLDEN_CANDIDATE_EMAIL, PEER, ADMIN, FOREIGN)
        users = {
            email: session.scalars(select(User.id).filter_by(normalized_email=email)).one()
            for email in emails
        }
        require(len(set(users.values())) == 5)
        return demo_id("organisation"), other.id, users


@contextmanager
def authenticated(rig, env, password, parties):
    import httpx
    from operations import call, end, launch_api, sign_in

    org, foreign, users = parties
    process, url = launch_api(rig, env)
    try:
        with httpx.Client(base_url=url, trust_env=False, timeout=20) as client:
            call(client, "GET", "/ready")
            actors = []
            for email in users:
                actors.append(
                    sign_in(client, email, password, foreign if email == FOREIGN else org)
                )
                client.cookies.clear()
            yield client, actors
    finally:
        end(process)


def end_sessions(db, users):
    from app.auth.service import AuthenticationService
    from app.config import Settings
    from ops_recovery import session_for

    auth = AuthenticationService(Settings(_env_file=None, environment="test"))
    with session_for(db) as session:
        for user in users.values():
            require(
                auth.revoke_all(session, user, reason="synthetic restore boundary", commit=False)
                == 1
            )
        session.commit()


def verify_sessions_closed(db):
    from ops_recovery import session_for
    from sqlalchemy import text

    with session_for(db) as session:
        session.execute(text("SET TRANSACTION READ ONLY"))
        require(
            session.scalar(text("SELECT count(*) FROM auth_sessions WHERE status='ACTIVE'")) == 0
        )


def confidentiality(client, actors, paths, *, revoked):
    from operations import call
    from v1_release import CANDIDATE, assert_revoked

    owner, other, peer, _, foreign = actors
    legacy, private, release = (paths[k] for k in ("legacy", "private", "release"))
    attempt = private.split("/")[-2]
    version = paths["publish"].split("/")[-2]

    def get(actor, path, status=200):
        response = call(client, "GET", path, status, headers=actor)
        data = response.json()
        if status != 200:
            require(
                set(data) == {"detail"}
                and data["detail"]
                in {
                    "candidate ownership required",
                    "permission denied: result.read",
                    "organisation scope mismatch",
                    "result not found",
                    "release not found",
                    "statement not available",
                    "LID_PRACTICE_RESULT_PENDING",
                }
            )
        return data

    runtime = private.rsplit("/", 1)[0]
    summary = get(owner, runtime)
    require(
        summary["status"] == "SUBMITTED"
        and set(summary)
        == {
            "id",
            "status",
            "attempt_number",
            "started_at",
            "deadline_at",
            "submitted_at",
            "expired_at",
            "runtime_plan_checksum",
            "writer",
        }
    )
    admin = paths["publish"].split("/result-versions/")[0]
    direct = admin + "/results/" + legacy.split("/")[-1]
    for actor in (owner, peer, other, foreign):
        for path in (direct, direct + "/versions", paths["revoke"].rsplit("/", 1)[0]):
            get(actor, path, 403)

    for actor in (peer, other, foreign):
        for path in (legacy, release, release + "/statement"):
            get(actor, path, 404)
        for path in (runtime, private, private + "/status"):
            get(actor, path, 403)
        for path in ("/results", "/releases"):
            require(all(row["attempt_id"] != attempt for row in get(actor, CANDIDATE + path)))
    visible = [r for r in get(owner, CANDIDATE + "/results") if r["attempt_id"] == attempt]
    (metadata,) = [r for r in get(owner, CANDIDATE + "/releases") if r["attempt_id"] == attempt]
    require(
        metadata["result_version_id"] == version
        and set(metadata)
        == {
            "id",
            "candidate_user_id",
            "attempt_id",
            "assessment_result_id",
            "result_version_id",
            "scoring_run_id",
            "standard_pack_version_id",
            "classification",
            "status",
            "effective_status",
            "released_at",
            "released_by_user_id",
            "checksum",
            "result_checksum",
            "supersedes_release_id",
        }
    )
    if revoked:
        assert_revoked(client, owner, foreign, paths)
        require(not visible and metadata["effective_status"] == "REVOKED")
        require(get(owner, release) == metadata)
        for path in (private, private + "/status", legacy, release + "/statement"):
            get(owner, path, 404)
    else:
        require(metadata["effective_status"] == "RELEASED" and visible == [get(owner, legacy)])
        require(get(owner, private)["raw_correct"] == 15)
        require(get(owner, private + "/status") == {"result_version_id": version})
        require(get(owner, release)["result"]["result_version_id"] == version)
        require(get(owner, release + "/statement")["currently_valid"] is True)


def release_pair(client, actors, fixture, parties):
    from app.scripts.seed_demo import GOLDEN_CANDIDATE_EMAIL
    from operations import call
    from v1_release import assess

    owner, other, _, staff, foreign = actors
    org, _, users = parties
    first = assess(client, fixture, (owner, staff, foreign), org)
    assignment = call(
        client,
        "POST",
        f"/api/v1/organisations/{org}/exam-assignments",
        201,
        headers=staff,
        json={
            "candidate_user_id": str(users[GOLDEN_CANDIDATE_EMAIL]),
            "exam_version_id": fixture["exam_version_id"],
            "maximum_attempts": 1,
        },
    ).json()
    second = assess(
        client, {"candidate_assignment_id": assignment["id"]}, (other, staff, foreign), org
    )
    require(first["release"] != second["release"])
    return first, second


def exercise(args, out, evidence):
    local = bool(args.local_image)
    require(__debug__ and args.profile == "SYNTHETIC_TEST")
    require(not (ROOT / ".env").exists() and not (ROOT / "services/api/.env").exists())
    if local:
        require(
            os.getenv("PRUFAI_DISPOSABLE_OPERATIONS_TEST") == "1"
            and not os.getenv("GITHUB_ACTIONS")
        )
    else:
        require(os.getenv("GITHUB_ACTIONS") == "true" and os.getenv("CI") == "true")
    import v1_release as release
    from app.operations.readiness import CANARY_BYTES, CANARY_KEY
    from check import Database, Storage, provenance, run
    from operations import call, launch_redis

    image = (
        json.loads(run("docker", "image", "inspect", args.local_image))[0]["Id"]
        if local
        else json.loads((out / "minio-source.identity.json").read_text())["image_id"]
    )
    require(re.fullmatch("sha256:[0-9a-f]{64}", image))
    evidence.update(
        source_sha=run("git", "rev-parse", "HEAD").decode().strip(),
        source_tree=run("git", "rev-parse", "HEAD^{tree}").decode().strip(),
        workflow_run="LOCAL" if local else os.environ["GITHUB_RUN_ID"],
        workflow_attempt="LOCAL" if local else os.environ["GITHUB_RUN_ATTEMPT"],
    )
    require(not run("git", "status", "--porcelain", "--untracked-files=normal").strip())
    with disposable.resources(image, evidence) as rig:
        with step(evidence, "ownership_and_services"):
            # Reuse the exact disposable layout enforced by own_database, with a new Rig mark.
            source_name, earlier_name, current_name = (
                f"prufai_eval2_{role}_{uuid4().hex}" for role in ("source", "earlier", "current")
            )
            source = Database(rig, "privacy", published_port=55438, disposable_name=source_name)
            disposable.own_database(rig, source, source_name)
            storage = Storage(rig, "privacy")
            redis, redis_url, ready = launch_redis(rig)
            safe.owned_container(rig, storage.container, storage.volume, "9000/tcp")
            rig.owned("network", storage.network)
            safe.owned_container(rig, redis, rig.mark + "-ops-redis-state", "6379/tcp")
            require(ready())
            provenance(rig, storage, out, local)
            storage.operator().put_object(Bucket=storage.bucket, Key=CANARY_KEY, Body=CANARY_BYTES)
            original = disposable.objects(storage)
            decoder = (
                rig.inspect("image", "prufai-media:ffmpeg-6.1.1")["Id"]
                if local
                else rig.evidence["provenance"]["decoder_image"]
            )
            require(re.fullmatch("sha256:[0-9a-f]{64}", decoder))
        with step(evidence, "migration"):
            head = release.migration_head(ROOT)
            require(source.migrate() == head)
            evidence["migration_head"] = head
        password = "Synthetic-Result!" + secrets.token_hex(18)
        env = release.runtime_env(source, storage, redis_url, decoder, secrets.token_hex(32))
        key = secrets.token_bytes(32)
        revocation = {"operation_id": str(uuid4()), "reason": "Synthetic withdrawal"}

        with step(evidence, "reviewed_releases_and_isolation"):
            fixture = release.seed_berlin(source, env, password)
            parties = identities(source, password)
            org, _, users = parties
            with authenticated(rig, env, password, parties) as (client, actors):
                target, control = release_pair(client, actors, fixture, parties)
                confidentiality(client, actors, target, revoked=False)
                confidentiality(client, [actors[1], actors[0], *actors[2:]], control, revoked=False)
            end_sessions(source, users)
            verify_sessions_closed(source)
            before = observe(source, target, revocation)
            require(
                before.status == "RELEASED"
                and before.head == head
                and before.organisation == org
                and before.candidate == users[release.CANDIDATE_EMAIL]
            )
        with step(evidence, "encrypted_backup_a"):
            old = seal(source.dump(), {}, head, key)
        with step(evidence, "committed_revocation_and_withholding"):
            with authenticated(rig, env, password, parties) as (client, actors):
                revoked = call(
                    client, "POST", target["revoke"], headers=actors[3], json=revocation
                ).json()
                require(revoked["status"] == "REVOKED")
                confidentiality(client, actors, target, revoked=True)
            end_sessions(source, users)
        with step(evidence, "independent_reference"):
            disposable.own_database(rig, source, source_name)
            verify_sessions_closed(source)
            trusted = observe(source, target, revocation)
            require(
                trusted.status == "REVOKED" and trusted.revocation and trusted.audit != before.audit
            )
            require(
                replace(trusted, status="RELEASED", audit=before.audit, revocation=None) == before
            )
        with step(evidence, "encrypted_backup_b"):
            new = seal(source.dump(), {}, head, key)

        def restore(name, envelope):
            disposable.own_database(rig, source, source_name)
            archive = verify(envelope, key, head)
            db = source.empty_sibling(name)
            disposable.own_database(rig, db, name)
            db.restore(archive.dump)
            return db

        def read(db, name):
            disposable.own_database(rig, db, name)
            verify_sessions_closed(db)
            return observe(db, target, revocation)

        with step(evidence, "invalid_archives_refused"):
            disposable.reject_archives(old, key, head)
            disposable.reject_archives(new, key, head)
        with step(evidence, "quarantined_released_state"):
            earlier = restore(earlier_name, old)

            def read_old():
                return read(earlier, earlier_name)

            require(read_old() == before)
        calls = []

        def sentinel():
            calls.append(True)

        with step(evidence, "stale_start_refused"):
            auth_restore.refused(lambda: start(trusted, read_old, sentinel))
            auth_restore.refused(lambda: start(before, read_old, sentinel))
            require(not calls)
        with step(evidence, "invalid_references_refused"):
            current = restore(current_name, new)

            def read_current():
                return read(current, current_name)

            refusals(trusted, read_current)
        with step(evidence, "verified_current_start"):

            def launch():
                sentinel()
                fresh = release.runtime_env(
                    current, storage, redis_url, decoder, secrets.token_hex(32)
                )
                return authenticated(rig, fresh, password, parties)

            service = start(trusted, read_current, launch)
            require(calls == [True])
        with service as (client, actors):
            with step(evidence, "candidate_confidentiality"):
                confidentiality(client, actors, target, revoked=True)
            with step(evidence, "release_replay_refused"):
                call(
                    client,
                    "POST",
                    target["publish"],
                    409,
                    headers=actors[3],
                    json=target["release_operation"],
                )
                confidentiality(client, actors, target, revoked=True)
            with step(evidence, "idempotent_revocation"):
                require(
                    call(
                        client, "POST", target["revoke"], headers=actors[3], json=revocation
                    ).json()
                    == revoked
                )
                confidentiality(client, actors, target, revoked=True)
            with step(evidence, "unrelated_release_preserved"):
                confidentiality(client, [actors[1], actors[0], *actors[2:]], control, revoked=False)
        with step(evidence, "repeat_verification_and_history"):
            end_sessions(current, users)
            require(read_current() == trusted == read_current())
        with step(evidence, "second_target_receipt_refused"):
            name = "prufai_eval2_repeat_" + uuid4().hex
            second = restore(name, new)

            def read_again():
                return read(second, name)

            auth_restore.refused(
                lambda: start(trusted, read_again, sentinel, previous_receipt="PASS")
            )
            auth_restore.refused(lambda: start(None, read_again, sentinel))
            require(calls == [True])
            start(trusted, read_again, sentinel)
            require(calls == [True, True])
        with step(evidence, "storage_unchanged"):
            require(disposable.objects(storage) == original)


def output_directory(path):
    out = Path(os.path.abspath(path))
    require(not any(p.is_symlink() for p in (out, *out.parents)))
    info = out.stat()
    require(stat.S_ISDIR(info.st_mode) and info.st_uid == os.getuid() and not info.st_mode & 0o022)
    require(out != ROOT and ROOT not in out.parents and out not in ROOT.parents)
    for suffix in (".json", ".sha256"):
        require(not os.path.lexists(out / (NAME + suffix)))
    return out


def main(argv=None, *, perform=exercise):
    evidence, out, success = report(), None, False
    with redirect_stdout(safe.Discard()), redirect_stderr(safe.Discard()):
        try:
            require(__debug__)
            parser = argparse.ArgumentParser()
            parser.add_argument("evidence", type=Path)
            parser.add_argument("--profile", required=True, choices=("SYNTHETIC_TEST",))
            parser.add_argument("--local-image")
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
    print("RESULT_RESTORE_REHEARSAL = " + ("PASS" if success else "FAIL"))
    return 0 if success else 1


if __name__ == "__main__":
    sys.exit(main())
