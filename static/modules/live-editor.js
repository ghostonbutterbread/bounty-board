/* Live report editor (feature module).
 *
 * Every edit autosaves to the Board server, which merges it with changes from
 * agents, other tabs and sync clients (see live_editing.py and
 * docs/integrations/live-report-editing.md). This module never decides what
 * wins: overlapping edits come back as conflict markers for the person editing.
 *
 * No-loss rules kept here:
 * - `base` is the server revision the editor text is based on.
 * - Unsaved text is mirrored to localStorage (with its base) on every edit and
 *   only cleared once the server confirms text equal to the editor.
 * - One save is in flight per report; text typed meanwhile is saved next with
 *   the revision the server stored for the earlier save as its base.
 * - Remote updates are applied only while the editor holds no unsaved text.
 */
(() => {
  'use strict';
  const SAVE_DELAY = 700;
  const MAX_BACKOFF = 30000;
  const BACKUP_PREFIX = 'bounty-board-live:v1:';
  const LOCK_PREFIX = 'bounty-board-live-client:';
  const OUTSIDE = 'Changed outside the Board';
  const CATCHUP = 'catch-up';
  // Report view, remembered in this browser for every report: Edit (source
  // only), Split (source with the preview beside it) or Preview.
  const VIEW_KEY = 'bounty-board-report-view:v1';
  const VIEWS = {edit: ['pencil', 'Edit', 'Edit the Markdown source'],
    split: ['columns', 'Split', 'Edit with the preview beside it. Double-click the preview to edit that line.'],
    preview: ['eye', 'Preview', 'Read the rendered report. Double-click a block to edit it.']};
  const storedView = () => { try { const view = localStorage.getItem(VIEW_KEY); return Object.hasOwn(VIEWS, view) ? view : 'edit'; } catch { return 'edit'; } };
  const CLIENT = (crypto.randomUUID ? crypto.randomUUID() : Array.from(crypto.getRandomValues(new Uint8Array(16)), b => b.toString(16).padStart(2, '0')).join(''));
  const AUTHOR = (() => {
    try { const name = localStorage.getItem('bounty-board-live-author'); if (name && name.length <= 60 && !/[\u0000-\u001f]/.test(name)) return name; } catch {}
    return 'Board editor';
  })();
  // Each tab holds a Web Lock for its lifetime, so a newly opened tab can tell
  // backups of live tabs apart from backups left by closed or crashed ones.
  const lockHeld = navigator.locks?.request
    ? new Promise(resolve => navigator.locks.request(LOCK_PREFIX + CLIENT, () => { resolve(true); return new Promise(() => {}); }).catch(() => resolve(false)))
    : Promise.resolve(false);
  const sessions = new Map();
  let ctx = null;

  const esc = value => (ctx?.esc ? ctx.esc(value) : String(value ?? '').replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`));
  const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
  const backoff = previous => Math.min(MAX_BACKOFF, Math.max(1000, previous * 2));
  // Matches the server: 7 or more angle brackets, a space, a label ending in '(Bounty Board)'.
  const MARKER = /^(<{7,}|>{7,}) (.*)\(Bounty Board\)$/;
  const isMarker = line => MARKER.test(line);
  const hasMarkers = text => text.split('\n').some(isMarker);
  const parse = raw => { try { return JSON.parse(raw); } catch { return null; } };
  const selectorOf = data => ({family: data.family || '', program: data.program || '', lane: data.lane || '', path: data.path || ''});
  const keyOf = sel => JSON.stringify([sel.family, sel.program, sel.lane, sel.path]);

  // -- transport ---------------------------------------------------------
  async function call(view, sel, extra = {}, body = null, stop = null) {
    const query = new URLSearchParams({family: sel.family, program: sel.program, lane: sel.lane, path: sel.path, ...extra});
    const options = body
      ? {method: 'POST', headers: {'Content-Type': 'application/json', 'X-Requested-With': 'Bounty-Board'}, body: JSON.stringify(body), signal: AbortSignal.timeout(30000)}
      : {cache: 'no-store', signal: stop ? AbortSignal.any([stop, AbortSignal.timeout(15000)]) : AbortSignal.timeout(15000)};
    let response;
    try { response = await fetch(`/api/live/${view}?${query}`, options); }
    catch { const error = new Error('offline'); error.offline = true; throw error; }
    let data = null;
    try { data = await response.json(); } catch {}
    if (!response.ok) {
      const error = new Error(`Request failed (${response.status})`);
      Object.assign(error, {status: response.status, code: data?.error, reason: data?.reason, offline: response.status >= 500 || response.status === 429});
      throw error;
    }
    if (!data || typeof data !== 'object') { const error = new Error('bad response'); error.offline = true; throw error; }
    return data;
  }

  // The toolbar's side-by-side button keeps opening full screen side by side
  // (a focus mode). Split in the bar is the same layout inside the page.
  const FULL_SIDE_BY_SIDE = {name: 'side-by-side', className: 'fa fa-columns', noDisable: true, noMobile: true, title: 'Full screen side by side',
    action: editor => {
      const fullScreen = editor.isFullscreenActive(), sided = editor.codemirror.getWrapperElement().classList.contains('CodeMirror-sided');
      if (fullScreen && sided) editor.toggleSideBySide();
      else if (sided) editor.toggleFullScreen();
      else { if (!fullScreen) editor.toggleFullScreen(); editor.toggleSideBySide(); }
    }};

  // -- browser backups -----------------------------------------------------
  const rootTag = () => (/^[a-f0-9]{64}$/.test(ctx?.state?.data?.root_identity || '') ? ctx.state.data.root_identity : '');
  const backupPrefix = s => `${BACKUP_PREFIX}${JSON.stringify([s.root, s.sel.family, s.sel.program, s.sel.lane, s.sel.path])}|`;

  function writeBackup(s) {
    try {
      localStorage.setItem(s.backupKey, JSON.stringify({v: 1, base: s.base, text: s.cm.getValue(), client: CLIENT, updated: Date.now(), copy: s.resolvingCopy || null, ...(s.after ? {after: s.after} : {})}));
      s.storageError = false;
    } catch { s.storageError = true; }
  }
  function clearBackup(s) { try { localStorage.removeItem(s.backupKey); } catch {} }

  async function orphanBackups(s) {
    const prefix = backupPrefix(s), found = [];
    try {
      for (let i = 0; i < localStorage.length; i++) {
        const key = localStorage.key(i);
        if (!key || !key.startsWith(prefix) || key === s.backupKey) continue;
        const backup = parse(localStorage.getItem(key));
        if (backup && typeof backup.text === 'string' && typeof backup.base === 'string') found.push({key, backup});
      }
    } catch { return []; }
    if (!found.length) return [];
    let held = null;
    if (await lockHeld && navigator.locks?.query) {
      try { held = new Set((await navigator.locks.query()).held.map(lock => lock.name)); } catch {}
    }
    return found
      // Without Web Locks (insecure origins), live tabs refresh `updated`
      // every few seconds while they hold unsaved text; see the heartbeat.
      .filter(({backup}) => (held ? !held.has(LOCK_PREFIX + backup.client) : Date.now() - (backup.updated || 0) > 60000))
      .sort((a, b) => (a.backup.updated || 0) - (b.backup.updated || 0));
  }

  // -- editor text ---------------------------------------------------------
  // Replace only the differing middle so the cursor, selection and scroll
  // position survive remote updates.
  function applyText(s, next) {
    const cm = s.cm, current = cm.getValue();
    if (current === next) return;
    const max = Math.min(current.length, next.length);
    let start = 0;
    while (start < max && current.charCodeAt(start) === next.charCodeAt(start)) start++;
    let end = 0;
    while (end < max - start && current.charCodeAt(current.length - 1 - end) === next.charCodeAt(next.length - 1 - end)) end++;
    const from = cm.posFromIndex(start), to = cm.posFromIndex(current.length - end);
    const scroll = cm.getScrollInfo();
    const anchor = cm.lineAtHeight(scroll.top, 'local');
    const offset = scroll.top - cm.heightAtLine(anchor, 'local');
    const linesBefore = cm.lineCount();
    s.applying = true;
    try {
      cm.operation(() => {
        cm.replaceRange(next.slice(start, next.length - end), from, to, '+live');
        if (to.line < anchor) cm.scrollTo(null, cm.heightAtLine(anchor + cm.lineCount() - linesBefore, 'local') + offset);
      });
    } finally { s.applying = false; }
    // Undo must never remove text written by someone else and save that, so
    // the undo history restarts whenever foreign text enters the editor.
    cm.clearHistory();
    if (s.conflict) refreshConflict(s);
  }

  // EasyMDE renders the full Preview only when it is switched on, and its side
  // pane on every CodeMirror 'update' (each scroll frame too, which rebuilt the
  // terminal's block bars while scrolling). Both are rendered here instead, on
  // every text change (typing, agent text, merges, Keep mine/saved, restores).
  function refreshPreview(s) {
    if (!s.mde) return;
    const render = pane => {
      // Keep the first visible block where it was. Restoring the raw scrollTop
      // drifted: the terminal's block bars are re-added a frame later, and the
      // browser's scroll anchoring then kept the shifted content in place.
      const box = pane.getBoundingClientRect(), blocks = [...pane.querySelectorAll('[data-line]')], top = pane.scrollTop;
      const index = top > 0 ? blocks.findIndex(el => el.getBoundingClientRect().bottom > box.top + 1) : -1;
      const offset = index >= 0 ? blocks[index].getBoundingClientRect().top - box.top : 0;
      const html = s.mde.options.previewRender(s.cm.getValue(), pane);
      if (html != null) pane.innerHTML = html;
      const again = index >= 0 ? pane.querySelectorAll('[data-line]')[index] : null;
      if (again) pane.scrollTop += again.getBoundingClientRect().top - pane.getBoundingClientRect().top - offset;
      else pane.scrollTop = top;
      // For a page render before the bars are back (restoreScroll): the pixels are off by their height then.
      s.panePlaces[paneKind(pane)] = again ? {index, offset, until: performance.now() + 2000} : null;
      // A shorter text clamps the scroll; that is not the person scrolling.
      if (pane === sidePane(s)) s.ignorePane = {top: pane.scrollTop, until: performance.now() + 200};
    };
    // The toolbar button turns active at once; the pane class lands 1 ms later.
    if (previewOn(s)) render(s.cm.getWrapperElement().lastChild);
    if (sideOn(s) && sidePane(s)) render(sidePane(s));
  }

  // -- report view ------------------------------------------------------------
  const previewOn = s => !!(s.mde.isPreviewActive() || s.mde.toolbarElements?.preview?.classList.contains('active'));
  const paneKind = pane => pane.classList.contains('editor-preview-side') ? 'side' : 'full';
  const sideOn = s => s.cm.getWrapperElement().classList.contains('CodeMirror-sided');
  const sidePane = s => { const pane = s.cm?.getWrapperElement().nextElementSibling; return pane?.classList.contains('editor-preview-side') ? pane : null; };
  const fullPane = s => { const pane = s.cm?.getWrapperElement().lastElementChild; return pane?.classList.contains('editor-preview-full') ? pane : null; };
  // 'full' is the toolbar's full screen mode, which covers the bar.
  function currentView(s) {
    if (!s.cm) return 'edit';
    if (s.cm.getOption('fullScreen')) return 'full';
    return sideOn(s) ? 'split' : previewOn(s) ? 'preview' : 'edit';
  }
  function paintView(s) {
    const view = currentView(s);
    for (const button of s.el.querySelectorAll('[data-live-mode]')) button.setAttribute('aria-pressed', String(button.dataset.liveMode === view));
  }
  // The toolbar buttons and EasyMDE's keys (Ctrl+P, F9, F11, Esc) change the
  // view too; the bar and the pane heights follow whatever is shown.
  function syncView(s) {
    const view = currentView(s);
    if (view !== 'full' && s.el.dataset.view !== view) { s.el.dataset.view = view; s.cm.refresh(); }
    paintView(s);
  }
  function setView(s, view, {keep = true} = {}) {
    if (!s.cm || !Object.hasOwn(VIEWS, view) || s.cm.getOption('fullScreen')) return;
    const from = currentView(s);
    if (from === view) { syncView(s); return; }
    const line = keep ? topLine(s, from) : null;
    s.el.dataset.view = view; // pane heights first, so EasyMDE's refresh measures them
    if (view !== 'split' && sideOn(s)) s.mde.toggleSideBySide();
    if (view !== 'preview' && previewOn(s)) s.mde.togglePreview();
    if (view === 'split' && !sideOn(s)) s.mde.toggleSideBySide();
    if (view === 'preview' && !previewOn(s)) s.mde.togglePreview();
    s.cm.refresh();
    paintView(s);
    // EasyMDE shows the panes 1 ms later; keep the place once they are laid out.
    if (line !== null) setTimeout(() => keepPlace(s, view, line), 20);
  }
  function chooseView(s, view) {
    try { localStorage.setItem(VIEW_KEY, view); } catch {}
    setView(s, view);
  }
  // Bottom edge of the bar once it sticks under the top bar.
  function barBottom(s) {
    const bar = s.el.querySelector('.live-bar');
    return (parseFloat(getComputedStyle(bar).top) || 0) + bar.getBoundingClientRect().height;
  }
  // The source line at the top of what the person reads, or null when the
  // start of the editor is in view.
  function topLine(s, from) {
    const cm = s.cm;
    if (from === 'split') return cm.lineAtHeight(cm.getScrollInfo().top, 'local');
    if (from === 'preview') {
      const pane = fullPane(s);
      if (!pane?.scrollTop) return null;
      const top = pane.getBoundingClientRect().top;
      const block = [...pane.querySelectorAll('[data-line]')].find(el => el.getBoundingClientRect().bottom > top + 1);
      return block ? Number(block.dataset.line) : null;
    }
    const top = barBottom(s);
    if (cm.getWrapperElement().getBoundingClientRect().top >= top) return null;
    return cm.lineAtHeight(top, 'window');
  }
  function keepPlace(s, view, line) {
    if (s.closed || currentView(s) !== view) return;
    const cm = s.cm;
    if (view === 'edit') { if (line > 0) window.scrollBy(0, cm.heightAtLine(line, 'window') - barBottom(s)); return; }
    // The panes fill the window below the bar: show the toolbar and both panes.
    const container = cm.getWrapperElement().parentElement, want = barBottom(s), top = container.getBoundingClientRect().top;
    if (top < want - 1) window.scrollBy(0, top - want);
    if (view === 'split') { setEditorTop(s, cm.heightAtLine(line, 'local')); syncPanes(s, 'editor'); return; }
    const pane = fullPane(s);
    const block = pane && [...pane.querySelectorAll('[data-line]')].reverse().find(el => Number(el.dataset.line) <= line);
    if (block) pane.scrollTop += block.getBoundingClientRect().top - pane.getBoundingClientRect().top;
  }

  // -- scroll sync between the source and the side preview ----------------------
  // markdown() marks every preview block with its source line (data-line), so
  // both panes show the same part of the report rather than the same percentage.
  function anchors(s, pane) {
    const base = pane.getBoundingClientRect().top + pane.clientTop - pane.scrollTop, out = [];
    for (const el of pane.querySelectorAll('[data-line]')) {
      const line = Number(el.dataset.line);
      if (!Number.isInteger(line) || line > s.cm.lastLine() || (out.length && line <= out[out.length - 1].line)) continue;
      out.push({line, e: s.cm.heightAtLine(line, 'local'), p: el.getBoundingClientRect().top - base});
    }
    return out;
  }
  function mapScroll(points, from, to, value, end) {
    let a = {[from]: 0, [to]: 0}, b = end;
    for (const point of points) { if (point[from] <= value) a = point; else { b = point; break; } }
    const span = b[from] - a[from];
    return a[to] + (span > 0 ? Math.min(1, Math.max(0, (value - a[from]) / span)) : 0) * (b[to] - a[to]);
  }
  function setEditorTop(s, top) {
    const before = s.cm.getScrollInfo().top;
    s.cm.scrollTo(null, Math.max(0, top));
    const after = s.cm.getScrollInfo().top;
    if (after !== before) s.ignoreEditor = {top: after, until: performance.now() + 200};
  }
  function setPaneTop(s, pane, top) {
    const before = pane.scrollTop;
    pane.scrollTop = Math.max(0, top);
    if (pane.scrollTop !== before) s.ignorePane = {top: pane.scrollTop, until: performance.now() + 200};
  }
  function syncPanes(s, source) {
    const pane = sidePane(s);
    if (s.closed || !pane || !sideOn(s) || !pane.clientHeight) return;
    const info = s.cm.getScrollInfo(), end = {e: info.height, p: pane.scrollHeight}, points = anchors(s, pane);
    s.panePlaces.side = null; // it goes somewhere else now
    if (source === 'editor') {
      const max = info.height - info.clientHeight;
      setPaneTop(s, pane, info.top <= 0 ? 0 : info.top >= max - 1 ? pane.scrollHeight : mapScroll(points, 'e', 'p', info.top, end));
    } else {
      const max = pane.scrollHeight - pane.clientHeight;
      setEditorTop(s, pane.scrollTop <= 0 ? 0 : pane.scrollTop >= max - 1 ? info.height : mapScroll(points, 'p', 'e', pane.scrollTop, end));
    }
  }
  function queueSync(s, source) {
    s.syncSource = source;
    if (!s.syncFrame) s.syncFrame = requestAnimationFrame(() => { s.syncFrame = 0; syncPanes(s, s.syncSource); });
  }
  const ignored = (mark, top) => !!mark && performance.now() < mark.until && Math.abs(top - mark.top) < 2;
  function onEditorScroll(s) {
    const top = s.cm.getScrollInfo().top, skip = ignored(s.ignoreEditor, top);
    s.ignoreEditor = null;
    if (!skip && sideOn(s)) queueSync(s, 'editor');
  }
  // Scroll events do not bubble; the session listens in the capture phase.
  // The preview also scrolls on its own (re-renders, the terminal's block bars
  // coming and going, a render taking the editor out of the page), so only a
  // scroll the person makes there (wheel, touch, keys, scrollbar) moves the source.
  function onPaneScroll(s, pane) {
    if (!pane?.classList) return;
    const side = pane.classList.contains('editor-preview-side');
    if (!side && !pane.classList.contains('editor-preview-full')) return;
    s.paneTops[side ? 'side' : 'full'] = pane.scrollTop;
    if (!side) return;
    const skip = ignored(s.ignorePane, pane.scrollTop);
    s.ignorePane = null;
    if (!skip && (s.panePointer || performance.now() - s.paneInput < 1000)) queueSync(s, 'preview');
  }
  function onPaneInput(s, event) {
    const pane = event.target.closest?.('.editor-preview-side, .editor-preview-full');
    if (pane) s.panePlaces[paneKind(pane)] = null;
    if (!event.target.closest?.('.editor-preview-side')) return;
    if (event.type === 'pointerdown') s.panePointer = true;
    s.paneInput = performance.now();
  }

  // -- preview to source --------------------------------------------------------
  // Double-clicking a preview block puts the cursor on its source line (on the
  // double-clicked word when the line has it). From Preview this opens Split,
  // so the text being read stays in view next to the line being edited.
  function onPreviewDblClick(s, event) {
    const pane = event.target.closest?.('.editor-preview-full, .editor-preview-side');
    if (!pane || !s.cm || !ctx?.sourceTarget || event.target.closest('[data-term-controls], button, a, input, select, textarea, label')) return;
    const target = ctx.sourceTarget(event.target);
    if (!target) return;
    const block = event.target.closest('[data-line]');
    const offset = block ? block.getBoundingClientRect().top - pane.getBoundingClientRect().top : 0;
    const opening = pane.classList.contains('editor-preview-full');
    if (opening) setView(s, 'split', {keep: false});
    const line = ctx.selectSource(s.cm, target);
    const place = () => {
      if (s.closed) return;
      setEditorTop(s, s.cm.heightAtLine(line, 'local') - offset);
      if (opening) syncPanes(s, 'editor');
    };
    if (opening) setTimeout(place, 20); else place();
  }

  // A render takes the editor out of the page and puts it back (app.js keeps
  // the node), which resets every scroll position inside it. That never showed
  // while the editor grew with its text; Split and Preview scroll inside, so
  // CodeMirror's own position (doc.scrollTop) and the panes' are put back.
  function restoreScroll(s) {
    if (!s.cm) return;
    if (Math.abs(s.cm.getScrollerElement().scrollTop - s.cm.doc.scrollTop) > 1) {
      s.cm.refresh();
      s.ignoreEditor = {top: s.cm.doc.scrollTop, until: performance.now() + 200};
    }
    const side = sidePane(s), full = fullPane(s);
    // Just redrawn: back to the same block, whether or not the terminal's bars above it are there again.
    const topOf = (pane, kind) => {
      const place = s.panePlaces[kind], block = place && performance.now() < place.until ? pane.querySelectorAll('[data-line]')[place.index] : null;
      return block ? pane.scrollTop + block.getBoundingClientRect().top - pane.getBoundingClientRect().top - place.offset : s.paneTops[kind];
    };
    const sideTop = side && topOf(side, 'side'), fullTop = full && topOf(full, 'full');
    if (side && Math.abs(side.scrollTop - sideTop) > 1) setPaneTop(s, side, sideTop);
    if (full && Math.abs(full.scrollTop - fullTop) > 1) full.scrollTop = fullTop;
  }

  // Bar and toolbar heights size the Split and Preview panes (live-editor.css);
  // CodeMirror redraws when its fixed height changes.
  function measure(s) {
    const bar = s.el.querySelector('.live-bar'), toolbar = s.el.querySelector('.editor-toolbar');
    s.el.style.setProperty('--live-bar-h', `${bar.offsetHeight}px`);
    s.el.style.setProperty('--live-toolbar-h', `${toolbar?.offsetHeight || 0}px`);
  }

  function conflictBlocks(cm) {
    const blocks = [];
    let block = null;
    for (let i = 0; i < cm.lineCount(); i++) {
      const line = cm.getLine(i);
      const marker = line.match(MARKER);
      // Separator lines have exactly the opening marker's width, so a Markdown
      // underline inside a side is not taken for one.
      if (marker && marker[1][0] === '<') block = {start: i, size: marker[1].length, first: marker[2].trim(), split: null, mid: null};
      else if (block && block.mid === null && block.split === null && line.startsWith('|'.repeat(block.size) + ' ')) block.split = i;
      else if (block && block.mid === null && line === '='.repeat(block.size)) block.mid = i;
      else if (block && block.mid !== null && marker && marker[1] === '>'.repeat(block.size)) {
        blocks.push({...block, end: i, second: marker[2].trim()});
        block = null;
      }
    }
    return blocks;
  }

  function sideNames(block) {
    const mine = block.first.startsWith('your edit') ? 'mine' : block.first.startsWith('current file') ? 'current file' : 'first';
    const theirs = block.second.startsWith('saved version') ? 'saved' : block.second.startsWith('Syncthing') ? 'Syncthing copy' : 'second';
    return [mine, theirs];
  }

  function sideLines(s, block, side) {
    const lines = [];
    const [from, to] = side === 0 ? [block.start + 1, (block.split ?? block.mid) - 1] : [block.mid + 1, block.end - 1];
    for (let i = from; i <= to; i++) lines.push(s.cm.getLine(i));
    return lines;
  }

  // Both texts of one overlap, short enough to compare, with the part that differs marked.
  const AROUND = 90, SIDE_MAX = 700;
  function sidesHtml(s, block) {
    const texts = [0, 1].map(side => sideLines(s, block, side).join('\n')), [a, b] = texts;
    const max = Math.min(a.length, b.length);
    let start = 0, end = 0;
    while (start < max && a[start] === b[start]) start++;
    while (end < max - start && a[a.length - 1 - end] === b[b.length - 1 - end]) end++;
    return texts.map(text => {
      if (!text) return '<em>These lines are removed</em>';
      const middle = text.slice(start, text.length - end), before = text.slice(Math.max(0, start - AROUND), start), after = text.slice(text.length - end, text.length - end + AROUND);
      // Spaces are all that differs: they need to be seen.
      const shown = middle.length > SIDE_MAX ? `${middle.slice(0, SIDE_MAX)}…` : middle.trim() ? middle : middle.replace(/ /g, '·').replace(/\n/g, '↵\n');
      return `${start > AROUND ? '…' : ''}${esc(before)}${shown ? `<mark>${esc(shown)}</mark>` : ''}${esc(after)}${end > AROUND ? '…' : ''}`;
    });
  }

  function keepSide(s, block, side) {
    const cm = s.cm;
    const lines = sideLines(s, block, side);
    const last = block.end === cm.lastLine();
    const text = lines.map(line => line + '\n').join('');
    cm.replaceRange(last ? text.replace(/\n$/, '') : text, {line: block.start, ch: 0}, last ? {line: block.end, ch: cm.getLine(block.end).length} : {line: block.end + 1, ch: 0}, '+resolve');
  }

  function keepAll(s, side) {
    const blocks = conflictBlocks(s.cm);
    s.cm.operation(() => { for (const block of blocks.reverse()) keepSide(s, block, side); });
  }
  const SIDES = {mine: 'Typed here', saved: 'In the file now', 'current file': 'In the report', 'Syncthing copy': 'In the Syncthing copy'};
  const KEPT = {mine: 'your text', saved: 'the saved text', 'current file': 'the text of the report', 'Syncthing copy': 'the text of the Syncthing copy'};
  function say(s, text) { if (ctx?.ui?.toast) ctx.ui.toast(text, 'success', {timeout: 4000}); else flash(s, text); }

  function highlight(s, blocks) {
    const cm = s.cm;
    for (const [handle, cls] of s.marks) cm.removeLineClass(handle, 'background', cls);
    s.marks = [];
    for (const block of blocks) {
      for (let i = block.start; i <= block.end; i++) {
        const cls = i === block.start || i === block.end || i === block.mid || i === block.split ? 'live-conflict-marker'
          : i < (block.split ?? block.mid) ? 'live-conflict-mine' : i > block.mid ? 'live-conflict-saved' : 'live-conflict-base';
        s.marks.push([cm.addLineClass(i, 'background', cls), cls]);
      }
    }
  }

  function enterConflict(s) {
    clearTimeout(s.timer);
    s.conflict = true;
    s.dirty = true;
    refreshConflict(s);
  }

  function refreshConflict(s) {
    const blocks = conflictBlocks(s.cm);
    highlight(s, blocks);
    s.blocks = blocks;
    if (!hasMarkers(s.cm.getValue())) {
      s.conflict = false;
      s.blocks = [];
      flash(s, 'Conflict resolved. Saving.');
      schedule(s, 0);
    }
    paint(s);
  }

  // -- saving ----------------------------------------------------------------
  function schedule(s, delay) {
    clearTimeout(s.timer);
    s.timer = setTimeout(() => { s.timer = null; flush(s); }, delay);
  }

  function onLocalEdit(s) {
    s.dirty = true;
    s.lastStatus = null;
    writeBackup(s);
    if (s.conflict) refreshConflict(s);
    else { schedule(s, SAVE_DELAY); paint(s); }
  }

  async function flush(s) {
    clearTimeout(s.timer); s.timer = null;
    if (s.closed || s.inflight !== null || !s.dirty || !s.editable || s.conflict || s.missing || s.blocked) return;
    const text = s.cm.getValue(), base = s.base, copy = s.resolvingCopy;
    s.inflight = text;
    paint(s);
    let result;
    try {
      // after: the closed tab this text comes from. Its last save may have worked without it hearing so.
      const body = {base, content: text, client: CLIENT, author: AUTHOR, ...(s.after && !copy ? {after: s.after} : {})};
      result = copy ? await call('sync-conflict', s.sel, {name: copy}, {...body, action: 'apply'}) : await call('save', s.sel, {}, body);
    } catch (error) {
      s.inflight = null;
      saveFailed(s, error, copy);
      return;
    }
    s.inflight = null;
    s.offline = false;
    s.retryDelay = 0;
    const unchanged = s.cm.getValue() === text;
    if (result.status === 'conflict') {
      if (unchanged) {
        applyText(s, result.content);
        s.base = result.revision;
        s.epoch++;
        enterConflict(s);
        writeBackup(s);
      } else {
        // The person kept typing: keep the original base so the server marks
        // the overlap again against the newest text, then show that.
        schedule(s, SAVE_DELAY);
      }
    } else {
      if (copy) s.resolvingCopy = null;
      s.after = null;
      s.epoch++;
      if (unchanged) {
        applyText(s, result.content);
        s.base = result.revision;
        s.dirty = false;
        s.lastStatus = result.status;
        clearBackup(s);
        if (result.status === 'merged') flash(s, 'Merged with changes saved elsewhere.');
        if (s.recovering || (s.recovered && !s.recoveredAs)) { s.recovering = false; s.recovered = true; s.recoveredAs = result.revision; }
      } else {
        // The server stored what was sent; newer typing is saved on top of it.
        s.base = result.sent_revision;
        writeBackup(s);
        schedule(s, SAVE_DELAY);
      }
    }
    paint(s);
    if (!s.dirty && s.pendingRemote) { s.pendingRemote = false; refresh(s); }
    if (s.parked && !s.dirty && s.inflight === null) destroy(s);
  }

  function saveFailed(s, error, copy) {
    if (error.status === 422) { enterConflict(s); return; }
    if (error.status === 403 && error.code === 'not_editable') {
      s.editable = false; s.reason = error.reason;
      s.error = 'This report became read-only. Your text is kept in this browser.';
      applyEditable(s);
    } else if (error.status === 404 && copy) {
      // The conflict copy vanished (resolved elsewhere): save as a normal edit.
      s.resolvingCopy = null; writeBackup(s); schedule(s, 0);
    } else if (error.status === 404) {
      s.missing = true; watchMissing(s);
    } else if (error.offline) {
      s.offline = true;
      s.retryDelay = backoff(s.retryDelay);
      schedule(s, s.retryDelay);
    } else {
      s.blocked = true;
      s.error = error.code === 'root_changed' ? 'The data root changed. Restart the Board. Your text is kept in this browser.'
        : error.code === 'untrusted_origin' ? 'The Board refused this save from this address. Your text is kept in this browser.'
          : `The Board refused this save (${error.status}). Your text is kept in this browser.`;
    }
    paint(s);
  }

  function watchMissing(s) {
    clearTimeout(s.missingTimer);
    s.missingDelay = backoff(s.missingDelay || 0);
    s.missingTimer = setTimeout(() => refresh(s), s.missingDelay);
  }

  // Resolve once nothing is waiting to be saved (or saving cannot proceed).
  async function settle(s, timeout = 15000) {
    const deadline = Date.now() + timeout;
    while (Date.now() < deadline && !s.closed) {
      if (s.inflight === null && (!s.dirty || s.conflict || s.blocked || s.missing || s.offline || !s.editable)) break;
      if (s.inflight === null && s.dirty && !s.offline) flush(s);
      await sleep(50);
    }
    return s.inflight === null && !s.dirty;
  }

  // -- reading -------------------------------------------------------------
  async function refresh(s, author) {
    if (s.closed) return;
    if (s.refreshing) { s.refreshAgain = author || s.refreshAgain || true; return; }
    s.refreshing = true;
    s.rereading = new AbortController();
    const epoch = s.epoch;
    try {
      const data = await call('report', s.sel, {}, null, s.rereading.signal);
      if (s.closed) return;
      if (s.missing) { s.missing = false; s.missingDelay = 0; clearTimeout(s.missingTimer); if (s.dirty) schedule(s, 0); }
      const wasReadOnly = !s.editable;
      s.editable = !!data.editable; s.reason = data.reason || null;
      applyEditable(s);
      if (wasReadOnly && s.editable && s.dirty) { s.error = null; schedule(s, 0); }
      s.copies = Array.isArray(data.sync_conflicts) ? data.sync_conflicts : [];
      if (epoch !== s.epoch) { s.refreshAgain = s.refreshAgain || true; return; }
      if (s.dirty || s.inflight !== null || s.conflict) { s.pendingRemote = true; return; }
      if (data.revision !== s.base) {
        applyText(s, data.content);
        s.base = data.revision;
        s.lastStatus = null;
        if (typeof author === 'string') flash(s, author === OUTSIDE ? 'Updated outside the Board' : author === CATCHUP ? 'Updated with changes saved elsewhere' : `Updated by ${author}`);
      }
    } catch (error) {
      if (error.status === 404) { s.missing = true; watchMissing(s); }
    } finally {
      s.refreshing = false;
      paint(s);
      if (s.refreshAgain && !s.closed) { const again = s.refreshAgain; s.refreshAgain = false; refresh(s, typeof again === 'string' ? again : undefined); }
    }
  }

  function connect(s) {
    if (s.es || s.closed) return;
    const query = new URLSearchParams(s.sel);
    const es = new EventSource(`/api/live/events?${query}`);
    s.es = es;
    s.seen = Date.now(); // the heartbeat interval from the last hello stays known
    // Anything from the server shows the stream is alive (see the watchdog).
    const alive = () => { if (s.es === es) s.seen = Date.now(); };
    es.addEventListener('open', () => {
      alive();
      s.streamDelay = 0;
      // The first open checks what changed while the editor was opening; a
      // reopen catches up with what was missed while the stream was down.
      if (s.streamDown) { s.streamDown = false; refresh(s, s.opened ? CATCHUP : undefined); }
      s.opened = true;
    });
    es.addEventListener('hello', event => { alive(); const heartbeat = Number(parse(event.data)?.heartbeat); s.heartbeat = heartbeat > 0 ? heartbeat : 0; });
    es.addEventListener('ping', alive);
    es.addEventListener('changed', event => {
      alive();
      const data = parse(event.data);
      if (!data || data.client === CLIENT) return;
      if (s.missing) { refresh(s); return; }
      if (data.revision === s.base) return;
      if (s.dirty || s.inflight !== null || s.conflict) { s.pendingRemote = true; if (!s.conflict) flash(s, 'New changes saved elsewhere. They will be merged when this saves.'); return; }
      const author = data.author === OUTSIDE ? OUTSIDE : data.client ? `${data.author || 'Board editor'} in another tab` : (data.author || OUTSIDE);
      refresh(s, author);
    });
    es.addEventListener('sync_conflicts', event => {
      alive();
      const data = parse(event.data);
      s.copies = Array.isArray(data?.copies) ? data.copies : [];
      if (s.review && !s.copies.some(copy => copy.name === s.review.name)) s.review = null;
      paint(s);
    });
    es.addEventListener('missing', () => { alive(); s.missing = true; watchMissing(s); paint(s); });
    es.onerror = () => {
      es.close();
      if (s.es === es) s.es = null;
      s.streamDown = true;
      if (s.closed || s.parked) return;
      s.streamDelay = backoff(s.streamDelay || 0);
      clearTimeout(s.streamTimer);
      s.streamTimer = setTimeout(() => connect(s), s.streamDelay);
    };
  }

  // A stream that died without closing (sleep, a network change, a proxy
  // dropping it) never errors, so changes stopped arriving until a reload.
  // Three missed heartbeats now count as dead: the stream is reopened and the
  // report reread (which also shows what was missed).
  function reconnect(s) {
    if (s.closed || s.parked) return;
    if (s.es) { s.es.close(); s.es = null; }
    clearTimeout(s.streamTimer);
    s.streamDown = true;
    connect(s);
  }
  const silent = (s, slack) => !s.es || (s.heartbeat > 0 && Date.now() - s.seen > s.heartbeat * 1000 * slack + 1000);
  setInterval(() => { for (const s of sessions.values()) if (!s.closed && !s.parked && s.es && silent(s, 3)) reconnect(s); }, 1000);
  // Coming back to the tab (or the Board's Refresh) rereads the open report at
  // once instead of trusting the stream.
  let caughtUp = 0;
  function catchUp(force) {
    if (!force && Date.now() - caughtUp < 2000) return;
    caughtUp = Date.now();
    for (const s of sessions.values()) {
      if (s.closed || s.parked || !s.ready) continue;
      if (force || silent(s, 1)) reconnect(s);
      // A reread already on its way may be stuck on a connection that died with the stream (15 s until it
      // gives up): drop it, and the one asked for here starts at once.
      const stuck = s.refreshing ? s.rereading : null;
      refresh(s, CATCHUP);
      stuck?.abort();
    }
  }
  document.addEventListener('visibilitychange', () => { if (!document.hidden) catchUp(false); });
  window.addEventListener('focus', () => catchUp(false));
  window.addEventListener('pageshow', event => { if (event.persisted) catchUp(true); });
  window.addEventListener('board:refresh', () => catchUp(true));

  // -- session lifecycle ---------------------------------------------------
  function createSession(sel, host) {
    const el = document.createElement('div');
    el.className = 'live-editor';
    el.dataset.liveSession = '';
    const id = `live-source-${sessions.size}-${Date.now().toString(36)}`;
    el.dataset.view = 'edit';
    // The bar sticks under the top bar (live-editor.css); History opens as a
    // panel under it, so it shows wherever the report is scrolled to.
    const modes = Object.entries(VIEWS).map(([view, [icon, label, title]]) => `<button type="button" data-live-mode="${view}" aria-pressed="false" title="${esc(title)}"><i class="fa fa-${icon}" aria-hidden="true"></i><span>${label}</span></button>`).join('');
    el.innerHTML = `<div class="live-bar" data-sticky-bar><span class="live-pill" data-live-status role="status" aria-live="polite" data-state="opening">Opening</span><span class="segmented live-views" role="group" aria-label="Report view">${modes}</span><span class="hint live-note" data-live-note aria-live="polite"></span><span class="live-bar-actions"><button type="button" class="button subtle" data-live-history aria-expanded="false" aria-controls="${id}-history">History</button></span><section class="live-history" id="${id}-history" data-live-drawer hidden aria-label="Report history"></section></div><div data-live-banners></div><label class="hint" for="${id}">Report text</label><textarea id="${id}" data-live-source></textarea>`;
    const s = {
      sel, key: keyOf(sel), root: rootTag(), el, mde: null, cm: null, base: null, editable: false, reason: null,
      ready: false, dirty: false, inflight: null, conflict: false, blocks: [], marks: [], offline: false, missing: false,
      blocked: false, error: null, copies: [], review: null, resolvingCopy: null, after: null, lastStatus: null, recovered: false,
      recovering: false, pendingRemote: false, epoch: 0, retryDelay: 0, streamDelay: 0, timer: null, es: null,
      parked: false, closed: false, hadFocus: false, history: {open: false, events: [], more: false, view: null},
      orphans: [], storageError: false, paneTops: {side: 0, full: 0}, panePlaces: {side: null, full: null}, paneInput: 0, panePointer: false, observers: [], seen: 0, heartbeat: 0, opened: false,
    };
    s.backupKey = backupPrefix(s) + CLIENT;
    el.addEventListener('click', event => onClick(s, event));
    el.addEventListener('dblclick', event => onPreviewDblClick(s, event));
    el.addEventListener('scroll', event => onPaneScroll(s, event.target), true);
    for (const type of ['wheel', 'touchmove', 'keydown', 'pointerdown']) el.addEventListener(type, event => onPaneInput(s, event), {capture: true, passive: true});
    const release = () => { if (s.panePointer) { s.panePointer = false; s.paneInput = performance.now(); } };
    window.addEventListener('pointerup', release);
    window.addEventListener('pointercancel', release);
    s.cleanups = [() => { window.removeEventListener('pointerup', release); window.removeEventListener('pointercancel', release); }];
    el.querySelector('[data-live-drawer]').addEventListener('keydown', event => {
      if (event.key !== 'Escape') return;
      s.history.open = false; s.history.view = null; paint(s);
      s.el.querySelector('[data-live-history]').focus();
    });
    host.replaceChildren(el);
    open(s);
    return s;
  }

  async function open(s) {
    let data;
    try { data = await call('report', s.sel); }
    catch (error) {
      if (s.closed) return;
      const note = s.el.querySelector('[data-live-banners]');
      if (error.status === 404) { note.innerHTML = '<div class="message warning" role="alert">This report file is missing or unreadable.</div>'; s.missing = true; }
      else note.innerHTML = '<div class="message warning" role="alert">The editor could not open this report. Retrying.</div>';
      s.retryDelay = backoff(s.retryDelay);
      s.openTimer = setTimeout(() => open(s), s.retryDelay);
      return;
    }
    if (s.closed) return;
    s.retryDelay = 0; s.missing = false;
    s.base = data.revision; s.editable = !!data.editable; s.reason = data.reason || null;
    s.copies = Array.isArray(data.sync_conflicts) ? data.sync_conflicts : [];
    const source = s.el.querySelector('[data-live-source]');
    source.value = data.content;
    s.mde = new EasyMDE({
      element: source, autoDownloadFontAwesome: false, autosave: {enabled: false}, forceSync: false, spellChecker: false, status: false,
      previewRender: text => (ctx?.markdown ? ctx.markdown(text) : esc(text)),
      // Side by side stays inside the page (Split); scrolling is synced by line here.
      sideBySideFullscreen: false, syncSideBySidePreviewScroll: false,
      toolbar: ['bold', 'italic', 'heading', '|', 'quote', 'unordered-list', 'ordered-list', 'code', '|', 'preview', FULL_SIDE_BY_SIDE],
    });
    const cm = s.cm = s.mde.codemirror;
    // Set before the first toggle, so EasyMDE keeps this one and does not
    // re-render the side pane on every 'update'; refreshPreview renders it.
    cm.sideBySideRenderingFunction = () => {};
    const fieldId = source.id;
    source.removeAttribute('id');
    cm.getInputField().id = fieldId;
    cm.clearHistory();
    const saveNow = () => { flush(s); };
    cm.setOption('extraKeys', {...(cm.getOption('extraKeys') || {}), 'Ctrl-S': saveNow, 'Cmd-S': saveNow});
    cm.on('change', () => { if (!s.applying) onLocalEdit(s); });
    cm.on('changes', () => refreshPreview(s));
    cm.on('scroll', () => onEditorScroll(s));
    cm.on('focus', () => { s.hadFocus = true; });
    // An app re-render removes the focused editor and fires blur first; it
    // reattaches us synchronously, so only a blur that outlives the current
    // task means the person moved focus away.
    cm.on('blur', () => { s.blurPending = true; queueMicrotask(() => { if (s.blurPending) { s.blurPending = false; s.hadFocus = false; } }); });
    s.ready = true;
    applyEditable(s);
    paint(s);
    const viewChanges = new MutationObserver(() => syncView(s));
    viewChanges.observe(cm.getWrapperElement(), {attributes: true, attributeFilter: ['class']});
    if (s.mde.toolbarElements?.preview) viewChanges.observe(s.mde.toolbarElements.preview, {attributes: true, attributeFilter: ['class']});
    const sizes = new ResizeObserver(() => {
      measure(s);
      const height = cm.getWrapperElement().offsetHeight;
      if (height !== s.cmHeight) { const fixed = s.cmHeight !== undefined && s.el.dataset.view !== 'edit'; s.cmHeight = height; if (fixed) cm.refresh(); }
    });
    for (const target of [s.el.querySelector('.live-bar'), s.el.querySelector('.editor-toolbar'), cm.getWrapperElement()]) if (target) sizes.observe(target);
    s.observers.push(viewChanges, sizes);
    setView(s, storedView(), {keep: false});
    s.streamDown = true; // refresh once subscribed: catches changes made while opening
    connect(s);
    await recover(s);
  }

  // Send text left in this browser by a closed or crashed tab with the base it
  // was written against, so the server merges it with what changed since.
  async function recover(s) {
    for (const {key, backup} of await orphanBackups(s)) {
      if (s.closed) return;
      let still = null;
      try { still = localStorage.getItem(key); } catch {}
      if (still === null) continue; // another tab recovered it meanwhile
      if (backup.text === s.cm.getValue() && !s.dirty) { try { localStorage.removeItem(key); } catch {} continue; }
      if (!s.editable) { s.orphans.push({key, text: backup.text}); continue; }
      if (s.dirty || s.inflight !== null) { await settle(s); if (s.dirty) return; }
      try { if (localStorage.getItem(key) !== still) continue; } catch { continue; }
      s.beforeRecovery ||= s.base;
      applyText(s, backup.text);
      s.base = backup.base;
      s.dirty = true;
      s.resolvingCopy = backup.copy || null;
      s.after = backup.after || backup.client || null;
      writeBackup(s);
      try { localStorage.removeItem(key); } catch {}
      if (hasMarkers(backup.text)) { s.recovered = true; enterConflict(s); return; }
      s.recovering = true;
      paint(s);
      await settle(s);
      if (s.dirty) return;
    }
    paint(s);
  }

  function applyEditable(s) {
    if (!s.cm) return;
    s.cm.setOption('readOnly', !s.editable);
    s.el.classList.toggle('live-readonly', !s.editable);
  }

  function park(s) {
    s.parked = true;
    s.hadFocus = false;
    // Parked sessions do not need live updates: their next save merges, and
    // unpark reconnects and refreshes. This also frees browser connections.
    clearTimeout(s.streamTimer);
    if (s.es) { s.es.close(); s.es = null; }
    if (s.dirty && !s.conflict) flush(s);
    if (!s.dirty && s.inflight === null) destroy(s);
  }

  function unpark(s) {
    s.parked = false;
    if (!s.es) { s.streamDown = true; connect(s); }
    setView(s, storedView(), {keep: false});
  }

  function destroy(s) {
    s.closed = true;
    for (const timer of [s.timer, s.streamTimer, s.missingTimer, s.openTimer, s.flashTimer]) clearTimeout(timer);
    s.es?.close();
    for (const observer of s.observers) observer.disconnect();
    for (const cleanup of s.cleanups || []) cleanup();
    cancelAnimationFrame(s.syncFrame);
    try { s.mde?.toTextArea(); } catch {}
    s.el.remove();
    if (sessions.get(s.key) === s) sessions.delete(s.key);
  }

  // -- view ------------------------------------------------------------------
  function status(s) {
    if (!s.ready) return ['opening', 'Opening'];
    if (!s.editable) return ['readonly', 'Read-only'];
    if (s.conflict) return ['conflict', 'Conflict'];
    if (s.offline || s.missing || s.blocked) return ['offline', s.offline ? 'Offline' : 'Not saved'];
    if (s.inflight !== null) return ['saving', 'Saving'];
    if (s.dirty) return ['unsaved', 'Unsaved'];
    if (s.lastStatus === 'merged') return ['merged', 'Merged'];
    return ['saved', 'Saved'];
  }

  function flash(s, text) {
    const note = s.el.querySelector('[data-live-note]');
    if (!note) return;
    note.textContent = text;
    clearTimeout(s.flashTimer);
    s.flashTimer = setTimeout(() => { note.textContent = ''; }, 6000);
  }

  function relativeTime(seconds) {
    const diff = seconds - Date.now() / 1000, abs = Math.abs(diff);
    const format = new Intl.RelativeTimeFormat('en', {numeric: 'auto'});
    if (abs < 45) return 'just now';
    if (abs < 3600) return format.format(Math.round(diff / 60), 'minute');
    if (abs < 86400) return format.format(Math.round(diff / 3600), 'hour');
    return format.format(Math.round(diff / 86400), 'day');
  }

  function historyLabel(event) {
    const author = event.author || 'Board editor';
    switch (event.kind) {
      case 'observed': return 'Opened from disk';
      case 'external': return OUTSIDE;
      case 'board': return `Edited by ${author}${event.client === CLIENT ? ' (this tab)' : ''}`;
      case 'merged': return author === 'Board editor' ? 'Merged changes' : author;
      case 'restore': return `Restored by ${author}`;
      case 'conflict_draft': return 'Conflicting edit kept for review';
      case 'sync_conflict': return 'Syncthing copy archived';
      default: return String(event.kind || 'Change');
    }
  }

  function paint(s) {
    if (s.closed) return;
    const [state, label] = status(s);
    const pill = s.el.querySelector('[data-live-status]');
    if (pill.textContent !== label) pill.textContent = label;
    pill.dataset.state = state;
    // Keep the report status dock (report-finding.js) in step with the bar.
    if (s.el.isConnected) {
      const dockPill = document.querySelector('#report-status-dock [data-dock-save]');
      if (dockPill) {
        if (dockPill.textContent !== label) dockPill.textContent = label;
        dockPill.dataset.state = state;
      }
    }
    const banners = [];
    if (s.recovered && !s.conflict) banners.push(`<div class="message" role="status">Text you typed on an earlier visit had not been saved. It is back in the report now. ${s.beforeRecovery && s.recoveredAs ? '<button type="button" class="button sm" data-live-undo-recovery>Take it out again</button> ' : ''}<button type="button" class="button sm subtle" data-live-dismiss="recovered">Keep it</button></div>`);
    if (!s.editable && s.ready) banners.push(`<div class="message" role="status">${s.reason === 'generated_navigation' ? 'Generated navigation is read-only.' : 'This report is read-only.'}</div>`);
    for (const orphan of s.orphans) banners.push(`<div class="message warning" role="alert">Unsaved text from an earlier visit is kept in this browser, but this report is read-only. Copy it before discarding.<textarea readonly rows="4" aria-label="Unsaved text">${esc(orphan.text)}</textarea><button type="button" class="button" data-live-drop-orphan="${esc(orphan.key)}">Discard kept text</button></div>`);
    if (s.offline) banners.push('<div class="message warning" role="status">Offline, kept in this browser, retrying.</div>');
    if (s.missing) banners.push('<div class="message warning" role="alert">This report file is missing or was moved. Your text is kept in this browser.</div>');
    if (s.error) banners.push(`<div class="message warning" role="alert">${esc(s.error)}${s.blocked ? ' <button type="button" class="button" data-live-retry>Retry</button>' : ''}</div>`);
    if (s.storageError) banners.push('<div class="message warning" role="alert">Browser storage is unavailable. Keep this tab open until the status shows Saved.</div>');
    if (s.conflict) {
      const items = s.blocks.map((block, index) => {
        const names = sideNames(block), texts = sidesHtml(s, block);
        const side = i => `<div class="live-side"><pre class="live-side-text" tabindex="0" aria-label="${esc(SIDES[names[i]] || names[i])}">${texts[i]}</pre><button type="button" class="button sm" data-live-keep="${index}" data-side="${i}">Keep ${esc(names[i])}</button><span class="hint">${esc(SIDES[names[i]] || '')}</span></div>`;
        return `<li>${side(0)}${side(1)}<button type="button" class="button sm subtle" data-live-goto="${index}">Show in the report</button></li>`;
      }).join('');
      const [mine, theirs] = s.blocks[0] ? sideNames(s.blocks[0]) : ['mine', 'saved'];
      banners.push(`<div class="message warning live-conflict" role="alert"><strong>${s.blocks.length === 1 ? 'One place' : `${s.blocks.length || 'Some'} places`} in this report changed twice: here, and in the file.</strong> Pick the text to keep. Saving waits until then; both versions stay in History.${items ? `<ol class="live-conflict-list">${items}</ol>` : '<p>Remove the remaining marker lines to continue.</p>'}${s.blocks.length > 1 ? `<button type="button" class="button" data-live-keep-all="0">Keep all ${esc(mine)}</button> <button type="button" class="button" data-live-keep-all="1">Keep all ${esc(theirs)}</button>` : ''}</div>`);
    }
    for (const copy of s.copies) {
      const reviewing = s.review?.name === copy.name;
      let body = '';
      if (reviewing && s.review.data) {
        const data = s.review.data;
        body = `<div class="live-review"><p class="hint">${data.conflicted ? 'Both versions changed the same lines. Load the merge into the editor to choose.' : 'Merged preview of the report and the copy.'}</p><div class="live-preview">${ctx?.markdown ? ctx.markdown(data.merged) : esc(data.merged)}</div>${data.conflicted ? '' : '<button type="button" class="button" data-live-copy-apply>Apply</button> '}<button type="button" class="button" data-live-copy-load>Load into editor to resolve</button> <button type="button" class="button subtle" data-live-copy-close>Close</button></div>`;
      } else if (reviewing) body = '<p class="hint">Loading the copy.</p>';
      banners.push(`<div class="message warning live-copy" role="status" data-live-copy="${esc(copy.name)}">Syncthing kept a conflicting copy from device ${esc(copy.device || 'unknown')}. <button type="button" class="button" data-live-copy-review>Review</button> <button type="button" class="button subtle" data-live-copy-discard>Discard</button> <span class="hint">Discarded copies are kept in history.</span>${body}</div>`);
    }
    const html = banners.join('');
    const box = s.el.querySelector('[data-live-banners]');
    if (box.dataset.html !== html) { box.innerHTML = html; box.dataset.html = html; }
    paintHistory(s);
  }

  function paintHistory(s) {
    const drawer = s.el.querySelector('[data-live-drawer]');
    const toggle = s.el.querySelector('[data-live-history]');
    toggle.setAttribute('aria-expanded', String(s.history.open));
    drawer.hidden = !s.history.open;
    if (!s.history.open) return;
    const view = s.history.view;
    const items = s.history.events.map(event => `<li><button type="button" class="live-history-entry${view?.revision === event.revision && view?.id === event.id ? ' active' : ''}" data-live-view="${esc(event.id)}">${esc(historyLabel(event))}</button> <span class="hint" title="${esc(new Date(event.created * 1000).toLocaleString())}">${esc(relativeTime(event.created))}</span></li>`).join('');
    const viewing = view ? `<div class="live-history-view"><h3>${esc(view.label)}</h3>${view.content == null ? '<p class="hint">Loading.</p>' : `<div class="live-preview">${ctx?.markdown ? ctx.markdown(view.content) : esc(view.content)}</div>${s.editable ? '<button type="button" class="button" data-live-restore>Restore this version</button> ' : ''}`}<button type="button" class="button subtle" data-live-view-close>Close</button></div>` : '';
    const html = `<div class="live-history-head"><h3>History</h3><button type="button" class="button subtle" data-live-history-close>Close</button></div>${s.history.error ? `<p class="hint">${esc(s.history.error)}</p>` : ''}<ol class="live-history-list">${items || '<li class="hint">No history yet.</li>'}</ol>${s.history.more ? '<button type="button" class="button" data-live-history-more>Load older</button>' : ''}${viewing}`;
    if (drawer.dataset.html !== html) { drawer.innerHTML = html; drawer.dataset.html = html; }
  }

  async function loadHistory(s, older) {
    const before = older ? s.history.events.at(-1)?.id : undefined;
    try {
      const data = await call('history', s.sel, before ? {before: String(before)} : {});
      const events = Array.isArray(data.events) ? data.events : [];
      s.history.events = older ? [...s.history.events, ...events] : events;
      s.history.more = events.length >= 50;
      s.history.error = null;
    } catch { s.history.error = 'History is unavailable right now.'; }
    paint(s);
  }

  // Shared handling for restore and conflict-copy apply results.
  function applyResult(s, result, textBefore) {
    if (result.status === 'conflict') { flash(s, 'The report changed meanwhile. Review again.'); return false; }
    s.epoch++;
    if (s.cm.getValue() === textBefore && !s.dirty) {
      applyText(s, result.content);
      s.base = result.revision;
      s.lastStatus = result.status;
    } else s.pendingRemote = true; // typed meanwhile; the next save merges with the base it started from
    return true;
  }

  async function onClick(s, event) {
    const button = event.target.closest('button');
    if (!button || !s.el.contains(button)) return;
    const data = button.dataset;
    if (data.liveMode) { chooseView(s, data.liveMode); return; }
    if ('liveHistory' in data) { s.history.open = !s.history.open; if (s.history.open) loadHistory(s); paint(s); return; }
    if ('liveHistoryClose' in data) { s.history.open = false; s.history.view = null; paint(s); return; }
    if ('liveHistoryMore' in data) { loadHistory(s, true); return; }
    if ('liveView' in data) {
      const entry = s.history.events.find(item => String(item.id) === data.liveView);
      if (!entry) return;
      s.history.view = {id: entry.id, revision: entry.revision, label: historyLabel(entry), content: null};
      paint(s);
      try { const result = await call('revision', s.sel, {revision: entry.revision}); if (s.history.view?.id === entry.id) s.history.view.content = String(result.content ?? ''); }
      catch { if (s.history.view?.id === entry.id) s.history.view = null; s.history.error = 'That version is unavailable.'; }
      paint(s); return;
    }
    if ('liveViewClose' in data) { s.history.view = null; paint(s); return; }
    if ('liveRestore' in data) {
      const view = s.history.view;
      if (!view || !s.editable) return;
      if (!(await settle(s))) { flash(s, 'Finish the pending save or conflict before restoring.'); return; }
      const before = s.cm.getValue();
      try {
        const result = await call('restore', s.sel, {}, {base: s.base, revision: view.revision, client: CLIENT, author: AUTHOR});
        if (applyResult(s, result, before)) { flash(s, 'Version restored.'); s.history.view = null; loadHistory(s); }
      } catch (error) { flash(s, error.offline ? 'Offline. Restore again when connected.' : 'Restore failed.'); }
      paint(s); return;
    }
    if (data.liveKeep !== undefined || data.liveKeepAll !== undefined) {
      const all = data.liveKeepAll !== undefined, side = Number(all ? data.liveKeepAll : data.side), block = s.blocks[all ? 0 : Number(data.liveKeep)];
      if (!block) return;
      const name = KEPT[sideNames(block)[side]] || 'that text';
      if (all) keepAll(s, side); else keepSide(s, block, side);
      const left = s.blocks.length;
      say(s, left ? `Kept ${name}. ${left} more to choose.` : `Kept ${name}. Saving.`);
      return;
    }
    if (data.liveGoto !== undefined) {
      const block = s.blocks[Number(data.liveGoto)];
      // The Preview covers the text the marks are in.
      if (block && currentView(s) === 'preview') setView(s, 'edit', {keep: false});
      if (block) { s.cm.focus(); s.cm.setCursor({line: block.start, ch: 0}); s.cm.scrollIntoView({line: block.start, ch: 0}, 80); }
      return;
    }
    if (data.liveDismiss === 'recovered') { s.recovered = false; paint(s); return; }
    if ('liveUndoRecovery' in data) {
      if (!(await settle(s))) { flash(s, 'Finish the pending save first.'); return; }
      const before = s.cm.getValue();
      button.disabled = true;
      try {
        const result = await call('restore', s.sel, {}, {base: s.recoveredAs, revision: s.beforeRecovery, client: CLIENT, author: AUTHOR});
        if (applyResult(s, result, before)) { s.recovered = false; say(s, 'Taken out again. It stays in History.'); }
      } catch (error) { button.disabled = false; flash(s, error.offline ? 'Offline. Try again when connected.' : 'Could not take it out. Use History.'); }
      paint(s); return;
    }
    if ('liveRetry' in data) { s.blocked = false; s.error = null; schedule(s, 0); paint(s); return; }
    if (data.liveDropOrphan) { try { localStorage.removeItem(data.liveDropOrphan); } catch {} s.orphans = s.orphans.filter(o => o.key !== data.liveDropOrphan); paint(s); return; }
    const name = button.closest('[data-live-copy]')?.dataset.liveCopy;
    if (!name) return;
    if ('liveCopyReview' in data) {
      s.review = {name, data: null}; paint(s);
      try { const result = await call('sync-conflict', s.sel, {name}); if (s.review?.name === name) s.review.data = result; }
      catch { if (s.review?.name === name) s.review = null; flash(s, 'That copy is no longer available.'); }
      paint(s); return;
    }
    if ('liveCopyClose' in data) { s.review = null; paint(s); return; }
    if ('liveCopyDiscard' in data) {
      if (!(await settle(s))) { flash(s, 'Finish the pending save before discarding.'); return; }
      try { await call('sync-conflict', s.sel, {name}, {action: 'discard', base: s.base, client: CLIENT, author: AUTHOR}); s.review = null; s.copies = s.copies.filter(c => c.name !== name); flash(s, 'Copy discarded and kept in history.'); }
      catch (error) { flash(s, error.offline ? 'Offline. Try again when connected.' : 'Could not discard the copy.'); }
      paint(s); return;
    }
    const review = s.review?.name === name ? s.review.data : null;
    if (!review) return;
    if ('liveCopyApply' in data && !review.conflicted) {
      if (!(await settle(s))) { flash(s, 'Finish the pending save before applying.'); return; }
      const before = s.cm.getValue();
      try {
        const result = await call('sync-conflict', s.sel, {name}, {action: 'apply', base: review.revision, content: review.merged, client: CLIENT, author: AUTHOR});
        if (applyResult(s, result, before)) { s.review = null; s.copies = s.copies.filter(c => c.name !== name); flash(s, 'Copy applied.'); }
        else { s.review = {name, data: null}; s.review.data = await call('sync-conflict', s.sel, {name}).catch(() => null); if (!s.review.data) s.review = null; }
      } catch (error) { flash(s, error.offline ? 'Offline. Try again when connected.' : 'Could not apply the copy.'); }
      paint(s); return;
    }
    if ('liveCopyLoad' in data) {
      if (!(await settle(s))) { flash(s, 'Finish the pending save before loading the copy.'); return; }
      applyText(s, review.merged);
      s.base = review.revision;
      s.epoch++;
      s.resolvingCopy = name;
      s.review = null;
      s.dirty = true;
      writeBackup(s);
      if (hasMarkers(review.merged)) enterConflict(s); else schedule(s, 0);
      paint(s);
    }
  }

  window.addEventListener('beforeunload', event => {
    for (const s of sessions.values()) if (!s.closed && (s.dirty || s.inflight !== null)) { event.preventDefault(); event.returnValue = ''; return; }
  });
  setInterval(() => { for (const s of sessions.values()) if (!s.closed && s.dirty && s.cm) writeBackup(s); }, 10000);
  window.addEventListener('online', () => { for (const s of sessions.values()) if (s.offline) schedule(s, 0); catchUp(true); });

  window.registerBoardModule?.({
    name: 'live-editor',
    afterRender(context) {
      ctx = context;
      if (!context.state?.data?.capabilities?.live_edit) return;
      const host = document.getElementById('live-report-host');
      const sel = host ? selectorOf(host.dataset) : null;
      const key = sel ? keyOf(sel) : null;
      for (const s of [...sessions.values()]) if (s.key !== key && !s.parked) park(s);
      if (!host || !sel.path || typeof EasyMDE === 'undefined') return;
      let s = sessions.get(key);
      if (!s || s.closed) { s = createSession(sel, host); sessions.set(key, s); return; }
      if (s.parked) unpark(s);
      // The app keeps an unchanged host node across renders (it is detached
      // and reinserted), so the session may already be in place. Either way a
      // render that removed the focused editor must give focus back.
      const refocus = s.hadFocus && s.blurPending && (!document.activeElement || document.activeElement === document.body);
      const moved = s.el.parentNode !== host;
      if (moved) host.replaceChildren(s.el);
      if (moved || refocus) {
        s.blurPending = false;
        if (s.cm) { s.cm.refresh(); if (refocus) s.cm.focus(); }
      }
      restoreScroll(s);
    },
  });
  // Exposed for synthetic browser tests and diagnostics only.
  window.BoardLiveEditor = {client: CLIENT, sessions, flush: () => Promise.all([...sessions.values()].map(s => flush(s)))};
})();
