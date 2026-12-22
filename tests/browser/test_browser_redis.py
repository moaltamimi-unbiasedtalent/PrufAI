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
    (info,) = json.loads(fixtures.docker("container", "inspect", cid))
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
        and not host.get("Privileged")
        and (not starting or info["State"]["Status"] == "created")
    )


@contextmanager
def service(role: str) -> Iterator[str]:
    tag = {"regression": "REGRESSION", "practice": "PRACTICE"}.get(role)
    if tag is None:
        raise ValueError("Browser Redis role invalid")
    diagnostic = f"Browser Redis fixture role={tag} phase="
    owner = f"{OWNER}-{role}"
    name = "prufai-redis-" + secrets.token_hex(16)
    container = None
    failure = None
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
                except (RedisError, subprocess.CalledProcessError, ValueError):
                    if time.monotonic() >= deadline:
                        raise
        except subprocess.TimeoutExpired as exc:
            raise subprocess.TimeoutExpired(diagnostic + phase, exc.timeout) from None
        except subprocess.CalledProcessError as exc:
            raise subprocess.CalledProcessError(exc.returncode, diagnostic + phase) from None
        except RedisError:
            raise RedisError(diagnostic + phase) from None
        except OSError:
            raise OSError(diagnostic + phase) from None
        except (ValueError, KeyError, TypeError, IndexError):
            raise ValueError(diagnostic + phase) from None
        yield container
    except BaseException as exc:
        failure = exc
        raise
    finally:
        try:
            # Even an empty lookup after a timeout cannot rule out late creation.
            reason = "LOOKUP_FAILED"
            matches = _lookup(name, owner)
            if not matches:
                reason = "NO_MATCH"
                raise ValueError
            if len(matches.splitlines()) > 1:
                reason = "MULTIPLE_MATCHES"
                raise ValueError
            reason = "INVALID_ID"
            cid = _identity(matches)
            if container is not None and cid != container:
                reason = "IDENTITY_MISMATCH"
                raise ValueError
            reason = "INSPECT_FAILED"
            if not _matches(name, owner, cid, starting=False):
                reason = "OWNERSHIP_REFUSED"
                raise ValueError
            reason = "REMOVE_FAILED"
            removed = fixtures.docker("rm", "--force", cid)
            reason = "ACK_MISMATCH"
            if _identity(removed) != cid:
                raise ValueError
            reason = "ABSENCE_CHECK_FAILED"
            if fixtures.docker("ps", "-aq", "--no-trunc", "--filter", f"id={cid}").strip():
                reason = "STILL_PRESENT"
                raise ValueError
        except (
            RuntimeError,
            ValueError,
            KeyError,
            TypeError,
            IndexError,
            OSError,
            subprocess.SubprocessError,
        ):
            message = f"{UNVERIFIED} role={tag} reason={reason}"
            if failure is None:
                raise RuntimeError(message) from None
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


class _Docker:
    """Model daemon state independently of what the CLI manages to return."""

    def __init__(self, fault: str = "") -> None:
        self.fault = fault
        self.ids: set[str] = set()
        self.started: list[str] = []
        self.removed: list[str] = []
        self.names: list[str] = []
        self.metadata: dict[str, dict[str, object]] = {}
        self.inspected: list[str] = []

    def __call__(self, *args: str) -> bytes:
        op = args[0]
        if op in {"create", "run"}:
            if self.fault == "before":
                raise subprocess.TimeoutExpired("private-marker", 5)
            name = args[args.index("--name") + 1] if "--name" in args else ""
            labels = dict(args[i + 1].split("=", 1) for i, a in enumerate(args) if a == "--label")
            self.names.append(name)
            cid = f"{len(self.names):064x}"
            self.ids.add(cid)
            self.metadata[cid] = {
                "Id": cid,
                "Name": "/" + name,
                "Config": {"Image": args[-1], "Labels": labels},
                "State": {"Status": "created"},
                "HostConfig": {
                    "AutoRemove": True,
                    "Tmpfs": {"/data": ""},
                    "PortBindings": {"6379/tcp": [{"HostIp": "127.0.0.1", "HostPort": ""}]},
                    "NetworkMode": "bridge",
                },
            }
            if op == "run":
                self.started.append(cid)
            if self.fault in {"lost", "multiple", "late", "cleanup-timeout"}:
                raise subprocess.TimeoutExpired("private-marker", 5)
            if self.fault == "interrupt":
                raise KeyboardInterrupt
            if self.fault == "exit":
                raise subprocess.CalledProcessError(1, "private-marker")
            if self.fault in {"empty", "malformed"}:
                return b"" if self.fault == "empty" else b"private-marker"
            return cid.encode()
        if op == "ps":
            assert "--no-trunc" in args
            filters = [args[i + 1] for i, a in enumerate(args) if a == "--filter"]
            if len(filters) == 1 and filters[0].startswith("id="):
                cid = filters[0][3:]
                return cid.encode() if cid in self.ids else b""
            (name,) = [f for f in filters if f.startswith("name=^/") and f.endswith("$")]
            assert len([f for f in filters if f.startswith("label=")]) == 2
            if self.fault == "late":
                return b""
            matches = [i for i in self.ids if name == f"name=^{self.metadata[i]['Name']}$"]
            if self.fault == "multiple":
                matches.append("e" * 64)
            return "\n".join(matches).encode()

        cid = args[-1]
        assert cid in self.ids
        if args[:2] == ("container", "inspect"):
            self.inspected.append(cid)
            info = json.loads(json.dumps(self.metadata[cid]))
            if self.fault in {"owner", "role"}:
                label = info["Config"]["Labels"][fixtures.LABEL]
                info["Config"]["Labels"][fixtures.LABEL] = (
                    "different-practice" if self.fault == "owner" else label + "-regression"
                )
            if self.fault == "nonce":
                del info["Config"]["Labels"][fixtures.LABEL + ".acquisition"]
            if self.fault == "image":
                info["Config"]["Image"] = "other"
            if self.fault == "changed":
                info["Id"] = "e" * 64
            if self.fault == "name":
                info["Name"] = "/wrong"
            if self.fault == "port":
                info["HostConfig"]["PortBindings"]["6379/tcp"][0]["HostIp"] = "0.0.0.0"
            return json.dumps([info]).encode()
        if op == "start":
            self.started.append(cid)
            if self.fault == "start-mismatch":
                return b"f" * 64
            if self.fault == "start":
                raise subprocess.TimeoutExpired("private-marker", 5)
            return cid.encode()
        assert args == ("rm", "--force", cid)
        self.removed.append(cid)
        if self.fault == "cleanup-timeout":
            raise subprocess.TimeoutExpired("private-marker", 5)
        if self.fault != "still-present":
            self.ids.remove(cid)
        return cid.encode()


@pytest.mark.parametrize(
    ("fault", "error"),
    [
        ("before", subprocess.TimeoutExpired),
        ("lost", subprocess.TimeoutExpired),
        ("exit", subprocess.CalledProcessError),
        ("interrupt", KeyboardInterrupt),
        ("start", subprocess.TimeoutExpired),
        ("start-mismatch", ValueError),
        ("malformed", ValueError),
        ("empty", ValueError),
    ],
)
def test_acquisition_failure(fault: str, error: type[BaseException]) -> None:
    engine = _Docker(fault)
    with patch.object(fixtures, "docker", engine), patch.object(fixtures, "inspect_fixture"):
        with pytest.raises(error) as failure:
            with service("practice"):
                pytest.fail("unverified service yielded")
    assert not engine.ids
    assert len(engine.removed) == int(fault != "before")
    assert len(engine.started) == int(fault.startswith("start"))
    assert "private-marker" not in str(failure.value)
    if fault == "before":
        assert failure.value.__notes__ == [
            "Browser Redis cleanup unverified role=PRACTICE reason=NO_MATCH"
        ]
    else:
        assert not getattr(failure.value, "__notes__", [])


def test_second_acquisition_lost_and_sequential_reuse() -> None:
    engine = _Docker()
    with patch.object(fixtures, "docker", engine), patch.object(fixtures, "inspect_fixture"):
        with pytest.raises(subprocess.TimeoutExpired):
            with service("regression"):
                engine.fault = "lost"
                with service("practice"):
                    pytest.fail("unverified service yielded")
        assert not engine.ids
        engine.fault = ""
        with service("practice"):
            pass
    assert len(set(engine.names)) == len(engine.removed) == 3
    assert not engine.ids


@pytest.mark.parametrize("fault", ["multiple", "late", "cleanup-timeout"])
def test_uncertain_cleanup_preserves_primary_failure(fault: str) -> None:
    engine = _Docker(fault)
    with (
        patch.object(fixtures, "docker", engine),
        pytest.raises(subprocess.TimeoutExpired) as failure,
    ):
        with service("practice"):
            pytest.fail("unverified service yielded")
    reason = {
        "multiple": "MULTIPLE_MATCHES",
        "late": "NO_MATCH",
        "cleanup-timeout": "REMOVE_FAILED",
    }[fault]
    assert failure.value.__notes__ == [
        f"Browser Redis cleanup unverified role=PRACTICE reason={reason}"
    ]
    assert "private-marker" not in str(failure.value)
    if fault != "cleanup-timeout":
        assert not engine.inspected and not engine.removed


@pytest.mark.parametrize("fault", ["owner", "role", "nonce", "image", "changed", "name", "port"])
@pytest.mark.parametrize("stage", ["create", "cleanup"])
def test_mismatched_metadata_never_authorizes_removal(fault: str, stage: str) -> None:
    engine = _Docker(fault if stage == "create" else "")
    with patch.object(fixtures, "docker", engine), patch.object(fixtures, "inspect_fixture"):
        with pytest.raises((ValueError, RuntimeError), match="Browser Redis"):
            with service("practice"):
                assert stage == "cleanup"
                engine.fault = fault
    assert not engine.removed
    assert len(engine.started) == int(stage == "cleanup")


def test_cleanup_requires_verified_absence() -> None:
    engine = _Docker("still-present")
    with patch.object(fixtures, "docker", engine), patch.object(fixtures, "inspect_fixture"):
        with pytest.raises(
            RuntimeError,
            match="^Browser Redis cleanup unverified role=PRACTICE reason=STILL_PRESENT$",
        ):
            with service("practice"):
                pass


@pytest.mark.parametrize("role", ["regression", "practice"])
@pytest.mark.parametrize("phase", ["CREATE", "LOOKUP", "INSPECT", "START", "READINESS"])
def test_acquisition_diagnostic(role: str, phase: str) -> None:
    engine = _Docker()
    canary = secrets.token_hex(16)
    timeout = subprocess.TimeoutExpired(canary, 5, output=canary.encode(), stderr=canary.encode())
    fired = False

    def command(*args: str) -> bytes:
        nonlocal fired
        if not fired and args[0] == {"LOOKUP": "ps", "INSPECT": "container"}.get(
            phase, phase.lower()
        ):
            fired = True
            raise timeout
        return engine(*args)

    with (
        patch.object(fixtures, "docker", command),
        patch.object(fixtures, "inspect_fixture", side_effect=timeout),
        pytest.raises(subprocess.TimeoutExpired) as failure,
    ):
        with service(role):
            pytest.fail("unverified service yielded")
    exc = failure.value
    assert exc.cmd == f"Browser Redis fixture role={role.upper()} phase={phase}"
    assert exc.timeout == 5 and exc.output is None and exc.stderr is None
    assert canary not in str(exc)
    assert not engine.ids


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
def test_nested_cleanup_diagnostic(reason: str) -> None:
    engine = _Docker()
    canary = secrets.token_hex(16)
    error = subprocess.CalledProcessError(1, canary, stderr=canary.encode())
    with (
        patch.object(fixtures, "docker", wraps=engine) as docker,
        patch.object(fixtures, "inspect_fixture"),
        pytest.raises(subprocess.TimeoutExpired) as failure,
    ):
        with service("regression") as first:
            cid = first.encode()
            info = json.dumps([engine.metadata[first]]).encode()
            replies = {
                "LOOKUP_FAILED": [error],
                "NO_MATCH": [b""],
                "MULTIPLE_MATCHES": [cid + b"\n" + cid],
                "INVALID_ID": [canary.encode()],
                "IDENTITY_MISMATCH": [b"f" * 64],
                "INSPECT_FAILED": [cid, error],
                "OWNERSHIP_REFUSED": [cid, info.replace(cid, b"f" * 64)],
                "REMOVE_FAILED": [cid, info, error],
                "ACK_MISMATCH": [cid, info, canary.encode()],
                "ABSENCE_CHECK_FAILED": [cid, info, cid, error],
                "STILL_PRESENT": [cid, info, cid, cid],
            }
            docker.side_effect = replies[reason]
            with patch.object(fixtures, "docker", _Docker("before")), service("practice"):
                pytest.fail("unverified service yielded")
    assert failure.value.cmd == "Browser Redis fixture role=PRACTICE phase=CREATE"
    assert failure.value.timeout == 5
    assert failure.value.__notes__ == [
        "Browser Redis cleanup unverified role=PRACTICE reason=NO_MATCH",
        f"Browser Redis cleanup unverified role=REGRESSION reason={reason}",
    ]


def test_reject_unknown_diagnostic_role() -> None:
    with (
        patch.object(fixtures, "docker") as docker,
        pytest.raises(ValueError, match="^Browser Redis role invalid$"),
    ):
        with service(secrets.token_hex(16)):
            pytest.fail("unverified service yielded")
    docker.assert_not_called()
