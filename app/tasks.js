// Tasks: each task owns one real Claude Code terminal (node-pty), started with a known
// --session-id so hook events from that terminal can be matched back to the task.
const fs = require("fs");
const os = require("os");
const path = require("path");
const crypto = require("crypto");

let pty = null;
try { pty = require("node-pty"); } catch (e) { console.error("node-pty failed to load:", e); }

const MAX_BUFFER = 400000; // chars of terminal output kept per task, replayed when the UI reloads

// Restore after a restart or full shutdown:
//  - t.resume is set while Claude runs and cleared only when the user stops it or Claude exits by itself,
//    so a crash, power loss or OS shutdown leaves it set and the task resumes on next launch.
//  - terminal output is written to <data>/terms/<id>.log so the history is there after a reboot.
class Tasks {
  constructor({ file, send, findClaude, getCwd }) {
    this.file = file;
    this.termDir = path.join(path.dirname(file), "terms");
    this.quitting = false;
    this.flushTimers = new Map();
    this.send = send;
    this.findClaude = findClaude;
    this.getCwd = getCwd;
    this.list = [];
    this.terms = new Map(); // task id -> { proc, buffer }
    try { this.list = JSON.parse(fs.readFileSync(file, "utf8")); } catch { this.list = []; }
    this.lastExit = {};
    for (const t of this.list) {
      t.running = false; t.activity = t.activity === "done" ? "done" : "idle"; t.attention = 0;
      try {
        const data = fs.readFileSync(path.join(this.termDir, t.id + ".log"), "utf8");
        this.lastExit[t.id] = { buffer: data, total: data.length };
      } catch {}
    }
  }

  // tasks that were running when the app (or the computer) went down
  resumable() { return this.list.filter((t) => t.resume && t.started && !t.done); }
  resumeAll(cols, rows) {
    const out = [];
    for (const t of this.resumable())
      out.push({ id: t.id, ...this.start(t.id, { cols: cols || t.cols || 120, rows: rows || t.rows || 34, restored: true }) });
    return out;
  }

  flushLater(id) {
    if (this.flushTimers.has(id)) return;
    this.flushTimers.set(id, setTimeout(() => { this.flushTimers.delete(id); this.flush(id); }, 2000));
  }
  flush(id) {
    const term = this.terms.get(id) || this.lastExit[id];
    if (!term) return;
    try {
      fs.mkdirSync(this.termDir, { recursive: true });
      fs.writeFileSync(path.join(this.termDir, id + ".log"), term.buffer);
    } catch {}
  }
  flushAll() { for (const id of [...this.terms.keys()]) this.flush(id); }

  // Saving is bookkeeping: if Windows has the file locked (antivirus, OneDrive, a second copy of the app),
  // log it and carry on, so an approval or a terminal never fails because of it.
  save() {
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      const keep = this.list.map(({ running, ...t }) => t);
      fs.writeFileSync(this.file, JSON.stringify(keep, null, 1));
    } catch (e) { console.error("couldn't save tasks:", e); }
  }

  get(id) { return this.list.find((t) => t.id === id); }
  bySession(sessionId) { return sessionId && this.list.find((t) => (t.sessionIds || []).includes(sessionId)); }

  public(t) {
    const term = this.terms.get(t.id);
    return { ...t, running: !!term, attention: t.attention || 0 };
  }
  all() { return this.list.map((t) => this.public(t)); }
  emit(t) {
    this.save();
    try { this.send("task-update", this.public(t)); } catch (e) { console.error("couldn't send task update:", e); }
  }

  create({ title, prompt }) {
    const t = {
      id: crypto.randomUUID(), title: (title || prompt || "New task").trim().slice(0, 120), prompt: (prompt || "").trim(),
      created: Date.now(), updated: Date.now(), sessionIds: [], sessionId: crypto.randomUUID(),
      started: false, activity: "idle", lastAction: "", done: false,
    };
    this.list.unshift(t);
    this.emit(t); // the UI starts it once it knows the terminal size
    return this.public(t);
  }

  // Bring back an earlier Claude Code conversation as a task (it starts with --resume)
  importSession({ sessionId, title }) {
    const have = this.bySession(sessionId);
    if (have) return this.public(have);
    const t = {
      id: crypto.randomUUID(), title: (title || "Restored session").trim().slice(0, 120), prompt: "",
      created: Date.now(), updated: Date.now(), sessionIds: [sessionId], sessionId, lastSessionId: sessionId,
      started: true, activity: "idle", lastAction: "Restored conversation", done: false,
    };
    this.list.unshift(t);
    this.emit(t);
    return this.public(t);
  }

  update(id, patch) {
    const t = this.get(id);
    if (!t) return null;
    for (const k of ["title", "done"]) if (k in patch) t[k] = patch[k];
    if (patch.done) t.activity = "done";
    else if ("done" in patch && t.activity === "done") t.activity = "idle";
    t.updated = Date.now();
    this.emit(t);
    return this.public(t);
  }

  remove(id) {
    this.stop(id);
    this.list = this.list.filter((t) => t.id !== id);
    delete this.lastExit[id];
    try { fs.unlinkSync(path.join(this.termDir, id + ".log")); } catch {}
    this.save();
    this.send("task-removed", id);
  }

  // ------------------------------------------------------------ terminals
  start(id, { cols = 120, rows = 34, restored = false } = {}) {
    const t = this.get(id);
    if (!t) return { ok: false, error: "no such task" };
    if (this.terms.has(id)) return { ok: true };
    if (!pty) return { ok: false, error: "The terminal module (node-pty) didn't load on this computer." };
    const cwd = this.getCwd();
    if (!cwd) return { ok: false, error: "Pick your project first (Open in Unreal), so Claude starts in the right folder." };

    const claude = this.findClaude();
    let args;
    if (!t.started) {
      args = ["--session-id", t.sessionId, "-n", t.title];
      if (t.prompt) args.push(t.prompt);
    } else {
      args = ["--resume", t.lastSessionId || t.sessionId];
    }
    const extra = process.platform === "win32" ? [] :
      [path.join(os.homedir(), ".local", "bin"), "/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin"];
    // Don't leak the environment of whatever launched the app (e.g. another Claude Code session)
    const base = Object.fromEntries(Object.entries(process.env)
      .filter(([k]) => !/^(CLAUDECODE|CLAUDE_CODE_|CLAUDE_PID|CMUX_|ELECTRON_RUN_AS_NODE)/.test(k)));
    const env = { ...base, SHIFTED_TASK_ID: t.id, TERM: "xterm-256color", COLORTERM: "truecolor",
      PATH: [...extra, process.env.PATH || ""].join(path.delimiter) };
    let file = claude, fileArgs = args;
    if (process.platform === "win32" && /\.(cmd|bat)$/i.test(claude)) { file = "cmd.exe"; fileArgs = ["/c", claude, ...args]; }

    let proc;
    try {
      proc = pty.spawn(file, fileArgs, { name: "xterm-256color", cols, rows, cwd, env });
    } catch (e) {
      return { ok: false, error: "Couldn't start Claude Code (" + claude + "): " + e.message };
    }
    // keep the earlier output above the resumed conversation (also after a reboot)
    const prev = this.lastExit[id];
    const note = prev && prev.buffer ? `\r\n\x1b[2m── ${restored ? "restored after restart" : "resumed"} · ${new Date().toLocaleString()} ──\x1b[0m\r\n` : "";
    const term = { proc, buffer: prev ? (prev.buffer + note).slice(-MAX_BUFFER) : "", total: prev ? prev.total + note.length : 0 };
    delete this.lastExit[id];
    this.terms.set(id, term);
    if (note) this.send("term-data", { id, data: note, end: term.total });
    t.started = true;
    t.resume = true;
    t.cols = cols; t.rows = rows;
    t.activity = t.done ? "done" : "idle";
    if (!(t.sessionIds || []).includes(t.sessionId)) (t.sessionIds = t.sessionIds || []).push(t.sessionId);
    this.emit(t);

    proc.onData((data) => {
      term.buffer = (term.buffer + data).slice(-MAX_BUFFER);
      term.total += data.length;
      this.send("term-data", { id, data, end: term.total });
      this.flushLater(id);
    });
    proc.onExit(({ exitCode, signal }) => {
      if (this.terms.get(id) !== term) return;
      this.terms.delete(id);
      const msg = `\r\n\x1b[2m── Claude Code exited${exitCode ? " (code " + exitCode + ")" : ""}. Press Resume to continue this task. ──\x1b[0m\r\n`;
      term.total += msg.length;
      this.lastExit[id] = { buffer: (term.buffer + msg).slice(-MAX_BUFFER), total: term.total };
      this.flush(id);
      this.send("term-data", { id, data: msg, end: term.total });
      const tt = this.get(id);
      if (tt) { tt.activity = tt.done ? "done" : "idle"; this.emit(tt); }
      // Claude quit by itself (/exit): don't bring it back on next launch. Killed by a signal (shutdown,
      // logout) or the app is quitting: keep t.resume. The delay covers the OS closing Claude a moment
      // before it closes this app.
      if (!signal) setTimeout(() => {
        const t2 = this.get(id);
        if (!this.quitting && t2 && !this.terms.has(id)) { t2.resume = false; this.save(); }
      }, 5000);
    });
    return { ok: true };
  }

  // user = the person pressed Stop (don't resume next launch); otherwise the app is quitting (do resume)
  // On Windows, killing the pty only ends Claude itself; whatever it started can keep the terminal host
  // (OpenConsole.exe, inside the app's install folder) alive, which then blocks installing an update.
  // So end the whole process tree.
  static killTree(proc) {
    if (process.platform === "win32" && proc && proc.pid && !process.env.SHIFTED_SMOKE_OLD_KILL) {
      try { require("child_process").execFileSync("taskkill", ["/PID", String(proc.pid), "/T", "/F"], { windowsHide: true, timeout: 5000, stdio: "ignore" }); } catch {}
    }
    try { proc.kill(); } catch {}
  }

  stop(id, { user = true } = {}) {
    const term = this.terms.get(id);
    const t = this.get(id);
    if (t && user) t.resume = false;
    if (!term) { if (t) this.emit(t); return; }
    this.terms.delete(id);
    this.lastExit[id] = { buffer: term.buffer, total: term.total };
    this.flush(id);
    Tasks.killTree(term.proc);
    if (t) this.emit(t);
  }
  stopAll() {
    this.quitting = true;
    for (const id of [...this.terms.keys()]) this.stop(id, { user: false });
    this.save();
  }

  input(id, data) { const term = this.terms.get(id); if (term) term.proc.write(data); }
  resize(id, cols, rows) {
    const term = this.terms.get(id);
    if (term && cols > 10 && rows > 3) { try { term.proc.resize(cols, rows); } catch {} }
    const t = this.get(id);
    if (t && cols > 10 && rows > 3) { t.cols = cols; t.rows = rows; }
  }
  // output so far, and the running offset it ends at (lets the UI skip chunks it already has)
  buffer(id) {
    const term = this.terms.get(id) || this.lastExit[id];
    return term ? { data: term.buffer, end: term.total } : { data: "", end: 0 };
  }

  // ------------------------------------------------------------ hook events
  link(taskId, sessionId) {
    const t = this.get(taskId) || this.bySession(sessionId);
    if (!t) return null;
    if (sessionId && !(t.sessionIds || []).includes(sessionId)) (t.sessionIds = t.sessionIds || []).push(sessionId);
    if (sessionId) t.lastSessionId = sessionId;
    return t;
  }
  activity(t, patch) {
    if (!t) return;
    Object.assign(t, patch, { updated: Date.now() });
    if (t.done && patch.activity && patch.activity !== "done") t.done = false;
    this.emit(t);
  }
}

module.exports = { Tasks };
