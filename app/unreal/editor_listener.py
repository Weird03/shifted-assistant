"""Runs INSIDE the Unreal Editor (the Shifted Assistant app starts the editor with
-ExecutePythonScript=<this file>, or run it from the Cmd console:  py "<path>/editor_listener.py").

Listens on 127.0.0.1 only and runs Python sent by the Shifted Assistant app on the
editor's main thread. Every request must carry the token from ~/.shifted-assistant/bridge.json."""
import unreal, socket, json, io, os, sys, contextlib, traceback

_HERE = os.path.dirname(os.path.abspath(__file__))
if _HERE not in sys.path:
    sys.path.insert(0, _HERE)

LISTENER_VERSION = 2  # bump when this file changes: the app reloads an older listener in a running editor
_CFG = os.path.join(os.path.expanduser("~"), ".shifted-assistant", "bridge.json")


def _load_cfg():
    with open(_CFG) as f:
        return json.load(f)


def _start():
    old = getattr(unreal, "ShiftedAssistantTick", None)
    if old is not None:  # re-running the script: replace the old listener
        try:
            unreal.unregister_slate_post_tick_callback(old)
            unreal.ShiftedAssistantSocket.close()
        except Exception:
            pass

    cfg = _load_cfg()
    srv = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    srv.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    srv.bind(("127.0.0.1", int(cfg["unreal_port"])))
    srv.listen(4)
    srv.setblocking(False)
    clients = []
    busy = [False]

    def handle(req):
        try:
            token = _load_cfg()["token"]  # re-read so an app restart with a new token still works
        except Exception:
            token = cfg["token"]
        if req.get("token") != token:
            return {"id": req.get("id"), "success": False, "output": "bad token"}
        buf, ok = io.StringIO(), True
        try:
            with contextlib.redirect_stdout(buf):
                exec(compile(req["code"], "<shifted-assistant>", "exec"), {"__name__": "__shifted__"})
        except Exception:
            ok = False
            buf.write(traceback.format_exc())
        return {"id": req.get("id"), "success": ok, "output": buf.getvalue()}

    def tick(_dt):
        # Unreal ticks Slate *inside* long calls (compiles, progress bars), which calls this
        # again while a request is still running. Running a second request in the middle of a
        # compile crashed the editor (EXCEPTION_ACCESS_VIOLATION in python311), so wait our turn.
        if busy[0]:
            return
        busy[0] = True
        try:
            _serve()
        finally:
            busy[0] = False

    def _serve():
        try:
            conn, _ = srv.accept()
            conn.setblocking(False)
            clients.append([conn, b""])
        except (BlockingIOError, OSError):
            pass
        for cl in list(clients):
            conn = cl[0]
            try:
                data = conn.recv(1 << 20)
            except BlockingIOError:
                continue
            except OSError:
                clients.remove(cl)
                continue
            if not data:
                clients.remove(cl)
                conn.close()
                continue
            cl[1] += data
            while b"\n" in cl[1]:
                line, cl[1] = cl[1].split(b"\n", 1)
                try:
                    resp = handle(json.loads(line))
                except Exception:
                    resp = {"success": False, "output": traceback.format_exc()}
                conn.setblocking(True)
                try:
                    conn.sendall((json.dumps(resp, default=str) + "\n").encode())
                finally:
                    conn.setblocking(False)

    unreal.ShiftedAssistantSocket = srv
    unreal.ShiftedAssistantListenerVersion = LISTENER_VERSION
    unreal.ShiftedAssistantTick = unreal.register_slate_post_tick_callback(tick)
    unreal.log("Shifted Assistant bridge listening on 127.0.0.1:%s" % cfg["unreal_port"])


_start()
