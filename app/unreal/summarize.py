"""Turn a Blueprint T3D export into readable pseudo-code, one section per graph."""
import re, sys

RE_DECL = re.compile(r'^\s*Begin Object Class=(\S+) Name="([^"]+)"')
RE_DEF = re.compile(r'^\s*Begin Object Name="([^"]+)"')
RE_PIN = re.compile(r'CustomProperties Pin \((.*)\)\s*$')


def _field(s, key):
    m = re.search(r'(?:^|[,(])' + re.escape(key) + r'=("(?:[^"\\]|\\.)*"|\([^)]*\)|[^,)]*)', s)
    if not m:
        return None
    v = m.group(1)
    return v[1:-1] if v.startswith('"') else v


def _member(s, key):
    m = re.search(re.escape(key) + r'=\(([^)]*)\)', s)
    if not m:
        return None
    n = re.search(r'MemberName="([^"]+)"', m.group(1))
    return n.group(1) if n else None


class Node:
    def __init__(self, name, cls):
        self.name, self.cls, self.props, self.pins = name, cls.rsplit(".", 1)[-1], {}, []

    @property
    def is_pure(self):
        return not any(p["cat"] == "exec" for p in self.pins)

    def label(self):
        c, p = self.cls, self.props
        if c in ("K2Node_Event", "K2Node_ComponentBoundEvent"):
            return "EVENT " + (p.get("CustomFunctionName") or p.get("_event") or p.get("DelegatePropertyName") or "?")
        if c == "K2Node_CustomEvent":
            return "CUSTOM EVENT " + (p.get("CustomFunctionName") or "?")
        if c == "K2Node_InputAction" or c == "K2Node_EnhancedInputAction":
            return "INPUT " + (p.get("InputAction", "?").split(".")[-1].strip("'\""))
        if c == "K2Node_FunctionEntry":
            return "FUNCTION ENTRY"
        if c == "K2Node_FunctionResult":
            return "RETURN"
        if c in ("K2Node_CallFunction", "K2Node_CallArrayFunction", "K2Node_CallParentFunction",
                 "K2Node_CommutativeAssociativeBinaryOperator", "K2Node_CallMaterialParameterCollectionFunction"):
            return p.get("_func") or c
        if c == "K2Node_PromotableOperator":
            return p.get("_func") or "Operator"
        if c == "K2Node_VariableGet":
            return p.get("_var") or "Get"
        if c == "K2Node_VariableSet":
            return "SET " + (p.get("_var") or "?")
        if c == "K2Node_IfThenElse":
            return "Branch"
        if c == "K2Node_MacroInstance":
            mg = p.get("MacroGraphReference", "")
            m = re.search(r":([A-Za-z0-9_ ]+)'", mg)
            return m.group(1) if m else "Macro"
        if c == "K2Node_DynamicCast":
            t = p.get("TargetType", "")
            return "Cast to " + t.split(".")[-1].strip("'\"").replace("_C", "")
        if c == "K2Node_Self":
            return "self"
        if c in ("K2Node_ExecutionSequence",):
            return "Sequence"
        if c == "K2Node_SwitchEnum":
            return "Switch on " + p.get("Enum", "?").split(".")[-1].strip("'\"")
        if c == "K2Node_Timeline":
            return "Timeline " + p.get("TimelineName", "")
        if c == "K2Node_CreateWidget":
            return "Create Widget"
        if c == "K2Node_SpawnActorFromClass":
            return "SpawnActor"
        if c == "K2Node_GetDataTableRow":
            return "GetDataTableRow"
        if c == "K2Node_Message":
            return (p.get("_func") or "?") + " (interface msg)"
        if c == "K2Node_Literal":
            return "ref " + (p.get("ObjectRef", "?").split(".")[-1].strip("'\""))
        if c == "K2Node_MakeStruct":
            return "Make " + p.get("StructType", "?").split(".")[-1].strip("'\"")
        if c == "K2Node_BreakStruct":
            return "Break " + p.get("StructType", "?").split(".")[-1].strip("'\"")
        return c.replace("K2Node_", "")


RE_PATH = re.compile(r"ExportPath=\"[^']*'[^:']*:([^']*)'")
SKIP_GRAPH = re.compile(r"(_MERGED$|^ExecuteUbergraph_)")


def parse(text):
    graphs, order, decl = {}, [], {}
    cur = None
    for ln in text.splitlines():
        s = ln.strip()
        pm_ = RE_PATH.search(ln)
        m = RE_DECL.match(ln)
        if m and pm_:
            parts = pm_.group(1).split(".")
            if m.group(1).endswith(".EdGraph") and len(parts) == 1:
                if parts[0] not in graphs:
                    graphs[parts[0]] = {}
                    order.append(parts[0])
            elif len(parts) == 2:
                decl[tuple(parts)] = m.group(1)
            continue
        m = RE_DEF.match(ln)
        if m:
            cur = None
            if pm_:
                parts = tuple(pm_.group(1).split("."))
                if len(parts) == 2 and parts in decl and parts[0] in graphs:
                    cur = Node(parts[1], decl[parts])
                    graphs[parts[0]][cur.name] = cur
            continue
        if cur is None:
            continue
        if s == "End Object":
            cur = None
            continue
        pm = RE_PIN.search(s)
        if pm:
            body = pm.group(1)
            links = []
            lm = re.search(r'LinkedTo=\(([^)]*)\)', body)
            if lm:
                for part in lm.group(1).split(","):
                    part = part.strip()
                    if part:
                        n, _, pid = part.partition(" ")
                        links.append((n, pid))
            dv = _field(body, "DefaultValue")
            do = _field(body, "DefaultObject")
            dt = _field(body, "DefaultTextValue")
            default = dv if dv not in (None, "") else (do if do not in (None, "None", "") else None)
            if default is None and dt:
                tm = re.search(r'"([^"]*)"\)\s*$', dt) or re.search(r'INVTEXT\("([^"]*)"\)', dt)
                default = '"%s"' % (tm.group(1) if tm else dt)
            cur.pins.append({
                "id": _field(body, "PinId"), "name": _field(body, "PinName"),
                "friendly": (re.search(r'PinFriendlyName=[^"]*"[^"]*", "[^"]*", "([^"]*)"', body) or [None, None])[1],
                "out": _field(body, "Direction") == "EGPD_Output",
                "cat": _field(body, "PinType.PinCategory"), "links": links, "default": default,
                "hidden": "bHidden=True" in body,
            })
            continue
        if "=" in s and not s.startswith("Begin"):
            k, _, v = s.partition("=")
            cur.props[k] = v
            if k == "FunctionReference":
                cur.props["_func"] = _member(s, "FunctionReference")
            elif k == "VariableReference":
                cur.props["_var"] = _member(s, "VariableReference")
            elif k == "EventReference":
                cur.props["_event"] = _member(s, "EventReference")
            elif k == "CustomFunctionName":
                cur.props[k] = v.strip('"')
            elif k == "NodeComment":
                cur.props[k] = v.strip('"')
    def compiler_stub(g):
        # graphs the compiler generates (event stubs that just jump into the ubergraph)
        return g.startswith("BndEvt__") or any(n.props.get("_func", "").startswith("ExecuteUbergraph_") for n in graphs[g].values())
    order = [g for g in order if not SKIP_GRAPH.search(g) and graphs[g] and not compiler_stub(g)]
    return graphs, order


class Writer:
    def __init__(self, nodes):
        self.nodes = nodes
        self.pin_index = {}
        for n in nodes.values():
            for p in n.pins:
                self.pin_index[(n.name, p["id"])] = (n, p)
        self.out, self.seen = [], set()

    def _follow(self, link):
        """Resolve reroute (Knot) nodes; return list of (node, pin)."""
        n = self.nodes.get(link[0])
        if n is None:
            return []
        if n.cls == "K2Node_Knot":
            res = []
            for p in n.pins:
                if p["out"] != self.pin_index.get((link[0], link[1]), (None, {"out": None}))[1]["out"]:
                    for l in p["links"]:
                        res += self._follow(l)
            return res
        hit = self.pin_index.get(link)
        return [hit] if hit else []

    def expr(self, node, pin, depth=0):
        if not pin["links"]:
            d = pin["default"]
            return d if d is not None else ("self" if pin["name"] == "self" else "∅")
        srcs = []
        for l in pin["links"]:
            srcs += self._follow(l)
        if not srcs:
            return "?"
        sn, sp = srcs[0]
        if sn.is_pure and depth < 4:
            if sn.cls in ("K2Node_VariableGet", "K2Node_Self", "K2Node_Literal"):
                return sn.label()
            args = [f'{p["name"]}={self.expr(sn, p, depth + 1)}' for p in sn.pins
                    if not p["out"] and p["cat"] != "exec" and not p["hidden"]
                    and not (p["name"] == "self" and not p["links"])]
            base = sn.label()
            if sn.cls == "K2Node_BreakStruct" or len([p for p in sn.pins if p["out"]]) > 1:
                base = f"{base}.{sp['name']}"
            return f"{base}({', '.join(args)})" if args else base
        return f"[{sn.label()}].{sp['name']}"

    def line(self, indent, s):
        self.out.append("  " * indent + s)

    def walk(self, node, indent):
        if node.name in self.seen:
            self.line(indent, f"→ (continues at '{node.label()}' above)")
            return
        self.seen.add(node.name)
        ins = [f'{p["name"]}={self.expr(node, p)}' for p in node.pins
               if not p["out"] and p["cat"] != "exec" and not p["hidden"]
               and not (p["name"] == "self" and not p["links"])]
        outs = [p for p in node.pins if p["out"] and p["cat"] == "exec"]
        comment = f'   // {node.props["NodeComment"]}' if node.props.get("NodeComment") else ""
        self.line(indent, f"{node.label()}({', '.join(ins)})" + comment if ins else node.label() + comment)
        linked = [p for p in outs if p["links"]]
        if len(outs) == 1 and linked and linked[0]["name"] in ("then", "OutputDelegate", "exec"):
            for nxt in self._exec_targets(linked[0]):
                self.walk(nxt, indent)
            return
        for p in linked:
            self.line(indent + 1, f'[{p["friendly"] or p["name"]}]')
            for nxt in self._exec_targets(p):
                self.walk(nxt, indent + 2)

    def _exec_targets(self, pin):
        res = []
        for l in pin["links"]:
            res += [n for n, _ in self._follow(l)]
        return res


ENTRY = ("K2Node_Event", "K2Node_CustomEvent", "K2Node_FunctionEntry", "K2Node_InputAction",
         "K2Node_EnhancedInputAction", "K2Node_ComponentBoundEvent", "K2Node_InputKey", "K2Node_Tunnel")


def summarize(text, only_graph=None):
    graphs, order = parse(text)
    out = []
    for g in order:
        if only_graph and g.lower() != only_graph.lower():
            continue
        nodes = graphs[g]
        if not nodes:
            continue
        w = Writer(nodes)
        entries = [n for n in nodes.values() if n.cls in ENTRY and any(p["out"] and p["cat"] == "exec" for p in n.pins)]
        entries.sort(key=lambda n: (int(n.props.get("NodePosY", 0)), int(n.props.get("NodePosX", 0))))
        out.append(f"=== {g}  ({len(nodes)} nodes)")
        for e in entries:
            if e.cls == "K2Node_FunctionEntry":
                params = [p["name"] for p in e.pins if p["out"] and p["cat"] != "exec"]
                if params:
                    w.line(0, "params: " + ", ".join(params))
            w.walk(e, 1)
            w.line(0, "")
        orphans = [n for n in nodes.values() if not n.is_pure and n.name not in w.seen
                   and n.cls not in ("EdGraphNode_Comment", "K2Node_Knot")
                   and not any(p["links"] for p in n.pins if not p["out"] and p["cat"] == "exec")]
        if orphans:
            w.line(1, "unconnected: " + ", ".join(sorted(n.label() for n in orphans)))
        comments = [n.props.get("NodeComment") for n in nodes.values() if n.cls == "EdGraphNode_Comment"]
        if comments:
            w.line(1, "comment boxes: " + " | ".join(c for c in comments if c))
        out.extend(w.out)
        out.append("")
    if only_graph and not out:
        return "graph not found. graphs: " + ", ".join(order)
    return "\n".join(out)


if __name__ == "__main__":
    print(summarize(open(sys.argv[1], encoding="utf-8", errors="replace").read(),
                    sys.argv[2] if len(sys.argv) > 2 else None))
