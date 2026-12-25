#!/usr/bin/env python3
"""Stand-in for a full-screen terminal program (a coding agent's view, or Herdr's attach client).

  python3 tests/fake_fullscreen.py LOG [FLAG ...]

Raw mode; every read is appended to LOG as one JSON line {"n": bytes, "d": latin-1 text}, so a test
sees exactly what the program was given. FLAGS:
  paste   turns bracketed paste on (ESC[?2004h)
  mouse   takes the mouse (buttons, drags, SGR reports)
  copies  answers the end of a drag with an OSC 52 clipboard write, like Claude Code's full-screen view
  herdr   prints what ``herdr agent attach`` 0.9.5 prints when it starts: alternate screen, mouse and
          bracketed paste on, once, whatever the agent inside asked for. That client passes the agent's
          drawing on with every line padded to the full width, but no OSC 52 (measured against a
          real, throwaway Herdr on 2026-12-24).
A read of exactly ``f`` prints about 500 KB (more than the service replays) and then FLOOD-DONE;
``p`` turns bracketed paste off; ``q`` ends the program and turns every mode off.
"""
import base64
import json
import os
import re
import sys
import termios
import tty

HERDR = ''.join(f'\x1b[?{mode}l' for mode in (1006, 1016, 1015, 1005, 1003, 1002, 1000, 9)) + '\x1b[?1049h\x1b[?2031l' \
    + '\x1b[?1000h\x1b[?1002h\x1b[?1003h\x1b[?1015h\x1b[?1006h\x1b[?2004h\x1b[?7l'
OFF = '\x1b[?1006l\x1b[?1003l\x1b[?1002l\x1b[?1000l\x1b[?2004l\x1b[?7h\x1b[?1049l'


def main():
    path, flags = sys.argv[1], set(sys.argv[2:])
    saved = termios.tcgetattr(0)
    tty.setraw(0)

    def out(text):
        data = text.encode()
        while data:
            data = data[os.write(1, data):]
    start = HERDR if 'herdr' in flags else ''
    if 'paste' in flags:
        start += '\x1b[?2004h'
    if 'mouse' in flags:
        start += '\x1b[?1000h\x1b[?1002h\x1b[?1006h'
    words = 'pick-these-words'
    if 'herdr' in flags:
        words = words.ljust(os.get_terminal_size(0).columns)
    out(start + f'\x1b[2J\x1b[HFULLSCREEN-READY\r\n{words}\r\n')
    with open(path, 'a', encoding='utf-8') as log:
        while True:
            data = os.read(0, 65536)
            if not data:
                break
            log.write(json.dumps({'n': len(data), 'd': data.decode('latin-1')}) + '\n')
            log.flush()
            if data == b'f':
                for i in range(6000):
                    out(f'\x1b[4;1Hflood {i:06d} ' + 'x' * 66)
                out(f'\x1b[H\x1b[2JFLOOD-DONE\r\n{words}\r\n')
            elif data == b'p':
                out('\x1b[?2004l\x1b[5;1HPASTE-OFF')
            elif data == b'q':
                break
            elif 'copies' in flags and re.search(rb'\x1b\[<0;\d+;\d+m', data):
                out('\x1b]52;c;' + base64.b64encode(b'PICKED-BY-PROGRAM').decode() + '\x07')
    out(OFF)
    termios.tcsetattr(0, termios.TCSADRAIN, saved)
    print('\r\nFULLSCREEN-LEFT', flush=True)


if __name__ == '__main__':
    main()
