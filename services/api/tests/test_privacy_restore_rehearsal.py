"""O06A failure controls. Supply-chain also exercises the guarded PostgreSQL service."""

import hashlib
import importlib
import io
import json
import secrets
import sys
from dataclasses import replace
from datetime import datetime, timedelta, timezone
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock
from uuid import uuid4

import pytest

ROOT = Path(__file__).resolve().parents[3]
sys.path.insert(0, str(ROOT / "scripts/storage-readiness"))
try:
    restore = importlib.import_module("privacy_restore")
finally:
    sys.path.pop(0)


def reference():
    return restore.Reference(
        "0045_lid_writer_fencing",
        {
            k: hashlib.sha256(k.encode()).hexdigest()
            for k in (*restore.PRIVACY, *restore.HISTORY, "audit_events")
        },
        "REPORTED_HOLD",
        datetime.now(timezone.utc) + timedelta(hours=1),
    )


@pytest.mark.parametrize("table", [*restore.PRIVACY, *restore.HISTORY, "audit_events"])
@pytest.mark.parametrize("missing", [True, False])
def test_missing_or_conflicting_row_inventory_never_starts(table, missing):
    current = reference()
    rows = current.tables.copy()
    if missing:
        rows.pop(table)
    else:
        rows[table] = "0" * 64
    damaged = replace(current, tables=rows)
    launch = Mock()
    with pytest.raises(ValueError):
        restore.start(current, lambda: damaged, lambda: True, launch)
    if missing:
        with pytest.raises(ValueError):
            restore.start(damaged, lambda: damaged, lambda: True, launch)
    launch.assert_not_called()


@pytest.mark.parametrize(
    "fault",
    [
        "missing",
        "unresolved",
        "expired",
        "head",
        "receipt",
        "interrupted",
        "revoked",
        "foreign",
        "after_replay",
        "stale",
    ],
)
def test_barrier_rechecks_before_callback(fault):
    current = reference()
    observed = current
    replay = Mock(return_value=True)
    receipt = None
    if fault == "missing":
        current = None
    elif fault == "unresolved":
        current = observed = replace(current, status="REVIEW_REQUIRED")
    elif fault == "expired":
        current = observed = replace(current, due=datetime.now(timezone.utc) - timedelta(hours=1))
    elif fault == "head":
        observed = replace(current, head="0043_privacy_case_foundation")
    elif fault == "receipt":
        receipt = {"status": "PASS", "target": uuid4().hex}
    elif fault == "stale":
        observed = replace(current, status="REVIEW_REQUIRED")
    elif fault == "interrupted":
        replay.side_effect = InterruptedError()
    elif fault in ("revoked", "foreign"):
        replay.side_effect = PermissionError()
    read = Mock(side_effect=[observed, None if fault == "after_replay" else observed])
    launch = Mock()
    with pytest.raises((ValueError, InterruptedError, PermissionError)):
        restore.start(current, read, replay, launch, previous_receipt=receipt)
    launch.assert_not_called()
    if fault in ("revoked", "foreign", "interrupted", "after_replay"):
        replay.assert_called_once()


def test_no_cached_readiness():
    current = reference()
    launch = Mock()
    read = Mock(return_value=current)
    replay = Mock(return_value=True)
    for _ in range(2):
        restore.start(current, read, replay, launch)
    assert (read.call_count, replay.call_count, launch.call_count) == (4, 2, 2)
    read.return_value = None
    with pytest.raises(ValueError):
        restore.start(current, read, replay, launch)
    assert launch.call_count == 2


@pytest.mark.parametrize(
    "fault", ["rig", "name", "container", "mount", "owner", "port", "sql", "host"]
)
def test_database_ownership_refusal(fault, monkeypatch):
    name = "prufai_eval2_source_" + uuid4().hex
    rig = SimpleNamespace(mark="o1b2-test")
    db = SimpleNamespace(
        rig=rig,
        name=name,
        username="prufai",
        url=f"postgresql+psycopg://prufai@127.0.0.1:55438/{name}",
        container=rig.mark + "-privacy-pg",
        volume=rig.mark + "-privacy-rows",
        sql=Mock(return_value=(name + "|prufai").encode()),
    )
    owner = Mock(
        return_value={
            "NetworkSettings": {
                "Ports": {"5432/tcp": [{"HostIp": "127.0.0.1", "HostPort": "55438"}]}
            }
        }
    )
    monkeypatch.setattr(restore.safe, "owned_container", owner)
    restore.own_database(rig, db, name)
    db.sql.reset_mock()
    if fault == "rig":
        db.rig = object()
    elif fault == "name":
        db.name += "stale"
    elif fault == "container":
        db.container += "other"
    elif fault == "mount":
        db.volume += "other"
    elif fault == "owner":
        owner.side_effect = AssertionError()
    elif fault == "port":
        owner.return_value["NetworkSettings"]["Ports"]["5432/tcp"][0]["HostPort"] = "5432"
    elif fault == "host":
        db.url = db.url.replace("127.0.0.1", "example.invalid")
    else:
        db.sql.return_value = b"other|prufai"
    with pytest.raises((ValueError, AssertionError)):
        restore.own_database(rig, db, name)
    if fault != "sql":
        db.sql.assert_not_called()


@pytest.mark.parametrize("fault", ["key", "tamper", "truncate", "migration"])
def test_authenticated_dump_before_restore(fault):
    key = secrets.token_bytes(32)
    head = reference().head
    dump = b"PGDMP synthetic only"
    archive = restore.seal(dump, {}, head, key)
    assert restore.verify(archive, key, head).dump == dump
    restore.reject_archives(archive, key, head)
    if fault == "key":
        key = secrets.token_bytes(32)
    elif fault == "tamper":
        archive = archive[:-2] + bytes([archive[-2] ^ 1]) + archive[-1:]
    elif fault == "truncate":
        archive = archive[:20]
    else:
        head += "other"
    launch = Mock()
    with pytest.raises(restore.BackupRejected):
        restore.verify(archive, key, head)
        launch()
    launch.assert_not_called()


@pytest.mark.parametrize("interrupted", [False, True])
def test_owned_cleanup_on_both_paths(monkeypatch, interrupted):
    live: set[str] = set()

    def rig(stack, image):
        def docker(kind, *args):
            assert not live and args[-1] == "label=fixture=test"
            return b""

        live.add(image)
        stack.callback(live.remove, image)
        return SimpleNamespace(mark="test", docker=docker)

    monkeypatch.setitem(sys.modules, "check", SimpleNamespace(LABEL="fixture", Rig=rig))
    evidence = restore.report()

    def run():
        with restore.resources("owned", evidence):
            with restore.step(evidence, "current_state_restored"):
                if interrupted:
                    raise InterruptedError()

    if interrupted:
        with pytest.raises(InterruptedError):
            run()
    else:
        run()
    assert not live and evidence["checks"]["cleanup"] == "PASS"
    assert evidence["phase"] == "current_state_restored"


def test_failure_redaction_and_receipt(tmp_path, capsys):
    out = tmp_path.resolve()
    out.chmod(0o700)
    canary = secrets.token_hex(32)
    private = io.StringIO()
    print(canary, file=private)
    assert canary in private.getvalue()

    def broken(args, out, evidence):
        with restore.step(evidence, "independent_reference"):
            print(canary)
            print(canary, file=sys.stderr)
            raise RuntimeError(canary)

    args = [str(out), "--profile", "SYNTHETIC_TEST"]
    rc = restore.main(args, perform=broken)
    stdout, stderr = capsys.readouterr()
    assert rc == 1 and stdout == "PRIVACY_RESTORE_REHEARSAL = FAIL\n" and not stderr
    name = restore.NAME + ".json"
    data = (out / name).read_bytes()
    receipt = (out / (restore.NAME + ".sha256")).read_text()
    assert receipt == f"{hashlib.sha256(data).hexdigest()}  {name}\n"
    assert canary.encode() not in data and canary not in receipt
    assert json.loads(data) == {**restore.report(), "phase": "independent_reference"}
    assert restore.main(args, perform=broken) == 1
    assert (out / name).read_bytes() == data


@pytest.mark.parametrize(
    "field",
    [
        "phase",
        "checks",
        "profile",
        "source_sha",
        "source_tree",
        "workflow_run",
        "workflow_attempt",
        "migration_head",
        "boundaries",
        "unknown",
    ],
)
def test_unsafe_receipt_refused_before_write(tmp_path, field):
    evidence = restore.report()
    if field in ("checks", "boundaries"):
        evidence[field]["private"] = secrets.token_hex()
    else:
        evidence[field] = "forbidden-" + secrets.token_hex()
    with pytest.raises(ValueError):
        restore.save(tmp_path, evidence)
    assert not list(tmp_path.iterdir())


def test_no_incomplete_pass(tmp_path):
    with pytest.raises(ValueError):
        restore.save(tmp_path, {**restore.report(), "status": "PASS", "phase": "complete"})
    assert not list(tmp_path.iterdir())
