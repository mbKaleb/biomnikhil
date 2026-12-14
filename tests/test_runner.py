"""biomni_runner._run around a stand-in agent: what a run leaves in the task
registry and the chat, and its guardrails."""
import pytest

from app.config import Config
from app.services import biomni_runner, chat_store
from app.services.tasks import registry


class ScriptedAgent:
    """Yields the given outputs from go_stream, like A1 does."""

    llm = None  # stands in for the real agent LLM the effort is scoped to

    module2api = {}

    def __init__(self, outputs, writes=None):
        self.outputs = outputs
        self.writes = writes

    def go_stream(self, prompt):
        for output in self.outputs:
            if self.writes is not None:
                self.writes.write_text("a,b\n1,2\n")
            yield {"output": output}


def _run(monkeypatch, agent, user=None):
    monkeypatch.setattr(biomni_runner, "_get_agent", lambda: agent)
    chat_id = chat_store.create_chat("test")["id"]
    task = registry.create("a prompt", chat_id=chat_id)
    output_dir = Config.OUTPUT_PATH / task.id
    output_dir.mkdir(parents=True)
    agent.writes = output_dir / "table.csv" if agent.writes is True else None
    biomni_runner._run(task.id, "a prompt", chat_id, "a prompt", output_dir, user=user)
    return registry.get(task.id), chat_store.get_chat(chat_id)


class GraphAgent:
    """Like A1: go_stream builds the run's first state from the prompt and
    streams it through `app`, which adds the scripted reply, and keeps the
    final state."""

    llm = None
    module2api = {}

    def __init__(self, reply):
        self.reply = reply
        self.app = self.App(self)

    class App:
        def __init__(self, agent):
            self.agent = agent

        def stream(self, inputs, stream_mode=None, config=None):
            from langchain_core.messages import AIMessage

            messages = list(inputs["messages"])
            yield {"messages": list(messages)}
            messages.append(AIMessage(content=self.agent.reply))
            yield {"messages": list(messages)}

    def go_stream(self, prompt):
        from langchain_core.messages import HumanMessage

        final = None
        for state in self.app.stream({"messages": [HumanMessage(content=prompt)]}):
            final = state
            yield {"output": state["messages"][-1].content}
        self._conversation_state = final


def test_a_run_continues_the_transcript_of_the_chat_last_answer(monkeypatch):
    agent = GraphAgent("<solution>first</solution>")
    monkeypatch.setattr(biomni_runner, "_get_agent", lambda: agent)
    chat_id = chat_store.create_chat("continued")["id"]
    for prompt, reply in (("q1", "<solution>first</solution>"), ("q2", "<solution>second</solution>")):
        agent.reply = reply
        earlier = chat_store.get_chat(chat_id)["messages"]
        chat_store.add_message(chat_id, "user", prompt)
        history, note = biomni_runner._history_for(chat_id, earlier)
        task = registry.create(prompt, chat_id=chat_id)
        output_dir = Config.OUTPUT_PATH / task.id
        output_dir.mkdir(parents=True)
        biomni_runner._run(task.id, prompt + note, chat_id, prompt, output_dir, history=history)
    _message_id, transcript = chat_store.latest_transcript(chat_id)
    roles = []
    for message in transcript:
        roles.append(message["role"])
    assert roles == ["user", "assistant", "user", "assistant"]
    assert transcript[0]["content"] == "q1"
    assert transcript[1]["content"] == "<solution>first</solution>"
    assert transcript[2]["content"].startswith("q2")
    assert "<shown_answer>" in transcript[2]["content"]
    assert transcript[3]["content"] == "<solution>second</solution>"
    # The wrapper comes off after the run, leaving the graph's own method.
    assert "stream" not in vars(agent.app)


def test_a_transcript_too_long_to_replay_falls_back_to_text_history(monkeypatch):
    monkeypatch.setattr(biomni_runner, "MAX_REPLAY_CHARS", 10)
    chat_id = chat_store.create_chat("long")["id"]
    chat_store.add_message(chat_id, "user", "q")
    long_transcript = [{"role": "user", "content": "q" * 20}]
    chat_store.add_message(chat_id, "assistant", "a", transcript=long_transcript)
    earlier = chat_store.get_chat(chat_id)["messages"]
    history, note = biomni_runner._history_for(chat_id, earlier)
    assert history is None
    assert "<earlier_conversation>" in note


def test_finished_run_records_answer_and_files(monkeypatch):
    agent = ScriptedAgent(["<execute>x</execute>", "<solution>the answer</solution>"], writes=True)
    task, chat = _run(monkeypatch, agent)
    assert task["status"] == "done"
    assert task["result"] == "the answer"
    assert [f["path"] for f in task["files"]] == ["table.csv"]
    last = chat["messages"][-1]
    assert last["role"] == "assistant"
    assert last["content"] == "the answer"


def test_files_record_the_agent_that_wrote_them(monkeypatch):
    agent = ScriptedAgent(["<execute>x</execute>", "<solution>the answer</solution>"], writes=True)
    task, chat = _run(monkeypatch, agent)
    assert task["files"][0]["agent"] == "task"
    assert chat["messages"][-1]["files"][0]["agent"] == "task"


def test_record_authors_credits_new_and_changed_files(tmp_path):
    (tmp_path / "kept.csv").write_text("old")
    (tmp_path / "changed.csv").write_text("old")
    before = biomni_runner._output_snapshot(tmp_path)
    (tmp_path / "changed.csv").write_text("rewritten")
    (tmp_path / "review").mkdir()
    (tmp_path / "review" / "notes.md").write_text("new")
    authors = {"kept.csv": "task", "changed.csv": "task"}
    biomni_runner._record_authors(tmp_path, before, "review", authors)
    assert authors == {"kept.csv": "task", "changed.csv": "review", "review/notes.md": "review"}
    files = biomni_runner._collect_output_files(tmp_path, "t", authors)
    agents = {}
    for f in files:
        agents[f["path"]] = f.get("agent")
    assert agents == {"changed.csv": "review", "kept.csv": "task", "review/notes.md": "review"}


def test_repeating_agent_is_stopped(monkeypatch):
    agent = ScriptedAgent(["<execute>same</execute>"] * 5)
    task, chat = _run(monkeypatch, agent)
    assert task["status"] == "error"
    assert "repeated the same response" in task["error"]
    assert chat["messages"][-1]["content"].startswith("[error]")


def test_runaway_agent_is_stopped(monkeypatch):
    outputs = []
    for i in range(biomni_runner.MAX_STEPS + 10):
        outputs.append(f"<execute>step {i}</execute>")
    task, _chat = _run(monkeypatch, ScriptedAgent(outputs))
    assert task["status"] == "error"
    assert f"exceeded {biomni_runner.MAX_STEPS} steps" in task["error"]


def test_run_slot_is_released_after_a_failure(monkeypatch):
    _run(monkeypatch, ScriptedAgent(["<execute>same</execute>"] * 5))
    assert not biomni_runner._run_lock.locked()


@pytest.mark.parametrize("model, rejects", [
    ("anthropic.claude-opus-4-7", True),
    ("anthropic.claude-opus-4-5", False),
    ("anthropic.claude-sonnet-5", True),
    ("anthropic.claude-haiku-4-5", False),
    ("anthropic.claude-fable-5-1", True),
    ("not-a-claude-id", False),
])
def test_rejects_sampling_params(model, rejects):
    from app.providers import rejects_sampling_params

    assert rejects_sampling_params(model) is rejects


def test_overloaded_model_suggests_fork_or_another_model():
    class OverloadedError(Exception):
        pass

    error = OverloadedError("Error code: 529 - {'type': 'overloaded_error', 'message': 'Overloaded'}")
    message = biomni_runner._friendly_error(error)
    assert "529" in message
    assert "Fork" in message
    assert "new chat" in message


class MeteredAgent(ScriptedAgent):
    """Counts model usage the way the agent LLM's callback does."""

    def go_stream(self, prompt):
        for output in self.outputs:
            biomni_runner._record_usage({"input_tokens": 100, "output_tokens": 10})
            yield {"output": output}


def test_finished_run_saves_its_usage_to_the_chat_under_the_user(monkeypatch):
    from tests.conftest import FakeUser

    agent = MeteredAgent(["<execute>x</execute>", "<solution>the answer</solution>"])
    task, chat = _run(monkeypatch, agent, user=FakeUser())

    runs = chat_store.chat_run_usage(chat["id"])

    assert len(runs) == 1
    assert runs[0]["user"] == "tester@example.org"
    assert runs[0]["task_id"] == task["id"]
    assert runs[0]["stages"]["main"]["calls"] == 2
    assert runs[0]["stages"]["main"]["input_tokens"] == 200


def test_failed_run_still_saves_its_usage(monkeypatch):
    from tests.conftest import FakeUser

    agent = MeteredAgent(["<execute>same</execute>"] * 5)
    task, chat = _run(monkeypatch, agent, user=FakeUser())

    assert task["status"] == "error"
    assert len(chat_store.chat_run_usage(chat["id"])) == 1
