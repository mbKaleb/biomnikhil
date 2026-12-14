"""User Files: saving a run's output into the library, tags, and where a file came from."""
import io

import pytest

from app.config import Config
from app.services import chat_store, library


@pytest.fixture(autouse=True)
def empty_library():
    Config.UPLOAD_PATH.mkdir(parents=True, exist_ok=True)
    for path in Config.UPLOAD_PATH.iterdir():
        if path.is_file():
            path.unlink()
            library.forget(path.name)
    for folder in library.made_folders():
        library.delete_folder(folder)


def _make_output(task_id, relpath, text="a,b\n1,2\n"):
    path = Config.OUTPUT_PATH / task_id / relpath
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(text)
    return path


def _save(client, token, files, chat_id=None):
    body = {"files": files, "chat_id": chat_id}
    return client.post("/api/files/from-outputs", json=body, headers=token)


def _listed(client):
    return {entry["name"]: entry for entry in client.get("/api/files").get_json()["files"]}


def test_saving_an_output_copies_it_and_records_where_it_came_from(client, token, signed_in):
    chat = chat_store.create_chat("Peak calling")
    _make_output("task-a", "results/peaks.csv")

    response = _save(client, token, [{"task_id": "task-a", "path": "results/peaks.csv"}], chat["id"])

    assert response.status_code == 201
    assert response.get_json()["saved"][0]["name"] == "peaks-genai.csv"
    assert (Config.UPLOAD_PATH / "peaks-genai.csv").read_text() == "a,b\n1,2\n"
    entry = _listed(client)["peaks-genai.csv"]
    assert entry["source"] == "chat"
    assert entry["chat_id"] == chat["id"]
    assert entry["chat_title"] == "Peak calling"
    assert entry["origin_path"] == "results/peaks.csv"


def test_saving_the_same_output_twice_makes_one_copy(client, token, signed_in):
    _make_output("task-a", "peaks.csv")
    entry = [{"task_id": "task-a", "path": "peaks.csv"}]

    first = _save(client, token, entry).get_json()["saved"][0]
    second = _save(client, token, entry).get_json()["saved"][0]

    assert first["new"] is True
    assert second["new"] is False
    assert second["name"] == first["name"]
    assert list(_listed(client)) == ["peaks-genai.csv"]


def test_same_name_from_another_run_gets_a_number_not_an_overwrite(client, token, signed_in):
    _make_output("task-a", "plot.csv", "first")
    _make_output("task-b", "plot.csv", "second")

    _save(client, token, [{"task_id": "task-a", "path": "plot.csv"}])
    second = _save(client, token, [{"task_id": "task-b", "path": "plot.csv"}]).get_json()["saved"][0]

    assert second["name"] == "plot-genai-2.csv"
    assert (Config.UPLOAD_PATH / "plot-genai.csv").read_text() == "first"
    assert (Config.UPLOAD_PATH / "plot-genai-2.csv").read_text() == "second"


def test_saved_name_is_one_a_run_can_be_attached_by(client, token, signed_in):
    _make_output("task-a", "my plot (final).png", "png")

    name = _save(client, token, [{"task_id": "task-a", "path": "my plot (final).png"}]).get_json()["saved"][0]["name"]

    from werkzeug.utils import secure_filename
    assert secure_filename(name) == name
    assert (Config.UPLOAD_PATH / name).is_file()


def test_paths_that_leave_the_run_folder_are_not_saved(client, token, signed_in):
    (Config.OUTPUT_PATH / "task-a").mkdir(parents=True, exist_ok=True)
    (Config.OUTPUT_PATH / "secret.txt").write_text("secret")

    response = _save(client, token, [{"task_id": "task-a", "path": "../secret.txt"}])

    assert response.status_code == 404
    assert not (Config.UPLOAD_PATH / "secret.txt").exists()


def test_save_needs_the_request_token(client, signed_in):
    response = client.post("/api/files/from-outputs", json={"files": [{"task_id": "t", "path": "p"}]})
    assert response.status_code == 403


def test_hand_uploads_are_listed_as_uploads(client, token, signed_in):
    client.post(
        "/api/files",
        data={"files": (io.BytesIO(b"x"), "counts.tsv")},
        headers=token,
        content_type="multipart/form-data",
    )

    entry = _listed(client)["counts.tsv"]

    assert entry["source"] == "upload"
    assert entry["chat_id"] is None
    assert entry["tags"] == [library.UPLOADED_TAG]


def test_a_file_put_in_the_folder_by_hand_still_lists(client, signed_in):
    (Config.UPLOAD_PATH / "dropped.csv").write_text("x")
    (Config.UPLOAD_PATH / ".DS_Store").write_text("junk")

    listed = _listed(client)

    assert "dropped.csv" in listed
    assert ".DS_Store" not in listed
    assert listed["dropped.csv"]["source"] == "upload"


def test_tags_are_cleaned_and_kept_with_the_file(client, token, signed_in):
    (Config.UPLOAD_PATH / "sample.mzML").write_text("x")

    response = client.put(
        "/api/files/sample.mzML/tags",
        json={"tags": ["  Mass Spec ", "mass spec", "Batch-1", ""]},
        headers=token,
    )

    assert response.get_json()["tags"] == ["mass spec", "batch-1"]
    assert _listed(client)["sample.mzML"]["tags"] == ["batch-1", "mass spec"]


def test_tags_reject_bad_input(client, token, signed_in):
    (Config.UPLOAD_PATH / "sample.csv").write_text("x")

    too_long = client.put("/api/files/sample.csv/tags", json={"tags": ["x" * 31]}, headers=token)
    not_a_list = client.put("/api/files/sample.csv/tags", json={"tags": "raw"}, headers=token)
    unknown = client.put("/api/files/nope.csv/tags", json={"tags": ["a"]}, headers=token)

    assert too_long.status_code == 400
    assert not_a_list.status_code == 400
    assert unknown.status_code == 404


def test_tags_survive_a_reupload_but_not_a_delete(client, token, signed_in):
    (Config.UPLOAD_PATH / "sample.csv").write_text("old")
    client.put("/api/files/sample.csv/tags", json={"tags": ["keep"]}, headers=token)

    client.post(
        "/api/files",
        data={"files": (io.BytesIO(b"new"), "sample.csv")},
        headers=token,
        content_type="multipart/form-data",
    )
    assert _listed(client)["sample.csv"]["tags"] == ["keep", library.UPLOADED_TAG]

    client.delete("/api/files/sample.csv", headers=token)
    (Config.UPLOAD_PATH / "sample.csv").write_text("again")
    assert _listed(client)["sample.csv"]["tags"] == []


def test_a_file_removed_outside_the_app_loses_its_tags(client, token, signed_in):
    (Config.UPLOAD_PATH / "gone.csv").write_text("x")
    client.put("/api/files/gone.csv/tags", json={"tags": ["old"]}, headers=token)

    (Config.UPLOAD_PATH / "gone.csv").unlink()
    assert "gone.csv" not in _listed(client)

    (Config.UPLOAD_PATH / "gone.csv").write_text("x")
    assert _listed(client)["gone.csv"]["tags"] == []


def test_a_deleted_chat_leaves_the_saved_file_without_a_title(client, token, signed_in):
    chat = chat_store.create_chat("Temporary")
    _make_output("task-a", "peaks.csv")
    _save(client, token, [{"task_id": "task-a", "path": "peaks.csv"}], chat["id"])

    chat_store.delete_chat(chat["id"])

    entry = _listed(client)["peaks-genai.csv"]
    assert entry["source"] == "chat"
    assert entry["chat_title"] is None


def test_a_saved_output_is_filed_under_its_chat(client, token, signed_in):
    chat = chat_store.create_chat("Peak calling")
    _make_output("task-f", "peaks.csv")
    _save(client, token, [{"task_id": "task-f", "path": "peaks.csv"}], chat["id"])

    entry = _listed(client)["peaks-genai.csv"]
    assert entry["folder"] == "Peak calling"
    assert entry["folder_chosen"] is False


def test_an_upload_is_filed_under_the_open_chat_or_unsorted(client, token, signed_in):
    chat = chat_store.create_chat("Assay review")
    with_chat = {"files": (io.BytesIO(b"x"), "a.txt"), "chat_id": chat["id"]}
    without_chat = {"files": (io.BytesIO(b"y"), "b.txt")}
    client.post("/api/files", data=with_chat, headers=token, content_type="multipart/form-data")
    client.post("/api/files", data=without_chat, headers=token, content_type="multipart/form-data")

    listed = _listed(client)
    assert listed["a.txt"]["folder"] == "Assay review"
    assert listed["b.txt"]["folder"] == library.UNSORTED_FOLDER


def test_moving_a_file_to_a_folder_and_back(client, token, signed_in):
    (Config.UPLOAD_PATH / "c.txt").write_text("z")

    moved = client.put("/api/files/c.txt/folder", json={"folder": "  Keep   these "}, headers=token)
    assert moved.status_code == 200
    assert _listed(client)["c.txt"]["folder"] == "Keep these"

    client.put("/api/files/c.txt/folder", json={"folder": None}, headers=token)
    assert _listed(client)["c.txt"]["folder"] == library.UNSORTED_FOLDER

    missing = client.put("/api/files/nope.txt/folder", json={"folder": "x"}, headers=token)
    assert missing.status_code == 404


def test_an_upload_is_tagged_uploaded_but_a_saved_output_is_not(client, token, signed_in):
    upload = {"files": (io.BytesIO(b"x"), "mine.txt")}
    client.post("/api/files", data=upload, headers=token, content_type="multipart/form-data")
    _make_output("task-u", "made.csv")
    _save(client, token, [{"task_id": "task-u", "path": "made.csv"}])

    listed = _listed(client)
    assert listed["mine.txt"]["tags"] == [library.UPLOADED_TAG]
    assert listed["made-genai.csv"]["tags"] == []


def test_a_file_can_be_viewed_and_downloaded(client, signed_in):
    (Config.UPLOAD_PATH / "notes.txt").write_text("hello")
    (Config.UPLOAD_PATH / "page.html").write_text("<script>1</script>")

    viewed = client.get("/api/files/notes.txt")
    downloaded = client.get("/api/files/notes.txt?dl=1")
    page = client.get("/api/files/page.html")

    assert viewed.data == b"hello"
    assert "attachment" in downloaded.headers["Content-Disposition"]
    assert page.headers["Content-Security-Policy"] == "sandbox allow-scripts"
    assert client.get("/api/files/nope.txt").status_code == 404
    # A file response holds its file open until closed, and Windows won't
    # delete an open file (the next test's fixture would fail).
    viewed.close()
    downloaded.close()
    page.close()


def test_renaming_keeps_tags_and_folder_and_the_extension(client, token, signed_in):
    (Config.UPLOAD_PATH / "old.csv").write_text("x")
    client.put("/api/files/old.csv/tags", json={"tags": ["keep"]}, headers=token)
    client.put("/api/files/old.csv/folder", json={"folder": "Mine"}, headers=token)

    response = client.post("/api/files/old.csv/rename", json={"name": "new name"}, headers=token)

    assert response.get_json()["name"] == "new_name.csv"
    listed = _listed(client)
    assert "old.csv" not in listed
    assert listed["new_name.csv"]["tags"] == ["keep"]
    assert listed["new_name.csv"]["folder"] == "Mine"


def test_renaming_onto_another_file_is_refused(client, token, signed_in):
    (Config.UPLOAD_PATH / "a.csv").write_text("a")
    (Config.UPLOAD_PATH / "b.csv").write_text("b")

    response = client.post("/api/files/a.csv/rename", json={"name": "b.csv"}, headers=token)

    assert response.status_code == 409
    assert (Config.UPLOAD_PATH / "b.csv").read_text() == "b"


def test_several_files_can_be_moved_tagged_and_deleted_at_once(client, token, signed_in):
    for name in ["a.txt", "b.txt", "c.txt"]:
        (Config.UPLOAD_PATH / name).write_text(name)

    moved = client.post("/api/files/move", json={"names": ["a.txt", "b.txt", "nope.txt"], "folder": "Pair"}, headers=token)
    client.post("/api/files/tags", json={"names": ["a.txt", "b.txt"], "add": ["x", "y"]}, headers=token)
    client.post("/api/files/tags", json={"names": ["b.txt"], "remove": ["x"]}, headers=token)
    deleted = client.post("/api/files/delete", json={"names": ["c.txt"]}, headers=token)

    assert moved.get_json()["moved"] == 2
    assert deleted.get_json()["deleted"] == ["c.txt"]
    listed = _listed(client)
    assert listed["a.txt"]["folder"] == "Pair"
    assert listed["a.txt"]["tags"] == ["x", "y"]
    assert listed["b.txt"]["tags"] == ["y"]
    assert "c.txt" not in listed


def test_selected_files_download_as_one_zip(client, token, signed_in):
    (Config.UPLOAD_PATH / "a.txt").write_text("a")
    (Config.UPLOAD_PATH / "b.txt").write_text("b")

    response = client.post("/api/files/zip", json={"names": ["a.txt", "b.txt"]}, headers=token)

    import zipfile
    with zipfile.ZipFile(io.BytesIO(response.data)) as archive:
        assert sorted(archive.namelist()) == ["a.txt", "b.txt"]


def test_an_empty_folder_stays_until_it_is_deleted(client, token, signed_in):
    made = client.post("/api/folders", json={"name": "Plates"}, headers=token)
    assert made.status_code == 201
    assert "Plates" in client.get("/api/files").get_json()["folders"]

    (Config.UPLOAD_PATH / "p.csv").write_text("x")
    client.post("/api/files/move", json={"names": ["p.csv"], "folder": "Plates"}, headers=token)
    client.post("/api/folders/delete", json={"name": "Plates"}, headers=token)

    assert "Plates" not in client.get("/api/files").get_json()["folders"]
    assert _listed(client)["p.csv"]["folder"] == library.UNSORTED_FOLDER


def test_renaming_a_chat_folder_moves_its_files(client, token, signed_in):
    chat = chat_store.create_chat("Peak calling")
    _make_output("task-r", "peaks.csv")
    _save(client, token, [{"task_id": "task-r", "path": "peaks.csv"}], chat["id"])

    client.post("/api/folders/rename", json={"name": "Peak calling", "new_name": "Peaks"}, headers=token)

    entry = _listed(client)["peaks-genai.csv"]
    assert entry["folder"] == "Peaks"
    assert entry["folder_chosen"] is True


def test_an_upload_can_go_straight_into_a_folder(client, token, signed_in):
    upload = {"files": (io.BytesIO(b"x"), "in.txt"), "folder": "Inbox"}
    client.post("/api/files", data=upload, headers=token, content_type="multipart/form-data")

    assert _listed(client)["in.txt"]["folder"] == "Inbox"
    assert "Inbox" in client.get("/api/files").get_json()["folders"]


def test_saving_an_output_keeps_its_name_and_records_its_address(client, token, signed_in):
    chat = chat_store.create_chat("Primers")
    _make_output("task-addr", "primers.csv")
    library.save_output(Config.OUTPUT_PATH / "task-addr" / "primers.csv", chat["id"], "task-addr", "primers.csv", "4.2.7")
    library.save_output(Config.OUTPUT_PATH / "task-addr" / "primers.csv", chat["id"], "task-addr2", "primers.csv", "4.2/../x")
    by_name = {f["name"]: f for f in library.list_files()}
    assert by_name["primers-genai.csv"]["address"] == "4.2.7"
    assert by_name["primers-genai-2.csv"]["address"] is None


def test_an_output_from_a_run_subfolder_lists_under_that_subfolder(client, token, signed_in):
    chat = chat_store.create_chat("qPCR")
    source = _make_output("task-sub", "preprocess/clean.csv")
    library.save_output(source, chat["id"], "task-sub", "preprocess/clean.csv")
    top = _make_output("task-sub", "summary.csv")
    library.save_output(top, chat["id"], "task-sub", "summary.csv")

    by_name = {f["name"]: f for f in library.list_files()}
    assert by_name["clean-genai.csv"]["folder"] == "qPCR / preprocess"
    assert by_name["summary-genai.csv"]["folder"] == "qPCR"


def test_output_name_starts_with_a_plain_address_only():
    assert library.output_name("primers.csv", "2.1.9") == "2.1.9-primers-genai.csv"
    assert library.output_name("primers.csv", None) == "primers-genai.csv"
    assert library.output_name("../run.sh", "2.1.9/../..") == "run-genai.sh"
    assert library.output_name("", "3.4") == "3.4-output-file-genai"


def test_migration_records_addresses_on_files_saved_before(client, token, signed_in):
    from app.scripts.maintenance import migrate_file_addresses

    chat = chat_store.create_chat("Old save")
    chat_store.add_message(chat["id"], "user", "make it")
    chat_store.add_message(chat["id"], "assistant", "done",
                           files=[{"name": "old.csv", "path": "old.csv", "task_id": "task-old"}])
    address = chat_store.get_chat(chat["id"])["messages"][-1]["address"]
    source = _make_output("task-old", "old.csv")
    name, _ = library.save_output(source, chat["id"], "task-old", "old.csv")  # as before: no address

    migrate_file_addresses.build_chat_folders()
    migrate_file_addresses.migrate()
    migrate_file_addresses.build_chat_folders()  # again: harmless
    migrate_file_addresses.migrate()
    assert library.made_folders().count("Old save") == 1

    by_name = {f["name"]: f for f in library.list_files()}
    assert by_name[name]["address"] == address


def test_migrate_files_button_runs_the_migration(client, token, signed_in):
    response = client.post("/api/maintenance/migrate-files", headers=token)
    assert response.status_code == 200
    assert set(response.get_json()) == {"folders", "addresses", "missing"}


def test_a_cleaned_copy_is_tagged_preprocessed_and_points_to_its_original(client, token, signed_in):
    (Config.UPLOAD_PATH / "counts.csv").write_text("raw")
    _make_output("task-a", "preprocessed/counts-clean.csv")
    _make_output("task-a", "preprocessed/sources.json", '{"counts-clean.csv": "counts.csv"}')
    _make_output("task-a", "preprocessed/change-log.md", "# changes")

    _save(client, token, [
        {"task_id": "task-a", "path": "preprocessed/counts-clean.csv"},
        {"task_id": "task-a", "path": "preprocessed/change-log.md"},
    ])

    listed = _listed(client)
    assert listed["counts-clean-genai.csv"]["tags"] == [library.PREPROCESSED_TAG]
    assert listed["counts-clean-genai.csv"]["derived_from"] == "counts.csv"
    assert listed["change-log-genai.md"]["tags"] == []
    assert listed["change-log-genai.md"]["derived_from"] is None


def test_a_cleaned_copy_without_sources_is_still_tagged(client, token, signed_in):
    _make_output("task-no-sources", "preprocessed/counts-clean.csv")

    _save(client, token, [{"task_id": "task-no-sources", "path": "preprocessed/counts-clean.csv"}])

    entry = _listed(client)["counts-clean-genai.csv"]
    assert entry["tags"] == [library.PREPROCESSED_TAG]
    assert entry["derived_from"] is None


def test_renaming_the_original_keeps_the_cleaned_copy_pointing_at_it(client, token, signed_in):
    (Config.UPLOAD_PATH / "counts.csv").write_text("raw")
    _make_output("task-a", "preprocessed/counts-clean.csv")
    _make_output("task-a", "preprocessed/sources.json", '{"counts-clean.csv": "counts.csv"}')
    _save(client, token, [{"task_id": "task-a", "path": "preprocessed/counts-clean.csv"}])

    library.rename_file("counts.csv", "raw-counts.csv")

    assert _listed(client)["counts-clean-genai.csv"]["derived_from"] == "raw-counts.csv"


def test_saved_output_keeps_the_agent_that_wrote_it(client, token, signed_in):
    chat = chat_store.create_chat("Assay")
    _make_output("task-author", "assay/results.csv")
    files = [{"name": "results.csv", "path": "assay/results.csv", "size": 8, "task_id": "task-author", "agent": "assay"}]
    chat_store.add_message(chat["id"], "assistant", "done", files=files)
    response = _save(client, token, [{"task_id": "task-author", "path": "assay/results.csv"}], chat["id"])
    name = response.get_json()["saved"][0]["name"]
    assert _listed(client)[name]["author"] == "assay"


def test_uploaded_file_records_the_uploader(client, token, signed_in):
    data = {"files": (io.BytesIO(b"a,b\n"), "mine.csv")}
    client.post("/api/files", data=data, headers=token, content_type="multipart/form-data")
    assert _listed(client)["mine.csv"]["author"] == signed_in.email
