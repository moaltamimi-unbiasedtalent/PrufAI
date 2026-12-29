"""One-shot diagnostic controller and passive pytest observer for PR 114.

The harness and the revision under test are separate checkouts. This is not a
CI acceptance workflow. No raw child output or exception is a public interface.
"""

from __future__ import annotations

import hashlib
import hmac
import http.client
import inspect
import json
import os
import platform
import re
import secrets
import select
import shutil
import stat
import subprocess as sp
import sys
import time
from datetime import datetime, timezone
from pathlib import Path
from types import FrameType
from typing import Any, Callable, NoReturn

Obj = dict[str, Any]
REPO = "moaltamimi-unbiasedtalent/PrufAI"
RID = 1400265807
# Disabled. Only a separately authorized revision may pin a positive ID here and in the job.
OPERATOR_ID = "0"
BRANCH = "diagnostic/r114-redis-order-faf8432-7f4c91"
REF = "refs/heads/" + BRANCH
SHA = "faf8432189cafc12d604748718b26857b3a1fcd3"
TREE = "bbf0870da1ec31a054f8d407fd1c8c93f94ffc19"
FLOW = ".github/workflows/r114-7f4c91.yml"
DRIVER = ".github/diagnostics/r114.py"
REDIS = "redis:7@sha256:2e3eb11462c4e3759e6972678dd051d150ff54b1e60714b3c33b701260172a90"
PG = (
    "pgvector/pgvector:pg16@sha256:0dd3149a06e4579a0d70d8fef9945636cd514005e7237deb27f9b67886f8dc4f"
)
MINIO = "prufai-ci-minio:guarded"
LABEL = "org.prufai.browser-redis"
ACQ = LABEL + ".acquisition"
OWNER = "org.prufai.r114"
IMAGE = "20261129.29.1"
KERNELS = ("7.0.0-1020-azure", "7.0.0-1018-aws")
MODULE = "tests/browser/test_browser_redis.py"
TESTS = (MODULE + "::test_dedicated_budgets_and_cleanup", MODULE + "::test_failure_cleanup")
ARMS = ("A", "B")
OPS = ("guard", "prepare", "compare", "release", "measure", "cleanup", "seal")
LIMIT = 131072
HEX = r"[0-9a-f]{64}"
CLOCK = time.monotonic_ns
GIB = 1024**3


class Refusal(Exception):
    """Fixed local category. Never format exception text into evidence."""


def require(value: object, code: str = "INVALID") -> None:
    if not value:
        raise Refusal(code)


def exact(x: object, fields: str) -> None:
    require(type(x) is dict and set(x) == set(fields.split()))


def positive(x: object) -> bool:
    return type(x) is int and 0 < x < 2**63


def string(x: object, pattern: str) -> bool:
    return type(x) is str and re.fullmatch(pattern, x) is not None


def digest(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def encode(x: object) -> bytes:
    return (
        json.dumps(x, sort_keys=True, separators=(",", ":"), allow_nan=False, ensure_ascii=True)
        + "\n"
    ).encode("ascii")


def unique(items: list[tuple[str, Any]]) -> Obj:
    x = dict(items)
    require(len(x) == len(items))
    return x


def refuse(_: str) -> NoReturn:
    raise Refusal("INVALID")


def decode(data: bytes) -> Any:
    return json.loads(data.decode("utf8"), object_pairs_hook=unique, parse_constant=refuse)


def private_dir(path: Path) -> int:
    # Parent RUNNER_TEMP is trusted. Refuse traversal anywhere in its path.
    require(path.is_absolute() and path.resolve(strict=True) == path)
    fd = os.open(path, os.O_DIRECTORY | os.O_NOFOLLOW | os.O_RDONLY)
    st = os.fstat(fd)
    if st.st_uid != os.getuid() or stat.S_IMODE(st.st_mode) != 0o700:
        os.close(fd)
        raise Refusal("DESTINATION")
    return fd


def regular(st: os.stat_result) -> None:
    require(
        stat.S_ISREG(st.st_mode)
        and st.st_nlink == 1
        and st.st_uid == os.getuid()
        and stat.S_IMODE(st.st_mode) == 0o600
        and st.st_size <= LIMIT,
        "DESTINATION",
    )


def read_at(parent: int, name: str) -> bytes:
    st = os.stat(name, dir_fd=parent, follow_symlinks=False)
    regular(st)
    with os.fdopen(
        os.open(name, os.O_NOFOLLOW | os.O_NONBLOCK | os.O_RDONLY, dir_fd=parent), "rb"
    ) as f:
        opened = os.fstat(f.fileno())
        regular(opened)
        data = f.read(LIMIT + 1)
        require(len(data) == opened.st_size and os.path.samestat(opened, st))
    final = os.stat(name, dir_fd=parent, follow_symlinks=False)
    regular(final)
    require(os.path.samestat(final, opened))
    return data


def record(path: Path, value: object) -> None:
    raw = encode(value)
    require(len(raw) <= LIMIT)
    d = private_dir(path.parent)
    try:
        fd = os.open(
            path.name,
            os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW | os.O_NONBLOCK,
            0o600,
            dir_fd=d,
        )
        with os.fdopen(fd, "wb", buffering=0) as f:
            before = os.fstat(fd)
            regular(before)
            require(f.write(raw) == len(raw), "DESTINATION")
            os.fsync(fd)
        require(
            read_at(d, path.name) == raw
            and os.path.samestat(before, os.stat(path.name, dir_fd=d, follow_symlinks=False)),
            "DESTINATION",
        )
    finally:
        os.close(d)


def read(path: Path) -> Any:
    d = private_dir(path.parent)
    try:
        raw = read_at(d, path.name)
        value = decode(raw)
        require(encode(value) == raw)
        return value
    finally:
        os.close(d)


def order(arm: str) -> tuple[str, ...]:
    require(arm in ARMS)
    return TESTS if arm == "A" else TESTS[::-1]


def operator(env: dict[str, str], *accounts: object) -> str:
    # Under 10**15 so the Actions numeric sender field is always exactly representable.
    login = env.get("GITHUB_ACTOR", "")
    require(
        string(OPERATOR_ID, r"[1-9][0-9]{0,14}")
        and env.get("GITHUB_ACTOR_ID") == OPERATOR_ID
        and string(login, r"[A-Za-z0-9]+(?:-[A-Za-z0-9]+)*")
        and len(login) <= 39
        and env.get("GITHUB_TRIGGERING_ACTOR") == login,
        "IDENTITY",
    )
    for account in accounts:
        require(
            type(account) is dict
            and positive(account.get("id"))
            and str(account["id"]) == OPERATOR_ID
            and account.get("type") == "User"
            and account.get("login") == login,
            "IDENTITY",
        )
    return digest(encode([OPERATOR_ID, login]))


def bind(env: dict[str, str], event: Obj) -> Obj:
    operator(env, event.get("sender"))
    return run_context(env, event)


def run_context(env: dict[str, str], event: Obj) -> Obj:
    fixed = {
        "GITHUB_REPOSITORY": REPO,
        "GITHUB_REPOSITORY_ID": str(RID),
        "GITHUB_ACTIONS": "true",
        "GITHUB_EVENT_NAME": "push",
        "GITHUB_REF": REF,
        "GITHUB_RUN_ATTEMPT": "1",
        "GITHUB_RUN_NUMBER": "1",
        "GITHUB_WORKFLOW_REF": f"{REPO}/{FLOW}@{REF}",
        "SOURCE_SHA": SHA,
        "SOURCE_TREE": TREE,
        "RUNNER_ENVIRONMENT": "github-hosted",
        "RUNNER_OS": "Linux",
        "RUNNER_ARCH": "X64",
    }
    require(
        all(env.get(k) == v for k, v in fixed.items()) and not env.get("RUNNER_DEBUG"), "IDENTITY"
    )
    head = env["GITHUB_SHA"]
    require(string(head, r"[0-9a-f]{40}") and head != SHA and env["GITHUB_WORKFLOW_SHA"] == head)
    require(
        event["created"] is True
        and event["forced"] is False
        and event["deleted"] is False
        and event["before"] == "0" * 40
        and event["after"] == head
        and event["ref"] == REF
    )
    repo = event["repository"]
    require(
        positive(repo["id"])
        and repo["id"] == RID
        and repo["full_name"] == REPO
        and repo["visibility"] == "public"
        and repo["private"] is False
        and repo["default_branch"] == "main"
    )
    require(env["ARM"] in ARMS and string(env["GITHUB_RUN_ID"], r"[1-9]\d{0,17}"))
    return dict(
        protocol=1,
        repo=RID,
        run=int(env["GITHUB_RUN_ID"]),
        attempt=1,
        source=SHA,
        tree=TREE,
        workflow=head,
    )


def check_identity(root: Path, base: Obj, arm: str) -> None:
    exact(base, "protocol repo run attempt source tree workflow")
    require(
        arm in ARMS
        and positive(base["run"])
        and string(base["workflow"], r"[0-9a-f]{40}")
        and base["workflow"] != SHA
        and encode(base)
        == encode(
            dict(
                protocol=1,
                repo=RID,
                run=base["run"],
                attempt=1,
                source=SHA,
                tree=TREE,
                workflow=base["workflow"],
            )
        )
        and encode(read(root / "identity")) == encode(dict(base=base, arm=arm)),
        "IDENTITY",
    )


def operator_proof(base: Obj, arm: str) -> str:
    # Private continuity only. GitHub's authenticated run records are still required.
    return digest(encode([base, arm, operator(dict(os.environ))]))


def check_operator(root: Path, base: Obj, arm: str) -> None:
    check_identity(root, base, arm)
    require(read(root / "operator") == operator_proof(base, arm), "IDENTITY")


def git(where: Path, *args: str) -> bytes:
    return sp.check_output(
        ["git", "--no-optional-locks", *args],
        cwd=where,
        stderr=sp.DEVNULL,
        timeout=10,
        env={"PATH": "/usr/bin:/bin", "GIT_NO_LAZY_FETCH": "1", "GIT_TERMINAL_PROMPT": "0"},
    )


def source(where: Path) -> None:
    require(
        git(where, "rev-parse", "HEAD", "HEAD^{tree}").decode().splitlines() == [SHA, TREE],
        "SOURCE",
    )
    git(where, "diff", "--quiet", "HEAD", "--")


def guard(root: Path, src: Path, base: Obj, arm: str) -> None:
    control = src.parent / "control"
    require(Path(__file__).resolve() == control / DRIVER)
    source(src)
    require(
        git(control, "log", "-1", "--format=%H %P").decode().strip() == base["workflow"] + " " + SHA
    )
    require(
        git(control, "diff", "--name-status", "--no-renames", "-z", SHA, "HEAD")
        == f"A\0{DRIVER}\0A\0{FLOW}\0".encode()
    )
    git(control, "diff", "--quiet", "HEAD", "--")
    for item in (DRIVER, FLOW):
        require(stat.S_ISREG((control / item).lstat().st_mode))
        require(git(control, "ls-tree", "HEAD", item).startswith(b"100644 blob "))
    os.close(private_dir(root))
    require(not any(root.iterdir()))
    (root / "public").mkdir(mode=0o700)
    record(root / "identity", dict(base=base, arm=arm))


def get(path: str, token: str) -> Obj:
    # One fixed origin, no redirects, no public API bodies or arbitrary URL input.
    require(token and path.startswith("/actions/runs/"))
    conn = http.client.HTTPSConnection("api.github.com", timeout=6)
    try:
        conn.request(
            "GET",
            f"/repos/{REPO}" + path,
            headers={
                "Authorization": "Bearer " + token,
                "User-Agent": "prufai-r114",
                "Accept": "application/vnd.github+json",
            },
        )
        r = conn.getresponse()
        require(r.status == 200, "API")
        raw = r.read(1_048_577)
        require(len(raw) <= 1_048_576 and not r.getheader("Link"), "API")
        result = decode(raw)
        require(type(result) is dict)
        return dict(result)
    finally:
        conn.close()


# Ordered prerequisites from the pinned workflow. Release itself must never
# be a prerequisite for the other arm's release.
PREREQUISITES = (
    "Require standard hosted Linux without debug",
    "Check out diagnostic revision",
    "Check out original merge",
    "Require one direct child and exactly two added files",
    "Verify the runner and prepare the pinned workload",
    "Publish only the validated readiness receipt",
    "Compare both readiness receipts",
    "Publish only the validated pair acknowledgement",
)
FOLLOWING = (
    "Verify both acknowledgements and issue local permit",
    "Run only the assigned order once",
    "Verify ownership and clean up",
    "Validate and seal a minimal result",
    "Retain only the validated result",
)


# Use the existing artifact clock allowance only across clocks (runner vs
# service). Queued timeline updates do not excuse reversed step ordering.
CLOCK_SKEW = 5


def timestamp(value: object) -> datetime | None:
    # fromisoformat discards digits after microseconds. Only zero padding is lossless.
    if not string(
        value, r"\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.[0-9]{1,6}0*)?(?:Z|[+-]\d\d:[0-5]\d)"
    ):
        return None
    try:
        instant = datetime.fromisoformat(str(value))
        # Distinct microseconds can share a float. Bind only lossless epoch values.
        if datetime.fromtimestamp(instant.timestamp(), timezone.utc) != instant:
            return None
        return instant
    except (ValueError, OverflowError, OSError):
        return None


def epoch(value: object) -> float:
    instant = timestamp(value)
    if instant is None:
        raise Refusal("JOBS")
    return instant.timestamp()


def check_steps(
    job: Obj, releasing: str | None, run: Obj, now: float, uploads: dict[str, float] | None
) -> None:
    # Runner timeline updates are queued. Refuse any visible failure at once.
    # Require positive evidence for both acknowledgement uploads at the last
    # snapshot. Waiting for the peer's release itself would deadlock the pair.
    rows: Any = job.get("steps")
    require(type(rows) is list and job.get("completed_at") is None, "JOBS")
    created = epoch(run.get("created_at"))
    started = epoch(job.get("started_at"))
    latest = now + CLOCK_SKEW
    require(
        created <= epoch(run.get("run_started_at")) <= started <= latest
        and now - started <= 30 * 60 + CLOCK_SKEW,
        "JOBS",
    )
    if "created_at" in job:
        require(created <= epoch(job["created_at"]) <= started, "JOBS")
    if "updated_at" in run:
        require(created <= epoch(run["updated_at"]) <= latest, "RUN")
    number = 0
    done = 0
    waiting = False
    last = started
    names: list[str] = []
    for step in rows:
        n, name, status = step["number"], step["name"], step["status"]
        require(positive(n) and n > number and type(name) is str and name, "JOBS")
        number = n
        names.append(name)
        if status == "queued":
            require(step.get("started_at") is None, "JOBS")
        else:
            start = epoch(step.get("started_at"))
            require(not waiting and last <= start <= latest, "JOBS")
        if status == "completed":
            require(step["conclusion"] == "success", "JOBS")
            last = epoch(step.get("completed_at"))
            require(start <= last <= latest, "JOBS")
            done += 1
        else:
            require(
                status in ("queued", "in_progress")
                and step["conclusion"] is None
                and step.get("completed_at") is None,
                "JOBS",
            )
            waiting = True
    if releasing is not None:
        if names[:1] == ["Set up job"]:
            names = names[1:]
            rows = rows[1:]
            done -= 1
        expected = PREREQUISITES + FOLLOWING
        require(
            done >= len(PREREQUISITES)
            and tuple(names[: len(expected)]) == expected[: len(names)]
            and len(names) == len(set(names))
            and (job["name"] != "R114-" + releasing or done == len(PREREQUISITES)),
            "JOBS",
        )
        # Match the already verified artifact snapshot to each upload step.
        # Neither peer needs to finish release to establish these bounds.
        if uploads is None:
            raise Refusal("JOBS")
        for kind, index in (("ready", 5), ("ack", 7)):
            step = rows[index]
            uploaded = uploads[f"{kind}-{job['name'][-1]}.json"]
            require(
                epoch(step["started_at"]) - CLOCK_SKEW
                <= uploaded
                <= epoch(step["completed_at"]) + CLOCK_SKEW,
                "SKEW",
            )
            if done > index + 1:
                # Compare needs both ready uploads, release needs both acks.
                end = epoch(rows[index + 1]["completed_at"])
                require(all(uploads[f"{kind}-{a}.json"] <= end + CLOCK_SKEW for a in ARMS), "SKEW")


def validate_run(
    base: Obj,
    run: Obj,
    jobs: Obj,
    releasing: str | None = None,
    uploads: dict[str, float] | None = None,
) -> dict[str, int]:
    operator(dict(os.environ), run.get("actor"), run.get("triggering_actor"))
    expected = {
        "id": base["run"],
        "run_number": 1,
        "run_attempt": 1,
        "head_sha": base["workflow"],
        "head_branch": BRANCH,
        "event": "push",
        "path": FLOW,
        "status": "in_progress",
        "conclusion": None,
    }
    require(all(encode(run[k]) == encode(v) for k, v in expected.items()), "RUN")
    for repo in ("repository", "head_repository"):
        require(
            positive(run[repo]["id"])
            and run[repo]["id"] == RID
            and run[repo]["full_name"] == REPO
            and run[repo]["private"] is False,
            "RUN",
        )
    require(
        type(jobs["total_count"]) is int
        and type(jobs["jobs"]) is list
        and jobs["total_count"] == len(jobs["jobs"]) == 2,
        "JOBS",
    )
    ids: dict[str, int] = {}
    now = time.time()
    for j in jobs["jobs"]:
        require(
            positive(j["run_id"])
            and j["run_id"] == base["run"]
            and type(j["run_attempt"]) is int
            and j["run_attempt"] == 1
            and j["head_sha"] == base["workflow"]
            and j["status"] == "in_progress"
            and j["conclusion"] is None
            and j["labels"] == ["ubuntu-24.04"]
            and positive(j["id"])
            and j["name"] in ("R114-A", "R114-B"),
            "JOBS",
        )
        check_steps(j, releasing, run, now, uploads)
        ids[j["name"][-1]] = j["id"]
    require(len(set(ids.values())) == 2, "JOBS")
    return ids


def receipt(
    base: Obj, envhash: str, jobs: dict[str, int], arm: str, binding: str | None = None
) -> Obj:
    require(arm in ARMS and string(envhash, HEX) and (binding is None or string(binding, HEX)))
    return dict(
        base,
        match=envhash,
        arm=arm,
        jobs=jobs if binding else None,
        stage="ready" if binding is None else "ack",
        bind=binding,
    )


def pair(
    rows: Obj,
    base: Obj,
    fp: str,
    jobs: dict[str, int],
    arm: str,
    own_id: str,
    own_digest: str,
    binding: str | None,
    now: float,
) -> str | None:
    stage = "ack" if binding else "ready"
    names = {f"{kind}-{a}.json": (kind, a) for kind in ("ready", "ack") for a in ARMS}
    items = rows["artifacts"]
    require(
        type(items) is list
        and type(rows["total_count"]) is int
        and rows["total_count"] == len(items) <= 4,
        "PAIR",
    )
    seen: dict[str, tuple[int, int, str]] = {}
    times: dict[str, float] = {}
    for obj in items:
        n = obj["name"]
        require(
            n in names and n not in seen and obj["expired"] is False and positive(obj["id"]), "PAIR"
        )
        wr = obj["workflow_run"]
        require(
            positive(wr["id"])
            and wr["id"] == base["run"]
            and positive(wr["repository_id"])
            and positive(wr["head_repository_id"])
            and wr["repository_id"] == wr["head_repository_id"] == RID
            and wr["head_sha"] == base["workflow"]
            and wr["head_branch"] == BRANCH,
            "RUN",
        )
        # Artifacts must use UTC (Z or +00:00). Job and step times may
        # carry other offsets. Compare equivalent instants, never raw strings.
        created = timestamp(obj["created_at"])
        expires = timestamp(obj["expires_at"])
        if created is None or expires is None:
            raise Refusal("STALE")
        require(
            created.tzinfo == expires.tzinfo == timezone.utc
            and expires > created
            and expires.timestamp() > now
            and -CLOCK_SKEW <= now - created.timestamp() <= 180,
            "STALE",
        )
        times[n] = created.timestamp()
        require(positive(obj["size_in_bytes"]) and string(obj["digest"], "sha256:" + HEX), "PAIR")
        seen[n] = (obj["id"], obj["size_in_bytes"], obj["digest"])
    require(len(set(v[0] for v in seen.values())) == len(seen), "PAIR")
    prior = None
    for kind in ("ready", "ack"):
        subset = []
        for a in ARMS:
            name = f"{kind}-{a}.json"
            if name not in seen:
                continue
            body = encode(receipt(base, fp, jobs, a, prior))
            aid, size, sha = seen[name]
            expected = digest(body)
            if a == arm and kind == stage:
                require(str(aid) == own_id and own_digest == expected, "ARTIFACT_PROTOCOL")
            require(
                size == len(body) and hmac.compare_digest(sha, "sha256:" + expected),
                "ARTIFACT_PROTOCOL" if a == arm else "ENVIRONMENT_MISMATCH",
            )
            subset.append((name, aid, size, sha))
        if len(subset) != 2:
            return None
        require(
            abs(times[subset[0][0]] - times[subset[1][0]]) <= (60 if kind == "ready" else 15),
            "SKEW",
        )
        if kind == "ack":
            require(
                min(times[f"ack-{a}.json"] for a in ARMS)
                >= max(times[f"ready-{a}.json"] for a in ARMS),
                "STALE",
            )
        prior = digest(encode(subset))
        if kind == stage:
            return prior
        require(prior == binding, "SUBSTITUTED")
    raise Refusal("PAIR")


def remember(facts: Obj, key: str, value: object) -> None:
    # A clock allowance between systems does not apply to two observations
    # of the same immutable field. Keep earlier optional facts through gaps.
    require(encode(facts.setdefault(key, value)) == encode(value), "SUBSTITUTED")


def active(
    base: Obj,
    token: str,
    facts: Obj,
    releasing: str | None = None,
    uploads: dict[str, float] | None = None,
) -> dict[str, int]:
    path = f"/actions/runs/{base['run']}"
    run = get(path, token)
    listing = get(path + "/attempts/1/jobs?per_page=100", token)
    jobs = validate_run(base, run, listing, releasing, uploads)
    remember(facts, "run", [epoch(run["created_at"]), epoch(run["run_started_at"])])
    for job in listing["jobs"]:
        arm = job["name"][-1]
        remember(facts, arm, [job["id"], epoch(job["started_at"])])
        if "created_at" in job:
            remember(facts, arm + ":created", epoch(job["created_at"]))
        # The visible prefix may grow. Neither release needs the peer to
        # finish releasing. Do not bind a queued step to a speculative time.
        for step in job["steps"]:
            name = step["name"]
            # Bind each started slot before filtering names. Missing rows add
            # no evidence, but a visible replacement contradicts the prior job history.
            slot = f"{arm}:step:{step['number']}"
            if step["status"] != "queued" or slot in facts:
                remember(facts, slot, digest(encode(name)))
            if name not in PREREQUISITES and name not in ("Set up job", FOLLOWING[0]):
                continue
            key = arm + ":" + name
            if step["status"] != "queued":
                remember(facts, key, [step["number"], epoch(step["started_at"])])
            else:
                require(key not in facts, "JOBS")
            if step["status"] == "completed":
                remember(facts, key + ":end", epoch(step["completed_at"]))
            else:
                require(key + ":end" not in facts, "JOBS")
    return jobs


def comparison_id(root: Path, base: Obj, arm: str, facts: Obj) -> str:
    stamp = read(root / "started-compare")
    require(positive(stamp), "SUBSTITUTED")
    return digest(
        encode(
            [
                base,
                arm,
                stamp,
                read(root / "jobs"),
                read(root / "fingerprint"),
                read(root / "binding"),
                facts,
            ]
        )
    )


def comparison(root: Path, base: Obj, arm: str) -> tuple[Obj, str]:
    saved = read(root / "chronology")
    exact(saved, "facts proof")
    facts = saved["facts"]
    require(
        type(facts) is dict
        and all(k in facts for k in ("run", "A", "B", "ready-A.json", "ready-B.json")),
        "SUBSTITUTED",
    )
    proof = comparison_id(root, base, arm, facts)
    require(saved["proof"] == proof, "SUBSTITUTED")
    return facts, proof


def exchange(root: Path, base: Obj, arm: str, release: bool) -> None:
    token = os.environ["READ_TOKEN"]
    facts, earlier = comparison(root, base, arm) if release else ({}, None)
    jobs = active(base, token, facts)
    if release:
        require(encode(read(root / "jobs")) == encode(jobs), "JOBS")
    else:
        record(root / "jobs", jobs)
    fp = read(root / "fingerprint")
    binding = read(root / "binding") if release else None
    require(not release or string(binding, HEX))
    deadline = time.monotonic() + (30 if release else 75)
    while True:
        rows = get(f"/actions/runs/{base['run']}/artifacts?per_page=100", token)
        matched = pair(
            rows,
            base,
            fp,
            jobs,
            arm,
            os.environ["OWN_ID"],
            os.environ["OWN_DIGEST"],
            binding,
            time.time(),
        )
        # Include partial poll results. Retain the creation instant privately
        # without changing the wire digest shared by the two arms.
        for row in rows["artifacts"]:
            remember(
                facts,
                row["name"],
                [row["id"], row["size_in_bytes"], row["digest"], epoch(row["created_at"])],
            )
        require(time.monotonic() < deadline, "PAIR_TIMEOUT")
        if matched:
            break
        time.sleep(5)
    if release:
        uploads = {row["name"]: epoch(row["created_at"]) for row in rows["artifacts"]}
        require(jobs == active(base, token, facts, arm, uploads), "JOBS")
        # Revalidate private state after the last remote read and before granting permission.
        require(comparison(root, base, arm)[1] == earlier, "SUBSTITUTED")
        check_operator(root, base, arm)
        require(time.monotonic() < deadline, "JOBS")
        permit = dict(at=CLOCK(), arm=arm, base=base, match=fp, ack=matched)
        record(
            root / "confirmed",
            dict(permit=digest(encode(permit)), binding=binding, jobs=jobs, chronology=earlier),
        )
        check_operator(root, base, arm)
        record(root / "permit", permit)
    else:
        record(root / "binding", matched)
        record(root / "chronology", dict(facts=facts, proof=comparison_id(root, base, arm, facts)))
        record(root / "public" / f"ack-{arm}.json", receipt(base, fp, jobs, arm, matched))


# Host checks are made during normal preparation only. No acquisition warm-up.
PY = Path("/opt/hostedtoolcache/Python/3.11.18/x64")
NODE = Path("/opt/hostedtoolcache/node/24.22.3/x64")
NAMES = ("postgres", "regression", "practice", "storage")
PINS = (PG, REDIS, REDIS, MINIO)


def environment(root: Path) -> dict[str, str]:
    return {
        "PATH": f"{PY}/bin:{NODE}/bin:/usr/local/bin:/usr/bin:/bin",
        "LD_LIBRARY_PATH": str(PY / "lib"),
        "HOME": str(root / "home"),
        "CI": "true",
        "LANG": "C.UTF-8",
        "GITHUB_ACTIONS": "true",
        "PYTHONDONTWRITEBYTECODE": "1",
        "PLAYWRIGHT_BROWSERS_PATH": str(root / "chromium"),
        "PIP_RETRIES": "0",
        "npm_config_fetch_retries": "0",
        "AWS_EC2_METADATA_DISABLED": "true",
    }


def cmd(
    *args: str,
    timeout: int = 15,
    env: dict[str, str] | None = None,
    cwd: Path | None = None,
    quiet: bool = False,
) -> bytes:
    # Private child outputs are never interpolated in public diagnostics.
    child = sp.run(
        args,
        stdin=sp.DEVNULL,
        stdout=sp.DEVNULL if quiet else sp.PIPE,
        stderr=sp.DEVNULL,
        timeout=timeout,
        check=True,
        env=env or {"PATH": "/usr/local/bin:/usr/bin:/bin", "HOME": "/nonexistent"},
        cwd=cwd,
    )
    data = child.stdout or b""
    require(len(data) <= 1048576)
    return bytes(data)


def docker(*args: str, timeout: int = 10, extra: dict[str, str] | None = None) -> bytes:
    return cmd(
        "docker",
        *args,
        timeout=timeout,
        env={
            "PATH": "/usr/local/bin:/usr/bin:/bin",
            "HOME": os.environ["RUNNER_TEMP"] + "/r114/home",
            **(extra or {}),
        },
    )


def one(raw: bytes) -> Obj:
    x = decode(raw)
    require(type(x) is list and len(x) == 1 and type(x[0]) is dict)
    return dict(x[0])


def ident(raw: bytes) -> str:
    require(re.fullmatch(rb"[0-9a-f]{64}\n?", raw), "IDENTITY")
    return raw.decode("ascii").strip()


def cgroups() -> list[Path]:
    root = Path("/sys/fs/cgroup")
    (suffix,) = [
        x[3:] for x in Path("/proc/self/cgroup").read_text().splitlines() if x.startswith("0::/")
    ]
    group = (root / suffix.lstrip("/")).resolve(strict=True)
    require(group.is_relative_to(root) and (root / "cgroup.controllers").is_file(), "ENGINE")
    paths = []
    while group != root:
        paths.append(group)
        group = group.parent
    return paths


def pressure() -> list[int]:
    result = []
    for resource in ("cpu", "memory", "io"):
        line = Path("/proc/pressure", resource).read_text().splitlines()[0]
        require(line.startswith("some "))
        result.append(int(line.split("total=")[1]))
    # A cgroup root has no parent CPU quota. Report unavailable counters separately.
    groups = cgroups()
    cpu = dict(
        row.split()
        for row in ((groups or [Path("/sys/fs/cgroup")])[0] / "cpu.stat").read_text().splitlines()
    )
    result.extend(int(cpu.get(x, "-1")) for x in ("nr_throttled", "throttled_usec"))
    return result


def platform_facts(src: Path) -> Obj:
    osinfo = platform.freedesktop_os_release()
    kernel = platform.release()
    require(
        osinfo["ID"] == "ubuntu"
        and osinfo["VERSION_ID"] == "24.04"
        and platform.machine() == "x86_64"
        and platform.system() == "Linux",
        "PLATFORM",
    )
    require(os.environ["ImageVersion"] == IMAGE and kernel in KERNELS, "IMAGE")
    require(
        not any(
            k in os.environ
            for k in ("DOCKER_HOST", "DOCKER_CONTEXT", "DOCKER_API_VERSION", "DOCKER_TLS_VERIFY")
        )
    )
    require(stat.S_ISSOCK(os.stat("/var/run/docker.sock").st_mode))
    # Client maximum, negotiated API and daemon maximum must all agree.
    version = docker(
        "version",
        "--format",
        "{{.Client.Version}} {{.Server.Version}} {{.Client.DefaultAPIVersion}} "
        "{{.Client.APIVersion}} {{.Server.APIVersion}}",
    )
    require(version.strip() == b"28.0.4 28.0.4 1.48 1.48 1.48", "DOCKER")
    info = decode(docker("info", "--format", "{{json .}}"))
    require(
        info["NCPU"] == 4
        and info["Architecture"] == "x86_64"
        and info["OSType"] == "linux"
        and info["KernelVersion"] == kernel
        and info["CgroupVersion"] == "2",
        "ENGINE",
    )
    require(
        info["CgroupDriver"]
        and info["Driver"]
        and info["SecurityOptions"]
        and all("rootless" not in entry for entry in info["SecurityOptions"]),
        "ENGINE",
    )
    processors = [
        {
            k.strip(): v.strip()
            for k, v in (line.split(":", 1) for line in block.splitlines() if ":" in line)
        }
        for block in Path("/proc/cpuinfo").read_text().strip().split("\n\n")
    ]
    cpu = [
        tuple(
            p[k]
            for k in (
                "vendor_id",
                "cpu family",
                "model",
                "stepping",
                "cpu cores",
                "siblings",
                "flags",
            )
        )
        for p in processors
    ]
    require(
        len(processors) == os.cpu_count() == len(os.sched_getaffinity(0)) == 4
        and len(set(cpu)) == 1
        and all(cpu[0]),
        "CPU",
    )
    limits = []
    for group in cgroups():
        active = (group.parent / "cgroup.subtree_control").read_text().split()
        level = {}
        for name in (
            "cpu.max",
            "cpu.weight",
            "memory.max",
            "pids.max",
            "cpuset.cpus.effective",
            "io.max",
        ):
            if name.split(".")[0] in active:
                level[name] = (group / name).read_text().strip()
                require(level[name] or name == "io.max", "ENGINE")
        if "cpu.max" in level:
            quota, period = level["cpu.max"].split()
            require(quota == "max" or int(quota) >= 4 * int(period), "CPU")
        if "memory.max" in level:
            require(level["memory.max"] == "max" or int(level["memory.max"]) >= 14 * GIB, "MEMORY")
        limits.append(level)
    memory = int(Path("/proc/meminfo").read_text().splitlines()[0].split()[1]) * 1024
    require(14 * GIB <= memory <= 17 * GIB and 14 * GIB <= info["MemTotal"] <= 17 * GIB, "MEMORY")
    disk = shutil.disk_usage(src)
    require(disk.total >= 13 * GIB and disk.free >= 6 * GIB, "STORAGE")
    dev = cmd("findmnt", "-no", "SOURCE", "--target", str(src)).decode().strip()
    require(string(dev, r"/dev/[a-zA-Z0-9/_-]+"))
    storage = cmd("lsblk", "-dn", "-o", "TYPE,ROTA,LOG-SEC,PHY-SEC", dev).decode().split()
    require(len(storage) == 4 and storage[1] == "0", "STORAGE")
    counters = [x >= 0 for x in pressure()]
    return dict(
        counters=counters,
        image=IMAGE,
        kernel=kernel,
        cpu=cpu[0],
        limits=limits,
        driver=info["Driver"],
        cgroup=info["CgroupDriver"],
        memory=memory // (GIB // 4),
        capacity=disk.total // GIB,
        storage=storage,
        fs=cmd("stat", "-f", "-c", "%T", str(src)).decode().strip(),
        engine=version.decode().strip(),
        pg=PG,
        redis=REDIS,
        python="3.11.18",
        pytest="9.0.3",
    )


def network(root: Path) -> tuple[str, str]:
    owner = secrets.token_hex(16)
    net = "r114-" + owner
    record(root / "network-intent", owner)
    netid = ident(
        docker("network", "create", "--driver", "bridge", "--label", OWNER + "=" + owner, net)
    )
    record(root / "network", netid)
    verify_network(owner, netid)
    return owner, net


def verify_network(owner: str, netid: str) -> None:
    require(string(owner, r"[a-f0-9]{32}") and string(netid, HEX))
    obj = one(docker("network", "inspect", netid))
    require(
        obj["Id"] == netid
        and obj["Name"] == "r114-" + owner
        and obj["Labels"][OWNER] == owner
        and obj["Driver"] == "bridge",
        "OWNERSHIP",
    )


def verify_service(owner: str, index: int, cid: str, proof: str, x: Obj) -> None:
    require(string(owner, r"[0-9a-f]{32}") and string(cid, HEX) and 0 <= index <= 3, "OWNERSHIP")
    cfg = x["Config"]
    labels = cfg["Labels"]
    host = x["HostConfig"]
    require(
        x["Id"] == cid
        and cfg["Image"] == PINS[index]
        and host["Privileged"] is False
        and not host.get("Binds")
        and not host.get("VolumesFrom")
        and not host.get("PublishAllPorts")
        and all(
            m["Type"] == "volume" and m["Destination"] in ("/data", "/var/lib/postgresql/data")
            for m in x["Mounts"]
        ),
        "OWNERSHIP",
    )
    if index == 3:
        require(
            x["Name"] == "/prufai-ci-minio"
            and labels["org.prufai.purpose"] == "hosted-ci-minio"
            and labels["org.prufai.storage-ingress"] == "guarded-v1"
            and cfg["Entrypoint"] == ["/usr/local/bin/prufai-minio-ingress"]
            and len(x["Mounts"]) == 1
            and x["Mounts"][0]["Destination"] == "/data"
            and host["PortBindings"] == {"9000/tcp": [{"HostIp": "127.0.0.1", "HostPort": "9000"}]},
            "OWNERSHIP",
        )
        creds = [v for v in cfg["Env"] if v.startswith("MINIO_ROOT_PASSWORD=")]
        require(len(creds) == 1 and digest(creds[0].encode()) == proof, "OWNERSHIP")
    else:
        require(
            x["Name"] == "/r114-" + owner + "-" + NAMES[index]
            and labels[OWNER] == owner
            and host["NetworkMode"] == "r114-" + owner
            and string(proof, "sha256:" + HEX)
            and x["Image"] == proof,
            "OWNERSHIP",
        )
        if index:
            require(labels[LABEL] == owner + "-" + NAMES[index], "OWNERSHIP")
        port = "6379" if index else "5432"
        require(
            host["PortBindings"]
            == {port + "/tcp": [{"HostIp": "127.0.0.1", "HostPort": "" if index else port}]},
            "OWNERSHIP",
        )


def checked_service(root: Path, index: int) -> Obj:
    owner = read(root / "network-intent")
    item = read(root / f"owned-{index}")
    cid = item["id"]
    require(string(cid, HEX))
    x = one(docker("container", "inspect", cid))
    verify_service(owner, index, cid, item["proof"], x)
    return x


def services(root: Path) -> None:
    owner, net = network(root)
    ports = set()
    for i, role in enumerate(NAMES[:3]):
        image = PINS[i]
        docker("pull", image, timeout=120)
        inv = one(docker("image", "inspect", image))
        require(
            inv["Architecture"] == "amd64"
            and inv["Os"] == "linux"
            and image.split(":")[0] + "@" + image.split("@")[1] in inv["RepoDigests"]
            and string(inv["Id"], "sha256:" + HEX),
            "PIN",
        )
        opts = [
            "--name",
            net + "-" + role,
            "--network",
            net,
            "--label",
            OWNER + "=" + owner,
            "--health-interval=5s",
            "--health-retries=10",
        ]
        secret = {}
        if i:
            opts += [
                "--publish",
                "127.0.0.1::6379",
                "--label",
                LABEL + "=" + owner + "-" + role,
                "--health-cmd=redis-cli ping",
                "--health-timeout=3s",
            ]
        else:
            secret = {
                "POSTGRES_USER": "prufai",
                "POSTGRES_DB": "prufai_browser",
                "POSTGRES_PASSWORD": secrets.token_hex(24),
            }
            opts += [
                "--publish",
                "127.0.0.1:5432:5432",
                "--health-cmd=pg_isready -U prufai -d prufai_browser",
                "--health-timeout=5s",
            ]
            for key in secret:
                opts += ["--env", key]
        record(root / f"intent-{i}", True)
        cid = ident(docker("create", *opts, image, extra=secret))
        record(root / f"owned-{i}", dict(id=cid, proof=inv["Id"]))
        require(checked_service(root, i)["State"]["Status"] == "created")
        require(ident(docker("start", cid)) == cid)
    # Only the existing service health checks. Never repeat an acquisition.
    limit = time.monotonic() + 60
    for i in range(3):
        while True:
            x = checked_service(root, i)
            require(x["State"]["Running"] is True)
            health = x["State"]["Health"]["Status"]
            if health == "healthy":
                break
            require(health == "starting" and time.monotonic() < limit, "HEALTH")
            time.sleep(1)
        if i:
            (binding,) = x["NetworkSettings"]["Ports"]["6379/tcp"]
            port = int(binding["HostPort"])
            require(
                binding["HostIp"] == "127.0.0.1" and 1024 <= port <= 65535 and port not in ports
            )
            ports.add(port)


def storage(root: Path, src: Path, env: dict[str, str]) -> list[str]:
    secret = secrets.token_hex(24)
    creds = {"MINIO_ROOT_USER": secrets.token_hex(10), "MINIO_ROOT_PASSWORD": secret}
    require(
        docker("ps", "-aq", "--no-trunc", "--filter", "name=^/prufai-ci-minio$") == b"", "OWNERSHIP"
    )
    record(root / "intent-3", True)
    raw = cmd("bash", "scripts/run-ci-minio.sh", "start", cwd=src, env=env | creds, timeout=370)
    rows = raw.splitlines()
    ids = [ident(v) for v in rows if re.fullmatch(rb"[0-9a-f]{64}", v)]
    (cid,) = ids
    record(root / "owned-3", dict(id=cid, proof=digest(("MINIO_ROOT_PASSWORD=" + secret).encode())))
    info = checked_service(root, 3)
    require(info["State"]["Running"] is True and info["Image"].encode() in rows, "STORAGE")
    checks = []
    for filename in (b"minio", b"prufai-minio-ingress"):
        (checksum,) = [
            v[:64].decode("ascii")
            for v in rows
            if re.fullmatch(rb"[0-9a-f]{64}  /usr/local/bin/" + filename, v)
        ]
        checks.append(checksum)
    cmd(
        str(PY / "bin/python"),
        "-c",
        "import os,boto3; from botocore.config import Config; "
        "boto3.client('s3',endpoint_url='http://127.0.0.1:9000',"
        "aws_access_key_id=os.environ['MINIO_ROOT_USER'],"
        "aws_secret_access_key=os.environ['MINIO_ROOT_PASSWORD'],"
        "region_name='us-east-1',config=Config(retries={'max_attempts':0}))"
        ".create_bucket(Bucket='prufai-ci')",
        cwd=src / "services/api",
        env=env | creds,
    )
    return checks


def prepare(root: Path, src: Path, base: Obj, arm: str) -> None:
    source(src)
    (root / "home").mkdir(mode=0o700)
    env = environment(root)
    python = str(PY / "bin/python")
    require(
        cmd(
            python,
            "-I",
            "-c",
            "import sys; print(sys.implementation.name,*sys.version_info[:3])",
            env=env,
        ).strip()
        == b"cpython 3 11 18",
        "PYTHON",
    )
    require(cmd(str(NODE / "bin/node"), "--version", env=env).strip() == b"v24.22.3", "NODE")
    facts = platform_facts(src)
    services(root)
    cmd(
        python,
        "-m",
        "pip",
        "install",
        "--upgrade",
        "pip>=26.2,<27",
        "setuptools>=84.1,<85",
        env=env,
        cwd=src,
        quiet=True,
        timeout=90,
    )
    cmd(
        python,
        "-m",
        "pip",
        "install",
        "-e",
        "services/api[dev]",
        "pytest==9.0.3",
        env=env,
        cwd=src,
        quiet=True,
        timeout=150,
    )
    require(
        cmd(python, "-I", "-c", "import pytest; print(pytest.__version__)", env=env).strip()
        == b"9.0.3",
        "PYTEST",
    )
    packages = decode(
        cmd(python, "-m", "pip", "list", "--format=json", "--disable-pip-version-check", env=env)
    )
    facts["dependencies"] = sorted((p["name"], p["version"]) for p in packages)
    cmd("npm", "ci", cwd=src / "apps/web", env=env, quiet=True, timeout=150)
    cmd("bash", "scripts/setup-media-runtime.sh", cwd=src, env=env, quiet=True, timeout=220)
    facts["minio"] = storage(root, src, env)
    tool = root / "browser"
    tool.mkdir(mode=0o700)
    for name in ("package.json", "package-lock.json"):
        shutil.copyfile(src / "infra/browser-tool" / name, tool / name)
    cmd("npm", "ci", "--ignore-scripts", cwd=tool, env=env, quiet=True, timeout=90)
    cli = str(tool / "node_modules/@playwright/test/cli.js")
    require(cmd("node", cli, "--version", env=env).strip() == b"Version 1.56.1")
    cmd(
        "node",
        cli,
        "install",
        "--with-deps",
        "chromium",
        cwd=tool,
        env=env,
        timeout=180,
        quiet=True,
    )
    js = """const {registry}=require('./node_modules/playwright-core/lib/server/registry/index.js');
    const fs=require('node:fs'), crypto=require('node:crypto'), cp=require('node:child_process');
    (async()=>{for(const n of ['chromium','chromium-headless-shell','ffmpeg']){
      const p=registry.findExecutable(n).executablePath();
      if(n==='chromium')cp.execFileSync(p,['--version']);
      const h=crypto.createHash('sha256');
      for await (const chunk of fs.createReadStream(p))h.update(chunk);
      console.log(h.digest('hex'));
    }})();"""
    binaries = cmd("node", "-e", js, cwd=tool, env=env, timeout=30).decode().splitlines()
    require(len(binaries) == 3 and all(string(v, HEX) for v in binaries))
    facts["binaries"] = binaries
    free = shutil.disk_usage(src).free
    require(free >= 2 * GIB, "STORAGE")
    facts["free"] = free // (2 * GIB)
    facts["observer"] = digest(Path(__file__).read_bytes())
    source(src)
    fp = digest(encode(facts))
    record(root / "fingerprint", fp)
    record(root / "public" / f"ready-{arm}.json", receipt(base, fp, {}, arm))


# pytest imports this module from the control checkout only. Never format a
# report, frame, command, byte stream or exception. Do not patch Popen or Docker.
PHASES = (
    "CREATE",
    "LOOKUP",
    "INSPECT",
    "START",
    "READINESS",
    "CLEANUP",
    "CLOCK",
    "HISTORY",
    "IMAGE",
    "CHECK",
    "TEST",
)
EVENTS = (
    "ENTER",
    "EXIT",
    "LAUNCH",
    "CHILD",
    "DEADLINE_EXIT_OBSERVED",
    "DEADLINE_EXIT_NOT_OBSERVED",
    "DEADLINE_EXIT_UNKNOWN",
    "COMMUNICATE",
    "STDOUT_EOF",
    "STDERR_EOF",
    "WAIT",
    "REAP_OK",
    "REAP_OTHER",
    "FIXTURE_IMAGE_RESOLVED",
    "FIXTURE_IMAGE_UNKNOWN",
    "FIXTURE_CREATE_SEEN",
    "FIXTURE_START_SEEN",
    "FIXTURE_DIE_SEEN",
    "FIXTURE_DESTROY_SEEN",
    "FIXTURE_PULL_SEEN",
    "TIMEOUT_ORIGINAL",
    "TIMEOUT_REMAINING",
    "TIMEOUT_UNKNOWN",
    "CLEAN",
    "UNVERIFIED",
    "CLOCK_BOTH",
    "CLOCK_STDOUT",
    "CLOCK_STDERR",
    "CLOCK_NONE",
    "CLOCK_UNKNOWN",
    "EXIT_OBSERVED",
    "EXIT_NOT_OBSERVED",
    "EXIT_UNKNOWN",
    "LOOKUP_EMPTY",
    "LOOKUP_ROW",
    "MATCH",
    "REFUSED",
)
OUTCOMES = (
    "VERIFIED",
    "NO_SAMPLE",
    "PROCESS_IO",
    "DEADLINE_PRELAUNCH",
    "DEADLINE_STREAMS",
    "DEADLINE_WAIT",
    "DEADLINE_FINAL",
    "SELECT_EMPTY",
    "STDERR",
    "OVERFLOW",
    "EXIT",
    "TIMESTAMP",
    "WINDOW",
    "UNKNOWN",
)
REASONS = (
    "NO_MATCH",
    "LOOKUP_FAILED",
    "MULTIPLE_MATCHES",
    "INVALID_ID",
    "IDENTITY_MISMATCH",
    "INSPECT_FAILED",
    "OWNERSHIP_REFUSED",
    "REMOVE_FAILED",
    "ACK_MISMATCH",
    "ABSENCE_CHECK_FAILED",
    "STILL_PRESENT",
    "INTERRUPTED",
)
MAX_EVENTS = 1024
MAX_NS = 120_000_000_000


def fixture_key(name: str, owner: str) -> None:
    require(
        string(name, r"prufai-redis-[0-9a-f]{32}")
        and string(owner, r"prufai_eval2_browser_[0-9a-f]{32}-(regression|practice)"),
        "OWNERSHIP",
    )


class Observer:
    def __init__(self) -> None:
        self.zero = CLOCK()
        self.timeline: list[list[Any]] = []
        self.keys: list[list[str]] = []
        self.roles: list[str] = []
        self.lost = False
        self.results: list[str] = []
        self.completed = 0
        self.started = 0
        self.frames: dict[Any, str] = {}
        self.commands: dict[int, tuple[int, str]] = {}
        self.eof: set[int] = set()
        self.seq: tuple[str, ...] = ()
        self.reports: list[str] = []
        self.collected = False

    def setup(self, module: Any, arm: str) -> None:
        self.seq = order(arm)
        require(sys.gettrace() is None and sys.getprofile() is None, "OBSERVER")
        methods = ("_execute_child", "_communicate", "_wait")
        for method in methods:
            self.frames[getattr(sp.Popen, method).__code__] = method
        for method in ("_observed", "_cleanup", "_lookup", "_matches", "_note_create"):
            self.frames[getattr(module, method).__code__] = method
        # Derive the branch from the installed CPython source. No payload reads.
        communicate: Any = sp.Popen
        lines, first = inspect.getsourcelines(communicate._communicate)
        self.eof = {
            first + i
            for i, line in enumerate(lines)
            if i >= 2
            and line.strip() == "selector.unregister(key.fileobj)"
            and lines[i - 1].strip() == "if not data:"
            and lines[i - 2].strip().startswith("data = os.read(key.fd,")
        }
        require(len(self.eof) == 1, "OBSERVER")
        cleanup_lines, n = inspect.getsourcelines(module._cleanup)
        (self.clean_line,) = [
            n + i for i, v in enumerate(cleanup_lines) if v.strip() == "return None"
        ]
        self.collected = True

    def emit(self, phase: str, event: str, index: int = 0) -> None:
        now = CLOCK() - self.zero
        if not (0 <= now <= MAX_NS and len(self.timeline) < MAX_EVENTS):
            self.lost = True
            return
        self.timeline.append([now, self.started, index, phase, event])

    def index(self, name: object) -> int:
        for i, k in enumerate(self.keys):
            if k[0] == name:
                return i + 1
        return 0

    def launch(self, frame: FrameType) -> tuple[int, str]:
        current = frame.f_back
        while current is not None:
            code = current.f_code
            if code.co_filename.endswith("/" + MODULE):
                local = current.f_locals
                if code.co_name == "_cleanup":
                    return self.index(local["name"]), "CLEANUP"
                if code.co_name == "_observed":
                    op = frame.f_locals["self"].args[1]
                    return self.index(local["name"]), {
                        "info": "CLOCK",
                        "events": "HISTORY",
                        "image": "IMAGE",
                    }.get(op, "CHECK")
                if code.co_name == "_owned_service":
                    phase = local["phase"]
                    if phase == "CREATE":
                        name, owner = local["name"], local["owner"]
                        fixture_key(name, owner)
                        require(len(self.keys) < 3 and self.index(name) == 0)
                        self.keys.append([name, owner, ""])
                        self.roles.append(
                            "REGRESSION" if owner.endswith("-regression") else "PRACTICE"
                        )
                    require(phase in PHASES)
                    return self.index(local["name"]), phase
            current = current.f_back
        return 0, "CHECK"

    def trace(self, frame: FrameType, event: str, arg: Any) -> Any:
        kind = self.frames.get(frame.f_code)
        if kind is None or self.lost:
            return None
        try:
            self.observe(kind, frame, event, arg)
        except Exception:
            self.lost = True
            return None
        return self.trace

    @staticmethod
    def deadline_exit(pid: int) -> str:
        # Sample only while our POSIX child remains unreaped, before run() kills it.
        # This is status at observation time, never an exit timestamp.
        try:
            fd = os.pidfd_open(pid, 0)
            try:
                poller = select.poll()
                poller.register(fd, select.POLLIN)
                ready = poller.poll(0)
                if not ready:
                    return "DEADLINE_EXIT_NOT_OBSERVED"
                if ready[0][1] & select.POLLIN:
                    return "DEADLINE_EXIT_OBSERVED"
            finally:
                os.close(fd)
        except (OSError, AttributeError):
            pass
        return "DEADLINE_EXIT_UNKNOWN"

    def observe(self, kind: str, frame: FrameType, event: str, arg: Any) -> None:
        if event == "line" and (kind != "_communicate" or frame.f_lineno not in self.eof):
            return
        local = frame.f_locals
        if event == "call":
            frame.f_trace_lines = kind == "_communicate"
        if kind in ("_execute_child", "_communicate", "_wait"):
            proc = local["self"]
            token = id(proc)
            if event == "call" and kind == "_execute_child":
                self.commands.pop(token, None)
                if isinstance(proc.args, (tuple, list)) and proc.args[0] == "docker":
                    self.commands[token] = self.launch(frame)
            if token not in self.commands:
                return
            index, phase = self.commands[token]
            if event == "call":
                self.emit(
                    phase,
                    {"_execute_child": "LAUNCH", "_communicate": "COMMUNICATE", "_wait": "WAIT"}[
                        kind
                    ],
                    index,
                )
            elif event == "return" and kind == "_execute_child" and positive(proc.pid):
                self.emit(phase, "CHILD", index)
            elif event == "return" and kind == "_wait" and type(arg) is int:
                self.emit(phase, "REAP_OK" if arg == 0 else "REAP_OTHER", index)
                self.commands.pop(token, None)
            elif event == "exception" and kind == "_communicate" and arg[0] is sp.TimeoutExpired:
                self.emit(
                    phase,
                    self.deadline_exit(proc.pid)
                    if proc.returncode is None
                    else "DEADLINE_EXIT_UNKNOWN",
                    index,
                )
            elif event == "line":
                stream = local["key"].fileobj
                require(stream is proc.stdout or stream is proc.stderr)
                self.emit(phase, "STDOUT_EOF" if stream is proc.stdout else "STDERR_EOF", index)
            return
        if kind == "_note_create" and event == "call":
            budget = local["raw"].timeout
            shape = "UNKNOWN"
            if type(budget) is int and budget == 5:
                shape = "ORIGINAL"
            elif type(budget) is float and 0 < budget < 5:
                shape = "REMAINING"
            self.emit("CREATE", "TIMEOUT_" + shape, len(self.keys))
        if event != "return":
            return
        index = self.index(local.get("name"))
        if kind == "_lookup" and type(arg) is bytes:
            self.emit("LOOKUP", "LOOKUP_ROW" if arg else "LOOKUP_EMPTY", index)
        if kind == "_matches" and type(arg) is bool:
            self.emit("INSPECT", "MATCH" if arg else "REFUSED", index)
            if arg and index:
                key = self.keys[index - 1]
                require(key[2] in ("", local["cid"]) and string(local["cid"], HEX))
                key[2] = local["cid"]
        if kind == "_cleanup":
            # None can also be emitted while unwinding. Only the explicit
            # success return follows the final verified empty lookup.
            if (
                arg is None
                and local.get("reason") == "ABSENCE_CHECK_FAILED"
                and frame.f_lineno == self.clean_line
            ):
                self.emit("CLEANUP", "CLEAN", index)
            else:
                self.emit("CLEANUP", arg if arg in REASONS else "UNVERIFIED", index)
        if kind == "_observed" and type(arg) is tuple:
            seen, outcome, streams, exited = arg
            require(type(seen) is set, "OBSERVER")
            self.emit(
                "IMAGE",
                "FIXTURE_IMAGE_RESOLVED" if "image" in seen else "FIXTURE_IMAGE_UNKNOWN",
                index,
            )
            # Do not attribute a digest pull to a requester. Keep these
            # positive signals separate from the independent later window.
            for signal in ("create", "start", "die", "destroy", "pull"):
                if signal in seen:
                    self.emit("HISTORY", "FIXTURE_" + signal.upper() + "_SEEN", index)
            self.emit("CLOCK", outcome.name if outcome.name in OUTCOMES else "UNKNOWN", index)
            pipe = (
                streams.name if streams.name in ("BOTH", "STDOUT", "STDERR", "NONE") else "UNKNOWN"
            )
            self.emit("CLOCK", "CLOCK_" + pipe, index)
            self.emit(
                "CLOCK",
                "EXIT_OBSERVED"
                if exited is True
                else "EXIT_NOT_OBSERVED"
                if exited is False
                else "EXIT_UNKNOWN",
                index,
            )


obs = Observer()


def pytest_collection_finish(session: Any) -> None:
    require(not obs.collected)
    arm = os.environ["ARM"]
    require(tuple(i.nodeid for i in session.items) == order(arm), "ORDER")
    module = session.items[0].module
    require(Path(module.__file__).resolve() == Path.cwd() / MODULE)
    obs.setup(module, arm)


def pytest_runtest_logstart(nodeid: str) -> None:
    require(
        obs.collected and obs.started == obs.completed < 2 and obs.seq[obs.started] == nodeid,
        "ORDER",
    )
    require(sys.gettrace() is None)
    obs.started += 1
    obs.reports = []
    obs.emit("TEST", "ENTER")
    sys.settrace(obs.trace)


def pytest_runtest_logreport(report: Any) -> None:
    require(
        report.nodeid == obs.seq[obs.started - 1] and report.when in ("setup", "call", "teardown")
    )
    require(report.when not in obs.reports and report.outcome in ("passed", "failed", "skipped"))
    obs.reports.append(report.when)
    if report.when == "call":
        obs.results.append(report.outcome.upper())
    elif report.outcome != "passed":
        obs.lost = True


def pytest_runtest_logfinish(nodeid: str) -> None:
    sys.settrace(None)
    require(obs.seq[obs.started - 1] == nodeid and obs.completed + 1 == obs.started)
    obs.completed += 1
    obs.lost |= obs.reports != ["setup", "call", "teardown"]
    obs.emit("TEST", "EXIT")


def pytest_sessionfinish(session: Any, exitstatus: int) -> None:
    sys.settrace(None)
    record(
        Path(os.environ["R114_ROOT"]) / "trace",
        dict(
            timeline=obs.timeline,
            keys=obs.keys,
            roles=obs.roles,
            results=obs.results,
            complete=obs.collected and not obs.lost and obs.completed == obs.started == 2,
        ),
    )


def validate_trace(trace: Obj, arm: str) -> None:
    exact(trace, "timeline keys roles results complete")
    require(type(trace["complete"]) is bool)
    keys = trace["keys"]
    roles = trace["roles"]
    require(type(keys) is list and type(roles) is list and len(keys) == len(roles) <= 3)
    for i, (name, owner, cid) in enumerate(keys):
        fixture_key(name, owner)
        require(cid == "" or string(cid, HEX))
        require(roles[i] in ("REGRESSION", "PRACTICE") and owner.endswith("-" + roles[i].lower()))
    require(len({k[0] for k in keys}) == len(keys))
    require(
        type(trace["results"]) is list
        and len(trace["results"]) <= 2
        and all(r in ("PASSED", "FAILED", "SKIPPED") for r in trace["results"])
    )
    require(type(trace["timeline"]) is list and len(trace["timeline"]) <= MAX_EVENTS)
    last = -1
    for row in trace["timeline"]:
        require(type(row) is list and len(row) == 5)
        when, test, index, phase, event = row
        require(
            type(when) is int
            and 0 <= when <= MAX_NS
            and last <= when
            and type(test) is int
            and test in (1, 2)
            and type(index) is int
            and 0 <= index <= len(keys)
        )
        require(phase in PHASES and event in EVENTS + REASONS + OUTCOMES)
        last = when
    if trace["complete"]:
        require(
            len(trace["results"]) == 2
            and [r[1:] for r in trace["timeline"] if r[3] == "TEST"]
            == [
                [1, 0, "TEST", "ENTER"],
                [1, 0, "TEST", "EXIT"],
                [2, 0, "TEST", "ENTER"],
                [2, 0, "TEST", "EXIT"],
            ]
        )
    if trace["complete"] and trace["results"] == ["PASSED", "PASSED"]:
        require(len(keys) == 3 and all(k[2] for k in keys) and len({k[2] for k in keys}) == 3)
        require(len({k[1].rsplit("-", 1)[0] for k in keys}) == 1, "OWNERSHIP")
        successful_order(trace, arm)
        require(trace["timeline"][0][0] < trace["timeline"][-1][0], "OBSERVER")


def successful_order(trace: Obj, arm: str) -> None:
    # Consume the entire trace, including the forced failure's normal unwind.
    # No extra event, even a second otherwise valid signal, is a success.
    rows = iter(trace["timeline"])
    row = next(rows, None)

    def signal(index: int, phase: str, *allowed: str) -> str:
        nonlocal row
        if row is None:
            raise Refusal("OBSERVER")
        require(row[1:4] == [test, index, phase] and row[4] in allowed, "OBSERVER")
        event = str(row[4])
        row = next(rows, None)
        return event

    def command(index: int, phase: str) -> bool:
        for event in ("LAUNCH", "CHILD", "COMMUNICATE"):
            signal(index, phase, event)
        first = signal(index, phase, "STDOUT_EOF", "STDERR_EOF")
        signal(index, phase, "STDERR_EOF" if first == "STDOUT_EOF" else "STDOUT_EOF")
        signal(index, phase, "WAIT")
        if phase == "READINESS":
            return signal(index, phase, "REAP_OK", "REAP_OTHER") == "REAP_OK"
        signal(index, phase, "REAP_OK")
        return True

    index = 0
    for test, node in enumerate(order(arm), 1):
        signal(0, "TEST", "ENTER")
        dedicated = node == TESTS[0]
        acquired = []
        for role in ("REGRESSION", "PRACTICE") if dedicated else ("PRACTICE",):
            index += 1
            acquired.append(index)
            require(trace["roles"][index - 1] == role, "ORDER")
            command(index, "CREATE")
            command(index, "LOOKUP")
            signal(index, "LOOKUP", "LOOKUP_ROW")
            command(index, "INSPECT")
            signal(index, "INSPECT", "MATCH")
            command(index, "START")
            # inspect_fixture may retry docker inspect or exec. Its final
            # successful iteration requires both commands, in that order.
            consecutive = 0
            while row is not None and row[1:4] == [test, index, "READINESS"]:
                consecutive = consecutive + 1 if command(index, "READINESS") else 0
            require(consecutive >= 2, "OBSERVER")
        if dedicated:
            # Eight two-service selections, plus foreign-owner and reversed
            # role refusals. The equal-ID control never invokes Docker.
            for _ in range(8 * 4 + 2):
                command(0, "CHECK")
        for owned in reversed(acquired):
            command(owned, "CLEANUP")
            signal(owned, "LOOKUP", "LOOKUP_ROW")
            command(owned, "CLEANUP")
            signal(owned, "INSPECT", "MATCH")
            command(owned, "CLEANUP")
            command(owned, "CLEANUP")
            signal(owned, "CLEANUP", "CLEAN")
        for _ in acquired:
            command(0, "CHECK")
        signal(0, "TEST", "EXIT")
    require(row is None, "OBSERVER")


def check_permit(root: Path, base: Obj, arm: str, *, fresh: bool) -> Obj:
    check_identity(root, base, arm)
    p = read(root / "permit")
    exact(p, "at arm base match ack")
    require(
        encode(p["base"]) == encode(base)
        and p["arm"] == arm
        and string(p["ack"], HEX)
        and p["match"] == read(root / "fingerprint")
        and positive(p["at"])
        and (not fresh or 0 <= CLOCK() - p["at"] <= 10_000_000_000),
        "STALE",
    )
    jobs = read(root / "jobs")
    exact(jobs, "A B")
    require(positive(jobs["A"]) and positive(jobs["B"]) and jobs["A"] != jobs["B"], "JOBS")
    binding = read(root / "binding")
    require(string(binding, HEX))
    confirmed = dict(
        permit=digest(encode(p)),
        binding=binding,
        jobs=jobs,
        chronology=comparison(root, base, arm)[1],
    )
    require(encode(read(root / "confirmed")) == encode(confirmed), "SUBSTITUTED")
    for kind, prior in (("ready", None), ("ack", binding)):
        require(
            encode(read(root / "public" / f"{kind}-{arm}.json"))
            == encode(receipt(base, p["match"], jobs, arm, prior)),
            "SUBSTITUTED",
        )
    if not fresh:
        require(read(root / "consumed") == digest(encode(confirmed)), "SUBSTITUTED")
    return dict(
        at=p["at"],
        match=p["match"],
        ack=p["ack"],
        binding=binding,
        jobs=jobs,
        proof=digest(encode(confirmed)),
    )


def consume(root: Path, base: Obj, arm: str) -> str:
    checked = check_permit(root, base, arm, fresh=True)
    check_operator(root, base, arm)
    record(root / "consumed", checked["proof"])
    return str(checked["proof"])


def measurement_id(
    arm: str, proof: str, started: int, window: int, metrics: Obj, trace: Obj
) -> str:
    # Private only. The consumed proof already commits to the source, run,
    # both jobs and release. The trace includes the ordered ownership keys.
    require(string(proof, HEX) and positive(started) and positive(window), "SUBSTITUTED")
    return digest(encode(["measurement", arm, proof, started, window, metrics, trace]))


def cleanup_id(measured: str, started: int, rows: list[Obj], states: Obj) -> str:
    return digest(encode(["cleanup", measured, started, rows, states]))


def measure(root: Path, src: Path, base: Obj, arm: str) -> None:
    source(src)
    env = environment(root) | {
        "ARM": arm,
        "R114_ROOT": str(root),
        "PYTHONPATH": str(Path(__file__).parent),
        "PYTEST_DISABLE_PLUGIN_AUTOLOAD": "1",
    }
    proof = consume(root, base, arm)
    started = read(root / "started-measure")
    before = pressure()
    window = time.time_ns()
    record(root / "window", window)
    check_operator(root, base, arm)
    start = CLOCK()
    code = sp.run(
        [str(PY / "bin/python"), "-m", "pytest", "-q", "--tb=no", "-p", "r114", *order(arm)],
        cwd=src,
        env=env,
        stdin=sp.DEVNULL,
        stdout=sp.DEVNULL,
        stderr=sp.DEVNULL,
        timeout=95,
    ).returncode
    duration = CLOCK() - start
    record(root / "exit", "ZERO" if code == 0 else "NONZERO")
    metrics = dict(
        elapsed=duration,
        pressure=[
            a - b if min(a, b) >= 0 else None for a, b in zip(pressure(), before, strict=True)
        ],
    )
    record(root / "metrics", metrics)
    trace = read(root / "trace")
    validate_trace(trace, arm)
    source(src)
    require(
        code == 0 and trace["complete"] and trace["results"] == ["PASSED", "PASSED"], "TEST_FAILURE"
    )
    record(root / "measurement", measurement_id(arm, proof, started, window, metrics, trace))


def history(name: str, owner: str, cid: str, start: int, end: int) -> list[str]:
    # Read a closed window after pytest. No live event stream, proxy, or clock inference.
    require(positive(start) and positive(end) and 0 < end - start < 180_000_000_000)

    def stamp(ns: int) -> str:
        return f"{ns // 10**9}.{ns % 10**9:09}"

    raw = docker(
        "events",
        "--since",
        stamp(start),
        "--until",
        stamp(end),
        "--filter",
        "type=container",
        "--filter",
        f"label={LABEL}={owner}",
        "--filter",
        f"label={ACQ}={name}",
        "--format",
        "{{json .}}",
        timeout=4,
    )
    require(len(raw.splitlines()) < 256)
    known = ("create", "start", "die", "destroy")
    observed: list[str] = []
    prev = start
    for line in raw.splitlines():
        obj = decode(line)
        if obj["Action"] not in known:
            continue
        actor = obj["Actor"]
        tags = actor["Attributes"]
        require(
            obj["Type"] == "container"
            and tags["name"] == tags[ACQ] == name
            and tags[LABEL] == owner
            and tags["image"] == REDIS
        )
        require(string(actor["ID"], HEX) and cid in ("", actor["ID"]))
        cid = actor["ID"]
        require(type(obj["timeNano"]) is int and prev <= obj["timeNano"] <= end)
        require(not observed or known.index(obj["Action"]) > known.index(observed[-1]))
        prev = obj["timeNano"]
        observed.append(obj["Action"])
    return observed


def absence(name: str, owner: str, cid: str, miss: bool) -> str:
    fixture_key(name, owner)
    require(cid == "" or string(cid, HEX))
    rows = docker("ps", "-aq", "--no-trunc", "--filter", f"name=^/{name}$")
    if rows:
        hit = ident(rows)
        x = one(docker("container", "inspect", hit))
        cfg = x["Config"]
        require(
            cid in ("", hit)
            and x["Id"] == hit
            and x["Name"] == "/" + name
            and cfg["Image"] == REDIS
            and cfg["Labels"][LABEL] == owner
            and cfg["Labels"][ACQ] == name,
            "OWNERSHIP",
        )
        return "LATE_APPEARANCE" if miss else "STILL_PRESENT"
    if cid:
        require(docker("ps", "-aq", "--no-trunc", "--filter", "id=" + cid) == b"", "STILL_PRESENT")
    return "VERIFIED_ABSENT" if cid and not miss else "NO_MATCH_UNVERIFIED"


def after(trace: Obj, start: int) -> list[Obj]:
    end = time.time_ns()
    rows = []
    for i, (name, owner, cid) in enumerate(trace["keys"], 1):
        miss = any(row[2] == i and row[3:] == ["CLEANUP", "NO_MATCH"] for row in trace["timeline"])
        try:
            events = history(name, owner, cid, start, end)
        except Exception:
            events = []
        try:
            state = absence(name, owner, cid, miss)
        except Exception:
            state = "UNVERIFIED"
        rows.append(dict(events=events, evidence="SEEN" if events else "UNKNOWN", absence=state))
    return rows


def remove_service(root: Path, i: int) -> None:
    x = checked_service(root, i)
    cid = x["Id"]
    require(ident(docker("rm", "--force", "--volumes", cid)) == cid, "REMOVE")
    require(docker("ps", "-aq", "--no-trunc", "--filter", "id=" + cid) == b"", "REMOVE")


def remove_net(root: Path) -> None:
    nid = read(root / "network")
    verify_network(read(root / "network-intent"), nid)
    require(ident(docker("network", "rm", nid)) == nid, "REMOVE")
    require(docker("network", "ls", "-q", "--no-trunc", "--filter", "id=" + nid) == b"", "REMOVE")


def cleanup(root: Path, arm: str, base: Obj | None = None) -> None:
    states: dict[str, str] = {}
    measured: str | None = None
    rows: list[Obj] = []

    def sweep(key: str, work: Callable[[], None]) -> None:
        try:
            work()
        except KeyboardInterrupt:
            states[key] = "INTERRUPTED"
        except Exception:
            states[key] = "UNVERIFIED"
        else:
            states[key] = "VERIFIED_ABSENT"

    def standalone() -> None:
        nonlocal measured, rows
        trace = read(root / "trace")
        validate_trace(trace, arm)
        window = read(root / "window")
        # A failed measurement can still provide partial diagnostic history.
        # Never certify it. For success, inspect exactly the snapshot checked.
        if (root / "measurement").exists() or not (root / "error-measure").exists():
            if base is None:
                raise Refusal("IDENTITY")
            # Anchor the consumed marker to this invocation, even if a stale
            # trace, marker and matching measurement were moved together.
            permit = check_permit(root, base, arm, fresh=False)
            require(read(root / "exit") == "ZERO", "SUBSTITUTED")
            measured = measurement_id(
                arm,
                permit["proof"],
                read(root / "started-measure"),
                window,
                read(root / "metrics"),
                trace,
            )
            require(read(root / "measurement") == measured, "SUBSTITUTED")
        rows = after(trace, window)
        record(root / "history", rows)
        require(rows and all(r["absence"] == "VERIFIED_ABSENT" for r in rows), "ABSENCE")

    if (
        (root / "consumed").exists()
        or (root / "measurement").exists()
        or ((root / "started-measure").exists() and not (root / "error-measure").exists())
    ):
        sweep("standalone", standalone)
    for i in reversed(range(4)):
        if (root / f"intent-{i}").exists():

            def remove(index: int = i) -> None:
                remove_service(root, index)

            sweep(NAMES[i], remove)
    if (root / "network-intent").exists():
        sweep("network", lambda: remove_net(root))
    record(root / "cleanup", states)
    require(all(v == "VERIFIED_ABSENT" for v in states.values()), "CLEANUP")
    if measured is not None:
        record(
            root / "cleanup-proof",
            cleanup_id(measured, read(root / "started-cleanup"), rows, states),
        )


CATEGORIES = (
    "INVALID",
    "IDENTITY",
    "RUN",
    "JOBS",
    "API",
    "PAIR",
    "STALE",
    "ARTIFACT_PROTOCOL",
    "ENVIRONMENT_MISMATCH",
    "SUBSTITUTED",
    "SKEW",
    "PAIR_TIMEOUT",
    "SOURCE",
    "PLATFORM",
    "IMAGE",
    "DOCKER",
    "ENGINE",
    "CPU",
    "MEMORY",
    "STORAGE",
    "OWNERSHIP",
    "PIN",
    "HEALTH",
    "PYTHON",
    "PYTEST",
    "NODE",
    "ORDER",
    "TEST_FAILURE",
    "CLEANUP",
    "ABSENCE",
    "DESTINATION",
    "OBSERVER",
    "INTERRUPTED",
    "TIMEOUT",
    "REFUSED",
    "UNAVAILABLE",
)
ABSENT = (
    "UNVERIFIED",
    "NO_MATCH_UNVERIFIED",
    "VERIFIED_ABSENT",
    "LATE_APPEARANCE",
    "STILL_PRESENT",
)


def optional(path: Path, default: Any = None) -> Any:
    try:
        path.lstat()
    except FileNotFoundError:
        return default
    return read(path)


def seal(root: Path, base: Obj, arm: str) -> None:
    # Construct every public object anew. No exception/diagnostic parsing.
    states = optional(root / "cleanup", {})
    require(type(states) is dict and set(states) <= set(NAMES + ("network", "standalone")))
    require(all(v in ("UNVERIFIED", "VERIFIED_ABSENT", "INTERRUPTED") for v in states.values()))
    faults = {}
    for operation in OPS[:-1]:
        try:
            failure = read(root / ("error-" + operation))
        except FileNotFoundError:
            continue
        require(failure in CATEGORIES)
        faults[operation] = failure
    stages = {k: os.environ[k] for k in ("PREPARED", "MEASURED", "CLEANED")}
    require(all(v in ("success", "failure", "cancelled", "skipped") for v in stages.values()))
    # Do not echo disputed observations when the standalone sweep refused them.
    disputed = stages["MEASURED"] == "success" and states.get("standalone") == "UNVERIFIED"
    trace = None if disputed else optional(root / "trace")
    clean_trace = None
    if trace is not None:
        validate_trace(trace, arm)
        clean_trace = {k: trace[k] for k in ("roles", "timeline", "results", "complete")}
    status = optional(root / "exit", "UNKNOWN")
    require(status in ("ZERO", "NONZERO", "UNKNOWN"))
    metrics = optional(root / "metrics")
    if metrics is not None:
        exact(metrics, "elapsed pressure")
        require(
            positive(metrics["elapsed"])
            and metrics["elapsed"] <= MAX_NS
            and type(metrics["pressure"]) is list
            and len(metrics["pressure"]) == 5
            and all(n is None or (type(n) is int and 0 <= n <= 2**53) for n in metrics["pressure"])
        )
    rows = optional(root / "history", [])
    require(type(rows) is list and len(rows) <= 3)
    for row in rows:
        exact(row, "events evidence absence")
        require(row["evidence"] == ("SEEN" if row["events"] else "UNKNOWN"))
        require(row["absence"] in ABSENT and type(row["events"]) is list)
        require(
            row["events"]
            == [x for x in ("create", "start", "die", "destroy") if x in row["events"]]
        )
    completed = not faults and all(v == "success" for v in stages.values())
    require(completed or "failure" in stages.values() or "cancelled" in stages.values() or faults)
    # A failed operation may have refused these very values. Do not copy
    # opaque private state into its upload, even if it looks like a digest.
    verified: Obj = {}
    if completed:
        permit = check_permit(root, base, arm, fresh=False)
        if trace is None:
            raise Refusal("OBSERVER")
        require(
            metrics
            and trace["complete"]
            and trace["results"] == ["PASSED", "PASSED"]
            and status == "ZERO"
            and len(states) == 6
            and all(v == "VERIFIED_ABSENT" for v in states.values())
            and len(rows) == 3
            and all(r["absence"] == "VERIFIED_ABSENT" for r in rows)
        )
        stamps = {k: read(root / ("started-" + k)) for k in OPS[1:]}
        require(all(positive(t) for t in stamps.values()))
        measured = measurement_id(
            arm, permit["proof"], stamps["measure"], read(root / "window"), metrics, trace
        )
        require(
            read(root / "measurement") == measured
            and read(root / "cleanup-proof")
            == cleanup_id(measured, stamps["cleanup"], rows, states),
            "SUBSTITUTED",
        )
        times = list(stamps.values())
        require(
            all(a < b for a, b in zip(times, times[1:]))
            and times[-1] - times[0] < 1_800_000_000_000
            and stamps["release"] <= permit["at"] <= stamps["measure"]
            and stamps["measure"] - permit["at"] <= 10_000_000_000
            and trace["timeline"][-1][0]
            <= metrics["elapsed"]
            <= stamps["cleanup"] - stamps["measure"],
            "OBSERVER",
        )
        verified = {k: permit[k] for k in ("jobs", "match", "binding", "ack")}
        verified["stage_start_ns"] = {k: t - times[0] for k, t in stamps.items()}
        verified["metrics"] = metrics
    payload = dict(
        base,
        **verified,
        arm=arm,
        stages=stages,
        faults=faults,
        primary=next((k for k in faults if k != "cleanup"), "UNKNOWN" if not completed else "NONE"),
        pytest=status,
        observations=clean_trace,
        cleanup=states,
        history=rows,
        cli_startup="UNKNOWN",
        preliminary_communication="UNKNOWN",
        request_submission="UNKNOWN",
        daemon_receipt="UNKNOWN",
        daemon_response="UNKNOWN",
        precise_process_exit="UNKNOWN",
        engine_to_monotonic_alignment="UNKNOWN",
        provider="UNKNOWN",
        region="UNKNOWN",
        interpretation="DIAGNOSTIC_ONLY",
        historical_cause="UNRESOLVED",
        order_complete=completed,
    )
    if completed:
        check_operator(root, base, arm)
    record(
        root / "public" / f"result-{arm}.json",
        dict(payload=payload, sha256=digest(encode(payload))),
    )


def run(root: Path, src: Path, base: Obj, arm: str, op: str) -> int:
    require(op in OPS)
    if op == "guard":
        guard(root, src, base, arm)
        return 0
    check_identity(root, base, arm)
    try:
        record(root / ("started-" + op), CLOCK())
        if op == "prepare":
            prepare(root, src, base, arm)
        elif op in ("compare", "release"):
            exchange(root, base, arm, op == "release")
        elif op == "measure":
            measure(root, src, base, arm)
        elif op == "cleanup":
            cleanup(root, arm, base)
        elif op == "seal":
            seal(root, base, arm)
        return 0
    except (Exception, KeyboardInterrupt) as exc:
        category = "REFUSED"
        if isinstance(exc, Refusal) and exc.args and exc.args[0] in CATEGORIES:
            category = exc.args[0]
        elif isinstance(exc, KeyboardInterrupt):
            category = "INTERRUPTED"
        elif isinstance(exc, (sp.TimeoutExpired, TimeoutError)):
            category = "TIMEOUT"
        record(root / ("error-" + op), category)
        return 1


def main() -> int:
    try:
        os.umask(0o077)
        env = dict(os.environ)
        event = decode(Path(env["GITHUB_EVENT_PATH"]).read_bytes())
        root = Path(env["RUNNER_TEMP"]) / "r114"
        src = Path(env["GITHUB_WORKSPACE"]) / "tested"
        require(
            sys.platform == "linux"
            and os.getuid() != 0
            and src.parent == Path.cwd()
            and src.resolve() == src
        )
        require(len(sys.argv) == 2)
        op = sys.argv[1]
        arm = env["ARM"]
        require(string(OPERATOR_ID, r"[1-9][0-9]{0,14}"), "IDENTITY")
        try:
            base = bind(env, event)
            if op != "guard":
                check_operator(root, base, arm)
        except (Exception, KeyboardInterrupt):
            if op == "cleanup":
                # The always-run sweep can reclaim only this guarded job's owned resources.
                # With no valid operator it must fail and must never certify a measurement.
                base = run_context(env, event)
                check_identity(root, base, arm)
                record(root / "started-cleanup", CLOCK())
                record(root / "error-cleanup", "IDENTITY")
                cleanup(root, arm)
            return 1
        status = run(root, src, base, arm, op)
        if op == "guard" and status == 0:
            record(root / "operator", operator_proof(base, arm))
        return status
    except (Exception, KeyboardInterrupt):
        return 1


if __name__ == "__main__":
    sys.exit(main())
