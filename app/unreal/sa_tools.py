import importlib
"""Helpers the Shifted Assistant app calls inside the Unreal Editor."""
import unreal, json, os

MARK = "@@SA@@"


def emit(obj):
    print(MARK + json.dumps(obj, default=str))


def _sub(cls):
    return unreal.get_editor_subsystem(cls)


def status():
    w = _sub(unreal.UnrealEditorSubsystem).get_editor_world()
    return {"engine": unreal.SystemLibrary.get_engine_version(),
            "project": unreal.SystemLibrary.get_game_name(),
            "project_dir": unreal.Paths.convert_relative_path_to_full(unreal.Paths.project_dir()),
            "level": w.get_path_name() if w else None,
            "playing": _sub(unreal.LevelEditorSubsystem).is_in_play_in_editor(),
            "listener": getattr(unreal, "ShiftedAssistantListenerVersion", 1)}


def list_assets(path="/Game", class_name="", name_contains=""):
    ar = unreal.AssetRegistryHelpers.get_asset_registry()
    rows = []
    for d in ar.get_assets(unreal.ARFilter(package_paths=[path], recursive_paths=True)):
        c, n = str(d.asset_class_path.asset_name), str(d.asset_name)
        if class_name and c.lower() != class_name.lower():
            continue
        if name_contains and name_contains.lower() not in n.lower():
            continue
        rows.append(f"{d.package_name}  [{c}]")
    rows.sort()
    return {"count": len(rows), "assets": rows[:800]}


def fmt_type(t):
    """EdGraphPinType -> 'bool', 'object<SoundBase>', 'Array of struct<S_FormData>'."""
    import re
    try:
        txt = t.export_text()
    except Exception:
        return "?"
    def f(key):
        m = re.search(key + r'=("([^"]*)"|[^,)]*)', txt)
        return (m.group(2) if m and m.group(2) is not None else (m.group(1) if m else "")) or ""
    cat = f("PinCategory")
    obj = f("PinSubCategoryObject")
    name = obj.rstrip("'").split(".")[-1] if obj and obj != "None" else f("PinSubCategory")
    out = cat + ("<" + name + ">" if name and name != "None" else "")
    ct = f("ContainerType")
    if ct in ("Array", "Set", "Map"):
        out = ct + " of " + out
    return out


def describe(asset_path):
    obj = unreal.load_asset(asset_path)
    if obj is None:
        return {"error": "asset not found: " + asset_path}
    info = {"path": asset_path, "class": obj.get_class().get_name()}
    if isinstance(obj, unreal.Blueprint):
        BEL = unreal.BlueprintEditorLibrary
        try:
            info["parent_class"] = BEL.get_blueprint_parent_class(obj).get_name()
        except Exception as e:
            info["parent_class"] = str(e)
        try:
            info["variables"] = [f"{v} : {fmt_type(BEL.get_member_variable_type(obj, v))}" for v in BEL.list_member_variable_names(obj)
                                 if not str(v).startswith("/Script/")]  # skip inherited engine properties
        except Exception as e:
            info["variables_error"] = str(e)
        try:
            info["graphs"] = [str(g) for g in BEL.list_graph_names(obj)]
        except Exception:
            pass
        try:
            sds = unreal.get_engine_subsystem(unreal.SubobjectDataSubsystem)
            lib = unreal.SubobjectDataBlueprintFunctionLibrary
            comps = []
            for h in sds.k2_gather_subobject_data_for_blueprint(obj):
                d = lib.get_data(h)
                o = lib.get_object(d)
                name = str(lib.get_variable_name(d))
                if name != "None":
                    comps.append(name + " : " + (o.get_class().get_name() if o else "?"))
            info["components"] = comps
        except Exception as e:
            info["components_error"] = str(e)
    elif isinstance(obj, unreal.DataTable):
        info["csv"] = unreal.DataTableFunctionLibrary.export_data_table_to_csv_string(obj)[:20000]
    else:
        props = {}
        for p in dir(obj):
            if p.startswith("_"):
                continue
            try:
                v = obj.get_editor_property(p)
                if not callable(v):
                    props[p] = str(v)[:300]
            except Exception:
                pass
        info["properties"] = props
    return info


def export_t3d(asset_path):
    obj = unreal.load_asset(asset_path)
    if obj is None:
        raise RuntimeError("asset not found: " + asset_path)
    out_dir = os.path.join(os.path.expanduser("~"), ".shifted-assistant", "exports")
    os.makedirs(out_dir, exist_ok=True)
    out = os.path.join(out_dir, asset_path.strip("/").replace("/", "__") + ".t3d")
    if os.path.exists(out):
        os.remove(out)
    t = unreal.AssetExportTask()
    t.object = obj
    t.filename = out
    t.automated = True
    t.prompt = False
    t.replace_identical = True
    t.selected = False
    t.exporter = unreal.ObjectExporterT3D()
    unreal.Exporter.run_asset_export_task(t)
    with open(out, encoding="utf-8", errors="replace") as f:
        return f.read()


def read_blueprint(asset_path, graph=None):
    import summarize, importlib
    importlib.reload(summarize)
    return summarize.summarize(export_t3d(asset_path), graph or None)


def snapshot(asset_paths):
    """Readable logic of each Blueprint, used for before/after diffs."""
    out = {}
    for p in asset_paths:
        try:
            obj = unreal.load_asset(p)
            if isinstance(obj, unreal.Blueprint):
                d = describe(p)
                head = "variables: " + ", ".join(d.get("variables", [])) + "\ncomponents: " + ", ".join(d.get("components", []))
                out[p] = head + "\n\n" + read_blueprint(p)
            elif obj is not None:
                out[p] = json.dumps(describe(p), indent=1, default=str)
            else:
                out[p] = "(asset does not exist)"
        except Exception as e:
            out[p] = "(could not read: %s)" % e
    return out


def compile_blueprints(asset_paths):
    results = {}
    for p in asset_paths:
        obj = unreal.load_asset(p)
        if not isinstance(obj, unreal.Blueprint):
            continue
        unreal.BlueprintEditorLibrary.compile_blueprint(obj)
        errs = []
        try:
            for g in unreal.BlueprintEditorLibrary.list_graphs(obj):
                ed = unreal.BlueprintGraphEditor.get_graph_editor(g)
                for n in ed.list_nodes_with_errors():
                    errs.append(f"{g.get_name()}: {n.get_node_title() if hasattr(n, 'get_node_title') else n.get_name()} - {n.get_editor_property('error_msg')}")
        except Exception as e:
            errs.append("(error scan failed: %s)" % e)
        results[p] = errs
    unreal.BlueprintEditorLibrary.refresh_all_open_blueprint_editors()
    return results


def package_files(asset_paths):
    """Absolute .uasset/.umap file path for each /Game/... asset."""
    content = unreal.Paths.convert_relative_path_to_full(unreal.Paths.project_content_dir())
    out = {}
    for p in asset_paths:
        rel = p.split(".")[0]
        if not rel.startswith("/Game/"):
            out[p] = None
            continue
        base = os.path.join(content, rel[len("/Game/"):])
        ext = ".umap" if os.path.exists(base + ".umap") else ".uasset"
        out[p] = os.path.normpath(base + ext)
    return out


def dirty_assets(asset_paths):
    res = {}
    for p in asset_paths:
        pkg = unreal.load_package(p.split(".")[0]) if hasattr(unreal, "load_package") else None
        try:
            res[p] = bool(pkg.is_dirty()) if pkg else None
        except Exception:
            res[p] = None
    return res


def save(asset_paths):
    res = {}
    for p in asset_paths:
        res[p] = bool(unreal.EditorAssetLibrary.save_asset(p.split(".")[0], only_if_is_dirty=False))
    return res


def discard(asset_paths):
    """Throw away unsaved changes by reloading the packages from disk."""
    pkgs = []
    for p in asset_paths:
        pkg = unreal.find_package(p.split(".")[0]) if hasattr(unreal, "find_package") else None
        if pkg is None:
            pkg = unreal.load_package(p.split(".")[0])
        if pkg:
            pkgs.append(pkg)
    unreal.EditorLoadingAndSavingUtils.reload_packages(pkgs)
    return {"reloaded": [p.get_name() for p in pkgs]}


def level_actors(name_contains=""):
    rows = []
    for x in _sub(unreal.EditorActorSubsystem).get_all_level_actors():
        lab = x.get_actor_label()
        if name_contains and name_contains.lower() not in lab.lower():
            continue
        l = x.get_actor_location()
        rows.append(f"{lab}  [{x.get_class().get_name()}]  ({l.x:.0f}, {l.y:.0f}, {l.z:.0f})")
    return {"count": len(rows), "actors": rows[:1000]}


def open_level(level_path):
    return {"ok": _sub(unreal.LevelEditorSubsystem).load_level(level_path)}


def play(action):
    les = _sub(unreal.LevelEditorSubsystem)
    if action == "stop":
        les.editor_request_end_play()
    elif action == "simulate":
        les.editor_play_simulate()
    else:
        les.editor_request_begin_play()
    return {"ok": True, "action": action}


def screenshot(width=1280, height=720):
    out_dir = os.path.join(os.path.expanduser("~"), ".shifted-assistant", "screenshots")
    os.makedirs(out_dir, exist_ok=True)
    import time
    path = os.path.join(out_dir, "shot_%d.png" % int(time.time()))
    unreal.AutomationLibrary.take_high_res_screenshot(width, height, path)
    return {"file": path}


def api_help(name, contains=""):
    """Methods of an unreal class (or one method's full doc) so Claude can check signatures instead of guessing."""
    parts = name.replace("unreal.", "").split(".")
    obj = getattr(unreal, parts[0], None)
    if obj is None:
        hits = [n for n in dir(unreal) if parts[0].lower() in n.lower()][:60]
        return {"error": "no unreal." + parts[0], "similar": hits}
    if len(parts) > 1:
        m = getattr(obj, parts[1], None)
        return {"name": name, "doc": (getattr(m, "__doc__", "") or "").strip()[:4000]} if m else {"error": "no " + name}
    out = []
    for a in dir(obj):
        if a.startswith("_") or (contains and contains.lower() not in a.lower()):
            continue
        doc = (getattr(getattr(obj, a, None), "__doc__", "") or "").strip().split("\n")
        out.append(a + " :: " + (doc[0][:160] if doc else ""))
    return {"name": name, "members": out[:400]}


def _layout():
    import sa_layout
    importlib.reload(sa_layout)
    return sa_layout


def graph_geometry(asset_path, graph=None):
    return _layout().geometry(asset_path, graph)


def layout_check(asset_path, graph=None, focus=None):
    return _layout().check(asset_path, graph, focus)


def layout_positions(asset_paths):
    return _layout().positions(asset_paths)


def layout_report(asset_path, focus=None):
    return _layout().report(asset_path, focus)


# ---- "Claude added this" marks: orange comment boxes around the nodes an edit added.
# They stay until a teammate clears them (app button) or deletes the box in Unreal.
CLAUDE_MARK = "Claude: "
ORANGE = unreal.LinearColor(1.0, 0.42, 0.08, 1.0)


def mark_nodes(asset_path, marks):
    """marks = {graph: {"names": [node names], "text": "edit title"}} -> {graph: comment name or error}"""
    bp = unreal.load_asset(asset_path)
    out = {}
    for g, m in marks.items():
        try:
            ed = unreal.BlueprintGraphEditor.get_graph_editor_by_name(bp, g)
            nodes = {n.get_name(): n for n in ed.list_all_nodes()}
            sel = [nodes[n] for n in m.get("names", []) if n in nodes and isinstance(nodes[n], unreal.K2Node)]
            if not sel:
                out[g] = "no nodes to mark"
                continue
            c = ed.add_comment_to_nodes(CLAUDE_MARK + str(m.get("text") or "added")[:120], sel, 40)
            c.set_editor_property("comment_color", ORANGE)
            out[g] = c.get_name()
        except Exception as e:
            out[g] = "error: %s" % e
    return out


def clear_marks(asset_paths):
    """Remove every orange "Claude:" box from these Blueprints (the nodes stay). -> {asset: boxes removed}"""
    BEL = unreal.BlueprintEditorLibrary
    out = {}
    for a in asset_paths:
        n = 0
        try:
            bp = unreal.load_asset(a)
            for g in BEL.list_graph_names(bp):
                try:
                    ed = unreal.BlueprintGraphEditor.get_graph_editor_by_name(bp, str(g))
                except Exception:
                    continue
                for c in list(ed.list_comment_nodes()):
                    if str(BEL.get_comment_text(c)).startswith(CLAUDE_MARK):
                        ed.remove_comment_node(c)
                        n += 1
        except Exception as e:
            out[a] = "error: %s" % e
            continue
        out[a] = n
    return out
