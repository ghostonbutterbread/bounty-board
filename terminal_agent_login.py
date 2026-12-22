"""Per-CLI provider logins for sandbox report agents.

Each CLI gets an isolated HOME under ``<state>/report-agent/logins/<cli>/home``.
The Board runs the CLI's own interactive login command there on Hoster (in a
host PTY); the CLI writes its normal credentials/config files. On every report
agent start those files are copied into the sandbox's tmpfs HOME so the CLI is
logged in inside the sandbox. Removing a provider login deletes that isolated
folder only; the operator's real CLI configuration is never touched.

Claude Code keeps the separate relay token (``--report-agent-token-file``):
its login never enters a sandbox. This store serves Codex, OMP and OpenCode.
"""
import getpass
import os
import pwd
import shutil
import stat
import threading
import time
from pathlib import Path

MAX_FILES = 4000
MAX_TOTAL_BYTES = 64 * 1024 * 1024
MAX_FILE_BYTES = 16 * 1024 * 1024
SKIP_DIRS = {'.cache', 'log', 'logs'}


class AgentLogins:
    """Normal login flows on Hoster for the sandbox CLIs that support them."""

    def __init__(self, root, *, enabled=True):
        self.root = Path(root)
        self.enabled = bool(enabled)
        self._lock = threading.Lock()

    def supports(self, cli_id):
        return cli_id in ('codex', 'omp', 'opencode')

    @staticmethod
    def _safe_dir(path):
        """Create or verify a private real directory. Refuse symlinks and non-directories."""
        try:
            info = os.lstat(path)
        except FileNotFoundError:
            os.mkdir(path, 0o700)
            info = os.lstat(path)
        if stat.S_ISLNK(info.st_mode) or not stat.S_ISDIR(info.st_mode):
            raise ValueError('login directory is not a real directory')
        if info.st_uid != os.getuid():
            raise ValueError('login directory is owned by another user')
        if info.st_mode & 0o077:
            os.chmod(path, 0o700)
            info = os.lstat(path)
            if stat.S_ISLNK(info.st_mode) or not stat.S_ISDIR(info.st_mode):
                raise ValueError('login directory changed')
        return path

    def prepare(self):
        try:
            self.root.mkdir(mode=0o700, parents=True, exist_ok=True)
        except FileExistsError:
            pass
        self._safe_dir(self.root)

    def folder(self, cli_id):
        return self.root / ci(cli_id)

    def home(self, cli_id):
        return self.folder(cli_id) / 'home'

    def marker(self, cli_id):
        return self.folder(cli_id) / 'login.ok'

    def prepare_cli(self, cli_id):
        self.prepare()
        folder = self._safe_dir(self.folder(cli_id))
        return self._safe_dir(Path(folder) / 'home')

    def env(self, cli_id):
        home = str(self.home(cli_id))
        path = os.environ.get('PATH') or '/usr/local/bin:/usr/bin:/bin'
        try:
            user = pwd.getpwuid(os.getuid()).pw_name
        except KeyError:
            user = getpass.getuser()
        return {
            'HOME': home,
            'XDG_CONFIG_HOME': os.path.join(home, '.config'),
            'XDG_DATA_HOME': os.path.join(home, '.local', 'share'),
            'XDG_STATE_HOME': os.path.join(home, '.local', 'state'),
            'XDG_CACHE_HOME': os.path.join(home, '.cache'),
            'CODEX_HOME': os.path.join(home, '.codex'),
            'PATH': path,
            'TERM': 'xterm-256color',
            'LANG': 'C.UTF-8',
            'USER': user,
            'LOGNAME': user,
            'SHELL': '/bin/bash',
        }

    def command(self, cli_id, binary):
        if cli_id == 'codex':
            return [binary, 'login', '--device-auth']
        if cli_id == 'omp':
            return [binary, 'login']
        if cli_id == 'opencode':
            return [binary, 'auth', 'login']
        raise ValueError(f'{cli_id} has no interactive login')

    def state(self, cli_id):
        marker = self.marker(cli_id)
        ready = False
        saved_at = None
        if self.enabled:
            try:
                info = os.lstat(marker)
                ready = stat.S_ISREG(info.st_mode) and self._has_files(cli_id)
                if ready:
                    saved_at = int(info.st_mtime)
            except OSError:
                ready = False
        label = {'codex': 'Codex', 'omp': 'OMP', 'opencode': 'OpenCode'}.get(cli_id, cli_id)
        return {
            'ready': ready,
            'reason': None if ready else ('not_supported' if not self.enabled else 'missing'),
            'message': None if ready else (
                'The report agent is off on this Board.' if not self.enabled
                else f'{label} is not logged in. Open Log in to sign in on Hoster.'),
            'saved_at': saved_at,
            'editable': self.enabled and self.supports(cli_id),
        }

    def mark(self, cli_id, code):
        """Mark the provider logged in after its login process exits 0 with files."""
        if code != 0:
            return False
        try:
            folder = self._safe_dir(self.folder(cli_id))
        except ValueError:
            return False
        if not self._has_files(cli_id):
            return False
        marker = self.marker(cli_id)
        tmp = folder / f'.login.ok.{os.getpid()}.{os.urandom(4).hex()}'
        fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
        try:
            with os.fdopen(fd, 'wb') as stream:
                stream.write(f'{int(time.time())}\n'.encode())
                stream.flush()
                os.fsync(stream.fileno())
            os.replace(tmp, marker)
        except BaseException:
            try:
                os.unlink(tmp)
            except OSError:
                pass
            raise
        return True

    def remove(self, cli_id):
        folder = self.folder(cli_id)
        try:
            info = os.lstat(folder)
        except OSError:
            return
        if stat.S_ISLNK(info.st_mode) or not stat.S_ISDIR(info.st_mode):
            os.unlink(folder)
        else:
            shutil.rmtree(folder, ignore_errors=True)

    def files(self, cli_id):
        """Regular files of the isolated login HOME for the sandbox tmpfs HOME."""
        if not self.state(cli_id)['ready']:
            return {}
        home = self.home(cli_id)
        try:
            info = os.lstat(home)
        except OSError:
            return {}
        if stat.S_ISLNK(info.st_mode) or not stat.S_ISDIR(info.st_mode) or info.st_uid != os.getuid():
            return {}
        out, total, count = {}, 0, 0
        with self._lock:
            for base, dirs, names in os.walk(home, followlinks=False):
                dirs[:] = [d for d in dirs if d not in SKIP_DIRS and not os.path.islink(os.path.join(base, d))]
                for name in names:
                    full = os.path.join(base, name)
                    try:
                        info = os.lstat(full)
                    except OSError:
                        continue
                    if not stat.S_ISREG(info.st_mode) or info.st_size > MAX_FILE_BYTES:
                        continue
                    rel = os.path.relpath(full, home)
                    parts = rel.split(os.sep)
                    if any(p in ('', '.', '..') or '\x00' in p for p in parts):
                        continue
                    try:
                        with open(full, 'rb') as stream:
                            data = stream.read(MAX_FILE_BYTES + 1)
                    except OSError:
                        continue
                    if len(data) > MAX_FILE_BYTES or count + 1 > MAX_FILES or total + len(data) > MAX_TOTAL_BYTES:
                        continue
                    out['/'.join(parts)] = data
                    total += len(data)
                    count += 1
        return out

    def _has_files(self, cli_id):
        home = self.home(cli_id)
        try:
            if not stat.S_ISDIR(os.lstat(home).st_mode):
                return False
        except OSError:
            return False
        for base, dirs, names in os.walk(home, followlinks=False):
            dirs[:] = [d for d in dirs if d not in SKIP_DIRS and not os.path.islink(os.path.join(base, d))]
            for name in names:
                full = os.path.join(base, name)
                try:
                    if stat.S_ISREG(os.lstat(full).st_mode):
                        return True
                except OSError:
                    continue
        return False


def ci(cli_id):
    """Only registry CLI ids ever reach the path; refuse anything else outright."""
    import terminal_agent_cli as cli
    if not isinstance(cli_id, str) or cli_id not in cli.REGISTRY or not cli.CLI_ID_RE.fullmatch(cli_id):
        raise ValueError('unknown CLI')
    return cli_id
