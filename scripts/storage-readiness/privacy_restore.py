"""O06A. Synthetic, process-local hold reconciliation. No operational authority."""

import argparse
import hashlib
import json
import os
import re
import secrets
import stat
import sys
from collections import Counter
from contextlib import ExitStack, contextmanager, redirect_stderr, redirect_stdout
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from pathlib import Path
from unittest.mock import patch
from urllib.parse import urlsplit
from uuid import UUID, uuid4

import auth_restore
import auth_rotation as safe
from encrypted_backup import BackupRejected, seal, verify

require = safe.require
ROOT = safe.ROOT
NAME = "privacy-restore-readiness"
CHECKS = (
    "ownership_and_services",
    "migration",
    "test_only_verification",
    "draft_hold_and_preview",
    "encrypted_backup_a",
    "committed_reported_hold",
    "independent_reference",
    "encrypted_backup_b",
    "invalid_archives_refused",
    "earlier_state_restored",
    "stale_start_refused",
    "current_state_restored",
    "immutable_history",
    "tenant_and_grant_denials",
    "stale_inputs_refused",
    "authorized_preview_replay",
    "repeat_verification",
    "unchanged_history_and_storage",
    "cleanup",
)
BOUNDARIES = {
    **auth_restore.BOUNDARIES,
    "o06_operational_verification": "OPEN",
    "operational_legal_authorization": "NOT_VERIFIED",
    "retention_policy": "UNCONFIGURED",
    "deletion_eligibility": "NOT_DETERMINED",
    "legal_review": "REQUIRED",
    "physical_erasure_authorized": False,
}
PRIVACY = (
    "privacy_grants",
    "privacy_cases",
    "privacy_scopes",
    "privacy_policy_drafts",
    "privacy_hold_reviews",
    "privacy_previews",
)
HISTORY = (
    "candidate_exam_assignments",
    "candidate_exam_attempts",
    "candidate_responses",
    "candidate_response_revisions",
    "scoring_runs",
    "result_versions",
)
REVIEWER = "privacy-reviewer@example.invalid"


def report():
    return {
        "schema": "prufai-privacy-restore-rehearsal-v1",
        "profile": "SYNTHETIC_TEST",
        "status": "FAIL",
        "phase": "preflight",
        "checks": dict.fromkeys(CHECKS, "NOT_RUN"),
        "boundaries": dict(BOUNDARIES),
    }


@contextmanager
def step(evidence, name):
    require(name in CHECKS)
    evidence["phase"] = name
    yield
    evidence["checks"][name] = "PASS"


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


def own_database(rig, db, expected):
    from app.evaluation.disposable import assert_disposable_database

    require(db.rig is rig and db.name == expected and db.username == "prufai")
    require(db.container == rig.mark + "-privacy-pg" and db.volume == rig.mark + "-privacy-rows")
    assert_disposable_database(db.url, expected, report=False)
    url = urlsplit(db.url)
    require(url.hostname == "127.0.0.1" and url.path == "/" + expected and url.port == 55438)
    obj = safe.owned_container(rig, db.container, db.volume, "5432/tcp")
    require(
        obj["NetworkSettings"]["Ports"]["5432/tcp"]
        == [{"HostIp": "127.0.0.1", "HostPort": "55438"}]
    )
    require(
        db.sql("select current_database(), current_user").decode().strip() == expected + "|prufai"
    )


@contextmanager
def resources(image, evidence):
    from check import LABEL, Rig

    stack = ExitStack()
    rig = Rig(stack, image)
    try:
        with stack:
            yield rig
    finally:
        prior = evidence["phase"]
        with step(evidence, "cleanup"):
            for kind in ("container", "volume", "network"):
                flags = ["-a"] if kind == "container" else []
                require(
                    not rig.docker(
                        kind, "ls", *flags, "-q", "--filter", f"label={LABEL}={rig.mark}"
                    ).strip()
                )
        evidence["phase"] = prior


@dataclass(frozen=True, repr=False)
class Fixture:
    org: UUID
    subject: UUID
    reviewer_session: UUID
    case: UUID
    scope: str
    grant: UUID


@contextmanager
def guarded(db, config):
    from app.privacy import service
    from ops_recovery import session_for

    with patch.dict(os.environ, PRUFAI_DISPOSABLE_DATABASE=db.name), session_for(db) as session:
        service.require_disposable(session, config)
        yield session


def principal(session, config, org, session_id):
    from app.auth.api import Principal
    from app.auth.service import AuthenticationService
    from app.authorization import build_tenant_context
    from app.models import User

    login = AuthenticationService(config).validate_session(session, session_id)
    return Principal(
        session.get(User, login.user_id), login, build_tenant_context(session, login.user_id, org)
    )


def seed(db, config):
    from app.auth.service import AuthenticationService
    from app.models import User
    from app.privacy import service
    from app.privacy.schemas import CaseIntake, Verification
    from app.scripts.seed_demo import reconcile_demo
    from ops_recovery import session_for
    from sqlalchemy import select
    from tests.integration_support.privacy_cases import privacy_actors

    password = "Synthetic!" + secrets.token_hex(20)
    with session_for(db) as session:
        ids = reconcile_demo(
            session,
            config.model_copy(update={"environment": "development"}),
            enabled=True,
            password=password,
        )
        org = UUID(ids["organisation_id"])
        subject = session.scalars(
            select(User.id).where(User.normalized_email == "history@demo.prufai.local")
        ).one()
        grant = privacy_actors(
            session,
            config,
            organisation_id=org,
            subject_id=subject,
            reviewer_email=REVIEWER,
            password=password,
        )
        auth = AuthenticationService(config)
        operator = auth.login(
            session, email="admin@demo.prufai.local", password=password
        ).session.id
        reviewer = auth.login(session, email=REVIEWER, password=password).session.id
        grant_id = grant.id
    with guarded(db, config) as session:
        actor = principal(session, config, org, operator)
        intake = service.intake(
            session,
            actor,
            org,
            CaseIntake(
                operation_id=uuid4(),
                subject_id=subject,
                purpose="ASSESSMENT_DELIVERY",
                request_type="RESTRICTION_REQUEST",
                request_receipt=uuid4(),
                categories=["OBJECTIVE_ANSWERS", "DATABASE_BACKUPS"],
            ),
        )
        session.commit()
    with guarded(db, config) as session:
        actor = principal(session, config, org, reviewer)
        scope = service.verify(
            session,
            actor,
            org,
            intake["id"],
            Verification(
                operation_id=uuid4(),
                case_checksum=intake["case_checksum"],
                verification_receipt=uuid4(),
                controller_context="UNASSESSED",
            ),
        )
        require(
            scope["identity"] == "VERIFIED_TEST_ONLY"
            and scope["controller_authorization"] == "NOT_VERIFIED"
        )
        session.commit()
    return Fixture(org, subject, reviewer, intake["id"], scope["scope_checksum"], grant_id)


def check_preview(result, hold):
    require(result["hold"] == hold and result["status"] == "DECISION_REQUIRED")
    require(result["eligibility"] == "NOT_DETERMINED" and result["legal_review"] == "REQUIRED")
    require(result["physical_erasure_authorized"] is False)
    backups, answers = result["categories"]
    require(answers["category"] == "OBJECTIVE_ANSWERS" and answers["count"] > 0)
    require(answers["draft_version"] == 1 and backups["category"] == "DATABASE_BACKUPS")
    require(backups["count"] is None)
    require(all(item["retention_policy"] == "UNCONFIGURED" for item in (answers, backups)))


def record(db, config, fixture, previous=None):
    from app.privacy import service
    from app.privacy.schemas import HoldReview, PolicyDraft, PreviewRequest

    current = previous is not None
    with guarded(db, config) as session:
        actor = principal(session, config, fixture.org, fixture.reviewer_session)
        args = session, actor, fixture.org, fixture.case
        if not current:
            draft = service.draft_policy(
                *args,
                PolicyDraft(
                    operation_id=uuid4(),
                    case_checksum=fixture.scope,
                    category="OBJECTIVE_ANSWERS",
                    jurisdiction="DE",
                    controller_context="UNASSESSED",
                    start_event="UNASSESSED",
                    hold_applicability="REQUIRES_REVIEW",
                    backup_treatment="RECONCILE_ON_RESTORE",
                    processor_treatment="UNASSESSED",
                ),
            )
            require(draft["version"] == 1 and draft["status"] == "DRAFT")
            pins = {"OBJECTIVE_ANSWERS": draft["checksum"]}
        else:
            pins = previous.policy_pins
        now = datetime.now(UTC)
        status = "REPORTED_HOLD" if current else "REVIEW_REQUIRED"
        hold = service.review_hold(
            *args,
            HoldReview(
                operation_id=uuid4(),
                case_checksum=fixture.scope,
                previous_checksum=previous.hold_checksum if current else None,
                status=status,
                basis="LEGAL_CLAIM" if current else "UNASSESSED",
                basis_reference=uuid4() if current else None,
                decision_receipt=uuid4(),
                starts_at=now - timedelta(minutes=1),
                review_due_at=now + timedelta(hours=1),
            ),
        )
        require(hold["version"] == (2 if current else 1) and hold["status"] == status)
        request = PreviewRequest(
            operation_id=uuid4(),
            case_checksum=fixture.scope,
            scope_checksum=fixture.scope,
            policy_pins=pins,
            hold_checksum=hold["checksum"],
        )
        check_preview(service.preview(*args, request, config), status)
        session.commit()
    return request


def fingerprints(session, tables):
    from sqlalchemy import text

    # Private in-memory comparison only. Tables are fixed constants, never CLI inputs.
    result = {}
    for table in tables:
        require(table in (*PRIVACY, *HISTORY, "audit_events"))
        rows = (
            session.execute(text(f"SELECT to_jsonb(t)::text FROM {table} t ORDER BY t.id"))
            .scalars()
            .all()
        )
        require(bool(rows))
        result[table] = hashlib.sha256(json.dumps(rows).encode()).hexdigest()
    return result


def assessment(db):
    from ops_recovery import session_for

    with session_for(db) as session:
        return fingerprints(session, HISTORY)


def objects(storage):
    from app.operations.readiness import CANARY_BYTES, CANARY_KEY
    from recovery import assert_private

    assert_private(storage)
    client = storage.operator()
    listing = client.list_object_versions(Bucket=storage.bucket)
    require(not listing.get("IsTruncated") and not listing.get("DeleteMarkers"))
    (version,) = listing["Versions"]
    require(version["Key"] == CANARY_KEY and version["IsLatest"])
    require(client.get_object(Bucket=storage.bucket, Key=CANARY_KEY)["Body"].read() == CANARY_BYTES)
    require(not client.list_multipart_uploads(Bucket=storage.bucket).get("Uploads"))
    return version["VersionId"]


@dataclass(frozen=True, repr=False)
class Reference:
    head: str
    tables: dict
    status: str
    due: datetime


def inspect_state(db, fixture, requests, head):
    """Read committed rows on a new connection, independent of both archive and receipt."""
    from app.models import AuditEvent
    from app.models.privacy import (
        PrivacyCase,
        PrivacyGrant,
        PrivacyHoldReview,
        PrivacyPolicyDraft,
        PrivacyPreview,
        PrivacyScope,
    )
    from app.writing_assessment.service import canonical_checksum
    from ops_recovery import session_for
    from sqlalchemy import select, text

    with session_for(db) as s:
        s.execute(text("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY"))
        require(s.execute(text("select version_num from alembic_version")).scalar_one() == head)
        case = s.scalars(select(PrivacyCase)).one()
        scope = s.scalars(select(PrivacyScope)).one()
        policy = s.scalars(select(PrivacyPolicyDraft)).one()
        require(case.id == fixture.case == scope.case_id and case.organisation_id == fixture.org)
        require(case.subject_user_id == fixture.subject and scope.checksum == fixture.scope)
        require(scope.reviewer_id != case.requester_id and scope.controller_context == "UNASSESSED")
        require(policy.organisation_id == fixture.org and policy.purpose == case.purpose)
        require(policy.author_id == scope.reviewer_id and policy.category == "OBJECTIVE_ANSWERS")
        require(policy.version == 1 and policy.terms["duration_days"] is None)
        now = datetime.now(UTC)
        grants = s.scalars(select(PrivacyGrant)).all()
        require(len(grants) == 2 and fixture.grant in {g.id for g in grants})
        for grant in grants:
            require(grant.maturity == "TEST_ONLY" and grant.revoked_at is None)
            require(grant.starts_at <= now < grant.expires_at)
            require(grant.organisation_id == fixture.org and grant.purpose == case.purpose)
            require(grant.subject_membership_id == case.subject_membership_id)
        expected = [
            ("case_created", case.checksum, case.requester_id),
            ("identity_verified_test_only", scope.checksum, scope.reviewer_id),
            ("scope_verified", scope.checksum, scope.reviewer_id),
            ("legal_review_required", scope.checksum, scope.reviewer_id),
            ("policy_draft_created", policy.checksum, scope.reviewer_id),
        ]
        holds = s.scalars(select(PrivacyHoldReview).order_by(PrivacyHoldReview.version)).all()
        previews = {p.operation_id: p for p in s.scalars(select(PrivacyPreview))}
        require(len(previews) == len(holds) == len(requests) in (1, 2))
        for index, (hold, request) in enumerate(zip(holds, requests, strict=True), 1):
            preview = previews[request.operation_id]
            require(
                hold.case_id == case.id == preview.case_id
                and hold.scope_id == scope.id == preview.scope_id
            )
            require(
                hold.reviewer_id == scope.reviewer_id == preview.actor_id
                and preview.grant_id == fixture.grant
            )
            require(
                hold.version == index
                and hold.checksum == request.hold_checksum == preview.result["hold_checksum"]
            )
            status = "REVIEW_REQUIRED" if index == 1 else "REPORTED_HOLD"
            require(hold.decision["status"] == status)
            previous = holds[index - 2].checksum if index > 1 else None
            require(
                hold.checksum
                == canonical_checksum(
                    [str(scope.id), str(scope.reviewer_id), previous, hold.decision]
                )
            )
            require(
                preview.checksum
                == canonical_checksum(
                    [str(case.id), str(fixture.grant), str(request.operation_id), preview.result]
                )
            )
            require(preview.result["case_id"] == str(case.id))
            require(preview.result["organisation_id"] == str(fixture.org))
            require(
                preview.result["scope_checksum"]
                == scope.checksum
                == preview.result["case_checksum"]
            )
            require(request.policy_pins == {policy.category: policy.checksum})
            check_preview(preview.result, status)
            require(preview.result["categories"][1]["draft_checksum"] == policy.checksum)
            expected.extend(
                [
                    ("hold_reviewed", hold.checksum, scope.reviewer_id),
                    ("discovery_requested", preview.checksum, scope.reviewer_id),
                    ("preview_recorded", preview.checksum, scope.reviewer_id),
                ]
            )
        events = s.scalars(select(AuditEvent).where(AuditEvent.event_type.like("privacy.%"))).all()
        require(
            all(
                e.entity_id == str(case.id)
                and e.organisation_id == fixture.org
                and not e.reason
                and not e.metadata_json
                for e in events
            )
        )
        require(
            Counter(
                (e.event_type.removeprefix("privacy."), e.new_state_hash, e.actor_id)
                for e in events
            )
            == Counter(expected)
        )
        decision = holds[-1].decision
        return Reference(
            head,
            fingerprints(s, (*PRIVACY, *HISTORY, "audit_events")),
            decision["status"],
            datetime.fromisoformat(decision["review_due_at"]),
        )


def start(reference, read, replay, callback, *, previous_receipt=None):
    """The callback is a synthetic sentinel only. Never accept a cached PASS."""
    require(previous_receipt is None and isinstance(reference, Reference))
    require(reference.status == "REPORTED_HOLD")
    require(reference.tables.keys() == set((*PRIVACY, *HISTORY, "audit_events")))
    require(reference.due > datetime.now(UTC) and read() == reference)
    require(replay() is True)
    require(read() == reference and reference.due > datetime.now(UTC))
    callback()


def replay(db, config, fixture, request, *, wrong_org=False, revoke=False):
    from app.models.privacy import PrivacyGrant
    from app.privacy import service

    with guarded(db, config) as session:
        actor = principal(session, config, fixture.org, fixture.reviewer_session)
        if revoke:
            session.get(PrivacyGrant, fixture.grant).revoked_at = datetime.now(UTC)
            session.flush()
        args = session, actor, uuid4() if wrong_org else fixture.org, fixture.case
        result = service.preview(*args, request, config)
        check_preview(result, "REPORTED_HOLD")
        require(service.detail(*args)["controller_authorization"] == "NOT_VERIFIED")
        session.rollback()  # grant locks and negative-control updates never persist
        return True


def immutable(db):
    from ops_recovery import session_for
    from sqlalchemy import text
    from sqlalchemy.exc import DBAPIError

    with session_for(db) as session:
        for table in (*PRIVACY, "audit_events"):
            condition = " WHERE event_type LIKE 'privacy.%'" if table == "audit_events" else ""
            try:
                with session.begin_nested():
                    session.execute(text(f"UPDATE {table} SET id=id{condition}"))
            except DBAPIError as exc:
                require("PRIVACY_EVIDENCE_IMMUTABLE" in str(exc.orig))
            else:
                raise ValueError("immutable evidence guard absent")


def reject_archives(envelope, key, head):
    for payload, secret in (
        (envelope, secrets.token_bytes(32)),
        (envelope[:-1], key),
        (envelope[:-1] + bytes([envelope[-1] ^ 1]), key),
    ):
        try:
            verify(payload, secret, head)
        except BackupRejected:
            continue
        raise ValueError("backup accepted")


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
    from alembic.config import Config
    from alembic.script import ScriptDirectory
    from app.config import Settings
    from app.operations.readiness import CANARY_BYTES, CANARY_KEY
    from app.privacy.service import PrivacyError
    from check import Database, Storage, provenance, run
    from operations import launch_redis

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
    with resources(image, evidence) as rig:
        with step(evidence, "ownership_and_services"):
            source_name, earlier_name, current_name = (
                f"prufai_eval2_{role}_{uuid4().hex}" for role in ("source", "earlier", "current")
            )
            source = Database(rig, "privacy", published_port=55438, disposable_name=source_name)
            own_database(rig, source, source_name)
            storage = Storage(rig, "privacy")
            redis, redis_url, ready = launch_redis(rig)
            safe.owned_container(rig, storage.container, storage.volume, "9000/tcp")
            rig.owned("network", storage.network)
            safe.owned_container(rig, redis, rig.mark + "-ops-redis-state", "6379/tcp")
            require(ready())
            provenance(rig, storage, out, local)
            storage.operator().put_object(Bucket=storage.bucket, Key=CANARY_KEY, Body=CANARY_BYTES)
            original = objects(storage)
            config = Settings(
                _env_file=None,
                environment="test",
                database_url=source.url,
                auth_jwt_secret=secrets.token_hex(64),
                privacy_test_discovery_enabled=True,
                auth_rate_limit_backend="redis",
                redis_url=redis_url,
                object_storage_backend="s3",
                object_storage_endpoint=storage.endpoint,
                object_storage_bucket=storage.bucket,
                object_storage_access_key=storage.key,
                object_storage_secret_key=storage.secret,
                object_storage_secure=False,
            )
        with step(evidence, "migration"):
            cfg = Config(str(ROOT / "services/api/alembic.ini"))
            cfg.set_main_option("script_location", str(ROOT / "services/api/alembic"))
            (head,) = ScriptDirectory.from_config(cfg).get_heads()
            require(source.migrate() == head)
            evidence["migration_head"] = head
        with step(evidence, "test_only_verification"):
            fixture = seed(source, config)
            history = assessment(source)
        with step(evidence, "draft_hold_and_preview"):
            first = record(source, config, fixture)
            before = inspect_state(source, fixture, [first], head)
            require(assessment(source) == history and objects(storage) == original)
        key = secrets.token_bytes(32)
        with step(evidence, "encrypted_backup_a"):
            old = seal(source.dump(), {}, head, key)
        with step(evidence, "committed_reported_hold"):
            second = record(source, config, fixture, first)
        with step(evidence, "independent_reference"):
            requests = [first, second]
            trusted = inspect_state(source, fixture, requests, head)
            require(trusted.status == "REPORTED_HOLD" and assessment(source) == history)
            for table in PRIVACY[:4]:
                require(before.tables[table] == trusted.tables[table])
        with step(evidence, "encrypted_backup_b"):
            new = seal(source.dump(), {}, head, key)
        with step(evidence, "invalid_archives_refused"):
            reject_archives(new, key, head)

        def restore(name, envelope):
            own_database(rig, source, source_name)
            archive = verify(envelope, key, head)
            target = source.empty_sibling(name)
            own_database(rig, target, name)
            target.restore(archive.dump)
            return target

        with step(evidence, "earlier_state_restored"):
            earlier = restore(earlier_name, old)

            def read_old():
                own_database(rig, earlier, earlier_name)
                return inspect_state(earlier, fixture, [first], head)

            require(read_old() == before and before.status == "REVIEW_REQUIRED")
        calls = []

        def callback():
            calls.append(True)

        with step(evidence, "stale_start_refused"):
            auth_restore.refused(lambda: start(trusted, read_old, lambda: True, callback))
            require(not calls)
        with step(evidence, "current_state_restored"):
            current = restore(current_name, new)
            target_config = config.model_copy(update={"database_url": current.url})

            def read_current():
                own_database(rig, current, current_name)
                return inspect_state(current, fixture, requests, head)

            require(read_current() == trusted)
        with step(evidence, "immutable_history"):
            immutable(current)

        def authorize(request=second, **fault):
            return replay(current, target_config, fixture, request, **fault)

        with step(evidence, "tenant_and_grant_denials"):
            stale_policy = second.model_copy(update={"policy_pins": {}})
            for fault, status, code in (
                ({"wrong_org": True}, 403, "PRIVACY_ACCESS_DENIED"),
                ({"revoke": True}, 403, "PRIVACY_ACCESS_DENIED"),
                ({"request": first}, 409, "STALE_HOLD"),
                ({"request": stale_policy}, 409, "STALE_POLICY"),
            ):
                try:
                    start(trusted, read_current, lambda fault=fault: authorize(**fault), callback)
                except PrivacyError as exc:
                    require(exc.status == status and str(exc) == code)
                else:
                    raise ValueError("unexpected authorization")
                require(not calls)
        with step(evidence, "stale_inputs_refused"):
            auth_restore.refused(lambda: start(None, read_current, authorize, callback))
            for table in ("privacy_policy_drafts", "privacy_previews"):
                altered = Reference(
                    head, {**trusted.tables, table: "0" * 64}, trusted.status, trusted.due
                )
                auth_restore.refused(
                    lambda altered=altered: start(altered, read_current, authorize, callback)
                )
            auth_restore.refused(
                lambda: start(
                    trusted,
                    read_current,
                    authorize,
                    callback,
                    previous_receipt={"status": "PASS", "target": earlier_name},
                )
            )
            require(not calls)
        with step(evidence, "authorized_preview_replay"):
            start(trusted, read_current, authorize, callback)
            require(len(calls) == 1)
        with step(evidence, "repeat_verification"):
            start(trusted, read_current, authorize, callback)
            require(len(calls) == 2)
        with step(evidence, "unchanged_history_and_storage"):
            require(read_old() == before and read_current() == trusted)
            require(inspect_state(source, fixture, requests, head) == trusted)
            require(assessment(current) == history and objects(storage) == original)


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
    print("PRIVACY_RESTORE_REHEARSAL = " + ("PASS" if success else "FAIL"))
    return 0 if success else 1


if __name__ == "__main__":
    sys.exit(main())
