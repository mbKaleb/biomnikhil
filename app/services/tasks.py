"""Thread-safe in-memory task registry. Good enough for a single-machine
lab deployment; swap for SQLite later if tasks need to survive restarts.
"""
from __future__ import annotations

import threading
import time
import uuid
from dataclasses import dataclass, field


@dataclass
class Task:
    id: str
    prompt: str
    status: str = "queued"  # queued | running | done | error
    steps: list[dict] = field(default_factory=list)
    result: str | None = None
    error: str | None = None
    created_at: float = field(default_factory=time.time)
    cancel_requested: bool = False
    chat_id: str | None = None
    files: list[dict] = field(default_factory=list)  # output files this run produced
    max_steps: int | None = None  # the run's step cap, when it has one
    question: str | None = None  # what the agent asked and is waiting on
    answer: str | None = None  # the user's reply, until the agent takes it
    address: str | None = None  # where the chat saved the answer, like 14.7.12
    flag: dict | None = None  # leads.check_answer's verdict on the answer
    stages: list[dict] = field(default_factory=list)  # reports of the agents that checked it

    def snapshot(self) -> dict:
        return {
            "id": self.id,
            "prompt": self.prompt,
            "status": self.status,
            "steps": list(self.steps),
            "result": self.result,
            "error": self.error,
            "created_at": self.created_at,
            "files": list(self.files),
            "cancelled": self.cancel_requested,
            "max_steps": self.max_steps,
            "question": self.question,
            "address": self.address,
            "chat_id": self.chat_id,
            "flag": self.flag,
            "stages": list(self.stages),
        }


class TaskRegistry:
    def __init__(self) -> None:
        self._tasks: dict[str, Task] = {}
        self._lock = threading.Lock()
        # Wakes a run waiting on the user when they answer or press Stop.
        self._changed = threading.Condition(self._lock)

    def create(self, prompt: str, chat_id: str | None = None) -> Task:
        task = Task(id=uuid.uuid4().hex[:12], prompt=prompt, chat_id=chat_id)
        with self._lock:
            self._tasks[task.id] = task
        return task

    def active_for_chat(self, chat_id: str) -> str | None:
        """Id of the queued/running task attached to this chat, if any —
        lets a reloaded page re-attach to an in-flight run."""
        with self._lock:
            for task in reversed(list(self._tasks.values())):
                if task.chat_id == chat_id and task.status in ("queued", "running"):
                    return task.id
        return None

    def active(self) -> list[dict]:
        """Queued/running tasks, oldest first — for the Integrity tab's
        agent card (what's running now, what's waiting behind it)."""
        with self._lock:
            return [
                {
                    "id": t.id, "status": t.status, "chat_id": t.chat_id,
                    "created_at": t.created_at,
                    # The stored prompt carries injected hints; the first line
                    # is what the user typed.
                    "prompt": t.prompt.strip().splitlines()[0][:120] if t.prompt.strip() else "",
                }
                for t in self._tasks.values()
                if t.status in ("queued", "running")
            ]

    def get(self, task_id: str) -> dict | None:
        with self._lock:
            task = self._tasks.get(task_id)
            return task.snapshot() if task else None

    def append_step(self, task_id: str, kind: str, text: str, address: str | None = None) -> None:
        """`address` is where the chat saved the step, for runs in a chat."""
        with self._lock:
            task = self._tasks.get(task_id)
            if task:
                step = {"t": time.time(), "kind": kind, "text": text}
                if address:
                    step["address"] = address
                task.steps.append(step)

    def mark_running(self, task_id: str) -> None:
        with self._lock:
            task = self._tasks.get(task_id)
            if task:
                task.status = "running"

    def set_max_steps(self, task_id: str, max_steps: int) -> None:
        with self._lock:
            task = self._tasks.get(task_id)
            if task:
                task.max_steps = max_steps

    def finish(
        self, task_id: str, result: str, files: list[dict] | None = None, address: str | None = None,
        flag: dict | None = None, stages: list[dict] | None = None,
    ) -> None:
        with self._lock:
            task = self._tasks.get(task_id)
            if task:
                task.status = "done"
                task.result = result
                task.files = files or []
                task.address = address
                task.flag = flag
                task.stages = stages or []

    def request_cancel(self, task_id: str) -> bool:
        """Flag a queued/running task for cancellation; the worker checks the
        flag between steps. Returns False for unknown or finished tasks."""
        with self._lock:
            task = self._tasks.get(task_id)
            if task is None or task.status in ("done", "error"):
                return False
            task.cancel_requested = True
            self._changed.notify_all()
            return True

    def is_cancel_requested(self, task_id: str) -> bool:
        with self._lock:
            task = self._tasks.get(task_id)
            return bool(task and task.cancel_requested)

    def ask(self, task_id: str, question: str, address: str | None = None) -> None:
        """Puts a question to the user. The run then waits in wait_for_answer.
        `address` is where the chat saved the question."""
        with self._lock:
            task = self._tasks.get(task_id)
            if task:
                task.question = question
                task.answer = None
                step = {"t": time.time(), "kind": "question", "text": question}
                if address:
                    step["address"] = address
                task.steps.append(step)

    def answer(self, task_id: str, text: str, save=None) -> bool:
        """The user's reply to the pending question. False when the run isn't
        waiting on one, for example because it was answered in another tab.
        `save`, if given, saves the reply to the chat and returns its address;
        it's called only for a reply that's taken, so a refused one isn't saved."""
        with self._lock:
            task = self._tasks.get(task_id)
            if task is None or task.question is None or task.status != "running":
                return False
            task.question = None
            task.answer = text
            step = {"t": time.time(), "kind": "answer", "text": text}
            address = save() if save else None
            if address:
                step["address"] = address
            task.steps.append(step)
            self._changed.notify_all()
            return True

    def wait_for_answer(self, task_id: str) -> str:
        """Blocks until the pending question is answered. Raises once the run is
        stopped, so a Stop doesn't wait for an answer that may never come."""
        with self._lock:
            while True:
                task = self._tasks.get(task_id)
                if task is None or task.cancel_requested:
                    if task:
                        task.question = None
                    raise RuntimeError("stopped by user")
                if task.answer is not None:
                    answer = task.answer
                    task.answer = None
                    return answer
                self._changed.wait(timeout=1)

    def fail(self, task_id: str, error: str, files: list[dict] | None = None, address: str | None = None) -> None:
        with self._lock:
            task = self._tasks.get(task_id)
            if task:
                task.status = "error"
                task.error = error
                task.files = files or []
                task.address = address


registry = TaskRegistry()
