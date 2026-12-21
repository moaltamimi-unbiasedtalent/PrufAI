"""Resolve a pinned pair of disposable Browser fixtures for the launcher only."""

from __future__ import annotations

import hashlib
import json
import os
import re
import subprocess
import sys
from dataclasses import dataclass

from redis import Redis
from redis.backoff import NoBackoff
from redis.exceptions import RedisError
from redis.retry import Retry

IMAGE = "redis:7@sha256:2e3eb11462c4e3759e6972678dd051d150ff54b1e60714b3c33b701260172a90"
LABEL = "org.prufai.browser-redis"


def docker(*args: str) -> bytes:
    return subprocess.run(["docker", *args], capture_output=True, check=True, timeout=5).stdout


@dataclass(frozen=True)
class Fixture:
    container: str
    port: int
    generation: str
    empty: bool


def inspect_fixture(owner: str, role: str, container: str) -> Fixture:
    if not re.fullmatch("[a-f0-9]{64}", container):
        raise ValueError
    (info,) = json.loads(docker("container", "inspect", container))
    config = info["Config"]
    (binding,) = info["NetworkSettings"]["Ports"]["6379/tcp"]
    port = int(binding["HostPort"])
    if not (
        info["Id"] == container
        and info["State"]["Running"]
        and config["Image"] == IMAGE
        and config["Labels"][LABEL] == f"{owner}-{role}"
        and binding["HostIp"] == "127.0.0.1"
        and 1024 <= port <= 65535
    ):
        raise ValueError

    # A published port alone does not establish which process answered.
    server = docker("exec", container, "redis-cli", "--raw", "INFO", "server")
    match = re.search(rb"^run_id:([0-9a-f]{40})\r?$", server, re.MULTILINE)
    if not match:
        raise ValueError
    generation = match[1].decode("ascii")
    with Redis(
        host="127.0.0.1",
        port=port,
        socket_connect_timeout=1,
        socket_timeout=1,
        retry=Retry(NoBackoff(), 0),
    ) as client:
        if client.info("server")["run_id"] != generation:
            raise ValueError
        return Fixture(container, port, generation, not client.info("keyspace"))


def select(owner: str, first: str, second: str, phase: str, pin: str) -> str:
    if not owner or first == second:
        raise ValueError
    a = inspect_fixture(owner, "regression", first)
    b = inspect_fixture(owner, "practice", second)
    if a.port == b.port or a.generation == b.generation:
        raise ValueError
    identities = [(f.container, f.port, f.generation) for f in (a, b)]
    actual = hashlib.sha256(json.dumps(identities).encode()).hexdigest()
    if phase == "pin" and not pin and a.empty and b.empty:
        return actual
    if pin != actual or (phase != "practice" and not b.empty):
        raise ValueError
    if phase == "initial" and not a.empty:
        raise ValueError
    if phase not in {"initial", "regression", "enter", "practice"}:
        raise ValueError
    return str(b.port if phase in {"enter", "practice"} else a.port)


def main() -> int:
    try:
        from app.evaluation.disposable import assert_disposable_database

        owner = assert_disposable_database(os.environ["DATABASE_URL"], report=False)
        if owner == "prufai_browser":
            owner = os.environ["GITHUB_RUN_ID"] + "-" + os.environ["GITHUB_RUN_ATTEMPT"]
            if not re.fullmatch(r"[0-9]+-[0-9]+", owner):
                raise ValueError
        _, phase, pin = sys.argv
        print(
            select(
                owner,
                os.environ["PRUFAI_REDIS_REGRESSION_ID"],
                os.environ["PRUFAI_REDIS_PRACTICE_ID"],
                phase,
                pin,
            )
        )
    except (
        ValueError,
        KeyError,
        IndexError,
        TypeError,
        OSError,
        subprocess.SubprocessError,
        RedisError,
        AttributeError,
    ):
        print("Browser Redis fixture unavailable", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
