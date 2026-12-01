"""A-03/E04 direct HTTP acceptance; synthetic, migration-backed and not launch approval."""

import hashlib
import json
import re
import secrets
import uuid
from dataclasses import dataclass, field

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import func, select

from app.auth.service import AuthenticationService
from app.config import get_settings
from app.main import app
from app.models import (
    AuditEvent,
    Base,
    MembershipRole,
    OrganisationMembership,
    QuestionBankItemVersion,
    Role,
    User,
)
from app.models.enums import QuestionBankLifecycleStatus, RoleScope, UserStatus
from tests.test_authoritative_standards_postgresql_minio_integration import (
    configured as _configured,
)
from tests.test_authoritative_standards_postgresql_minio_integration import expert as _expert
from tests.test_authoritative_standards_postgresql_minio_integration import proof as _proof
from tests.test_expert_references_postgresql_integration import PASSWORD
from tests.test_lid_practice_postgresql_minio_integration import (
    _assignment,
    _candidate,
    _correct_option,
    _items,
    _prepare,
    _release_practice_result,
    _save,
    _score,
)
from tests.test_lid_practice_postgresql_minio_integration import practice as _practice
from tests.test_pilot_scope_contract import require_safe
from tests.test_result_release_api import registered_api_routes

configured = _configured
expert = _expert
proof = _proof
practice = _practice

EXCLUDED = (
    ("POST", "/api/v1/candidate/attempts/{attempt_id}/items/{binding_id}/audio-recordings"),
    ("GET", "/api/v1/candidate/attempts/{attempt_id}/items/{binding_id}/audio-evidence"),
    ("POST", "/api/v1/candidate/audio-recordings/{recording_id}/finalize"),
    ("GET", "/api/v1/candidate/audio-assets/{asset_id}/stream"),
    ("POST", "/api/v1/organisations/{organisation_id}/candidate-media/{asset_id}/transcriptions"),
    ("POST", "/api/v1/organisations/{organisation_id}/writing-executions"),
    ("POST", "/api/v1/organisations/{organisation_id}/speaking-executions"),
    ("POST", "/api/v1/platform/ai/workflow-versions/{version_id}/run"),
    ("POST", "/api/v1/organisations/{organisation_id}/certification-authorizations"),
    ("POST", "/api/v1/organisations/{organisation_id}/releases/{release_id}/certificate"),
    ("POST", "/api/v1/platform/question-bank/items"),
    ("POST", "/api/v1/platform/standards/lid/blueprints"),
)
PRIVATE_KEYS = {
    "correct_option_ids",
    "answer_key",
    "rights_holder",
    "licence_type",
    "basis_reference",
    "rights_decision_checksum",
    "legal_review_status",
    "storage_key",
    "password_hash",
    "access_token",
    "refresh_token",
}
DOMAIN_TABLES = (
    "candidate_exam_assignments",
    "candidate_exam_attempts",
    "candidate_response_revisions",
    "candidate_audio_recording_sessions",
    "candidate_media_assets",
    "ai_runs",
    "speech_transcription_jobs",
    "writing_execution_jobs",
    "speaking_execution_jobs",
    "certificate_records",
    "result_releases",
    "statements_of_results",
    "audit_events",
)


def public_response(value):
    if isinstance(value, dict):
        require_safe(not PRIVATE_KEYS.intersection(value), "PILOT_PRIVATE_RESPONSE_FIELD")
        for child in value.values():
            public_response(child)
    elif isinstance(value, list):
        for child in value:
            public_response(child)


@dataclass(repr=False)
class PrivateHTTP:
    source: object = field(repr=False)
    canary: str = field(default_factory=lambda: secrets.token_urlsafe(32), repr=False)
    last_cache: str | None = None

    def __getattr__(self, name):
        return getattr(self.source, name)

    def http(self, method, path, *, actor="creator", status=200, json=None, extra_headers=None):
        with TestClient(app, raise_server_exceptions=False) as client:
            response = client.request(
                method, path, headers=self.headers[actor] | (extra_headers or {}), json=json
            )
        expected = (status,) if isinstance(status, int) else status
        require_safe(
            response.status_code in expected,
            "PILOT_HTTP_STATUS_MISMATCH_"
            + method
            + "_"
            + str(response.status_code)
            + "_"
            + re.sub(r"[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}", "ID", path),
        )
        require_safe(self.canary.encode() not in response.content, "PILOT_HTTP_SECRET_ECHO")
        self.last_cache = response.headers.get("Cache-Control")
        try:
            body = response.json()
        except ValueError:
            pytest.fail("PILOT_HTTP_INVALID_JSON", pytrace=False)
        if (
            actor in {"candidate", "peer", "outsider"}
            and method == "GET"
            and path.startswith("/api/v1/candidate/")
        ):
            public_response(body)
            require_safe(self.last_cache == "no-store", "PILOT_CANDIDATE_CACHE_POLICY")
        return body


@dataclass(repr=False)
class ScopeGraph:
    http: PrivateHTTP = field(repr=False)
    practice: tuple = field(repr=False)
    prepared: dict = field(repr=False)


@pytest.fixture(scope="module")
def scope_graph(proof, practice):
    http = PrivateHTTP(proof)
    with proof.expert.factory() as session:
        email = "same-org-" + uuid.uuid4().hex + "@synthetic.fixture.invalid"
        user = User(email=email, normalized_email=email, status=UserStatus.ACTIVE)
        session.add(user)
        session.flush()
        AuthenticationService(proof.settings).set_password(session, user, PASSWORD)
        role = session.scalar(
            select(Role).where(Role.key == "EXAMINER", Role.scope == RoleScope.TENANT)
        )
        require_safe(role is not None, "PILOT_FIXTURE_ROLE_MISSING")
        member = OrganisationMembership(organisation_id=uuid.UUID(practice[0]), user_id=user.id)
        session.add(member)
        session.flush()
        session.add(MembershipRole(membership_id=member.id, role_id=role.id))
        session.commit()
    with TestClient(app) as client:
        response = client.post("/api/v1/auth/login", json={"email": email, "password": PASSWORD})
    require_safe(response.status_code == 200, "PILOT_FIXTURE_LOGIN_FAILED")
    proof.headers["peer"] = {
        "Authorization": "Bearer " + response.json()["access_token"],
        "X-PrufAI-Organisation-ID": practice[0],
    }
    prepared = _prepare(http, _assignment(http, practice))
    return ScopeGraph(http, practice, prepared)


@pytest.fixture
def profile(monkeypatch, scope_graph):
    # The canonical fixture created this fresh, guarded database through Alembic.
    url = scope_graph.http.expert.database_url
    monkeypatch.setenv("DATABASE_URL", url)
    monkeypatch.setenv("PRUFAI_DISPOSABLE_DATABASE", url.rsplit("/", 1)[1])
    monkeypatch.setenv("V1_PILOT_PROFILE", "BERLIN_LID_SYNTHETIC")
    get_settings.cache_clear()
    try:
        yield
    finally:
        get_settings.cache_clear()


def domain_fingerprint(http, tables=DOMAIN_TABLES):
    values = {}
    with http.expert.factory() as session:
        for name in tables:
            table = Base.metadata.tables[name]
            rows = [dict(row) for row in session.execute(select(table)).mappings()]
            values[name] = sorted(rows, key=lambda row: str(row.get("id", "")))
    return hashlib.sha256(json.dumps(values, sort_keys=True, default=str).encode()).hexdigest()


def audit_count(http, event, entity_id):
    with http.expert.factory() as session:
        return session.scalar(
            select(func.count())
            .select_from(AuditEvent)
            .where(AuditEvent.event_type == event, AuditEvent.entity_id == entity_id)
        )


@pytest.mark.parametrize("selected", ["BERLIN_LID_LOCKED", "BERLIN_LID_SYNTHETIC"])
@pytest.mark.parametrize("actor", ["candidate", "revoked", "creator"])
def test_authenticated_excluded_features_have_no_domain_side_effects(
    scope_graph, profile, monkeypatch, selected, actor
):
    monkeypatch.setenv("V1_PILOT_PROFILE", selected)
    get_settings.cache_clear()
    http = scope_graph.http
    # Establish the expected startup worker latch before the mutation witness.
    http.http("GET", "/api/v1/auth/me", actor=actor)
    before = domain_fingerprint(http)
    registered = {
        (method, route.path) for route in registered_api_routes(app) for method in route.methods
    }
    parameters = {
        name: str(uuid.uuid4())
        for name in ("recording_id", "asset_id", "version_id", "release_id", "binding_id")
    }
    parameters.update(
        organisation_id=scope_graph.practice[0], attempt_id=scope_graph.prepared["id"]
    )
    for method, template in EXCLUDED:
        assert (method, template) in registered
        payload = {"operation_id": str(uuid.uuid4()), "synthetic_private_probe": http.canary}
        response = http.http(
            method, template.format(**parameters), actor=actor, status=403, json=payload
        )
        require_safe(response == {"detail": "PILOT_SCOPE_DENIED"}, "PILOT_DENIAL_BODY")
        require_safe(http.last_cache == "no-store", "PILOT_DENIAL_CACHE")
    require_safe(domain_fingerprint(http) == before, "PILOT_EXCLUDED_DOMAIN_MUTATION")


def test_same_org_and_cross_tenant_release_history_stay_private(scope_graph, profile):
    http, practice = scope_graph.http, scope_graph.practice
    org = practice[0]
    candidates = []
    for _ in range(2):
        attempt = _prepare(http, _assignment(http, practice))["id"]
        state = _candidate(http, "POST", f"/exam-attempts/{attempt}/start")
        item = _items(state)[0]
        _save(http, attempt, item, _correct_option(item))
        _candidate(http, "POST", f"/exam-attempts/{attempt}/submit")
        run = _score(http, practice, attempt)
        candidates.append((attempt, item, run))

    def isolated_readers(attempt, result_id, release_id=None):
        for actor in ("peer", "outsider"):
            http.http("GET", f"/api/v1/candidate/results/{result_id}", actor=actor, status=404)
            require_safe(
                all(
                    row["attempt_id"] != attempt
                    for row in http.http("GET", "/api/v1/candidate/results", actor=actor)
                ),
                "PILOT_OTHER_CANDIDATE_RESULT_LIST",
            )
            if release_id:
                for suffix in ("", "/statement"):
                    http.http(
                        "GET",
                        f"/api/v1/candidate/releases/{release_id}{suffix}",
                        actor=actor,
                        status=404,
                    )

    immutable_answers = domain_fingerprint(http, ("candidate_response_revisions",))
    for ordinal, (attempt, item, run) in enumerate(candidates):
        rows = http.http("GET", f"/api/v1/organisations/{org}/exam-assignments", actor="revoked")
        result = next(
            record["result"]
            for row in rows
            for record in row["attempts"]
            if record["id"] == attempt
        )
        isolated_readers(attempt, result["id"])
        before_denials = domain_fingerprint(http)
        for actor in ("peer", "outsider"):
            http.http(
                "POST",
                f"/api/v1/organisations/{org}/result-versions/{result['version_id']}/release",
                actor=actor,
                status=403,
                json={"operation_id": str(uuid.uuid4())},
            )
        require_safe(domain_fingerprint(http) == before_denials, "PILOT_RELEASE_DENIAL_MUTATED")
        release = str(_release_practice_result(http, org, attempt, run))
        owner = f"/releases/{release}"
        require_safe(
            _candidate(http, "GET", owner).get("result") is not None,
            "PILOT_OWNER_RELEASE_NOT_VISIBLE",
        )
        operation = str(uuid.uuid4())
        statement_path = f"/api/v1/organisations/{org}/releases/{release}/statement"
        first = http.http("POST", statement_path, actor="revoked", json={"operation_id": operation})
        repeated = http.http(
            "POST", statement_path, actor="revoked", json={"operation_id": operation}
        )
        require_safe(first == repeated, "PILOT_STATEMENT_REPLAY_CHANGED")
        require_safe(
            audit_count(http, "statement.created", first["id"]) == 1,
            "PILOT_DUPLICATED_STATEMENT_AUDIT",
        )
        require_safe(
            _candidate(http, "GET", owner + "/statement")["currently_valid"],
            "PILOT_OWNER_STATEMENT_NOT_VISIBLE",
        )
        isolated_readers(attempt, result["id"], release)
        if ordinal == 0:
            path = f"/api/v1/organisations/{org}/releases/{release}/revoke"
            payload = {
                "reason": "SYNTHETIC acceptance revocation",
                "operation_id": str(uuid.uuid4()),
            }
            one = http.http("POST", path, actor="revoked", json=payload)
            two = http.http("POST", path, actor="revoked", json=payload)
            require_safe(one == two, "PILOT_REVOCATION_REPLAY_CHANGED")
            require_safe(
                audit_count(http, "result.release_revoked", release) == 1,
                "PILOT_DUPLICATED_REVOCATION_AUDIT",
            )
            metadata = _candidate(http, "GET", owner)
            require_safe(
                metadata.get("result") is None and not metadata.get("statements"),
                "PILOT_REVOKED_OUTCOME_DISCLOSED",
            )
        else:
            # A synthetic source withdrawal is committed in this disposable database.
            # The other tests only inspect global exclusions and do not depend on form eligibility.
            with http.expert.factory() as session:
                version = session.get(QuestionBankItemVersion, uuid.UUID(item["item_version_id"]))
                require_safe(version is not None, "PILOT_WITHDRAWAL_FIXTURE_MISSING")
                version.status = QuestionBankLifecycleStatus.RETIRED
                session.commit()
            _candidate(http, "GET", owner, status=404)
        _candidate(http, "GET", owner + "/statement", status=404)
        _candidate(http, "GET", f"/results/{result['id']}", status=404)
        _candidate(
            http,
            "GET",
            f"/exam-attempts/{attempt}/lid-practice-result",
            status=404 if ordinal == 0 else 403,
        )
        isolated_readers(attempt, result["id"], release)

    require_safe(
        domain_fingerprint(http, ("candidate_response_revisions",)) == immutable_answers,
        "PILOT_RELEASE_HISTORY_REWROTE_ANSWERS",
    )
