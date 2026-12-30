#!/usr/bin/env python3
"""Fake ``herdr`` for agent connect tests (never the real Herdr, never a real agent).

Implements the subset the service uses:
  herdr --session S agent list
  herdr --session S agent get <target>
  herdr --session S agent read <target> --source visible [--lines N]
  herdr --session S agent attach <target> [--takeover]
  herdr --session S agent start <NAME> --kind KIND --pane ID
  herdr --session S agent prompt <TARGET> <TEXT>
  herdr --session S workspace list
  herdr --session S workspace create --cwd PATH [--label TEXT] [--no-focus]
  herdr --session S pane list
  herdr --session S tab create --workspace ID --cwd PATH [--label TEXT] [--no-focus]
  herdr --session S tab rename <ID> <TEXT>
  herdr --session S tab close <ID>
  herdr --session S status --json

``serve_api`` is Herdr's API socket for the same state: agent.get, agent.focus,
pane.focus and session.snapshot, where focusing a done agent makes it idle.

State comes from the JSON file in ``FAKE_HERDR_STATE`` ({"agents": [...],
"busy": [pane ids where attach fails], "fullscreen": {pane id: log path}}); a
pane in ``fullscreen`` attaches like the real client (tests/fake_fullscreen.py).
``workspaces`` holds {"workspace_id", "label"} rows, which is what ``workspace list``
shows. ``workspace create`` and ``tab create`` record a shell pane in ``shell_panes``
(a new workspace's first tab is called "1"); ``agent start`` consumes that pane and
appends the new agent to ``agents`` so list/get/attach see it like a real one. ``tab
close`` drops the tab, and its workspace when that was the last one. A state
``start_error`` / ``prompt_error`` / ``workspace_error`` / ``tab_error`` / ``rename_error``
({"code", "message"}) makes that command answer with the given CLI error instead. Every call appends
its argv to ``FAKE_HERDR_LOG``. ``attach`` is an interactive echo program: it
prints ``ATTACHED <pane> <cols>x<rows>``, echoes input lines, prints its size on
SIGWINCH, and records each signal it receives (``SIGNAL <name>``) to the log
before exiting on SIGHUP/SIGTERM.
"""
import fcntl
import json
import os
import re
import signal
import socketserver
import struct
import sys
import termios
import threading
import time


def log(entry):
    path = os.environ.get('FAKE_HERDR_LOG')
    if path:
        with open(path, 'a', encoding='utf-8') as stream:
            stream.write(json.dumps(entry) + '\n')


def state():
    with open(os.environ['FAKE_HERDR_STATE'], encoding='utf-8') as stream:
        return json.load(stream)


def save_state(data):
    path = os.environ['FAKE_HERDR_STATE']
    tmp = f'{path}.{os.getpid()}.tmp'
    with open(tmp, 'w', encoding='utf-8') as stream:
        json.dump(data, stream)
    os.replace(tmp, path)


def fail(ident, code, message):
    print(json.dumps({'id': ident, 'error': {'code': code, 'message': message}}), file=sys.stderr)
    return 1


def size():
    try:
        rows, cols, _, _ = struct.unpack('HHHH', fcntl.ioctl(0, termios.TIOCGWINSZ, b'\0' * 8))
        return f'{cols}x{rows}'
    except OSError:
        return '?'


def attach(pane):
    data = state()
    if pane in data.get('busy', []):
        print('error: another client is attached to this agent', flush=True)
        sys.exit(3)
    if pane not in [a.get('pane_id') for a in data.get('agents', [])]:
        print('error: no such pane', flush=True)
        sys.exit(4)

    def on_signal(signum, _frame):
        log({'pid': os.getpid(), 'signal': signal.Signals(signum).name})
        if signum in (signal.SIGHUP, signal.SIGTERM):
            sys.exit(0)

    for sig in (signal.SIGHUP, signal.SIGTERM, signal.SIGINT):
        signal.signal(sig, on_signal)
    # os.write: a print here would crash the client when the signal comes during another print.
    signal.signal(signal.SIGWINCH, lambda *_: os.write(1, f'SIZE {size()}\n'.encode()))
    log({'pid': os.getpid(), 'attached': pane})
    if pane in data.get('fullscreen', {}):  # like the real attach client; LOG path per pane
        for sig in (signal.SIGHUP, signal.SIGTERM, signal.SIGINT, signal.SIGWINCH):
            signal.signal(sig, signal.SIG_DFL)
        program = os.path.join(os.path.dirname(os.path.abspath(__file__)), 'fake_fullscreen.py')
        os.execv(sys.executable, [sys.executable, program, data['fullscreen'][pane], 'herdr'])
    print(f'ATTACHED {pane} {size()}', flush=True)
    while True:
        line = sys.stdin.readline()
        if not line:
            time.sleep(0.05)
            continue
        print('AGENT-ECHO ' + line.strip(), flush=True)


def workspace_numbers(data):
    out = [int(data.get('next_workspace', 1)) - 1]
    ids = [item.get('workspace_id') for item in data.get('agents', []) if isinstance(item, dict)]
    ids += [item.get('workspace_id') for item in data.get('shell_panes', []) if isinstance(item, dict)]
    ids += [item.get('workspace_id') for item in data.get('workspaces', [])]
    for value in ids:
        match = re.fullmatch(r'w(\d+)', str(value or ''))
        if match:
            out.append(int(match.group(1)))
    return out


def create_options(rest):
    """(cwd, label, workspace) of a create command."""
    cwd = label = workspace = None
    index = 0
    while index < len(rest):
        arg = rest[index]
        if arg in ('--cwd', '--label', '--workspace') and index + 1 < len(rest):
            if arg == '--cwd':
                cwd = rest[index + 1]
            elif arg == '--workspace':
                workspace = rest[index + 1]
            else:
                label = rest[index + 1]
            index += 2
            continue
        if arg in ('--focus', '--no-focus'):
            index += 1
            continue
        if arg == '--env' and index + 1 < len(rest):
            index += 2
            continue
        index += 1
    return cwd, label, workspace


def workspace_create(rest):
    cwd, label, _ = create_options(rest)
    data = state()
    error = data.get('workspace_error')
    if isinstance(error, dict):
        return fail('cli:workspace:create', str(error.get('code') or 'workspace_create_failed'),
                    str(error.get('message') or 'workspace create failed'))
    number = max(workspace_numbers(data)) + 1
    workspace_id, tab_id, pane_id, terminal_id = f'w{number}', f'w{number}:t1', f'w{number}:p1', f'term_s{number}'
    data['next_workspace'] = number + 1
    data.setdefault('workspaces', []).append({'workspace_id': workspace_id, 'label': label or cwd or 'workspace'})
    data.setdefault('shell_panes', []).append({'pane_id': pane_id, 'workspace_id': workspace_id, 'tab_id': tab_id,
                                               'terminal_id': terminal_id, 'cwd': cwd})
    save_state(data)
    workspace = {'workspace_id': workspace_id, 'number': number, 'label': label or cwd or 'workspace', 'focused': False,
                 'pane_count': 1, 'tab_count': 1, 'active_tab_id': tab_id, 'agent_status': 'idle'}
    tab = {'tab_id': tab_id, 'workspace_id': workspace_id, 'focused': False, 'label': '1'}
    pane = {'pane_id': pane_id, 'terminal_id': terminal_id, 'workspace_id': workspace_id, 'tab_id': tab_id,
            'cwd': cwd, 'focused': False}
    print(json.dumps({'id': 'cli:workspace:create', 'result': {'type': 'workspace_created', 'workspace': workspace,
                                                               'tab': tab, 'root_pane': pane}}))
    return 0


def panes(data):
    return [item for item in data.get('agents', []) + data.get('shell_panes', []) if isinstance(item, dict)]


def tab_create(rest):
    cwd, label, workspace_id = create_options(rest)
    data = state()
    error = data.get('tab_error')
    if isinstance(error, dict):
        return fail('cli:tab:create', str(error.get('code')), str(error.get('message')))
    if workspace_id not in [w.get('workspace_id') for w in data.get('workspaces', [])]:
        return fail('cli:tab:create', 'workspace_not_found', f'workspace {workspace_id} not found')
    number = 1 + max([int(m.group(1)) for p in panes(data) if p.get('workspace_id') == workspace_id
                      and (m := re.search(r':p(\d+)$', p['pane_id']))] or [0])
    pane = {'pane_id': f'{workspace_id}:p{number}', 'workspace_id': workspace_id, 'tab_id': f'{workspace_id}:t{number}',
            'terminal_id': f'term_s{workspace_id[1:]}_{number}', 'cwd': cwd}
    data.setdefault('shell_panes', []).append(pane)
    save_state(data)
    tab = {'tab_id': pane['tab_id'], 'workspace_id': workspace_id, 'focused': False, 'label': label or str(number)}
    print(json.dumps({'id': 'cli:tab:create', 'result': {'type': 'tab_created', 'tab': tab, 'root_pane': {**pane, 'focused': False}}}))
    return 0


def tab_rename(rest):
    error = state().get('rename_error')
    if isinstance(error, dict):
        return fail('cli:tab:rename', str(error.get('code')), str(error.get('message')))
    print(json.dumps({'id': 'cli:tab:rename', 'result': {'type': 'tab_info', 'tab': {'tab_id': rest[0], 'label': rest[1]}}}))
    return 0


def tab_close(rest):
    data = state()
    for key in ('agents', 'shell_panes'):
        data[key] = [p for p in data.get(key, []) if p.get('tab_id') != rest[0]]
    workspace_id = rest[0].split(':')[0]
    if not any(p.get('workspace_id') == workspace_id for p in panes(data)):
        data['workspaces'] = [w for w in data.get('workspaces', []) if w.get('workspace_id') != workspace_id]
    save_state(data)
    print(json.dumps({'id': 'cli:tab:close', 'result': {'type': 'ok'}}))
    return 0


def agent_start(rest):
    if not rest:
        return 2
    name = rest[0]
    kind = pane = None
    extra = []   # the agent's own arguments: `-- --resume ID` keeps that session id, as Claude Code does
    index = 1
    while index < len(rest):
        arg = rest[index]
        if arg == '--' and index + 1 < len(rest):
            extra = rest[index + 1:]
            break
        if arg in ('--kind', '--pane', '--timeout') and index + 1 < len(rest):
            if arg == '--kind':
                kind = rest[index + 1]
            elif arg == '--pane':
                pane = rest[index + 1]
            index += 2
            continue
        index += 1
    if not kind or not pane:
        return 2
    data = state()
    error = data.get('start_error')
    if isinstance(error, dict):
        return fail('cli:agent:start', str(error.get('code') or 'agent_start_failed'),
                    str(error.get('message') or 'agent start failed'))
    if any(a.get('name') == name for a in data.get('agents', []) if isinstance(a, dict)):
        return fail('cli:agent:start', 'agent_name_taken', f'agent name {name} is already used')
    shell = next((p for p in data.get('shell_panes', []) if p.get('pane_id') == pane), None)
    if shell is None:
        return fail('cli:agent:start', 'agent_pane_not_found', f'agent target pane {pane} not found')
    number = int(data.get('next_agent', 1))
    data['next_agent'] = number + 1
    labels = {'claude': 'Claude Code', 'codex': 'Codex', 'omp': 'OMP', 'opencode': 'OpenCode'}
    agent = {'agent': kind, 'name': name,
             'agent_session': {'agent': kind, 'kind': 'id' if kind == 'claude' else 'path',
                               'source': f'herdr:{kind}', 'value': extra[1] if extra[:1] == ['--resume'] else f'{kind}-spawn-{number}'},
             'agent_status': 'idle', 'focused': False, 'pane_id': pane, 'revision': 1,
             'state_change_seq': 1000 + number, 'tab_id': shell['tab_id'], 'terminal_id': shell['terminal_id'],
             'terminal_title': labels.get(kind, kind), 'terminal_title_stripped': labels.get(kind, kind),
             'workspace_id': shell['workspace_id'], 'cwd': shell.get('cwd'), 'foreground_cwd': shell.get('cwd'),
             'interactive_ready': True}
    data['agents'] = [a for a in data.get('agents', []) if a.get('pane_id') != pane] + [agent]
    data['shell_panes'] = [p for p in data.get('shell_panes', []) if p.get('pane_id') != pane]
    save_state(data)
    print(json.dumps({'id': 'cli:agent:start', 'result': {'type': 'agent_started', 'agent': agent, 'argv': []}}))
    return 0


def agent_prompt(rest):
    if len(rest) < 2:
        return 2
    target, text = rest[0], rest[1]
    data = state()
    error = data.get('prompt_error')
    if isinstance(error, dict):
        return fail('cli:agent:prompt', str(error.get('code') or 'prompt_failed'),
                    str(error.get('message') or 'prompt failed'))
    agent = next((a for a in data.get('agents', []) if a.get('name') == target or a.get('pane_id') == target), None)
    if agent is None:
        return fail('cli:agent:prompt', 'agent_not_found', f'agent target {target} not found')
    agent['agent_status'] = 'working'
    number = int(data.get('next_prompt', 1))
    data['next_prompt'] = number + 1
    agent['state_change_seq'] = 2000 + number
    data.setdefault('prompts', []).append({'target': target, 'text': text})
    save_state(data)
    print(json.dumps({'id': 'cli:agent:prompt', 'result': {'type': 'agent_prompted', 'agent': agent}}))
    return 0


def serve_api(state_path, log_path, socket_path):
    """Start the API socket (``status`` names it from FAKE_HERDR_SOCKET). The state's ``api_error``
    ({method: {"code", "message"}}) makes a method fail."""
    lock = threading.Lock()

    def answer(data, method, params):
        error = (data.get('api_error') or {}).get(method)
        if error:
            return {'error': error}
        target = params.get('target') or params.get('pane_id')
        found = next((a for a in data['agents'] if a['pane_id'] == target), None)
        if method == 'session.snapshot':
            return {'result': {'type': 'session_snapshot', 'snapshot': {
                'focused_pane_id': data.get('focused_pane_id'), 'agents': data['agents']}}}
        if method in ('agent.get', 'agent.focus') and found is None:
            return {'error': {'code': 'agent_not_found', 'message': 'no such agent'}}
        if method in ('agent.focus', 'pane.focus'):
            data['focused_pane_id'] = target
            if found and found['agent_status'] == 'done' and not data.get('stuck'):
                found['agent_status'] = 'idle'
            tmp = f'{state_path}.api.tmp'
            with open(tmp, 'w', encoding='utf-8') as stream:
                json.dump(data, stream)
            os.replace(tmp, state_path)
        return {'result': {'type': 'agent_info', 'agent': found}}

    class Handler(socketserver.StreamRequestHandler):
        def handle(self):
            request = json.loads(self.rfile.readline())
            with lock:
                with open(state_path, encoding='utf-8') as stream:
                    data = json.load(stream)
                reply = answer(data, request['method'], request['params'])
                with open(log_path, 'a', encoding='utf-8') as stream:
                    stream.write(json.dumps({'api': request['method'], 'params': request['params']}) + '\n')
            self.wfile.write(json.dumps({'id': request['id'], **reply}).encode() + b'\n')

    class Server(socketserver.ThreadingUnixStreamServer):
        daemon_threads = True

    server = Server(str(socket_path), Handler)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    return server


def main():
    argv = sys.argv[1:]
    log({'argv': argv})
    if argv[2:] == ['status', '--json']:
        print(json.dumps({'server': {'running': True, 'socket': os.environ.get('FAKE_HERDR_SOCKET')}}))
        return 0
    if len(argv) < 4 or argv[0] != '--session':
        print('usage: herdr --session S agent ...', file=sys.stderr)
        return 2
    command, rest = argv[3], argv[4:]
    if argv[2] == 'workspace':
        if command == 'create':
            return workspace_create(rest)
        if command == 'list':
            print(json.dumps({'id': 'cli:workspace:list', 'result': {'type': 'workspace_list', 'workspaces': state().get('workspaces', [])}}))
            return 0
        return 2
    if argv[2] == 'tab' and command in ('create', 'rename', 'close'):
        return {'create': tab_create, 'rename': tab_rename, 'close': tab_close}[command](rest)
    if argv[2] == 'pane' and command == 'list':
        print(json.dumps({'id': 'cli:pane:list', 'result': {'type': 'pane_list', 'panes': panes(state())}}))
        return 0
    if argv[2] != 'agent':
        print('usage: herdr --session S agent ...', file=sys.stderr)
        return 2
    if command == 'list':
        print(json.dumps({'id': 'cli:agent:list', 'result': {'agents': state().get('agents', [])}}))
        return 0
    if command == 'get' and rest:
        found = [a for a in state().get('agents', []) if a.get('pane_id') == rest[0]]
        print(json.dumps({'id': 'cli:agent:get', 'result': found[0] if found else None}))
        return 0 if found else 1
    if command == 'read' and rest:
        print('visible text of ' + rest[0])
        return 0
    if command == 'attach' and rest:
        attach(rest[0])
        return 0
    if command == 'start':
        return agent_start(rest)
    if command == 'prompt':
        return agent_prompt(rest)
    return 2


if __name__ == '__main__':
    sys.exit(main())
