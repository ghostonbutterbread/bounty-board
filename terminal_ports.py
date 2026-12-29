"""Sandbox preview ports: reach a PoC server inside a report's sandbox.

The sandbox keeps ``--network none``. A server started inside it (for
example ``python3 -m http.server 8000``) is reached through an agent in the
container (``sandbox/bbterm-ports.py``) that **dials out** to a host-owned
Unix socket ``ports.sock`` in the per-session directory mounted read-only at
``/run/bbterm`` (next to ``proxy.sock``). The host never connects to any path
or address the container controls; this module has no ``connect`` call at all.

Agent protocol (newline-delimited JSON, each line at most 4 KiB, strict
schema; anything else closes that one connection):

  agent -> host, first line of a connection:
    {"t": "hello", "v": 1}            this is the control connection
    {"t": "data", "id": "<32 hex>"}   answers an open; raw bytes follow
  agent -> host, later lines on the control connection:
    {"t": "ports", "ports": [8000, ...]}  listening TCP ports (sent on change)
    {"t": "fail", "id": "<32 hex>"}       the open could not reach the port
  host -> agent, on the control connection:
    {"t": "open", "id": "<32 hex>", "port": 8000}

The agent is untrusted: any process in the sandbox can kill it and speak the
protocol. Limits: 8 forwarded ports and 32 forwarded connections per session,
128 in total, 16 opens waiting for an answer, 5 s to answer an open (the
browser's connection is closed otherwise), 48 per browser IP across sessions,
5 s for the first line, 8
connections that have not identified themselves, 10 control connections a
minute. Ids are random per open and valid once. Forwarded bytes are never
interpreted. The proxy port (3128) is never forwarded, whatever the agent says.

Host listeners: each forwarded sandbox port gets a host port from the range
(default 9100-9199), stable for the session's life (pause included, and kept
when the sandbox server stops and starts again), released on removal or
reset. Always bound on 127.0.0.1; also on the Tailscale IPv4 when the
``ports_tailscale`` setting is on. Never 0.0.0.0, never ::.

On the Tailscale address the host first tries the sandbox's own number
(sandbox 8000 -> 100.x.y.z:8000) when it is in the same-number ranges
(``--ports-same``, default 1024-8999,10000-65535, never the service port,
3128, 3129 or the --ports-range numbers); if that bind fails it uses the
range number, like the loopback listener. Loopback always uses the range
number: local agents and browsers open short-lived loopback ports a sandbox
must never squat. A number any other host process has been seen listening on
(``/proc/net/tcp{,6}``, any address, since the service started) is never used
for a same-number listener, so a sandbox cannot take a host service's number
on the Tailscale address while that service restarts.
"""
import collections
import fcntl
import ipaddress
import json
import os
import re
import secrets
import selectors
import socket
import stat
import struct
import sys
import threading
import time
from pathlib import Path

import terminal_public

MAX_LINE = 4096
MAX_PORTS = 8             # forwarded sandbox ports per session
MAX_REPORTED = 64         # ports in one report line (more is malformed)
MAX_SESSION_CONNS = 32    # forwarded connections per session (waiting ones included)
MAX_TOTAL_CONNS = 128     # forwarded connections for the whole service
MAX_CLIENT_CONNS = 48     # forwarded connections from one client IP, across sessions (one browser, many tabs)
REFUSAL_LOG_EVERY = 60    # at most one stderr line per refused-cap kind per minute (after the first)
IDLE_CLOSE = 600          # a forwarded connection idle this long (no bytes either way) is closed ...
IDLE_PRESSURE = 0.75      # ... while more than this share of MAX_TOTAL_CONNS is in use
IDLE_CHECK = 30           # seconds between idle checks
MAX_PENDING = 16          # opens waiting for the agent, per session
MAX_UNIDENTIFIED = 8      # agent connections that have not sent their first line
MAX_RESERVED = 16         # host port numbers remembered per session
OPEN_TIMEOUT = 5
HELLO_TIMEOUT = 5
CONTROL_RATE = (10, 60)   # at most 10 control connections per 60 s per session
REPORT_RATE = (10, 5)     # at most 10 ports reports per 5 s per control connection (the agent sends <= 1/s)
ACTIVITY_EVERY = 5        # seconds between activity reports while bytes flow
TAILSCALE_REFRESH = 60
SCAN_MAX_AGE = 1.0        # a bind reuses a host-listener scan at most this old (agent churn cannot force a scan per bind)
DEFAULT_RANGE = (9100, 9199)
DEFAULT_SAME = '1024-8999,10000-65535'  # Tailscale Serve uses 9000, 9001, 9502-9511 on that address
PROXY_PORT = 3128
MODEL_RELAY_PORT = 3129  # report agent's model relay listener in the sandbox: never a preview
NEVER_SAME = frozenset({3128, 3129})    # the sandbox proxy and the model relay
LOCAL_HOST = '127.0.0.1'
CGNAT = ipaddress.ip_network('100.64.0.0/10')
ID_RE = re.compile(r'[0-9a-f]{32}')


class PortsError(Exception):
    """Reported to the API caller; ``code`` is a short machine string."""

    def __init__(self, code, message):
        super().__init__(message)
        self.code = code
        self.message = message


class _Bad(Exception):
    """Malformed agent input: close that connection."""


def _warn(message):
    print(f'bbterm: {message}', file=sys.stderr, flush=True)


# -- parsing --------------------------------------------------------------------

def parse_range(value):
    """'9100-9199' -> (9100, 9199). Ports 1024-65535, at most 1000 numbers."""
    match = re.fullmatch(r'(\d{1,5})-(\d{1,5})', value.strip())
    if not match:
        raise ValueError('--ports-range must look like 9100-9199')
    lo, hi = int(match.group(1)), int(match.group(2))
    if not 1024 <= lo <= hi <= 65535 or hi - lo >= 1000:
        raise ValueError('--ports-range must be within 1024-65535, low first, at most 1000 ports')
    return lo, hi


def parse_same_ranges(value):
    """'1024-8999,10000-65535' -> ((1024, 8999), (10000, 65535)). Empty: no same-number ports."""
    value = value.strip()
    if not value:
        return ()
    out = []
    for part in value.split(','):
        match = re.fullmatch(r'(\d{1,5})-(\d{1,5})', part.strip())
        if not match:
            raise ValueError('--ports-same must be a comma list like 1024-8999,10000-65535 (or empty)')
        lo, hi = int(match.group(1)), int(match.group(2))
        if not 1 <= lo <= hi <= 65535:
            raise ValueError('--ports-same ranges must be within 1-65535, low first')
        out.append((lo, hi))
    return tuple(out)


def parse_tailscale_address(value):
    """'auto', or an IPv4 address in 100.64.0.0/10 (checked to be local when used)."""
    if value == 'auto':
        return value
    try:
        ip = ipaddress.IPv4Address(value)
    except ValueError:
        raise ValueError('--tailscale-address must be "auto" or an IPv4 address in 100.64.0.0/10') from None
    if ip not in CGNAT:
        raise ValueError('--tailscale-address must be in 100.64.0.0/10 (a Tailscale address)')
    return str(ip)


def _parse_line(line):
    try:
        msg = json.loads(line.decode('utf-8'), parse_constant=lambda name: (_ for _ in ()).throw(_Bad(name)))
    except (ValueError, UnicodeError, RecursionError):
        raise _Bad('not json') from None
    if not isinstance(msg, dict) or not isinstance(msg.get('t'), str):
        raise _Bad('not an object')
    return msg


def _valid_id(value):
    return isinstance(value, str) and ID_RE.fullmatch(value) is not None


def _read_line(sock, buf, deadline=None):
    """One line (without newline) and the bytes after it. Raises _Bad past MAX_LINE, EOFError at EOF."""
    while b'\n' not in buf:
        if len(buf) > MAX_LINE:
            raise _Bad('line too long')
        if deadline is not None:
            left = deadline - time.monotonic()
            if left <= 0:
                raise TimeoutError
            sock.settimeout(left)
        chunk = sock.recv(4096)
        if not chunk:
            raise EOFError
        buf += chunk
    line, rest = buf.split(b'\n', 1)
    if len(line) > MAX_LINE:
        raise _Bad('line too long')
    return line, rest


def _shutdown(sock):
    if sock is None:
        return
    try:
        sock.shutdown(socket.SHUT_RDWR)
    except OSError:
        pass


def _close(sock):
    if sock is None:
        return
    try:
        sock.close()
    except OSError:
        pass


def _bind_tcp(ip, port):
    """Listen on ip:port. Only a specific IPv4 address; never the unspecified address."""
    addr = ipaddress.IPv4Address(ip)
    if addr.is_unspecified or addr.is_multicast:
        raise ValueError(f'refusing to bind {ip}')
    sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    try:
        # Lets the same number come back after TIME_WAIT (stable URLs); Linux
        # still refuses it while another socket listens there.
        sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        sock.bind((str(addr), port))
        sock.listen(64)
    except BaseException:
        sock.close()
        raise
    return sock


def _listen_unix(path):
    """Host-owned listening socket, 0600 (the container runs as the service's own UID)."""
    try:
        if stat.S_ISSOCK(os.lstat(path).st_mode):
            os.unlink(path)
    except FileNotFoundError:
        pass
    sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    try:
        sock.bind(path)
        os.chmod(path, 0o600)
        sock.listen(64)
    except BaseException:
        sock.close()
        raise
    return sock


# -- host listeners ---------------------------------------------------------------

def host_listening_ports(exclude_inodes=frozenset()):
    """TCP port numbers in LISTEN state (any address) in this network namespace, from
    /proc/net/tcp and /proc/net/tcp6, skipping sockets whose inode is in exclude_inodes.
    Raises OSError when /proc/net/tcp cannot be read (callers fail closed); a missing
    tcp6 file (IPv6 disabled) counts as empty."""
    ports = set()
    for path in ('/proc/net/tcp', '/proc/net/tcp6'):
        try:
            with open(path, 'rb') as stream:
                lines = stream.read().splitlines()[1:]
        except FileNotFoundError:
            if path.endswith('6'):
                continue
            raise
        for line in lines:
            parts = line.split()
            if len(parts) < 10 or parts[3] != b'0A':
                continue
            try:
                port, inode = int(parts[1].rsplit(b':', 1)[1], 16), int(parts[9])
            except ValueError:
                raise OSError(f'unexpected line in {path}') from None
            if inode not in exclude_inodes:
                ports.add(port)
    return ports


# -- Tailscale address ----------------------------------------------------------

def interface_ipv4(name):
    """Primary IPv4 address of a network interface (SIOCGIFADDR), or None."""
    probe = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    try:
        result = fcntl.ioctl(probe.fileno(), 0x8915, struct.pack('256s', name.encode()[:15]))
        return socket.inet_ntoa(result[20:24])
    except OSError:
        return None
    finally:
        probe.close()


def _local_addresses():
    import terminal_proxy
    return terminal_proxy.local_addresses()


class TailscaleAddress:
    """Finds the address to bind for tailnet access.

    ``auto``: the IPv4 address (in 100.64.0.0/10, local) of a ``tailscale*``
    interface, ``tailscale0`` first. Never another interface, even one with a
    100.64.0.0/10 address (ISP carrier-grade NAT, another overlay): while
    Tailscale is down there is simply no address. An explicit address must be
    in 100.64.0.0/10 and local, on any interface. ``networks``, ``addresses``,
    ``interface`` and ``interfaces`` exist for tests (loopback aliases); the
    command line only reaches ``spec``.
    """

    def __init__(self, spec='auto', *, networks=(CGNAT,), addresses=None, interface=interface_ipv4, interfaces=None):
        self.spec = spec
        self.networks = tuple(networks)
        self.addresses = addresses or _local_addresses
        self.interface = interface
        self.interfaces = interfaces or (lambda: [name for _, name in socket.if_nameindex()])

    def _usable(self, value):
        try:
            ip = ipaddress.ip_address(value)
        except ValueError:
            return False
        return ip.version == 4 and not ip.is_unspecified and any(ip in net for net in self.networks)

    def detect(self):
        local = {a for a in self.addresses() if self._usable(a)}
        if self.spec != 'auto':
            return self.spec if self.spec in local else None
        try:
            names = [n for n in self.interfaces() if n.startswith('tailscale')]
        except OSError:
            names = []
        for name in sorted(names, key=lambda n: (n != 'tailscale0', n)):
            address = self.interface(name)
            if address in local:
                return address
        return None


# -- settings -------------------------------------------------------------------

class SettingsStore:
    """``<state-dir>/settings.json``: {"ports_tailscale": false}.

    Read once at start. A file that cannot be read (permissions, a symlink, a
    directory) is never written over: changes are refused until it is fixed.
    A corrupt file is renamed aside before the first write replaces it. Writes
    are atomic (new 0600 file, fsync, rename, fsync of the directory).
    """
    DEFAULTS = {'ports_tailscale': False}

    def __init__(self, path, log=None):
        self.path = Path(path)
        self.log = log or _warn
        self.lock = threading.Lock()
        self.values, self.state = self._load()

    def _load(self):
        try:
            fd = os.open(self.path, os.O_RDONLY | os.O_NOFOLLOW)
        except FileNotFoundError:
            return dict(self.DEFAULTS), 'missing'
        except OSError as error:
            self.log(f'cannot read {self.path} ({error.strerror}); settings changes are refused until it is fixed')
            return dict(self.DEFAULTS), 'unreadable'
        try:
            with os.fdopen(fd, 'rb') as stream:
                if not stat.S_ISREG(os.fstat(stream.fileno()).st_mode):
                    raise IsADirectoryError(21, 'not a regular file')
                data = stream.read(64 * 1024 + 1)
        except OSError as error:
            self.log(f'cannot read {self.path} ({error.strerror}); settings changes are refused until it is fixed')
            return dict(self.DEFAULTS), 'unreadable'
        try:
            if len(data) > 64 * 1024:
                raise ValueError('too large')
            values = json.loads(data.decode('utf-8'))
            if not isinstance(values, dict) or not isinstance(values.get('ports_tailscale', False), bool):
                raise ValueError('bad shape')
        except (ValueError, UnicodeError):
            self.log(f'{self.path} is not valid settings JSON; using defaults (it is set aside on the next change)')
            return dict(self.DEFAULTS), 'corrupt'
        return {**self.DEFAULTS, **values}, 'ok'

    def get(self, key):
        with self.lock:
            return self.values[key]

    def update(self, **changes):
        with self.lock:
            if self.state == 'unreadable':
                raise PortsError('settings_unreadable', 'The settings file could not be read, so it is not changed. '
                                 'Check its permissions.')
            values = {**self.values, **changes}
            folder = self.path.parent
            if self.state == 'corrupt':
                aside = folder / f'{self.path.name}.corrupt-{time.strftime("%Y%m%d-%H%M%S")}-{secrets.token_hex(3)}'
                os.rename(self.path, aside)
                self.state = 'missing'  # moved aside: a retry after a failed write must not move it again
                self.log(f'set the unreadable settings file aside as {aside.name}')
            tmp = folder / f'.{self.path.name}.{secrets.token_hex(6)}.tmp'
            fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
            try:
                with os.fdopen(fd, 'wb') as stream:
                    stream.write(json.dumps(values, indent=2, sort_keys=True).encode() + b'\n')
                    stream.flush()
                    os.fsync(stream.fileno())
                os.replace(tmp, self.path)
            except BaseException:
                try:
                    os.unlink(tmp)
                except OSError:
                    pass
                raise
            dir_fd = os.open(folder, os.O_RDONLY | os.O_DIRECTORY)
            try:
                os.fsync(dir_fd)
            finally:
                os.close(dir_fd)
            self.values, self.state = values, 'ok'
            return dict(values)


def disabled_settings(ports_range, ports_tailscale=False):
    """GET /api/settings when --preview-ports is off."""
    return {'preview_ports': False, 'ports_tailscale': ports_tailscale, 'tailscale_address': None,
            'tailscale_reason': 'disabled', 'ports_range': list(ports_range)}


# -- accept loop ----------------------------------------------------------------

class _Acceptor:
    """One thread accepts on every listening socket and hands each connection to its callback."""

    def __init__(self):
        self.selector = selectors.DefaultSelector()
        self.lock = threading.Lock()
        self.closed = False
        self.wake_r, self.wake_w = socket.socketpair()
        self.wake_r.setblocking(False)
        self.wake_w.setblocking(False)  # add() runs under the hub lock: it must never block
        self.selector.register(self.wake_r, selectors.EVENT_READ, None)
        self.thread = threading.Thread(target=self._loop, name='bbterm-ports-accept', daemon=True)
        self.thread.start()

    def add(self, sock, callback):
        sock.setblocking(False)
        with self.lock:
            if self.closed:
                sock.close()
                raise OSError('acceptor closed')
            self.selector.register(sock, selectors.EVENT_READ, callback)
        try:
            self.wake_w.send(b'x')
        except OSError:  # BlockingIOError: a wake-up is already pending
            pass

    def remove(self, sock):
        with self.lock:
            try:
                self.selector.unregister(sock)
            except (KeyError, ValueError):
                pass
            sock.close()

    def _loop(self):
        while not self.closed:
            try:
                events = self.selector.select(1.0)
            except (OSError, ValueError):
                continue
            for key, _ in events:
                if key.data is None:
                    try:
                        self.wake_r.recv(4096)
                    except OSError:
                        pass
                    continue
                try:
                    conn, _ = key.fileobj.accept()
                except OSError:
                    continue
                conn.setblocking(True)
                try:
                    key.data(conn)
                except Exception:
                    conn.close()

    def close(self):
        with self.lock:
            self.closed = True
            for key in list(self.selector.get_map().values()):
                if key.data is not None:
                    key.fileobj.close()
        try:
            self.wake_w.send(b'x')
        except OSError:
            pass
        self.thread.join(timeout=3)
        self.selector.close()
        self.wake_r.close()
        self.wake_w.close()


# -- per-session state ------------------------------------------------------------

class _Control:
    def __init__(self, sock):
        self.sock = sock
        # Kernel send timeout: an agent that stops reading cannot hold an open
        # forever. (A Python-level timeout would also cut the reader thread.)
        sock.settimeout(None)
        sock.setsockopt(socket.SOL_SOCKET, socket.SO_SNDTIMEO, struct.pack('ll', OPEN_TIMEOUT, 0))
        self.send_lock = threading.Lock()
        self.dead = False

    def send(self, message):
        data = json.dumps(message).encode() + b'\n'
        with self.send_lock:
            if self.dead:
                return False
            try:
                self.sock.sendall(data)
                return True
            except OSError:
                self.kill()
                return False

    def kill(self):
        self.dead = True
        _shutdown(self.sock)


class _Pending:
    def __init__(self, control):
        self.control = control
        self.event = threading.Event()
        self.data = None
        self.leftover = b''


class _Conn:
    """One forwarded browser connection (client side) and, once answered, its agent data connection."""

    def __init__(self, session, client, via, peer):
        self.session, self.client, self.via, self.peer = session, client, via, peer
        self.data = None
        self.dead = False
        self.counted = True
        self.last = time.monotonic()  # last byte either way

    def kill(self):
        self.dead = True
        _shutdown(self.client)
        _shutdown(self.data)


class _Forward:
    def __init__(self, sandbox_port, host_port):
        self.sandbox_port, self.host_port = sandbox_port, host_port
        self.ts_port = None  # number of the Tailscale listener (sandbox_port when free, else host_port)
        self.listeners = {}  # ip -> listening socket


class SessionPorts:
    """Preview ports of one sandbox. ``owner`` provides:

    - ``ports_changed()``: the list changed (called without any ports lock held);
    - ``ports_activity()``: forwarded traffic (may unpause; called without locks);
    - ``paused``: bool attribute.
    """

    def __init__(self, hub, path, owner):
        self.hub, self.owner = hub, owner
        self.closed = False
        self.control = None
        self.control_times = collections.deque()
        self.forwards = {}                         # sandbox port -> _Forward (currently listening)
        self.reserved = collections.OrderedDict()  # sandbox port -> host port, for the session's life
        self.pending = {}
        self.conns = set()
        self.unidentified = 0
        self.sock = _listen_unix(path)

    # -- view ---------------------------------------------------------------------
    def items(self):
        with self.hub.lock:
            if self.closed:
                return []
            ts_ip = self.hub.ts_ip
            state = 'paused' if getattr(self.owner, 'paused', False) else 'open'
            out = []
            for port in sorted(self.forwards):
                fwd = self.forwards[port]
                ts = fwd.listeners.get(ts_ip) if ts_ip else None
                ts_port = fwd.ts_port if ts is not None else None
                out.append({'port': port, 'host_port': fwd.host_port,
                            'local_url': f'http://{LOCAL_HOST}:{fwd.host_port}/',
                            'tailscale_port': ts_port,
                            'tailscale_url': f'http://{ts_ip}:{ts_port}/' if ts_port is not None else None,
                            'state': state,
                            'public': self.hub.public.view(self, port) if self.hub.public is not None else None})
            return out

    def _notify(self):
        try:
            self.owner.ports_changed()
        except Exception as error:
            self.hub.log(f'ports notification failed: {error}')

    # -- agent side -----------------------------------------------------------------
    def _accept_agent(self, conn):
        with self.hub.lock:
            if self.closed or self.unidentified >= MAX_UNIDENTIFIED:
                conn.close()
                return
            self.unidentified += 1
        try:
            threading.Thread(target=self._agent_conn, args=(conn,), name='bbterm-ports-agent', daemon=True).start()
        except BaseException:
            with self.hub.lock:
                self.unidentified -= 1
            conn.close()

    def _agent_conn(self, conn):
        try:
            try:
                line, rest = _read_line(conn, b'', deadline=time.monotonic() + HELLO_TIMEOUT)
                msg = _parse_line(line)
            except (_Bad, EOFError, OSError):
                conn.close()
                return
        finally:
            with self.hub.lock:
                self.unidentified -= 1
        if msg == {'t': 'hello', 'v': 1} and type(msg['v']) is int:
            self._control_loop(conn, rest)
        elif set(msg) == {'t', 'id'} and msg['t'] == 'data' and _valid_id(msg['id']):
            self._data(conn, msg['id'], rest)
        else:
            conn.close()

    def _control_loop(self, conn, buf):
        now = time.monotonic()
        limit, window = CONTROL_RATE
        with self.hub.lock:
            while self.control_times and now - self.control_times[0] > window:
                self.control_times.popleft()
            if self.closed or len(self.control_times) >= limit:
                conn.close()
                return
            self.control_times.append(now)
            old, self.control = self.control, _Control(conn)
            ctl = self.control
        if old is not None:
            old.kill()  # its own thread cleans up
        reports = collections.deque()
        try:
            while not ctl.dead:
                line, buf = _read_line(conn, buf)
                msg = _parse_line(line)
                if msg['t'] == 'ports' and set(msg) == {'t', 'ports'}:
                    now, (limit, window) = time.monotonic(), REPORT_RATE
                    while reports and now - reports[0] > window:
                        reports.popleft()
                    if len(reports) >= limit:
                        raise _Bad('ports reports too fast')
                    reports.append(now)
                    self._update(ctl, self._valid_ports(msg['ports']))
                elif msg['t'] == 'fail' and set(msg) == {'t', 'id'} and _valid_id(msg['id']):
                    self._fail(ctl, msg['id'])
                else:
                    raise _Bad('unknown message')
        except (_Bad, EOFError, OSError):
            pass
        finally:
            ctl.kill()
            conn.close()
            self._control_lost(ctl)

    @staticmethod
    def _valid_ports(ports):
        if not isinstance(ports, list) or len(ports) > MAX_REPORTED:
            raise _Bad('bad ports')
        if any(type(p) is not int or not 1 <= p <= 65535 for p in ports) or len(set(ports)) != len(ports):
            raise _Bad('bad ports')
        return [p for p in ports if p not in (PROXY_PORT, MODEL_RELAY_PORT)]

    def _update(self, ctl, reported):
        with self.hub.lock:
            if self.closed or self.control is not ctl:
                return
            keep = [p for p in sorted(self.forwards) if p in reported]
            wanted = (keep + [p for p in sorted(reported) if p not in self.forwards])[:MAX_PORTS]
            changed = False
            for port in [p for p in self.forwards if p not in wanted]:
                self._deactivate(port)
                changed = True
            for port in wanted:
                if port not in self.forwards:
                    changed = self._activate(port) or changed
        if changed:
            self._notify()

    def _fail(self, ctl, open_id):
        with self.hub.lock:
            pending = self.pending.get(open_id)
            if pending is not None and pending.control is ctl:
                del self.pending[open_id]
                pending.event.set()
        # A fail for an unknown id is ignored: it may simply have timed out.

    def _control_lost(self, ctl):
        with self.hub.lock:
            for open_id, pending in list(self.pending.items()):
                if pending.control is ctl:
                    del self.pending[open_id]
                    pending.event.set()
            if self.control is not ctl or self.closed:
                return
            self.control = None
            changed = bool(self.forwards)
            for port in list(self.forwards):
                self._deactivate(port)
        if changed:
            self._notify()

    def _data(self, conn, open_id, rest):
        with self.hub.lock:
            pending = self.pending.pop(open_id, None)  # valid once: a reused id is unknown from now on
            if pending is None or self.closed:
                conn.close()
                return
            pending.data, pending.leftover = conn, rest
            pending.event.set()

    # -- listeners (hub lock held) -------------------------------------------------------
    def _activate(self, port):
        hub = self.hub
        host_port = hub._allocate(self, port)
        if host_port is None:
            return False
        fwd = self.forwards[port] = _Forward(port, host_port)
        local = hub._bound.pop((LOCAL_HOST, host_port))
        self._add_listener(fwd, LOCAL_HOST, local)
        if hub.ts_ip:
            self._bind_tailscale(fwd, hub.ts_ip)
        return True

    def _bind_tailscale(self, fwd, ip):
        # The sandbox's own number first (retried every time), else the range number. Never a
        # number another host process has listened on (scanned right now; a failed scan skips it).
        same = self.hub.same_number_allowed(fwd.sandbox_port) and self.hub._scan_host(max_age=SCAN_MAX_AGE) \
            and fwd.sandbox_port not in self.hub.seen_host
        numbers = ([fwd.sandbox_port] if same else []) + [fwd.host_port]
        for number in numbers:
            try:
                sock = _bind_tcp(ip, number)
            except OSError as error:
                if number == fwd.host_port:
                    self.hub.log(f'could not listen on {ip}:{number} ({error.strerror}); local only')
                continue
            fwd.ts_port = number
            self._add_listener(fwd, ip, sock)
            return

    def _add_listener(self, fwd, ip, sock):
        fwd.listeners[ip] = sock
        self.hub.acceptor.add(sock, lambda conn, fwd=fwd, ip=ip: self._accept_client(fwd, ip, conn))

    def _drop_listener(self, fwd, ip):
        sock = fwd.listeners.pop(ip, None)
        if ip != LOCAL_HOST:
            fwd.ts_port = None
        if sock is not None:
            self.hub.acceptor.remove(sock)

    def _deactivate(self, port):
        fwd = self.forwards.pop(port)
        if self.hub.public is not None:
            self.hub.public.drop(self, port)   # first: the host port may belong to another program next
        for ip in list(fwd.listeners):
            self._drop_listener(fwd, ip)

    def set_public(self, port, on, provider):
        """Open or close the public link of a forwarded port (terminal_public.PublicError when it cannot)."""
        public = self.hub.public
        if public is None:
            raise terminal_public.PublicError(409, 'no_provider', 'Public links are not set up on this Board (terminal service flag --public-link).')
        with self.hub.lock:
            fwd = None if self.closed else self.forwards.get(port)
            if on and fwd is None:
                raise terminal_public.PublicError(409, 'port_closed', f'Nothing is listening on sandbox port {port} any more.')
            if on:
                public.open(self, port, fwd.host_port, provider, self._notify)
            else:
                public.drop(self, port)
        self._notify()

    # -- browser side ----------------------------------------------------------------------
    def _accept_client(self, fwd, via, client):
        hub = self.hub
        try:
            peer = client.getpeername()[0]
        except OSError:
            client.close()
            return
        with hub.lock:
            if self.closed or fwd.listeners.get(via) is None:
                client.close()
                return
            cap = ('session' if len(self.conns) >= MAX_SESSION_CONNS else
                   'client' if hub.client_conns.get(peer, 0) >= MAX_CLIENT_CONNS else
                   'pending' if len(self.pending) >= MAX_PENDING else
                   'total' if hub.total_conns >= MAX_TOTAL_CONNS else None)
            if cap is not None:
                try:
                    hub._refused(cap, peer)  # counted before the client can see the refusal
                finally:
                    client.close()
                return
            record = _Conn(self, client, via, peer)
            self.conns.add(record)
            hub.total_conns += 1
            hub.client_conns[peer] = hub.client_conns.get(peer, 0) + 1
        try:
            threading.Thread(target=self._client, args=(fwd, record), name='bbterm-ports-client', daemon=True).start()
        except BaseException:
            with hub.lock:
                hub._release(record)
            client.close()

    def _client(self, fwd, record):
        hub = self.hub
        pending = None
        try:
            try:
                self.owner.ports_activity()  # unpauses a paused sandbox
            except Exception as error:
                hub.log(f'ports activity failed: {error}')
            with hub.lock:
                ctl = self.control
                if ctl is None or record.dead or self.closed or len(self.pending) >= MAX_PENDING:
                    return
                open_id = secrets.token_hex(16)
                pending = self.pending[open_id] = _Pending(ctl)
            if ctl.send({'t': 'open', 'id': open_id, 'port': fwd.sandbox_port}):
                pending.event.wait(OPEN_TIMEOUT)
            with hub.lock:
                if self.pending.get(open_id) is pending:
                    del self.pending[open_id]  # timed out: the id is dead from now on
                record.data = pending.data
                dead = record.dead
            if record.data is None or dead:
                return
            self._pipe(record, pending.leftover)
        finally:
            with hub.lock:
                hub._release(record)
            _close(record.client)
            _close(record.data)

    def _pipe(self, record, leftover):
        client, data = record.client, record.data
        client.settimeout(None)
        data.settimeout(None)
        last = [time.monotonic()]

        def activity():
            now = record.last = time.monotonic()
            if now - last[0] >= ACTIVITY_EVERY:
                last[0] = now
                try:
                    self.owner.ports_activity()
                except Exception as error:
                    self.hub.log(f'ports activity failed: {error}')

        if leftover:
            try:
                client.sendall(leftover)
            except OSError:
                return
        back = threading.Thread(target=_pump, args=(data, client, activity), name='bbterm-ports-pipe', daemon=True)
        back.start()
        _pump(client, data, activity)
        back.join()

    # -- teardown ----------------------------------------------------------------------------
    def _kill_via(self, ip):
        for record in list(self.conns):
            if record.via == ip:
                record.kill()

    def close(self):
        """Close every listener, connection and the agent socket; release the host port numbers."""
        with self.hub.lock:
            if self.closed:
                return
            self.closed = True
            for port in list(self.forwards):
                self._deactivate(port)
            self.reserved.clear()
            for pending in self.pending.values():
                pending.event.set()
            self.pending.clear()
            for record in list(self.conns):
                record.kill()
            control, self.control = self.control, None
            self.hub.sessions.discard(self)
        if control is not None:
            control.kill()
        self.hub.acceptor.remove(self.sock)


def _pump(src, dst, activity):
    try:
        while True:
            data = src.recv(65536)
            if not data:
                break
            activity()
            dst.sendall(data)
    except OSError:
        pass
    finally:
        for sock, how in ((dst, socket.SHUT_WR), (src, socket.SHUT_RD)):
            try:
                sock.shutdown(how)
            except OSError:
                pass


# -- hub ------------------------------------------------------------------------------

class PortsHub:
    """Preview ports for every sandbox of the service (one per service)."""

    def __init__(self, *, state_dir, ports_range=DEFAULT_RANGE, exclude=(), tailscale=None, log=None,
                 refresh_interval=TAILSCALE_REFRESH, same_ranges=parse_same_ranges(DEFAULT_SAME),
                 host_ports=host_listening_ports, public=None):
        self.log = log or _warn
        self.public = public    # terminal_public.PublicLinks with --public-link
        self.range = tuple(ports_range)
        self.exclude = set(exclude)
        # Tailscale listeners may use the sandbox's own number when it is in these ranges.
        # Never the service port (in exclude), the proxy/relay ports, or a --ports-range number.
        self.same_ranges = tuple(tuple(r) for r in same_ranges)
        # Port numbers other host processes have been seen listening on (any address) since
        # start: never used for a same-number listener. ``host_ports(exclude_inodes)`` is
        # host_listening_ports; tests and the local test backend wrap it.
        self.host_ports = host_ports
        self.seen_host = set()
        self._scan_at = 0.0    # monotonic time of the last successful bind-path scan (cache)
        self._scan_ok = False
        self.settings = SettingsStore(Path(state_dir) / 'settings.json', self.log)
        self.tailscale = tailscale or TailscaleAddress()
        self.lock = threading.RLock()
        self.toggle_lock = threading.Lock()
        self.sessions = set()
        self.total_conns = 0
        self.client_conns = {}  # client IP -> forwarded connections, across sessions
        self._refusals = {}     # cap kind -> (last log time, refusals since)
        self._bound = {}  # (ip, port) -> socket bound by _allocate, taken by _activate
        self.ts_ip = None
        self.closed = False
        self.acceptor = _Acceptor()
        # What is in effect. Normally equal to the saved setting; after a failed save
        # of "off" it stays off (fail closed) although the file still says on.
        self._scan_host()
        self.ts_on = bool(self.settings.get('ports_tailscale'))
        if self.ts_on:
            self.ts_ip = self.tailscale.detect()
            if self.ts_ip is None:
                self.log('Tailscale ports are on but no Tailscale address was found; retrying every minute')
        self.stop_event = threading.Event()
        if refresh_interval:
            threading.Thread(target=self._refresher, args=(refresh_interval,), name='bbterm-ports-tailscale',
                             daemon=True).start()
            threading.Thread(target=self._idle_checker, args=(IDLE_CHECK,), name='bbterm-ports-idle',
                             daemon=True).start()

    def _scan_host(self, max_age=None):
        """Add the numbers other host processes listen on to seen_host. False when the scan failed.

        With ``max_age`` (the bind path) a successful scan at most that many seconds old is
        reused, so a sandbox churning its ports cannot force a full /proc read under the hub lock
        on every bind. A failed scan is not reused (the next bind retries; a failing open is cheap). Start-up and the refresher always scan
        and do not touch that cache."""
        with self.lock:
            cached = max_age is not None
            if cached:
                now = time.monotonic()
                if self._scan_ok and now - self._scan_at < max_age:
                    return True
                self._scan_ok = False
            own = [sock for sp in self.sessions for fwd in sp.forwards.values() for sock in fwd.listeners.values()]
            own += list(self._bound.values())
            inodes = set()
            for sock in own:
                try:
                    inodes.add(os.fstat(sock.fileno()).st_ino)
                except (OSError, ValueError):
                    pass
            try:
                found = self.host_ports(frozenset(inodes))
            except OSError as error:
                self.log(f'cannot read the host listeners ({error}); no same-number Tailscale port this time')
                return False
            self.seen_host |= {n for n in found if 1 <= n <= 65535}
            if cached:
                self._scan_at, self._scan_ok = now, True
            return True

    def same_number_allowed(self, number):
        lo, hi = self.range
        if number in self.exclude or number in NEVER_SAME or lo <= number <= hi:
            return False
        return any(a <= number <= b for a, b in self.same_ranges)

    # -- connection accounting (lock held) ------------------------------------------------
    def _release(self, record):
        """Give back a connection's slots, once."""
        if not record.counted:
            return
        record.counted = False
        record.session.conns.discard(record)
        self.total_conns -= 1
        left = self.client_conns.get(record.peer, 0) - 1
        if left > 0:
            self.client_conns[record.peer] = left
        else:
            self.client_conns.pop(record.peer, None)

    def _refused(self, cap, peer):
        """One stderr line per cap kind: the first refusal, then at most one a minute with a count."""
        limits = {'session': MAX_SESSION_CONNS, 'client': MAX_CLIENT_CONNS, 'pending': MAX_PENDING,
                  'total': MAX_TOTAL_CONNS}
        now = time.monotonic()
        last, count = self._refusals.get(cap, (None, 0))
        count += 1
        if last is None or now - last >= REFUSAL_LOG_EVERY:
            self._refusals[cap] = (now, 0)
            label = {'session': 'per-session', 'client': 'per-client-IP', 'pending': 'pending-open',
                     'total': 'total'}[cap]
            self.log(f'preview port connection from {peer} refused: {label} cap of {limits[cap]} reached'
                     + (f' ({count} refused since the last report)' if count > 1 else ''))
        else:
            self._refusals[cap] = (last, count)

    def reap_idle_conns(self, now=None):
        """Close connections idle for IDLE_CLOSE while the global cap is under pressure. Returns how many."""
        now = time.monotonic() if now is None else now
        with self.lock:
            if self.total_conns <= MAX_TOTAL_CONNS * IDLE_PRESSURE:
                return 0
            idle = [r for sp in self.sessions for r in sp.conns if now - r.last >= IDLE_CLOSE]
            for record in idle:
                record.kill()
                self._release(record)
        return len(idle)

    def _idle_checker(self, interval):
        while not self.stop_event.wait(interval):
            try:
                self.reap_idle_conns()
            except Exception as error:
                self.log(f'idle connection check failed: {error}')

    def open_session(self, path, owner):
        sp = SessionPorts(self, path, owner)
        with self.lock:
            if self.closed:
                sp.sock.close()
                raise OSError('preview ports are shutting down')
            self.sessions.add(sp)
        self.acceptor.add(sp.sock, sp._accept_agent)
        return sp

    # -- host port numbers (lock held) ---------------------------------------------------
    def _allocate(self, sp, port):
        """Pick and bind a host port for (session, sandbox port). Returns the number or None."""
        lo, hi = self.range
        taken = {n for other in self.sessions for n in other.reserved.values()}
        known = sp.reserved.get(port)
        # Free numbers first; when the range is full, numbers other sessions only
        # remember for ports that stopped listening (their URLs change if they come back).
        idle = [(other, p, n) for other in self.sessions if other is not sp
                for p, n in other.reserved.items() if p not in other.forwards]
        candidates = ([known] if known is not None else []) + [
            n for n in range(lo, hi + 1) if n not in taken and n not in self.exclude] + [n for _, _, n in idle]
        owners = {n: (other, p) for other, p, n in idle}
        for number in candidates:
            try:
                self._bound[(LOCAL_HOST, number)] = _bind_tcp(LOCAL_HOST, number)
            except OSError:
                if number == known:
                    del sp.reserved[port]  # someone else on the host took it; pick a new one
                continue
            if number in owners and number != known:
                other, other_port = owners[number]
                other.reserved.pop(other_port, None)
            sp.reserved[port] = number
            sp.reserved.move_to_end(port)
            while len(sp.reserved) > MAX_RESERVED:
                stale = next((p for p in sp.reserved if p not in sp.forwards and p != port), None)
                if stale is None:
                    break
                del sp.reserved[stale]
            return number
        self.log(f'no free host port in {lo}-{hi} for sandbox port {port}')
        return None

    # -- Tailscale -------------------------------------------------------------------------
    def _apply_tailscale(self, ip):
        changed = []
        with self.lock:
            old, self.ts_ip = self.ts_ip, ip
            if old == ip:
                return
            for sp in list(self.sessions):
                if sp.closed or not sp.forwards:
                    continue
                for fwd in sp.forwards.values():
                    if old is not None:
                        sp._drop_listener(fwd, old)
                    if ip is not None:
                        sp._bind_tailscale(fwd, ip)
                if old is not None:
                    sp._kill_via(old)
                changed.append(sp)
        for sp in changed:
            sp._notify()

    def set_tailscale(self, enabled):
        """POST /api/settings. Applies live; raises PortsError."""
        with self.toggle_lock:
            if enabled:
                ip = self.tailscale.detect()
                if ip is None:
                    raise PortsError('tailscale_not_found', 'No Tailscale address was found on this machine.')
                self.settings.update(ports_tailscale=True)  # a failed save leaves Tailscale off
                self.ts_on = True
                self._apply_tailscale(ip)
            else:
                # Fail closed: close the tailnet listeners and connections first, then save.
                # A failed save still raises, but nothing stays reachable on the tailnet.
                self.ts_on = False
                self._apply_tailscale(None)
                self.settings.update(ports_tailscale=False)
        return self.settings_payload()

    def refresh(self):
        """Scan the host listeners; re-detect the Tailscale address while the setting is on and
        rebind when it changed. Runs every TAILSCALE_REFRESH seconds."""
        self._scan_host()
        with self.toggle_lock:
            if self.ts_on:
                ip = self.tailscale.detect()
                if ip != self.ts_ip:
                    self.log(f'Tailscale address changed to {ip or "none"}')
                    self._apply_tailscale(ip)

    def _refresher(self, interval):
        while not self.stop_event.wait(interval):
            try:
                self.refresh()
            except Exception as error:
                self.log(f'Tailscale address check failed: {error}')

    def settings_payload(self):
        on = self.ts_on
        with self.lock:
            ip = self.ts_ip
        return {'preview_ports': True, 'ports_tailscale': on, 'tailscale_address': ip if on else None,
                'tailscale_reason': (None if ip else 'not_found') if on else 'disabled', 'ports_range': list(self.range)}

    def close(self):
        self.stop_event.set()
        with self.lock:
            self.closed = True
            sessions = list(self.sessions)
        for sp in sessions:
            sp.close()
        with self.lock:
            for sock in self._bound.values():
                sock.close()
            self._bound.clear()
        self.acceptor.close()
        if self.public is not None:
            self.public.close()
