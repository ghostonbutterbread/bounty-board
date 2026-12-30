"""Agent connect: attach the Board to an agent already running in Herdr on Hoster.

No sandbox. ``GET /api/agents/active`` lists Herdr agents (``herdr --session S
agent list``) whose working directory is inside the report's lane or program
folder; the WebSocket ``kind=connect`` runs ``herdr --session S agent attach
<pane>`` (argv list, no shell, never ``--takeover``) in a host PTY owned by
the service and fans it out to viewers like a shell session.

This is host access through the agent's TUI: whoever is signed in to the
terminal can type into that agent, and the agent runs with the host user's
rights. That is why it is off by default (``--agent-connect``), uses the same
auth, Origin and CSRF rules as the shell, and is capped at 4 sessions.

Herdr pane ids are session-local and can be reused after a pane closes, so an
attach re-runs ``agent list`` and requires the pane to still carry the same
``terminal_id`` and agent session value. Closing the last viewer ends only the
attach client after a short grace (SIGHUP, then SIGTERM, to the process group
the service spawned); the agent's own process is never signalled.

Seen: Herdr keeps an agent "done" (green) until someone looks at it, and an
attached view does not count as looking. The browser says ``{"t": "seen"}`` when
the user acts inside the agent's view (static/modules/report-agent.js), and only
then ``Herdr.mark_seen`` clears it. An open view nobody touches clears nothing.

Every string from Herdr is display-escaped (control, bidi and invisible
characters become ``\\xNN``/``\\uNNNN``) and items carry ``unsafe_chars`` when
the raw value had any.

The writer of a report: BBH records the agent that added a finding to the
ledger (``agent_session``: CLI, agent session id, Herdr session and pane, from
that agent's environment). For a report that maps to a ledger finding, the
scoped list marks the running agent with that session id (``match: "author"``,
``author_match: "session"``) or, without one, the same CLI in the recorded pane
of this Herdr session (``author_match: "pane"``: pane ids are reused, so this is
a hint: a pane closed and reused, or a Claude Code ``/clear``, also lands here),
and lists it even when its working directory is elsewhere. The
response's ``author`` says what was recorded and whether it is running. The
ledger is agent-written data: it only ranks the list, and an attach is checked
against Herdr exactly as for any other row.
"""
import json
import os
import re
import secrets
import signal
import socket
import subprocess
import sys
import threading
import time
from pathlib import Path

import report_artifacts as ra
import taxonomy
import terminal_finished
import terminal_pty
import terminal_sandbox as sb

MAX_SESSIONS = 4
LIST_TIMEOUT = 10
LIST_MAX = 2 * 1024 * 1024
GRACE = 5               # seconds after the last viewer leaves before the attach client ends
PANE_RE = re.compile(r'[A-Za-z0-9][A-Za-z0-9:_.-]{0,63}')
TERMINAL_RE = re.compile(r'[A-Za-z0-9][A-Za-z0-9_.-]{0,127}')
REF_RE = re.compile(r'[^\x00-\x1f\x7f]{1,1024}')
SESSION_NAME_RE = re.compile(r'[A-Za-z0-9][A-Za-z0-9_.-]{0,63}')
STATUS_ORDER = {'working': 0, 'blocked': 1, 'idle': 2, 'done': 3}
AUTHOR_KEYS = ('cli', 'id', 'herdr_session', 'pane_id', 'recorded_at')
CLI_NAME_RE = re.compile(r'[a-z][a-z0-9-]{0,31}')
TEXT_LIMIT = 300
LABEL_MAX = 80
SPAWN_KINDS = ('claude', 'codex', 'omp', 'opencode')
SPAWN_NAME_RE = re.compile(r'[a-z][a-z0-9_-]{0,31}')
SPAWN_PROMPT_MAX = 8 * 1024
SPAWN_UNSAFE = re.compile('[\x00-\x08\x0b-\x1f\x7f-\x9f\u00ad\u061c\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff\u2028\u2029]')
HERDR_ID_RE = re.compile(r'[A-Za-z0-9][A-Za-z0-9:_.-]{0,63}')   # a workspace or tab id
# Words bounty platforms add to a program's folder name: sumsub-mbb-og, paddle-com-public-bug-bounty-program.
PROGRAM_TAIL_RE = re.compile(r'(.+?)[-_ ]+(?:og|bb|bbp|mbb|vdp|com|public|bug|bounty|program)', re.IGNORECASE)
CREATE_TIMEOUT = 30
START_TIMEOUT = 45
API_TIMEOUT = 3         # seconds for one request on Herdr's API socket
# Same sets as recon_intel (UNSAFE_CHARS for the flag, DISPLAY_ESCAPE for display).
UNSAFE_CHARS = re.compile('[\x00-\x1f\x7f-\x9f­؜​-‏‪-‮⁠-⁩  ﻿]')
DISPLAY_ESCAPE = re.compile('[\x00-\x1f\x7f-\x9f­؜​‎‏‪-‮⁠-⁩  ﻿]')


class ConnectError(Exception):
    def __init__(self, status, code, message):
        super().__init__(message)
        self.status, self.code, self.message = status, code, message

    def payload(self):
        return {'error': self.code, 'message': self.message}


def escape(value):
    if value is None:
        return None
    value = str(value)
    value = DISPLAY_ESCAPE.sub(lambda m: f'\\x{ord(m.group()):02x}' if ord(m.group()) < 0x100 else f'\\u{ord(m.group()):04x}', value)
    return value if len(value) <= TEXT_LIMIT else value[:TEXT_LIMIT - 1] + '…'


def unsafe(*values):
    return any(isinstance(v, str) and UNSAFE_CHARS.search(v) for v in values)


def inside(path, base):
    """True when ``path`` is ``base`` or below it, on a separator boundary (never a string prefix)."""
    return path == base or path.startswith(base.rstrip('/') + '/')


def _str(value):
    return value if isinstance(value, str) else None


def slug(value):
    return re.sub(r'[^a-z0-9]+', '-', value.lower()).strip('-')


def short_program(program):
    """What a program is called in Herdr: its folder name without the platform's words (sumsub-mbb-og: sumsub)."""
    while match := PROGRAM_TAIL_RE.fullmatch(program):
        program = match.group(1)
    return program


def finding_topic(fid, finding):
    """The tab of an agent on a finding: "D20 XSS", or "D20" when the ledger has no class for it."""
    finding = finding or {}
    return f'{fid} {taxonomy.short_class(finding.get("class_name", finding.get("class")))}'.strip()


def auto_names(program, what):
    """Names to try for an agent nobody named: pinterest-d20, then pinterest-d20-2 while that one runs."""
    base = slug(f'{short_program(program)}-{what}')
    base = (base if SPAWN_NAME_RE.match(base) else f'agent-{base}')[:25].rstrip('-')
    return [base, *(f'{base}-{n}' for n in range(2, 6)), f'{base}-{secrets.token_hex(3)}']


class Herdr:
    """The subset of the Herdr CLI used here. ``binary`` and ``session`` come from flags."""

    def __init__(self, binary, session, env=None):
        self.binary, self.session = str(binary), session
        self.env = env
        self.socket_path = None
        self.focus_lock = threading.Lock()
        self.place_lock = threading.Lock()

    def list_agents(self):
        try:
            result = subprocess.run([self.binary, '--session', self.session, 'agent', 'list'], capture_output=True,
                                    timeout=LIST_TIMEOUT, env=self.env, stdin=subprocess.DEVNULL)
        except (OSError, subprocess.TimeoutExpired):
            raise ConnectError(502, 'herdr_failed', 'Herdr did not answer. Is the Herdr server running?') from None
        if result.returncode != 0 or len(result.stdout) > LIST_MAX:
            raise ConnectError(502, 'herdr_failed', 'Herdr could not list the agents.')
        try:
            data = json.loads(result.stdout.decode('utf-8'))
            agents = data['result']['agents']
        except (ValueError, UnicodeError, KeyError, TypeError):
            raise ConnectError(502, 'herdr_failed', 'Herdr returned something unexpected.') from None
        if not isinstance(agents, list):
            raise ConnectError(502, 'herdr_failed', 'Herdr returned something unexpected.')
        return [a for a in agents if isinstance(a, dict)]

    def attach_argv(self, pane):
        return [self.binary, '--session', self.session, 'agent', 'attach', pane]  # never --takeover

    def _call(self, args, timeout):
        """One Herdr CLI request: (result, None) on success, (None, error_code) when Herdr reports an error."""
        try:
            result = subprocess.run([self.binary, '--session', self.session, *args], capture_output=True,
                                    timeout=timeout, env=self.env, stdin=subprocess.DEVNULL)
        except (OSError, subprocess.TimeoutExpired):
            raise ConnectError(502, 'herdr_failed', 'Herdr did not answer. Is the Herdr server running?') from None
        if result.returncode != 0:
            code = 'herdr_failed'
            try:
                data = json.loads(result.stderr.decode('utf-8'))
                error = data.get('error') if isinstance(data, dict) else None
                if isinstance(error, dict) and isinstance(error.get('code'), str):
                    code = error['code']
            except (ValueError, UnicodeError):
                pass
            return None, code
        if len(result.stdout) > LIST_MAX:
            return None, 'herdr_failed'
        try:
            data = json.loads(result.stdout.decode('utf-8'))
            out = data.get('result')
        except (ValueError, UnicodeError, AttributeError):
            return None, 'herdr_failed'
        return (out, None) if isinstance(out, dict) else (None, 'herdr_failed')

    def _connect(self):
        """A connection to the session's API socket; Herdr says where it is."""
        for path in (self.socket_path, None):
            if path is None:
                try:
                    result = subprocess.run([self.binary, '--session', self.session, 'status', '--json'], capture_output=True,
                                            timeout=LIST_TIMEOUT, env=self.env, stdin=subprocess.DEVNULL)
                    path = json.loads(result.stdout.decode('utf-8'))['server']['socket']
                except (OSError, subprocess.TimeoutExpired, ValueError, UnicodeError, KeyError, TypeError):
                    path = None
                if not isinstance(path, str) or not path:
                    raise ConnectError(502, 'herdr_failed', 'Herdr did not say where its socket is. Is the Herdr server running?')
            conn = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
            conn.settimeout(API_TIMEOUT)
            try:
                conn.connect(path)
            except OSError:
                conn.close()
                self.socket_path = None
                continue
            self.socket_path = path
            return conn
        raise ConnectError(502, 'herdr_failed', 'Herdr did not answer. Is the Herdr server running?')

    def request(self, method, params):
        """One API request; the result object, or ConnectError. For what the CLI has no command for."""
        data = b''
        try:
            with self._connect() as conn:
                conn.sendall(json.dumps({'id': 'bounty-board', 'method': method, 'params': params}).encode() + b'\n')
                while not data.endswith(b'\n') and len(data) <= LIST_MAX:
                    chunk = conn.recv(1 << 16)
                    if not chunk:
                        break
                    data += chunk
        except OSError:
            raise ConnectError(502, 'herdr_failed', f'Herdr did not answer {method}.') from None
        try:
            reply = json.loads(data.decode('utf-8'))
            error, result = reply.get('error'), reply.get('result')
        except (ValueError, UnicodeError, AttributeError):
            error = result = None
        if isinstance(error, dict):
            if error.get('code') == 'agent_not_found':
                raise ConnectError(409, 'agent_gone', 'That agent is no longer running.')
            raise ConnectError(502, 'herdr_failed', f'Herdr refused {method} ({escape(error.get("code"))}).')
        if not isinstance(result, dict):
            raise ConnectError(502, 'herdr_failed', f'Herdr returned something unexpected for {method}.')
        return result

    def mark_seen(self, pane, terminal_id):
        """Clear the agent's "done" in Herdr. True when it was done and is not any more.

        Focusing is Herdr's only way to mark an agent seen, and it takes the open Herdr
        windows along. So focus goes straight back to where it was. The exception: when
        the pane it would go back to is itself waiting as done, going back would clear
        that one unread, so focus stays on the agent just opened.
        """
        with self.focus_lock:   # two at once would each go "back" to the other's agent
            agent = self.request('agent.get', {'target': pane}).get('agent')
            if not isinstance(agent, dict) or agent.get('terminal_id') != terminal_id:
                raise ConnectError(409, 'agent_gone', 'That agent is no longer in that pane.')
            if agent.get('agent_status') != 'done':
                return False
            result = self.request('session.snapshot', {})
            snapshot = result.get('snapshot') if isinstance(result.get('snapshot'), dict) else result
            back, agents = _str(snapshot.get('focused_pane_id')), snapshot.get('agents')
            if not isinstance(agents, list):
                raise ConnectError(502, 'herdr_failed', 'Herdr returned something unexpected for session.snapshot.')
            unread = any(isinstance(a, dict) and a.get('pane_id') == back and a.get('agent_status') == 'done' for a in agents)
            after = self.request('agent.focus', {'target': pane}).get('agent')
            if back and back != pane and not unread:
                try:
                    self.request('pane.focus', {'pane_id': back})
                except ConnectError as error:   # cleared all the same; its windows now show this agent
                    print(f'agent connect: Herdr focus did not return to {escape(back)}: {error.message}', file=sys.stderr, flush=True)
            if not isinstance(after, dict) or after.get('agent_status') == 'done':
                raise ConnectError(502, 'not_cleared', 'Herdr still shows this agent as done.')
            return True

    def _rows(self, group):
        """``herdr workspace list`` or ``herdr pane list``."""
        result, code = self._call([group, 'list'], LIST_TIMEOUT)
        rows = result.get(f'{group}s') if code is None else None
        if not isinstance(rows, list):
            raise ConnectError(502, 'herdr_failed', f'Herdr could not list its {group}s.')
        return [row for row in rows if isinstance(row, dict)]

    def find_workspace(self, program):
        """The workspace Ryu has for a program (its folder), or None: the one with its name, else the first in
        the sidebar where most panes run in its folder. Labels are typed by hand ("pintrest", "valuve"), and a
        named workspace can have its panes elsewhere, so neither is enough alone."""
        folder = os.path.basename(program)
        names = [slug(folder), slug(short_program(folder))]
        total, here = {}, {}
        for pane in self._rows('pane'):
            where = pane.get('workspace_id')
            total[where] = total.get(where, 0) + 1
            if any(_str(pane.get(key)) and '\0' not in pane[key] and inside(os.path.realpath(pane[key]), program)
                   for key in ('cwd', 'foreground_cwd')):
                here[where] = here.get(where, 0) + 1
        best = None
        for space in self._rows('workspace'):
            ident, label = space.get('workspace_id'), slug(_str(space.get('label')) or '')
            if not isinstance(ident, str) or not HERDR_ID_RE.fullmatch(ident):
                continue
            rank = names.index(label) if label in names else 2 if here.get(ident, 0) * 2 > total.get(ident, 0) else None
            if rank is not None and (best is None or rank < best[0]):
                best = rank, space
        return best and best[1]

    def open_tab(self, cwd, label, program):
        """A new unfocused tab ``label`` with a shell in ``cwd``, in the workspace of ``program`` (its folder; made
        when there is none): {pane_id, tab_id, tab, workspace_id, workspace}, the last of each its label."""
        with self.place_lock:   # two at once would each make the program's workspace
            space = self.find_workspace(program)
            if space is not None:
                result, code = self._call(['tab', 'create', '--workspace', space['workspace_id'], '--cwd', cwd, '--label', label,
                                           '--no-focus'], CREATE_TIMEOUT)
            else:
                result, code = self._call(['workspace', 'create', '--cwd', cwd, '--label', short_program(os.path.basename(program)),
                                           '--no-focus'], CREATE_TIMEOUT)
                space = result.get('workspace') if code is None else None
            if code is not None:
                raise ConnectError(502, 'spawn_failed', f'Herdr could not open a tab for the agent ({escape(code)}).')
            tab, pane = result.get('tab'), result.get('root_pane')
            ids = [row.get(key) if isinstance(row, dict) else None
                   for row, key in ((space, 'workspace_id'), (tab, 'tab_id'), (pane, 'pane_id'))]
            if not all(isinstance(ident, str) and HERDR_ID_RE.fullmatch(ident) for ident in ids):
                raise ConnectError(502, 'herdr_failed', 'Herdr returned something unexpected.')
            if tab.get('label') != label:   # a new workspace's first tab is called "1"
                renamed, code = self._call(['tab', 'rename', ids[1], label], LIST_TIMEOUT)
                if code is None:
                    tab = renamed.get('tab') if isinstance(renamed.get('tab'), dict) else tab
                else:   # only its name: the agent can start all the same, and the answer says what the tab is called
                    print(f'agent connect: Herdr did not rename tab {ids[1]} ({escape(code)})', file=sys.stderr, flush=True)
        return {'workspace_id': ids[0], 'workspace': escape(space.get('label')), 'tab_id': ids[1], 'tab': escape(tab.get('label')),
                'pane_id': ids[2]}

    def close_tab(self, tab_id):
        """Remove a tab this service opened when its agent could not start; Herdr closes a workspace with its last tab."""
        try:
            _, code = self._call(['tab', 'close', tab_id], LIST_TIMEOUT)
        except ConnectError as error:
            code = error.code
        if code is not None:   # the start's own error is what the user gets
            print(f'agent connect: the empty Herdr tab {tab_id} is still open ({escape(code)})', file=sys.stderr, flush=True)

    def start_agent(self, name, kind, pane_id, args=()):
        """Start a supported interactive agent in the new tab's shell pane; returns Herdr's AgentInfo.
        ``args`` go to the agent's own command line."""
        extra = ['--', *args] if args else []
        result, code = self._call(['agent', 'start', name, '--kind', kind, '--pane', pane_id, *extra], START_TIMEOUT)
        if code is not None:
            if code == 'agent_name_taken':
                raise ConnectError(409, 'agent_name_taken', f'An agent named "{name}" is already running. Pick another name.')
            if code == 'invalid_agent_name':
                raise ConnectError(400, 'bad_name', 'That agent name is invalid.')
            if code == 'unsupported_agent_kind':
                raise ConnectError(400, 'bad_kind', 'Herdr does not support that agent kind.')
            raise ConnectError(502, 'spawn_failed', 'Herdr could not start the agent in its new tab.')
        agent = result.get('agent')
        if not isinstance(agent, dict) or not isinstance(agent.get('pane_id'), str) or not isinstance(agent.get('terminal_id'), str):
            raise ConnectError(502, 'herdr_failed', 'Herdr returned something unexpected.')
        return agent

    def prompt_agent(self, name, text):
        """Submit the first prompt after a successful start (does not wait for the turn to settle)."""
        result, code = self._call(['agent', 'prompt', name, text], LIST_TIMEOUT)
        if code is not None:
            if code == 'agent_blocked':
                raise ConnectError(409, 'agent_blocked', 'The agent is waiting at a prompt; open it and answer there first.')
            if code == 'agent_not_found':
                raise ConnectError(404, 'agent_gone', 'The agent is no longer running.')
            raise ConnectError(502, 'prompt_failed', 'Herdr could not send the first prompt.')
        return result


def session_ref(agent):
    ref = agent.get('agent_session')
    return _str(ref.get('value')) if isinstance(ref, dict) else None


def clean_author(raw):
    """The ledger's ``agent_session`` record, or None. Only bounded single-line strings are kept;
    a record without a session id or a pane is useless for matching and is dropped."""
    if not isinstance(raw, dict):
        return None
    out = {}
    for key in AUTHOR_KEYS:
        value = raw.get(key)
        if isinstance(value, str) and value and REF_RE.fullmatch(value) and len(value) <= 300 and not unsafe(value):
            out[key] = value
    if 'cli' in out and not CLI_NAME_RE.fullmatch(out['cli']):
        del out['cli']
    if 'pane_id' in out and not PANE_RE.fullmatch(out['pane_id']):
        del out['pane_id']
    return out if ('id' in out or 'pane_id' in out) else None


def ledger_finding(root, sel, fid):
    """The lane ledger's finding ``fid``, or None."""
    try:
        lane_fd = ra.open_lane(str(root), sel['family'], sel['program'], sel['lane'])
    except OSError:
        return None
    try:
        findings = sb._ledger_findings(lane_fd)
    finally:
        os.close(lane_fd)
    return next((finding for finding in findings if finding['fid'] == fid), None)


def report_finding(root, sel):
    """The ledger finding this report belongs to (same mapping as the sandbox mount: packet
    folder, or the finding's recorded report path), or None."""
    try:
        mount = sb.resolve_mount(root, sel)
    except sb.SandboxError:
        return None
    return ledger_finding(root, sel, mount.fid) if mount.fid else None


def report_author(root, sel):
    """``agent_session`` of the finding this report belongs to, or None."""
    return clean_author((report_finding(root, sel) or {}).get('agent_session'))


class ConnectSession:
    """One attach client in a host PTY, shared by every viewer of that agent."""

    def __init__(self, hub, key, pane, terminal_id, ref):
        self.hub = hub
        self.key = key
        self.pane, self.terminal_id, self.ref = pane, terminal_id, ref
        self.pty = None
        self.closed = False
        self.grace_timer = None
        self.marking = False    # one mark_seen at a time per agent
        self.lock = threading.Lock()


class ConnectHub:
    def __init__(self, *, enabled, root, herdr=None, max_sessions=MAX_SESSIONS, grace=GRACE, pty_env=None,
                 clock=time.monotonic, labels_path=None, claude_projects=None):
        self.enabled = bool(enabled)
        self.root = os.path.realpath(str(root))
        self.herdr = herdr
        self.max_sessions = max_sessions
        self.grace = grace
        self.pty_env = pty_env
        self.clock = clock
        self.claude_projects = Path(claude_projects or os.path.expanduser('~/.claude/projects'))
        self.lock = threading.Lock()
        self.sessions = {}
        # Ryu's names for Herdr agents (Agents page), keyed by Herdr's terminal_id (pane ids are reused).
        self.labels_path = Path(labels_path) if labels_path else None
        self.labels = self._load_labels()

    def _load_labels(self):
        if self.labels_path is None:
            return {}
        try:
            fd = os.open(self.labels_path, os.O_RDONLY | os.O_NOFOLLOW)
            with os.fdopen(fd, 'rb') as stream:
                data = json.loads(stream.read(512 * 1024).decode('utf-8'))
        except (OSError, ValueError, UnicodeError):
            return {}
        if not isinstance(data, dict):
            return {}
        return {k: v for k, v in data.items() if isinstance(k, str) and TERMINAL_RE.fullmatch(k) and isinstance(v, str)
                and v and len(v) <= LABEL_MAX and not unsafe(v)}

    def set_label(self, body):
        """POST /api/agents/label {terminal_id, name}: name a Herdr agent in the Board ('' removes it)."""
        if not isinstance(body, dict) or set(body) != {'terminal_id', 'name'}:
            raise ConnectError(400, 'bad_request', 'Send terminal_id and name.')
        terminal_id, name = body['terminal_id'], body['name']
        if not isinstance(terminal_id, str) or not TERMINAL_RE.fullmatch(terminal_id):
            raise ConnectError(400, 'bad_agent', 'The agent reference is invalid.')
        if not isinstance(name, str) or len(name) > LABEL_MAX or unsafe(name):
            raise ConnectError(400, 'bad_name', f'A name is plain text of at most {LABEL_MAX} characters.')
        if self.labels_path is None:
            raise ConnectError(409, 'labels_unavailable', 'Names cannot be saved on this service.')
        name = name.strip()
        with self.lock:
            labels = dict(self.labels)
            if name:
                labels[terminal_id] = name
            else:
                labels.pop(terminal_id, None)
            if len(labels) > 2000:
                raise ConnectError(409, 'too_many_labels', 'Too many named agents.')
            self.labels_path.parent.mkdir(parents=True, exist_ok=True)
            tmp = self.labels_path.with_name(f'.{self.labels_path.name}.{os.getpid()}.{threading.get_ident()}.tmp')
            fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC | os.O_NOFOLLOW, 0o600)
            with os.fdopen(fd, 'w', encoding='utf-8') as stream:
                json.dump(labels, stream)
            os.replace(tmp, self.labels_path)
            self.labels = labels
        return {'terminal_id': terminal_id, 'name': name}

    def handle_post(self, path, body):
        try:
            if path == '/api/agents/spawn':
                return 200, self.spawn(body)
            if path == '/api/agents/resume':
                return 200, self.resume_writer(body)
            if path == '/api/agents/label':
                return 200, self.set_label(body)
        except ConnectError as error:
            return error.status, error.payload()
        return None

    def _spawn_location(self, body):
        """(cwd, lane, topic): a report's finding packet folder and "D20 XSS", or a lane folder inside --root and None."""
        if 'selector' in body:
            try:
                sel = sb.clean_selector(body['selector'])
                mount = sb.resolve_mount(self.root, sel)
            except sb.SandboxError as error:
                status = {'bad_selector': 400, 'report_not_found': 404, 'not_in_packet': 409, 'unsafe_folder': 409}.get(error.code, 500)
                raise ConnectError(status, error.code, error.message) from None
            if not mount.still_valid():
                raise ConnectError(409, 'report_gone', 'The report folder moved or changed. Refresh and try again.')
            lane = os.path.join(self.root, sel['family'], sel['program'], sel['lane'])
            return mount.path, lane, finding_topic(mount.fid, ledger_finding(self.root, sel, mount.fid)) if mount.fid else None
        lane = body.get('lane')
        if (not isinstance(lane, dict) or set(lane) != {'family', 'program', 'lane'}
                or any(not isinstance(lane.get(k), str) for k in ('family', 'program', 'lane'))):
            raise ConnectError(400, 'bad_lane', 'Send lane as {family, program, lane}.')
        family, program, lane_name = lane['family'], lane['program'], lane['lane']
        for value in (family, program, lane_name):
            if not value or len(value) > 200 or value in ('.', '..') or '/' in value or '\\' in value or '\0' in value:
                raise ConnectError(400, 'bad_lane', 'That lane name is invalid.')
        try:
            fd = ra.open_lane(self.root, family, program, lane_name)
        except OSError:
            raise ConnectError(404, 'lane_not_found', 'That lane folder was not found.') from None
        os.close(fd)
        path = os.path.join(self.root, family, program, lane_name)
        return path, path, None

    def _open_agent(self, kind, folder, lane, topic, name=None, args=()):
        """Start an agent in ``folder``, in a new tab of its program's Herdr workspace: (row, name, the tab).
        The tab is called what Ryu typed, else after the finding ("D20 XSS"), else after the agent."""
        program = os.path.dirname(lane)
        names = [name] if name else auto_names(os.path.basename(program), topic.split()[0] if topic else kind)
        tab = self.herdr.open_tab(folder, name or topic or kind, program)
        try:
            for name in names:
                try:
                    started = self.herdr.start_agent(name, kind, tab['pane_id'], args)
                    break
                except ConnectError as error:
                    if error.code != 'agent_name_taken' or name == names[-1]:
                        raise
        except BaseException:
            self.herdr.close_tab(tab['tab_id'])
            raise
        return self._row(started, lane=lane) or self._row(started), name, tab

    def spawn(self, body):
        """POST /api/agents/spawn: start an agent (no sandbox) in a report's finding folder or a lane folder, in a
        tab of the program's Herdr workspace. terminal_service enforces the client IP allowlist before this runs."""
        if not self.enabled:
            raise ConnectError(409, 'agent_connect_disabled', 'Agent connect is off (start the terminal service with --agent-connect).')
        if self.herdr is None:
            raise ConnectError(502, 'herdr_failed', 'Herdr is not configured on this service.')
        allowed = {'selector', 'lane', 'kind', 'name', 'prompt'}
        if (not isinstance(body, dict) or set(body) - allowed or 'kind' not in body
                or ('selector' in body) == ('lane' in body)):
            raise ConnectError(400, 'bad_request', 'Send kind and either selector or lane (name and prompt are optional).')
        kind = body['kind']
        if not isinstance(kind, str) or kind not in SPAWN_KINDS:
            raise ConnectError(400, 'bad_kind', 'Pick claude, codex, omp or opencode.')
        name = body.get('name')
        if name is not None and (not isinstance(name, str) or not SPAWN_NAME_RE.fullmatch(name)):
            raise ConnectError(400, 'bad_name', 'A name is 1-32 lowercase letters, digits, dashes or underscores, starting with a letter.')
        prompt = body.get('prompt')
        if prompt is not None:
            if not isinstance(prompt, str) or not prompt.strip():
                raise ConnectError(400, 'bad_prompt', 'The first prompt is empty.')
            try:
                encoded = prompt.encode('utf-8')
            except UnicodeError:
                raise ConnectError(400, 'bad_prompt', 'The first prompt is not valid text.') from None
            if len(encoded) > SPAWN_PROMPT_MAX:
                raise ConnectError(400, 'bad_prompt', 'The first prompt is longer than 8 KiB.')
            if SPAWN_UNSAFE.search(prompt):
                raise ConnectError(400, 'unsafe_chars', 'The first prompt contains control or invisible characters.')
        folder, lane, topic = self._spawn_location(body)
        item, name, tab = self._open_agent(kind, folder, lane, topic, name)
        prompted, warning = False, None
        if prompt is not None:
            try:
                self.herdr.prompt_agent(name, prompt)
                prompted = True
            except ConnectError as error:
                warning = f'The agent started, but the first prompt was not sent: {error.message}'
        return {'agent': item, 'name': name, 'workspace_id': tab['workspace_id'], 'workspace': tab['workspace'], 'tab': tab['tab'],
                'prompted': prompted, 'warning': warning}

    # -- the agent that wrote a report, after it closed --------------------------------
    def _writer(self, sel):
        """(session id, transcript path) of the report's recorded Claude Code writer, or (id or None, None)."""
        author = report_author(self.root, sel) or {}
        if author.get('cli') not in (None, 'claude'):
            return None, None
        ref = author.get('id')
        return ref, terminal_finished.session_transcript(self.claude_projects, ref)

    def finished(self, query):
        """GET /api/agents/finished?<selector>: the end of the conversation of the agent that wrote this report,
        when it is not running: {finished, messages, cli, resume} or {messages: []}."""
        if not self.enabled:
            return {'messages': []}
        ref, path = self._writer(sb.clean_selector(query))
        if path is None or any(session_ref(agent) == ref for agent in self.herdr.list_agents()):
            return {'messages': []}
        try:
            last = terminal_finished.last_messages(path)
            cwd = terminal_finished.session_cwd(path)
        except OSError as error:
            raise ConnectError(500, 'conversation_unreadable', f'The conversation could not be read ({error.strerror}).') from None
        return {**last, 'cli': 'claude', 'resume': cwd is not None} if last else {'messages': []}

    def resume_writer(self, body):
        """POST /api/agents/resume {selector}: open the conversation of the agent that wrote this report again
        (``claude --resume``) in a tab of the program's Herdr workspace, in the folder it ran in. No prompt is sent."""
        if not self.enabled or self.herdr is None:
            raise ConnectError(409, 'agent_connect_disabled', 'Agent connect is off (start the terminal service with --agent-connect).')
        if not isinstance(body, dict) or set(body) != {'selector'}:
            raise ConnectError(400, 'bad_request', 'Send selector.')
        try:
            sel = sb.clean_selector(body['selector'])
        except sb.SandboxError as error:
            raise ConnectError(400, error.code, error.message) from None
        ref, path = self._writer(sel)
        if path is None:
            raise ConnectError(409, 'no_conversation', 'The conversation of the agent that wrote this report is not on Hoster any more.')
        running = next((agent for agent in self.herdr.list_agents() if session_ref(agent) == ref), None)
        if running is not None:
            raise ConnectError(409, 'agent_running', 'That agent is already running. Refresh the list and open it.')
        try:
            cwd = terminal_finished.session_cwd(path)
        except OSError:
            cwd = None
        if cwd is None:
            raise ConnectError(409, 'folder_gone', 'The folder that agent ran in is gone, so its conversation cannot be continued.')
        finding = report_finding(self.root, sel)
        item, name, tab = self._open_agent('claude', cwd, os.path.join(self.root, sel['family'], sel['program'], sel['lane']),
                                           finding_topic(finding['fid'], finding) if finding else None, args=['--resume', ref])
        return {'agent': item, 'name': name, 'workspace_id': tab['workspace_id'], 'workspace': tab['workspace'], 'tab': tab['tab']}

    # -- listing -----------------------------------------------------------------------
    def _relative(self, path):
        real = os.path.realpath(path)
        return os.path.relpath(real, self.root) if inside(real, self.root) else None

    def author_match(self, agent, author):
        """'session', 'pane' or None: is this Herdr agent the recorded writer?"""
        if not author:
            return None
        ref = session_ref(agent)
        if author.get('id') and ref == author['id']:
            return 'session'
        # A pane id means something only in the Herdr session it was recorded in (review: required, not assumed).
        same_herdr = author.get('herdr_session') is not None and author['herdr_session'] == getattr(self.herdr, 'session', None)
        same_cli = author.get('cli') in (None, _str(agent.get('agent')))   # BBH records the CLI only for Claude
        if author.get('pane_id') and _str(agent.get('pane_id')) == author['pane_id'] and same_herdr and same_cli:
            return 'pane'
        return None

    def _row(self, agent, lane=None, program=None, author=None):
        """One public agent item (same shape everywhere), or None when it is outside ``lane``."""
        cwd = _str(agent.get('foreground_cwd')) or _str(agent.get('cwd'))
        real = os.path.realpath(cwd) if cwd and os.path.isabs(cwd) and '\0' not in cwd else None
        match = None
        wrote = self.author_match(agent, author)
        if wrote:
            match = 'author'
        elif real is not None and lane is not None and inside(real, lane):
            match = 'lane'
        elif real is not None and program is not None and inside(real, program):
            match = 'program'
        if lane is not None and match is None:
            return None
        raw = [_str(agent.get('pane_id')), _str(agent.get('terminal_id')), session_ref(agent), _str(agent.get('agent')),
               _str(agent.get('agent_status')), cwd, _str(agent.get('terminal_title_stripped')) or _str(agent.get('terminal_title'))]
        seq = agent.get('state_change_seq')
        relative = self._relative(real) if real is not None else None
        return {
            'pane_id': escape(raw[0]), 'terminal_id': escape(raw[1]), 'session_ref': escape(raw[2]),
            'agent': escape(raw[3]), 'status': escape(raw[4]),
            'cwd_relative': escape(relative) if relative is not None else None,
            'title': escape(raw[6]), 'state_change_seq': seq if type(seq) is int else None, 'match': match,
            'author_match': wrote, 'label': self.labels.get(raw[1] or '', ''),
            'unsafe_chars': unsafe(*raw),
            'connected': (raw[0], raw[1], raw[2]) in {(s.pane, s.terminal_id, s.ref) for s in self._live()},
        }

    def items(self, lane=None, program=None, author=None):
        out = [row for row in (self._row(agent, lane, program, author) for agent in self.herdr.list_agents()) if row is not None]
        # The writer first (an exact session before a pane hint), then by status and recency.
        rank = {'session': 0, 'pane': 1}
        out.sort(key=lambda item: (rank.get(item['author_match'], 2), STATUS_ORDER.get(item['status'], 4),
                                   -(item['state_change_seq'] or 0)))
        return out

    def _live(self):
        with self.lock:
            return [s for s in self.sessions.values() if not s.closed]

    def active(self, query):
        """GET /api/agents/active?<selector> or ?all=1."""
        if not self.enabled:
            return {'enabled': False, 'agents': []}
        if query.get('all') == '1' and set(query) == {'all'}:
            return {'enabled': True, 'agents': self.items()}
        sel = sb.clean_selector(query)
        try:
            lane_fd = ra.open_lane(self.root, sel['family'], sel['program'], sel['lane'])
        except OSError:
            raise ConnectError(404, 'report_not_found', 'Report not found. It may have been moved or renamed.') from None
        os.close(lane_fd)
        program = os.path.join(self.root, sel['family'], sel['program'])
        lane = os.path.join(program, sel['lane'])
        author = report_author(self.root, sel)
        agents = self.items(lane=lane, program=program, author=author)
        found = next((item for item in agents if item['author_match']), None)
        info = None
        if author:
            info = {'cli': escape(author.get('cli')), 'pane_id': escape(author.get('pane_id')),
                    'herdr_session': escape(author.get('herdr_session')), 'recorded_at': escape(author.get('recorded_at')),
                    'has_session_id': 'id' in author, 'running': found is not None,
                    'match': found['author_match'] if found else None,
                    'other_herdr_session': author.get('herdr_session') not in (None, getattr(self.herdr, 'session', None)),
                    'cli_recorded': 'cli' in author}
        return {'enabled': True, 'agents': agents, 'author': info}

    # -- attach ------------------------------------------------------------------------
    @staticmethod
    def check_params(query):
        pane, terminal_id, ref = query.get('pane'), query.get('terminal_id'), query.get('session_ref')
        if not (isinstance(pane, str) and PANE_RE.fullmatch(pane) and isinstance(terminal_id, str)
                and TERMINAL_RE.fullmatch(terminal_id) and isinstance(ref, str) and REF_RE.fullmatch(ref)):
            raise ConnectError(400, 'bad_agent', 'The agent reference is invalid.')
        return pane, terminal_id, ref

    def attach(self, query, viewer):
        if not self.enabled:
            raise ConnectError(409, 'agent_connect_disabled', 'Agent connect is off (start the terminal service with --agent-connect).')
        pane, terminal_id, ref = self.check_params(query)
        key = (pane, terminal_id, ref)
        with self.lock:
            current = self.sessions.get(key)
            if current is not None and not current.closed:
                return self._join(current, viewer)
        # Pane ids are reused after a pane closes: the pane must still be that agent.
        found = [a for a in self.herdr.list_agents() if a.get('pane_id') == pane]
        if not found or found[0].get('terminal_id') != terminal_id or session_ref(found[0]) != ref:
            raise ConnectError(409, 'agent_gone', 'That agent is no longer in that pane. Refresh the list.')
        with self.lock:
            current = self.sessions.get(key)
            if current is not None and not current.closed:
                return self._join(current, viewer)
            if len([s for s in self.sessions.values() if not s.closed]) >= self.max_sessions:
                raise ConnectError(503, 'too_many_connections', f'{self.max_sessions} agents are already connected. '
                                   'Close one and try again.')
            cs = ConnectSession(self, key, pane, terminal_id, ref)
            cs.pty = terminal_pty.PtyFanout(self.herdr.attach_argv(pane), env=self.pty_env, cwd=None, clock=self.clock,
                                            on_exit=lambda code, cs=cs: self._ended(cs, code), name='bbterm-connect',
                                            exit_note=lambda code: self._exit_note(code))
            try:
                cs.pty.start()
            except OSError:
                raise ConnectError(502, 'attach_failed', 'Herdr attach could not start.') from None
            self.sessions[key] = cs
            return self._join(cs, viewer)

    @staticmethod
    def _exit_note(code):
        if code == 0:
            return b'\r\n[Detached from the agent.]\r\n'
        return (f'\r\n[Herdr attach ended ({code}). Someone else may be attached, or the pane closed. '
                f'Refresh the list and try again.]\r\n').encode()

    def _join(self, cs, viewer):
        with cs.lock:
            if cs.grace_timer is not None:
                cs.grace_timer.cancel()
                cs.grace_timer = None
        cs.pty.attach(viewer, {'type': 'hello', 'kind': 'connect', 'event': 'attached',
                               'agent': {'pane_id': escape(cs.pane), 'terminal_id': escape(cs.terminal_id)}})
        return ConnectTarget(self, cs, viewer)

    def seen(self, cs, viewer):
        """The user is at this agent: clear its done status, off the thread that reads their keys."""
        with cs.lock:
            if cs.marking:
                return
            cs.marking = True
        threading.Thread(target=self._mark_seen, args=(cs, viewer), daemon=True, name='bbterm-seen').start()

    def _mark_seen(self, cs, viewer):
        try:
            if self.herdr.mark_seen(cs.pane, cs.terminal_id):
                viewer.send_control({'type': 'seen', 'cleared': True})
        except ConnectError as error:
            print(f'agent connect: done status of {cs.pane} not cleared: {error.message}', file=sys.stderr, flush=True)
            viewer.send_control({'type': 'seen', 'cleared': False, 'message': error.message})
        finally:
            with cs.lock:
                cs.marking = False

    def _ended(self, cs, code):
        with self.lock:
            cs.closed = True
            if self.sessions.get(cs.key) is cs:
                del self.sessions[cs.key]

    def detach(self, cs, viewer):
        left = cs.pty.detach(viewer)
        if left:
            return
        with cs.lock:
            if cs.grace_timer is not None:
                cs.grace_timer.cancel()
            cs.grace_timer = threading.Timer(self.grace, self._grace_over, args=(cs,))
            cs.grace_timer.daemon = True
            cs.grace_timer.start()

    def _grace_over(self, cs):
        with cs.lock:
            cs.grace_timer = None
        with self.lock:  # attach joins under this lock: either it joined first, or it sees the session closed
            if cs.pty.viewers or cs.closed:
                return
            cs.closed = True
            if self.sessions.get(cs.key) is cs:
                del self.sessions[cs.key]
        self._end(cs)

    def _end(self, cs):
        """End only the attach client the service spawned (its own process group)."""
        with self.lock:
            cs.closed = True
            if self.sessions.get(cs.key) is cs:
                del self.sessions[cs.key]
        cs.pty.stop(signals=(signal.SIGHUP, signal.SIGTERM), grace=2.0)

    def close(self):
        with self.lock:
            sessions = list(self.sessions.values())
        for cs in sessions:
            with cs.lock:
                if cs.grace_timer is not None:
                    cs.grace_timer.cancel()
            cs.pty.close_viewers('The terminal service stopped.')
            self._end(cs)

    # -- routes -----------------------------------------------------------------------
    def handle_get(self, path, query):
        if path not in ('/api/agents/active', '/api/agents/finished'):
            return None
        try:
            return 200, self.finished(query) if path.endswith('finished') else self.active(query)
        except ConnectError as error:
            return error.status, error.payload()
        except sb.SandboxError as error:
            return 400, {'error': error.code, 'message': error.message}


class ConnectTarget:
    def __init__(self, hub, cs, viewer):
        self.hub, self.cs, self.viewer = hub, cs, viewer

    def alive(self):
        return not self.cs.closed and self.cs.pty.running

    def write(self, data):
        self.cs.pty.write(data)

    def resize(self, cols, rows):
        self.cs.pty.resize(cols, rows, self.viewer)

    def seen(self):
        self.hub.seen(self.cs, self.viewer)

    def detach(self):
        self.hub.detach(self.cs, self.viewer)


def default_herdr_bin():
    return str(Path.home() / '.local/bin/herdr')
