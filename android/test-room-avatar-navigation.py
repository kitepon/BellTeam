"""Run against a disposable Android emulator with the BellTeam debug APK installed."""

import json
import re
import subprocess
import sys
import threading
import time
import xml.etree.ElementTree as ET
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlsplit


def message(message_id, text, sender=None):
    row = {"id": message_id, "message": text, "direction": "incoming",
           "at": "2026-11-12T00:00:00Z"}
    if sender:
        row.update(sender=sender, bot={"id": "b1", "name": "Recipient"})
    return row


class Fixture(BaseHTTPRequestHandler):
    responses = {
        "/api/session": {"authenticated": True, "authMode": "local"},
        "/api/setup": {"phase": "ready", "harnesses": [], "complete": True},
        "/api/subscription": {"subscription": {"entitled": True, "entitlementState": "active"}},
        "/api/owner": {"owner": {"name": "Owner"}},
        "/api/queue": {"items": []},
        "/api/bots": {"bots": [
            {"id": "b1", "name": "Recipient", "displayName": "Recipient"},
            {"id": "b2", "name": "Sender", "displayName": "Sender"},
        ]},
        "/api/rooms": {"rooms": [{"id": "r1", "name": "Avatar Test Room", "memberIds": ["b1", "b2"]}]},
        "/api/rooms/r1/messages": {"items": [
            message("m1", "From the sender", {"id": "b2", "name": "Sender"}),
            message("m2", "From a former member", {"id": "former", "name": "Former member"}),
        ], "has_more": False},
        "/api/bots/b2/messages": {"items": [message("dm", "Sender direct history")], "has_more": False},
    }

    def do_GET(self):
        body = self.responses.get(urlsplit(self.path).path)
        data = json.dumps(body or {}).encode()
        self.send_response(200 if body is not None else 404)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)


def main(serial):
    def adb(*args, input_text=None):
        return subprocess.run(["adb", "-s", serial, *args], input=input_text,
                              check=True, capture_output=True, text=True, timeout=30).stdout

    def screen():
        adb("shell", "uiautomator", "dump", "/data/local/tmp/bellteam-room-avatar.xml")
        return list(ET.fromstring(adb("exec-out", "cat", "/data/local/tmp/bellteam-room-avatar.xml")).iter("node"))

    def node(nodes, text, resource_id=""):
        return next((item for item in nodes if item.get("text") == text and item.get("resource-id") == resource_id), None)

    def wait_for(text):
        deadline = time.monotonic() + 25
        while time.monotonic() < deadline:
            nodes = screen()
            if (item := node(nodes, text)) is not None:
                return item
        raise AssertionError(f"Timed out waiting for {text!r}")

    def tap(item):
        left, top, right, bottom = map(int, re.findall(r"\d+", item.attrib["bounds"]))
        adb("shell", "input", "tap", str((left + right) // 2), str((top + bottom) // 2))

    app = "dev.kitepon.bellbot"
    if not re.fullmatch(r"emulator-\d+", serial):
        raise ValueError("Pass the serial of a disposable Android emulator.")
    with ThreadingHTTPServer(("127.0.0.1", 0), Fixture) as server:
        threading.Thread(target=server.serve_forever, daemon=True).start()
        port = server.server_port
        adb("reverse", f"tcp:{port}", f"tcp:{port}")
        try:
            adb("shell", "am", "force-stop", app)
            settings = json.dumps({"serverUrl": f"http://127.0.0.1:{port}/", "language": "en"})
            adb("shell", f"run-as {app} sh -c 'mkdir -p files/BellTeam && cat > files/BellTeam/settings.json'",
                input_text=settings)
            activity = adb("shell", "cmd", "package", "resolve-activity", "--brief", app).strip().splitlines()[-1]
            adb("shell", "am", "start", "-W", "-n", activity)
            tap(wait_for("Avatar Test Room"))
            wait_for("From a former member")
            room = screen()
            former = node(room, "Former member", "room-member-avatar")
            assert former is not None and former.get("enabled") == "false", "An unknown sender's avatar must be inactive"
            tap(former)
            tap(wait_for("From the sender"))
            room = screen()
            assert node(room, "Avatar Test Room") is not None, "Tapping the body must keep the room open"
            sender = node(room, "Sender", "room-member-avatar")
            assert sender is not None and sender.get("enabled") == "true", "A known sender's avatar must be active"
            tap(sender)
            wait_for("Sender direct history")
            direct = screen()
            assert node(direct, "Avatar Test Room") is None, "The DM must replace the room"
        finally:
            server.shutdown()
            adb("shell", "am", "force-stop", app)
            adb("shell", "rm", "-f", "/data/local/tmp/bellteam-room-avatar.xml")
            adb("reverse", "--remove", f"tcp:{port}")
    print("Android room avatar navigation passed")


if __name__ == "__main__":
    if len(sys.argv) != 2:
        sys.exit("Usage: python3 android/test-room-avatar-navigation.py emulator-PORT")
    main(sys.argv[1])
