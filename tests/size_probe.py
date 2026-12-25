"""A full-screen program for the shared-terminal tests (never a real agent).

  python3 size_probe.py LOG [mouse]

Fills every row to the full width, redraws when its terminal changes size, and
appends one JSON line per event to LOG: {"size": "CxR"}, {"in": "..."}. Row 1
says the size; the last row ends with "end". With ``mouse`` it asks for mouse
reports, like Claude Code's full-screen view. "q" ends it.
"""
import json
import os
import signal
import sys
import termios
import tty


def main():
    path, mouse = sys.argv[1], 'mouse' in sys.argv[2:]

    def log(entry):
        with open(path, 'a', encoding='utf-8') as stream:
            stream.write(json.dumps(entry) + '\n')

    def draw(*_):
        cols, rows = os.get_terminal_size()
        log({'size': f'{cols}x{rows}'})
        lines = [f'SIZE {cols}x{rows} ']
        lines += [f'row{n:02d} cell{n:02d} https://127.0.0.1/r{n:02d} ' for n in range(2, rows)]
        body = [line + '.' * (cols - len(line)) for line in lines]
        body.append('.' * (cols - 3) + 'end')
        os.write(1, ('\x1b[H\x1b[2J' + ''.join(f'\x1b[{n + 1};1H{line[:cols]}' for n, line in enumerate(body))).encode())

    saved = termios.tcgetattr(0)
    signal.signal(signal.SIGWINCH, draw)
    tty.setraw(0)
    os.write(1, b'\x1b[?1049h\x1b[?7l' + (b'\x1b[?1000h\x1b[?1006h' if mouse else b''))
    try:
        draw()
        while True:
            data = os.read(0, 4096)
            if not data:
                break
            log({'in': data.decode('utf-8', 'replace')})
            if data == b'q':
                break
    finally:
        os.write(1, b'\x1b[?1000l\x1b[?1006l\x1b[?7h\x1b[?1049l')
        termios.tcsetattr(0, termios.TCSADRAIN, saved)


if __name__ == '__main__':
    main()
