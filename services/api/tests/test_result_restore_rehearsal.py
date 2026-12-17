"""Synthetic gate, ownership and public evidence contracts. Real restores run in Supply-chain."""

import hashlib
import importlib
import io
import json
import secrets
import sys
from dataclasses import fields, replace
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock
from uuid import uuid4

import pytest

ROOT = Path(__file__).resolve().parents[3]
sys.path.insert(0, str(ROOT / "scripts/storage-readiness"))
try:
    restore = importlib.import_module("result_restore")
finally:
    sys.path.pop(0)


def current():
    return restore.Reference(
        "0045_lid_writer_fencing",
        uuid4(),
        uuid4(),
        uuid4(),
        uuid4(),
        uuid4(),
        uuid4(),
        "1" * 64,
        uuid4(),
        "REVOKED",
        "2" * 64,
        "3" * 64,
        "4" * 64,
        "5" * 64,
    )


@pytest.mark.parametrize("field", [f.name for f in fields(restore.Reference)])
@pytest.mark.parametrize("missing", [True, False])
def test_each_missing_or_conflicting_fact_refuses_before_start(field, missing):
    trusted = current()
    value = getattr(trusted, field)
    changed = {"status": "RELEASED", "head": "0001_other"}.get(
        field, "0" * 64 if isinstance(value, str) else uuid4()
    )
    invalid = replace(trusted, **{field: None if missing else changed})
    callback = Mock()
    for expected, observed in ((trusted, invalid), (invalid, trusted)):
        with pytest.raises(ValueError):
            restore.start(expected, lambda value=observed: value, callback)
    callback.assert_not_called()


@pytest.mark.parametrize(
    "fault", ["absent", "self", "old", "missing_audit", "receipt", "interrupt", "read_error"]
)
def test_stale_snapshot_or_read_failure_cannot_grant_startup(fault):
    trusted = current()
    old = replace(trusted, status="RELEASED", revocation=None)
    read = Mock(return_value=old)
    expected = trusted
    if fault == "absent":
        expected = None
    if fault == "self":
        expected = old
    if fault == "missing_audit":
        expected = read.return_value = replace(trusted, audit="")
    if fault == "receipt":
        read.return_value = trusted
    if fault in ("interrupt", "read_error"):
        read.side_effect = KeyboardInterrupt if fault == "interrupt" else OSError
    callback = Mock()
    with pytest.raises((ValueError, KeyboardInterrupt, OSError)):
        restore.start(
            expected, read, callback, previous_receipt="PASS" if fault == "receipt" else None
        )
    callback.assert_not_called()


def test_previous_startup_does_not_authorize_another_restore():
    reference = current()
    launch = Mock(return_value="PASS")
    read = Mock(side_effect=[reference, replace(reference, status="RELEASED"), reference])
    receipt = restore.start(reference, read, launch)
    with pytest.raises(ValueError):
        restore.start(reference, read, launch, previous_receipt=receipt)
    with pytest.raises(ValueError):
        restore.start(reference, read, launch)
    launch.assert_called_once()
    restore.start(reference, read, launch)
    assert read.call_count == 3 and launch.call_count == 2


@pytest.mark.parametrize(
    "fault", ["owner", "name", "container", "volume", "url", "label", "identity"]
)
def test_unowned_or_misdirected_database_refused(fault):
    name = "prufai_eval2_source_" + uuid4().hex
    rig = Mock(mark="synthetic-local")
    db = SimpleNamespace(
        rig=rig,
        name=name,
        username="prufai",
        container=rig.mark + "-privacy-pg",
        volume=rig.mark + "-privacy-rows",
        url=f"postgresql+psycopg://prufai@127.0.0.1:55438/{name}",
        sql=Mock(return_value=b"other|prufai"),
    )
    rig.owned.return_value = {
        "Mounts": [{"Type": "volume", "Name": db.volume}],
        "NetworkSettings": {"Ports": {"5432/tcp": [{"HostIp": "127.0.0.1", "HostPort": "55438"}]}},
    }
    if fault == "owner":
        db.rig = Mock()
    elif fault == "label":
        rig.owned.side_effect = ValueError
    elif fault != "identity":
        setattr(db, fault, "other")
    with pytest.raises(ValueError):
        restore.disposable.own_database(rig, db, name)
    assert db.sql.call_count == int(fault == "identity")


@pytest.mark.parametrize("fault", ["key", "truncated", "modified", "migration"])
def test_authentication_before_restore(fault):
    head = current().head
    key = secrets.token_bytes(32)
    blob = restore.seal(b"PGDMP-synthetic", {}, head, key)
    if fault == "key":
        key = secrets.token_bytes(32)
    elif fault == "truncated":
        blob = blob[:-1]
    elif fault == "modified":
        blob = blob[:-1] + bytes([blob[-1] ^ 1])
    else:
        head = "0001_other"
    launch = Mock()
    with pytest.raises(ValueError):
        restore.start(current(), lambda: restore.verify(blob, key, head), launch)
    launch.assert_not_called()


def passing():
    return dict(
        restore.report(),
        source_sha="a" * 40,
        source_tree="b" * 40,
        workflow_run="713",
        workflow_attempt="1",
        migration_head=current().head,
        phase="complete",
        status="PASS",
        checks=dict.fromkeys(restore.CHECKS, "PASS"),
    )


@pytest.mark.parametrize(
    "field",
    [
        "unexpected",
        "source_sha",
        "source_tree",
        "workflow_run",
        "workflow_attempt",
        "migration_head",
        "profile",
        "phase",
        "status",
        "checks",
        "boundaries",
        "schema",
    ],
)
def test_public_evidence_rejects_unexpected_diagnostics(tmp_path, field):
    report = passing()
    if field in ("checks", "boundaries"):
        report[field]["error"] = "unsafe"
    else:
        report[field] = "unsafe"
    with pytest.raises(ValueError):
        restore.save(tmp_path, report)
    assert not list(tmp_path.iterdir())


@pytest.mark.parametrize("fault", ["cleanup", "attempt", "mix", "phase"])
def test_partial_or_mixed_pass_refused(tmp_path, fault):
    record = passing()
    if fault == "cleanup":
        record["checks"]["cleanup"] = "NOT_RUN"
    elif fault == "mix":
        record["workflow_run"] = "LOCAL"
    else:
        record.pop("workflow_attempt" if fault == "attempt" else "phase")
    with pytest.raises(ValueError):
        restore.save(tmp_path, record)
    assert not list(tmp_path.iterdir())


def test_minimized_repeatable_receipt(tmp_path):
    record = passing()
    for folder in ("a", "b"):
        out = tmp_path / folder
        out.mkdir()
        restore.save(out, record)
        data = (out / (restore.NAME + ".json")).read_bytes()
        assert json.loads(data) == record
        assert (
            out / (restore.NAME + ".sha256")
        ).read_text() == f"{hashlib.sha256(data).hexdigest()}  {restore.NAME}.json\n"
        with pytest.raises(FileExistsError):
            restore.save(out, record)
    assert (tmp_path / "a" / (restore.NAME + ".json")).read_bytes() == (
        tmp_path / "b" / (restore.NAME + ".json")
    ).read_bytes()


@pytest.mark.parametrize("exception", [RuntimeError, KeyboardInterrupt])
def test_failure_redaction_with_private_positive_detection(tmp_path, capsys, exception):
    out = tmp_path.resolve()
    canary = secrets.token_urlsafe(36)

    def exposed(blob):
        return canary in blob

    private = io.StringIO()
    print("diagnostic", canary, file=private)
    detected = exposed(private.getvalue())
    private.close()
    assert detected

    def fail(_args, _out, evidence):
        with restore.step(evidence, "verified_current_start"):
            print(canary)
            print(canary, file=sys.stderr)
            raise exception(canary)

    code = restore.main([str(out), "--profile", "SYNTHETIC_TEST"], perform=fail)
    stdout, stderr = capsys.readouterr()
    data = (out / (restore.NAME + ".json")).read_bytes()
    receipt = (out / (restore.NAME + ".sha256")).read_text()
    leaked = exposed(stdout + stderr + data.decode() + receipt)
    assert not leaked
    assert code == 1 and stdout == "RESULT_RESTORE_REHEARSAL = FAIL\n" and stderr == ""
    assert json.loads(data) == dict(restore.report(), phase="verified_current_start")
    assert receipt.split()[0] == hashlib.sha256(data).hexdigest()


@pytest.mark.parametrize("exception", [RuntimeError, KeyboardInterrupt])
def test_exception_leaves_no_owned_resources(monkeypatch, exception):
    check = SimpleNamespace(LABEL="synthetic")
    events: list[str] = []

    class Rig:
        def __init__(self, stack, image):
            self.mark = "local"
            stack.callback(events.append, "cleanup")

        def docker(self, kind, *args):
            assert args[-1] == f"label={check.LABEL}={self.mark}"
            events.append(kind)
            return b""

    monkeypatch.setitem(sys.modules, "check", SimpleNamespace(Rig=Rig, LABEL=check.LABEL))
    evidence = restore.report()
    with pytest.raises(exception), restore.disposable.resources("synthetic", evidence):
        raise exception
    assert events == ["cleanup", "container", "volume", "network"]
    assert evidence["checks"]["cleanup"] == "PASS" and evidence["status"] == "FAIL"
