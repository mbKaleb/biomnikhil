"""Network control for the agent worker (see worker.py).

The agent's code runs with the user's own rights, so on its own it can reach
any host: post a patient file somewhere, pull and run anything. With the
network policy set to "allowlist" the worker gets two things:

1. An egress proxy, run here in the app, which is the worker's only way out.
   It lets a connection through only to a host on app/allowed_hosts.txt (plus
   the Bedrock endpoint and the data lake bucket, which the app always needs),
   only on ports 80 and 443, and never to an address on the local network.
   Every connection it refuses is logged and shown in the run's trace.

2. An OS sandbox that holds the worker to that proxy, so code that ignores
   the proxy settings, opens a raw socket or looks up a name in DNS gets
   "Operation not permitted" instead of a way around it.

   macOS: Seatbelt (sandbox-exec), the same kernel sandbox Safari, Chrome and
   the App Store apps run under. The worker and anything it starts may connect
   only to the proxy's port on 127.0.0.1, and may not listen on any port
   (Seatbelt can't tell loopback from the local network when listening).
   Windows: not enforced yet. The worker gets the proxy settings, which
   requests, httpx, urllib, pip and git all honor, but nothing stops code
   that goes around them; status() says so.

What this doesn't stop: a host on the list can still be sent data (an upload
to a public API), and a host that shares a CDN with others can be used to
reach them (domain fronting). The file system is left as it is.
"""
from __future__ import annotations

import collections
import ipaddress
import logging
import select
import socket
import socketserver
import sys
import threading
import time
from pathlib import Path

from ..config import REPO_ROOT, Config

logger = logging.getLogger(__name__)

ALLOWED_HOSTS_FILE = REPO_ROOT / "app" / "allowed_hosts.txt"
ALLOWED_PORTS = (80, 443)
CONNECT_TIMEOUT_SECONDS = 15
# How long a relayed connection may sit with nothing to send before it's closed.
IDLE_TIMEOUT_SECONDS = 600
RECENT_LIMIT = 200


def load_allowed_hosts(path: Path = ALLOWED_HOSTS_FILE) -> list[str]:
    """The host patterns in the allowlist file: one per line, "#" starts a
    comment. "example.org" matches that host only, "*.example.org" matches
    any host under it but not example.org itself."""
    patterns = []
    try:
        text = path.read_text(encoding="utf-8")
    except OSError:
        logger.warning("no network allowlist at %s: the worker can reach only the app's own hosts", path)
        return patterns
    for line in text.splitlines():
        pattern = line.split("#", 1)[0].strip().lower()
        if pattern:
            patterns.append(pattern)
    return patterns


def required_hosts() -> list[str]:
    """Hosts the worker needs whatever the allowlist says: the model calls,
    and the data lake, which biomni downloads when the agent is first built."""
    from urllib.parse import urlparse

    from .datalake import S3_BUCKET_URL

    hosts = [f"bedrock-mantle.{Config.BEDROCK_REGION}.api.aws"]
    bucket_host = urlparse(S3_BUCKET_URL).hostname
    if bucket_host:
        hosts.append(bucket_host)
    return hosts


def host_allowed(host: str, patterns: list[str]) -> bool:
    host = host.lower().rstrip(".")
    for pattern in patterns:
        if pattern.startswith("*."):
            if host.endswith(pattern[1:]):
                return True
        elif host == pattern:
            return True
    return False


class Blocked(Exception):
    """A connection the policy refuses; the message says why."""


class EgressProxy:
    """An HTTP proxy that understands CONNECT (for https, which it tunnels
    without seeing inside) and plain http requests, and refuses any
    destination the policy doesn't allow.

    on_blocked(host, port, reason) is called for each refusal, from the
    connection's own thread. allow_private and ports let tests reach a
    server on loopback."""

    def __init__(
        self, patterns: list[str], on_blocked=None,
        allow_private: bool = False, ports: tuple[int, ...] = ALLOWED_PORTS,
    ) -> None:
        self.patterns = patterns
        self.on_blocked = on_blocked
        self.allow_private = allow_private
        self.ports = ports
        # (time, host, port, allowed, reason) of the latest connections.
        self.recent: collections.deque = collections.deque(maxlen=RECENT_LIMIT)
        self._server: socketserver.ThreadingTCPServer | None = None

    @property
    def port(self) -> int:
        return self._server.server_address[1]

    def start(self) -> int:
        """Starts listening on a free port on 127.0.0.1 and returns it."""
        proxy = self

        class Handler(socketserver.StreamRequestHandler):
            # Unbuffered, so nothing the client sends past the request head
            # is read here and lost to the relay.
            rbufsize = 0

            def handle(self) -> None:
                proxy._handle(self.connection, self.rfile)

        socketserver.ThreadingTCPServer.allow_reuse_address = True
        server = socketserver.ThreadingTCPServer(("127.0.0.1", 0), Handler)
        server.daemon_threads = True
        self._server = server
        threading.Thread(target=server.serve_forever, name="egress-proxy", daemon=True).start()
        logger.info("egress proxy listening on 127.0.0.1:%s", self.port)
        return self.port

    def stop(self) -> None:
        if self._server is not None:
            self._server.shutdown()
            self._server.server_close()
            self._server = None

    # ---- deciding --------------------------------------------------------

    def check(self, host: str, port: int) -> tuple[str, int]:
        """The address to connect to for host:port, or Blocked. The name is
        resolved here, once, and that address is the one used, so a name
        can't pass the check and then point somewhere else."""
        if not host_allowed(host, self.patterns):
            raise Blocked(f"{host} isn't on the network allowlist")
        if port not in self.ports:
            raise Blocked(f"port {port} isn't allowed")
        try:
            addresses = socket.getaddrinfo(host, port, type=socket.SOCK_STREAM)
        except OSError as exc:
            raise Blocked(f"{host} couldn't be looked up ({exc})") from None
        for family, _type, _proto, _name, address in addresses:
            ip = ipaddress.ip_address(address[0].split("%", 1)[0])
            if not ip.is_global and not self.allow_private:
                raise Blocked(f"{host} points at a local address ({ip})")
        return addresses[0][4][0], port

    def _refuse(self, client: socket.socket, host: str, port: int, reason: str) -> None:
        self.recent.append((time.time(), host, port, False, reason))
        logger.warning("egress blocked: %s:%s (%s)", host, port, reason)
        body = f"Blocked by the app's network policy: {reason}.\n".encode()
        head = (
            "HTTP/1.1 403 Forbidden\r\n"
            "Content-Type: text/plain; charset=utf-8\r\n"
            f"Content-Length: {len(body)}\r\n"
            "Connection: close\r\n\r\n"
        ).encode()
        try:
            client.sendall(head + body)
        except OSError:
            pass
        if self.on_blocked is not None:
            try:
                self.on_blocked(host, port, reason)
            except Exception:  # noqa: BLE001 — a notice failing mustn't break the proxy
                logger.exception("egress on_blocked callback failed")

    # ---- relaying --------------------------------------------------------

    def _handle(self, client: socket.socket, reader) -> None:
        request_line = reader.readline(65536).decode("latin-1").strip()
        headers = []
        while True:
            line = reader.readline(65536)
            if line in (b"\r\n", b"\n", b""):
                break
            headers.append(line.decode("latin-1").rstrip("\r\n"))
        parts = request_line.split()
        if len(parts) != 3:
            return
        method, target, version = parts

        if method.upper() == "CONNECT":
            host, port = _split_host_port(target, 443)
            path = None
        else:
            host, port, path = _split_url(target)
            if host is None:
                self._refuse(client, target, 0, "only proxy requests with a full http:// URL are relayed")
                return

        try:
            address = self.check(host, port)
        except Blocked as exc:
            self._refuse(client, host, port, str(exc))
            return
        try:
            upstream = socket.create_connection(address, timeout=CONNECT_TIMEOUT_SECONDS)
        except OSError as exc:
            self._refuse(client, host, port, f"couldn't connect ({exc})")
            return
        self.recent.append((time.time(), host, port, True, ""))
        logger.debug("egress allowed: %s:%s", host, port)

        with upstream:
            if path is None:
                client.sendall(b"HTTP/1.1 200 Connection established\r\n\r\n")
            else:
                upstream.sendall(_forwarded_request(method, path, version, headers))
            _relay(client, upstream)


def _split_host_port(target: str, default_port: int) -> tuple[str, int]:
    if target.startswith("["):  # [::1]:443
        host, _, rest = target[1:].partition("]")
        port_text = rest.lstrip(":")
    else:
        host, _, port_text = target.rpartition(":")
        if not host:
            host, port_text = port_text, ""
    try:
        port = int(port_text) if port_text else default_port
    except ValueError:
        port = -1
    return host, port


def _split_url(target: str) -> tuple[str | None, int, str]:
    if not target.lower().startswith("http://"):
        return None, 0, ""
    rest = target[len("http://"):]
    authority, slash, path = rest.partition("/")
    host, port = _split_host_port(authority, 80)
    return host, port, slash + path or "/"


def _forwarded_request(method: str, path: str, version: str, headers: list[str]) -> bytes:
    """The request as the server should see it: origin-form path, no proxy
    headers, and one request per connection, since the next one on a kept-
    alive connection could be for a different host."""
    lines = [f"{method} {path} {version}"]
    for header in headers:
        name = header.split(":", 1)[0].strip().lower()
        if name.startswith("proxy-") or name in ("connection", "keep-alive"):
            continue
        lines.append(header)
    lines.append("Connection: close")
    return ("\r\n".join(lines) + "\r\n\r\n").encode("latin-1")


def _relay(left: socket.socket, right: socket.socket) -> None:
    """Copies bytes both ways until either side closes or both go quiet."""
    sockets = [left, right]
    while True:
        readable, _writable, _errored = select.select(sockets, [], sockets, IDLE_TIMEOUT_SECONDS)
        if not readable:
            return
        for source in readable:
            try:
                data = source.recv(65536)
            except OSError:
                return
            if not data:
                return
            destination = right if source is left else left
            try:
                destination.sendall(data)
            except OSError:
                return


# ---- holding the worker to the proxy ---------------------------------------

def seatbelt_profile(proxy_port: int) -> str:
    """The macOS sandbox profile for the worker. Everything is allowed except
    the network: outgoing connections only to the proxy, and no listening.
    Local (unix) sockets are allowed in the temp folders, where
    Python's multiprocessing puts them; the rest, DNS lookups among them, are
    not, so names can't be used to smuggle data out either."""
    return "\n".join([
        "(version 1)",
        "(allow default)",
        "(deny network-outbound)",
        f'(allow network-outbound (remote ip "localhost:{proxy_port}"))',
        '(allow network-outbound (remote unix-socket (subpath "/private/var/folders")))',
        '(allow network-outbound (remote unix-socket (subpath "/private/tmp")))',
        "(deny network-bind)",
        '(allow network-bind (local unix-socket (subpath "/private/var/folders")))',
        '(allow network-bind (local unix-socket (subpath "/private/tmp")))',
    ])


def proxy_environment(env: dict, proxy_port: int) -> dict:
    """env with every common proxy setting pointed at the proxy, and any
    exception list the user's own environment carries removed."""
    env = dict(env)
    proxy_url = f"http://127.0.0.1:{proxy_port}"
    for name in ("HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY"):
        env.pop(name, None)
        env.pop(name.lower(), None)
    for name in ("HTTP_PROXY", "HTTPS_PROXY", "http_proxy", "https_proxy"):
        env[name] = proxy_url
    return env


def confine(command: list[str], env: dict, proxy_port: int, platform: str = sys.platform) -> tuple[list[str], dict]:
    """The command and environment to start the worker with so its network
    goes through the proxy, and, where the OS allows it, nowhere else."""
    env = proxy_environment(env, proxy_port)
    if platform == "darwin":
        command = ["/usr/bin/sandbox-exec", "-p", seatbelt_profile(proxy_port), *command]
    return command, env


def enforced(platform: str = sys.platform) -> bool:
    """Whether the OS holds the worker to the proxy, rather than the worker
    using it because it was told to."""
    return platform == "darwin" and Path("/usr/bin/sandbox-exec").exists()


# ---- the app's one proxy ---------------------------------------------------

_proxy: EgressProxy | None = None
_proxy_lock = threading.Lock()


def active() -> bool:
    return Config.ISOLATED_RUNS and Config.NETWORK_POLICY == "allowlist"


def shared_proxy(on_blocked=None) -> EgressProxy:
    """The app's egress proxy, started the first time a worker needs it. The
    allowlist is read then; a change to the file takes effect on restart."""
    global _proxy
    with _proxy_lock:
        if _proxy is None:
            patterns = [*required_hosts(), *load_allowed_hosts()]
            _proxy = EgressProxy(patterns, on_blocked)
            _proxy.start()
        return _proxy


def status() -> dict:
    """For the Integrity tab: the policy in force and what it blocked lately."""
    blocked = []
    if _proxy is not None:
        for when, host, port, allowed, reason in list(_proxy.recent):
            if not allowed:
                blocked.append({"time": when, "host": host, "port": port, "reason": reason})
    return {
        "policy": Config.NETWORK_POLICY if Config.ISOLATED_RUNS else "open",
        "active": active(),
        "enforced": active() and enforced(),
        "recent_blocked": blocked[-20:],
    }
