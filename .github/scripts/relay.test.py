"""deploy/valhalla/relay.py: two of them in a row, as in deploy/coolify/compose.yaml."""

import http.server
import subprocess
import sys
import tempfile
import threading
import time
import unittest
import urllib.error
import urllib.request
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

RELAY = Path(__file__).resolve().parents[2] / "deploy/valhalla/relay.py"
SERVICE, DOOR = 18002, 18003


class Echo(http.server.BaseHTTPRequestHandler):
    def do_POST(self):
        body = self.rfile.read(int(self.headers["Content-Length"]))
        self.send_response(200)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, *_):
        pass


def ask(body: bytes) -> bytes:
    with urllib.request.urlopen(f"http://127.0.0.1:{DOOR}/", data=body, timeout=10) as answer:
        return answer.read()


class Relay(unittest.TestCase):
    def start(self, *args: str) -> subprocess.Popen:
        process = subprocess.Popen([sys.executable, str(RELAY), *args], stderr=subprocess.PIPE)
        self.addCleanup(process.stderr.close)
        self.addCleanup(process.wait)
        self.addCleanup(process.kill)
        time.sleep(1)
        return process

    def test_requests_pass_both(self):
        server = http.server.ThreadingHTTPServer(("127.0.0.1", SERVICE), Echo)
        threading.Thread(target=server.serve_forever, daemon=True).start()
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)
        with tempfile.TemporaryDirectory() as folder:
            socket = f"{folder}/s"
            door = self.start(f"127.0.0.1:{DOOR}", socket)
            with self.assertRaises((urllib.error.URLError, ConnectionError)):
                ask(b"too early")  # nothing behind the door yet: an error, not a wait
            inner = self.start(socket, f"127.0.0.1:{SERVICE}")

            bodies = [bytes([n]) * (n * 20_000 + 1) for n in range(40)]
            with ThreadPoolExecutor(20) as pool:
                self.assertEqual(list(pool.map(ask, bodies)), bodies)

            inner.kill()  # leaves its socket file behind, as a crash does
            inner.wait()
            with self.assertRaises((urllib.error.URLError, ConnectionError)):
                ask(b"gone")
            self.start(socket, f"127.0.0.1:{SERVICE}")
            self.assertEqual(ask(b"back"), b"back")
            door.kill()
            door.wait()
            self.assertEqual(door.stderr.read(), b"")  # no traces of connections in the log


if __name__ == "__main__":
    unittest.main()
