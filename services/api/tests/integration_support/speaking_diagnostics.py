"""Test-only, failure-only diagnostics for one synthetic Speaking finalization."""

from __future__ import annotations

import subprocess
from collections import deque
from contextlib import contextmanager
from time import monotonic_ns
from typing import Any, Iterator

import pytest

from app.speaking_audio import media


def _elapsed(start: int) -> int:
    return min(120_000, max(0, (monotonic_ns() - start) // 1_000_000))


def _phase(command: list[str]) -> str:
    if "-version" in command:
        return "version"
    if "-show_frames" in command:
        return "frames"
    if "framecrc" in command:
        return "decode"
    if "-show_entries" in command:
        return "metadata"
    return "unknown"


class _Processes:
    """Delegate only media.py's subprocess calls, never patch subprocess globally."""

    def __init__(self, events: deque[str]) -> None:
        self.events = events

    def __getattr__(self, name: str) -> Any:
        return getattr(subprocess, name)

    def Popen(self, *args: Any, **kwargs: Any) -> subprocess.Popen[bytes]:
        start = monotonic_ns()
        try:
            return subprocess.Popen(*args, **kwargs)
        finally:
            # Client spawn is not evidence that the container started.
            self.events.append(f"spawn_ms={_elapsed(start)}")

    def run(self, command: list[str], **kwargs: Any) -> subprocess.CompletedProcess[bytes]:
        if command[:3] != ["docker", "rm", "-f"]:
            return subprocess.run(command, **kwargs)
        start = monotonic_ns()
        try:
            result = subprocess.run(command, **kwargs)
        except subprocess.TimeoutExpired:
            self.events.append(f"cleanup=timeout ms={_elapsed(start)}")
            raise
        except OSError:
            self.events.append(f"cleanup=unavailable ms={_elapsed(start)}")
            raise
        # --rm can already have removed the container. A nonzero exit is ambiguous.
        status = "ok" if result.returncode == 0 else "nonzero"
        self.events.append(f"cleanup={status} ms={_elapsed(start)}")
        return result


@contextmanager
def speaking_diagnostics() -> Iterator[None]:
    """The TestClient runs validation in a worker thread. Share only fixed labels and times."""
    events: deque[str] = deque(maxlen=12)
    bounded = media._run_bounded

    def observe(command: list[str], *args: Any, **kwargs: Any) -> bytes:
        start = monotonic_ns()
        outcome = "error"
        try:
            result = bounded(command, *args, **kwargs)
            outcome = "ok"
            return result
        except media.AudioMediaError as exc:
            if exc.args == ("AUDIO.MEDIA_VALIDATION_TIMEOUT",):
                outcome = (
                    "exit_deadline"
                    if isinstance(exc.__cause__, subprocess.TimeoutExpired)
                    else "pipe_deadline"
                )
            elif exc.args == ("AUDIO.MEDIA_VALIDATOR_UNAVAILABLE",):
                outcome = "unavailable"
            raise
        finally:
            events.append(f"phase={_phase(command)} result={outcome} ms={_elapsed(start)}")

    with pytest.MonkeyPatch.context() as patch:
        patch.setattr(media, "subprocess", _Processes(events))
        patch.setattr(media, "_run_bounded", observe)
        completed = False
        try:
            yield
            completed = True
        finally:
            if not completed:
                print("SPEAKING_MEDIA", *events, sep=" | ")
