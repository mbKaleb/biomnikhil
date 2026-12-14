"""The sources a chat's runs may have used, for the Citations tab. Pulled from
the stored answers and traces rather than asked of the model, so it also works
on old chats and can't cite something that never appeared in a run. It shows
that a source appeared and where, not that the agent relied on it. Data lake
files count as sources too, found by name from biomni's manifest."""
from __future__ import annotations

import functools
import re
from urllib.parse import urlsplit

_FOUND_RE = re.compile(
    r"""(?P<url>https?://[^\s<>"'`\\]+)
    | \b(?P<doi>10\.\d{4,9}/[^\s<>"'`\\]+)
    | \bPMID[:\s#]*(?P<pmid>\d{1,9})\b
    | \b(?P<pmc>PMC\d{3,9})\b
    | \barXiv[:\s]+(?P<arxiv>\d{4}\.\d{4,5}(?:v\d+)?)\b
    """,
    re.IGNORECASE | re.VERBOSE,
)
_TAG_RE = re.compile(r"</?(execute|observation|solution)>")
_DOI_URL_RE = re.compile(r"^(?:dx\.)?doi\.org/(10\.\d{4,9}/.+)$", re.IGNORECASE)
_PUBMED_URL_RE = re.compile(r"^pubmed\.ncbi\.nlm\.nih\.gov/(\d+)", re.IGNORECASE)
_PMC_URL_RE = re.compile(r"/(PMC\d+)", re.IGNORECASE)
_ARXIV_URL_RE = re.compile(r"^arxiv\.org/(?:abs|pdf)/(\d{4}\.\d{4,5}(?:v\d+)?)", re.IGNORECASE)

# Not sources: this machine, XML namespaces, package and code hosting.
_IGNORED_HOSTS = {"localhost", "127.0.0.1", "0.0.0.0", "www.w3.org", "pypi.org", "files.pythonhosted.org"}
# Endpoints the agent's code calls: where data came from, not something to read.
_DATA_HOST_RE = re.compile(r"^(api|rest|eutils|data|ftp|s3)[.-]|\.s3\.|\.amazonaws\.com$|/api/", re.IGNORECASE)

_WHERE = {
    "answer": "Cited in the answer",
    "execute": "Used in the agent's code",
    "observation": "Returned by a tool or code result",
    "reasoning": "Mentioned in the agent's reasoning",
}
_EXCERPT_CHARS = 240
_MAX_USES = 5  # per citation; a source a run loops over shouldn't flood its note


def _clean(found: str) -> str:
    """Drop what prose and markdown leave stuck to the end of a link, keeping
    a closing bracket only if the link opened it."""
    while found:
        last = found[-1]
        if last in ".,;:!?*_":
            found = found[:-1]
        elif last in ")]}" and found.count(last) > found.count({")": "(", "]": "[", "}": "{"}[last]):
            found = found[:-1]
        else:
            break
    return found


def _identifier(kind: str, value: str) -> dict:
    if kind == "doi":
        return {"id": f"doi:{value.lower()}", "kind": "DOI", "label": value, "url": f"https://doi.org/{value}"}
    if kind == "pmid":
        return {"id": f"pmid:{value}", "kind": "PubMed", "label": f"PMID {value}",
                "url": f"https://pubmed.ncbi.nlm.nih.gov/{value}/"}
    if kind == "pmc":
        value = value.upper()
        return {"id": f"pmc:{value}", "kind": "PubMed Central", "label": value,
                "url": f"https://pmc.ncbi.nlm.nih.gov/articles/{value}/"}
    return {"id": f"arxiv:{value}", "kind": "arXiv", "label": f"arXiv {value}", "url": f"https://arxiv.org/abs/{value}"}


def _from_url(url: str) -> dict | None:
    """The citation a link points to: the paper's identifier when the link
    has one (so a DOI and its doi.org link are one entry), else the page."""
    try:
        parts = urlsplit(url)
    except ValueError:
        return None
    host = (parts.hostname or "").lower()
    if not host or host in _IGNORED_HOSTS:
        return None
    bare = f"{parts.netloc}{parts.path}"
    if m := _DOI_URL_RE.match(bare):
        return _identifier("doi", m[1])
    if m := _PUBMED_URL_RE.match(bare):
        return _identifier("pmid", m[1])
    if m := _ARXIV_URL_RE.match(bare):
        return _identifier("arxiv", m[1])
    if host.endswith("ncbi.nlm.nih.gov") and (m := _PMC_URL_RE.search(parts.path)):
        return _identifier("pmc", m[1])
    if _DATA_HOST_RE.search(host) or "/api/" in parts.path:
        # One entry per endpoint, however many queries the agent sent it.
        return {"id": f"data:{host}{parts.path}", "kind": "Data query", "label": f"{host}{parts.path}", "url": url}
    return {"id": f"web:{host}{parts.path}", "kind": "Web page", "label": f"{host}{parts.path}", "url": url}


def _excerpt(text: str, start: int, end: int) -> str:
    """The line the citation is on, cut down around it if the line is long."""
    line_start = text.rfind("\n", 0, start) + 1
    line_end = text.find("\n", end)
    line_end = len(text) if line_end < 0 else line_end
    left = max(line_start, start - _EXCERPT_CHARS // 2)
    right = min(line_end, end + _EXCERPT_CHARS // 2)
    return ("…" if left > line_start else "") + text[left:right].strip() + ("…" if right < line_end else "")


def _section(text: str, pos: int) -> str:
    """Which part of a trace message a position is in, from the last tag
    opened before it."""
    open_tag = None
    for tag in _TAG_RE.finditer(text, 0, pos):
        open_tag = None if tag[0].startswith("</") else tag[1]
    return open_tag if open_tag in ("execute", "observation") else "reasoning"


@functools.cache
def _lake_files() -> tuple[dict[str, str], re.Pattern | None]:
    """The data lake's files and what each holds, from biomni's manifest, and
    a pattern that finds their names. Empty if biomni isn't installed."""
    try:
        from biomni.env_desc import data_lake_dict
    except ImportError:
        return {}, None
    descriptions = {}
    for name, description in data_lake_dict.items():
        descriptions[name.rstrip("/").rsplit("/", 1)[-1]] = description
    if not descriptions:
        return {}, None
    # Longest first, so a name that contains another is found whole; the
    # lookarounds keep "x.csv" from matching inside "old_x.csv.bak".
    alternatives = "|".join(re.escape(name) for name in sorted(descriptions, key=len, reverse=True))
    return descriptions, re.compile(rf"(?<![\w.-])(?:{alternatives})(?![\w-]|\.\w)")


def _lake_citation(name: str, description: str) -> dict:
    return {"id": f"lake:{name}", "kind": "Data lake", "label": name, "url": None, "description": description}


def _scan(text: str, where: str | None):
    """(citation, where, excerpt) for every source in text, in text order."""
    found_at = []
    descriptions, lake_re = _lake_files()
    if lake_re:
        for m in lake_re.finditer(text):
            citation = _lake_citation(m[0], descriptions[m[0]])
            found_at.append((m.start(), m.end(), citation))
    for m in _FOUND_RE.finditer(text):
        kind = m.lastgroup
        found = _clean(m[kind])
        citation = _from_url(found) if kind == "url" else _identifier(kind, found)
        if citation:
            found_at.append((m.start(), m.start(kind) + len(found), citation))
    found_at.sort(key=lambda item: item[0])
    for start, end, citation in found_at:
        yield citation, where or _section(text, start), _excerpt(text, start, end)


def collect(messages: list[dict]) -> list[dict]:
    """Every source in a chat's messages (chat_store.get_chat's, in order):
    [{id, kind, label, url, in_answer, uses: [{where, excerpt, prompt, ts, address}]}],
    those cited in an answer first, then by first appearance. The user's own
    messages are only the context for what follows, never citations."""
    citations: dict[str, dict] = {}
    prompt = ""
    for message in messages:
        role = message.get("role")
        if role == "user":
            prompt = message.get("content") or ""
            continue
        if role not in ("assistant", "trace"):
            continue
        for citation, where, excerpt in _scan(message.get("content") or "", "answer" if role == "assistant" else None):
            entry = citations.setdefault(citation["id"], {**citation, "in_answer": False, "uses": []})
            entry["in_answer"] = entry["in_answer"] or where == "answer"
            # One note per kind of use per prompt, so loops don't repeat it.
            same = any(u["where"] == _WHERE[where] and u["prompt"] == prompt for u in entry["uses"])
            if not same and len(entry["uses"]) < _MAX_USES:
                entry["uses"].append(
                    {"where": _WHERE[where], "excerpt": excerpt, "prompt": prompt,
                     "ts": message.get("created"), "address": message.get("address")}
                )
    return sorted(citations.values(), key=lambda c: not c["in_answer"])  # stable: keeps first-seen order


# ---- paper titles -----------------------------------------------------------

_TITLE_TIMEOUT = 8
_MAX_TITLE_LOOKUPS = 40  # per request, so a chat with hundreds can't stall it
_titles: dict[str, str | None] = {}  # citation id -> title (None: looked up, none found)
_ARXIV_TITLE_RE = re.compile(r"<entry>.*?<title>(.*?)</title>", re.DOTALL)


def _lookup_title(citation_id: str) -> str | None:
    import requests

    kind, _, value = citation_id.partition(":")
    if kind == "pmid":
        r = requests.get(
            "https://eutils.ncbi.nlm.nih.gov/entrez/eutils/esummary.fcgi",
            params={"db": "pubmed", "id": value, "retmode": "json"}, timeout=_TITLE_TIMEOUT,
        )
        r.raise_for_status()
        return r.json().get("result", {}).get(value, {}).get("title")
    if kind == "pmc":
        r = requests.get(
            "https://eutils.ncbi.nlm.nih.gov/entrez/eutils/esummary.fcgi",
            params={"db": "pmc", "id": value.removeprefix("PMC"), "retmode": "json"}, timeout=_TITLE_TIMEOUT,
        )
        r.raise_for_status()
        return r.json().get("result", {}).get(value.removeprefix("PMC"), {}).get("title")
    if kind == "doi":
        r = requests.get(f"https://api.crossref.org/works/{value}", timeout=_TITLE_TIMEOUT)
        if r.status_code == 404:
            return None
        r.raise_for_status()
        titles = r.json().get("message", {}).get("title") or []
        return titles[0] if titles else None
    if kind == "arxiv":
        r = requests.get("https://export.arxiv.org/api/query", params={"id_list": value}, timeout=_TITLE_TIMEOUT)
        r.raise_for_status()
        m = _ARXIV_TITLE_RE.search(r.text)
        return m[1] if m else None
    return None


def titles(citation_ids: list[str]) -> dict[str, str]:
    """Paper titles for the given citation ids, looked up online once each and
    kept for the session. Ids with no title (web pages, failed lookups) are left out."""
    found = {}
    lookups = 0
    for citation_id in citation_ids:
        if citation_id not in _titles:
            if lookups >= _MAX_TITLE_LOOKUPS:
                continue
            lookups += 1
            try:
                title = _lookup_title(citation_id)
            except Exception:
                continue  # offline or rate-limited: try again next time
            if title:
                title = " ".join(re.sub(r"<[^>]+>", "", title).split()).rstrip(".")
            _titles[citation_id] = title or None
        if _titles[citation_id]:
            found[citation_id] = _titles[citation_id]
    return found
