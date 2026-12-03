// Update checks against the GitHub releases of this app.
// - Every install: asks GitHub for the latest release on start and every 4 hours, and tells the window.
// - Installed Windows app: downloads the new Setup in the background and installs it on restart
//   (electron-updater, using latest.yml from the release).
// - Mac and the portable .exe can't replace themselves while unsigned, so they link to the download page.
const { app, net } = require("electron");

const REPO = "Weird03/shifted-assistant";
const PAGE = "https://weird03.github.io/shifted-assistant/";
const EVERY = 4 * 3600 * 1000;

function newer(a, b) {
  const pa = String(a).split(/[.-]/).map((x) => parseInt(x, 10) || 0), pb = String(b).split(/[.-]/).map((x) => parseInt(x, 10) || 0);
  for (let i = 0; i < 3; i++) if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) > (pb[i] || 0);
  return false;
}

function create({ send, beforeInstall }) {
  let state = { status: "idle", current: app.getVersion() };
  let updater = null;
  const canInstall = () => process.platform === "win32" && app.isPackaged && !process.env.PORTABLE_EXECUTABLE_DIR;
  const set = (patch) => { state = { ...state, ...patch, current: app.getVersion(), canInstall: canInstall() }; send("update", state); return state; };

  async function check(manual = false) {
    if (state.status === "downloading" || state.status === "ready") return state;
    if (manual) set({ status: "checking", error: null });
    try {
      const res = await net.fetch(`https://api.github.com/repos/${REPO}/releases/latest`, {
        headers: { Accept: "application/vnd.github+json", "User-Agent": "Shifted-Assistant-updater" },
      });
      if (!res.ok) throw new Error("GitHub answered " + res.status);
      const rel = await res.json();
      const latest = String(rel.tag_name || "").replace(/^v/, "");
      if (latest && newer(latest, app.getVersion()))
        return set({ status: "available", version: latest, notes: rel.body || "", url: rel.html_url, page: PAGE, error: null });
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
    updater.on("update-downloaded", (info) => set({ status: "ready", version: info.version || state.version, percent: 100 }));
    updater.on("error", (e) => set({ status: "error", error: String((e && e.message) || e).split("\n")[0] }));
    return updater;
  }

  async function download() {
    if (!canInstall()) return set({ status: "error", error: "This copy can't update itself. Download the new version from the page." });
    try {
      set({ status: "downloading", percent: 0, error: null });
      const u = getUpdater();
      const r = await u.checkForUpdates();
      if (!r || !r.updateInfo || !newer(r.updateInfo.version, app.getVersion())) return set({ status: "none" });
      await u.downloadUpdate();
      return state;
    } catch (e) {
      return set({ status: "error", error: String(e.message || e).split("\n")[0] });
    }
  }

  function install() {
    if (state.status !== "ready" || !updater) return false;
    beforeInstall();
    // silent install, then start the app again; tasks resume like after any restart
    setImmediate(() => updater.quitAndInstall(true, true));
    return true;
  }

  function start() {
    if (!app.isPackaged) return; // dev copies run from source
    setTimeout(() => check(false), 8000);
    setInterval(() => check(false), EVERY);
  }

  return { check, download, install, start, get state() { return { ...state, current: app.getVersion(), canInstall: canInstall() }; } };
}

module.exports = { create, newer };
