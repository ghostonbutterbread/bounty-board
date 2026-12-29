#!/bin/bash
# watch-browser [URL]: a real Chromium window that Ryu can watch and use from the Board.
# watch-browser stop: close it.
#
# It draws on a virtual screen (Xvnc) and serves that screen as a web page on sandbox port 6080, which
# the Board forwards like any other sandbox port. Scripts can drive the same window over CDP:
# playwright connect_over_cdp("http://127.0.0.1:9222"). Port 9222 is never forwarded out of the sandbox.
set -u
PORT=6080 CDP=9222 RUN=/tmp/watch-browser
say() { echo "watch-browser: $*"; }
fail() { echo "watch-browser: $*" >&2; [ -s "$RUN/log" ] && tail -n 5 "$RUN/log" >&2; stop_all; exit 1; }
stop_all() {
  [ -r "$RUN/pids" ] && while read -r pid; do kill "$pid" 2>/dev/null; done < "$RUN/pids"
  rm -f "$RUN/pids"
}
wait_for() {  # wait_for SECONDS COMMAND...
  local end=$((SECONDS + $1)); shift
  until "$@" >/dev/null 2>&1; do [ $SECONDS -ge $end ] && return 1; sleep 0.2; done
}
listening() { ncat -z 127.0.0.1 "$1"; }

if [ "${1:-}" = stop ]; then stop_all; say 'closed.'; exit 0; fi
url=${1:-about:blank}
mkdir -p -m 700 "$RUN" || exit 1
if listening $CDP && listening $PORT; then
  curl -fsS -m 5 -X PUT "http://127.0.0.1:$CDP/json/new?$url" >/dev/null || fail 'the running browser did not open the page.'
  say 'opened in the window that is already running.'
else
  stop_all; : > "$RUN/log"; rm -f "$RUN/vnc.sock" "$RUN/display"
  # -displayfd: Xvnc takes the first free screen number (xvfb-run or an earlier window may hold one) and writes it down.
  Xvnc -displayfd 3 -geometry 1440x900 -depth 24 -SecurityTypes None -rfbport=-1 -rfbunixpath "$RUN/vnc.sock" 3>"$RUN/display" >>"$RUN/log" 2>&1 &
  echo $! >> "$RUN/pids"
  wait_for 10 test -s "$RUN/display" -a -S "$RUN/vnc.sock" || fail 'the virtual screen did not start.'
  websockify --web /usr/share/novnc --unix-target="$RUN/vnc.sock" 127.0.0.1:$PORT >>"$RUN/log" 2>&1 &
  echo $! >> "$RUN/pids"
  wait_for 10 listening $PORT || fail 'the screen page did not start.'
  DISPLAY=":$(cat "$RUN/display")" chromium --remote-debugging-port=$CDP --user-data-dir="$HOME/.watch-browser" \
    --window-position=0,0 --window-size=1440,900 "$url" >>"$RUN/log" 2>&1 &
  echo $! >> "$RUN/pids"
  wait_for 20 listening $CDP || fail 'Chromium did not start.'
  disown -a
fi
say "watch and use it at http://localhost:$PORT/vnc.html?autoconnect=true&resize=scale (sandbox port $PORT in the Board)"
say "scripts attach at http://127.0.0.1:$CDP (Playwright connect_over_cdp)"
