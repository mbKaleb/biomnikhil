"""The User Files library: what the app knows about each file in the uploads folder.

The files themselves stay in one flat folder (Config.UPLOAD_PATH), because a
run is attached to them by name. This module keeps the rest in its own SQLite
file next to the chat history: where a file came from (uploaded, or saved from
a chat's output), when it arrived, and the tags the user gave it. Tags belong
to the app rather than to a chat, so every chat sees the same ones.

Files are grouped into folders. A file's folder is the title of the chat it
came from (saved from that chat's output, or uploaded while it was open),
unless the user moved it to another one. A file tied to no chat goes in
UNSORTED_FOLDER. Folders are only labels: the files stay flat on disk. A
folder the user made or named is also kept in its own table, so it stays
listed while it is empty, until the user deletes it.

A file in the folder with no row here (put there by hand, or uploaded before
this existed) still lists, as an upload dated by its modified time.
"""
from __future__ import annotations

import re
import shutil
import sqlite3
import threading
import time
from pathlib import Path, PurePosixPath

from werkzeug.utils import secure_filename

from ..config import Config
from . import chat_store

SOURCE_UPLOAD = "upload"
SOURCE_CHAT = "chat"
MAX_TAG_CHARS = 30
MAX_TAGS_PER_FILE = 12
FALLBACK_NAME = "output-file"
UNSORTED_FOLDER = "Unsorted"
UPLOADED_TAG = "uploaded"
PREPROCESSED_TAG = "preprocessed"
MAX_FOLDER_CHARS = 80
_ADDRESS_RE = re.compile(r"\d{1,9}(\.\d{1,9}){0,2}")

_lock = threading.Lock()
_conn: sqlite3.Connection | None = None


class LibraryError(ValueError):
    """A request the library can't act on; the message says why."""


def _db() -> sqlite3.Connection:
    global _conn
    if _conn is None:
        Config.FILES_DB.parent.mkdir(parents=True, exist_ok=True)
        _conn = sqlite3.connect(Config.FILES_DB, check_same_thread=False)
        _conn.row_factory = sqlite3.Row
        _conn.execute("PRAGMA foreign_keys = ON")
        _conn.executescript(
            """
            CREATE TABLE IF NOT EXISTS files (
                name TEXT PRIMARY KEY,
                source TEXT NOT NULL,
                chat_id TEXT,
                task_id TEXT,
                origin_path TEXT,
                added REAL NOT NULL
            );
            CREATE TABLE IF NOT EXISTS file_tags (
                name TEXT NOT NULL REFERENCES files(name) ON DELETE CASCADE,
                tag TEXT NOT NULL,
                PRIMARY KEY (name, tag)
            );
            CREATE TABLE IF NOT EXISTS folders (
                name TEXT PRIMARY KEY,
                created REAL NOT NULL
            );
            """
        )
        columns = []
        for row in _conn.execute("PRAGMA table_info(files)").fetchall():
            columns.append(row["name"])
        if "folder" not in columns:
            _conn.execute("ALTER TABLE files ADD COLUMN folder TEXT")
        if "address" not in columns:
            _conn.execute("ALTER TABLE files ADD COLUMN address TEXT")
        # The User Files name of the file a preprocessed copy was cleaned from.
        if "derived_from" not in columns:
            _conn.execute("ALTER TABLE files ADD COLUMN derived_from TEXT")
        # Who made the file: the uploader's email, or the key of the agent
        # that wrote it (biomni_runner._record_authors). NULL when unknown.
        if "author" not in columns:
            _conn.execute("ALTER TABLE files ADD COLUMN author TEXT")
        _conn.commit()
    return _conn


# ---- tags -------------------------------------------------------------------

def clean_tags(raw) -> list[str]:
    """The tags in `raw` as stored: trimmed, lower case, no repeats."""
    if not isinstance(raw, list):
        raise LibraryError("tags must be a list")
    cleaned = []
    for item in raw:
        if not isinstance(item, str):
            raise LibraryError("each tag must be text")
        tag = " ".join(item.replace(",", " ").split()).lower()
        if not tag:
            continue
        if len(tag) > MAX_TAG_CHARS:
            raise LibraryError(f"a tag can be at most {MAX_TAG_CHARS} characters")
        if tag not in cleaned:
            cleaned.append(tag)
    if len(cleaned) > MAX_TAGS_PER_FILE:
        raise LibraryError(f"a file can have at most {MAX_TAGS_PER_FILE} tags")
    return cleaned


def _tags_of(name: str) -> list[str]:
    rows = _db().execute(
        "SELECT tag FROM file_tags WHERE name = ? ORDER BY tag", (name,)
    ).fetchall()
    tags = []
    for row in rows:
        tags.append(row["tag"])
    return tags


def _ensure_row(name: str) -> None:
    """A row for a file that only exists on disk, so it can carry tags."""
    existing = _db().execute("SELECT 1 FROM files WHERE name = ?", (name,)).fetchone()
    if existing:
        return
    modified = (Config.UPLOAD_PATH / name).stat().st_mtime
    _db().execute(
        "INSERT INTO files (name, source, added) VALUES (?, ?, ?)",
        (name, SOURCE_UPLOAD, modified),
    )


def set_tags(name: str, raw_tags) -> list[str] | None:
    """Replaces the file's tags and returns them, or None for an unknown file."""
    tags = clean_tags(raw_tags)
    if not (Config.UPLOAD_PATH / name).is_file():
        return None
    with _lock:
        _ensure_row(name)
        _db().execute("DELETE FROM file_tags WHERE name = ?", (name,))
        for tag in tags:
            _db().execute("INSERT INTO file_tags (name, tag) VALUES (?, ?)", (name, tag))
        _db().commit()
    return tags


def change_tags(names, raw_add, raw_remove) -> int:
    """Adds and removes tags on several files at once. Returns how many of
    the files exist. A file that would pass MAX_TAGS_PER_FILE is refused
    before anything changes."""
    adding = clean_tags(raw_add or [])
    removing = clean_tags(raw_remove or [])
    present = _existing(names)
    with _lock:
        new_tags_by_name = {}
        for name in present:
            _ensure_row(name)
            tags = _tags_of(name)
            for tag in adding:
                if tag not in tags:
                    tags.append(tag)
            kept = []
            for tag in tags:
                if tag not in removing:
                    kept.append(tag)
            if len(kept) > MAX_TAGS_PER_FILE:
                _db().rollback()
                raise LibraryError(f"{name} would have more than {MAX_TAGS_PER_FILE} tags")
            new_tags_by_name[name] = kept
        for name, tags in new_tags_by_name.items():
            _db().execute("DELETE FROM file_tags WHERE name = ?", (name,))
            for tag in tags:
                _db().execute("INSERT INTO file_tags (name, tag) VALUES (?, ?)", (name, tag))
        _db().commit()
    return len(present)


# ---- folders ----------------------------------------------------------------

def clean_folder(raw) -> str | None:
    """The folder name as stored, or None to go back to the chat's folder."""
    if raw is None:
        return None
    if not isinstance(raw, str):
        raise LibraryError("folder must be text")
    folder = " ".join(raw.split())
    if not folder:
        return None
    if len(folder) > MAX_FOLDER_CHARS:
        raise LibraryError(f"a folder name can be at most {MAX_FOLDER_CHARS} characters")
    return folder


def set_folder(name: str, raw_folder) -> bool:
    """Moves the file to a folder (None: back to its chat's). False for an unknown file."""
    if not (Config.UPLOAD_PATH / name).is_file():
        clean_folder(raw_folder)  # still refuse a bad name
        return False
    move_files([name], raw_folder)
    return True


def _remember_folder(folder: str | None) -> None:
    """Keeps a folder the user named, so it stays listed when it empties."""
    if folder is None or folder == UNSORTED_FOLDER:
        return
    _db().execute(
        "INSERT OR IGNORE INTO folders (name, created) VALUES (?, ?)", (folder, time.time())
    )


def move_files(names, raw_folder) -> int:
    """Moves several files to one folder (None: each back to its chat's).
    Returns how many of the files exist."""
    folder = clean_folder(raw_folder)
    present = _existing(names)
    with _lock:
        for name in present:
            _ensure_row(name)
            _db().execute("UPDATE files SET folder = ? WHERE name = ?", (folder, name))
        _remember_folder(folder)
        _db().commit()
    return len(present)


def create_folder(raw_name) -> str:
    folder = clean_folder(raw_name)
    if folder is None:
        raise LibraryError("a folder needs a name")
    if folder == UNSORTED_FOLDER:
        raise LibraryError(f"“{UNSORTED_FOLDER}” is already there")
    with _lock:
        _remember_folder(folder)
        _db().commit()
    return folder


def made_folders() -> list[str]:
    rows = _db().execute("SELECT name FROM folders ORDER BY name").fetchall()
    names = []
    for row in rows:
        names.append(row["name"])
    return names


def _names_in_folder(folder: str) -> list[str]:
    names = []
    for entry in list_files():
        if entry["folder"] == folder:
            names.append(entry["name"])
    return names


def rename_folder(raw_old, raw_new) -> str:
    """Renames a folder: every file in it moves to the new name. A folder
    named after a chat becomes one the user chose, so it no longer follows
    that chat's title."""
    old = clean_folder(raw_old)
    new = clean_folder(raw_new)
    if old is None or new is None:
        raise LibraryError("a folder needs a name")
    if old == UNSORTED_FOLDER:
        raise LibraryError(f"“{UNSORTED_FOLDER}” can't be renamed")
    names = _names_in_folder(old)
    with _lock:
        for name in names:
            _ensure_row(name)
            _db().execute("UPDATE files SET folder = ? WHERE name = ?", (new, name))
        _db().execute("DELETE FROM folders WHERE name = ?", (old,))
        _remember_folder(new)
        _db().commit()
    return new


def delete_folder(raw_name) -> int:
    """Removes a folder. Its files are kept and go to UNSORTED_FOLDER.
    Returns how many files moved."""
    folder = clean_folder(raw_name)
    if folder is None or folder == UNSORTED_FOLDER:
        raise LibraryError(f"“{UNSORTED_FOLDER}” can't be deleted")
    names = _names_in_folder(folder)
    with _lock:
        for name in names:
            _ensure_row(name)
            _db().execute("UPDATE files SET folder = ? WHERE name = ?", (UNSORTED_FOLDER, name))
        _db().execute("DELETE FROM folders WHERE name = ?", (folder,))
        _db().commit()
    return len(names)


# ---- recording files --------------------------------------------------------

def record_upload(name: str, chat_id: str | None = None, raw_folder=None, author: str | None = None) -> None:
    """Notes a file uploaded by hand, in the chat that was open (if any), so
    it files under that chat, or in the folder it was uploaded into. Uploading
    over a name that's already there replaces the file, so its source, chat
    and date are reset but its tags and a folder the user chose stay (unless
    a new folder is given). Every upload is tagged UPLOADED_TAG."""
    folder = clean_folder(raw_folder)
    now = time.time()
    with _lock:
        _db().execute(
            "INSERT INTO files (name, source, chat_id, added, folder, author) VALUES (?, ?, ?, ?, ?, ?)"
            " ON CONFLICT(name) DO UPDATE SET source = excluded.source,"
            " chat_id = excluded.chat_id, task_id = NULL, origin_path = NULL, address = NULL, derived_from = NULL,"
            " added = excluded.added, folder = COALESCE(excluded.folder, files.folder), author = excluded.author",
            (name, SOURCE_UPLOAD, chat_id or None, now, folder, author or None),
        )
        _remember_folder(folder)
        _db().execute(
            "INSERT OR IGNORE INTO file_tags (name, tag) VALUES (?, ?)",
            (name, UPLOADED_TAG),
        )
        _db().commit()


def forget(name: str) -> None:
    with _lock:
        _db().execute("DELETE FROM files WHERE name = ?", (name,))
        _db().commit()


def _existing(names) -> list[str]:
    """The names in `names` (made safe) that are files in the library, once each."""
    if not isinstance(names, list):
        raise LibraryError("names must be a list")
    present = []
    for raw in names:
        name = secure_filename(str(raw or ""))
        if name and name not in present and (Config.UPLOAD_PATH / name).is_file():
            present.append(name)
    return present


def delete_files(names) -> list[str]:
    """Deletes several files from disk and the library. Returns the names deleted."""
    present = _existing(names)
    deleted = []
    for name in present:
        try:
            (Config.UPLOAD_PATH / name).unlink()
        except OSError:
            continue
        forget(name)
        deleted.append(name)
    return deleted


def existing_paths(names) -> list[Path]:
    paths = []
    for name in _existing(names):
        paths.append(Config.UPLOAD_PATH / name)
    return paths


def rename_file(old_name: str, raw_new) -> str | None:
    """Renames a file on disk and in the library, keeping its tags, folder
    and origin. A new name without an extension keeps the old one. Returns
    the new name, or None for an unknown file."""
    old = secure_filename(old_name or "")
    if not old or not (Config.UPLOAD_PATH / old).is_file():
        return None
    if not isinstance(raw_new, str):
        raise LibraryError("name must be text")
    new = secure_filename(raw_new.strip())
    if not new:
        raise LibraryError("that name has no usable characters")
    if not Path(new).suffix and Path(old).suffix:
        new = new + Path(old).suffix
    if new == old:
        return old
    # A case-only change on a case-insensitive disk is the same file.
    target = Config.UPLOAD_PATH / new
    if target.exists() and new.lower() != old.lower():
        raise LibraryError(f"a file named {new} already exists")
    with _lock:
        _ensure_row(old)
        (Config.UPLOAD_PATH / old).rename(target)
        _db().execute(
            "INSERT INTO files (name, source, chat_id, task_id, origin_path, added, folder, address, derived_from, author)"
            " SELECT ?, source, chat_id, task_id, origin_path, added, folder, address, derived_from, author FROM files WHERE name = ?",
            (new, old),
        )
        _db().execute("UPDATE file_tags SET name = ? WHERE name = ?", (new, old))
        # Cleaned copies keep pointing at their original under its new name.
        _db().execute("UPDATE files SET derived_from = ? WHERE derived_from = ?", (new, old))
        _db().execute("DELETE FROM files WHERE name = ?", (old,))
        _db().commit()
    return new


def _free_name(wanted: str) -> str:
    """`wanted`, or the first of wanted-2, wanted-3... that isn't taken."""
    if not (Config.UPLOAD_PATH / wanted).exists():
        return wanted
    stem = Path(wanted).stem
    suffix = Path(wanted).suffix
    number = 2
    while True:
        candidate = f"{stem}-{number}{suffix}"
        if not (Config.UPLOAD_PATH / candidate).exists():
            return candidate
        number += 1


def is_address(text: str | None) -> bool:
    """Whether `text` is a plain chat address (digits and dots)."""
    return bool(text) and _ADDRESS_RE.fullmatch(text) is not None


GENAI_POSTFIX = "-genai"


def genai_name(file_name: str) -> str:
    """The name with GENAI_POSTFIX before its extension, like primers-genai.csv,
    so a file a run made says so wherever it ends up. Left as is when it
    already ends that way."""
    path = Path(file_name)
    if path.stem.endswith(GENAI_POSTFIX):
        return file_name
    return f"{path.stem}{GENAI_POSTFIX}{path.suffix}"


def output_name(file_name: str, address: str | None) -> str:
    """A downloaded output's name: the answer's address first, like
    2.1.9-primers-genai.csv, since a download carries no other record of it.
    Anything but a plain address is dropped rather than put in a name."""
    name = genai_name(secure_filename(file_name) or FALLBACK_NAME)
    if is_address(address):
        name = f"{address}-{name}"
    return name


def save_output(source: Path, chat_id: str | None, task_id: str, origin_path: str,
                address: str | None = None, preprocessed: bool = False,
                derived_from: str | None = None, author: str | None = None) -> tuple[str, bool]:
    """Copies a file a run wrote into the library and returns its name there
    with whether it is new. Saving the same output again returns the copy
    already there, so a double click doesn't make two. `address` is the
    answer's, kept with the file unless it isn't a plain address. A
    preprocessed copy is tagged PREPROCESSED_TAG and remembers the User
    File it was cleaned from (`derived_from`), when that is known."""
    with _lock:
        saved = _db().execute(
            "SELECT name FROM files WHERE task_id = ? AND origin_path = ?",
            (task_id, origin_path),
        ).fetchone()
        if saved and (Config.UPLOAD_PATH / saved["name"]).is_file():
            return saved["name"], False

        Config.UPLOAD_PATH.mkdir(parents=True, exist_ok=True)
        name = _free_name(genai_name(secure_filename(source.name) or FALLBACK_NAME))
        shutil.copy2(source, Config.UPLOAD_PATH / name)
        _db().execute(
            "INSERT OR REPLACE INTO files (name, source, chat_id, task_id, origin_path, address, added, derived_from, author)"
            " VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
            (name, SOURCE_CHAT, chat_id or None, task_id, origin_path,
             address if is_address(address) else None, time.time(), derived_from, author),
        )
        if preprocessed:
            _db().execute(
                "INSERT OR IGNORE INTO file_tags (name, tag) VALUES (?, ?)",
                (name, PREPROCESSED_TAG),
            )
        _db().commit()
    return name, True


# ---- listing ----------------------------------------------------------------

def _default_folder(chat_title: str | None, origin_path: str | None) -> str:
    """The folder a file sits in until the user picks one: its chat's, and
    inside that the subfolder the run wrote it to, like "My chat / preprocess"."""
    folder = chat_title or UNSORTED_FOLDER
    if not origin_path:
        return folder
    run_folder = PurePosixPath(origin_path).parent.as_posix()
    if run_folder in ("", "."):
        return folder
    return f"{folder} / {run_folder}"


def list_files() -> list[dict]:
    """Every file in the uploads folder with what the library knows about it.
    A row whose file has gone from the folder is dropped."""
    Config.UPLOAD_PATH.mkdir(parents=True, exist_ok=True)
    on_disk = {}
    for path in Config.UPLOAD_PATH.iterdir():
        if path.name.startswith(".") or not path.is_file():
            continue
        try:
            on_disk[path.name] = path.stat()
        except OSError:
            continue

    with _lock:
        rows = {}
        for row in _db().execute("SELECT * FROM files").fetchall():
            rows[row["name"]] = dict(row)
        for name in list(rows):
            if name not in on_disk:
                _db().execute("DELETE FROM files WHERE name = ?", (name,))
                del rows[name]
        _db().commit()

        tags_by_name = {}
        for row in _db().execute("SELECT name, tag FROM file_tags ORDER BY tag").fetchall():
            tags_by_name.setdefault(row["name"], []).append(row["tag"])

    chat_titles = {}
    for chat in chat_store.list_chats():
        chat_titles[chat["id"]] = chat["title"]

    files = []
    for name, stat in on_disk.items():
        row = rows.get(name) or {}
        chat_id = row.get("chat_id")
        chat_title = chat_titles.get(chat_id)
        folder = row.get("folder") or _default_folder(chat_title, row.get("origin_path"))
        files.append({
            "name": name,
            "size": stat.st_size,
            "added": row.get("added") or stat.st_mtime,
            "source": row.get("source") or SOURCE_UPLOAD,
            "chat_id": chat_id,
            "chat_title": chat_title,
            "folder": folder,
            "folder_chosen": bool(row.get("folder")),
            "task_id": row.get("task_id"),
            "origin_path": row.get("origin_path"),
            "address": row.get("address"),
            "derived_from": row.get("derived_from"),
            "author": row.get("author"),
            "tags": tags_by_name.get(name, []),
        })
    files.sort(key=lambda entry: entry["name"].lower())
    return files
