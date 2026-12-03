# Shifted Assistant

A companion app for **Claude Code + Unreal Engine**, organized around **tasks**:

- **Sidebar:** your tasks. Each one has its own live Claude Code terminal, with a status dot (working, your turn, needs approval, done).
- **Middle:** the task's real Claude Code terminal. Type to it exactly like a normal terminal.
- **Right:** *Review* (approve or deny each proposed Unreal edit, with what, why, which assets and the exact code), *Plan* (Claude's checklist), *Changes* (before/after diffs of the Blueprint logic, plus "Copy changelist text"), and *Activity*.

Claude Code sessions you start in a normal terminal still show up under **Other sessions**, so you can approve their edits here too. **Nothing in Unreal changes until a teammate clicks Approve.**

Each person uses **their own Claude account** through Claude Code. The app never sees your login.

## Setup (once per computer)

1. **Install Claude Code** and sign in: https://claude.com/claude-code (run `claude` once, then log in).
2. **Install Shifted Assistant** from https://weird03.github.io/shifted-assistant/ (or the latest release: https://github.com/Weird03/shifted-assistant/releases/latest)
   - Windows: run `Shifted.Assistant.Setup.<version>.exe`. If SmartScreen warns you, click *More info → Run anyway* (the app isn't code-signed yet).
   - Mac: open the `.dmg` (`-arm64` for Apple silicon, the other for Intel) and drag the app to Applications. The first time, right-click the app → *Open* (it's unsigned).
3. Open Shifted Assistant and click **Set up Claude Code**. This installs the `shifted-assistant` plugin into Claude Code. Restart Claude Code afterwards.
4. Click **Open in Unreal** and pick `Shifted.uproject` the first time. Unreal opens with the assistant bridge turned on.
   - Already have Unreal open? Run the `py …/editor_listener.py` command shown when you hover the Unreal status pill, in Unreal's **Cmd** console.

Then click **New task** (⌘N / Ctrl+N) and describe what you want, e.g. *"how does the keycard door work?"* or *"make keycard doors close 3 seconds after opening"*.

## How changes work
1. Claude reads the Blueprint and explains its plan.
2. It asks to edit. A card appears in the app (and the app jumps to the front).
3. **Approve:** the change is applied in the open editor and compiled, **but not saved**. Check it in Unreal. History shows the before/after logic.
4. When you're happy, Claude asks to **save**. That's another approval. Saving checks the files out in Perforce and **refuses if a teammate has them checked out** (`.uasset` files can't be merged).
5. You submit in P4V as usual. Claude never submits.

Don't like an applied edit? In History, click **Discard unsaved changes** (it reloads the asset from disk).

## What it touches
- Nothing in the Perforce project. Unreal is launched with command-line flags (`-EnablePlugins=PythonScriptPlugin,EditorScriptingUtilities -ExecCmds="py …/editor_listener.py"`), so `Shifted.uproject` and `Config/` stay unchanged.
- Local files in `~/.shifted-assistant/`: the bridge key, settings, history, and the in-editor Python.
- Ports on **127.0.0.1 only** (this computer): 47710 (app ↔ Claude Code) and 47700 (app ↔ Unreal). Requests need a secret key and must come from this computer.

## When the app is closed
The app switches its Claude Code plugin on when it starts and off when it quits, so Claude Code sessions don't show hook errors while the app isn't running. A session that was already open when you quit the app keeps the plugin until you restart it.

## For developers
```
app/        Electron app (main.js = MCP server + hooks + approvals; renderer/ = UI; unreal/ = Python that runs inside Unreal)
plugin/     Claude Code plugin (hooks + MCP config + Blueprint-editing skill), served by .claude-plugin/marketplace.json
```
- Run from source: `cd app && npm install && npm start`
- Build: `npm run dist:mac` / `npm run dist:win` (outputs to `app/dist/`)
- Every push to `main` builds the Windows installer on a real Windows machine (GitHub Actions), installs it, and runs a smoke test at 100% and 150% display scaling: layout, finding and running Claude Code, and the Unreal launch command line. Screenshots and the installers are attached to each run.
- Smoke test locally: `SHIFTED_SMOKE=/some/folder npm start`
