"""Publish only the launcher's fixed, sanitized failure summary."""

import os
import secrets
import stat
import sys
from collections.abc import Iterator
from contextlib import ExitStack, contextmanager
from pathlib import Path

SUMMARY = "summary.txt"
MAX_SUMMARY_BYTES = 1024 * 1024
DIRECTORY = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
NEW_FILE = os.O_RDWR | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW | os.O_NONBLOCK


@contextmanager
def directory(path: Path, *, create: bool) -> Iterator[int]:
    """Pin each component, including the upload directory, without following links."""
    if ".." in path.parts:
        raise ValueError
    # macOS places temporary files under these system aliases. Only accept
    # them as ancestors, never as the upload directory itself.
    aliases = (("/", "var"), ("/", "tmp"))
    if sys.platform == "darwin" and len(path.parts) > 2 and path.parts[:2] in aliases:
        path = Path("/private", *path.parts[1:])
    fd = os.open(path.anchor or ".", DIRECTORY)
    try:
        for part in path.parts[1:] if path.anchor else path.parts:
            try:
                child = os.open(part, DIRECTORY, dir_fd=fd)
            except FileNotFoundError:
                if not create:
                    raise
                os.mkdir(part, 0o700, dir_fd=fd)
                child = os.open(part, DIRECTORY, dir_fd=fd)
            old, fd = fd, child
            os.close(old)
        yield fd
    finally:
        os.close(fd)


def stage(
    path: Path, data: bytes, handles: ExitStack
) -> tuple[os.stat_result, os.stat_result, int]:
    if not path.name or not data or len(data) > MAX_SUMMARY_BYTES:
        raise ValueError
    with directory(path, create=True) as parent:
        original = os.fstat(parent)
        try:
            os.stat(SUMMARY, dir_fd=parent, follow_symlinks=False)
        except FileNotFoundError:
            pass
        else:
            raise FileExistsError
        temporary = ".summary-" + secrets.token_hex(16)
        fd = os.open(temporary, NEW_FILE, 0o600, dir_fd=parent)
        try:
            try:
                before = os.fstat(fd)
                if not stat.S_ISREG(before.st_mode) or before.st_nlink != 1:
                    raise ValueError
                if os.write(fd, data) != len(data) or os.pread(fd, len(data) + 1, 0) != data:
                    raise OSError
                written = os.fstat(fd)
                # Pin the original inode through publication. Never reopen a
                # potentially substituted device, symlink or named pipe.
                pinned = os.dup(fd)
                handles.callback(os.close, pinned)
            finally:
                os.close(fd)
            with directory(path, create=False) as checked:
                if not os.path.samestat(original, os.fstat(checked)):
                    raise ValueError
            # link is atomic and refuses every existing destination, even
            # dangling symlinks and FIFOs. Never open the destination for writing.
            os.link(temporary, SUMMARY, src_dir_fd=parent, dst_dir_fd=parent, follow_symlinks=False)
        finally:
            os.unlink(temporary, dir_fd=parent)

        return original, written, pinned


def verify(path: Path, original: os.stat_result, written: os.stat_result) -> os.stat_result:
    with directory(path, create=False) as current:
        final = os.stat(SUMMARY, dir_fd=current, follow_symlinks=False)
        if (
            not os.path.samestat(original, os.fstat(current))
            or not os.path.samestat(written, final)
            or not stat.S_ISREG(final.st_mode)
            or final.st_nlink != 1
            or final.st_size != written.st_size
            or final.st_mtime_ns != written.st_mtime_ns
        ):
            raise ValueError
        return final


@contextmanager
def command_output(output: str, written: os.stat_result) -> Iterator[int | None]:
    if not output:
        yield None
        return
    # The runner supplies an append-only command file. Never block on a FIFO,
    # redirect a flag through a symlink, or append it to the summary itself.
    flags = os.O_WRONLY | os.O_APPEND | os.O_CREAT | os.O_NOFOLLOW | os.O_NONBLOCK
    command_file = Path(output)
    with directory(command_file.parent, create=False) as parent:
        fd = os.open(command_file.name, flags, 0o600, dir_fd=parent)
        try:
            info = os.fstat(fd)
            if (
                not stat.S_ISREG(info.st_mode)
                or info.st_nlink != 1
                or os.path.samestat(written, info)
            ):
                raise ValueError
            yield fd
        finally:
            os.close(fd)


def publish(path: Path, data: bytes, output: str) -> None:
    with ExitStack() as handles:
        original, written, pinned = stage(path, data, handles)
        with command_output(output, written) as fd:
            linked = verify(path, original, written)
            if os.pread(pinned, len(data) + 1, 0) != data:
                raise OSError
            handles.close()
            # Linking changes ctime. Compare the two post-link snapshots
            # around the bounded read and checked close, including the path.
            if verify(path, original, written).st_ctime_ns != linked.st_ctime_ns:
                raise ValueError
            # The runner must protect this path from other writers from
            # the last check through consumption by the separate upload step.
            if fd is not None:
                flag = b"summary=ready\n"
                if os.write(fd, flag) != len(flag):
                    raise OSError


if __name__ == "__main__":
    try:
        publish(
            Path(sys.argv[1]),
            sys.stdin.buffer.read(MAX_SUMMARY_BYTES + 1),
            os.environ.get("GITHUB_OUTPUT", ""),
        )
    except (OSError, ValueError):
        sys.exit(1)
