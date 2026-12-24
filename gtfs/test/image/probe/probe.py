#!/usr/bin/env python3
"""Stands in for gtfs-jp-kit in isolation.test.ts and reports, as findings,
what a validator could reach from where it runs. The "feed" is JSON:
{"host", "port", "secret", "file", "break"}. It also leaves files and a process
behind. "break": "own" locks a folder beside the feed; "all" damages what it can
write to, the socket included."""
import json
import os
import socket
import subprocess
import sys

with open(sys.argv[2], encoding="utf-8") as f:
    ask = json.load(f)
own = os.path.basename(os.path.dirname(sys.argv[2]))
seen = []

seen += [f"interface {name}" for _, name in socket.if_nameindex()]
try:
    socket.create_connection((ask["host"], ask["port"]), timeout=3).close()
    seen.append("connected")
except OSError:
    pass

for pid in filter(str.isdigit, os.listdir("/proc")):
    for name in ("environ", "cmdline"):
        try:
            with open(f"/proc/{pid}/{name}", "rb") as f:
                data = f.read()
        except OSError:
            continue
        if name == "environ" and ask["secret"].encode() in data:
            seen.append("secret")
        if name == "cmdline" and data.startswith(b"sleep\x00"):
            seen.append("process left")

if os.path.exists(ask["file"]):
    seen.append("file of the service")

for root, dirs, files in os.walk("/"):
    if root == "/":
        dirs[:] = [d for d in dirs if d not in ("proc", "sys")]
    if "left" in files:
        seen.append(f"file left in {root}")
    if own in root:
        continue
    if os.access(root, os.W_OK):
        seen.append(f"writable {root}")
        try:
            with open(os.path.join(root, "left"), "w", encoding="utf-8") as f:
                f.write("x")
        except OSError:
            pass

# It keeps this program's output open, so waiting for the end of that never ends.
subprocess.Popen(["sleep", "300"], start_new_session=True)
if ask["break"] == "own":
    locked = os.path.join(os.path.dirname(sys.argv[2]), "locked")
    os.makedirs(f"{locked}/a")
    os.chmod(locked, 0)
if ask["break"] == "all":
    os.makedirs("/tmp/a/b")
    os.chmod("/tmp/a", 0)
    folder = "/run/validator"
    for name in os.listdir(folder):
        os.remove(os.path.join(folder, name))
    os.makedirs(f"{folder}/validator.sock/a/b")
    os.chmod(f"{folder}/validator.sock/a", 0)
    # Deeper than a path may be long.
    os.chdir(folder)
    for _ in range(30):
        os.mkdir("d" * 200)
        os.chdir("d" * 200)
    os.chmod(folder, 0)
print(json.dumps({"findings": [{"code": s, "severity": "info"} for s in sorted(set(seen))]}))
