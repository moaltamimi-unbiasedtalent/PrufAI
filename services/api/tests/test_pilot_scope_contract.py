"""Source-derived pilot route contract, not editorial or launch authorization."""

import asyncio
import re
import uuid
from types import SimpleNamespace

import pytest
from fastapi import Depends, FastAPI, HTTPException, Request
from fastapi.testclient import TestClient

from app import pilot
from app.auth.api import get_principal
from app.db import get_db_session
from app.main import app
from tests.test_result_release_api import registered_api_routes

# Deliberate reviewed contract: additions require an explicit policy/test decision.
# Do not derive expected permissions from the implementation under test.
REVIEWED_ALLOWED = frozenset(
    tuple(line.split(" ", 1))
    for line in """DELETE /api/v1/auth/sessions/{session_id}
GET /api/v1/auth/csrf
GET /api/v1/auth/enrollment
GET /api/v1/auth/me
GET /api/v1/auth/sessions
GET /api/v1/candidate/exam-assignments
GET /api/v1/candidate/exam-assignments/{assignment_id}
GET /api/v1/candidate/exam-attempts/{attempt_id}
GET /api/v1/candidate/exam-attempts/{attempt_id}/lid-practice-result
GET /api/v1/candidate/exam-attempts/{attempt_id}/lid-practice-result/status
GET /api/v1/candidate/exam-attempts/{attempt_id}/runtime
GET /api/v1/candidate/exam-attempts/{attempt_id}/writer
GET /api/v1/candidate/releases
GET /api/v1/candidate/releases/{release_id}
GET /api/v1/candidate/releases/{release_id}/statement
GET /api/v1/candidate/results
GET /api/v1/candidate/results/{result_id}
GET /api/v1/organisations/{organisation_id}/exam-assignment-options
GET /api/v1/organisations/{organisation_id}/exam-assignments
GET /api/v1/organisations/{organisation_id}/releases
GET /api/v1/organisations/{organisation_id}/releases/{release_id}
GET /api/v1/organisations/{organisation_id}/results/{result_id}
GET /api/v1/organisations/{organisation_id}/results/{result_id}/versions
GET /api/v1/organisations/{organisation_id}/scoring-runs/{run_id}
GET /api/v1/platform/control-center/audit
GET /api/v1/platform/control-center/organisations
GET /api/v1/platform/control-center/overview
GET /api/v1/platform/control-center/source-registry
GET /api/v1/platform/control-center/system
GET /api/v1/platform/standards/lid/blueprints
GET /api/v1/platform/standards/lid/blueprints/{version_id}
GET /api/v1/platform/standards/lid/sources
GET /health
GET /ready
POST /api/v1/auth/invitations/accept
POST /api/v1/auth/login
POST /api/v1/auth/logout
POST /api/v1/auth/password-reset/confirm
POST /api/v1/auth/password-reset/request
POST /api/v1/auth/refresh
POST /api/v1/candidate/exam-assignments/{assignment_id}/attempts
POST /api/v1/candidate/exam-attempts/{attempt_id}/heartbeat
POST /api/v1/candidate/exam-attempts/{attempt_id}/navigate
POST /api/v1/candidate/exam-attempts/{attempt_id}/start
POST /api/v1/candidate/exam-attempts/{attempt_id}/submit
POST /api/v1/candidate/exam-attempts/{attempt_id}/writer
POST /api/v1/organisations/{organisation_id}/exam-assignments
POST /api/v1/organisations/{organisation_id}/exam-assignments/{assignment_id}/cancel
POST /api/v1/organisations/{organisation_id}/exam-attempts/{attempt_id}/score
POST /api/v1/organisations/{organisation_id}/invitations
POST /api/v1/organisations/{organisation_id}/releases/{release_id}/revoke
POST /api/v1/organisations/{organisation_id}/releases/{release_id}/statement
POST /api/v1/organisations/{organisation_id}/result-versions/{version_id}/approve
POST /api/v1/organisations/{organisation_id}/result-versions/{version_id}/reject
POST /api/v1/organisations/{organisation_id}/result-versions/{version_id}/release
POST /api/v1/organisations/{organisation_id}/result-versions/{version_id}/request-review
PUT /api/v1/candidate/exam-attempts/{attempt_id}/responses/{binding_id}
""".splitlines()
    if line
)
ROUTES = registered_api_routes(app)
DENIED_ROUTES = [
    (method, route.path)
    for route in ROUTES
    for method in sorted(route.methods)
    if (method, route.path) not in REVIEWED_ALLOWED
]


def require_safe(condition, category):
    # Never attach response text, request payloads, headers or opaque exceptions.
    if not condition:
        pytest.fail(category, pytrace=False)


def test_registered_routes_and_reviewed_pilot_allowlist_agree():
    actual = {(method, path) for method, paths in pilot._ALLOWED.items() for path in paths}
    registered = {(method, route.path) for route in ROUTES for method in route.methods}
    assert actual == REVIEWED_ALLOWED
    assert REVIEWED_ALLOWED <= registered
    assert len(registered) == sum(len(route.methods) for route in ROUTES)
    assert DENIED_ROUTES


@pytest.mark.parametrize("profile", ["BERLIN_LID_LOCKED", "BERLIN_LID_SYNTHETIC"])
@pytest.mark.parametrize("method,path", DENIED_ROUTES, ids=lambda value: value)
def test_every_registered_excluded_binding_is_denied_before_private_dependencies(
    monkeypatch, profile, method, path
):
    monkeypatch.setattr(pilot, "get_settings", lambda: SimpleNamespace(v1_pilot_profile=profile))
    touched = []

    def forbidden_dependency():
        touched.append(True)
        raise AssertionError("Excluded route reached a private dependency")

    previous = app.dependency_overrides.copy()
    app.dependency_overrides.update(
        {get_principal: forbidden_dependency, get_db_session: forbidden_dependency}
    )
    target = re.sub(r"\{[^}]+\}", str(uuid.uuid4()), path)
    client = TestClient(app)  # No lifespan or service startup: route-contract unit proof only.
    try:
        response = client.request(method, target, json={})
        require_safe(response.status_code == 403, "PILOT_CONTRACT_STATUS_MISMATCH")
        require_safe(response.json() == {"detail": pilot.DENIED}, "PILOT_CONTRACT_BODY_MISMATCH")
        require_safe(response.headers.get("Cache-Control") == "no-store", "PILOT_CONTRACT_CACHE")
        require_safe(not touched, "PILOT_CONTRACT_PRIVATE_DEPENDENCY_REACHED")
    finally:
        client.close()
        app.dependency_overrides.clear()
        app.dependency_overrides.update(previous)


@pytest.mark.parametrize("method,path", sorted(REVIEWED_ALLOWED))
def test_reviewed_allowlist_does_not_replace_existing_authorization(monkeypatch, method, path):
    monkeypatch.setattr(
        pilot, "get_settings", lambda: SimpleNamespace(v1_pilot_profile="BERLIN_LID_SYNTHETIC")
    )
    # Passing this policy dependency grants no tenant, session or release authority.
    request = Request({"type": "http", "method": method, "route": SimpleNamespace(path=path)})
    assert asyncio.run(pilot.enforce_route(request)) is None


@pytest.mark.parametrize("profile", ["BERLIN_LID_LOCKED", "BERLIN_LID_SYNTHETIC"])
def test_unknown_registered_routes_and_unreviewed_methods_fail_closed(monkeypatch, profile):
    monkeypatch.setattr(pilot, "get_settings", lambda: SimpleNamespace(v1_pilot_profile=profile))
    calls = []
    probe = FastAPI(dependencies=[Depends(pilot.enforce_route)])

    @probe.api_route(
        "/api/v1/synthetic-unreviewed", methods=["GET", "POST", "PUT", "PATCH", "DELETE"]
    )
    def unreviewed():
        calls.append(True)
        return {"executed": True}

    client = TestClient(probe)
    try:
        for method in ("GET", "POST", "PUT", "PATCH", "DELETE"):
            response = client.request(method, "/api/v1/synthetic-unreviewed", json={})
            require_safe(response.status_code == 403, "PILOT_UNKNOWN_ROUTE_ALLOWED")
        assert calls == []
        request = Request(
            {"type": "http", "method": "PATCH", "route": SimpleNamespace(path="/health")}
        )
        with pytest.raises(HTTPException) as error:
            asyncio.run(pilot.enforce_route(request))
        assert error.value.status_code == 403
        # Deliberately disabled-policy control proves the execution detector is effective.
        monkeypatch.setattr(
            pilot, "get_settings", lambda: SimpleNamespace(v1_pilot_profile="DISABLED")
        )
        assert client.get("/api/v1/synthetic-unreviewed").status_code == 200
        assert calls == [True]
    finally:
        client.close()


def test_safe_test_diagnostics_do_not_repeat_opaque_payloads():
    import secrets
    from io import StringIO

    secret = secrets.token_urlsafe(32)
    private = StringIO()
    private.write(secret)  # Deliberately unsafe, private detector control.
    assert secret in private.getvalue()
    with pytest.raises(pytest.fail.Exception) as failure:
        require_safe(False, "PILOT_CONTRACT_FIXED_DIAGNOSTIC")
    rendered = str(failure.value)
    assert rendered == "PILOT_CONTRACT_FIXED_DIAGNOSTIC"
    assert secret not in rendered
