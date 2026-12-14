"""SQLite-backed chat history: chats survive restarts, unlike the in-memory
task registry. Single connection guarded by a lock — plenty for one lab box.

Every message has an address, chat.round.step, like 14.7.12:
- chat: the chat's number, given when it's created and never reused.
- round: each question the user asks starts one, numbered within the chat and
  never reused either, so a rewind leaves a gap.
- step: the question is step 0, then everything the run saves (its trace,
  any question it asks the user and the reply), and the answer last.
"14" means the whole chat and "14.7" the whole round; where one message is
wanted, "14.7" is its last step, the answer.
"""
from __future__ import annotations

import json
import logging
import sqlite3
import threading
import time
import uuid

from ..config import Config

logger = logging.getLogger(__name__)

_lock = threading.Lock()
_conn: sqlite3.Connection | None = None


def _db() -> sqlite3.Connection:
    global _conn
    if _conn is None:
        Config.CHAT_DB.parent.mkdir(parents=True, exist_ok=True)
        _conn = sqlite3.connect(Config.CHAT_DB, check_same_thread=False)
        _conn.row_factory = sqlite3.Row
        _conn.executescript(
            """
            CREATE TABLE IF NOT EXISTS chats (
                id TEXT PRIMARY KEY,
                title TEXT NOT NULL,
                created REAL NOT NULL,
                updated REAL NOT NULL
            );
            CREATE TABLE IF NOT EXISTS messages (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                chat_id TEXT NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
                role TEXT NOT NULL,
                content TEXT NOT NULL,
                created REAL NOT NULL
            );
            CREATE TABLE IF NOT EXISTS run_usage (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                chat_id TEXT NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
                task_id TEXT NOT NULL,
                user TEXT NOT NULL,
                model TEXT,
                at REAL NOT NULL,
                stages TEXT NOT NULL
            );
            """
        )
        _conn.execute("PRAGMA foreign_keys = ON")
        # Added after the initial schema — output files a run produced,
        # stored as a JSON array. Migration-safe: no-op if it already exists.
        cols = {row["name"] for row in _conn.execute("PRAGMA table_info(messages)")}
        if "files" not in cols:
            _conn.execute("ALTER TABLE messages ADD COLUMN files TEXT")
        # Added later: an answer's flag from leads.check_answer, as JSON.
        if "flag" not in cols:
            _conn.execute("ALTER TABLE messages ADD COLUMN flag TEXT")
        # Added later: the reports of the agents that checked an answer, as JSON.
        if "stages" not in cols:
            _conn.execute("ALTER TABLE messages ADD COLUMN stages TEXT")
        # Added later: on an answer, the main agent's whole message list, as
        # JSON, so the chat's next run (or a fork's) continues from it.
        if "transcript" not in cols:
            _conn.execute("ALTER TABLE messages ADD COLUMN transcript TEXT")
        # Added later: a pinned chat stays at the top of the sidebar.
        chat_cols = {row["name"] for row in _conn.execute("PRAGMA table_info(chats)")}
        if "pinned" not in chat_cols:
            _conn.execute("ALTER TABLE chats ADD COLUMN pinned INTEGER NOT NULL DEFAULT 0")
        _conn.commit()
        if "round" not in cols:
            _add_addresses(_conn)
    return _conn


def _add_addresses(conn: sqlite3.Connection) -> None:
    """Adds chat numbers and message rounds and steps to a database made
    before addresses, and numbers what's already there: chats by when they
    were made, rounds and steps in the order their messages were saved.
    Copies the database aside first, since this touches every row."""
    backup_path = Config.CHAT_DB.with_name("chats.before-addresses.db")
    has_chats = conn.execute("SELECT 1 FROM chats LIMIT 1").fetchone() is not None
    if has_chats and not backup_path.exists():
        backup = sqlite3.connect(backup_path)
        conn.backup(backup)
        backup.close()
    conn.execute("BEGIN")
    try:
        conn.execute("ALTER TABLE chats ADD COLUMN number INTEGER")
        conn.execute("ALTER TABLE chats ADD COLUMN next_round INTEGER NOT NULL DEFAULT 1")
        conn.execute("ALTER TABLE chats ADD COLUMN forked_from INTEGER")
        conn.execute("ALTER TABLE messages ADD COLUMN round INTEGER")
        conn.execute("ALTER TABLE messages ADD COLUMN step INTEGER")
        conn.execute(
            "CREATE TABLE counters (name TEXT PRIMARY KEY, value INTEGER NOT NULL)"
        )
        chats = conn.execute("SELECT id FROM chats ORDER BY created, id").fetchall()
        chat_number = 0
        for chat in chats:
            chat_number += 1
            round_number = 0
            step = 0
            messages = conn.execute(
                "SELECT id, role FROM messages WHERE chat_id = ? ORDER BY id",
                (chat["id"],),
            ).fetchall()
            for message in messages:
                if message["role"] == "user":
                    round_number += 1
                    step = 0
                else:
                    # Anything saved before the chat's first question lands in round 0.
                    step += 1
                conn.execute(
                    "UPDATE messages SET round = ?, step = ? WHERE id = ?",
                    (round_number, step, message["id"]),
                )
            conn.execute(
                "UPDATE chats SET number = ?, next_round = ? WHERE id = ?",
                (chat_number, round_number + 1, chat["id"]),
            )
        conn.execute(
            "INSERT INTO counters (name, value) VALUES ('next_chat', ?)",
            (chat_number + 1,),
        )
        conn.execute("CREATE UNIQUE INDEX chats_by_number ON chats (number)")
        conn.execute(
            "CREATE UNIQUE INDEX messages_by_address ON messages (chat_id, round, step)"
        )
        conn.commit()
    except Exception:
        conn.rollback()
        raise
    logger.info("numbered %d chats with addresses", chat_number)


def format_address(chat_number, round_number=None, step=None) -> str:
    parts = [str(chat_number)]
    if round_number is not None:
        parts.append(str(round_number))
    if step is not None:
        parts.append(str(step))
    return ".".join(parts)


def parse_address(address: str) -> tuple[int, int | None, int | None] | None:
    """(chat, round, step) from "14", "14.7" or "14.7.12"; None if it isn't one."""
    parts = address.strip().split(".")
    if not 1 <= len(parts) <= 3:
        return None
    numbers = []
    for part in parts:
        if not part.isdigit():
            return None
        numbers.append(int(part))
    while len(numbers) < 3:
        numbers.append(None)
    return numbers[0], numbers[1], numbers[2]


def _take_chat_number() -> int:
    number = _db().execute("SELECT value FROM counters WHERE name = 'next_chat'").fetchone()["value"]
    _db().execute("UPDATE counters SET value = ? WHERE name = 'next_chat'", (number + 1,))
    return number


def list_chats() -> list[dict]:
    with _lock:
        rows = _db().execute(
            "SELECT id, number, title, created, updated, pinned FROM chats ORDER BY updated DESC"
        ).fetchall()
    chats = []
    for row in rows:
        chat = dict(row)
        chat["pinned"] = bool(chat["pinned"])
        chats.append(chat)
    return chats


def create_chat(title: str = "New chat") -> dict:
    now = time.time()
    chat = {"id": uuid.uuid4().hex[:12], "title": title, "created": now, "updated": now}
    with _lock:
        chat["number"] = _take_chat_number()
        _db().execute(
            "INSERT INTO chats (id, number, title, created, updated) VALUES (?, ?, ?, ?, ?)",
            (chat["id"], chat["number"], title, now, now),
        )
        _db().commit()
    return chat


def get_chat(chat_id: str) -> dict | None:
    with _lock:
        chat = _db().execute(
            "SELECT id, number, title, created, updated, forked_from FROM chats WHERE id = ?",
            (chat_id,),
        ).fetchone()
        if chat is None:
            return None
        msgs = _db().execute(
            "SELECT id, role, content, files, flag, stages, created, round, step FROM messages"
            " WHERE chat_id = ? ORDER BY id",
            (chat_id,),
        ).fetchall()
    out = dict(chat)
    out_msgs = []
    for m in msgs:
        d = dict(m)
        d["files"] = json.loads(d["files"]) if d.get("files") else []
        d["flag"] = json.loads(d["flag"]) if d.get("flag") else None
        d["stages"] = json.loads(d["stages"]) if d.get("stages") else []
        d["address"] = format_address(chat["number"], d["round"], d["step"])
        out_msgs.append(d)
    out["messages"] = out_msgs
    return out


def rename_chat(chat_id: str, title: str) -> bool:
    with _lock:
        cur = _db().execute(
            "UPDATE chats SET title = ?, updated = ? WHERE id = ?",
            (title, time.time(), chat_id),
        )
        _db().commit()
    return cur.rowcount > 0


def set_chat_pinned(chat_id: str, pinned: bool) -> bool:
    # Leaves `updated` alone, so pinning doesn't move the chat in its date group.
    with _lock:
        cur = _db().execute(
            "UPDATE chats SET pinned = ? WHERE id = ?",
            (1 if pinned else 0, chat_id),
        )
        _db().commit()
    return cur.rowcount > 0


def delete_chat(chat_id: str) -> bool:
    with _lock:
        _db().execute("DELETE FROM messages WHERE chat_id = ?", (chat_id,))
        cur = _db().execute("DELETE FROM chats WHERE id = ?", (chat_id,))
        _db().commit()
    return cur.rowcount > 0


def rewind_chat(chat_id: str, from_message_id: int) -> int:
    """Delete a message and everything after it in the chat (by id order),
    so the caller can resubmit that prompt as the new end of history.
    Destructive and irreversible — the deleted messages (including any
    trace/output-file references) are gone. Returns how many rows were
    deleted."""
    with _lock:
        cur = _db().execute(
            "DELETE FROM messages WHERE chat_id = ? AND id >= ?",
            (chat_id, from_message_id),
        )
        _db().execute(
            "UPDATE chats SET updated = ? WHERE id = ?", (time.time(), chat_id)
        )
        _db().commit()
    return cur.rowcount


def fork_chat(chat_id: str) -> dict | None:
    """Copy a chat and all its messages into a new chat, leaving the original
    untouched. The answers' transcripts come along, so the fork's next run
    continues the agent's exact message list, the same as the original's
    would. Output files aren't duplicated: the copied messages point at the
    same run folders. Returns the new chat, or None for an unknown id."""
    now = time.time()
    fork_id = uuid.uuid4().hex[:12]
    with _lock:
        source = _db().execute(
            "SELECT title, number, next_round FROM chats WHERE id = ?", (chat_id,)
        ).fetchone()
        if source is None:
            return None
        title = f"{source['title']} (fork)"
        # The copies keep their rounds and steps, so 9.3.4 in the original
        # is 15.3.4 in the fork, and the fork's next question follows on.
        number = _take_chat_number()
        _db().execute(
            "INSERT INTO chats (id, number, title, created, updated, next_round, forked_from)"
            " VALUES (?, ?, ?, ?, ?, ?, ?)",
            (fork_id, number, title, now, now, source["next_round"], source["number"]),
        )
        _db().execute(
            "INSERT INTO messages"
            " (chat_id, role, content, files, flag, stages, transcript, created, round, step)"
            " SELECT ?, role, content, files, flag, stages, transcript, created, round, step"
            " FROM messages WHERE chat_id = ? ORDER BY id",
            (fork_id, chat_id),
        )
        _db().commit()
    return {
        "id": fork_id, "number": number, "title": title, "created": now, "updated": now,
        "forked_from": source["number"],
    }


def add_message(
    chat_id: str, role: str, content: str, files: list[dict] | None = None,
    flag: dict | None = None, stages: list[dict] | None = None,
    transcript: list[dict] | None = None,
) -> str | None:
    """Saves a message and returns its address, or None for an unknown chat.
    A user message starts the chat's next round; anything else is the next
    step of the current one. `transcript` is the main agent's message list
    behind an answer (see latest_transcript)."""
    now = time.time()
    files_json = json.dumps(files) if files else None
    flag_json = json.dumps(flag) if flag else None
    stages_json = json.dumps(stages) if stages else None
    transcript_json = json.dumps(transcript) if transcript else None
    with _lock:
        chat = _db().execute(
            "SELECT number, next_round FROM chats WHERE id = ?", (chat_id,)
        ).fetchone()
        if chat is None:
            return None
        if role == "user":
            round_number = chat["next_round"]
            step = 0
            _db().execute(
                "UPDATE chats SET next_round = ? WHERE id = ?", (round_number + 1, chat_id)
            )
        else:
            round_number = chat["next_round"] - 1
            last_step = _db().execute(
                "SELECT MAX(step) AS step FROM messages WHERE chat_id = ? AND round = ?",
                (chat_id, round_number),
            ).fetchone()["step"]
            step = 0 if last_step is None else last_step + 1
        _db().execute(
            "INSERT INTO messages"
            " (chat_id, role, content, files, flag, stages, transcript, created, round, step)"
            " VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
            (
                chat_id, role, content, files_json, flag_json, stages_json,
                transcript_json, now, round_number, step,
            ),
        )
        _db().execute("UPDATE chats SET updated = ? WHERE id = ?", (now, chat_id))
        _db().commit()
    return format_address(chat["number"], round_number, step)


def latest_transcript(chat_id: str) -> tuple[int, list[dict]] | None:
    """The id of the chat's last answer that has a transcript, and that
    transcript: the main agent's messages, oldest first, each a
    {"role": "user" | "assistant", "content": text}. None when no answer has
    one (a new chat, or one whose answers predate transcripts)."""
    with _lock:
        row = _db().execute(
            "SELECT id, transcript FROM messages WHERE chat_id = ? AND transcript IS NOT NULL"
            " ORDER BY id DESC LIMIT 1",
            (chat_id,),
        ).fetchone()
    if row is None:
        return None
    return row["id"], json.loads(row["transcript"])


def last_attached_files(chat_id: str) -> list[str]:
    """The file names attached to the chat's last message, as its last
    "attachments" marker recorded them; none before the first one."""
    with _lock:
        row = _db().execute(
            "SELECT content FROM messages WHERE chat_id = ? AND role = 'attachments'"
            " ORDER BY id DESC LIMIT 1",
            (chat_id,),
        ).fetchone()
    if row is None:
        return []
    try:
        return json.loads(row["content"]).get("files") or []
    except (ValueError, AttributeError):
        return []


def record_attachment_change(chat_id: str, names: list[str]) -> dict | None:
    """Adds an "attachments" marker after the user's message when the files
    attached to it differ from the last message's. Returns what changed, or
    None when nothing did. The marker keeps the full list, so the next
    message compares against it."""
    previous = last_attached_files(chat_id)
    attached = []
    for name in names:
        if name not in previous:
            attached.append(name)
    detached = []
    for name in previous:
        if name not in names:
            detached.append(name)
    if not attached and not detached:
        return None
    change = {"attached": attached, "detached": detached}
    content = json.dumps({"attached": attached, "detached": detached, "files": names})
    add_message(chat_id, "attachments", content)
    return change


def find_address(address: str) -> dict | None:
    """What an address points at: the chat for "14", and one message for
    "14.7.12" or "14.7" (the round's last step, its answer). None if it
    isn't an address or nothing is there."""
    parsed = parse_address(address)
    if parsed is None:
        return None
    chat_number, round_number, step = parsed
    with _lock:
        chat = _db().execute(
            "SELECT id, number, title FROM chats WHERE number = ?", (chat_number,)
        ).fetchone()
        if chat is None:
            return None
        found = {"chat": dict(chat), "message": None}
        if round_number is None:
            return found
        if step is None:
            message = _db().execute(
                "SELECT id, role, content, files, stages, created, round, step FROM messages"
                " WHERE chat_id = ? AND round = ? ORDER BY step DESC LIMIT 1",
                (chat["id"], round_number),
            ).fetchone()
        else:
            message = _db().execute(
                "SELECT id, role, content, files, stages, created, round, step FROM messages"
                " WHERE chat_id = ? AND round = ? AND step = ?",
                (chat["id"], round_number, step),
            ).fetchone()
    if message is None:
        return None
    found["message"] = dict(message)
    found["message"]["files"] = json.loads(message["files"]) if message["files"] else []
    found["message"]["stages"] = json.loads(message["stages"]) if message["stages"] else []
    found["message"]["address"] = format_address(chat["number"], message["round"], message["step"])
    return found


def flagged_answers(limit: int = 100) -> list[dict]:
    """Answers flagged promising or interesting, newest first, with their
    chat's title and the flag's verdict, reason and findings."""
    with _lock:
        rows = _db().execute(
            "SELECT m.flag, m.created, m.round, m.step, c.id AS chat_id, c.number, c.title"
            " FROM messages m JOIN chats c ON c.id = m.chat_id"
            " WHERE m.role = 'assistant' AND m.flag IS NOT NULL"
            " ORDER BY m.id DESC",
        ).fetchall()
    flagged = []
    for row in rows:
        flag = json.loads(row["flag"])
        if flag.get("verdict") not in ("promising", "interesting"):
            continue
        flagged.append({
            "chat_id": row["chat_id"],
            "chat_title": row["title"],
            "address": format_address(row["number"], row["round"], row["step"]),
            "created": row["created"],
            "verdict": flag["verdict"],
            "reason": flag.get("reason", ""),
            "findings": flag.get("findings") or [],
        })
        if len(flagged) == limit:
            break
    return flagged


def add_run_usage(chat_id: str, task_id: str, user: str, model: str | None, stages: dict) -> None:
    """Saves what a run used, by stage, so the chat's spending outlives the
    app and says who ran it."""
    with _lock:
        _db().execute(
            "INSERT INTO run_usage (chat_id, task_id, user, model, at, stages)"
            " SELECT ?, ?, ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM chats WHERE id = ?)",
            (chat_id, task_id, user, model, time.time(), json.dumps(stages), chat_id),
        )
        _db().commit()


def _usage_rows(rows) -> list[dict]:
    runs = []
    for row in rows:
        run = dict(row)
        run["stages"] = json.loads(run["stages"])
        runs.append(run)
    return runs


def chat_run_usage(chat_id: str) -> list[dict]:
    """The runs of a chat, oldest first, each with the address of its round
    ("14.7") and the question that started it. A run belongs to the last
    question asked before it finished."""
    with _lock:
        rows = _db().execute(
            "SELECT task_id, user, model, at, stages FROM run_usage"
            " WHERE chat_id = ? ORDER BY id",
            (chat_id,),
        ).fetchall()
        chat = _db().execute("SELECT number FROM chats WHERE id = ?", (chat_id,)).fetchone()
        questions = _db().execute(
            "SELECT round, content, created FROM messages"
            " WHERE chat_id = ? AND role = 'user' AND step = 0 ORDER BY created",
            (chat_id,),
        ).fetchall()
    runs = _usage_rows(rows)
    for run in runs:
        run["address"] = None
        run["prompt"] = None
        for question in questions:
            if question["created"] > run["at"]:
                break
            run["prompt"] = question["content"]
            if chat is not None:
                run["address"] = format_address(chat["number"], question["round"])
    return runs


def all_run_usage() -> list[dict]:
    """Every saved run, oldest first, for the per-user totals."""
    with _lock:
        rows = _db().execute(
            "SELECT task_id, user, model, at, stages FROM run_usage ORDER BY id"
        ).fetchall()
    return _usage_rows(rows)


def output_agent(task_id: str, path: str) -> str | None:
    """The agent recorded as writing a run's output file, from the message
    that lists it (biomni_runner._record_authors), or None if unrecorded."""
    with _lock:
        rows = _db().execute(
            "SELECT files FROM messages WHERE files LIKE ? ORDER BY id",
            (f'%"task_id": "{task_id}"%',),
        ).fetchall()
    for row in rows:
        try:
            files = json.loads(row["files"]) or []
        except (TypeError, ValueError):
            continue
        for file in files:
            if file.get("task_id") == task_id and file.get("path") == path:
                return file.get("agent")
    return None


def output_address(chat_id: str | None, task_id: str) -> str | None:
    """The address of the message in the chat that lists the run's files.
    Without a chat, the first chat holding the run (a branch copies its
    messages, so several may)."""
    if not chat_id:
        with _lock:
            row = _db().execute(
                "SELECT chat_id FROM messages WHERE files LIKE ? ORDER BY id LIMIT 1",
                (f'%"task_id": "{task_id}"%',),
            ).fetchone()
        if row is None:
            return None
        chat_id = row["chat_id"]
    chat = get_chat(chat_id)
    if chat is None:
        return None
    for message in chat["messages"]:
        for file in message.get("files") or []:
            if file.get("task_id") == task_id:
                return message.get("address")
    return None
