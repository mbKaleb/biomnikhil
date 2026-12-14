"""API layer: JSON REST for submitting tasks, SSE for watching them run."""
from __future__ import annotations

import io
import json
import logging
import os
import shutil
import time
import zipfile
from pathlib import Path

from flask import Blueprint, Response, abort, jsonify, request, send_file, send_from_directory
from werkzeug.utils import secure_filename

from .. import auth
from ..config import Config
from ..services import (
    biomni_runner, chat_store, citations, datalake, leads, library, maintenance, settings, spending,
    workflow,
)
from ..services.tasks import registry

bp = Blueprint("api", __name__)


def _sse(payload: dict) -> str:
    return f"data: {json.dumps(payload)}\n\n"


@bp.post("/client-error")
def client_error():
    """Uncaught errors from the page (app.js reports them), so problems in the
    desktop app window, which has no console, end up in the server log."""
    body = request.get_json(silent=True) or {}
    logging.getLogger("biomnikhil.page").warning(
        "page error at %s: %s", str(body.get("where", "?"))[:200], str(body.get("message", ""))[:2000],
    )
    return "", 204


@bp.get("/health")
def health():
    return jsonify(
        ok=True,
        model=biomni_runner.get_model() or "(default)",
        data_path=str(Config.DATA_PATH),
    )


@bp.post("/chat")
def chat():
    body = request.get_json(silent=True) or {}
    prompt = (body.get("prompt") or "").strip()
    if not prompt:
        return jsonify(error="prompt is required"), 400
    blocker = datalake.task_blocker()
    if blocker:
        return jsonify(error=blocker, needs_data_lake=True), 409

    # Optional list of previously uploaded filenames to attach to the task.
    attached = []
    attached_names = []
    for name in body.get("files") or []:
        safe = secure_filename(str(name))
        path = Config.UPLOAD_PATH / safe
        if safe and path.is_file():
            attached.append(str(path))
            attached_names.append(safe)
    display_prompt = prompt

    # Attach the run to a chat: use the given one, or start a new chat titled
    # from the prompt so history always has a home.
    chat_id = (body.get("chat_id") or "").strip() or None
    earlier_messages = []
    if chat_id:
        existing_chat = chat_store.get_chat(chat_id)
        if existing_chat is None:
            return jsonify(error="unknown chat"), 404
        earlier_messages = existing_chat["messages"]

    from ..providers import EFFORTS

    effort = (body.get("effort") or "").strip()
    if effort and effort not in EFFORTS:
        return jsonify(error=f"effort must be one of {', '.join(EFFORTS)}"), 400
    chat_model = None
    if "model" in body:
        chat_model = {"model": (body.get("model") or "").strip(), "effort": effort}

    if chat_id is None:
        title = display_prompt[:60] + ("…" if len(display_prompt) > 60 else "")
        chat_id = chat_store.create_chat(title)["id"]
    address = chat_store.add_message(chat_id, "user", display_prompt)
    # "Attached x" / "Detached y" in the chat, when the files differ from the last message's.
    attachment_change = chat_store.record_attachment_change(chat_id, attached_names)

    task_id = biomni_runner.submit(
        prompt, chat_id=chat_id, user=auth.current_user(), attached=attached,
        features=body.get("features"), earlier_messages=earlier_messages,
        chat_model=chat_model,
    )
    return jsonify(task_id=task_id, chat_id=chat_id, address=address, attachment_change=attachment_change), 202


@bp.get("/lab-context")
def get_lab_context():
    return jsonify(text=workflow.read_lab_context(), max_chars=workflow.MAX_LAB_CONTEXT_CHARS)


@bp.post("/lab-context/condense")
def condense_lab_context():
    """Returns a shorter version for the user to review. Saves nothing."""
    from ..providers import default_model

    body = request.get_json(silent=True) or {}
    source = body.get("text")
    if not isinstance(source, str) or not source.strip():
        return jsonify(error="There's no text to condense."), 400
    if len(source) > workflow.MAX_CONDENSE_SOURCE_CHARS:
        return jsonify(error=f"Condense takes up to {workflow.MAX_CONDENSE_SOURCE_CHARS:,} characters."), 400
    credentials = getattr(auth.current_user(), "credentials", None)
    if credentials is None:
        return jsonify(error="Sign in with your lab account to condense text."), 403
    model = biomni_runner.get_model() or default_model()
    try:
        return jsonify(workflow.condense_lab_context(source, model, credentials))
    except workflow.CondenseFailed as exc:
        return jsonify(error=str(exc)), 502
    except Exception as exc:  # noqa: BLE001 — shown in the editor; the draft is untouched
        logging.getLogger("biomnikhil.page").exception("condensing lab context failed")
        return jsonify(error=biomni_runner._friendly_error(exc)), 502


@bp.put("/lab-context")
def put_lab_context():
    body = request.get_json(silent=True) or {}
    text = body.get("text")
    if not isinstance(text, str):
        return jsonify(error="text is required"), 400
    if len(text) > workflow.MAX_LAB_CONTEXT_CHARS:
        return jsonify(error=f"Lab context is limited to {workflow.MAX_LAB_CONTEXT_CHARS:,} characters."), 400
    workflow.save_lab_context(text)
    return jsonify(ok=True)


def models_payload() -> dict:
    """Models the UI selector offers, plus the one currently in effect; the
    index page embeds it so the selects render with the page."""
    from ..providers import default_model, group_models, list_models, refresh_models

    user = auth.current_user()
    if user is not None:
        refresh_models(user.credentials)
    info = list_models()
    # What the next run will actually use — same fallback as resolve().
    current = biomni_runner.get_model() or default_model()
    # Always make the active model selectable, even if the list doesn't
    # include it (e.g. a model pinned with BIOMNI_MODEL).
    if current and current not in {m["id"] for m in info["models"]}:
        info["models"] = [{"id": current}, *info["models"]]
    # Family + version, for the UI's two selects.
    info["families"] = group_models(info["models"])
    return {"current": current, "effort": biomni_runner.get_effort(), **info}


@bp.get("/models")
def list_models_route():
    """Same payload as embedded in the page."""
    return jsonify(models_payload())


@bp.post("/model")
def set_model_route():
    body = request.get_json(silent=True) or {}
    model = (body.get("model") or "").strip()
    if not model:
        return jsonify(error="model is required"), 400
    current = biomni_runner.set_model(model)
    return jsonify(current=current)


@bp.post("/effort")
def set_effort_route():
    """Empty/absent effort means the model's default."""
    from ..providers import EFFORTS

    body = request.get_json(silent=True) or {}
    effort = (body.get("effort") or "").strip()
    if effort and effort not in EFFORTS:
        return jsonify(error=f"effort must be one of {', '.join(EFFORTS)}"), 400
    return jsonify(effort=biomni_runner.set_effort(effort))


@bp.get("/settings")
def get_settings():
    return jsonify(
        version=settings.version(),
        beta_updates=settings.beta_updates(),
        git_checkout=settings.is_git_checkout(),
        update_status=settings.update_status(),
    )


@bp.post("/settings")
def update_settings():
    body = request.get_json(silent=True) or {}
    beta_updates = body.get("beta_updates")
    if not isinstance(beta_updates, bool):
        return jsonify(error="beta_updates must be true or false"), 400
    settings.set_beta_updates(beta_updates)
    return jsonify(beta_updates=settings.beta_updates())


@bp.post("/maintenance/migrate-files")
def migrate_files():
    """Brings User Files from an older version up to date: chat folders and
    answer addresses (app/scripts/maintenance/migrate_file_addresses.py).
    Only touches the library's records, so the app stays open."""
    from ..scripts.maintenance import migrate_file_addresses

    folders = migrate_file_addresses.build_chat_folders()
    updated, missing = migrate_file_addresses.migrate()
    return jsonify(folders=folders, addresses=updated, missing=missing)


@bp.post("/maintenance/<action>")
def run_maintenance(action: str):
    """Closes the app and runs setup or cleanup. Fixed scripts with no input from
    the request, opened on this machine, so only someone at this machine can
    answer them."""
    if action not in maintenance.ACTIONS:
        abort(404)
    if request.remote_addr not in ("127.0.0.1", "::1"):
        return jsonify(error="This only works on the computer running biomnikhil."), 403
    blocker = maintenance.blocker()
    if blocker:
        return jsonify(error=blocker), 409
    try:
        maintenance.run(action)
    except maintenance.MaintenanceError as exc:
        return jsonify(error=str(exc)), 500
    return jsonify(ok=True), 202


@bp.get("/datalake")
def datalake_status():
    return jsonify(datalake.status())


@bp.get("/about")
def about_route():
    from ..services import about

    try:
        return jsonify(about.summary())
    except ImportError as exc:
        return jsonify(error=f"Biomni isn't installed yet ({exc})"), 503


@bp.post("/datalake/download")
def datalake_download():
    started = datalake.start_download()
    return jsonify(started=started, **datalake.status()), 202


def _check(label: str, status: str, detail: str = "") -> dict:
    """One row on the Integrity tab. status: pass | warn | fail | pending
    (actively in progress — spinner, fast polling) | info (a normal resting
    state that isn't a pass/fail, e.g. "builds on the first run")."""
    return {"label": label, "status": status, "detail": detail}


def _fmt_bytes(n: int) -> str:
    for unit in ("B", "KB", "MB", "GB", "TB"):
        if n < 1024 or unit == "TB":
            return f"{n:.1f} {unit}" if unit != "B" else f"{n} B"
        n /= 1024
    return f"{n} B"


def _datalake_card() -> dict:
    st = datalake.status()
    state = st["state"]
    # expected_bytes is only a rough estimate for the progress bar, so it's
    # shown while downloading but not once the manifest says it's complete.
    size = f"{_fmt_bytes(st['bytes'])} of ~{_fmt_bytes(st['expected_bytes'])}, {st['files']:,} files"
    try:
        from biomni.env_desc import data_lake_dict

        manifest = f"all {len(data_lake_dict)} manifest files present"
    except Exception:  # noqa: BLE001 — biomni not importable
        manifest = "complete"
    done = f"{manifest} — {_fmt_bytes(st['bytes'])}, {st['files']:,} files"
    download = {
        "ready": _check("Downloaded", "pass", done),
        "invalid": _check("Downloaded", "pass", done),
        "downloading": _check("Downloaded", "pending", f"downloading — {st['percent']}% ({size})"),
        "partial": _check("Downloaded", "warn", f"partial — {size}"),
        "missing": _check("Downloaded", "fail", "not downloaded yet"),
        "error": _check("Downloaded", "fail", st["error"] or "download failed"),
    }[state]
    if state in ("ready", "invalid"):
        if not st["validated"]:
            verify = _check("Files verified", "pending", "checking parquet footers, json/pkl parse, empty files…")
        elif st["valid"]:
            verify = _check("Files verified", "pass", "every file opened cleanly")
        else:
            n = len(st["invalid_files"])
            verify = _check("Files verified", "fail", f"{n} file(s) failed — Repair re-downloads them")
    else:
        verify = _check("Files verified", "pending", "runs once the download is complete")
    checks = [download, verify]
    can_merge = False
    for duplicate in st["duplicates"]:
        if duplicate["kept"]:
            kept_note = " (may be shared, so files are copied and it's never emptied)"
        else:
            kept_note = ""
            can_merge = state != "downloading"
        checks.append(_check(
            "Duplicate", "warn",
            f"{duplicate['path']} — {_fmt_bytes(duplicate['bytes'])}, {duplicate['files']:,} files{kept_note}",
        ))
    for problem in st["merge_problems"]:
        checks.append(_check("Not merged", "warn", f"{problem['path']} — {problem['reason']}"))
    return {
        "checks": checks,
        "can_merge": can_merge,
        "state": state,
        "path": st["path"],
        "invalid_files": st["invalid_files"][:50],
        "validation_error": st["validation_error"],
        "can_download": state in ("missing", "partial", "error", "invalid"),
    }


def _agent_card() -> dict:
    from ..providers import default_model, list_models

    model = biomni_runner.get_model() or default_model()
    user = auth.current_user()
    listed = list_models()
    checks = [
        _check("Credentials", "pass", f"Cognito credentials for {user.email}")
        if user else _check("Credentials", "fail", "not signed in to Cognito"),
        _check("Model", "pass", f"{model} on Bedrock")
        if model in {m["id"] for m in listed["models"]} else
        _check("Model", "warn", f"{model} isn't in Bedrock's model list — runs may fail"),
        _check("Model list", "pass", f"{len(listed['models'])} Claude models listed by Bedrock")
        if listed["live"] else
        _check("Model list", "warn", "built-in list — Bedrock's model list couldn't be read"
               + (f" ({listed['error']})" if listed["error"] else " yet")),
    ]

    agent = biomni_runner.agent_status()
    if agent["built"]:
        checks.append(_check("Agent", "pass", "loaded"))
        hidden = biomni_runner.hidden_tools
        if hidden:
            reasons = sorted({why.split(" (")[0] for why in hidden.values()})
            checks.append(_check("biomni tools", "info",
                                 f"{len(hidden)} hidden because they can't run here: " + "; ".join(reasons)))
        usage = biomni_runner.last_run_usage
        if usage:
            used = len(usage["tools"]) + len(usage["data_lake"])
            checks.append(_check("Last run", "pass" if used else "warn",
                                 biomni_runner._usage_line(usage)
                                 + ("" if used else " — no biomni tools or data used")))
    elif agent["building"]:
        checks.append(_check("Agent", "pending", "building — loading tools and the data lake index…"))
    else:
        checks.append(_check("Agent", "info", "not loaded yet — builds on the first run"))

    active = registry.active()
    running = [t for t in active if t["status"] == "running"]
    queued = [t for t in active if t["status"] == "queued"]
    detail = ("idle" if not active else
              f"{len(running)} running, {len(queued)} queued (runs execute one at a time)")
    checks.append(_check("Runs", "pass", detail))
    return {"checks": checks, "model": model, "active": active}


def _harness_card() -> dict:
    from ..services import hints

    items = hints.harness_inventory()
    broken = [i for i in items if i["error"]]
    recipes = sum(1 for i in items if i["kind"] == "recipes")
    probes = sum(1 for i in items if i["kind"] == "capabilities")
    checks = [
        _check("Saved knowledge", "pass",
               f"{recipes} verified recipe(s), {probes} capability probe(s)" if items
               else "nothing saved yet — recipes are saved after a run produces real output"),
        _check("Files parse", "fail" if broken else "pass",
               f"{len(broken)} broken: " + ", ".join(i["name"] for i in broken) if broken
               else "every recipe is valid Python, every probe valid JSON"),
    ]
    return {"checks": checks, "items": items, "path": str(Config.HARNESS_PATH)}


@bp.get("/spending")
def spending_route():
    """AWS spending for the Spending tab; see services/spending.py."""
    user = auth.current_user()
    try:
        data = spending.get_spending(user.credentials, refresh=request.args.get("refresh") == "1")
    except spending.SpendingUnavailable as exc:
        status = 403 if exc.code == "permission" else 502
        return jsonify(code=exc.code, error=str(exc)), status
    return jsonify(data)


@bp.get("/spending/stages")
def spending_stages():
    """Token use and estimated cost of one chat's runs, split by stage (main,
    preprocess, assay, review, revision) and by run, for the chat's Spending
    tab. Saved per run, so it survives restarts and other users' runs."""
    chat_id = request.args.get("chat", "")
    runs = chat_store.chat_run_usage(chat_id) if chat_id else []
    stages = biomni_runner.chat_stage_breakdown(runs)
    return jsonify(stages=stages, runs=biomni_runner.run_breakdown(runs))


@bp.get("/spending/users")
def spending_users():
    """Every saved run's relative cost, by the user who ran it, so the
    account-wide figures can be told apart from this app's own use."""
    return jsonify(users=biomni_runner.user_breakdown(chat_store.all_run_usage()))


@bp.get("/integrity")
def integrity():
    """Pass/fail health of the data lake, the agent, and its harness (saved
    recipes + capability probes) — the Integrity tab. Never blocks on the
    network or on a running build/run."""
    return jsonify(datalake=_datalake_card(), agent=_agent_card(), harness=_harness_card())


@bp.get("/harness/<kind>/<name>")
def harness_file(kind: str, name: str):
    from ..services import hints

    text = hints.read_harness_file(kind, name)
    if text is None:
        abort(404)
    return Response(text, mimetype="text/plain")


@bp.get("/chats")
def list_chats():
    return jsonify(chats=chat_store.list_chats())


@bp.post("/chats")
def create_chat():
    body = request.get_json(silent=True) or {}
    title = (body.get("title") or "New chat").strip() or "New chat"
    return jsonify(chat=chat_store.create_chat(title)), 201


@bp.get("/address/<address>")
def find_address(address: str):
    """The chat and message an address like 14.7.12 points at."""
    found = chat_store.find_address(address)
    if found is None:
        return jsonify(error="nothing at that address"), 404
    return jsonify(found)


@bp.get("/chats/<chat_id>")
def get_chat(chat_id: str):
    chat = chat_store.get_chat(chat_id)
    if chat is None:
        return jsonify(error="unknown chat"), 404
    return jsonify(chat)


@bp.get("/chats/<chat_id>/citations")
def get_chat_citations(chat_id: str):
    chat = chat_store.get_chat(chat_id)
    if chat is None:
        return jsonify(error="unknown chat"), 404
    return jsonify(citations=citations.collect(chat["messages"]))


@bp.post("/citations/titles")
def get_citation_titles():
    ids = (request.get_json(silent=True) or {}).get("ids") or []
    if not isinstance(ids, list):
        return jsonify(error="ids must be a list"), 400
    clean_ids = []
    for citation_id in ids:
        if isinstance(citation_id, str):
            clean_ids.append(citation_id)
    return jsonify(titles=citations.titles(clean_ids))


@bp.patch("/chats/<chat_id>")
def rename_chat(chat_id: str):
    body = request.get_json(silent=True) or {}
    if "pinned" in body:
        if not chat_store.set_chat_pinned(chat_id, bool(body["pinned"])):
            return jsonify(error="unknown chat"), 404
        if "title" not in body:
            return jsonify(ok=True)
    title = (body.get("title") or "").strip()
    if not title:
        return jsonify(error="title is required"), 400
    if not chat_store.rename_chat(chat_id, title):
        return jsonify(error="unknown chat"), 404
    return jsonify(ok=True)


@bp.get("/chats/<chat_id>/active")
def chat_active_task(chat_id: str):
    return jsonify(task_id=registry.active_for_chat(chat_id))


@bp.delete("/chats/<chat_id>")
def delete_chat(chat_id: str):
    if not chat_store.delete_chat(chat_id):
        return jsonify(error="unknown chat"), 404
    return jsonify(ok=True)


@bp.post("/chats/<chat_id>/rewind")
def rewind_chat(chat_id: str):
    """Destructively delete a user message and everything after it, so the
    caller can resubmit that prompt as a fresh run. Refuses while a task is
    still active for this chat — rewinding out from under a live run would
    orphan it (it'd keep writing trace/result messages nothing points at)."""
    body = request.get_json(silent=True) or {}
    try:
        message_id = int(body.get("message_id"))
    except (TypeError, ValueError):
        return jsonify(error="message_id is required"), 400

    if chat_store.get_chat(chat_id) is None:
        return jsonify(error="unknown chat"), 404
    if registry.active_for_chat(chat_id):
        return jsonify(error="a task is still running in this chat — stop it first"), 409

    deleted = chat_store.rewind_chat(chat_id, message_id)
    if deleted == 0:
        return jsonify(error="unknown message"), 404
    return jsonify(ok=True, deleted=deleted)


@bp.post("/chats/<chat_id>/fork")
def fork_chat(chat_id: str):
    """Copy a chat so it can continue with different workflow settings.
    Refuses while a task is active, since the copy would stop mid-run."""
    if registry.active_for_chat(chat_id):
        return jsonify(error="a task is still running in this chat — stop it first"), 409
    fork = chat_store.fork_chat(chat_id)
    if fork is None:
        return jsonify(error="unknown chat"), 404
    return jsonify(chat=fork), 201


@bp.post("/chats/<chat_id>/distill")
def distill_chat(chat_id: str):
    """A summary of the chat to start a new one from. Saves nothing."""
    from ..providers import default_model

    chat = chat_store.get_chat(chat_id)
    if chat is None:
        return jsonify(error="unknown chat"), 404
    credentials = getattr(auth.current_user(), "credentials", None)
    if credentials is None:
        return jsonify(error="Sign in with your lab account to distil a chat."), 403
    model = biomni_runner.get_model() or default_model()
    try:
        return jsonify(workflow.distill_chat(chat["messages"], model, credentials))
    except workflow.CondenseFailed as exc:
        return jsonify(error=str(exc)), 502
    except Exception as exc:  # noqa: BLE001 — shown in the chat; nothing is changed
        logging.getLogger("biomnikhil.page").exception("distilling chat failed")
        return jsonify(error=biomni_runner._friendly_error(exc)), 502


@bp.post("/chats/<chat_id>/lab-notes")
def scan_chat_for_lab_notes(chat_id: str):
    """Lab context found in the chat, to append to the notes. Saves nothing."""
    from ..providers import default_model

    chat = chat_store.get_chat(chat_id)
    if chat is None:
        return jsonify(error="unknown chat"), 404
    credentials = getattr(auth.current_user(), "credentials", None)
    if credentials is None:
        return jsonify(error="Sign in with your lab account to scan a chat."), 403
    body = request.get_json(silent=True) or {}
    existing = body.get("existing")
    if not isinstance(existing, str):
        existing = ""
    model = biomni_runner.get_model() or default_model()
    try:
        return jsonify(workflow.lab_notes_from_chat(chat["messages"], existing, model, credentials))
    except workflow.CondenseFailed as exc:
        return jsonify(error=str(exc)), 502
    except Exception as exc:  # noqa: BLE001 — shown in the editor; the draft is untouched
        logging.getLogger("biomnikhil.page").exception("scanning chat for lab notes failed")
        return jsonify(error=biomni_runner._friendly_error(exc)), 502


@bp.get("/files")
def list_files():
    return jsonify(files=library.list_files(), folders=library.made_folders())


@bp.post("/files")
def upload_files():
    uploads = request.files.getlist("files")
    if not uploads:
        return jsonify(error="no files provided"), 400
    chat_id = request.form.get("chat_id") or None
    folder = request.form.get("folder") or None
    try:
        library.clean_folder(folder)
    except library.LibraryError as exc:
        return jsonify(error=str(exc)), 400
    Config.UPLOAD_PATH.mkdir(parents=True, exist_ok=True)
    user = auth.current_user()
    author = user.email if user else None
    saved = []
    for f in uploads:
        name = secure_filename(f.filename or "")
        if not name:
            continue
        f.save(Config.UPLOAD_PATH / name)
        library.record_upload(name, chat_id, folder, author=author)
        saved.append(name)
    if not saved:
        return jsonify(error="no valid filenames"), 400
    return jsonify(saved=saved), 201


@bp.delete("/files/<name>")
def delete_file(name: str):
    safe = secure_filename(name)
    path = Config.UPLOAD_PATH / safe
    if not safe or not path.is_file():
        return jsonify(error="unknown file"), 404
    path.unlink()
    library.forget(safe)
    return jsonify(ok=True)


@bp.get("/files/<name>")
def get_library_file(name: str):
    """Serve a User Files file, inline to view or with ?dl=1 to download.
    Uploads are no more trusted than agent output, so the same headers as
    /tasks/<id>/outputs apply."""
    safe = secure_filename(name)
    if not safe or not (Config.UPLOAD_PATH / safe).is_file():
        abort(404)
    as_attachment = request.args.get("dl") == "1"
    response = send_from_directory(Config.UPLOAD_PATH, safe, as_attachment=as_attachment)
    if safe.lower().rsplit(".", 1)[-1] in _SCRIPTABLE_EXTS:
        response.headers["Content-Security-Policy"] = "sandbox allow-scripts"
    response.headers["X-Content-Type-Options"] = "nosniff"
    return response


@bp.post("/files/<name>/rename")
def rename_library_file(name: str):
    body = request.get_json(silent=True) or {}
    try:
        new_name = library.rename_file(name, body.get("name"))
    except library.LibraryError as exc:
        return jsonify(error=str(exc)), 409 if "already exists" in str(exc) else 400
    if new_name is None:
        return jsonify(error="unknown file"), 404
    return jsonify(name=new_name)


def _names_from_body(body) -> list:
    names = body.get("names")
    if not isinstance(names, list) or not names:
        raise library.LibraryError("names must be a non-empty list")
    return names


@bp.post("/files/delete")
def delete_library_files():
    body = request.get_json(silent=True) or {}
    try:
        deleted = library.delete_files(_names_from_body(body))
    except library.LibraryError as exc:
        return jsonify(error=str(exc)), 400
    return jsonify(deleted=deleted)


@bp.post("/files/move")
def move_library_files():
    """Move several files to one folder; a null folder puts each back under its chat."""
    body = request.get_json(silent=True) or {}
    try:
        moved = library.move_files(_names_from_body(body), body.get("folder"))
    except library.LibraryError as exc:
        return jsonify(error=str(exc)), 400
    return jsonify(moved=moved)


@bp.post("/files/tags")
def change_library_tags():
    """Add and remove tags on several files: {names, add: [...], remove: [...]}."""
    body = request.get_json(silent=True) or {}
    try:
        changed = library.change_tags(_names_from_body(body), body.get("add"), body.get("remove"))
    except library.LibraryError as exc:
        return jsonify(error=str(exc)), 400
    return jsonify(changed=changed)


@bp.post("/files/zip")
def zip_library_files():
    body = request.get_json(silent=True) or {}
    try:
        paths = library.existing_paths(_names_from_body(body))
    except library.LibraryError as exc:
        return jsonify(error=str(exc)), 400
    if not paths:
        return jsonify(error="none of the requested files exist"), 404
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED) as zf:
        for path in paths:
            zf.write(path, arcname=path.name)
    buf.seek(0)
    return send_file(buf, mimetype="application/zip", as_attachment=True, download_name="user-files.zip")


@bp.post("/folders")
def create_library_folder():
    body = request.get_json(silent=True) or {}
    try:
        folder = library.create_folder(body.get("name"))
    except library.LibraryError as exc:
        return jsonify(error=str(exc)), 400
    return jsonify(name=folder), 201


@bp.post("/folders/rename")
def rename_library_folder():
    body = request.get_json(silent=True) or {}
    try:
        folder = library.rename_folder(body.get("name"), body.get("new_name"))
    except library.LibraryError as exc:
        return jsonify(error=str(exc)), 400
    return jsonify(name=folder)


@bp.post("/folders/delete")
def delete_library_folder():
    """Remove a folder; its files are kept and go to Unsorted."""
    body = request.get_json(silent=True) or {}
    try:
        moved = library.delete_folder(body.get("name"))
    except library.LibraryError as exc:
        return jsonify(error=str(exc)), 400
    return jsonify(moved=moved)


@bp.put("/files/<name>/tags")
def set_file_tags(name: str):
    safe = secure_filename(name)
    body = request.get_json(silent=True) or {}
    try:
        tags = library.set_tags(safe, body.get("tags"))
    except library.LibraryError as exc:
        return jsonify(error=str(exc)), 400
    if tags is None:
        return jsonify(error="unknown file"), 404
    return jsonify(tags=tags)


@bp.put("/files/<name>/folder")
def set_file_folder(name: str):
    """Move a file to a named folder; a null or empty folder puts it back
    under the chat it came from."""
    safe = secure_filename(name)
    body = request.get_json(silent=True) or {}
    try:
        found = library.set_folder(safe, body.get("folder"))
    except library.LibraryError as exc:
        return jsonify(error=str(exc)), 400
    if not found:
        return jsonify(error="unknown file"), 404
    return jsonify(ok=True)


def _output_file(task_id, relpath) -> Path | None:
    """A file a run wrote, or None if it isn't there. The resolve-and-check
    keeps a path with ../ inside the run's own folder."""
    task_id = secure_filename(str(task_id or ""))
    relpath = str(relpath or "")
    if not task_id or not relpath:
        return None
    task_dir = Config.OUTPUT_PATH / task_id
    candidate = (task_dir / relpath).resolve()
    try:
        candidate.relative_to(task_dir.resolve())
    except ValueError:
        return None
    if not candidate.is_file():
        return None
    return candidate


@bp.post("/files/from-outputs")
def save_outputs_to_library():
    """Copy files a run produced into User Files. Takes {task_id, path} pairs,
    like /outputs/zip, and the chat they came from."""
    body = request.get_json(silent=True) or {}
    entries = body.get("files") or []
    chat_id = body.get("chat_id")
    if not isinstance(chat_id, str):
        chat_id = None
    if not entries:
        return jsonify(error="no files given"), 400

    saved = []
    for entry in entries:
        task_id = secure_filename(str(entry.get("task_id") or ""))
        relpath = str(entry.get("path") or "")
        source = _output_file(task_id, relpath)
        if source is None:
            continue
        address = chat_store.output_address(chat_id, task_id)
        preprocessed = workflow.is_cleaned_copy(relpath)
        derived_from = None
        if preprocessed:
            preprocess_folder = Config.OUTPUT_PATH / task_id / workflow.PREPROCESS_FOLDER
            derived_from = workflow.cleaned_copy_original(preprocess_folder, relpath)
        name, is_new = library.save_output(
            source, chat_id, task_id, relpath, address,
            preprocessed=preprocessed, derived_from=derived_from,
            author=chat_store.output_agent(task_id, relpath),
        )
        saved.append({"task_id": task_id, "path": relpath, "name": name, "new": is_new})
    if not saved:
        return jsonify(error="none of the requested files exist"), 404
    return jsonify(saved=saved), 201


@bp.get("/tasks/<task_id>")
def get_task(task_id: str):
    snap = registry.get(task_id)
    if snap is None:
        return jsonify(error="unknown task"), 404
    return jsonify(snap)


@bp.post("/tasks/<task_id>/cancel")
def cancel_task(task_id: str):
    if not registry.request_cancel(task_id):
        return jsonify(error="unknown or finished task"), 404
    return jsonify(ok=True), 202


@bp.post("/tasks/<task_id>/answer")
def answer_task(task_id: str):
    """The user's reply to the question a run is waiting on (ask_user)."""
    body = request.get_json(silent=True) or {}
    text = body.get("text")
    if not isinstance(text, str) or not text.strip():
        return jsonify(error="empty answer"), 400
    if not biomni_runner.answer_question(task_id, text.strip()):
        return jsonify(error="this run isn't waiting for an answer"), 409
    return jsonify(ok=True)


_SCRIPTABLE_EXTS = {"html", "htm", "xhtml", "svg", "svgz", "xml", "xsl", "js", "mjs"}


@bp.get("/tasks/<task_id>/outputs/<path:relpath>")
def get_output_file(task_id: str, relpath: str):
    """Serve a file a run wrote to its output folder. Reads straight from
    disk (not the in-memory task registry) so files a run produced are
    still reachable after a server restart, as long as chat history —
    which is what actually points the UI at them — survives in SQLite.

    ?dl=1 forces a download; otherwise the browser renders it inline when
    it can (images, PDFs, text/CSV), which is what "view" wants.
    """
    task_id = secure_filename(task_id)
    task_dir = Config.OUTPUT_PATH / task_id
    if not task_dir.is_dir():
        abort(404)
    # send_from_directory safe-joins relpath against task_dir, rejecting
    # any ../ escape attempt — this is the actual traversal guard.
    as_attachment = request.args.get("dl") == "1"
    try:
        download_name = None
        if as_attachment:
            address = chat_store.output_address(None, task_id)
            download_name = library.output_name(Path(relpath).name, address)
        response = send_from_directory(task_dir, relpath, as_attachment=as_attachment,
                                       download_name=download_name)
    except FileNotFoundError:
        abort(404)
    # Agent-written files are untrusted: an .html/.svg served inline on this
    # origin could script /api/* as the app. CSP sandbox gives such a
    # document an opaque origin (scripts still run, for interactive plots,
    # but can't act as the app). Only for scriptable types — Chrome refuses
    # to render PDFs under a sandbox CSP. nosniff stops any other file being
    # sniffed into HTML.
    if relpath.lower().rsplit(".", 1)[-1] in _SCRIPTABLE_EXTS:
        response.headers["Content-Security-Policy"] = "sandbox allow-scripts"
    response.headers["X-Content-Type-Options"] = "nosniff"
    return response


@bp.post("/outputs/zip")
def zip_output_files():
    """Bundle a caller-chosen set of output files into one zip. Takes
    {task_id, path} pairs rather than a chat id — the "outputs" tray
    aggregates files across every run in a chat, potentially several
    different task_ids, and the browser already has that list in memory
    (built from chat.messages), so there's no need to re-derive it here.
    """
    body = request.get_json(silent=True) or {}
    entries = body.get("files") or []
    if not entries:
        return jsonify(error="no files given"), 400

    buf = io.BytesIO()
    added = 0
    with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED) as zf:
        seen = set()
        for entry in entries:
            task_id = secure_filename(str(entry.get("task_id") or ""))
            rel = str(entry.get("path") or "")
            if not task_id or not rel:
                continue
            task_dir = Config.OUTPUT_PATH / task_id
            # Resolve-and-check is the same traversal guard send_from_directory
            # uses internally, done by hand since we're reading raw bytes here.
            candidate = (task_dir / rel).resolve()
            try:
                candidate.relative_to(task_dir.resolve())
            except ValueError:
                continue  # rel escaped its task dir — skip, don't error the whole batch
            if not candidate.is_file():
                continue
            # Each run's files keep their names (they may refer to each other),
            # in a folder named for the answer's address, or the run's id.
            address = chat_store.output_address(None, task_id)
            folder = address if library.is_address(address) else task_id
            arcname = f"{folder}/{candidate.relative_to(task_dir.resolve()).as_posix()}"
            if arcname in seen:
                continue
            seen.add(arcname)
            zf.write(candidate, arcname=arcname)
            added += 1

    if added == 0:
        return jsonify(error="none of the requested files exist"), 404

    buf.seek(0)
    return send_file(
        buf,
        mimetype="application/zip",
        as_attachment=True,
        download_name="outputs.zip",
    )


@bp.post("/outputs/save")
def save_output_files():
    """Copy a caller-chosen set of output files into one new folder in the
    user's Downloads. The server only listens on localhost, so its home
    folder is the user's. Same {task_id, path} pairs as /outputs/zip. The
    folder is flat, so same-named files from different runs get a numbered
    suffix instead of overwriting each other.
    """
    body = request.get_json(silent=True) or {}
    entries = body.get("files") or []
    if not entries:
        return jsonify(error="no files given"), 400

    names = {}  # source file -> its name in the folder
    for entry in entries:
        task_id = secure_filename(str(entry.get("task_id") or ""))
        rel = str(entry.get("path") or "")
        if not task_id or not rel:
            continue
        task_dir = Config.OUTPUT_PATH / task_id
        candidate = (task_dir / rel).resolve()
        try:
            candidate.relative_to(task_dir.resolve())
        except ValueError:
            continue  # rel escaped its task dir — skip, don't error the whole batch
        if candidate.is_file() and candidate not in names:
            names[candidate] = library.output_name(candidate.name, chat_store.output_address(None, task_id))
    if not names:
        return jsonify(error="none of the requested files exist"), 404

    downloads = Path.home() / "Downloads"
    base_name = f"biomnikhil-outputs-{time.strftime('%Y-%m-%d-%H%M%S')}"
    folder = downloads / base_name
    attempt = 1
    while True:
        try:
            folder.mkdir(parents=True)
            break
        except FileExistsError:
            attempt += 1
            folder = downloads / f"{base_name}-{attempt}"

    for source, name in names.items():
        target = folder / name
        copy_number = 1
        while target.exists():
            copy_number += 1
            target = folder / f"{Path(name).stem} ({copy_number}){Path(name).suffix}"
        shutil.copy2(source, target)

    return jsonify(folder=str(folder), count=len(names))


@bp.get("/tasks/<task_id>/stream")
def stream_task(task_id: str):
    """Server-sent events: pushes new steps as they appear, then the final
    status. Polls the registry — simple and works fine under waitress."""

    def generate():
        seen = 0
        max_steps_sent = False
        while True:
            snap = registry.get(task_id)
            if snap is None:
                yield _sse({"error": "unknown task"})
                return
            if snap["max_steps"] is not None and not max_steps_sent:
                yield _sse({"max_steps": snap["max_steps"]})
                max_steps_sent = True
            steps = snap["steps"]
            for step in steps[seen:]:
                yield _sse({"step": step})
            seen = len(steps)
            if snap["status"] in ("done", "error"):
                yield _sse(
                    {
                        "status": snap["status"],
                        "result": snap.get("result"),
                        "error": snap.get("error"),
                        "files": snap.get("files") or [],
                        "cancelled": snap.get("cancelled"),
                        "address": snap.get("address"),
                        "flag": snap.get("flag"),
                        "stages": snap.get("stages") or [],
                    }
                )
                return
            time.sleep(0.5)

    return Response(
        generate(),
        mimetype="text/event-stream",
        headers={"Cache-Control": "no-cache"},
    )


@bp.get("/leads")
def list_leads_route():
    """Every lead on the Leads board; see services/leads.py."""
    return jsonify(leads=leads.add_chat_titles(leads.list_leads()))


@bp.get("/leads/export.<kind>")
def export_leads_route(kind: str):
    """The board as a Markdown, CSV or PDF download, without archived leads."""
    board = leads.on_board(leads.list_leads())
    if kind == "md":
        body, mimetype = leads.export_markdown(board), "text/markdown"
    elif kind == "csv":
        body, mimetype = leads.export_csv(board), "text/csv"
    elif kind == "pdf":
        from ..services import leads_pdf

        body, mimetype = leads_pdf.export_pdf(leads.add_chat_titles(board)), "application/pdf"
    else:
        return jsonify(error="export as md, csv or pdf"), 404
    return Response(
        body,
        mimetype=mimetype,
        headers={"Content-Disposition": f'attachment; filename="findings.{kind}"'},
    )


@bp.post("/leads")
def create_lead_route():
    body = request.get_json(silent=True) or {}
    try:
        lead, created = leads.create_lead(
            title=body.get("title"),
            evidence=body.get("evidence"),
            chat_id=body.get("chat_id"),
            notes=body.get("notes"),
            next_experiment=body.get("next_experiment"),
            address=body.get("address"),
        )
    except leads.LeadError as exc:
        return jsonify(error=str(exc)), 400
    return jsonify(lead=lead), 201 if created else 200


@bp.get("/leads/flagged")
def flagged_answers_route():
    """Answers the automatic check flagged promising or interesting and not yet
    dealt with; see leads.check_answer and leads.open_flagged_answers."""
    return jsonify(answers=leads.open_flagged_answers())


@bp.post("/leads/flagged/dismiss")
def dismiss_flagged_route():
    body = request.get_json(silent=True) or {}
    try:
        leads.dismiss_answer(body.get("address"))
    except leads.LeadError as exc:
        return jsonify(error=str(exc)), 400
    return "", 204


@bp.post("/leads/suggest")
def suggest_leads_route():
    """Findings picked out of an answer, for the user to choose from. Saves nothing."""
    from ..providers import default_model

    body = request.get_json(silent=True) or {}
    answer = body.get("answer")
    if not isinstance(answer, str) or not answer.strip():
        return jsonify(error="There's no answer to read."), 400
    if len(answer) > leads.MAX_EVIDENCE_CHARS:
        return jsonify(error=f"Suggestions take answers up to {leads.MAX_EVIDENCE_CHARS:,} characters."), 400
    credentials = getattr(auth.current_user(), "credentials", None)
    if credentials is None:
        return jsonify(error="Sign in with your lab account to suggest findings."), 403
    model = biomni_runner.get_model() or default_model()
    try:
        return jsonify(suggestions=leads.suggest_findings(answer, model, credentials))
    except workflow.CondenseFailed as exc:
        return jsonify(error=str(exc)), 502
    except Exception as exc:  # noqa: BLE001 — shown under the answer; nothing is saved
        logging.getLogger("biomnikhil.page").exception("suggesting findings failed")
        return jsonify(error=biomni_runner._friendly_error(exc)), 502


@bp.patch("/leads/<lead_id>")
def update_lead_route(lead_id: str):
    body = request.get_json(silent=True) or {}
    try:
        lead = leads.update_lead(lead_id, body)
    except leads.LeadError as exc:
        return jsonify(error=str(exc)), 400
    if lead is None:
        return jsonify(error="unknown finding"), 404
    return jsonify(lead=lead)


@bp.delete("/leads/<lead_id>")
def delete_lead_route(lead_id: str):
    if not leads.delete_lead(lead_id):
        return jsonify(error="unknown finding"), 404
    return "", 204
