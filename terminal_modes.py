"""Terminal modes for viewers that join late.

A program switches its terminal modes on once, when it starts: bracketed paste, the
mouse, the alternate screen, application cursor keys. A viewer that joins later (a
reload, a second device, a reconnect) gets only the last ``scrollback`` bytes, so on a
long session those switches are gone, and the browser's terminal behaves as if the
program had never asked: a multi-line paste arrives as separate lines, each submitted,
and the mouse wheel and the agent's own selection stop working.

``Modes`` reads the switches out of whatever leaves the kept output. ``prefix()`` goes
in front of the kept output for a new viewer: the modes as they stood where it begins.
"""
import re

# DEC private modes that change how the viewer behaves. Everything else (synchronized
# output, focus reports, title stacks) is left to the program's next output.
MOUSE = ('9', '1000', '1002', '1003')           # one at a time, as in xterm: any "off" means no mouse
MOUSE_ENCODING = ('1005', '1006', '1015', '1016')
SCREEN = ('47', '1047', '1049')
PLAIN = ('1', '7', '25', '2004')
DEFAULT_ON = ('7', '25')                         # line wrap and the cursor start on
# ESC[?...h or l; ESC c (full reset); ESC[!p (soft reset)
SWITCH = re.compile(rb'\x1b(?:\[\?([0-9;]{1,64})([hl])|(c)|(\[!p))')
# The start of such a sequence at the very end of the dropped bytes: its rest is still kept.
CUT = re.compile(rb'\x1b(?:\[(?:!|\?[0-9;]{0,64})?)?\Z')


class Modes:
    def __init__(self):
        self.dropped = False   # nothing dropped yet: the kept output still says it all
        self.cut = b''
        self._clear()

    def _clear(self):
        self.screen = self.mouse = self.encoding = None
        self.plain = {}

    def drop(self, data):
        """``data`` leaves the kept output."""
        self.dropped = True
        data = self.cut + data
        for match in SWITCH.finditer(data):
            numbers, final, full, soft = match.groups()
            if full:
                self._clear()
            elif soft:
                self.plain = {}
            else:
                for mode in numbers.decode('ascii').split(';'):
                    self._switch(mode, final == b'h')
        cut = CUT.search(data)
        self.cut = cut.group() if cut else b''

    def _switch(self, mode, on):
        if mode in MOUSE:
            self.mouse = mode if on else None
        elif mode in MOUSE_ENCODING:
            self.encoding = mode if on else None
        elif mode in SCREEN:
            self.screen = mode if on else None
        elif mode in PLAIN:
            self.plain[mode] = on

    def prefix(self):
        """What a new viewer needs before the kept output (b'' while nothing was dropped)."""
        if not self.dropped:
            return b''
        plain = {mode: on for mode, on in self.plain.items() if on != (mode in DEFAULT_ON)}
        # Always said, on or off: the page tells "turned off" from "never heard of" (sandbox-terminal.js, pasteOff).
        plain['2004'] = self.plain.get('2004', False)
        modes = [(mode, True) for mode in (self.screen, self.mouse, self.encoding) if mode] + sorted(plain.items())
        return b''.join(b'\x1b[?%s%s' % (mode.encode(), b'h' if on else b'l') for mode, on in modes) + self.cut
