"""Offline selector checks plus two test-owned, throwaway Redis instances."""

from __future__ import annotations

import json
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


@contextmanager
def service(role: str) -> Iterator[str]:
    label = f"{fixtures.LABEL}={OWNER}-{role}"
    container = (
        fixtures.docker(
            "run",
            "--detach",
            "--rm",
            "--label",
            label,
            "--tmpfs",
            "/data",
            "--publish",
            "127.0.0.1::6379",
            fixtures.IMAGE,
        )
        .decode()
        .strip()
    )
    try:
        # Only wait for the newly launched service, never retry a journey.
        deadline = time.monotonic() + 15
        while True:
            try:
                fixtures.inspect_fixture(OWNER, role, container)
                break
            except (RedisError, subprocess.CalledProcessError, ValueError):
                if time.monotonic() >= deadline:
                    raise
        yield container
    finally:
        (info,) = json.loads(fixtures.docker("container", "inspect", container))
        assert info["Id"] == container
        assert info["Config"]["Labels"][fixtures.LABEL] == f"{OWNER}-{role}"
        fixtures.docker("rm", "--force", container)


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
