// Every state-changing API call must carry the per-process token the server
// embedded in the page (see _guard_request in app/__init__.py). Wrapping
// fetch once covers every call site; only same-origin requests get it.
{
  const csrfToken = document.querySelector('meta[name="csrf-token"]')?.content || "";
  const nativeFetch = window.fetch.bind(window);
  window.fetch = (input, init = {}) => {
    const url = new URL(typeof input === "string" ? input : input.url, location.href);
    if (url.origin === location.origin) {
      const headers = new Headers(init.headers || (input instanceof Request ? input.headers : undefined));
      headers.set("X-Biomnikhil-Token", csrfToken);
      init = { ...init, headers };
      // 401 = the Cognito sign-in ended (server restart, revoked user):
      // go sign in again rather than surfacing it as a broken call.
      return nativeFetch(input, init).then((res) => {
        if (res.status === 401) location.assign("/login");
        return res;
      });
    }
    return nativeFetch(input, init);
  };
}

// The desktop app window has no developer console, so uncaught errors go to
// the server log (data/server.log) instead of disappearing.
{
  const report = (message, where) =>
    fetch("/api/client-error", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ message: String(message).slice(0, 2000), where }),
    }).catch(() => {});
  window.addEventListener("error", (e) =>
    report(e.error?.stack || e.message, `${e.filename}:${e.lineno}:${e.colno}`));
  window.addEventListener("unhandledrejection", (e) =>
    report(e.reason?.stack || e.reason, "unhandled promise rejection"));
}

const promptEl = document.getElementById("prompt");
const runBtn = document.getElementById("run");
const stepsEl = document.getElementById("steps");
const messagesEl = document.getElementById("messages");
const attachHint = document.getElementById("attach-hint");
const fileInput = document.getElementById("file-input");
const uploadStatus = document.getElementById("upload-status");
const fileList = document.getElementById("file-list");
const attachAllBtn = document.getElementById("attach-all");
const attachmentBadgeEl = document.getElementById("attachment-count-badge");
const attachmentsEmptyEl = document.getElementById("attachments-empty");
const attachmentsChooseBtn = document.getElementById("attachments-choose");
const fileSearchEl = document.getElementById("file-search");
const fileSortEl = document.getElementById("file-sort");
const fileCountEl = document.getElementById("file-count");
const previewModal = document.getElementById("preview-modal");
const previewIcon = document.getElementById("preview-icon");
const previewName = document.getElementById("preview-name");
const previewBody = document.getElementById("preview-body");
const previewDownload = document.getElementById("preview-download");
const previewClose = document.getElementById("preview-close");
const confirmModalEl = document.getElementById("confirm-modal");
const confirmTitleEl = document.getElementById("confirm-title");
const confirmMessageEl = document.getElementById("confirm-message");
const confirmCancelBtn = document.getElementById("confirm-cancel");
const confirmOkBtn = document.getElementById("confirm-ok");
const outputListEl = document.getElementById("output-list");
const outputCountEl = document.getElementById("output-count");
const outputSearchEl = document.getElementById("output-search");
const outputBadgeEl = document.getElementById("output-count-badge");
const outputDownloadAllBtn = document.getElementById("output-download-all");
const outputSaveAllEl = document.getElementById("output-save-all");
const sidebar = document.getElementById("sidebar");
const backdrop = document.getElementById("backdrop");
const menuBtn = document.getElementById("menu-btn");
const newChatBtn = document.getElementById("new-chat");
const chatListEl = document.getElementById("chat-list");

const chatNameEl = document.getElementById("chat-name");
const traceEl = document.getElementById("trace");

// ---- terminal-style trace panel ----
// The live footer sits below the last step during a run: a one-line status
// ("running code…") plus the blinking cursor.
const traceLive = document.createElement("div");
traceLive.className = "trace-live";
const traceStatusEl = document.createElement("span");
traceStatusEl.className = "status";
const traceCursor = document.createElement("span");
traceCursor.className = "cursor";
traceLive.append(traceCursor, traceStatusEl);

function setTraceStatus(text) {
  traceStatusEl.textContent = text;
  thinkingStatusEl.textContent = text.charAt(0).toUpperCase() + text.slice(1);
}

// The chat's "agent is working" line, under the last message during a run.
// It mirrors the trace's status line and opens the trace when clicked. It's
// hidden while the agent waits for the user to answer a question.
const thinkingEl = document.createElement("button");
thinkingEl.type = "button";
thinkingEl.className = "thinking";
thinkingEl.title = "Show the agent's steps";
const thinkingDots = document.createElement("span");
thinkingDots.className = "thinking-dots";
for (let i = 0; i < 3; i++) {
  thinkingDots.appendChild(document.createElement("span"));
}
const thinkingStatusEl = document.createElement("span");
thinkingStatusEl.className = "thinking-status";
thinkingEl.append(thinkingDots, thinkingStatusEl);
thinkingEl.addEventListener("click", () => traceOpen());

function showThinking() {
  const wasNearBottom = messagesNearBottom();
  messagesEl.appendChild(thinkingEl); // moves it below anything added since
  if (wasNearBottom) thinkingEl.scrollIntoView({ block: "end" });
}

function hideThinking() {
  thinkingEl.remove();
}

// The current run's progress, for the live status line. The trace panel keeps
// every earlier run of the chat, so its step labels can't supply this count.
let runStepCount = 0;
let runMaxSteps = null; // sent by the server; absent for a run with no cap

// Elapsed-run ticker in the trace header. runT0 starts at "now" but gets
// corrected backwards by the first replayed SSE step, so a re-attach after
// a page refresh still shows time since the run actually began.
const elapsedEl = document.getElementById("run-elapsed");
let runT0 = null;
let runTicker = null;

function renderElapsed() {
  if (!runT0) return;
  const s = Math.max(0, Math.floor((Date.now() - runT0) / 1000));
  elapsedEl.textContent = `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

function startElapsed() {
  runT0 = Date.now();
  clearInterval(runTicker);
  runTicker = setInterval(renderElapsed, 1000);
  renderElapsed();
}

function stopElapsed() {
  clearInterval(runTicker);
  runTicker = null;
  runT0 = null;
  elapsedEl.textContent = "";
}

// "New output below" pill: the panel deliberately stops auto-following
// when the user scrolls up — this is the way back down.
const jumpPill = document.createElement("button");
jumpPill.id = "jump-pill";
jumpPill.append(faIcon("arrow-down"), document.createTextNode(" new output"));
jumpPill.hidden = true;
jumpPill.addEventListener("click", () => {
  stepsEl.scrollTop = stepsEl.scrollHeight;
  jumpPill.hidden = true;
});

function nearBottomNow() {
  return stepsEl.scrollHeight - stepsEl.scrollTop - stepsEl.clientHeight < 60;
}
traceEl.appendChild(jumpPill);
stepsEl.addEventListener("scroll", () => {
  if (nearBottomNow()) jumpPill.hidden = true;
});

// Resizable trace panel: drag the left edge; width persists across reloads.
{
  const saved = localStorage.getItem("traceWidth");
  if (saved) traceEl.style.width = `min(${saved}px, 85vw)`;
  const resizer = document.getElementById("trace-resizer");
  resizer.addEventListener("pointerdown", (e) => {
    e.preventDefault();
    resizer.setPointerCapture(e.pointerId);
    traceEl.classList.add("resizing");
    const onMove = (ev) => {
      const w = Math.min(Math.max(window.innerWidth - ev.clientX, 260), window.innerWidth * 0.85);
      traceEl.style.width = `${w}px`;
    };
    const onUp = () => {
      traceEl.classList.remove("resizing");
      localStorage.setItem("traceWidth", parseInt(traceEl.style.width, 10) || 400);
      resizer.removeEventListener("pointermove", onMove);
      resizer.removeEventListener("pointerup", onUp);
    };
    resizer.addEventListener("pointermove", onMove);
    resizer.addEventListener("pointerup", onUp);
  });
}

function traceOpen() {
  traceEl.classList.add("open");
}
function traceStart() {
  // Append to the chat's existing trace history (it persists per chat)
  // rather than wiping it — matches what a reload would show.
  traceLive.remove();
  setTraceStatus("waiting on model…");
  runStepCount = 0;
  runMaxSteps = null;
  stepsEl.appendChild(traceLive);
  traceEl.classList.add("open", "running");
  startElapsed();
  showThinking();
  stepsEl.scrollTop = stepsEl.scrollHeight;
}
// Strip biomni's log noise before showing a step in the terminal panel.
function cleanTrace(text) {
  // The retry nag biomni sends itself when the model misformats — noise.
  if (text.includes("Each response must include thinking process")) return null;
  const out = text
    .split("\n")
    .filter((line) => {
      const t = line.trim();
      if (/^=+ (Ai|Human|System) Message =+$/.test(t)) return false; // banners
      if (t === "parsing error...") return false;
      return true;
    })
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  return out || null;
}

// Split a cleaned agent message on its <execute>/<observation>/<solution>
// tags into typed segments, so each renders as its own block.
function parseSegments(text) {
  const segs = [];
  const re = /<(execute|observation|solution)>([\s\S]*?)(?:<\/\1>|$)/g;
  let cursor = 0;
  let m;
  while ((m = re.exec(text)) !== null) {
    const before = text.slice(cursor, m.index).trim();
    if (before) segs.push({ type: "thought", text: before });
    const inner = m[2].trim();
    if (inner) segs.push({ type: m[1], text: inner });
    cursor = re.lastIndex;
  }
  const tail = text.slice(cursor).trim();
  if (tail) segs.push({ type: "thought", text: tail });
  return segs;
}

const SEG_LABELS = { thought: "Thinking", execute: "Code", observation: "Output", solution: "Answer" };

// What the agent is doing next, inferred from the segment it just emitted.
const PHASE_LABELS = {
  execute: "running code",
  observation: "reading output",
  thought: "thinking",
  solution: "writing answer",
};

// The first module a code segment imports, shown as the tool in use.
function findImportedTool(code) {
  const importMatch = code.match(/^\s*(?:from|import)\s+(\w+)/m);
  if (!importMatch) return null;
  return importMatch[1];
}

// For example: "step 7/150 · running code · using pyopenms".
function buildProgressStatus(phase, tool) {
  const parts = [];
  if (runMaxSteps) {
    parts.push(`step ${runStepCount}/${runMaxSteps}`);
  } else {
    parts.push(`step ${runStepCount}`);
  }
  parts.push(PHASE_LABELS[phase] || "thinking");
  if (tool) parts.push(`using ${tool}`);
  return parts.join(" · ");
}

function fmtTime(ts) {
  return new Date(ts * 1000).toLocaleTimeString([], {
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  });
}

// Minimal Python tokenizer for the code segments: comments, strings,
// keywords, and numbers get a colored span; everything else is plain text.
// Built with DOM nodes, never innerHTML, so agent output can't inject markup.
const PY_TOKEN = new RegExp(
  [
    '#[^\\n]*', // comment
    '"""[\\s\\S]*?"""|\'\'\'[\\s\\S]*?\'\'\'', // triple-quoted string
    '"(?:\\\\.|[^"\\\\\\n])*"|\'(?:\\\\.|[^\'\\\\\\n])*\'', // string
    '\\b(?:def|class|import|from|return|if|elif|else|for|while|in|is|not|and|or|try|except|finally|with|as|lambda|yield|pass|break|continue|raise|global|del|assert|None|True|False)\\b', // keyword
    '\\b\\d+(?:\\.\\d+)?(?:e[+-]?\\d+)?\\b', // number
  ].join("|"),
  "g"
);

function highlightCode(text, target) {
  let cursor = 0;
  let m;
  PY_TOKEN.lastIndex = 0;
  while ((m = PY_TOKEN.exec(text)) !== null) {
    if (m.index > cursor) target.appendChild(document.createTextNode(text.slice(cursor, m.index)));
    const tok = m[0];
    const span = document.createElement("span");
    span.className =
      tok[0] === "#" ? "tok-c"
      : tok[0] === '"' || tok[0] === "'" ? "tok-s"
      : /^\d/.test(tok) ? "tok-n"
      : "tok-k";
    span.textContent = tok;
    target.appendChild(span);
    cursor = PY_TOKEN.lastIndex;
  }
  if (cursor < text.length) target.appendChild(document.createTextNode(text.slice(cursor)));
}

// DataFrame/table-shaped output: several lines whose columns are separated
// by runs of 2+ spaces. Wrapping such lines destroys the alignment, so
// these render with preserved whitespace and a horizontal scrollbar.
function isTabular(text) {
  const lines = text.split("\n");
  if (lines.length < 3) return false;
  const columnish = lines.filter((l) => /\S {2,}\S/.test(l)).length;
  return columnish >= Math.min(3, lines.length - 1) && columnish >= lines.length / 2;
}

// biomni prints each message under a banner naming its sender. Only the
// agent's own messages carry one, which is how a replayed chat (where notices
// and agent messages are all stored as "trace") tells them apart.
const MESSAGE_BANNER = /^\s*=+ (Ai|Human|System) Message =+/;

function messageSender(text) {
  const match = text.match(MESSAGE_BANNER);
  if (!match) return null;
  return match[1];
}

// The current run's run_start text: the user's message plus the note about
// their attached files. The run's first Human Message begins with it, which
// is how the user's own words are told from what the app wrapped around them.
let currentRunPrompt = "";

// What the app adds around the user's message. Each note opens with these
// words, after a blank line. Text that follows a note without opening a new
// one (a lab context's own paragraphs, say) belongs to that note.
const HARNESS_NOTES = [
  { label: "Files", opening: "The user attached " },
  { label: "Chat history", opening: "This request continues an earlier conversation" },
  { label: "Lab context", opening: "This lab's saved context follows" },
  { label: "Findings board", opening: "The lab's findings board records" },
  { label: "Run hints", opening: "(Execution note:" },
  { label: "Asking the user", opening: "If the task can't be done without something only the user knows" },
  { label: "Output folder", opening: "Save any output files you generate" },
  { label: "Earlier attempt", opening: "An earlier attempt answered:" },
];

function harnessLabelFor(paragraph) {
  for (const note of HARNESS_NOTES) {
    if (paragraph.startsWith(note.opening)) return note.label;
  }
  return null;
}

// Splits a Human Message into the user's own text and the harness notes
// after it. A message that doesn't start with the run's prompt (a stage
// agent's brief, say) is all harness: it has none of the user's words up front.
function splitHumanMessage(body) {
  if (!currentRunPrompt || !body.startsWith(currentRunPrompt)) {
    return { userText: "", notes: [{ label: "Instructions", text: body }] };
  }
  const userParagraphs = [];
  const notes = [];
  for (const paragraph of body.split("\n\n")) {
    const label = harnessLabelFor(paragraph);
    if (label) {
      notes.push({ label, text: paragraph });
    } else if (notes.length > 0) {
      const lastNote = notes[notes.length - 1];
      lastNote.text += "\n\n" + paragraph;
    } else {
      userParagraphs.push(paragraph);
    }
  }
  return { userText: userParagraphs.join("\n\n"), notes };
}

function firstLineOf(text) {
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (trimmed) return trimmed;
  }
  return "";
}

// Long text gets cut off behind a "show all" button. `maxChars` and `maxLines`
// say how long is too long.
function clampWhenLong(el, text, maxChars, maxLines) {
  const lineCount = text.split("\n").length;
  if (text.length <= maxChars && lineCount <= maxLines) return;
  el.classList.add("clamped");
  const toggle = document.createElement("button");
  toggle.className = "seg-toggle";
  const size =
    text.length > 1024 ? `${(text.length / 1024).toFixed(1)} KB` : `${text.length} chars`;
  toggle.textContent = `▾ show all (${size})`;
  toggle.addEventListener("click", () => {
    const clamped = el.classList.toggle("clamped");
    toggle.textContent = clamped ? `▾ show all (${size})` : "▴ collapse";
  });
  el.appendChild(toggle);
}

// One labeled block inside an opened context row.
function buildContextBlock(className, labelText, text, maxChars, maxLines) {
  const el = document.createElement("div");
  el.className = `seg ${className}`;
  const label = document.createElement("span");
  label.className = "seg-label";
  label.textContent = labelText;
  const body = document.createElement("div");
  body.className = "seg-body";
  body.textContent = text;
  el.append(label, body);
  clampWhenLong(el, text, maxChars, maxLines);
  return el;
}

// A Human or System message folds into one row: the user's first line, and
// how many harness notes came with it. Opening it shows the user's text, then
// each note under a "harness" label.
function fillContextCard(ln, sender, body, ts) {
  ln.className = "ln context";
  let title = "Context";
  let parts = splitHumanMessage(body);
  if (sender === "Prompt") {
    // A run's start: what the user asked, which opens a new run.
    title = "User prompt";
    if (!parts.userText) parts = { userText: body, notes: [] };
    ln.classList.add("run-prompt");
  } else if (sender === "System") {
    title = "System prompt";
    parts = { userText: "", notes: [{ label: "Instructions", text: body }] };
  } else if (!parts.userText) {
    title = "Brief";
  }

  const head = document.createElement("button");
  head.className = "ctx-head";
  head.setAttribute("aria-expanded", "false");
  const arrow = document.createElement("span");
  arrow.className = "ctx-arrow";
  arrow.textContent = "▸";
  const titleEl = document.createElement("span");
  titleEl.className = "ctx-title";
  titleEl.textContent = title;
  const preview = document.createElement("span");
  preview.className = "ctx-preview";
  preview.textContent = firstLineOf(parts.userText || body);
  head.append(arrow, titleEl, preview);
  if (parts.userText && parts.notes.length > 0) {
    const count = document.createElement("span");
    count.className = "ctx-count";
    const noun = parts.notes.length === 1 ? "harness note" : "harness notes";
    count.textContent = `+${parts.notes.length} ${noun}`;
    head.appendChild(count);
  }
  if (ts) {
    const time = document.createElement("span");
    time.className = "ts";
    time.textContent = fmtTime(ts);
    head.appendChild(time);
  }
  head.addEventListener("click", () => {
    const isOpen = ln.classList.toggle("open");
    head.setAttribute("aria-expanded", String(isOpen));
  });

  const contents = document.createElement("div");
  contents.className = "ctx-body";
  if (parts.userText) {
    contents.appendChild(buildContextBlock("seg-user", "you", parts.userText, 1200, 25));
  }
  for (const note of parts.notes) {
    const labelText = `harness · ${note.label}`;
    contents.appendChild(buildContextBlock("seg-note", labelText, note.text, 700, 10));
  }
  ln.append(head, contents);
}

function traceLine(kind, text, ts, address = null) {
  // Replayed history stores the app's notices as "trace" like the agent's
  // messages; one without a banner isn't the agent's.
  let sender = null;
  if (kind === "agent") {
    sender = messageSender(text);
    if (sender === null) kind = "system";
  }
  // Counted before filtering: the server's step cap counts hidden steps too.
  if (kind === "agent" && traceLive.parentNode === stepsEl) runStepCount += 1;
  const cleaned = kind === "agent" ? cleanTrace(text) : text;
  if (cleaned === null) return;
  const ln = document.createElement("div");
  ln.className = `ln ${kind}`;
  let lastSegType = null;
  let lastSegTool = null;
  if (kind === "run_start") {
    currentRunPrompt = cleaned.replace(/\n{3,}/g, "\n\n").trim();
  }
  if (kind === "run_start") {
    // The run opens with what the user asked, as a card like the others.
    fillContextCard(ln, "Prompt", currentRunPrompt, ts);
  } else if (kind === "run_end") {
    // Run boundary: the outcome's icon.
    const icons = { done: "square", failed: "xmark", stopped: "ban" };
    const outcome = kind === "run_end" ? cleaned.split(" ", 1)[0] : null;
    if (outcome) ln.classList.add(outcome);
    const icon = document.createElement("span");
    icon.className = "run-icon";
    icon.appendChild(faIcon(icons[outcome] || "square"));
    const label = document.createElement("span");
    label.className = "run-label";
    label.textContent = `run ${cleaned}`;
    ln.append(icon, label);
    if (ts) {
      const time = document.createElement("span");
      time.className = "ts";
      time.textContent = fmtTime(ts);
      ln.appendChild(time);
    }
  } else if (kind !== "agent") {
    // A notice from the app (tool selection, a slow model call, the usage
    // summary): one quiet line, so the agent's own steps stay what you read.
    const message = document.createElement("span");
    message.className = "notice-text";
    message.textContent = cleaned;
    ln.appendChild(message);
    if (ts) {
      const time = document.createElement("span");
      time.className = "ts";
      time.textContent = fmtTime(ts);
      ln.appendChild(time);
    }
  } else if (sender === "Human" || sender === "System") {
    // The user's message and what the app wrapped around it: folded away.
    fillContextCard(ln, sender, cleaned, ts);
  } else {
    // Each agent message is one numbered step; the header carries the
    // step count and the time the step arrived.
    const head = document.createElement("div");
    head.className = "ln-head";
    // Numbered by its address (7.4: round 7, step 4) when the chat saved it,
    // the same number as the chat's margin; a count when it wasn't saved.
    let stepN;
    if (address) {
      stepN = buildAddressTag("step-n", address, null);
    } else {
      stepN = document.createElement("span");
      stepN.className = "step-n";
      stepN.textContent = `Step ${stepsEl.querySelectorAll(".ln.agent").length + 1}`;
    }
    head.appendChild(stepN);
    if (ts) {
      const time = document.createElement("span");
      time.className = "ts";
      time.textContent = fmtTime(ts);
      head.appendChild(time);
    }
    ln.appendChild(head);
    for (const seg of parseSegments(cleaned)) {
      lastSegType = seg.type;
      lastSegTool = null;
      if (seg.type === "execute") lastSegTool = findImportedTool(seg.text);
      const el = document.createElement("div");
      el.className = `seg seg-${seg.type}`;
      if (seg.type === "observation" && isTabular(seg.text)) {
        el.classList.add("tabular");
      }
      if (
        seg.type === "observation" &&
        /Traceback \(most recent call last\)|(?:^|\n)\s*[\w.]*(?:Error|Exception):/.test(seg.text)
      ) {
        el.classList.add("err"); // failures should jump out mid-scroll
        ln.classList.add("has-err");
      }
      const isObs = seg.type === "observation";
      if (SEG_LABELS[seg.type]) {
        const label = document.createElement("span");
        label.className = "seg-label";
        label.textContent = SEG_LABELS[seg.type];
        el.appendChild(label);
      }
      const body = document.createElement("div");
      body.className = "seg-body";
      if (isObs && /\b(NaN|None|nan|<NA>)\b/.test(seg.text)) {
        // Dim missing-value tokens so real data stands out in tables.
        for (const part of seg.text.split(/(\bNaN\b|\bNone\b|\bnan\b|<NA>)/)) {
          if (/^(NaN|None|nan|<NA>)$/.test(part)) {
            const dim = document.createElement("span");
            dim.className = "nan";
            dim.textContent = part;
            body.appendChild(dim);
          } else if (part) {
            body.appendChild(document.createTextNode(part));
          }
        }
      } else if (seg.type === "execute") {
        highlightCode(seg.text, body);
      } else {
        body.appendChild(document.createTextNode(seg.text));
      }
      el.appendChild(body);
      // Giant outputs (raw API JSON, molfiles) drown the trace — clamp
      // them behind an expander. Thinking/plan text is exempt: reasoning
      // models (gpt-5-mini etc.) routinely write long plans, and that's
      // exactly the content people open the trace panel to read — auto-
      // collapsing it defeats the point.
      if (seg.type !== "thought") clampWhenLong(el, seg.text, 1200, 25);
      ln.appendChild(el);
    }
    if (!ln.querySelector(".seg")) return; // header alone isn't worth a line
  }
  if (address) ln.dataset.address = address;
  // Other lines end with their address, after the time; an agent step
  // already has it as its heading.
  if (address && kind !== "agent") {
    const addr = buildAddressTag("addr", address, null);
    const time = ln.querySelector(".ts");
    if (time) time.after(addr);
    else ln.appendChild(addr);
  }
  // Follow the tail only if the user is already at (or near) the bottom;
  // if they've scrolled up to read something, don't yank them back down —
  // offer the "new output" pill instead.
  const nearBottom = nearBottomNow();
  // The live footer is only in the DOM during a run; replayed history
  // (loaded from a chat) appends at the end.
  const live = traceLive.parentNode === stepsEl;
  stepsEl.insertBefore(ln, live ? traceLive : null);
  if (live && lastSegType) setTraceStatus(buildProgressStatus(lastSegType, lastSegTool));
  if (nearBottom) stepsEl.scrollTop = stepsEl.scrollHeight;
  else jumpPill.hidden = false;
  if (ln.classList.contains("has-err")) updateErrCount();
}

// ---- all/errors tabs under the terminal ----
const errCountEl = document.getElementById("err-count");
function updateErrCount() {
  errCountEl.textContent = stepsEl.querySelectorAll(".ln.has-err").length;
}
document.querySelectorAll(".trace-tabs button[data-trace-filter]").forEach((btn) => {
  btn.addEventListener("click", () => {
    document
      .querySelectorAll(".trace-tabs button[data-trace-filter]")
      .forEach((b) => b.classList.remove("active"));
    btn.classList.add("active");
    traceEl.classList.toggle("filter-errors", btn.dataset.traceFilter === "errors");
    stepsEl.scrollTop = stepsEl.scrollHeight;
    if (traceEl.classList.contains("plain")) refreshPlainTrace();
  });
});

const copyTraceBtn = document.getElementById("copy-trace");
copyTraceBtn.addEventListener("click", async () => {
  // .innerText (not .textContent) so it naturally respects whatever the
  // active all/errors filter has hidden via CSS — hidden elements don't
  // contribute to innerText, no need to duplicate the filter logic here.
  // The folded context rows are hidden, so open them for the read: a copied
  // trace should still show what the agent was given.
  let traceText;
  if (traceEl.classList.contains("plain")) {
    traceText = plainStepsEl.textContent;
  } else {
    traceEl.classList.add("copying");
    traceText = stepsEl.innerText;
    traceEl.classList.remove("copying");
  }
  await copyToClipboard(traceText);
  copyTraceBtn.classList.add("copied");
  copyTraceBtn.replaceChildren(faIcon("check"), document.createTextNode(" copied"));
  setTimeout(() => {
    copyTraceBtn.classList.remove("copied");
    copyTraceBtn.replaceChildren(faIcon("copy"), document.createTextNode(" copy"));
  }, 1200);
});
// Plain text shows the same trace without colours or folding, ready to read
// or select. It follows the live trace while it's on.
const plainTraceBtn = document.getElementById("plain-trace");
const plainStepsEl = document.getElementById("steps-plain");

function refreshPlainTrace() {
  const wasAtBottom =
    plainStepsEl.scrollHeight - plainStepsEl.scrollTop - plainStepsEl.clientHeight < 60;
  // #steps is hidden in plain mode, and hidden elements give no innerText,
  // so show it for the read the same way the copy button opens folded rows.
  traceEl.classList.remove("plain");
  traceEl.classList.add("copying");
  const traceText = stepsEl.innerText;
  traceEl.classList.remove("copying");
  traceEl.classList.add("plain");
  plainStepsEl.textContent = traceText;
  if (wasAtBottom) {
    plainStepsEl.scrollTop = plainStepsEl.scrollHeight;
  }
}

const plainTraceObserver = new MutationObserver(() => refreshPlainTrace());

function setPlainTrace(on) {
  traceEl.classList.toggle("plain", on);
  plainTraceBtn.setAttribute("aria-pressed", String(on));
  if (on) {
    refreshPlainTrace();
    plainStepsEl.scrollTop = plainStepsEl.scrollHeight;
    plainTraceObserver.observe(stepsEl, { childList: true, subtree: true, characterData: true });
  } else {
    plainTraceObserver.disconnect();
    plainStepsEl.textContent = "";
  }
  try {
    localStorage.setItem("plainTrace", on ? "1" : "0");
  } catch {}
}

plainTraceBtn.addEventListener("click", () => setPlainTrace(!traceEl.classList.contains("plain")));
try {
  if (localStorage.getItem("plainTrace") === "1") setPlainTrace(true);
} catch {}

function traceEnd() {
  traceEl.classList.remove("running");
  traceLive.remove();
  hideThinking();
  stopElapsed();
}
document.getElementById("trace-btn").addEventListener("click", () =>
  traceEl.classList.toggle("open")
);
// Cmd+J on a Mac, Alt+J on Windows (VS Code's panel toggle), same split as the sidebar's B.
const traceKeyLabel = /Mac|iPhone|iPad/.test(navigator.platform) ? "⌘J" : "Alt+J";
document.getElementById("trace-btn").title = `Agent trace (${traceKeyLabel})`;
document.addEventListener("keydown", (e) => {
  const isTraceKey = e.code === "KeyJ" && (e.metaKey || e.altKey) && !e.ctrlKey && !e.shiftKey;
  if (!isTraceKey) return;
  e.preventDefault();
  traceEl.classList.toggle("open");
});
document.getElementById("close-trace").addEventListener("click", () =>
  traceEl.classList.remove("open")
);
// Esc closes whatever is on top, so the trace waits if a dialog or the chat
// list is open. Runs before their own Esc handlers, which are added later.
// Text inputs like chat rename use Esc to cancel, so they keep it too.
document.addEventListener("keydown", (e) => {
  if (e.key !== "Escape") return;
  if (e.target.tagName === "INPUT") return;
  if (confirmModalEl.classList.contains("show")) return;
  if (previewModal.classList.contains("show")) return;
  if (sidebar.classList.contains("open")) return;
  traceEl.classList.remove("open");
});

let currentChatId = null;

function setChatName(name) {
  chatNameEl.textContent = name || "";
  chatNameEl.title = name || "";
}

// ---- sidebar open/close ----
let focusBeforeSidebar = null;

function openSidebar() {
  sidebar.classList.add("open");
  backdrop.classList.add("show");
  // Leave the composer, so the number keys pick a chat instead of typing.
  focusBeforeSidebar = document.activeElement;
  document.activeElement?.blur();
  refreshChats();
}
function closeSidebar() {
  closeChatMenu();
  if (chatSearchEl.value) {
    chatSearchEl.value = "";
    applyChatFilter();
  }
  sidebar.classList.remove("open");
  backdrop.classList.remove("show");
  // Back to where the user was, unless closing already moved focus somewhere new.
  const focusIsLost = document.activeElement === document.body || sidebar.contains(document.activeElement);
  if (focusIsLost) focusBeforeSidebar?.focus();
  focusBeforeSidebar = null;
}
menuBtn.addEventListener("click", () =>
  sidebar.classList.contains("open") ? closeSidebar() : openSidebar()
);
backdrop.addEventListener("click", closeSidebar);
document.getElementById("close-sidebar").addEventListener("click", closeSidebar);

// ---- sidebar resize (width remembered across reloads) ----
const SIDEBAR_WIDTH_KEY = "sidebarWidth";
const SIDEBAR_MIN = 240;
const SIDEBAR_MAX = 480;
function setSidebarWidth(px) {
  const clamped = Math.min(SIDEBAR_MAX, Math.max(SIDEBAR_MIN, px));
  document.documentElement.style.setProperty("--sidebar-w", clamped + "px");
  return clamped;
}
try {
  const saved = Number(localStorage.getItem(SIDEBAR_WIDTH_KEY));
  if (saved) setSidebarWidth(saved);
} catch (_) {}
const resizeHandle = document.getElementById("sidebar-resize");
resizeHandle.addEventListener("pointerdown", (e) => {
  e.preventDefault();
  resizeHandle.setPointerCapture(e.pointerId);
  document.body.classList.add("resizing-sidebar");
});
resizeHandle.addEventListener("pointermove", (e) => {
  if (!resizeHandle.hasPointerCapture(e.pointerId)) return;
  setSidebarWidth(e.clientX);
});
resizeHandle.addEventListener("pointerup", (e) => {
  document.body.classList.remove("resizing-sidebar");
  const width = Math.round(sidebar.getBoundingClientRect().width);
  try { localStorage.setItem(SIDEBAR_WIDTH_KEY, String(width)); } catch (_) {}
});

// Show the shortcut that matches this platform (Cmd+B on Mac, Alt+B elsewhere).
const toggleKeyLabel = /Mac|iPhone|iPad/.test(navigator.platform) ? "⌘B" : "Alt+B";
document.querySelector(".toggle-hint").textContent = toggleKeyLabel;
menuBtn.title = `Chats (${toggleKeyLabel})`;
const newChatKeyLabel = /Mac|iPhone|iPad/.test(navigator.platform) ? "⌘N" : "Alt+N";
const headerNewChatBtn = document.getElementById("header-new-chat");
headerNewChatBtn.title = `New chat (${newChatKeyLabel})`;
headerNewChatBtn.addEventListener("click", () => newChatBtn.click());
// A dialog or the tour on top of the sidebar keeps the keyboard to itself.
function sidebarIsCovered() {
  if (confirmModalEl.classList.contains("show")) return true;
  if (previewModal.classList.contains("show")) return true;
  return document.getElementById("tour") !== null;
}
document.addEventListener("keydown", (e) => {
  if (sidebarIsCovered()) return;
  // Esc peels off the row menu first, leaving the sidebar open.
  if (e.key === "Escape" && chatMenu) {
    closeChatMenu({ returnFocus: true });
    return;
  }
  // Chat rename uses Esc to cancel, so the sidebar stays open for that one.
  if (e.key === "Escape" && e.target.tagName !== "INPUT") closeSidebar();
  // Cmd+B on a Mac, Alt+B on Windows. e.code, because Alt+B types a symbol on a Mac.
  const isToggleKey = e.code === "KeyB" && (e.metaKey || e.altKey) && !e.ctrlKey && !e.shiftKey;
  if (isToggleKey) {
    e.preventDefault();
    sidebar.classList.contains("open") ? closeSidebar() : openSidebar();
  }
  // Cmd+N on a Mac, Alt+N on Windows, from anywhere.
  const isNewChatKey = e.code === "KeyN" && (e.metaKey || e.altKey) && !e.ctrlKey && !e.shiftKey;
  if (isNewChatKey && !e.repeat) {
    e.preventDefault();
    newChatBtn.click();
  }
  // With the sidebar open, N starts a new chat and 1-9 opens that chat, newest first.
  const isTyping = e.target.matches?.("input, textarea, [contenteditable]");
  const hasModifier = e.metaKey || e.altKey || e.ctrlKey;
  if (sidebar.classList.contains("open") && !isTyping && !hasModifier && !e.repeat) {
    if (e.key === "n" || e.key === "N") newChatBtn.click();
    if (e.key === "/") {
      e.preventDefault();
      chatSearchEl.focus();
    }
    if (/^[1-9]$/.test(e.key)) {
      const chatId = chatShortcutIds[Number(e.key) - 1];
      if (chatId) selectChat(chatId);
    }
  }
});

// ---- chat list ----
const CHAT_SHORTCUT_COUNT = 9;
let chatShortcutIds = [];
const chatSearchEl = document.getElementById("chat-search");

// Hides the rows whose title doesn't match the search, and any date group left
// empty. The number keys then open the visible rows, top to bottom.
function applyChatFilter() {
  const query = chatSearchEl.value.trim().toLowerCase();
  chatShortcutIds = [];
  chatListEl.querySelector(".no-matches")?.remove();
  let groupHeading = null;
  let groupHasVisibleRow = false;
  let visibleCount = 0;
  for (const li of chatListEl.children) {
    if (li.classList.contains("chat-group")) {
      if (groupHeading) groupHeading.hidden = !groupHasVisibleRow;
      groupHeading = li;
      groupHasVisibleRow = false;
      continue;
    }
    if (!li.dataset.chatId) continue;
    const title = li.querySelector(".chat-title")?.textContent.toLowerCase() || "";
    const matches = title.includes(query);
    li.hidden = !matches;
    if (!matches) continue;
    groupHasVisibleRow = true;
    visibleCount += 1;
    if (chatShortcutIds.length < CHAT_SHORTCUT_COUNT) {
      chatShortcutIds.push(li.dataset.chatId);
      li.title = `Press ${chatShortcutIds.length} to open`;
    } else {
      li.removeAttribute("title");
    }
  }
  if (groupHeading) groupHeading.hidden = !groupHasVisibleRow;
  if (query && visibleCount === 0) {
    const empty = document.createElement("li");
    empty.className = "empty no-matches";
    empty.textContent = "No chats match.";
    chatListEl.appendChild(empty);
  }
}

chatSearchEl.addEventListener("input", applyChatFilter);
chatSearchEl.addEventListener("keydown", (e) => {
  if (e.key === "Escape") {
    // First Esc clears the search, the next one leaves the box.
    if (chatSearchEl.value) {
      chatSearchEl.value = "";
      applyChatFilter();
    } else {
      chatSearchEl.blur();
    }
  }
  if (e.key === "Enter" && chatShortcutIds.length > 0) selectChat(chatShortcutIds[0]);
});

async function refreshChats() {
  try {
    const res = await fetch("/api/chats");
    if (!res.ok) throw new Error(`server returned HTTP ${res.status}`);
    const { chats } = await res.json();
    // The rows are about to be rebuilt, and the menu belongs to one of them.
    closeChatMenu();
    chatListEl.innerHTML = "";
    chatShortcutIds = [];
    if (!chats || chats.length === 0) {
      chatListEl.innerHTML = '<li class="empty">No chats yet</li>';
      return;
    }
    // Pinned chats come first under their own heading; the rest keep their date groups.
    const pinnedChats = [];
    const otherChats = [];
    for (const chat of chats) {
      if (chat.pinned) pinnedChats.push(chat);
      else otherChats.push(chat);
    }
    const orderedChats = pinnedChats.concat(otherChats);
    let currentGroup = null;
    for (const chat of orderedChats) {
      const group = chat.pinned ? "Pinned" : chatDateGroup(chat.updated);
      if (group !== currentGroup) {
        currentGroup = group;
        const heading = document.createElement("li");
        heading.className = "chat-group";
        heading.textContent = group;
        chatListEl.appendChild(heading);
      }
      const row = chatRow(chat);
      chatListEl.appendChild(row);
      if (chat.id === currentChatId) setChatName(chat.title);
    }
    applyChatFilter();
  } catch (err) {
    // A network-level failure (server unreachable) throws a generic
    // "Failed to fetch" here — distinguish that from a real HTTP error so
    // the message actually points at the right thing to check.
    const detail = err instanceof TypeError
      ? "can't reach the server. Is it still running?"
      : err.message || String(err);
    chatShortcutIds = [];
    chatListEl.innerHTML = `<li class="empty">Could not load chats: ${detail}</li>`;
  }
}

function relativeTime(ts) {
  const s = Math.max(0, Date.now() / 1000 - ts);
  if (s < 60) return "just now";
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
  if (s < 86400 * 7) return `${Math.floor(s / 86400)}d ago`;
  return new Date(ts * 1000).toLocaleDateString();
}

// Chats arrive newest first, so each group only needs a heading where it starts.
function chatDateGroup(ts) {
  const startOfToday = new Date().setHours(0, 0, 0, 0) / 1000;
  if (ts >= startOfToday) return "Today";
  if (ts >= startOfToday - 86400) return "Yesterday";
  if (ts >= startOfToday - 86400 * 7) return "Previous 7 days";
  if (ts >= startOfToday - 86400 * 30) return "Previous 30 days";
  return "Older";
}

function chatRow(chat) {
  const li = document.createElement("li");
  li.tabIndex = 0;
  li.dataset.chatId = chat.id;
  if (chat.id === currentChatId) {
    li.classList.add("active");
    li.setAttribute("aria-current", "true");
  }

  const meta = document.createElement("span");
  meta.className = "chat-meta";
  const title = document.createElement("span");
  title.className = "chat-title";
  title.textContent = chat.title;
  title.title = chat.title;
  const time = document.createElement("span");
  time.className = "chat-time";
  time.textContent = relativeTime(chat.updated).replace(/ ago$/, "");
  if (chat.pinned) {
    const pinIcon = document.createElement("i");
    pinIcon.className = "fa-solid fa-thumbtack chat-pin";
    pinIcon.setAttribute("aria-label", "Pinned");
    meta.append(pinIcon);
  }
  meta.append(title, time);

  const moreBtn = document.createElement("button");
  moreBtn.className = "chat-more";
  moreBtn.title = "More options";
  moreBtn.setAttribute("aria-label", `More options for ${chat.title}`);
  moreBtn.setAttribute("aria-haspopup", "menu");
  moreBtn.innerHTML = '<i class="fa-solid fa-ellipsis"></i>';
  moreBtn.addEventListener("click", (e) => {
    e.stopPropagation();
    toggleChatMenu(moreBtn, li, chat, meta);
  });

  li.append(meta, moreBtn);
  li.addEventListener("click", () => selectChat(chat.id));
  li.addEventListener("contextmenu", (event) => {
    if (event.target.closest("input")) return; // renaming: the text box keeps its own menu
    event.preventDefault();
    event.stopPropagation();
    toggleChatMenu(moreBtn, li, chat, meta, pointerOf(event));
  });
  li.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && e.target === li) selectChat(chat.id);
  });
  return li;
}

// One row menu at a time: { element, anchor, row }, or null when none is open.
let chatMenu = null;

function closeChatMenu({ returnFocus = false } = {}) {
  if (!chatMenu) return;
  const { element, anchor, row } = chatMenu;
  chatMenu = null;
  element.remove();
  row.classList.remove("menu-open");
  if (returnFocus) anchor.focus();
}

function chatMenuItem(label, iconClass, onChoose) {
  const item = document.createElement("button");
  item.setAttribute("role", "menuitem");
  const icon = document.createElement("i");
  icon.className = `fa-solid ${iconClass}`;
  item.append(icon, label);
  item.addEventListener("click", (e) => {
    e.stopPropagation();
    closeChatMenu();
    onChoose();
  });
  return item;
}

async function setChatPinned(chat, pinned) {
  await fetch(`/api/chats/${chat.id}`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ pinned }),
  });
  refreshChats();
}

async function deleteChat(chat) {
  const confirmed = await confirmModal(`Delete "${chat.title}"?`, { title: "Delete chat?" });
  if (!confirmed) return;
  await fetch(`/api/chats/${chat.id}`, { method: "DELETE" });
  if (chat.id === currentChatId) startNewChat();
  refreshChats();
}

// The menu hangs off the sidebar rather than the row, so the scrolling list can't clip it.
function positionChatMenu(menu, anchor, point = null) {
  const gap = 4;
  const sidebarBox = sidebar.getBoundingClientRect();
  if (point) {
    const left = Math.min(point.x, sidebarBox.right - menu.offsetWidth - gap);
    let top = point.y;
    if (top + menu.offsetHeight > sidebarBox.bottom) top = point.y - menu.offsetHeight;
    menu.style.top = `${top - sidebarBox.top}px`;
    menu.style.left = `${left - sidebarBox.left}px`;
    return;
  }
  const anchorBox = anchor.getBoundingClientRect();
  const fitsBelow = anchorBox.bottom + gap + menu.offsetHeight <= sidebarBox.bottom;
  const viewportTop = fitsBelow ? anchorBox.bottom + gap : anchorBox.top - gap - menu.offsetHeight;
  menu.style.top = `${viewportTop - sidebarBox.top}px`;
  menu.style.left = `${anchorBox.right - sidebarBox.left - menu.offsetWidth}px`;
}

function toggleChatMenu(anchor, li, chat, metaEl, point = null) {
  const wasOpenHere = chatMenu !== null && chatMenu.anchor === anchor;
  closeChatMenu();
  if (wasOpenHere && !point) return;

  const menu = document.createElement("div");
  menu.id = "chat-menu";
  menu.setAttribute("role", "menu");
  const pinLabel = chat.pinned ? "Unpin" : "Pin";
  const pinIconClass = chat.pinned ? "fa-thumbtack-slash" : "fa-thumbtack";
  const pinItem = chatMenuItem(pinLabel, pinIconClass, () => setChatPinned(chat, !chat.pinned));
  const renameItem = chatMenuItem("Rename", "fa-pen", () => startRename(li, chat, metaEl));
  const deleteItem = chatMenuItem("Delete", "fa-trash", () => deleteChat(chat));
  deleteItem.classList.add("chat-delete");
  const items = [pinItem, renameItem, deleteItem];
  menu.append(...items);
  menu.addEventListener("click", (e) => e.stopPropagation());
  menu.addEventListener("keydown", (e) => {
    if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
    e.preventDefault();
    const step = e.key === "ArrowDown" ? 1 : -1;
    const index = items.indexOf(document.activeElement);
    const next = (index + step + items.length) % items.length;
    items[next].focus();
  });

  sidebar.appendChild(menu);
  positionChatMenu(menu, anchor, point);
  li.classList.add("menu-open");
  chatMenu = { element: menu, anchor, row: li, rowTop: li.getBoundingClientRect().top };
  pinItem.focus({ preventScroll: true });
}

document.addEventListener("click", () => closeChatMenu());
chatListEl.addEventListener("scroll", () => {
  if (!chatMenu) return;
  const moved = Math.abs(chatMenu.row.getBoundingClientRect().top - chatMenu.rowTop);
  if (moved > 4) closeChatMenu();
});

function startRename(li, chat, metaEl) {
  const input = document.createElement("input");
  input.value = chat.title;
  li.replaceChild(input, metaEl);
  li.classList.add("renaming");
  input.focus();
  input.select();
  let finished = false;
  const done = async (save) => {
    // Rebuilding the list blurs the input, which would otherwise save a cancelled edit.
    if (finished) return;
    finished = true;
    const title = input.value.trim();
    if (save && title && title !== chat.title) {
      await fetch(`/api/chats/${chat.id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ title }),
      });
    }
    refreshChats();
  };
  input.addEventListener("keydown", (e) => {
    if (e.key === "Enter") done(true);
    if (e.key === "Escape") done(false);
  });
  input.addEventListener("blur", () => done(true));
  input.addEventListener("click", (e) => e.stopPropagation());
}

// Copies text to the clipboard, falling back to the old select-and-copy
// trick when the Clipboard API is unavailable (non-secure context, no
// permission) rather than silently doing nothing.
async function copyToClipboard(text) {
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.style.position = "fixed";
    ta.style.opacity = "0";
    document.body.appendChild(ta);
    ta.select();
    try {
      document.execCommand("copy");
    } catch {
      /* nothing more we can do */
    }
    ta.remove();
  }
}

// ---- messages ----
// Builds a Font Awesome <i> element — vendored locally (app/static/
// fontawesome/), not loaded from a CDN, so icons still render offline.
function faIcon(cls) {
  const i = document.createElement("i");
  i.className = `fa-solid fa-${cls}`;
  return i;
}

// Returns a fa-* class name (without the "fa-" prefix) for a file's icon,
// by extension.
function fileIconClass(name) {
  const ext = name.split(".").pop().toLowerCase();
  if (["csv", "tsv", "xlsx", "xls"].includes(ext)) return "file-csv";
  if (["png", "jpg", "jpeg", "gif", "svg", "tif", "tiff"].includes(ext)) return "image";
  if (["fa", "fasta", "fastq", "fq", "vcf", "bam", "sam", "bed", "gff"].includes(ext)) return "dna";
  if (["pdf"].includes(ext)) return "file-pdf";
  if (["html", "htm"].includes(ext)) return "globe";
  if (["zip", "gz", "tar", "bz2"].includes(ext)) return "file-zipper";
  return "file";
}

function formatFileSize(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

// Inline preview vs download-only per extension — text-ish/image/pdf types
// render in the in-app preview modal; anything else (zips, binaries)
// should just download since the browser can't show it usefully anyway.
const FASTA_EXT = ["fasta", "fa", "faa", "fna", "fas"];
const VIEWABLE_EXT = new Set([
  "csv", "tsv", "txt", "json", "md", "markdown", "log", ...FASTA_EXT,
  "png", "jpg", "jpeg", "gif", "svg", "pdf", "html", "htm",
]);

// ---- saving a run's output files into User Files ----
// Outputs belong to the run that made them. "Save to app" copies one into
// User Files, where any chat can attach it and it can be tagged. The keys are
// `${task_id}/${path}` of outputs that already have a copy there, learned from
// the file list (see refreshFiles), so a button can start out as "Saved".
const savedOutputKeys = new Set();
const SAVE_BUTTON_STATES = ["idle", "saving", "saved", "failed"];

function outputKey(f) {
  return `${f.task_id}/${f.path}`;
}

function paintSaveButton(button, state) {
  const looks = {
    idle: ["folder-plus", button.idleLabel, "Copy into User Files so any chat can use it"],
    saving: ["spinner", "Saving…", ""],
    saved: ["floppy-disk", "Saved to app", "In User Files. Click to open it"],
    failed: ["triangle-exclamation", "Retry save", "Couldn't save. Click to try again"],
  };
  const [iconName, label, tip] = looks[state];
  for (const name of SAVE_BUTTON_STATES) button.classList.remove(name);
  button.classList.add(state);
  button.disabled = state === "saving";
  button.title = tip;
  if (button.compact) {
    // Icon only (a file's row in Outputs); the label is for screen readers.
    button.setAttribute("aria-label", label);
    button.replaceChildren(faIcon(iconName));
  } else {
    button.replaceChildren(faIcon(iconName), document.createTextNode(label));
  }
}

// Brings every save button in line with the saved set.
function syncSaveButtons() {
  for (const button of document.querySelectorAll(".save-app-btn")) {
    if (button.classList.contains("saving")) continue;
    let allSaved = true;
    for (const f of button.outputFiles) {
      if (!savedOutputKeys.has(outputKey(f))) allSaved = false;
    }
    if (allSaved) paintSaveButton(button, "saved");
    else if (!button.classList.contains("failed")) paintSaveButton(button, "idle");
  }
}

// The User Files name of an output's saved copy, or null if there isn't one.
function libraryNameOfOutput(f) {
  if (!f) return null;
  for (const file of allFiles) {
    if (file.task_id === f.task_id && file.origin_path === f.path) return file.name;
  }
  return null;
}

async function saveOutputsToApp(button) {
  if (button.classList.contains("saved")) {
    const savedName = libraryNameOfOutput(button.outputFiles[0]);
    if (savedName) showInUserFiles(savedName);
    else activateTab("files");
    return;
  }
  const pending = [];
  for (const f of button.outputFiles) {
    if (!savedOutputKeys.has(outputKey(f))) pending.push({ task_id: f.task_id, path: f.path });
  }
  paintSaveButton(button, "saving");
  try {
    const res = await fetch("/api/files/from-outputs", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ files: pending, chat_id: currentChatId }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
    for (const entry of data.saved) savedOutputKeys.add(`${entry.task_id}/${entry.path}`);
  } catch (err) {
    paintSaveButton(button, "failed");
    button.title = `Couldn't save: ${err.message || err}`;
    return;
  }
  paintSaveButton(button, "idle"); // the sync below turns it to "saved" if everything is
  await refreshFiles(); // so the Files tab and the other buttons agree
  syncSaveButtons();
}

// A labelled button that saves `outputFiles` (normalized {task_id, path, ...}).
function buildSaveToAppButton(outputFiles, label = "Save to app", compact = false) {
  const button = document.createElement("button");
  button.type = "button";
  button.className = compact ? "save-app-btn compact" : "save-app-btn";
  button.compact = compact;
  button.outputFiles = outputFiles;
  button.idleLabel = label;
  button.addEventListener("click", () => saveOutputsToApp(button));
  let allSaved = true;
  for (const f of outputFiles) {
    if (!savedOutputKeys.has(outputKey(f))) allSaved = false;
  }
  paintSaveButton(button, allSaved ? "saved" : "idle");
  return button;
}

// ---- the files under an answer ----
// One slim row per file. Past a few, the rest fold away behind "Show more".
const FILES_SHOWN_BEFORE_COLLAPSE = 4;

function setMessageFilesFolded(box, folded) {
  box.classList.toggle("folded", folded);
  box.querySelector(".msg-files-fold").setAttribute("aria-expanded", folded ? "false" : "true");
}

function buildMessageFiles(files) {
  const entries = [];
  for (const file of files) entries.push(normalizeOutputFile(file));

  const box = document.createElement("div");
  box.className = "msg-files";

  // The fold bar: a chevron, the count and every file name on one line.
  // Folded, it's all that shows; clicking it opens or shuts the list.
  const fold = document.createElement("button");
  fold.type = "button";
  fold.className = "msg-files-fold";
  fold.setAttribute("aria-expanded", "true");
  const chevron = faIcon("chevron-down");
  chevron.classList.add("msg-files-chevron");
  const foldCount = document.createElement("span");
  foldCount.className = "msg-files-fold-count";
  foldCount.textContent = entries.length === 1 ? "1 file" : `${entries.length} files`;
  const foldNames = document.createElement("span");
  foldNames.className = "msg-files-fold-names";
  const names = [];
  for (const entry of entries) names.push(entry.name);
  foldNames.textContent = names.join(", ");
  foldNames.title = names.join("\n");
  fold.append(chevron, foldCount, foldNames);
  fold.addEventListener("click", () => setMessageFilesFolded(box, !box.classList.contains("folded")));
  box.appendChild(fold);

  const rows = document.createElement("ul");
  rows.className = "output-rows";
  appendOutputTree(rows, entries);
  // Past the first few top-level rows (folders and loose files), the rest
  // fold away behind "Show more", along with everything inside them.
  let topLevelCount = 0;
  let pastLimit = false;
  for (const row of rows.children) {
    const depth = Number(row.style.getPropertyValue("--depth")) || 0;
    if (depth === 0) {
      topLevelCount++;
      pastLimit = topLevelCount > FILES_SHOWN_BEFORE_COLLAPSE;
    }
    if (pastLimit) row.classList.add("extra");
  }
  box.appendChild(rows);

  const hiddenCount = topLevelCount - FILES_SHOWN_BEFORE_COLLAPSE;
  if (hiddenCount > 0) {
    box.classList.add("collapsed");
    const more = document.createElement("button");
    more.type = "button";
    more.className = "msg-files-more";
    const setLabel = () => {
      more.textContent = box.classList.contains("collapsed") ? `Show ${hiddenCount} more` : "Show fewer";
    };
    more.addEventListener("click", () => {
      box.classList.toggle("collapsed");
      setLabel();
    });
    setLabel();
    box.appendChild(more);
  }
  return box;
}

// Minimal CSV/TSV split — good enough for the well-formed exports this
// app generates itself; doesn't attempt full RFC 4180 quoting edge cases.
function renderDelimited(text, delim) {
  const rows = text.replace(/\r\n?/g, "\n").split("\n").filter((l) => l.length);
  const box = document.createElement("div");
  const table = document.createElement("table");
  box.appendChild(table);
  rows.slice(0, 500).forEach((row, i) => {
    const tr = document.createElement("tr");
    for (const cell of row.split(delim)) {
      const el = document.createElement(i === 0 ? "th" : "td");
      el.textContent = cell;
      tr.appendChild(el);
    }
    table.appendChild(tr);
  });
  if (rows.length > 500) {
    const note = document.createElement("div");
    note.className = "preview-loading";
    note.textContent = `Showing first 500 of ${rows.length} rows. Download for the full file.`;
    box.appendChild(note);
  }
  return box;
}

// A FASTA file is records: a ">" header line, then the sequence over one or
// more lines. Shows a count, then each header above its joined sequence.
const FASTA_MAX_RECORDS = 200;
function parseFasta(text) {
  const records = [];
  let current = null;
  for (const rawLine of text.replace(/\r\n?/g, "\n").split("\n")) {
    const line = rawLine.trim();
    if (line.startsWith(">")) {
      current = { header: line.slice(1).trim(), sequence: "" };
      records.push(current);
    } else if (line && current) {
      current.sequence += line;
    }
  }
  return records;
}

function renderFasta(text) {
  const records = parseFasta(text);
  const box = document.createElement("div");
  if (records.length === 0) {
    box.className = "preview-loading";
    box.textContent = "No FASTA records found: a record starts with a line beginning with \">\".";
    return box;
  }

  let totalLength = 0;
  for (const record of records) totalLength += record.sequence.length;
  const summary = document.createElement("div");
  summary.className = "fasta-summary";
  const noun = records.length === 1 ? "sequence" : "sequences";
  summary.textContent = `${records.length.toLocaleString()} ${noun} · ${totalLength.toLocaleString()} residues`;
  box.appendChild(summary);

  for (const record of records.slice(0, FASTA_MAX_RECORDS)) {
    const header = document.createElement("div");
    header.className = "fasta-header";
    const headerText = document.createElement("span");
    headerText.textContent = record.header || "(no name)";
    const length = document.createElement("span");
    length.className = "fasta-length";
    length.textContent = `${record.sequence.length.toLocaleString()} long`;
    header.append(headerText, length);

    const sequence = document.createElement("div");
    sequence.className = "fasta-seq";
    sequence.textContent = record.sequence;
    box.append(header, sequence);
  }
  if (records.length > FASTA_MAX_RECORDS) {
    const note = document.createElement("div");
    note.className = "preview-loading";
    note.textContent = `Showing first ${FASTA_MAX_RECORDS} of ${records.length.toLocaleString()} sequences. Download for the full file.`;
    box.appendChild(note);
  }
  return box;
}

// Stands where the View button would be for a file the preview can't show,
// so the buttons stay in columns and it's clear why there's no preview.
function buildNoPreviewButton(fileName) {
  const button = document.createElement("button");
  button.type = "button";
  button.className = "msg-file-btn no-preview";
  button.disabled = true;
  button.title = `${fileName} can't be previewed. Download it to open it`;
  button.setAttribute("aria-label", `${fileName} can't be previewed`);
  button.replaceChildren(faIcon("eye"));
  return button;
}

function closePreview() {
  previewModal.classList.remove("show");
  previewBody.innerHTML = "";
}

// Generic confirm modal for destructive actions — resolves true/false.
// Only one can be open at a time, which is all this app ever needs.
let _confirmResolve = null;
function confirmModal(message, { title = "Delete file?", confirmLabel = "Delete" } = {}) {
  confirmTitleEl.textContent = title;
  confirmMessageEl.textContent = message;
  confirmOkBtn.textContent = confirmLabel;
  confirmModalEl.classList.add("show");
  return new Promise((resolve) => {
    _confirmResolve = resolve;
  });
}
function _settleConfirm(result) {
  confirmModalEl.classList.remove("show");
  if (_confirmResolve) {
    _confirmResolve(result);
    _confirmResolve = null;
  }
}
confirmCancelBtn.addEventListener("click", () => _settleConfirm(false));
confirmOkBtn.addEventListener("click", () => _settleConfirm(true));
confirmModalEl.addEventListener("click", (e) => {
  if (e.target === confirmModalEl) _settleConfirm(false); // backdrop click
});
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape" && confirmModalEl.classList.contains("show")) _settleConfirm(false);
});

function openPreview(f, options = {}) {
  const viewUrl = `/api/tasks/${f.task_id}/outputs/${f.path
    .split("/")
    .map(encodeURIComponent)
    .join("/")}`;
  return showPreview(viewUrl, f.name, f.path || f.name, options);
}

// The modal for any file the server can send: a run's output or a User File.
// An image that fits the preview to start with. Scroll or pinch zooms
// around the pointer, dragging pans, double-click goes back to fit.
function buildZoomableImage(src) {
  const view = document.createElement("div");
  view.className = "zoom-view";
  const img = document.createElement("img");
  img.src = src;
  img.draggable = false;
  view.appendChild(img);
  const hint = document.createElement("div");
  hint.className = "zoom-hint";
  hint.textContent = "Scroll to zoom · drag to move · double-click to fit";
  view.appendChild(hint);

  let scale = 1;
  let x = 0;
  let y = 0;
  const MIN_SCALE = 1;
  const MAX_SCALE = 12;

  function apply() {
    img.style.transform = `translate(${x}px, ${y}px) scale(${scale})`;
    view.classList.toggle("zoomed", scale > 1);
    hint.textContent = scale > 1
      ? `${Math.round(scale * 100)}% · double-click to fit`
      : "Scroll to zoom · drag to move · double-click to fit";
    showHint();
  }

  // The hint only shows while zooming or panning, then fades out.
  let hintTimer = null;
  function showHint() {
    hint.classList.add("visible");
    clearTimeout(hintTimer);
    hintTimer = setTimeout(() => hint.classList.remove("visible"), 900);
  }

  function reset() {
    scale = 1;
    x = 0;
    y = 0;
    apply();
  }

  // Keeps the image from being dragged out of sight.
  function clampPan() {
    const box = view.getBoundingClientRect();
    const maxX = (img.offsetWidth * scale - box.width) / 2;
    const maxY = (img.offsetHeight * scale - box.height) / 2;
    x = Math.min(Math.max(x, -Math.max(maxX, 0)), Math.max(maxX, 0));
    y = Math.min(Math.max(y, -Math.max(maxY, 0)), Math.max(maxY, 0));
  }

  view.addEventListener("wheel", (event) => {
    event.preventDefault();
    // A trackpad pinch arrives as a wheel event with ctrlKey and small deltas.
    const step = event.ctrlKey ? 0.01 : 0.0015;
    const factor = Math.exp(-event.deltaY * step);
    const newScale = Math.min(Math.max(scale * factor, MIN_SCALE), MAX_SCALE);
    // Zoom around the pointer: keep the point under it in place.
    const box = view.getBoundingClientRect();
    const px = event.clientX - box.left - box.width / 2;
    const py = event.clientY - box.top - box.height / 2;
    const ratio = newScale / scale;
    x = px - (px - x) * ratio;
    y = py - (py - y) * ratio;
    scale = newScale;
    clampPan();
    apply();
  }, { passive: false });

  let dragStart = null;
  view.addEventListener("pointerdown", (event) => {
    if (scale <= 1) return;
    view.setPointerCapture(event.pointerId);
    dragStart = { px: event.clientX, py: event.clientY, x, y };
    view.classList.add("dragging");
  });
  view.addEventListener("pointermove", (event) => {
    if (!dragStart) return;
    x = dragStart.x + event.clientX - dragStart.px;
    y = dragStart.y + event.clientY - dragStart.py;
    clampPan();
    apply();
  });
  function endDrag() {
    dragStart = null;
    view.classList.remove("dragging");
  }
  view.addEventListener("pointerup", endDrag);
  view.addEventListener("pointercancel", endDrag);

  view.addEventListener("dblclick", (event) => {
    if (scale > 1) {
      reset();
      return;
    }
    // Zoom in to 3x on the spot that was double-clicked.
    const box = view.getBoundingClientRect();
    const px = event.clientX - box.left - box.width / 2;
    const py = event.clientY - box.top - box.height / 2;
    scale = 3;
    x = -px * 2;
    y = -py * 2;
    clampPan();
    apply();
  });

  return view;
}

// side: open as a drawer on the right instead of a centred card.
async function showPreview(viewUrl, fileName, label, { side = false } = {}) {
  previewModal.classList.toggle("side", side);
  previewIcon.replaceChildren(faIcon(fileIconClass(fileName)));
  previewName.textContent = label;
  previewDownload.href = `${viewUrl}?dl=1`;
  previewDownload.download = fileName;
  previewBody.innerHTML = '<div class="preview-loading">Loading…</div>';
  previewModal.classList.add("show");
  const content = await buildPreviewContent(viewUrl, fileName);
  previewBody.replaceChildren(content);
}

// What a preview shows for one file: the modal and the Files page's
// preview pane both use it.
async function buildPreviewContent(viewUrl, fileName) {
  const ext = fileName.split(".").pop().toLowerCase();

  if (["png", "jpg", "jpeg", "gif", "svg"].includes(ext)) {
    return buildZoomableImage(viewUrl);
  }
  if (ext === "pdf") {
    const frame = document.createElement("iframe");
    frame.src = viewUrl;
    return frame;
  }

  try {
    const res = await fetch(viewUrl);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const text = await res.text();
    if (ext === "csv") return renderDelimited(text, ",");
    if (ext === "tsv") return renderDelimited(text, "\t");
    if (FASTA_EXT.includes(ext)) return renderFasta(text);
    if (ext === "json") {
      const pre = document.createElement("pre");
      try {
        pre.textContent = JSON.stringify(JSON.parse(text), null, 2);
      } catch {
        pre.textContent = text;
      }
      return pre;
    }
    if (["md", "markdown"].includes(ext)) return buildMarkdownFileBody(text, viewUrl);
    if (["html", "htm"].includes(ext)) {
      const frame = document.createElement("iframe");
      // Agent-written HTML is untrusted (it can embed fetched or uploaded
      // data). Scripts may run, for interactive plots, but without
      // allow-same-origin the frame gets an opaque origin: it can't read
      // this page, its token, or call /api/* as the app.
      frame.sandbox = "allow-scripts";
      frame.srcdoc = text;
      return frame;
    }
    const pre = document.createElement("pre");
    pre.textContent = text;
    return pre;
  } catch (err) {
    return el("div", "preview-error", `Couldn't load preview: ${err.message || err}`);
  }
}

previewClose.addEventListener("click", closePreview);
previewModal.addEventListener("click", (e) => {
  if (e.target === previewModal) closePreview(); // click on the backdrop
});
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape" && previewModal.classList.contains("show")) closePreview();
});

// ---- outputs tray: every file any run in this chat has produced, in one
// place, instead of hunting through individual messages for it. ----
let chatOutputFiles = []; // {name, path, size, task_id, prompt, ts}
let lastUserPrompt = "";

function resetOutputTray() {
  chatCitations = [];
  renderCitations();
  chatOutputFiles = [];
  viewerChoice = null; // a new chat starts back on its newest index.html
  renderOutputTray();
  renderViewer();
}

// Chats saved by a Windows server before paths were normalized store
// "figures\\a.png"; every URL and label here assumes "/".
function normalizeOutputFile(f) {
  return f.path && f.path.includes("\\") ? { ...f, path: f.path.replaceAll("\\", "/") } : f;
}

// `address` is the answer the files came with, like 14.7.12.
function registerOutputFiles(files, prompt, ts, address = null) {
  if (!files || !files.length) return;
  const seen = new Set(chatOutputFiles.map((f) => `${f.task_id}/${f.path}`));
  for (const f of files.map(normalizeOutputFile)) {
    const key = `${f.task_id}/${f.path}`;
    if (seen.has(key)) continue;
    seen.add(key);
    chatOutputFiles.push({ ...f, prompt: prompt || "", ts: ts || Date.now() / 1000, address });
  }
  renderOutputTray();
  renderViewer();
}

// ---- viewer: renders a webpage the agent generated, by URL (not srcdoc)
// so its relative CSS/JS/images resolve against the run's output folder.
// Defaults to the newest index.html in the chat (else the newest .html);
// once the user picks a page it sticks until that chat is left. Markdown
// files are fetched and rendered in place instead of framed. ----
const viewerPageEl = document.getElementById("viewer-page");
const viewerFrame = document.getElementById("viewer-frame");
const viewerEmpty = document.getElementById("viewer-empty");
const viewerOpen = document.getElementById("viewer-open");
const viewerReload = document.getElementById("viewer-reload");
const viewerMarkdown = document.getElementById("viewer-md");
let viewerMarkdownUrl = null; // the .md file currently rendered, if any
let viewerChoice = null; // `${task_id}/${path}` the user picked, or null = auto

function outputFileUrl(f) {
  return `/api/tasks/${encodeURIComponent(f.task_id)}/outputs/${f.path
    .split("/").map(encodeURIComponent).join("/")}`;
}

function isMarkdownFile(f) {
  return /\.(md|markdown)$/i.test(f.name);
}

async function showMarkdownFile(url) {
  viewerMarkdownUrl = url;
  let text;
  try {
    const response = await fetch(url);
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    text = await response.text();
  } catch (err) {
    if (viewerMarkdownUrl !== url) return;
    viewerMarkdown.textContent = `Couldn't load this file (${err.message}).`;
    return;
  }
  if (viewerMarkdownUrl !== url) return; // the user moved on while it loaded
  viewerMarkdown.replaceChildren(buildMarkdownFileBody(text, url));
}

// A Markdown file's text, rendered; plain text if it can't be. `url` is
// where the file came from.
function buildMarkdownFileBody(text, url) {
  const body = renderMarkdown(text, []);
  if (!body) {
    const plain = document.createElement("pre");
    plain.textContent = text;
    return plain;
  }
  // Relative images and links point into the run's output folder.
  for (const image of body.querySelectorAll("img[src]")) {
    image.src = new URL(image.getAttribute("src"), new URL(url, location.href)).href;
  }
  for (const link of body.querySelectorAll("a[href]")) {
    link.href = new URL(link.getAttribute("href"), new URL(url, location.href)).href;
  }
  return body;
}

function renderViewer() {
  const pages = chatOutputFiles
    .filter((f) => /\.html?$/i.test(f.name) || isMarkdownFile(f))
    .sort((a, b) => b.ts - a.ts);
  const hasPages = pages.length > 0;
  viewerEmpty.hidden = hasPages;
  viewerFrame.hidden = !hasPages;
  viewerMarkdown.hidden = true;
  viewerPageEl.disabled = viewerReload.disabled = !hasPages;
  viewerOpen.setAttribute("aria-disabled", String(!hasPages));
  if (!hasPages) {
    viewerPageEl.replaceChildren(option("", "No pages yet"));
    viewerOpen.removeAttribute("href");
    if (viewerFrame.getAttribute("src")) viewerFrame.removeAttribute("src");
    viewerMarkdownUrl = null;
    viewerMarkdown.replaceChildren();
    return;
  }

  const key = (f) => `${f.task_id}/${f.path}`;
  const fallback = pages.find((f) => /(^|\/)index\.html?$/i.test(f.path)) || pages[0];
  const selected = pages.find((f) => key(f) === viewerChoice) || fallback;

  viewerPageEl.replaceChildren(
    ...pages.map((f) => {
      const when = new Date(f.ts * 1000).toLocaleString([], {
        month: "short", day: "numeric", hour: "2-digit", minute: "2-digit",
      });
      const opt = option(key(f), `${f.path} · ${when}`);
      opt.title = f.prompt || f.path;
      return opt;
    }),
  );
  viewerPageEl.value = key(selected);

  const url = outputFileUrl(selected);
  viewerOpen.href = url;
  if (isMarkdownFile(selected)) {
    viewerFrame.hidden = true;
    viewerMarkdown.hidden = false;
    if (viewerFrame.getAttribute("src")) viewerFrame.removeAttribute("src");
    if (viewerMarkdownUrl !== url) showMarkdownFile(url);
    return;
  }
  viewerMarkdownUrl = null;
  // Only navigate when the page changed, so new outputs arriving mid-run
  // don't reload (and reset) the page being looked at.
  if (viewerFrame.getAttribute("src") !== url) viewerFrame.src = url;
}

viewerPageEl.addEventListener("change", () => {
  viewerChoice = viewerPageEl.value;
  renderViewer();
});
viewerReload.addEventListener("click", () => {
  if (viewerMarkdownUrl) {
    showMarkdownFile(viewerMarkdownUrl);
    return;
  }
  const url = viewerFrame.getAttribute("src");
  if (url) viewerFrame.src = url; // reassigning the same URL reloads it
});
renderViewer(); // empty state until a chat's outputs load

let visibleOutputFiles = []; // whatever renderOutputTray last showed — what "Download all" zips

function renderOutputTray() {
  outputBadgeEl.textContent = chatOutputFiles.length || "";
  const term = outputSearchEl.value.trim().toLowerCase();
  const visible = chatOutputFiles
    .filter((f) => !term || f.name.toLowerCase().includes(term) || f.prompt.toLowerCase().includes(term)
      || (f.address || "").includes(term))
    .sort((a, b) => b.ts - a.ts);
  visibleOutputFiles = visible;
  refreshAnswerOutputItems();
  renderRhsFilePreviewer();

  outputDownloadAllBtn.disabled = visible.length === 0;
  outputDownloadAllBtn.textContent =
    visible.length === chatOutputFiles.length
      ? `Download all${visible.length ? ` (${visible.length})` : ""}`
      : `Download shown (${visible.length})`;

  // Rebuilt each render so it covers whatever is shown, unless a save is
  // still running, which would lose its spinner.
  const currentSaveAll = outputSaveAllEl.firstChild;
  if (!currentSaveAll || !currentSaveAll.classList.contains("saving")) {
    if (visible.length) {
      const label = visible.length === chatOutputFiles.length ? "Save all to app" : "Save shown to app";
      outputSaveAllEl.replaceChildren(buildSaveToAppButton(visible, label));
    } else {
      outputSaveAllEl.replaceChildren();
    }
  }

  outputCountEl.textContent = chatOutputFiles.length
    ? `${visible.length} of ${chatOutputFiles.length} files`
    : "";

  outputListEl.innerHTML = "";
  if (!chatOutputFiles.length) {
    outputListEl.innerHTML = '<li class="empty">No files generated in this chat yet</li>';
    return;
  }
  if (!visible.length) {
    outputListEl.innerHTML = '<li class="empty">No files match your search</li>';
    return;
  }
  // One group per answer the files came with, newest first: its address and
  // question once, then a slim row per file.
  const groups = new Map();
  for (const f of visible) {
    const key = f.address || f.task_id;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(f);
  }
  for (const files of groups.values()) {
    const first = files[0];
    const group = document.createElement("li");
    group.className = "output-group";
    const head = document.createElement("div");
    head.className = "output-group-head";
    if (first.address) head.appendChild(buildAddressLink(first.address));
    const question = document.createElement("span");
    question.className = "output-group-question";
    question.textContent = first.prompt || "Earlier run";
    question.title = first.prompt || "";
    const count = document.createElement("span");
    count.className = "output-group-count";
    count.textContent = `${files.length} file${files.length === 1 ? "" : "s"}`;
    head.append(question, count);
    const rows = document.createElement("ul");
    rows.className = "output-rows";
    appendOutputTree(rows, files);
    group.append(head, rows);
    outputListEl.appendChild(group);
  }
}

// Rebuilds the output rows under answers, so their saved and attached state
// and preview highlight match the Outputs tab's.
function refreshAnswerOutputItems() {
  for (const old of document.querySelectorAll(".msg-files .output-item")) {
    const fresh = buildOutputFileItem(old.outputFile);
    fresh.style.setProperty("--depth", old.style.getPropertyValue("--depth"));
    if (old.classList.contains("extra")) fresh.classList.add("extra");
    // Keep it hidden under a folded folder, or the folder shows shut over visible files.
    if (old.classList.contains("folder-hidden")) fresh.classList.add("folder-hidden");
    old.replaceWith(fresh);
  }
}

function outputKey(f) {
  return `${f.task_id}/${f.path}`;
}

// Clicking a row opens it in the viewer, and clicking it again closes it.
function toggleOutputPreview(f) {
  toggleViewer({ kind: "output", file: f, list: "outputs" });
}

// ---- the rhs-file-previewer: one drawer on the right for every file list ----
// It holds an exact reference to its file, so it stays open across tabs and
// chats until it's closed:
//   { kind: "library", name, list }  a User File, by name
//   { kind: "output", file, list }   a run's output, by task_id and path
// `list` is where it was opened ("files", "attachments" or "outputs").
const VIEWER_KEY = "rhsFilePreviewer";
const VIEWER_WIDTH_KEY = "rhsFilePreviewerWidth";
const viewerEl = document.getElementById("rhs-file-previewer");
// The body is kept while the same file stays open, so it isn't refetched.
const viewerBody = { bodyName: null, bodyEl: null };
let viewerRef = null;

function viewedLibraryName() {
  if (viewerRef === null || viewerRef.kind !== "library") return null;
  return viewerRef.name;
}

function viewedOutputKey() {
  if (viewerRef === null || viewerRef.kind !== "output") return null;
  return outputKey(viewerRef.file);
}

function viewerRefKey(ref) {
  if (ref.kind === "output") return outputKey(ref.file);
  return ref.name;
}

function saveViewerRef() {
  try {
    if (viewerRef === null) localStorage.removeItem(VIEWER_KEY);
    else localStorage.setItem(VIEWER_KEY, JSON.stringify(viewerRef));
  } catch {
    /* blocked storage: the viewer starts shut next time */
  }
}

function restoreViewer() {
  let saved = null;
  try {
    saved = localStorage.getItem(VIEWER_KEY);
    const width = Number(localStorage.getItem(VIEWER_WIDTH_KEY));
    if (width > 0) document.documentElement.style.setProperty("--viewer-width", `${width}px`);
  } catch {
    /* blocked storage: no file is open */
  }
  if (!saved) return;
  try {
    const ref = JSON.parse(saved);
    if (ref && (ref.kind === "library" || ref.kind === "output")) viewerRef = ref;
  } catch {
    // Saved before the viewer was shared: a User File's bare name.
    viewerRef = { kind: "library", name: saved, list: "files" };
  }
}

function openViewer(ref) {
  viewerRef = ref;
  if (viewedLibraryName() !== tagEditingName) tagEditingName = null;
  saveViewerRef();
  renderViewerLists();
}

function toggleViewer(ref) {
  const isOpen = viewerRef !== null && viewerRef.kind === ref.kind && viewerRefKey(viewerRef) === viewerRefKey(ref);
  if (isOpen) closeViewer();
  else openViewer(ref);
}

function closeViewer() {
  viewerRef = null;
  tagEditingName = null;
  saveViewerRef();
  renderViewerLists();
}

// Every list marks the open file's row, so all of them redraw.
function renderViewerLists() {
  renderFileList();
  renderAttachmentsTab();
  renderOutputTray();
}

// The Outputs tab's files in the order its rows show them: grouped by
// answer, newest first, then each group as a folder tree (appendOutputTree).
function outputsInDisplayOrder() {
  const groups = new Map();
  for (const f of visibleOutputFiles) {
    const key = f.address || f.task_id;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(f);
  }
  // Files in a folded folder aren't shown, so the arrow keys skip them.
  const ordered = [];
  for (const files of groups.values()) {
    for (const f of [...files].sort(compareOutputPaths)) {
      if (!isInFoldedOutputFolder(f)) ordered.push(f);
    }
  }
  return ordered;
}

// The keys of a list's files, in the order it shows them.
function viewerListKeys(list) {
  const keys = [];
  if (list === "files") {
    for (const file of visibleFiles) keys.push(file.name);
  } else if (list === "attachments") {
    for (const name of attachedNamesInOrder()) keys.push(name);
  } else {
    for (const f of outputsInDisplayOrder()) keys.push(outputKey(f));
  }
  return keys;
}

function viewerRefAt(list, index) {
  if (list === "outputs") return { kind: "output", file: outputsInDisplayOrder()[index], list: list };
  return { kind: "library", name: viewerListKeys(list)[index], list: list };
}

// Up and down step through a list, from the open file when it's in it.
function stepViewer(list, step) {
  const keys = viewerListKeys(list);
  if (keys.length === 0) return;
  const index = viewerRef === null ? -1 : keys.indexOf(viewerRefKey(viewerRef));
  let next = index + step;
  if (index === -1) next = step > 0 ? 0 : keys.length - 1;
  if (next < 0 || next >= keys.length) return;
  openViewer(viewerRefAt(list, next));
  for (const row of document.querySelectorAll(".panel.active .previewing")) {
    row.scrollIntoView({ block: "nearest" });
  }
}

// Enter opens the viewed file large.
function openViewerLarge() {
  if (viewerRef === null) return;
  if (viewerRef.kind === "output") {
    const f = viewerRef.file;
    if (VIEWABLE_EXT.has(f.name.split(".").pop().toLowerCase())) openPreview(f);
    return;
  }
  const file = fileByName(viewerRef.name);
  if (file) openLibraryFile(file);
}

// The User File the viewer's file is, or null: a library file itself, or
// a run's output once it's saved to the app.
function viewedUserFile() {
  if (viewerRef === null) return null;
  if (viewerRef.kind === "library") return fileByName(viewerRef.name);
  const savedName = savedNameOfOutput(viewerRef.file);
  if (savedName === null) return null;
  return fileByName(savedName);
}

// The viewed file's User Files name, also when it was opened as an output.
function viewedUserFileName() {
  const file = viewedUserFile();
  if (file === null) return null;
  return file.name;
}

// Whether `f` is the run output the viewed User File was saved from.
function isViewedSavedOutput(f) {
  const name = viewedUserFileName();
  return name !== null && savedNameOfOutput(f) === name;
}

// The run output a User File was saved from, when it's in this chat.
function outputOfUserFile(file) {
  if (!file.task_id) return null;
  for (const f of chatOutputFiles) {
    if (f.task_id === file.task_id && f.path === file.origin_path) return f;
  }
  return null;
}

function noValue() {
  return document.createTextNode("—");
}

// A greyed-out stand-in, so every file gets the same row of buttons.
function disabledPaneButton(icon, label, reason) {
  const button = buildPaneButton(icon, label, () => {});
  button.disabled = true;
  button.title = reason;
  return button;
}

// The viewer shows the same buttons and details for every file, wherever
// it was opened from. What a file doesn't have is greyed out or "—".
function viewerPane() {
  if (viewerRef === null) return null;
  const output = viewerRef.kind === "output" ? viewerRef.file : null;
  const userFile = viewedUserFile();
  if (output === null && userFile === null) return null; // not loaded yet, or deleted

  let name;
  let title;
  let url;
  let key;
  let openLarge;
  let downloadUrl;
  if (output !== null) {
    name = output.name;
    title = output.path || output.name;
    url = outputFileUrl(output);
    key = outputKey(output);
    openLarge = () => openPreview(output);
    downloadUrl = `${url}?dl=1`;
  } else {
    name = userFile.name;
    title = userFile.name;
    url = libraryFileUrl(userFile.name);
    key = userFile.name;
    openLarge = () => openLibraryFile(userFile);
    downloadUrl = null;
  }

  const actions = [];
  actions.push(buildOpenLargeButton(name, openLarge));
  actions.push(buildPaneButton("download", "Download", () => {
    if (downloadUrl === null) {
      downloadFile(userFile);
      return;
    }
    const link = document.createElement("a");
    link.href = downloadUrl;
    link.download = name;
    link.click();
  }));
  if (output !== null) actions.push(buildSaveToAppButton([output], "Save to app"));
  else actions.push(buildAlreadySavedButton());
  const notSaved = "Save it to the app first";
  if (userFile !== null) {
    actions.push(buildAttachButton(userFile.name));
    actions.push(buildPaneButton("folder-open", "Show in User Files", () => showInUserFiles(userFile.name)));
    // Rename, move, tags, copy and delete, from the same menu as a row's ⋯.
    const more = buildPaneButton("ellipsis", "More", (event) => {
      event.stopPropagation();
      openFileMenu(more, fileMenuItems(userFile));
    });
    more.setAttribute("aria-haspopup", "menu");
    actions.push(more);
  } else {
    actions.push(disabledPaneButton("paperclip", "Attach", notSaved));
    actions.push(disabledPaneButton("folder-open", "Show in User Files", notSaved));
    actions.push(disabledPaneButton("ellipsis", "More", notSaved));
  }

  // A saved output shows its User File's details, so the same file reads
  // the same from every list.
  let address;
  let author;
  let folder;
  let source;
  let question;
  let original;
  let size;
  let added;
  if (userFile === null) {
    const outputFolder = (output.path || "").slice(0, (output.path || "").lastIndexOf("/") + 1);
    address = buildPreviewAddress({ address: output.address, source: "chat" });
    author = buildAuthorValue(output.agent);
    folder = [document.createTextNode(outputFolder || "Top of the run's folder")];
    source = [document.createTextNode("Made in this chat")];
    size = formatFileSize(output.size);
    added = new Date(output.ts * 1000).toLocaleString();
  } else {
    address = buildPreviewAddress(userFile);
    author = buildAuthorValue(userFile.author);
    folder = [document.createTextNode(userFile.folder)];
    source = buildPreviewSource(userFile);
    size = formatFileSize(userFile.size);
    added = new Date(userFile.added * 1000).toLocaleString();
  }
  let questionOutput = output;
  if (questionOutput === null) questionOutput = outputOfUserFile(userFile);
  if (questionOutput !== null) question = document.createTextNode(questionOutput.prompt || "Earlier run");
  else question = noValue();
  if (userFile !== null && userFile.derived_from) original = buildPreviewOriginal(userFile);
  else original = [noValue()];
  let tags = [noValue()];
  if (userFile !== null) tags = buildPreviewTags(userFile);
  const isAttached = userFile !== null && attached.has(userFile.name);

  const facts = [
    buildPreviewFact("Address", ...address),
    buildPreviewFact("Author", author),
    buildPreviewFact("Folder", ...folder),
    buildPreviewFact("Source", ...source),
    buildPreviewFact("Question", question),
    buildPreviewFact("Status", document.createTextNode(fileStatusText(userFile !== null, isAttached))),
    buildPreviewFact("Original", ...original),
    buildPreviewFact("Size", document.createTextNode(size)),
    buildPreviewFact("Added", document.createTextNode(added)),
    buildPreviewFact("Tags", ...tags),
  ];

  return { name: name, title: title, url: url, key: key, actions: actions, facts: facts };
}

function renderRhsFilePreviewer() {
  const pane = viewerPane();
  viewerEl.hidden = pane === null;
  document.body.classList.toggle("viewer-open", pane !== null);
  if (pane === null) {
    viewerBody.bodyName = null;
    viewerBody.bodyEl = null;
    viewerEl.replaceChildren();
    return;
  }
  const keys = viewerListKeys(viewerRef.list);
  const list = viewerRef.list;
  fillPreviewPane(viewerEl, pane, viewerBody, {
    onClose: closeViewer,
    position: { index: keys.indexOf(viewerRefKey(viewerRef)), count: keys.length, onStep: (step) => stepViewer(list, step) },
    resizable: true,
  });
}

viewerEl.addEventListener("contextmenu", (event) => {
  if (event.target.closest(".pane-body, input")) return;
  const file = viewedUserFile();
  if (!file) return;
  event.preventDefault();
  openFileMenu(viewerEl, fileMenuItems(file), pointerOf(event));
});

// The viewer sits under the sticky header, so it needs the header's height.
function measureHeader() {
  const header = document.querySelector("header");
  document.documentElement.style.setProperty("--header-height", `${header.offsetHeight}px`);
}
measureHeader();
window.addEventListener("resize", measureHeader);

// The User Files name a run's output was saved under, or null.
function savedNameOfOutput(f) {
  for (const file of allFiles) {
    if (file.task_id === f.task_id && file.origin_path === f.path) return file.name;
  }
  return null;
}

// Words for the preview pane's Status line.
function fileStatusText(isSaved, isAttached) {
  const saved = isSaved ? "Saved to User Files" : "Not saved to User Files";
  const attachedText = isAttached ? "attached to this chat" : "not attached to this chat";
  return `${saved}, ${attachedText}`;
}

// Folders before files at each level, then by name, so a folder's files
// follow its row.
function compareOutputPaths(a, b) {
  const partsA = (a.path || a.name).split("/");
  const partsB = (b.path || b.name).split("/");
  const shared = Math.min(partsA.length, partsB.length);
  for (let i = 0; i < shared; i++) {
    if (partsA[i] === partsB[i]) continue;
    const aIsFolder = i < partsA.length - 1;
    const bIsFolder = i < partsB.length - 1;
    if (aIsFolder !== bIsFolder) return aIsFolder ? -1 : 1;
    return partsA[i].localeCompare(partsB[i]);
  }
  return partsA.length - partsB.length;
}

// A folder's row in a file tree; right-click for what can be done to all
// the files under it (`files`, at every depth).
function buildOutputFolderRow(folderName, depth, folderPath, files) {
  const li = document.createElement("li");
  li.className = "output-folder";
  li.style.setProperty("--depth", depth);
  li.title = folderPath + "/";
  li.foldKey = outputFolderKey(files[0], folderPath);
  li.setAttribute("role", "button");
  li.tabIndex = 0;
  li.setAttribute("aria-expanded", "true");
  li.addEventListener("click", () => setOutputFolderFolded(li, !li.classList.contains("folded")));
  li.addEventListener("keydown", (event) => {
    if (event.key !== "Enter" && event.key !== " ") return;
    event.preventDefault();
    event.stopPropagation();
    setOutputFolderFolded(li, !li.classList.contains("folded"));
  });
  li.addEventListener("contextmenu", (event) => {
    event.preventDefault();
    openFileMenu(li, outputFolderMenuItems(li, folderPath, files), pointerOf(event));
  });
  const chevron = faIcon("chevron-down");
  chevron.classList.add("output-folder-chevron");
  const icon = document.createElement("span");
  icon.className = "output-icon";
  icon.appendChild(faIcon("folder"));
  const name = document.createElement("span");
  name.className = "output-name";
  name.textContent = folderName;
  const count = document.createElement("span");
  count.className = "output-folder-count";
  count.textContent = files.length;
  li.append(chevron, icon, name, count);
  return li;
}

// A folder row's menu: download, save or attach everything under it, fold it, copy its path.
function outputFolderMenuItems(folderRow, folderPath, files) {
  const count = files.length === 1 ? "1 file" : `${files.length} files`;
  const items = [];
  items.push(menuButton("download", `Download folder (${count})`, () => downloadOutputFolder(folderPath, files)));
  let allSaved = true;
  for (const f of files) {
    if (!savedOutputKeys.has(outputKey(f))) allSaved = false;
  }
  if (!allSaved) {
    items.push(menuButton("folder-plus", `Save folder to app (${count})`, () => saveOutputsToApp(buildSaveToAppButton(files))));
  }
  const folded = folderRow.classList.contains("folded");
  items.push(menuButton(folded ? "chevron-down" : "chevron-up", folded ? "Expand folder" : "Collapse folder",
    () => setOutputFolderFolded(folderRow, !folded)));
  items.push(menuButton("copy", "Copy path", () => copyToClipboard(folderPath + "/")));
  return items;
}

// Output folders start folded; these are the ones opened, by run and path,
// so they stay open when the lists redraw. Every copy of a folder (Outputs
// tab, under the answer) opens and folds together.
const openedOutputFolders = new Set();

function isOutputFolderFolded(key) {
  return !openedOutputFolders.has(key);
}

function outputFolderKey(f, folderPath) {
  return `${f.task_id}/${folderPath}`;
}

function setOutputFolderFolded(folderRow, folded) {
  if (folded) openedOutputFolders.delete(folderRow.foldKey);
  else openedOutputFolders.add(folderRow.foldKey);
  for (const row of document.querySelectorAll(".output-folder")) {
    if (row.foldKey === folderRow.foldKey) applyOutputFolderFold(row);
  }
}

// Hides the rows under a folder row (the rows after it that sit deeper)
// while it or a folder inside it is folded.
function applyOutputFolderFold(folderRow) {
  const folded = isOutputFolderFolded(folderRow.foldKey);
  folderRow.classList.toggle("folded", folded);
  folderRow.setAttribute("aria-expanded", String(!folded));
  const depth = Number(folderRow.style.getPropertyValue("--depth")) || 0;
  let row = folderRow.nextElementSibling;
  const hiddenBelow = [];
  while (row && (Number(row.style.getPropertyValue("--depth")) || 0) > depth) {
    hiddenBelow.push(row);
    row = row.nextElementSibling;
  }
  for (const below of hiddenBelow) below.classList.toggle("folder-hidden", folded);
  // Unfolding shows the rows again, except under a folder inside that's still folded.
  if (!folded) {
    for (const below of hiddenBelow) {
      if (below.classList.contains("output-folder") && isOutputFolderFolded(below.foldKey)) applyOutputFolderFold(below);
    }
  }
}

// Whether a file's row is hidden by a folded folder above it.
function isInFoldedOutputFolder(f) {
  const folders = (f.path || f.name).split("/").slice(0, -1);
  for (let depth = 1; depth <= folders.length; depth++) {
    if (isOutputFolderFolded(outputFolderKey(f, folders.slice(0, depth).join("/")))) return true;
  }
  return false;
}

// The folder's files as one zip, named after the folder.
async function downloadOutputFolder(folderPath, files) {
  const entries = [];
  for (const f of files) entries.push({ task_id: f.task_id, path: f.path });
  try {
    const res = await fetch("/api/outputs/zip", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ files: entries }),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const blobUrl = URL.createObjectURL(await res.blob());
    const zipName = folderPath.split("/").pop() || "outputs";
    clickDownload(blobUrl, `${zipName}.zip`);
  } catch (err) {
    addMessage("assistant", `Couldn't download ${folderPath}/: ${err.message || err}`, true);
  }
}

// Fills a list with files as an indented tree: a row per folder at every
// depth, then its files under it. Returns the file rows in order.
function appendOutputTree(listEl, files) {
  const sorted = [...files].sort(compareOutputPaths);
  const fileRows = [];
  let openFolders = [];
  for (const f of sorted) {
    const folders = (f.path || f.name).split("/").slice(0, -1);
    let same = 0;
    while (same < openFolders.length && same < folders.length && openFolders[same] === folders[same]) same++;
    for (let depth = same; depth < folders.length; depth++) {
      const folderPath = folders.slice(0, depth + 1).join("/");
      const inFolder = [];
      for (const other of sorted) {
        if ((other.path || other.name).startsWith(folderPath + "/")) inFolder.push(other);
      }
      listEl.appendChild(buildOutputFolderRow(folders[depth], depth, folderPath, inFolder));
    }
    openFolders = folders;
    const row = buildOutputFileItem(f);
    row.style.setProperty("--depth", folders.length);
    listEl.appendChild(row);
    fileRows.push(row);
  }
  // Outermost first, so a folded parent hides everything under it.
  for (const folderRow of listEl.querySelectorAll(".output-folder")) {
    if (isOutputFolderFolded(folderRow.foldKey)) applyOutputFolderFold(folderRow);
  }
  return fileRows;
}

// The agents that write outputs, by the key the server records on each file
// (biomni_runner._record_authors). Files from before that have no tag.
const OUTPUT_AGENTS = {
  task: { key: "task", label: "Task", icon: "flask" },
  preprocess: { key: "preprocess", label: "Preprocessing", icon: "filter" },
  assay: { key: "assay", label: "Assay", icon: "microscope" },
  review: { key: "review", label: "Review", icon: "scale-balanced" },
  revision: { key: "revision", label: "Revision", icon: "pen-line" },
};

function agentOfOutput(f) {
  return OUTPUT_AGENTS[f.agent] || null;
}

// The viewer's Author line: the agent's tag for an agent key, the person
// (with a person icon) for anything else, "Not recorded" when unknown.
function buildAuthorValue(author) {
  if (!author) return document.createTextNode("Not recorded");
  const agent = OUTPUT_AGENTS[author];
  if (agent) return buildAgentTag(agent);
  const person = document.createElement("span");
  person.className = "agent-tag author-human";
  person.title = `Uploaded by ${author}`;
  person.append(faIcon("user"), document.createTextNode(author));
  return person;
}

// A small tag naming the agent that wrote a file.
function buildAgentTag(agent) {
  const tag = document.createElement("span");
  tag.className = `agent-tag agent-${agent.key}`;
  tag.title = `Written by the ${agent.label.toLowerCase()} agent`;
  tag.append(faIcon(agent.icon), document.createTextNode(agent.label));
  return tag;
}

// One output file as a row: icon, path, saved/attached status, size, and its
// view, download, save and attach buttons. Used in the Outputs tab and under
// each answer.
function buildOutputFileItem(f) {
  const li = document.createElement("li");
  li.className = "output-item";
  li.outputFile = f;
  li.dataset.key = outputKey(f);
  if (outputKey(f) === viewedOutputKey() || isViewedSavedOutput(f)) li.classList.add("previewing");
  const icon = document.createElement("span");
  icon.className = "output-icon";
  icon.appendChild(faIcon(fileIconClass(f.name)));
  const name = document.createElement("span");
  name.className = "output-name";
  // Just the file name: the agent tag says which stage folder it's in, and the full path is on hover.
  name.textContent = f.name;
  name.title = f.path || f.name;
  const size = document.createElement("span");
  size.className = "output-size";
  size.textContent = formatFileSize(f.size);
  const savedName = savedNameOfOutput(f);
  const isAttached = savedName !== null && attached.has(savedName);
  li.append(icon, name);
  const agent = agentOfOutput(f);
  if (agent) li.appendChild(buildAgentTag(agent));
  li.append(size);

  const ext = f.name.split(".").pop().toLowerCase();
  if (VIEWABLE_EXT.has(ext)) {
    const view = document.createElement("button");
    view.className = "msg-file-btn";
    view.title = `View ${f.name}`;
    view.replaceChildren(faIcon("eye"));
    view.addEventListener("click", () => toggleOutputPreview(f));
    li.appendChild(view);
  } else {
    li.appendChild(buildNoPreviewButton(f.name));
  }
  li.addEventListener("click", (event) => {
    if (event.target.closest("button, a")) return;
    toggleOutputPreview(f);
  });
  const url = `/api/tasks/${f.task_id}/outputs/${f.path.split("/").map(encodeURIComponent).join("/")}`;
  const download = document.createElement("a");
  download.className = "msg-file-btn";
  download.href = `${url}?dl=1`;
  download.download = f.name;
  download.title = `Download ${f.name}`;
  download.replaceChildren(faIcon("download"));
  li.appendChild(download);
  const save = buildSaveToAppButton([f], "Save to app", true);
  li.appendChild(save);
  li.appendChild(buildOutputAttachButton(f, save, isAttached));

  // Off for now: a ⋯ button that opens the same menu as a right-click.
  // const more = document.createElement("button");
  // more.type = "button";
  // more.className = "file-more";
  // more.title = "More actions";
  // more.setAttribute("aria-label", `More actions for ${f.name}`);
  // more.setAttribute("aria-haspopup", "menu");
  // more.appendChild(faIcon("ellipsis"));
  // more.addEventListener("click", (event) => {
  //   event.stopPropagation();
  //   openFileMenu(more, outputMenuItems(f, download, save));
  // });
  // li.appendChild(more);
  li.addEventListener("contextmenu", (event) => {
    event.preventDefault();
    openFileMenu(li, outputMenuItems(f, download, save), pointerOf(event));
  });
  return li;
}

// The same menu as a file in the Files tab (attachmentMenuItems), with Save
// to app in place of Show in User Files until the output is saved. `download` and `save` are the
// row's own buttons, so the menu's Download and Save to app do what they do.
function outputMenuItems(f, download, save) {
  const items = [];
  const ext = f.name.split(".").pop().toLowerCase();
  if (VIEWABLE_EXT.has(ext)) {
    items.push(menuButton("eye", "Preview", () => toggleOutputPreview(f)));
    items.push(menuButton("expand", "Open large", () => openPreview(f)));
  }
  items.push(menuButton("download", "Download", () => download.click()));
  const savedName = savedNameOfOutput(f);
  if (savedName !== null) {
    items.push(menuButton("folder-open", "Show in User Files", () => showInUserFiles(savedName)));
  } else if (!savedOutputKeys.has(outputKey(f))) {
    items.push(menuButton("folder-plus", "Save to app", () => save.click()));
  }
  // Only a User File can be attached, so an unsaved output is saved first.
  if (savedName !== null && attached.has(savedName)) {
    items.push(menuButton("link-slash", "Detach from this chat", () => {
      toggleAttached([savedName], false);
      renderOutputTray();
    }));
  } else {
    items.push(menuButton("paperclip", "Attach to this chat", () => attachOutput(f, save)));
  }
  if (f.address) {
    items.push(menuButton("arrow-right", `Go to answer ${f.address}`, () => openAddress(f.address)));
  }
  items.push(menuButton("copy", "Copy name", () => copyToClipboard(f.name)));
  return items;
}

// The row's last button: attaches the output (saving it first if needed),
// or detaches it when it's already attached.
function buildOutputAttachButton(f, save, isAttached) {
  const attach = document.createElement("button");
  attach.type = "button";
  attach.className = "msg-file-btn output-attach";
  attach.classList.toggle("on", isAttached);
  attach.title = isAttached ? `Detach ${f.name} from this chat` : `Attach ${f.name} to this chat`;
  attach.replaceChildren(faIcon("paperclip"));
  attach.addEventListener("click", () => {
    if (isAttached) {
      toggleAttached([savedNameOfOutput(f)], false);
      renderOutputTray();
      return;
    }
    attachOutput(f, save);
  });
  return attach;
}

// Saves an output to User Files if it isn't there yet, then attaches it.
// `save` is the row's Save to app button, so it shows the saving.
async function attachOutput(f, save) {
  if (savedNameOfOutput(f) === null) await saveOutputsToApp(save);
  const savedName = savedNameOfOutput(f);
  if (savedName === null) return; // the save failed; the button says so
  toggleAttached([savedName], true);
  renderOutputTray();
}
outputSearchEl.addEventListener("input", renderOutputTray);

outputDownloadAllBtn.addEventListener("click", async () => {
  if (!visibleOutputFiles.length) return;
  const original = outputDownloadAllBtn.textContent;
  outputDownloadAllBtn.disabled = true;
  outputDownloadAllBtn.textContent = "Saving…";
  let savedMessage = null;
  try {
    const res = await fetch("/api/outputs/save", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        files: visibleOutputFiles.map((f) => ({ task_id: f.task_id, path: f.path })),
      }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
    savedMessage = `Saved ${data.count} file${data.count === 1 ? "" : "s"} to ${data.folder}`;
  } catch (err) {
    savedMessage = `Save failed: ${err.message || err}`;
  } finally {
    outputDownloadAllBtn.disabled = visibleOutputFiles.length === 0;
    outputDownloadAllBtn.textContent = original;
  }
  outputCountEl.textContent = savedMessage;
});

// ---- Markdown answers ----
// Agent answers can repeat text from fetched pages or uploaded files, so only
// structural tags survive. Images and embeds are left out on purpose: a remote
// image would load by itself and could carry data out in its URL.
const MARKDOWN_SANITIZE_CONFIG = {
  ALLOWED_TAGS: [
    "p", "br", "hr", "h1", "h2", "h3", "h4", "h5", "h6",
    "strong", "em", "del", "code", "pre", "blockquote", "sup", "sub",
    "ul", "ol", "li", "table", "thead", "tbody", "tr", "th", "td", "a",
  ],
  ALLOWED_ATTR: ["href", "title", "align", "start"],
};

// Raw HTML tags the sanitizer would keep, written with no attributes. Agents
// use these on purpose, as in "10<sup>-5</sup>".
const KEPT_RAW_HTML_TAG = /^<\/?(sup|sub|br|strong|em|del|code)\s*\/?>$/i;

function escapeHtml(text) {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

function createMarkdownParser() {
  if (!window.marked || !window.DOMPurify) return null;
  const parser = new window.marked.Marked({ gfm: true, breaks: true });
  parser.use({
    renderer: {
      // Images aren't allowed through, so keep their description in the text.
      image(token) {
        return token.text;
      },
      // Anything else shaped like a tag is text: "<NA>" is a pandas value and
      // "x<y and z>w" is a comparison. Left as HTML, the sanitizer would
      // delete it and silently change what the answer says.
      html(token) {
        const rawHtml = token.text;
        if (KEPT_RAW_HTML_TAG.test(rawHtml.trim())) return rawHtml;
        const escapedHtml = escapeHtml(rawHtml);
        if (token.block) return `<p>${escapedHtml}</p>`;
        return escapedHtml;
      },
      // Inside a raw tag like <code>, marked leaves text unescaped, so
      // "<code>a<b</code>" would lose its end the same way.
      text(token) {
        if (token.escaped && !token.tokens) return escapeHtml(token.text);
        return false; // false = the default renderer
      },
      // The sanitizer removes <input>, which would make done and not-done
      // steps look the same.
      checkbox(token) {
        if (token.checked) return "☑ ";
        return "☐ ";
      },
    },
    tokenizer: {
      // Only ~~double~~ tildes strike through. Answers often say "~5 kDa to
      // ~10 kDa", which single-tilde strikethrough would mangle.
      del(source) {
        if (source.startsWith("~~")) return false; // false = the default tokenizer
        return undefined; // not a strikethrough
      },
    },
  });
  return parser;
}
const markdownParser = createMarkdownParser();

function outputFileUrl(file) {
  const encodedParts = [];
  for (const part of file.path.split("/")) {
    encodedParts.push(encodeURIComponent(part));
  }
  return `/api/tasks/${file.task_id}/outputs/${encodedParts.join("/")}`;
}

function createFileLink(file, label) {
  const extension = file.name.split(".").pop().toLowerCase();
  if (VIEWABLE_EXT.has(extension)) {
    const previewButton = document.createElement("button");
    previewButton.className = "msg-file-link";
    previewButton.title = `View ${file.name}`;
    previewButton.textContent = label;
    previewButton.addEventListener("click", () => openPreview(file));
    return previewButton;
  }
  const downloadLink = document.createElement("a");
  downloadLink.className = "msg-file-link";
  downloadLink.href = `${outputFileUrl(file)}?dl=1`;
  downloadLink.download = file.name;
  downloadLink.title = `Download ${file.name}`;
  downloadLink.textContent = label;
  return downloadLink;
}

// Turns output file names mentioned in the answer's prose into links.
function linkFileNames(container, files) {
  const fileByLabel = new Map();
  for (const rawFile of files) {
    const file = normalizeOutputFile(rawFile);
    if (file.path) fileByLabel.set(file.path, file);
    if (!fileByLabel.has(file.name)) fileByLabel.set(file.name, file);
  }
  if (fileByLabel.size === 0) return;

  // Longest first, so "figures/a.png" wins over "a.png".
  const labels = [...fileByLabel.keys()];
  labels.sort((first, second) => second.length - first.length);
  const escapedLabels = [];
  for (const label of labels) {
    escapedLabels.push(label.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  }
  const labelPattern = new RegExp(
    `(?<![\\w./-])(?:${escapedLabels.join("|")})(?![\\w-]|\\.\\w)`,
    "g"
  );

  // Inline code that is exactly a file's name, like `data-report.md`, links too.
  for (const codeEl of container.querySelectorAll("code")) {
    if (codeEl.closest("pre, a")) continue;
    const file = fileByLabel.get(codeEl.textContent);
    if (!file) continue;
    const link = createFileLink(file, "");
    link.replaceChildren(codeEl.cloneNode(true));
    codeEl.replaceWith(link);
  }

  // Collected first: replacing nodes during the walk would derail it.
  const textNodes = [];
  const walker = document.createTreeWalker(container, NodeFilter.SHOW_TEXT);
  while (walker.nextNode()) {
    const textNode = walker.currentNode;
    if (!textNode.parentElement.closest("code, pre, a")) textNodes.push(textNode);
  }

  for (const textNode of textNodes) {
    const nodeText = textNode.nodeValue;
    const matches = [...nodeText.matchAll(labelPattern)];
    if (matches.length === 0) continue;
    const fragment = document.createDocumentFragment();
    let cursor = 0;
    for (const match of matches) {
      const label = match[0];
      fragment.append(nodeText.slice(cursor, match.index));
      fragment.append(createFileLink(fileByLabel.get(label), label));
      cursor = match.index + label.length;
    }
    fragment.append(nodeText.slice(cursor));
    textNode.replaceWith(fragment);
  }
}

// The rendered answer, or null when it has to stay plain text (a library
// didn't load, or parsing failed).
function renderMarkdown(text, files) {
  if (!markdownParser) return null;
  try {
    const parsedHtml = markdownParser.parse(text);
    const body = document.createElement("div");
    body.className = "msg-markdown";
    body.innerHTML = window.DOMPurify.sanitize(parsedHtml, MARKDOWN_SANITIZE_CONFIG);
    for (const link of body.querySelectorAll("a")) {
      link.target = "_blank";
      link.rel = "noopener noreferrer";
    }
    linkFileNames(body, files || []);
    return body;
  } catch (err) {
    console.error("Markdown rendering failed", err);
    return null;
  }
}

// ---- smart scrolling ----
// The page itself scrolls, so this measures against the window.
function messagesNearBottom() {
  const distanceBelowWindow = messagesEl.getBoundingClientRect().bottom - window.innerHeight;
  return distanceBelowWindow < 80;
}

// The tabs stick just under the header, whose height varies with its contents.
const pageHeader = document.querySelector("header");
new ResizeObserver(() => {
  document.documentElement.style.setProperty("--header-height", `${pageHeader.offsetHeight}px`);
}).observe(pageHeader);

// ---- the trace follows the chat ----
// While the trace is open, scrolling the chat brings the trace to the start
// of the round on screen (the first message below the tabs). It moves only
// when that round changes, so scrolling the trace by hand isn't undone
// until the chat moves on, and not during a run, which follows its tail.
let traceFollowRound = null;
let traceFollowQueued = false;

function roundOnScreen() {
  const tabsBottom = document.querySelector(".tabs").getBoundingClientRect().bottom;
  for (const message of messagesEl.querySelectorAll(".msg[data-address]")) {
    if (message.getBoundingClientRect().bottom > tabsBottom) {
      const parts = message.dataset.address.split(".");
      return `${parts[0]}.${parts[1]}`;
    }
  }
  return null;
}

function followChatInTrace() {
  traceFollowQueued = false;
  if (!traceEl.classList.contains("open") || runInProgress) return;
  const round = roundOnScreen();
  if (!round || round === traceFollowRound) return;
  traceFollowRound = round;
  const firstLine = stepsEl.querySelector(`[data-address^="${round}."]`);
  if (!firstLine) return;
  const top = stepsEl.scrollTop + firstLine.getBoundingClientRect().top - stepsEl.getBoundingClientRect().top;
  stepsEl.scrollTop = top;
}

function queueTraceFollow() {
  if (traceFollowQueued) return;
  traceFollowQueued = true;
  requestAnimationFrame(followChatInTrace);
}

window.addEventListener("scroll", queueTraceFollow, { passive: true });
// Opening the trace goes straight to the round on screen.
new MutationObserver(() => {
  traceFollowRound = null;
  queueTraceFollow();
}).observe(traceEl, { attributes: true, attributeFilter: ["class"] });

// ---- appearance: width, text and font, kept per computer ----
const FONT_STACKS = {
  system: '"Segoe UI", system-ui, sans-serif',
  serif: 'ui-serif, Georgia, Cambria, "Times New Roman", serif',
  rounded: 'ui-rounded, "SF Pro Rounded", "Segoe UI", system-ui, sans-serif',
  humanist: 'Seravek, "Gill Sans Nova", Ubuntu, Calibri, "DejaVu Sans", source-sans-pro, sans-serif',
  mono: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace',
};

// Stretch is sized by the task-stretch class in the CSS, which leaves room
// for the addresses and the minimap either side.
function applyTaskWidth(width) {
  const stretch = width === "stretch";
  document.documentElement.classList.toggle("task-stretch", stretch);
  if (!stretch) document.documentElement.style.setProperty("--task-width", `${width}px`);
}

function applyTextSize(scale) {
  document.documentElement.style.setProperty("--text-scale", scale);
}

function applyLineHeight(lineHeight) {
  document.documentElement.style.setProperty("--msg-line-height", lineHeight);
}

function applyFont(name) {
  document.documentElement.style.setProperty("--app-font", FONT_STACKS[name]);
}

const APPEARANCE_SETTINGS = [
  { key: "taskWidth", selectId: "settings-task-width", fallback: "760", apply: applyTaskWidth },
  { key: "textSize", selectId: "settings-text-size", fallback: "1", apply: applyTextSize },
  { key: "lineHeight", selectId: "settings-line-height", fallback: "1.65", apply: applyLineHeight },
  { key: "font", selectId: "settings-font", fallback: "system", apply: applyFont },
];

function setUpAppearanceSetting(setting) {
  const select = document.getElementById(setting.selectId);
  let saved = null;
  try {
    saved = localStorage.getItem(setting.key);
  } catch (_) {}
  const isKnownOption = [...select.options].some((o) => o.value === saved);
  if (!isKnownOption) saved = setting.fallback;
  select.value = saved;
  setting.apply(saved);

  select.addEventListener("change", () => {
    setting.apply(select.value);
    try { localStorage.setItem(setting.key, select.value); } catch (_) {}
  });
}

for (const setting of APPEARANCE_SETTINGS) {
  setUpAppearanceSetting(setting);
}

// ---- minimap ----
// The chat in miniature, right of main: a copy of #messages scaled down to
// the map's width, with a box marking what's on screen. It works as a
// scrollbar (see the pointer handlers below). When the chat is taller than
// the map, the copy slides along with the page, like a code editor's minimap.
const minimapEl = document.getElementById("minimap");
const minimapPage = document.getElementById("minimap-page");
const minimapViewEl = document.getElementById("minimap-view");
const mainEl = document.querySelector("main");
const MINIMAP_MIN_WIDTH = 48;
// Body text in the map: this many pixels on screen, set at
// MINIMAP_TEXT_SET_PX before the zoom. That has to stay under 9: WebKit
// draws text set at 9px or more no smaller than 9px, zoom or not.
const MINIMAP_TEXT_PX = 6;
const MINIMAP_TEXT_SET_PX = 8.5;
let minimapScale = 0.1;
let minimapContentHeight = 0;
// Where each message sits, top and height, in the chat and in the copy, each
// from its own top edge. The copy is laid out tighter than the chat, so a
// point maps message by message rather than by one ratio.
let minimapChatSpans = [];
let minimapCopySpans = [];
let minimapQueued = false;

function drawMinimap() {
  minimapQueued = false;
  const shown = messagesEl.offsetParent !== null && messagesEl.querySelector(".msg") !== null;
  minimapEl.hidden = !shown;
  if (!shown) return;
  const mainRect = mainEl.getBoundingClientRect();
  // Full height: from the header's bottom edge to the window's (the tabs
  // only span main, so nothing's in the way).
  const top = pageHeader.getBoundingClientRect().bottom;
  const height = Math.max(window.innerHeight - top, 40);
  // At the right of the column between main's right border and the
  // window's edge, filling it up to the width the CSS gives.
  const columnWidth = window.innerWidth - mainRect.right;
  minimapEl.style.width = "";
  const width = Math.min(minimapEl.offsetWidth, columnWidth);
  if (width < MINIMAP_MIN_WIDTH) {
    minimapEl.hidden = true;
    return;
  }
  const left = window.innerWidth - width;
  minimapEl.style.width = `${width}px`;
  minimapEl.style.left = `${left}px`;
  minimapEl.style.top = `${top}px`;
  minimapEl.style.height = `${height}px`;

  // The zoom follows from the text size, and the copy is laid out at
  // whatever width that zoom turns into the map's width.
  minimapScale = MINIMAP_TEXT_PX / MINIMAP_TEXT_SET_PX;
  // The copy has no ids, so nothing on the page finds it instead of the chat.
  const copy = messagesEl.cloneNode(true);
  copy.removeAttribute("id");
  for (const element of copy.querySelectorAll("[id]")) element.removeAttribute("id");
  // Only the prompts and answers themselves, and an answer's file list,
  // which becomes its file names below. Everything else in or between the
  // bubbles is left out.
  for (const child of [...copy.children]) {
    if (!child.classList.contains("msg")) child.remove();
  }
  for (const message of copy.children) {
    for (const part of [...message.children]) {
      if (!part.classList.contains("msg-content") && !part.classList.contains("msg-files")) part.remove();
    }
  }
  // A code block stays as the code itself in tiny print.
  for (const codeBlock of copy.querySelectorAll("pre")) {
    const row = document.createElement("div");
    row.className = "minimap-code-row";
    codeBlock.replaceWith(row);
    row.appendChild(codeBlock);
  }
  // An answer's file list becomes just the file names: its buttons and sizes
  // are noise here, and set too large for the map anyway.
  for (const fileList of copy.querySelectorAll(".msg-files")) {
    const names = [];
    for (const nameEl of fileList.querySelectorAll(".msg-file-name")) names.push(nameEl.textContent);
    const row = document.createElement("div");
    row.className = "minimap-files-row";
    const label = document.createElement("span");
    label.textContent = names.join(", ");
    row.appendChild(label);
    fileList.replaceWith(row);
  }
  // Nothing in it is clickable or reachable with Tab; the map takes the pointer.
  copy.inert = true;
  copy.style.width = `${width / minimapScale}px`;
  // zoom, not a transform: the copy is laid out again at the small size, so
  // its text is drawn sharp instead of shrunk from a full-size picture.
  copy.style.zoom = String(minimapScale);
  // One screen pixel, for the lengths in #minimap-page's CSS.
  copy.style.setProperty("--px", `${1 / minimapScale}px`);
  minimapPage.replaceChildren(copy);
  minimapContentHeight = copy.getBoundingClientRect().height;
  minimapChatSpans = messageSpans(messagesEl);
  minimapCopySpans = messageSpans(copy);
  slideMinimap();
}

function messageSpans(container) {
  const containerTop = container.getBoundingClientRect().top;
  const spans = [];
  for (const message of container.querySelectorAll(":scope > .msg")) {
    const rect = message.getBoundingClientRect();
    spans.push({ top: rect.top - containerTop, height: rect.height });
  }
  return spans;
}

// A height in the chat (from #messages' top) to the same spot in the copy:
// the same share of the same message. In a gap between messages, the top
// of the next one.
function mapChatY(chatY) {
  for (let index = 0; index < minimapChatSpans.length; index += 1) {
    const chatSpan = minimapChatSpans[index];
    const copySpan = minimapCopySpans[index];
    if (!copySpan) break;
    if (chatY > chatSpan.top + chatSpan.height) continue;
    const share = Math.min(Math.max((chatY - chatSpan.top) / Math.max(chatSpan.height, 1), 0), 1);
    return copySpan.top + share * copySpan.height;
  }
  return minimapContentHeight;
}

// On scroll the copy slides in step with the page (none at the top, all the
// overflow at the bottom) and the view lines follow what's on screen.
function slideMinimap() {
  if (minimapEl.hidden) return;
  const messagesRect = messagesEl.getBoundingClientRect();
  const tabsBottom = document.querySelector(".tabs").getBoundingClientRect().bottom;
  const visibleTop = tabsBottom - messagesRect.top;
  const visibleBottom = window.innerHeight - messagesRect.top;
  const travel = Math.max(messagesRect.height - (visibleBottom - visibleTop), 1);
  const progress = Math.min(Math.max(visibleTop / travel, 0), 1);
  const overflow = Math.max(minimapContentHeight - minimapEl.clientHeight, 0);
  const offset = overflow * progress;
  minimapPage.style.transform = `translateY(${-offset}px)`;
  const lineTop = mapChatY(visibleTop) - offset;
  const lineBottom = mapChatY(visibleBottom) - offset;
  minimapViewEl.style.top = `${lineTop}px`;
  minimapViewEl.style.height = `${Math.max(lineBottom - lineTop, 2)}px`;
}

function queueMinimap() {
  if (minimapQueued) return;
  minimapQueued = true;
  requestAnimationFrame(drawMinimap);
}

// The map works as a scrollbar: the white box is the thumb. Press on it and
// drag to scroll; press anywhere else to jump there (the box centres on the
// pointer), then keep dragging. A drag moves the page in proportion, as a
// scrollbar's thumb does, so the box stays under the pointer.
let minimapDragY = null;

function minimapScrollRange() {
  return document.documentElement.scrollHeight - window.innerHeight;
}

minimapEl.addEventListener("pointerdown", (event) => {
  event.preventDefault(); // no text selection, no links in the copy
  minimapEl.setPointerCapture(event.pointerId);
  minimapDragY = event.clientY;
  const box = minimapViewEl.getBoundingClientRect();
  if (event.clientY >= box.top && event.clientY <= box.bottom) return;
  const map = minimapEl.getBoundingClientRect();
  const track = Math.max(map.height - box.height, 1);
  const share = Math.min(Math.max((event.clientY - map.top - box.height / 2) / track, 0), 1);
  window.scrollTo({ top: share * minimapScrollRange() });
});
minimapEl.addEventListener("pointermove", (event) => {
  if (minimapDragY === null) return;
  const moved = event.clientY - minimapDragY;
  minimapDragY = event.clientY;
  const box = minimapViewEl.getBoundingClientRect();
  const track = Math.max(minimapEl.clientHeight - box.height, 1);
  window.scrollBy({ top: (moved * minimapScrollRange()) / track });
});
function endMinimapDrag() {
  minimapDragY = null;
}
minimapEl.addEventListener("pointerup", endMinimapDrag);
minimapEl.addEventListener("pointercancel", endMinimapDrag);
window.addEventListener("scroll", slideMinimap, { passive: true });
window.addEventListener("resize", queueMinimap);
new ResizeObserver(queueMinimap).observe(messagesEl);
new MutationObserver(queueMinimap).observe(messagesEl, { childList: true });
// Switching tabs shows or hides the chat without resizing it.
new MutationObserver(queueMinimap).observe(document.getElementById("tab-task"), {
  attributes: true, attributeFilter: ["class"],
});

// ---- example and follow-up prompts ----
// A click only fills the prompt; it never starts a run.
function createPromptChips(prompts) {
  const chips = document.createElement("div");
  chips.className = "prompt-chips";
  for (const promptText of prompts) {
    const chip = document.createElement("button");
    chip.className = "prompt-chip";
    chip.textContent = promptText;
    chip.addEventListener("click", () => fillPrompt(promptText));
    chips.appendChild(chip);
  }
  return chips;
}

function fileExtension(fileName) {
  return fileName.split(".").pop().toLowerCase();
}

function examplePromptsForEmptyChat() {
  const prompts = [];
  for (const fileName of attached) {
    const extension = fileExtension(fileName);
    if (extension === "mzml") {
      prompts.push(`Identify peptides in ${fileName}`);
    } else if (extension === "csv" || extension === "tsv") {
      prompts.push(`Summarize ${fileName}`);
    }
  }
  prompts.push("Find recent papers on a protein and summarize their findings");
  prompts.push("Design PCR primers for a gene");
  prompts.push("Look up known drug targets for a disease");
  return prompts.slice(0, 4);
}

function renderEmptyState() {
  removeEmptyState();
  const emptyState = document.createElement("div");
  emptyState.className = "empty-state";
  emptyState.textContent = "biomnikhil";
  emptyState.appendChild(createPromptChips(examplePromptsForEmptyChat()));
  messagesEl.appendChild(emptyState);
}

function removeEmptyState() {
  const emptyState = messagesEl.querySelector(".empty-state");
  if (emptyState) emptyState.remove();
}

function followupPromptsForFiles(files) {
  const prompts = [];
  let hasTable = false;
  let hasFigure = false;
  for (const file of files) {
    const extension = fileExtension(file.name);
    if (!hasTable && (extension === "csv" || extension === "tsv")) {
      prompts.push(`Plot the key columns of ${file.name}`);
      hasTable = true;
    }
    if (!hasFigure && extension === "png") {
      prompts.push(`Explain this figure: ${file.name}`);
      hasFigure = true;
    }
  }
  if (files.length === 0) prompts.push("Save the result as a CSV");
  prompts.push("Explain the method used");
  return prompts;
}

function renderFollowups(messageDiv, files) {
  const wasNearBottom = messagesNearBottom();
  const followups = createPromptChips(followupPromptsForFiles(files || []));
  followups.classList.add("followups");
  messageDiv.appendChild(followups);
  if (wasNearBottom) messageDiv.scrollIntoView({ block: "end" });
}

const STOPPED_ERROR_TEXT = "Stopped by user.";

// options.noScroll: replaying history, which scrolls once at the end.
// options.stopped: the user stopped the run, which isn't a failure.
// ---- citations: sources that appeared in this chat's answers and traces,
// worked out by the server from the stored messages (services/citations.py).
// ----
const citationListEl = document.getElementById("citation-list");
const citationSearchEl = document.getElementById("citation-search");
const citationCountEl = document.getElementById("citation-count");
const citationBadgeEl = document.getElementById("citation-badge");
let chatCitations = [];
let citationTimer = null;

// Debounced: replaying a chat calls this once per answer.
function refreshCitations() {
  clearTimeout(citationTimer);
  citationTimer = setTimeout(async () => {
    const chatId = currentChatId;
    let found = [];
    if (chatId) {
      try {
        const res = await fetch(`/api/chats/${encodeURIComponent(chatId)}/citations`);
        if (res.ok) found = (await res.json()).citations;
      } catch { /* keep the tab empty rather than break the chat */ }
    }
    if (chatId !== currentChatId) return; // the user moved on meanwhile
    chatCitations = found;
    renderCitations();
    loadCitationTitles(chatId);
  }, 300);
}

// Papers are found by identifier, so their titles are looked up afterwards
// (online, cached by the server) and fill in once they arrive.
const PAPER_ID_PREFIXES = ["pmid:", "pmc:", "doi:", "arxiv:"];
const citationTitles = new Map();

async function loadCitationTitles(chatId) {
  const ids = [];
  for (const c of chatCitations) {
    if (citationTitles.has(c.id)) continue;
    if (PAPER_ID_PREFIXES.some((prefix) => c.id.startsWith(prefix))) ids.push(c.id);
  }
  if (!ids.length) return;
  let titles = {};
  try {
    const res = await fetch("/api/citations/titles", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ids }),
    });
    if (res.ok) titles = (await res.json()).titles;
  } catch { return; /* offline: the cards keep their identifiers */ }
  for (const [id, title] of Object.entries(titles)) citationTitles.set(id, title);
  if (chatId === currentChatId && Object.keys(titles).length) renderCitations();
}

function renderCitations() {
  citationBadgeEl.textContent = chatCitations.length || "";
  const term = citationSearchEl.value.trim().toLowerCase();
  const visible = chatCitations.filter((c) => {
    if (!term) return true;
    const text = JSON.stringify(c) + (citationTitles.get(c.id) || "");
    return text.toLowerCase().includes(term);
  });
  // The sections count what's shown; this line only says what a search hid.
  citationCountEl.textContent = term && chatCitations.length
    ? `${visible.length} of ${chatCitations.length} citations`
    : "";
  citationListEl.replaceChildren();
  if (!visible.length) {
    const li = document.createElement("li");
    li.className = "empty";
    li.textContent = chatCitations.length ? "No citations match your search" : "No citations in this chat yet";
    citationListEl.appendChild(li);
    return;
  }
  // Two sections: sources an answer cites, then those only seen in a trace.
  const cited = visible.filter((c) => c.in_answer);
  const traceOnly = visible.filter((c) => !c.in_answer);
  appendCitationSection("Cited in answers", cited);
  appendCitationSection("Only in traces", traceOnly);
}

function appendCitationSection(title, citations) {
  if (!citations.length) return;
  const heading = document.createElement("li");
  heading.className = "citation-section";
  heading.textContent = `${title} · ${citations.length}`;
  citationListEl.appendChild(heading);
  for (const c of citations) citationListEl.appendChild(buildCitationCard(c));
}

function buildCitationCard(c) {
  const li = document.createElement("li");
  li.className = "citation-item";
  const head = document.createElement("div");
  head.className = "citation-head";
  const kind = document.createElement("span");
  kind.className = "citation-kind";
  kind.textContent = c.kind;
  // A data lake file is on this machine, so it has no link to open.
  const link = document.createElement(c.url ? "a" : "span");
  link.className = "citation-link";
  link.textContent = c.label;
  if (c.url) {
    link.href = c.url;
    link.target = "_blank";
    link.rel = "noopener noreferrer";
    link.title = `Open ${c.url}`;
    link.append(" ", faIcon("arrow-up-right-from-square"));
  }
  head.append(kind, link);
  const title = citationTitles.get(c.id);
  if (title) {
    const titleEl = document.createElement("div");
    titleEl.className = "citation-title";
    titleEl.textContent = title;
    li.appendChild(titleEl);
  }
  li.appendChild(head);
  if (c.description) {
    const description = document.createElement("div");
    description.className = "citation-description";
    description.textContent = c.description;
    li.appendChild(description);
  }
  // Where it appeared, as addresses. The words around it and the question
  // asked show on hover.
  const inAnswers = [];
  const inTraces = [];
  for (const u of c.uses) {
    if (!u.address) continue;
    if (u.where === "Cited in the answer") inAnswers.push(u);
    else inTraces.push(u);
  }
  li.appendChild(buildCitationPlaces("Answers", inAnswers));
  li.appendChild(buildCitationPlaces("Trace", inTraces));
  return li;
}
citationSearchEl.addEventListener("input", renderCitations);

function buildCitationPlaces(label, uses) {
  const line = document.createElement("div");
  line.className = "citation-places";
  if (!uses.length) {
    line.hidden = true;
    return line;
  }
  const labelEl = document.createElement("span");
  labelEl.className = "citation-places-label";
  labelEl.textContent = label;
  line.appendChild(labelEl);
  for (const u of uses) {
    const link = buildAddressLink(u.address);
    let tip = `${u.where}: "${u.excerpt}"`;
    if (u.prompt) tip += `\nAsked: ${u.prompt}`;
    link.title = tip;
    line.appendChild(link);
  }
  return line;
}

// An address in a list (an output, a citation): chat.round.step as a link that
// opens the chat at that message, or the trace at that step.
function buildAddressLink(address) {
  const link = document.createElement("button");
  link.type = "button";
  link.className = "address-link";
  link.textContent = address;
  link.title = `Go to ${address}`;
  link.addEventListener("click", (event) => {
    event.stopPropagation();
    openAddress(address);
  });
  addAddressContextMenu(link, address);
  return link;
}

// Right-click on an address anywhere in a list: the same menu as the
// labels beside messages. It takes over from the row's own menu.
function addAddressContextMenu(element, address) {
  element.addEventListener("contextmenu", (event) => {
    event.preventDefault();
    event.stopPropagation();
    openFileMenu(element, addressMenuItems(element, address, null), pointerOf(event));
  });
}

// ---- "Attached x" / "Detached y": the files that changed with a message ----
// The server records the change right after the user's message
// (chat_store.record_attachment_change); it shows just above that message.
function buildAttachmentChangeLine(change) {
  const line = el("div", "attachment-change");
  line.appendChild(faIcon("paperclip"));
  const parts = [];
  if (change.attached && change.attached.length) {
    parts.push(["Attached", change.attached, "attached"]);
  }
  if (change.detached && change.detached.length) {
    parts.push(["Detached", change.detached, "detached"]);
  }
  for (const [label, names, kind] of parts) {
    const part = el("span", `attachment-change-part ${kind}`);
    part.appendChild(el("span", "attachment-change-label", label));
    for (const name of names) {
      const nameEl = el("span", "attachment-change-name", name);
      nameEl.title = name;
      part.appendChild(nameEl);
    }
    line.appendChild(part);
  }
  return line;
}

function showSavedAttachmentChange(content) {
  let change = null;
  try {
    change = JSON.parse(content);
  } catch {
    return; // an unreadable marker is left out rather than shown broken
  }
  const line = buildAttachmentChangeLine(change);
  const userMessages = messagesEl.querySelectorAll(".msg.user");
  const lastUserMessage = userMessages[userMessages.length - 1];
  if (lastUserMessage) lastUserMessage.before(line);
  else messagesEl.appendChild(line);
}

// Gives a message its address and margin label, once.
function labelMessage(div, address, ts) {
  if (!address || div.dataset.address) return;
  div.dataset.address = address;
  div.prepend(buildAddressTag("turn-index", address, ts));
}

// A message's address, chat.round.step (chat_store.py), as a small tag: the
// margin label beside a message or the number on a trace line. It shows the
// whole address; hovering adds the time and clicking copies it.
function buildAddressTag(className, address, ts) {
  const tag = document.createElement("span");
  tag.className = className;
  tag.textContent = address;
  let title = `${address}, click to copy`;
  if (ts) title = `${address} · ${new Date(ts * 1000).toLocaleString()}, click to copy`;
  tag.title = title;
  tag.addEventListener("click", async (event) => {
    event.stopPropagation();
    await copyToClipboard(address);
    tag.classList.add("copied");
    setTimeout(() => tag.classList.remove("copied"), 1200);
  });
  tag.addEventListener("contextmenu", (event) => {
    event.preventDefault();
    event.stopPropagation();
    openFileMenu(tag, addressMenuItems(tag, address, ts), pointerOf(event));
  });
  return tag;
}

// ---- bookmarks: addresses saved from an address tag's right-click menu ----

const BOOKMARKS_KEY = "biomni.bookmarks";
const bookmarkListEl = document.getElementById("bookmark-list");

function loadBookmarks() {
  try {
    const saved = JSON.parse(localStorage.getItem(BOOKMARKS_KEY) || "[]");
    if (Array.isArray(saved)) return saved;
  } catch {
    /* blocked or broken storage: start with none */
  }
  return [];
}

function saveBookmarks(bookmarks) {
  try {
    localStorage.setItem(BOOKMARKS_KEY, JSON.stringify(bookmarks));
  } catch {
    /* blocked storage: the bookmark lasts until the page reloads */
  }
}

let bookmarks = loadBookmarks();

function isBookmarked(address) {
  return bookmarks.some((b) => b.address === address);
}

// A bookmark's label: the start of the message's text.
function bookmarkSnippet(tag) {
  const message = tag.closest("[data-address]");
  if (!message) return "";
  const content = message.querySelector(".msg-content");
  if (!content) return "";
  // Prefer the first heading or paragraph; a table's cells run together into noise.
  const firstBlock = content.querySelector("h1, h2, h3, h4, p, li");
  const source = firstBlock || content;
  let text = source.textContent.replace(/\s+/g, " ").trim();
  if (text.length > 80) text = text.slice(0, 80) + "…";
  return text;
}

function addBookmark(tag, address, ts) {
  if (isBookmarked(address)) return;
  bookmarks.unshift({
    address,
    snippet: bookmarkSnippet(tag),
    ts: ts || null,
    saved: Date.now(),
  });
  saveBookmarks(bookmarks);
  renderBookmarks();
}

function removeBookmark(address) {
  bookmarks = bookmarks.filter((b) => b.address !== address);
  saveBookmarks(bookmarks);
  renderBookmarks();
}

// Right-click on any address: copy it, or keep it in the bookmarks.
function addressMenuItems(tag, address, ts) {
  const items = [menuButton("copy", "Copy address", () => copyToClipboard(address))];
  if (isBookmarked(address)) {
    items.push(menuButton("bookmark", "Remove from bookmarks", () => removeBookmark(address)));
  } else {
    items.push(menuButton("bookmark", "Save to bookmarks", () => addBookmark(tag, address, ts)));
  }
  return items;
}

const BOOKMARKS_COLLAPSED_KEY = "biomni.bookmarksCollapsed";
const bookmarksSectionEl = document.getElementById("bookmarks");
const bookmarksToggleEl = bookmarksSectionEl.querySelector(".bookmarks-title");

function setBookmarksCollapsed(collapsed) {
  bookmarksSectionEl.classList.toggle("collapsed", collapsed);
  bookmarksToggleEl.setAttribute("aria-expanded", String(!collapsed));
}

try {
  setBookmarksCollapsed(localStorage.getItem(BOOKMARKS_COLLAPSED_KEY) === "1");
} catch (_) {}

bookmarksToggleEl.addEventListener("click", () => {
  const collapsed = !bookmarksSectionEl.classList.contains("collapsed");
  setBookmarksCollapsed(collapsed);
  try {
    localStorage.setItem(BOOKMARKS_COLLAPSED_KEY, collapsed ? "1" : "0");
  } catch (_) {}
});

function renderBookmarks() {
  if (!bookmarkListEl) return;
  bookmarkListEl.replaceChildren();
  bookmarksSectionEl.hidden = bookmarks.length === 0;
  bookmarksSectionEl.querySelector(".bookmark-count").textContent = bookmarks.length;
  for (const bookmark of bookmarks) {
    const li = document.createElement("li");
    li.tabIndex = 0;
    li.title = `${bookmark.address}, click to open`;

    const icon = faIcon("bookmark");
    const label = document.createElement("span");
    label.className = "bookmark-label";
    label.textContent = bookmark.snippet || bookmark.address;
    const addr = document.createElement("span");
    addr.className = "bookmark-address";
    addr.textContent = bookmark.address;

    const remove = document.createElement("button");
    remove.type = "button";
    remove.className = "bookmark-remove";
    remove.title = "Remove bookmark";
    remove.setAttribute("aria-label", "Remove bookmark");
    remove.appendChild(faIcon("xmark"));
    remove.addEventListener("click", (event) => {
      event.stopPropagation();
      removeBookmark(bookmark.address);
    });

    li.addEventListener("click", () => openAddress(bookmark.address));
    li.addEventListener("keydown", (event) => {
      if (event.key === "Enter") openAddress(bookmark.address);
    });
    li.addEventListener("contextmenu", (event) => {
      event.preventDefault();
      openFileMenu(li, [
        menuButton("arrow-right", "Open", () => openAddress(bookmark.address)),
        menuButton("copy", "Copy address", () => copyToClipboard(bookmark.address)),
        menuSeparator(),
        menuButton("trash", "Remove from bookmarks", () => removeBookmark(bookmark.address), { danger: true }),
      ], pointerOf(event));
    });

    li.append(icon, label, addr, remove);
    bookmarkListEl.appendChild(li);
  }
}

function addMessage(role, text, isError = false, files = [], ts = null, msgId = null, options = {}) {
  if (role === "assistant") refreshCitations();
  removeEmptyState();
  const wasNearBottom = messagesNearBottom();
  const div = document.createElement("div");
  div.className = `msg ${role}` + (isError ? " error" : "");
  if (options.stopped) div.classList.add("stopped");
  let markdownBody = null;
  if (role === "assistant" && !isError && !options.stopped) {
    markdownBody = renderMarkdown(text, files);
  }
  if (markdownBody) {
    markdownBody.classList.add("msg-content");
    div.appendChild(markdownBody);
  } else {
    div.appendChild(buildMessageContent(text));
  }
  if (role === "user") {
    lastUserPrompt = text;
    const btns = document.createElement("div");
    btns.className = "msg-btns";

    const retry = document.createElement("button");
    retry.className = "retry-btn";
    retry.title = "Retry this prompt (adds a new message at the end)";
    retry.replaceChildren(faIcon("arrows-rotate"));
    retry.addEventListener("click", () => runTask(text));
    btns.appendChild(retry);

    // Rewind is only meaningful once this message is actually saved (has a
    // real id) and belongs to a real chat — a brand-new unsent chat has
    // neither, and there's nothing to delete yet.
    if (msgId != null && currentChatId) {
      const rewind = document.createElement("button");
      rewind.className = "retry-btn rewind-btn";
      rewind.title = "Rewind to here and retry (deletes everything after this message)";
      rewind.replaceChildren(faIcon("clock-rotate-left"));
      rewind.addEventListener("click", () => rewindAndRetry(msgId, text));
      btns.appendChild(rewind);
    }

    // First, so it sits at the bubble's top-left corner (see .msg-btns).
    div.prepend(btns);
  }
  labelMessage(div, options.address, ts);
  if (files && files.length) {
    registerOutputFiles(files, lastUserPrompt, ts, options.address);
  }
  if (role === "assistant") {
    const copy = document.createElement("button");
    copy.className = "copy-btn";
    copy.title = "Copy response";
    copy.replaceChildren(faIcon("copy"));
    copy.addEventListener("click", async () => {
      await copyToClipboard(text);
      copy.classList.add("copied");
      copy.replaceChildren(faIcon("check"));
      setTimeout(() => {
        copy.classList.remove("copied");
        copy.replaceChildren(faIcon("copy"));
      }, 1200);
    });
    const actions = document.createElement("div");
    actions.className = "msg-actions";
    actions.appendChild(copy);
    const flag = isError || options.stopped ? null : options.flag;
    const flaggedFindings = flag ? flag.findings : [];
    if (!isError && !options.stopped) {
      // A flagged answer already lists its findings below, so asking again is moot.
      if (flaggedFindings.length === 0) {
        actions.appendChild(buildSuggestFindingsButton(text, options.address, actions));
      }
      actions.appendChild(buildSaveLeadButton(text, options.address));
    }
    if (flag && flag.verdict !== "routine") div.appendChild(buildAnswerFlag(flag));
    div.appendChild(actions);
    const stages = isError || options.stopped ? [] : options.stages || [];
    if (markdownBody && (stages.length || flaggedFindings.length)) {
      const findingsBox = flaggedFindings.length
        ? buildFindingSuggestions(flaggedFindings, text, options.address)
        : null;
      buildAnswerTabs(div, markdownBody, stages, findingsBox, flaggedFindings.length, files);
    } else if (flaggedFindings.length) {
      div.appendChild(buildFindingSuggestions(flaggedFindings, text, options.address));
    }
  }
  // Files go last, below the copy and lead buttons. Only the newest answer's
  // files stay open; earlier ones fold down to their names.
  if (files && files.length) {
    for (const olderBox of messagesEl.querySelectorAll(".msg-files:not(.folded)")) {
      setMessageFilesFolded(olderBox, true);
    }
    div.appendChild(buildMessageFiles(files));
  }
  messagesEl.appendChild(div);
  // Someone reading further up shouldn't be pulled away by a new answer.
  if (!options.noScroll && (role === "user" || wasNearBottom)) {
    div.scrollIntoView({ block: "end" });
  }
  return div;
}

// An answer the checking agents worked on gets tabs: the answer first, then
// one per agent in the order they ran, then the flagged findings. Each tab's
// dot carries its verdict, so a pass needs no click.
const STAGE_STATUS_TEXT = { passed: "passed", flagged: "flagged", blocked: "blocked", failed: "didn't finish" };

function buildAnswerTabs(div, answerBody, stages, findingsBox, findingsCount, files) {
  const bar = el("div", "answer-tabs");
  bar.setAttribute("role", "tablist");
  const panels = [];
  const answerPanel = el("div", "answer-panel");
  answerBody.replaceWith(answerPanel);
  answerPanel.appendChild(answerBody);

  const notices = el("div", "answer-tab-notices");
  for (const stage of stages) {
    if (stage.status === "passed") continue;
    const line = el("button", `answer-tab-notice ${stage.status}`, `${stage.label}: ${stage.summary}`);
    line.type = "button";
    line.addEventListener("click", () => select(stage.key));
    notices.appendChild(line);
  }
  if (notices.childElementCount) answerPanel.prepend(notices);

  function addTab(key, label, panel, status) {
    const tab = el("button", "answer-tab");
    tab.type = "button";
    tab.setAttribute("role", "tab");
    tab.dataset.key = key;
    if (status) {
      const dot = el("span", `answer-tab-dot ${status}`);
      dot.title = STAGE_STATUS_TEXT[status] || status;
      tab.appendChild(dot);
    }
    tab.appendChild(document.createTextNode(label));
    tab.addEventListener("click", () => select(key));
    bar.appendChild(tab);
    panel.dataset.key = key;
    panels.push(panel);
  }

  // The panels share one box as tall as the tallest of them (see .answer-panels).
  const panelsBox = el("div", "answer-panels");

  function select(key) {
    for (const tab of bar.children) {
      const on = tab.dataset.key === key;
      tab.classList.toggle("active", on);
      tab.setAttribute("aria-selected", on ? "true" : "false");
    }
    for (const panel of panels) panel.hidden = panel.dataset.key !== key;
  }

  addTab("answer", "Answer", answerPanel, null);
  // Panels fade in on a tab click, not when the chat first draws them.
  bar.addEventListener("click", () => panelsBox.classList.add("switched"), { capture: true });
  for (const stage of stages) {
    const panel = el("div", "answer-panel stage-panel");
    panel.appendChild(el("p", `stage-summary ${stage.status}`, stage.summary));
    if (stage.report) panel.appendChild(renderMarkdown(stage.report, files));
    addTab(stage.key, stage.label, panel, stage.status);
  }
  if (findingsBox) {
    const panel = el("div", "answer-panel findings-panel");
    // The promising/interesting verdict belongs with the findings, not the answer.
    const verdictLine = div.querySelector(":scope > .answer-flag");
    if (verdictLine) panel.appendChild(verdictLine);
    panel.appendChild(findingsBox);
    addTab("findings", `Findings (${findingsCount})`, panel, null);
  }
  answerPanel.before(bar);
  bar.after(panelsBox);
  for (const panel of panels) panelsBox.appendChild(panel);
  select("answer");
}

// The prompt or answer itself, apart from the buttons, labels and lists
// around it in its bubble. The minimap keeps only this (and file names).
function buildMessageContent(text) {
  const content = document.createElement("span");
  content.className = "msg-content";
  content.textContent = text;
  return content;
}

// A question the agent asked mid-run (ask_user), or the user's reply to it.
// `key` ("q0", "a0", ...) is the bubble's place in the current run, so the
// stream's replay of a run doesn't add bubbles the chat history already shows.
function addTurnMessage(kind, text, key = null, options = {}) {
  removeEmptyState();
  const wasNearBottom = messagesNearBottom();
  const div = document.createElement("div");
  if (kind === "question") {
    div.className = "msg assistant question";
    const label = document.createElement("div");
    label.className = "question-label";
    label.append(faIcon("circle-question"), document.createTextNode("The agent needs your input"));
    const body = renderMarkdown(text, []);
    if (body) {
      body.classList.add("msg-content");
      div.append(label, body);
    } else {
      div.append(label, buildMessageContent(text));
    }
  } else {
    div.className = "msg user answer";
    div.appendChild(buildMessageContent(text));
  }
  if (key) div.dataset.runTurn = key;
  labelMessage(div, options.address, options.ts);
  const thinkingShown = thinkingEl.parentNode === messagesEl;
  messagesEl.insertBefore(div, thinkingShown ? thinkingEl : null);
  if (!options.noScroll && (kind === "answer" || wasNearBottom)) {
    div.scrollIntoView({ block: "end" });
  }
  return div;
}

// Bubbles from earlier runs keep their text but lose their keys, so a new
// run's questions aren't mistaken for them.
function forgetRunTurnKeys() {
  for (const bubble of messagesEl.querySelectorAll("[data-run-turn]")) {
    delete bubble.dataset.runTurn;
  }
}

// Scrolls the chat now, again after layout and once each image has loaded,
// since rendered answers keep growing after they're added. A later call
// cancels the earlier one's retries, so opening an address in a chat that
// is still opening at its bottom ends at the address.
let chatScrollGeneration = 0;

function keepChatScrolled(scroll) {
  chatScrollGeneration += 1;
  const generation = chatScrollGeneration;
  const scrollIfLatest = () => {
    if (generation === chatScrollGeneration) scroll();
  };
  scrollIfLatest();
  requestAnimationFrame(() => requestAnimationFrame(scrollIfLatest));
  for (const img of messagesEl.querySelectorAll("img")) {
    if (!img.complete) img.addEventListener("load", scrollIfLatest, { once: true });
  }
}

// Opens a chat at its latest message.
function scrollChatToBottom() {
  keepChatScrolled(() => window.scrollTo(0, document.documentElement.scrollHeight));
}

async function selectChat(chatId, options = {}) {
  try {
    const res = await fetch(`/api/chats/${chatId}`);
    if (!res.ok) throw new Error("unknown chat");
    const chat = await res.json();
    currentChatId = chatId;
    localStorage.setItem("lastChatId", chatId);
    setChatName(chat.title);
    if (currentTabName === "taskspend") refreshSpendingStages();
    lastUserPrompt = "";
    messagesEl.innerHTML = "";
    stepsEl.innerHTML = "";
    updateErrCount();
    resetOutputTray();
    loadAttachedForChat(chatId);
    loadFeaturesForChat(chatId);
    syncModelSelects(chatId);
    refreshFiles(); // a file may have gone since the list was last fetched
    let replayedQuestions = 0;
    let replayedAnswers = 0;
    for (const m of chat.messages) {
      if (m.role === "trace") {
        traceLine("agent", m.content, m.created, m.address); // replay into the terminal panel
      } else if (m.role === "run_start" || m.role === "run_end") {
        traceLine(m.role, m.content, m.created, m.address); // run boundary markers
        if (m.role === "run_start") {
          forgetRunTurnKeys();
          replayedQuestions = 0;
          replayedAnswers = 0;
        }
      } else if (m.role === "attachments") {
        showSavedAttachmentChange(m.content);
      } else if (m.role === "question") {
        addTurnMessage("question", m.content, `q${replayedQuestions}`, { noScroll: true, address: m.address, ts: m.created });
        replayedQuestions += 1;
      } else if (m.role === "answer") {
        addTurnMessage("answer", m.content, `a${replayedAnswers}`, { noScroll: true, address: m.address, ts: m.created });
        replayedAnswers += 1;
      } else if (m.content === `[error] ${STOPPED_ERROR_TEXT}`) {
        addMessage(m.role, "Stopped by user", false, m.files, m.created, m.id, { noScroll: true, stopped: true, address: m.address });
      } else {
        addMessage(m.role, m.content, m.content.startsWith("[error]"), m.files, m.created, m.id, { noScroll: true, address: m.address, flag: m.flag, stages: m.stages });
      }
    }
    if (messagesEl.children.length === 0) renderEmptyState();
    // Re-attach to an in-flight run (e.g. after a page refresh) so the
    // running indicator, stop button, and live trace come back.
    try {
      const { task_id } = await fetch(`/api/chats/${chatId}/active`).then((r) => r.json());
      if (task_id !== currentTaskId) {
        // Whatever was streaming (if anything) belongs to a different
        // chat's task — stop it before this chat's own run (if any) takes
        // over. Without this, switching to a chat with no active run of
        // its own leaves the old stream running forever, silently
        // appending another chat's trace lines (and error count) here.
        if (activeEventSource) {
          activeEventSource.close();
          activeEventSource = null;
          currentTaskId = null;
          setRunning(false);
        }
        if (task_id) {
          // The SSE stream replays the run's steps from the start, and this
          // chat's persisted trace already contains them — reset the panel
          // so the run isn't shown twice.
          stepsEl.innerHTML = "";
          updateErrCount();
          traceStart();
          attachStream(task_id);
        }
      } else if (task_id) {
        // Same run, stream still open: the panel was rebuilt from history
        // above, so put the live status line back under it.
        stepsEl.appendChild(traceLive);
        if (!awaitingAnswer) showThinking();
      }
    } catch {
      /* active-task lookup is best-effort */
    }
    if (!options.stayOnTab) {
      document.querySelector('.tabs button[data-tab="task"]').click();
      // After the click: nothing scrolls while the Task tab is hidden.
      scrollChatToBottom();
    }
    closeSidebar();
    refreshChats();
  } catch {
    if (messagesEl.children.length === 0) renderEmptyState();
    refreshChats();
  }
}

function startNewChat() {
  // Same reasoning as selectChat(): a brand-new chat has no run of its
  // own, so any stream left over from whatever chat you were just on
  // must be stopped rather than left leaking into this empty panel.
  if (activeEventSource) {
    activeEventSource.close();
    activeEventSource = null;
    currentTaskId = null;
    setRunning(false);
  }
  currentChatId = null;
  setChatName("");
  lastUserPrompt = "";
  if (currentTabName === "taskspend") refreshSpendingStages();
  messagesEl.innerHTML = "";
  stepsEl.innerHTML = "";
  updateErrCount();
  resetOutputTray();
  loadAttachedForChat(null);
  loadFeaturesForChat(null);
  syncModelSelects(null);
  refreshFiles(); // a file may have gone since the list was last fetched
  renderEmptyState();
  promptEl.focus();
}

const chatContentEl = document.querySelector(".content");

function playChatEnterAnimation() {
  document.body.classList.remove("chat-entering");
  void document.body.offsetWidth; // restarts it if one is still playing
  document.body.classList.add("chat-entering");
}

chatContentEl.addEventListener("animationend", (event) => {
  if (event.target !== chatContentEl) return; // animations inside the chat bubble up
  document.body.classList.remove("chat-entering");
});

newChatBtn.addEventListener("click", () => {
  startNewChat();
  playChatEnterAnimation();
  closeSidebar();
  document.querySelector('.tabs button[data-tab="task"]').click();
});

// ---- tabs ----
// Shows one tab's panel. "settings" has no button in the bar; the header
// gear opens it, so no button is highlighted then.
const APP_LEVEL_BUTTONS = {
  about: "about-btn",
  leads: "leads-btn",
  files: "files-btn",
  spending: "account-spend-btn",
  integrity: "integrity-btn",
  settings: "user-link",
};

const APP_LEVEL_TITLES = {
  about: "About Biomni",
  leads: "Findings",
  files: "User Files",
  spending: "Account spending",
  integrity: "Integrity",
  settings: "Settings",
};

// While an app-level panel is open, the app bar says what the task is doing.
// "done" sticks until the user returns to the task screen.
let finishedWhileAway = false;

function updateTaskStatus() {
  const pill = document.getElementById("task-status");
  const onAppPanel = !document.getElementById("app-bar").hidden;
  pill.classList.remove("running", "done", "waiting");
  if (!onAppPanel) {
    finishedWhileAway = false;
    pill.hidden = true;
    return;
  }
  if (runInProgress && awaitingAnswer) {
    pill.className = "waiting";
    pill.innerHTML = '<i class="fa-solid fa-comment-dots"></i> Task needs your reply';
  } else if (runInProgress) {
    pill.className = "running";
    pill.innerHTML = '<i class="fa-solid fa-circle"></i> Task running';
  } else if (finishedWhileAway) {
    pill.className = "done";
    pill.innerHTML = '<i class="fa-solid fa-check"></i> Task finished';
  } else {
    pill.hidden = true;
    return;
  }
  pill.hidden = false;
}

document.getElementById("task-status").addEventListener("click", () => activateTab("task"));

// Page scroll belongs to the task; every other panel is shorter and would
// reset it. A chat left at its bottom goes back to the bottom, since a run
// may have added messages while it was hidden.
let taskScrollY = 0;
let taskWasAtBottom = true;
let currentTabName = "task";

function activateTab(name) {
  if (currentTabName === "task" && name !== "task") {
    taskScrollY = window.scrollY;
    taskWasAtBottom = messagesNearBottom();
  }
  const returningToTask = name === "task" && currentTabName !== "task";
  currentTabName = name;
  document.querySelectorAll(".tabs button").forEach((b) => {
    b.classList.toggle("active", b.dataset.tab === name);
  });
  document.querySelectorAll(".panel").forEach((p) => p.classList.remove("active"));
  document.getElementById(`tab-${name}`).classList.add("active");
  // App-level panels aren't about the current task, so the task tab bar hides.
  const isAppLevel = name in APP_LEVEL_BUTTONS;
  document.querySelector(".tabs").hidden = isAppLevel;
  document.body.classList.toggle("back-room", isAppLevel);
  document.getElementById("app-bar").hidden = !isAppLevel;
  document.getElementById("app-bar-title").textContent = APP_LEVEL_TITLES[name] || "";
  updateTaskStatus();
  for (const [panel, buttonId] of Object.entries(APP_LEVEL_BUTTONS)) {
    document.getElementById(buttonId)?.classList.toggle("active", panel === name);
  }
  if (name === "about") refreshAbout();
  if (name === "leads") refreshLeads();
  if (name === "files") refreshFiles();
  if (name === "outputs") renderOutputTray();
  if (name === "citations") refreshCitations();
  if (name === "integrity") startIntegrity();
  else stopIntegrity();
  if (name === "spending") {
    refreshSpending();
    refreshSpendingUsers();
  }
  if (name === "taskspend") refreshSpendingStages();
  if (name === "settings") refreshSettings();
  if (returningToTask && taskWasAtBottom) scrollChatToBottom();
  else if (returningToTask) window.scrollTo(0, taskScrollY);
  else if (name in APP_LEVEL_BUTTONS) window.scrollTo(0, 0);
}

document.getElementById("back-to-task").addEventListener("click", () => activateTab("task"));
// Esc leaves a panel for the task, unless a file is open in the viewer:
// then Esc is the viewer's (the panels' own key handlers close it).
document.addEventListener("keydown", (e) => {
  const appBar = document.getElementById("app-bar");
  if (e.key !== "Escape" || appBar.hidden) return;
  if (viewerRef !== null) return;
  if (previewModal.classList.contains("show") || confirmModalEl.classList.contains("show")) return;
  activateTab("task");
});

// On the Task tab, Esc closes a file open in the viewer (from an answer's
// file rows); the other tabs close it in their own key handlers.
document.addEventListener("keydown", (e) => {
  if (e.key !== "Escape" || viewerRef === null) return;
  if (!document.getElementById("tab-task").classList.contains("active")) return;
  if (previewModal.classList.contains("show") || confirmModalEl.classList.contains("show")) return;
  if (e.target.closest?.("input, textarea, select, [contenteditable='true']")) return;
  if (!fileMenuEl.hidden || chatMenu) return;
  closeViewer();
});

// A header button opens its panel; clicking it again returns to the task.
function toggleAppPanel(name) {
  const isOpen = document.getElementById(`tab-${name}`).classList.contains("active");
  activateTab(isOpen ? "task" : name);
}

// The Trace button sits in this bar too, but opens a drawer instead of a tab.
const tabButtons = document.querySelectorAll(".tabs button[data-tab]");
const tabKeyPrefix = /Mac|iPhone|iPad/.test(navigator.platform) ? "⌘" : "Ctrl+";

tabButtons.forEach((btn, index) => {
  btn.addEventListener("click", () => activateTab(btn.dataset.tab));

  // Number it by position, the same index the Cmd+number handler uses.
  const keyHint = document.createElement("span");
  keyHint.className = "tab-key";
  keyHint.textContent = String(index + 1);
  keyHint.title = `${tabKeyPrefix}${index + 1}`;
  btn.appendChild(keyHint);
});

// Cmd+1..n (Ctrl on Windows) picks a tab by its position in the bar.
document.addEventListener("keydown", (e) => {
  if (!(e.metaKey || e.ctrlKey) || e.altKey || e.shiftKey) return;
  const tabButton = tabButtons[Number(e.key) - 1];
  if (!tabButton) return;
  e.preventDefault();
  tabButton.click();
});

// ---- files ----
// Attachment selection survives page reloads and server restarts — nobody
// wants to re-check 16 files by hand every time. Scoped per chat: attaching
// files in one chat shouldn't silently apply them to every other chat too.
const ATTACHED_KEY_PREFIX = "attachedFiles:";
function attachedKeyFor(chatId) {
  return ATTACHED_KEY_PREFIX + (chatId || "new");
}
const attached = new Set(); // repopulated by loadAttachedForChat() below
let attachChipsExpanded = false;
let filesLoaded = false; // until the list arrives, no file can be called missing

function loadAttachedForChat(chatId) {
  attached.clear();
  try {
    for (const name of JSON.parse(localStorage.getItem(attachedKeyFor(chatId)) || "[]")) {
      attached.add(name);
    }
  } catch {
    /* corrupt localStorage entry — start clean */
  }
  updateAttachHint();
  if (allFiles.length) renderFileList();
}

function saveAttached() {
  localStorage.setItem(attachedKeyFor(currentChatId), JSON.stringify([...attached]));
}

// ---- workflow icons: each chat remembers which stages are on ----
const DEFAULT_FEATURES = { context: true, preprocess: false, assay: false, review: false, findings: true };
let features = { ...DEFAULT_FEATURES };

function featuresKeyFor(chatId) {
  return `features:${chatId || "new"}`;
}

function renderFeatures() {
  for (const button of document.querySelectorAll(".feature-toggle")) {
    button.setAttribute("aria-pressed", features[button.dataset.feature] ? "true" : "false");
  }
  renderAgentsCount();
}

// The Agents button shows how many of the chips in its menu are on.
function renderAgentsCount() {
  const countEl = document.getElementById("agents-count");
  let onCount = 0;
  for (const button of document.querySelectorAll(".feature-toggle")) {
    if (button.getAttribute("aria-pressed") === "true") onCount += 1;
  }
  countEl.textContent = String(onCount);
  countEl.hidden = onCount === 0;
}

const agentsWrapEl = document.getElementById("agents-wrap");
const agentsBtnEl = document.getElementById("agents-btn");

function setAgentsMenuOpen(open) {
  agentsWrapEl.classList.toggle("open", open);
  agentsBtnEl.setAttribute("aria-expanded", open ? "true" : "false");
}

agentsBtnEl.addEventListener("click", () => {
  setAgentsMenuOpen(!agentsWrapEl.classList.contains("open"));
});
document.addEventListener("click", (event) => {
  if (agentsWrapEl.contains(event.target)) return;
  // The lab context editor opens from inside the menu, so the menu stays open behind it.
  if (event.target.closest("#lab-context-modal")) return;
  setAgentsMenuOpen(false);
});
document.addEventListener("keydown", (event) => {
  if (event.key !== "Escape" || !agentsWrapEl.classList.contains("open")) return;
  setAgentsMenuOpen(false);
  agentsBtnEl.focus();
});

function loadFeaturesForChat(chatId) {
  features = { ...DEFAULT_FEATURES };
  try {
    const saved = JSON.parse(localStorage.getItem(featuresKeyFor(chatId)) || "{}");
    for (const name of Object.keys(DEFAULT_FEATURES)) {
      if (typeof saved[name] === "boolean") features[name] = saved[name];
    }
  } catch {
    /* blocked or corrupt storage: use the defaults */
  }
  renderFeatures();
  setFeaturesLocked(chatSettingsAreFixed(chatId));
}

function unstartedForkKey(chatId) {
  return `unstartedFork:${chatId}`;
}

function isUnstartedFork(chatId) {
  try {
    return localStorage.getItem(unstartedForkKey(chatId)) !== null;
  } catch {
    return false; // blocked storage: the fork stays locked like any other chat
  }
}

// A chat only gets an id when its first task starts, so having one means its
// locked settings are fixed. The exception is a fork, which is open until its
// own first task starts.
function chatSettingsAreFixed(chatId) {
  return Boolean(chatId) && !isUnstartedFork(chatId);
}

// Only the model and Clean data are fixed for a chat: cleaning changes the
// data every later answer works from. The other stages are checks on one
// answer, so they can be turned on or off before any message.
const LOCKED_FEATURES = ["preprocess"];

function setFeaturesLocked(locked) {
  document.getElementById("composer-features").classList.toggle("locked", locked);
  for (const button of document.querySelectorAll(".feature-toggle")) {
    const lockable = LOCKED_FEATURES.includes(button.dataset.feature);
    const isLocked = locked && lockable;
    button.disabled = isLocked;
    button.closest(".feature").classList.toggle("locked", isLocked);
    let lockIcon = button.querySelector(".feature-lock");
    if (isLocked && !lockIcon) {
      lockIcon = faIcon("lock");
      lockIcon.classList.add("feature-lock");
      button.appendChild(lockIcon);
    } else if (!isLocked && lockIcon) {
      lockIcon.remove();
    }
  }
}

const chatLockFx = document.getElementById("chat-lock-fx");
const chatLockCard = document.getElementById("chat-lock-card");
const chatLockTitle = document.getElementById("chat-lock-title");
const chatLockHint = document.getElementById("chat-lock-hint");

function playChatLockAnimation() {
  chatLockTitle.textContent = "Model and Clean data locked for this chat";
  chatLockHint.textContent = "Fork the chat to change them. The other stages can still be switched.";
  chatLockFx.classList.add("play");
}

chatLockCard.addEventListener("animationend", (event) => {
  if (event.target !== chatLockCard) return; // the icon's own animations bubble up
  chatLockFx.classList.remove("play");
  chatLockTitle.textContent = "";
  chatLockHint.textContent = "";
});

const distillChatBtn = document.getElementById("distill-chat");
const distillChatLabel = distillChatBtn.querySelector("span");

function renderDistillButton() {
  const hasMessages = currentChatId !== null && messagesEl.querySelector(".empty-state") === null
    && messagesEl.children.length > 0;
  distillChatBtn.hidden = !hasMessages;
  distillChatBtn.disabled = runInProgress;
}

// Summarizes this chat, then opens a new chat with the summary in the
// prompt box, ready to edit and send. Attachments and stages carry over.
async function distillCurrentChat() {
  const sourceChatId = currentChatId;
  const carriedAttachments = [...attached];
  const carriedFeatures = { ...features };
  distillChatBtn.disabled = true;
  distillChatLabel.textContent = "Distilling…";
  try {
    const res = await fetch(`/api/chats/${sourceChatId}/distill`, { method: "POST" });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(body.error || `HTTP ${res.status}`);
    if (currentChatId !== sourceChatId) return; // the user moved on meanwhile
    startNewChat();
    playChatEnterAnimation();
    for (const fileName of carriedAttachments) attached.add(fileName);
    saveAttached();
    updateAttachHint();
    Object.assign(features, carriedFeatures);
    saveFeatures();
    renderFeatures();
    promptEl.value = body.text;
    promptEl.dispatchEvent(new Event("input"));
    promptEl.focus();
  } catch (err) {
    addMessage("assistant", `Distil failed: ${err.message || err}`, true);
  } finally {
    distillChatLabel.textContent = "Distil to new chat";
    renderDistillButton();
  }
}
distillChatBtn.addEventListener("click", distillCurrentChat);
new MutationObserver(renderDistillButton).observe(messagesEl, { childList: true });

function saveFeatures() {
  try {
    localStorage.setItem(featuresKeyFor(currentChatId), JSON.stringify(features));
  } catch {
    /* blocked storage: the choice lasts until the page reloads */
  }
}

for (const button of document.querySelectorAll(".feature-toggle")) {
  button.addEventListener("click", () => {
    const name = button.dataset.feature;
    features[name] = !features[name];
    saveFeatures();
    renderFeatures();
  });
}
loadFeaturesForChat(currentChatId); // the HTML starts every icon off

const labContextModal = document.getElementById("lab-context-modal");
const labContextText = document.getElementById("lab-context-text");
const labContextStatus = document.getElementById("lab-context-status");
const labContextCount = document.getElementById("lab-context-count");
const labContextCondense = document.getElementById("lab-context-condense");
const labContextUndo = document.getElementById("lab-context-undo");
let labContextMaxChars = 20000;
let textBeforeCondense = null;

function setLabContextStatus(message, isNotice = false) {
  labContextStatus.textContent = message;
  labContextStatus.classList.toggle("notice", isNotice);
}

function renderLabContextCount() {
  const length = labContextText.value.length;
  labContextCount.textContent = `${length.toLocaleString()} of ${labContextMaxChars.toLocaleString()} characters`;
  labContextCount.classList.toggle("over", length > labContextMaxChars);
}

function forgetCondense() {
  textBeforeCondense = null;
  labContextUndo.hidden = true;
}

labContextText.addEventListener("input", () => {
  renderLabContextCount();
  forgetCondense(); // Undo would otherwise throw away these edits
});

labContextCondense.addEventListener("click", async () => {
  const source = labContextText.value;
  setLabContextStatus("Condensing…", true);
  labContextCondense.disabled = true;
  labContextText.readOnly = true;
  try {
    const res = await fetch("/api/lab-context/condense", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: source }),
    });
    const body = await res.json();
    if (!res.ok) throw new Error(body.error || `HTTP ${res.status}`);
    textBeforeCondense = source;
    labContextText.value = body.text;
    labContextUndo.hidden = false;
    renderLabContextCount();
    let message = "Not saved yet. Compare it with your original, because a summary can drop or change details.";
    if (body.new_numbers.length) {
      message = `Check these numbers, which aren't in your original: ${body.new_numbers.join(", ")}. ${message}`;
    }
    setLabContextStatus(message, true);
  } catch (err) {
    setLabContextStatus(`Couldn't condense it: ${err.message}`);
  } finally {
    labContextCondense.disabled = false;
    labContextText.readOnly = false;
  }
});

const labContextScan = document.getElementById("lab-context-scan");

labContextScan.addEventListener("click", async () => {
  const source = labContextText.value;
  setLabContextStatus("Scanning this chat…", true);
  labContextScan.disabled = true;
  labContextText.readOnly = true;
  try {
    const res = await fetch(`/api/chats/${currentChatId}/lab-notes`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ existing: source }),
    });
    const body = await res.json();
    if (!res.ok) throw new Error(body.error || `HTTP ${res.status}`);
    if (!body.text) {
      setLabContextStatus("Nothing new for the lab notes in this chat.", true);
      return;
    }
    textBeforeCondense = source;
    let separator = "";
    if (source.trim()) separator = "\n\n";
    labContextText.value = source.trimEnd() + separator + body.text;
    labContextUndo.hidden = false;
    renderLabContextCount();
    labContextText.scrollTop = labContextText.scrollHeight;
    setLabContextStatus("Added at the end. Not saved yet, so check it before you click Save.", true);
  } catch (err) {
    setLabContextStatus(`Couldn't scan the chat: ${err.message}`);
  } finally {
    labContextScan.disabled = false;
    labContextText.readOnly = false;
  }
});

labContextUndo.addEventListener("click", () => {
  labContextText.value = textBeforeCondense;
  forgetCondense();
  renderLabContextCount();
  setLabContextStatus("");
});

document.getElementById("lab-context-edit").addEventListener("click", async () => {
  setLabContextStatus("");
  labContextScan.hidden = currentChatId === null;
  forgetCondense();
  labContextText.value = "";
  renderLabContextCount();
  labContextModal.classList.add("show");
  try {
    const res = await fetch("/api/lab-context");
    const body = await res.json();
    if (!res.ok) throw new Error(body.error || `HTTP ${res.status}`);
    labContextText.value = body.text;
    labContextMaxChars = body.max_chars;
    renderLabContextCount();
  } catch (err) {
    setLabContextStatus(`Couldn't load it: ${err.message}`);
  }
});

document.getElementById("lab-context-cancel").addEventListener("click", () => {
  labContextModal.classList.remove("show");
});

document.getElementById("lab-context-save").addEventListener("click", async () => {
  setLabContextStatus("");
  try {
    const res = await fetch("/api/lab-context", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: labContextText.value }),
    });
    const body = await res.json();
    if (!res.ok) throw new Error(body.error || `HTTP ${res.status}`);
    labContextModal.classList.remove("show");
  } catch (err) {
    setLabContextStatus(`Couldn't save it: ${err.message}`);
  }
});

function detachFile(fileName) {
  attached.delete(fileName);
  saveAttached();
  updateAttachHint();
  renderFileList();
}

// Attached names the server would silently skip, as of the last file list.
function missingAttachments() {
  const missingNames = [];
  if (!filesLoaded) return missingNames;
  const namesOnDisk = new Set();
  for (const file of allFiles) {
    namesOnDisk.add(file.name);
  }
  for (const fileName of attached) {
    if (!namesOnDisk.has(fileName)) missingNames.push(fileName);
  }
  return missingNames;
}

// Deleting or renaming a file changes it in every chat's saved attachments,
// so it doesn't show as missing there. A chat's saved list is only read when
// that chat opens. `newName` null drops the file.
function replaceInSavedAttachments(fileName, newName) {
  try {
    const savedKeys = [];
    for (let index = 0; index < localStorage.length; index++) {
      const key = localStorage.key(index);
      if (key.startsWith(ATTACHED_KEY_PREFIX)) savedKeys.push(key);
    }
    for (const key of savedKeys) {
      const savedNames = JSON.parse(localStorage.getItem(key) || "[]");
      const keptNames = [];
      for (const savedName of savedNames) {
        if (savedName !== fileName) keptNames.push(savedName);
        else if (newName !== null) keptNames.push(newName);
      }
      localStorage.setItem(key, JSON.stringify(keptNames));
    }
  } catch {
    /* corrupt or unavailable storage: its chip will show as missing instead */
  }
}

function removeFromSavedAttachments(fileName) {
  replaceInSavedAttachments(fileName, null);
}

// One attached file in the composer's quick view: type icon, name, size,
// and a detach button that shows on hover.
function createAttachRow(fileName, fileInfo) {
  const isMissing = filesLoaded && fileInfo === null;

  const row = document.createElement("li");
  row.className = "attach-row";
  if (isMissing) row.classList.add("missing");

  const icon = document.createElement("span");
  icon.className = "attach-row-icon";
  icon.appendChild(faIcon(fileIconClass(fileName)));

  const nameEl = document.createElement("span");
  nameEl.className = "attach-row-name";
  nameEl.textContent = fileName;
  nameEl.title = fileName;

  const sizeEl = document.createElement("span");
  sizeEl.className = "attach-row-size";
  if (isMissing) {
    sizeEl.textContent = "missing";
  } else if (fileInfo) {
    sizeEl.textContent = formatFileSize(fileInfo.size);
  }

  const removeBtn = document.createElement("button");
  removeBtn.type = "button";
  removeBtn.className = "attach-row-remove";
  removeBtn.title = `Detach ${fileName}`;
  removeBtn.setAttribute("aria-label", `Detach ${fileName}`);
  removeBtn.replaceChildren(faIcon("xmark"));
  removeBtn.addEventListener("click", () => detachFile(fileName));

  row.append(icon, nameEl, sizeEl, removeBtn);
  return row;
}

// ---- the chat's Files tab: what's attached, as a list ----
// Clicking a row opens it in the viewer on the right of the window.
const attachmentListEl = document.getElementById("attachment-list");

function previewAttachment(fileName) {
  toggleViewer({ kind: "library", name: fileName, list: "attachments" });
}

// Folders whose attached files are folded away under their heading.
const collapsedAttachmentFolders = new Set();

function toggleAttachmentFolder(group) {
  if (collapsedAttachmentFolders.has(group.folder)) {
    collapsedAttachmentFolders.delete(group.folder);
  } else {
    collapsedAttachmentFolders.add(group.folder);
  }
  renderAttachmentsTab();
}

// The attached files grouped by their User Files folder, folders in
// alphabetical order. Files no longer in User Files come last, on their own.
function attachedFolderGroups() {
  const byFolder = new Map();
  const missing = [];
  for (const name of attached) {
    const file = fileByName(name);
    if (!file) {
      missing.push(name);
      continue;
    }
    if (!byFolder.has(file.folder)) byFolder.set(file.folder, []);
    byFolder.get(file.folder).push(name);
  }
  const folders = [...byFolder.keys()].sort((a, b) => a.localeCompare(b));
  const groups = [];
  for (const folder of folders) {
    groups.push({ folder: folder, names: byFolder.get(folder), missing: false });
  }
  if (missing.length > 0) groups.push({ folder: "No longer in User Files", names: missing, missing: true });
  return groups;
}

// The attached files still in User Files that the tab shows, in its order.
// Files in folded folders are left out, so stepping skips them.
function attachedNamesInOrder() {
  const names = [];
  for (const group of attachedFolderGroups()) {
    if (group.missing) continue;
    if (collapsedAttachmentFolders.has(group.folder)) continue;
    for (const name of group.names) names.push(name);
  }
  return names;
}


// Opens User Files on All files with the filters cleared, so the file is
// sure to be listed, and previews it there.
function showInUserFiles(fileName) {
  folderFilter = null;
  libraryView = "all";
  saveFilePlace();
  fileSearchEl.value = "";
  fileKindEl.value = "all";
  tagFilter.clear();
  activateTab("files");
  openViewer({ kind: "library", name: fileName, list: "files" });
  const row = fileList.querySelector("li.previewing");
  if (row) row.scrollIntoView({ block: "center" });
}

function detachAll() {
  attached.clear();
  saveAttached();
  updateAttachHint();
  renderFileList();
}

function attachmentMenuItems(fileName) {
  const file = fileByName(fileName);
  const items = [];
  if (file) {
    items.push(menuButton("eye", "Preview", () => {
      openViewer({ kind: "library", name: fileName, list: "attachments" });
    }));
    items.push(menuButton("expand", "Open large", () => openLibraryFile(file)));
    items.push(menuButton("download", "Download", () => downloadFile(file)));
    items.push(menuButton("folder-open", "Show in User Files", () => showInUserFiles(fileName)));
    if (file.address) {
      items.push(menuButton("arrow-right", `Go to answer ${file.address}`, () => openAddress(file.address)));
    }
    items.push(menuButton("copy", "Copy name", () => copyToClipboard(fileName)));
    items.push(menuSeparator());
  }
  items.push(menuButton("link-slash", "Detach from this chat", () => detachFile(fileName), { danger: true }));
  return items;
}

function buildAttachmentRow(fileName) {
  const file = fileByName(fileName);
  const isMissing = filesLoaded && file === null;
  const row = document.createElement("li");
  row.classList.toggle("previewing", viewedUserFileName() === fileName);
  row.classList.toggle("missing", isMissing);

  const icon = el("span", "file-icon");
  icon.appendChild(faIcon(fileIconClass(fileName)));
  const name = el("span", "attachment-name", fileName);
  name.title = fileName;
  row.append(icon, name);

  if (isMissing) {
    row.append(el("span", "attachment-missing", "Missing: deleted or renamed"));
  } else if (file) {
    const address = el("span", "col-address");
    if (file.address) address.appendChild(buildAddressLink(file.address));
    else address.appendChild(el("span", "no-address", "—"));
    const size = el("span", "col-size", formatFileSize(file.size));
    const date = el("span", "col-date", formatAddedDate(file.added));
    date.title = new Date(file.added * 1000).toLocaleString();
    row.append(address, size, date);
    row.title = `Preview ${fileName}`;
    row.addEventListener("click", (event) => {
      if (event.target.closest("button, a")) return;
      previewAttachment(fileName);
    });
  }

  const detach = el("button", "attachment-detach", "Detach");
  detach.type = "button";
  detach.title = `Detach ${fileName} from this chat`;
  detach.addEventListener("click", () => detachFile(fileName));
  row.appendChild(detach);
  row.addEventListener("contextmenu", (event) => {
    event.preventDefault();
    openFileMenu(row, attachmentMenuItems(fileName), pointerOf(event));
  });
  return row;
}

function renderAttachmentsTab() {
  attachmentBadgeEl.textContent = attached.size || "";
  attachmentListEl.replaceChildren();
  attachmentListEl.hidden = attached.size === 0;
  if (attached.size > 0) {
    const head = el("li", "attachment-list-head");
    head.append(
      el("span", "attachment-name", "Name"),
      el("span", "col-address", "Address"),
      el("span", "col-size", "Size"),
      el("span", "col-date", "Added"),
    );
    const detachAllBtn = el("button", "attachment-detach", "Detach all");
    detachAllBtn.type = "button";
    detachAllBtn.addEventListener("click", detachAll);
    head.appendChild(detachAllBtn);
    attachmentListEl.appendChild(head);
  }
  for (const group of attachedFolderGroups()) {
    const collapsed = collapsedAttachmentFolders.has(group.folder);
    const folderHead = el("li", "attachment-folder-head");
    const toggle = el("button", "attachment-folder-toggle");
    toggle.type = "button";
    toggle.setAttribute("aria-expanded", String(!collapsed));
    toggle.title = collapsed ? `Show files in ${group.folder}` : `Hide files in ${group.folder}`;
    toggle.append(
      faIcon(collapsed ? "chevron-right" : "chevron-down"),
      faIcon(collapsed ? "folder" : "folder-open"),
      el("span", "attachment-folder-name", group.folder),
      el("span", "attachment-folder-count", String(group.names.length)),
    );
    toggle.addEventListener("click", () => toggleAttachmentFolder(group));
    folderHead.appendChild(toggle);
    attachmentListEl.appendChild(folderHead);
    if (collapsed) continue;
    for (const fileName of group.names) {
      attachmentListEl.appendChild(buildAttachmentRow(fileName));
    }
  }
  attachmentsEmptyEl.hidden = attached.size > 0;
  attachmentsEmptyEl.textContent = "No files attached yet.";

  renderRhsFilePreviewer();
}

function updateAttachHint() {
  renderAttachmentsTab();
  renderOutputTray();
  attachHint.replaceChildren();
  attachHint.hidden = attached.size === 0;

  // Suggestions in an empty chat depend on what's attached.
  if (messagesEl.querySelector(".empty-state")) renderEmptyState();
  if (attached.size === 0) return;

  const summary = document.createElement("button");
  summary.type = "button";
  summary.className = "attach-summary";
  summary.setAttribute("aria-expanded", String(attachChipsExpanded));
  const noun = attached.size === 1 ? "file" : "files";
  summary.innerHTML = `<span>${attached.size} ${noun} attached</span><i class="fa-solid fa-chevron-up"></i>`;
  summary.addEventListener("click", (event) => {
    event.stopPropagation();
    attachChipsExpanded = !attachChipsExpanded;
    updateAttachHint();
  });
  attachHint.appendChild(summary);

  if (!attachChipsExpanded) return;

  // Quick view: the attached files in a popover above the summary, as a
  // list with a header that totals them and detaches them all.
  const popover = document.createElement("div");
  popover.className = "attach-popover";
  popover.addEventListener("click", (event) => event.stopPropagation());

  const infoByName = new Map();
  for (const file of allFiles) infoByName.set(file.name, file);
  const names = [...attached].sort((a, b) => a.localeCompare(b));
  let totalBytes = 0;
  for (const fileName of names) {
    const info = infoByName.get(fileName);
    if (info) totalBytes += info.size || 0;
  }

  const head = document.createElement("div");
  head.className = "attach-popover-head";
  const title = document.createElement("span");
  title.className = "attach-popover-title";
  title.textContent = `${names.length} ${noun} attached`;
  const total = document.createElement("span");
  total.className = "attach-popover-total";
  total.textContent = formatFileSize(totalBytes);
  const clearAll = document.createElement("button");
  clearAll.type = "button";
  clearAll.className = "attach-clear";
  clearAll.textContent = "Detach all";
  clearAll.addEventListener("click", () => {
    attached.clear();
    attachChipsExpanded = false;
    saveAttached();
    updateAttachHint();
    renderFileList();
  });
  head.append(title, total, clearAll);

  const list = document.createElement("ul");
  list.className = "attach-rows";
  for (const fileName of names) {
    list.appendChild(createAttachRow(fileName, infoByName.get(fileName) || null));
  }
  popover.append(head, list);
  attachHint.appendChild(popover);
}

// Clicking anywhere else closes the attached-files quick view.
document.addEventListener("click", () => {
  if (!attachChipsExpanded) return;
  attachChipsExpanded = false;
  updateAttachHint();
});

// Full list from the server, cached so search/filter/sort/attach-all don't
// need a round trip — they just re-filter and re-render this.
let allFiles = [];

// ---- how User Files are grouped ----
// Where a file came from (uploaded, or saved from a chat) comes from the
// server. The type is read off the extension. Tags are the user's own and
// are stored by the app, so every chat sees the same ones.
const FILE_KINDS = [
  { id: "table", label: "Tables", extensions: ["csv", "tsv", "xlsx", "xls", "json", "parquet"] },
  { id: "omics", label: "Sequences & omics", extensions: ["fa", "fasta", "fastq", "fq", "vcf", "bam", "sam", "bed", "gff", "mzml", "mzxml", "h5ad"] },
  { id: "image", label: "Images", extensions: ["png", "jpg", "jpeg", "gif", "svg", "tif", "tiff"] },
  { id: "document", label: "Documents", extensions: ["pdf", "md", "txt", "docx", "doc", "rtf"] },
  { id: "web", label: "Code & web", extensions: ["html", "htm", "py", "r", "ipynb", "js"] },
  { id: "archive", label: "Archives", extensions: ["zip", "gz", "tar", "bz2"] },
];
const OTHER_KIND = { id: "other", label: "Other" };

function fileKind(name) {
  const ext = name.split(".").pop().toLowerCase();
  for (const kind of FILE_KINDS) {
    if (kind.extensions.includes(ext)) return kind;
  }
  return OTHER_KIND;
}

// The places in the left column. A library view and a folder are never both
// picked: choosing one resets the other.
const LIBRARY_VIEWS = [
  { id: "all", label: "All files", icon: "layer-group" },
  { id: "attached", label: "Attached to this chat", icon: "paperclip" },
  { id: "upload", label: "Uploaded by me", icon: "arrow-up-from-bracket" },
  { id: "chat", label: "Saved from chats", icon: "comments" },
];
const UNSORTED_FOLDER = "Unsorted"; // library.UNSORTED_FOLDER on the server
const FILE_DRAG_TYPE = "application/x-biomnikhil-files";
const FILE_PLACE_KEY = "filesPlace";
const COLLAPSED_FOLDERS_KEY = "filesCollapsedFolders";

const fileKindEl = document.getElementById("file-kind");
const fileTagFiltersEl = document.getElementById("file-tag-filters");
const fileTagOptionsEl = document.getElementById("file-tag-options");
const fileClearFiltersBtn = document.getElementById("file-clear-filters");
const fileLibraryListEl = document.getElementById("file-library-list");
const fileFolderListEl = document.getElementById("file-folder-list");
const fileFolderOptionsEl = document.getElementById("file-folder-options");
const fileLocationEl = document.getElementById("file-location");
const fileSelectionBar = document.getElementById("file-selection-bar");
const fileSelectionCount = document.getElementById("file-selection-count");
const fileSelectAllEl = document.getElementById("file-select-all");
const fileMenuEl = document.getElementById("file-menu");
const fileMainEl = document.getElementById("file-main");
const filesPanel = document.getElementById("tab-files");

const tagFilter = new Set(); // tags a file must all have
const selectedFiles = new Set(); // names ticked for a bulk action
let libraryView = "all";
let folderFilter = null; // the folder picked on the left, or null for a library view
let madeFolders = []; // folders the user made, listed even while empty
const collapsedFolders = new Set(); // folders whose subfolders are hidden
let lastClickedName = null; // where a shift-click range starts
let renamingName = null; // the file whose name is being edited
let renamingFolder = null; // the folder whose name is being edited
let creatingFolder = false;
let tagEditingName = null; // the file whose tags are open for editing
let focusTagInput = false; // set by a tag action, so the next render refocuses
let uploadTargetFolder = null; // the folder the next file-picker upload goes into
let visibleFiles = []; // the rows on screen, in order, for shift-click ranges


function restoreFilePlace() {
  restoreViewer();
  try {
    const collapsed = JSON.parse(localStorage.getItem(COLLAPSED_FOLDERS_KEY) || "[]");
    for (const folder of collapsed) collapsedFolders.add(folder);
  } catch {
    /* blocked or corrupt storage: every folder starts open */
  }
  try {
    const saved = JSON.parse(localStorage.getItem(FILE_PLACE_KEY) || "null");
    if (saved && typeof saved.folder === "string") folderFilter = saved.folder;
    else if (saved && LIBRARY_VIEWS.some((view) => view.id === saved.view)) libraryView = saved.view;
  } catch {
    /* blocked or corrupt storage: start at All files */
  }
}

function saveFilePlace() {
  try {
    const place = folderFilter !== null ? { folder: folderFilter } : { view: libraryView };
    localStorage.setItem(FILE_PLACE_KEY, JSON.stringify(place));
  } catch {
    /* blocked storage: the page opens at All files next time */
  }
}

function toggleFolderCollapsed(folder) {
  if (collapsedFolders.has(folder)) collapsedFolders.delete(folder);
  else collapsedFolders.add(folder);
  try {
    localStorage.setItem(COLLAPSED_FOLDERS_KEY, JSON.stringify([...collapsedFolders]));
  } catch {
    /* blocked storage: the folders open again next time */
  }
  renderFileList();
}

// True when a listed folder above this one is collapsed.
function hiddenByCollapsedParent(folder, counts) {
  let parent = listedParentFolder(folder, counts);
  while (parent !== null) {
    if (collapsedFolders.has(parent)) return true;
    parent = listedParentFolder(parent, counts);
  }
  return false;
}

// True when some listed folder sits directly under this one.
function hasListedSubfolder(folder, counts) {
  for (const other of counts.keys()) {
    if (listedParentFolder(other, counts) === folder) return true;
  }
  return false;
}

function openFolder(folder) {
  folderFilter = folder;
  libraryView = "all";
  selectedFiles.clear();
  saveFilePlace();
  renderFileList();
}

function openLibraryView(viewId) {
  folderFilter = null;
  libraryView = viewId;
  selectedFiles.clear();
  saveFilePlace();
  renderFileList();
}

function fileByName(name) {
  for (const file of allFiles) {
    if (file.name === name) return file;
  }
  return null;
}

function filesMatchingSearch(file, term) {
  if (file.name.toLowerCase().includes(term)) return true;
  if ((file.chat_title || "").toLowerCase().includes(term)) return true;
  if ((file.address || "").includes(term)) return true;
  if (file.folder.toLowerCase().includes(term)) return true;
  for (const tag of file.tags) {
    if (tag.includes(term)) return true;
  }
  return false;
}

function inLibraryView(file, viewId) {
  if (viewId === "attached") return attached.has(file.name);
  if (viewId === "upload") return file.source === "upload";
  if (viewId === "chat") return file.source === "chat";
  return true;
}

function compareAddresses(first, second) {
  const firstParts = first.split(".");
  const secondParts = second.split(".");
  const length = Math.max(firstParts.length, secondParts.length);
  for (let index = 0; index < length; index++) {
    const difference = Number(firstParts[index] || 0) - Number(secondParts[index] || 0);
    if (difference !== 0) return difference;
  }
  return 0;
}

function sortFiles(files) {
  const [key, direction] = fileSortEl.value.split("-");
  files.sort((a, b) => {
    if (key === "address" && Boolean(a.address) !== Boolean(b.address)) {
      return a.address ? -1 : 1; // files without an address stay at the bottom
    }
    let order;
    if (key === "address" && a.address) order = compareAddresses(a.address, b.address);
    else if (key === "size") order = a.size - b.size;
    else if (key === "date") order = a.added - b.added;
    else order = a.name.localeCompare(b.name, undefined, { numeric: true });
    return direction === "desc" ? -order : order;
  });
}

// The files that pass the place on the left, the search, the type and the
// tag chips, in sort order.
function filteredFiles() {
  const term = fileSearchEl.value.trim().toLowerCase();
  const kind = fileKindEl.value;
  const visible = [];
  for (const file of allFiles) {
    if (folderFilter !== null && file.folder !== folderFilter) continue;
    if (folderFilter === null && !inLibraryView(file, libraryView)) continue;
    if (term && !filesMatchingSearch(file, term)) continue;
    if (kind !== "all" && fileKind(file.name).id !== kind) continue;
    let hasEveryTag = true;
    for (const tag of tagFilter) {
      if (!file.tags.includes(tag)) hasEveryTag = false;
    }
    if (!hasEveryTag) continue;
    visible.push(file);
  }
  sortFiles(visible);
  return visible;
}

// Filters inside the place, which "Clear filters" resets. The place stays.
function anyFileFilter() {
  const searching = fileSearchEl.value.trim() !== "";
  return searching || fileKindEl.value !== "all" || tagFilter.size > 0;
}

// Every folder to list: the ones files are in, plus empty ones the user made.
// Unsorted goes last, the rest alphabetically.
function folderCounts() {
  const counts = new Map();
  for (const folder of madeFolders) counts.set(folder, 0);
  for (const file of allFiles) {
    counts.set(file.folder, (counts.get(file.folder) || 0) + 1);
  }
  return counts;
}

// A run's subfolder is named "Chat title / data", so it sorts by each part
// in turn: that keeps it right under its chat's folder.
const SUBFOLDER_SEPARATOR = " / ";

function sortedFolderNames(counts) {
  const names = [...counts.keys()];
  names.sort((a, b) => {
    if (a === UNSORTED_FOLDER) return 1;
    if (b === UNSORTED_FOLDER) return -1;
    const aParts = a.split(SUBFOLDER_SEPARATOR);
    const bParts = b.split(SUBFOLDER_SEPARATOR);
    const shared = Math.min(aParts.length, bParts.length);
    for (let i = 0; i < shared; i++) {
      const order = aParts[i].localeCompare(bParts[i], undefined, { numeric: true });
      if (order !== 0) return order;
    }
    return aParts.length - bParts.length;
  });
  return names;
}

// The folder a subfolder sits in, if that one is listed too.
function listedParentFolder(folder, counts) {
  const cut = folder.lastIndexOf(SUBFOLDER_SEPARATOR);
  if (cut === -1) return null;
  const parent = folder.slice(0, cut);
  return counts.has(parent) ? parent : null;
}

// ---- API calls, each reporting its own failure in the status line ----

async function filesApi(url, body, failureText) {
  try {
    const res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || `server returned HTTP ${res.status}`);
    uploadStatus.textContent = "";
    return data;
  } catch (err) {
    uploadStatus.textContent = `${failureText}: ${err.message || err}`;
    return null;
  }
}

function pluralFiles(count) {
  return count === 1 ? "1 file" : `${count} files`;
}

async function moveFiles(names, folder) {
  const result = await filesApi("/api/files/move", { names, folder }, "Couldn't move the files");
  if (!result) return;
  const where = folder === null ? "their chats' folders" : `“${folder}”`;
  await refreshFiles();
  uploadStatus.textContent = `Moved ${pluralFiles(result.moved)} to ${where}.`;
}

async function changeTagsOf(names, add, remove) {
  const result = await filesApi("/api/files/tags", { names, add, remove }, "Couldn't change the tags");
  if (result) await refreshFiles();
  return Boolean(result);
}

async function deleteFiles(names) {
  const what = names.length === 1 ? `“${names[0]}”` : pluralFiles(names.length);
  const ok = await confirmModal(
    `This permanently deletes ${what} from disk. They'll disappear from the ` +
      `file list and from any chat that has them attached. This can't be undone.`,
    { title: names.length === 1 ? "Delete file?" : `Delete ${pluralFiles(names.length)}?` },
  );
  if (!ok) return;
  const result = await filesApi("/api/files/delete", { names }, "Couldn't delete");
  if (!result) return;
  for (const name of result.deleted) {
    attached.delete(name);
    selectedFiles.delete(name);
    removeFromSavedAttachments(name);
  }
  saveAttached();
  updateAttachHint();
  await refreshFiles();
  uploadStatus.textContent = `Deleted ${pluralFiles(result.deleted.length)}.`;
}

async function renameFile(file, typedName) {
  renamingName = null;
  const wanted = typedName.trim();
  if (!wanted || wanted === file.name) {
    renderFileList();
    return;
  }
  const result = await filesApi(
    `/api/files/${encodeURIComponent(file.name)}/rename`,
    { name: wanted },
    `Couldn't rename ${file.name}`,
  );
  if (!result) {
    renderFileList();
    return;
  }
  if (attached.has(file.name)) {
    attached.delete(file.name);
    attached.add(result.name);
  }
  replaceInSavedAttachments(file.name, result.name);
  if (selectedFiles.delete(file.name)) selectedFiles.add(result.name);
  if (viewedLibraryName() === file.name) {
    viewerRef = { kind: "library", name: result.name, list: viewerRef.list };
    saveViewerRef();
  }
  updateAttachHint();
  await refreshFiles();
}

function clickDownload(url, fileName) {
  const link = document.createElement("a");
  link.href = url;
  link.download = fileName;
  document.body.appendChild(link);
  link.click();
  link.remove();
}

function libraryFileUrl(name) {
  return `/api/files/${encodeURIComponent(name)}`;
}

function downloadFile(file) {
  clickDownload(`${libraryFileUrl(file.name)}?dl=1`, file.name);
}

// One file downloads as itself; several come as one zip.
async function downloadFiles(names) {
  if (names.length === 1) {
    downloadFile(fileByName(names[0]));
    return;
  }
  uploadStatus.textContent = `Zipping ${pluralFiles(names.length)}…`;
  try {
    const res = await fetch("/api/files/zip", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ names }),
    });
    if (!res.ok) {
      const data = await res.json().catch(() => ({}));
      throw new Error(data.error || `server returned HTTP ${res.status}`);
    }
    const blobUrl = URL.createObjectURL(await res.blob());
    clickDownload(blobUrl, "user-files.zip");
    setTimeout(() => URL.revokeObjectURL(blobUrl), 10000);
    uploadStatus.textContent = "";
  } catch (err) {
    uploadStatus.textContent = `Couldn't download the files: ${err.message || err}`;
  }
}

function openLibraryFile(file) {
  const ext = file.name.split(".").pop().toLowerCase();
  if (!VIEWABLE_EXT.has(ext)) {
    downloadFile(file);
    return;
  }
  showPreview(libraryFileUrl(file.name), file.name, file.name);
}

function toggleAttached(names, attach) {
  for (const name of names) {
    if (attach) attached.add(name);
    else attached.delete(name);
  }
  updateAttachHint();
  saveAttached();
  renderFileList();
}

async function createFolder(typedName) {
  creatingFolder = false;
  const name = typedName.trim();
  if (!name) {
    renderFileList();
    return;
  }
  const result = await filesApi("/api/folders", { name }, "Couldn't make the folder");
  if (!result) {
    renderFileList();
    return;
  }
  folderFilter = result.name;
  libraryView = "all";
  saveFilePlace();
  await refreshFiles();
}

async function renameFolder(folder, typedName) {
  renamingFolder = null;
  const newName = typedName.trim();
  if (!newName || newName === folder) {
    renderFileList();
    return;
  }
  const result = await filesApi(
    "/api/folders/rename",
    { name: folder, new_name: newName },
    `Couldn't rename “${folder}”`,
  );
  if (!result) {
    renderFileList();
    return;
  }
  if (folderFilter === folder) {
    folderFilter = result.name;
    saveFilePlace();
  }
  await refreshFiles();
}

async function deleteFolder(folder, count) {
  const ok = await confirmModal(
    count === 0
      ? `Remove the empty folder “${folder}”?`
      : `Remove the folder “${folder}”? Its ${pluralFiles(count)} stay in User Files and move to ${UNSORTED_FOLDER}.`,
    { title: "Delete folder?", confirmLabel: "Delete folder" },
  );
  if (!ok) return;
  const result = await filesApi("/api/folders/delete", { name: folder }, `Couldn't delete “${folder}”`);
  if (!result) return;
  if (folderFilter === folder) openLibraryView("all");
  await refreshFiles();
}

// ---- the pop-up menu (a file's ⋯, a folder's ⋯, and the bulk Move/Tag) ----

let fileMenuAnchor = null;
let fileMenuAnchorTop = 0; // where the anchor was when the menu opened

function closeFileMenu() {
  if (fileMenuAnchor) fileMenuAnchor.setAttribute("aria-expanded", "false");
  fileMenuAnchor = null;
  fileMenuEl.hidden = true;
  fileMenuEl.replaceChildren();
}

function menuButton(icon, label, action, { danger = false } = {}) {
  const button = document.createElement("button");
  button.type = "button";
  button.setAttribute("role", "menuitem");
  if (danger) button.className = "danger";
  button.append(faIcon(icon), document.createTextNode(label));
  button.addEventListener("click", () => {
    closeFileMenu();
    action();
  });
  return button;
}

function pointerOf(event) {
  return { x: event.clientX, y: event.clientY };
}

function menuSeparator() {
  return document.createElement("hr");
}

function menuHeading(text) {
  return el("div", "file-menu-head", text);
}

// Opens the menu under (or above, near the bottom of the window) `anchor`,
// or at `point` ({x, y}, the pointer) for a right-click.
function openFileMenu(anchor, items, point = null) {
  const wasOpenHere = fileMenuAnchor === anchor;
  closeFileMenu();
  if (wasOpenHere && !point) return; // a second click on the same ⋯ closes it
  fileMenuAnchor = anchor;
  anchor.setAttribute("aria-expanded", "true");
  fileMenuEl.replaceChildren(...items);
  fileMenuEl.hidden = false;

  const anchorBox = anchor.getBoundingClientRect();
  const menuBox = fileMenuEl.getBoundingClientRect();
  let left = anchorBox.right - menuBox.width;
  let top = anchorBox.bottom + 4;
  if (point) {
    left = Math.min(point.x, window.innerWidth - menuBox.width - 8);
    top = point.y;
  }
  if (left < 8) left = 8;
  if (top + menuBox.height > window.innerHeight - 8) {
    const above = point ? point.y : anchorBox.top - 4;
    top = Math.max(8, above - menuBox.height);
  }
  fileMenuEl.style.left = `${left}px`;
  fileMenuEl.style.top = `${top}px`;

  fileMenuAnchorTop = anchorBox.top;

  const firstInput = fileMenuEl.querySelector("input");
  const firstButton = fileMenuEl.querySelector("button");
  requestAnimationFrame(() => (firstInput || firstButton)?.focus({ preventScroll: true }));
}

document.addEventListener("click", (event) => {
  if (fileMenuEl.hidden) return;
  if (fileMenuEl.contains(event.target) || fileMenuAnchor?.contains(event.target)) return;
  closeFileMenu();
});
window.addEventListener("resize", closeFileMenu);
// Scrolling closes the menu, but only once the page has really moved: a
// two-finger click on a trackpad sends a scroll event of its own as the
// fingers land, which would shut the menu it just opened.
window.addEventListener("scroll", (event) => {
  if (fileMenuEl.hidden || fileMenuEl.contains(event.target) || !fileMenuAnchor) return;
  const moved = Math.abs(fileMenuAnchor.getBoundingClientRect().top - fileMenuAnchorTop);
  if (moved > 4) closeFileMenu();
}, true);

// The inputs inside the menu: Enter runs `onEnter` with the typed text.
function menuInput(placeholder, onEnter, listId = null) {
  const input = document.createElement("input");
  input.type = "text";
  input.className = "file-menu-input";
  input.placeholder = placeholder;
  input.maxLength = 80;
  if (listId) input.setAttribute("list", listId);
  input.addEventListener("keydown", (event) => {
    if (event.key === "Enter" && input.value.trim()) {
      event.preventDefault();
      const typed = input.value.trim();
      closeFileMenu();
      onEnter(typed);
    }
  });
  return input;
}

// "Move to…": a new folder by name, any existing folder, or back to each
// file's chat folder.
function moveMenuItems(names) {
  const items = [menuHeading(`Move ${pluralFiles(names.length)} to`)];
  items.push(menuInput("New folder name…", (typed) => moveFiles(names, typed)));

  const currentFolders = new Set();
  let anyFromChat = false;
  for (const name of names) {
    const file = fileByName(name);
    if (!file) continue;
    currentFolders.add(file.folder);
    if (file.chat_title && file.folder_chosen) anyFromChat = true;
  }

  const scroll = el("div", "file-menu-scroll");
  for (const folder of sortedFolderNames(folderCounts())) {
    const isHere = currentFolders.size === 1 && currentFolders.has(folder);
    const button = menuButton(isHere ? "folder-open" : "folder", folder, () => moveFiles(names, folder));
    if (isHere) button.disabled = true;
    scroll.appendChild(button);
  }
  items.push(scroll);
  if (anyFromChat) {
    items.push(menuSeparator());
    items.push(menuButton("rotate-left", "Back to its chat's folder", () => moveFiles(names, null)));
  }
  return items;
}

// "Tag…" for several files: type a new tag, or click one in use to put it on
// every file (or take it off, when they all have it already).
function tagMenuItems(names) {
  const items = [menuHeading(`Tags on ${pluralFiles(names.length)}`)];
  items.push(menuInput("Add a tag…", (typed) => changeTagsOf(names, [typed], []), "file-tag-options"));

  const holders = new Map();
  for (const file of allFiles) {
    for (const tag of file.tags) {
      if (!holders.has(tag)) holders.set(tag, 0);
      if (names.includes(file.name)) holders.set(tag, holders.get(tag) + 1);
    }
  }
  const scroll = el("div", "file-menu-scroll");
  for (const tag of [...holders.keys()].sort()) {
    const count = holders.get(tag);
    const everyFile = count === names.length;
    let icon = "square";
    if (everyFile) icon = "square-check";
    else if (count > 0) icon = "square-minus";
    scroll.appendChild(menuButton(icon, tag, () => {
      if (everyFile) changeTagsOf(names, [], [tag]);
      else changeTagsOf(names, [tag], []);
    }));
  }
  items.push(scroll);
  return items;
}

function fileMenuItems(file) {
  const items = [
    menuButton("eye", "Preview", () => previewFile(file.name)),
    menuButton("expand", "Open large", () => openLibraryFile(file)),
    menuButton("download", "Download", () => downloadFile(file)),
    menuSeparator(),
    menuButton("pen", "Rename", () => startRenameFile(file)),
    menuButton("folder", "Move to…", () => {
      // Reopens on the same row with the folder list.
      requestAnimationFrame(() => openFileMenu(moreButtonFor(file.name), moveMenuItems([file.name])));
    }),
    menuButton("tag", file.tags.length ? "Edit tags" : "Add tags", () => {
      tagEditingName = file.name;
      focusTagInput = true;
      openViewer({ kind: "library", name: file.name, list: "files" });
    }),
    menuButton(attached.has(file.name) ? "link-slash" : "paperclip",
      attached.has(file.name) ? "Detach from this chat" : "Attach to this chat",
      () => toggleAttached([file.name], !attached.has(file.name))),
  ];
  if (file.chat_id && file.chat_title) {
    items.push(menuButton("comments", `Go to “${file.chat_title}”`, () => goToChat(file.chat_id)));
  }
  items.push(menuButton("copy", "Copy name", () => navigator.clipboard?.writeText(file.name)));
  items.push(menuSeparator());
  items.push(menuButton("trash", "Delete", () => deleteFiles([file.name]), { danger: true }));
  return items;
}

function folderMenuItems(folder, count) {
  const items = [
    menuButton("arrow-up-from-bracket", "Upload into this folder", () => pickFilesToUpload(folder)),
  ];
  if (count > 0) {
    items.push(menuButton("download", "Download all", () => downloadFiles(namesInFolder(folder))));
  }
  if (folder !== UNSORTED_FOLDER) {
    items.push(menuSeparator());
    items.push(menuButton("pen", "Rename", () => {
      renamingFolder = folder;
      renderFileList();
    }));
    items.push(menuButton("trash", "Delete folder", () => deleteFolder(folder, count), { danger: true }));
  }
  return items;
}

function namesInFolder(folder) {
  const names = [];
  for (const file of allFiles) {
    if (file.folder === folder) names.push(file.name);
  }
  return names;
}

function moreButtonFor(name) {
  for (const row of fileList.children) {
    if (row.dataset.name === name) return row.querySelector(".file-more");
  }
  return fileList;
}

async function goToChat(chatId) {
  await selectChat(chatId);
  activateTab("task");
}

// ---- the left column ----

function buildPlaceRow({ label, icon, count, isOn, onOpen }) {
  const item = document.createElement("li");
  item.classList.toggle("on", isOn);
  const button = document.createElement("button");
  button.type = "button";
  button.className = "folder-open-btn";
  button.title = label;
  const name = el("span", "folder-name", label);
  const countEl = el("span", "folder-count", String(count));
  button.append(faIcon(icon), name, countEl);
  button.addEventListener("click", onOpen);
  item.appendChild(button);
  return item;
}

// A folder takes files dragged from the list (moved there) and files dragged
// in from the computer (uploaded into it).
function makeDropTarget(item, folder) {
  item.addEventListener("dragover", (event) => {
    const types = [...event.dataTransfer.types];
    if (!types.includes(FILE_DRAG_TYPE) && !types.includes("Files")) return;
    event.preventDefault();
    event.stopPropagation();
    event.dataTransfer.dropEffect = types.includes(FILE_DRAG_TYPE) ? "move" : "copy";
    item.classList.add("drop-target");
  });
  item.addEventListener("dragleave", (event) => {
    if (!item.contains(event.relatedTarget)) item.classList.remove("drop-target");
  });
  item.addEventListener("drop", (event) => {
    item.classList.remove("drop-target");
    const dragged = event.dataTransfer.getData(FILE_DRAG_TYPE);
    event.preventDefault();
    event.stopPropagation();
    if (dragged) {
      moveFiles(JSON.parse(dragged), folder);
    } else if (event.dataTransfer.files.length) {
      uploadFiles([...event.dataTransfer.files], { folder });
    }
  });
}

function buildInlineNameInput(className, value, label, onSave, onCancel) {
  const input = document.createElement("input");
  input.type = "text";
  input.className = className;
  input.value = value;
  input.maxLength = 80;
  input.setAttribute("aria-label", label);
  let settled = false;
  const settle = (save) => {
    if (settled) return;
    settled = true;
    if (save) onSave(input.value);
    else onCancel();
  };
  input.addEventListener("keydown", (event) => {
    if (event.key === "Enter") {
      event.preventDefault();
      settle(true);
    } else if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      settle(false);
    }
  });
  input.addEventListener("blur", () => settle(true));
  requestAnimationFrame(() => {
    input.focus();
    // Select the name without its extension, the part usually changed.
    const dot = value.lastIndexOf(".");
    input.setSelectionRange(0, dot > 0 && className === "rename-input" ? dot : value.length);
  });
  return input;
}

function renderLibraryList() {
  const counts = new Map();
  for (const view of LIBRARY_VIEWS) {
    let count = 0;
    for (const file of allFiles) {
      if (inLibraryView(file, view.id)) count += 1;
    }
    counts.set(view.id, count);
  }
  fileLibraryListEl.replaceChildren();
  for (const view of LIBRARY_VIEWS) {
    fileLibraryListEl.appendChild(buildPlaceRow({
      label: view.label,
      icon: view.icon,
      count: counts.get(view.id),
      isOn: folderFilter === null && libraryView === view.id,
      onOpen: () => openLibraryView(view.id),
    }));
  }
}

function renderFolderList() {
  const counts = folderCounts();
  if (folderFilter !== null && !counts.has(folderFilter)) {
    folderFilter = null;
    saveFilePlace();
  }

  fileFolderListEl.replaceChildren();
  fileFolderOptionsEl.replaceChildren();
  if (creatingFolder) {
    const item = document.createElement("li");
    item.appendChild(buildInlineNameInput("folder-rename-input", "", "New folder name",
      (typed) => createFolder(typed),
      () => {
        creatingFolder = false;
        renderFileList();
      }));
    item.querySelector("input").placeholder = "New folder name";
    fileFolderListEl.appendChild(item);
  }

  for (const folder of sortedFolderNames(counts)) {
    if (hiddenByCollapsedParent(folder, counts)) continue;
    const optionEl = document.createElement("option");
    optionEl.value = folder;
    fileFolderOptionsEl.appendChild(optionEl);

    const count = counts.get(folder);
    if (renamingFolder === folder) {
      const item = document.createElement("li");
      item.classList.add("on");
      item.appendChild(buildInlineNameInput("folder-rename-input", folder, `Rename ${folder}`,
        (typed) => renameFolder(folder, typed),
        () => {
          renamingFolder = null;
          renderFileList();
        }));
      fileFolderListEl.appendChild(item);
      continue;
    }

    // Under its listed parent, a subfolder shows only its own name.
    const isOn = folderFilter === folder;
    const parent = listedParentFolder(folder, counts);
    let label = folder;
    if (parent !== null) label = folder.slice(parent.length + SUBFOLDER_SEPARATOR.length);
    const item = buildPlaceRow({
      label,
      icon: isOn ? "folder-open" : "folder",
      count,
      isOn,
      onOpen: () => openFolder(folder),
    });
    item.querySelector(".folder-open-btn").title = folder;
    if (parent !== null) {
      const depth = folder.split(SUBFOLDER_SEPARATOR).length - 1;
      item.classList.add("subfolder");
      item.style.setProperty("--folder-depth", String(depth));
    }
    if (hasListedSubfolder(folder, counts)) {
      const collapsed = collapsedFolders.has(folder);
      const toggle = document.createElement("button");
      toggle.type = "button";
      toggle.className = "folder-toggle";
      const toggleLabel = collapsed ? `Show folders in ${folder}` : `Hide folders in ${folder}`;
      toggle.title = toggleLabel;
      toggle.setAttribute("aria-label", toggleLabel);
      toggle.setAttribute("aria-expanded", String(!collapsed));
      toggle.appendChild(faIcon(collapsed ? "chevron-right" : "chevron-down"));
      toggle.addEventListener("click", (event) => {
        event.stopPropagation();
        toggleFolderCollapsed(folder);
      });
      item.prepend(toggle);
    }
    const more = document.createElement("button");
    more.type = "button";
    more.className = "folder-more";
    more.title = `More for ${folder}`;
    more.setAttribute("aria-label", `More for ${folder}`);
    more.setAttribute("aria-haspopup", "menu");
    more.appendChild(faIcon("ellipsis"));
    more.addEventListener("click", (event) => {
      event.stopPropagation();
      openFileMenu(more, folderMenuItems(folder, count));
    });
    item.addEventListener("contextmenu", (event) => {
      event.preventDefault();
      openFileMenu(more, folderMenuItems(folder, count), pointerOf(event));
    });
    item.appendChild(more);
    makeDropTarget(item, folder);
    fileFolderListEl.appendChild(item);
  }
}

// The Folders heading hides or shows the whole folder list.
const FOLDERS_HIDDEN_KEY = "filesFoldersHidden";
const foldersToggleEl = document.getElementById("file-folders-toggle");

function setFoldersHidden(hidden) {
  fileFolderListEl.hidden = hidden;
  foldersToggleEl.setAttribute("aria-expanded", String(!hidden));
  foldersToggleEl.title = hidden ? "Show folders" : "Hide folders";
  foldersToggleEl.querySelector("i").className = hidden ? "fa-solid fa-chevron-right" : "fa-solid fa-chevron-down";
}

try {
  setFoldersHidden(localStorage.getItem(FOLDERS_HIDDEN_KEY) === "1");
} catch {
  /* blocked storage: the folder list starts open */
}

foldersToggleEl.addEventListener("click", () => {
  const hidden = !fileFolderListEl.hidden;
  setFoldersHidden(hidden);
  try {
    localStorage.setItem(FOLDERS_HIDDEN_KEY, hidden ? "1" : "0");
  } catch {
    /* blocked storage: the folder list opens again next time */
  }
});

document.getElementById("file-new-folder").addEventListener("click", () => {
  setFoldersHidden(false);
  creatingFolder = true;
  renderFileList();
});

// ---- filters above the list ----

// The type menu lists only the types the library has, with how many of each.
function renderKindFilter() {
  const counts = new Map();
  for (const file of allFiles) {
    const kind = fileKind(file.name);
    counts.set(kind.id, (counts.get(kind.id) || 0) + 1);
  }
  const previous = fileKindEl.value;
  fileKindEl.replaceChildren(option("all", "All types"));
  for (const kind of [...FILE_KINDS, OTHER_KIND]) {
    if (counts.has(kind.id)) fileKindEl.append(option(kind.id, `${kind.label} (${counts.get(kind.id)})`));
  }
  fileKindEl.value = counts.has(previous) ? previous : "all";
}

// One chip per tag in use, with how many files carry it. Clicking narrows the
// list to files with every chosen tag.
function renderTagFilters() {
  const counts = new Map();
  for (const file of allFiles) {
    for (const tag of file.tags) {
      counts.set(tag, (counts.get(tag) || 0) + 1);
    }
  }
  for (const tag of [...tagFilter]) {
    if (!counts.has(tag)) tagFilter.delete(tag);
  }

  const tags = [...counts.keys()].sort();
  fileTagOptionsEl.replaceChildren();
  fileTagFiltersEl.replaceChildren();
  fileTagFiltersEl.hidden = tags.length === 0;
  for (const tag of tags) {
    const optionEl = document.createElement("option");
    optionEl.value = tag;
    fileTagOptionsEl.appendChild(optionEl);

    const chip = document.createElement("button");
    chip.type = "button";
    chip.className = "tag-pill";
    chip.classList.toggle("on", tagFilter.has(tag));
    chip.append(faIcon("tag"), document.createTextNode(` ${tag} `));
    const count = document.createElement("span");
    count.className = "tag-count";
    count.textContent = counts.get(tag);
    chip.appendChild(count);
    chip.addEventListener("click", () => toggleTagFilter(tag));
    fileTagFiltersEl.appendChild(chip);
  }
}

function toggleTagFilter(tag) {
  if (tagFilter.has(tag)) tagFilter.delete(tag);
  else tagFilter.add(tag);
  renderFileList();
}

// The column headings sort; a second click on the same one flips the order.
const SORT_DEFAULT_DIRECTION = { name: "asc", address: "asc", size: "desc", date: "desc" };

function renderSortHeadings() {
  const [key, direction] = fileSortEl.value.split("-");
  for (const heading of document.querySelectorAll("#file-list-head .col-sort")) {
    const isOn = heading.dataset.sort === key;
    heading.classList.toggle("on", isOn);
    const label = heading.textContent;
    heading.replaceChildren(document.createTextNode(label));
    if (isOn) heading.appendChild(faIcon(direction === "asc" ? "arrow-up" : "arrow-down"));
  }
}

for (const heading of document.querySelectorAll("#file-list-head .col-sort")) {
  heading.addEventListener("click", () => {
    const [key, direction] = fileSortEl.value.split("-");
    const column = heading.dataset.sort;
    let nextDirection = SORT_DEFAULT_DIRECTION[column];
    if (key === column) nextDirection = direction === "asc" ? "desc" : "asc";
    fileSortEl.value = `${column}-${nextDirection}`;
    renderFileList();
  });
}

// ---- tags on one row ----

async function saveFileTags(file, tags) {
  const res = await fetch(`/api/files/${encodeURIComponent(file.name)}/tags`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ tags }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `server returned HTTP ${res.status}`);
  file.tags = data.tags;
}

async function changeFileTags(file, tags) {
  try {
    await saveFileTags(file, tags);
  } catch (err) {
    uploadStatus.textContent = `Couldn't save the tags for ${file.name}: ${err.message || err}`;
    return;
  }
  uploadStatus.textContent = "";
  focusTagInput = true;
  renderFileList();
}

// A tagged row's third line: its tags as chips (click one to filter by it).
function buildTagPills(file) {
  const line = document.createElement("div");
  line.className = "file-tags";
  for (const tag of file.tags) {
    const chip = document.createElement("button");
    chip.type = "button";
    chip.className = "tag-pill";
    chip.classList.toggle("on", tagFilter.has(tag));
    chip.title = `Show files tagged ${tag}`;
    chip.textContent = tag;
    chip.addEventListener("click", () => toggleTagFilter(tag));
    line.appendChild(chip);
  }
  return line;
}

// While editing, the chips remove their tag and a new one can be typed in;
// the library's existing tags are offered as suggestions.
function buildTagEditor(file) {
  const line = document.createElement("div");
  line.className = "file-tags";

  for (const tag of file.tags) {
    const chip = document.createElement("button");
    chip.type = "button";
    chip.className = "tag-pill";
    chip.title = `Remove the tag ${tag}`;
    chip.append(document.createTextNode(`${tag} `), faIcon("xmark"));
    chip.addEventListener("click", () => {
      const remaining = [];
      for (const other of file.tags) {
        if (other !== tag) remaining.push(other);
      }
      changeFileTags(file, remaining);
    });
    line.appendChild(chip);
  }

  const input = document.createElement("input");
  input.type = "text";
  input.className = "tag-input";
  input.placeholder = "Add a tag…";
  input.maxLength = 30;
  input.setAttribute("list", "file-tag-options");
  input.setAttribute("aria-label", `Add a tag to ${file.name}`);

  const addTyped = () => {
    const typed = [];
    for (const piece of input.value.split(",")) {
      const tag = piece.trim();
      if (tag) typed.push(tag);
    }
    input.value = "";
    if (typed.length === 0) return false;
    changeFileTags(file, [...file.tags, ...typed]);
    return true;
  };
  input.addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      addTyped();
    } else if (e.key === "Escape") {
      e.stopPropagation();
      tagEditingName = null;
      renderFileList();
    }
  });

  const done = document.createElement("button");
  done.type = "button";
  done.className = "tag-edit-btn";
  done.textContent = "Done";
  done.addEventListener("click", () => {
    tagEditingName = null;
    if (!addTyped()) renderFileList();
  });

  line.append(input, done);
  if (focusTagInput) {
    focusTagInput = false;
    requestAnimationFrame(() => input.focus());
  }
  return line;
}

// ---- one row ----

function startRenameFile(file) {
  renamingName = file.name;
  tagEditingName = null;
  renderFileList();
}

function formatAddedDate(seconds) {
  const added = new Date(seconds * 1000);
  const sameYear = added.getFullYear() === new Date().getFullYear();
  const options = sameYear ? { month: "short", day: "numeric" } : { year: "numeric", month: "short", day: "numeric" };
  return added.toLocaleDateString([], options);
}

// Plain click on a row's checkbox toggles it; shift-click ticks every row
// between it and the last one clicked.
function clickSelect(name, withShift) {
  if (withShift && lastClickedName !== null) {
    const names = [];
    for (const file of visibleFiles) names.push(file.name);
    const from = names.indexOf(lastClickedName);
    const to = names.indexOf(name);
    if (from !== -1 && to !== -1) {
      const start = Math.min(from, to);
      const end = Math.max(from, to);
      for (let index = start; index <= end; index++) selectedFiles.add(names[index]);
      renderFileList();
      return;
    }
  }
  if (selectedFiles.has(name)) selectedFiles.delete(name);
  else selectedFiles.add(name);
  lastClickedName = name;
  renderFileList();
}

// A row's tags, after its name: the first one, then how many more.
const ROW_TAG_LIMIT = 1;

function buildRowTags(file) {
  const tags = el("span", "row-tags");
  let shown = 0;
  for (const tag of file.tags) {
    if (shown === ROW_TAG_LIMIT) break;
    const chip = el("button", "tag-pill", tag);
    chip.type = "button";
    chip.classList.toggle("on", tagFilter.has(tag));
    chip.title = `Show files tagged ${tag}`;
    chip.addEventListener("click", () => toggleTagFilter(tag));
    tags.appendChild(chip);
    shown += 1;
  }
  const hidden = file.tags.length - shown;
  if (hidden > 0) {
    const more = el("span", "row-tags-more", `+${hidden}`);
    more.title = file.tags.slice(shown).join(", ");
    tags.appendChild(more);
  }
  return tags;
}

// The answer a file was saved from, as round.step; a dash when it has none.
function buildAddressCell(file) {
  const cell = el("span", "col-address");
  if (file.address) cell.appendChild(buildAddressLink(file.address));
  else cell.appendChild(el("span", "no-address", "—"));
  return cell;
}

function buildFileRow(f) {
  const li = document.createElement("li");
  li.dataset.name = f.name;
  li.classList.toggle("selected", selectedFiles.has(f.name));
  li.classList.toggle("previewing", viewedUserFileName() === f.name);
  li.draggable = renamingName !== f.name;

  const check = document.createElement("input");
  check.type = "checkbox";
  check.className = "file-check";
  check.checked = selectedFiles.has(f.name);
  check.setAttribute("aria-label", `Select ${f.name}`);
  check.addEventListener("click", (event) => {
    event.preventDefault(); // the render sets it
    clickSelect(f.name, event.shiftKey);
  });

  const icon = document.createElement("span");
  icon.className = "file-icon";
  icon.appendChild(faIcon(fileIconClass(f.name)));

  const meta = document.createElement("span");
  meta.className = "meta";
  if (renamingName === f.name) {
    meta.appendChild(buildInlineNameInput("rename-input", f.name, `Rename ${f.name}`,
      (typed) => renameFile(f, typed),
      () => {
        renamingName = null;
        renderFileList();
      }));
  } else {
    const name = el("button", "name-btn", f.name);
    name.type = "button";
    name.title = `Preview ${f.name}`;
    name.addEventListener("click", () => previewFile(f.name));
    meta.appendChild(name);
    if (f.tags.length > 0) meta.appendChild(buildRowTags(f));
  }

  const address = buildAddressCell(f);
  const size = el("span", "col-size", formatFileSize(f.size));
  const date = el("span", "col-date", formatAddedDate(f.added));
  date.title = new Date(f.added * 1000).toLocaleString();

  const toggle = document.createElement("button");
  toggle.type = "button";
  toggle.className = "attach-toggle";
  const on = attached.has(f.name);
  toggle.classList.toggle("on", on);
  toggle.replaceChildren(
    ...(on ? [faIcon("check"), document.createTextNode(" Attached")] : [document.createTextNode("Attach")])
  );
  toggle.addEventListener("click", () => toggleAttached([f.name], !attached.has(f.name)));

  const more = document.createElement("button");
  more.type = "button";
  more.className = "file-more";
  more.title = "More actions";
  more.setAttribute("aria-label", `More actions for ${f.name}`);
  more.setAttribute("aria-haspopup", "menu");
  more.appendChild(faIcon("ellipsis"));
  more.addEventListener("click", (event) => {
    event.stopPropagation();
    openFileMenu(more, fileMenuItems(f));
  });

  // A click on the row previews it. Shift-click ticks a range and
  // Cmd/Ctrl-click ticks just this one, as in a file manager.
  li.addEventListener("click", (event) => {
    if (event.target.closest("button, input, a")) return;
    if (event.shiftKey) {
      clickSelect(f.name, true);
      return;
    }
    if (event.metaKey || event.ctrlKey) {
      clickSelect(f.name, false);
      return;
    }
    lastClickedName = f.name;
    previewFile(f.name);
  });
  li.addEventListener("dblclick", (event) => {
    if (event.target.closest("button, input, a")) return;
    openLibraryFile(f);
  });
  li.addEventListener("contextmenu", (event) => {
    if (event.target.closest("input")) return;
    event.preventDefault();
    openFileMenu(more, fileMenuItems(f), pointerOf(event));
  });

  // Dragging a ticked row takes every ticked file along.
  li.addEventListener("dragstart", (event) => {
    const names = selectedFiles.has(f.name) ? [...selectedFiles] : [f.name];
    event.dataTransfer.setData(FILE_DRAG_TYPE, JSON.stringify(names));
    event.dataTransfer.setData("text/plain", names.join("\n"));
    event.dataTransfer.effectAllowed = "move";
    li.classList.add("dragging");
  });
  li.addEventListener("dragend", () => li.classList.remove("dragging"));

  li.append(check, icon, meta, address, size, date, toggle, more);
  return li;
}

// ---- the preview pane: the clicked file, its address and details ----

function previewFile(name) {
  openViewer({ kind: "library", name: name, list: "files" });
}

// Dragging the pane's left edge sets its width, kept for next time.
function buildPaneResizer() {
  const handle = el("div", "pane-resize");
  handle.title = "Drag to resize";
  handle.addEventListener("pointerdown", (event) => {
    event.preventDefault();
    handle.setPointerCapture(event.pointerId);
    handle.classList.add("dragging");
  });
  handle.addEventListener("pointermove", (event) => {
    if (!handle.hasPointerCapture(event.pointerId)) return;
    const widest = window.innerWidth * 0.7;
    const wanted = window.innerWidth - event.clientX;
    const width = Math.round(Math.min(Math.max(wanted, 320), widest));
    document.documentElement.style.setProperty("--viewer-width", `${width}px`);
  });
  handle.addEventListener("pointerup", (event) => {
    handle.releasePointerCapture(event.pointerId);
    handle.classList.remove("dragging");
    try {
      const width = parseInt(document.documentElement.style.getPropertyValue("--viewer-width"), 10);
      if (width > 0) localStorage.setItem(VIEWER_WIDTH_KEY, String(width));
    } catch {
      /* blocked storage: the width resets next time */
    }
  });
  return handle;
}


function buildPreviewFact(label, ...content) {
  const fact = el("div", "fact");
  fact.appendChild(el("dt", null, label));
  const value = el("dd");
  value.append(...content);
  fact.appendChild(value);
  return fact;
}

// The address in full (chat.round.step), which opens that answer, and a copy button.
function buildPreviewAddress(file) {
  if (!file.address) {
    const text = file.source === "chat" ? "Not recorded" : "None, it was uploaded";
    return [el("span", "no-address", text)];
  }
  const address = el("button", "preview-address", file.address);
  address.type = "button";
  address.title = `Open the chat at ${file.address}`;
  address.addEventListener("click", () => openAddress(file.address));
  addAddressContextMenu(address, file.address);
  const copy = el("button", "pane-link preview-address-copy");
  copy.type = "button";
  copy.title = "Copy the address";
  copy.setAttribute("aria-label", "Copy the address");
  copy.appendChild(faIcon("copy"));
  copy.addEventListener("click", async () => {
    await copyToClipboard(file.address);
    copy.replaceChildren(faIcon("check"));
    setTimeout(() => { copy.replaceChildren(faIcon("copy")); }, 1200);
  });
  return [address, copy];
}

function buildPreviewSource(file) {
  if (file.source !== "chat") return [document.createTextNode("Uploaded")];
  const parts = [document.createTextNode("Saved from chat")];
  if (file.chat_id && file.chat_title) {
    parts.push(document.createTextNode(" "));
    const link = el("button", "pane-link", file.chat_title);
    link.type = "button";
    link.title = "Open this chat";
    link.addEventListener("click", () => goToChat(file.chat_id));
    parts.push(link);
  }
  return parts;
}

// The file a preprocessed copy was cleaned from: a link that shows it in
// User Files, or just its name once it's gone.
function buildPreviewOriginal(file) {
  if (!fileByName(file.derived_from)) {
    return [document.createTextNode(`${file.derived_from} (no longer in User Files)`)];
  }
  const link = el("button", "pane-link", file.derived_from);
  link.type = "button";
  link.title = `Show ${file.derived_from} in User Files`;
  link.addEventListener("click", () => showInUserFiles(file.derived_from));
  return [link];
}

function buildPreviewTags(file) {
  if (tagEditingName === file.name) return [buildTagEditor(file)];
  const parts = [];
  if (file.tags.length > 0) parts.push(buildTagPills(file));
  const edit = el("button", "tag-edit-btn");
  edit.type = "button";
  const hasTags = file.tags.length > 0;
  edit.replaceChildren(faIcon(hasTags ? "pen" : "plus"), document.createTextNode(hasTags ? " Edit" : " Add tag"));
  edit.addEventListener("click", () => {
    tagEditingName = file.name;
    focusTagInput = true;
    renderFileList();
  });
  parts.push(edit);
  return parts;
}

// Greyed out for a type the app can't show.
function buildOpenLargeButton(fileName, onOpen) {
  const open = buildPaneButton("expand", "Open large", onOpen);
  const ext = fileName.split(".").pop().toLowerCase();
  if (!VIEWABLE_EXT.has(ext)) {
    open.disabled = true;
    open.title = "No preview for this type of file";
  }
  return open;
}

// A User File is in the app already; this matches an output's saved button.
function buildAlreadySavedButton() {
  const button = document.createElement("button");
  button.type = "button";
  button.className = "save-app-btn saved";
  button.title = "In User Files";
  button.outputFiles = []; // nothing to save, so syncSaveButtons keeps it saved
  button.replaceChildren(faIcon("check"), document.createTextNode("Saved to app"));
  return button;
}

function buildAttachButton(fileName) {
  const isAttached = attached.has(fileName);
  const attach = el("button", "pane-btn");
  attach.type = "button";
  attach.classList.toggle("on", isAttached);
  attach.replaceChildren(
    faIcon(isAttached ? "check" : "paperclip"),
    document.createTextNode(isAttached ? " Attached" : " Attach"),
  );
  attach.addEventListener("click", () => toggleAttached([fileName], !isAttached));
  return attach;
}

// The body is kept while the same file stays open, so tagging or attaching
// it doesn't reload the preview or lose an image's zoom.
// `url` and `key` default to a User File's; a run's output passes its own.
function previewBodyFor(file, paneState, { url = libraryFileUrl(file.name), key = file.name } = {}) {
  if (paneState.bodyName === key && paneState.bodyEl) return paneState.bodyEl;
  paneState.bodyName = key;
  const body = el("div", "preview-body pane-body");
  paneState.bodyEl = body;
  const ext = file.name.split(".").pop().toLowerCase();
  if (!VIEWABLE_EXT.has(ext)) {
    body.appendChild(el("div", "pane-no-preview", "No preview for this type of file. Download it to open it."));
    return body;
  }
  body.appendChild(el("div", "preview-loading", "Loading…"));
  buildPreviewContent(url, file.name).then((content) => {
    if (paneState.bodyEl === body) body.replaceChildren(content);
  });
  return body;
}

// Fills a preview pane with one file: its name, actions, address and
// details, then the preview itself. The chat's Files tab shows tags without
// the editor, which lives on the User Files page.
function buildPaneStepper(index, count, onStep) {
  const stepper = el("div", "pane-stepper");
  const previous = el("button", "pane-step");
  previous.type = "button";
  previous.title = "Previous file (↑)";
  previous.setAttribute("aria-label", "Previous file");
  previous.appendChild(faIcon("chevron-up"));
  // A file no longer in the list (index -1) can step back into it either way.
  const inList = index >= 0;
  previous.disabled = count === 0 || (inList && index <= 0);
  previous.addEventListener("click", () => onStep(-1));
  const next = el("button", "pane-step");
  next.type = "button";
  next.title = "Next file (↓)";
  next.setAttribute("aria-label", "Next file");
  next.appendChild(faIcon("chevron-down"));
  next.disabled = count === 0 || (inList && index >= count - 1);
  next.addEventListener("click", () => onStep(1));
  const positionText = inList ? `${index + 1} of ${count}` : "Not in list";
  stepper.append(previous, el("span", "pane-position", positionText), next);
  return stepper;
}

// One preview pane for every file list: the Files page, the chat's Files
// tab and its Outputs tab. `pane` says what to show (see viewerPane): its
// name, address, actions and details.
function fillPreviewPane(paneEl, pane, paneState, { onClose, position, resizable = false }) {
  const head = el("div", "pane-head");
  const icon = el("span", "file-icon");
  icon.appendChild(faIcon(fileIconClass(pane.name)));
  const name = el("h3", "pane-name", pane.name);
  name.title = pane.title;
  const close = el("button", "pane-close");
  close.type = "button";
  close.title = "Close the preview";
  close.setAttribute("aria-label", "Close the preview");
  close.appendChild(faIcon("xmark"));
  close.addEventListener("click", onClose);
  head.append(icon, name);
  if (position) head.appendChild(buildPaneStepper(position.index, position.count, position.onStep));
  head.appendChild(close);

  const actions = el("div", "pane-actions");
  actions.append(...pane.actions);

  const facts = el("dl", "pane-facts");
  facts.append(...pane.facts);

  const body = previewBodyFor({ name: pane.name }, paneState, { url: pane.url, key: pane.key });
  paneEl.replaceChildren(head, actions, facts, body);
  if (resizable) paneEl.appendChild(buildPaneResizer());
}

function buildPaneButton(icon, label, onClick) {
  const button = el("button", "pane-btn");
  button.type = "button";
  button.replaceChildren(faIcon(icon), document.createTextNode(` ${label}`));
  button.addEventListener("click", onClick);
  return button;
}

function indexOfName(files, name) {
  for (let index = 0; index < files.length; index++) {
    if (files[index].name === name) return index;
  }
  return -1;
}


// ---- the whole page ----

function placeTitle() {
  if (folderFilter !== null) return folderFilter;
  for (const view of LIBRARY_VIEWS) {
    if (view.id === libraryView) return view.label;
  }
  return "All files";
}

function emptyListText() {
  if (allFiles.length === 0) return "No files yet. Upload some, or use “Save to app” on a file an agent made.";
  if (anyFileFilter()) return "No files match these filters";
  if (folderFilter !== null) return "This folder is empty. Drop files here, or drag files onto it in the list on the left.";
  if (libraryView === "attached") return "Nothing is attached to this chat yet.";
  return "No files here";
}

function renderSelectionBar() {
  for (const name of [...selectedFiles]) {
    if (!visibleFiles.some((file) => file.name === name)) selectedFiles.delete(name);
  }
  const count = selectedFiles.size;
  // Always shown, so the list doesn't jump; the actions wait for a selection.
  fileSelectionBar.classList.toggle("empty", count === 0);
  fileSelectionCount.textContent = count === 0
    ? "No files selected. Tick some to act on them."
    : `${pluralFiles(count)} selected`;
  let attachedCount = 0;
  for (const name of selectedFiles) {
    if (attached.has(name)) attachedCount += 1;
  }
  for (const button of fileSelectionBar.querySelectorAll("button[data-action]")) {
    button.disabled = count === 0;
  }
  fileSelectionBar.querySelector('[data-action="attach"]').hidden = count > 0 && attachedCount === count;
  fileSelectionBar.querySelector('[data-action="detach"]').hidden = attachedCount === 0;
  fileSelectionBar.querySelector('[data-action="clear"]').hidden = count === 0;

  fileSelectAllEl.disabled = visibleFiles.length === 0;
  fileSelectAllEl.checked = visibleFiles.length > 0 && count === visibleFiles.length;
  fileSelectAllEl.indeterminate = count > 0 && count < visibleFiles.length;
}

function renderFileList() {
  renderLibraryList();
  renderFolderList();
  renderKindFilter();
  renderTagFilters();
  renderSortHeadings();
  visibleFiles = filteredFiles();
  renderSelectionBar();

  fileLocationEl.textContent = placeTitle();
  fileLocationEl.title = placeTitle();

  // "Attach all" acts on whatever's currently visible (filtered), and
  // flips to "Detach all" once every visible file is already attached.
  const allVisibleAttached = visibleFiles.length > 0 && visibleFiles.every((f) => attached.has(f.name));
  attachAllBtn.textContent = allVisibleAttached ? "Detach all" : "Attach all";
  attachAllBtn.classList.toggle("all-on", allVisibleAttached);
  attachAllBtn.disabled = visibleFiles.length === 0;

  let countText = "";
  if (allFiles.length) {
    let shownBytes = 0;
    for (const file of visibleFiles) shownBytes += file.size;
    countText = `${pluralFiles(visibleFiles.length)} · ${formatFileSize(shownBytes)} · ${attached.size} attached`;
  }
  fileCountEl.textContent = countText;
  fileClearFiltersBtn.hidden = !anyFileFilter();

  fileList.replaceChildren();
  for (const f of visibleFiles) {
    fileList.appendChild(buildFileRow(f));
  }
  if (visibleFiles.length === 0) {
    fileList.appendChild(el("li", "empty", emptyListText()));
  }
  renderRhsFilePreviewer();
}

attachAllBtn.addEventListener("click", () => {
  const allVisibleAttached = visibleFiles.length > 0 && visibleFiles.every((f) => attached.has(f.name));
  const names = [];
  for (const file of visibleFiles) names.push(file.name);
  toggleAttached(names, !allVisibleAttached);
});

fileSelectAllEl.addEventListener("change", () => {
  const selectAll = selectedFiles.size < visibleFiles.length;
  selectedFiles.clear();
  if (selectAll) {
    for (const file of visibleFiles) selectedFiles.add(file.name);
  }
  renderFileList();
});

fileSelectionBar.addEventListener("click", (event) => {
  const button = event.target.closest("button[data-action]");
  if (!button) return;
  const names = [...selectedFiles];
  const action = button.dataset.action;
  if (action === "attach") toggleAttached(names, true);
  else if (action === "detach") toggleAttached(names, false);
  else if (action === "move") openFileMenu(button, moveMenuItems(names));
  else if (action === "tag") openFileMenu(button, tagMenuItems(names));
  else if (action === "download") downloadFiles(names);
  else if (action === "delete") deleteFiles(names);
  else if (action === "clear") {
    selectedFiles.clear();
    renderFileList();
  }
});

fileSearchEl.addEventListener("input", renderFileList);
fileSortEl.addEventListener("change", renderFileList);
fileKindEl.addEventListener("change", renderFileList);
fileClearFiltersBtn.addEventListener("click", () => {
  fileSearchEl.value = "";
  fileKindEl.value = "all";
  tagFilter.clear();
  renderFileList();
});

// Keys on the files page, when no text box has focus: Cmd/Ctrl+A ticks every
// file shown, Delete removes the ticked ones, F2 renames the one ticked file,
// / jumps to search, and Esc closes the menu, then clears the selection.
document.addEventListener("keydown", (event) => {
  if (!filesPanel.classList.contains("active")) return;
  if (confirmModalEl.classList.contains("show") || previewModal.classList.contains("show")) return;
  if (event.key === "Escape" && !fileMenuEl.hidden) {
    closeFileMenu();
    event.stopImmediatePropagation();
    return;
  }
  const typing = event.target.closest?.("input, textarea, select, [contenteditable='true']");
  if (typing) return;
  if (event.key === "Escape" && selectedFiles.size > 0) {
    selectedFiles.clear();
    renderFileList();
    event.stopImmediatePropagation();
  } else if (event.key === "Escape" && viewerRef !== null) {
    closeViewer();
    event.stopImmediatePropagation();
  } else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
    event.preventDefault();
    stepViewer("files", event.key === "ArrowDown" ? 1 : -1);
  } else if (event.key === "Enter" && viewerRef !== null && !event.target.closest?.("button, a")) {
    event.preventDefault();
    openViewerLarge();
  } else if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "a") {
    event.preventDefault();
    for (const file of visibleFiles) selectedFiles.add(file.name);
    renderFileList();
  } else if ((event.key === "Delete" || event.key === "Backspace") && selectedFiles.size > 0) {
    event.preventDefault();
    deleteFiles([...selectedFiles]);
  } else if (event.key === "F2" && selectedFiles.size === 1) {
    event.preventDefault();
    startRenameFile(fileByName([...selectedFiles][0]));
  } else if (event.key === "/") {
    event.preventDefault();
    fileSearchEl.focus();
  }
}, true);

async function refreshFiles() {
  try {
    const res = await fetch("/api/files");
    if (!res.ok) throw new Error(`server returned HTTP ${res.status}`);
    const { files, folders } = await res.json();
    allFiles = files || [];
    madeFolders = folders || [];
    filesLoaded = true;
    savedOutputKeys.clear();
    for (const file of allFiles) {
      if (file.task_id && file.origin_path) savedOutputKeys.add(`${file.task_id}/${file.origin_path}`);
    }
    syncSaveButtons();
    // An attachment whose file is gone stays listed, so its chip can say so.
    updateAttachHint();
    renderFileList();
  } catch (err) {
    const detail = err instanceof TypeError
      ? "can't reach the server. Is it still running?"
      : err.message || String(err);
    fileList.replaceChildren(el("li", "empty", `Could not load file list: ${detail}`));
  }
}

restoreFilePlace();

// The Files tab's status line isn't visible from the Task tab, so uploads
// started there report here too. A success shows as chips instead.
const taskUploadStatus = document.getElementById("task-upload-status");

const attachmentsUploadStatus = document.getElementById("attachments-upload-status");

function setTaskUploadStatus(text) {
  taskUploadStatus.textContent = text;
  taskUploadStatus.hidden = !text;
  attachmentsUploadStatus.textContent = text;
  attachmentsUploadStatus.hidden = !text;
}

// `folder` puts the uploads in that folder; without one they file under the
// open chat (or Unsorted).
async function uploadFiles(files, { folder = null } = {}) {
  if (!files.length) return;
  const form = new FormData();
  for (const f of files) form.append("files", f);
  if (currentChatId) form.append("chat_id", currentChatId);
  if (folder !== null) form.append("folder", folder);
  uploadStatus.textContent = "Uploading…";
  setTaskUploadStatus("Uploading…");
  try {
    const res = await fetch("/api/files", { method: "POST", body: form });
    const data = await res.json();
    if (data.error) throw new Error(data.error);
    uploadStatus.textContent = `Uploaded: ${data.saved.join(", ")}`;
    setTaskUploadStatus("");
    for (const name of data.saved) attached.add(name);
    updateAttachHint();
    saveAttached();
    await refreshFiles();
  } catch (err) {
    uploadStatus.textContent = `Upload failed: ${err.message || err}`;
    setTaskUploadStatus(`Upload failed: ${err.message || err}`);
  }
}

// The file picker is shared with the composer's attach menu, so the folder
// the next pick goes into is set just before it opens.
function pickFilesToUpload(folder) {
  uploadTargetFolder = folder;
  fileInput.click();
}

// From the files page, uploads land in the folder that's open.
function openFolderForUpload() {
  return filesPanel.classList.contains("active") ? folderFilter : null;
}

document.getElementById("file-upload-btn").addEventListener("click", () => pickFilesToUpload(openFolderForUpload()));
const attachButton = document.getElementById("composer-attach");
const attachMenu = document.getElementById("attach-menu");

function setAttachMenuOpen(open) {
  attachMenu.hidden = !open;
  attachButton.setAttribute("aria-expanded", String(open));
}

attachButton.addEventListener("click", (e) => {
  e.stopPropagation();
  setAttachMenuOpen(attachMenu.hidden);
});
document.addEventListener("click", () => setAttachMenuOpen(false));
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape") setAttachMenuOpen(false);
});
document.getElementById("attach-upload").addEventListener("click", () => pickFilesToUpload(null));
document.getElementById("attach-library").addEventListener("click", () => activateTab("files"));
attachmentsChooseBtn.addEventListener("click", () => activateTab("files"));
document.getElementById("attachments-upload").addEventListener("click", () => pickFilesToUpload(null));
fileInput.addEventListener("change", () => {
  uploadFiles([...fileInput.files], { folder: uploadTargetFolder });
  uploadTargetFolder = null;
  fileInput.value = "";
});

// Files from the computer can be dropped anywhere on the list side of the
// files page; they go into the open folder.
fileMainEl.addEventListener("dragover", (event) => {
  if (!dragHasFiles(event)) return;
  event.preventDefault();
  fileMainEl.classList.add("dragover");
});
fileMainEl.addEventListener("dragleave", (event) => {
  if (fileMainEl.contains(event.relatedTarget)) return;
  fileMainEl.classList.remove("dragover");
});
fileMainEl.addEventListener("drop", (event) => {
  fileMainEl.classList.remove("dragover");
  if (!dragHasFiles(event)) return;
  event.preventDefault();
  uploadFiles([...event.dataTransfer.files], { folder: folderFilter });
});

// Files dropped on the chat's Files tab are uploaded and attached to the chat.
const attachmentsPanel = document.getElementById("tab-attachments");
attachmentsPanel.addEventListener("dragover", (event) => {
  if (!dragHasFiles(event)) return;
  event.preventDefault();
  attachmentsPanel.classList.add("dragover");
});
attachmentsPanel.addEventListener("dragleave", (event) => {
  if (attachmentsPanel.contains(event.relatedTarget)) return;
  attachmentsPanel.classList.remove("dragover");
});
attachmentsPanel.addEventListener("drop", (event) => {
  attachmentsPanel.classList.remove("dragover");
  if (!dragHasFiles(event)) return;
  event.preventDefault();
  uploadFiles([...event.dataTransfer.files]);
});

// Keys on the chat's Files tab, when no text box has focus: up and down
// step through the previews, Enter opens one large, Esc shuts the preview.
document.addEventListener("keydown", (event) => {
  if (!attachmentsPanel.classList.contains("active")) return;
  if (previewModal.classList.contains("show") || confirmModalEl.classList.contains("show")) return;
  if (event.target.closest?.("input, textarea, select, [contenteditable='true']")) return;
  if (event.key === "ArrowDown" || event.key === "ArrowUp") {
    event.preventDefault();
    stepViewer("attachments", event.key === "ArrowDown" ? 1 : -1);
  } else if (event.key === "Escape" && viewerRef !== null) {
    closeViewer();
  } else if (event.key === "Enter" && viewerRef !== null && !event.target.closest?.("button, a")) {
    event.preventDefault();
    openViewerLarge();
  }
});

// Keys on the Outputs tab, as on the Files tab: up and down step through the
// previews, Enter opens one large, Esc shuts the preview.
const outputsPanel = document.getElementById("tab-outputs");
document.addEventListener("keydown", (event) => {
  if (!outputsPanel.classList.contains("active")) return;
  if (previewModal.classList.contains("show") || confirmModalEl.classList.contains("show")) return;
  if (event.target.closest?.("input, textarea, select, [contenteditable='true']")) return;
  if (event.key === "ArrowDown" || event.key === "ArrowUp") {
    event.preventDefault();
    stepViewer("outputs", event.key === "ArrowDown" ? 1 : -1);
  } else if (event.key === "Escape" && viewerRef !== null) {
    closeViewer();
  } else if (event.key === "Enter" && viewerRef !== null && !event.target.closest?.("button, a")) {
    event.preventDefault();
    openViewerLarge();
  }
});

// Drag and paste anywhere on the Task tab. Dragged or pasted text is left
// alone, so it still lands in the prompt as usual.
const taskPanel = document.getElementById("tab-task");

function dragHasFiles(event) {
  return [...event.dataTransfer.types].includes("Files");
}

taskPanel.addEventListener("dragover", (event) => {
  if (!dragHasFiles(event)) return;
  event.preventDefault();
  taskPanel.classList.add("dragover");
});
taskPanel.addEventListener("dragleave", (event) => {
  // Moving over a child element also fires dragleave on the panel.
  if (taskPanel.contains(event.relatedTarget)) return;
  taskPanel.classList.remove("dragover");
});
taskPanel.addEventListener("drop", (event) => {
  if (!dragHasFiles(event)) return;
  event.preventDefault();
  taskPanel.classList.remove("dragover");
  uploadFiles([...event.dataTransfer.files]);
});

// The panel is narrower than the window. A file dropped beside it would make
// the browser open the file in place of the app, losing any draft.
document.addEventListener("dragover", (event) => {
  if (event.defaultPrevented || !dragHasFiles(event)) return;
  event.preventDefault();
  if (!taskPanel.classList.contains("active")) event.dataTransfer.dropEffect = "none";
});
document.addEventListener("drop", (event) => {
  if (event.defaultPrevented || !dragHasFiles(event)) return;
  event.preventDefault();
  if (taskPanel.classList.contains("active")) uploadFiles([...event.dataTransfer.files]);
});

// Browsers call every pasted screenshot "image.png", and an upload replaces
// any file with the same name, so each one gets its own.
function namePastedFile(file, pasteTime, position) {
  if (!/^image\.\w+$/.test(file.name)) return file;
  const extension = file.name.split(".").pop();
  return new File([file], `pasted-${pasteTime}-${position}.${extension}`, { type: file.type });
}

taskPanel.addEventListener("paste", (event) => {
  const pastedFiles = [...event.clipboardData.files];
  if (pastedFiles.length === 0) return;
  // Spreadsheets copy their cells as text plus a picture of them. The text is
  // what the user wants.
  const pastedText = event.clipboardData.getData("text/plain");
  if (pastedText.trim() !== "") return;
  event.preventDefault();
  const pasteTime = Date.now();
  const namedFiles = [];
  for (const [position, file] of pastedFiles.entries()) {
    namedFiles.push(namePastedFile(file, pasteTime, position));
  }
  uploadFiles(namedFiles);
});

// ---- task run ----
// Whether a run is going, including while its POST is still in flight (when
// currentTaskId isn't known yet). runBtn.disabled can't answer this: it's also
// disabled for an empty prompt, and retry buttons run with an empty prompt.
let runInProgress = false;
// The current run asked the user something and is waiting: the composer
// sends its text there as the reply instead of starting a new run.
let awaitingAnswer = false;
const DEFAULT_PLACEHOLDER = promptEl.placeholder;

function setAwaitingAnswer(waiting) {
  awaitingAnswer = waiting;
  updateTaskStatus();
  promptEl.placeholder = waiting ? "Reply to the agent…" : DEFAULT_PLACEHOLDER;
  runBtn.title = waiting ? "Send reply" : "Run task";
  runBtn.setAttribute("aria-label", runBtn.title);
  runBtn.classList.toggle("sends-reply", waiting);
  updateRunEnabled();
}

function updateRunEnabled() {
  const hasPrompt = promptEl.value.trim() !== "";
  const busy = runInProgress && !awaitingAnswer;
  runBtn.disabled = busy || !hasPrompt;
  runBtn.classList.toggle("nothing-to-send", !busy && !hasPrompt);
}

function growPrompt() {
  promptEl.style.height = "auto";
  const borderHeight = promptEl.offsetHeight - promptEl.clientHeight;
  promptEl.style.height = `${promptEl.scrollHeight + borderHeight}px`;
}

function fillPrompt(text) {
  promptEl.value = text;
  growPrompt();
  updateRunEnabled();
  promptEl.focus();
  promptEl.setSelectionRange(text.length, text.length);
}

function clearPrompt() {
  promptEl.value = "";
  promptEl.style.height = "";
  updateRunEnabled();
}

function submitPrompt() {
  const prompt = promptEl.value.trim();
  if (!prompt) return;
  if (awaitingAnswer && currentTaskId) {
    sendAnswer(currentTaskId, prompt);
    return;
  }
  runTask(prompt, { fromComposer: true });
}

async function sendAnswer(taskId, text) {
  setAwaitingAnswer(false); // no second send while this one is in flight
  clearPrompt();
  const bubble = addTurnMessage("answer", text, `a${runAnswerCount}`);
  showThinking();
  setTraceStatus("reading your reply…");
  try {
    const res = await fetch(`/api/tasks/${taskId}/answer`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  } catch (err) {
    bubble.remove();
    if (!promptEl.value.trim()) fillPrompt(text);
    let errorText = err.message || String(err);
    if (err instanceof TypeError) {
      errorText = "Can't reach the server. Is it still running?";
    }
    addMessage("assistant", `Your reply wasn't sent: ${errorText}`, true);
    // Still waiting unless the run moved on (answered elsewhere, or ended).
    if (currentTaskId === taskId && !(err.message || "").includes("isn't waiting")) {
      hideThinking();
      setTraceStatus("waiting for your reply");
      setAwaitingAnswer(true);
    }
  }
}

runBtn.addEventListener("click", submitPrompt);
promptEl.addEventListener("input", () => {
  growPrompt();
  updateRunEnabled();
});
promptEl.addEventListener("keydown", (event) => {
  if (event.key === "ArrowUp" && promptEl.value === "" && lastUserPrompt) {
    event.preventDefault();
    fillPrompt(lastUserPrompt);
  }
  // Enter sends, Shift+Enter adds a line. An IME mid-composition keeps its Enter.
  const isPlainEnter = event.key === "Enter" && !event.shiftKey && !event.altKey
    && !event.metaKey && !event.ctrlKey && !event.isComposing;
  if (isPlainEnter) {
    event.preventDefault();
    // Clicking goes through the button, so a disabled Send (busy, empty) does nothing.
    runBtn.click();
  }
});
updateRunEnabled();

const stopBtn = document.getElementById("stop");
let currentTaskId = null;
let activeEventSource = null; // the one live SSE connection this tab should have open
// Questions and replies the current stream has seen; the stream replays a
// run from its start, so these restart with each attachStream().
let runQuestionCount = 0;
let runAnswerCount = 0;
let traceClosedForQuestion = false; // reopened when the reply goes in

let stopRequestedTaskId = null; // the run the server has been asked to stop
let stopQueued = false; // Stop was clicked before the server gave a task id

function showStopping() {
  stopBtn.disabled = true;
  stopBtn.textContent = "Stopping…";
}

function resetStopButton() {
  stopBtn.disabled = false;
  stopBtn.replaceChildren(faIcon("stop"));
}

async function requestStop(taskId) {
  stopRequestedTaskId = taskId;
  showStopping();
  try {
    const res = await fetch(`/api/tasks/${taskId}/cancel`, { method: "POST" });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
  } catch {
    // The stop didn't reach the run: let the user try again. If the run has
    // already ended, setRunning() has hidden this button anyway.
    if (stopRequestedTaskId !== taskId) return;
    stopRequestedTaskId = null;
    resetStopButton();
  }
}

stopBtn.addEventListener("click", () => {
  if (!runInProgress) return;
  if (currentTaskId) {
    requestStop(currentTaskId);
    return;
  }
  // The run's POST is still in flight. attachStream() sends the stop.
  stopQueued = true;
  showStopping();
});

// After a reload or chat switch only the server knows a stop is pending.
async function restoreStoppingState(taskId) {
  try {
    const res = await fetch(`/api/tasks/${taskId}`);
    if (!res.ok) return;
    const snapshot = await res.json();
    if (snapshot.cancelled && currentTaskId === taskId) {
      stopRequestedTaskId = taskId;
      showStopping();
    }
  } catch {
    /* best effort: Stop stays available */
  }
}

function setRunning(running) {
  if (runInProgress && !running && !document.getElementById("app-bar").hidden) {
    finishedWhileAway = true;
  }
  const justFinished = runInProgress && !running;
  runInProgress = running;
  renderDistillButton();
  if (justFinished && currentTabName === "taskspend") refreshSpendingStages();
  updateTaskStatus();
  updateRunEnabled();
  stopBtn.hidden = !running;
  // A reconnect calls this mid-run, and must not undo a pending stop.
  const stopPending = stopQueued || (currentTaskId && stopRequestedTaskId === currentTaskId);
  if (running && stopPending) {
    showStopping();
  } else {
    resetStopButton();
  }
  if (!running) {
    currentTaskId = null;
    stopRequestedTaskId = null;
    stopQueued = false;
    setAwaitingAnswer(false);
  }
}

async function rewindAndRetry(msgId, promptText) {
  const ok = await confirmModal(
    "This permanently deletes this message and everything after it in this " +
      "chat (replies, trace, and any generated files), then re-sends the " +
      "same prompt as a fresh run. This can't be undone.",
    { title: "Rewind and retry?", confirmLabel: "Rewind & retry" }
  );
  if (!ok) return;
  if (!currentChatId) return;

  try {
    const res = await fetch(`/api/chats/${currentChatId}/rewind`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ message_id: msgId }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  } catch (err) {
    addMessage("assistant", `Rewind failed: ${err.message || err}`, true);
    return;
  }

  await selectChat(currentChatId); // reload the now-truncated history
  runTask(promptText);
}

// options.fromComposer: the text came from the prompt box, so it's cleared
// once the server has it. A retry button leaves any draft in the box alone.
async function runTask(prompt, options = {}) {
  if (runInProgress) return; // one task at a time

  setRunning(true);
  setFeaturesLocked(true); // what's sent below is what the chat keeps
  const chatModel = shownChatModel();
  lockedChatModel = chatModel;
  fillEfforts(); // disables the selects
  forgetRunTurnKeys();
  const previousUserPrompt = lastUserPrompt;
  const userDiv = addMessage("user", prompt);
  traceStart();

  try {
    // The server skips files it can't find, so say so before the run starts.
    setTaskUploadStatus("");
    if (attached.size > 0) {
      await refreshFiles();
      const missingNames = missingAttachments();
      if (missingNames.length > 0) {
        setTaskUploadStatus(`Sent without ${missingNames.join(", ")}: no longer on disk.`);
      }
    }
    const res = await fetch("/api/chat", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        prompt,
        files: [...attached],
        chat_id: currentChatId,
        features,
        model: chatModel.model,
        effort: chatModel.effort,
      }),
    });
    if (!res.ok) {
      const errorBody = await res.json().catch(() => ({}));
      if (errorBody.needs_data_lake) {
        setDlHidden(false); // shows the download's progress if one is running
        dlModal.classList.add("show");
      }
      throw new Error(errorBody.error || `HTTP ${res.status}`);
    }
    const { task_id, chat_id, address, attachment_change, error } = await res.json();
    if (error) throw new Error(error);
    labelMessage(userDiv, address, Date.now() / 1000);
    if (attachment_change) userDiv.before(buildAttachmentChangeLine(attachment_change));
    // Suggestions for the previous answer are out of date once a prompt is
    // sent. A failed send keeps them.
    for (const oldFollowups of messagesEl.querySelectorAll(".followups")) {
      oldFollowups.remove();
    }
    // Unless it was edited while the request was in flight.
    if (options.fromComposer && promptEl.value.trim() === prompt) clearPrompt();
    // These attachments now belong to this chat; left in the "new" bucket,
    // they'd be attached to every chat started after it.
    const isFirstTask = !currentChatId || isUnstartedFork(currentChatId);
    if (!currentChatId) localStorage.removeItem(attachedKeyFor(null));
    currentChatId = chat_id;
    localStorage.removeItem(unstartedForkKey(chat_id));
    saveChatModel(chat_id, chatModel);
    localStorage.setItem("lastChatId", chat_id);
    saveAttached(); // persist under the now-real chat id, not the "new" bucket
    saveFeatures();
    refreshChats();
    attachStream(task_id);
    if (isFirstTask) playChatLockAnimation();
  } catch (err) {
    setRunning(false);
    setFeaturesLocked(chatSettingsAreFixed(currentChatId));
    syncModelSelects(currentChatId);
    traceEnd();
    // The message was never sent, so it goes back to the prompt box instead
    // of staying in the chat. A draft typed since then is kept.
    userDiv.remove();
    lastUserPrompt = previousUserPrompt;
    if (!promptEl.value.trim()) fillPrompt(prompt);
    let errorText = err.message || String(err);
    if (err instanceof TypeError) {
      errorText = "Can't reach the server. Is it still running?";
    }
    addMessage("assistant", `Your message wasn't sent: ${errorText}`, true);
  }
}

// Subscribe to a task's SSE stream and drive the running UI (trace lines,
// stop button, live indicator). Used for fresh runs and for re-attaching
// to an in-flight task after a page refresh or chat switch.
function attachStream(taskId) {
  // Only one run's events should ever be able to touch the DOM at a time —
  // switching chats (or starting a new run) while a previous stream is
  // still open otherwise leaves it firing in the background, appending
  // that other run's trace lines (and error count) into whatever chat is
  // currently on screen.
  if (activeEventSource) activeEventSource.close();

  currentTaskId = taskId;
  setRunning(true);
  if (stopQueued) {
    stopQueued = false;
    requestStop(taskId);
  } else {
    restoreStoppingState(taskId);
  }
  runQuestionCount = 0;
  runAnswerCount = 0;
  traceClosedForQuestion = false;
  setAwaitingAnswer(false);
  const source = new EventSource(`/api/tasks/${taskId}/stream`);
  activeEventSource = source;
  const isStale = () => source !== activeEventSource;

  source.onmessage = (event) => {
    if (isStale()) return; // a newer stream has since taken over
    const msg = JSON.parse(event.data);
    if (msg.max_steps) runMaxSteps = msg.max_steps;
    if (msg.step) {
      // SSE replays a run's steps from the start, so the earliest step's
      // timestamp is when the run truly began — sync the elapsed ticker.
      const ms = msg.step.t * 1000;
      if (runT0 && ms < runT0) runT0 = ms;
      if (msg.step.kind === "question" || msg.step.kind === "answer") {
        showTurnStep(msg.step);
      } else {
        traceLine(msg.step.kind, msg.step.text, msg.step.t, msg.step.address);
      }
    }
    if (msg.status) {
      source.close();
      if (activeEventSource === source) activeEventSource = null;
      setRunning(false);
      traceEnd();
      if (msg.status === "done") {
        const answerDiv = addMessage("assistant", msg.result, false, msg.files, null, null, { address: msg.address, flag: msg.flag, stages: msg.stages });
        renderFollowups(answerDiv, msg.files);
        if (msg.flag) refreshFlaggedAnswers();
        traceEl.classList.remove("open");
      } else if (msg.cancelled && msg.error === STOPPED_ERROR_TEXT) {
        // Checked by text too: a real failure that lands just after the user
        // pressed Stop should still be shown as that failure.
        addMessage("assistant", "Stopped by user", false, msg.files, null, null, { stopped: true, address: msg.address });
      } else {
        addMessage("assistant", msg.error || "task failed", true, msg.files, null, null, { address: msg.address });
      }
    }
    if (msg.error && !msg.status) {
      source.close();
      if (activeEventSource === source) activeEventSource = null;
      setRunning(false);
      traceEnd();
    }
  };
  source.onerror = () => {
    if (isStale()) return;
    source.close();
    if (activeEventSource === source) activeEventSource = null;
    // A long-lived SSE connection can drop on a blip (dev-server quirk,
    // network hiccup) with the backend task still very much alive — a
    // multi-minute pyopenms run is exactly the kind that outlives a flaky
    // connection. Don't assume "error" means "over"; check real status
    // before tearing the UI down and silently abandoning a live run.
    fetch(`/api/tasks/${taskId}`)
      .then((r) => r.json())
      .then((snap) => {
        if (snap && (snap.status === "queued" || snap.status === "running")) {
          // Still going — reconnect cleanly after a short delay (avoids a
          // tight retry loop if the connection is persistently broken
          // rather than just a one-off blip). The fresh stream replays
          // full history from the start, so clear the panel first to
          // avoid duplicating everything already shown (same reasoning as
          // the re-attach-after-refresh path in selectChat()).
          setTimeout(() => {
            if (currentTaskId !== taskId) return; // superseded meanwhile
            stepsEl.innerHTML = "";
            updateErrCount();
            traceStart(); // clearing the panel took the live status line with it
            attachStream(taskId);
          }, 1500);
        } else {
          setRunning(false);
          traceEnd();
        }
      })
      .catch(() => {
        setRunning(false);
        traceEnd();
      });
  };
}

// A question or reply from the run's stream. Either may already be on screen:
// from the chat history on a re-attach, or a reply this tab just sent.
function showTurnStep(step) {
  let key;
  if (step.kind === "question") {
    key = `q${runQuestionCount}`;
    runQuestionCount += 1;
  } else {
    key = `a${runAnswerCount}`;
    runAnswerCount += 1;
  }
  let bubble = messagesEl.querySelector(`[data-run-turn="${key}"]`);
  if (!bubble) bubble = addTurnMessage(step.kind, step.text, key);
  // A reply shows as soon as it's sent; its address comes back with the step.
  labelMessage(bubble, step.address, step.t);
  if (step.kind === "question") {
    hideThinking();
    setTraceStatus("waiting for your reply");
    setAwaitingAnswer(true);
    // The open trace covers the question and the send button.
    traceClosedForQuestion = traceEl.classList.contains("open");
    traceEl.classList.remove("open");
    promptEl.focus();
  } else {
    showThinking();
    setTraceStatus("reading your reply…");
    setAwaitingAnswer(false);
    if (traceClosedForQuestion) traceEl.classList.add("open");
    traceClosedForQuestion = false;
  }
}

// ---- data lake first-run modal ----
const dlModal = document.getElementById("dl-modal");
const dlFill = document.getElementById("dl-fill");
const dlBytes = document.getElementById("dl-bytes");
const dlPercent = document.getElementById("dl-percent");
const dlFiles = document.getElementById("dl-files");
const dlEta = document.getElementById("dl-eta");
const dlNote = document.getElementById("dl-note");
const dlMini = document.getElementById("dl-mini");
const dlMiniRing = document.getElementById("dl-mini-ring");
const dlMiniPct = document.getElementById("dl-mini-pct");
const DL_RING = 2 * Math.PI * 19; // the ring's circumference (r=19 in the SVG)
let dlTimer = null;
let dlLastSample = null; // {t, bytes} for the transfer-rate estimate

// Hide moves a running download from the modal to the corner ring; the
// choice survives a reload while that download is still going.
let dlHidden = false;
try { dlHidden = localStorage.getItem("dl-hidden") === "1"; } catch {}

function dlStartedBefore() {
  try { return localStorage.getItem("dl-started") === "1"; } catch { return false; }
}

function setDlHidden(hidden) {
  dlHidden = hidden;
  try { localStorage.setItem("dl-hidden", hidden ? "1" : "0"); } catch {}
  dlModal.classList.toggle("show", !hidden);
  dlMini.classList.remove("fade");
  dlMini.classList.toggle("show", hidden);
}

function formatBytes(n) {
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(0)} KB`;
  if (n < 1024 ** 3) return `${(n / 1024 ** 2).toFixed(1)} MB`;
  return `${(n / 1024 ** 3).toFixed(2)} GB`;
}

function renderDl(status) {
  const pct = status.percent;
  if (status.bytes > 0) {
    dlFill.classList.remove("indeterminate");
    dlFill.style.width = `${Math.max(pct, 1.5)}%`;
  } else {
    dlFill.classList.add("indeterminate");
  }
  dlBytes.textContent = `${formatBytes(status.bytes)} / ${formatBytes(status.expected_bytes)}`;
  dlPercent.textContent = `${pct}%`;
  dlMini.classList.toggle("indeterminate", !(status.bytes > 0));
  dlMiniRing.style.strokeDashoffset = DL_RING * (1 - Math.min(pct, 100) / 100);
  dlMiniPct.textContent = `${Math.floor(pct)}%`;
  dlFiles.textContent = `${status.files} files`;

  const now = Date.now();
  if (dlLastSample && status.bytes > dlLastSample.bytes) {
    const rate = ((status.bytes - dlLastSample.bytes) / (now - dlLastSample.t)) * 1000;
    const remaining = (status.expected_bytes - status.bytes) / rate;
    if (rate > 0 && remaining > 0 && remaining < 86400) {
      const m = Math.floor(remaining / 60);
      dlEta.textContent = m >= 1 ? `~${m}m left` : "almost done";
    }
  }
  dlLastSample = { t: now, bytes: status.bytes };
}

function stopDlPolling() {
  if (dlTimer) clearInterval(dlTimer);
  dlTimer = null;
}

// hidden: start in the corner ring rather than the modal (a reload while a
// hidden download is still going); a download the user just started shows
// the modal.
function pollDl(hidden = false) {
  stopDlPolling();
  dlModal.classList.add("downloading");
  setDlHidden(hidden);
  try { localStorage.setItem("dl-started", "1"); } catch {}
  const tick = async () => {
    try {
      const status = await fetch("/api/datalake").then((r) => r.json());
      renderDl(status);
      if (status.state === "ready" && status.validated) {
        // Byte count matched, and the background integrity check (parquet
        // footers, json/pkl parse, non-empty text files) came back clean.
        stopDlPolling();
        if (status.merge_problems.length) {
          dlModal.classList.remove("downloading");
          setDlHidden(false);
          dlNote.textContent =
            `Data lake ready, but ${status.merge_problems.length} file(s) couldn't be merged and stayed in place: ` +
            status.merge_problems.slice(0, 5).map((problem) => `${problem.path} (${problem.reason})`).join("; ") +
            ". See the Integrity tab.";
          return;
        }
        dlFill.style.width = "100%";
        dlPercent.textContent = "100%";
        dlNote.textContent = "Data lake ready.";
        dlMiniRing.style.strokeDashoffset = 0;
        dlMiniPct.innerHTML = '<i class="fa-solid fa-check"></i>';
        dlMini.title = "Data lake ready";
        try {
          localStorage.removeItem("dl-hidden");
          localStorage.removeItem("dl-started");
        } catch {}
        setTimeout(() => {
          dlModal.classList.remove("show", "downloading");
          dlMini.classList.add("fade");
          setTimeout(() => dlMini.classList.remove("show", "fade"), 400);
        }, 1600);
      } else if (status.state === "ready" && !status.validated) {
        dlNote.textContent = "Verifying downloaded files…";
      } else if (status.state === "invalid") {
        stopDlPolling();
        dlModal.classList.remove("downloading");
        setDlHidden(false); // needs the user: bring the modal back
        dlNote.textContent =
          `Download finished but failed an integrity check ` +
          `(${status.validation_error || "unknown error"}). Click "Download now" to retry.`;
      } else if (status.state === "error") {
        stopDlPolling();
        dlModal.classList.remove("downloading");
        setDlHidden(false);
        dlNote.textContent = `Download failed: ${status.error}`;
      }
    } catch {
      /* transient poll failure — keep trying */
    }
  };
  tick(); // show where it stands now, not after the first interval
  dlTimer = setInterval(tick, 1500);
}

document.getElementById("dl-start").addEventListener("click", async () => {
  dlNote.textContent = "";
  await fetch("/api/datalake/download", { method: "POST" });
  pollDl();
});
document.getElementById("dl-later").addEventListener("click", () => {
  dlModal.classList.remove("show");
});
document.getElementById("dl-hide").addEventListener("click", () => setDlHidden(true));
dlMini.addEventListener("click", () => setDlHidden(false));

// Quietly poll (no modal) while a "ready-by-size" data lake finishes its
// background integrity check, in case it turns out corrupted/truncated.
function pollValidationQuietly() {
  const timer = setInterval(async () => {
    try {
      const status = await fetch("/api/datalake").then((r) => r.json());
      if (status.state === "invalid") {
        clearInterval(timer);
        dlNote.textContent =
          `Data lake failed an integrity check ` +
          `(${status.validation_error || "unknown error"}). Click "Download now" to re-fetch it.`;
        dlModal.classList.add("show");
      } else if (status.validated) {
        clearInterval(timer); // valid — nothing to show the user
      }
    } catch {
      /* transient poll failure — keep trying */
    }
  }, 1500);
}

(async function checkDatalake() {
  try {
    const status = await fetch("/api/datalake").then((r) => r.json());
    if (status.state === "downloading") {
      renderDl(status);
      pollDl(dlHidden);
    } else if (status.state === "partial" && dlStartedBefore()) {
      // Closing the app stopped a download the user had started: pick it
      // back up where it was (finished files are kept), modal or ring as before.
      renderDl(status);
      await fetch("/api/datalake/download", { method: "POST" });
      pollDl(dlHidden);
    } else if (status.state === "missing" || status.state === "partial") {
      if (status.state === "partial") {
        dlNote.textContent = `Found a partial download (${formatBytes(status.bytes)}). Downloading resumes it.`;
      }
      if (status.duplicates.length) {
        const paths = status.duplicates.map((duplicate) => duplicate.path).join(", ");
        dlNote.textContent += ` Found another copy at ${paths}: its files will be used rather than downloaded again.`;
      }
      dlModal.classList.add("show");
    } else if (status.state === "invalid") {
      dlNote.textContent =
        `Data lake failed an integrity check ` +
        `(${status.validation_error || "unknown error"}). Click "Download now" to re-fetch it.`;
      dlModal.classList.add("show");
    } else if (status.state === "ready" && !status.validated) {
      // Size looks right — verify in the background before trusting it,
      // without blocking the UI or popping the modal for the common case.
      pollValidationQuietly();
    }
  } catch {
    /* health endpoint down — nothing to do */
  }
})();

refreshFiles();
refreshChats();

// Restore the chat that was open before the last refresh (which also
// re-attaches to its in-flight run, if one is still going).
{
  const last = localStorage.getItem("lastChatId");
  if (last) selectChat(last);
  else renderEmptyState();
}

// ---- model selection ----
// Populated from GET /api/models on load (Bedrock's model list, or the
// built-in one in app/providers.py); changing either select POSTs the resolved id to
// /api/model, which rebuilds the agent for the next run. Two selects: family
// (opus, haiku, …) and that family's versions, newest first.
const familySelect = document.getElementById("model-family");
const versionSelect = document.getElementById("model-version");
const effortSelect = document.getElementById("model-effort");
let modelFamilies = [];
let currentEffort = null; // the level in effect on the server; null = default
// The {model, effort} the selects are held on while this chat is locked.
let lockedChatModel = null;
const FAMILY_TITLE = "Model for new runs, on Bedrock. Switching applies to the next task.";
const LOCKED_MODEL_TITLE = "The model is locked for this chat. Fork the chat to try another.";

function chatModelKey(chatId) {
  return `chatModel:${chatId}`;
}

function readChatModel(chatId) {
  try {
    return JSON.parse(localStorage.getItem(chatModelKey(chatId)));
  } catch {
    return null; // blocked or corrupt storage: use what the selects show
  }
}

function saveChatModel(chatId, chatModel) {
  try {
    localStorage.setItem(chatModelKey(chatId), JSON.stringify(chatModel));
  } catch {
    /* blocked storage: the chat keeps whatever the selects show next time */
  }
}

function shownChatModel() {
  return { model: versionSelect.value, effort: effortSelect.value };
}

// Puts the selects on this chat's model: held there once its settings are
// fixed, or just a starting point for a fork that hasn't run yet.
function syncModelSelects(chatId) {
  const savedChatModel = readChatModel(chatId);
  if (chatSettingsAreFixed(chatId)) {
    lockedChatModel = savedChatModel || shownChatModel();
  } else {
    lockedChatModel = null;
    if (savedChatModel) {
      currentModel = savedChatModel.model;
      currentEffort = savedChatModel.effort;
    }
  }
  if (!modelFamilies.length) return;
  familySelect.disabled = false;
  familySelect.title = FAMILY_TITLE;
  showModel(lockedChatModel ? lockedChatModel.model : currentModel);
}

function option(value, text) {
  const opt = document.createElement("option");
  opt.value = value;
  opt.textContent = text;
  return opt;
}

// Always visible: while loading, or when no models are found, both selects
// show a disabled placeholder instead of disappearing from the header.
function showModelPlaceholder(text, title) {
  familySelect.replaceChildren(option("", text));
  versionSelect.replaceChildren(option("", "—"));
  familySelect.disabled = versionSelect.disabled = true;
  familySelect.title = title;
  refreshModelPicker();
}

// Versions the endpoint lists as unavailable (e.g. not offered under the
// account's data retention mode) stay visible but can't be picked; hovering
// shows the endpoint's status_reason.
function versionOption(v) {
  const opt = option(v.id, v.available ? v.label : `${v.label} (unavailable)`);
  opt.disabled = !v.available;
  opt.title = v.status_reason || v.id;
  return opt;
}

function fillVersions(familyName, selectedId) {
  const family = modelFamilies.find((f) => f.name === familyName);
  versionSelect.replaceChildren(...family.versions.map(versionOption));
  const usable = family.versions.filter((v) => v.available);
  // Default to the newest usable version (versions arrive newest first).
  versionSelect.value =
    usable.find((v) => v.id === selectedId)?.id ?? usable[0]?.id ?? "";
  // Nothing to choose between: keep it visible, just inert.
  versionSelect.disabled = usable.length < 2;
  versionSelect.title = `Version: ${versionSelect.value || "none available"}`;
  fillEfforts();
}

// Only the levels the selected model accepts. A saved level it doesn't take
// shows as the default, which is what the run will actually use.
function fillEfforts() {
  const version = modelFamilies
    .flatMap((f) => f.versions)
    .find((v) => v.id === versionSelect.value);
  const levels = version?.efforts || [];
  effortSelect.replaceChildren(
    option("", "Default effort"),
    ...levels.map((e) => option(e, `${e} effort`)),
  );
  const shownEffort = lockedChatModel ? lockedChatModel.effort : currentEffort;
  effortSelect.value = levels.includes(shownEffort) ? shownEffort : "";
  effortSelect.disabled = !levels.length;
  effortSelect.title = levels.length
    ? "How hard the model works on each step; higher costs more and takes longer. Applies to the next task."
    : "This model doesn't support effort levels.";
  if (lockedChatModel) {
    for (const select of [familySelect, versionSelect, effortSelect]) {
      select.disabled = true;
      select.title = LOCKED_MODEL_TITLE;
    }
  }
  refreshModelPicker();
}

function renderModels(info) {
  modelFamilies = info.families || [];
  currentEffort = info.effort ?? null;
  if (!modelFamilies.length) {
    showModelPlaceholder(
      "No models found",
      "No models are configured in app/providers.py.",
    );
    return;
  }
  const current =
    modelFamilies.find((f) => f.versions.some((v) => v.id === info.current)) ||
    modelFamilies.find((f) => f.versions.some((v) => v.available)) ||
    modelFamilies[0];
  familySelect.replaceChildren(
    ...modelFamilies.map((f) => {
      const usable = f.versions.some((v) => v.available);
      const opt = option(f.name, usable ? f.name : `${f.name} (unavailable)`);
      opt.disabled = !usable;
      if (!usable) opt.title = f.versions[0].status_reason || "";
      return opt;
    }),
  );
  familySelect.value = current.name;
  familySelect.disabled = false;
  fillVersions(current.name, info.current);
  currentModel = versionSelect.value || info.current;
  familySelect.title = FAMILY_TITLE;
  if (lockedChatModel) showModel(lockedChatModel.model);
}

// Render instantly from the list embedded in the page, then re-check the
// API once in the background: the backend may have finished re-discovering
// since render. Only re-render when the list actually changed.
async function initModels() {
  let embedded = null;
  try {
    embedded = JSON.parse(document.getElementById("models-data").textContent);
    renderModels(embedded);
  } catch {
    showModelPlaceholder("Models unavailable", "Couldn't load the model list.");
  }
  // The page may have rendered the built-in list while the backend was still
  // asking Bedrock for its models; check back a few times for the real list.
  let shown = embedded;
  for (const wait of [1500, 4000, 10000]) {
    if (shown?.live) break;
    await new Promise((r) => setTimeout(r, wait));
    try {
      const info = await fetch("/api/models").then((r) => r.json());
      const same =
        shown &&
        JSON.stringify(info.families) === JSON.stringify(shown.families) &&
        info.current === shown.current;
      if (!same) renderModels(info);
      shown = info;
    } catch {
      /* keep whatever rendered from the embedded list */
    }
  }
}

// The model in effect on the server; the selects fall back to it when a
// switch fails, so they never show a model the next run won't use.
let currentModel = null;

function showModel(modelId) {
  const family = modelFamilies.find((f) => f.versions.some((v) => v.id === modelId));
  if (family) familySelect.value = family.name;
  fillVersions(familySelect.value, modelId);
}

async function applyModel() {
  const model = versionSelect.value;
  familySelect.disabled = versionSelect.disabled = true;
  familySelect.classList.add("saving");
  versionSelect.classList.add("saving");
  try {
    const res = await fetch("/api/model", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ model }),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const body = await res.json();
    currentModel = body.current ?? model;
  } catch (err) {
    console.warn("model switch failed; keeping", currentModel, err);
  } finally {
    familySelect.classList.remove("saving");
    versionSelect.classList.remove("saving");
    familySelect.disabled = false;
    showModel(currentModel); // what the server has, success or not
  }
}

// Switching family picks its newest version (first in the list).
familySelect.addEventListener("change", () => {
  fillVersions(familySelect.value);
  applyModel();
});
versionSelect.addEventListener("change", applyModel);

// Settings page copies of the three selects: they mirror the composer's
// (hidden) ones and forward a change to them, so one code path applies it.
const settingsModelPairs = [
  [document.getElementById("settings-model-family"), familySelect],
  [document.getElementById("settings-model-version"), versionSelect],
  [document.getElementById("settings-model-effort"), effortSelect],
];

function syncSettingsModel() {
  for (const [settingsSelect, source] of settingsModelPairs) {
    const copies = [];
    for (const opt of source.options) {
      const copy = option(opt.value, opt.textContent);
      copy.disabled = opt.disabled;
      copy.title = opt.title;
      copies.push(copy);
    }
    settingsSelect.replaceChildren(...copies);
    settingsSelect.value = source.value;
    settingsSelect.disabled = source.disabled;
    settingsSelect.title = source.title;
  }
}

for (const [settingsSelect, source] of settingsModelPairs) {
  settingsSelect.addEventListener("change", () => {
    source.value = settingsSelect.value;
    source.dispatchEvent(new Event("change"));
  });
}

effortSelect.addEventListener("change", async () => {
  try {
    const res = await fetch("/api/effort", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ effort: effortSelect.value }),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    currentEffort = (await res.json()).effort;
  } catch (err) {
    console.warn("effort switch failed; keeping", currentEffort, err);
  }
  fillEfforts(); // what the server has, success or not
});

// ---- composer model picker: a quiet trigger plus popover that drives the
// (hidden) selects above, so all the save/lock logic stays in one place. ----
const pickerButton = document.getElementById("model-picker");
const pickerLabel = document.getElementById("model-picker-label");
const pickerMenu = document.getElementById("model-menu");

// "Opus 5" under family "opus" -> "5"; unavailable markers dropped.
function shortVersion(text, family) {
  const plain = text.replace(/ \(unavailable\)$/, "");
  return plain.replace(new RegExp(`^${family}\\s*`, "i"), "");
}

const EFFORT_SHORT = { "": "Auto", Default: "Auto", Medium: "Med", Xhigh: "XHigh" };

function chosenOption(select) {
  return select.options[select.selectedIndex];
}

function refreshModelPicker() {
  syncSettingsModel();
  const family = chosenOption(familySelect);
  const version = chosenOption(versionSelect);
  const picked = Boolean(familySelect.value);
  pickerLabel.replaceChildren();
  if (!picked) {
    pickerLabel.textContent = family ? family.textContent : "Models";
    pickerButton.disabled = true;
    closeModelMenu();
    return;
  }
  const name = el("b", null, familySelect.value);
  name.style.textTransform = "capitalize";
  pickerLabel.append(name);
  const versionText = version ? shortVersion(version.textContent, familySelect.value) : "";
  if (versionText) pickerLabel.append(` ${versionText}`);
  if (effortSelect.value) pickerLabel.append(` · ${effortSelect.value}`);
  const single = modelFamilies.length < 2 && versionSelect.disabled && effortSelect.disabled;
  pickerButton.disabled = Boolean(lockedChatModel) || single;
  pickerButton.title = lockedChatModel ? LOCKED_MODEL_TITLE : FAMILY_TITLE;
  if (pickerButton.disabled) closeModelMenu();
  else syncModelMenu();
}

// The menu is built once and then only updated in place (check marks, the
// flyout's rows, the effort buttons), so a click never redraws what's under
// the cursor and nothing jumps. Every click does the same thing: select it,
// keep the menu open, move the check.
const menuModels = el("div", "mm-section");
const menuEffort = el("div", "mm-seg");
const menuFlyout = el("div", "mm-flyout");
pickerMenu.append(
  el("div", "mm-head", "Model"),
  menuModels,
  el("div", "mm-head", "Effort"),
  menuEffort,
  menuFlyout,
);
let flyoutOpen = false;
let flyoutFamily = null;

function isModelMenuOpen() {
  return pickerMenu.classList.contains("open");
}

function closeModelMenu() {
  flyoutOpen = false;
  pickerMenu.classList.remove("open");
  menuFlyout.classList.remove("show");
  pickerButton.setAttribute("aria-expanded", "false");
}

function choose(select, value) {
  select.value = value;
  select.dispatchEvent(new Event("change"));
}

function menuRow(text, onClick) {
  const row = el("button", "mm-row");
  row.type = "button";
  row.append(el("span", "mm-name", text), el("span", "mm-sub"), el("i", "fa-solid fa-check"));
  row.addEventListener("click", onClick);
  return row;
}

// Keeps a list of buttons matching the options; rebuilds only when the
// options themselves changed, otherwise just moves the active mark.
function syncRows(container, select, makeRow) {
  const signature = Array.from(select.options, (o) => `${o.value}|${o.textContent}|${o.disabled}`).join("\n");
  if (container.dataset.signature !== signature) {
    container.dataset.signature = signature;
    container.replaceChildren(...Array.from(select.options, makeRow));
  }
  Array.from(select.options).forEach((opt, index) => {
    const row = container.children[index];
    row.classList.toggle("on", opt.value === select.value);
    row.disabled = opt.disabled;
  });
}

function syncModelMenu() {
  syncRows(menuModels, familySelect, (opt) =>
    menuRow(opt.textContent, () => {
      flyoutOpen = true;
      choose(familySelect, opt.value);
    }),
  );
  // Each model row shows the version it would run: the chosen one for the
  // active model, otherwise its newest usable one.
  modelFamilies.forEach((fam, index) => {
    const row = menuModels.children[index];
    if (!row) return;
    const active = fam.name === familySelect.value;
    const shown = active
      ? chosenOption(versionSelect)?.textContent
      : (fam.versions.find((v) => v.available) || fam.versions[0])?.label;
    row.querySelector(".mm-sub").textContent = shown ? shortVersion(shown, fam.name) : "";
  });
  syncRows(menuEffort, effortSelect, (opt) => {
    const label = opt.textContent.replace(/ effort$/, "");
    const btn = el("button", null, EFFORT_SHORT[label] || EFFORT_SHORT[opt.textContent] || label);
    btn.type = "button";
    btn.addEventListener("click", () => choose(effortSelect, opt.value));
    return btn;
  });
  // No effort levels for this model: keep the row (so the menu doesn't change
  // height) but dim it.
  menuEffort.classList.toggle("off", effortSelect.disabled);
  if (flyoutFamily !== familySelect.value) {
    flyoutFamily = familySelect.value;
    menuFlyout.replaceChildren(el("div", "mm-head", `${familySelect.value.charAt(0).toUpperCase()}${familySelect.value.slice(1)} versions`));
  }
  const flyoutRows = menuFlyout.querySelector(".mm-rows") || menuFlyout.appendChild(el("div", "mm-rows"));
  syncRows(flyoutRows, versionSelect, (opt) =>
    menuRow(opt.textContent.replace(new RegExp(`^${familySelect.value}\\s*`, "i"), ""), () => choose(versionSelect, opt.value)),
  );
  menuFlyout.classList.toggle("show", flyoutOpen && versionSelect.options.length > 1);
}

pickerButton.addEventListener("click", () => {
  if (isModelMenuOpen()) {
    closeModelMenu();
    return;
  }
  syncModelMenu();
  pickerMenu.classList.add("open");
  pickerButton.setAttribute("aria-expanded", "true");
});
document.addEventListener("click", (event) => {
  if (isModelMenuOpen() && !event.target.closest("#composer-models")) closeModelMenu();
});
document.addEventListener("keydown", (event) => {
  if (event.key === "Escape") closeModelMenu();
});

initModels();


// ---- integrity tab: pass/fail checks for the data lake, the agent, and
// the agent harness, from GET /api/integrity (checks are computed on the
// server). Polls while the tab is open — fast while anything is pending
// (download, verification, model-list fetch), slow otherwise. ----
const integritySummaryEl = document.getElementById("integrity-summary");
const integrityCardsEl = document.getElementById("integrity-cards");
const integrityBadgeEl = document.getElementById("integrity-badge");
let integrityTimer = null;
const harnessOpen = new Set(); // "<kind>/<name>" rows the user expanded
// File text by "<kind>/<name>", tagged with the mtime it was read at, so a
// re-render fills an open row instantly instead of flashing "Loading…"
// (which collapsed the row, shrank the page and jumped the scroll).
const harnessContent = new Map();
let lastIntegritySig = null; // skip re-rendering when nothing changed

const STATUS_ICON = {
  pass: "fa-circle-check",
  warn: "fa-triangle-exclamation",
  fail: "fa-circle-xmark",
  pending: "fa-circle-notch fa-spin", // only for work actually in progress
  info: "fa-circle-info", // a normal resting state, nothing to wait for
};

function el(tag, cls, text) {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  if (text != null) node.textContent = text;
  return node;
}

function statusIcon(status) {
  const i = el("i", `fa-solid ${STATUS_ICON[status] || "fa-circle-info"} st-${status}`);
  i.setAttribute("aria-label", status);
  return i;
}

function worstStatus(checks) {
  for (const s of ["fail", "warn", "pending"]) if (checks.some((c) => c.status === s)) return s;
  return "pass";
}

function integrityCard(icon, title, sub, checks) {
  const card = el("section", "integrity-card");
  const head = el("header");
  head.append(statusIcon(worstStatus(checks)), el("i", `fa-solid ${icon}`), el("h2", null, title));
  if (sub) { const s = el("span", "sub", sub); s.title = sub; head.append(s); }
  card.append(head);
  for (const c of checks) {
    const row = el("div", "check-row");
    row.append(statusIcon(c.status), el("span", "label", c.label), el("span", "detail", c.detail));
    card.append(row);
  }
  return card;
}

function datalakeExtra(d) {
  const extra = el("div", "card-extra");
  if (d.invalid_files?.length) {
    extra.append(el("div", null, "Files that failed verification:"));
    const ul = el("ul");
    ul.dataset.scrollKey = "datalake:invalid";
    for (const f of d.invalid_files) ul.append(el("li", null, typeof f === "string" ? f : JSON.stringify(f)));
    extra.append(ul);
  }
  if (d.can_merge) {
    const mergeBtn = el("button", null, "Merge duplicates");
    mergeBtn.addEventListener("click", async () => {
      mergeBtn.disabled = true;
      dlNote.textContent = "";
      await fetch("/api/datalake/download", { method: "POST" });
      pollDl();
      refreshIntegrity();
    });
    extra.append(mergeBtn);
  }
  if (d.can_download) {
    const btn = el("button", null, d.state === "invalid" ? "Repair data lake" : "Download data lake");
    btn.addEventListener("click", async () => {
      btn.disabled = true;
      dlNote.textContent = "";
      await fetch("/api/datalake/download", { method: "POST" });
      pollDl(); // the same progress modal the first-run download uses
      refreshIntegrity();
    });
    extra.append(btn);
  }
  return extra.childElementCount ? extra : null;
}

function agentExtra(a) {
  if (!a.active.length) return null;
  const extra = el("div", "card-extra");
  extra.append(el("div", null, "Active runs (oldest first):"));
  const ul = el("ul");
  ul.dataset.scrollKey = "agent:active";
  for (const t of a.active) {
    const started = new Date(t.created_at * 1000).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
    ul.append(el("li", null, `${t.status} · ${started} · ${t.prompt || t.id}`));
  }
  extra.append(ul);
  return extra;
}

function harnessItem(item) {
  const key = `${item.kind}/${item.name}`;
  const details = el("details", "harness-item");
  const summary = el("summary");
  const saved = new Date(item.modified * 1000).toLocaleString([], {
    month: "short", day: "numeric", hour: "2-digit", minute: "2-digit",
  });
  summary.append(
    statusIcon(item.error ? "fail" : "pass"),
    el("span", "kind", item.kind === "recipes" ? "Recipe" : "Capability"),
    el("span", "name", item.name),
    el("span", "meta", `${formatBytes(item.size)} · ${saved}`),
  );
  if (item.error) summary.title = item.error;
  details.append(summary);
  const cached = harnessContent.get(key);
  const fresh = cached && cached.modified === item.modified;
  const pre = el("pre", null, fresh ? cached.text : "Loading…");
  pre.dataset.scrollKey = `harness:${key}`;
  details.append(pre);
  const load = async () => {
    const hit = harnessContent.get(key);
    if (hit && hit.modified === item.modified) {
      pre.textContent = hit.text; // already have this version — no refetch
      return;
    }
    try {
      const res = await fetch(`/api/harness/${encodeURIComponent(item.kind)}/${encodeURIComponent(item.name)}`);
      const text = res.ok ? await res.text() : `Couldn't load (HTTP ${res.status})`;
      if (res.ok) harnessContent.set(key, { modified: item.modified, text });
      pre.textContent = text;
    } catch (err) {
      pre.textContent = `Couldn't load: ${err.message || err}`;
    }
  };
  // Restoring the open state still fires "toggle" (it's dispatched async),
  // so the handler ignores rows already marked open — only a real click
  // on a closed row loads.
  if (harnessOpen.has(key)) details.open = true;
  details.addEventListener("toggle", () => {
    if (!details.open) harnessOpen.delete(key);
    else if (!harnessOpen.has(key)) { harnessOpen.add(key); load(); }
  });
  if (details.open && !fresh) load(); // open row whose file changed on disk
  return details;
}

// Rebuilding the cards replaces every element, which resets the scroll
// offset of each inner scroll box (and can momentarily change the page
// height). Remember offsets by data-scroll-key and put them back.
function preserveScroll(container, rebuild) {
  const offsets = new Map();
  container.querySelectorAll("[data-scroll-key]").forEach((node) => {
    if (node.scrollTop || node.scrollLeft) {
      offsets.set(node.dataset.scrollKey, [node.scrollTop, node.scrollLeft]);
    }
  });
  const pageY = window.scrollY;
  rebuild();
  container.querySelectorAll("[data-scroll-key]").forEach((node) => {
    const o = offsets.get(node.dataset.scrollKey);
    if (o) [node.scrollTop, node.scrollLeft] = o;
  });
  if (window.scrollY !== pageY) window.scrollTo({ top: pageY });
}

function renderIntegrity(data) {
  const cards = [
    ["fa-database", "Data lake", data.datalake.path, data.datalake.checks, datalakeExtra(data.datalake)],
    ["fa-heart-pulse", "Agent health", `Bedrock · ${data.agent.model || "no model"}`,
      data.agent.checks, agentExtra(data.agent)],
    ["fa-book", "Agent harness", data.harness.path, data.harness.checks, null],
  ];
  const all = cards.flatMap((c) => c[3]);
  const failing = all.filter((c) => c.status === "fail").length;
  const warning = all.filter((c) => c.status === "warn").length;
  const pending = all.filter((c) => c.status === "pending").length;
  integrityBadgeEl.textContent = failing || "";

  const overall = failing ? "fail" : warning ? "warn" : pending ? "pending" : "pass";
  const headline = failing
    ? `${failing} check${failing > 1 ? "s" : ""} failing`
    : warning ? `${warning} warning${warning > 1 ? "s" : ""}`
    : pending ? "Checks in progress…" : "All checks passing";
  const refresh = el("button", "refresh", "Re-check");
  refresh.addEventListener("click", () => refreshIntegrity());
  integritySummaryEl.replaceChildren(
    statusIcon(overall), el("strong", null, headline),
    el("span", "when", `updated ${new Date().toLocaleTimeString()}`), refresh,
  );

  // Most polls return exactly what's already on screen — leave the cards
  // (and whatever the user has scrolled or expanded) untouched then.
  const sig = JSON.stringify(data);
  if (sig === lastIntegritySig) return pending > 0;
  lastIntegritySig = sig;

  preserveScroll(integrityCardsEl, () => {
    const nodes = cards.map(([icon, title, sub, checks, extra]) => {
      const card = integrityCard(icon, title, sub, checks);
      if (extra) card.append(extra);
      return card;
    });
    // Harness files go inside their card, under its checks.
    for (const item of data.harness.items) nodes[2].append(harnessItem(item));
    integrityCardsEl.replaceChildren(...nodes);
  });
  return pending > 0;
}

async function refreshIntegrity() {
  let pending = false;
  try {
    const res = await fetch("/api/integrity");
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    pending = renderIntegrity(await res.json());
  } catch (err) {
    integritySummaryEl.replaceChildren(
      statusIcon("fail"), el("strong", null, `Couldn't load integrity checks: ${err.message || err}`),
    );
  }
  return pending;
}

let integrityGen = 0; // bumped on stop, so an in-flight tick can't reschedule

async function startIntegrity() {
  stopIntegrity();
  const gen = integrityGen;
  const tick = async () => {
    const pending = await refreshIntegrity();
    if (gen !== integrityGen) return; // tab was left while this tick ran
    integrityTimer = setTimeout(tick, pending ? 3000 : 15000);
  };
  tick();
}

function stopIntegrity() {
  integrityGen += 1;
  if (integrityTimer) clearTimeout(integrityTimer);
  integrityTimer = null;
}

refreshIntegrity(); // fill the tab badge on load, without polling

// ---- spending tab: AWS costs from GET /api/spending. Fetched when the tab
// is opened rather than polled: the server caches because Cost Explorer
// charges per request, and its data only updates a few times a day.
const spendingSummaryEl = document.getElementById("spending-summary");
const spendingBodyEl = document.getElementById("spending-body");
let spendingLoaded = false; // real figures are on screen
let spendingRequest = 0; // bumped per action, so a slow fetch can't overwrite a newer one

// Sections on this tab can be dragged into a new order by their handle on the
// left (or moved with the arrow keys). The order is remembered per browser.
const SPENDING_SECTION_IDS = ["tiles", "daily", "services"];
const SPENDING_ORDER_KEY = "spending-section-order";
const spendingTabEl = document.getElementById("spending-sections");

function loadSpendingOrder() {
  let saved = [];
  try {
    saved = JSON.parse(localStorage.getItem(SPENDING_ORDER_KEY)) || [];
  } catch (err) {
    saved = [];
  }
  const order = [];
  for (const id of saved) {
    if (SPENDING_SECTION_IDS.includes(id) && !order.includes(id)) order.push(id);
  }
  for (const id of SPENDING_SECTION_IDS) {
    if (!order.includes(id)) order.push(id);
  }
  return order;
}

let spendingOrder = loadSpendingOrder();

function applySpendingOrder() {
  for (const section of spendingTabEl.querySelectorAll("[data-section]")) {
    section.style.order = spendingOrder.indexOf(section.dataset.section);
  }
}

function saveSpendingOrder() {
  try {
    localStorage.setItem(SPENDING_ORDER_KEY, JSON.stringify(spendingOrder));
  } catch (err) {
    // Private mode or blocked storage: the order just won't be remembered.
  }
}

function moveSpendingSection(id, newIndex) {
  const clamped = Math.max(0, Math.min(spendingOrder.length - 1, newIndex));
  spendingOrder = spendingOrder.filter((other) => other !== id);
  spendingOrder.splice(clamped, 0, id);
  applySpendingOrder();
}

function makeSpendingSectionDraggable(section, id) {
  section.dataset.section = id;
  section.classList.add("spend-section");
  const handle = el("button", "spend-handle", "⋮⋮");
  handle.type = "button";
  handle.title = "Drag to reorder";
  handle.setAttribute("aria-label", `Reorder ${id}: drag, or use the up and down arrow keys`);

  handle.addEventListener("pointerdown", (event) => {
    event.preventDefault();
    handle.setPointerCapture(event.pointerId);
    section.classList.add("dragging");
  });
  handle.addEventListener("pointermove", (event) => {
    if (!section.classList.contains("dragging")) return;
    for (const other of spendingTabEl.querySelectorAll("[data-section]")) {
      if (other === section) continue;
      const box = other.getBoundingClientRect();
      if (event.clientY >= box.top && event.clientY <= box.bottom) {
        moveSpendingSection(id, spendingOrder.indexOf(other.dataset.section));
        break;
      }
    }
  });
  const stopDragging = () => {
    if (!section.classList.contains("dragging")) return;
    section.classList.remove("dragging");
    saveSpendingOrder();
  };
  handle.addEventListener("pointerup", stopDragging);
  handle.addEventListener("pointercancel", stopDragging);
  handle.addEventListener("keydown", (event) => {
    if (event.key !== "ArrowUp" && event.key !== "ArrowDown") return;
    event.preventDefault();
    const step = event.key === "ArrowUp" ? -1 : 1;
    moveSpendingSection(id, spendingOrder.indexOf(id) + step);
    saveSpendingOrder();
    handle.focus();
  });

  section.prepend(handle);
  return section;
}

function formatMoney(amount, currency) {
  return new Intl.NumberFormat(undefined, { style: "currency", currency }).format(amount);
}

function spendingTile(label, value, note, isHero) {
  const tile = el("div", isHero ? "spend-tile hero" : "spend-tile");
  tile.append(el("div", "label", label), el("div", "value", value));
  if (note) tile.append(el("div", "note", note));
  return tile;
}

// Evenly spaced axis steps with a round size: 1, 2 or 5 times a power of ten.
function spendingAxisStep(max) {
  const rough = max / 3;
  const power = 10 ** Math.floor(Math.log10(rough));
  for (const multiple of [1, 2, 5]) {
    if (multiple * power >= rough) return multiple * power;
  }
  return 10 * power;
}

function dayLabel(isoDate) {
  // Parsed as UTC and shown as UTC: these are Cost Explorer's UTC days.
  return new Date(`${isoDate}T00:00:00Z`).toLocaleDateString(undefined, {
    month: "short", day: "numeric", timeZone: "UTC",
  });
}

function spendingDailyCard(daily, currency) {
  const card = el("section", "spend-card");
  card.append(
    el("h2", null, "Daily spend"),
    el("p", "note", "Last 30 days, UTC. The faded bar is today, which is still incomplete."),
  );

  let highest = 0;
  for (const day of daily) highest = Math.max(highest, day.amount);
  const step = highest > 0 ? spendingAxisStep(highest) : 1;
  const top = Math.max(Math.ceil(highest / step), 1) * step;

  const plot = el("div", "spend-plot");
  for (let value = step; value <= top + step / 1000; value += step) {
    const line = el("div", "spend-grid");
    line.style.bottom = `${(value / top) * 100}%`;
    line.append(el("span", null, formatMoney(value, currency)));
    plot.append(line);
  }

  const tooltip = el("div", "spend-tooltip");
  tooltip.hidden = true;
  daily.forEach((day, index) => {
    const column = el("button", "spend-column");
    const text = `${dayLabel(day.date)}: ${formatMoney(day.amount, currency)}`;
    column.setAttribute("aria-label", text);
    const bar = el("div", "spend-bar");
    if (index === daily.length - 1) bar.classList.add("partial");
    bar.style.height = `${(day.amount / top) * 100}%`;
    column.append(bar);
    const show = () => {
      tooltip.textContent = text;
      tooltip.hidden = false;
      const plotBox = plot.getBoundingClientRect();
      const columnBox = column.getBoundingClientRect();
      const halfWidth = tooltip.offsetWidth / 2;
      const center = columnBox.left - plotBox.left + columnBox.width / 2;
      tooltip.style.left = `${Math.min(Math.max(center, halfWidth), plotBox.width - halfWidth)}px`;
    };
    const hide = () => { tooltip.hidden = true; };
    column.addEventListener("mouseenter", show);
    column.addEventListener("focus", show);
    column.addEventListener("mouseleave", hide);
    column.addEventListener("blur", hide);
    plot.append(column);
  });
  plot.append(tooltip);

  const axis = el("div", "spend-axis");
  if (daily.length) {
    axis.append(el("span", null, dayLabel(daily[0].date)), el("span", null, dayLabel(daily[daily.length - 1].date)));
  }

  const tableWrap = el("details", "spend-table");
  tableWrap.append(el("summary", null, "Show as table"));
  const table = el("table");
  for (const day of daily) {
    const row = el("tr");
    row.append(el("td", null, dayLabel(day.date)), el("td", null, formatMoney(day.amount, currency)));
    table.append(row);
  }
  tableWrap.append(table);

  card.append(plot, axis, tableWrap);
  return card;
}

function spendingServicesCard(services, currency) {
  const card = el("section", "spend-card");
  card.append(el("h2", null, "By service"), el("p", "note", "This month so far."));
  let highest = 0;
  for (const service of services) highest = Math.max(highest, service.amount);
  if (!services.length) card.append(el("p", "note", "No spend recorded yet this month."));
  for (const service of services) {
    const row = el("div", "spend-service");
    const track = el("div", "track");
    const fill = el("div", "fill");
    fill.style.width = `${highest > 0 ? (service.amount / highest) * 100 : 0}%`;
    track.append(fill);
    row.append(
      el("div", "name", service.name), track,
      el("div", "amount", formatMoney(service.amount, currency)),
    );
    card.append(row);
  }
  return card;
}

// What a chat's runs used, by stage and by run, and what everyone's runs in
// this app used, by user. Token counts, not dollars: the share weights output
// and cached tokens by their usual price ratios.
const spendingStagesEl = document.getElementById("spending-stages");
const spendingUsersEl = document.getElementById("spending-users");
let spendingStagesRequest = 0; // bumped per fetch, so a slow one can't show the wrong chat

function shareRow(name, detail, share) {
  const row = el("div", "spend-service");
  const track = el("div", "track");
  const fill = el("div", "fill");
  fill.style.width = `${share * 100}%`;
  track.append(fill);
  const label = el("div", "name", name);
  label.append(el("span", "detail", detail));
  row.append(label, track, el("div", "amount", `${Math.round(share * 100)}%`));
  return row;
}

// One stage of a chat or run: its name and token counts, and on the right
// its estimated cost with its share beneath.
function stageRow(stage) {
  const cached = stage.cached_tokens ? ` (${stage.cached_tokens.toLocaleString()} cached)` : "";
  const calls = stage.calls === 1 ? "1 call" : `${stage.calls} calls`;
  const detail = `${calls} · ${stage.input_tokens.toLocaleString()} tokens sent${cached} · ${stage.output_tokens.toLocaleString()} generated`;
  const row = el("div", "spend-service spend-cost-row");
  const label = el("div", "name", stage.name);
  label.append(el("span", "detail", detail));
  const amount = el("div", "amount", formatDollars(stage.cost));
  amount.append(el("span", "detail", `${Math.round(stage.share * 100)}%`));
  row.append(label, amount);
  return row;
}

// How the run list is sorted and filtered, kept while the tab re-renders.
let spendingRunSort = "newest";
let spendingRunFilter = "";
let spendingRuns = [];
const openSpendingRuns = new Set(); // task ids whose stage rows are shown

function formatDollars(amount) {
  if (amount == null) return "—";
  if (amount > 0 && amount < 0.01) return "<$0.01";
  return `$${amount.toFixed(2)}`;
}

// The runs grouped into rounds: one question and everything it took to
// answer it, which may be several runs (a retry, a reply to a question).
function spendingRounds() {
  const rounds = [];
  const byAddress = new Map();
  for (const run of spendingRuns) {
    const key = run.address || run.task_id;
    let round = byAddress.get(key);
    if (!round) {
      round = { key, address: run.address, prompt: run.prompt, runs: [], share: 0, cost: 0, costKnown: true, calls: 0, at: run.at };
      byAddress.set(key, round);
      rounds.push(round);
    }
    round.runs.push(run);
    round.share += run.share;
    round.calls += run.calls;
    round.at = Math.max(round.at, run.at);
    if (run.cost == null) round.costKnown = false;
    else round.cost += run.cost;
  }
  return rounds;
}

function sortedSpendingRounds() {
  const filter = spendingRunFilter.trim().toLowerCase();
  const rounds = [];
  for (const round of spendingRounds()) {
    if (filter) {
      const parts = [round.address, round.prompt];
      for (const run of round.runs) parts.push(run.model);
      if (!parts.join(" ").toLowerCase().includes(filter)) continue;
    }
    rounds.push(round);
  }
  if (spendingRunSort === "newest") rounds.sort((a, b) => b.at - a.at);
  if (spendingRunSort === "oldest") rounds.sort((a, b) => a.at - b.at);
  if (spendingRunSort === "largest") rounds.sort((a, b) => b.share - a.share);
  return rounds;
}

// One round: its address (click to go to the answer), the question, its
// estimated cost and share of the chat. A chat is one person's, so who ran
// it isn't shown. Clicking the row shows its runs
// and their stages.
function roundRow(round) {
  const wrap = el("div", "spend-run");
  const row = el("div", "spend-service spend-cost-row spend-run-row");
  row.tabIndex = 0;
  row.setAttribute("role", "button");
  const label = el("div", "name");
  if (round.address) label.append(buildAddressLink(round.address), " ");
  const question = round.prompt || "(question not found)";
  const shortQuestion = question.length > 90 ? `${question.slice(0, 90)}…` : question;
  const questionEl = el("span", "question", shortQuestion);
  questionEl.title = question;
  label.append(questionEl);
  const runs = round.runs.length === 1 ? "1 run" : `${round.runs.length} runs`;
  const calls = round.calls === 1 ? "1 call" : `${round.calls} calls`;
  label.append(el("span", "detail", `${formatWhen(round.at)} · ${runs} · ${calls}`));
  const amount = el("div", "amount", round.costKnown ? formatDollars(round.cost) : "—");
  amount.append(el("span", "detail", `${Math.round(round.share * 100)}%`));
  row.append(label, amount);

  const detailEl = el("div", "spend-run-stages");
  for (const run of round.runs) {
    if (round.runs.length > 1) {
      detailEl.append(el("div", "spend-run-title", `${run.model || "default model"} · ${formatWhen(run.at)} · ${formatDollars(run.cost)}`));
    }
    for (const stage of run.stages) detailEl.append(stageRow(stage));
  }
  if (round.runs.length === 1) {
    detailEl.prepend(el("div", "spend-run-title", round.runs[0].model || "default model"));
  }
  const isOpen = openSpendingRuns.has(round.key);
  detailEl.hidden = !isOpen;
  row.setAttribute("aria-expanded", String(isOpen));
  function toggle() {
    detailEl.hidden = !detailEl.hidden;
    row.setAttribute("aria-expanded", String(!detailEl.hidden));
    if (detailEl.hidden) openSpendingRuns.delete(round.key);
    else openSpendingRuns.add(round.key);
  }
  row.addEventListener("click", toggle);
  row.addEventListener("keydown", (event) => {
    if (event.key !== "Enter" && event.key !== " ") return;
    event.preventDefault();
    toggle();
  });
  wrap.append(row, detailEl);
  return wrap;
}

function csvCell(value) {
  const text = value == null ? "" : String(value);
  if (!/[",\n]/.test(text)) return text;
  return `"${text.replaceAll('"', '""')}"`;
}

// The chat's runs as a CSV file, one row per run and stage.
function downloadSpendingCsv() {
  const lines = ["address,question,user,model,finished,estimated_run_cost_usd,stage,estimated_stage_cost_usd,calls,tokens_sent,cached_tokens,tokens_generated,share_of_run,share_of_chat"];
  for (const run of spendingRuns) {
    for (const stage of run.stages) {
      const cells = [
        run.address, run.prompt, run.user, run.model || "", new Date(run.at * 1000).toISOString(),
        run.cost == null ? "" : run.cost.toFixed(4), stage.name, stage.cost == null ? "" : stage.cost.toFixed(4), stage.calls, stage.input_tokens, stage.cached_tokens, stage.output_tokens,
        stage.share.toFixed(4), run.share.toFixed(4),
      ];
      const escaped = [];
      for (const cell of cells) escaped.push(csvCell(cell));
      lines.push(escaped.join(","));
    }
  }
  const blob = new Blob([lines.join("\n") + "\n"], { type: "text/csv" });
  const link = document.createElement("a");
  link.href = URL.createObjectURL(blob);
  link.download = `chat-spending${currentChatNumber() ? `-${currentChatNumber()}` : ""}.csv`;
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 1000);
}

function currentChatNumber() {
  for (const run of spendingRuns) {
    if (run.address) return run.address.split(".")[0];
  }
  return "";
}

function spendingTotalsTiles(stages, runs) {
  let calls = 0;
  let input = 0;
  let cached = 0;
  let output = 0;
  for (const stage of stages) {
    calls += stage.calls;
    input += stage.input_tokens;
    cached += stage.cached_tokens;
    output += stage.output_tokens;
  }
  const rounds = spendingRounds();
  let total = 0;
  let unpriced = 0;
  for (const run of runs) {
    if (run.cost == null) unpriced += 1;
    else total += run.cost;
  }
  const average = rounds.length ? total / rounds.length : 0;
  const tiles = el("div", "spend-tiles spend-chat-tiles");
  const roundCount = rounds.length === 1 ? "1 question" : `${rounds.length} questions`;
  let totalNote = "estimate from token counts";
  if (unpriced) totalNote = `${unpriced} run${unpriced === 1 ? "" : "s"} with an unknown model price left out`;
  tiles.append(
    spendingTile("This chat's estimated cost", formatDollars(total), totalNote),
    spendingTile("Per question in this chat", formatDollars(average), `average over ${roundCount}`),
    spendingTile("Runs", runs.length.toLocaleString(), null),
    spendingTile("Model calls", calls.toLocaleString(), null),
    spendingTile("Tokens sent", input.toLocaleString(), cached ? `${cached.toLocaleString()} from cache` : null),
    spendingTile("Tokens generated", output.toLocaleString(), null),
  );
  return tiles;
}

function renderSpendingRunList(listEl) {
  const rounds = sortedSpendingRounds();
  listEl.replaceChildren();
  if (!rounds.length) {
    listEl.append(el("p", "note", "No questions match."));
    return;
  }
  for (const round of rounds) listEl.append(roundRow(round));
}

// Says the tab covers only the open chat, by name, and points to the
// account-wide page for everything else.
function buildChatSpendingScope() {
  const banner = el("div", "spend-scope");
  banner.append(faIcon("comments"));
  const text = el("div", "spend-scope-text");
  const title = el("strong", null, "This chat only");
  const chatName = chatNameEl.textContent.trim();
  if (chatName) title.append(`: ${chatName}`);
  const note = el("span", null, "Every figure on this tab is the estimated cost of this one chat's runs. Other chats aren't counted. ");
  const accountLink = el("button", "spend-scope-link", "See account spending");
  accountLink.type = "button";
  accountLink.addEventListener("click", () => activateTab("spending"));
  note.append(accountLink);
  text.append(title, note);
  banner.append(text);
  return banner;
}

function renderSpendingStages(stages, runs) {
  spendingRuns = runs;
  const stageCard = el("section", "spend-card");
  stageCard.append(
    el("h2", null, "This chat by stage"),
    el("p", "note", "What each stage of this chat's runs cost, estimated from token counts, and its share of the chat's cost. The optional stages (preprocess, assay, review) are the extra cost over the main analysis."),
  );
  if (!stages.length) {
    stageCard.append(el("p", "note", "No runs in this chat yet."));
    spendingStagesEl.replaceChildren(buildChatSpendingScope(), stageCard);
    return;
  }
  for (const stage of stages) stageCard.append(stageRow(stage));

  const runCard = el("section", "spend-card");
  const head = el("div", "spend-run-head");
  head.append(el("h2", null, "This chat's cost per question"));
  const exportBtn = el("button", "refresh", "Export CSV");
  exportBtn.type = "button";
  exportBtn.prepend(faIcon("download"), " ");
  exportBtn.addEventListener("click", downloadSpendingCsv);
  head.append(exportBtn);
  runCard.append(
    head,
    el("p", "note", "Each question and everything it took to answer it, at list prices (Opus $5, Sonnet $3, Haiku $1 per million input tokens; output 5×, cache reads 0.1×). An estimate: biomni's own tool calls and cache writes aren't counted. Click the address to go to the answer, or the row for its runs and stages."),
  );

  const controls = el("div", "spend-run-controls");
  const filter = document.createElement("input");
  filter.type = "search";
  filter.placeholder = "Filter by address, question or model";
  filter.value = spendingRunFilter;
  const sort = document.createElement("select");
  const sortChoices = [["newest", "Newest first"], ["oldest", "Oldest first"], ["largest", "Most expensive"]];
  for (const [value, text] of sortChoices) {
    const option = el("option", null, text);
    option.value = value;
    sort.append(option);
  }
  sort.value = spendingRunSort;
  controls.append(filter, sort);
  const listEl = el("div", "spend-run-list");
  filter.addEventListener("input", () => {
    spendingRunFilter = filter.value;
    renderSpendingRunList(listEl);
  });
  sort.addEventListener("change", () => {
    spendingRunSort = sort.value;
    renderSpendingRunList(listEl);
  });
  runCard.append(controls, listEl);
  renderSpendingRunList(listEl);

  spendingStagesEl.replaceChildren(buildChatSpendingScope(), spendingTotalsTiles(stages, runs), stageCard, runCard);
}

async function refreshSpendingStages() {
  spendingStagesRequest += 1;
  const request = spendingStagesRequest;
  if (!currentChatId) {
    renderSpendingStages([], []);
    return;
  }
  try {
    const res = await fetch(`/api/spending/stages?chat=${encodeURIComponent(currentChatId)}`);
    if (!res.ok) return;
    const data = await res.json();
    if (request !== spendingStagesRequest) return; // the chat changed meanwhile
    renderSpendingStages(data.stages, data.runs);
  } catch (err) {
    if (request === spendingStagesRequest) spendingStagesEl.replaceChildren();
  }
}

// Beside the account-wide bars, which count every user and every AWS
// service: the part of that this app's runs can be traced to, by user.
async function refreshSpendingUsers() {
  try {
    const res = await fetch("/api/spending/users");
    if (!res.ok) return;
    const data = await res.json();
    const card = el("section", "spend-card");
    card.style.order = 99; // after the sections the user can reorder
    card.append(
      el("h2", null, "This app's runs by user"),
      el("p", "note", "The account-wide AWS figures include everyone and every AWS service. This is only runs started in this app, split by who ran them (share of their token cost)."),
    );
    if (!data.users.length) card.append(el("p", "note", "No runs recorded yet."));
    for (const user of data.users) {
      const runs = user.runs === 1 ? "1 run" : `${user.runs} runs`;
      card.append(shareRow(user.user, `${runs} · ${user.calls} calls`, user.share));
    }
    spendingUsersEl.replaceChildren(card);
  } catch (err) {
    spendingUsersEl.replaceChildren();
  }
}

// Grey shapes in the layout of the real tab, while the first fetch runs.
function renderSpendingLoading() {
  spendingSummaryEl.replaceChildren(
    faIcon("coins"), el("strong", null, "AWS spending"), el("span", "when", "Loading…"),
  );
  const tiles = el("div", "spend-tiles");
  for (const className of ["spend-tile hero", "spend-tile", "spend-tile"]) {
    const tile = el("div", className);
    tile.append(el("div", "spend-skeleton line"), el("div", "spend-skeleton value"));
    tiles.append(tile);
  }
  const card = el("section", "spend-card");
  card.append(el("div", "spend-skeleton line"), el("div", "spend-skeleton plot"));
  spendingBodyEl.replaceChildren(tiles, card);
  spendingBodyEl.setAttribute("aria-busy", "true");
}

// Made-up figures in the API's shape, for checking the tab's layout before
// the AWS permission exists. Always labelled as examples on screen.
function spendingExampleData() {
  const daily = [];
  const now = new Date();
  for (let daysAgo = 29; daysAgo >= 0; daysAgo--) {
    const day = new Date(now.getTime() - daysAgo * 86400000);
    // A weekly rhythm, so the bars look like real usage; today is incomplete.
    let amount = 38 + 14 * Math.sin(daysAgo * 0.9) + (daysAgo % 7 === 2 ? 22 : 0);
    if (daysAgo === 0) amount = 11;
    daily.push({ date: day.toISOString().slice(0, 10), amount });
  }
  return {
    currency: "USD",
    month_to_date: 412.58,
    projected_month: 1236.4,
    previous_month: 1184.92,
    previous_by_this_day: 386.17,
    daily,
    services: [
      { name: "Amazon Bedrock", amount: 248.31 },
      { name: "Amazon S3", amount: 71.12 },
      { name: "Amazon EC2", amount: 54.76 },
      { name: "AWS Lambda", amount: 21.4 },
      { name: "Other", amount: 16.99 },
    ],
    fetched_at: Date.now() / 1000,
  };
}

function showSpendingExample() {
  spendingRequest += 1; // a fetch still running shouldn't replace the example
  renderSpending(spendingExampleData(), true);
}

function renderSpending(data, isExample = false) {
  spendingBodyEl.removeAttribute("aria-busy");
  spendingLoaded = !isExample;
  const money = (amount) => formatMoney(amount, data.currency);
  const fetched = new Date(data.fetched_at * 1000).toLocaleTimeString();
  const refresh = el("button", "refresh", isExample ? "Back to live data" : "Refresh");
  refresh.addEventListener("click", () => refreshSpending(true));
  if (isExample) {
    spendingSummaryEl.replaceChildren(
      statusIcon("warn"), el("strong", null, "Example data"),
      el("span", "when", "made-up figures, not your AWS costs"), refresh,
    );
  } else {
    spendingSummaryEl.replaceChildren(
      faIcon("coins"), el("strong", null, "AWS spending"),
      el("span", "when", `whole account, before credits · fetched ${fetched}`), refresh,
    );
  }

  const tiles = el("div", "spend-tiles");
  tiles.append(
    spendingTile("This month so far", money(data.month_to_date),
      `${money(data.previous_by_this_day)} by this day last month`, true),
    spendingTile("Projected this month",
      data.projected_month === null ? "—" : money(data.projected_month),
      data.projected_month === null ? "AWS has no forecast yet" : "AWS forecast"),
    spendingTile("Last month", money(data.previous_month), "Full month"),
  );
  spendingBodyEl.replaceChildren(
    makeSpendingSectionDraggable(tiles, "tiles"),
    makeSpendingSectionDraggable(spendingDailyCard(data.daily, data.currency), "daily"),
    makeSpendingSectionDraggable(spendingServicesCard(data.services, data.currency), "services"),
  );
  applySpendingOrder();
}

async function refreshSpending(force = false) {
  spendingRequest += 1;
  const request = spendingRequest;
  // Real figures stay on screen while they update; otherwise show the shapes.
  if (!spendingLoaded) renderSpendingLoading();
  try {
    const res = await fetch(`/api/spending${force ? "?refresh=1" : ""}`);
    const data = await res.json();
    if (request !== spendingRequest) return; // a newer action took over
    if (!res.ok) {
      const error = new Error(data.error || `HTTP ${res.status}`);
      error.code = data.code;
      throw error;
    }
    renderSpending(data);
  } catch (err) {
    if (request !== spendingRequest) return;
    spendingLoaded = false;
    spendingBodyEl.removeAttribute("aria-busy");
    const retry = el("button", "refresh", "Try again");
    retry.addEventListener("click", () => refreshSpending(true));
    spendingSummaryEl.replaceChildren(
      statusIcon(err.code === "permission" ? "warn" : "fail"),
      el("strong", null, err.message || String(err)), retry,
    );
    const body = el("section", "spend-card spend-message");
    if (err.code === "permission") {
      body.append(el("p", "note", "Add ce:GetCostAndUsage and ce:GetCostForecast to the role, then try again. Permission changes can take a minute to apply."));
    }
    const example = el("button", "refresh", "Preview with example data");
    example.addEventListener("click", showSpendingExample);
    body.append(example);
    spendingBodyEl.replaceChildren(body);
  }
}

// ---- settings ----
const settingsVersionEl = document.getElementById("settings-version");
const settingsUpdateStatusEl = document.getElementById("settings-update-status");
const settingsBetaEl = document.getElementById("settings-beta");
const settingsBetaHintEl = document.getElementById("settings-beta-hint");
const settingsMessageEl = document.getElementById("settings-message");
const settingsSetupBtn = document.getElementById("settings-setup");
const settingsCleanupBtn = document.getElementById("settings-cleanup");

const BETA_HINT = "Each start updates to the newest release, test builds included. They can be less stable. Turning this off keeps your version until a newer full release comes out.";
const BETA_HINT_CHECKOUT = "This copy runs from a git checkout, which updates with git, so this has no effect here.";

function formatWhen(seconds) {
  return new Date(seconds * 1000).toLocaleString([], { dateStyle: "medium", timeStyle: "short" });
}

function updateStatusText(gitCheckout, status) {
  if (gitCheckout) return "This copy updates with git.";
  if (!status || !status.checked_at) return "biomnikhil checks each time it starts.";
  const lines = [];
  if (status.outcome === "failed") {
    lines.push(`${status.message} (${formatWhen(status.checked_at)})`);
  } else {
    lines.push(`Up to date (${formatWhen(status.checked_at)})`);
  }
  if (status.updated_to && status.updated_at) {
    lines.push(`Updated to ${status.updated_to} on ${formatWhen(status.updated_at)}`);
  }
  return lines.join(". ");
}

async function refreshSettings() {
  try {
    const res = await fetch("/api/settings");
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    settingsVersionEl.textContent = data.version;
    settingsUpdateStatusEl.textContent = updateStatusText(data.git_checkout, data.update_status);
    settingsBetaEl.checked = data.beta_updates;
    settingsBetaEl.disabled = data.git_checkout;
    settingsBetaHintEl.textContent = data.git_checkout ? BETA_HINT_CHECKOUT : BETA_HINT;
  } catch (err) {
    settingsMessageEl.textContent = `Couldn't load settings: ${err.message || err}`;
  }
}

settingsBetaEl.addEventListener("change", async () => {
  const wanted = settingsBetaEl.checked;
  settingsBetaEl.disabled = true;
  settingsMessageEl.textContent = "";
  try {
    const res = await fetch("/api/settings", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ beta_updates: wanted }),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    settingsMessageEl.textContent = wanted
      ? "Beta releases are on. This applies the next time you open biomnikhil."
      : "Beta releases are off.";
  } catch (err) {
    settingsBetaEl.checked = !wanted;
    settingsMessageEl.textContent = `Couldn't save that: ${err.message || err}`;
  }
  settingsBetaEl.disabled = false;
});

async function runMaintenance(action, confirmation, closingMessage) {
  const ok = await confirmModal(confirmation.message, {
    title: confirmation.title, confirmLabel: confirmation.label,
  });
  if (!ok) return;
  settingsSetupBtn.disabled = true;
  settingsCleanupBtn.disabled = true;
  settingsMessageEl.textContent = "";
  try {
    const res = await fetch(`/api/maintenance/${action}`, { method: "POST" });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
    settingsMessageEl.textContent = closingMessage;
  } catch (err) {
    settingsMessageEl.textContent = err.message || String(err);
    settingsSetupBtn.disabled = false;
    settingsCleanupBtn.disabled = false;
  }
}

settingsSetupBtn.addEventListener("click", () => {
  runMaintenance("setup", {
    title: "Run setup again?",
    message: "biomnikhil will close and the setup window will rebuild its Python environment. This needs an internet connection and can take a few minutes. Your chats, settings and data lake stay.",
    label: "Run setup",
  }, "Closing biomnikhil to run setup. Click Open biomnikhil in the setup window when it finishes.");
});

settingsCleanupBtn.addEventListener("click", () => {
  runMaintenance("cleanup", {
    title: "Clean up?",
    message: "biomnikhil will close and a separate window will open. It lists files found outside this install and asks about each one, and nothing is deleted unless you say yes there. biomnikhil reopens when you're done.",
    label: "Continue",
  }, "Closing biomnikhil to clean up. Answer the questions in the window that opens.");
});

const settingsMigrateFilesBtn = document.getElementById("settings-migrate-files");
settingsMigrateFilesBtn.addEventListener("click", async () => {
  settingsMigrateFilesBtn.disabled = true;
  settingsMessageEl.textContent = "";
  try {
    const res = await fetch("/api/maintenance/migrate-files", { method: "POST" });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
    let message = `User Files updated: ${data.folders} chat folder(s) added, ${data.addresses} file(s) linked to their answer.`;
    if (data.missing) message += ` ${data.missing} file(s) had no answer to link to.`;
    settingsMessageEl.textContent = message;
    refreshFiles();
  } catch (err) {
    settingsMessageEl.textContent = `Couldn't update User Files: ${err.message || err}`;
  }
  settingsMigrateFilesBtn.disabled = false;
});

// ---- leads ----
// Candidate findings the lab may want to follow up. An answer's "Save finding"
// button or the New lead form adds one; each shows how far its answer was
// checked (the review and the planted-truth assay), and the lab moves it
// through new, testing, validated or failed. Kept on the server, across chats.
const LEAD_STATUSES = [
  { value: "new", label: "New" },
  { value: "testing", label: "Testing" },
  { value: "validated", label: "Validated" },
  { value: "failed", label: "Failed" },
];

const LEAD_REVIEW_BADGES = {
  holds: { text: "Review: holds", tone: "ok", icon: "circle-check" },
  caveats: { text: "Review: holds with caveats", tone: "warn", icon: "circle-exclamation" },
  does_not_hold: { text: "Review: does not hold", tone: "bad", icon: "circle-xmark" },
  revised: { text: "Redone after review, not re-reviewed", tone: "warn", icon: "rotate" },
  unclear: { text: "Review: no clear verdict", tone: "warn", icon: "circle-question" },
  unreviewed: { text: "Review didn't finish", tone: "warn", icon: "circle-pause" },
  none: { text: "Not reviewed", tone: "muted", icon: "circle" },
};

const LEAD_ASSAY_BADGES = {
  ran: { text: "Assay ran", tone: "ok", icon: "vial-circle-check" },
  not_applicable: { text: "Assay: not applicable", tone: "muted", icon: "vial" },
  couldnt_reproduce: { text: "Assay couldn't reproduce it", tone: "bad", icon: "vial" },
  unclear: { text: "Assay: no clear status", tone: "warn", icon: "vial" },
  untested: { text: "Assay didn't finish", tone: "warn", icon: "vial" },
  none: { text: "No assay", tone: "muted", icon: "vial" },
};


let leads = [];
let leadsFilter = "all";
let leadsSearch = ""; // lower case
let leadsSort = "updated";
const leadsFiltersEl = document.getElementById("leads-filters");
const leadsListEl = document.getElementById("leads-list");
const leadsEmptyEl = document.getElementById("leads-empty");
const leadsBadgeEl = document.getElementById("leads-badge");
const leadsNewForm = document.getElementById("leads-new");
const leadsNewTitle = document.getElementById("leads-new-title");
const leadsNewError = document.getElementById("leads-new-error");
const leadsSearchInput = document.getElementById("leads-search");
const leadsSortSelect = document.getElementById("leads-sort");

leadsSearchInput.addEventListener("input", () => {
  leadsSearch = leadsSearchInput.value.trim().toLowerCase();
  renderLeads();
});

leadsSortSelect.addEventListener("change", () => {
  leadsSort = leadsSortSelect.value;
  renderLeads();
});

// Whether a lead shows under a filter: "archived" shows only archived leads,
// every other filter only the ones still on the board.
function leadInFilter(lead, filter) {
  if (filter === "archived") return Boolean(lead.archived);
  if (lead.archived) return false;
  return filter === "all" || lead.status === filter;
}

function countLeads(filter) {
  let count = 0;
  for (const lead of leads) {
    if (leadInFilter(lead, filter)) count += 1;
  }
  return count;
}

// The header badge counts the leads still being worked: new and testing.
function updateLeadsBadge() {
  const open = countLeads("new") + countLeads("testing");
  if (open === 0) {
    leadsBadgeEl.textContent = "";
  } else if (open > 99) {
    leadsBadgeEl.textContent = "99+";
  } else {
    leadsBadgeEl.textContent = String(open);
  }
}

async function refreshLeads() {
  refreshFlaggedAnswers();
  try {
    const res = await fetch("/api/leads");
    if (!res.ok) throw new Error("couldn't load findings");
    leads = (await res.json()).leads;
  } catch {
    return; // keep what's shown; opening the board tries again
  }
  renderLeads();
}

function renderLeadFilters() {
  leadsFiltersEl.replaceChildren();
  const options = [{ value: "all", label: "All" }, ...LEAD_STATUSES, { value: "archived", label: "Archived" }];
  for (const option of options) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = `leads-filter status-${option.value}`;
    const isCurrent = leadsFilter === option.value;
    button.classList.toggle("active", isCurrent);
    button.setAttribute("aria-pressed", String(isCurrent));
    const count = document.createElement("span");
    count.className = "count";
    count.textContent = String(countLeads(option.value));
    button.append(option.label, count);
    button.addEventListener("click", () => {
      leadsFilter = option.value;
      renderLeads();
    });
    leadsFiltersEl.append(button);
  }
}

function leadMatchesSearch(lead) {
  if (!leadsSearch) return true;
  const searched = [
    lead.title,
    lead.notes,
    lead.next_experiment,
    lead.evidence,
    lead.chat_title || "",
    lead.address || "",
  ];
  const text = searched.join("\n").toLowerCase();
  return text.includes(leadsSearch);
}

// The heading a lead is grouped under when the board is ordered by chat.
function leadChatHeading(lead) {
  if (lead.chat_title) return lead.chat_title;
  if (lead.chat_id) return "A deleted chat";
  return "Added by hand";
}

function sortLeads(list) {
  if (leadsSort === "newest") {
    list.sort((a, b) => b.created - a.created);
  } else if (leadsSort === "oldest") {
    list.sort((a, b) => a.created - b.created);
  } else if (leadsSort === "chat") {
    list.sort((a, b) => {
      const byChat = leadChatHeading(a).localeCompare(leadChatHeading(b));
      if (byChat !== 0) return byChat;
      return b.updated - a.updated;
    });
  } else {
    list.sort((a, b) => b.updated - a.updated);
  }
}

function renderLeads() {
  updateLeadsBadge();
  renderLeadFilters();
  const shown = [];
  for (const lead of leads) {
    if (leadInFilter(lead, leadsFilter) && leadMatchesSearch(lead)) shown.push(lead);
  }
  sortLeads(shown);
  leadsListEl.replaceChildren();
  leadsListEl.classList.toggle("by-chat", leadsSort === "chat"); // the heading names the chat
  let lastHeading = null;
  for (const lead of shown) {
    if (leadsSort === "chat") {
      const heading = leadChatHeading(lead);
      if (heading !== lastHeading) {
        const headingEl = document.createElement("li");
        headingEl.className = "leads-group-head";
        headingEl.textContent = heading;
        leadsListEl.append(headingEl);
        lastHeading = heading;
      }
    }
    leadsListEl.append(buildLeadCard(lead));
  }
  leadsEmptyEl.hidden = shown.length > 0;
  if (leads.length === 0) {
    leadsEmptyEl.textContent =
      "No findings yet. When an answer looks worth following up, click Save finding under it, " +
      "or add one yourself with New finding.";
  } else if (shown.length === 0 && leadsSearch) {
    leadsEmptyEl.textContent = "No findings match the search.";
  } else if (shown.length === 0 && leadsFilter === "archived") {
    leadsEmptyEl.textContent = "Nothing archived. Archive a finding to take it off the board without deleting it.";
  } else if (shown.length === 0) {
    leadsEmptyEl.textContent = "No findings with this status.";
  }
}

function leadBadge(badges, state) {
  const badge = badges[state] || badges.none;
  const element = document.createElement("span");
  element.className = `lead-badge tone-${badge.tone}`;
  element.append(faIcon(badge.icon), badge.text);
  return element;
}

let leadNoteTimer = null;

function showLeadNote(card, text, isError) {
  const note = card.querySelector(".lead-note");
  note.textContent = text;
  note.classList.toggle("error", isError);
  clearTimeout(leadNoteTimer);
  if (!isError) {
    leadNoteTimer = setTimeout(() => {
      note.textContent = "";
    }, 2500);
  }
}

// Saves changes to one lead. Returns whether the server took them.
async function saveLead(lead, card, changes) {
  try {
    const res = await fetch(`/api/leads/${lead.id}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(changes),
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(body.error || "Couldn't save");
    Object.assign(lead, body.lead);
    showLeadNote(card, "Saved", false);
    return true;
  } catch (err) {
    showLeadNote(card, err.message || "Couldn't save", true);
    return false;
  }
}

// Roles saved as trace lines rather than chat messages.
const TRACE_ROLES = ["trace", "run_start", "run_end"];

// Opens the chat an address is in and brings its message into view, briefly
// marked. "14.7" goes to the round's answer. A step that's only in the trace
// opens the trace at it and leaves the tab as it is. False if nothing is there.
// ---- going back after following an address ----
// Following an address leaves the page it was clicked on (User Files, a
// finding, another chat). A button in the bottom left goes back there.
const addressBackBtn = document.getElementById("address-back");
let addressBackPlace = null; // {chatId, tab, scrollY, traceOpen}

function placeLabel(place) {
  if (place.tab in APP_LEVEL_TITLES) return APP_LEVEL_TITLES[place.tab];
  const tabButton = document.querySelector(`.tabs button[data-tab="${place.tab}"]`);
  const tabName = tabButton ? tabButton.firstChild.textContent.trim() : "the task";
  if (place.chatId === currentChatId) return tabName;
  return `the previous chat's ${tabName}`;
}

function showAddressBack(place) {
  addressBackPlace = place;
  addressBackBtn.querySelector(".address-back-label").textContent = `Back to ${placeLabel(place)}`;
  addressBackBtn.hidden = false;
}

function hideAddressBack() {
  addressBackPlace = null;
  addressBackBtn.hidden = true;
}

async function goBackFromAddress() {
  const place = addressBackPlace;
  hideAddressBack();
  if (!place) return;
  if (place.chatId && place.chatId !== currentChatId) {
    await selectChat(place.chatId, { stayOnTab: true });
  }
  activateTab(place.tab);
  traceEl.classList.toggle("open", place.traceOpen);
  // After two frames, once the page has laid out again.
  await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  window.scrollTo(0, place.scrollY);
}

addressBackBtn.querySelector(".address-back-go").addEventListener("click", goBackFromAddress);
addressBackBtn.querySelector(".address-back-close").addEventListener("click", hideAddressBack);

async function openAddress(address) {
  const startPlace = {
    chatId: currentChatId,
    tab: currentTabName,
    scrollY: window.scrollY,
    traceOpen: traceEl.classList.contains("open"),
  };
  const opened = await jumpToAddress(address);
  if (opened) showAddressBack(startPlace);
  return opened;
}

async function jumpToAddress(address) {
  const res = await fetch(`/api/address/${encodeURIComponent(address)}`);
  if (!res.ok) return false;
  const found = await res.json();
  const isTraceStep = found.message !== null && TRACE_ROLES.includes(found.message.role);
  if (currentChatId !== found.chat.id) {
    await selectChat(found.chat.id, { stayOnTab: isTraceStep });
  } else if (!isTraceStep) {
    document.querySelector('.tabs button[data-tab="task"]').click();
  }
  if (!found.message) return true;
  if (isTraceStep) {
    // After two frames, so the trace's own jump to the round on screen
    // (which opening it sets off) has happened and this one wins.
    traceEl.classList.add("open");
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    const line = stepsEl.querySelector(`[data-address="${found.message.address}"]`);
    if (line) {
      line.scrollIntoView({ block: "center" });
      flashAddressTarget(line);
    }
    return true;
  }
  const target = messagesEl.querySelector(`[data-address="${found.message.address}"]`);
  if (target) {
    keepChatScrolled(() => target.scrollIntoView({ block: "center" }));
    flashAddressTarget(target);
  }
  return true;
}

// Outlines what an address opened, once. The class comes off when the
// outline fades, or switching tabs away and back would play it again.
function flashAddressTarget(element) {
  element.classList.remove("address-target");
  void element.offsetWidth; // restarts the animation on a second visit
  element.classList.add("address-target");
  const clear = (event) => {
    // Only the outline's own animation, not one inside the message.
    if (event.animationName !== "address-target" && event.animationName !== "trace-address-target") return;
    element.classList.remove("address-target");
    element.removeEventListener("animationend", clear);
  };
  element.addEventListener("animationend", clear);
}

async function openLeadChat(lead, card) {
  const res = await fetch(`/api/chats/${lead.chat_id}`);
  if (!res.ok) {
    showLeadNote(card, "The chat this came from was deleted.", true);
    return;
  }
  await selectChat(lead.chat_id);
}

function buildLeadField(lead, card, field, label, icon) {
  const wrapper = document.createElement("div");
  wrapper.className = "lead-field";
  wrapper.hidden = !lead[field];
  const id = `lead-${lead.id}-${field}`;
  const labelEl = document.createElement("label");
  labelEl.htmlFor = id;
  labelEl.append(faIcon(icon), label);
  const textarea = document.createElement("textarea");
  textarea.id = id;
  textarea.value = lead[field];
  textarea.addEventListener("change", () => saveLead(lead, card, { [field]: textarea.value }));
  wrapper.append(labelEl, textarea);
  return wrapper;
}

// The evidence, rendered and cut to a few lines, with Show all when there's more.
function buildLeadEvidence(lead) {
  const box = document.createElement("div");
  box.className = "lead-evidence";
  const body = document.createElement("div");
  body.className = "lead-evidence-body clamped";
  const rendered = renderMarkdown(lead.evidence, []);
  if (rendered) {
    body.append(rendered);
  } else {
    body.textContent = lead.evidence;
  }
  const toggle = document.createElement("button");
  toggle.type = "button";
  toggle.className = "lead-link";
  toggle.textContent = "Show all";
  toggle.setAttribute("aria-expanded", "false");
  toggle.addEventListener("click", () => {
    const opening = body.classList.contains("clamped");
    body.classList.toggle("clamped", !opening);
    toggle.textContent = opening ? "Show less" : "Show all";
    toggle.setAttribute("aria-expanded", String(opening));
  });
  box.append(body, toggle);
  // Once it's laid out: no toggle when it all fits.
  requestAnimationFrame(() => {
    if (body.scrollHeight <= body.clientHeight + 2) {
      body.classList.remove("clamped");
      toggle.remove();
    }
  });
  return box;
}

function buildLeadCard(lead) {
  const card = document.createElement("li");
  card.className = `lead status-${lead.status}`;
  card.classList.toggle("archived", Boolean(lead.archived));

  const head = document.createElement("div");
  head.className = "lead-head";
  // A one-line text box that wraps, so a long title shows in full.
  const title = document.createElement("textarea");
  title.className = "lead-title";
  title.rows = 1;
  title.maxLength = 200;
  title.value = lead.title;
  title.setAttribute("aria-label", "Finding title");
  title.addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      e.preventDefault(); // a title is one line; Enter saves it
      title.blur();
    }
  });
  title.addEventListener("change", async () => {
    const newTitle = title.value.trim();
    if (!newTitle) {
      title.value = lead.title; // a lead always has a title
      return;
    }
    await saveLead(lead, card, { title: newTitle });
    title.value = lead.title;
  });
  const status = document.createElement("select");
  status.className = `lead-status status-${lead.status}`;
  status.setAttribute("aria-label", "Status");
  for (const option of LEAD_STATUSES) {
    const optionEl = document.createElement("option");
    optionEl.value = option.value;
    optionEl.textContent = option.label;
    status.append(optionEl);
  }
  status.value = lead.status;
  status.addEventListener("change", async () => {
    const saved = await saveLead(lead, card, { status: status.value });
    if (saved) {
      renderLeads(); // the counts, the badge and the filter all depend on it
    } else {
      status.value = lead.status;
    }
  });
  const note = document.createElement("span");
  note.className = "lead-note";
  note.setAttribute("role", "status");
  const remove = document.createElement("button");
  remove.type = "button";
  remove.className = "lead-delete";
  remove.title = "Delete finding";
  remove.setAttribute("aria-label", "Delete finding");
  remove.replaceChildren(faIcon("trash-can"));
  remove.addEventListener("click", async () => {
    const confirmed = await confirmModal(`Delete "${lead.title}"?`, { title: "Delete finding?" });
    if (!confirmed) return;
    const res = await fetch(`/api/leads/${lead.id}`, { method: "DELETE" });
    if (!res.ok && res.status !== 404) {
      showLeadNote(card, "Couldn't delete this finding.", true);
      return;
    }
    const remaining = [];
    for (const other of leads) {
      if (other.id !== lead.id) remaining.push(other);
    }
    leads = remaining;
    renderLeads();
  });
  // Archiving keeps the status, so Restore puts it back where it was.
  const archive = document.createElement("button");
  archive.type = "button";
  archive.className = "lead-archive";
  const archiveLabel = lead.archived ? "Restore to the board" : "Archive";
  archive.title = archiveLabel;
  archive.setAttribute("aria-label", archiveLabel);
  archive.replaceChildren(faIcon(lead.archived ? "box-open" : "box-archive"));
  archive.addEventListener("click", async () => {
    if (await saveLead(lead, card, { archived: !lead.archived })) renderLeads();
  });
  head.append(title, status, archive, remove);
  card.append(head, buildLeadSource(lead, card, note));

  // "Not reviewed" and "No assay" say nothing worth the space.
  const checks = document.createElement("div");
  checks.className = "lead-checks";
  if (lead.review && lead.review !== "none") checks.append(leadBadge(LEAD_REVIEW_BADGES, lead.review));
  if (lead.assay && lead.assay !== "none") checks.append(leadBadge(LEAD_ASSAY_BADGES, lead.assay));
  if (checks.childElementCount > 0) card.append(checks);

  if (lead.evidence) card.append(buildLeadEvidence(lead));

  const fields = document.createElement("div");
  fields.className = "lead-fields";
  const nextField = buildLeadField(lead, card, "next_experiment", "Next experiment", "flask");
  const notesField = buildLeadField(lead, card, "notes", "Notes", "note-sticky");
  fields.append(nextField, notesField);

  // A link for each empty field, which opens it.
  const addLinks = document.createElement("div");
  addLinks.className = "lead-add-fields";
  addLinks.append(
    buildLeadAddFieldLink(nextField, addLinks, "Add next experiment"),
    buildLeadAddFieldLink(notesField, addLinks, "Add notes"),
  );
  updateLeadFieldsLayout(fields, addLinks);
  card.append(fields, addLinks);
  return card;
}

// Where a finding came from and when: "From 2.69.9 in <chat> · saved 3d ago".
function buildLeadSource(lead, card, note) {
  const line = document.createElement("div");
  line.className = "lead-source";
  if (lead.address) {
    const openAnswer = document.createElement("button");
    openAnswer.type = "button";
    openAnswer.className = "lead-link";
    openAnswer.textContent = lead.address;
    openAnswer.title = "Open the answer this was saved from";
    openAnswer.addEventListener("click", async () => {
      if (!(await openAddress(lead.address))) {
        showLeadNote(card, "The answer this came from was deleted.", true);
      }
    });
    line.append("From", openAnswer);
  } else if (lead.chat_id) {
    const openChat = document.createElement("button");
    openChat.type = "button";
    openChat.className = "lead-link";
    openChat.textContent = "its chat";
    openChat.addEventListener("click", () => openLeadChat(lead, card));
    line.append("From", openChat);
  } else {
    line.append("Added by hand");
  }
  if (lead.chat_title) {
    const chat = document.createElement("span");
    chat.className = "lead-source-chat";
    chat.textContent = `in ${lead.chat_title}`;
    chat.title = lead.chat_title;
    line.append(chat);
  }
  const separator = document.createElement("span");
  separator.className = "sep";
  separator.textContent = "·";
  const when = document.createElement("span");
  when.textContent = `saved ${relativeTime(lead.created)}`;
  when.title = new Date(lead.created * 1000).toLocaleString();
  line.append(separator, when);
  if (lead.archived) {
    const archivedSeparator = document.createElement("span");
    archivedSeparator.className = "sep";
    archivedSeparator.textContent = "·";
    const archivedWhen = document.createElement("span");
    archivedWhen.textContent = `archived ${relativeTime(lead.archived)}`;
    line.append(archivedSeparator, archivedWhen);
  }
  line.append(note);
  return line;
}

function buildLeadAddFieldLink(field, addLinks, text) {
  const link = document.createElement("button");
  link.type = "button";
  link.className = "lead-link";
  link.append(faIcon("plus"), ` ${text}`);
  link.hidden = !field.hidden;
  link.addEventListener("click", () => {
    field.hidden = false;
    link.hidden = true;
    updateLeadFieldsLayout(field.parentElement, addLinks);
    field.querySelector("textarea").focus();
  });
  return link;
}

function updateLeadFieldsLayout(fields, addLinks) {
  let anyFieldShown = false;
  for (const field of fields.children) {
    if (!field.hidden) anyFieldShown = true;
  }
  fields.hidden = !anyFieldShown;
  let anyLinkShown = false;
  for (const link of addLinks.children) {
    if (!link.hidden) anyLinkShown = true;
  }
  addLinks.hidden = !anyLinkShown;
}

// ---- flagged answers: the ones the check after each answer marked ----

const flaggedEl = document.getElementById("flagged-answers");
const flaggedCountEl = document.getElementById("flagged-count");
const flaggedListEl = document.getElementById("flagged-list");
const flaggedMoreBtn = document.getElementById("flagged-more");
const FLAGGED_SHOWN_AT_FIRST = 3;
let flaggedShowAll = false;

flaggedMoreBtn.addEventListener("click", () => {
  flaggedShowAll = !flaggedShowAll;
  showFlaggedAnswers();
});

// Shows the first few flagged answers, or all of them.
function showFlaggedAnswers() {
  const items = flaggedListEl.children;
  for (let index = 0; index < items.length; index += 1) {
    items[index].hidden = !flaggedShowAll && index >= FLAGGED_SHOWN_AT_FIRST;
  }
  flaggedMoreBtn.hidden = items.length <= FLAGGED_SHOWN_AT_FIRST;
  if (flaggedShowAll) {
    flaggedMoreBtn.textContent = "Show fewer";
  } else {
    flaggedMoreBtn.textContent = `Show all ${items.length}`;
  }
}

async function refreshFlaggedAnswers() {
  let answers;
  try {
    const res = await fetch("/api/leads/flagged");
    if (!res.ok) throw new Error("couldn't load flagged answers");
    answers = (await res.json()).answers;
  } catch {
    return; // keep what's shown
  }
  flaggedEl.hidden = answers.length === 0;
  flaggedCountEl.textContent = String(answers.length);
  flaggedListEl.replaceChildren();
  for (const answer of answers) {
    flaggedListEl.append(buildFlaggedAnswer(answer));
  }
  showFlaggedAnswers();
}

function buildFlaggedAnswer(answer) {
  const item = document.createElement("li");
  item.className = `flagged-answer flag-${answer.verdict}`;

  const head = document.createElement("div");
  head.className = "flagged-answer-head";
  head.append(buildAnswerFlag({ verdict: answer.verdict, reason: "" }));
  const where = document.createElement("span");
  where.className = "flagged-answer-chat";
  where.textContent = answer.chat_title;
  head.append(where);

  const actions = document.createElement("span");
  actions.className = "flagged-answer-actions";
  let findingsPanel = null;
  if (answer.findings.length > 0) {
    findingsPanel = buildFindingSuggestions(answer.findings, null, answer.address, answer.chat_id);
    findingsPanel.hidden = true;
    const toggle = document.createElement("button");
    toggle.type = "button";
    toggle.className = "lead-link";
    const count = answer.findings.length;
    const label = count === 1 ? "1 finding to save" : `${count} findings to save`;
    toggle.textContent = label;
    toggle.setAttribute("aria-expanded", "false");
    toggle.addEventListener("click", () => {
      findingsPanel.hidden = !findingsPanel.hidden;
      toggle.setAttribute("aria-expanded", String(!findingsPanel.hidden));
      toggle.textContent = findingsPanel.hidden ? label : "Hide findings";
    });
    actions.append(toggle);
  }
  if (answer.saved > 0) {
    const saved = document.createElement("span");
    saved.className = "flagged-answer-chat";
    saved.textContent = `${answer.saved} saved`;
    actions.append(saved);
  }
  const open = document.createElement("button");
  open.type = "button";
  open.className = "lead-link";
  open.textContent = `Open ${answer.address}`;
  open.title = "Open the answer in its chat";
  open.addEventListener("click", async () => {
    if (!(await openAddress(answer.address))) {
      open.textContent = "Deleted";
      open.disabled = true;
    }
  });
  const dismiss = document.createElement("button");
  dismiss.type = "button";
  dismiss.className = "lead-delete";
  dismiss.title = "Dismiss: take this answer off the list without saving anything";
  dismiss.setAttribute("aria-label", "Dismiss");
  dismiss.replaceChildren(faIcon("xmark"));
  dismiss.addEventListener("click", async () => {
    const res = await fetch("/api/leads/flagged/dismiss", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ address: answer.address }),
    });
    if (res.ok) refreshFlaggedAnswers();
  });
  actions.append(open, dismiss);
  head.append(actions);
  item.append(head);

  if (answer.reason) {
    const reason = document.createElement("p");
    reason.textContent = answer.reason;
    item.append(reason);
  }
  if (findingsPanel) item.append(findingsPanel);
  return item;
}

// The button under an answer that saves it to the board. Saving the same
// answer again changes nothing (the server returns the lead it already has).
function buildSaveLeadButton(answerText, address = null) {
  const button = document.createElement("button");
  button.className = "copy-btn save-lead-btn";
  button.title = "Save this answer to Findings";
  button.replaceChildren(faIcon("flask"));
  button.addEventListener("click", async () => {
    if (button.classList.contains("saved")) return;
    button.classList.remove("failed");
    try {
      const res = await fetch("/api/leads", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ evidence: answerText, chat_id: currentChatId, address }),
      });
      if (!res.ok) throw new Error("couldn't save the finding");
      button.classList.add("saved");
      refreshLeads();
    } catch {
      button.classList.add("failed");
    }
  });
  return button;
}

// The button under an answer that asks the model for the specific findings
// in it, listed under the answer for the user to save one by one. Each saved
// finding keeps the whole answer as its evidence, so it shows the same checks.
function buildSuggestFindingsButton(answerText, address, actions) {
  const button = document.createElement("button");
  button.className = "copy-btn suggest-findings-btn";
  button.title = "Pick out the findings in this answer to save. Uses tokens, and nothing is saved until you click Save.";
  button.replaceChildren(faIcon("list-check"));
  let panel = null;
  button.addEventListener("click", async () => {
    if (button.classList.contains("working")) return;
    if (panel) {
      panel.hidden = !panel.hidden;
      return;
    }
    button.classList.remove("failed");
    button.classList.add("working");
    try {
      const res = await fetch("/api/leads/suggest", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ answer: answerText }),
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(body.error || "Couldn't suggest findings");
      panel = buildFindingSuggestions(body.suggestions, answerText, address);
      actions.after(panel);
    } catch (err) {
      button.classList.add("failed");
      button.title = err.message || "Couldn't suggest findings";
    } finally {
      button.classList.remove("working");
    }
  });
  return button;
}

// What the automatic check after each answer thought of it (leads.check_answer
// on the server): only promising and interesting answers get this line.
const ANSWER_FLAG_LABELS = { promising: "Promising", interesting: "Worth a look" };

function buildAnswerFlag(flag) {
  const line = document.createElement("div");
  line.className = `answer-flag flag-${flag.verdict}`;
  const label = document.createElement("span");
  label.className = "answer-flag-label";
  label.append(faIcon(flag.verdict === "promising" ? "star" : "eye"), ` ${ANSWER_FLAG_LABELS[flag.verdict]}`);
  line.append(label);
  if (flag.reason) {
    const reason = document.createElement("span");
    reason.textContent = flag.reason;
    line.append(reason);
  }
  return line;
}

// answerText is null on the Findings board, which doesn't load the answer;
// the server reads its checks from the address instead.
function buildFindingSuggestions(suggestions, answerText, address, chatId = currentChatId) {
  const panel = document.createElement("div");
  panel.className = "finding-suggestions";
  if (suggestions.length === 0) {
    const empty = document.createElement("p");
    empty.className = "finding-suggestions-empty";
    empty.textContent = "No specific findings to follow up in this answer.";
    panel.append(empty);
    return panel;
  }
  const list = document.createElement("ul");
  for (const suggestion of suggestions) {
    list.append(buildFindingSuggestion(suggestion, answerText, address, chatId));
  }
  panel.append(list);
  return panel;
}

function buildFindingSuggestion(suggestion, answerText, address, chatId) {
  const item = document.createElement("li");
  item.className = "finding-suggestion";

  const text = document.createElement("div");
  text.className = "finding-suggestion-text";
  const claim = document.createElement("strong");
  claim.textContent = suggestion.claim;
  text.append(claim);
  if (suggestion.support) {
    const support = document.createElement("p");
    support.textContent = suggestion.support;
    text.append(support);
  }
  if (suggestion.next_experiment) {
    const next = document.createElement("p");
    next.textContent = `Next: ${suggestion.next_experiment}`;
    text.append(next);
  }
  if (suggestion.new_numbers.length) {
    const warning = document.createElement("p");
    warning.className = "finding-suggestion-warning";
    warning.textContent = `Not in the answer: ${suggestion.new_numbers.join(", ")}. Check before saving.`;
    text.append(warning);
  }

  const save = document.createElement("button");
  save.type = "button";
  save.className = "copy-btn save-lead-btn";
  save.title = "Save this finding to Findings";
  save.replaceChildren(faIcon("flask"));
  save.addEventListener("click", async () => {
    if (save.classList.contains("saved")) return;
    save.classList.remove("failed");
    try {
      const res = await fetch("/api/leads", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        // The support is the evidence; the whole answer is a click away
        // through the address.
        body: JSON.stringify({
          title: suggestion.claim,
          evidence: suggestion.support || answerText,
          chat_id: chatId,
          address,
          next_experiment: suggestion.next_experiment,
        }),
      });
      if (!res.ok) throw new Error("couldn't save the finding");
      save.classList.add("saved");
      refreshLeads();
    } catch {
      save.classList.add("failed");
    }
  });

  item.append(text, save);
  return item;
}

document.getElementById("leads-add").addEventListener("click", () => {
  leadsNewForm.hidden = false;
  leadsNewTitle.focus();
});

function closeNewLeadForm() {
  leadsNewForm.hidden = true;
  leadsNewTitle.value = "";
  leadsNewError.textContent = "";
}

document.getElementById("leads-new-cancel").addEventListener("click", closeNewLeadForm);

leadsNewForm.addEventListener("submit", async (e) => {
  e.preventDefault();
  const title = leadsNewTitle.value.trim();
  if (!title) return;
  try {
    const res = await fetch("/api/leads", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ title }),
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(body.error || "Couldn't add the finding");
    closeNewLeadForm();
    leadsFilter = "all";
    await refreshLeads();
  } catch (err) {
    leadsNewError.textContent = err.message || "Couldn't add the finding";
  }
});

refreshLeads(); // for the header badge

// ---- about biomni ----
// What the agent can draw on, shown at four levels of detail (the tabs under the
// search box): an overview of research areas against kinds of thing, each area
// in full, the data by size and where it lives, and the plain full list.
// Typing in the search box replaces the tab with matches from the full list.
// Loaded once.
let aboutData = null;
let aboutByArea = {};
let aboutAreaTitles = {};
let aboutTab = "overview";
let aboutJump = null; // {areaId, section}: what the "By research area" tab opens when it next shows
const aboutSearch = document.getElementById("about-search");
const aboutStatus = document.getElementById("about-status");
const aboutContent = document.getElementById("about-content");
const aboutTabsEl = document.getElementById("about-tabs");

// The four kinds of thing, in the order the columns and sections run.
const ABOUT_KINDS = [
  { key: "live", label: "Live databases", where: "searched online", hint: "Looked up over the internet each time, so they need a connection and return current data." },
  { key: "lake", label: "Data files", where: "on this computer", hint: "Read straight from disk, so they are fast and work offline." },
  { key: "tools", label: "Tools", where: "analysis and protocols", hint: "Ready-made analyses, assay readers and lab-design helpers the agent can call." },
  { key: "software", label: "Software", where: "packages and programs", hint: "Libraries and programs the agent can run code with." },
];
const ABOUT_KIND_BY_KEY = {};
for (const kind of ABOUT_KINDS) {
  ABOUT_KIND_BY_KEY[kind.key] = kind;
}
const SOFTWARE_KIND_LABELS = { python: "Python", r: "R", cli: "Program" };
const SOFTWARE_KIND_HEADINGS = { python: "Python packages", r: "R packages", cli: "Command-line programs" };

async function refreshAbout() {
  if (aboutData) return;
  aboutStatus.textContent = "Loading…";
  try {
    const res = await fetch("/api/about");
    const body = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(body.error || "Couldn't load what Biomni has");
    aboutData = body;
    indexAbout();
    aboutStatus.textContent = "";
    renderAbout();
  } catch (err) {
    aboutStatus.textContent = err.message || "Couldn't load what Biomni has";
  }
}

// Sorts every database, file, tool and package under its research area.
function indexAbout() {
  aboutByArea = {};
  aboutAreaTitles = {};
  for (const area of aboutData.areas) {
    aboutByArea[area.id] = { live: [], lake: [], tools: [], software: [] };
    aboutAreaTitles[area.id] = area.title;
  }
  for (const file of aboutData.lake) {
    for (const areaId of file.areas) {
      aboutByArea[areaId].lake.push(file);
    }
  }
  for (const group of aboutData.tools) {
    for (const tool of group.tools) {
      const kindKey = tool.live ? "live" : "tools";
      for (const areaId of tool.areas) {
        aboutByArea[areaId][kindKey].push(tool);
      }
    }
  }
  for (const item of aboutData.software) {
    for (const areaId of item.areas) {
      aboutByArea[areaId].software.push(item);
    }
  }
}

// How many of each kind there are in all, counting an item once however many
// areas it serves (the rows of the overview table can add up to more).
function aboutTotals() {
  const totals = {};
  for (const kind of ABOUT_KINDS) {
    totals[kind.key] = { available: 0, total: 0 };
  }
  const counted = [];
  for (const file of aboutData.lake) {
    counted.push({ kindKey: "lake", item: file });
  }
  for (const group of aboutData.tools) {
    for (const tool of group.tools) {
      counted.push({ kindKey: tool.live ? "live" : "tools", item: tool });
    }
  }
  for (const item of aboutData.software) {
    counted.push({ kindKey: "software", item });
  }
  for (const entry of counted) {
    totals[entry.kindKey].total += 1;
    if (isAboutItemAvailable(entry.kindKey, entry.item)) totals[entry.kindKey].available += 1;
  }
  return totals;
}

// Whether this install can use the item right now.
function isAboutItemAvailable(kindKey, item) {
  if (kindKey === "lake") return item.present;
  if (kindKey === "software") return item.status !== "unavailable";
  return !item.hidden;
}

function aboutAreaCounts(areaId, kindKey) {
  const items = aboutByArea[areaId][kindKey];
  let available = 0;
  for (const item of items) {
    if (isAboutItemAvailable(kindKey, item)) available += 1;
  }
  return { available, total: items.length };
}

function aboutMatches(query, ...texts) {
  if (!query) return true;
  for (const text of texts) {
    if ((text || "").toLowerCase().includes(query)) return true;
  }
  return false;
}

function pluralize(count, singular, plural) {
  return `${count} ${count === 1 ? singular : plural}`;
}

// ---- one row of each kind ----

// "also in <main area>", for an item listed under an area that isn't its main one.
function alsoInTag(item, areaId) {
  if (!areaId || item.area === areaId) return "";
  return `<span class="about-tag">also in ${escapeHtml(aboutAreaTitles[item.area])}</span>`;
}

function renderLakeItem(file, areaId) {
  let tag;
  if (file.present) {
    tag = `<span class="about-tag">${escapeHtml(formatBytes(file.size))}</span>`;
  } else {
    tag = '<span class="about-tag missing">not downloaded</span>';
  }
  const itemClass = file.present ? "about-item" : "about-item unavailable";
  return `<li class="${itemClass}">
    <div class="about-item-head"><code>${escapeHtml(file.name)}</code>${tag}${alsoInTag(file, areaId)}</div>
    <p>${escapeHtml(file.description)}</p>
  </li>`;
}

function renderToolItem(tool, areaId) {
  const parameterNames = [];
  for (const parameter of tool.parameters) {
    const label = parameter.required ? parameter.name : `${parameter.name}?`;
    parameterNames.push(escapeHtml(label));
  }
  let tag = "";
  if (tool.hidden) {
    tag = `<span class="about-tag hidden" title="${escapeHtml(tool.hidden)}">not available here</span>`;
  }
  let parameterLine = "";
  if (parameterNames.length) {
    parameterLine = `<div class="about-params">(${parameterNames.join(", ")})</div>`;
  }
  const itemClass = tool.hidden ? "about-item unavailable" : "about-item";
  return `<li class="${itemClass}">
    <div class="about-item-head"><code>${escapeHtml(tool.name)}</code>${tag}${alsoInTag(tool, areaId)}</div>
    <p>${escapeHtml(tool.description)}</p>
    ${parameterLine}
  </li>`;
}

function renderSoftwareItem(item, areaId) {
  const kindTag = `<span class="about-tag">${SOFTWARE_KIND_LABELS[item.kind]}</span>`;
  let statusTag = "";
  if (item.status === "installed") {
    statusTag = '<span class="about-tag">installed</span>';
  } else if (item.status === "on_request") {
    statusTag = `<span class="about-tag" title="${escapeHtml(item.note)}">installs when needed</span>`;
  } else if (item.status === "unavailable") {
    statusTag = `<span class="about-tag hidden" title="${escapeHtml(item.note)}">not available here</span>`;
  }
  const itemClass = item.status === "unavailable" ? "about-item unavailable" : "about-item";
  return `<li class="${itemClass}">
    <div class="about-item-head"><code>${escapeHtml(item.name)}</code>${kindTag}${statusTag}${alsoInTag(item, areaId)}</div>
    <p>${escapeHtml(item.description)}</p>
  </li>`;
}

const ABOUT_ITEM_RENDERERS = {
  live: renderToolItem,
  lake: renderLakeItem,
  tools: renderToolItem,
  software: renderSoftwareItem,
};

// ---- tab 1: overview ----

function renderOverviewTab() {
  const totals = aboutTotals();
  const largestInColumn = {};
  for (const kind of ABOUT_KINDS) {
    largestInColumn[kind.key] = 0;
  }
  for (const area of aboutData.areas) {
    for (const kind of ABOUT_KINDS) {
      const counts = aboutAreaCounts(area.id, kind.key);
      if (counts.available > largestInColumn[kind.key]) largestInColumn[kind.key] = counts.available;
    }
  }

  aboutContent.innerHTML = `
    ${renderOverviewStats(totals)}
    <h3 class="about-heading">What it has, by research area</h3>
    <p class="about-note">Each number is how many this install can use. Darker means more. A dash means none are listed for that area (for example, protein structures are looked up live rather than stored). One item can serve several areas, so rows add up to more than the totals above. Click a number to see them, or an area name to see everything for it.</p>
    ${renderOverviewMatrix(largestInColumn)}
    ${renderOverviewLimits(totals)}`;
}

function renderOverviewStats(totals) {
  let lakeBytes = 0;
  for (const file of aboutData.lake) {
    if (file.present) lakeBytes += file.size;
  }
  const lakeMissing = totals.lake.total - totals.lake.available;
  let lakeDetail = `${formatBytes(lakeBytes)} on disk`;
  if (lakeMissing) lakeDetail += `, ${lakeMissing} more not downloaded`;

  const hiddenTools = totals.tools.total - totals.tools.available;
  let toolDetail = "Statistics, assays, imaging, lab design and more.";
  if (!aboutData.tool_availability_known) {
    toolDetail = "Which of these this install switches off is only known after your first task.";
  } else if (hiddenTools) {
    toolDetail = `${hiddenTools} more are switched off on this computer.`;
  }

  const softwareCounts = { installed: 0, on_request: 0, unavailable: 0, unknown: 0 };
  for (const item of aboutData.software) {
    softwareCounts[item.status] += 1;
  }
  const softwareReady = softwareCounts.installed + softwareCounts.unknown;
  const softwareDetail = `${softwareReady} installed now, ${softwareCounts.on_request} installed when a task needs them, ${softwareCounts.unavailable} not available here.`;

  const tiles = [
    { number: totals.live.available, label: "live databases", detail: "Looked up online, so they need an internet connection." },
    { number: totals.lake.available, label: "data files on this computer", detail: lakeDetail },
    { number: totals.tools.available, label: "tools", detail: toolDetail },
    { number: totals.software.available, label: "packages and programs", detail: softwareDetail },
  ];
  const tileHtml = [];
  for (const tile of tiles) {
    tileHtml.push(`<div class="about-stat">
      <div class="about-stat-number">${tile.number}</div>
      <div class="about-stat-label">${escapeHtml(tile.label)}</div>
      <div class="about-stat-detail">${escapeHtml(tile.detail)}</div>
    </div>`);
  }
  return `<div class="about-stats">${tileHtml.join("")}</div>`;
}

function renderOverviewMatrix(largestInColumn) {
  const headerCells = [];
  for (const kind of ABOUT_KINDS) {
    headerCells.push(`<th scope="col" class="num">${escapeHtml(kind.label)}<span class="sub">${escapeHtml(kind.where)}</span></th>`);
  }
  const rows = [];
  for (const area of aboutData.areas) {
    const cells = [];
    for (const kind of ABOUT_KINDS) {
      const counts = aboutAreaCounts(area.id, kind.key);
      if (!counts.total) {
        const emptyTooltip = `${area.title}: no ${kind.label.toLowerCase()} listed`;
        cells.push(`<td><span class="about-matrix-empty" title="${escapeHtml(emptyTooltip)}" aria-label="none">–</span></td>`);
        continue;
      }
      const share = largestInColumn[kind.key] ? counts.available / largestInColumn[kind.key] : 0;
      const heat = (0.1 + 0.5 * share).toFixed(2);
      let tooltip = `${area.title}: ${counts.available} ${kind.label.toLowerCase()} available`;
      if (counts.available < counts.total) tooltip += ` (of ${counts.total} listed)`;
      cells.push(`<td><button type="button" class="about-matrix-cell" style="--heat:${heat}" data-jump-area="${area.id}" data-jump-section="${kind.key}" title="${escapeHtml(tooltip)}">${counts.available}</button></td>`);
    }
    rows.push(`<tr>
      <th scope="row"><button type="button" class="about-matrix-area" data-jump-area="${area.id}">${escapeHtml(area.title)}</button></th>
      ${cells.join("")}
    </tr>`);
  }
  return `<div class="about-matrix-wrap">
    <table class="about-matrix">
      <thead><tr><th scope="col">Research area</th>${headerCells.join("")}</tr></thead>
      <tbody>${rows.join("")}</tbody>
    </table>
  </div>`;
}

// "a, b, c and 7 more" for the first few names of a longer list.
function previewNames(names, limit) {
  let text = names.slice(0, limit).join(", ");
  const leftOver = names.length - limit;
  if (leftOver > 0) text += ` and ${leftOver} more`;
  return escapeHtml(text);
}

// What this install can't use, so a researcher isn't surprised mid-task.
function renderOverviewLimits(totals) {
  const limits = [];

  const lakeMissing = totals.lake.total - totals.lake.available;
  if (lakeMissing) {
    limits.push(`${pluralize(lakeMissing, "data file isn't", "data files aren't")} downloaded yet. <span class="detail">Questions that need them can't use them until the data lake is downloaded.</span>`);
  }

  const unavailableByKind = { python: [], r: [], cli: [] };
  for (const item of aboutData.software) {
    if (item.status === "unavailable") unavailableByKind[item.kind].push(item.name);
  }
  if (unavailableByKind.r.length) {
    limits.push(`R isn't installed, so ${pluralize(unavailableByKind.r.length, "R package", "R packages")} can't run. <span class="detail">${previewNames(unavailableByKind.r, 5)}. The agent uses Python equivalents instead.</span>`);
  }
  if (unavailableByKind.cli.length) {
    limits.push(`${pluralize(unavailableByKind.cli.length, "command-line program isn't", "command-line programs aren't")} installed. <span class="detail">${previewNames(unavailableByKind.cli, 6)}. Tools that start them are switched off.</span>`);
  }
  if (unavailableByKind.python.length) {
    limits.push(`${pluralize(unavailableByKind.python.length, "Python package is", "Python packages are")} neither installed nor on the list the agent may install by itself. <span class="detail">Heavy or GPU-based ones such as cellpose are left out on purpose.</span>`);
  }

  const hiddenTools = totals.tools.total - totals.tools.available;
  if (hiddenTools) {
    limits.push(`${pluralize(hiddenTools, "tool is", "tools are")} switched off on this computer. <span class="detail">Mostly genetics and genomics tools that need deep-learning libraries.</span>`);
  }

  if (!limits.length) return "";
  const listItems = [];
  for (const limit of limits) {
    listItems.push(`<li>${limit}</li>`);
  }
  return `<h3 class="about-heading">What this computer can't use</h3>
    <ul class="about-limits">${listItems.join("")}</ul>`;
}

// ---- tab 2: by research area ----

function renderAreasTab() {
  const blocks = [];
  for (const area of aboutData.areas) {
    const bucket = aboutByArea[area.id];
    const countParts = [];
    for (const kind of ABOUT_KINDS) {
      const count = bucket[kind.key].length;
      if (count) countParts.push(`${count} ${kind.label.toLowerCase()}`);
    }
    if (!countParts.length) continue;

    const isTarget = aboutJump !== null && aboutJump.areaId === area.id;
    const sections = [];
    for (const kind of ABOUT_KINDS) {
      const items = bucket[kind.key];
      if (!items.length) continue;
      const rendered = [];
      for (const item of items) {
        rendered.push(ABOUT_ITEM_RENDERERS[kind.key](item, area.id));
      }
      const openSection = isTarget && aboutJump.section === kind.key;
      sections.push(`<details class="about-group"${openSection ? " open" : ""}>
        <summary>${escapeHtml(kind.label)}<span class="count">${items.length}</span></summary>
        <p class="about-note">${escapeHtml(kind.hint)}</p>
        <ul class="about-list">${rendered.join("")}</ul>
      </details>`);
    }

    blocks.push(`<details class="about-area" id="about-area-${area.id}"${isTarget ? " open" : ""}>
      <summary>
        <span class="about-area-title">${escapeHtml(area.title)}</span>
        <span class="about-area-counts">${escapeHtml(countParts.join(" · "))}</span>
      </summary>
      <div class="about-area-body">
        <p class="about-area-summary">${escapeHtml(area.summary)}</p>
        <div class="about-example">
          <span class="about-example-label">Try asking</span>
          <span class="about-example-text">${escapeHtml(area.example)}</span>
          <button type="button" data-use-example="${area.id}">Use as my question</button>
        </div>
        ${sections.join("")}
      </div>
    </details>`);
  }
  aboutContent.innerHTML = `<p class="about-note">Pick the kind of question you have. Each area gathers every database, data file, tool and package that helps with it.</p>
    <div class="about-areas">${blocks.join("")}</div>`;

  if (aboutJump) {
    const target = document.getElementById(`about-area-${aboutJump.areaId}`);
    aboutJump = null;
    if (target) target.scrollIntoView({ block: "start" });
  }
}

// Drops an area's example question into the message box and goes back to the task.
function useAboutExample(areaId) {
  let example = "";
  for (const area of aboutData.areas) {
    if (area.id === areaId) example = area.example;
  }
  if (!example) return;
  const draft = promptEl.value.trim();
  activateTab("task");
  fillPrompt(draft ? `${draft}\n\n${example}` : example);
}

// ---- tab 3: data sources ----

function renderDataTab() {
  // Each file is counted once, under its main area, so the bars add up.
  const sizeByArea = {};
  for (const area of aboutData.areas) {
    sizeByArea[area.id] = { title: area.title, bytes: 0, present: 0, total: 0 };
  }
  let totalBytes = 0;
  let totalPresent = 0;
  for (const file of aboutData.lake) {
    const row = sizeByArea[file.area];
    row.total += 1;
    if (file.present) {
      row.bytes += file.size;
      row.present += 1;
      totalBytes += file.size;
      totalPresent += 1;
    }
  }
  const totalFiles = aboutData.lake.length;
  const sizeRows = [];
  let largestBytes = 0;
  for (const area of aboutData.areas) {
    const row = sizeByArea[area.id];
    if (!row.total) continue;
    sizeRows.push(row);
    if (row.bytes > largestBytes) largestBytes = row.bytes;
  }
  sizeRows.sort((first, second) => second.bytes - first.bytes);

  const bars = [];
  for (const row of sizeRows) {
    const width = largestBytes ? ((row.bytes / largestBytes) * 100).toFixed(1) : 0;
    const fileCount = row.present === row.total ? pluralize(row.total, "file", "files") : `${row.present} of ${row.total} files`;
    const barFill = row.bytes ? `<span class="about-bar-fill" style="width:${width}%"></span>` : "";
    bars.push(`<div class="about-bar-row">
      <span class="about-bar-label">${escapeHtml(row.title)}</span>
      <span class="about-bar-track">${barFill}</span>
      <span class="about-bar-value">${escapeHtml(formatBytes(row.bytes))}<span class="count">${escapeHtml(fileCount)}</span></span>
    </div>`);
  }

  let onDisk = `${formatBytes(totalBytes)} on this computer across ${pluralize(totalPresent, "file", "files")}`;
  if (totalPresent < totalFiles) onDisk += `, with ${totalFiles - totalPresent} more not downloaded`;
  const largestFirst = (first, second) => (second.size || 0) - (first.size || 0);
  aboutContent.innerHTML = `
    <h3 class="about-heading">Where the data lake's space goes</h3>
    <p class="about-note">${escapeHtml(onDisk)}. A few large tables take most of the space.</p>
    <div class="about-bars">${bars.join("")}</div>
    <h3 class="about-heading">Data files on this computer</h3>
    <p class="about-note">${escapeHtml(ABOUT_KIND_BY_KEY.lake.hint)} Biggest first. A file that helps in more than one area is listed under each.</p>
    ${renderAreaGroups("lake", largestFirst)}
    <h3 class="about-heading">Live databases</h3>
    <p class="about-note">${escapeHtml(ABOUT_KIND_BY_KEY.live.hint)}</p>
    ${renderAreaGroups("live", null)}`;
}

// One collapsible group per research area, for the items of one kind.
function renderAreaGroups(kindKey, compare) {
  const blocks = [];
  for (const area of aboutData.areas) {
    const items = aboutByArea[area.id][kindKey].slice();
    if (!items.length) continue;
    if (compare) items.sort(compare);
    const rendered = [];
    for (const item of items) {
      rendered.push(ABOUT_ITEM_RENDERERS[kindKey](item, area.id));
    }
    blocks.push(`<details class="about-group">
      <summary>${escapeHtml(area.title)}<span class="count">${items.length}</span></summary>
      <ul class="about-list">${rendered.join("")}</ul>
    </details>`);
  }
  return blocks.join("");
}

// ---- tab 4: full list (also what a search shows) ----

function renderFullList(query) {
  const isSearching = query !== "";

  const lakeItems = [];
  let lakePresent = 0;
  for (const file of aboutData.lake) {
    if (file.present) lakePresent += 1;
    if (aboutMatches(query, file.name, file.description, aboutAreaTitles[file.area])) lakeItems.push(renderLakeItem(file));
  }

  const toolBlocks = [];
  let toolCount = 0;
  let toolMatches = 0;
  for (const group of aboutData.tools) {
    const items = [];
    for (const tool of group.tools) {
      toolCount += 1;
      if (aboutMatches(query, tool.name, tool.description, group.field, aboutAreaTitles[tool.area])) items.push(renderToolItem(tool));
    }
    if (!items.length) continue;
    toolMatches += items.length;
    const title = group.field.replaceAll("_", " ");
    toolBlocks.push(`<details class="about-group"${isSearching ? " open" : ""}>
      <summary>${escapeHtml(title)}<span class="count">${items.length}</span></summary>
      <ul class="about-list">${items.join("")}</ul>
    </details>`);
  }

  const softwareBlocks = [];
  let softwareMatches = 0;
  for (const kind of ["python", "r", "cli"]) {
    const items = [];
    for (const item of aboutData.software) {
      if (item.kind !== kind) continue;
      if (aboutMatches(query, item.name, item.description, aboutAreaTitles[item.area])) items.push(renderSoftwareItem(item));
    }
    if (!items.length) continue;
    softwareMatches += items.length;
    softwareBlocks.push(`<details class="about-group"${isSearching ? " open" : ""}>
      <summary>${escapeHtml(SOFTWARE_KIND_HEADINGS[kind])}<span class="count">${items.length}</span></summary>
      <ul class="about-list">${items.join("")}</ul>
    </details>`);
  }

  const lakeCount = isSearching ? pluralize(lakeItems.length, "match", "matches") : `${lakePresent} of ${aboutData.lake.length} downloaded`;
  const toolCountText = isSearching ? pluralize(toolMatches, "match", "matches") : `${toolCount}`;
  const softwareCountText = isSearching ? pluralize(softwareMatches, "match", "matches") : `${aboutData.software.length}`;
  aboutContent.innerHTML = `
    <details class="about-section"${isSearching ? " open" : ""}>
      <summary>Data lake<span class="count">${lakeCount}</span></summary>
      <ul class="about-list">${lakeItems.join("")}</ul>
    </details>
    <details class="about-section" open>
      <summary>Tools and live databases<span class="count">${toolCountText}</span></summary>
      ${toolBlocks.join("")}
    </details>
    <details class="about-section"${isSearching ? " open" : ""}>
      <summary>Software<span class="count">${softwareCountText}</span></summary>
      ${softwareBlocks.join("")}
    </details>`;

  if (isSearching && !lakeItems.length && !toolMatches && !softwareMatches) {
    aboutStatus.textContent = "Nothing in Biomni matches that.";
  }
}

// ---- wiring ----

function renderAbout() {
  if (!aboutData) return;
  const query = aboutSearch.value.trim().toLowerCase();
  const isSearching = query !== "";
  aboutTabsEl.classList.toggle("searching", isSearching);
  for (const button of aboutTabsEl.querySelectorAll("button")) {
    button.setAttribute("aria-pressed", String(button.dataset.aboutTab === aboutTab));
  }
  aboutStatus.textContent = "";

  if (isSearching) {
    renderFullList(query);
  } else if (aboutTab === "areas") {
    renderAreasTab();
  } else if (aboutTab === "data") {
    renderDataTab();
  } else if (aboutTab === "list") {
    renderFullList("");
  } else {
    renderOverviewTab();
  }
}

function showAboutTab(name) {
  aboutTab = name;
  aboutSearch.value = ""; // choosing a tab ends a search
  renderAbout();
}

aboutTabsEl.addEventListener("click", (event) => {
  const button = event.target.closest("button[data-about-tab]");
  if (button) showAboutTab(button.dataset.aboutTab);
});

aboutContent.addEventListener("click", (event) => {
  const exampleButton = event.target.closest("[data-use-example]");
  if (exampleButton) {
    useAboutExample(exampleButton.dataset.useExample);
    return;
  }
  const jumpButton = event.target.closest("[data-jump-area]");
  if (jumpButton) {
    aboutJump = { areaId: jumpButton.dataset.jumpArea, section: jumpButton.dataset.jumpSection || null };
    showAboutTab("areas");
  }
});

aboutSearch.addEventListener("input", renderAbout);
document.getElementById("about-btn").addEventListener("click", () => toggleAppPanel("about"));

document.getElementById("leads-btn").addEventListener("click", () => toggleAppPanel("leads"));
document.getElementById("files-btn").addEventListener("click", () => toggleAppPanel("files"));
document.getElementById("integrity-btn").addEventListener("click", () => toggleAppPanel("integrity"));
document.getElementById("account-spend-btn").addEventListener("click", () => toggleAppPanel("spending"));

document.getElementById("user-link")?.addEventListener("click", (e) => {
  e.preventDefault();
  toggleAppPanel("settings");
});

// Cmd+, (Ctrl+, on Windows) opens settings, as in most desktop apps.
const isMac = /Mac|iPhone|iPad/.test(navigator.platform);
const settingsLink = document.getElementById("user-link");
if (settingsLink) settingsLink.title = `Settings (${isMac ? "⌘," : "Ctrl+,"})`;
document.addEventListener("keydown", (e) => {
  const platformKey = isMac ? e.metaKey : e.ctrlKey;
  const isSettingsKey = e.key === "," && platformKey && !e.altKey && !e.shiftKey;
  if (!isSettingsKey || e.repeat || !settingsLink) return;
  e.preventDefault();
  toggleAppPanel("settings");
});

// Cmd+= and Cmd+- (Ctrl on Windows) zoom the page, Cmd+0 goes back to 100%.
// The app window has no zoom keys of its own, so the page asks the window
// (app/installer/window.py) to zoom. A browser zooms by itself: keys left alone.
const ZOOM_KEY = "pageZoom";
const ZOOM_LEVELS = [0.5, 0.67, 0.75, 0.8, 0.9, 1, 1.1, 1.25, 1.5, 1.75, 2];
let pageZoom = 1;
try {
  pageZoom = Number(localStorage.getItem(ZOOM_KEY)) || 1;
} catch {}

function windowZoomApi() {
  const api = window.pywebview?.api;
  if (api && api.set_zoom) return api;
  return null;
}

function setPageZoom(level) {
  pageZoom = level;
  try {
    localStorage.setItem(ZOOM_KEY, String(level));
  } catch {}
  windowZoomApi()?.set_zoom(level);
}

function nextZoomLevel(direction) {
  if (direction > 0) {
    for (const level of ZOOM_LEVELS) {
      if (level > pageZoom + 0.001) return level;
    }
  } else {
    for (let index = ZOOM_LEVELS.length - 1; index >= 0; index--) {
      if (ZOOM_LEVELS[index] < pageZoom - 0.001) return ZOOM_LEVELS[index];
    }
  }
  return pageZoom;
}

document.addEventListener("keydown", (e) => {
  const platformKey = isMac ? e.metaKey : e.ctrlKey;
  if (!platformKey || e.altKey || !windowZoomApi()) return;
  let level = null;
  if (e.key === "=" || e.key === "+") level = nextZoomLevel(1);
  if (e.key === "-" || e.key === "_") level = nextZoomLevel(-1);
  if (e.key === "0") level = 1;
  if (level === null) return;
  e.preventDefault();
  setPageZoom(level);
});

// The window forgets its zoom between launches; the page remembers it.
function restorePageZoom() {
  if (pageZoom !== 1) windowZoomApi()?.set_zoom(pageZoom);
}
if (windowZoomApi()) restorePageZoom();
else window.addEventListener("pywebviewready", restorePageZoom);

// In the macOS app window (pywebview), a key the page doesn't mark as
// handled goes on to the system, which plays its "can't do that" sound.
// Every Escape is ours to handle, so claim it once the page's own handlers
// have run.
window.addEventListener("keydown", (e) => {
  if (e.key === "Escape") e.preventDefault();
});

renderBookmarks();
