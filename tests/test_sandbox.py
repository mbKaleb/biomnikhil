"""The worker's network control: the allowlist, the egress proxy, and on
macOS the sandbox that holds a process to the proxy."""
import http.server
import socket
import subprocess
import sys
import threading

import pytest
import requests

from app.services import sandbox


class Hello(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        body = b"hello from upstream"
        self.send_response(200)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, *args):
        pass


@pytest.fixture
def upstream():
    server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Hello)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    yield server.server_address[1]
    server.shutdown()
    server.server_close()


@pytest.fixture
def proxy(upstream):
    blocked = []

    def on_blocked(host, port, reason):
        blocked.append((host, port, reason))

    proxy = sandbox.EgressProxy(
        ["127.0.0.1"], on_blocked, allow_private=True, ports=(upstream,),
    )
    proxy.start()
    proxy.blocked = blocked
    yield proxy
    proxy.stop()


def test_host_patterns():
    patterns = ["rest.uniprot.org", "*.ebi.ac.uk"]
    assert sandbox.host_allowed("rest.uniprot.org", patterns)
    assert sandbox.host_allowed("REST.uniprot.org.", patterns)
    assert sandbox.host_allowed("alphafold.ebi.ac.uk", patterns)
    assert not sandbox.host_allowed("ebi.ac.uk", patterns)
    assert not sandbox.host_allowed("uniprot.org", patterns)
    assert not sandbox.host_allowed("rest.uniprot.org.evil.com", patterns)
    assert not sandbox.host_allowed("notebi.ac.uk", patterns)


def test_allowlist_file(tmp_path):
    path = tmp_path / "hosts.txt"
    path.write_text("# a comment\n\npypi.org  # inline\n*.EBI.ac.uk\n")
    assert sandbox.load_allowed_hosts(path) == ["pypi.org", "*.ebi.ac.uk"]
    assert sandbox.load_allowed_hosts(tmp_path / "missing.txt") == []


def test_shipped_allowlist_parses():
    patterns = sandbox.load_allowed_hosts()
    assert "pypi.org" in patterns
    assert "github.com" not in patterns


def test_plain_http_through_proxy(proxy, upstream):
    proxies = {"http": f"http://127.0.0.1:{proxy.port}"}
    reply = requests.get(f"http://127.0.0.1:{upstream}/x", proxies=proxies, timeout=5)
    assert reply.status_code == 200
    assert reply.text == "hello from upstream"
    assert proxy.blocked == []


def test_connect_tunnel(proxy, upstream):
    with socket.create_connection(("127.0.0.1", proxy.port), timeout=5) as client:
        client.sendall(f"CONNECT 127.0.0.1:{upstream} HTTP/1.1\r\n\r\n".encode())
        assert client.recv(4096).startswith(b"HTTP/1.1 200")
        client.sendall(b"GET / HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n")
        reply = b""
        while chunk := client.recv(4096):
            reply += chunk
    assert reply.endswith(b"hello from upstream")


def test_unlisted_host_is_refused(proxy):
    proxies = {"http": f"http://127.0.0.1:{proxy.port}"}
    reply = requests.get("http://example.com/", proxies=proxies, timeout=5)
    assert reply.status_code == 403
    assert "isn't on the network allowlist" in reply.text
    assert proxy.blocked[0][0] == "example.com"


def test_unlisted_port_is_refused(proxy):
    with socket.create_connection(("127.0.0.1", proxy.port), timeout=5) as client:
        client.sendall(b"CONNECT 127.0.0.1:22 HTTP/1.1\r\n\r\n")
        assert client.recv(4096).startswith(b"HTTP/1.1 403")


def test_listed_name_pointing_at_local_network_is_refused():
    proxy = sandbox.EgressProxy(["localhost"])
    with pytest.raises(sandbox.Blocked, match="local address"):
        proxy.check("localhost", 443)


def test_environment_points_at_proxy():
    env = {"NO_PROXY": "*", "no_proxy": "*", "HTTPS_PROXY": "http://corp:3128", "PATH": "/bin"}
    command, env = sandbox.confine(["python", "-m", "x"], env, 4242, platform="win32")
    assert command == ["python", "-m", "x"]
    assert env["HTTPS_PROXY"] == env["http_proxy"] == "http://127.0.0.1:4242"
    assert "NO_PROXY" not in env and "no_proxy" not in env
    assert env["PATH"] == "/bin"


def test_mac_wraps_in_seatbelt():
    command, _env = sandbox.confine(["python"], {}, 4242, platform="darwin")
    assert command[:2] == ["/usr/bin/sandbox-exec", "-p"]
    assert '(allow network-outbound (remote ip "localhost:4242"))' in command[2]
    assert command[3:] == ["python"]


PROBE = """
import socket, sys, urllib.request
upstream = int(sys.argv[1])

def outcome(action):
    try:
        action()
        return "ok"
    except OSError as exc:
        return type(exc).__name__

print("direct", outcome(lambda: socket.create_connection(("127.0.0.1", upstream), timeout=3)))
print("dns", outcome(lambda: socket.getaddrinfo("example.com", 443)))
print("listen_lan", outcome(lambda: socket.create_server(("0.0.0.0", 0))))
print("listen_loopback", outcome(lambda: socket.create_server(("127.0.0.1", 0))))
body = urllib.request.urlopen(f"http://127.0.0.1:{upstream}/", timeout=5).read().decode()
print("proxied", body)
"""


@pytest.mark.skipif(not sandbox.enforced(), reason="needs macOS sandbox-exec")
def test_seatbelt_holds_process_to_proxy(proxy, upstream):
    command, env = sandbox.confine([sys.executable, "-c", PROBE, str(upstream)], {}, proxy.port)
    result = subprocess.run(command, env=env, capture_output=True, text=True, timeout=30)
    assert result.returncode == 0, result.stderr
    lines = dict(line.split(" ", 1) for line in result.stdout.splitlines())
    assert lines["direct"] == "PermissionError"
    assert lines["dns"] != "ok"
    assert lines["listen_lan"] == "PermissionError"
    assert lines["listen_loopback"] == "PermissionError"
    assert lines["proxied"] == "hello from upstream"
