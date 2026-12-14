import io
import uuid
import zipfile

from app.config import Config
from app.services import chat_store


def _run_with_file(task_id="abc123"):
    chat = chat_store.create_chat("Primers")
    chat_store.add_message(chat["id"], "user", "design primers")
    chat_store.add_message(chat["id"], "assistant", "done",
                           files=[{"name": "primers.csv", "path": "primers.csv", "task_id": task_id}])
    out = Config.OUTPUT_PATH / task_id
    out.mkdir(parents=True, exist_ok=True)
    (out / "primers.csv").write_text("a,b\n")
    address = chat_store.get_chat(chat["id"])["messages"][-1]["address"]
    return task_id, address


def test_download_is_named_with_the_answers_address(client, token, signed_in):
    task_id, address = _run_with_file(uuid.uuid4().hex[:12])
    res = client.get(f"/api/tasks/{task_id}/outputs/primers.csv?dl=1", headers=token)
    assert f"{address}-primers-genai.csv" in res.headers["Content-Disposition"]


def test_zip_puts_each_run_in_a_folder_named_for_its_address(client, token, signed_in):
    task_id, address = _run_with_file(uuid.uuid4().hex[:12])
    res = client.post("/api/outputs/zip", json={"files": [{"task_id": task_id, "path": "primers.csv"}]}, headers=token)
    names = zipfile.ZipFile(io.BytesIO(res.data)).namelist()
    assert names == [f"{address}/primers.csv"]
