"""Public internet links for sandbox preview ports: a tunnel program on this host, one per port, on request.

A sandbox has no network of its own, so ngrok and cloudflared cannot run in it. Here they run on the host and
point at the preview port the host already forwards (``terminal_ports``). Consequences:

- Only Ryu opens a link, from the Board. An agent in the sandbox cannot.
- The ngrok login stays on the host.
- A link lives exactly as long as its port: it ends when the server stops, when it is switched off, and when the
  sandbox or this service ends. It is never kept for a port that went away, because another program on the host
  could take that port number.

What the tunnel program prints is untrusted: only a URL of the provider's own form is used, and errors are
reported by their code (ngrok prints the login token in some of its error texts).
"""
import json
import os
import re
import subprocess
import sys
import threading
import time

START_TIMEOUT = 45
MAX_LINKS = 4
PROVIDERS = {'cloudflared': 'Cloudflare', 'ngrok': 'ngrok'}
CLOUDFLARE_URL = re.compile(r'https://[a-z0-9](?:[a-z0-9-]{0,80}[a-z0-9])?\.trycloudflare\.com(?![\w.-])')
NGROK_URL = re.compile(r'https://[a-z0-9](?:[a-z0-9.-]{0,120}[a-z0-9])?\.ngrok(?:-free)?\.(?:app|dev|io)')
NGROK_ERROR = re.compile(r'ERR_NGROK_\d+')
NGROK_HELP = {'ERR_NGROK_108': 'your account already has another ngrok session running',
              'ERR_NGROK_105': 'the ngrok login on Hoster is not valid', 'ERR_NGROK_107': 'the ngrok login on Hoster is not valid',
              'ERR_NGROK_4018': 'ngrok on Hoster has no login yet'}

# Runs where the server runs. Prints the working folder of the process listening on argv[1], or nothing; argv[2]
# (the report folder) when the process was started with a path in it, such as ``http.server -d /report``.
LISTENER_FOLDER = r'''
import os, sys
port, report, inodes = int(sys.argv[1]), sys.argv[2], set()
for table in ("/proc/net/tcp", "/proc/net/tcp6"):
    try:
        with open(table) as rows:
            for row in list(rows)[1:]:
                f = row.split()
                if f[3] == "0A" and int(f[1].rsplit(":", 1)[1], 16) == port:
                    inodes.add("socket:[" + f[9] + "]")
    except OSError:
        pass
for pid in filter(str.isdigit, os.listdir("/proc")):
    try:
        if any(os.readlink(f"/proc/{pid}/fd/{fd}") in inodes for fd in os.listdir(f"/proc/{pid}/fd")):
            with open(f"/proc/{pid}/cmdline") as line:
                named = report in line.read()
            print(report if named else os.readlink(f"/proc/{pid}/cwd")); break
    except OSError:
        pass
'''


class PublicError(Exception):
    def __init__(self, status, code, message):
        super().__init__(message)
        self.status, self.code, self.message = status, code, message

    def payload(self):
        return {'error': self.code, 'message': self.message}


def parse_flags(values):
    """{'cloudflared': path, ...} from repeated ID=PATH flags; ValueError for a bad one."""
    out = {}
    for value in values:
        name, _, path = value.partition('=')
        path = os.path.expanduser(path)
        if name not in PROVIDERS or not os.path.isabs(path):
            raise ValueError(f'--public-link takes cloudflared=/path or ngrok=/path, not {value!r}')
        if not os.path.isfile(path) or not os.access(path, os.X_OK):
            raise ValueError(f'--public-link {name}: {path} is not a program')
        out[name] = path
    return out


class Link:
    """One tunnel process. ``changed`` is called (no locks held) when ``state`` changes."""

    def __init__(self, provider, binary, host_port, changed, log, home):
        self.provider, self.changed, self.log = provider, changed, log
        self.state, self.url, self.error = 'starting', None, None
        self.lock = threading.Lock()
        self.problem = None
        target = f'127.0.0.1:{host_port}'
        env = {key: os.environ[key] for key in ('PATH', 'HOME', 'LANG') if key in os.environ}
        if provider == 'cloudflared':
            # Its own HOME: a config file for a named tunnel in ~/.cloudflared would switch quick tunnels off.
            env['HOME'] = str(home)
            argv = [binary, 'tunnel', '--no-autoupdate', '--url', f'http://{target}']
        else:
            argv = [binary, 'http', target, '--log', 'stdout', '--log-format', 'json']
        self.proc = subprocess.Popen(argv, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
                                     env=env, cwd='/', start_new_session=True)
        threading.Thread(target=self._read, name='public-link', daemon=True).start()
        threading.Thread(target=self._deadline, name='public-link-deadline', daemon=True).start()

    def view(self):
        with self.lock:
            return {'provider': self.provider, 'state': self.state, 'url': self.url, 'error': self.error}

    def _set(self, state, error=None):
        with self.lock:
            if self.state in ('closed', 'failed') or self.state == state:
                return
            self.state, self.error = state, error
            if state != 'open':
                self.url = None
        if state == 'failed':
            self.log(f'public link through {self.provider} failed: {error}')
        self.changed()

    def _line(self, line):
        if self.provider == 'cloudflared':
            found = CLOUDFLARE_URL.search(line)
            if found and self.url is None and 'api.trycloudflare.com' not in found.group(0):
                self.url = found.group(0)
            if 'Registered tunnel connection' in line and self.url:
                self._set('open')
            elif re.search(r'\bERR\b', line) and '429' in line:
                self.problem = 'Cloudflare is limiting new links right now; try again in a few minutes'
            return
        code = NGROK_ERROR.search(line)
        if code:
            self.problem = f'{NGROK_HELP.get(code.group(0), "ngrok refused")} ({code.group(0)})'
        try:
            record = json.loads(line)
        except ValueError:
            return
        url = record.get('url') if isinstance(record, dict) else None
        if isinstance(url, str) and NGROK_URL.fullmatch(url):
            self.url = url
            self._set('open')

    def _read(self):
        with self.proc.stdout as stream:
            for raw in iter(lambda: stream.readline(16384), b''):   # drained for the whole life of the process
                self._line(raw.decode('utf-8', 'replace'))
        code = self.proc.wait()
        self._set('failed', self.problem or f'the {PROVIDERS[self.provider]} program stopped (exit code {code})')

    def _deadline(self):
        end = time.monotonic() + START_TIMEOUT
        while time.monotonic() < end:
            if self.state != 'starting':
                return
            time.sleep(0.25)
        if self.state == 'starting':
            self._set('failed', self.problem or f'{PROVIDERS[self.provider]} gave no link within {START_TIMEOUT} seconds')
            self._kill()

    def close(self):
        with self.lock:
            self.state, self.url = 'closed', None
        self._kill()

    def _kill(self):
        if self.proc.poll() is None:
            self.proc.kill()    # at once: nothing may reach the port through it any more


class PublicLinks:
    """The links of one service, by (port session, sandbox port)."""

    def __init__(self, programs, home, log=None):
        self.programs, self.home = dict(programs), home
        self.log = log or (lambda message: print(f'public links: {message}', file=sys.stderr, flush=True))
        self.lock = threading.Lock()
        self.links = {}

    def providers(self):
        return [{'id': name, 'label': PROVIDERS[name]} for name in PROVIDERS if name in self.programs]

    def view(self, sp, port):
        with self.lock:
            link = self.links.get((sp, port))
        return link.view() if link else None

    def open(self, sp, port, host_port, provider, changed):
        if provider not in self.programs:
            raise PublicError(409, 'no_provider', 'Public links are not set up on this Board (terminal service flag --public-link).')
        with self.lock:
            old = self.links.get((sp, port))
            if old is not None and old.state in ('starting', 'open'):
                return
            if sum(1 for link in self.links.values() if link.state in ('starting', 'open')) >= MAX_LINKS:
                raise PublicError(409, 'too_many_links', f'{MAX_LINKS} public links are open already. Turn one off first.')
            os.makedirs(self.home, mode=0o700, exist_ok=True)
            try:
                self.links[(sp, port)] = Link(provider, self.programs[provider], host_port, changed, self.log, self.home)
            except OSError as error:
                raise PublicError(500, 'link_failed', f'{PROVIDERS[provider]} could not start ({error.strerror}).') from None
        self.log(f'{provider} link requested for preview port {host_port}')

    def drop(self, sp, port=None):
        """End the link of one port, or of every port of a session."""
        with self.lock:
            gone = [self.links.pop(key) for key in list(self.links) if key[0] is sp and port in (None, key[1])]
        for link in gone:
            link.close()
        return bool(gone)

    def close(self):
        with self.lock:
            links, self.links = list(self.links.values()), {}
        for link in links:
            link.close()
