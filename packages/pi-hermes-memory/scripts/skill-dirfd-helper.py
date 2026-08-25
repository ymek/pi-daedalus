#!/usr/bin/env python3
"""Small fixed dirfd-relative syscall bridge for SkillStore mutations."""

from __future__ import annotations

import base64
import ctypes
import errno
import hashlib
import json
import os
import re
import stat
import sys
import fcntl
import time
import uuid


if not hasattr(os, "O_NOFOLLOW") or not hasattr(os, "O_DIRECTORY"):
    raise SystemExit("safe dirfd mutation requires O_NOFOLLOW and O_DIRECTORY")


def component(value: str) -> str:
    if not value or value in {".", ".."} or "/" in value or "\x00" in value:
        raise ValueError("path operands must be single components")
    return value


def capture_file(directory_fd: int, name: str) -> tuple[dict[str, str], bytes]:
    no_follow = getattr(os, "O_NOFOLLOW", 0)
    fd = os.open(component(name), os.O_RDONLY | no_follow, dir_fd=directory_fd)
    try:
        before = os.fstat(fd)
        if not stat.S_ISREG(before.st_mode):
            raise OSError("snapshot target is not a regular file")
        chunks: list[bytes] = []
        total = 0
        while True:
            chunk = os.read(fd, 64 * 1024)
            if not chunk:
                break
            total += len(chunk)
            if total > 16 * 1024 * 1024:
                raise OSError("skill file exceeds the 16 MiB mutation limit")
            chunks.append(chunk)
        after = os.fstat(fd)
        if (
            before.st_dev != after.st_dev
            or before.st_ino != after.st_ino
            or before.st_size != after.st_size
            or before.st_mtime_ns != after.st_mtime_ns
            or before.st_ctime_ns != after.st_ctime_ns
            or total != after.st_size
        ):
            raise OSError("skill changed while being snapshotted")
        raw = b"".join(chunks)
        return ({
            "dev": str(after.st_dev),
            "ino": str(after.st_ino),
            "size": str(after.st_size),
            "mtimeNs": str(after.st_mtime_ns),
            "ctimeNs": str(after.st_ctime_ns),
            "digest": hashlib.sha256(raw).hexdigest(),
        }, raw)
    finally:
        os.close(fd)


def capture_memory_fingerprint(directory_fd: int, name: str) -> dict[str, str]:
    fd = os.open(component(name), os.O_RDONLY | os.O_NOFOLLOW, dir_fd=directory_fd)
    try:
        before = os.fstat(fd)
        if not stat.S_ISREG(before.st_mode):
            raise OSError("memory target is not a regular file")
        digest = hashlib.sha256()
        total = 0
        while True:
            chunk = os.read(fd, 64 * 1024)
            if not chunk:
                break
            total += len(chunk)
            digest.update(chunk)
        after = os.fstat(fd)
        if (
            before.st_dev != after.st_dev
            or before.st_ino != after.st_ino
            or before.st_size != after.st_size
            or before.st_mtime_ns != after.st_mtime_ns
            or before.st_ctime_ns != after.st_ctime_ns
            or total != after.st_size
        ):
            raise OSError("memory file changed while being fingerprinted")
        return {
            "dev": str(after.st_dev),
            "ino": str(after.st_ino),
            "size": str(after.st_size),
            "mtimeNs": str(after.st_mtime_ns),
            "ctimeNs": str(after.st_ctime_ns),
            "digest": digest.hexdigest(),
        }
    finally:
        os.close(fd)


def verify_memory_fingerprint(directory_fd: int, name: str, expected: dict[str, str]) -> None:
    actual = capture_memory_fingerprint(directory_fd, name)
    if any(actual[key] != expected[key] for key in expected):
        raise OSError(errno.ESTALE, "memory file changed before the commit syscall")


def snapshot(directory_fd: int, name: str) -> None:
    fingerprint, raw = capture_file(directory_fd, name)
    fingerprint["raw"] = base64.b64encode(raw).decode("ascii")
    print(json.dumps(fingerprint, separators=(",", ":")))


def expected_fingerprint(values: list[str]) -> dict[str, str]:
    if len(values) != 6:
        raise ValueError("a complete expected fingerprint is required")
    if any(not value.isdigit() for value in values[:5]):
        raise ValueError("fingerprint stat fields must be decimal integers")
    digest = values[5]
    if len(digest) != 64 or any(char not in "0123456789abcdef" for char in digest):
        raise ValueError("fingerprint digest must be lowercase SHA-256")
    return dict(zip(("dev", "ino", "size", "mtimeNs", "ctimeNs", "digest"), values))


def verify_file(directory_fd: int, name: str, values: list[str], ignore_ctime: bool = False) -> None:
    expected = expected_fingerprint(values)
    actual, _ = capture_file(directory_fd, name)
    compared_keys = ("dev", "ino", "size", "mtimeNs", "digest") if ignore_ctime else tuple(expected.keys())
    if any(actual[key] != expected[key] for key in compared_keys):
        raise OSError(errno.ESTALE, "file fingerprint changed before the commit syscall")
    named = os.stat(component(name), dir_fd=directory_fd, follow_symlinks=False)
    named_fields = {
        "dev": str(named.st_dev),
        "ino": str(named.st_ino),
        "size": str(named.st_size),
        "mtimeNs": str(named.st_mtime_ns),
        "ctimeNs": str(named.st_ctime_ns),
    }
    named_keys = ("dev", "ino", "size", "mtimeNs") if ignore_ctime else tuple(named_fields.keys())
    if not stat.S_ISREG(named.st_mode) or any(named_fields[key] != expected[key] for key in named_keys):
        raise OSError(errno.ESTALE, "file name changed before the commit syscall")


def write_exclusive(directory_fd: int, name: str) -> None:
    no_follow = getattr(os, "O_NOFOLLOW", 0)
    fd = os.open(
        component(name),
        os.O_WRONLY | os.O_CREAT | os.O_EXCL | no_follow,
        0o600,
        dir_fd=directory_fd,
    )
    try:
        while True:
            chunk = sys.stdin.buffer.read(64 * 1024)
            if not chunk:
                break
            view = memoryview(chunk)
            while view:
                written = os.write(fd, view)
                view = view[written:]
        os.fsync(fd)
    finally:
        os.close(fd)


def copy_file_anchored(directory_fd: int, source_name: str, destination_name: str) -> None:
    source_fd = os.open(component(source_name), os.O_RDONLY | os.O_NOFOLLOW, dir_fd=directory_fd)
    destination_fd = os.open(
        component(destination_name),
        os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW,
        0o600,
        dir_fd=directory_fd,
    )
    try:
        while True:
            chunk = os.read(source_fd, 64 * 1024)
            if not chunk:
                break
            view = memoryview(chunk)
            while view:
                view = view[os.write(destination_fd, view):]
        os.fsync(destination_fd)
    finally:
        os.close(destination_fd)
        os.close(source_fd)


def prune_memory_artifacts(directory_fd: int, target_name: str) -> None:
    escaped = re.escape(target_name)
    uuid_pattern = r"[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}"
    recovery_pattern = re.compile(rf"^\.{escaped}\.recovery-\d+-{uuid_pattern}$", re.IGNORECASE)
    retired_pattern = re.compile(rf"^\.{escaped}\.retired-\d+-{uuid_pattern}$", re.IGNORECASE)
    conflict_pattern = re.compile(rf"^\.{escaped}\.conflict-local-\d+-{uuid_pattern}$", re.IGNORECASE)

    def candidates(pattern: re.Pattern[str]) -> list[tuple[str, os.stat_result]]:
        found: list[tuple[str, os.stat_result]] = []
        for name in os.listdir(directory_fd):
            if not pattern.match(name):
                continue
            try:
                state = os.stat(name, dir_fd=directory_fd, follow_symlinks=False)
            except FileNotFoundError:
                continue
            if stat.S_ISREG(state.st_mode):
                found.append((name, state))
        return sorted(found, key=lambda item: item[1].st_mtime_ns, reverse=True)

    now_ns = time.time_ns()
    active_cutoff_ns = now_ns - 7 * 24 * 60 * 60 * 1_000_000_000
    recovery_count = 0
    recovery_bytes = 0
    for name, state in candidates(recovery_pattern):
        within_grace = state.st_mtime_ns >= active_cutoff_ns
        within_count = recovery_count < 31
        within_bytes = recovery_bytes + state.st_size <= 64 * 1024 * 1024
        if (within_grace or recovery_count == 0) and within_count and within_bytes:
            recovery_count += 1
            recovery_bytes += state.st_size
            continue
        retired_name = f".{target_name}.retired-{int(time.time() * 1000)}-{uuid.uuid4()}"
        temporary_name = f"{retired_name}.tmp"
        try:
            copy_file_anchored(directory_fd, name, temporary_name)
            rename_exclusive(directory_fd, temporary_name, directory_fd, retired_name)
            os.unlink(name, dir_fd=directory_fd)
        except OSError:
            try:
                os.unlink(temporary_name, dir_fd=directory_fd)
            except OSError:
                pass

    retired_cutoff_ns = now_ns - 30 * 24 * 60 * 60 * 1_000_000_000
    retained_count = 0
    retained_bytes = 0
    for name, state in candidates(retired_pattern):
        keep = (
            state.st_mtime_ns >= retired_cutoff_ns
            and retained_count < 32
            and retained_bytes + state.st_size <= 64 * 1024 * 1024
        )
        if keep:
            retained_count += 1
            retained_bytes += state.st_size
        else:
            try:
                os.unlink(name, dir_fd=directory_fd)
            except FileNotFoundError:
                pass

    conflict_grace_ns = now_ns - 7 * 24 * 60 * 60 * 1_000_000_000
    conflict_age_ns = now_ns - 30 * 24 * 60 * 60 * 1_000_000_000
    conflict_count = 0
    conflict_bytes = 0
    for name, state in candidates(conflict_pattern):
        keep = (
            (state.st_mtime_ns >= conflict_grace_ns or state.st_mtime_ns >= conflict_age_ns)
            and conflict_count < 32
            and conflict_bytes + state.st_size <= 64 * 1024 * 1024
        )
        if keep:
            conflict_count += 1
            conflict_bytes += state.st_size
        else:
            try:
                os.unlink(name, dir_fd=directory_fd)
            except FileNotFoundError:
                pass


def memory_commit(directory_fd: int, operands: list[str]) -> None:
    if len(operands) != 5:
        raise ValueError("memory_commit requires target, expected digest, staged, recovery, and lock names")
    target_name, expected_digest, staged_name, recovery_name, lock_name = map(component, operands)
    if expected_digest != "missing" and (
        len(expected_digest) != 64
        or any(char not in "0123456789abcdef" for char in expected_digest)
    ):
        raise ValueError("expected memory fingerprint must be missing or lowercase SHA-256")

    lock_fd = os.open(
        lock_name,
        os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW,
        0o600,
        dir_fd=directory_fd,
    )
    try:
        fcntl.flock(lock_fd, fcntl.LOCK_EX)
        try:
            current = capture_memory_fingerprint(directory_fd, target_name)
        except FileNotFoundError:
            current = None
        if expected_digest == "missing":
            if current is not None:
                raise OSError(errno.EEXIST, "memory target appeared before commit")
        elif current is None or current["digest"] != expected_digest:
            raise OSError(errno.ESTALE, "memory target changed before commit")

        write_exclusive(directory_fd, staged_name)
        staged = capture_memory_fingerprint(directory_fd, staged_name)
        displaced = False
        if current is not None:
            verify_memory_fingerprint(directory_fd, target_name, current)
            rename_exclusive(directory_fd, target_name, directory_fd, recovery_name)
            displaced = True
        try:
            os.link(
                staged_name,
                target_name,
                src_dir_fd=directory_fd,
                dst_dir_fd=directory_fd,
                follow_symlinks=False,
            )
        except BaseException:
            if displaced:
                try:
                    os.link(
                        recovery_name,
                        target_name,
                        src_dir_fd=directory_fd,
                        dst_dir_fd=directory_fd,
                        follow_symlinks=False,
                    )
                except FileExistsError:
                    pass
            raise

        published = capture_memory_fingerprint(directory_fd, target_name)
        if published["digest"] != staged["digest"] or published["size"] != staged["size"]:
            raise OSError(errno.ESTALE, "published memory bytes differ from staged bytes")
        os.chmod(target_name, 0o600, dir_fd=directory_fd, follow_symlinks=False)
        os.unlink(staged_name, dir_fd=directory_fd)
        prune_memory_artifacts(directory_fd, target_name)
        print(json.dumps({
            "digest": published["digest"],
            "size": published["size"],
        }, separators=(",", ":")))
    finally:
        try:
            os.unlink(staged_name, dir_fd=directory_fd)
        except FileNotFoundError:
            pass
        try:
            fcntl.flock(lock_fd, fcntl.LOCK_UN)
        finally:
            os.close(lock_fd)


def directory_snapshot(directory_fd: int, name: str) -> None:
    no_follow = getattr(os, "O_NOFOLLOW", 0)
    directory = getattr(os, "O_DIRECTORY", 0)
    fd = os.open(component(name), os.O_RDONLY | no_follow | directory, dir_fd=directory_fd)
    try:
        state = os.fstat(fd)
        if not stat.S_ISDIR(state.st_mode):
            raise OSError(errno.ENOTDIR, "snapshot target is not a directory")
        print(json.dumps({
            "dev": str(state.st_dev),
            "ino": str(state.st_ino),
        }, separators=(",", ":")))
    finally:
        os.close(fd)


def directory_fingerprint(fd: int) -> dict[str, str]:
    state = os.fstat(fd)
    if not stat.S_ISDIR(state.st_mode):
        raise OSError(errno.ENOTDIR, "anchored target is not a directory")
    return {"dev": str(state.st_dev), "ino": str(state.st_ino)}


def open_anchored_parent(root_fd: int, components: list[str]) -> tuple[int, str]:
    if not components:
        raise ValueError("scope root must have a component beneath the filesystem root")
    remaining = list(components[:-1])
    final_name = component(components[-1])
    current_fd = os.dup(root_fd)
    symlink_depth = 0
    try:
        while remaining:
            name = remaining.pop(0)
            if name == "." or not name:
                continue
            if name != "..":
                component(name)
            try:
                next_fd = os.open(
                    name,
                    os.O_RDONLY | os.O_NOFOLLOW | os.O_DIRECTORY,
                    dir_fd=current_fd,
                )
            except OSError as error:
                if error.errno not in {errno.ELOOP, errno.ENOTDIR}:
                    raise
                state = os.stat(name, dir_fd=current_fd, follow_symlinks=False)
                trusted_system_alias = (
                    stat.S_ISLNK(state.st_mode)
                    and state.st_uid == 0
                    and state.st_mode & 0o022 == 0
                )
                if not trusted_system_alias:
                    raise OSError(errno.ELOOP, "untrusted symbolic link in skill scope ancestor")
                symlink_depth += 1
                if symlink_depth > 40:
                    raise OSError(errno.ELOOP, "too many symbolic links in skill scope ancestor")
                target = os.readlink(name, dir_fd=current_fd)
                if "\x00" in target:
                    raise ValueError("symbolic link target contains NUL")
                target_parts = [part for part in target.split("/") if part and part != "."]
                if os.path.isabs(target):
                    os.close(current_fd)
                    current_fd = os.dup(root_fd)
                remaining = target_parts + remaining
                continue
            os.close(current_fd)
            current_fd = next_fd
        return current_fd, final_name
    except BaseException:
        os.close(current_fd)
        raise


def bootstrap_scope(root_fd: int, components: list[str], create_runtime: bool) -> None:
    parent_fd, root_name = open_anchored_parent(root_fd, components)
    runtime_name = ".pi-hermes-skill-lock-runtime"
    try:
        names = (root_name, runtime_name) if create_runtime else (root_name,)
        for name in names:
            try:
                os.mkdir(name, 0o700, dir_fd=parent_fd)
            except FileExistsError:
                pass
        root_handle = os.open(
            root_name,
            os.O_RDONLY | os.O_NOFOLLOW | os.O_DIRECTORY,
            dir_fd=parent_fd,
        )
        runtime_handle = os.open(
            runtime_name,
            os.O_RDONLY | os.O_NOFOLLOW | os.O_DIRECTORY,
            dir_fd=parent_fd,
        ) if create_runtime else None
        coordinator_handle = None
        try:
            runtime_fingerprint = directory_fingerprint(runtime_handle) if runtime_handle is not None else None
            coordinator_name = None
            coordinator_fingerprint = None
            if runtime_handle is not None and runtime_fingerprint is not None:
                coordinator_name = (
                    f"coordinator-{runtime_fingerprint['dev']}-{runtime_fingerprint['ino']}"
                )
                try:
                    os.mkdir(coordinator_name, 0o700, dir_fd=runtime_handle)
                except FileExistsError:
                    pass
                coordinator_handle = os.open(
                    coordinator_name,
                    os.O_RDONLY | os.O_NOFOLLOW | os.O_DIRECTORY,
                    dir_fd=runtime_handle,
                )
                coordinator_fingerprint = directory_fingerprint(coordinator_handle)
            print(json.dumps({
                "parent": directory_fingerprint(parent_fd),
                "root": directory_fingerprint(root_handle),
                "runtime": runtime_fingerprint,
                "coordinatorName": coordinator_name,
                "coordinator": coordinator_fingerprint,
            }, separators=(",", ":")))
        finally:
            if coordinator_handle is not None:
                os.close(coordinator_handle)
            if runtime_handle is not None:
                os.close(runtime_handle)
            os.close(root_handle)
    finally:
        os.close(parent_fd)


def hold_lock(directory_fd: int, name: str) -> None:
    fd = os.open(
        component(name),
        os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW,
        0o600,
        dir_fd=directory_fd,
    )
    try:
        fcntl.flock(fd, fcntl.LOCK_EX)
        sys.stdout.write("locked\n")
        sys.stdout.flush()
        while sys.stdin.buffer.read(64 * 1024):
            pass
    finally:
        try:
            fcntl.flock(fd, fcntl.LOCK_UN)
        finally:
            os.close(fd)


def rename_exclusive(source_fd: int, source: str, destination_fd: int, destination: str) -> None:
    libc = ctypes.CDLL(None, use_errno=True)
    source_bytes = os.fsencode(component(source))
    destination_bytes = os.fsencode(component(destination))
    if sys.platform == "darwin":
        rename_call = libc.renameatx_np
        rename_call.argtypes = [ctypes.c_int, ctypes.c_char_p, ctypes.c_int, ctypes.c_char_p, ctypes.c_uint]
        result = rename_call(source_fd, source_bytes, destination_fd, destination_bytes, 0x00000004)
    elif sys.platform.startswith("linux"):
        try:
            rename_call = libc.renameat2
        except AttributeError as error:
            raise OSError(errno.ENOSYS, "renameat2 is unavailable") from error
        rename_call.argtypes = [ctypes.c_int, ctypes.c_char_p, ctypes.c_int, ctypes.c_char_p, ctypes.c_uint]
        result = rename_call(source_fd, source_bytes, destination_fd, destination_bytes, 0x00000001)
    else:
        raise OSError(errno.ENOSYS, "exclusive dirfd rename is unsupported on this POSIX platform")
    if result != 0:
        number = ctypes.get_errno()
        raise OSError(number, os.strerror(number))


def assert_capabilities() -> None:
    libc = ctypes.CDLL(None, use_errno=True)
    if sys.platform == "darwin":
        getattr(libc, "renameatx_np")
    elif sys.platform.startswith("linux"):
        getattr(libc, "renameat2")
    else:
        raise OSError(errno.ENOSYS, "exclusive dirfd rename is unsupported on this POSIX platform")


def main() -> None:
    operation = sys.argv[1]
    operands = sys.argv[2:]
    if operation == "capability":
        assert_capabilities()
    elif operation == "bootstrap":
        if not operands or operands[0] not in {"root-only", "with-runtime"}:
            raise ValueError("bootstrap mode must be root-only or with-runtime")
        bootstrap_scope(3, operands[1:], operands[0] == "with-runtime")
    elif operation == "lock":
        hold_lock(3, operands[0])
    elif operation == "mkdir":
        os.mkdir(component(operands[0]), 0o700, dir_fd=3)
        directory_snapshot(3, operands[0])
    elif operation == "dir_snapshot":
        directory_snapshot(3, operands[0])
    elif operation == "write":
        write_exclusive(3, operands[0])
    elif operation == "snapshot":
        snapshot(3, operands[0])
    elif operation == "memory_commit":
        memory_commit(3, operands)
    elif operation == "rename_checked":
        verify_file(3, operands[0], operands[2:])
        rename_exclusive(3, operands[0], 4, operands[1])
    elif operation == "link_checked":
        verify_file(3, operands[0], operands[2:])
        os.link(
            component(operands[0]),
            component(operands[1]),
            src_dir_fd=3,
            dst_dir_fd=4,
            follow_symlinks=False,
        )
    elif operation == "unlink_checked":
        verify_file(3, operands[0], operands[1:])
        os.unlink(component(operands[0]), dir_fd=3)
    elif operation == "unlink_staged":
        verify_file(3, operands[0], operands[1:], ignore_ctime=True)
        os.unlink(component(operands[0]), dir_fd=3)
    else:
        raise ValueError("unsupported dirfd helper operation")


if __name__ == "__main__":
    try:
        main()
    except (OSError, ValueError) as error:
        number = error.errno if isinstance(error, OSError) else None
        print(json.dumps({
            "code": errno.errorcode.get(number, "EINVAL") if number is not None else "EINVAL",
            "message": str(error),
        }, separators=(",", ":")), file=sys.stderr)
        raise SystemExit(1)
