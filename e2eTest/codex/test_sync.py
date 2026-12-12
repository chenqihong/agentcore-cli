"""sync.py: writes only what changed, deletes what is gone, never sets metadata on the destination.

Run: uv run --with pytest python -m pytest e2eTest/codex
"""

import os
import shutil

import pytest

import sync


@pytest.fixture
def dirs(tmp_path):
    source, destination, manifest = tmp_path / "ws", tmp_path / "mount", tmp_path / "manifest.json"
    (source / ".git" / "objects").mkdir(parents=True)
    (source / "src").mkdir()
    (source / "src" / "a.py").write_text("print('a')\n")
    (source / "README.md").write_text("readme\n")
    (source / ".git" / "objects" / "ab").write_text("object\n")
    destination.mkdir()
    return source, destination, manifest


def files(root):
    return sorted(p.relative_to(root).as_posix() for p in root.rglob("*") if p.is_file())


def test_first_sync_writes_every_file_git_included(dirs):
    source, destination, manifest = dirs
    stats = sync.sync_tree(source, destination, manifest)
    assert stats["written"] == 3 and stats["unchanged"] == 0 and stats["errors"] == []
    assert files(destination) == [".git/objects/ab", "README.md", "src/a.py"]


def test_a_second_sync_with_no_change_writes_nothing(dirs):
    source, destination, manifest = dirs
    sync.sync_tree(source, destination, manifest)
    stats = sync.sync_tree(source, destination, manifest)
    assert stats["written"] == 0 and stats["unchanged"] == 3 and stats["deleted"] == 0


def test_only_the_changed_file_is_written(dirs, monkeypatch):
    source, destination, manifest = dirs
    sync.sync_tree(source, destination, manifest)
    (source / "src" / "a.py").write_text("print('changed')\n")
    copied = []
    real = shutil.copyfile
    monkeypatch.setattr(sync.shutil, "copyfile", lambda s, d: copied.append(os.path.basename(str(d))) or real(s, d))
    stats = sync.sync_tree(source, destination, manifest)
    assert stats["written"] == 1 and copied == ["a.py"]
    assert (destination / "src" / "a.py").read_text() == "print('changed')\n"


def test_a_touched_but_unchanged_file_is_not_written(dirs):
    source, destination, manifest = dirs
    sync.sync_tree(source, destination, manifest)
    os.utime(source / "README.md", ns=(1, 1))
    stats = sync.sync_tree(source, destination, manifest)
    assert stats["written"] == 0 and stats["unchanged"] == 3


def test_a_deleted_file_is_deleted_from_the_destination(dirs):
    source, destination, manifest = dirs
    sync.sync_tree(source, destination, manifest)
    (source / "README.md").unlink()
    stats = sync.sync_tree(source, destination, manifest)
    assert stats["deleted"] == 1
    assert "README.md" not in files(destination)


def test_git_can_be_left_out(dirs):
    source, destination, manifest = dirs
    sync.sync_tree(source, destination, manifest, include_git=False)
    assert files(destination) == ["README.md", "src/a.py"]


def test_never_sets_mode_or_times_on_the_destination(dirs, monkeypatch):
    # The S3 mount refuses chmod and utime (the probe's copytree failed on them).
    source, destination, manifest = dirs

    def refuse(*args, **kwargs):
        raise PermissionError("Operation not permitted")

    for name in ("chmod", "utime", "chown"):
        monkeypatch.setattr(sync.os, name, refuse, raising=False)
    monkeypatch.setattr(sync.shutil, "copystat", refuse)
    monkeypatch.setattr(sync.shutil, "copymode", refuse)
    stats = sync.sync_tree(source, destination, manifest)
    assert stats["errors"] == [] and stats["written"] == 3


def test_symlinks_are_skipped(dirs):
    source, destination, manifest = dirs
    (source / "link").symlink_to(source / "README.md")
    stats = sync.sync_tree(source, destination, manifest)
    assert stats["skipped"] == 1 and "link" not in files(destination)


def test_a_failed_copy_is_reported_and_retried_next_time(dirs, monkeypatch):
    source, destination, manifest = dirs
    real = shutil.copyfile

    def flaky(s, d):
        if str(s).endswith("a.py"):
            raise OSError("mount busy")
        return real(s, d)

    monkeypatch.setattr(sync.shutil, "copyfile", flaky)
    stats = sync.sync_tree(source, destination, manifest)
    assert stats["written"] == 2 and len(stats["errors"]) == 1
    monkeypatch.setattr(sync.shutil, "copyfile", real)
    stats = sync.sync_tree(source, destination, manifest)
    assert stats["written"] == 1 and (destination / "src" / "a.py").exists()


def test_a_broken_manifest_means_a_full_sync(dirs):
    source, destination, manifest = dirs
    manifest.write_text("{not json")
    assert sync.sync_tree(source, destination, manifest)["written"] == 3


def test_an_unchanged_file_is_not_even_read(dirs, monkeypatch):
    # Size and mtime match the manifest: no hashing, so a big .git costs a stat per file, not a read.
    source, destination, manifest = dirs
    sync.sync_tree(source, destination, manifest)
    hashed = []
    real = sync._sha256
    monkeypatch.setattr(sync, "_sha256", lambda path: hashed.append(path) or real(path))
    sync.sync_tree(source, destination, manifest)
    assert hashed == []


def test_no_warning_for_a_new_session(dirs):
    source, destination, manifest = dirs
    assert sync.sync_tree(source, destination, manifest)["warnings"] == []
    assert sync.sync_tree(source, destination, manifest)["warnings"] == []


def test_files_of_an_earlier_microvm_are_kept_and_every_result_warns(dirs):
    # The session was idle, its microVM stopped; a new one starts with an empty workspace and no
    # manifest, while the session's S3 prefix still holds the earlier files.
    source, destination, manifest = dirs
    (destination / "old.txt").write_text("from the earlier microVM\n")
    (destination / ".git").mkdir()
    (destination / ".git" / "HEAD").write_text("ref: refs/heads/old\n")

    first = sync.sync_tree(source, destination, manifest)
    assert first["warnings"] == [sync.PREEXISTING_WARNING]
    assert first["deleted"] == 0
    assert (destination / "old.txt").read_text() == "from the earlier microVM\n"

    (source / "README.md").unlink()
    second = sync.sync_tree(source, destination, manifest)
    # Still this microVM, still mixed: the warning stays; only what this microVM wrote is deleted.
    assert second["warnings"] == [sync.PREEXISTING_WARNING]
    assert second["deleted"] == 1
    assert (destination / "old.txt").exists() and not (destination / "README.md").exists()
