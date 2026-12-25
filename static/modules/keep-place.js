/* Keeps the reader's place when the Board repaints itself (new data, a list poll, a saved
 * mark or pill). Loaded before app.js; app.render() and the lists' own repaints use it.
 *
 * Repaints replace whole blocks of markup, so the browser loses the scroll position of any
 * box inside them and cannot tell which row was on screen. Keeping the old scrollTop is not
 * enough either: rows that arrive above push everything down. So before a repaint this
 * remembers the rows in view, in the window and in every scrolled box, and afterwards
 * scrolls by however far those same rows moved, in the same task (nothing is painted between).
 *  - A box still at its very top stays there, so new rows at the top are seen.
 *  - One row that moved by itself (an edit re-sorted it) is not followed: two rows must agree.
 *  - <details> the reader opened or closed keep that state.
 *  - Content that is not back yet (the loading page, a report still being read) is waited for,
 *    until the reader scrolls, clicks, types or goes elsewhere.
 *
 * BoardPlace.hold(paint)       run a repaint and keep the place.
 * BoardPlace.take() / put(at)  the two halves, for app.render(); put(at, {more: true}) = more is coming.
 * BoardPlace.drop()            the reader is going elsewhere: forget what was waited for.
 * BoardPlace.whenStill(fn)     run fn now, or when the scrolling going on has stopped.
 * BoardPlace.refresh(paint)    a poll's repaint: both of the above. */
(() => {
  'use strict';
  const STILL_MS = 150, WAIT_MS = 10000, NEAREST = 12;
  // What can be recognised again after a repaint, and the attributes that name it.
  const MARKS = 'tr,li,p,pre,h1,h2,h3,h4,dt,details,section,.record,[data-breakdown],[id]';
  const LEAF = 'tr,p,pre,h1,h2,h3,h4,dt,.record,[data-breakdown]';
  const NAMES = ['data-program', 'data-lane', 'data-path', 'data-finding-id', 'data-breakdown', 'data-packet-group', 'data-sp-entry'];
  const page = () => document.scrollingElement;
  const app = () => document.querySelector('#app');
  const boxes = new Set(), folds = new Set();   // inner boxes that have been scrolled, <details> the reader clicked
  let waiting = null, movedAt = -Infinity;
  document.addEventListener('scroll', event => { movedAt = performance.now(); if (event.target !== document) boxes.add(event.target); }, true);
  document.addEventListener('click', event => { const fold = event.target.closest?.('summary')?.parentElement; if (fold?.localName === 'details') folds.add(fold); }, true);
  for (const type of ['pointerdown', 'keydown']) document.addEventListener(type, () => { if (!waiting?.more) waiting = null; }, true);
  const prune = set => { for (const el of set) if (!el.isConnected) set.delete(el); };
  const inApp = el => app().contains(el) && !ownsPlace(el);

  // ---- naming an element so its replacement can be found ------------------------
  function nameOf(el) {
    if (el.id) return {css: `#${CSS.escape(el.id)}`};
    const tag = el.localName, own = NAMES.filter(a => el.hasAttribute(a));
    if (own.length) return {css: tag + own.map(a => `[${a}="${CSS.escape(el.getAttribute(a))}"]`).join('')};
    if (el.matches('section[aria-label]')) return {css: `section[aria-label="${CSS.escape(el.getAttribute('aria-label'))}"]`};
    const link = el.matches('tr,li') && el.querySelector('a[href]');
    if (link) return {css: `${tag} a[href="${CSS.escape(link.getAttribute('href'))}"]`, up: tag};
    return el.localName === 'section' ? null : {css: tag, text: el.textContent};
  }
  function named({css, up, text}) {
    let found = [...app().querySelectorAll(css)];
    if (up) found = [...new Set(found.map(el => el.closest(up)))];
    return text === undefined ? found : found.filter(el => el.textContent === text);
  }
  // The same name may be on several elements: they are told apart by order, as long as none came or went.
  function remember(el) { const name = nameOf(el), all = name ? named(name) : []; return {el, name, nth: all.indexOf(el), of: all.length}; }
  function again({el, name, nth, of}) {
    if (el.isConnected) return el;
    if (!name) return null;
    const all = named(name); return all.length === of ? all[nth] : null;
  }
  // A scroll box or <details>: by its class and order inside the nearest named block.
  function rememberPart(el) {
    const home = el.parentElement.closest('[id],section[aria-label],tr,li') || app(), css = el.localName + (el.classList[0] ? `.${CSS.escape(el.classList[0])}` : '');
    return {el, css, home: home === app() ? null : remember(home), nth: [...home.querySelectorAll(css)].indexOf(el)};
  }
  function partAgain({el, css, home, nth}) { return el.isConnected ? el : (home ? again(home) : app())?.querySelectorAll(css)[nth] || null; }

  // ---- what is in view -------------------------------------------------------------
  // The live editor and the terminals keep their own place inside.
  const ownsPlace = el => !!el.closest('.CodeMirror, #live-report-host');
  const scrolls = el => /auto|scroll/.test(getComputedStyle(el).overflowY) && el.scrollHeight > el.clientHeight + 1;
  // Only what is on screen is looked into. Left out: what floats (it never moves with the page)
  // and the inside of another scroll box (that box moves it).
  function inView(root, top, bottom, out = []) {
    for (const el of root.children) {
      const box = el.getBoundingClientRect();
      if (!box.height || box.bottom <= top || box.top >= bottom) continue;
      if (/sticky|fixed/.test(getComputedStyle(el).position)) continue;
      if (el.matches(MARKS)) out.push({el, at: box.top});
      if (!el.matches(LEAF) && !scrolls(el)) inView(el, top, bottom, out);
    }
    return out;
  }
  function rowsIn(box) {
    const whole = box === page(), frame = box.getBoundingClientRect();
    const top = whole ? document.querySelector('.topbar')?.getBoundingClientRect().bottom || 0 : frame.top, bottom = whole ? innerHeight : frame.bottom;
    const opened = document.activeElement?.matches('[data-breakdown]') ? document.activeElement : null;
    return inView(whole ? app() : box, top, bottom).sort((a, b) => Math.abs(a.at - top) - Math.abs(b.at - top))
      .sort((a, b) => (b.el === opened) - (a.el === opened)).slice(0, NEAREST)
      .map(row => ({...remember(row.el), at: row.at - (whole ? 0 : frame.top), sure: row.el === opened}));
  }
  const spot = box => ({x: box.scrollLeft, y: box.scrollTop});
  const positions = () => new Map([page(), ...boxes].map(el => [el, el.scrollTop]));
  const untouched = left => [...positions()].every(([el, y]) => y === (left.get(el) ?? 0));

  function take() {
    if (!app()) return null;
    prune(boxes); prune(folds);
    // Still waiting for content, and nobody has scrolled since: that place is the one to go back to.
    if (waiting && performance.now() < waiting.until && untouched(waiting.left)) return waiting.at;
    waiting = null;
    const inner = [...boxes].filter(el => (el.scrollTop || el.scrollLeft) && inApp(el));
    return {
      parts: inner.map(el => ({...rememberPart(el), ...spot(el), rows: el.scrollTop ? rowsIn(el) : []})),
      window: {...spot(page()), rows: page().scrollTop ? rowsIn(page()) : []},
      folds: [...folds].filter(inApp).map(el => ({...rememberPart(el), open: el.open})),
    };
  }

  // ---- putting it back --------------------------------------------------------------
  // How far the rows moved: the nearest one that another row agrees with.
  function shift(rows, frameTop) {
    const moved = [];
    for (const row of rows) {
      const el = again(row); if (!el?.getClientRects().length) continue;
      const by = el.getBoundingClientRect().top - frameTop - row.at;
      if (row.sure) return by;
      moved.push(by);
    }
    return moved.find((by, i) => moved.some((other, j) => i !== j && Math.abs(by - other) <= 2)) ?? moved[0];
  }
  function scrollBack(box, was) {
    // The old position is the starting point, and the answer when none of the rows is left.
    if (box.scrollTop !== was.y) box.scrollTop = was.y;
    if (box.scrollLeft !== was.x) box.scrollLeft = was.x;
    const by = was.rows.length ? shift(was.rows, box === page() ? 0 : box.getBoundingClientRect().top) : 0;
    const to = box.scrollTop + (by || 0);
    if (Math.abs(by || 0) >= 1) box.scrollTop = to;
    // Short of it: the page is not tall enough (yet).
    return Math.abs(box.scrollTop - to) <= 2 && (by !== undefined || Math.abs(box.scrollTop - was.y) <= 2);
  }
  function put(at, {more = false} = {}) {
    if (!at || !app()) return;
    let whole = !more;
    if (!more) {
      for (const fold of at.folds) { const el = partAgain(fold); if (el) { el.open = fold.open; folds.add(el); } }
      for (const part of at.parts) {
        const el = partAgain(part); if (!el) { whole = false; continue; }
        if (!scrollBack(el, part)) whole = false;
        boxes.add(el);
      }
      if (!scrollBack(page(), at.window)) whole = false;
    }
    prune(boxes);
    waiting = whole ? null : {at, more, left: positions(), until: more ? Infinity : performance.now() + WAIT_MS};
  }

  function hold(paint) { if (waiting?.more) return paint(); const at = take(); try { return paint(); } finally { put(at); } }
  function whenStill(fn) {
    const left = movedAt + STILL_MS - performance.now();
    if (left > 0) setTimeout(() => whenStill(fn), left); else fn();
  }
  window.BoardPlace = {hold, take, put, drop: () => { waiting = null; }, whenStill, refresh: paint => whenStill(() => hold(paint))};
})();
