"""Terminal modes survive the replay limit (terminal_modes, PtyFanout, the shell session)."""
import sys
import threading
import time
import unittest

import terminal_modes
import terminal_pty


class Viewer:
    def __init__(self):
        self.out, self.control = b'', []

    def send_output(self, data):
        self.out += data

    def send_control(self, message):
        self.control.append(message)

    def close(self):
        pass


def dropped(*parts):
    modes = terminal_modes.Modes()
    for part in parts:
        modes.drop(part)
    return modes.prefix()


class ModesTests(unittest.TestCase):
    def test_nothing_dropped_adds_nothing(self):
        self.assertEqual(terminal_modes.Modes().prefix(), b'')

    def test_herdr_attach_start_is_restored(self):
        start = (b'\x1b[?1006l\x1b[?1003l\x1b[?1049h\x1b[?2031l\x1b[?1000h\x1b[?1002h\x1b[?1003h\x1b[?1015h\x1b[?1006h'
                 b'\x1b[?2004h\x1b[?7l')
        self.assertEqual(dropped(start + b'text'), b'\x1b[?1049h\x1b[?1003h\x1b[?1006h\x1b[?2004h\x1b[?7l')

    def test_switched_off_again_is_not_restored_and_paste_is_always_said(self):
        self.assertEqual(dropped(b'\x1b[?1049;1000;2004h', b'x', b'\x1b[?1000l\x1b[?2004l\x1b[?1049l'), b'\x1b[?2004l')
        self.assertEqual(dropped(b'plain text only'), b'\x1b[?2004l')

    def test_a_reset_clears(self):
        self.assertEqual(dropped(b'\x1b[?1000h\x1b[?2004h\x1bc'), b'\x1b[?2004l')

    def test_a_switch_cut_at_any_byte_comes_back_whole(self):
        switch = b'\x1b[?2004h'
        for at in range(len(switch) + 1):
            modes = terminal_modes.Modes()
            modes.drop(b'abc' + switch[:at])
            whole = modes.prefix() + switch[at:]
            self.assertTrue(whole.endswith(switch), (at, whole))      # what the viewer ends up with
            modes.drop(switch[at:] + b'more')                          # and what is remembered later
            self.assertEqual(modes.prefix(), switch, at)

    def test_cursor_keys_and_hidden_cursor(self):
        self.assertEqual(dropped(b'\x1b[?1h\x1b[?25l'), b'\x1b[?1h\x1b[?2004l\x1b[?25l')


PROGRAM = '''
import os, sys, tty
tty.setraw(0)
os.write(1, b"\\x1b[?2004h\\x1b[?1000h")
for i in range(3000): os.write(1, b"line %06d\\r\\n" % i)
os.write(1, b"READY")
log = open(sys.argv[1], "ab", buffering=0)
while True:
    data = os.read(0, 65536)
    if not data: break
    log.write(data)
'''


class FanoutTests(unittest.TestCase):
    def setUp(self):
        import tempfile
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.log = folder.name + '/reads'
        self.pty = terminal_pty.PtyFanout([sys.executable, '-c', PROGRAM, self.log], scrollback=4096)
        self.pty.start()
        self.addCleanup(self.pty.stop)
        self.until(lambda: self.pty.scrollback.endswith(b'READY'), 'the program')

    def until(self, check, what):
        end = time.monotonic() + 20
        while not check():
            self.assertLess(time.monotonic(), end, what)
            time.sleep(0.01)

    def reads(self):
        with open(self.log, 'rb') as stream:
            return stream.read()

    def test_a_late_viewer_gets_the_modes_before_the_kept_output(self):
        viewer = Viewer()
        self.pty.attach(viewer, {'type': 'hello'})
        self.assertTrue(viewer.out.startswith(b'\x1b[?1000h\x1b[?2004h'), viewer.out[:60])
        self.assertEqual(len(viewer.out), 4096 + len(b'\x1b[?1000h\x1b[?2004h'))

    def test_a_large_paste_stays_whole_while_another_viewer_types(self):
        paste = b'\x1b[200~' + b''.join(b'%06d\r' % n for n in range(50000)) + b'\x1b[201~'
        stop = threading.Event()

        def type_along():
            while not stop.is_set():
                self.pty.write(b'Z')
                time.sleep(0.001)
        typing = threading.Thread(target=type_along)
        typing.start()
        try:
            self.until(lambda: b'Z' in self.reads(), 'the other viewer typing')
            self.pty.write(paste)
            self.until(lambda: b'\x1b[201~' in self.reads(), 'the end of the paste')
        finally:
            stop.set()
            typing.join()
        self.assertIn(paste, self.reads())


if __name__ == '__main__':
    unittest.main()
