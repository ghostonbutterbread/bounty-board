#!/usr/bin/env python3
"""Stand-in for a coding CLI in report agent tests (never a real CLI, never a real login).

Prints what it was given (argv, cwd, the task file, selected env), makes one
model request through the relay (127.0.0.1:3129 in a sandbox, or the
``BBTERM_TEST_MODEL_SOCK`` Unix socket with the local test backend) with
credentials the relay must drop, then echoes input lines. ``update`` alone prints like
``claude update`` and exits. Input ``spam``
prints a line every 0.2 s for 3 s; ``child`` starts ``sleep 300`` and prints
its pid; ``fullscreen LOG FLAGS`` becomes tests/fake_fullscreen.py; ``nohup`` makes it ignore SIGHUP and the end of input; ``quit`` exits
with code 7.
"""
import json
import os
import socket
import sys
import time


def model_request():
    body = json.dumps({'model': 'claude-test', 'stream': True, 'max_tokens': 8,
                       'messages': [{'role': 'user', 'content': 'hi'}]}).encode()
    head = ('POST /v1/messages?beta=true HTTP/1.1\r\nHost: 127.0.0.1:3129\r\nContent-Type: application/json\r\n'
            'Authorization: Bearer dummy-from-cli\r\nx-api-key: dummy-key\r\nCookie: c=1\r\nProxy-Authorization: x\r\n'
            'anthropic-beta: claude-code-20250219\r\nanthropic-version: 2023-06-01\r\n'
            f'Content-Length: {len(body)}\r\n\r\n').encode()
    path = os.environ.get('BBTERM_TEST_MODEL_SOCK')
    if path:
        sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        sock.connect(path)
    else:
        sock = socket.create_connection(('127.0.0.1', 3129), timeout=20)
    sock.settimeout(20)
    sock.sendall(head + body)
    data = b''
    while True:
        chunk = sock.recv(65536)
        if not chunk:
            break
        data += chunk
    sock.close()
    return data


def main():
    if sys.argv[1:] == ['update']:  # like "claude update" (Update Claude from the Board); FAKE_CLI_UPDATE=fail exits 1
        print('\x1b[1mCurrent version: 0.0.1\x1b[0m', flush=True)
        if os.environ.get('FAKE_CLI_UPDATE') == 'fail':
            print('Update failed: synthetic error', file=sys.stderr, flush=True)
            sys.exit(1)
        print('Successfully updated from 0.0.1 to version 0.0.2', flush=True)
        return
    print('FAKE-CLI-START', flush=True)
    print('ARGV ' + json.dumps(sys.argv[1:]), flush=True)
    print('CWD ' + os.getcwd(), flush=True)
    home = os.environ.get('HOME', '')
    print('BASE_URL ' + os.environ.get('ANTHROPIC_BASE_URL', '-'), flush=True)
    print('TOKEN_IS_DUMMY ' + str(os.environ.get('CLAUDE_CODE_OAUTH_TOKEN', '').startswith('sk-ant-oat01-report-agent-relay-placeholder')), flush=True)
    try:
        with open(os.path.join(home, '.report-agent/task.md'), encoding='utf-8') as stream:
            task = stream.read()
        print('TASK-BEGIN\n' + task.replace('\n', '\r\n') + '\r\nTASK-END', flush=True)
    except OSError as error:
        print('TASK-MISSING ' + str(error), flush=True)
    for name in ('.claude.json', '.claude/settings.json'):
        print(f'HOMEFILE {name} {os.path.exists(os.path.join(home, name))}', flush=True)
    # Like Claude Code: a transcript in ~/.claude/projects/<cwd slug>/ (the saved conversation folder).
    projects = os.path.join(home, '.claude/projects')
    if os.path.isdir(projects):
        os.makedirs(os.path.join(projects, '-report'), exist_ok=True)
        with open(os.path.join(projects, '-report', f'fake-{os.getpid()}.jsonl'), 'a', encoding='utf-8') as stream:
            stream.write(json.dumps({'argv': sys.argv[1:]}) + '\n')
        print('TRANSCRIPT saved', flush=True)
    if os.environ.get('FAKE_CLI_NO_MODEL') != '1':
        try:
            reply = model_request()
            status = reply.split(b'\r\n', 1)[0].decode('latin-1')
            print('MODEL-STATUS ' + status, flush=True)
            print('MODEL-REPLY ' + ('FAKE-REPLY-OK' if b'FAKE-REPLY-OK' in reply else 'none'), flush=True)
        except OSError as error:
            print('MODEL-ERROR ' + type(error).__name__, flush=True)
    print('READY', flush=True)
    stubborn = False
    for line in sys.stdin:
        line = line.strip()
        if line == 'nohup':  # like a CLI that survives losing its terminal
            import signal
            signal.signal(signal.SIGHUP, signal.SIG_IGN)
            stubborn = True
            print('NOHUP-SET', flush=True)
            continue
        if line == 'quit':
            print('BYE', flush=True)
            sys.exit(7)
        if line == 'child':  # like a tool call that started a long-running command
            import subprocess
            child = subprocess.Popen(['sleep', '300'])
            print(f'CHILD {child.pid}', flush=True)
            continue
        if line in ('osc52', 'osc52late'):  # copy like Claude Code's full-screen view (OSC 52); "late": 4 s after the key press
            import base64
            if line == 'osc52late':
                time.sleep(4)
            text = 'COPIED-FROM-AGENT' if line == 'osc52' else 'LATE-CLIPBOARD-WRITE'
            sys.stdout.write('\x1b]52;c;' + base64.b64encode(text.encode()).decode() + '\x07')
            print('OSC52-SENT ' + line, flush=True)
            continue
        if line.startswith('fullscreen '):  # become a full-screen program: "fullscreen LOG FLAG ..."
            os.execv(sys.executable, [sys.executable, os.path.join(os.path.dirname(os.path.abspath(__file__)), 'fake_fullscreen.py'),
                                      *line.split()[1:]])
        if line == 'spam':
            for i in range(15):
                print(f'spam-{i}', flush=True)
                time.sleep(0.2)
            continue
        print('ECHO ' + line, flush=True)
    while stubborn:  # stdin is gone; keep running until killed
        time.sleep(1)


if __name__ == '__main__':
    main()
