// Shifted Assistant: companion app for Claude Code + Unreal Engine.
// - Serves the "unreal" MCP tools and receives Claude Code hooks on 127.0.0.1:47710
// - Talks to the Unreal Editor through editor_listener.py on 127.0.0.1:47700
// - Shows a live activity feed, approval cards for edits, and a change history
const { app, BrowserWindow, ipcMain, dialog, Notification, shell, screen, clipboard, nativeImage } = require("electron");
const http = require("http");
const net = require("net");
const fs = require("fs");
const os = require("os");
const path = require("path");
const crypto = require("crypto");
const { spawn, execFile } = require("child_process");
const { lineDiff } = require("./diff");
const { Tasks } = require("./tasks");
const updaterLib = require("./updater");
const graphimg = require("./graphimg");

const APP_PORT = 47710;
const UNREAL_PORT = 47700;
const DATA_DIR = path.join(os.homedir(), ".shifted-assistant");
const UNREAL_DIR = path.join(DATA_DIR, "unreal");
// Unreal's "py <file>" console command splits at spaces, so on Windows a user folder like "C:\\Users\\Jo Smith"
// would break it. Then the Python goes to the shared Public folder instead, which never has spaces.
const PY_DIR = process.platform === "win32" && /\s/.test(UNREAL_DIR)
  ? path.join(process.env.PUBLIC || "C:\\Users\\Public", "ShiftedAssistant", "unreal") : UNREAL_DIR;
const LISTENER = path.join(PY_DIR, "editor_listener.py");
const BRIDGE_FILE = path.join(DATA_DIR, "bridge.json");
const SETTINGS_FILE = path.join(DATA_DIR, "settings.json");
const HISTORY_FILE = path.join(DATA_DIR, "history.json");
const TASKS_FILE = path.join(DATA_DIR, "tasks.json");
const SESSIONS_FILE = path.join(DATA_DIR, "sessions.json");
const APPROVAL_TIMEOUT_MS = 9 * 60 * 1000; // hook timeout is 600s; deny a bit before that
const PLUGIN = "shifted-assistant";
const TOOL_PREFIX = `mcp__plugin_${PLUGIN}_unreal__`;

let win = null;
let settings = {};
let history = [];
const sessions = new Map(); // session_id -> {id, cwd, title, started, events: [], status}
const pending = new Map(); // approval id -> {card, resolve}
const approvedCalls = []; // {key, expires, session, taskId}
let tasks = null;
function projectDir() {
  return unrealStatus.project_dir || (settings.projectPath && path.dirname(settings.projectPath)) || null;
}

// ---------------------------------------------------------------- storage
function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, "utf8")); } catch { return fallback; }
}
function writeJson(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(data, null, 1));
}
// Errors from the local server go to ~/.shifted-assistant/errors.log with the full stack, so a
// "HTTP 500" in Claude Code can be traced to the exact line.
function logError(where, e) {
  const line = `${new Date().toISOString()} v${app.getVersion()} ${process.platform} ${where}: ${(e && e.stack) || e}\n`;
  console.error(line);
  try { fs.appendFileSync(path.join(os.homedir(), ".shifted-assistant", "errors.log"), line); } catch {}
}
function setupDataDir() {
  // copy the in-editor Python to a stable path without spaces (app bundles can move)
  for (const dir of new Set([UNREAL_DIR, PY_DIR])) {
    try {
      fs.mkdirSync(dir, { recursive: true });
      for (const f of ["editor_listener.py", "sa_tools.py", "summarize.py", "sa_layout.py"])
        fs.copyFileSync(path.join(__dirname, "unreal", f), path.join(dir, f));
    } catch (e) { console.error("copy python to", dir, e.message); }
  }
  let bridge = readJson(BRIDGE_FILE, null);
  if (!bridge || !bridge.token) {
    bridge = { token: crypto.randomBytes(24).toString("hex"), unreal_port: UNREAL_PORT, app_port: APP_PORT };
    writeJson(BRIDGE_FILE, bridge);
    try { fs.chmodSync(BRIDGE_FILE, 0o600); } catch {}
  }
  settings = readJson(SETTINGS_FILE, {});
  history = readJson(HISTORY_FILE, []);
  return bridge;
}
const bridge = { token: "" };

function send(channel, payload) {
  if (win && !win.isDestroyed()) win.webContents.send(channel, payload);
}
function saveHistory() { writeJson(HISTORY_FILE, history.slice(-300)); }

// ---------------------------------------------------------------- unreal bridge
function unrealRun(code, timeoutMs = 300000) {
  return new Promise((resolve, reject) => {
    const sock = net.createConnection({ host: "127.0.0.1", port: UNREAL_PORT });
    let buf = "";
    const timer = setTimeout(() => { sock.destroy(); reject(new Error("Unreal did not answer in time")); }, timeoutMs);
    sock.on("connect", () => sock.write(JSON.stringify({ id: 1, token: bridge.token, code }) + "\n"));
    sock.on("data", (d) => {
      buf += d.toString("utf8");
      const nl = buf.indexOf("\n");
      if (nl >= 0) {
        clearTimeout(timer);
        sock.end();
        try { resolve(JSON.parse(buf.slice(0, nl))); } catch (e) { reject(e); }
      }
    });
    sock.on("error", (e) => {
      clearTimeout(timer);
      reject(new Error("Unreal Editor is not connected. Open the project from Shifted Assistant (Open in Unreal), " +
        "or in an open editor type in the Cmd console:  py " + LISTENER.replace(/\\/g, "/") + "  (" + e.code + ")"));
    });
  });
}

// Call sa_tools.<fn>(**args) inside Unreal and return its result
let lastUeCall = null;
async function ue(fn, args = {}) {
  if (fn !== "status") lastUeCall = { fn, asset: args.asset_path || (args.asset_paths || [])[0] || null, at: new Date().toISOString() };
  const lit = JSON.stringify(JSON.stringify(args));
  const code = `import json, importlib, sa_tools\nimportlib.reload(sa_tools)\nsa_tools.emit(sa_tools.${fn}(**json.loads(${lit})))\n`;
  const res = await unrealRun(code);
  const line = (res.output || "").split("\n").find((l) => l.startsWith("@@SA@@"));
  if (!res.success || !line) throw new Error((res.output || "no output").slice(-4000));
  return JSON.parse(line.slice(6));
}

const LISTENER_VERSION = Number((fs.readFileSync(path.join(__dirname, "unreal", "editor_listener.py"), "utf8").match(/LISTENER_VERSION = (\d+)/) || [])[1] || 1);
// An editor that was opened by an older app still runs the old listener. Swap in the new one
// (the listener replaces itself when it is re-run), without asking anyone to restart Unreal.
async function upgradeListener(from) {
  const f = LISTENER.replace(/\\/g, "/");
  try {
    await unrealRun(`exec(compile(open(r"${f}").read(), r"${f}", "exec"), {"__name__": "__main__", "__file__": r"${f}"})\n`);
    console.log(`[unreal] listener ${from} -> ${LISTENER_VERSION}`);
  } catch (e) {
    logError("upgrade listener", e);
  }
}

// When Unreal disappears, look for the crash report it just wrote and keep the useful part
// in errors.log (with what the app last asked Unreal to do), so nobody has to dig for it.
async function noteCrash(projectDir) {
  try {
    const dir = path.join(projectDir, "Saved", "Crashes");
    const recent = fs.readdirSync(dir).map((n) => path.join(dir, n))
      .filter((d) => fs.statSync(d).isDirectory() && Date.now() - fs.statSync(d).mtimeMs < 5 * 60000)
      .sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs)[0];
    if (!recent) return;
    const ctx = fs.readFileSync(path.join(recent, "CrashContext.runtime-xml"), "utf8");
    const err = ((ctx.match(/<ErrorMessage>([\s\S]*?)<\/ErrorMessage>/) || [])[1] || "").trim();
    const stack = ((ctx.match(/<CallStack>([\s\S]*?)<\/CallStack>/) || [])[1] || "").split("\n").slice(0, 30).join("\n");
    const logf = fs.readdirSync(recent).find((n) => n.endsWith(".log"));
    const tail = logf ? fs.readFileSync(path.join(recent, logf), "utf8").split(/\r?\n/).slice(-40).join("\n") : "";
    logError("Unreal crashed", new Error(`${err}\nreport: ${recent}\nlast request from the app: ${JSON.stringify(lastUeCall)}\n--- callstack\n${stack}\n--- end of Unreal log\n${tail}`));
    send("toast", { text: `Unreal crashed. The crash report is saved in errors.log (${path.basename(recent)}). Send it to whoever looks after Shifted Assistant.` });
  } catch (e) {
    /* no report: Unreal was closed normally */
  }
}

let unrealStatus = { connected: false };
async function pollUnreal() {
  try {
    const s = await ue("status");
    unrealStatus = { connected: true, ...s };
    if ((s.listener || 1) < LISTENER_VERSION) await upgradeListener(s.listener || 1);
  } catch (e) {
    const was = unrealStatus;
    unrealStatus = { connected: false, error: String(e.message || e).slice(0, 300) };
    if (was.connected && was.project_dir) setTimeout(() => noteCrash(was.project_dir), 8000);
  }
  send("unreal-status", unrealStatus);
}

// ---------------------------------------------------------------- perforce
function findP4() {
  const cands = process.platform === "win32"
    ? ["C:\\Program Files\\Perforce\\p4.exe", "C:\\Program Files (x86)\\Perforce\\p4.exe", "p4"]
    : ["/opt/homebrew/bin/p4", "/usr/local/bin/p4", "/usr/bin/p4", "p4"];
  return cands.find((c) => c === "p4" || fs.existsSync(c));
}
function p4(args, cwd) {
  return new Promise((resolve) => {
    execFile(findP4(), args, { cwd, timeout: 30000 }, (err, stdout, stderr) =>
      resolve({ ok: !err, out: (stdout || "").trim(), err: (stderr || (err && err.message) || "").trim() }));
  });
}
async function checkoutFiles(files, cwd) {
  const report = [];
  for (const f of files) {
    const mine = await p4(["opened", f], cwd);
    if (mine.ok && mine.out) { report.push({ file: f, ok: true, why: "already checked out by you" }); continue; }
    const others = await p4(["opened", "-a", f], cwd);
    if (others.ok && others.out) {
      // binary .uasset files can't be merged, so never edit what a teammate has open
      report.push({ file: f, ok: false, why: "checked out by a teammate: " + others.out });
      continue;
    }
    const r = await p4(["edit", f], cwd);
    const okEdit = r.ok && /opened for edit/.test(r.out + r.err);
    report.push({ file: f, ok: okEdit, why: (r.out || r.err).slice(0, 300) });
  }
  return report;
}

// ---------------------------------------------------------------- MCP tools
const READ_ONLY = new Set(["unreal_layout_check", "unreal_api_help", "unreal_status", "unreal_list_assets", "unreal_describe_asset", "unreal_read_blueprint",
  "unreal_level_actors", "unreal_log", "unreal_screenshot", "unreal_play", "unreal_open_level"]);
const GATED = new Set(["unreal_edit", "unreal_save", "unreal_discard"]);

const TOOLS = [
  { name: "unreal_status", description: "Is the Unreal Editor connected? Engine version, project, open level, whether Play-In-Editor is running.", inputSchema: { type: "object", properties: {} } },
  { name: "unreal_list_assets", description: "List assets under a content path (e.g. /Game/Gameplay). Optional class_name (Blueprint, WidgetBlueprint, DataTable, World, PaperFlipbook...) and name_contains filters.",
    inputSchema: { type: "object", properties: { path: { type: "string" }, class_name: { type: "string" }, name_contains: { type: "string" } } } },
  { name: "unreal_describe_asset", description: "Describe an asset: Blueprint parent class, variables (with types), graphs and components; DataTable rows as CSV; other assets' properties.",
    inputSchema: { type: "object", properties: { asset_path: { type: "string" } }, required: ["asset_path"] } },
  { name: "unreal_read_blueprint", description: "Read a Blueprint's logic as pseudo-code (events, functions, branches, variable sets, calls with arguments). Pass graph (e.g. EventGraph, TryPossess) to read one graph.",
    inputSchema: { type: "object", properties: { asset_path: { type: "string" }, graph: { type: "string" } }, required: ["asset_path"] } },
  { name: "unreal_level_actors", description: "List actors in the level open in the editor, with class and location. Optional name_contains.",
    inputSchema: { type: "object", properties: { name_contains: { type: "string" } } } },
  { name: "unreal_open_level", description: "Open a level in the editor, e.g. /Game/Levels/LVL_World01.",
    inputSchema: { type: "object", properties: { level_path: { type: "string" } }, required: ["level_path"] } },
  { name: "unreal_play", description: "Start, simulate or stop Play-In-Editor.",
    inputSchema: { type: "object", properties: { action: { type: "string", enum: ["start", "simulate", "stop"] } }, required: ["action"] } },
  { name: "unreal_screenshot", description: "Capture the active editor/PIE viewport to a PNG; returns the file path (Read it to see the image).",
    inputSchema: { type: "object", properties: { width: { type: "integer" }, height: { type: "integer" } } } },
  { name: "unreal_layout_check", description: "See a Blueprint graph's layout: returns a picture of the graph (problems numbered in red) plus a list of layout problems - overlapping nodes, wires hidden behind nodes, exec flowing right-to-left, nodes far apart, nodes sticking out of comment boxes, unconnected nodes. unreal_edit runs this automatically on the nodes it added or moved. Read-only.",
    inputSchema: { type: "object", properties: { asset_path: { type: "string" }, graph: { type: "string", description: "e.g. EventGraph; omit for every graph" } }, required: ["asset_path"] } },
  { name: "unreal_api_help", description: "Look up the UE Python API before writing edit code: members of an unreal class with their signatures (e.g. name='BlueprintGraphEditor', contains='node'), or one method's full doc (name='BlueprintEditorLibrary.set_node_pos'). Read-only.",
    inputSchema: { type: "object", properties: { name: { type: "string" }, contains: { type: "string" } }, required: ["name"] } },
  { name: "unreal_log", description: "Tail the Unreal Editor log (works even when the editor bridge is not connected). Optional contains filter.",
    inputSchema: { type: "object", properties: { lines: { type: "integer" }, contains: { type: "string" } } } },
  { name: "unreal_edit", description:
      "Change assets in the open Unreal Editor by running Python (import unreal) inside it. A teammate must APPROVE every call in the Shifted Assistant app before it runs, so describe it clearly. " +
      "Changes are applied and Blueprints compiled but NOT saved; use unreal_save after the user is happy. Use unreal.BlueprintEditorLibrary / unreal.BlueprintGraphEditor / unreal.BlueprintGraphPinLibrary for Blueprint graphs. " +
      "Read the Blueprint first. One logical change per call.",
    inputSchema: { type: "object", properties: {
      title: { type: "string", description: "Short title, e.g. 'Doors close 3s after opening'" },
      why: { type: "string", description: "Why this change, in plain words for a teammate" },
      changes: { type: "array", items: { type: "string" }, description: "Bullet list of exactly what changes, e.g. '+ Delay(3.0) after SetOpenState(true) in EventGraph > Interact'" },
      asset_paths: { type: "array", items: { type: "string" }, description: "Every asset this touches, e.g. /Game/Gameplay/Doors/BP_KeycardDoor" },
      code: { type: "string", description: "Python to run in the editor. print() output is returned." } },
      required: ["title", "why", "changes", "asset_paths", "code"] } },
  { name: "unreal_save", description: "Save assets to disk after the user approved the edits. Checks the files out in Perforce first (refuses if a teammate has them checked out). Needs approval in the Shifted Assistant app. Never submits.",
    inputSchema: { type: "object", properties: { asset_paths: { type: "array", items: { type: "string" } }, note: { type: "string" } }, required: ["asset_paths"] } },
  { name: "unreal_discard", description: "Throw away unsaved changes to assets by reloading them from disk. Needs approval.",
    inputSchema: { type: "object", properties: { asset_paths: { type: "array", items: { type: "string" } } }, required: ["asset_paths"] } },
];

function stableKey(name, args) {
  const norm = (v) => Array.isArray(v) ? v.map(norm) : (v && typeof v === "object")
    ? Object.keys(v).sort().reduce((o, k) => (o[k] = norm(v[k]), o), {}) : v;
  return name + ":" + JSON.stringify(norm(args || {}));
}
function takeApproval(name, args) {
  const key = stableKey(name, args);
  const now = Date.now();
  const i = approvedCalls.findIndex((a) => a.key === key && a.expires > now);
  if (i >= 0) return approvedCalls.splice(i, 1)[0];
  return null;
}

function editorLogPath() {
  const cands = [];
  const proj = unrealStatus.project_dir || (settings.projectPath && path.dirname(settings.projectPath));
  if (proj) cands.push(path.join(proj, "Saved", "Logs"));
  if (process.platform === "darwin") {
    const base = path.join(os.homedir(), "Library", "Logs", "Unreal Engine");
    try { for (const d of fs.readdirSync(base)) if (d.endsWith("Editor")) cands.push(path.join(base, d)); } catch {}
  }
  let best = null;
  for (const dir of cands) {
    try {
      for (const f of fs.readdirSync(dir)) {
        if (!f.endsWith(".log") || f.includes("backup")) continue;
        const full = path.join(dir, f);
        const m = fs.statSync(full).mtimeMs;
        if (!best || m > best.m) best = { full, m };
      }
    } catch {}
  }
  return best && best.full;
}

async function callTool(name, args, approved, ctx = {}) {
  switch (name) {
    case "unreal_status": return ue("status");
    case "unreal_api_help": return ue("api_help", { name: args.name, contains: args.contains || "" });
    case "unreal_list_assets": return ue("list_assets", { path: args.path || "/Game", class_name: args.class_name || "", name_contains: args.name_contains || "" });
    case "unreal_describe_asset": return ue("describe", { asset_path: args.asset_path });
    case "unreal_read_blueprint": return "// " + args.asset_path + "\n" + await ue("read_blueprint", { asset_path: args.asset_path, graph: args.graph || null });
    case "unreal_level_actors": return ue("level_actors", { name_contains: args.name_contains || "" });
    case "unreal_open_level": return ue("open_level", { level_path: args.level_path });
    case "unreal_play": return ue("play", { action: args.action || "start" });
    case "unreal_screenshot": {
      const r = await ue("screenshot", { width: args.width || 1280, height: args.height || 720 });
      for (let i = 0; i < 40 && !fs.existsSync(r.file); i++) await new Promise((s) => setTimeout(s, 250));
      return r;
    }
    case "unreal_layout_check": {
      const rep = await ue("layout_report", { asset_path: args.asset_path });
      const graphs = Object.entries(rep).filter(([g]) => !args.graph || g === args.graph);
      if (!graphs.length) return "No graph " + (args.graph || "") + " in " + args.asset_path + ". Graphs: " + Object.keys(rep).join(", ");
      const content = [{ type: "text", text: layoutText(args.asset_path, Object.fromEntries(graphs), false) }];
      for (const [g, v] of graphs.filter(([, v]) => v.problems.length || args.graph).slice(0, 3)) {
        const png = await graphimg.renderPng(v.geo, { problems: v.problems, title: args.asset_path.split("/").pop() + " · " + g });
        content.push({ type: "image", data: png.toString("base64"), mimeType: "image/png" });
      }
      return { __content: content };
    }
    case "unreal_log": {
      const f = editorLogPath();
      if (!f) return { error: "no editor log found" };
      let lines = fs.readFileSync(f, "utf8").split(/\r?\n/);
      if (args.contains) lines = lines.filter((l) => l.toLowerCase().includes(String(args.contains).toLowerCase()));
      return { file: f, lines: lines.slice(-(args.lines || 150)).join("\n") };
    }
    case "unreal_edit": return doEdit(args, approved, ctx);
    case "unreal_save": return doSave(args, approved, ctx);
    case "unreal_discard": {
      const r = await ue("discard", { asset_paths: args.asset_paths || [] });
      addHistory({ kind: "discard", title: "Discarded unsaved changes", assets: args.asset_paths, approvedBy: approved, status: "done", session: ctx.session, taskId: ctx.taskId });
      return r;
    }
  }
  throw new Error("unknown tool " + name);
}

function clip(t, n) { return t.length <= n ? t : t.slice(0, n / 2) + "\n...[" + (t.length - n) + " chars cut]...\n" + t.slice(-n / 2); }

// ---------------------------------------------------------------- layout check after edits
const LAYOUT_DIR = path.join(DATA_DIR, "layout");
function layoutText(asset, rep, afterEdit) {
  const lines = [];
  let n = 0;
  for (const [g, v] of Object.entries(rep)) {
    if (!v.problems.length) { lines.push(`${asset.split("/").pop()} > ${g}: layout OK`); continue; }
    lines.push(`${asset.split("/").pop()} > ${g}: ${v.problems.length} layout problem(s)`);
    for (const p of v.problems) lines.push(`  ${++n}. [${p.kind}] ${p.text}  (nodes: ${p.nodes.join(", ")})`);
  }
  if (n && afterEdit) lines.push("",
    "Fix these before telling the user you're done: send one more unreal_edit that moves only the nodes you added/moved, e.g.",
    "  import sa_layout; print(sa_layout.place_clear('" + asset + "', '<Graph>', ['<NodeName>', ...]))",
    "or set positions yourself with unreal.BlueprintEditorLibrary.set_node_pos(node, unreal.IntPoint(x, y)) (exec flows left->right, ~110px gaps, pure inputs below their user).",
    "Don't rearrange a teammate's existing nodes unless asked. The picture shows the result; problem numbers are drawn in red.");
  return lines.join("\n");
}
// which nodes did the edit add or move? {asset: {graph: [names]}}
function layoutFocus(before, after) {
  const out = {};
  for (const [asset, graphs] of Object.entries(after || {})) {
    for (const [g, nodes] of Object.entries(graphs)) {
      const prev = (before[asset] || {})[g] || {};
      const changed = Object.entries(nodes).filter(([n, p]) => !prev[n] || prev[n][0] !== p[0] || prev[n][1] !== p[1]).map(([n]) => n);
      if (changed.length && changed.length < Object.keys(nodes).length + 1) ((out[asset] = out[asset] || {})[g] = changed);
    }
  }
  return out;
}
async function layoutAfterEdit(entry, assets, before) {
  const after = await ue("layout_positions", { asset_paths: assets }).catch(() => ({}));
  const focus = layoutFocus(before, after);
  const text = [], images = [], files = [];
  let total = 0;
  for (const [asset, f] of Object.entries(focus)) {
    const rep = await ue("layout_report", { asset_path: asset, focus: f }).catch(() => null);
    if (!rep) continue;
    text.push(layoutText(asset, rep, true));
    for (const [g, v] of Object.entries(rep)) {
      total += v.problems.length;
      if (images.length >= 2) continue;
      const png = await graphimg.renderPng(v.geo, { problems: v.problems, focus: f[g], title: asset.split("/").pop() + " · " + g });
      fs.mkdirSync(LAYOUT_DIR, { recursive: true });
      const file = path.join(LAYOUT_DIR, `${entry.id}-${files.length}.png`);
      fs.writeFileSync(file, png);
      files.push(file);
      images.push({ type: "image", data: png.toString("base64"), mimeType: "image/png" });
    }
  }
  if (!text.length) return Object.keys(focus).length ? { text: "", images: [], total: 0, moved: true } : null;
  entry.layout = { problems: total, images: files, text: text.join("\n\n") };
  return { text: text.join("\n\n"), images, total, moved: Object.keys(focus).length > 0 };
}

async function markAdded(assets, posBefore, title) {
  const now = await ue("layout_positions", { asset_paths: assets }).catch(() => ({}));
  let count = 0;
  const byAsset = {};
  for (const [asset, graphs] of Object.entries(now)) {
    const marks = {};
    for (const [g, nodes] of Object.entries(graphs)) {
      const prev = ((posBefore || {})[asset] || {})[g] || {};
      const added = Object.keys(nodes).filter((n) => !(n in prev));
      if (added.length) marks[g] = { names: added, text: title || "added" };
    }
    if (!Object.keys(marks).length) continue;
    const r = await ue("mark_nodes", { asset_path: asset, marks });
    byAsset[asset] = r;
    for (const g of Object.keys(marks)) if (!String(r[g] || "").startsWith("error") && r[g] !== "no nodes to mark") count += marks[g].names.length;
  }
  return { count, assets: byAsset };
}

// Unreal often fails quietly: an API call logs an error and returns None instead of raising.
// So edits also read what Unreal wrote to its log while the code ran.
function logMark() {
  const f = editorLogPath();
  try { return f ? { f, size: fs.statSync(f).size } : null; } catch { return null; }
}
function logProblemsSince(mark) {
  if (!mark) return [];
  try {
    const size = fs.statSync(mark.f).size;
    if (size <= mark.size) return [];
    const fd = fs.openSync(mark.f, "r");
    const len = Math.min(size - mark.size, 2_000_000);
    const buf = Buffer.alloc(len);
    fs.readSync(fd, buf, 0, len, size - len);
    fs.closeSync(fd);
    return buf.toString("utf8").split(/\r?\n/)
      .filter((l) => /\bLog\w+: Error:/.test(l) ||
        /\b(LogPython|LogBlueprint\w*|LogK2Compiler|LogScript|LogUObjectGlobals|LogEditorScripting): Warning:/.test(l))
      .map((l) => l.replace(/^\[[^\]]*\]\[\s*\d+\]/, "").trim())
      .filter((l, i, a) => a.indexOf(l) === i)
      .slice(-40);
  } catch { return []; }
}

// The first line of every edit result is a verdict Claude can't miss. Anything but a clean
// success is returned as an MCP error, so Claude treats it as a failure and deals with it.
async function doEdit(args, approvedBy, ctx = {}) {
  const assets = args.asset_paths || [];
  const entry = addHistory({ kind: "edit", title: args.title, why: args.why, changes: args.changes, assets, code: args.code,
    approvedBy, status: "running", session: ctx.session, taskId: ctx.taskId });
  try {
    const before = await ue("snapshot", { asset_paths: assets });
    const posBefore = await ue("layout_positions", { asset_paths: assets }).catch(() => ({}));
    const mark = logMark();
    const run = await unrealRun(args.code);
    const compile = await ue("compile_blueprints", { asset_paths: assets });
    const after = await ue("snapshot", { asset_paths: assets });
    const logLines = logProblemsSince(mark);
    // Mandatory "Claude added this" marks: every node this edit added gets an orange "Claude: <title>" box.
    const marked = await markAdded(assets, posBefore, args.title).catch((e) => ({ error: String(e.message || e) }));
    entry.marked = marked;
    const diffs = {};
    for (const a of assets) diffs[a] = lineDiff(before[a] || "", after[a] || "");
    const logicChanged = Object.values(diffs).some((l) => l.some((d) => d.t !== " "));
    const layout = await layoutAfterEdit(entry, assets, posBefore).catch((e) => ({ text: "Layout check failed: " + (e.message || e), images: [], total: 0 }));
    const moved = !!(layout && layout.moved);
    const claimsChange = (args.changes || []).some((c) => /^\s*[-+~−]/.test(c));
    const errs = Object.entries(compile).filter(([, e]) => e.length).map(([a, e]) => a + ":\n  " + e.join("\n  ")).join("\n");
    const logErrors = logLines.filter((l) => /: Error:/.test(l));

    let verdict, status, isError = true;
    if (!run.success) {
      status = "failed";
      verdict = "EDIT FAILED: the Python raised an error (see Output). It stopped partway, so any changes made before the error ARE in the editor now (see the logic diff below). " +
        "Fix or undo those before retrying. Check the exact signature with unreal_api_help instead of guessing.";
    } else if (errs) {
      status = "failed";
      verdict = "EDIT APPLIED BUT THE BLUEPRINT DOESN'T COMPILE (see Compile errors). Fix it before doing anything else.";
    } else if (claimsChange && assets.length && !logicChanged && !moved) {
      status = "no change";
      verdict = "NO CHANGE DETECTED: the code ran without an error, but the Blueprint logic and node positions are exactly the same as before. " +
        "Unreal usually logs the reason and returns None/False instead of raising" + (logLines.length ? " (see Unreal log)" : "") + ". " +
        "Don't tell the user it worked. (Comment boxes aren't part of the logic diff: if this edit only changed comments, confirm with unreal_layout_check.)";
    } else if (logErrors.length) {
      status = "applied with errors";
      verdict = "APPLIED, BUT UNREAL LOGGED ERRORS while it ran (see Unreal log). Check that every part of the change really happened before telling the user it worked.";
    } else {
      status = "applied";
      isError = false;
      verdict = "Applied (not saved yet).";
    }
    Object.assign(entry, { status, output: (run.output || "").slice(-8000), compile, diffs, log: logLines });
    updateHistory(entry);
    const diffText = assets.map((a) => `--- ${a}\n` + diffs[a].filter((d) => d.t !== " ").map((d) => d.t + " " + d.s).slice(0, 200).join("\n")).join("\n");
    const text = verdict +
      "\n\nOutput:\n" + clip(run.output || "(none)", 12000) +
      "\n\nCompile errors:\n" + (errs || "none") +
      (logLines.length ? "\n\nUnreal log (errors/warnings while this ran):\n" + logLines.join("\n") : "") +
      "\n\nLogic diff (- before / + after):\n" + (diffText.trim() || "(no visible change in the Blueprint logic)") +
      (marked && marked.count ? `\n\nMarked ${marked.count} new node(s) with an orange "Claude: ${args.title}" box (the app does this on every edit; don't remove these boxes).` : "") +
      (layout && layout.text ? "\n\nLAYOUT CHECK (nodes this edit added or moved):\n" + layout.text : "") +
      (isError ? "\n\n" + verdict.split(":")[0] + "." : "");
    return { __content: [{ type: "text", text }, ...((layout && layout.images) || [])], __isError: isError };
  } catch (e) {
    Object.assign(entry, { status: "failed", output: String(e.message || e) });
    updateHistory(entry);
    throw e;
  }
}

async function doSave(args, approvedBy, ctx = {}) {
  const assets = args.asset_paths || [];
  const files = await ue("package_files", { asset_paths: assets });
  const proj = unrealStatus.project_dir || (settings.projectPath && path.dirname(settings.projectPath));
  const list = Object.values(files).filter(Boolean);
  let checkout = [];
  if (findP4()) checkout = await checkoutFiles(list, proj);
  const blocked = checkout.filter((c) => !c.ok);
  if (blocked.length) {
    addHistory({ kind: "save", title: "Save blocked", assets, approvedBy, status: "failed", session: ctx.session, taskId: ctx.taskId, output: JSON.stringify(blocked, null, 1) });
    return "Not saved. Perforce checkout failed:\n" + blocked.map((b) => `${b.file}: ${b.why}`).join("\n");
  }
  // Mandatory change note: no note, no save.
  let note;
  try { note = await writeChangeNote(assets, proj, approvedBy, ctx); }
  catch (e) {
    addHistory({ kind: "save", title: "Save blocked: couldn't write the change note", assets, approvedBy, status: "failed", session: ctx.session, taskId: ctx.taskId, output: String(e.message || e) });
    return "Not saved. The app couldn't write the ClaudeChanges note that has to go with every save: " + (e.message || e);
  }
  const saved = await ue("save", { asset_paths: assets });
  addHistory({ kind: "save", title: "Saved " + assets.length + " asset(s)", note: args.note, assets, approvedBy, status: "done", session: ctx.session, taskId: ctx.taskId,
    output: JSON.stringify({ checkout, saved, changeNote: note }, null, 1) });
  return { checkout, saved, changeNote: note && note.file,
    reminder: "Saved and checked out, not submitted. " + (note ? `The change note ${note.rel} is in the same changelist. ` : "") + "The user submits in P4V." };
}

// Every save of assets Claude edited writes ClaudeChanges/<date>_<user>_<title>.md at the project root
// (what changed, why, who approved, which task) and adds it to Perforce next to the assets. One file
// per save, so teammates never conflict on it. Edits already written to an earlier note are skipped.
async function writeChangeNote(assets, proj, approvedBy, ctx, opts = {}) {
  const set = new Set(assets);
  const edits = history.filter((e) => e.kind === "edit" && !e.changeNote && e.status !== "denied" && e.status !== "running" &&
    (e.assets || []).some((a) => set.has(a)) &&
    (e.status !== "no change" || (e.marked && e.marked.count)));
  if (!edits.length) return null;
  if (!proj) throw new Error("the project folder isn't known");
  const user = os.userInfo().username;
  const now = new Date();
  const pad = (n) => String(n).padStart(2, "0");
  const stamp = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}_${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
  const slug = String(edits[edits.length - 1].title || "change").replace(/[^A-Za-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 40) || "change";
  const dir = path.join(proj, "ClaudeChanges");
  const file = path.join(dir, `${stamp}_${user.replace(/[^A-Za-z0-9._-]/g, "")}_${slug}.md`);
  const taskTitle = (id) => { const t = id && tasks && tasks.get(id); return t ? t.title : null; };
  const L = [];
  L.push(`# Claude changes, ${now.toLocaleString()}`, "");
  L.push(`- Saved on: ${os.hostname()} by ${user}`);
  L.push(`- Approved by: ${[...new Set([approvedBy, ...edits.map((e) => e.approvedBy)].filter(Boolean))].join(", ") || "-"}`);
  const tts = [...new Set(edits.map((e) => taskTitle(e.taskId)).filter(Boolean))];
  if (tts.length) L.push(`- Task: ${tts.join("; ")}`);
  L.push(`- Assets: ${assets.join(", ")}`);
  L.push(`- Nodes Claude added are wrapped in orange "Claude: ..." comment boxes until someone clears them.`, "");
  for (const e of edits) {
    L.push(`## ${e.title || "Edit"}${e.status === "applied" ? "" : ` (${e.status})`}`, "");
    if (e.why) L.push(e.why, "");
    if ((e.changes || []).length) L.push(...e.changes.map((c) => "    " + c), "");
    for (const [a, lines] of Object.entries(e.diffs || {})) {
      const changed = lines.filter((d) => d.t !== " ");
      if (!changed.length) continue;
      L.push(`Logic diff, ${a}:`, "```diff", ...changed.slice(0, 80).map((d) => `${d.t === "-" ? "-" : "+"} ${d.s}`), ...(changed.length > 80 ? [`… ${changed.length - 80} more lines`] : []), "```", "");
    }
    if (e.marked && e.marked.count) L.push(`Marked ${e.marked.count} new node(s) with "Claude: ${e.title}".`, "");
  }
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(file, L.join("\n"));
  const rel = path.relative(proj, file).replace(/\\/g, "/");
  let p4add = null;
  if (opts.p4 !== false && findP4()) {
    const r = await p4(["add", "-t", "text", file], proj);
    if (!r.ok || !/opened for add|currently opened for add|already opened/i.test(r.out + r.err)) {
      try { fs.unlinkSync(file); } catch {}
      throw new Error("Perforce wouldn't add " + rel + ": " + (r.out || r.err).slice(0, 300));
    }
    p4add = (r.out || r.err).trim();
  }
  for (const e of edits) e.changeNote = rel;
  saveHistory();
  return { file, rel, edits: edits.length, p4: p4add };
}

function addHistory(e) {
  const entry = { id: crypto.randomUUID(), time: Date.now(), ...e };
  history.push(entry);
  saveHistory();
  send("history", entry);
  return entry;
}
function updateHistory(entry) { saveHistory(); send("history", entry); }

// ---------------------------------------------------------------- approvals
function requestApproval(toolName, args, meta, onCancel) {
  const id = crypto.randomUUID();
  const task = tasks && (tasks.get(meta.taskId) || tasks.bySession(meta.session_id));
  const card = { id, tool: toolName, args, created: Date.now(), session: meta.session_id, cwd: meta.cwd, taskId: task ? task.id : null };
  try { if (task) tasks.activity(task, { attention: (task.attention || 0) + 1 }); } catch (e) { logError("approval bookkeeping", e); }
  return new Promise((resolve) => {
    const timer = setTimeout(() => finish({ approve: false, note: "No one answered in time" }), APPROVAL_TIMEOUT_MS);
    function finish(decision) {
      clearTimeout(timer);
      if (!pending.has(id)) return;
      pending.delete(id);
      send("approval-done", { id, ...decision });
      try { if (task) tasks.activity(task, { attention: Math.max(0, (task.attention || 1) - 1) }); } catch (e) { logError("approval bookkeeping", e); }
      if (decision.approve) approvedCalls.push({ key: stableKey(toolName, args), expires: Date.now() + 120000,
        session: meta.session_id, taskId: card.taskId, by: decision.by });
      else addHistory({ kind: toolName.replace("unreal_", ""), title: args.title || toolName, why: args.why, changes: args.changes,
        assets: args.asset_paths, code: args.code, status: "denied", note: decision.note, session: meta.session_id, taskId: card.taskId });
      resolve(decision);
    }
    pending.set(id, { card, finish });
    if (onCancel) onCancel(() => finish({ approve: false, note: "Claude Code stopped waiting (interrupted or timed out)" }));
    send("approval", card);
    try {
      if (win) { if (win.isMinimized()) win.restore(); win.show(); win.focus(); }
      if (Notification.isSupported()) new Notification({ title: (task ? task.title + ": " : "") + "Claude wants to change Unreal assets", body: args.title || toolName }).show();
    } catch (e) { logError("approval notification", e); }
  });
}
ipcMain.handle("decide", (_e, { id, approve, note }) => {
  const p = pending.get(id);
  if (p) p.finish({ approve, note: note || "", by: os.userInfo().username });
  return true;
});

// ---------------------------------------------------------------- activity (hooks)
let lastSessionId = null;
function summarizeTool(name, input) {
  const short = name.startsWith(TOOL_PREFIX) ? name.slice(TOOL_PREFIX.length) : name.replace(/^mcp__/, "");
  input = input || {};
  const where = input.asset_path || input.file_path || input.path || input.level_path || (input.asset_paths || []).join(", ") ||
    input.pattern || input.url || input.command || input.description || "";
  const nice = {
    unreal_read_blueprint: "Reading Blueprint", unreal_describe_asset: "Inspecting asset", unreal_list_assets: "Listing assets",
    unreal_status: "Checking Unreal", unreal_edit: "Editing", unreal_save: "Saving", unreal_level_actors: "Looking at the level",
    unreal_play: "Play in editor", unreal_screenshot: "Screenshot", unreal_log: "Reading the log", unreal_open_level: "Opening level",
    Read: "Reading file", Edit: "Editing file", Write: "Writing file", Bash: "Running command", Grep: "Searching", Glob: "Finding files",
    WebSearch: "Searching the web", WebFetch: "Reading web page", TodoWrite: "Updating plan", Task: "Starting a helper", Agent: "Starting a helper",
  }[short] || short;
  return { label: nice, detail: input.title || (input.graph ? `${where} > ${input.graph}` : String(where)).slice(0, 200) };
}

function sessionFor(body, taskHeader) {
  const id = body.session_id || "unknown";
  lastSessionId = id;
  if (!sessions.has(id)) sessions.set(id, { id, cwd: body.cwd, started: Date.now(), events: [], status: "idle", title: "" });
  const s = sessions.get(id);
  const t = tasks && tasks.link(taskHeader && !taskHeader.startsWith("$") ? taskHeader : null, id);
  if (t) { s.taskId = t.id; s.title = t.title; }
  return s;
}
// The Activity feed survives restarts: sessions from the last 14 days, last 200 events each.
let sessionsTimer = null;
function saveSessionsLater() {
  if (sessionsTimer) return;
  sessionsTimer = setTimeout(() => { sessionsTimer = null; saveSessions(); }, 3000);
}
function saveSessions() {
  const cutoff = Date.now() - 14 * 24 * 3600 * 1000;
  const keep = [...sessions.values()]
    .filter((s) => (s.events.at(-1)?.time || s.started) > cutoff)
    .sort((a, b) => (b.events.at(-1)?.time || 0) - (a.events.at(-1)?.time || 0)).slice(0, 80)
    .map((s) => ({ ...s, status: "idle", events: s.events.slice(-200) }));
  try { writeJson(SESSIONS_FILE, keep); } catch {}
}
function loadSessions() {
  for (const s of readJson(SESSIONS_FILE, [])) if (s && s.id) sessions.set(s.id, { ...s, status: "idle" });
}

function taskOf(s) { return s.taskId && tasks ? tasks.get(s.taskId) : null; }
function sessionInfo(s) { return { id: s.id, cwd: s.cwd, title: s.title, status: s.status, todos: s.todos, taskId: s.taskId || null }; }
function pushEvent(s, ev) {
  ev.time = Date.now();
  s.events.push(ev);
  if (s.events.length > 500) s.events.splice(0, s.events.length - 500);
  send("activity", { session: sessionInfo(s), event: ev });
  saveSessionsLater();
  const t = taskOf(s);
  if (t) {
    const line = ev.kind === "tool" ? ev.label + (ev.detail ? ": " + ev.detail : "") : ev.kind === "summary" ? "Finished" : null;
    const patch = { activity: s.status === "working" ? "working" : (t.done ? "done" : "idle"), todos: s.todos };
    if (line) patch.lastAction = line.slice(0, 140);
    if (ev.kind === "note") patch.needsInput = true;
    if (ev.kind === "prompt" || ev.kind === "tool" || ev.kind === "summary") patch.needsInput = false;
    tasks.activity(t, patch);
  }
}

async function handleHook(event, body, onCancel, taskHeader) {
  const s = sessionFor(body, taskHeader);
  switch (event) {
    case "SessionStart":
      s.title = body.session_title || s.title;
      pushEvent(s, { kind: "session", text: "Session " + (body.source || "started") });
      return {};
    case "UserPromptSubmit":
      s.status = "working";
      if (!s.title) s.title = String(body.prompt || "").slice(0, 80);
      pushEvent(s, { kind: "prompt", text: body.prompt });
      return {};
    case "PreToolUse": {
      s.status = "working";
      const name = body.tool_name || "";
      const short = name.startsWith(TOOL_PREFIX) ? name.slice(TOOL_PREFIX.length) : null;
      const input = body.tool_input || {};
      if ((name === "TodoWrite") && Array.isArray(input.todos)) s.todos = input.todos;
      if (name === "TaskCreate" || name === "TaskUpdate") {
        s.todos = s.todos || [];
        const subj = input.subject || input.title || input.content;
        if (subj) s.todos.push({ content: subj, status: input.status || "pending" });
      }
      const sum = summarizeTool(name, input);
      pushEvent(s, { kind: "tool", id: body.tool_use_id, label: sum.label, detail: sum.detail, tool: name, state: "running" });
      if (short && GATED.has(short)) {
        pushEvent(s, { kind: "waiting", text: "Waiting for approval: " + (input.title || short) });
        const d = await requestApproval(short, input, { ...body, taskId: s.taskId }, onCancel);
        pushEvent(s, { kind: d.approve ? "approved" : "denied", text: (d.approve ? "Approved: " : "Denied: ") + (input.title || short) + (d.note ? ` (${d.note})` : "") });
        return { hookSpecificOutput: { hookEventName: "PreToolUse",
          permissionDecision: d.approve ? "allow" : "deny",
          permissionDecisionReason: d.approve ? "Approved in Shifted Assistant" + (d.note ? ": " + d.note : "")
            : "A teammate DENIED this in Shifted Assistant" + (d.note ? ": " + d.note : " (no reason given)") + ". Do not retry the same change; ask what they want instead." } };
      }
      if (short && READ_ONLY.has(short)) {
        return { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "allow", permissionDecisionReason: "read-only Unreal tool" } };
      }
      return {};
    }
    case "PostToolUse":
    case "PostToolUseFailure": {
      const ev = [...s.events].reverse().find((e) => e.kind === "tool" && e.id === body.tool_use_id);
      if (ev) { ev.state = event === "PostToolUse" ? "done" : "failed"; send("activity-update", { session: s.id, event: ev }); }
      return {};
    }
    case "Notification":
      pushEvent(s, { kind: "note", text: body.message || body.title || "Notification" });
      return {};
    case "Stop":
      s.status = "idle";
      pushEvent(s, { kind: "summary", text: body.last_assistant_message || "Finished." });
      return {};
    case "SessionEnd":
      s.status = "ended";
      pushEvent(s, { kind: "session", text: "Session ended" });
      return {};
  }
  return {};
}

// ---------------------------------------------------------------- HTTP server (MCP + hooks)
function readBody(req) {
  return new Promise((resolve) => {
    let b = "";
    req.on("data", (c) => (b += c));
    req.on("end", () => resolve(b));
  });
}
function json(res, code, obj, headers = {}) {
  res.writeHead(code, { "Content-Type": "application/json", ...headers });
  res.end(JSON.stringify(obj));
}

async function handleMcp(msg) {
  const { id, method, params } = msg;
  if (method === "initialize") {
    return { jsonrpc: "2.0", id, result: { protocolVersion: (params && params.protocolVersion) || "2025-06-18",
      capabilities: { tools: {} }, serverInfo: { name: "shifted-assistant-unreal", version: app.getVersion() },
      instructions: "Tools to read and edit the Unreal Editor project that is open on this computer. Edits (unreal_edit/save/discard) need a teammate's approval in the Shifted Assistant app." } };
  }
  if (method === "tools/list") return { jsonrpc: "2.0", id, result: { tools: TOOLS } };
  if (method === "ping") return { jsonrpc: "2.0", id, result: {} };
  if (method === "tools/call") {
    const name = params.name, args = params.arguments || {};
    try {
      let approvedBy = null;
      let ctx = { session: lastSessionId, taskId: null };
      if (GATED.has(name)) {
        const took = takeApproval(name, args);
        if (took) { approvedBy = took.by || "teammate"; ctx = { session: took.session, taskId: took.taskId }; }
        else {
          // The approval hook didn't run (plugin hooks missing?) - ask here instead
          const d = await requestApproval(name, args, { session_id: lastSessionId });
          if (!d.approve) return { jsonrpc: "2.0", id, result: { isError: true, content: [{ type: "text",
            text: "Denied in Shifted Assistant" + (d.note ? ": " + d.note : "") + ". Do not retry the same change." }] } };
          const t2 = takeApproval(name, args);
          approvedBy = d.by || "teammate";
          if (t2) ctx = { session: t2.session, taskId: t2.taskId };
        }
      }
      const out = await callTool(name, args, approvedBy, ctx);
      if (out && out.__content) return { jsonrpc: "2.0", id, result: { content: out.__content, ...(out.__isError ? { isError: true } : {}) } };
      return { jsonrpc: "2.0", id, result: { content: [{ type: "text", text: typeof out === "string" ? out : JSON.stringify(out, null, 1) }] } };
    } catch (e) {
      return { jsonrpc: "2.0", id, result: { isError: true, content: [{ type: "text", text: String(e.message || e) }] } };
    }
  }
  return { jsonrpc: "2.0", id, error: { code: -32601, message: "method not found" } };
}

function startServer() {
  const server = http.createServer(async (req, res) => {
    // Only local tools (Claude Code) may talk to us; browsers always send Origin
    if (req.headers.origin) return json(res, 403, { error: "forbidden" });
    const url = new URL(req.url, "http://127.0.0.1");
    try {
      if (url.pathname === "/mcp") {
        if (req.method === "GET") { res.writeHead(405); return res.end(); }
        if (req.method === "DELETE") { res.writeHead(200); return res.end(); }
        const body = JSON.parse(await readBody(req) || "{}");
        const batch = Array.isArray(body) ? body : [body];
        const out = [];
        for (const m of batch) if (m.id !== undefined && m.method) out.push(await handleMcp(m));
        if (!out.length) { res.writeHead(202); return res.end(); }
        return json(res, 200, Array.isArray(body) ? out : out[0], { "Mcp-Session-Id": "shifted" });
      }
      if (url.pathname.startsWith("/hook/")) {
        const body = JSON.parse(await readBody(req) || "{}");
        const event = url.pathname.slice(6) || body.hook_event_name;
        let cancel = null;
        res.on("close", () => { if (!res.writableEnded && cancel) cancel(); });
        return json(res, 200, await handleHook(event, body, (fn) => (cancel = fn), String(req.headers["x-shifted-task"] || "")));
      }
      if (url.pathname === "/health") return json(res, 200, { ok: true, unreal: unrealStatus.connected });
      json(res, 404, { error: "not found" });
    } catch (e) {
      logError(`${req.method} ${url.pathname}`, e);
      json(res, 500, { error: String(e.message || e), where: String((e && e.stack) || "").split("\n").slice(0, 4).join(" | ") });
    }
  });
  server.on("error", (e) => {
    dialog.showErrorBox("Shifted Assistant", e.code === "EADDRINUSE"
      ? `Port ${APP_PORT} is already in use. Is Shifted Assistant already running?` : String(e));
    app.quit();
  });
  server.listen(APP_PORT, "127.0.0.1");
}

// ---------------------------------------------------------------- launching unreal
function readUproject(p) { return readJson(p, {}); }
function findEngine(projectPath) {
  if (settings.enginePath && fs.existsSync(settings.enginePath)) return settings.enginePath;
  const assoc = readUproject(projectPath).EngineAssociation || "5.8";
  const appName = "UE_" + assoc;
  if (process.platform === "win32") {
    const dat = readJson("C:\\ProgramData\\Epic\\UnrealEngineLauncher\\LauncherInstalled.dat", { InstallationList: [] });
    const hit = (dat.InstallationList || []).find((i) => i.AppName === appName);
    const roots = [hit && hit.InstallLocation, `C:\\Program Files\\Epic Games\\${appName}`].filter(Boolean);
    for (const r of roots) {
      const exe = path.join(r, "Engine", "Binaries", "Win64", "UnrealEditor.exe");
      if (fs.existsSync(exe)) return exe;
    }
  } else if (process.platform === "darwin") {
    const exe = `/Users/Shared/Epic Games/${appName}/Engine/Binaries/Mac/UnrealEditor.app/Contents/MacOS/UnrealEditor`;
    if (fs.existsSync(exe)) return exe;
  }
  return null;
}
ipcMain.handle("open-unreal", () => launchUnreal(true));
async function launchUnreal(interactive) {
  if (!interactive && (!settings.projectPath || !fs.existsSync(settings.projectPath) || !findEngine(settings.projectPath) && !settings.enginePath))
    return { ok: false, error: "project or engine not found" };
  if (!settings.projectPath || !fs.existsSync(settings.projectPath)) {
    const r = await dialog.showOpenDialog(win, { title: "Pick your .uproject", filters: [{ name: "Unreal Project", extensions: ["uproject"] }], properties: ["openFile"] });
    if (r.canceled || !r.filePaths[0]) return { ok: false, error: "No project picked" };
    settings.projectPath = r.filePaths[0];
    writeJson(SETTINGS_FILE, settings);
  }
  let engine = findEngine(settings.projectPath);
  if (!engine) {
    const r = await dialog.showOpenDialog(win, { title: "Find UnrealEditor (Engine/Binaries/...)", properties: ["openFile"] });
    if (r.canceled || !r.filePaths[0]) return { ok: false, error: "Unreal Editor not found" };
    engine = settings.enginePath = r.filePaths[0];
    writeJson(SETTINGS_FILE, settings);
  }
  const listener = LISTENER;
  // Not -ExecutePythonScript: in UE 5.8 that runs the script and then quits the editor (QUIT_EDITOR).
  // -ExecCmds runs "py <file>" as a console command once the editor is up and leaves it open.
  const listenerArg = listener.replace(/\\/g, "/");
  const args = [settings.projectPath, "-EnablePlugins=PythonScriptPlugin,EditorScriptingUtilities", `-ExecCmds=py ${listenerArg}`];
  let child;
  try {
    if (process.platform === "win32") {
      // The file must be the bare path: with quotes around it Windows can't find it (ENOENT).
      // Verbatim arguments keep -ExecCmds="py …" intact; argv0 is quoted so Unreal reads its own path correctly.
      const line = [`"${settings.projectPath}"`, args[1], `-ExecCmds="py ${listenerArg}"`].join(" ");
      child = spawn(engine, [line], { argv0: `"${engine}"`, detached: true, stdio: "ignore", windowsVerbatimArguments: true, shell: false });
    } else {
      child = spawn(engine, args, { detached: true, stdio: "ignore" });
    }
  } catch (e) {
    return launchFailed(engine, e);
  }
  // A failed spawn is reported asynchronously. Without a handler it crashes the whole app.
  const failed = await new Promise((resolve) => {
    child.once("error", (e) => resolve(e));
    child.once("spawn", () => resolve(null));
  });
  if (failed) return launchFailed(engine, failed);
  child.on("error", () => {});
  child.unref();
  settings.unrealOpen = true;
  writeJson(SETTINGS_FILE, settings);
  return { ok: true, project: settings.projectPath, engine };
}

function launchFailed(engine, e) {
  // Forget a picked engine path that doesn't work, so the next click asks again.
  const picked = settings.enginePath === engine;
  if (picked) { delete settings.enginePath; writeJson(SETTINGS_FILE, settings); }
  const error = `Couldn't start Unreal (${e.code || e.message}).\n${engine}`;
  if (win && !win.isDestroyed()) dialog.showMessageBox(win, { type: "error", message: "Couldn't start Unreal",
    detail: `${e.code || e.message}\n\n${engine}${picked ? "\n\nClick unreal again to pick UnrealEditor.exe." : ""}` });
  return { ok: false, error };
}

function unrealRunning() {
  return new Promise((resolve) => {
    if (process.platform === "win32")
      execFile("tasklist", ["/FI", "IMAGENAME eq UnrealEditor.exe", "/NH"], (e, out) => resolve(/UnrealEditor\.exe/i.test(out || "")));
    else execFile("pgrep", ["-f", "MacOS/UnrealEditor"], (e, out) => resolve(!!(out || "").trim()));
  });
}

// Remember whether Unreal was open, so it comes back after a reboot. Only a long disconnect while
// this app keeps running counts as "closed" - at shutdown the OS closes both within seconds.
let unrealDownSince = 0;
function trackUnrealOpen() {
  if (unrealStatus.connected) {
    unrealDownSince = 0;
    if (!settings.unrealOpen) { settings.unrealOpen = true; writeJson(SETTINGS_FILE, settings); }
  } else if (settings.unrealOpen) {
    unrealDownSince = unrealDownSince || Date.now();
    if (Date.now() - unrealDownSince > 45000) { settings.unrealOpen = false; writeJson(SETTINGS_FILE, settings); }
  }
}

function autoRestore() { return settings.autoRestore !== false; }
function applyLoginItem() {
  if (!app.isPackaged) return; // a dev build would register the bare Electron binary
  try { app.setLoginItemSettings({ openAtLogin: autoRestore() }); } catch {}
}
let restoredOnce = false;
async function restoreOnLaunch(cols, rows) {
  if (process.env.SHIFTED_SMOKE) return;
  if (restoredOnce) return;
  restoredOnce = true;
  // 1. Claude Code in every task that was running, at the size the window's terminal really is
  const resumed = tasks.resumeAll(cols, rows).filter((r) => r.ok).length;
  // 2. Unreal, if it was open and isn't already
  let unreal = false;
  if (autoRestore() && settings.unrealOpen && !unrealStatus.connected && !(await unrealRunning())) {
    const r = await launchUnreal(false).catch(() => ({ ok: false }));
    unreal = !!r.ok;
  }
  if (resumed || unreal) send("restored", { tasks: resumed, unreal });
}

// ---------------------------------------------------------------- claude code setup
function findClaude() {
  const home = os.homedir();
  if (claudePath && fs.existsSync(claudePath)) return claudePath;
  const cands = process.platform === "win32"
    ? [path.join(home, ".local", "bin", "claude.exe"), path.join(process.env.LOCALAPPDATA || "", "Programs", "claude", "claude.exe"),
       path.join(process.env.APPDATA || "", "npm", "claude.cmd")]
    : [path.join(home, ".local", "bin", "claude"), "/opt/homebrew/bin/claude", "/usr/local/bin/claude"];
  let hit = cands.find((c) => c && fs.existsSync(c));
  if (!hit && process.platform === "win32") {
    // anything else on PATH (winget, scoop, custom installs); prefer a real .exe over a .cmd shim
    try {
      const found = require("child_process").execFileSync("where.exe", ["claude"], { encoding: "utf8", timeout: 5000, windowsHide: true })
        .split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
      hit = found.find((f) => /\.exe$/i.test(f)) || found.find((f) => /\.(cmd|bat)$/i.test(f));
    } catch {}
  }
  if (hit) claudePath = hit;
  return hit || "claude";
}
let claudePath = null;
function pluginRoot() {
  // packaged: resources/marketplace ; dev: repo root
  const packaged = path.join(process.resourcesPath || "", "marketplace");
  return fs.existsSync(path.join(packaged, ".claude-plugin", "marketplace.json")) ? packaged : path.join(__dirname, "..");
}
function run(cmd, args) {
  const win32 = process.platform === "win32";
  // On Windows a .cmd shim needs cmd.exe (shell); then every argument has to be quoted by hand.
  const q = (a) => /[\s"&|<>^()%!]/.test(a) ? `"${String(a).replace(/"/g, '""')}"` : a;
  const viaShell = win32 && !/\.exe$/i.test(cmd);
  if (viaShell) { args = args.map(q); cmd = q(cmd); }
  return new Promise((resolve) => execFile(cmd, args, { timeout: 120000, shell: viaShell, windowsHide: true },
    (err, stdout, stderr) => resolve({ ok: !err, out: ((stdout || "") + (stderr || "")).trim() || (err && err.message) || "" })));
}
// The plugin's hooks call this app. While the app is closed they'd fail after every tool call in every
// Claude Code session, so the plugin is switched on at start and off at quit.
let pluginToggledOn = false;
async function setPluginEnabled(on) {
  if (process.env.SHIFTED_KEEP_PLUGIN) return;
  const r = await run(findClaude(), ["plugin", on ? "enable" : "disable", `${PLUGIN}@shifted-tools`]);
  if (on) pluginToggledOn = r.ok || /already enabled/i.test(r.out);
}
// Claude Code keeps its own copy of the plugin (~/.claude/plugins/cache), so a new app version's skill and
// hooks only reach Claude after "claude plugin update". Do that at start whenever the versions differ.
async function syncPlugin() {
  if (process.env.SHIFTED_KEEP_PLUGIN) return;
  try {
    const root = pluginRoot();
    const bundled = JSON.parse(fs.readFileSync(path.join(root, "plugin", ".claude-plugin", "plugin.json"), "utf8")).version;
    const reg = JSON.parse(fs.readFileSync(path.join(os.homedir(), ".claude", "plugins", "installed_plugins.json"), "utf8"));
    const inst = ((reg.plugins || {})[`${PLUGIN}@shifted-tools`] || [])[0];
    if (!inst || inst.version === bundled) return;
    const claude = findClaude();
    await run(claude, ["plugin", "marketplace", "add", root]);
    await run(claude, ["plugin", "marketplace", "update", "shifted-tools"]);
    const r = await run(claude, ["plugin", "update", `${PLUGIN}@shifted-tools`]);
    console.log("plugin update", inst.version, "->", bundled, r.out);
    if (r.ok) send("toast", { text: `Claude plugin updated to ${bundled}. Tasks that are already running pick it up when you resume them.` });
    else logError("plugin update", r.out);
  } catch (e) { logError("plugin sync", e); }
}
ipcMain.handle("install-plugin", async () => {
  const claude = findClaude();
  const root = pluginRoot();
  const a = await run(claude, ["plugin", "marketplace", "add", root]);
  const b = await run(claude, ["plugin", "install", `${PLUGIN}@shifted-tools`]);
  await setPluginEnabled(true);
  return { ok: b.ok || /already/i.test(b.out), log: `$ claude plugin marketplace add ${root}\n${a.out}\n\n$ claude plugin install ${PLUGIN}@shifted-tools\n${b.out}` };
});

// Earlier Claude Code conversations in this project (from ~/.claude/projects), newest first
function pastSessions() {
  const dir = projectDir();
  if (!dir) return [];
  const norm = (p) => path.resolve(String(p || "")).replace(/[\\/]+$/, "").toLowerCase();
  const want = norm(dir);
  const root = path.join(os.homedir(), ".claude", "projects");
  const linked = new Set(tasks.list.flatMap((t) => t.sessionIds || []));
  const out = [];
  let folders = [];
  try { folders = fs.readdirSync(root); } catch { return []; }
  const cutoff = Date.now() - 90 * 24 * 3600 * 1000;
  for (const f of folders) {
    let files = [];
    try { files = fs.readdirSync(path.join(root, f)).filter((x) => x.endsWith(".jsonl")); } catch { continue; }
    for (const file of files) {
      const full = path.join(root, f, file);
      let st; try { st = fs.statSync(full); } catch { continue; }
      if (st.mtimeMs < cutoff || st.size < 200) continue;
      let head = "";
      try { const fd = fs.openSync(full, "r"); const buf = Buffer.alloc(96 * 1024); const n = fs.readSync(fd, buf, 0, buf.length, 0); fs.closeSync(fd); head = buf.slice(0, n).toString("utf8"); } catch { continue; }
      let cwd = null, title = null, first = null;
      for (const line of head.split("\n")) {
        let o; try { o = JSON.parse(line); } catch { continue; }
        if (o.type === "custom-title" && o.customTitle) title = title || o.customTitle;
        if (o.cwd && !cwd) cwd = o.cwd;
        if (o.type === "user" && !first && !o.isMeta && o.message) {
          const c = o.message.content;
          const text = typeof c === "string" ? c : Array.isArray(c) ? (c.find((x) => x.type === "text") || {}).text : "";
          if (text && !/^<(command|local-command|system)/.test(text.trim())) first = text;
        }
        if (cwd && title && first) break;
      }
      if (!cwd || norm(cwd) !== want) continue;
      const id = file.replace(/\.jsonl$/, "");
      out.push({ id, title: (title || first || "Untitled session").replace(/\s+/g, " ").slice(0, 120),
        updated: st.mtimeMs, linked: linked.has(id), sizeKb: Math.round(st.size / 1024) });
    }
  }
  return out.sort((a, b) => b.updated - a.updated).slice(0, 60);
}
// ---------------------------------------------------------------- screenshots for Claude
const SHOTS_DIR = path.join(DATA_DIR, "shots");
function shotPath(ext = "png") {
  fs.mkdirSync(SHOTS_DIR, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
  return path.join(SHOTS_DIR, `shot-${stamp}-${crypto.randomBytes(2).toString("hex")}.${ext}`);
}
// keep the folder from growing forever: drop shots older than 30 days
function pruneShots() {
  try {
    for (const f of fs.readdirSync(SHOTS_DIR)) {
      const full = path.join(SHOTS_DIR, f);
      if (Date.now() - fs.statSync(full).mtimeMs > 30 * 24 * 3600 * 1000) fs.unlinkSync(full);
    }
  } catch {}
}
ipcMain.handle("save-image", (_e, { base64, ext }) => {
  const e = /^(png|jpe?g|gif|webp)$/i.test(String(ext)) ? String(ext).toLowerCase() : "png";
  const file = shotPath(e);
  fs.writeFileSync(file, Buffer.from(String(base64), "base64"));
  return file;
});
// Snip part of the screen. Mac: the system crosshair (Esc cancels). Windows: Snipping Tool, then
// the snip is read from the clipboard.
ipcMain.handle("snip", async () => {
  const file = shotPath("png");
  if (process.platform === "darwin") {
    if (win) win.hide();
    await new Promise((r) => setTimeout(r, 250));
    await new Promise((r) => execFile("/usr/sbin/screencapture", ["-i", "-x", file], () => r()));
    if (win) win.show();
    return fs.existsSync(file) ? file : null;
  }
  if (process.platform === "win32") {
    const before = clipboard.readImage().toDataURL();
    shell.openExternal("ms-screenclip:");
    for (let i = 0; i < 240; i++) { // up to 2 minutes
      await new Promise((r) => setTimeout(r, 500));
      const img = clipboard.readImage();
      if (!img.isEmpty() && img.toDataURL() !== before) { fs.writeFileSync(file, img.toPNG()); return file; }
    }
    return null;
  }
  const img = clipboard.readImage();
  if (img.isEmpty()) return null;
  fs.writeFileSync(file, img.toPNG());
  return file;
});

// layout pictures for the Changes panel (only files the app wrote)
ipcMain.handle("read-image", (_e, file) => {
  const full = path.resolve(String(file));
  if (!full.startsWith(path.resolve(DATA_DIR) + path.sep) || !/\.png$/i.test(full)) return null;
  try { return "data:image/png;base64," + fs.readFileSync(full).toString("base64"); } catch { return null; }
});
ipcMain.handle("past-sessions", () => pastSessions());

// ---------------------------------------------------------------- updates
let updatingNow = false;
const updates = updaterLib.create({
  send: (ch, data) => send(ch, data),
  beforeInstall: () => { updatingNow = true; if (tasks) tasks.stopAll(); saveSessions(); },
});
ipcMain.handle("update-check", () => updates.check(true));
ipcMain.handle("update-download", () => updates.updateNow());
ipcMain.handle("update-install", () => updates.install());
ipcMain.handle("task-import", (_e, { sessionId, title }) => {
  if (!/^[0-9a-f-]{36}$/i.test(String(sessionId))) return null;
  return tasks.importSession({ sessionId, title });
});
ipcMain.handle("restore-now", (_e, size) => restoreOnLaunch(size && size.cols, size && size.rows).catch((e) => console.error("restore", e)));
ipcMain.handle("set-auto-restore", (_e, on) => {
  settings.autoRestore = !!on;
  writeJson(SETTINGS_FILE, settings);
  applyLoginItem();
  return autoRestore();
});
ipcMain.handle("state", () => ({
  unreal: unrealStatus, settings, history: history.slice(-150), autoRestore: autoRestore(), packaged: app.isPackaged, update: updates.state,
  resumable: restoredOnce ? [] : tasks.resumable().map((t) => t.id),
  sessions: [...sessions.values()].map((s) => ({ ...sessionInfo(s), events: s.events.slice(-200) })),
  tasks: tasks.all(),
  projectDir: projectDir(),
  platform: process.platform,
  pending: [...pending.values()].map((p) => p.card),
  listenerCmd: `py ${LISTENER.replace(/\\/g, "/")}`,
}));
ipcMain.handle("open-path", (_e, p) => shell.openPath(p));
ipcMain.handle("open-external", (_e, url) => { if (/^https?:\/\//i.test(String(url))) shell.openExternal(url); });
ipcMain.handle("task-create", (_e, a) => tasks.create(a || {}));
ipcMain.handle("task-update", (_e, { id, patch }) => tasks.update(id, patch || {}));
ipcMain.handle("task-remove", (_e, id) => tasks.remove(id));
ipcMain.handle("task-start", (_e, { id, cols, rows }) => tasks.start(id, { cols, rows }));
ipcMain.handle("task-stop", (_e, id) => tasks.stop(id, { user: true }));
ipcMain.handle("term-buffer", (_e, id) => tasks.buffer(id));
ipcMain.on("term-input", (_e, { id, data }) => tasks.input(id, data));
ipcMain.on("term-resize", (_e, { id, cols, rows }) => tasks.resize(id, cols, rows));
ipcMain.handle("pick-project", async () => {
  const r = await dialog.showOpenDialog(win, { title: "Pick your .uproject", filters: [{ name: "Unreal Project", extensions: ["uproject"] }], properties: ["openFile"] });
  if (r.canceled || !r.filePaths[0]) return null;
  settings.projectPath = r.filePaths[0];
  writeJson(SETTINGS_FILE, settings);
  return projectDir();
});
ipcMain.handle("discard", async (_e, assets) => {
  try { return { ok: true, r: await callTool("unreal_discard", { asset_paths: assets }, os.userInfo().username) }; }
  catch (e) { return { ok: false, error: String(e.message || e) }; }
});
// A teammate clicked "Clear Claude marks": remove the orange "Claude:" boxes (nodes stay). Unsaved until saved.
ipcMain.handle("clear-marks", async (_e, assets) => {
  try {
    const r = await ue("clear_marks", { asset_paths: assets || [] });
    const n = Object.values(r).filter((v) => typeof v === "number").reduce((a, b) => a + b, 0);
    addHistory({ kind: "clear marks", title: `Cleared ${n} orange Claude box(es)`, assets, approvedBy: os.userInfo().username, status: "done", output: JSON.stringify(r, null, 1) });
    return { ok: true, removed: n, r };
  } catch (e) { return { ok: false, error: String(e.message || e) }; }
});
ipcMain.handle("changelist-text", () => {
  const since = Date.now() - 24 * 3600 * 1000;
  const edits = history.filter((h) => h.kind === "edit" && h.status === "applied" && h.time > since);
  return edits.map((h) => `- ${h.title}\n` + (h.changes || []).map((c) => `    ${c}`).join("\n")).join("\n") || "(no applied edits in the last 24 hours)";
});

// ---------------------------------------------------------------- window
function createWindow() {
  const b = settings.window || {};
  const onScreen = b.x !== undefined && screen.getAllDisplays().some((d) => {
    const a = d.workArea;
    return b.x < a.x + a.width - 100 && b.x + b.width > a.x + 100 && b.y >= a.y - 20 && b.y < a.y + a.height - 100;
  });
  // Windows laptops usually run at 125-150% scaling, so a 1080p screen is only ~1280x680 usable: fit to it.
  const wa = screen.getPrimaryDisplay().workAreaSize;
  const fitW = Math.min(1440, Math.round(wa.width * 0.92)), fitH = Math.min(900, Math.round(wa.height * 0.92));
  win = new BrowserWindow({
    width: onScreen ? b.width : fitW, height: onScreen ? b.height : fitH, ...(onScreen ? { x: b.x, y: b.y } : {}),
    minWidth: Math.min(980, wa.width), minHeight: Math.min(600, wa.height), title: "Shifted Assistant",
    backgroundColor: "#0d0e12",
    titleBarStyle: process.platform === "darwin" ? "hiddenInset" : "hidden",
    titleBarOverlay: process.platform === "win32" ? { color: "#0d0e12", symbolColor: "#a7abb8", height: 32 } : undefined,
    trafficLightPosition: { x: 16, y: 15 },
    webPreferences: { preload: path.join(__dirname, "preload.js"), contextIsolation: true, nodeIntegration: false, sandbox: true },
  });
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url)) shell.openExternal(url);
    return { action: "deny" };
  });
  win.webContents.on("will-navigate", (e) => e.preventDefault());
  win.loadFile(path.join(__dirname, "renderer", "index.html"));
  if (b.maximized) win.maximize();
  let boundsTimer = null;
  const keepBounds = () => {
    clearTimeout(boundsTimer);
    boundsTimer = setTimeout(() => {
      if (!win || win.isDestroyed()) return;
      settings.window = { ...(win.isMaximized() ? settings.window : win.getBounds()), maximized: win.isMaximized() };
      writeJson(SETTINGS_FILE, settings);
    }, 600);
  };
  win.on("resize", keepBounds);
  win.on("move", keepBounds);
  // the window calls restore-now once it has measured its terminal; this is the fallback
  win.webContents.once("did-finish-load", () => setTimeout(() => restoreOnLaunch().catch((e) => console.error("restore", e)), 15000));
}

// dev only: pretend to be an older version to try the update flow
if (!app.isPackaged && process.env.SHIFTED_FAKE_VERSION) app.setVersion(process.env.SHIFTED_FAKE_VERSION);
if (process.env.SHIFTED_SMOKE_SCALE) app.commandLine.appendSwitch("force-device-scale-factor", process.env.SHIFTED_SMOKE_SCALE);
if (!app.requestSingleInstanceLock()) app.quit();
else {
  app.on("second-instance", () => { if (win) { win.show(); win.focus(); } });
  app.whenReady().then(() => {
    Object.assign(bridge, setupDataDir());
    loadSessions();
    tasks = new Tasks({ file: TASKS_FILE, send, findClaude, getCwd: projectDir });
    applyLoginItem();
    pruneShots();
    startServer();
    createWindow();
    if (process.env.SHIFTED_SMOKE)
      require("./smoke")({ app, getWin: () => win, launchUnreal, findClaude, run, settings, listener: LISTENER, updates, tasks, callTool, writeChangeNote });
    else { syncPlugin().finally(() => setPluginEnabled(true)).catch(() => {}); updates.start(); }
    pollUnreal();
    setInterval(async () => { await pollUnreal(); trackUnrealOpen(); }, 5000);
  });
  app.on("window-all-closed", () => app.quit());
  let quitReady = false;
  app.on("before-quit", (e) => {
    if (tasks) tasks.stopAll();
    saveSessions();
    if (updatingNow || quitReady || !pluginToggledOn) return; // an update reopens the app right away: leave the plugin on
    e.preventDefault();
    quitReady = true;
    Promise.race([setPluginEnabled(false), new Promise((r) => setTimeout(r, 4000))]).finally(() => app.quit());
  });
}
