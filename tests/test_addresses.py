"""Message addresses, chat.round.step: how they're given, kept and looked up."""
import sqlite3

import pytest

from app.config import Config
from app.services import chat_store


def _round_of(address):
    return int(address.split(".")[1])


def test_a_question_starts_a_round_and_the_run_adds_steps():
    chat = chat_store.create_chat("rounds")
    number = chat["number"]
    assert chat_store.add_message(chat["id"], "user", "first?") == f"{number}.1.0"
    assert chat_store.add_message(chat["id"], "run_start", "first?") == f"{number}.1.1"
    assert chat_store.add_message(chat["id"], "trace", "thinking") == f"{number}.1.2"
    assert chat_store.add_message(chat["id"], "assistant", "answer") == f"{number}.1.3"
    assert chat_store.add_message(chat["id"], "user", "second?") == f"{number}.2.0"


def test_get_chat_gives_every_message_its_address():
    chat = chat_store.create_chat("listed")
    chat_store.add_message(chat["id"], "user", "q")
    chat_store.add_message(chat["id"], "assistant", "a")
    messages = chat_store.get_chat(chat["id"])["messages"]
    addresses = []
    for message in messages:
        addresses.append(message["address"])
    assert addresses == [f"{chat['number']}.1.0", f"{chat['number']}.1.1"]


def test_chat_numbers_are_never_reused():
    newest = chat_store.create_chat("newest")
    chat_store.delete_chat(newest["id"])
    assert chat_store.create_chat("after")["number"] == newest["number"] + 1


def test_a_rewind_leaves_a_gap_in_the_rounds():
    chat = chat_store.create_chat("rewound")
    chat_store.add_message(chat["id"], "user", "one")
    chat_store.add_message(chat["id"], "user", "two")
    second = chat_store.get_chat(chat["id"])["messages"][-1]
    chat_store.rewind_chat(chat["id"], second["id"])
    assert _round_of(chat_store.add_message(chat["id"], "user", "two again")) == 3


def test_a_fork_keeps_rounds_and_steps_and_says_where_it_came_from():
    source = chat_store.create_chat("source")
    chat_store.add_message(source["id"], "user", "q")
    chat_store.add_message(source["id"], "assistant", "a")
    fork = chat_store.fork_chat(source["id"])
    assert fork["forked_from"] == source["number"]
    copied = chat_store.get_chat(fork["id"])["messages"]
    assert copied[1]["address"] == f"{fork['number']}.1.1"
    assert chat_store.add_message(fork["id"], "user", "next") == f"{fork['number']}.2.0"


def test_find_address_reads_a_step_a_round_or_a_chat():
    chat = chat_store.create_chat("found")
    chat_store.add_message(chat["id"], "user", "the question")
    chat_store.add_message(chat["id"], "trace", "a step")
    chat_store.add_message(chat["id"], "assistant", "the answer")
    number = chat["number"]
    assert chat_store.find_address(f"{number}.1.0")["message"]["content"] == "the question"
    # A round on its own means its last step, the answer.
    assert chat_store.find_address(f"{number}.1")["message"]["content"] == "the answer"
    assert chat_store.find_address(f"{number}")["chat"]["title"] == "found"
    assert chat_store.find_address(f"{number}.9") is None
    assert chat_store.find_address("not.an.address") is None
    assert chat_store.find_address("1.2.3.4") is None


def test_the_address_route(client, token, signed_in):
    chat = chat_store.create_chat("routed")
    address = chat_store.add_message(chat["id"], "user", "hello")
    found = client.get(f"/api/address/{address}", headers=token).get_json()
    assert found["message"]["content"] == "hello"
    assert client.get("/api/address/99999.1", headers=token).status_code == 404


@pytest.fixture
def old_database(tmp_path, monkeypatch):
    """A chat database from before addresses, with the store pointed at it."""
    path = tmp_path / "chats.db"
    connection = sqlite3.connect(path)
    connection.executescript(
        """
        CREATE TABLE chats (id TEXT PRIMARY KEY, title TEXT NOT NULL,
                            created REAL NOT NULL, updated REAL NOT NULL);
        CREATE TABLE messages (id INTEGER PRIMARY KEY AUTOINCREMENT, chat_id TEXT NOT NULL,
                               role TEXT NOT NULL, content TEXT NOT NULL,
                               created REAL NOT NULL, files TEXT);
        INSERT INTO chats VALUES ('later', 'Later', 20, 20), ('earlier', 'Earlier', 10, 10);
        INSERT INTO messages (chat_id, role, content, created) VALUES
            ('earlier', 'user', 'q1', 1), ('earlier', 'trace', 't', 2),
            ('earlier', 'assistant', 'a1', 3), ('earlier', 'user', 'q2', 4),
            ('later', 'user', 'q', 5);
        """
    )
    connection.commit()
    connection.close()
    monkeypatch.setattr(Config, "CHAT_DB", path)
    monkeypatch.setattr(chat_store, "_conn", None)
    yield path
    chat_store._conn.close()
    chat_store._conn = None


def test_the_migration_numbers_what_is_already_there(old_database):
    earlier = chat_store.get_chat("earlier")
    assert earlier["number"] == 1
    addresses = []
    for message in earlier["messages"]:
        addresses.append(message["address"])
    assert addresses == ["1.1.0", "1.1.1", "1.1.2", "1.2.0"]
    assert chat_store.get_chat("later")["number"] == 2
    assert chat_store.add_message("earlier", "user", "q3") == "1.3.0"
    assert chat_store.create_chat("new")["number"] == 3
    assert old_database.with_name("chats.before-addresses.db").exists()


def test_a_finding_keeps_the_address_of_its_answer():
    from app.services import leads

    lead, _created = leads.create_lead(evidence="GAPDH pair 3 is specific", address="14.7.12")
    assert leads.get_lead(lead["id"])["address"] == "14.7.12"
    with pytest.raises(leads.LeadError):
        leads.create_lead(evidence="something else", address="fourteen")


def test_a_reply_to_the_agent_is_saved_with_its_address():
    from app.services import biomni_runner
    from app.services.tasks import registry

    chat = chat_store.create_chat("asked")
    chat_store.add_message(chat["id"], "user", "design primers")
    task = registry.create("design primers", chat_id=chat["id"])
    registry.mark_running(task.id)
    question_address = chat_store.add_message(chat["id"], "question", "which gene?")
    registry.ask(task.id, "which gene?", question_address)
    assert biomni_runner.answer_question(task.id, "TP53")
    steps = registry.get(task.id)["steps"]
    assert steps[-2]["address"] == f"{chat['number']}.1.1"
    assert steps[-1]["address"] == f"{chat['number']}.1.2"
    assert chat_store.get_chat(chat["id"])["messages"][-1]["content"] == "TP53"
    # Not waiting any more: refused, and not saved.
    assert not biomni_runner.answer_question(task.id, "again")
    assert len(chat_store.get_chat(chat["id"])["messages"]) == 3
    registry.finish(task.id, "")


def test_a_fork_carries_the_agent_transcript_so_its_next_run_continues_it():
    source = chat_store.create_chat("source")
    chat_store.add_message(source["id"], "user", "q")
    first = [{"role": "user", "content": "q"}, {"role": "assistant", "content": "<solution>a</solution>"}]
    chat_store.add_message(source["id"], "assistant", "a", transcript=first)
    chat_store.add_message(source["id"], "user", "q2")
    second = first + [{"role": "user", "content": "q2"}, {"role": "assistant", "content": "<solution>b</solution>"}]
    chat_store.add_message(source["id"], "assistant", "b", transcript=second)
    fork = chat_store.fork_chat(source["id"])
    message_id, transcript = chat_store.latest_transcript(fork["id"])
    assert transcript == second
    assert chat_store.get_chat(fork["id"])["messages"][-1]["id"] == message_id


def test_a_chat_without_transcripts_has_none():
    chat = chat_store.create_chat("plain")
    chat_store.add_message(chat["id"], "user", "q")
    chat_store.add_message(chat["id"], "assistant", "a")
    assert chat_store.latest_transcript(chat["id"]) is None
