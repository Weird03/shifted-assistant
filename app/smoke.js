// Smoke test, used by the Windows CI job (and runnable anywhere): SHIFTED_SMOKE=<output folder>.
// Takes screenshots at common laptop sizes, checks that nothing sits under the window buttons,
// launches a stand-in "Unreal" to check the command line, and finds and runs Claude Code.
const fs = require("fs");
const path = require("path");

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

module.exports = async function smoke({ app, getWin, launchUnreal, findClaude, run, settings, listener, updates, tasks, callTool, writeChangeNote }) {
  const out = process.env.SHIFTED_SMOKE;
  fs.mkdirSync(out, { recursive: true });
  const report = { platform: process.platform, scale: null, checks: [] };
  const check = (name, ok, detail) => { report.checks.push({ name, ok: !!ok, detail }); console.log(`[smoke] ${ok ? "PASS" : "FAIL"} ${name}`, detail || ""); };
  const save = () => fs.writeFileSync(path.join(out, "report.json"), JSON.stringify(report, null, 2));

  // Leftover test (CI): start a real task terminal, then quit normally ("quit") or die ("crash").
  // The CI script then lists what is still running from the install folder and installs again.
  if (process.env.SHIFTED_SMOKE_LEFTOVER) {
    try {
      settings.projectPath = process.env.SHIFTED_SMOKE_PROJECT;
      const t = tasks.create({ title: "leftover test", prompt: "" });
      const r = tasks.start(t.id, { cols: 100, rows: 30 });
      check("task terminal starts", r && r.ok, JSON.stringify(r));
      await wait(8000);
      const term = tasks.terms.get(t.id);
      report.ptyPid = term && term.proc.pid;
      check("Claude is running in the task", !!report.ptyPid, String(report.ptyPid));
    } catch (e) { check("leftover test ran", false, e.stack); }
    report.ok = report.checks.every((x) => x.ok);
    save();
    if (process.env.SHIFTED_SMOKE_LEFTOVER === "crash") process.kill(process.pid, "SIGKILL");
    else app.quit();
    return;
  }

  // Update test (CI): this build is older than the latest release. Check, download, install, and let
  // the CI script confirm the new version got installed and started.
  if (process.env.SHIFTED_SMOKE_UPDATE) {
    try {
      const c = await updates.check(true);
      if (c.status === "none") {
        // this is the copy the update installed and started: record it and stay open for the CI check
        fs.writeFileSync(path.join(out, "after-update.json"), JSON.stringify({ version: app.getVersion() }));
        return;
      }
      check("update check finds the latest release", c.status === "available", JSON.stringify({ status: c.status, version: c.version, error: c.error }));
      check("this copy can update itself in place", c.canInstall, "");
      await updates.download();
      for (let i = 0; i < 600 && updates.state.status === "downloading"; i++) await wait(500);
      const s = updates.state;
      check("update downloads", s.status === "ready", JSON.stringify({ status: s.status, error: s.error }));
      report.ok = report.checks.every((x) => x.ok);
      save();
      if (report.ok) { console.log("[smoke] installing update"); updates.install(); return; }
    } catch (e) { check("update test ran", false, e.stack); }
    report.ok = false; save(); app.exit(1); return;
  }

  // Real-Unreal check (run by hand with the editor open): SHIFTED_SMOKE_REAL_UNREAL=1. Works on a throwaway
  // Blueprint that is created in memory, never saved, and deleted at the end.
  if (process.env.SHIFTED_SMOKE_REAL_UNREAL) {
    const A = "/Game/Developers/__ShiftedSmoke/BP_SmokeMarks";
    const text = (r) => (typeof r === "string" ? r : ((r && r.__content) || [])[0]?.text || JSON.stringify(r));
    try {
      await callTool("unreal_edit", { title: "[smoke] create throwaway", asset_paths: [], changes: [], code:
        `import unreal\nf = unreal.BlueprintFactory(); f.set_editor_property("parent_class", unreal.Actor)\n` +
        `unreal.AssetToolsHelpers.get_asset_tools().create_asset("BP_SmokeMarks", "/Game/Developers/__ShiftedSmoke", unreal.Blueprint, f)\n` }, "smoke", {});
      const r = await callTool("unreal_edit", { title: "Wait then branch", why: "smoke", asset_paths: [A], changes: ["+ Delay", "+ Branch"], code:
        `import unreal\nbp = unreal.load_asset("${A}")\ned = unreal.BlueprintGraphEditor.get_graph_editor_by_name(bp, "EventGraph")\n` +
        `d = ed.add_call_function_node("/Script/Engine.KismetSystemLibrary:Delay"); unreal.BlueprintEditorLibrary.set_node_pos(d, unreal.IntPoint(400, 300))\n` +
        `b = ed.add_branch_node(); unreal.BlueprintEditorLibrary.set_node_pos(b, unreal.IntPoint(700, 300))\n` }, "smoke", {});
      check("real Unreal: edit applied and new nodes marked", text(r).startsWith("Applied") && /Marked 2 new node/.test(text(r)), text(r).split("\n").filter((l) => /^(Applied|Marked|EDIT|NO CHANGE)/.test(l)).join(" | "));
      const v = await callTool("unreal_edit", { title: "[smoke] read marks", asset_paths: [], changes: [], code:
        `import unreal\nbp = unreal.load_asset("${A}")\ned = unreal.BlueprintGraphEditor.get_graph_editor_by_name(bp, "EventGraph")\n` +
        `for c in ed.list_comment_nodes(): print("BOX", unreal.BlueprintEditorLibrary.get_comment_text(c), c.get_editor_property("comment_color"))\n` }, "smoke", {});
      check("real Unreal: the box is orange and labelled", /BOX Claude: Wait then branch .*r: 1\.0+, g: 0\.42/.test(text(v)), text(v).split("\n").filter((l) => l.startsWith("BOX")).join(" | "));
    } catch (e) { check("real Unreal flow", false, e.stack); }
    try { await callTool("unreal_edit", { title: "[smoke] delete throwaway", asset_paths: [], changes: [], code: `import unreal\nunreal.EditorAssetLibrary.delete_asset("${A}")\n` }, "smoke", {}); } catch {}
    report.ok = report.checks.every((c) => c.ok); save(); console.log(`[smoke] ${report.ok ? "ALL PASSED" : "FAILURES"} — ${out}`);
    getWin().destroy(); await wait(500); app.exit(report.ok ? 0 : 1); return;
  }

  try {
    const win = getWin();
    await new Promise((r) => (win.webContents.isLoading() ? win.webContents.once("did-finish-load", r) : r()));
    await wait(2500);
    const js = (code) => win.webContents.executeJavaScript(code, true);
    report.scale = await js("window.devicePixelRatio");

    // ---- edit verdicts: a fake Unreal answers like the real one, and every way an edit can go wrong
    // must reach Claude as an error with a clear first line.
    if (callTool) {
      const net = require("net");
      const logDir = path.join(out, "fake project", "Saved", "Logs");
      fs.mkdirSync(logDir, { recursive: true });
      const logFile = path.join(logDir, "Shifted.log");
      fs.writeFileSync(logFile, "[2026.01.01-00.00.00:000][  0]LogInit: Display: fake editor\n");
      let snap = "Event BeginPlay\n  -> Print String";
      const nodes = { K2Node_Event_0: [0, 0] };
      let marksAsked = 0;
      const fake = net.createServer((sock) => {
        let buf = "";
        sock.on("data", (d) => {
          buf += d; const nl = buf.indexOf("\n"); if (nl < 0) return;
          const { code } = JSON.parse(buf.slice(0, nl));
          const reply = (success, output) => sock.end(JSON.stringify({ success, output }) + "\n");
          const fn = (code.match(/sa_tools\.emit\(sa_tools\.(\w+)\(/) || [])[1];
          if (fn === "status") return reply(true, "@@SA@@" + JSON.stringify({ engine: "fake", listener: 999 }));
          if (fn === "snapshot") return reply(true, "@@SA@@" + JSON.stringify({ "/Game/Smoke/BP_Test": snap }));
          if (fn === "compile_blueprints") return reply(true, "@@SA@@" + JSON.stringify({ "/Game/Smoke/BP_Test": [] }));
          if (fn === "layout_positions") return reply(true, "@@SA@@" + JSON.stringify({ "/Game/Smoke/BP_Test": { EventGraph: { ...nodes } } }));
          if (fn === "mark_nodes") { marksAsked++; return reply(true, "@@SA@@" + JSON.stringify({ EventGraph: "EdGraphNode_Comment_" + marksAsked })); }
          if (fn === "layout_report") return reply(true, "@@SA@@{}");
          if (fn) return reply(true, "@@SA@@{}");
          if (code.includes("RAISE")) { snap += "\n  + Delay"; return reply(false, "Traceback (most recent call last):\nTypeError: set_node_pos() takes at most 2 arguments (3 given)"); }
          if (code.includes("NOOP")) { fs.appendFileSync(logFile, "[2026.01.01-00.00.01:000][  1]LogBlueprint: Error: Node 'K2Node_VariableSet_0' can't be removed\n"); return reply(true, "remove_nodes -> None"); }
          if (code.includes("LOGERR")) { snap += "\n  + Branch"; fs.appendFileSync(logFile, "[2026.01.01-00.00.02:000][  2]LogPython: Error: pin 'Condition' not found\n"); return reply(true, "added"); }
          snap += "\n  + Set IsOpen"; nodes.K2Node_VariableSet_7 = [300, 0]; return reply(true, "done");
        });
      });
      await new Promise((r, j) => fake.once("error", j).listen(47700, "127.0.0.1", r)).catch((e) => check("fake Unreal starts", false, String(e)));
      const oldProject = settings.projectPath;
      settings.projectPath = path.join(out, "fake project", "Shifted.uproject");
      const cases = [
        ["RAISE", "EDIT FAILED", true, "failed"],
        ["NOOP", "NO CHANGE DETECTED", true, "no change"],
        ["LOGERR", "APPLIED, BUT UNREAL LOGGED ERRORS", true, "applied with errors"],
        ["FINE", "Applied (not saved yet).", false, "applied"],
      ];
      for (const [marker, head, isError, status] of cases) {
        try {
          const r = await callTool("unreal_edit", { title: "[smoke] " + marker, why: "smoke test", asset_paths: ["/Game/Smoke/BP_Test"],
            changes: ["+ something"], code: "# " + marker }, "smoke", {});
          const text = (r.__content || [])[0]?.text || "";
          check(`edit verdict: ${marker}`, text.startsWith(head) && !!r.__isError === isError,
            JSON.stringify({ first: text.split("\n")[0].slice(0, 120), isError: !!r.__isError }));
        } catch (e) { check(`edit verdict: ${marker}`, false, e.stack); }
      }
      // orange marks: the FINE edit added one node, and the app must have asked Unreal to box it
      const fine = (await getWin().webContents.executeJavaScript(`S.history.filter((e) => e.title === "[smoke] FINE").map((e) => e.marked)`, true))[0];
      check("new nodes get an orange Claude box", fine && fine.count === 1 && marksAsked >= 1, JSON.stringify({ fine, marksAsked }));
      // mandatory change note on save (written without Perforce here)
      if (writeChangeNote) {
        try {
          const proj = path.join(out, "fake project");
          const note = await writeChangeNote(["/Game/Smoke/BP_Test"], proj, "smoke", {}, { p4: false });
          const text = note ? fs.readFileSync(note.file, "utf8") : "";
          check("save writes a ClaudeChanges note", note && /ClaudeChanges\/.+\.md$/.test(note.rel) && text.includes("## [smoke] FINE") && text.includes("+ Set IsOpen") && text.includes("orange"),
            note ? note.rel : "no note");
          const again = await writeChangeNote(["/Game/Smoke/BP_Test"], proj, "smoke", {}, { p4: false });
          check("edits aren't written to a second note", again === null, again ? again.rel : "");
        } catch (e) { check("save writes a ClaudeChanges note", false, e.stack); }
      }
      const statuses = (await getWin().webContents.executeJavaScript(`S.history.filter((e) => String(e.title).startsWith("[smoke]")).map((e) => e.status)`, true));
      check("changes panel shows each verdict", cases.every(([, , , st]) => statuses.includes(st)), JSON.stringify(statuses));
      settings.projectPath = oldProject;
      fake.close();
    }

    // ---- layout at several window sizes, every right-hand tab
    for (const [w, h] of [[980, 600], [1280, 680], [1440, 900]]) {
      win.setContentSize(w, h);
      await wait(700);
      const geo = await js(`(() => {
        const o = navigator.windowControlsOverlay;
        const free = o && o.visible ? o.getTitlebarAreaRect() : null;
        const vw = innerWidth;
        const tabs = [...document.querySelectorAll(".inspector .tab")].map((t) => {
          const r = t.getBoundingClientRect(); return { tab: t.dataset.tab, l: r.left, r: r.right, t: r.top, b: r.bottom };
        });
        const box = document.querySelector(".inspector .tabs").getBoundingClientRect();
        return { vw, vh: innerHeight, free: free && { x: free.x, w: free.width, h: free.height }, tabs, box: { l: box.left, r: box.right } };
      })()`);
      const under = geo.free ? geo.tabs.filter((t) => t.t < geo.free.h && t.r > geo.free.x + geo.free.w) : [];
      const clipped = geo.tabs.filter((t) => t.r > geo.vw + 0.5 || t.r > geo.box.r + 0.5);
      check(`tabs clear of window buttons at ${w}x${h}`, under.length === 0, under.length ? JSON.stringify(under) : "");
      check(`tabs fully visible at ${w}x${h}`, clipped.length === 0, clipped.length ? JSON.stringify({ clipped, box: geo.box, vw: geo.vw }) : "");
      for (const tab of ["review", "changes"]) {
        await js(`document.querySelector('.inspector .tab[data-tab="${tab}"]').click()`);
        await wait(250);
        if (tab === "changes") {
          // open every change's details; nothing in them may stick out past the panel
          const over = await js(`(() => {
            document.querySelectorAll('#tab-changes details').forEach((d) => (d.open = true));
            const body = document.querySelector('.insp-body').getBoundingClientRect();
            return [...document.querySelectorAll('#tab-changes .h-item *')]
              .filter((el) => el.getBoundingClientRect().right > body.right + 1 && el.getClientRects().length)
              .slice(0, 5).map((el) => el.tagName + "." + el.className + " " + Math.round(el.getBoundingClientRect().right - body.right) + "px");
          })()`);
          await wait(400);
          check(`change details fit the panel at ${w}x${h}`, over.length === 0, JSON.stringify(over));
        }
        const img = await win.webContents.capturePage();
        fs.writeFileSync(path.join(out, `app-${w}x${h}-${tab}.png`), img.toPNG());
      }
    }
    // panels resize by dragging the line between them (a real mouse drag)
    {
      win.setContentSize(1280, 680);
      await wait(600);
      const g = await js(`(() => { localStorage.removeItem("panel-insp-w"); dispatchEvent(new Event("resize"));
        const r = document.querySelector(".inspector .panel-grip").getBoundingClientRect();
        return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + 200), w: document.querySelector(".inspector").getBoundingClientRect().width }; })()`);
      const wc = win.webContents;
      wc.sendInputEvent({ type: "mouseMove", x: g.x, y: g.y });
      wc.sendInputEvent({ type: "mouseDown", x: g.x, y: g.y, button: "left", clickCount: 1 });
      for (let i = 1; i <= 10; i++) { wc.sendInputEvent({ type: "mouseMove", x: g.x - i * 15, y: g.y, button: "left", modifiers: ["leftButtonDown"] }); await wait(30); }
      wc.sendInputEvent({ type: "mouseUp", x: g.x - 150, y: g.y, button: "left", clickCount: 1 });
      await wait(400);
      const after = await js(`({ w: document.querySelector(".inspector").getBoundingClientRect().width, saved: localStorage.getItem("panel-insp-w") })`);
      check("drag the divider to widen the details panel", after.w > g.w + 100 && after.saved, JSON.stringify({ before: g.w, after }));
      const img = await wc.capturePage();
      fs.writeFileSync(path.join(out, "app-1280x680-resized.png"), img.toPNG());
      await js(`localStorage.removeItem("panel-insp-w"); localStorage.removeItem("panel-side-w"); dispatchEvent(new Event("resize"))`);
    }
    // a real desktop shot: the window buttons are drawn by Windows, so capturePage doesn't show them
    win.setContentSize(980, 600);
    win.setPosition(0, 0);
    await wait(800);
    try {
      const { desktopCapturer, screen } = require("electron");
      const d = screen.getPrimaryDisplay();
      const [src] = await desktopCapturer.getSources({ types: ["screen"],
        thumbnailSize: { width: Math.round(d.size.width * d.scaleFactor), height: Math.round(d.size.height * d.scaleFactor) } });
      if (src) fs.writeFileSync(path.join(out, "desktop-980x600.png"), src.thumbnail.toPNG());
    } catch (e) { console.log("[smoke] desktop shot failed", e.message); }
    win.setContentSize(1280, 680);

    // ---- Claude Code
    const claude = findClaude();
    check("found Claude Code", claude !== "claude", claude);
    const v = await run(claude, ["--version"]);
    check("claude --version runs", v.ok, v.out.slice(0, 200));

    // ---- updates
    if (app.isPackaged && process.platform === "win32")
      check("updater config is in the install", fs.existsSync(path.join(process.resourcesPath, "app-update.yml")), process.resourcesPath);
    try { require("electron-updater"); check("electron-updater loads", true); } catch (e) { check("electron-updater loads", false, e.message); }
    const u = await updates.check(true);
    check("update check reaches GitHub", u.status === "none" || u.status === "available", JSON.stringify({ status: u.status, version: u.version, error: u.error }));
    if (u.status === "available") {
      await js(`document.getElementById("update-btn").click()`);
      await wait(600);
      fs.writeFileSync(path.join(out, "update-dialog.png"), (await win.webContents.capturePage()).toPNG());
      await js(`document.getElementById("update-dialog").close()`);
    }
    if (process.env.SHIFTED_SMOKE_MARKETPLACE) {
      const m = await run(claude, ["plugin", "marketplace", "add", process.env.SHIFTED_SMOKE_MARKETPLACE]);
      check("plugin marketplace add (path with spaces)", m.ok || /already/i.test(m.out), m.out.slice(0, 300));
    }
    try {
      const pty = require("node-pty");
      let file = claude, args = ["--version"];
      if (process.platform === "win32" && /\.(cmd|bat)$/i.test(claude)) { file = "cmd.exe"; args = ["/c", claude, "--version"]; }
      const text = await new Promise((resolve) => {
        let buf = "";
        const p = pty.spawn(file, args, { cols: 100, rows: 20, cwd: process.cwd(), env: process.env });
        p.onData((d) => (buf += d));
        p.onExit(() => resolve(buf));
        setTimeout(() => { try { p.kill(); } catch {} resolve(buf); }, 20000);
      });
      check("claude runs in the app terminal (node-pty)", /\d+\.\d+\.\d+/.test(text), text.replace(/\x1b\[[0-9;?]*[a-zA-Z]/g, "").trim().slice(0, 200));
    } catch (e) {
      check("claude runs in the app terminal (node-pty)", false, e.message);
    }

    // ---- launching Unreal (a stand-in exe that records its command line)
    if (process.env.SHIFTED_SMOKE_ENGINE) {
      settings.enginePath = process.env.SHIFTED_SMOKE_ENGINE;
      settings.projectPath = process.env.SHIFTED_SMOKE_PROJECT;
      const r = await launchUnreal(false);
      check("launch Unreal returns ok", r.ok, JSON.stringify(r));
      const rec = process.env.SHIFTED_SMOKE_ENGINE_LOG;
      for (let i = 0; i < 40 && !(rec && fs.existsSync(rec)); i++) await wait(250);
      let got = null;
      try { got = JSON.parse(fs.readFileSync(rec, "utf8")); } catch {}
      const args = got ? got.argv.slice(1) : [];
      check("Unreal got the project path", args[0] === settings.projectPath, JSON.stringify(got));
      check("Unreal got the Python flag", args[1] === "-EnablePlugins=PythonScriptPlugin,EditorScriptingUtilities", args[1]);
      check("Unreal got -ExecCmds with the listener", args[2] === `-ExecCmds=py ${listener.replace(/\\/g, "/")}`, args[2]);
      check("listener path has no spaces", !/\s/.test(listener), listener);
      // a missing editor must show an error, not crash the app
      settings.enginePath = path.join(path.dirname(settings.enginePath), "Missing", "UnrealEditor.exe");
      fs.mkdirSync(path.dirname(settings.enginePath), { recursive: true });
      fs.writeFileSync(settings.enginePath, "not a program");
      const bad = await launchUnreal(false).catch((e) => ({ ok: false, threw: e.message }));
      check("broken editor path fails without crashing", bad.ok === false && !bad.threw, JSON.stringify(bad));
    }
  } catch (e) {
    check("smoke test ran to the end", false, e.stack);
  }
  report.ok = report.checks.every((c) => c.ok);
  save();
  console.log(`[smoke] ${report.ok ? "ALL PASSED" : "FAILURES"} — ${out}`);
  // close the window first; a hard exit with the GPU process mid-frame occasionally crashed on Windows
  try { const w = getWin(); if (w && !w.isDestroyed()) w.destroy(); } catch {}
  await wait(800);
  app.exit(report.ok ? 0 : 1);
};
