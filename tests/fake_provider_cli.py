#!/usr/bin/env python3
"""Fake provider CLI for report-agent tests (never a real CLI, login or credential).

Login invocations (``codex login --device-auth``, ``omp login``,
``opencode auth login``) print a prompt and wait for one line:
  finish  write a fake credential file in the isolated HOME and exit 0
  nothing exit 0 without writing anything
  fail    exit 3
Agent invocations print where the fake HOME login files were copied and then
echo input lines, so tests can see the copied provider login and the clean env.
"""
import json
import os
import sys


def login_target(args):
    if args[:2] == ['auth', 'login']:
        return 'opencode', os.path.join('.local', 'share', 'opencode', 'auth.json')
    if args[:1] == ['login'] and '--device-auth' in args[1:]:
        return 'codex', os.path.join('.codex', 'auth.json')
    if args[:1] == ['login']:
        return 'omp', os.path.join('.omp', 'agent', 'auth.json')
    return None


def is_login(args):
    return args[:1] == ['login'] or args[:2] == ['auth', 'login']


def main():
    args = sys.argv[1:]
    target = login_target(args)
    if is_login(args):
        if target is None:
            print('unknown login command', flush=True)
            return 2
        provider, relative = target
        print(f'FAKE-LOGIN {provider}', flush=True)
        print(f'HOME {os.environ.get("HOME", "-")}', flush=True)
        sys.stdout.write('Type finish to save the login: ')
        sys.stdout.flush()
        line = sys.stdin.readline().strip()
        if line == 'fail':
            print('login failed', flush=True)
            return 3
        if line != 'finish':
            print('no login saved', flush=True)
            return 0
        path = os.path.join(os.environ['HOME'], relative)
        os.makedirs(os.path.dirname(path), exist_ok=True)
        with open(path, 'w', encoding='utf-8') as stream:
            json.dump({'provider': provider, 'fake': True}, stream)
        print(f'LOGIN-SAVED {provider}', flush=True)
        return 0

    home = os.environ.get('HOME', '')
    print('FAKE-PROVIDER-AGENT ' + os.path.basename(sys.argv[0]), flush=True)
    print('HOME ' + home, flush=True)
    for relative in ('.codex/auth.json', '.omp/agent/auth.json', '.local/share/opencode/auth.json'):
        print(f'LOGINFILE {relative} {os.path.exists(os.path.join(home, relative))}', flush=True)
    keys = ('OPENAI_API_KEY', 'ANTHROPIC_API_KEY', 'OPENROUTER_API_KEY', 'GEMINI_API_KEY')
    print('PROVIDER-KEY-ENV ' + ' '.join(k for k in keys if k in os.environ), flush=True)
    print('READY', flush=True)
    for line in sys.stdin:
        line = line.strip()
        if line == 'quit':
            return 0
        print('ECHO ' + line, flush=True)


if __name__ == '__main__':
    raise SystemExit(main())
