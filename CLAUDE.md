# Shifted Assistant: notes for Claude

Electron companion app plus a Claude Code plugin. It lets the Shifted team (a UE 5.8 Blueprint game in Perforce) run Claude tasks, see what they do, and approve every Unreal edit. **The team uses it mainly on Windows.**

## Layout
- `app/main.js` holds:
  - the window;
  - a local HTTP server on 127.0.0.1:47710, which takes Claude Code's hooks at `/hook/*` and serves the MCP tools at `/mcp`;
  - approval cards (`requestApproval`), history, sessions;
  - launching Unreal, and setup (`claude plugin` install/enable).
- `app/tasks.js`: task terminals (node-pty runs `claude`), saved in `~/.shifted-assistant`.
- `app/updater.js`: one-click updates. The installed Windows app uses electron-updater; the Mac app and the portable .exe are swapped in place by a script.
- `app/renderer/`: the UI (`renderer.js`, `index.html`, `style.css`). `app/preload.js` holds the IPC channels.
- `app/unreal/`: Python that runs inside the Unreal Editor (`editor_listener.py`). Unreal ticks Slate inside long calls (compiles, progress bars), so the listener must never run a request inside another one (that crashed the editor). Bump `LISTENER_VERSION` when the listener changes: the app re-runs it in an already-open editor.
- `app/smoke.js`: an automated smoke test that runs when `SHIFTED_SMOKE=<dir>` is set (used by CI).
- `plugin/`: the Claude Code plugin. `hooks/hooks.json` sends HTTP hooks to the app; the PreToolUse hook for unreal_edit/save/discard waits for approval. `.mcp.json` points at the app's `/mcp`. `skills/unreal-blueprints`.
- `docs/index.html` is the GitHub Pages download page. Keep it identical to `releases/index.html`.

## Run and test
- Dev: `cd app && npm ci && npx electron .`
- Windows CI (`.github/workflows/windows.yml`) runs on every push to main: it builds, installs silently, smoke-tests at 100% and 150% scaling, and checks reinstall after quit and after a crash. `upgrade.yml` (run by hand) tests upgrading from older releases.
- Windows-specific things that have broken before:
  - spawning paths that contain spaces;
  - the caption buttons covering the UI (`titleBarOverlay`);
  - NSIS "cannot be closed";
  - the broken uninstallers in 0.2.0 and 0.3.0;
  - Ctrl vs Cmd.

  Test on Windows, not just the Mac.

## Release (version X.Y.Z)
1. Bump `app/package.json` **and `plugin/.claude-plugin/plugin.json` to the same version** (the app runs `claude plugin update` when they differ from the installed plugin; CI refuses a mismatch), commit, push, then `git tag vX.Y.Z && git push origin vX.Y.Z`. CI attaches the Windows files to a draft release.
2. On the Mac: `cd app && npm run dist:mac`, then `scripts/release-mac.sh X.Y.Z`.
3. Publish the release with notes, then add the version to `releases/index.html` and copy it to `docs/index.html`.
- Never ship Windows builds made on the Mac: their uninstaller is broken.

## Rules
- The repo is public. Commit as `80798688+Weird03@users.noreply.github.com` (already set in the local git config), and never commit personal emails, names or paths.
- The Shifted game is in Perforce. Don't check out or submit anything there unless asked.
