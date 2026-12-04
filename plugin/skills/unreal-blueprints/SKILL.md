---
name: unreal-blueprints
description: Use when the user asks about or wants changes to their Unreal Engine project (Blueprints, levels, assets, data tables, widgets) and the shifted-assistant "unreal" MCP tools are available. Covers reading Blueprint logic, making approved edits with the UE 5.8 Python API, and saving through Perforce.
---

# Working in the Unreal project through Shifted Assistant

A teammate watches everything you do in the Shifted Assistant app. **Every edit, save, and discard needs their approval** in that app. Reading never does.

## Reading first
- Call `unreal_status`. If it isn't connected, tell the user to click **Open in Unreal** in Shifted Assistant. Don't try to work around it.
- Find assets with `unreal_list_assets` (filter by `class_name` or `name_contains`).
- Use `unreal_describe_asset` for variables, components, and graph names. Use `unreal_read_blueprint` for the logic. Pass `graph` to read one graph of a big Blueprint.
- Asset paths look like `/Game/Gameplay/Doors/BP_KeycardDoor` (no `.uasset`). Folder typos in this project are real paths. Don't "fix" them.

## Making a change (`unreal_edit`)
1. Read the Blueprint and explain your plan in chat before calling the tool.
2. Make one logical change per call. Fill in `title`, `why`, and `changes` so a teammate can approve it at a glance. Write `changes` as `+` (added), `-` (removed), and `~` (changed) lines, and say where each one goes, e.g. `+ Delay(3.0) after SetOpenState(true) in EventGraph > Interact`.
3. List every asset you touch in `asset_paths`, so the app can show the before/after logic diff.
4. If you're denied, read the reason. Don't resend the same change: ask, or adjust.
5. The tool compiles the Blueprints and returns compile errors plus a logic diff. Check them. If something broke, propose a fix as a new edit.
6. Edits are not saved. Ask the user to look at them in the editor. Call `unreal_save` only when they say so. `unreal_save` checks files out in Perforce and refuses if a teammate has them checked out. Never submit: the user submits in P4V.

## UE 5.8 Python API for Blueprint graphs (verified in this engine)
```python
import unreal
bp  = unreal.load_asset("/Game/Path/BP_Name")
BEL = unreal.BlueprintEditorLibrary
GE  = unreal.BlueprintGraphEditor
PIN = unreal.BlueprintGraphPinLibrary

# variables / functions / events
BEL.add_member_variable(bp, "CloseDelay", BEL.get_basic_type_by_name("real"))  # check signature with help()
BEL.list_member_variable_names(bp); BEL.list_graph_names(bp); BEL.list_events(bp)
BEL.add_function_graph(bp, "MyFunc")
ev = BEL.add_event_override(bp, "ReceiveBeginPlay", unreal.IntPoint(0, 0))   # position is required

# graph editing
ed   = GE.get_graph_editor_by_name(bp, "EventGraph")
node = ed.add_call_function_node("/Script/Engine.KismetSystemLibrary:Delay")
br   = ed.add_branch_node()
get  = ed.add_get_member_variable_node("IsUnlocked")
ev   = ed.find_event_node("ReceiveBeginPlay")
n2   = ed.create_node_from_name("EventDispatchers|BindEventtoOnAudioFinished", unreal.Vector2D(x, y), [])  # Vector2D here
BEL.set_node_pos(node, unreal.IntPoint(x, y))     # ONE IntPoint, not x, y. Only K2Nodes (not comment boxes)
p = BEL.get_node_pos(node); p.x, p.y              # IntPoint
ed.list_nodes_of_class(unreal.K2Node_CustomEvent) # find nodes by class
ed.remove_nodes([n1, n2])                          # returns None: check the nodes are really gone afterwards
for c in list(ed.list_comment_nodes()): BEL.get_comment_text(c), BEL.get_nodes_in_comment(c)
ed.remove_comment_node(c)
# pins: BEL.find_execute_pin(node), find_then_pin, find_input_pin(node, "Duration"), find_output_pin, find_condition_pin
PIN.try_create_connection(pin_a, pin_b); PIN.break_pin_links(pin)
ed.add_comment_to_nodes("What this does", [node, br])   # label new logic
BEL.compile_blueprint(bp)
```
- Not sure of a signature? Run `help(unreal.BlueprintGraphEditor.add_call_function_node)` in a small read-only `unreal_edit`, or list with `dir()`. Better still, explain that you're checking the API, since every call needs approval.
- Leave new nodes positioned and commented so the graph stays readable for the team.
- Don't call `unreal.EditorAssetLibrary.save_asset` in `unreal_edit` code. Saving goes through `unreal_save`.
- The project uses Paper2D/PaperZD (flipbooks, tilemaps) and Enhanced Input (IA_*, IMC_Main).

## Orange "Claude:" boxes and change notes (automatic, mandatory)
- After every edit, the app wraps each node you added in an orange comment box labelled `Claude: <your edit title>`, so teammates can see what Claude added. You don't add these yourself, and you never delete, rename or recolor a `Claude:` box. Only a teammate clears them, with the app's "Clear Claude marks" button. Your own descriptive comments are still welcome (normal color).
- Write a clear edit `title`, because it becomes the label on the orange box.
- Every `unreal_save` also writes a note to `ClaudeChanges/<date>_<user>_<title>.md` at the project root: each edit's title, why, change lines and logic diff, who approved it, and the task. The app adds the note to the same Perforce changelist. If the note can't be written, the save is refused. Mention the note to the user when you save.
- Removed nodes can't be marked in the graph, so list every removal as a `-` line in `changes`, because that's how teammates find out.

## When an edit fails (read the first line of every result)
Every `unreal_edit` result starts with a verdict. Anything but "Applied" comes back as a tool error. Never tell the user an edit worked unless the verdict says "Applied".
- **EDIT FAILED**: the Python raised an error partway. The changes made before the error are still in the editor. The logic diff shows them. Clean those up (or include them) in your next edit, and check the failing call with `unreal_api_help` before retrying.
- **NO CHANGE DETECTED**: the code ran, but nothing in the Blueprint changed. Unreal often logs an error and returns None instead of raising. Read the Unreal log section, find out why, and don't report success.
- **APPLIED, BUT UNREAL LOGGED ERRORS**: some calls failed quietly. Check each part of your change in the diff.
- **DOESN'T COMPILE**: fix the compile errors first.
- Mistakes this project has already hit (don't repeat them): `set_node_pos(node, x, y)` (it takes one IntPoint); `create_node_from_name` with an IntPoint (it takes a Vector2D); `add_event_override` without a position; `get_node_pos`/`set_node_pos` on comment boxes (K2Nodes only); reading `graph.nodes` (protected); `ed.get_nodes()` (doesn't exist); `unreal.NodeEnabledState` (doesn't exist).
- Write edit code to check its own work: after removing or connecting something, print whether it really happened (e.g. list the remaining node names) so the output proves it.

## Keep graphs tidy (teammates read these) - layout is checked on every edit
- Never place nodes with guessed fixed offsets. After wiring, lay out with `import sa_layout`:
  - small function graphs: `sa_layout.tidy(asset, graph)` (exec row left→right, inputs under their node, comments rebuilt)
  - big EventGraphs: only move your new nodes with `sa_layout.place_clear(asset, graph, [node names])`
- Every `unreal_edit` result ends with a **LAYOUT CHECK** of the nodes that edit added or moved, plus a picture of the graph (your nodes outlined orange, problems numbered in red). Look at the picture. If it lists problems (overlaps, wires hidden behind nodes, exec flowing right-to-left, nodes far apart, nodes sticking out of a comment box, unconnected nodes), fix them with another `unreal_edit` **before** telling the user you're done, and say what the final check showed.
- `unreal_layout_check(asset_path, graph)` shows any graph's layout the same way (read-only) - use it before editing a crowded graph to find free space, and after layout fixes.
- Don't rearrange a teammate's existing nodes to fix problems you didn't cause; mention them instead.
- Node sizes come from sa_layout's estimate of how Unreal draws each node (`get_node_size` is only Unreal's pin-count guess). The picture is a close map, not a screenshot.
- `get_node_pos`/`set_node_pos` take K2Nodes and `unreal.IntPoint`; `create_node_from_name` takes `unreal.Vector2D`. Comment boxes can't be positioned from Python: rebuild them with `add_comment_to_nodes(text, nodes, padding)`.
- Unsure of an API? `unreal_api_help` lists real signatures from this editor - check instead of guessing.

## Screenshots from the user
The user can paste, drop or snip screenshots into the task; they arrive as image attachments (or file paths you can Read). Use them - e.g. a screenshot of a graph shows the real layout.
