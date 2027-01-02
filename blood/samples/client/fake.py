"""A made-up daemon: python3 fake.py HOME. Says settings-changed twice a second; `ping {"n": N}` answers N letters."""
import json, os, socket, sys, threading, time

place = os.path.join(sys.argv[1], ".mailvault")
path = os.path.join(place, "mv.sock")
os.makedirs(place, exist_ok=True)
if os.path.exists(path):
    os.unlink(path)
with open(os.path.join(place, "mv.token"), "w") as f:
    f.write("made-up\n")


def serve(c):
    f = c.makefile("rwb")

    def say(o):
        f.write(json.dumps({"jsonrpc": "2.0", **o}).encode() + b"\n")
        f.flush()

    try:
        if json.loads(f.readline()).get("token") != "made-up":
            return say({"error": {"code": -32001, "message": "Authentication failed"}, "id": None})
        say({"result": {"authenticated": True}, "id": None})
        for line in f:
            q = json.loads(line)
            m, i = q["method"], q["id"]
            if m == "channel.open":
                say({"result": {"channel": True}, "id": i})
                for n in range(10**9):
                    time.sleep(0.5)
                    say({"method": "event", "params": {"name": "settings-changed", "payload": {"version": n}}})
            elif m == "ping":
                say({"result": {"pong": True, "fill": "x" * q["params"].get("n", 0)}, "id": i})
            elif m == "daemon.heartbeat":
                say({"result": {"alive": True, "version": "0.0.0", "buildId": "made-up", "pid": os.getpid()}, "id": i})
            else:
                say({"error": {"code": -32601, "message": "Unknown method: " + m}, "id": i})
    except OSError:
        pass
    finally:
        c.close()


s = socket.socket(socket.AF_UNIX)
s.bind(path)
s.listen(128)
while True:
    threading.Thread(target=serve, args=(s.accept()[0],), daemon=True).start()
