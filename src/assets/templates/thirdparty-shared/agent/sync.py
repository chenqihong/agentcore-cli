"""Copies a session's workspace to its results folder, writing only what changed.

The results folder in the cloud is the S3 bucket mount (/mnt/results, one prefix per session).
Mountpoint for Amazon S3 can write a new file, replace a whole file, and delete one, but cannot set a
file's mode or times, append, or rename. So this module never reads metadata back from the
destination: it keeps a manifest of what it last wrote (path -> size, mtime_ns, sha256) in a local
folder, compares the workspace with it, and then
- writes each file that is new or whose content changed (a whole-file replace),
- deletes each file the manifest has and the workspace no longer has,
- leaves every other file alone.
A file whose size and modification time match the manifest is taken as unchanged without reading
it; any other file is hashed, so touching a file without changing it writes nothing.
Only regular files are copied: symlinks and other special files are skipped and counted, since the
mount cannot hold them. Empty folders do not appear in S3. Python bytecode (__pycache__ folders,
.pyc files), which the agent leaves when it runs Python, is not a result: it is never copied, and
any a manifest still lists is deleted from the destination. These are the files create also leaves
out of a new project (isTemplateFile in src/thirdPartyAgents/common/agent.ts).
"""

from __future__ import annotations

import hashlib
import json
import os
import shutil
import time
from pathlib import Path

MANIFEST_VERSION = 1
GIT_DIR = ".git"
BYTECODE_DIR = "__pycache__"
BYTECODE_SUFFIX = ".pyc"


def is_bytecode(relative: str) -> bool:
    """Whether a workspace path (posix, relative) is Python bytecode, in a folder or on its own."""
    parts = relative.split("/")
    return BYTECODE_DIR in parts[:-1] or parts[-1].endswith(BYTECODE_SUFFIX)


def _sha256(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        for chunk in iter(lambda: handle.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


PREEXISTING_WARNING = (
    "the results folder already held files when this workspace was first synced: an earlier "
    "microVM of this session (stopped after the session was idle, or at its maximum lifetime) "
    "wrote them, and this workspace started empty. The folder now mixes those files with this "
    "run's; nothing in it was deleted."
)


def load_manifest(path: Path) -> tuple[dict[str, list] | None, bool]:
    """Returns (files, preexisting). files is None when there is no usable manifest."""
    try:
        data = json.loads(path.read_text())
    except (FileNotFoundError, json.JSONDecodeError):
        return None, False
    if not isinstance(data, dict) or data.get("version") != MANIFEST_VERSION:
        return None, False
    files = data.get("files")
    return (files if isinstance(files, dict) else None), data.get("preexisting") is True


def save_manifest(path: Path, files: dict[str, list], preexisting: bool = False) -> None:
    """Writes the manifest atomically: a crash leaves the old one or the new one, never half."""
    path.parent.mkdir(parents=True, exist_ok=True)
    temporary = path.with_name(path.name + ".tmp")
    temporary.write_text(json.dumps({"version": MANIFEST_VERSION, "files": files, "preexisting": preexisting}))
    os.replace(temporary, path)


def _has_entries(folder: Path) -> bool:
    try:
        return any(True for _ in folder.iterdir())
    except FileNotFoundError:
        return False


def _workspace_files(source: Path, include_git: bool):
    """Yields (relative posix path, absolute path, lstat) for every entry under source."""
    for directory, folders, files in os.walk(source):
        if not include_git and Path(directory) == source and GIT_DIR in folders:
            folders.remove(GIT_DIR)
        # In place, so os.walk does not go into them.
        folders[:] = sorted(folder for folder in folders if folder != BYTECODE_DIR)
        for name in sorted(files):
            if name.endswith(BYTECODE_SUFFIX):
                continue
            absolute = Path(directory) / name
            yield absolute.relative_to(source).as_posix(), absolute, absolute.lstat()


def sync_tree(source: Path, destination: Path, manifest_path: Path, include_git: bool = True) -> dict:
    """Makes destination match source for every regular file, writing only changes. Returns stats.

    A file that fails to copy stays out of the new manifest, so the next sync tries it again.
    Only files the manifest lists are ever deleted. With no manifest yet (the first sync in this
    microVM), a destination that already holds files was written by an earlier microVM of the same
    session: those files are left alone and every result of this microVM says so in `warnings`.
    """
    started = time.monotonic()
    loaded, preexisting = load_manifest(manifest_path)
    if loaded is None:
        preexisting = _has_entries(destination)
    previous = loaded or {}
    current: dict[str, list] = {}
    written = unchanged = deleted = skipped = 0
    bytes_written = 0
    errors: list[str] = []

    for relative, absolute, stat in _workspace_files(source, include_git):
        if not os.path.isfile(absolute) or os.path.islink(absolute):
            skipped += 1
            continue
        size, mtime_ns = stat.st_size, stat.st_mtime_ns
        before = previous.get(relative)
        if before and before[0] == size and before[1] == mtime_ns:
            current[relative] = before
            unchanged += 1
            continue
        try:
            sha256 = _sha256(absolute)
            if before and before[2] == sha256:
                current[relative] = [size, mtime_ns, sha256]
                unchanged += 1
                continue
            target = destination / relative
            target.parent.mkdir(parents=True, exist_ok=True)
            # copyfile only: the mount cannot take copystat's mode and times.
            shutil.copyfile(absolute, target)
        except OSError as error:
            errors.append(f"{relative}: {error}")
            continue
        current[relative] = [size, mtime_ns, sha256]
        written += 1
        bytes_written += size

    for relative in sorted(set(previous) - set(current)):
        if (source / relative).exists() and relative not in current and not is_bytecode(relative):
            # Still in the workspace but failed to copy this time: keep the destination copy.
            # Bytecode an older sync wrote is not kept: it is deleted like a file that is gone.
            current[relative] = previous[relative]
            continue
        try:
            (destination / relative).unlink(missing_ok=True)
            deleted += 1
        except OSError as error:
            errors.append(f"{relative}: {error}")
            current[relative] = previous[relative]

    save_manifest(manifest_path, current, preexisting)
    return {
        "warnings": [PREEXISTING_WARNING] if preexisting else [],
        "written": written,
        "unchanged": unchanged,
        "deleted": deleted,
        "skipped": skipped,
        "bytes_written": bytes_written,
        "errors": errors,
        "seconds": round(time.monotonic() - started, 3),
    }
