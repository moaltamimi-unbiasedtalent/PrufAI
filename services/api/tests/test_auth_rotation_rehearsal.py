"""Offline safety controls; real cutover proof is a required Supply-chain step."""

import copy
import hashlib
import importlib.util
import io
import json
import secrets
from pathlib import Path
from types import SimpleNamespace

import pytest

ROOT = Path(__file__).resolve().parents[3]
SPEC = importlib.util.spec_from_file_location(
    "auth_rotation_rehearsal", ROOT / "scripts/storage-readiness/auth_rotation.py"
)
assert SPEC and SPEC.loader
rotation = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(rotation)


def test_forced_failure_is_redacted_and_preserves_completed_checks(tmp_path, capsys):
    canary = secrets.token_urlsafe(48)

    def fail(_args, _out, evidence):
        rotation.phase(evidence, "ownership")
        rotation.passed(evidence, "ownership")
        rotation.phase(evidence, "fixture_revocation")
        print(canary)
        import sys

        print(canary, file=sys.stderr)
        raise RuntimeError(canary)

    assert rotation.main([str(tmp_path), "--profile", "SYNTHETIC_TEST"], perform=fail) == 1
    captured = capsys.readouterr()
    assert captured.out == "AUTH_ROTATION_REHEARSAL = FAIL\n" and captured.err == ""
    data = (tmp_path / (rotation.NAME + ".json")).read_bytes()
    receipt = (tmp_path / (rotation.NAME + ".sha256")).read_text()
    assert receipt == f"{hashlib.sha256(data).hexdigest()}  {rotation.NAME}.json\n"
    evidence = json.loads(data)
    assert evidence["phase"] == "fixture_revocation" and evidence["status"] == "FAIL"
    assert evidence["checks"]["ownership"] == "PASS"
    assert evidence["checks"]["fixture_revocation"] == "NOT_RUN"
    assert evidence["boundaries"] == rotation.BOUNDARIES
    redacted = canary not in (captured.out + captured.err + data.decode() + receipt)
    # The detector must catch a deliberately unsafe control, entirely in memory.
    buffer = io.StringIO()
    buffer.write(str(RuntimeError(canary)))
    detected = canary in buffer.getvalue()
    buffer.close()
    canary = ""
    assert redacted is True
    assert detected is True


@pytest.mark.parametrize("exception", [KeyboardInterrupt, SystemExit])
def test_termination_retains_safe_failure(tmp_path, capsys, exception):
    def fail(*_args):
        raise exception("private")

    assert rotation.main([str(tmp_path), "--profile", "SYNTHETIC_TEST"], perform=fail) == 1
    assert "private" not in capsys.readouterr().out
    assert json.loads((tmp_path / (rotation.NAME + ".json")).read_text())["status"] == "FAIL"


def test_success_receipt_is_deterministic_and_cannot_overwrite(tmp_path):
    evidence = rotation.report()
    evidence.update(
        source_sha="a" * 40,
        source_tree="b" * 40,
        workflow_run="123",
        workflow_attempt="2",
        migration_head="0045_lid_writer_fencing",
        status="PASS",
        phase="complete",
    )
    evidence["checks"] = dict.fromkeys(rotation.CHECKS, "PASS")
    rotation.save(tmp_path, evidence)
    before = {path.name: path.read_bytes() for path in tmp_path.iterdir()}
    with pytest.raises(FileExistsError):
        rotation.save(tmp_path, evidence)
    other = tmp_path / "other"
    other.mkdir()
    rotation.save(other, evidence)
    assert {path.name: path.read_bytes() for path in other.iterdir()} == before
    assert all(path.stat().st_mode & 0o077 == 0 for path in other.iterdir())


@pytest.mark.parametrize(
    "change",
    [
        {"unexpected": "private"},
        {"source_sha": "private"},
        {"workflow_run": "private"},
        {"migration_head": "private"},
        {"phase": "private"},
        {"profile": "production"},
        {"status": "PASS"},
        {"boundaries": {}},
    ],
)
def test_receipt_rejects_unallowlisted_or_unproven_claims(tmp_path, change):
    evidence = rotation.report()
    evidence.update(change)
    with pytest.raises(ValueError):
        rotation.save(tmp_path, evidence)
    assert list(tmp_path.iterdir()) == []


def test_output_refuses_unsafe_or_existing_paths(tmp_path):
    safe = tmp_path / "safe"
    safe.mkdir(mode=0o700)
    assert rotation.output_directory(safe) == safe
    link = tmp_path / "link"
    link.symlink_to(safe, target_is_directory=True)
    with pytest.raises(ValueError):
        rotation.output_directory(link)
    safe.chmod(0o777)
    with pytest.raises(ValueError):
        rotation.output_directory(safe)
    safe.chmod(0o700)
    original = safe / (rotation.NAME + ".json")
    original.write_bytes(b"preserved")
    with pytest.raises(ValueError):
        rotation.output_directory(safe)
    assert original.read_bytes() == b"preserved"
    with pytest.raises(ValueError):
        rotation.output_directory(ROOT)


def test_cli_never_echoes_bad_arguments(tmp_path, capsys):
    assert rotation.main([str(tmp_path), "--profile", "PRIVATE_CANARY"]) == 1
    captured = capsys.readouterr()
    assert captured.out == "AUTH_ROTATION_REHEARSAL = FAIL\n" and captured.err == ""
    assert list(tmp_path.iterdir()) == []


class OwnedRig:
    mark = "o1b2-123456abcdef"

    def __init__(self):
        self.obj = {
            "Mounts": [{"Type": "volume", "Name": self.mark + "-rows"}],
            "NetworkSettings": {
                "Ports": {"5432/tcp": [{"HostIp": "127.0.0.1", "HostPort": "55449"}]}
            },
        }
        self.allowed = True

    def owned(self, kind, _name):
        if not self.allowed:
            raise AssertionError("owner mismatch")
        return copy.deepcopy(self.obj) if kind == "container" else {}


def database(rig):
    name = "o1b2_auth_rotation_123456abcdef"
    return SimpleNamespace(
        rig=rig,
        name=name,
        container=rig.mark + "-pg",
        volume=rig.mark + "-rows",
        url=f"postgresql+psycopg://synthetic@127.0.0.1:55449/{name}",
        sql=lambda _statement: name.encode(),
    )


def test_owned_database_guard():
    rig = OwnedRig()
    rotation.guard_database(rig, database(rig))


@pytest.mark.parametrize(
    "fault", ["label", "name", "prefix", "mount", "binding", "port", "identity"]
)
def test_ownership_refusal_precedes_database_access(fault):
    rig = OwnedRig()
    db = database(rig)
    touched = []
    db.sql = lambda _statement: touched.append(True) or b"wrong"
    if fault == "label":
        rig.allowed = False
    elif fault == "name":
        db.name = "protected_editorial"
    elif fault == "prefix":
        db.container = "another-container"
    elif fault == "mount":
        rig.obj["Mounts"][0]["Type"] = "bind"
    elif fault == "binding":
        rig.obj["NetworkSettings"]["Ports"]["5432/tcp"][0]["HostIp"] = "0.0.0.0"
    elif fault == "port":
        db.url = db.url.replace("55449", "5432")
    with pytest.raises((ValueError, AssertionError)):
        rotation.guard_database(rig, db)
    assert touched == ([True] if fault == "identity" else [])


def test_required_workflow_step_and_runtime_scope():
    workflow = (ROOT / ".github/workflows/supply-chain.yml").read_text()
    assert (
        "python scripts/storage-readiness/auth_rotation.py "
        '"$RUNNER_TEMP/o1a-containers" --profile SYNTHETIC_TEST' in workflow
    )
    assert "sha256sum --check auth-rotation-readiness.sha256" in workflow
    assert "continue-on-error" not in workflow


@pytest.mark.parametrize(
    "local,decoder,hosted,permitted",
    [
        (None, None, False, False),
        (None, "image", True, False),
        ("image", None, False, False),
        ("image", "decoder", False, True),
        (None, None, True, True),
    ],
)
def test_explicit_disposable_mode_required(monkeypatch, local, decoder, hosted, permitted):
    monkeypatch.setenv("PRUFAI_DISPOSABLE_OPERATIONS_TEST", "1")
    monkeypatch.setenv("GITHUB_ACTIONS", "true" if hosted else "false")
    args = SimpleNamespace(profile="SYNTHETIC_TEST", local_image=local, local_decoder=decoder)
    if permitted:
        assert rotation.preflight(args) == bool(local)
    else:
        with pytest.raises(ValueError):
            rotation.preflight(args)
