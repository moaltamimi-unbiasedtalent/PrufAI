"""Private fault controls for the shared Speaking test observer."""

from __future__ import annotations

import io
import json
import os
import re
import secrets
import signal
import subprocess
import sys
import uuid
from contextlib import nullcontext, redirect_stderr, redirect_stdout
from pathlib import Path
from types import SimpleNamespace
from typing import Any
from unittest.mock import Mock, patch
from xml.etree import ElementTree

import httpx
import pytest
from _pytest import junitxml
from fastapi.testclient import TestClient

from app.config import Settings
from app.speaking_audio import media
from app.speaking_audio.api import audio_error
from tests.integration_support import speaking_diagnostics as diagnostics
from tests.test_human_speaking_postgresql_minio_integration import HumanSpeaking
from tests.test_recorded_audio_postgresql_minio_integration import RecordedAudio
from tests.test_speaking_execution_postgresql_minio_integration import SpeakingProof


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


@pytest.mark.parametrize("speaker_type", [HumanSpeaking, SpeakingProof])
@pytest.mark.parametrize(
    ("case", "status", "result"),
    [
        ("pipe", 400, "pipe_deadline"),
        ("exit", 400, "exit_deadline"),
        ("missing", 503, "unavailable"),
        ("invalid_metadata", 400, "error"),
        ("success", 200, ""),
        ("expected_negative", 400, ""),
    ],
)
def test_submitted_observes_one_finalization(
    speaker_type: type[RecordedAudio], case: str, status: int, result: str
) -> None:
    # Drive both real submitted paths through finalize and call, stopping before attachment.
    class ReachedAttachment(Exception):
        pass

    canary = secrets.token_hex(24)
    state = {"headers": {"Authorization": canary, "Cookie": canary}}
    recording = {"recording_session_id": canary}
    speaker: Any = object.__new__(speaker_type)
    speaker.start = Mock(return_value=state)
    speaker.publish = Mock()
    speaker.record = Mock(return_value=recording)
    speaker.attach = Mock(side_effect=ReachedAttachment)

    def decode(*args: object) -> bytes:
        if case == "success":
            return b"{}"
        if case == "missing":
            raise media.AudioMediaError("AUDIO.MEDIA_VALIDATOR_UNAVAILABLE")
        if case == "exit":
            raise media.AudioMediaError("AUDIO.MEDIA_VALIDATION_TIMEOUT") from (
                subprocess.TimeoutExpired(canary, 15, stderr=canary.encode())
            )
        if case == "pipe":
            raise media.AudioMediaError("AUDIO.MEDIA_VALIDATION_TIMEOUT")
        raise media.AudioMediaError("AUDIO.INVALID_STREAM_METADATA")

    def request(*args: object, **kwargs: object) -> SimpleNamespace:
        try:
            media._run_bounded(["ffprobe", "-show_entries", canary], 15)
        except media.AudioMediaError as exc:
            code = audio_error(exc).status_code
        else:
            code = 200
        return SimpleNamespace(
            status_code=code,
            text=canary,
            content=b"{}",
            json=lambda: {
                "media_asset_id": str(uuid.uuid4()),
                "status": "READY",
                "duration_ms": 1000 if speaker_type is HumanSpeaking else 1054,
                "validation_provenance": {"complete_input": True},
            },
        )

    speaker.client = Mock(request=Mock(side_effect=request))
    captured = io.StringIO()
    message = ""
    with (
        redirect_stdout(captured),
        redirect_stderr(captured),
        patch.object(media, "_run_bounded", side_effect=decode) as bounded,
        patch.object(diagnostics, "_Processes", wraps=diagnostics._Processes) as observer,
    ):
        if case == "success":
            with pytest.raises(ReachedAttachment):
                speaker.submitted()
        elif case == "expected_negative":
            speaker.finalize(state, recording, expected=status)
        else:
            with pytest.raises(pytest.fail.Exception) as failure:
                speaker.submitted()
            message = str(failure.value)
            assert not failure.value.pytrace
        assert media._run_bounded is bounded and vars(media)["subprocess"] is subprocess
    output = captured.getvalue()
    leaked = canary in output + message
    assert not leaked
    assert speaker.client.request.call_count == bounded.call_count == 1
    assert message == (f"Finalize expected HTTP 200, received HTTP {status}" if result else "")
    if result:
        match = re.fullmatch(
            rf"SPEAKING_MEDIA \| phase=metadata result={result} ms=(\d+)\n", output
        )
        assert match and int(match[1]) <= 120_000
    else:
        assert not output
    assert observer.call_count == 1


_REQUEST_FAILURES = {
    "http": "Finalize expected HTTP 200, received HTTP 400",
    "transport": "Finalize request failed",
    "short": "Finalize request failed",
    "long": "Finalize request failed",
    "application": "Finalize request failed",
    "truncated": "Finalize response decoding failed",
}


def _invalid_assets(marker: str, recording: str) -> dict[str, object]:
    asset = {
        "media_asset_id": recording,
        "status": "READY",
        "duration_ms": 1000,
        "validation_provenance": {"complete_input": True},
    }
    private = {"recording_session_id": recording, "storage": marker}
    return {
        "empty": None,
        "null": None,
        "array": [private],
        "scalar": marker,
        "blank_id": {**asset, "media_asset_id": " "},
        "non_string_id": {**asset, "media_asset_id": private},
        "status": {**asset, "status": marker},
        "nested": {**asset, "validation_provenance": {"complete_input": private}},
        "missing_flag": {**asset, "validation_provenance": {}},
        "invalid_provenance": {**asset, "validation_provenance": [marker]},
        "false": {**asset, "validation_provenance": {"complete_input": False}},
        "truthy": {**asset, "validation_provenance": {"complete_input": 1}},
        "duration": {**asset, "duration_ms": marker},
        **{f"missing_{key}": {k: v for k, v in asset.items() if k != key} for key in asset},
    }


_FINALIZE_FAILURES = {
    (case, speaker): _REQUEST_FAILURES.get(case, "Finalize response validation failed")
    for speaker in (HumanSpeaking, SpeakingProof)
    for case in (*_REQUEST_FAILURES, *_invalid_assets("", ""))
    if speaker is HumanSpeaking or case not in {"duration", "missing_duration_ms"}
}


@pytest.mark.parametrize(("case", "speaker_type"), list(_FINALIZE_FAILURES))
def _forced_finalize_failure(speaker_type: type[RecordedAudio], case: str) -> None:
    # Only collected in the private child. Use the actual ASGI transport so that
    # pytest sees the request scope, including the headers, on a regression.
    marker = os.environ["SYNTHETIC_MARKER"]
    bearer = (
        marker
        if case == "short"
        else f"eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.{marker}{'x' * 260}.{marker}"
    )
    recording = os.environ["SYNTHETIC_RECORDING"]

    async def endpoint(scope: Any, receive: Any, send: Any) -> None:
        if case in {"short", "long"}:
            raise httpx.ReadError("synthetic transport failure")
        if case == "transport":
            raise httpx.ReadError(marker)
        if case == "application":
            raise RuntimeError(marker)
        body = f'{{"recording_session_id":"{recording}","detail":"{marker}"'
        if case not in _REQUEST_FAILURES:
            asset = _invalid_assets(marker, recording)[case]
            body = "" if case == "empty" else json.dumps(asset)
        status = 400 if case == "http" else 200
        await send({"type": "http.response.start", "status": status, "headers": []})
        await send({"type": "http.response.body", "body": body.encode()})

    speaker: Any = object.__new__(speaker_type)
    speaker.client = TestClient(endpoint)
    speaker.start = Mock(return_value={"headers": {"Authorization": f"Bearer {bearer}"}})
    speaker.publish = Mock()
    speaker.record = Mock(return_value={"recording_session_id": recording})
    speaker.attach = Mock()
    original = media._run_bounded
    with patch.object(diagnostics, "_Processes", wraps=diagnostics._Processes) as observer:
        try:
            speaker.submitted()
        except pytest.fail.Exception as exc:
            assert not exc.pytrace and exc.__cause__ is None and exc.__context__ is None
            raise
        finally:
            assert speaker.attach.call_count == 0
            assert observer.call_count == 1
            assert media._run_bounded is original and vars(media)["subprocess"] is subprocess


def _check_private_reports(verbosity: str) -> None:
    # The child has no service settings. Never return captured output to the parent.
    marker, recording = secrets.token_hex(7), str(uuid.uuid4())
    os.environ.update(SYNTHETIC_MARKER=marker, SYNTHETIC_RECORDING=recording)

    def exposed(text: str) -> bool:
        private = (marker, recording[:8], "RIFF", "original-technical-tone.wav")
        return any(value in text for value in private)

    assert exposed(f"Authorization: Bearer {marker}") and exposed(recording)
    console, errors, xml = io.StringIO(), io.StringIO(), io.StringIO()
    # Keep even the deliberately failing JUnit report out of the filesystem.
    with (
        redirect_stdout(console),
        redirect_stderr(errors),
        patch.object(junitxml, "open", return_value=nullcontext(xml), create=True) as writer,
    ):
        code = pytest.main(
            ["-p", "no:cacheprovider", verbosity, "--junitxml=private.xml", "probe.py"]
        )
    writer.assert_called_once()
    assert code == pytest.ExitCode.TESTS_FAILED
    assert not any(exposed(stream.getvalue()) for stream in (console, errors, xml))
    tests = ElementTree.fromstring(xml.getvalue()).findall(".//testcase")
    expected = {
        f"test_finalize[{case}-{speaker.__name__}]": message
        for (case, speaker), message in _FINALIZE_FAILURES.items()
    }
    assert len(tests) == len(expected)
    for test in tests:
        failure = test.find("failure")
        assert failure is not None
        message = expected.pop(test.attrib["name"])
        assert failure.text == message and message in console.getvalue()
    assert not expected
    # Semantic checks run after finalize returns and its observer has been restored.
    assert console.getvalue().splitlines().count("SPEAKING_MEDIA") == 2 * len(_REQUEST_FAILURES)


@pytest.mark.parametrize("verbosity", ["-v", "-vv"])
def test_verbose_finalize_failures_are_private(tmp_path: Path, verbosity: str) -> None:
    (tmp_path / "probe.py").write_text(
        "from tests.test_speaking_diagnostics import _forced_finalize_failure as test_finalize\n"
    )
    child = subprocess.run(
        [
            sys.executable,
            "-B",
            "-c",
            "import sys; from tests.test_speaking_diagnostics import _check_private_reports;"
            "_check_private_reports(sys.argv[1])",
            verbosity,
        ],
        cwd=tmp_path,
        env={
            "PYTHONPATH": str(Path(__file__).resolve().parents[1]),
            "PYTEST_DISABLE_PLUGIN_AUTOLOAD": "1",
            "ENVIRONMENT": "test",
            "CI": "true",
            "GITHUB_ACTIONS": "true",
        },
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
        timeout=60,
    )
    assert child.returncode == 0
    assert not (tmp_path / "private.xml").exists()


@pytest.mark.parametrize("control", [pytest.fail, pytest.skip, pytest.exit, pytest.xfail])
def test_finalize_preserves_pytest_control_flow(control: Any) -> None:
    client = Mock()
    client.request.side_effect = control.Exception("control")
    with pytest.raises(control.Exception) as caught:
        RecordedAudio.call(Mock(client=client), "POST", "/test/finalize", {})
    assert caught.value is client.request.side_effect
