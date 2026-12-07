"""Offline failure controls; real older-backup execution is mandatory in Supply-chain."""

import copy
import hashlib
import importlib
import io
import json
import secrets
import sys
from pathlib import Path
from types import SimpleNamespace
from uuid import uuid4

import pytest

ROOT = Path(__file__).resolve().parents[3]
sys.path.insert(0, str(ROOT / "scripts/storage-readiness"))
try:
    restore = importlib.import_module("auth_restore")
    encrypted = importlib.import_module("encrypted_backup")
finally:
    sys.path.pop(0)


def fixture_state():
    target, unrelated, one, two, control, audit = (uuid4() for _ in range(6))
    users = {
        target: ("target@example.invalid", "ACTIVE"),
        unrelated: ("other@example.invalid", "ACTIVE"),
    }
    sessions = {
        one: (target, "ACTIVE", "hash-one", 1, None, None),
        two: (target, "ACTIVE", "hash-two", 0, None, None),
        control: (unrelated, "ACTIVE", "hash-other", 0, None, None),
    }
    state = {
        "users": users,
        "sessions": sessions,
        "audit": {audit: "original-audit-hash"},
        "memberships": 0,
        "revoked": [],
    }
    fixture = restore.Fixture(
        target,
        unrelated,
        copy.deepcopy(sessions),
        copy.deepcopy(state["audit"]),
        copy.deepcopy(users),
    )
    return fixture, state


@pytest.mark.parametrize(
    "fault",
    [
        "missing_user",
        "unexpected_user",
        "wrong_user",
        "missing_session",
        "extra_session",
        "session_owner",
        "refresh_hash",
        "refresh_generation",
        "history",
        "membership",
    ],
)
def test_exact_inventory_refuses_uncertainty(fault):
    fixture, state = fixture_state()
    target_sid = next(k for k, v in state["sessions"].items() if v[0] == fixture.target)
    if fault == "missing_user":
        state["users"].pop(fixture.target)
    elif fault == "unexpected_user":
        state["users"][uuid4()] = ("unexpected@example.invalid", "ACTIVE")
    elif fault == "wrong_user":
        state["users"][fixture.target] = ("different@example.invalid", "ACTIVE")
    elif fault == "missing_session":
        state["sessions"].pop(target_sid)
    elif fault == "extra_session":
        state["sessions"][uuid4()] = state["sessions"][target_sid]
    elif fault in {"session_owner", "refresh_hash", "refresh_generation"}:
        row = list(state["sessions"][target_sid])
        row[{"session_owner": 0, "refresh_hash": 2, "refresh_generation": 3}[fault]] = (
            uuid4() if fault == "session_owner" else "different"
        )
        state["sessions"][target_sid] = tuple(row)
    elif fault == "history":
        state["audit"][next(iter(state["audit"]))] = "rewritten"
    else:
        state["memberships"] = 1
    with pytest.raises(ValueError):
        restore.validate_inventory(state, fixture)


@pytest.mark.parametrize("exception", [ValueError, RuntimeError, KeyboardInterrupt])
def test_failed_or_interrupted_recovery_never_starts_api(exception):
    launches = []

    def fail():
        raise exception("private")

    barrier = restore.Barrier(fail, fail)
    with pytest.raises(exception):
        barrier.recover()
    with pytest.raises(exception):
        barrier.start(lambda: launches.append(True), previous_receipt={"status": "PASS"})
    assert launches == []


def test_missing_commit_and_failed_independent_verification():
    committed = {"revoked": False}
    pending = {}

    def invalidate():
        pending["revoked"] = True  # Simulates a write not visible to a new connection.

    def verify():
        restore.require(committed["revoked"])

    barrier = restore.Barrier(verify, invalidate)
    with pytest.raises(ValueError):
        barrier.recover()
    assert pending["revoked"] and not committed["revoked"]
    launches = []
    with pytest.raises(ValueError):
        barrier.start(lambda: launches.append(True))
    assert launches == []


def test_stale_pass_does_not_authorize_another_target():
    current = {"ready": False}
    reads, launches = [], []

    def verify():
        reads.append(True)
        restore.require(current["ready"])

    def invalidate():
        current["ready"] = True

    barrier = restore.Barrier(verify, invalidate)
    previous = {"status": "PASS", "target": "another-owned-target"}
    with pytest.raises(ValueError):
        barrier.start(lambda: launches.append(True), previous_receipt=previous)
    barrier.recover()
    barrier.start(lambda: launches.append(True), previous_receipt=previous)
    current["ready"] = False  # Older state cannot reuse an earlier successful check.
    with pytest.raises(ValueError):
        barrier.start(lambda: launches.append(True), previous_receipt=previous)
    assert len(launches) == 1 and len(reads) == 4


class Rig:
    mark = "o1b2-123456abcdef"
    allowed = True

    def owned(self, kind, _name):
        if not self.allowed:
            raise AssertionError("owner mismatch")
        if kind == "container":
            return {
                "Mounts": [{"Type": "volume", "Name": self.mark + "-rows"}],
                "NetworkSettings": {
                    "Ports": {"5432/tcp": [{"HostIp": "127.0.0.1", "HostPort": "55449"}]}
                },
            }
        return {}


def database():
    rig = Rig()
    name = "o1b2_auth_restore_one_123456abcdef"
    db = SimpleNamespace(
        rig=rig,
        name=name,
        container=rig.mark + "-pg",
        volume=rig.mark + "-rows",
        url=f"postgresql+psycopg://synthetic@127.0.0.1:55449/{name}",
        sql=lambda _statement: name.encode(),
    )
    return rig, db


@pytest.mark.parametrize("fault", ["owner", "name", "port", "database_identity", "role"])
def test_real_boundary_guard_refuses_wrong_target(fault):
    rig, db = database()
    role = "auth_restore_one"
    if fault == "owner":
        rig.allowed = False
    elif fault == "name":
        db.name = "protected"
    elif fault == "port":
        db.url = db.url.replace("55449", "5432")
    elif fault == "database_identity":
        db.sql = lambda _statement: b"not-the-owned-database"
    else:
        role = "unknown"
    with pytest.raises((ValueError, AssertionError)):
        restore.guard_database(rig, db, role)


@pytest.mark.parametrize("fault", ["migration", "active", "indeterminate", "audit", "wrong_reason"])
def test_persisted_gate_rejects_bad_state(monkeypatch, fault):
    rig, db = database()
    fixture, state = fixture_state()
    for sid, row in list(state["sessions"].items()):
        if row[0] == fixture.target:
            state["sessions"][sid] = (
                row[0],
                "REVOKED",
                row[2],
                row[3],
                "timestamp",
                restore.REASON,
            )
            state["revoked"].append((fixture.target, str(sid), restore.REASON))
            state["audit"][uuid4()] = "new-audit"
    sid = next(k for k, v in state["sessions"].items() if v[0] == fixture.target)
    if fault in {"active", "indeterminate", "wrong_reason"}:
        row = list(state["sessions"][sid])
        row[1 if fault != "wrong_reason" else 5] = {
            "active": "ACTIVE",
            "indeterminate": None,
            "wrong_reason": "wrong",
        }[fault]
        state["sessions"][sid] = tuple(row)
    elif fault == "audit":
        state["revoked"].pop()
    monkeypatch.setattr(restore, "snapshot", lambda _database: state)
    original = db.sql
    db.sql = lambda statement: (
        original(statement)
        if statement.startswith("select current")
        else b"wrong_head"
        if fault == "migration"
        else b"0045_lid_writer_fencing"
    )
    with pytest.raises(ValueError):
        restore.verify_state(
            rig, db, "auth_restore_one", fixture, "0045_lid_writer_fencing", recovered=True
        )


@pytest.mark.parametrize("fault", ["wrong_key", "tampered", "migration"])
def test_existing_authenticated_backup_rejects_invalid_input(fault):
    key = secrets.token_bytes(32)
    envelope = encrypted.seal(b"PGDMP synthetic-only unit payload", {}, "head", key)
    if fault == "wrong_key":
        key = secrets.token_bytes(32)
    elif fault == "tampered":
        envelope = envelope[:-1] + bytes([envelope[-1] ^ 1])
    with pytest.raises(encrypted.BackupRejected):
        encrypted.verify(envelope, key, "different" if fault == "migration" else "head")


def test_failure_redaction_receipt_and_private_unsafe_control(tmp_path, capsys):
    canary = secrets.token_urlsafe(64)

    def fail(_args, _out, evidence):
        restore.phase(evidence, "ownership")
        restore.passed(evidence, "ownership")
        restore.phase(evidence, "committed_invalidation")
        print(canary)
        print(canary, file=sys.stderr)
        raise RuntimeError(canary)

    assert restore.main([str(tmp_path), "--profile", "SYNTHETIC_TEST"], perform=fail) == 1
    captured = capsys.readouterr()
    raw = (tmp_path / (restore.NAME + ".json")).read_bytes()
    receipt = (tmp_path / (restore.NAME + ".sha256")).read_text()
    absent = canary not in (captured.out + captured.err + raw.decode() + receipt)
    buffer = io.StringIO()
    buffer.write(str(RuntimeError(canary)))
    detected = canary in buffer.getvalue()
    buffer.close()
    canary = ""
    assert (
        absent
        and detected
        and captured.out == "AUTH_RESTORE_REHEARSAL = FAIL\n"
        and captured.err == ""
    )
    assert receipt == hashlib.sha256(raw).hexdigest() + "  " + restore.NAME + ".json\n"
    report = json.loads(raw)
    assert report["status"] == "FAIL" and report["phase"] == "committed_invalidation"
    assert (
        report["checks"]["ownership"] == "PASS"
        and report["checks"]["committed_invalidation"] == "NOT_RUN"
    )
    assert report["boundaries"] == restore.BOUNDARIES


@pytest.mark.parametrize(
    "change",
    [
        {"status": "PASS"},
        {"unexpected": "private"},
        {"source_sha": "private"},
        {"boundaries": {}},
        {"phase": "private"},
    ],
)
def test_receipt_rejects_unsafe_or_unproven_claims(tmp_path, change):
    evidence = restore.report()
    evidence.update(change)
    with pytest.raises(ValueError):
        restore.save(tmp_path, evidence)
    assert not list(tmp_path.iterdir())


def test_output_accepts_existing_other_rehearsals_but_never_overwrites_own(tmp_path):
    previous = tmp_path / "auth-rotation-readiness.json"
    previous.write_bytes(b"preserved")
    assert restore.output_directory(tmp_path) == tmp_path
    evidence = restore.report()
    restore.save(tmp_path, evidence)
    assert previous.read_bytes() == b"preserved"
    with pytest.raises(ValueError):
        restore.output_directory(tmp_path)
    with pytest.raises(FileExistsError):
        restore.save(tmp_path, evidence)


def test_fixed_cli_and_required_step(tmp_path, capsys):
    assert restore.main([str(tmp_path), "--profile", "PRIVATE_CANARY"]) == 1
    assert capsys.readouterr().out == "AUTH_RESTORE_REHEARSAL = FAIL\n"
    workflow = (ROOT / ".github/workflows/supply-chain.yml").read_text()
    assert (
        'python scripts/storage-readiness/auth_restore.py "$RUNNER_TEMP/o1a-containers"' in workflow
    )
    assert "sha256sum --check auth-restore-readiness.sha256" in workflow
    assert "continue-on-error" not in workflow


def test_persisted_gate_accepts_exact_committed_recovery(monkeypatch):
    rig, db = database()
    fixture, state = fixture_state()
    for sid, row in list(state["sessions"].items()):
        if row[0] == fixture.target:
            state["sessions"][sid] = (
                row[0],
                "REVOKED",
                row[2],
                row[3],
                "timestamp",
                restore.REASON,
            )
            state["revoked"].append((fixture.target, str(sid), restore.REASON))
            state["audit"][uuid4()] = "new-audit"
    monkeypatch.setattr(restore, "snapshot", lambda _database: state)
    original = db.sql
    db.sql = lambda statement: (
        original(statement)
        if statement.startswith("select current")
        else b"0045_lid_writer_fencing"
    )
    assert (
        restore.verify_state(
            rig, db, "auth_restore_one", fixture, "0045_lid_writer_fencing", recovered=True
        )
        is state
    )


def test_receipt_is_deterministic_and_preserves_input(tmp_path):
    evidence = restore.report()
    evidence.update(
        source_sha="a" * 40,
        source_tree="b" * 40,
        workflow_run="123",
        workflow_attempt="1",
        migration_head="0045_lid_writer_fencing",
        status="PASS",
        phase="complete",
    )
    evidence["checks"] = dict.fromkeys(restore.CHECKS, "PASS")
    before = copy.deepcopy(evidence)
    restore.save(tmp_path, evidence)
    other = tmp_path / "other"
    other.mkdir()
    restore.save(other, evidence)
    assert evidence == before
    for suffix in [".json", ".sha256"]:
        name = restore.NAME + suffix
        assert (tmp_path / name).read_bytes() == (other / name).read_bytes()
        assert (tmp_path / name).stat().st_mode & 0o077 == 0


def test_unsafe_output_paths_are_refused(tmp_path):
    safe = tmp_path / "safe"
    safe.mkdir(mode=0o700)
    link = tmp_path / "link"
    link.symlink_to(safe, target_is_directory=True)
    with pytest.raises(ValueError):
        restore.output_directory(link)
    safe.chmod(0o777)
    with pytest.raises(ValueError):
        restore.output_directory(safe)
    with pytest.raises(ValueError):
        restore.output_directory(ROOT)
