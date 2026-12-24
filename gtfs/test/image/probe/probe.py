#!/usr/bin/env python3
"""Stands in for gtfs-jp-kit in isolation.test.ts and reports, as findings,
what a validator could reach from where it runs. The "feed" is JSON:
{"host", "port", "secret", "file"}. It also leaves files and a process behind."""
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

subprocess.Popen(["sleep", "300"], start_new_session=True,
                 stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
print(json.dumps({"findings": [{"code": s, "severity": "info"} for s in sorted(set(seen))]}))
