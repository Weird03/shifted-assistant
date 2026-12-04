// Shifted Assistant UI. Text from Claude/Unreal always goes through textContent (never innerHTML).
const $ = (id) => document.getElementById(id);
function h(tag, attrs = {}, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === "class") el.className = v;
    else if (k.startsWith("on")) el.addEventListener(k.slice(2), v);
    else if (v !== undefined && v !== null && v !== false) el.setAttribute(k, v);
  }
  for (const kid of kids.flat()) if (kid !== null && kid !== undefined && kid !== false)
    el.append(kid instanceof Node ? kid : document.createTextNode(String(kid)));
  return el;
}
// one-line plain text for titles / sidebar lines (drops markdown markers)
const plain = (t) => String(t || "").replace(/```[\s\S]*?```/g, " ").replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
  .replace(/(\*\*|`|^#+\s*|^\s*[-*+]\s+|\|)/gm, "").replace(/\s+/g, " ").trim();
const fmtTime = (t) => new Date(t).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
function ago(t) {
  const s = Math.max(0, (Date.now() - t) / 1000);
  if (s < 60) return "now";
  if (s < 3600) return Math.floor(s / 60) + "m";
  if (s < 86400) return Math.floor(s / 3600) + "h";
  return Math.floor(s / 86400) + "d";
}

const S = {
  tasks: new Map(), sessions: new Map(), pending: new Map(), history: [],
  selected: null, // {kind: "task"|"session", id}
  tab: "review", filter: "", showDone: false,
  unreal: { connected: false }, projectDir: null, platform: "darwin",
  terms: new Map(), // task id -> {term, fit, el, end, ready, queue}
};
const MOD = () => (S.platform === "darwin" ? "⌘" : "Ctrl+");

// ============================================================ status helpers
function taskStatus(t) {
  if (t.attention > 0) return { cls: "attention", text: "Needs your approval" };
  if (t.done) return { cls: "done", text: "Done" };
  if (!t.running) return { cls: "idle", text: t.started ? "Paused" : "Not started" };
  if (t.activity === "working") return { cls: "working", text: "Working" };
  if (t.needsInput) return { cls: "turn", text: "Waiting for you" };
  return { cls: "ready", text: "Your turn" };
}
function cardsFor(sel) {
  const all = [...S.pending.values()];
  if (!sel) return all;
  if (sel.kind === "task") return all.filter((c) => c.taskId === sel.id);
  return all.filter((c) => c.session === sel.id);
}
function taskSessions(t) { return [...S.sessions.values()].filter((s) => s.taskId === t.id || (t.sessionIds || []).includes(s.id)); }
function externalSessions() {
  const cutoff = Date.now() - 12 * 3600 * 1000;
  return [...S.sessions.values()].filter((s) => !s.taskId && s.status !== "ended" && (s.events.at(-1)?.time || 0) > cutoff);
}
function selTask() { return S.selected && S.selected.kind === "task" ? S.tasks.get(S.selected.id) : null; }
function selSession() { return S.selected && S.selected.kind === "session" ? S.sessions.get(S.selected.id) : null; }

// ============================================================ sidebar
function taskRow(t, index) {
  const st = taskStatus(t);
  const cards = cardsFor({ kind: "task", id: t.id });
  let sub = t.lastAction || t.prompt || "";
  let subCls = "";
  if (cards.length) { sub = "Approve: " + (cards[0].args?.title || cards[0].tool); subCls = "attn"; }
  else if (st.cls === "working") subCls = "work";
  else if (!t.running && !t.done && t.started) sub = "Paused · " + sub;
  const active = S.selected && S.selected.kind === "task" && S.selected.id === t.id;
  return h("button", { class: "task" + (active ? " active" : "") + (t.done ? " is-done" : ""), title: t.title,
      onclick: () => select({ kind: "task", id: t.id }) },
    h("span", { class: "sdot " + st.cls, title: st.text }),
    h("span", { class: "task-main" },
      h("div", { class: "task-name" }, plain(t.title)),
      h("div", { class: "task-sub " + subCls }, plain(sub) || st.text)),
    cards.length ? h("span", { class: "attn-badge", title: cards.length + " waiting for approval" }, cards.length)
      : h("span", { class: "task-meta", title: index < 9 ? `${MOD()}${index + 1}` : "" }, ago(t.updated || t.created)));
}

function renderSidebar() {
  const box = $("task-list");
  const f = S.filter.toLowerCase();
  const match = (t) => !f || (t.title + " " + (t.prompt || "")).toLowerCase().includes(f);
  const all = [...S.tasks.values()].sort((a, b) => b.created - a.created);
  const active = all.filter((t) => !t.done && match(t));
  const done = all.filter((t) => t.done && match(t));
  const ext = externalSessions();
  const kids = [];
  kids.push(h("div", { class: "group" },
    h("div", { class: "group-label" }, "Tasks ", h("span", { class: "n" }, active.length || "")),
    active.length ? active.map((t, i) => taskRow(t, i)) : h("div", { class: "empty small" }, f ? "No matches." : "No open tasks.")));
  if (done.length) {
    kids.push(h("div", { class: "group" },
      h("button", { class: "group-label group-toggle", onclick: () => { S.showDone = !S.showDone; renderSidebar(); } },
        (S.showDone ? "▾ " : "▸ ") + "Done ", h("span", { class: "n" }, done.length)),
      S.showDone ? done.map((t) => taskRow(t, 99)) : null));
  }
  if (ext.length) {
    kids.push(h("div", { class: "group" },
      h("div", { class: "group-label", title: "Claude Code sessions started in a normal terminal" }, "Other sessions"),
      ext.map((s) => {
        const cards = cardsFor({ kind: "session", id: s.id });
        const last = s.events.at(-1);
        const activeSel = S.selected && S.selected.kind === "session" && S.selected.id === s.id;
        return h("button", { class: "task" + (activeSel ? " active" : ""), onclick: () => select({ kind: "session", id: s.id }) },
          h("span", { class: "sdot " + (cards.length ? "attention" : s.status === "working" ? "working" : "external") }),
          h("span", { class: "task-main" },
            h("div", { class: "task-name" }, plain(s.title) || "Terminal session"),
            h("div", { class: "task-sub" + (cards.length ? " attn" : "") }, cards.length ? "Approve: " + (cards[0].args?.title || "") : plain(last?.label || last?.text || (s.cwd || "").split(/[\\/]/).pop()))),
          cards.length ? h("span", { class: "attn-badge" }, cards.length) : h("span", { class: "task-meta" }, last ? ago(last.time) : ""));
      })));
  }
  box.replaceChildren(...kids);
  const waiting = S.pending.size;
  document.title = waiting ? `(${waiting}) Shifted Assistant` : "Shifted Assistant";
}

// ============================================================ main area
function renderMain() {
  const t = selTask();
  const s = selSession();
  const hasSel = !!(t || s);
  $("welcome").classList.toggle("hidden", hasSel);
  $("session-view").classList.toggle("hidden", !s);
  for (const id of ["btn-run", "btn-done", "btn-more", "btn-snip"]) $(id).classList.toggle("hidden", !t);
  for (const [id, x] of S.terms) x.el.classList.toggle("show", !!t && id === t.id);

  if (t) {
    const st = taskStatus(t);
    if ($("task-title").contentEditable !== "true") $("task-title").textContent = plain(t.title);
    $("task-chip").textContent = st.text;
    $("task-chip").className = "chip-status " + st.cls;
    $("btn-run").textContent = t.running ? "Stop Claude" : t.started ? "Resume" : "Start";
    $("btn-done").textContent = t.done ? "Reopen" : "Mark done";
    $("overlay").classList.toggle("hidden", !!t.running);
    $("overlay-title").textContent = t.started ? "Claude isn't running for this task" : "Ready to start";
    $("overlay-text").textContent = t.started ? "Resume picks up the same conversation where it left off." : "Starts Claude Code in your project folder with this task.";
    $("overlay-btn").textContent = t.started ? "Resume" : "Start";
  } else if (s) {
    $("task-title").textContent = plain(s.title) || "Terminal session";
    $("task-chip").textContent = s.status === "working" ? "Working" : "Outside the app";
    $("task-chip").className = "chip-status " + (s.status === "working" ? "working" : "");
    $("overlay").classList.add("hidden");
    renderFeed($("sv-feed"), s.events);
  } else {
    $("task-title").textContent = "";
    $("task-chip").textContent = "";
    $("overlay").classList.add("hidden");
    renderWelcome();
  }
}

function renderWelcome() {
  $("step-claude").classList.toggle("ok", S.sessions.size > 0);
  $("step-project").classList.toggle("ok", !!S.projectDir);
  $("step-unreal").classList.toggle("ok", !!S.unreal.connected);
  $("step-project-text").textContent = S.projectDir ? S.projectDir : "Pick your .uproject so Claude starts in the right folder.";
  $("step-unreal-text").textContent = S.unreal.connected ? `Connected to ${S.unreal.project || "the editor"}` : "Open the project with the assistant turned on.";
}

// ============================================================ terminals
const TERM_THEME = {
  background: "#0e1014", foreground: "#e4e8f0", cursor: "#f59a45", cursorAccent: "#0e1014",
  selectionBackground: "rgba(245,154,69,0.3)",
  black: "#1b1d24", red: "#f2777c", green: "#5fd9a6", yellow: "#f4c06b", blue: "#6db3ff", magenta: "#b59cff", cyan: "#5fd3e0", white: "#d5d7de",
  brightBlack: "#5b6070", brightRed: "#ff9197", brightGreen: "#7fe8bb", brightYellow: "#ffd48a", brightBlue: "#92c7ff", brightMagenta: "#cbb8ff", brightCyan: "#86e5ef", brightWhite: "#ffffff",
};

const termLoads = new Map();
function ensureTerm(id) {
  if (!termLoads.has(id)) termLoads.set(id, makeTerm(id));
  return termLoads.get(id);
}
async function makeTerm(id) {
  const el = h("div", { class: "term show" });
  $("terms").append(el);
  const term = new Terminal({
    fontFamily: '"SF Mono", ui-monospace, Menlo, "Cascadia Mono", Consolas, monospace', fontSize: 13, lineHeight: 1.2,
    cursorBlink: true, scrollback: 10000, allowTransparency: true, theme: TERM_THEME, macOptionIsMeta: true,
  });
  const fit = new FitAddon.FitAddon();
  term.loadAddon(fit);
  term.loadAddon(new WebLinksAddon.WebLinksAddon((_e, uri) => window.sa.openExternal(uri)));
  const x = { term, fit, el, end: 0, ready: false, queue: [] };
  S.terms.set(id, x);
  term.open(el);
  try { fit.fit(); } catch {}
  term.onData((d) => window.sa.termInput(id, d));
  term.onResize(({ cols, rows }) => window.sa.termResize(id, cols, rows));
  term.attachCustomKeyEventHandler((e) => {
    if (e.type !== "keydown") return true;
    const mod = S.platform === "darwin" ? e.metaKey : e.ctrlKey;
    const k = e.key.toLowerCase();
    if (mod && k === "c" && term.hasSelection()) { e.preventDefault(); navigator.clipboard.writeText(term.getSelection()); return false; }
    if (mod && k === "v" && S.platform !== "darwin") {
      e.preventDefault(); // otherwise the browser's own paste event pastes the text a second time
      (async () => {
        try {
          for (const item of await navigator.clipboard.read()) {
            const type = item.types.find((x) => x.startsWith("image/"));
            if (type) return givePaths([await blobToShot(await item.getType(type))]);
          }
        } catch {}
        term.paste(await navigator.clipboard.readText());
      })();
      return false;
    }
    if (mod && (k === "n" || /^[1-9]$/.test(k) || (e.shiftKey && k === "s"))) return false; // app shortcuts
    if (e.key === "Enter" && e.shiftKey) { window.sa.termInput(id, "\x1b\r"); return false; } // new line in Claude's prompt
    return true;
  });
  const buf = await window.sa.termBuffer(id);
  if (buf.data) term.write(buf.data);
  x.end = buf.end;
  for (const q of x.queue) writeChunk(x, q.data, q.end);
  x.queue = [];
  x.ready = true;
  return x;
}
function writeChunk(x, data, end) {
  if (end <= x.end) return;
  const fresh = end - x.end;
  x.term.write(data.length > fresh ? data.slice(data.length - fresh) : data);
  x.end = end;
}

function fitVisible() {
  const t = selTask();
  const x = t && S.terms.get(t.id);
  if (!x || !x.el.classList.contains("show")) return;
  try { x.fit.fit(); } catch {}
}

async function showTask(t) {
  const x = await ensureTerm(t.id);
  renderMain();
  requestAnimationFrame(() => { fitVisible(); if (selTask()?.running) x.term.focus(); });
}

async function startTask(id) {
  const x = await ensureTerm(id);
  try { x.fit.fit(); } catch {}
  const r = await window.sa.startTask(id, x.term.cols, x.term.rows);
  if (!r.ok) return showModal("Couldn't start Claude Code", r.error);
  x.term.focus();
}

// ============================================================ inspector
function setTab(tab) {
  try { localStorage.setItem("tab", tab); } catch {}
  S.tab = tab;
  for (const b of document.querySelectorAll(".tab")) b.classList.toggle("active", b.dataset.tab === tab);
  for (const p of ["review", "plan", "changes", "activity"]) $("tab-" + p).classList.toggle("hidden", p !== tab);
  renderInspector();
}

function changeLine(c) {
  const cls = /^\s*\+/.test(c) ? "add" : /^\s*[-−]/.test(c) ? "del" : /^\s*~/.test(c) ? "mod" : "";
  return h("li", { class: cls }, c);
}
const KIND = { unreal_edit: ["Edit", ""], unreal_save: ["Save + Perforce checkout", "save"], unreal_discard: ["Discard unsaved changes", "discard"] };

function approvalCard(c, showOwner) {
  const a = c.args || {};
  const note = h("textarea", { placeholder: "Note for Claude (optional)", "aria-label": "Note for Claude" });
  const [kind, kcls] = KIND[c.tool] || [c.tool, ""];
  const owner = c.taskId ? S.tasks.get(c.taskId)?.title : S.sessions.get(c.session)?.title;
  const deny = h("button", { class: "btn bad" }, "Deny");
  const ok = h("button", { class: "btn good" }, c.tool === "unreal_save" ? "Approve save" : "Approve");
  const decide = async (approve) => { deny.disabled = ok.disabled = true; await window.sa.decide(c.id, approve, note.value.trim()); };
  deny.onclick = () => decide(false);
  ok.onclick = () => decide(true);
  return h("div", { class: "card ask" },
    h("div", { class: "card-top" },
      h("div", { class: "kind " + kcls }, "● ", kind),
      h("h4", {}, a.title || (c.tool === "unreal_save" ? "Save these assets" : "Discard changes")),
      a.why || a.note ? h("p", { class: "why" }, a.why || a.note) : null,
      (a.asset_paths || []).length ? h("div", { class: "chips" }, a.asset_paths.map((p) => h("span", { class: "chip", title: p }, p.split("/").pop()))) : null,
      (a.changes || []).length ? h("ul", { class: "changes" }, a.changes.map(changeLine)) : null,
      a.code ? h("details", { class: "code-d" }, h("summary", {}, "Exact code Claude will run"), h("pre", { class: "code" }, a.code)) : null,
      showOwner && owner ? h("div", { class: "card-for" }, "From: " + owner) : null),
    h("div", { class: "card-bottom" }, note, h("div", { class: "actions" }, deny, ok)));
}

function renderReview() {
  const box = $("tab-review");
  const mine = cardsFor(S.selected);
  const others = S.selected ? [...S.pending.values()].filter((c) => !mine.includes(c)) : [];
  const kids = [];
  if (mine.length) kids.push(...mine.map((c) => approvalCard(c, !S.selected)));
  else kids.push(h("div", { class: "empty" }, h("span", { class: "big" }, "✓"), "Nothing to review.", h("br"), "Claude asks here before it changes any Unreal asset."));
  if (others.length) {
    kids.push(h("div", { class: "sec-head" }, "Waiting in other tasks"));
    for (const c of others) {
      const owner = c.taskId ? S.tasks.get(c.taskId) : null;
      kids.push(h("button", { class: "h-item", style: "text-align:left", onclick: () => select(c.taskId ? { kind: "task", id: c.taskId } : { kind: "session", id: c.session }) },
        h("div", { class: "h-top" }, h("span", { class: "st running" }, "review"),
          h("span", { class: "title" }, c.args?.title || c.tool), h("span", { class: "time" }, owner ? owner.title.slice(0, 24) : "session"))));
    }
  }
  box.replaceChildren(...kids);
  $("review-count").textContent = mine.length;
  $("review-count").classList.toggle("hidden", !mine.length);
}

function renderPlan() {
  const t = selTask(), s = selSession();
  const todos = (t && t.todos) || (s && s.todos) || (t && taskSessions(t).map((x) => x.todos).filter(Boolean).at(-1)) || [];
  const box = $("tab-plan");
  if (!todos.length) return box.replaceChildren(h("div", { class: "empty" }, h("span", { class: "big" }, "☰"), "No plan yet.", h("br"), "Claude's checklist shows up here once it makes one."));
  box.replaceChildren(h("ul", { class: "plan" }, todos.map((td) => h("li", { class: td.status || "" },
    h("span", { class: "box" }, td.status === "completed" ? "✓" : ""),
    h("span", {}, td.status === "in_progress" && td.activeForm ? td.activeForm : td.content || td.subject || "")))));
}

function diffNode(lines) {
  const box = h("div", { class: "diff" });
  let gap = false;
  lines.forEach((d, i) => {
    const near = lines.slice(Math.max(0, i - 2), i + 3).some((x) => x.t !== " ");
    if (d.t === " " && !near) { if (!gap) box.append(h("div", { class: "gap" }, "  ⋯")); gap = true; return; }
    gap = false;
    box.append(h("div", { class: d.t === "+" ? "add" : d.t === "-" ? "del" : "" }, `${d.t} ${d.s}`));
  });
  return box;
}
function historyFor(sel) {
  if (!sel) return S.history;
  if (sel.kind === "task") {
    const t = S.tasks.get(sel.id);
    const ids = new Set((t && t.sessionIds) || []);
    return S.history.filter((e) => e.taskId === sel.id || (e.session && ids.has(e.session)));
  }
  return S.history.filter((e) => e.session === sel.id);
}
function historyNode(e) {
  const status = e.status || "done";
  return h("div", { class: "h-item" },
    h("div", { class: "h-top" },
      h("span", { class: "st " + status.replace(/\s+/g, "-") }, status),
      h("span", { class: "title", title: e.title || "" }, e.title || e.kind),
      e.layout ? h("span", { class: "layout-badge " + (e.layout.problems ? "bad" : "ok"), title: e.layout.text || "" },
        e.layout.problems ? `layout ${e.layout.problems}` : "layout ok") : null,
      h("span", { class: "time" }, fmtTime(e.time))),
    h("details", {},
      h("summary", {}, "Details"),
      h("div", { class: "h-body" },
        e.why ? h("p", { class: "why" }, e.why) : null,
        (e.assets || []).length ? h("div", { class: "chips" }, e.assets.map((p) => h("span", { class: "chip", title: p }, p.split("/").pop()))) : null,
        (e.changes || []).length ? h("ul", { class: "changes" }, e.changes.map(changeLine)) : null,
        e.diffs ? Object.entries(e.diffs).filter(([, l]) => l.some((d) => d.t !== " ")).map(([asset, lines]) =>
          [h("h5", {}, "Logic before → after · " + asset.split("/").pop()), diffNode(lines)]) : null,
        e.layout ? layoutNode(e.layout) : null,
        e.marked && e.marked.count ? h("p", { class: "why mark-line" }, `Marked ${e.marked.count} new node(s) with an orange "Claude: ${e.title}" box`) : null,
        e.changeNote ? h("p", { class: "why" }, "In change note: " + e.changeNote) : null,
        e.note ? h("p", { class: "why" }, "Note: " + e.note) : null,
        (e.log || []).length ? h("details", {}, h("summary", {}, "Unreal log while it ran"), h("pre", { class: "code" }, e.log.join("\n"))) : null,
        e.code ? h("details", {}, h("summary", {}, "Code that ran"), h("pre", { class: "code" }, e.code)) : null,
        e.output ? h("details", {}, h("summary", {}, "Output"), h("pre", { class: "code" }, e.output)) : null,
        e.kind === "edit" && status === "applied" ? h("div", { class: "h-actions" },
          h("button", { class: "btn bad small", onclick: async () => {
            if (!confirm("Throw away ALL unsaved changes in these assets (not just this edit)? They reload from disk.")) return;
            const r = await window.sa.discard(e.assets || []);
            if (!r.ok) showModal("Couldn't discard", r.error);
          } }, "Discard unsaved changes")) : null)));
}
function layoutNode(L) {
  const box = h("div", { class: "layout-box" },
    h("h5", {}, L.problems ? `Layout · ${L.problems} problem${L.problems > 1 ? "s" : ""}` : "Layout · OK"),
    L.problems ? h("pre", { class: "code layout-text" }, (L.text || "").split("\n").filter((l) => /^\s+\d+\./.test(l)).join("\n")) : null);
  for (const f of L.images || []) {
    const img = h("img", { class: "layout-img", alt: "Graph layout", title: "Click to enlarge" });
    window.sa.readImage(f).then((src) => { if (src) img.src = src; else img.remove(); });
    img.onclick = () => { const d = $("img-dialog"); $("img-big").src = img.src; d.showModal(); };
    box.append(img);
  }
  return box;
}
function renderChangesCount() {
  const n = historyFor(S.selected).filter((e) => e.kind === "edit" && e.status === "applied").length;
  $("changes-count").textContent = n;
  $("changes-count").classList.toggle("hidden", !n);
}
function renderChanges() {
  const items = historyFor(S.selected).slice().reverse();
  const box = $("tab-changes");
  const applied = items.filter((e) => e.kind === "edit" && e.status === "applied");
  if (!items.length) return box.replaceChildren(h("div", { class: "empty" }, h("span", { class: "big" }, "◇"), "No changes yet.", h("br"), "Approved edits show here with a before/after of the Blueprint logic."));
  const copy = h("button", { class: "btn small" }, "Copy changelist text");
  copy.onclick = async () => {
    const text = applied.slice().reverse().map((e) => `- ${e.title}\n` + (e.changes || []).map((c) => `    ${c}`).join("\n")).join("\n");
    await navigator.clipboard.writeText(text || "(no applied edits)");
    copy.textContent = "Copied ✓";
    setTimeout(() => (copy.textContent = "Copy changelist text"), 1400);
  };
  // assets that still have orange "Claude:" boxes from this task's edits
  const markedAssets = [...new Set(items.filter((e) => e.kind === "edit" && e.marked && e.marked.count).flatMap((e) => Object.keys(e.marked.assets || {})))];
  const clear = markedAssets.length ? h("button", { class: "btn small", title: "Remove the orange \"Claude: ...\" comment boxes from " + markedAssets.map((a) => a.split("/").pop()).join(", ") + ". The nodes stay." }, "Clear Claude marks") : null;
  if (clear) clear.onclick = async () => {
    if (!confirm(`Remove the orange "Claude: ..." boxes from ${markedAssets.map((a) => a.split("/").pop()).join(", ")}?\n\nThe nodes stay. Save the Blueprints afterwards (in Unreal, or ask Claude) to keep this.`)) return;
    const r = await window.sa.clearMarks(markedAssets);
    if (r.ok) toast(`Removed ${r.removed} orange Claude box(es). Save the Blueprints to keep this.`);
    else showModal("Couldn't clear the marks", r.error);
  };
  box.replaceChildren(h("div", { class: "panel-actions" }, copy, clear), ...items.map(historyNode));
}


// ============================================================ markdown (safe: builds DOM nodes, never innerHTML)
function mdInline(text) {
  const frag = document.createDocumentFragment();
  const re = /(`[^`]+`)|(\*\*[^*]+\*\*)|(__[^_]+__)|(\*[^*\s][^*]*\*)|(\[[^\]]+\]\([^)\s]+\))/g;
  let last = 0, m;
  while ((m = re.exec(text))) {
    if (m.index > last) frag.append(text.slice(last, m.index));
    const t = m[0];
    if (m[1]) frag.append(h("code", { class: "md-code" }, t.slice(1, -1)));
    else if (m[2] || m[3]) frag.append(h("strong", {}, mdInline(t.slice(2, -2))));
    else if (m[4]) frag.append(h("em", {}, mdInline(t.slice(1, -1))));
    else if (m[5]) {
      const [, label, url] = t.match(/^\[([^\]]+)\]\(([^)\s]+)\)$/);
      frag.append(/^https?:\/\//i.test(url)
        ? h("a", { href: "#", class: "md-link", title: url, onclick: (e) => { e.preventDefault(); window.sa.openExternal(url); } }, label)
        : h("span", { class: "md-link" }, label));
    }
    last = m.index + t.length;
  }
  if (last < text.length) frag.append(text.slice(last));
  return frag;
}
function md(text) {
  const root = h("div", { class: "md" });
  const lines = String(text || "").replace(/\r/g, "").split("\n");
  let i = 0, list = null, para = [];
  const flushPara = () => { if (para.length) { root.append(h("p", {}, mdInline(para.join(" ")))); para = []; } };
  const endList = () => { list = null; };
  while (i < lines.length) {
    const line = lines[i];
    if (/^\s*```/.test(line)) {
      flushPara(); endList();
      const body = [];
      i++;
      while (i < lines.length && !/^\s*```/.test(lines[i])) body.push(lines[i++]);
      root.append(h("pre", { class: "md-pre" }, body.join("\n")));
      i++; continue;
    }
    if (/^\s*\|.*\|\s*$/.test(line)) {
      flushPara(); endList();
      const rows = [];
      while (i < lines.length && /^\s*\|.*\|\s*$/.test(lines[i])) rows.push(lines[i++]);
      const cells = (r) => r.trim().replace(/^\||\|$/g, "").split("|").map((c) => c.trim());
      const body = rows.filter((r) => !/^\s*\|?\s*:?-{2,}/.test(r));
      const table = h("table", { class: "md-table" });
      body.forEach((r, n) => table.append(h("tr", {}, cells(r).map((c) => h(n === 0 ? "th" : "td", {}, mdInline(c))))));
      root.append(table); continue;
    }
    let m;
    if ((m = line.match(/^(#{1,4})\s+(.*)$/))) { flushPara(); endList(); root.append(h("div", { class: "md-h md-h" + m[1].length }, mdInline(m[2]))); i++; continue; }
    if ((m = line.match(/^(\s*)([-*+]|\d+[.)])\s+(.*)$/))) {
      flushPara();
      const ordered = /\d/.test(m[2]);
      const depth = Math.min(3, Math.floor(m[1].length / 2));
      if (!list || list.ordered !== ordered || list.depth !== depth) {
        list = { el: h(ordered ? "ol" : "ul", { class: "md-list", style: `margin-left:${depth * 14}px` }), ordered, depth };
        root.append(list.el);
      }
      list.el.append(h("li", {}, mdInline(m[3])));
      i++; continue;
    }
    if ((m = line.match(/^>\s?(.*)$/))) { flushPara(); endList(); root.append(h("blockquote", {}, mdInline(m[1]))); i++; continue; }
    if (/^\s*(-{3,}|\*{3,})\s*$/.test(line)) { flushPara(); endList(); root.append(h("hr")); i++; continue; }
    if (!line.trim()) { flushPara(); endList(); i++; continue; }
    if (list && /^\s{2,}\S/.test(line)) { list.el.lastChild.append(" ", mdInline(line.trim())); i++; continue; }
    endList(); para.push(line.trim()); i++;
  }
  flushPara();
  return root;
}

const ICON = { prompt: "›", summary: "✦", approved: "✓", denied: "✕", waiting: "◷", note: "!", session: "○" };
function evNode(ev) {
  if (ev.kind === "tool") {
    const ic = ev.state === "done" ? "✓" : ev.state === "failed" ? "✕" : "◌";
    return h("div", { class: `ev tool ${ev.state || ""}` }, h("span", { class: "ic" }, ic),
      h("div", {}, h("div", { class: "label" }, ev.label), ev.detail ? h("div", { class: "detail", title: ev.detail }, ev.detail) : null),
      h("span", { class: "time" }, fmtTime(ev.time)));
  }
  const label = { prompt: "You", summary: "Claude" }[ev.kind];
  return h("div", { class: `ev ${ev.kind}` }, h("span", { class: "ic" }, ICON[ev.kind] || "•"),
    h("div", {}, label ? h("div", { class: "label" }, label) : null, ev.kind === "summary" || ev.kind === "prompt" ? h("div", { class: "body" }, md(ev.text)) : h("div", { class: "body" }, ev.text || "")),
    h("span", { class: "time" }, fmtTime(ev.time)));
}
function renderFeed(box, events) {
  const sc = box.closest(".insp-body, .session-view");
  const near = !sc || sc.scrollHeight - sc.scrollTop - sc.clientHeight < 80;
  box.replaceChildren(...(events.length ? events.slice(-300).map(evNode) : [h("div", { class: "empty" }, "No activity yet.")]));
  if (near && sc) sc.scrollTop = sc.scrollHeight;
}
function renderActivity() {
  const t = selTask(), s = selSession();
  const events = t ? taskSessions(t).flatMap((x) => x.events).sort((a, b) => a.time - b.time) : s ? s.events : [];
  let wrap = $("tab-activity").firstElementChild;
  if (!wrap || !wrap.classList.contains("feed")) { wrap = h("div", { class: "feed" }); $("tab-activity").replaceChildren(wrap); }
  renderFeed(wrap, events);
}

function renderInspector() {
  renderReview();
  renderChangesCount();
  if (S.tab === "plan") renderPlan();
  if (S.tab === "changes") renderChanges();
  if (S.tab === "activity") renderActivity();
}

// ============================================================ selection
function select(sel) {
  S.selected = sel;
  try { localStorage.setItem("selected", JSON.stringify(sel)); } catch {}
  if (cardsFor(sel).length) S.tab = "review";
  setTab(S.tab);
  renderSidebar();
  const t = selTask();
  if (t) showTask(t); else renderMain();
}

// ============================================================ toasts / modals
function toast(text, actionText, action, warn) {
  const el = h("div", { class: "toast" + (warn ? " warn" : "") }, h("span", {}, text),
    actionText ? h("button", { onclick: () => { action(); el.remove(); } }, actionText) : null);
  $("toasts").append(el);
  setTimeout(() => el.remove(), 7000);
}
function showModal(title, text) {
  $("modal-title").textContent = title;
  $("modal-body").textContent = text;
  $("modal").showModal();
}

// ============================================================ updates
// The main process checks GitHub; this shows the result. Installed Windows apps update in place,
// everything else opens the download page.
let UPD = { status: "idle" };
function updateLabel(u) {
  if (u.status === "available") return `update ${u.version} ↑`;
  if (u.status === "downloading") return `downloading ${u.percent || 0}%`;
  if (u.status === "ready") return "restart to update";
  if (u.status === "installing") return "restarting…";
  if (u.status === "checking") return "checking…";
  return u.current ? `v${u.current} · updates` : "updates";
}
function renderUpdate(u) {
  UPD = u || UPD;
  const b = $("update-btn");
  const label = updateLabel(UPD);
  b.textContent = label;
  // always shown: the version, and a click checks for updates; orange when there's one to get
  b.classList.toggle("has-update", ["available", "downloading", "ready", "installing"].includes(UPD.status));
  if (UPD.current) $("app-ver").textContent = "v" + UPD.current;
  if (!$("update-dialog").open) return;
  const can = UPD.canInstall;
  $("update-head").textContent = UPD.status === "installing" ? `Installing ${UPD.version} and restarting. Your tasks come back in a moment.`
    : UPD.status === "ready" ? `Version ${UPD.version} is downloaded. Restart to finish; your tasks come back afterwards.`
    : UPD.status === "downloading" ? `Downloading version ${UPD.version}… ${UPD.percent || 0}%`
    : `Version ${UPD.version} is out. You have ${UPD.current}.`;
  $("update-notes").replaceChildren(md((UPD.notes || "").replace(/## Download[\s\S]*?(?=\n## |$)/, "").trim() || "No release notes."));
  $("update-error").textContent = UPD.error || "";
  $("update-error").classList.toggle("hidden", !UPD.error);
  const go = $("update-go");
  go.disabled = UPD.status === "downloading" || UPD.status === "installing";
  go.textContent = UPD.status === "ready" ? "restart now" : UPD.status === "downloading" ? `downloading ${UPD.percent || 0}%`
    : UPD.status === "installing" ? "restarting…" : can ? "update now" : "open download page";
  $("update-foot").textContent = can ? "Downloads, installs and restarts. Your tasks come back afterwards."
    : "This copy is running from the disk image or a read-only folder, so it can't replace itself. Install the new version over it.";
}
function openUpdate() { $("update-dialog").showModal(); renderUpdate(); }
async function checkNow() {
  if (["available", "downloading", "ready", "installing"].includes(UPD.status)) return openUpdate();
  renderUpdate({ ...UPD, status: "checking" });
  const u = await window.sa.checkUpdate();
  renderUpdate(u);
  if (u.status === "available" || u.status === "ready") openUpdate();
  else if (u.status === "none") toast(`You have the latest version (${u.current}).`);
  else if (u.status === "error") toast("Couldn't check for updates: " + u.error, null, null, true);
}
$("update-btn").onclick = checkNow;
$("update-later").onclick = () => $("update-dialog").close();
$("update-go").onclick = async () => {
  if (UPD.status === "ready") return window.sa.installUpdate();
  if (UPD.canInstall) return renderUpdate(await window.sa.downloadUpdate());
  window.sa.openExternal(UPD.page || UPD.url);
  $("update-dialog").close();
};
$("app-ver").onclick = checkNow;
window.sa.on("update", (u) => {
  const fresh = u.status === "available" && UPD.status !== "available";
  renderUpdate(u);
  if (fresh) toast(`Shifted Assistant ${u.version} is out.`, "see what's new", openUpdate);
  if (u.status === "ready" && !$("update-dialog").open) toast(`Update ${u.version} is ready.`, "restart now", () => window.sa.installUpdate());
});

// ============================================================ status footer
function setUnreal(s) {
  S.unreal = s;
  if (s.project_dir) S.projectDir = s.project_dir;
  $("ue-dot").className = "dot " + (s.connected ? (s.playing ? "play" : "ok") : "off");
  const level = (s.level || "").split("/").pop().split(".")[0];
  $("ue-text").textContent = s.connected ? `${s.project || "Connected"}${level ? " · " + level : ""}${s.playing ? " · Playing" : ""}` : "Not connected · click to open";
  $("ue-status").title = s.connected ? `${s.engine || ""}\n${s.level || ""}` : (s.error || "");
  renderProject();
  if (!S.selected) renderWelcome();
}
function renderProject() {
  $("project-text").textContent = S.projectDir ? "Project: " + S.projectDir.split(/[\\/]/).filter(Boolean).pop() : "Pick a project…";
  $("project-btn").title = S.projectDir || "Pick the .uproject Claude works in";
}

// ============================================================ actions
async function newTask(prompt, title) {
  prompt = (prompt || "").trim();
  if (!prompt) return;
  if (!S.projectDir) {
    const dir = await window.sa.pickProject();
    if (!dir) return;
    S.projectDir = dir; renderProject();
  }
  const name = (title || "").trim() || prompt.split("\n")[0].replace(/\s+/g, " ").slice(0, 60);
  const t = await window.sa.createTask(name, prompt);
  S.tasks.set(t.id, t);
  select({ kind: "task", id: t.id });
  await ensureTerm(t.id);
  await new Promise((r) => requestAnimationFrame(r)); // let the panel lay out before measuring
  startTask(t.id);
}

function openNewDialog() {
  $("new-prompt").value = "";
  $("new-title").value = "";
  $("new-dialog").showModal();
  $("new-prompt").focus();
}

$("new-task").onclick = openNewDialog;
$("new-cancel").onclick = () => $("new-dialog").close();
$("new-form").addEventListener("submit", (e) => {
  e.preventDefault();
  const p = $("new-prompt").value, t = $("new-title").value;
  $("new-dialog").close();
  newTask(p, t);
});
$("new-prompt").addEventListener("keydown", (e) => {
  if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) { e.preventDefault(); $("new-form").requestSubmit(); }
});
$("quick-form").addEventListener("submit", (e) => { e.preventDefault(); newTask($("quick-prompt").value); $("quick-prompt").value = ""; });
$("quick-prompt").addEventListener("keydown", (e) => {
  if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); $("quick-form").requestSubmit(); }
});
$("filter").addEventListener("input", (e) => { S.filter = e.target.value; renderSidebar(); });

$("btn-run").onclick = async () => {
  const t = selTask(); if (!t) return;
  if (t.running) { if (confirm("Stop Claude for this task? You can resume the conversation later.")) await window.sa.stopTask(t.id); }
  else startTask(t.id);
};
$("overlay-btn").onclick = () => { const t = selTask(); if (t) startTask(t.id); };
$("btn-done").onclick = async () => {
  const t = selTask(); if (!t) return;
  const u = await window.sa.updateTask(t.id, { done: !t.done });
  if (u) { S.tasks.set(u.id, u); renderSidebar(); renderMain(); }
};
$("btn-more").onclick = async () => {
  const t = selTask(); if (!t) return;
  if (!confirm(`Delete the task "${t.title}"? This stops its Claude terminal. Changes already made in Unreal stay.`)) return;
  await window.sa.removeTask(t.id);
};
$("task-title").addEventListener("dblclick", () => {
  if (!selTask()) return;
  const el = $("task-title");
  el.contentEditable = "true"; el.focus();
  document.getSelection().selectAllChildren(el);
});
$("task-title").addEventListener("keydown", async (e) => {
  const el = $("task-title");
  if (e.key === "Escape") { el.contentEditable = "false"; renderMain(); return; }
  if (e.key !== "Enter") return;
  e.preventDefault();
  el.contentEditable = "false";
  const t = selTask(); const name = el.textContent.trim();
  if (t && name) { const u = await window.sa.updateTask(t.id, { title: name }); if (u) { S.tasks.set(u.id, u); renderSidebar(); } }
});
$("task-title").addEventListener("blur", () => { if ($("task-title").contentEditable === "true") { $("task-title").contentEditable = "false"; renderMain(); } });

for (const b of document.querySelectorAll(".tab")) b.onclick = () => setTab(b.dataset.tab);

async function openUnreal() {
  const r = await window.sa.openUnreal();
  if (!r.ok) return showModal("Couldn't open Unreal", r.error);
  $("ue-text").textContent = "Starting… (first launch compiles shaders)";
}
async function setupClaude() {
  toast("Setting up Claude Code…");
  const r = await window.sa.installPlugin();
  showModal(r.ok ? "Claude Code is set up" : "Setup needs a hand",
    (r.ok ? "New tasks pick it up automatically. Terminals you already had open need /reload-plugins.\n\n" : "") + r.log);
}
async function pickProject() { const d = await window.sa.pickProject(); if (d) { S.projectDir = d; renderProject(); renderWelcome(); } }
$("ue-status").onclick = () => { if (!S.unreal.connected) openUnreal(); };
$("project-btn").onclick = pickProject;
$("setup").onclick = setupClaude;
for (const b of document.querySelectorAll("[data-act]")) {
  b.onclick = () => ({ setup: setupClaude, project: pickProject, unreal: openUnreal })[b.dataset.act]();
}

window.addEventListener("keydown", (e) => {
  const mod = S.platform === "darwin" ? e.metaKey : e.ctrlKey;
  if (!mod) return;
  if (e.key.toLowerCase() === "n") { e.preventDefault(); openNewDialog(); }
  if (e.shiftKey && e.key.toLowerCase() === "s") { e.preventDefault(); snip(); }
  if (/^[1-9]$/.test(e.key)) {
    const list = [...S.tasks.values()].filter((t) => !t.done).sort((a, b) => b.created - a.created);
    const t = list[Number(e.key) - 1];
    if (t) { e.preventDefault(); select({ kind: "task", id: t.id }); }
  }
});
new ResizeObserver(() => fitVisible()).observe($("terms"));

// ============================================================ events from main
window.sa.on("unreal-status", setUnreal);
window.sa.on("term-data", ({ id, data, end }) => {
  const x = S.terms.get(id);
  if (!x) return;
  if (!x.ready) x.queue.push({ data, end }); else writeChunk(x, data, end);
});
window.sa.on("task-update", (t) => {
  const prev = S.tasks.get(t.id);
  S.tasks.set(t.id, t);
  renderSidebar();
  if (S.selected && S.selected.kind === "task" && S.selected.id === t.id) {
    renderMain();
    if (S.tab === "plan") renderPlan();
    if (prev && !prev.running && t.running) requestAnimationFrame(fitVisible);
  }
});
window.sa.on("task-removed", (id) => {
  S.tasks.delete(id);
  const x = S.terms.get(id);
  if (x) { x.term.dispose(); x.el.remove(); S.terms.delete(id); }
  termLoads.delete(id);
  if (S.selected && S.selected.id === id) S.selected = null;
  renderSidebar(); renderMain(); renderInspector();
});
window.sa.on("activity", ({ session, event }) => {
  const cur = S.sessions.get(session.id) || { events: [] };
  Object.assign(cur, session, { events: cur.events });
  cur.events.push(event);
  S.sessions.set(session.id, cur);
  if (!session.taskId) renderSidebar();
  const sel = S.selected;
  const relevant = sel && ((sel.kind === "task" && session.taskId === sel.id) || (sel.kind === "session" && sel.id === session.id));
  if (relevant) {
    if (S.tab === "activity") renderActivity();
    if (S.tab === "plan") renderPlan();
    if (sel.kind === "session") renderMain();
  }
  if (!S.selected) renderWelcome();
});
window.sa.on("activity-update", ({ session, event }) => {
  const s = S.sessions.get(session);
  if (!s) return;
  const i = s.events.findIndex((e) => e.kind === "tool" && e.id === event.id);
  if (i >= 0) s.events[i] = event;
  if (S.tab === "activity" && S.selected) renderActivity();
});
window.sa.on("approval", (card) => {
  S.pending.set(card.id, card);
  const mineNow = !S.selected || cardsFor(S.selected).some((c) => c.id === card.id);
  if (mineNow) setTab("review"); else renderInspector();
  renderSidebar();
  if (!mineNow) {
    const owner = card.taskId ? S.tasks.get(card.taskId)?.title : "A terminal session";
    toast(`${owner || "Claude"} needs approval`, "Review", () => select(card.taskId ? { kind: "task", id: card.taskId } : { kind: "session", id: card.session }), true);
  }
});
window.sa.on("approval-done", ({ id }) => { S.pending.delete(id); renderInspector(); renderSidebar(); });
window.sa.on("history", (entry) => {
  const i = S.history.findIndex((x) => x.id === entry.id);
  if (i >= 0) S.history[i] = entry; else S.history.push(entry);
  renderInspector();
});
setInterval(renderSidebar, 30000); // refresh the "5m" labels

// ============================================================ font toggle (pixel <-> clean)
function applyFont(pixel) {
  document.body.classList.toggle("clean-font", !pixel);
  $("font-toggle").textContent = pixel ? "font: pixel" : "font: clean";
  $("font-toggle").title = pixel ? "Switch to a regular, non-pixel font" : "Switch to the pixel font";
  localStorage.setItem("pixelFont", pixel ? "1" : "0");
  requestAnimationFrame(fitVisible);
}
$("font-toggle").onclick = () => applyFont(document.body.classList.contains("clean-font"));
applyFont(localStorage.getItem("pixelFont") !== "0");

// ============================================================ screenshots / files for Claude
// Claude Code turns a pasted image path into an attachment ([Image #1]); other files become @-paths it can read.
function givePaths(paths) {
  const t = selTask();
  if (!t || !paths.length) return;
  if (!t.running) return toast("Start or resume Claude first, then add the image.", null, null, true);
  const q = (p) => (/[\s"'()&]/.test(p) ? `"${p}"` : p);
  window.sa.termInput(t.id, "\x1b[200~" + paths.map(q).join(" ") + " \x1b[201~");
  S.terms.get(t.id)?.term.focus();
}
async function blobToShot(blob) {
  const buf = new Uint8Array(await blob.arrayBuffer());
  let bin = "";
  for (let i = 0; i < buf.length; i += 0x8000) bin += String.fromCharCode.apply(null, buf.subarray(i, i + 0x8000));
  return window.sa.saveImage(btoa(bin), (blob.type.split("/")[1] || "png").replace("jpeg", "jpg"));
}
async function snip() {
  const t = selTask();
  if (!t) return;
  const file = await window.sa.snip();
  if (file) givePaths([file]);
}
$("btn-snip").onclick = snip;
// paste: images go to Claude as attachments (text paste is left to the terminal)
$("terms").addEventListener("paste", async (e) => {
  const items = [...(e.clipboardData?.items || [])].filter((i) => i.kind === "file" && i.type.startsWith("image/"));
  if (!items.length) return;
  e.preventDefault(); e.stopPropagation();
  const files = [];
  for (const it of items) { const f = it.getAsFile(); if (f) files.push(await blobToShot(f)); }
  givePaths(files);
}, true);
// drag & drop: any file or image from Finder / Explorer / a browser
let dragDepth = 0;
$("terms").addEventListener("dragenter", (e) => { if (selTask() && e.dataTransfer?.types?.includes("Files")) { dragDepth++; $("drop-hint").classList.remove("hidden"); } });
$("terms").addEventListener("dragleave", () => { if (--dragDepth <= 0) { dragDepth = 0; $("drop-hint").classList.add("hidden"); } });
$("terms").addEventListener("dragover", (e) => { if (e.dataTransfer?.types?.includes("Files")) e.preventDefault(); });
$("terms").addEventListener("drop", async (e) => {
  e.preventDefault();
  dragDepth = 0; $("drop-hint").classList.add("hidden");
  const out = [];
  for (const f of [...(e.dataTransfer?.files || [])]) {
    const p = window.sa.pathForFile(f);
    if (p) out.push(p); else if (f.type.startsWith("image/")) out.push(await blobToShot(f));
  }
  givePaths(out);
});

// ============================================================ restore earlier conversations
async function adoptSession(sessionId, title) {
  const t = await window.sa.importSession(sessionId, title);
  if (!t) return;
  S.tasks.set(t.id, t);
  $("restore-dialog").close();
  select({ kind: "task", id: t.id });
  await ensureTerm(t.id);
  await new Promise((r) => requestAnimationFrame(r));
  if (!S.tasks.get(t.id)?.running) startTask(t.id);
}
async function openRestore() {
  const box = $("restore-list");
  box.replaceChildren(h("div", { class: "empty small" }, "Looking…"));
  $("restore-dialog").showModal();
  if (!S.projectDir) return box.replaceChildren(h("div", { class: "empty small" }, "Pick your project first."));
  const list = await window.sa.pastSessions();
  if (!list.length) return box.replaceChildren(h("div", { class: "empty small" }, "No earlier conversations in this project."));
  box.replaceChildren(...list.map((x) => {
    const linked = [...S.tasks.values()].find((t) => (t.sessionIds || []).includes(x.id));
    return h("button", { class: "restore-item", onclick: () => linked ? ($("restore-dialog").close(), select({ kind: "task", id: linked.id })) : adoptSession(x.id, x.title) },
      h("span", { class: "ri-title" }, plain(x.title)),
      h("span", { class: "ri-meta" }, (linked ? "open task · " : "") + ago(x.updated) + " · " + x.sizeKb + " KB"));
  }));
}
$("restore-btn").onclick = openRestore;
$("sv-adopt").onclick = () => { const s = selSession(); if (s) adoptSession(s.id, plain(s.title) || "Terminal session"); };

// ============================================================ restore after restart
function setRestore(on, packaged) {
  S.autoRestore = on;
  $("restore-toggle").textContent = "restore: " + (on ? "on" : "off");
  $("restore-toggle").classList.toggle("dim", !on);
  if (packaged === false) $("restore-toggle").title += "\n(Open-at-login only works in the installed app.)";
}
$("restore-toggle").onclick = async () => setRestore(await window.sa.setAutoRestore(!S.autoRestore));
window.sa.on("restored", ({ tasks, unreal }) => {
  const bits = [];
  if (tasks) bits.push(`resumed ${tasks} task${tasks > 1 ? "s" : ""}`);
  if (unreal) bits.push("reopening Unreal");
  toast("Restored: " + bits.join(" · "));
});

// ============================================================ initial load
(async () => {
  const st = await window.sa.state();
  S.platform = st.platform;
  document.body.classList.add("platform-" + st.platform);
  $("kbd-new").textContent = st.platform === "darwin" ? "⌘N" : "Ctrl+N";
  if (st.platform !== "darwin") {
    $("sb-keys").textContent = "Ctrl+N new · Ctrl+1-9 switch";
    $("dlg-keys").textContent = "Ctrl+Enter start · Esc cancel";
    $("quick-keys").textContent = "Enter start · Shift+Enter newline";
    $("btn-snip").title = $("btn-snip").title.replace("⌘⇧S / ", "");
  }
  S.projectDir = st.projectDir;
  for (const t of st.tasks) S.tasks.set(t.id, t);
  for (const s of st.sessions) S.sessions.set(s.id, s);
  for (const c of st.pending) S.pending.set(c.id, c);
  S.history = st.history;
  setUnreal(st.unreal);
  if (!st.unreal.connected) $("ue-status").title += "\n\nUnreal already open? In its Cmd console run:\n" + st.listenerCmd;
  // put the window back the way it was: same task (or session) and inspector tab
  const savedTab = localStorage.getItem("tab");
  if (savedTab && document.querySelector(`.tab[data-tab="${savedTab}"]`)) S.tab = savedTab;
  let saved = null;
  try { saved = JSON.parse(localStorage.getItem("selected") || "null"); } catch {}
  const valid = saved && (saved.kind === "task" ? S.tasks.has(saved.id) : S.sessions.has(saved.id));
  const first = [...S.tasks.values()].filter((t) => !t.done).sort((a, b) => b.created - a.created)[0];
  if (valid) select(saved);
  else if (first) select({ kind: "task", id: first.id }); else { renderSidebar(); renderMain(); renderInspector(); }
  setRestore(st.autoRestore, st.packaged);
  if (st.update) renderUpdate(st.update);
  // Resume tasks that were running before the restart. Show one of them and measure its terminal first,
  // so Claude draws at the real width (a guessed width garbles the wrapped text).
  let size = {};
  if (st.resumable.length) {
    const sel = selTask();
    const id = sel && st.resumable.includes(sel.id) ? sel.id : st.resumable[0];
    if (!sel || sel.id !== id) select({ kind: "task", id });
    const x = await ensureTerm(id);
    renderMain();
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    try { x.fit.fit(); } catch {}
    if (x.term.cols > 20) size = { cols: x.term.cols, rows: x.term.rows };
  }
  window.sa.restoreNow(size.cols, size.rows);
})();

// ============================================================ resizable panels
// Drag the line between the panels to resize them; double-click it to go back to the default.
// Sizes are remembered. The terminal refits by itself (ResizeObserver on #terms).
(() => {
  const root = document.documentElement;
  const MIN_MAIN = 360;
  const panels = [
    { key: "side-w", el: document.querySelector(".sidebar"), edge: "right", min: 180, max: 560 },
    { key: "insp-w", el: document.querySelector(".inspector"), edge: "left", min: 260, max: 1200 },
  ];
  const clampAll = () => {
    for (const p of panels) {
      const saved = Number(localStorage.getItem("panel-" + p.key));
      if (!saved) { root.style.removeProperty("--" + p.key); continue; }
      const other = panels.find((o) => o !== p);
      const room = innerWidth - MIN_MAIN - other.el.getBoundingClientRect().width;
      root.style.setProperty("--" + p.key, Math.round(Math.max(p.min, Math.min(saved, p.max, room))) + "px");
    }
  };
  for (const p of panels) {
    const grip = h("div", { class: "panel-grip " + p.edge, title: "Drag to resize · double-click to reset", role: "separator", "aria-orientation": "vertical" });
    p.el.append(grip);
    grip.addEventListener("pointerdown", (e) => {
      e.preventDefault();
      grip.setPointerCapture(e.pointerId);
      document.body.classList.add("resizing");
      const startX = e.clientX, startW = p.el.getBoundingClientRect().width;
      const move = (ev) => {
        const dx = ev.clientX - startX;
        const other = panels.find((o) => o !== p);
        const room = innerWidth - MIN_MAIN - other.el.getBoundingClientRect().width;
        const w = Math.max(p.min, Math.min(startW + (p.edge === "right" ? dx : -dx), p.max, room));
        root.style.setProperty("--" + p.key, Math.round(w) + "px");
      };
      const up = () => {
        grip.removeEventListener("pointermove", move);
        document.body.classList.remove("resizing");
        localStorage.setItem("panel-" + p.key, Math.round(p.el.getBoundingClientRect().width));
      };
      grip.addEventListener("pointermove", move);
      grip.addEventListener("pointerup", up, { once: true });
      grip.addEventListener("lostpointercapture", up, { once: true });
    });
    grip.addEventListener("dblclick", () => { localStorage.removeItem("panel-" + p.key); clampAll(); });
  }
  clampAll();
  addEventListener("resize", clampAll);
})();
window.sa.on("toast", (t) => toast(t.text, null, null, !!t.warn));
