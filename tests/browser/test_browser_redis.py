"""Offline selector checks plus two test-owned, throwaway Redis instances."""

from __future__ import annotations

import json
import re
import secrets
import subprocess
import sys
import time
from contextlib import contextmanager
from typing import Iterator
from unittest.mock import patch

import pytest
from app.auth.security import RedisRateLimiter, rate_limit_key
from redis.exceptions import RedisError

from scripts import browser_redis as fixtures

OWNER = "prufai_eval2_browser_" + secrets.token_hex(16)
ACQUISITION = fixtures.LABEL + ".acquisition"
UNVERIFIED = "Browser Redis cleanup unverified"
FIXTURE_ERRORS = (
    OSError,
    subprocess.SubprocessError,
    RedisError,
    ValueError,
    LookupError,
    TypeError,
    AttributeError,
    RuntimeError,
)
BINDINGS = {"6379/tcp": [{"HostIp": "127.0.0.1", "HostPort": ""}]}


def _identity(raw: bytes) -> str:
    if not re.fullmatch(rb"[0-9a-f]{64}\n?", raw):
        raise ValueError("Browser Redis identity unavailable")
    return raw.decode("ascii").strip()


def _lookup(name: str, owner: str) -> bytes:
    return fixtures.docker(
        "ps",
        "-aq",
        "--no-trunc",
        "--filter",
        f"name=^/{name}$",
        "--filter",
        f"label={fixtures.LABEL}={owner}",
        "--filter",
        f"label={ACQUISITION}={name}",
    )


def _matches(name: str, owner: str, cid: str, *, starting: bool) -> bool:
    # Never inspect a name or trust a partial ID from the launch response.
    info = fixtures.inspect_container(cid)
    config, host = info["Config"], info["HostConfig"]
    return bool(
        info["Id"] == cid
        and info["Name"] == "/" + name
        and config["Image"] == fixtures.IMAGE
        and config["Labels"][fixtures.LABEL] == owner
        and config["Labels"][ACQUISITION] == name
        and host["AutoRemove"] is True
        and host["Tmpfs"] == {"/data": ""}
        and host["PortBindings"] == BINDINGS
        and host["NetworkMode"] in ("bridge", "default")
        and not host.get("Binds")
        and not host.get("Mounts")
        and not info.get("Mounts")
        and not host.get("VolumesFrom")
        and not host.get("PublishAllPorts")
        and not host.get("Privileged")
        and (not starting or info["State"]["Status"] == "created")
    )


def _cleanup(name: str, owner: str, expected: str | None) -> str | None:
    # A missing row does not rule out a late create. Never guess an ID or retry.
    reason = "LOOKUP_FAILED"
    try:
        matches = _lookup(name, owner)
        if not matches:
            return "NO_MATCH"
        if len(matches.splitlines()) > 1:
            return "MULTIPLE_MATCHES"
        reason = "INVALID_ID"
        cid = _identity(matches)
        if expected is not None and cid != expected:
            return "IDENTITY_MISMATCH"
        reason = "INSPECT_FAILED"
        if not _matches(name, owner, cid, starting=False):
            return "OWNERSHIP_REFUSED"
        reason = "REMOVE_FAILED"
        removed = fixtures.docker("rm", "--force", cid)
        reason = "ACK_MISMATCH"
        if _identity(removed) != cid:
            return reason
        reason = "ABSENCE_CHECK_FAILED"
        if fixtures.docker("ps", "-aq", "--no-trunc", "--filter", f"id={cid}") != b"":
            return "STILL_PRESENT"
    except FIXTURE_ERRORS:
        return reason
    return None


@contextmanager
def service(role: str) -> Iterator[str]:
    tag = {"regression": "REGRESSION", "practice": "PRACTICE"}.get(role)
    if tag is None:
        raise ValueError("Browser Redis role invalid")
    diagnostic = f"Browser Redis fixture role={tag} phase="
    owner = f"{OWNER}-{role}"
    name = "prufai-redis-" + secrets.token_hex(16)
    container: str | None = None
    failure: BaseException | None = None
    problem: BaseException | None = None
    try:
        try:
            # A late create cannot start Redis. Acquire a verified ID before starting.
            phase = "CREATE"
            container = _identity(
                fixtures.docker(
                    "create",
                    "--rm",
                    "--name",
                    name,
                    "--label",
                    f"{fixtures.LABEL}={owner}",
                    "--label",
                    f"{ACQUISITION}={name}",
                    "--tmpfs",
                    "/data",
                    "--publish",
                    "127.0.0.1::6379",
                    fixtures.IMAGE,
                )
            )
            phase = "LOOKUP"
            if _identity(_lookup(name, owner)) != container:
                raise ValueError
            phase = "INSPECT"
            if not _matches(name, owner, container, starting=True):
                raise ValueError
            phase = "START"
            if _identity(fixtures.docker("start", container)) != container:
                raise ValueError("Browser Redis start identity changed")
            # Only wait for the newly launched service, never retry a journey.
            phase = "READINESS"
            deadline = time.monotonic() + 15
            while True:
                try:
                    fixtures.inspect_fixture(OWNER, role, container)
                    break
                except (RedisError, subprocess.CalledProcessError, fixtures.FixtureNotReady):
                    if time.monotonic() >= deadline:
                        raise
        except subprocess.TimeoutExpired as exc:
            problem = subprocess.TimeoutExpired(diagnostic + phase, exc.timeout)
        except subprocess.CalledProcessError as exc:
            problem = subprocess.CalledProcessError(exc.returncode, diagnostic + phase)
        except KeyboardInterrupt:
            problem = KeyboardInterrupt(diagnostic + phase)
        except FIXTURE_ERRORS:
            problem = RuntimeError(diagnostic + phase)
        # Discard the original Docker exception, including its command and captured streams.
        if problem is not None:
            raise problem
        assert container is not None
        yield container
    except BaseException as exc:
        failure = exc
        raise
    finally:
        try:
            reason = _cleanup(name, owner, container)
        except KeyboardInterrupt:
            # Leave the handler before propagating a fresh, sanitized interrupt.
            reason = "INTERRUPTED"
        if reason is not None:
            message = f"{UNVERIFIED} role={tag} reason={reason}"
            if failure is None:
                if reason == "INTERRUPTED":
                    raise KeyboardInterrupt(message)
                raise RuntimeError(message)
            failure.add_note(message)


def test_dedicated_budgets_and_cleanup() -> None:
    with service("regression") as first, service("practice") as second:

        def select(phase: str, pin: str = "") -> str:
            return fixtures.select(OWNER, first, second, phase, pin)

        pin = select("pin")
        a = select("initial", pin)
        key = rate_limit_key("refresh", "127.0.0.1")
        before = RedisRateLimiter(f"redis://127.0.0.1:{a}/0")
        assert all(before.allow(key, 120, 300) for _ in range(120))
        assert not before.allow(key, 120, 300)
        ttl = before.client.pttl(key)
        assert isinstance(ttl, int) and 0 < ttl <= 300_000
        assert select("regression", pin) == a
        b = select("enter", pin)
        assert a != b
        after = RedisRateLimiter(f"redis://127.0.0.1:{b}/0")
        assert after.client.get(key) is None
        assert after.allow(key, 120, 300)
        assert not before.allow(key, 120, 300)
        remaining = before.client.pttl(key)
        assert isinstance(remaining, int) and 0 < remaining <= ttl
        assert before.client.get(key) == "122"
        # Ordinary restarts and repeated group setup select the same live backend.
        for _ in range(2):
            assert select("practice", pin) == b
            assert after.client.get(key) == "1"
        with pytest.raises(ValueError):
            select("enter", pin)  # unexpectedly populated at first handoff
        with pytest.raises(ValueError):
            select("pin")
        with pytest.raises(ValueError):
            fixtures.select("foreign", first, second, "practice", pin)
        with pytest.raises(ValueError):
            fixtures.select(OWNER, first, first, "practice", pin)
        with pytest.raises(ValueError):
            fixtures.select(OWNER, second, first, "practice", pin)
        before.client.close()
        after.client.close()
    assert not fixtures.docker("ps", "-aq", "--filter", f"id={first}").strip()
    assert not fixtures.docker("ps", "-aq", "--filter", f"id={second}").strip()


def test_failure_cleanup() -> None:
    with pytest.raises(RuntimeError, match="forced"):
        with service("practice") as container:
            raise RuntimeError("forced")
    assert not fixtures.docker("ps", "-aq", "--filter", f"id={container}").strip()


def test_identity_change_and_port_alias() -> None:
    first = fixtures.Fixture("a", 10001, "a", True)
    second = fixtures.Fixture("b", 10002, "b", True)
    with patch.object(fixtures, "inspect_fixture", side_effect=[first, second]):
        pin = fixtures.select(OWNER, "a", "b", "pin", "")
    for invalid in (
        fixtures.Fixture("b", 10001, "b", True),
        fixtures.Fixture("b", 10002, "a", True),
        fixtures.Fixture("b", 10002, "restarted", True),
        fixtures.Fixture("b", 10003, "b", True),
    ):
        with patch.object(fixtures, "inspect_fixture", side_effect=[first, invalid]):
            with pytest.raises(ValueError):
                fixtures.select(OWNER, "a", "b", "practice", pin)


def test_unavailable_and_redaction(
    monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    sentinel = secrets.token_hex(16)
    monkeypatch.setenv("DATABASE_URL", f"postgresql+psycopg://prufai@127.0.0.1:55438/{OWNER}")
    monkeypatch.setenv("PRUFAI_DISPOSABLE_DATABASE", OWNER)
    monkeypatch.setenv("PRUFAI_REDIS_REGRESSION_ID", "a" * 64)
    monkeypatch.setenv("PRUFAI_REDIS_PRACTICE_ID", "b" * 64)
    monkeypatch.setattr(sys, "argv", ["browser_redis.py", "pin", ""])
    with patch.object(fixtures, "inspect_fixture", side_effect=RedisError(sentinel)):
        assert fixtures.main() == 1
    assert capsys.readouterr() == ("", "Browser Redis fixture unavailable\n")


def test_hosted_binding_and_replacement(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("DATABASE_URL", "postgresql+psycopg://prufai@localhost:5432/prufai_browser")
    monkeypatch.setenv("PRUFAI_DISPOSABLE_DATABASE", "prufai_browser")
    monkeypatch.setenv("GITHUB_RUN_ID", "501")
    monkeypatch.setenv("GITHUB_RUN_ATTEMPT", "2")
    monkeypatch.setenv("GITHUB_ACTIONS", "true")
    monkeypatch.setenv("CI", "true")
    monkeypatch.setenv("PRUFAI_REDIS_REGRESSION_ID", "a" * 64)
    monkeypatch.setenv("PRUFAI_REDIS_PRACTICE_ID", "b" * 64)
    monkeypatch.setattr(sys, "argv", ["browser_redis.py", "pin", ""])
    with (
        patch("sys.platform", "linux"),
        patch.object(fixtures, "select", return_value="pin") as call,
    ):
        assert fixtures.main() == 0
    call.assert_called_once_with("501-2", "a" * 64, "b" * 64, "pin", "")


def test_refuse_unverified_ports_and_identity() -> None:
    container = "a" * 64
    info = {
        "Id": container,
        "State": {"Running": True},
        "Config": {"Image": fixtures.IMAGE, "Labels": {fixtures.LABEL: f"{OWNER}-practice"}},
        "NetworkSettings": {"Ports": {"6379/tcp": [{"HostIp": "0.0.0.0", "HostPort": "6400"}]}},
    }
    with patch.object(fixtures, "docker", return_value=json.dumps([info]).encode()):
        with pytest.raises(ValueError):
            fixtures.inspect_fixture(OWNER, "practice", container)
    info["NetworkSettings"] = {"Ports": {"6379/tcp": [{"HostIp": "127.0.0.1", "HostPort": "6400"}]}}
    with (
        patch.object(
            fixtures, "docker", side_effect=[json.dumps([info]).encode(), b"run_id:" + b"a" * 40]
        ),
        patch.object(fixtures, "Redis") as redis,
    ):
        redis.return_value.__enter__.return_value.info.return_value = {"run_id": "b" * 40}
        with pytest.raises(ValueError):
            fixtures.inspect_fixture(OWNER, "practice", container)


def _record(name: str, role: str, cid: str) -> dict[str, object]:
    return {
        "Id": cid,
        "Name": "/" + name,
        "Config": {
            "Image": fixtures.IMAGE,
            "Labels": {fixtures.LABEL: f"{OWNER}-{role}", ACQUISITION: name},
        },
        "State": {"Status": "created"},
        "HostConfig": {
            "AutoRemove": True,
            "Tmpfs": {"/data": ""},
            "PortBindings": BINDINGS,
            "NetworkMode": "bridge",
        },
    }


@pytest.mark.parametrize("role", ["regression", "practice"])
@pytest.mark.parametrize("phase", ["CREATE", "LOOKUP", "INSPECT", "START", "READINESS"])
def test_lost_response(role: str, phase: str) -> None:
    nonce, cid, marker = secrets.token_hex(16), secrets.token_hex(32), secrets.token_hex(16)
    name = "prufai-redis-" + nonce
    info = json.dumps([_record(name, role, cid)]).encode()
    fault = subprocess.TimeoutExpired(marker, 5, output=marker.encode(), stderr=marker.encode())
    acquisition: list[object] = [cid.encode(), cid.encode(), info, cid.encode()]
    pos = ["CREATE", "LOOKUP", "INSPECT", "START", "READINESS"].index(phase)
    responses = acquisition[:pos]
    if phase != "READINESS":
        responses.append(fault)
    responses.extend([cid.encode(), info, cid.encode(), b""])
    with (
        patch.object(secrets, "token_hex", return_value=nonce),
        patch.object(fixtures, "docker", side_effect=responses) as docker,
        patch.object(fixtures, "inspect_fixture", side_effect=fault),
        pytest.raises(subprocess.TimeoutExpired) as failure,
    ):
        with service(role):
            pytest.fail("unverified service yielded")
    exc = failure.value
    assert exc.cmd == f"Browser Redis fixture role={role.upper()} phase={phase}"
    assert exc.timeout == 5 and exc.output is None and exc.stderr is None
    assert exc.__context__ is None and not getattr(exc, "__notes__", [])
    calls = [c.args for c in docker.call_args_list]
    assert [c[0] for c in calls] == ["create", "ps", "container", "start"][: pos + 1] + [
        "ps",
        "container",
        "rm",
        "ps",
    ]
    assert calls[-2] == ("rm", "--force", cid)
    assert calls[-1][-1] == f"id={cid}"


@pytest.mark.parametrize(
    "fault",
    ["owner", "acquisition", "name", "image", "port", "bind", "mount", "network", "id", "status"],
)
def test_unsafe_fixture_refused(fault: str) -> None:
    nonce, cid = secrets.token_hex(16), secrets.token_hex(32)
    info = json.loads(json.dumps(_record("prufai-redis-" + nonce, "practice", cid)))
    config, host = info["Config"], info["HostConfig"]
    if fault == "owner":
        config["Labels"][fixtures.LABEL] = "foreign"
    elif fault == "acquisition":
        del config["Labels"][ACQUISITION]
    elif fault == "name":
        info["Name"] = "/foreign"
    elif fault == "image":
        config["Image"] = "other"
    elif fault == "port":
        host["PortBindings"]["6379/tcp"][0]["HostIp"] = "0.0.0.0"
    elif fault == "bind":
        host["Binds"] = ["/elsewhere"]
    elif fault == "mount":
        info["Mounts"] = [{"Type": "volume"}]
    elif fault == "network":
        host["NetworkMode"] = "host"
    elif fault == "id":
        info["Id"] = "0" * 64 if cid != "0" * 64 else "f" * 64
    else:
        info["State"]["Status"] = "running"
    row = json.dumps([info]).encode()
    lookup = [cid.encode(), row]
    with (
        patch.object(secrets, "token_hex", return_value=nonce),
        patch.object(
            fixtures, "docker", side_effect=[cid.encode(), *lookup, *lookup, cid.encode(), b""]
        ) as docker,
        pytest.raises(RuntimeError, match="role=PRACTICE phase=INSPECT"),
    ):
        with service("practice"):
            pytest.fail("wrong metadata accepted")
    ops = [call.args[0] for call in docker.call_args_list]
    assert "start" not in ops
    # A running, positively identified service can still be cleaned up.
    assert ("rm" in ops) == (fault == "status")


@pytest.mark.parametrize(
    "reason",
    [
        "LOOKUP_FAILED",
        "NO_MATCH",
        "MULTIPLE_MATCHES",
        "INVALID_ID",
        "IDENTITY_MISMATCH",
        "INSPECT_FAILED",
        "OWNERSHIP_REFUSED",
        "REMOVE_FAILED",
        "ACK_MISMATCH",
        "ABSENCE_CHECK_FAILED",
        "STILL_PRESENT",
    ],
)
def test_unverified_cleanup_preserves_primary(reason: str) -> None:
    nonce, cid = secrets.token_hex(16), secrets.token_hex(32).encode()
    info = json.dumps([_record("prufai-redis-" + nonce, "regression", cid.decode())]).encode()
    error = subprocess.CalledProcessError(1, secrets.token_hex(16))
    other = b"0" * 64 if cid != b"0" * 64 else b"f" * 64
    replies: dict[str, list[object]] = {
        "LOOKUP_FAILED": [error],
        "NO_MATCH": [b""],
        "MULTIPLE_MATCHES": [cid + b"\n" + other],
        "INVALID_ID": [cid[:12]],
        "IDENTITY_MISMATCH": [other],
        "INSPECT_FAILED": [cid, error],
        "OWNERSHIP_REFUSED": [cid, info.replace(cid, other)],
        "REMOVE_FAILED": [cid, info, error],
        "ACK_MISMATCH": [cid, info, other],
        "ABSENCE_CHECK_FAILED": [cid, info, cid, error],
        "STILL_PRESENT": [cid, info, cid, cid],
    }
    primary = RuntimeError("forced")
    with (
        patch.object(secrets, "token_hex", return_value=nonce),
        patch.object(
            fixtures, "docker", side_effect=[cid, cid, info, cid, *replies[reason]]
        ) as docker,
        patch.object(fixtures, "inspect_fixture"),
        pytest.raises(RuntimeError) as failure,
    ):
        with service("regression"):
            raise primary
    assert failure.value is primary
    assert primary.__notes__ == [f"{UNVERIFIED} role=REGRESSION reason={reason}"]
    assert docker.call_count == 4 + len(replies[reason])


def test_interrupted_second_acquisition() -> None:
    a, b = secrets.token_hex(16), secrets.token_hex(16)
    x, y = b"a" * 64, b"b" * 64
    first = json.dumps([_record("prufai-redis-" + a, "regression", x.decode())]).encode()
    second = json.dumps([_record("prufai-redis-" + b, "practice", y.decode())]).encode()
    replies = [x, x, first, x, KeyboardInterrupt(), y, second, y, b"", x, first, x, b""]
    with (
        patch.object(secrets, "token_hex", side_effect=[a, b]),
        patch.object(fixtures, "docker", side_effect=replies) as docker,
        patch.object(fixtures, "inspect_fixture"),
        pytest.raises(KeyboardInterrupt, match="role=PRACTICE phase=CREATE"),
    ):
        with service("regression"), service("practice"):
            pytest.fail("interrupted service yielded")
    assert [call.args for call in docker.call_args_list if call.args[0] == "rm"] == [
        ("rm", "--force", y.decode()),
        ("rm", "--force", x.decode()),
    ]


@pytest.mark.parametrize("lookup", [b"", b"a" * 12, b"b" * 64, b"a" * 64 + b"\n" + b"b" * 64])
def test_untrusted_lookup_never_starts_or_removes(lookup: bytes) -> None:
    with (
        patch.object(fixtures, "docker", side_effect=[b"a" * 64, lookup, lookup]) as docker,
        pytest.raises(RuntimeError, match="role=REGRESSION phase=LOOKUP") as failure,
    ):
        with service("regression"):
            pytest.fail("unverified service yielded")
    assert [call.args[0] for call in docker.call_args_list] == ["create", "ps", "ps"]
    assert len(failure.value.__notes__) == 1


def test_late_creation_cannot_be_confirmed() -> None:
    with (
        patch.object(
            fixtures, "docker", side_effect=[subprocess.TimeoutExpired("private", 5), b""]
        ) as docker,
        pytest.raises(subprocess.TimeoutExpired) as failure,
    ):
        with service("practice"):
            pytest.fail("unverified service yielded")
    assert [call.args[0] for call in docker.call_args_list] == ["create", "ps"]
    assert failure.value.__notes__ == [f"{UNVERIFIED} role=PRACTICE reason=NO_MATCH"]


@pytest.mark.parametrize("field", ["Id", "Name", fixtures.LABEL, ACQUISITION])
@pytest.mark.parametrize("expected_last", [False, True])
@pytest.mark.parametrize("phase", ["startup", "cleanup"])
def test_conflicting_inspection_fields(field: str, expected_last: bool, phase: str) -> None:
    nonce, cid = secrets.token_hex(16), secrets.token_hex(32)
    name = "prufai-redis-" + nonce
    owner = f"{OWNER}-practice"
    values = {"Id": cid, "Name": "/" + name, fixtures.LABEL: owner, ACQUISITION: name}
    row = json.dumps([_record(name, "practice", cid)])
    expected = f"{json.dumps(field)}: {json.dumps(values[field])}"
    other = f"{json.dumps(field)}: {json.dumps('0' * 64)}"
    assert row.count(expected) == 1
    pair = [other, expected] if expected_last else [expected, other]
    ambiguous = row.replace(expected, ", ".join(pair)).encode()
    full_id = cid.encode()
    if phase == "startup":
        # Only the fresh, unambiguous cleanup inspection may authorize removal.
        replies = [full_id, full_id, ambiguous, full_id, row.encode(), full_id, b""]
        operations = ["create", "ps", "container", "ps", "container", "rm", "ps"]
        message = "Browser Redis fixture role=PRACTICE phase=INSPECT"
    else:
        replies = [full_id, full_id, row.encode(), full_id, full_id, ambiguous]
        operations = ["create", "ps", "container", "start", "ps", "container"]
        message = f"{UNVERIFIED} role=PRACTICE reason=INSPECT_FAILED"

    with (
        patch.object(secrets, "token_hex", return_value=nonce),
        patch.object(fixtures, "docker", side_effect=replies) as docker,
        patch.object(fixtures, "inspect_fixture"),
        pytest.raises(RuntimeError) as failure,
    ):
        with service("practice"):
            assert phase == "cleanup"
    assert str(failure.value) == message
    assert failure.value.__context__ is None
    assert [call.args[0] for call in docker.call_args_list] == operations


def test_identical_repeated_nested_field_refused() -> None:
    row = json.dumps([_record("fixture", "practice", "a" * 64)])
    repeated = row.replace('"HostPort": ""', '"HostPort": "", "HostPort": ""')
    assert repeated != row
    with patch.object(fixtures, "docker", return_value=repeated.encode()):
        with pytest.raises(ValueError):
            _matches("fixture", f"{OWNER}-practice", "a" * 64, starting=True)


@pytest.mark.parametrize("primary", ["body", "acquisition", "none"])
@pytest.mark.parametrize("step", ["lookup", "inspect", "remove", "absence"])
def test_cleanup_interruption(primary: str, step: str) -> None:
    nonce, cid, marker = secrets.token_hex(16), secrets.token_hex(32), secrets.token_hex(16)
    row = json.dumps([_record("prufai-redis-" + nonce, "regression", cid)]).encode()
    full_id = cid.encode()
    body_error = RuntimeError("forced")
    acquisition: list[object] = [full_id, full_id, row, full_id]
    if primary == "acquisition":
        acquisition = [subprocess.TimeoutExpired(marker, 5)]
    cleanup = ["lookup", "inspect", "remove", "absence"]
    pos = cleanup.index(step)
    replies = acquisition + [full_id, row, full_id][:pos] + [KeyboardInterrupt(marker)]
    with (
        patch.object(secrets, "token_hex", return_value=nonce),
        patch.object(fixtures, "docker", side_effect=replies) as docker,
        patch.object(fixtures, "inspect_fixture"),
        pytest.raises((RuntimeError, subprocess.TimeoutExpired, KeyboardInterrupt)) as failure,
    ):
        with service("regression"):
            if primary == "body":
                raise body_error
    exc = failure.value
    note = f"{UNVERIFIED} role=REGRESSION reason=INTERRUPTED"
    if primary == "body":
        assert exc is body_error
    elif primary == "acquisition":
        assert isinstance(exc, subprocess.TimeoutExpired)
        assert exc.cmd == "Browser Redis fixture role=REGRESSION phase=CREATE"
    else:
        assert isinstance(exc, KeyboardInterrupt)
        assert str(exc) == note
    if primary != "none":
        assert exc.__notes__ == [note]
    assert exc.__context__ is None and exc.__cause__ is None
    assert marker not in repr(exc)
    assert docker.call_count == len(replies)
    assert sum(call.args[0] == "rm" for call in docker.call_args_list) == int(pos >= 2)


def _running(role: str, *, hosted: bool = False) -> str:
    first = role == "regression"
    labels = {fixtures.LABEL: f"{OWNER}-{role}"}
    if not hosted:
        labels[ACQUISITION] = "prufai-redis-fixture"
    binding = {"HostIp": "127.0.0.1", "HostPort": "6400" if first else "6401"}
    info = {
        "Id": ("a" if first else "b") * 64,
        "Name": "/prufai-redis-fixture",
        "State": {"Running": True},
        "Config": {"Image": fixtures.IMAGE, "Labels": labels},
        "NetworkSettings": {"Ports": {"6379/tcp": [binding]}},
        "Extra": [{"Nested": [{"Unused": "value"}]}],
    }
    return json.dumps([info])


def _repeat(document: str, key: str, order: str) -> bytes:
    # Insert a second pair without round-tripping it through a dictionary.
    prefix = json.dumps(key) + ": "
    assert document.count(prefix) == 1
    before, _, tail = document.partition(prefix)
    _, end = json.JSONDecoder().raw_decode(tail)
    valid = prefix + tail[:end]
    other = prefix + '"private-invalid"'
    escaped = f'"\\u{ord(key[0]):04x}{key[1:]}": ' + tail[:end]
    pairs = {
        "valid-last": (other, valid),
        "valid-first": (valid, other),
        "identical": (valid, valid),
        "escaped": (valid, escaped),
    }
    return (before + ", ".join(pairs[order]) + tail[end:]).encode()


@pytest.mark.parametrize("role", ["regression", "practice"])
@pytest.mark.parametrize("order", ["valid-last", "valid-first", "identical", "escaped"])
@pytest.mark.parametrize(
    "field",
    [
        "Id",
        "Name",
        fixtures.LABEL,
        ACQUISITION,
        "Image",
        "Labels",
        "HostIp",
        "HostPort",
        "Ports",
        "6379/tcp",
        "Unused",
    ],
)
@pytest.mark.parametrize("path", ["readiness", "selection"])
def test_running_duplicates(path: str, role: str, order: str, field: str) -> None:
    ambiguous = _repeat(_running(role), field, order)
    first, second = "a" * 64, "b" * 64
    cid = first if role == "regression" else second
    full = cid.encode()
    if path == "readiness":
        clean = json.dumps([_record("prufai-redis-fixture", role, cid)]).encode()
        replies = [full, full, clean, full, ambiguous, full, clean, full, b""]
        with (
            patch.object(secrets, "token_hex", return_value="fixture"),
            patch.object(fixtures, "docker", side_effect=replies) as docker,
            patch.object(fixtures, "Redis") as redis,
            patch(__name__ + ".time") as clock,
        ):
            clock.monotonic.side_effect = [0, 15]
            with pytest.raises(RuntimeError) as failure, service(role):
                pytest.fail("ambiguous readiness accepted")
            assert (
                str(failure.value) == f"Browser Redis fixture role={role.upper()} phase=READINESS"
            )
            assert failure.value.__context__ is failure.value.__cause__ is None
            assert not getattr(failure.value, "__notes__", [])
            clock.monotonic.assert_called_once_with()
            redis.assert_not_called()
            assert [c.args[0] for c in docker.call_args_list] == [
                "create",
                "ps",
                "container",
                "start",
                "container",
                "ps",
                "container",
                "rm",
                "ps",
            ]

        return

    # Check either position in the pair. Only a preceding clean fixture may be probed.
    prior = [_running("regression", hosted=True).encode(), b"run_id:" + b"a" * 40]
    responses = [] if role == "regression" else prior
    with (
        patch.object(fixtures, "docker", side_effect=[*responses, ambiguous]) as docker,
        patch.object(fixtures, "Redis") as redis,
    ):
        redis.return_value.__enter__.return_value.info.side_effect = [{"run_id": "a" * 40}, {}]
        with pytest.raises(ValueError) as refusal:
            fixtures.select(OWNER, first, second, "pin", "")
        assert refusal.value.__context__ is refusal.value.__cause__ is None
        assert "private-invalid" not in repr(refusal.value)
        assert docker.call_count == len(responses) + 1
        assert docker.call_args.args == ("container", "inspect", cid)
        assert redis.call_count == int(role == "practice")


def test_running_hosted_pair_and_generation() -> None:
    first, second = "a" * 64, "b" * 64
    a, b = _running("regression", hosted=True), _running("practice", hosted=True)
    replies = [a.encode(), b"run_id:" + b"a" * 40, b.encode(), b"run_id:" + b"b" * 40]
    clean = [{"run_id": "a" * 40}, {}, {"run_id": "b" * 40}, {}]
    with (
        patch.object(fixtures, "docker", side_effect=replies * 3),
        patch.object(fixtures, "Redis") as redis,
    ):
        redis.return_value.__enter__.return_value.info.side_effect = clean * 2 + [
            *clean[:2],
            {"run_id": "c" * 40},
        ]
        pin = fixtures.select(OWNER, first, second, "pin", "")
        assert fixtures.select(OWNER, first, second, "enter", pin) == "6401"
        with pytest.raises(ValueError):
            fixtures.select(OWNER, first, second, "practice", pin)


@pytest.mark.parametrize("document", [b'[{"private-invalid":', b"[" * 2048, b"\xffprivate-invalid"])
def test_running_invalid_json(document: bytes) -> None:
    with patch.object(fixtures, "docker", return_value=document) as docker:
        with pytest.raises(ValueError) as failure:
            fixtures.inspect_fixture(OWNER, "practice", "b" * 64)
        assert failure.value.__cause__ is failure.value.__context__ is None
        assert not vars(failure.value) and "private-invalid" not in repr(failure.value)
        docker.assert_called_once_with("container", "inspect", "b" * 64)


def test_running_readiness_waits_only_for_startup() -> None:
    role, cid = "practice", b"b" * 64
    clean = json.dumps([_record("prufai-redis-fixture", role, cid.decode())]).encode()
    running = _running(role).encode()
    starting = running.replace(b'"Running": true', b'"Running": false')
    server = b"run_id:" + b"b" * 40
    for changed in (False, True):
        # Wait for the process, then the server. A different generation is terminal.
        replies = [
            cid,
            cid,
            clean,
            cid,
            starting,
            running,
            b"",
            running,
            server,
            cid,
            clean,
            cid,
            b"",
        ]
        with (
            patch.object(secrets, "token_hex", return_value="fixture"),
            patch.object(fixtures, "docker", side_effect=replies) as docker,
            patch.object(fixtures, "Redis") as redis,
            patch(__name__ + ".time") as clock,
        ):
            clock.monotonic.side_effect = [0, 1, 14.999, 15]
            redis.return_value.__enter__.return_value.info.side_effect = [
                {"run_id": ("c" if changed else "b") * 40},
                {},
            ]
            if changed:
                with pytest.raises(RuntimeError, match="phase=READINESS"), service(role):
                    pytest.fail("mismatched Redis generation accepted")
            else:
                with service(role) as ready:
                    assert ready == cid.decode()
            assert clock.monotonic.call_count == 3
            assert docker.call_count == len(replies)
