"""The Leads board: how a lead reads what was checked off an answer, and the API."""
import pytest

from app.config import Config
from app.services import biomni_runner, chat_store, leads, workflow
from app.services.tasks import registry


class ScriptedAgent:
    """Answers each prompt with the next reply; an Exception is raised instead."""

    llm = None
    module2api = {}

    def __init__(self, replies):
        self.replies = list(replies)

    def go_stream(self, prompt):
        reply = self.replies.pop(0)
        if isinstance(reply, Exception):
            raise reply
        yield {"output": f"<solution>{reply}</solution>"}


def _run_task(monkeypatch, tmp_path, features, main, review=(), assay=(), user=None):
    """A real run, start to end, in a new chat; returns the task's snapshot."""
    agents = {
        "main": ScriptedAgent(main),
        "review": ScriptedAgent(review),
        "assay": ScriptedAgent(assay),
    }
    monkeypatch.setattr(biomni_runner, "_get_agent", lambda: agents["main"])
    monkeypatch.setattr(biomni_runner, "_get_stage_agent", lambda role, model: agents[role])
    monkeypatch.setattr(biomni_runner, "_reset_run_namespace", lambda: None)
    chat_id = chat_store.create_chat("test")["id"]
    task = registry.create("a prompt", chat_id=chat_id)
    output_dir = Config.OUTPUT_PATH / task.id
    output_dir.mkdir(parents=True)
    input_files = [tmp_path / "data.csv"]
    biomni_runner._run(task.id, "a prompt", chat_id, "a prompt", output_dir, user, features, input_files, "")
    return registry.get(task.id)


def _answer_from_run(monkeypatch, tmp_path, features, main, review=(), assay=()):
    """The final answer of a real run and its agents' stages, so these tests read exactly what the
    runner writes rather than a copy of it."""
    snap = _run_task(monkeypatch, tmp_path, features, main, review, assay)
    return snap["result"], snap["stages"]


@pytest.fixture(autouse=True)
def empty_board():
    for lead in leads.list_leads():
        leads.delete_lead(lead["id"])


@pytest.mark.parametrize("reply, expected", [
    ("VERDICT: HOLDS\nchecked it", "holds"),
    ("VERDICT: HOLDS WITH CAVEATS\nmostly", "caveats"),
    ("it looked fine to me", "unclear"),
    (RuntimeError("the reviewer crashed"), "unreviewed"),
])
def test_review_state_reads_what_the_runner_wrote(monkeypatch, tmp_path, reply, expected):
    answer, stages = _answer_from_run(monkeypatch, tmp_path, {"review": True}, ["found TP53"], review=[reply])
    assert leads.review_state(answer, stages) == expected


def test_a_revised_answer_is_marked_revised(monkeypatch, tmp_path):
    answer, stages = _answer_from_run(
        monkeypatch, tmp_path, {"review": True}, ["first try", "second try"],
        review=["VERDICT: DOES NOT HOLD\nthe test was wrong"],
    )
    assert leads.review_state(answer, stages) == "revised"


def test_an_answer_that_failed_review_and_could_not_be_revised(monkeypatch, tmp_path):
    answer, stages = _answer_from_run(
        monkeypatch, tmp_path, {"review": True}, ["first try", RuntimeError("no more")],
        review=["VERDICT: DOES NOT HOLD\nthe test was wrong"],
    )
    assert leads.review_state(answer, stages) == "does_not_hold"


def test_an_answer_with_no_review_has_none():
    assert leads.review_state("TP53 is up 3x in treated samples.") == "none"


@pytest.mark.parametrize("reply, expected", [
    ("ASSAY: RAN\nfound 3x and up", "ran"),
    ("ASSAY: NOT APPLICABLE\nno group comparison", "not_applicable"),
    ("ASSAY: COULDN'T REPRODUCE\nhits differ", "couldnt_reproduce"),
    ("some text with no status", "unclear"),
    (RuntimeError("the assay crashed"), "untested"),
])
def test_assay_state_reads_what_the_runner_wrote(monkeypatch, tmp_path, reply, expected):
    answer, stages = _answer_from_run(monkeypatch, tmp_path, {"assay": True}, ["found TP53"], assay=[reply])
    assert leads.assay_state(answer, stages) == expected


def test_an_answer_with_no_assay_has_none():
    assert leads.assay_state("TP53 is up 3x in treated samples.") == "none"


@pytest.mark.parametrize("text, expected", [
    ("# TP53 is up in treated samples\n\nDetails follow.", "TP53 is up in treated samples"),
    ("\n\n**Key finding:** the knockout rescues growth\nmore", "Key finding: the knockout rescues growth"),
    ("- a bulleted first line", "a bulleted first line"),
    ("", ""),
    ("   \n  \n", ""),
    ("| Gene | Fold |\n|---|---|\n| PDK1 | 37 |\n\nPDK1 goes up about **37×**.", "PDK1 goes up about 37×."),
    ("```python\nimport numpy\n```\nThe slope gives the efficiency.", "The slope gives the efficiency."),
])
def test_title_comes_from_the_first_line(text, expected):
    assert leads.title_from(text) == expected


def test_a_long_first_line_is_cut_at_a_word():
    title = leads.title_from("word " * 60)
    assert title.endswith("…")
    assert len(title) <= leads.DERIVED_TITLE_CHARS + 1
    assert "wor…" not in title


def _post(client, token, **body):
    return client.post("/api/leads", json=body, headers=token)


def test_saving_an_answer_makes_a_lead_with_its_checks(client, signed_in, token, monkeypatch, tmp_path):
    snap = _run_task(
        monkeypatch, tmp_path, {"review": True, "assay": True}, ["TP53 is up\n\nSee table."],
        review=["VERDICT: HOLDS\nchecked"], assay=["ASSAY: RAN\n3x found"],
    )
    response = _post(client, token, evidence=snap["result"], chat_id="chat1", address=snap["address"])
    assert response.status_code == 201
    lead = response.get_json()["lead"]
    assert lead["title"] == "TP53 is up"
    assert lead["status"] == "new"
    assert lead["review"] == "holds"
    assert lead["assay"] == "ran"
    assert lead["chat_id"] == "chat1"


def test_saving_the_same_answer_twice_returns_the_first_lead(client, signed_in, token):
    first = _post(client, token, evidence="TP53 is up.", chat_id="chat1")
    second = _post(client, token, evidence="TP53 is up.", chat_id="chat1")
    assert first.status_code == 201
    assert second.status_code == 200
    assert second.get_json()["lead"]["id"] == first.get_json()["lead"]["id"]
    assert len(client.get("/api/leads").get_json()["leads"]) == 1


def test_the_same_answer_from_another_chat_is_its_own_lead(client, signed_in, token):
    _post(client, token, evidence="TP53 is up.", chat_id="chat1")
    other = _post(client, token, evidence="TP53 is up.", chat_id="chat2")
    assert other.status_code == 201


def test_a_lead_can_be_added_by_hand(client, signed_in, token):
    response = _post(client, token, title="Try the KRAS G12C panel", notes="from the journal club")
    lead = response.get_json()["lead"]
    assert lead["title"] == "Try the KRAS G12C panel"
    assert lead["notes"] == "from the journal club"
    assert lead["review"] == "none"
    assert lead["chat_id"] is None


@pytest.mark.parametrize("body", [
    {},
    {"title": "   "},
    {"title": 5},
    {"title": "x" * (leads.MAX_TITLE_CHARS + 1)},
    {"title": "ok", "evidence": ["not", "text"]},
    {"title": "ok", "chat_id": 7},
])
def test_a_bad_lead_is_refused(client, signed_in, token, body):
    response = _post(client, token, **body)
    assert response.status_code == 400
    assert response.get_json()["error"]


def test_a_lead_is_edited_and_the_board_lists_the_newest_edit_first(client, signed_in, token):
    first = _post(client, token, title="first").get_json()["lead"]
    second = _post(client, token, title="second").get_json()["lead"]
    response = client.patch(
        f"/api/leads/{first['id']}",
        json={"status": "testing", "notes": "ordered primers", "next_experiment": "qPCR, 3 reps", "title": "first, renamed"},
        headers=token,
    )
    assert response.status_code == 200
    edited = response.get_json()["lead"]
    assert edited["status"] == "testing"
    assert edited["notes"] == "ordered primers"
    assert edited["next_experiment"] == "qPCR, 3 reps"
    assert edited["title"] == "first, renamed"
    listed = client.get("/api/leads").get_json()["leads"]
    assert [lead["id"] for lead in listed] == [first["id"], second["id"]]


def test_an_edit_cannot_change_what_was_checked(client, signed_in, token):
    lead = _post(client, token, title="a lead", evidence="plain").get_json()["lead"]
    response = client.patch(
        f"/api/leads/{lead['id']}", json={"review": "holds", "assay": "ran", "evidence": "other"}, headers=token,
    )
    edited = response.get_json()["lead"]
    assert edited["review"] == "none"
    assert edited["assay"] == "none"
    assert edited["evidence"] == "plain"


@pytest.mark.parametrize("body", [{"status": "done"}, {"status": None}, {"title": ""}, {"notes": 3}])
def test_a_bad_edit_is_refused_and_changes_nothing(client, signed_in, token, body):
    lead = _post(client, token, title="a lead").get_json()["lead"]
    assert client.patch(f"/api/leads/{lead['id']}", json=body, headers=token).status_code == 400
    unchanged = client.get("/api/leads").get_json()["leads"][0]
    assert unchanged["title"] == "a lead"
    assert unchanged["status"] == "new"
    assert unchanged["notes"] == ""


def test_an_unknown_lead_is_a_404(client, signed_in, token):
    assert client.patch("/api/leads/nope", json={"status": "failed"}, headers=token).status_code == 404
    assert client.delete("/api/leads/nope", headers=token).status_code == 404


def test_a_lead_is_deleted(client, signed_in, token):
    lead = _post(client, token, title="a lead").get_json()["lead"]
    assert client.delete(f"/api/leads/{lead['id']}", headers=token).status_code == 204
    assert client.get("/api/leads").get_json()["leads"] == []


def test_deleting_the_chat_keeps_the_lead(client, signed_in, token):
    chat_id = chat_store.create_chat("source")["id"]
    _post(client, token, title="a lead", chat_id=chat_id)
    chat_store.delete_chat(chat_id)
    assert len(client.get("/api/leads").get_json()["leads"]) == 1


def test_changes_need_the_page_token(client, signed_in):
    assert client.post("/api/leads", json={"title": "x"}).status_code == 403


def _lead(title, status, notes=""):
    return {"title": title, "status": status, "notes": notes}


def test_the_prompt_lists_failed_and_confirmed_leads_with_their_notes():
    note = workflow.leads_note([
        _lead("HSPA5 knockdown", "failed", "viability unchanged in 3 repeats"),
        _lead("TP53 pathway up", "validated"),
    ])
    assert "Tested and did not hold:\n- HSPA5 knockdown (the lab's note: viability unchanged in 3 repeats)" in note
    assert "Confirmed in the lab:\n- TP53 pathway up" in note
    assert "<findings_board>" in note and "</findings_board>" in note


def test_open_leads_stay_out_of_the_prompt():
    note = workflow.leads_note([_lead("untested idea", "new"), _lead("being tested", "testing")])
    assert note == ""


def test_a_long_note_and_a_long_board_are_cut():
    long_note = "word " * 200
    many = [_lead(f"lead {number}", "failed") for number in range(workflow.MAX_LEADS_IN_PROMPT + 5)]
    note = workflow.leads_note([_lead("a", "failed", long_note)] + many)
    assert note.count("\n- ") == workflow.MAX_LEADS_IN_PROMPT
    assert "…" in note
    assert long_note not in note


def test_submit_gives_the_agent_the_boards_settled_leads(monkeypatch):
    failed, _ = leads.create_lead(title="HSPA5 knockdown lowers viability", notes="no effect in 3 repeats")
    leads.update_lead(failed["id"], {"status": "failed"})
    leads.create_lead(title="still untested idea")
    captured = []

    class NoThread:
        def __init__(self, target, args, daemon):
            captured.append(args)

        def start(self):
            pass

    monkeypatch.setattr(biomni_runner.threading, "Thread", NoThread)
    biomni_runner.submit("a prompt")
    registry.fail(captured[0][0], "never ran")  # a queued task would block other tests
    agent_prompt = captured[0][1]
    assert "HSPA5 knockdown lowers viability" in agent_prompt
    assert "no effect in 3 repeats" in agent_prompt
    assert "still untested idea" not in agent_prompt


def test_an_unreadable_board_does_not_stop_a_run(monkeypatch):
    def broken():
        raise RuntimeError("database is locked")

    monkeypatch.setattr(leads, "list_leads", broken)
    assert biomni_runner._leads_note() == ""


# ---- suggesting findings from an answer ------------------------------------

ANSWER = "TP53 is up 2.4-fold (FDR 0.01) in tumour samples.\n\nMYC is unchanged."


def _fake_suggestion_model(monkeypatch, reply):
    calls = []

    def call(prompt, model, credentials):
        calls.append(prompt)
        return reply

    monkeypatch.setattr(workflow, "_call_text_model", call)
    return calls


def _suggest(client, token, answer=ANSWER):
    return client.post("/api/leads/suggest", json={"answer": answer}, headers=token)


def test_suggestions_come_back_and_nothing_is_saved(client, signed_in, token, monkeypatch):
    signed_in.credentials = object()
    reply = (
        'Here they are:\n[{"claim": "TP53 is up in tumours", '
        '"support": "2.4-fold, FDR 0.01", "next_experiment": "qPCR of TP53"}]'
    )
    calls = _fake_suggestion_model(monkeypatch, reply)
    response = _suggest(client, token)
    assert response.status_code == 200
    assert response.get_json()["suggestions"] == [{
        "claim": "TP53 is up in tumours",
        "support": "2.4-fold, FDR 0.01",
        "next_experiment": "qPCR of TP53",
        "new_numbers": [],
    }]
    assert ANSWER in calls[0]
    assert leads.list_leads() == []


def test_a_suggestion_flags_numbers_the_answer_lacks(client, signed_in, token, monkeypatch):
    signed_in.credentials = object()
    _fake_suggestion_model(monkeypatch, '[{"claim": "TP53 is up 3.1-fold", "support": "FDR 0.01"}]')
    suggestion = _suggest(client, token).get_json()["suggestions"][0]
    assert suggestion["new_numbers"] == ["3.1"]
    assert suggestion["next_experiment"] == ""


def test_no_findings_is_an_empty_list(client, signed_in, token, monkeypatch):
    signed_in.credentials = object()
    _fake_suggestion_model(monkeypatch, leads.NO_FINDINGS)
    assert _suggest(client, token).get_json()["suggestions"] == []


def test_bad_items_are_skipped_and_the_list_is_capped(client, signed_in, token, monkeypatch):
    signed_in.credentials = object()
    items = ['"not an object"', '{"claim": "  "}', '{"support": "no claim"}']
    for number in range(leads.MAX_SUGGESTIONS + 2):
        items.append(f'{{"claim": "finding {number}", "support": 7}}')
    _fake_suggestion_model(monkeypatch, "[" + ", ".join(items) + "]")
    suggestions = _suggest(client, token).get_json()["suggestions"]
    assert len(suggestions) == leads.MAX_SUGGESTIONS
    assert suggestions[0]["claim"] == "finding 0"
    assert suggestions[0]["support"] == ""


@pytest.mark.parametrize("reply", ["I found TP53.", "[not json]", '{"claim": "x"}'])
def test_a_reply_that_isnt_a_list_is_a_502(client, signed_in, token, monkeypatch, reply):
    signed_in.credentials = object()
    _fake_suggestion_model(monkeypatch, reply)
    response = _suggest(client, token)
    assert response.status_code == 502
    assert response.get_json()["error"]


def test_suggesting_needs_an_answer_and_credentials(client, signed_in, token, monkeypatch):
    calls = _fake_suggestion_model(monkeypatch, "[]")
    signed_in.credentials = object()
    assert _suggest(client, token, answer="  ").status_code == 400
    assert _suggest(client, token, answer="x" * (leads.MAX_EVIDENCE_CHARS + 1)).status_code == 400
    signed_in.credentials = None
    assert _suggest(client, token).status_code == 403
    assert calls == []


def test_several_findings_from_one_answer_are_separate_leads(client, signed_in, token):
    first = _post(client, token, title="TP53 is up", evidence=ANSWER, chat_id="chat1")
    second = _post(client, token, title="MYC is unchanged", evidence=ANSWER, chat_id="chat1")
    again = _post(client, token, title="TP53 is up", evidence=ANSWER, chat_id="chat1")
    assert first.status_code == 201
    assert second.status_code == 201
    assert again.status_code == 200
    assert again.get_json()["lead"]["id"] == first.get_json()["lead"]["id"]



# ---- flagging promising answers --------------------------------------------

PROMISING = (
    '{"verdict": "promising", "reason": "A large, significant TP53 increase.", '
    '"findings": [{"claim": "TP53 is up in tumours", "support": "2.4-fold, FDR 0.01", '
    '"next_experiment": "qPCR of TP53"}]}'
)


def test_a_promising_answer_is_flagged_with_its_findings(monkeypatch):
    calls = _fake_suggestion_model(monkeypatch, "```json\n" + PROMISING + "\n```")
    leads.create_lead(title="MYC is down in normoxia")
    flag = leads.check_answer("What changes in tumours?", ANSWER, "FDR cutoff 0.05", "a-model", object())
    assert flag["verdict"] == "promising"
    assert flag["reason"] == "A large, significant TP53 increase."
    assert flag["findings"][0]["claim"] == "TP53 is up in tumours"
    assert flag["findings"][0]["new_numbers"] == []
    assert "What changes in tumours?" in calls[0]
    assert "MYC is down in normoxia" in calls[0]
    assert "FDR cutoff 0.05" in calls[0]


def test_a_routine_answer_keeps_no_findings(monkeypatch):
    _fake_suggestion_model(
        monkeypatch, '{"verdict": "Routine", "reason": "Primer design.", "findings": [{"claim": "x"}]}',
    )
    flag = leads.check_answer("primers?", "Forward ACGT", "", "a-model", object())
    assert flag == {"verdict": "routine", "reason": "Primer design.", "findings": []}


@pytest.mark.parametrize("reply", ["looks good", '{"verdict": "great"}', "[1, 2]"])
def test_a_check_without_a_verdict_fails(monkeypatch, reply):
    _fake_suggestion_model(monkeypatch, reply)
    with pytest.raises(workflow.CondenseFailed):
        leads.check_answer("q", ANSWER, "", "a-model", object())


class _RunUser:
    email = "tester@example.org"
    signed_out = False
    credentials = object()


def test_a_run_saves_the_flag_on_its_answer(monkeypatch, tmp_path):
    _fake_suggestion_model(monkeypatch, PROMISING)
    snap = _run_task(monkeypatch, tmp_path, {"findings": True}, ["TP53 is up 2.4-fold (FDR 0.01)."], user=_RunUser())
    assert snap["flag"]["verdict"] == "promising"
    chat = chat_store.get_chat(snap["chat_id"])
    answer = chat["messages"][-1]
    assert answer["role"] == "assistant"
    assert answer["flag"]["findings"][0]["claim"] == "TP53 is up in tumours"
    flagged = chat_store.flagged_answers()
    assert flagged[0]["address"] == answer["address"]
    assert flagged[0]["verdict"] == "promising"


def test_lab_notes_stay_out_of_the_check_when_lab_context_is_off(monkeypatch, tmp_path):
    monkeypatch.setattr(workflow, "read_lab_context", lambda: "SECRET LAB NOTE")
    calls = _fake_suggestion_model(monkeypatch, PROMISING)
    _run_task(monkeypatch, tmp_path, {"findings": True}, ["TP53 is up."], user=_RunUser())
    assert "SECRET LAB NOTE" not in calls[0]
    assert "(none)" in calls[0]


def test_a_failed_check_leaves_the_answer_unflagged(monkeypatch, tmp_path):
    _fake_suggestion_model(monkeypatch, "not json")
    snap = _run_task(monkeypatch, tmp_path, {"findings": True}, ["TP53 is up."], user=_RunUser())
    assert snap["status"] == "done"
    assert snap["flag"] is None
    notes = []
    for step in snap["steps"]:
        notes.append(step["text"])
    assert any(text.startswith("couldn't check the answer") for text in notes)


def test_a_run_without_credentials_is_not_checked(monkeypatch, tmp_path):
    calls = _fake_suggestion_model(monkeypatch, PROMISING)
    snap = _run_task(monkeypatch, tmp_path, {"findings": True}, ["TP53 is up."])
    assert snap["flag"] is None
    assert calls == []


def test_a_run_with_flag_findings_off_is_not_checked(monkeypatch, tmp_path):
    calls = _fake_suggestion_model(monkeypatch, PROMISING)
    snap = _run_task(monkeypatch, tmp_path, {}, ["TP53 is up."], user=_RunUser())
    assert snap["flag"] is None
    assert calls == []


def test_routine_answers_stay_off_the_flagged_list(client, signed_in, token, monkeypatch, tmp_path):
    _fake_suggestion_model(monkeypatch, '{"verdict": "routine", "reason": "a lookup", "findings": []}')
    snap = _run_task(monkeypatch, tmp_path, {"findings": True}, ["UniProt says P04637."], user=_RunUser())
    flagged = client.get("/api/leads/flagged").get_json()["answers"]
    addresses = []
    for answer in flagged:
        addresses.append(answer["address"])
    assert snap["address"] not in addresses


# ---- what the board shows of flagged answers -------------------------------

def _flagged_addresses(client):
    addresses = []
    for answer in client.get("/api/leads/flagged").get_json()["answers"]:
        addresses.append(answer["address"])
    return addresses


def test_a_flagged_answer_lists_its_findings(client, signed_in, token, monkeypatch, tmp_path):
    _fake_suggestion_model(monkeypatch, PROMISING)
    snap = _run_task(monkeypatch, tmp_path, {"findings": True}, ["TP53 is up 2.4-fold."], user=_RunUser())
    answers = client.get("/api/leads/flagged").get_json()["answers"]
    assert answers[0]["address"] == snap["address"]
    assert answers[0]["findings"][0]["claim"] == "TP53 is up in tumours"
    assert answers[0]["saved"] == 0


def test_saving_every_finding_takes_the_answer_off_the_list(client, signed_in, token, monkeypatch, tmp_path):
    _fake_suggestion_model(monkeypatch, PROMISING)
    snap = _run_task(monkeypatch, tmp_path, {"findings": True}, ["TP53 is up 2.4-fold."], user=_RunUser())
    _post(client, token, title="Something else", evidence="x", address=snap["address"])
    assert snap["address"] in _flagged_addresses(client)
    _post(client, token, title="TP53 is up in tumours", evidence="2.4-fold, FDR 0.01", address=snap["address"])
    assert snap["address"] not in _flagged_addresses(client)


def test_a_dismissed_answer_leaves_the_list(client, signed_in, token, monkeypatch, tmp_path):
    _fake_suggestion_model(monkeypatch, PROMISING)
    snap = _run_task(monkeypatch, tmp_path, {"findings": True}, ["TP53 is up 2.4-fold."], user=_RunUser())
    response = client.post("/api/leads/flagged/dismiss", json={"address": snap["address"]}, headers=token)
    assert response.status_code == 204
    assert snap["address"] not in _flagged_addresses(client)
    bad = client.post("/api/leads/flagged/dismiss", json={"address": "nope"}, headers=token)
    assert bad.status_code == 400


def test_a_suggested_finding_reads_its_checks_from_the_answer(client, signed_in, token, monkeypatch, tmp_path):
    snap = _run_task(
        monkeypatch, tmp_path, {"review": True}, ["TP53 is up\n\nSee table."], review=["VERDICT: HOLDS\nchecked"],
    )
    lead = _post(client, token, title="TP53 is up", evidence="See table.", address=snap["address"]).get_json()["lead"]
    assert lead["evidence"] == "See table."
    assert lead["review"] == "holds"
    again = _post(client, token, title="TP53 is up", address=snap["address"])
    assert again.status_code == 200


def test_the_board_carries_each_chats_title(client, signed_in, token):
    chat = chat_store.create_chat("Hypoxia panel")
    _post(client, token, evidence="TP53 is up.", chat_id=chat["id"])
    _post(client, token, title="By hand")
    titles = {}
    for lead in client.get("/api/leads").get_json()["leads"]:
        titles[lead["title"]] = lead["chat_title"]
    assert titles == {"TP53 is up.": "Hypoxia panel", "By hand": None}


def test_the_board_exports_as_markdown_and_csv(client, signed_in, token):
    lead = _post(client, token, title="TP53 is up", next_experiment="qPCR, again").get_json()["lead"]
    client.patch(f"/api/leads/{lead['id']}", json={"status": "testing"}, headers=token)
    markdown = client.get("/api/leads/export.md")
    assert markdown.status_code == 200
    assert "attachment" in markdown.headers["Content-Disposition"]
    text = markdown.get_data(as_text=True)
    assert "## Testing (1)" in text
    assert "### TP53 is up" in text
    assert "**Next experiment:** qPCR, again" in text
    rows = client.get("/api/leads/export.csv").get_data(as_text=True).splitlines()
    assert rows[0].startswith("title,status")
    assert rows[1].startswith('TP53 is up,testing,none,none,"qPCR, again"')
    assert client.get("/api/leads/export.txt").status_code == 404


def test_the_board_exports_as_a_pdf(client, signed_in, token):
    evidence = "| Gene | ΔCq | Fold |\n|---|---|---|\n| PDK1 | 4.15 | 37× |\n\nUnder 1% O₂, HIF-1α **rises**.\n\n```\ncode\n```"
    _post(client, token, title="PDK1 is up ~37× under hypoxia", evidence=evidence, notes="Δ check")
    _post(client, token, title="By hand")
    response = client.get("/api/leads/export.pdf")
    assert response.status_code == 200
    assert response.mimetype == "application/pdf"
    assert 'filename="findings.pdf"' in response.headers["Content-Disposition"]
    assert response.data.startswith(b"%PDF")


def test_an_empty_board_still_exports_as_a_pdf(client, signed_in):
    response = client.get("/api/leads/export.pdf")
    assert response.data.startswith(b"%PDF")


def test_a_lead_titled_with_a_table_row_is_retitled(monkeypatch, tmp_path):
    lead, _ = leads.create_lead(title="placeholder", evidence="| Gene | Fold |\n|---|---|\n\nPDK1 is up.")
    conn = leads._db()
    conn.execute("UPDATE leads SET title = '| Gene | Fold |' WHERE id = ?", (lead["id"],))
    leads._retitle_table_rows(conn)
    assert leads.get_lead(lead["id"])["title"] == "PDK1 is up."


def test_a_lead_is_archived_and_restored_with_its_status(client, signed_in, token):
    lead = _post(client, token, title="TP53 is up").get_json()["lead"]
    assert lead["archived"] is None
    client.patch(f"/api/leads/{lead['id']}", json={"status": "failed"}, headers=token)
    archived = client.patch(f"/api/leads/{lead['id']}", json={"archived": True}, headers=token).get_json()["lead"]
    assert archived["archived"] is not None
    assert archived["status"] == "failed"
    restored = client.patch(f"/api/leads/{lead['id']}", json={"archived": False}, headers=token).get_json()["lead"]
    assert restored["archived"] is None
    assert restored["status"] == "failed"
    bad = client.patch(f"/api/leads/{lead['id']}", json={"archived": "yes"}, headers=token)
    assert bad.status_code == 400


def test_archived_leads_stay_out_of_the_exports(client, signed_in, token):
    kept = _post(client, token, title="Kept on the board").get_json()["lead"]
    gone = _post(client, token, title="Put away").get_json()["lead"]
    client.patch(f"/api/leads/{gone['id']}", json={"archived": True}, headers=token)
    markdown = client.get("/api/leads/export.md").get_data(as_text=True)
    assert kept["title"] in markdown
    assert gone["title"] not in markdown
    assert gone["title"] not in client.get("/api/leads/export.csv").get_data(as_text=True)
