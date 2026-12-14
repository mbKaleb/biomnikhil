"""The Findings board as a PDF, for sharing outside the app: the findings
grouped by status, each with its checks, where it came from, the next
experiment, notes and evidence.

Uses fpdf2 with the DejaVu fonts matplotlib ships, since the PDF core fonts
can't draw Δ, ×, α or the subscripts these answers are full of.
"""
from __future__ import annotations

import time
from pathlib import Path

import markdown
from fpdf import FPDF
from fpdf.fonts import TextStyle

from .leads import STATUSES

STATUS_LABELS = {"new": "New", "testing": "Testing", "validated": "Validated", "failed": "Failed"}
# The board's status colours (index.html), darkened to read on white.
STATUS_COLORS = {
    "new": (59, 91, 219),
    "testing": (180, 130, 10),
    "validated": (30, 130, 80),
    "failed": (190, 50, 70),
}
REVIEW_LABELS = {
    "holds": "Review: holds",
    "caveats": "Review: holds with caveats",
    "does_not_hold": "Review: does not hold",
    "revised": "Redone after review, not re-reviewed",
    "unclear": "Review: no clear verdict",
    "unreviewed": "Review didn't finish",
}
ASSAY_LABELS = {
    "ran": "Assay ran",
    "not_applicable": "Assay: not applicable",
    "couldnt_reproduce": "Assay couldn't reproduce it",
    "unclear": "Assay: no clear status",
    "untested": "Assay didn't finish",
}

TEXT = (30, 38, 52)
MUTED = (110, 120, 140)
RULE = (215, 220, 230)
TABLE_FILL = (238, 241, 247)
FONT = "DejaVu"
MONO = "DejaVuMono"


def _font_folder() -> Path:
    import matplotlib

    return Path(matplotlib.get_data_path()) / "fonts" / "ttf"


def _new_pdf() -> FPDF:
    pdf = FPDF(format="A4")
    pdf.set_auto_page_break(auto=True, margin=18)
    pdf.set_margins(18, 18, 18)
    fonts = _font_folder()
    pdf.add_font(FONT, "", fonts / "DejaVuSans.ttf")
    pdf.add_font(FONT, "B", fonts / "DejaVuSans-Bold.ttf")
    pdf.add_font(FONT, "I", fonts / "DejaVuSans-Oblique.ttf")
    pdf.add_font(FONT, "BI", fonts / "DejaVuSans-BoldOblique.ttf")
    pdf.add_font(MONO, "", fonts / "DejaVuSansMono.ttf")
    pdf.add_font(MONO, "B", fonts / "DejaVuSansMono-Bold.ttf")
    pdf.set_title("Findings")
    pdf.set_author("biomnikhil")
    return pdf


def _date(timestamp: float) -> str:
    return time.strftime("%d %b %Y", time.localtime(timestamp))


def _source(lead: dict) -> str:
    """ "From 2.69.9 in <chat> · saved 10 Dec 2026", as on the board."""
    if lead.get("address"):
        source = f"From {lead['address']}"
    elif lead.get("chat_id"):
        source = "From a chat"
    else:
        source = "Added by hand"
    if lead.get("chat_title"):
        source += f" in {lead['chat_title']}"
    return f"{source} · saved {_date(lead['created'])}"


def _checks(lead: dict) -> str:
    checks = []
    if lead.get("review") in REVIEW_LABELS:
        checks.append(REVIEW_LABELS[lead["review"]])
    if lead.get("assay") in ASSAY_LABELS:
        checks.append(ASSAY_LABELS[lead["assay"]])
    return " · ".join(checks)


def _labelled(pdf: FPDF, label: str, text: str) -> None:
    pdf.set_font(FONT, "B", 7.5)
    pdf.set_text_color(*MUTED)
    pdf.cell(0, 5, label.upper(), new_x="LMARGIN", new_y="NEXT")
    pdf.set_font(FONT, "", 9.5)
    pdf.set_text_color(*TEXT)
    pdf.multi_cell(0, 5, text, new_x="LMARGIN", new_y="NEXT")
    pdf.ln(1.5)


def _evidence(pdf: FPDF, evidence: str) -> None:
    """The evidence's Markdown as formatted text; plain text if fpdf2 can't
    lay out its HTML (an odd table, say)."""
    pdf.set_font(FONT, "B", 7.5)
    pdf.set_text_color(*MUTED)
    pdf.cell(0, 5, "EVIDENCE", new_x="LMARGIN", new_y="NEXT")
    pdf.set_font(FONT, "", 8.5)
    pdf.set_text_color(*TEXT)
    pdf.set_fill_color(*TABLE_FILL)  # tables shade their header with it
    html = markdown.markdown(evidence, extensions=["tables", "fenced_code"])
    start_page = pdf.page
    start_y = pdf.get_y()
    try:
        pdf.write_html(html, font_family=FONT, tag_styles={
            "code": TextStyle(font_family=MONO),
            "pre": TextStyle(font_family=MONO),
        })
    except Exception:  # noqa: BLE001 — fall back rather than lose the export
        if pdf.page == start_page:
            pdf.set_y(start_y)
        pdf.set_font(FONT, "", 8.5)
        pdf.set_text_color(*TEXT)
        pdf.multi_cell(0, 4.5, evidence, new_x="LMARGIN", new_y="NEXT")
    pdf.ln(1.5)


def _finding(pdf: FPDF, lead: dict) -> None:
    color = STATUS_COLORS[lead["status"]]
    top = pdf.get_y()
    pdf.set_x(pdf.l_margin + 4)
    pdf.set_left_margin(pdf.l_margin + 4)

    pdf.set_font(FONT, "B", 11.5)
    pdf.set_text_color(*TEXT)
    pdf.multi_cell(0, 6, lead["title"], new_x="LMARGIN", new_y="NEXT")
    pdf.set_font(FONT, "B", 8)
    pdf.set_text_color(*color)
    pdf.cell(pdf.get_string_width(STATUS_LABELS[lead["status"]]) + 2, 5, STATUS_LABELS[lead["status"]])
    pdf.set_font(FONT, "", 8)
    pdf.set_text_color(*MUTED)
    pdf.multi_cell(0, 5, _source(lead), new_x="LMARGIN", new_y="NEXT")
    checks = _checks(lead)
    if checks:
        pdf.multi_cell(0, 5, checks, new_x="LMARGIN", new_y="NEXT")
    pdf.ln(1.5)

    if lead.get("next_experiment"):
        _labelled(pdf, "Next experiment", lead["next_experiment"])
    if lead.get("notes"):
        _labelled(pdf, "Notes", lead["notes"])
    if lead.get("evidence"):
        _evidence(pdf, lead["evidence"])

    pdf.set_left_margin(pdf.l_margin - 4)
    # The status bar down the finding's left edge, on the page it started on.
    if pdf.get_y() > top:
        pdf.set_fill_color(*color)
        pdf.rect(pdf.l_margin, top + 0.5, 1.2, pdf.get_y() - top - 1, style="F")
    pdf.ln(2)
    pdf.set_draw_color(*RULE)
    pdf.line(pdf.l_margin, pdf.get_y(), pdf.w - pdf.r_margin, pdf.get_y())
    pdf.ln(4)


def export_pdf(board: list[dict]) -> bytes:
    pdf = _new_pdf()
    pdf.add_page()

    pdf.set_font(FONT, "B", 20)
    pdf.set_text_color(*TEXT)
    pdf.cell(0, 10, "Findings", new_x="LMARGIN", new_y="NEXT")
    counts = []
    for status in STATUSES:
        in_status = 0
        for lead in board:
            if lead["status"] == status:
                in_status += 1
        counts.append(f"{in_status} {STATUS_LABELS[status].lower()}")
    pdf.set_font(FONT, "", 9)
    pdf.set_text_color(*MUTED)
    total = "1 finding" if len(board) == 1 else f"{len(board)} findings"
    pdf.cell(0, 5, f"Exported {_date(time.time())} · {total}: {', '.join(counts)}", new_x="LMARGIN", new_y="NEXT")
    pdf.ln(6)

    if not board:
        pdf.set_font(FONT, "", 10)
        pdf.cell(0, 6, "No findings yet.", new_x="LMARGIN", new_y="NEXT")

    for status in STATUSES:
        in_status = []
        for lead in board:
            if lead["status"] == status:
                in_status.append(lead)
        if not in_status:
            continue
        # A heading never sits alone at the bottom of a page.
        if pdf.get_y() > pdf.h - 60:
            pdf.add_page()
        pdf.set_font(FONT, "B", 13)
        pdf.set_text_color(*STATUS_COLORS[status])
        pdf.cell(0, 8, f"{STATUS_LABELS[status]} ({len(in_status)})", new_x="LMARGIN", new_y="NEXT")
        pdf.ln(2)
        for lead in in_status:
            _finding(pdf, lead)

    return bytes(pdf.output())
