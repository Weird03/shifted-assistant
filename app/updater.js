// Updates from the GitHub releases of this app. One click: download, install, restart.
// - Checks GitHub for the latest release on start and every 4 hours (and when you click the version).
// - Installed Windows app: electron-updater runs the new Setup silently and starts the app again.
// - Mac: downloads the release .zip, checks its SHA-256, and a small script swaps the .app once this one has quit,
//   then opens the new one. (Squirrel.Mac would need an Apple-notarized app; this doesn't.)
// - Portable .exe: downloads the new portable .exe, and a script copies it over this one and starts it.
// Anything that can't update in place (e.g. running from the .dmg) falls back to the download page.
const { app, net } = require("electron");
const fs = require("fs");
const os = require("os");
const path = require("path");
const crypto = require("crypto");
const { spawn, execFile } = require("child_process");

const REPO = "Weird03/shifted-assistant";
const PAGE = "https://weird03.github.io/shifted-assistant/";
const EVERY = 4 * 3600 * 1000;
const DIR = path.join(os.homedir(), ".shifted-assistant", "updates");

function newer(a, b) {
  const pa = String(a).split(/[.-]/).map((x) => parseInt(x, 10) || 0), pb = String(b).split(/[.-]/).map((x) => parseInt(x, 10) || 0);
  for (let i = 0; i < 3; i++) if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) > (pb[i] || 0);
  return false;
}

// the .app bundle this copy runs from (Mac)
function macAppPath() {
  const m = process.execPath.match(/^(.*?\.app)\/Contents\/MacOS\//);
  return m ? m[1] : null;
}
function writable(dir) { try { fs.accessSync(dir, fs.constants.W_OK); return true; } catch { return false; } }

function mode() {
  if (!app.isPackaged) return "none";
  if (process.platform === "win32") return process.env.PORTABLE_EXECUTABLE_FILE ? "portable" : "nsis";
  if (process.platform === "darwin") {
    const a = macAppPath();
    // not from the read-only .dmg or a translocated copy, and we must be able to replace it
    if (!a || a.startsWith("/Volumes/") || a.includes("/AppTranslocation/") || !writable(path.dirname(a))) return "none";
    return "mac";
  }
  return "none";
}

function assetName(v, m) {
  if (m === "mac") return `Shifted-Assistant-${v}-mac-${process.arch === "arm64" ? "apple-chip" : "intel"}.zip`;
  if (m === "portable") return `Shifted-Assistant-${v}-portable.exe`;
  return null;
}

async function fetchOk(url, opts = {}) {
  const res = await net.fetch(url, { ...opts, headers: { "User-Agent": "Shifted-Assistant-updater", ...(opts.headers || {}) } });
  if (!res.ok) throw new Error(`download failed (${res.status})`);
  return res;
}

// stream a download to disk with progress, returning its SHA-256
async function download(url, file, onPct) {
  const res = await fetchOk(url);
  const total = Number(res.headers.get("content-length")) || 0;
  const hash = crypto.createHash("sha256");
  const out = fs.createWriteStream(file);
  const reader = res.body.getReader();
  let got = 0, last = -1;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    hash.update(value);
    if (!out.write(Buffer.from(value))) await new Promise((r) => out.once("drain", r));
    got += value.length;
    const pct = total ? Math.floor((got / total) * 100) : 0;
    if (pct !== last) { last = pct; onPct(pct); }
  }
  await new Promise((r, j) => out.end((e) => (e ? j(e) : r())));
  return hash.digest("hex");
}

function create({ send, beforeInstall }) {
  let state = { status: "idle", current: app.getVersion() };
  let release = null;     // GitHub release JSON for the version on offer
  let staged = null;      // what install() will put in place
  let updater = null;     // electron-updater (Windows installer)
  const M = mode();
  const canInstall = () => M !== "none";
  const set = (patch) => { state = { ...state, ...patch, current: app.getVersion(), canInstall: canInstall() }; send("update", state); return state; };

  async function check(manual = false) {
    if (state.status === "downloading" || state.status === "ready" || state.status === "installing") return state;
    if (manual) set({ status: "checking", error: null });
    try {
      const rel = await (await fetchOk(`https://api.github.com/repos/${REPO}/releases/latest`,
        { headers: { Accept: "application/vnd.github+json" } })).json();
      const latest = String(rel.tag_name || "").replace(/^v/, "");
      if (latest && newer(latest, app.getVersion())) {
        release = rel;
        return set({ status: "available", version: latest, notes: rel.body || "", url: rel.html_url, page: PAGE, error: null });
      }
      return set({ status: "none", version: latest, checkedAt: Date.now(), error: null });
    } catch (e) {
      // a failed background check stays quiet; a check you asked for says what went wrong
      return manual ? set({ status: "error", error: e.message }) : state;
    }
  }

  function getUpdater() {
    if (updater) return updater;
    ({ autoUpdater: updater } = require("electron-updater"));
    updater.autoDownload = false;
    updater.autoInstallOnAppQuit = true;
    updater.on("download-progress", (p) => set({ status: "downloading", percent: Math.round(p.percent || 0) }));
    updater.on("error", (e) => set({ status: "error", error: String((e && e.message) || e).split("\n")[0] }));
    return updater;
  }

  async function fetchUpdate() {
    if (!canInstall()) return set({ status: "error", error: "This copy can't update itself (it's running from the disk image or a read-only folder). Download the new version from the page." });
    if (state.status === "downloading" || state.status === "installing") return state;
    try {
      set({ status: "downloading", percent: 0, error: null });
      if (M === "nsis") {
        const u = getUpdater();
        const r = await u.checkForUpdates();
        if (!r || !r.updateInfo || !newer(r.updateInfo.version, app.getVersion())) return set({ status: "none" });
        await u.downloadUpdate();
        staged = { kind: "nsis" };
        return set({ status: "ready", version: r.updateInfo.version, percent: 100 });
      }
      if (!release) await check(true);
      if (!release) throw new Error("no newer version found");
      const v = String(release.tag_name).replace(/^v/, "");
      const name = assetName(v, M);
      const asset = (release.assets || []).find((a) => a.name === name);
      if (!asset) throw new Error(`the ${v} release has no ${name}`);
      const sums = (release.assets || []).find((a) => a.name === "SHA256SUMS.txt");
      fs.mkdirSync(DIR, { recursive: true });
      const file = path.join(DIR, name);
      const sha = await download(asset.browser_download_url, file, (pct) => set({ status: "downloading", percent: pct }));
      if (sums) {
        const text = await (await fetchOk(sums.browser_download_url)).text();
        const line = text.split(/\r?\n/).find((l) => l.trim().endsWith(" " + name) || l.trim().endsWith("*" + name));
        if (!line) throw new Error(`${name} isn't listed in SHA256SUMS.txt`);
        if (line.split(/\s+/)[0].toLowerCase() !== sha) throw new Error("the download is damaged (checksum doesn't match); try again");
      }
      if (M === "mac") {
        const unpack = path.join(DIR, "mac-" + v);
        fs.rmSync(unpack, { recursive: true, force: true });
        fs.mkdirSync(unpack, { recursive: true });
        await new Promise((r, j) => execFile("/usr/bin/ditto", ["-x", "-k", file, unpack], (e) => (e ? j(e) : r())));
        const appDir = fs.readdirSync(unpack).find((f) => f.endsWith(".app"));
        if (!appDir) throw new Error("the download doesn't contain the app");
        staged = { kind: "mac", from: path.join(unpack, appDir) };
      } else {
        staged = { kind: "portable", from: file };
      }
      return set({ status: "ready", version: v, percent: 100 });
    } catch (e) {
      return set({ status: "error", error: String(e.message || e).split("\n")[0] });
    }
  }

  let installing = false;
  function install() {
    if (!staged || installing) return false;
    installing = true;
    set({ status: "installing" });
    beforeInstall();
    if (staged.kind === "nsis") {
      // silent install, then start the app again; tasks resume like after any restart
      setImmediate(() => updater.quitAndInstall(true, true));
      return true;
    }
    if (staged.kind === "mac") {
      const dest = macAppPath();
      const script = path.join(DIR, "swap.sh");
      fs.writeFileSync(script, `#!/bin/sh
# waits for the old app to quit, swaps in the new one, opens it; puts the old one back if the copy fails
PID="$1"; NEW="$2"; DEST="$3"
i=0; while kill -0 "$PID" 2>/dev/null && [ $i -lt 300 ]; do sleep 0.2; i=$((i+1)); done
rm -rf "$DEST.old"
mv "$DEST" "$DEST.old" || exit 1
if /usr/bin/ditto "$NEW" "$DEST" && [ -x "$DEST/Contents/MacOS/Shifted Assistant" ]; then
  /usr/bin/xattr -dr com.apple.quarantine "$DEST" 2>/dev/null
  rm -rf "$DEST.old" "$NEW"
else
  rm -rf "$DEST"; mv "$DEST.old" "$DEST"
fi
/usr/bin/open "$DEST"
`, { mode: 0o755 });
      spawn("/bin/sh", [script, String(process.pid), staged.from, dest], { detached: true, stdio: "ignore" }).unref();
    } else {
      // portable: the launcher holds the .exe until it exits, so keep trying the copy for a while
      const dest = process.env.PORTABLE_EXECUTABLE_FILE;
      const script = path.join(DIR, "swap.cmd");
      fs.writeFileSync(script, [
        "@echo off",
        "set /a n=0",
        ":copy",
        `copy /y "${staged.from}" "${dest}" >nul 2>&1 && goto start`,
        "set /a n+=1",
        "if %n% geq 120 goto start",
        "timeout /t 1 /nobreak >nul",
        "goto copy",
        ":start",
        `start "" "${dest}"`,
        "",
      ].join("\r\n"));
      spawn("cmd.exe", ["/c", script], { detached: true, stdio: "ignore", windowsHide: true }).unref();
    }
    setTimeout(() => app.quit(), 200);
    return true;
  }

  // one click: download, then install and restart
  async function updateNow() {
    const s = state.status === "ready" ? state : await fetchUpdate();
    if (s.status === "ready") { set({ status: "installing" }); setTimeout(install, 1200); } // a moment to read "restarting…"
    return state;
  }

  function start() {
    if (!app.isPackaged) return; // dev copies run from source
    setTimeout(() => check(false), 8000);
    setInterval(() => check(false), EVERY);
  }

  return { check, download: fetchUpdate, install, updateNow, start, mode: M,
    get state() { return { ...state, current: app.getVersion(), canInstall: canInstall() }; } };
}

module.exports = { create, newer };
