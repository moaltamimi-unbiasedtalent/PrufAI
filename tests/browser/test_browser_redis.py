"""Offline selector checks plus two test-owned, throwaway Redis instances."""

from __future__ import annotations

import calendar
import json
import os
import re
import secrets
import selectors
import subprocess
import sys
import time
from contextlib import ExitStack, contextmanager, suppress
from contextvars import ContextVar
from datetime import datetime
from enum import Enum, auto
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


# Defer the single observation until both nested fixture cleanups have finished.
_observers: ContextVar[ExitStack | None] = ContextVar("redis_observers", default=None)
_NS = 1_000_000_000
_CAPTURE_LIMIT = 16384


class _ClockOutcome(Enum):
    VERIFIED = auto()
    NO_SAMPLE = auto()
    PROCESS_IO = auto()
    DEADLINE_PRELAUNCH = auto()
    DEADLINE_STREAMS = auto()
    DEADLINE_WAIT = auto()
    DEADLINE_FINAL = auto()
    SELECT_EMPTY = auto()
    STDERR = auto()
    OVERFLOW = auto()
    EXIT = auto()
    TIMESTAMP = auto()
    WINDOW = auto()
    UNKNOWN = auto()


class _ObservationRefused(ValueError):
    def __init__(self, outcome: _ClockOutcome) -> None:
        self.outcome = outcome


def _read_observation(deadline: int, *args: str) -> bytes:
    """One read-only call. Bound both pipes during capture, including a stalled writer."""
    now = time.monotonic_ns()
    end = min(deadline, now + _NS // 4)
    if now >= end:
        raise _ObservationRefused(_ClockOutcome.DEADLINE_PRELAUNCH)
    with subprocess.Popen(
        ["docker", *args], stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE
    ) as child:
        try:
            assert child.stdout and child.stderr
            data = bytearray()
            with selectors.DefaultSelector() as streams:
                streams.register(child.stdout, selectors.EVENT_READ)
                streams.register(child.stderr, selectors.EVENT_READ)
                while streams.get_map():
                    left = end - time.monotonic_ns()
                    if left <= 0:
                        raise _ObservationRefused(_ClockOutcome.DEADLINE_STREAMS)
                    ready = streams.select(left / _NS)
                    if not ready:
                        if time.monotonic_ns() < end:
                            raise _ObservationRefused(_ClockOutcome.SELECT_EMPTY)
                        raise _ObservationRefused(_ClockOutcome.DEADLINE_STREAMS)
                    for key, _ in ready:
                        part = os.read(key.fd, _CAPTURE_LIMIT + 1 - len(data))
                        if not part:
                            streams.unregister(key.fd)
                        elif key.fileobj is child.stderr:
                            raise _ObservationRefused(_ClockOutcome.STDERR)
                        elif len(data) + len(part) > _CAPTURE_LIMIT:
                            raise _ObservationRefused(_ClockOutcome.OVERFLOW)
                        else:
                            data.extend(part)
            # Only the timed wait can establish a wait deadline. Other timeouts
            # remain process/I/O failures, even if they occur during capture.
            remaining = max(0, end - time.monotonic_ns()) / _NS
            try:
                status = child.wait(timeout=remaining)
            except subprocess.TimeoutExpired:
                if time.monotonic_ns() < end:
                    raise
                raise _ObservationRefused(_ClockOutcome.DEADLINE_WAIT) from None
            if status:
                raise _ObservationRefused(_ClockOutcome.EXIT)
            if time.monotonic_ns() > end:
                raise _ObservationRefused(_ClockOutcome.DEADLINE_FINAL)
            return bytes(data)
        finally:
            # Popen's context manager waits for this child even on timeout or overflow.
            if child.poll() is None:
                child.kill()


def _engine_time(raw: bytes) -> int:
    stamp = raw.decode("ascii")
    match = re.fullmatch(
        r"([0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2})"
        r"(?:\.([0-9]{1,9}))?(Z|[+-](?:[01][0-9]|2[0-3]):[0-5][0-9])\n",
        stamp,
    )
    if not match:
        raise ValueError
    dt = datetime.fromisoformat(match[1] + match[3].replace("Z", "+00:00"))
    return calendar.timegm(dt.utctimetuple()) * _NS + int((match[2] or "").ljust(9, "0"))


def _history(
    deadline: int, lower: int, upper: int, name: str, owner: str, *, pulls: bool
) -> set[str]:
    def timestamp(ns: int) -> str:
        return f"{ns // _NS}.{ns % _NS:09}"

    fields = ["{{.TimeNano}}", "{{json .Action}}", "{{json .Actor.ID}}"]
    filters = ["type=image", "event=pull"]
    if not pulls:
        filters = [
            "type=container",
            f"label={fixtures.LABEL}={owner}",
            f"label={ACQUISITION}={name}",
            "event=create",
            "event=start",
            "event=die",
            "event=destroy",
        ]
        for key in ("name", "image", fixtures.LABEL, ACQUISITION):
            fields.append('{{json (index .Actor.Attributes "' + key + '")}}')
    raw = _read_observation(
        deadline,
        "events",
        "--since",
        timestamp(lower),
        "--until",
        timestamp(upper),
        *(arg for item in filters for arg in ("--filter", item)),
        "--format",
        "[" + ",".join(fields) + "]",
    )
    rows = raw.splitlines()
    if not raw.endswith(b"\n") or len(rows) >= 256:
        return set()
    seen: set[str] = set()
    lifecycle = ("create", "start", "die", "destroy")
    last = -1
    identity = None
    previous = lower
    repository, _, digest = fixtures.IMAGE.partition("@")
    normalized = repository.rsplit(":", 1)[0] + "@" + digest
    for line in rows:
        row = json.loads(line)
        if not isinstance(row, list) or len(row) != (3 if pulls else 7):
            raise ValueError
        when, action, actor, *attrs = row
        if type(when) is not int or not all(type(v) is str for v in row[1:]):
            raise ValueError
        if not lower <= when <= upper:
            continue
        if pulls:
            if action != "pull":
                raise ValueError
            if actor in (fixtures.IMAGE, normalized):
                seen.add("pull")
            continue
        if attrs != [name, fixtures.IMAGE, owner, name]:
            continue
        if not re.fullmatch("[a-f0-9]{64}", actor):
            raise ValueError
        index = lifecycle.index(action)
        if identity not in (None, actor) or index <= last or when < previous:
            return set()
        identity, last, previous = actor, index, when
        seen.add(action)
    return seen


def _clock_window(deadline: int, started: int) -> tuple[int, int]:
    raw = _read_observation(deadline, "info", "--format", "{{.SystemTime}}")
    try:
        cutoff = _engine_time(raw)
    except (ValueError, OverflowError):
        raise _ObservationRefused(_ClockOutcome.TIMESTAMP) from None
    elapsed = time.monotonic_ns() - started
    if not (0 < elapsed <= 30 * _NS and cutoff > elapsed):
        raise _ObservationRefused(_ClockOutcome.WINDOW)
    return cutoff - elapsed, cutoff


def _observed(name: str, owner: str, started: int) -> tuple[set[str], _ClockOutcome]:
    if not started:
        return set(), _ClockOutcome.NO_SAMPLE
    deadline = time.monotonic_ns() + _NS
    seen: set[str] = set()
    try:
        lower, upper = _clock_window(deadline, started)
    except _ObservationRefused as refusal:
        outcome = refusal.outcome
    except (OSError, subprocess.SubprocessError):
        outcome = _ClockOutcome.PROCESS_IO
    except Exception:
        outcome = _ClockOutcome.UNKNOWN
    else:
        outcome = _ClockOutcome.VERIFIED
        seen.add("clock")
        # Fixed engine-clock window. A digest pull cannot identify its requester.
        for pulls in (False, True):
            with suppress(Exception):
                seen.update(_history(deadline, lower, upper, name, owner, pulls=pulls))
    with suppress(Exception):
        local = _read_observation(
            deadline, "image", "inspect", "--format", "{{.Id}}", fixtures.IMAGE
        )
        if re.fullmatch(rb"sha256:[0-9a-f]{64}\n", local):
            seen.add("image")
    return seen, outcome


def _note_observation(
    failure: subprocess.TimeoutExpired, name: str, owner: str, started: int
) -> None:
    # Render only fixed positive signals. Silence cannot rule out late creation.
    seen: set[str] = set()
    outcome = _ClockOutcome.UNKNOWN
    with suppress(Exception):
        seen, outcome = _observed(name, owner, started)
    with suppress(Exception):
        note = "Browser Redis observation"
        for key, yes in (
            ("clock", "READ"),
            ("image", "RESOLVED"),
            ("create", "SEEN"),
            ("start", "SEEN"),
            ("die", "SEEN"),
            ("destroy", "SEEN"),
            ("pull", "SEEN"),
        ):
            note += f" {'exit' if key == 'die' else key}={yes if key in seen else 'UNKNOWN'}"
        # Only the enum name crosses the diagnostic boundary, never exception text.
        category = outcome.name if type(outcome) is _ClockOutcome else "UNKNOWN"
        failure.add_note(f"{note} clock_outcome={category}")


@contextmanager
def service(role: str) -> Iterator[str]:
    with ExitStack() as stack:
        pending = _observers.get()
        if pending is None:
            pending = stack
            stack.callback(_observers.reset, _observers.set(pending))
        with _owned_service(role, pending) as container:
            yield container


@contextmanager
def _owned_service(role: str, pending: ExitStack) -> Iterator[str]:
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
            started = 0
            with suppress(Exception):
                started = time.monotonic_ns()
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
            timeout = subprocess.TimeoutExpired(diagnostic + phase, exc.timeout)
            if phase == "CREATE":
                pending.callback(_note_observation, timeout, name, owner, started)
            raise timeout from None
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


@pytest.fixture
def offline_observer(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(sys.modules[__name__], "_read_observation", lambda *_: b"")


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
@pytest.mark.usefixtures("offline_observer")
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
            "Browser Redis cleanup unverified role=PRACTICE reason=NO_MATCH",
            _UNKNOWN + " clock_outcome=TIMESTAMP",
        ]
    elif fault == "lost":
        assert failure.value.__notes__ == [_UNKNOWN + " clock_outcome=TIMESTAMP"]
    else:
        assert not getattr(failure.value, "__notes__", [])


@pytest.mark.usefixtures("offline_observer")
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
@pytest.mark.usefixtures("offline_observer")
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
        f"Browser Redis cleanup unverified role=PRACTICE reason={reason}",
        _UNKNOWN + " clock_outcome=TIMESTAMP",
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
@pytest.mark.usefixtures("offline_observer")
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
@pytest.mark.usefixtures("offline_observer")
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
        _UNKNOWN + " clock_outcome=TIMESTAMP",
    ]


def test_reject_unknown_diagnostic_role() -> None:
    with (
        patch.object(fixtures, "docker") as docker,
        pytest.raises(ValueError, match="^Browser Redis role invalid$"),
    ):
        with service(secrets.token_hex(16)):
            pytest.fail("unverified service yielded")
    docker.assert_not_called()


_UNKNOWN = (
    "Browser Redis observation clock=UNKNOWN image=UNKNOWN create=UNKNOWN start=UNKNOWN "
    "exit=UNKNOWN destroy=UNKNOWN pull=UNKNOWN"
)


@pytest.mark.parametrize("role", ["regression", "practice"])
@pytest.mark.parametrize("case", ["removed", "visible", "late", "after-cutoff", "denied"])
def test_create_observation(role: str, case: str) -> None:
    engine = _Docker("lost" if case == "visible" else "before")
    marker = secrets.token_hex(16)
    calls: list[str] = []
    name = ""
    cutoff = 1767225600123456789

    def command(*args: str) -> bytes:
        nonlocal name
        calls.append(args[0])
        if args[0] == "create":
            name = args[args.index("--name") + 1]
        return engine(*args)

    deadlines: list[int] = []

    def read(deadline: int, *args: str) -> bytes:
        deadlines.append(deadline)
        calls.append(args[0])
        if case == "denied":
            raise PermissionError(marker)
        if args[0] == "info":
            return b"2026-01-01T01:00:00.123456789+01:00\n"
        if args[0] == "image":
            return b"sha256:" + b"1" * 64 + b"\n"
        if "type=image" in args:
            return b""
        when = cutoff + (1 if case == "after-cutoff" else -1)
        actions = ["create"] if case == "late" else ["create", "destroy"]
        return b"".join(
            (
                json.dumps(
                    [when + i, action, "a" * 64, name, fixtures.IMAGE, f"{OWNER}-{role}", name]
                )
                + "\n"
            ).encode()
            for i, action in enumerate(actions)
        )

    with (
        patch.object(fixtures, "docker", command),
        patch.object(sys.modules[__name__], "_read_observation", read),
        pytest.raises(subprocess.TimeoutExpired) as failure,
    ):
        with service(role):
            pytest.fail("unverified service yielded")
    exc = failure.value
    assert exc.cmd == f"Browser Redis fixture role={role.upper()} phase=CREATE"
    assert exc.timeout == 5 and exc.output is None and exc.stderr is None
    expected = _UNKNOWN
    if case != "denied":
        expected = expected.replace("clock=UNKNOWN image=UNKNOWN", "clock=READ image=RESOLVED")
        if case != "after-cutoff":
            expected = expected.replace("create=UNKNOWN", "create=SEEN")
        if case in ("removed", "visible"):
            expected = expected.replace("destroy=UNKNOWN", "destroy=SEEN")
    cleanup = [] if case == "visible" else [f"{UNVERIFIED} role={role.upper()} reason=NO_MATCH"]
    outcome = "PROCESS_IO" if case == "denied" else "VERIFIED"
    assert getattr(exc, "__notes__", []) == [*cleanup, expected + " clock_outcome=" + outcome]
    assert marker not in str(exc)
    before = ["create", "ps"]
    if case == "visible":
        before += ["container", "rm", "ps"]
    probes = ["info", "image"] if case == "denied" else ["info", "events", "events", "image"]
    assert calls == before + probes
    assert len(set(deadlines)) == 1
    assert not engine.ids and not engine.started


def test_observation_matching_and_event_limits() -> None:
    def history(*rows: list[object], pulls: bool = False, tail: bytes = b"") -> set[str]:
        data = b"".join(json.dumps(row).encode() + b"\n" for row in rows) + tail
        with patch.object(sys.modules[__name__], "_read_observation", return_value=data):
            return _history(100, 1, 10, "target", "owner", pulls=pulls)

    pin = fixtures.IMAGE
    row: list[object] = [2, "create", "a" * 64, "target", pin, "owner", "target"]
    life = [
        [i, action, *row[2:]] for i, action in enumerate(("create", "start", "die", "destroy"), 2)
    ]
    assert history(*life) == {"create", "start", "die", "destroy"}
    for index in (3, 4, 5, 6):
        other = row.copy()
        other[index] = "foreign"
        assert not history(other)
    assert not history([0, *row[1:]], [11, *row[1:]])
    assert not history(row, row)
    assert not history(life[-1], life[0])
    assert not history(row, [1, "destroy", *row[2:]])
    assert not history(row, [3, "destroy", "b" * 64, *row[3:]])
    assert not history(row, tail=b"partial")
    with pytest.raises(ValueError):
        history(row, tail=b"malformed\n")
    for ref in (pin, pin.replace(":7@", "@")):
        assert history([1, "pull", ref], pulls=True) == {"pull"}
    for ref in ("other/" + pin, pin + "0", pin.split("@")[0], pin.replace(":7@", ":8@")):
        assert not history([2, "pull", ref], pulls=True)
    assert not history(*([[2, "pull", pin]] * 256), pulls=True)


@pytest.mark.parametrize("fault", ["no-clock", "zone", "late", "timeout", "missing", "observer"])
def test_observation_unknown_preserves_primary(fault: str) -> None:
    canary = secrets.token_hex(16)
    error = subprocess.TimeoutExpired("Browser Redis fixture role=PRACTICE phase=CREATE", 5)
    error.add_note("cleanup")
    started = time.monotonic_ns() - (31 * _NS if fault == "late" else 0)

    def read(deadline: int, *args: str) -> bytes:
        if fault == "timeout":
            raise subprocess.TimeoutExpired(canary, 0.25, stderr=canary.encode())
        if args[0] == "info":
            if fault == "no-clock":
                return canary.encode()
            if fault == "zone":
                return b"2026-01-01T00:00:00\n"
            return b"2026-01-01T00:00:00Z\n"
        if args[0] == "image":
            raise FileNotFoundError(canary)
        return b""

    with patch.object(sys.modules[__name__], "_read_observation", read):
        if fault == "observer":
            with patch.object(sys.modules[__name__], "_observed", side_effect=RuntimeError(canary)):
                _note_observation(error, canary, canary, started)
        else:
            _note_observation(error, canary, canary, started)
    expected = _UNKNOWN.replace("clock=UNKNOWN", "clock=READ") if fault == "missing" else _UNKNOWN
    outcome = {
        "no-clock": "TIMESTAMP",
        "zone": "TIMESTAMP",
        "late": "WINDOW",
        "timeout": "PROCESS_IO",
        "missing": "VERIFIED",
        "observer": "UNKNOWN",
    }[fault]
    assert error.__notes__ == ["cleanup", expected + " clock_outcome=" + outcome]
    assert error.timeout == 5 and error.stderr is None and error.stdout is None


def test_observation_only_on_create_timeout() -> None:
    with patch.object(sys.modules[__name__], "_read_observation") as observe:
        with patch.object(fixtures, "docker", _Docker()), patch.object(fixtures, "inspect_fixture"):
            with service("practice"):
                pass
        for fault in ("start", "exit"):
            with (
                patch.object(fixtures, "docker", _Docker(fault)),
                pytest.raises(subprocess.SubprocessError),
            ):
                with service("regression"):
                    pytest.fail("unverified service yielded")
        observe.assert_not_called()


@pytest.mark.parametrize("fault", ["overflow", "stderr", "exit", "stall", "expired"])
def test_observation_bounded_capture_and_reaping(fault: str) -> None:
    # Private child, no Docker. A stalled producer must not block draining either pipe.
    script = {
        "overflow": "import os; os.write(1, b'x' * 65536)",
        "stderr": "import os; os.write(2, b'x' * 65536)",
        "exit": "raise SystemExit(1)",
        "stall": "import threading; threading.Event().wait()",
        "expired": "",
    }[fault]
    popen = subprocess.Popen
    children: list[subprocess.Popen[bytes]] = []

    def launch(args: list[str], **kwargs: int) -> subprocess.Popen[bytes]:
        child = popen(
            [sys.executable, "-I", "-S", "-c", script],
            stdin=kwargs["stdin"],
            stdout=kwargs["stdout"],
            stderr=kwargs["stderr"],
        )
        children.append(child)
        return child

    deadline = time.monotonic_ns() + (0 if fault == "expired" else _NS)
    with patch.object(subprocess, "Popen", launch), pytest.raises(_ObservationRefused) as refused:
        _read_observation(deadline, "info")
    expected = {"expired": "DEADLINE_PRELAUNCH", "stall": "DEADLINE_STREAMS"}
    assert refused.value.outcome.name == expected.get(fault, fault.upper())
    assert len(children) == int(fault != "expired")
    assert all(p.returncode is not None for p in children)


@pytest.mark.parametrize(
    ("case", "outcome"),
    [
        ("utc", "VERIFIED"),
        ("offset", "VERIFIED"),
        ("empty", "TIMESTAMP"),
        ("malformed", "TIMESTAMP"),
        ("precision", "TIMESTAMP"),
        ("trailing", "TIMESTAMP"),
        ("permission", "PROCESS_IO"),
        ("no-client", "PROCESS_IO"),
        ("invalid-window", "WINDOW"),
        ("no-sample", "NO_SAMPLE"),
        ("unexpected", "UNKNOWN"),
    ],
)
def test_clock_outcome(case: str, outcome: str) -> None:
    marker = secrets.token_hex(16)
    stamp = b"2026-01-01T00:00:00.123456789Z\n"
    offset = b"2025-12-31T18:30:00.123456789-05:30\n"
    assert _engine_time(stamp) == _engine_time(offset) == 1767225600123456789
    calls: list[str] = []

    def read(deadline: int, *args: str) -> bytes:
        calls.append(args[0])
        if args[0] == "image":
            return b"sha256:" + b"a" * 64 + b"\n"
        if args[0] == "events":
            return b""
        if case == "permission":
            raise PermissionError(marker)
        if case == "no-client":
            raise FileNotFoundError(marker)
        if case == "unexpected":
            raise RuntimeError("VERIFIED STDERR DEADLINE " + marker)
        return {
            "utc": b"2026-01-01T00:00:00Z\n",
            "offset": offset,
            "empty": b"",
            "malformed": marker.encode(),
            "precision": stamp.replace(b"9Z", b"90Z"),
            "trailing": stamp + marker.encode(),
            "invalid-window": b"1970-01-01T00:00:00Z\n",
        }[case]

    exc = subprocess.TimeoutExpired("fixture", 5)
    started = 0 if case == "no-sample" else time.monotonic_ns() - _NS
    with patch.object(sys.modules[__name__], "_read_observation", read):
        _note_observation(exc, marker, marker, started)
    expected = _UNKNOWN
    probes = [] if case == "no-sample" else ["info", "image"]
    if probes:
        expected = expected.replace("image=UNKNOWN", "image=RESOLVED")
    if outcome == "VERIFIED":
        expected = expected.replace("clock=UNKNOWN", "clock=READ")
        probes[1:1] = ["events", "events"]
    assert calls == probes
    assert exc.__notes__ == [expected + " clock_outcome=" + outcome]
    assert marker not in "\n".join(exc.__notes__)


@pytest.mark.parametrize(
    ("case", "outcome"),
    [
        ("stderr", "STDERR"),
        ("overflow", "OVERFLOW"),
        ("exit", "EXIT"),
        ("silent-stall", "DEADLINE_STREAMS"),
        ("valid-stall", "DEADLINE_STREAMS"),
        ("at-limit", "VERIFIED"),
        ("late", "DEADLINE_FINAL"),
    ],
)
def test_clock_capture_outcome(case: str, outcome: str) -> None:
    marker = secrets.token_hex(16)
    children: list[subprocess.Popen[bytes]] = []
    calls: list[str] = []
    popen = subprocess.Popen
    capture = _read_observation
    start = time.monotonic_ns()
    stamp = b"2026-01-01T00:00:00Z\n"

    def launch(args: list[str], **kwargs: int) -> subprocess.Popen[bytes]:
        code = "import os, threading;"
        if case == "overflow":
            code += "os.write(1, b'x' * 65536);"
        elif case != "silent-stall":
            code += f"os.write(1, {stamp!r});"
        if case == "stderr":
            code += f"os.write(2, {marker.encode()!r});"
        if case.endswith("stall"):
            code += "threading.Event().wait()"
        if case == "exit":
            code += "raise SystemExit(1)"
        child = popen(
            [sys.executable, "-I", "-S", "-c", code],
            stdin=kwargs["stdin"],
            stdout=kwargs["stdout"],
            stderr=kwargs["stderr"],
        )
        children.append(child)
        return child

    def tick() -> int:
        # Only simulate the final check, after a successful wait.
        if children and children[0].returncode == 0:
            return start + _NS // 4 + int(case == "late")
        return start

    def read(deadline: int, *args: str) -> bytes:
        calls.append(args[0])
        if args[0] == "image":
            return b"sha256:" + b"b" * 64 + b"\n"
        if args[0] == "events":
            return b""
        if case in ("at-limit", "late"):
            with patch.object(time, "monotonic_ns", tick):
                return capture(deadline, *args)
        return capture(deadline, *args)

    with (
        patch.object(subprocess, "Popen", launch),
        patch.object(sys.modules[__name__], "_read_observation", read),
        patch.object(fixtures, "docker", _Docker("before")),
        pytest.raises(subprocess.TimeoutExpired) as failure,
    ):
        with service("practice"):
            pytest.fail("unverified service yielded")
    (child,) = children
    assert child.returncode is not None
    assert child.stdout and child.stdout.closed and child.stderr and child.stderr.closed
    assert failure.value.timeout == 5 and failure.value.output is failure.value.stderr is None
    expected = _UNKNOWN.replace("image=UNKNOWN", "image=RESOLVED")
    if outcome == "VERIFIED":
        expected = expected.replace("clock=UNKNOWN", "clock=READ")
    assert calls == (
        ["info", "events", "events", "image"] if outcome == "VERIFIED" else ["info", "image"]
    )
    assert failure.value.__notes__ == [
        f"{UNVERIFIED} role=PRACTICE reason=NO_MATCH",
        expected + " clock_outcome=" + outcome,
    ]


@pytest.mark.parametrize(
    ("case", "outcome"),
    [
        ("expired", "DEADLINE_PRELAUNCH"),
        ("launch-limit", "DEADLINE_STREAMS"),
        ("shared-limit", "DEADLINE_STREAMS"),
        ("early-empty", "SELECT_EMPTY"),
        ("empty-at-limit", "DEADLINE_STREAMS"),
        ("late-bytes", "DEADLINE_STREAMS"),
        ("wait-limit", "DEADLINE_WAIT"),
        ("wait-early", "PROCESS_IO"),
        ("launch-timeout", "PROCESS_IO"),
        ("pipe-timeout", "PROCESS_IO"),
        ("parse-timeout", "PROCESS_IO"),
        ("foreign-timeout", "PROCESS_IO"),
    ],
)
def test_clock_deadline_source(case: str, outcome: str) -> None:
    marker = secrets.token_hex(16)
    now = _NS
    end = now + _NS // 4
    capture = _read_observation
    probes: list[str] = []

    def read(deadline: int, *args: str) -> bytes:
        nonlocal now
        probes.append(args[0])
        if args[0] == "image" and now < deadline:
            return b"sha256:" + b"a" * 64 + b"\n"
        if case == "expired":
            now = deadline
        return capture(deadline, *args)

    def ready(timeout: float) -> list[tuple[selectors.SelectorKey, int]]:
        nonlocal now
        assert timeout == 0.25
        if case == "early-empty":
            return []
        if case == "empty-at-limit":
            now = end
            return []
        if case == "late-bytes":
            now = end + 1
        return [(selectors.SelectorKey(child.stdout, 1, selectors.EVENT_READ, None), 1)]

    def wait(timeout: float) -> int:
        nonlocal now
        if case == "wait-limit":
            now = end
        if case in ("wait-limit", "wait-early"):
            raise subprocess.TimeoutExpired(marker, timeout)
        return 0

    module = sys.modules[__name__]
    failure = subprocess.TimeoutExpired("fixture", 5)
    failure.add_note("cleanup")
    with (
        patch.object(module, "_read_observation", read),
        patch.object(time, "monotonic_ns", lambda: now),
        patch.object(subprocess, "Popen") as launch,
        patch.object(selectors, "DefaultSelector") as selector,
        patch.object(os, "read", return_value=b"2026-01-01T00:00:00Z\n") as pipe,
        patch.object(module, "_engine_time", wraps=_engine_time) as parse,
    ):
        child = launch.return_value.__enter__.return_value
        child.wait.side_effect = wait
        streams = selector.return_value.__enter__.return_value
        streams.get_map.side_effect = [True, case == "late-bytes"]
        streams.select.side_effect = ready

        def register(stream: object, events: int) -> None:
            nonlocal now
            if case == "launch-limit":
                now = end
            if case == "shared-limit":
                now = 2 * _NS

        streams.register.side_effect = register
        if case == "launch-timeout":
            launch.side_effect = TimeoutError(marker)
        if case == "pipe-timeout":
            pipe.side_effect = TimeoutError(marker)
        if case == "parse-timeout":
            parse.side_effect = TimeoutError(marker)
        if case == "foreign-timeout":
            parse.side_effect = subprocess.TimeoutExpired(marker, 3)
        _note_observation(failure, marker, marker, now - 1)

    assert probes == ["info", "image"]
    assert launch.call_count == int(case != "expired")
    expected = _UNKNOWN
    if case not in ("expired", "shared-limit"):
        expected = expected.replace("image=UNKNOWN", "image=RESOLVED")
    assert failure.__notes__ == ["cleanup", expected + " clock_outcome=" + outcome]
    assert marker not in str(failure.__notes__)


def test_clock_outcome_privacy_boundary() -> None:
    marker = secrets.token_hex(16)
    failure = subprocess.TimeoutExpired("fixture", 5)

    # Model a broken producer with an untrusted name. Never render its value.
    class Untrusted:
        name = marker

    with patch.object(sys.modules[__name__], "_observed", return_value=(set(), Untrusted())):
        _note_observation(failure, marker, marker, time.monotonic_ns())

    def contains_private_data(note: str) -> bool:
        return marker in note

    unsafe = f"{_UNKNOWN} clock_outcome={Untrusted.name}"
    assert contains_private_data(unsafe)
    assert not any(contains_private_data(note) for note in failure.__notes__)
    assert failure.__notes__ == [_UNKNOWN + " clock_outcome=UNKNOWN"]
