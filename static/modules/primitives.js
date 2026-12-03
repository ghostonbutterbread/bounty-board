/* Gadgets view (#/gadgets?<query>, sidebar "Gadgets"; internal view name and module
 * file stay "primitives"): every gadget-tagged
 * MapStore entry across all programs and lanes, from GET /api/primitives (primitives.py,
 * see BACKEND_API.md). Each row shows program and lane, title, surface and residual class,
 * what it grants, what it still needs (requires), chain status and watch, the promotion
 * record (tried, untried, blocked) when present, the ledger source FID and the age.
 * Opening a row loads its body through the existing GET /api/map-observation, shown as
 * inert text exactly like the lane's Gadgets tab. User-facing text says "gadget".
 * Entries tagged close-to-bug (one testable link from a submittable finding, set by
 * agents with map_store.py tag) carry a "Close to a bug" badge and have their own chip.
 *
 * Query keys (unknown values fall back to defaults): program, surface, class (residual
 * class), chain (ready|deferred|watch|other|none), q (text), sort (newest|oldest|chain|
 * program|close), close=1 (close-to-bug only), hidden=show (include archived and superseded entries, hidden by default like
 * archived findings). Read-only: nothing here writes. Server strings are escaped with
 * ctx.esc before innerHTML; bodies go in through textContent only. */
(function (root) {
  'use strict';
  const CHAIN_LABELS = {ready: 'Ready', deferred: 'Deferred', watch: 'Watch', other: 'Other', none: 'Not recorded'};
  const CHAIN_ORDER = ['ready', 'deferred', 'watch', 'other', 'none'];
  const SORTS = {newest: 'Newest first', oldest: 'Oldest first', close: 'Close to a bug first', chain: 'Ready first', program: 'Program'};
  const CLOSE_TAG = 'close-to-bug';
  const FACETS = ['program', 'surface', 'class', 'chain'];
  const NONE = '-';   // query and option value for "not recorded" (an empty surface or class)
  const PAGE = 100;

  // ---- pure helpers (exported for Node tests) ------------------------------
  const text = value => value == null ? '' : typeof value === 'string' ? value.trim() : JSON.stringify(value);
  function parseQuery(query) {
    const q = new URLSearchParams(String(query || ''));
    const chain = q.get('chain') || '', sort = q.get('sort') || '';
    return {program: (q.get('program') || '').slice(0, 300), surface: (q.get('surface') || '').slice(0, 300),
      class: (q.get('class') || '').slice(0, 300), chain: Object.hasOwn(CHAIN_LABELS, chain) ? chain : '',
      q: (q.get('q') || '').slice(0, 200), sort: Object.hasOwn(SORTS, sort) ? sort : 'newest', hidden: q.get('hidden') === 'show', close: q.get('close') === '1'};
  }
  function buildQuery(s) {
    const q = new URLSearchParams();
    for (const key of [...FACETS, 'q']) if (s[key]) q.set(key, s[key]);
    if (s.sort && s.sort !== 'newest') q.set('sort', s.sort);
    if (s.close) q.set('close', '1');
    if (s.hidden) q.set('hidden', 'show');
    return q.toString();
  }
  // Archived (status archive/archived, as for findings) or superseded (status superseded, or
  // a superseded_by pointer) entries are hidden unless hidden=show.
  function hiddenReason(item) {
    const status = text(item?.status).toLowerCase();
    if (status === 'archive' || status === 'archived') return 'archived';
    if (status === 'superseded' || text(item?.superseded_by)) return 'superseded';
    return '';
  }
  // Close to a bug: the entry carries the close-to-bug marker tag.
  const isClose = item => Array.isArray(item?.tags) && item.tags.includes(CLOSE_TAG);
  // Days since a close-to-bug gadget got the tag (close_since from the API); stale at STALE_DAYS with no result.
  const STALE_DAYS = 14;
  const closeAge = (item, now = Date.now() / 1000) => { const t = isClose(item) ? seconds(item.close_since) : null; return t == null ? null : Math.max(0, Math.floor((now - t) / 86400)); };
  const isStale = (item, now) => (closeAge(item, now) ?? -1) >= STALE_DAYS;
  const facetValue = (item, key) => key === 'program' ? text(item?.program) : key === 'surface' ? text(item?.surface)
    : key === 'class' ? text(item?.capability?.residual_class) : key === 'chain' ? (Object.hasOwn(CHAIN_LABELS, item?.chain_key) ? item.chain_key : 'none') : '';
  function haystack(item) {
    const c = item?.capability || {}, p = item?.promotion || {};
    return [item?.title, item?.url, item?.surface, item?.path, item?.program, item?.lane, item?.status,
      ...(Array.isArray(item?.tags) ? item.tags : []), ...Object.values(c), ...Object.values(p).flat(),
      item?.source?.fid, item?.source?.ledger].map(text).join('\n').toLowerCase();
  }
  function matchesText(item, query) {
    const terms = String(query || '').toLowerCase().split(/\s+/).filter(Boolean);
    if (!terms.length) return true;
    const hay = haystack(item);
    return terms.every(term => hay.includes(term));
  }
  // Items passing every filter; `except` ignores one facet (for that facet's own counts).
  function filterItems(items, s, except = '') {
    return (items || []).filter(item => item && typeof item === 'object' && (s.hidden || !hiddenReason(item)) &&
      (except === 'close' || !s.close || isClose(item)) &&
      FACETS.every(key => key === except || !s[key] || facetValue(item, key) === (s[key] === NONE ? '' : s[key])) && matchesText(item, s.q));
  }
  function facetCounts(items, s, key) {
    const counts = new Map();
    for (const item of filterItems(items, s, key)) { const v = facetValue(item, key); counts.set(v, (counts.get(v) || 0) + 1); }
    return counts;
  }
  const seconds = stamp => { const t = typeof stamp === 'string' ? Date.parse(stamp) : NaN; return Number.isFinite(t) ? t / 1000 : null; };
  function sortItems(items, sort) {
    const time = item => seconds(item.timestamp) ?? -Infinity;
    const newest = (a, b) => time(b) - time(a);
    const list = [...items];
    if (sort === 'oldest') return list.sort((a, b) => time(a) - time(b));
    const tagged = item => seconds(item.close_since) ?? Infinity;
    if (sort === 'close') return list.sort((a, b) => isClose(b) - isClose(a) || (isClose(a) ? tagged(a) - tagged(b) : newest(a, b)));
    if (sort === 'chain') return list.sort((a, b) => CHAIN_ORDER.indexOf(facetValue(a, 'chain')) - CHAIN_ORDER.indexOf(facetValue(b, 'chain')) || newest(a, b));
    if (sort === 'program') return list.sort((a, b) => text(a.program).localeCompare(text(b.program)) || text(a.lane).localeCompare(text(b.lane)) || newest(a, b));
    return list.sort(newest);
  }
  // A ledger source "abercrombie/web" with FID D15 -> the loaded program and lane it names.
  function sourceTarget(source, programs, family) {
    const [name, lane] = String(source?.ledger || '').split('/');
    if (!name || !lane || !source?.fid) return null;
    const matches = (programs || []).filter(p => String(p.name) === name && (p.lanes || []).some(l => String(l.name) === lane));
    const program = matches.find(p => p.family === family) || matches[0];
    return program ? {program: String(program.id), lane, section: 'findings', finding: String(source.fid)} : null;
  }
  const helpers = {CHAIN_LABELS, SORTS, NONE, CLOSE_TAG, STALE_DAYS, isClose, closeAge, isStale, parseQuery, buildQuery, hiddenReason, facetValue, matchesText, filterItems, facetCounts, sortItems, seconds, sourceTarget};
  if (typeof module === 'object' && module.exports) { module.exports = helpers; return; }

  // ---- DOM -----------------------------------------------------------------
  let ctx = null, data = null, error = '', loading = false, snapshot = null, shown = PAGE;
  let current = [];   // the filtered, sorted rows last painted (row index -> item)
  const open = new Set(), bodies = new Map();
  const esc = value => ctx.esc(value);
  const icon = name => `<i class="fa fa-${name}" aria-hidden="true"></i>`;
  const state = () => parseQuery(ctx.state.primitivesQuery);
  const keyOf = item => JSON.stringify([item.program, item.lane, item.path ?? null, item.title ?? null]);

  async function fetchAll(retry = true) {
    if (loading) return;
    loading = true; error = '';
    try {
      const response = await fetch('/api/primitives', {cache: 'no-store'});
      if (response.status === 503 && retry) { loading = false; setTimeout(() => fetchAll(false), 1000); return; }
      if (!response.ok) throw new Error(`primitives request failed (${response.status})`);
      const result = await response.json();
      if (!result || !Array.isArray(result.items)) throw new Error('invalid response');
      data = result;
    } catch {
      error = 'Gadgets could not be loaded. Use Refresh to retry.';
    } finally { loading = false; }
    repaint();
  }
  function repaint() {
    const host = ctx?.app.querySelector('#primitives-host');
    if (host && ctx.state.view === 'primitives') paint(host);
  }
  function options(key, s, labels) {
    const counts = facetCounts(data.items, s, key), selected = s[key] === NONE ? '' : s[key];
    const values = [...counts.keys()].filter(v => v !== '' || key !== 'program');
    if (s[key] && !counts.has(selected)) values.push(selected);
    const sorted = key === 'chain' ? CHAIN_ORDER.filter(v => values.includes(v)) : values.sort((a, b) => (a === '') - (b === '') || a.localeCompare(b));
    return sorted.map(v => `<option value="${esc(v === '' ? NONE : v)}"${s[key] && v === selected ? ' selected' : ''}>${esc(labels(v))} (${counts.get(v) || 0})</option>`).join('');
  }
  function select(key, label, s, labels) {
    return `<label class="pv-facet">${esc(label)}<select data-pv-facet="${key}"><option value="">All</option>${options(key, s, labels)}</select></label>`;
  }
  const field = (name, label, value) => value ? `<div class="pv-field" data-pv-field="${name}"><dt>${esc(label)}</dt><dd>${esc(value)}</dd></div>` : '';
  const listField = (name, label, values) => Array.isArray(values) && values.length ? `<div class="pv-field" data-pv-field="${name}"><dt>${esc(label)}</dt><dd>${values.length === 1 ? esc(values[0]) : `<ul>${values.map(v => `<li>${esc(v)}</li>`).join('')}</ul>`}</dd></div>` : '';
  function row(item, index) {
    const c = item.capability || {}, p = item.promotion || {}, chain = facetValue(item, 'chain'), key = keyOf(item), isOpen = open.has(key);
    const hidden = hiddenReason(item), stamp = seconds(item.timestamp);
    const where = `<a class="badge outline pv-where" href="${esc(ctx.hrefFor({program: item.program, lane: item.lane, section: 'gadgets'}))}" title="Open ${esc(item.program)} / ${esc(item.lane)} in the program workspace">${esc(item.program_name || item.program)} / ${esc(item.lane)}</a>`;
    const target = sourceTarget(item.source, ctx.programs(), item.family);
    const source = item.source ? (target ? `<a class="pv-source" data-pv-source href="${esc(ctx.hrefFor(target))}" title="Open ledger finding ${esc(item.source.ledger)} ${esc(item.source.fid)}">${icon('bug')}<span>${esc(item.source.fid)}</span></a>`
      : `<span class="pv-source" data-pv-source title="Ledger ${esc(item.source.ledger)}">${icon('bug')}<span>${esc(item.source.ledger)} ${esc(item.source.fid)}</span></span>`) : '';
    const chainBadge = `<span class="badge pv-chain" data-pv-chain="${esc(chain)}"${chain === 'other' ? ` title="${esc(c.chain_status)}"` : ''}>${esc(chain === 'other' ? `Chain: ${c.chain_status}` : CHAIN_LABELS[chain])}</span>`;
    const status = text(item.status), close = isClose(item);
    const days = closeAge(item), stale = (days ?? -1) >= STALE_DAYS;
    const ago = days == null ? '' : days === 0 ? 'today' : `${days} day${days === 1 ? '' : 's'} ago`;
    const closeTitle = `${ago ? `Tagged ${ago}${stale ? ' with no result since: run the remaining test or clear the tag' : ''}. ` : ''}One testable link from a submittable finding: see Untried`;
    const closeBadge = close ? `<span class="badge pv-close-badge${stale ? ' pv-close-stale' : ''}" data-pv-close${days != null ? ` data-pv-close-days="${days}"` : ''}${stale ? ' data-pv-close-stale' : ''} title="${esc(closeTitle)}">${icon('bullseye')}Close to a bug${days == null ? '' : ` · ${days === 0 ? 'today' : `${days}d`}${stale ? ' · stale' : ''}`}</span>` : '';
    const fields = [field('grants', 'Grants', c.grants), field('requires', 'Still needs', c.requires), field('chain_watch', 'Chain watch', c.chain_watch),
      listField('tried', 'Tried', p.tried), listField('untried', 'Untried', p.untried), listField('blocked', 'Blocked', p.blocked)].join('');
    return `<article class="pv-row${isOpen ? ' pv-open' : ''}" data-pv-row data-pv-index="${index}" data-chain="${esc(chain)}"${close ? ' data-close' : ''}${hidden ? ` data-hidden-reason="${hidden}"` : ''}>
      <div class="pv-head"><button type="button" class="pv-title" data-pv-open="${index}" aria-expanded="${isOpen}" aria-controls="pv-detail-${index}">${icon(isOpen ? 'angle-down' : 'angle-right')}<span>${esc(text(item.title) || 'Untitled gadget')}</span></button>${closeBadge}${chainBadge}${stamp != null ? `<time class="pv-age" datetime="${esc(item.timestamp)}" title="${esc(ctx.ui.absoluteTime(stamp))}">${esc(ctx.ui.relativeTime(stamp))}</time>` : '<span class="pv-age hint">Age unknown</span>'}</div>
      <div class="pv-meta">${where}${text(item.surface) ? `<span class="pv-surface" title="Surface">${esc(text(item.surface))}</span>` : ''}${c.residual_class ? `<span class="pv-class" title="Residual class">${esc(c.residual_class)}</span>` : ''}${status ? `<span class="badge outline pv-status" data-pv-status="${esc(status)}">${esc(status)}</span>` : ''}${hidden ? `<span class="badge warning" data-pv-hidden>${esc(hidden === 'archived' ? 'Archived' : 'Superseded')}</span>` : ''}${source}</div>
      ${fields ? `<dl class="pv-fields">${fields}</dl>` : `<p class="hint pv-nofields">${esc(item.body === 'no_path' ? 'No body recorded for this entry.' : item.body === 'missing' ? 'The body file is missing.' : item.body === 'ok' || item.body === 'truncated' ? 'No Capability block recorded.' : 'The body could not be read.')}</p>`}
      <div class="pv-detail" id="pv-detail-${index}" data-pv-detail${isOpen ? '' : ' hidden'}></div>
    </article>`;
  }
  function fillDetail(box, item) {
    const key = keyOf(item), entry = bodies.get(key);
    box.replaceChildren();
    const links = document.createElement('p'); links.className = 'pv-detail-links';
    const lane = document.createElement('a'); lane.href = ctx.hrefFor({program: item.program, lane: item.lane, section: 'gadgets'}); lane.textContent = `Open in ${item.program_name || item.program} / ${item.lane}`;
    links.append(lane);
    if (typeof item.path === 'string' && item.path) { const path = document.createElement('code'); path.textContent = item.path; links.append(' · ', path); }
    if (!item.path) { const note = document.createElement('p'); note.className = 'hint'; note.textContent = 'This entry has no body path.'; box.append(note, links); return; }
    if (!entry || entry.state === 'loading') { const note = document.createElement('p'); note.className = 'hint'; note.setAttribute('role', 'status'); note.textContent = 'Loading observation…'; box.append(note, links); return; }
    if (entry.state === 'error') { const note = document.createElement('p'); note.setAttribute('role', 'status'); note.textContent = 'Observation unavailable or no longer indexed.'; box.append(note, links); return; }
    const pre = document.createElement('pre'); pre.className = 'observation-body'; pre.textContent = entry.content;
    box.append(pre, links);
  }
  async function loadBody(item) {
    const key = keyOf(item);
    if (!item.path || bodies.has(key)) return;   // reopening a row clears an error to retry
    bodies.set(key, {state: 'loading'});
    try {
      const result = await ctx.api.observation({family: item.family, name: item.program_name}, item.lane, item.path);
      if (typeof result?.content !== 'string') throw new Error('invalid response');
      bodies.set(key, {state: 'ok', content: result.content});
    } catch { bodies.set(key, {state: 'error'}); }
    const host = ctx.app.querySelector('#primitives-host');
    const index = current.findIndex(x => keyOf(x) === key);
    const box = index >= 0 ? host?.querySelector(`#pv-detail-${index}`) : null;
    if (box) fillDetail(box, item);
  }
  function paint(host) {
    if (!data) { host.innerHTML = `<div class="panel state" data-pv-state="${error ? 'error' : 'loading'}">${esc(error || 'Loading gadgets…')}</div>`; return; }
    const active = document.activeElement, focus = active && host.contains(active) ? {facet: active.dataset?.pvFacet, search: active.id === 'pv-search', start: active.selectionStart, end: active.selectionEnd, hidden: active.matches?.('[data-pv-hidden-toggle]'), sort: active.matches?.('[data-pv-sort]')} : null;
    const s = state(), items = data.items;
    const hiddenCount = items.filter(item => item && hiddenReason(item)).length;
    const pool = items.filter(item => item && (s.hidden || !hiddenReason(item)));
    current = sortItems(filterItems(items, s), s.sort);
    const chains = facetCounts(items, s, 'chain');
    const summary = CHAIN_ORDER.filter(k => chains.get(k)).map(k => `<button type="button" class="pv-chip${s.chain === k ? ' active' : ''}" data-pv-chain-chip="${k}" aria-pressed="${s.chain === k}"><span class="pv-dot" data-pv-chain="${k}"></span>${esc(CHAIN_LABELS[k])} <strong>${chains.get(k)}</strong></button>`).join('');
    const closeItems = filterItems(items, s, 'close').filter(isClose), closeCount = closeItems.length;
    const staleCount = closeItems.filter(item => isStale(item)).length;
    const closeChip = closeCount || s.close ? `<button type="button" class="pv-chip pv-close-chip${s.close ? ' active' : ''}" data-pv-close-chip aria-pressed="${s.close}">${icon('bullseye')}Close to a bug <strong>${closeCount}</strong>${staleCount ? `<span class="pv-close-stale-count" data-pv-close-stale-count title="Tagged ${STALE_DAYS}+ days ago with no result">${staleCount} stale</span>` : ''}</button>` : '';
    const anyFilter = FACETS.some(k => s[k]) || s.q || s.close;
    const warnings = (data.warnings || []).filter(w => w && typeof w === 'object');
    const notes = [
      data.truncated ? `<p class="message warning" data-pv-truncated>Showing the newest ${esc(data.returned)} of ${esc(data.total)} gadgets (server limit).</p>` : '',
      warnings.length ? `<p class="message warning" data-pv-warnings>${warnings.length} ${warnings.length === 1 ? 'lane has' : 'lanes have'} an unreadable MapStore index: ${warnings.map(w => esc(`${w.program} / ${w.lane}`)).join(', ')}.</p>` : '',
      (data.warnings || []).includes('discovery_incomplete') ? '<p class="message warning">Program discovery was incomplete; some gadgets may be missing.</p>' : ''].join('');
    const rows = current.slice(0, shown).map(row).join('');
    host.innerHTML = `<section class="panel pv" data-pv-state="loaded">
      <div class="panel-head"><div><h2>Gadgets</h2><p class="hint">Gadgets recorded in MapStore, across ${esc(data.lanes_scanned ?? 0)} lanes. A gadget is chain material, not a finding: what it grants, what it still needs, and what to watch for. "Close to a bug" marks the ones one testable link away.</p></div></div>
      ${notes ? `<div class="panel-pad pv-notes">${notes}</div>` : ''}
      <div class="pv-summary" aria-label="Close to a bug and chain status">${closeChip}${summary}</div>
      <div class="filters pv-filters">${select('program', 'Program', s, v => v)}${select('surface', 'Surface', s, v => v || '(none)')}${select('class', 'Class', s, v => v || '(none)')}${select('chain', 'Chain status', s, v => CHAIN_LABELS[v] || v)}
        <div class="input-icon pv-search">${icon('search')}<input id="pv-search" aria-label="Search gadgets" placeholder="Search gadgets" value="${esc(s.q)}" autocomplete="off"></div>
        <label class="pv-facet">Sort<select data-pv-sort>${Object.entries(SORTS).map(([k, label]) => `<option value="${k}"${s.sort === k ? ' selected' : ''}>${esc(label)}</option>`).join('')}</select></label>
        ${hiddenCount ? `<label class="archive-toggle"><input type="checkbox" data-pv-hidden-toggle ${s.hidden ? 'checked' : ''}><span>Show archived and superseded</span><span class="badge outline" data-pv-hidden-count>Hidden ${hiddenCount}</span></label>` : ''}
        <span class="result-count" data-pv-count>${current.length} of ${pool.length}</span>
        ${anyFilter ? '<button type="button" class="link-button" data-pv-clear>Clear filters</button>' : ''}</div>
      ${current.length ? `<div class="pv-list">${rows}</div>${current.length > shown ? `<div class="pv-more"><button type="button" class="button sm" data-pv-more>Show ${Math.min(PAGE, current.length - shown)} more</button><span class="hint">${current.length - shown} not shown</span></div>` : ''}`
        : `<div class="empty">${icon(items.length ? 'filter' : 'inbox')}<strong>${items.length ? (pool.length ? 'No gadgets match these filters.' : 'Every gadget is archived or superseded.') : 'No gadgets were found in MapStore.'}</strong>${anyFilter ? '<button type="button" class="link-button" data-pv-clear>Clear filters</button>' : ''}</div>`}
    </section>`;
    host.querySelectorAll('[data-pv-detail]').forEach(box => { const item = current[Number(box.id.slice('pv-detail-'.length))]; if (item && open.has(keyOf(item))) { fillDetail(box, item); loadBody(item); } });
    if (focus) {
      const el = focus.search ? host.querySelector('#pv-search') : focus.facet ? host.querySelector(`[data-pv-facet="${focus.facet}"]`) : focus.hidden ? host.querySelector('[data-pv-hidden-toggle]') : focus.sort ? host.querySelector('[data-pv-sort]') : null;
      el?.focus({preventScroll: true});
      if (focus.search && el && focus.start != null) el.setSelectionRange(focus.start, focus.end);
    }
  }
  function setQuery(patch) {
    ctx.state.primitivesQuery = buildQuery({...state(), ...patch});
    const next = ctx.hrefFor({view: 'primitives', query: ctx.state.primitivesQuery});
    if (location.hash !== next) { try { history.replaceState(null, '', next); } catch {} }
    shown = PAGE;
    repaint();
  }
  function onClick(event) {
    if (!event.target.closest?.('#primitives-host')) return;
    const toggle = event.target.closest('[data-pv-open]');
    if (toggle) {
      const item = current[Number(toggle.dataset.pvOpen)]; if (!item) return;
      const key = keyOf(item), box = toggle.closest('[data-pv-row]').querySelector('[data-pv-detail]');
      const now = !open.has(key);
      if (now) open.add(key); else open.delete(key);
      toggle.setAttribute('aria-expanded', String(now)); toggle.querySelector('.fa').className = `fa fa-${now ? 'angle-down' : 'angle-right'}`;
      toggle.closest('[data-pv-row]').classList.toggle('pv-open', now); box.hidden = !now;
      if (now) { if (bodies.get(key)?.state === 'error') bodies.delete(key); fillDetail(box, item); loadBody(item); }
      return;
    }
    const chip = event.target.closest('[data-pv-chain-chip]');
    if (chip) { setQuery({chain: state().chain === chip.dataset.pvChainChip ? '' : chip.dataset.pvChainChip}); return; }
    if (event.target.closest('[data-pv-close-chip]')) { setQuery({close: !state().close}); ctx.app.querySelector('[data-pv-close-chip]')?.focus(); return; }
    if (event.target.closest('[data-pv-clear]')) { setQuery({program: '', surface: '', class: '', chain: '', q: '', close: false}); ctx.app.querySelector('#pv-search')?.focus(); return; }
    if (event.target.closest('[data-pv-more]')) { shown += PAGE; repaint(); ctx.app.querySelector('[data-pv-more]')?.focus(); }
  }
  function onChange(event) {
    const el = event.target;
    if (!el.closest?.('#primitives-host')) return;
    if (el.dataset.pvFacet) setQuery({[el.dataset.pvFacet]: el.value});
    else if (el.matches('[data-pv-sort]')) setQuery({sort: el.value});
    else if (el.matches('[data-pv-hidden-toggle]')) setQuery({hidden: el.checked});
  }
  function onInput(event) {
    if (event.target.id === 'pv-search' && event.target.closest('#primitives-host')) setQuery({q: event.target.value});
  }

  root.BoardPrimitives = {...helpers, refresh: () => { data = null; fetchAll(); }};
  window.registerBoardModule({
    name: 'primitives',
    afterRender(context) {
      if (!ctx) {
        context.app.addEventListener('click', onClick);
        context.app.addEventListener('change', onChange);
        context.app.addEventListener('input', onInput);
      }
      ctx = context;
      if (ctx.state.loading || ctx.state.view !== 'primitives') return;
      const host = ctx.app.querySelector('#primitives-host');
      if (!host) return;
      // Normalize the query (unknown keys and values dropped) without a history entry.
      if ((ctx.state.primitivesQuery || '') !== buildQuery(state())) setQuery({});
      // A board Refresh (new snapshot) reloads the list; otherwise the loaded list is reused.
      if (snapshot !== ctx.state.data) { snapshot = ctx.state.data; bodies.clear(); fetchAll(); }
      paint(host);
    },
  });
})(typeof window !== 'undefined' ? window : globalThis);
