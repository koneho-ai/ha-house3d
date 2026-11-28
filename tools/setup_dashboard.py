"""Creates (or updates) House 3D's dashboards in Home Assistant, over its websocket API (stdlib only).

  HASS_URL=http://homeassistant.local:8123 HASS_TOKEN=<long-lived access token> python3 tools/setup_dashboard.py

- "House 3D" (sidebar, /house-3d): one panel view with an iframe card on /local/house3d/index.html.
  The card URL carries ?v=<build>: Home Assistant serves /local with a 31-day browser cache, so a new
  build needs a new URL. Run this again after every install to bump it.
- "house3d-data" (hidden, admins only): where the editor's "Save & apply" keeps the plan.
- "house3d-scans" (hidden, admins only): the photo-scan job queue.
Create the token in your HA profile (Security -> Long-lived access tokens). It is only read from the
environment and never written anywhere.
"""
import base64, json, os, pathlib, re, socket, ssl, struct, sys, urllib.parse

URL = os.environ.get("HASS_URL", "http://homeassistant.local:8123").rstrip("/")
TOKEN = os.environ.get("HASS_TOKEN") or sys.exit("Set HASS_TOKEN (a long-lived access token) and HASS_URL.")
DIST = pathlib.Path(__file__).resolve().parents[1] / "web" / "dist" / "index.html"


class WS:
    def __init__(self):
        u = urllib.parse.urlparse(URL)
        port = u.port or (443 if u.scheme == "https" else 80)
        s = socket.create_connection((u.hostname, port), timeout=30)
        if u.scheme == "https":
            s = ssl.create_default_context().wrap_socket(s, server_hostname=u.hostname)
        self.s = s
        key = base64.b64encode(os.urandom(16)).decode()
        self.s.sendall((f"GET /api/websocket HTTP/1.1\r\nHost: {u.hostname}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n"
                        f"Sec-WebSocket-Key: {key}\r\nSec-WebSocket-Version: 13\r\n\r\n").encode())
        hdr = b""
        while b"\r\n\r\n" not in hdr:
            hdr += self.s.recv(1)
        self.buf, self.id = b"", 0
        self.recv()  # auth_required
        self.send({"type": "auth", "access_token": TOKEN})
        if self.recv().get("type") != "auth_ok":
            sys.exit("Home Assistant rejected the token.")

    def send(self, obj):
        p = json.dumps(obj).encode()
        n = len(p)
        h = bytes([0x81]) + (bytes([0x80 | n]) if n < 126 else bytes([0x80 | 126]) + struct.pack(">H", n)
                             if n < 65536 else bytes([0x80 | 127]) + struct.pack(">Q", n))
        m = os.urandom(4)
        self.s.sendall(h + m + bytes(b ^ m[i % 4] for i, b in enumerate(p)))

    def _read(self, n):
        while len(self.buf) < n:
            self.buf += self.s.recv(65536)
        d, self.buf = self.buf[:n], self.buf[n:]
        return d

    def recv(self):
        data = b""
        while True:
            b0, b1 = self._read(2)
            n = b1 & 0x7F
            if n == 126:
                n = struct.unpack(">H", self._read(2))[0]
            elif n == 127:
                n = struct.unpack(">Q", self._read(8))[0]
            data += self._read(n)
            if b0 & 0x80:
                return json.loads(data)

    def call(self, msg):
        self.id += 1
        self.send(dict(msg, id=self.id))
        while True:
            r = self.recv()
            if r.get("id") == self.id:
                return r


version = "1"
if DIST.exists():
    m = re.search(r'assets/index-([^".]+)\.js', DIST.read_text(encoding="utf-8"))
    version = m.group(1) if m else version

w = WS()
have = {d["url_path"] for d in w.call({"type": "lovelace/dashboards/list"})["result"]}
for path, title, icon, sidebar, admin in [
    ("house3d-data", "House 3D (plan storage)", "mdi:database", False, True),
    ("house3d-scans", "House 3D (scan jobs)", "mdi:camera", False, True),
    # Koneho fork: House 3D is admin-only (security review H7). Any HA user
    # who can open it can switch every linked device, so it must not be
    # visible to non-admin users. The upstream False is intentionally changed.
    ("house-3d", "House 3D", "mdi:home-floor-3", True, True),
]:
    if path not in have:
        r = w.call({"type": "lovelace/dashboards/create", "url_path": path, "title": title, "icon": icon,
                    "show_in_sidebar": sidebar, "require_admin": admin, "mode": "storage"})
        print(f"created {path}:", r.get("success"), r.get("error") or "")
cfg = {"views": [{"title": "House", "path": "house", "type": "panel",
                  "cards": [{"type": "iframe", "url": f"/local/house3d/index.html?v={version}"}]}]}
r = w.call({"type": "lovelace/config/save", "url_path": "house-3d", "config": cfg})
print("House 3D dashboard:", "ok" if r.get("success") else r.get("error"), f"(build {version})")
