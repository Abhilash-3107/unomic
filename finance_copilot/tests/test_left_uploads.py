"""A restore cut off by a crash leaves copies of the ledger in the data folder. They go
at the next start, and nothing else does."""
from __future__ import annotations

from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from finance_copilot.changes.replacing import one_replacement_at_a_time
from finance_copilot.config import settings
from finance_copilot.db.restore_points import remove_left_uploads
from finance_copilot.main import app

LEFT = ["restore-upload-a1b_2.db", "restore-upload-a1b_2.db-wal", "restore-upload-a1b_2.db-shm",
        "restore-upload-zzzzzzzz.db-journal"]
KEPT = ["restore-upload-notes.txt", "restore-upload-old copy.db", "my-restore-upload-a.db", "statement.db",
        "restore-points/restore-upload-a.db"]


@pytest.fixture
def folder(tmp_path, monkeypatch):
    monkeypatch.setattr(settings, "db_path", str(tmp_path / "finance.db"))
    monkeypatch.setattr(settings, "embedding_provider", "none")
    for name in LEFT + KEPT:
        path = tmp_path / name
        path.parent.mkdir(exist_ok=True)
        path.write_bytes(b"x")
    return tmp_path


def there(folder: Path, names):
    return [n for n in names if (folder / n).exists()]


def test_the_next_start_removes_them(folder):
    with TestClient(app):
        assert there(folder, LEFT) == []
    assert there(folder, KEPT) == KEPT


def test_not_while_a_restore_runs(folder):
    with one_replacement_at_a_time():
        remove_left_uploads()
    assert there(folder, LEFT) == LEFT


def test_the_next_start_removes_the_copy_of_a_statement_that_was_being_read(folder, monkeypatch):
    """A PDF is copied here to be read, and a killed server cannot take its copy away."""
    from finance_copilot.pipeline import intake

    def killed(path, password=None, conn=None):
        # What the kill leaves: the copy under the name it had.
        copy = Path(path)
        left = copy.with_name(copy.name[:-5] + ("0" if copy.name[-5] != "0" else "1") + ".pdf")
        left.write_bytes(copy.read_bytes())
        raise KeyboardInterrupt

    monkeypatch.setattr(intake, "ingest_pdf", killed)
    with pytest.raises(KeyboardInterrupt):
        intake.ingest_pdf_bytes(b"%PDF a statement", None, None)
    [left] = folder.glob("*.pdf")
    # The name such copies had before they got a prefix of their own. They were owner-only.
    older = folder / "tmpab_12xyz.pdf"
    older.touch(mode=0o600)
    kept = ["statement.pdf", "tmp-october.pdf", "tmpoctober1.pdf", "TMPAB_12XYZ.pdf.txt",
            "restore-points/tmpab_12xyz.pdf", "statement-being-read-october.pdf"]
    for name in kept:
        (folder / name).write_bytes(b"mine")
        (folder / name).chmod(0o644)
    with TestClient(app):
        assert not left.exists() and not older.exists()
    assert there(folder, kept) == kept


def test_not_while_another_copy_of_the_app_has_the_folder(folder, monkeypatch):
    from finance_copilot.db import folder_lock

    reading = folder / "tmpab_12xyz.pdf"
    reading.touch(mode=0o600)
    monkeypatch.setattr(folder_lock, "_try_lock", lambda handle: False)
    with pytest.raises(folder_lock.DataFolderInUse), TestClient(app):
        pass
    assert reading.exists()
