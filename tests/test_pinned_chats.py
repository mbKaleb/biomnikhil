"""Pinned chats: kept in the store without moving the chat's date."""
from app.services import chat_store


def _listed(chat_id):
    for chat in chat_store.list_chats():
        if chat["id"] == chat_id:
            return chat
    return None


def test_a_new_chat_is_not_pinned():
    chat = chat_store.create_chat("fresh")
    assert _listed(chat["id"])["pinned"] is False


def test_pinning_keeps_the_chat_date():
    chat = chat_store.create_chat("pin me")
    before = _listed(chat["id"])["updated"]
    assert chat_store.set_chat_pinned(chat["id"], True)
    listed = _listed(chat["id"])
    assert listed["pinned"] is True
    assert listed["updated"] == before
    assert chat_store.set_chat_pinned(chat["id"], False)
    assert _listed(chat["id"])["pinned"] is False


def test_pinning_an_unknown_chat_fails():
    assert not chat_store.set_chat_pinned("nope", True)
