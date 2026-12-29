#!/usr/bin/env python3
"""Fake cloudflared / ngrok for tests: prints what the real programs print, connects nowhere.
FAKE_TUNNEL (an environment variable the service does not pass on) cannot steer it, so the mode is a file
named ``mode`` next to this program's copy: ok, exit, refuse, silent, evil."""
import json
import sys
import time
from pathlib import Path

mode_file = Path(sys.argv[0]).with_name('mode')
mode = mode_file.read_text().strip() if mode_file.exists() else 'ok'
with open(Path(sys.argv[0]).with_name('calls'), 'a', encoding='utf-8') as stream:
    stream.write(json.dumps({'argv': sys.argv[1:], 'home': __import__('os').environ.get('HOME')}) + '\n')
ngrok = sys.argv[1] == 'http'


def say(text):
    print(text, flush=True)


if mode == 'exit':
    sys.exit(3)
if mode == 'refuse':
    say('t=1 lvl=eror msg="failed" err="authentication failed: SECRET-LOGIN-TEXT\\r\\n\\r\\nERR_NGROK_108"' if ngrok
        else '2026-12-28T00:00:00Z ERR Error unmarshaling QuickTunnel response: status_code="429 Too Many Requests"')
    sys.exit(1)
if mode == 'evil':
    say('INF |  https://evil.example.com/?x=.trycloudflare.com  |')
    say('INF |  https://abc.trycloudflare.com.evil.example  |')
    say(json.dumps({'msg': 'started tunnel', 'url': 'https://evil.example.com'}))
    say('INF Registered tunnel connection connIndex=0')
if mode == 'ok':
    if ngrok:
        say(json.dumps({'msg': 'started tunnel', 'url': 'https://quiet-fox-12.ngrok-free.app'}))
    else:
        say('INF Requesting new quick Tunnel on trycloudflare.com... https://api.trycloudflare.com')
        say('INF |  https://quiet-fox-in-snow.trycloudflare.com                                      |')
        time.sleep(0.2)
        say('INF Registered tunnel connection connIndex=0 connection=1')
time.sleep(60)
