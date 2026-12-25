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
 * The service says the current size and whose it is (`size`). While it is another
 * device's, the terminal here is drawn at that size in a smaller font, with a hint,
 * instead of scrambled at this screen's size. The font is what shrinks (no CSS
 * transform), so clicks, selections and links still find their cells. What is too
 * big for MIN_FONT scrolls inside its box.
 *
 * An older service sends no `size`: a page cannot see that another device took it.
 * With others attached it then says its size again on every use, window and layout
 * changes count only while someone is at this page, and nothing is scaled.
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
  const MIN_FONT = 6;       // small, but whole: it is for looking on, and one click makes it full size
  const SCROLL_FONT = 10;   // not whole even then: it scrolls, so it may as well be readable
  const BAR = 14;           // what xterm's fit addon leaves for the scrollbar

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
    let told = false, asked = false;      // the service says whose size it is; it has not answered this page's yet
    let other = null, scaled = false;     // {cols, rows} while the size is another device's; drawn smaller for it
    let quiet = false;
    let held = false, picked = false, tap = null, left = null;
    const font = term.options.fontSize;

    const refit = () => { if (other) follow(); else if (visible()) { try { fit.fit(); } catch {} } };
    function say() { return post({t: 'resize', cols: term.cols, rows: term.rows}); }
    function take() {
      clearTimeout(left); left = null;
      mine = true; asked = told; other = null;
      quiet = true; unscale(); refit(); quiet = false;   // one message, with the final size
      if (say() === false) wanted = true;     // not connected: once it is
    }
    function used() {
      clearTimeout(tap); tap = null;
      if (!ready) wanted = true;
      else if (left || (told ? !mine : viewers > 1)) take();
    }
    term.onResize(() => {
      if (!ready || quiet) return;
      if ((viewers < 2 && !left) || (mine && (told || (document.hasFocus() && within(lastHere, HERE_MS))))) say();
    });

    function attach(next, {fresh = true} = {}) {
      clearTimeout(left); left = null;
      post = next; ready = false; mine = told = asked = false;
      if (fresh) { other = null; unscale(); }
      if (fresh && within(lastInput, HERE_MS)) wanted = true;
    }
    function message(m) {
      if (m.type === 'size') {
        told = true;
        if (m.yours) { mine = true; asked = false; }
        else if (!asked) {          // else it crossed this page's own size, which comes next
          mine = false; other = {cols: m.cols, rows: m.rows};
          count(m.viewers);
          if (other) {              // not taken: draw at that size what the program sends from here on
            const at = other;
            term.write('', () => { if (other === at && !signal.aborted) follow(); });
          }
        }
      } else if (m.type === 'viewers') {
        if (!told && other) { other = null; unscale(); refit(); }   // reconnected to an older service
        count(m.count);
      }
    }
    function count(n) {
      const first = !ready;
      ready = true; viewers = n;
      clearTimeout(left); left = null;
      if (first) { if (viewers < 2 || wanted) { wanted = false; take(); } }
      else if (viewers < 2 && !(told && mine)) left = setTimeout(take, LEFT_MS);
    }

    // -- another device's size, drawn here ------------------------------------------
    const hint = document.createElement('button');
    hint.type = 'button';
    hint.className = 'term-shared-hint';
    hint.textContent = 'Sized for your other device. Click to use this one.';
    hint.addEventListener('click', () => { used(); term.focus(); });
    const cell = () => term._core._renderService.dimensions.css.cell;   // as the fit addon reads it
    function unscale() {
      if (!scaled) return;
      scaled = false;
      hint.remove();
      el.classList.remove('term-shared');
      term.options.fontSize = font;
    }
    function follow() {
      const {cols, rows} = other, drawn = term.cols === cols && term.rows === rows;
      const at = scaled && drawn ? [el.scrollLeft, el.scrollTop] : null;
      if (!drawn) term.resize(cols, rows);
      if (!visible()) return;       // laid out when it shows
      unscale();
      const own = fit.proposeDimensions();
      if (!own || (own.cols === cols && own.rows === rows)) return;
      scaled = true;
      el.classList.add('term-shared');
      el.after(hint);
      const css = getComputedStyle(el), pad = side => parseFloat(css[`padding${side}`]) || 0;
      const width = el.clientWidth - pad('Left') - pad('Right') - BAR, height = el.clientHeight - pad('Top') - pad('Bottom');
      const over = () => cell().width * cols > width || cell().height * rows > height;
      let size = font * Math.min(1, width / (cell().width * cols), height / (cell().height * rows));
      size = Math.max(MIN_FONT, Math.floor(4 * size) / 4);
      for (term.options.fontSize = size; size > MIN_FONT && over();) term.options.fontSize = size = Math.max(MIN_FONT, size - 0.25);
      if (over()) term.options.fontSize = SCROLL_FONT;
      el.scrollTo(...(at || [0, el.scrollHeight]));   // too big even so: start at the bottom, where the prompt is
    }
    // While its box scrolls, a wheel or a finger moves the box first, then the terminal's own output.
    const scrolls = (dx, dy) => scaled && (Math.abs(dx) > Math.abs(dy)
      ? (dx < 0 ? el.scrollLeft > 0 : el.scrollLeft + el.clientWidth < el.scrollWidth - 1)
      : (dy < 0 ? el.scrollTop > 0 : el.scrollTop + el.clientHeight < el.scrollHeight - 1));
    let finger = null;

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
    on(el, 'wheel', event => { if (!event.ctrlKey && scrolls(event.deltaX, event.deltaY)) event.stopPropagation(); });
    on(el, 'touchstart', event => { finger = event.touches[0]; });
    on(el, 'touchmove', event => { if (finger && scrolls(finger.clientX - event.touches[0].clientX, finger.clientY - event.touches[0].clientY)) event.stopPropagation(); });
    on(el, 'focusin', () => { if (!held && !tap && within(lastInput, OPENED_MS)) used(); });
    signal.addEventListener('abort', () => { clearTimeout(tap); clearTimeout(left); hint.remove(); other = null; post = () => false; ready = false; });

    return {attach, message, refit, used};
  }

  window.BoardTerminalSize = {share};
})();
