"""Blueprint graph layout for Shifted Assistant edits.

tidy(asset_path, graph)          : full auto-layout of one graph (use for function graphs)
place_clear(asset_path, graph, names) : move only the given nodes so they don't overlap anything (use in big EventGraphs)
overlaps(asset_path, graph)      : list overlapping node pairs (for checking)

The graph structure comes from the T3D export (summarize.parse), so it knows every
exec/data link; positions are written back with BlueprintEditorLibrary.set_node_pos."""
import unreal, importlib

BEL = unreal.BlueprintEditorLibrary
GE = unreal.BlueprintGraphEditor
GAP_X, GAP_Y, PURE_GAP = 110, 90, 40


def _parse(asset_path, graph):
    import summarize, sa_tools
    importlib.reload(summarize)
    graphs, _ = summarize.parse(sa_tools.export_t3d(asset_path))
    if graph not in graphs:
        raise RuntimeError("graph %r not found; graphs: %s" % (graph, list(graphs)))
    return graphs[graph]


def _ue_nodes(asset_path, graph):
    bp = unreal.load_asset(asset_path)
    ed = GE.get_graph_editor_by_name(bp, graph)
    return bp, ed, {n.get_name(): n for n in ed.list_all_nodes()}


import re as _re

COMPACT_FUNCS = _re.compile(r"^(EqualEqual|NotEqual|Not_Pre|BooleanAND|BooleanOR|BooleanXOR|BooleanNAND|Add_|Subtract_|Multiply_|Divide_|"
                            r"Less_|LessEqual_|Greater_|GreaterEqual_|Percent_|Negate|Abs|Conv_|Concat_|And_|Or_|Xor_)")


def _spaced(name):
    name = name.strip('"')
    name = _re.sub(r"^(K2_|BP_)", "", name)
    return _re.sub(r"(?<=[a-z0-9])(?=[A-Z])|(?<=[A-Z])(?=[A-Z][a-z])", " ", name).replace("_", " ").strip()


def title(pnode):
    """The title Unreal draws on the node (close enough for sizing and messages)."""
    c, p = pnode.cls, pnode.props
    if c == "K2Node_ComponentBoundEvent":
        return "%s (%s)" % (_spaced(p.get("DelegatePropertyName", "Event")), p.get("ComponentPropertyName", "?").strip('"'))
    if c == "K2Node_Event":
        return "Event " + _spaced(_re.sub(r"^Receive", "", p.get("_event") or p.get("CustomFunctionName") or "?"))
    if c == "K2Node_CustomEvent":
        return _spaced(p.get("CustomFunctionName") or "Custom Event")
    if c in ("K2Node_CallFunction", "K2Node_CallArrayFunction", "K2Node_CallParentFunction",
             "K2Node_CommutativeAssociativeBinaryOperator", "K2Node_PromotableOperator", "K2Node_Message"):
        return _spaced(p.get("_func") or c.replace("K2Node_", ""))
    if c == "K2Node_VariableGet":
        return _spaced(p.get("_var") or "Get")
    if c == "K2Node_VariableSet":
        return "SET"
    return pnode.label()


def _compact(pnode):
    if pnode.cls in ("K2Node_CommutativeAssociativeBinaryOperator", "K2Node_PromotableOperator"):
        return True
    return pnode.cls == "K2Node_CallFunction" and bool(COMPACT_FUNCS.match(pnode.props.get("_func", "")))


def _pin_w(p):
    label = "" if p["cat"] == "exec" and p["name"] in ("execute", "then", "OutputDelegate") else str(p.get("friendly") or _spaced(p["name"] or ""))
    if p["name"] == "self":
        label = "Target"
    if p["name"] == "ReturnValue":
        label = "Return Value"
    w = 30 + 6.5 * len(label)
    if p["default"] is not None and not p["out"] and not p["links"] and p["cat"] not in ("exec", "object", "class", "struct"):
        w += 24 if p["cat"] == "bool" else 60
    return w


def _rows_pins(pnode):
    vis = [p for p in pnode.pins if not p["hidden"]]
    # an event's delegate pin sits in the header, not on its own row
    vis = [p for p in vis if not (p["cat"] == "delegate" and pnode.cls in ("K2Node_Event", "K2Node_CustomEvent", "K2Node_ComponentBoundEvent"))]
    return [p for p in vis if not p["out"]], [p for p in vis if p["out"]]


def _size(ue_node, pnode):
    """Size of the node as Unreal draws it at 1:1 zoom, estimated from its title and pins (checked against
    the real editor). Unreal's own get_node_size only guesses from the pin count, so it isn't used."""
    ins, outs = _rows_pins(pnode)
    rows = max(len(ins), len(outs), 1)
    c = pnode.cls
    if c == "K2Node_Knot":
        return 42, 24
    if c == "K2Node_VariableGet":
        return 48 + 7 * len(title(pnode)), 32
    if c == "K2Node_Self":
        return 80, 32
    if _compact(pnode):
        conv = pnode.props.get("_func", "").startswith("Conv_")
        return (70 if conv else 150), 16 + 24 * rows
    lw = max([_pin_w(p) for p in ins] or [0])
    rw = max([_pin_w(p) for p in outs] or [0])
    w = max(7 * len(title(pnode)) + 56, lw + rw + 24)
    # calls into the project's own Blueprints/libraries get a "Target is <class>" line under the title
    sub = 0
    m = _re.search(r"MemberParent=[^']*'/Game/[^']*\.([A-Za-z0-9_]+?)(?:_C)?'", pnode.props.get("FunctionReference", ""))
    if c in ("K2Node_CallFunction", "K2Node_Message") and m:
        sub = 16
        w = max(w, 6.5 * len("Target is " + _spaced(m.group(1))) + 64)
    h = 34 + sub + 26 * rows + 10
    return int(min(max(w, 110), 640)), int(h)


def _link_targets(nodes, pin):
    out = []
    for (n, pid) in pin["links"]:
        t = nodes.get(n)
        if t is None:
            continue
        if t.cls == "K2Node_Knot":  # follow reroutes in the same direction
            out.append(t)
            for p in t.pins:
                if p["out"] == pin["out"]:
                    out += _link_targets(nodes, p)
        else:
            out.append(t)
    return out


def tidy(asset_path, graph, origin=None):
    """Lay out a whole graph: exec flow left->right, branches on new rows below,
    pure inputs stacked under the node that uses them. Rebuilds comment boxes."""
    pg = _parse(asset_path, graph)
    bp, ed, ue = _ue_nodes(asset_path, graph)

    # comments: remember their text + members, then delete (rebuilt at the end)
    comments = []
    for c in list(ed.list_comment_nodes()):
        members = [m.get_name() for m in BEL.get_nodes_in_comment(c)]
        try:
            color = c.get_editor_property("comment_color")
        except Exception:
            color = None
        comments.append((str(BEL.get_comment_text(c)), members, color))
    for c in list(ed.list_comment_nodes()):
        ed.remove_comment_node(c)

    nodes = {k: v for k, v in pg.items() if v.cls != "EdGraphNode_Comment" and k in ue}
    size = {k: _size(ue[k], v) for k, v in nodes.items()}
    pos = {}
    bottom = [0]

    def exec_outs(n):
        return [p for p in n.pins if p["out"] and p["cat"] == "exec" and p["links"]]

    def data_inputs(n):
        res = []
        for p in n.pins:
            if p["out"] or p["cat"] == "exec" or not p["links"]:
                continue
            for t in _link_targets(nodes, p):
                if t.is_pure and t.name not in pos:
                    res.append(t)
        return res

    def place_pure(consumer, x_right, y_top):
        """Stack pure inputs under/left of the consumer. Returns bottom y."""
        y = y_top
        for d in data_inputs(consumer):
            if d.name in pos:
                continue
            w, h = size[d.name]
            pos[d.name] = (x_right - w, y)
            sub_bottom = place_pure(d, x_right - w - PURE_GAP, y)
            y = max(y + h, sub_bottom) + PURE_GAP
        bottom[0] = max(bottom[0], y)
        return y

    def place(n, x, y):
        if n.name in pos:
            return
        w, h = size[n.name]
        pos[n.name] = (x, y)
        bottom[0] = max(bottom[0], y + h)
        place_pure(n, x + w, y + h + PURE_GAP)
        first = True
        for p in exec_outs(n):
            for t in _link_targets(nodes, p):
                if t.cls == "K2Node_Knot" or t.name in pos:
                    continue
                if first:
                    place(t, x + w + GAP_X, y)
                    first = False
                else:
                    place(t, x + w + GAP_X, bottom[0] + GAP_Y)

    import summarize
    entries = [n for n in nodes.values() if n.cls in summarize.ENTRY]
    entries.sort(key=lambda n: (int(n.props.get("NodePosY", 0)), int(n.props.get("NodePosX", 0))))
    ox, oy = origin if origin else (min([int(n.props.get("NodePosX", 0)) for n in entries] or [0]),
                                    min([int(n.props.get("NodePosY", 0)) for n in entries] or [0]))
    for e in entries:
        place(e, ox, oy if e is entries[0] else bottom[0] + GAP_Y * 2)
    # anything not reached (unconnected or exec knots) goes below
    leftovers = [n for n in nodes.values() if n.name not in pos]
    x = ox
    for n in leftovers:
        w, h = size[n.name]
        pos[n.name] = (x, bottom[0] + GAP_Y)
        x += w + GAP_X

    for name, (x, y) in pos.items():
        BEL.set_node_pos(ue[name], unreal.IntPoint(int(round(x / 16.0) * 16), int(round(y / 16.0) * 16)))

    for text, members, color in comments:
        ms = [ue[m] for m in members if m in ue]
        if ms:
            c = ed.add_comment_to_nodes(text, ms, 40)
            if c and color is not None:
                c.set_editor_property("comment_color", color)  # keeps orange "Claude:" boxes orange
    return {"placed": len(pos), "comments": len(comments), "overlaps": overlaps(asset_path, graph)}


def _boxes(asset_path, graph):
    pg = _parse(asset_path, graph)
    bp, ed, ue = _ue_nodes(asset_path, graph)
    boxes = {}
    for name, n in pg.items():
        if name not in ue or n.cls == "EdGraphNode_Comment":
            continue
        p = BEL.get_node_pos(ue[name])
        w, h = _size(ue[name], n)
        boxes[name] = (p.x, p.y, w, h, n.label())
    return boxes, ue


def overlaps(asset_path, graph):
    boxes, _ = _boxes(asset_path, graph)
    names = list(boxes)
    hits = []
    for i, a in enumerate(names):
        ax, ay, aw, ah, al = boxes[a]
        for b in names[i + 1:]:
            bx, by, bw, bh, bl = boxes[b]
            if ax < bx + bw and bx < ax + aw and ay < by + bh and by < ay + ah:
                hits.append(f"{al} <-> {bl}")
    return hits


def place_clear(asset_path, graph, node_names, step=32):
    """Push the given nodes down until they don't overlap any other node."""
    boxes, ue = _boxes(asset_path, graph)
    moved = []
    for name in node_names:
        if name not in boxes:
            continue
        x, y, w, h, label = boxes[name]
        others = [b for k, b in boxes.items() if k != name]
        tries = 0
        while any(x < bx + bw + 20 and bx < x + w + 20 and y < by + bh + 20 and by < y + h + 20 for bx, by, bw, bh, _ in others) and tries < 200:
            y += step
            tries += 1
        if tries:
            BEL.set_node_pos(ue[name], unreal.IntPoint(int(x), int(y)))
            boxes[name] = (x, y, w, h, label)
            moved.append(label)
    return moved


# ------------------------------------------------------------------ geometry + layout check
HEADER = 34   # px from a node's top to its first pin row
ROW = 26      # px per pin row


def _kind(n):
    import summarize
    if n.cls in summarize.ENTRY:
        return "event"
    if n.cls == "K2Node_Knot":
        return "knot"
    if n.cls == "K2Node_VariableGet":
        return "var"
    if n.is_pure:
        return "pure"
    if n.cls in ("K2Node_IfThenElse", "K2Node_ExecutionSequence", "K2Node_MacroInstance", "K2Node_SwitchEnum",
                 "K2Node_SwitchInteger", "K2Node_SwitchString", "K2Node_SwitchName"):
        return "flow"
    return "call"


def geometry(asset_path, graph=None):
    """Every node box, wire and comment box of a Blueprint's graphs (or one graph), in graph pixels."""
    import summarize, sa_tools
    importlib.reload(summarize)
    graphs, order = summarize.parse(sa_tools.export_t3d(asset_path))
    bp = unreal.load_asset(asset_path)
    out = {}
    for g in order:
        if graph and g != graph:
            continue
        try:
            ue = {n.get_name(): n for n in GE.get_graph_editor_by_name(bp, g).list_all_nodes()}
        except Exception:
            ue = {}
        nodes, comments, links = [], [], []
        pins_of = {}
        for name, n in graphs[g].items():
            p = n.props
            x, y = int(p.get("NodePosX", 0)), int(p.get("NodePosY", 0))
            if n.cls == "EdGraphNode_Comment":
                comments.append({"name": name, "text": p.get("NodeComment", ""), "claude": str(p.get("NodeComment", "")).startswith("Claude: "), "x": x, "y": y,
                                 "w": int(p.get("NodeWidth", 400)), "h": int(p.get("NodeHeight", 100))})
                continue
            if name in ue:
                w, h = _size(ue[name], n)
            else:
                w, h = _size(None, n)
            ins, outs = _rows_pins(n)
            for i, q in enumerate(ins):
                pins_of[(name, q["id"])] = ("in", i)
            for i, q in enumerate(outs):
                pins_of[(name, q["id"])] = ("out", i)
            nodes.append({"name": name, "label": title(n), "kind": _kind(n), "x": x, "y": y, "w": w, "h": h,
                          "ins": [q["cat"] for q in ins], "outs": [q["cat"] for q in outs],
                          "linked": any(q["links"] for q in n.pins)})
        for name, n in graphs[g].items():
            for q in n.pins:
                if not q["out"] or (name, q["id"]) not in pins_of:
                    continue
                for (tn, tid) in q["links"]:
                    t = pins_of.get((tn, tid))
                    if t:
                        links.append({"from": name, "fi": pins_of[(name, q["id"])][1], "to": tn, "ti": t[1], "cat": q["cat"]})
        out[g] = {"nodes": nodes, "comments": comments, "links": links}
    return out


def _anchor(n, side, i):
    if n["kind"] in ("knot", "var") or not (n["outs"] if side == "out" else n["ins"]):
        return (n["x"] + (n["w"] if side == "out" else 0), n["y"] + n["h"] / 2)
    y = n["y"] + (HEADER if n["kind"] != "pure" or n["h"] > 60 else 12) + ROW * i + ROW / 2
    return (n["x"] + (n["w"] if side == "out" else 0), min(y, n["y"] + n["h"] - 6))


def _seg_hits_box(a, b, box, pad=6):
    """Does the straight wire a->b pass through the box (x, y, w, h)?"""
    x0, y0, w, h = box[0] + pad, box[1] + pad, box[2] - 2 * pad, box[3] - 2 * pad
    if w <= 0 or h <= 0:
        return False
    steps = int(max(abs(b[0] - a[0]), abs(b[1] - a[1])) / 8) + 1
    for s in range(1, steps):
        t = s / steps
        px, py = a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t
        if x0 < px < x0 + w and y0 < py < y0 + h:
            return True
    return False


def check_graph(gm):
    """Layout problems in one graph's geometry. Each: {kind, nodes, text}."""
    nodes = {n["name"]: n for n in gm["nodes"]}
    probs = []
    names = list(nodes)
    for i, a in enumerate(names):
        A = nodes[a]
        for b in names[i + 1:]:
            B = nodes[b]
            ix = min(A["x"] + A["w"], B["x"] + B["w"]) - max(A["x"], B["x"])
            iy = min(A["y"] + A["h"], B["y"] + B["h"]) - max(A["y"], B["y"])
            if ix > 8 and iy > 8:
                probs.append({"kind": "overlap", "nodes": [a, b], "text": "'%s' overlaps '%s'" % (A["label"], B["label"])})
    for L in gm["links"]:
        A, B = nodes.get(L["from"]), nodes.get(L["to"])
        if not A or not B:
            continue
        pa, pb = _anchor(A, "out", L["fi"]), _anchor(B, "in", L["ti"])
        if L["cat"] == "exec" and pb[0] < pa[0] - 40 and B["kind"] != "knot" and A["kind"] != "knot":
            probs.append({"kind": "backward", "nodes": [A["name"], B["name"]],
                          "text": "exec wire runs right-to-left: '%s' -> '%s' (put the next step to the right)" % (A["label"], B["label"])})
        if abs(pb[0] - pa[0]) > 2200 or abs(pb[1] - pa[1]) > 1100:
            probs.append({"kind": "far", "nodes": [A["name"], B["name"]],
                          "text": "'%s' and '%s' are far apart (%d px wire); move them closer or add a reroute" % (A["label"], B["label"], int(((pb[0]-pa[0])**2 + (pb[1]-pa[1])**2) ** 0.5))})
        for C in nodes.values():
            if C["name"] in (A["name"], B["name"]) or C["kind"] == "knot":
                continue
            if _seg_hits_box(pa, pb, (C["x"], C["y"], C["w"], C["h"])):
                probs.append({"kind": "behind", "nodes": [A["name"], B["name"], C["name"]],
                              "text": "wire '%s' -> '%s' passes behind '%s'" % (A["label"], B["label"], C["label"])})
                break
    for c in gm["comments"]:
        for n in nodes.values():
            ix = min(n["x"] + n["w"], c["x"] + c["w"]) - max(n["x"], c["x"])
            iy = min(n["y"] + n["h"], c["y"] + c["h"]) - max(n["y"], c["y"])
            if ix > 0 and iy > 0 and ix * iy < n["w"] * n["h"] * 0.9:
                probs.append({"kind": "comment", "nodes": [n["name"]],
                              "text": "'%s' sticks out of comment box '%s'" % (n["label"], (c["text"] or "")[:40])})
    for n in nodes.values():
        if not n["linked"] and n["kind"] not in ("event",):
            probs.append({"kind": "unconnected", "nodes": [n["name"]], "text": "'%s' isn't connected to anything" % n["label"]})
    return probs


def check(asset_path, graph=None, focus=None):
    """Layout problems per graph. focus = {graph: [node names]} keeps only problems touching those nodes."""
    geo = geometry(asset_path, graph)
    res = {}
    for g, gm in geo.items():
        probs = check_graph(gm)
        if focus is not None:
            keep = set(focus.get(g) or [])
            if g not in focus:
                continue
            probs = [p for p in probs if keep & set(p["nodes"])]
        res[g] = probs
    return res


def positions(asset_paths):
    """{asset: {graph: {node: [x, y]}}} - cheap fingerprint used to see what an edit moved or added."""
    out = {}
    for a in asset_paths:
        try:
            geo = geometry(a)
        except Exception:
            continue
        out[a] = {g: {n["name"]: [n["x"], n["y"]] for n in gm["nodes"]} for g, gm in geo.items()}
    return out


def report(asset_path, focus=None):
    """Geometry + problems per graph in one pass. focus = {graph: [node names]} keeps those graphs and the
    problems that involve those nodes (pre-existing mess elsewhere is left alone)."""
    geo = geometry(asset_path)
    out = {}
    for g, gm in geo.items():
        if focus is not None and g not in focus:
            continue
        probs = check_graph(gm)
        if focus is not None:
            keep = set(focus[g])
            probs = [p for p in probs if keep & set(p["nodes"])]
        out[g] = {"geo": gm, "problems": probs}
    return out
