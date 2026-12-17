"""Private fault controls for the HUMAN_ONLY Speaking test observer."""

from __future__ import annotations

import io
import re
import secrets
import signal
import subprocess
from contextlib import redirect_stdout
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock, patch

import pytest

from app.config import Settings
from app.speaking_audio import media
from tests.integration_support import speaking_diagnostics as diagnostics
from tests.test_recorded_audio_postgresql_minio_integration import RecordedAudio


@pytest.mark.parametrize(
    ("arguments", "phase", "fault", "expected", "cleanup"),
    [
        (["-show_entries"], "metadata", "missing", "unavailable", "nonzero"),
        (["-show_entries"], "metadata", "held_start", "pipe_deadline", "timeout"),
        (["-show_frames"], "frames", "pipe", "pipe_deadline", "ok"),
        (["framecrc"], "decode", "exit", "exit_deadline", "unavailable"),
        (["-version"], "version", "exit", "exit_deadline", "ok"),
    ],
)
def test_deadline_and_cleanup_are_independent(
    tmp_path: Path, arguments: list[str], phase: str, fault: str, expected: str, cleanup: str
) -> None:
    # Drive the actual selector/exit branches without sleeping or launching a container.
    source = tmp_path / "synthetic"
    source.write_bytes(b"fixture")
    settings = Settings.model_construct(
        environment="test", audio_media_runtime="docker", audio_probe_timeout_seconds=15
    )
    child = Mock()
    child.poll.return_value = None if fault in {"held_start", "pipe", "exit"} else 0
    kill_group = Mock()
    launch = Mock(return_value=child)
    selector = Mock()
    selector.get_map.return_value = fault in {"held_start", "pipe"}
    if fault == "missing":
        child.returncode = 125  # docker run cannot start the requested image
    if fault == "exit":
        child.wait.side_effect = [subprocess.TimeoutExpired("private", 15), 0]
    cleanup_call = Mock(return_value=SimpleNamespace(returncode=int(cleanup == "nonzero")))
    if cleanup == "timeout":
        cleanup_call.side_effect = subprocess.TimeoutExpired("private", 5)
    elif cleanup == "unavailable":
        cleanup_call.side_effect = OSError("private")
    # A held client produces no pipe events. A stalled stream delivers a partial chunk.
    selector.select.return_value = (
        [(SimpleNamespace(fd=7, data=True), 1)] if fault == "pipe" else []
    )
    read = Mock(return_value=b"partial")
    clock = Mock(side_effect=[0, 1, 16])
    output = io.StringIO()
    original = media._run_bounded
    with (
        patch.object(media, "os", SimpleNamespace(killpg=kill_group, read=read)),
        patch.object(media, "time", SimpleNamespace(monotonic=clock)),
        patch.object(
            media, "selectors", SimpleNamespace(DefaultSelector=lambda: selector, EVENT_READ=1)
        ),
        patch.object(
            diagnostics,
            "subprocess",
            Mock(Popen=launch, run=cleanup_call, TimeoutExpired=subprocess.TimeoutExpired),
        ),
        redirect_stdout(output),
        pytest.raises(media.AudioMediaError) as failure,
        diagnostics.speaking_diagnostics(),
    ):
        media._inspect_command(
            settings, "ffmpeg" if phase == "decode" else "ffprobe", arguments, source
        )
    assert media._run_bounded is original and vars(media)["subprocess"] is subprocess
    assert launch.call_count == cleanup_call.call_count == 1
    assert launch.call_args.args[0][:2] == ["docker", "run"]
    assert read.call_count == int(fault == "pipe")
    if fault != "missing":
        kill_group.assert_called_once_with(child.pid, signal.SIGKILL)
    assert cleanup_call.call_args.kwargs["timeout"] == 5
    assert str(failure.value) == (
        "AUDIO.MEDIA_VALIDATOR_UNAVAILABLE"
        if fault == "missing"
        else "AUDIO.MEDIA_VALIDATION_TIMEOUT"
    )
    assert re.fullmatch(
        rf"SPEAKING_MEDIA \| spawn_ms=\d+ \| phase={phase} result={expected} ms=\d+"
        rf" \| cleanup={cleanup} ms=\d+\n",
        output.getvalue(),
    )


def test_diagnostics_exclude_private_inputs_and_bound_timings() -> None:
    canary = secrets.token_hex(24)
    unsafe = io.StringIO()
    print(f"Authorization: Bearer {canary}", file=unsafe)
    detected = canary in unsafe.getvalue()
    assert detected
    safe = io.StringIO()
    with (
        patch.object(media, "_run_bounded", side_effect=media.AudioMediaError(canary)),
        patch.object(diagnostics, "monotonic_ns", side_effect=[0, 10**18]),
        redirect_stdout(safe),
        pytest.raises(media.AudioMediaError),
        diagnostics.speaking_diagnostics(),
    ):
        media._run_bounded(["docker", canary], 15)
    client = Mock()
    client.request.return_value = SimpleNamespace(status_code=400, text=canary)
    audio = Mock(spec=RecordedAudio, client=client)
    with pytest.raises(pytest.fail.Exception) as failure:
        RecordedAudio.call(
            audio, "POST", f"/{canary}/finalize", {"Authorization": canary}, content=canary.encode()
        )
    leaked = canary in safe.getvalue() + str(failure.value)
    assert not leaked
    assert safe.getvalue() == "SPEAKING_MEDIA | phase=unknown result=error ms=120000\n"
    assert not failure.value.pytrace
    assert str(failure.value) == "Finalize expected HTTP 200, received HTTP 400"


def test_success_does_not_log_or_replace_output(capsys: pytest.CaptureFixture[str]) -> None:
    with patch.object(media, "_run_bounded", return_value=b"synthetic") as run:
        with diagnostics.speaking_diagnostics():
            assert media._run_bounded(["ffprobe", "-version"], 15) == b"synthetic"
        run.assert_called_once_with(["ffprobe", "-version"], 15)
    assert capsys.readouterr() == ("", "")
