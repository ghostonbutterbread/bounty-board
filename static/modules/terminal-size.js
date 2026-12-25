/* One terminal open on several devices: which screen sets its size.
 *
 * A program has one terminal size, however many devices show it. The size follows
 * the device in use: the last one where the user clicked, typed, pasted or moved
 * the keyboard focus into the terminal. A device nobody is using never changes it,
 * whatever happens there (a reconnect, waking up, a layout change).
 *
 * The terminal service counts the attached devices (`viewers`):
 *  - alone: this screen's size applies, always, as for any terminal;
 *  - with others: opening the terminal here, reloading its page, or using it takes the size;
 *  - the others left: this screen's size applies after LEFT_MS, long enough for
 *    the other device to reload its page or get over a dropped connection.
 * A page cannot see that another device took the size, so with others attached it
 * says its size again on every use, and window or layout changes count only while
 * someone is at this page.
 *
 * share({term, fit, el, visible, signal}) -> {attach, message, refit, used}. The
 * owner of the WebSocket calls attach(post, {fresh}) for every new socket (fresh:
 * not a reconnect) and message(m) for every server message; it never sends
 * `resize` itself. Loaded before sandbox-terminal.js, which makes the terminals. */
(function () {
  'use strict';
  const TAP_MS = 250;       // a click counts once it is over: the program sees it on the screen it was made on, and a double click stays one
  const LEFT_MS = 3000;     // longer than the first reconnect (2 s)
  const OPENED_MS = 5000;   // focus right after a click or key is the user's doing
  const HERE_MS = 15000;    // someone is at this page (so a terminal opened now is opened by them)

  let lastInput = 0, lastHere = 0, pointerAt = null;
  const page = {capture: true, passive: true};
  for (const type of ['pointerdown', 'keydown']) window.addEventListener(type, event => { if (event.isTrusted) lastInput = lastHere = Date.now(); }, page);
  window.addEventListener('wheel', event => { if (event.isTrusted) lastHere = Date.now(); }, page);
  // Browsers also send a move when the page shifts under a resting mouse: only a new position counts.
  window.addEventListener('pointermove', event => {
    const was = pointerAt; pointerAt = `${event.screenX},${event.screenY}`;
    if (event.isTrusted && was !== null && was !== pointerAt) lastHere = Date.now();
  }, page);
  const within = (at, ms) => Date.now() - at < ms;
  // The user reloaded this page (the browser did not, for a tab it had unloaded): as good as a click.
  if (performance.getEntriesByType?.('navigation')[0]?.type === 'reload' && !document.wasDiscarded) lastInput = lastHere = Date.now();

  function share({term, fit, el, visible, signal}) {
    let post = () => false;
    let ready = false, viewers = 0;       // since this socket's first `viewers` message
    let mine = false, wanted = false;     // took the size last, as far as this page knows; take it once connected
    let quiet = false;
    let held = false, picked = false, tap = null, left = null;

    const refit = () => { if (visible()) { try { fit.fit(); } catch {} } };
    function say() { return post({t: 'resize', cols: term.cols, rows: term.rows}); }
    function take() {
      clearTimeout(left); left = null;
      mine = true;
      quiet = true; refit(); quiet = false;   // one message, with the final size
      if (say() === false) wanted = true;     // not connected: once it is
    }
    function used() {
      clearTimeout(tap); tap = null;
      if (!ready) wanted = true;
      else if (left || viewers > 1) take();
    }
    term.onResize(() => {
      if (!ready || quiet) return;
      if ((viewers < 2 && !left) || (mine && document.hasFocus() && within(lastHere, HERE_MS))) say();
    });

    function attach(next, {fresh = true} = {}) {
      clearTimeout(left); left = null;
      post = next; ready = false; mine = false;
      if (fresh && within(lastInput, HERE_MS)) wanted = true;
    }
    function message(m) {
      if (m.type !== 'viewers') return;
      const first = !ready;
      ready = true; viewers = m.count;
      clearTimeout(left); left = null;
      if (first) { if (viewers < 2 || wanted) { wanted = false; take(); } }
      else if (viewers < 2) left = setTimeout(take, LEFT_MS);
    }

    // Use of this terminal. Keys and pastes take the size before their text goes out; a click after it is
    // over, unless it selected text (the user is copying, and a new size would drop the selection).
    term.onKey(used);
    const on = (target, type, fn) => target.addEventListener(type, fn, {...page, signal});
    for (const type of ['paste', 'input', 'compositionend']) on(el, type, used);
    on(el, 'pointerdown', event => { if (event.isPrimary && !event.button) { held = true; picked = false; clearTimeout(tap); tap = null; } });
    term.onSelectionChange(() => { picked = true; });
    on(window, 'pointerup', () => {
      if (!held) return;
      held = false;
      tap = setTimeout(() => { tap = null; if (!picked || !term.hasSelection()) used(); }, TAP_MS);
    });
    on(window, 'pointercancel', () => { held = false; });   // a touch that scrolls
    on(el, 'focusin', () => { if (!held && !tap && within(lastInput, OPENED_MS)) used(); });
    signal.addEventListener('abort', () => { clearTimeout(tap); clearTimeout(left); post = () => false; ready = false; });

    return {attach, message, refit, used};
  }

  window.BoardTerminalSize = {share};
})();
