/* Linked items: everything the Board knows that belongs to one finding.
 *
 * Its report and evidence, the gadgets and MapStore entries of its lane that name it
 * by ID, and open findings of the same class, in this program and in others. Submitted,
 * dropped, archived and closed ones are left out: the list is for what can still be
 * worked on. The finding's own report and evidence always show. The list opens two ways:
 *  - a panel from any finding row (the link icon, or "Linked" in the Findings ledger);
 *  - a card beside an open report (#report-linked-host, app.js).
 *
 * Built only from data already loaded (ctx.programs()); nothing is fetched or written.
 * "Names it" means the finding's ID appears as a whole word in the entry's title, path,
 * URL or tags. IDs repeat across lanes, so only the finding's own lane is searched. A
 * collection that is not loaded says so instead of showing none. */
(function (root) {
  'use strict';
  const PEERS = 5;
  const text = value => value == null ? '' : String(value);
  // Statuses that end a finding even when no submission is recorded for it.
  const CLOSED = /^(closed|merged|duplicate|dropped)/i;
  const STOP = new Set('with from that this into when then than have allows allow using used user users without their there which while lets any all and the for via can not are has was its'.split(' '));

  // ---- pure helpers (exported for Node tests) ------------------------------
  const indexes = new WeakMap();
  // {FINDING ID: [entry, ...]} for one list of gadgets or MapStore entries.
  function namedIndex(items) {
    let index = indexes.get(items);
    if (!index) {
      index = new Map();
      for (const item of items) {
        if (!item || typeof item !== 'object') continue;
        const words = [item.title, item.path, item.url, ...(Array.isArray(item.tags) ? item.tags : [])].map(text).join(' ').toUpperCase().match(/[A-Z0-9]+(?:-\d+)?/g) || [];
        for (const word of new Set(words.flatMap(w => w.includes('-') ? [w, ...w.split('-')] : [w]))) {
          if (!/\d/.test(word) || !/[A-Z]/.test(word)) continue;
          if (!index.has(word)) index.set(word, []);
          index.get(word).push(item);
        }
      }
      indexes.set(items, index);
    }
    return index;
  }
  const naming = (items, id) => Array.isArray(items) ? namedIndex(items).get(text(id).toUpperCase()) || [] : null;
  const titleWords = row => new Set((text(row?.title).toLowerCase().match(/[a-z][a-z0-9]{3,}/g) || []).filter(w => !STOP.has(w)));
  // Open findings of the same class: same recorded class first, then the most title words in common, then severity.
  // isOpen is the Board's rule (filter-bar.js): not submitted, not dropped, not archived.
  function peers(entry, entries, classOf, rank, isOpen) {
    const own = classOf(entry.row); if (!own) return null;
    const words = titleWords(entry.row), raw = text(entry.row.class).toLowerCase();
    return entries.filter(e => e.row !== entry.row && isOpen(e.row) && !CLOSED.test(text(e.row.status).trim()) && classOf(e.row) === own)
      .map(e => ({...e, same: text(e.row.class).toLowerCase() === raw, shared: [...titleWords(e.row)].filter(w => words.has(w)).length}))
      .sort((a, b) => b.same - a.same || b.shared - a.shared || rank(a.row.severity) - rank(b.row.severity));
  }
  if (typeof module === 'object' && module.exports) { module.exports = {naming, peers, titleWords}; return; }

  // ---- DOM -----------------------------------------------------------------
  let ctx = null, sheet = null, cardOpen = true;
  const esc = value => ctx.esc(value);
  const icon = name => `<i class="fa fa-${name}" aria-hidden="true"></i>`;
  const list = value => Array.isArray(value) ? value : null;
  const taxonomy = () => root.BoardTaxonomy?.ready?.() ? root.BoardTaxonomy : null;
  function classOf(row) {
    if (row?.class == null || row.class === '') return '';
    const c = taxonomy()?.normalizeClass(row.class);
    return c && c.category !== 'unclassified' ? c.category : text(row.class).toLowerCase();
  }
  function entryOf(node) {
    const row = node.closest('[data-finding-id][data-program][data-lane]');
    return row && root.BoardFindingActions?.entry(row.dataset.program, row.dataset.lane, row.dataset.findingId) || null;
  }
  const allFindings = () => ctx.programs().flatMap(program => (list(program.lanes) || []).flatMap(lane => (list(lane.findings) || []).map(row => ({program, lane, row}))));

  const group = (name, title, count, body) => `<section class="linked-group" data-linked-group="${name}"><h4>${title}${count == null ? '' : ` <span class="count">${count}</span>`}</h4>${body}</section>`;
  const none = words => `<p class="hint">${words}</p>`;
  const row = (href, iconName, title, meta, tip = '') => `<li><a class="linked-item" href="${esc(href)}"${tip ? ` title="${esc(tip)}"` : ''}>${icon(iconName)}<span class="linked-text"><span class="linked-title">${esc(title)}</span>${meta ? `<span class="linked-meta">${meta}</span>` : ''}</span></a></li>`;
  function rows(items, render, key) {
    if (items.length <= PEERS + 1) return `<ul>${items.map(render).join('')}</ul>`;
    return `<ul>${items.slice(0, PEERS).map(render).join('')}</ul><details class="linked-more" data-linked-more="${key}"><summary>${items.length - PEERS} more</summary><ul>${items.slice(PEERS).map(render).join('')}</ul></details>`;
  }
  // onReport: shown beside the finding's own report, so the finding is the link instead.
  function bodyHtml(entry, {onReport = false} = {}) {
    const {program, lane} = entry, finding = entry.row, fid = text(finding.id), here = {program: program.id, lane: lane.name};
    const out = [];
    if (onReport) out.push(group('finding', 'Finding', null, `<ul>${row(ctx.hrefFor({...here, section: 'findings', finding: fid}), 'bug', finding.title || 'Untitled finding', `<span class="id">${esc(fid)}</span>`)}</ul>`));
    else {
      const id = ctx.reportIdFor(lane, finding), report = id == null ? null : (list(lane.reports) || []).find(r => text(r.id) === text(id));
      out.push(group('report', 'Report', null, id == null ? none(list(lane.reports) ? 'No report linked.' : 'Reports are not loaded for this lane.')
        : `<ul>${row(ctx.hrefFor({...here, section: 'reports', report: id}), 'file-text-o', report?.title || report?.name || id, '', text(id))}</ul>`));
    }
    const evidence = ctx.evidenceIdFor(program, lane, finding);
    if (evidence) out.push(group('evidence', 'Evidence', null, `<ul>${row(ctx.hrefFor({...here, section: 'reports', report: evidence}), 'paperclip', text(evidence).split('/').pop(), '', evidence)}</ul>`));
    const gadgets = naming(lane.gadgets, fid);
    const gadgetHref = item => { const q = new URLSearchParams({program: text(program.id), q: text(item.title).slice(0, 200)}); if (/^(archived?|superseded)$/i.test(text(item.status))) q.set('hidden', 'show'); return ctx.hrefFor({view: 'primitives', query: q.toString()}); };
    out.push(gadgets == null ? group('gadgets', 'Gadgets', null, none('Gadgets are not loaded for this lane.'))
      : group('gadgets', 'Gadgets that name it', gadgets.length, gadgets.length ? rows(gadgets, g => row(gadgetHref(g), 'puzzle-piece', g.title || 'Untitled gadget', esc([g.surface, g.status].filter(Boolean).join(' · ')), text(g.path)), 'gadgets') : none(`None names ${esc(fid)}.`)));
    if (lane.map == null && lane.deferred?.map) out.push(group('map', 'MapStore entries that name it', null, none(lane._partFailed?.map ? esc(lane._partFailed.map) : 'Loading…')));
    const paths = new Set((gadgets || []).map(g => g.path)), entries = (naming(lane.map, fid) || []).filter(m => !paths.has(m.path));
    if (entries.length) out.push(group('map', 'MapStore entries that name it', entries.length, rows(entries, m => row(ctx.hrefFor({...here, section: 'map'}), 'map-o', m.title || 'Untitled entry', esc([m.surface, m.status].filter(Boolean).join(' · ')), text(m.path)), 'map')));
    const same = peers(entry, allFindings(), classOf, root.BoardUI.severityRank, root.BoardFilterBar.isOpen);
    if (!same) out.push(group('class', 'Same class', null, none('This finding has no class recorded.')));
    else {
      const label = taxonomy()?.normalizeClass(finding.class)?.label?.split(' > ')[0] || text(finding.class);
      const peer = where => e => row(ctx.hrefFor({program: e.program.id, lane: e.lane.name, section: 'findings', finding: text(e.row.id)}), 'bug', e.row.title || 'Untitled finding', `${root.BoardUI.severityBadge(e.row.severity)}<span>${esc(where ? `${e.program.name || e.program.id} / ${e.lane.name}` : e.lane.name)}</span><span class="id">${esc(e.row.id)}</span>`);
      const inside = same.filter(e => e.program === program), outside = same.filter(e => e.program !== program);
      // Lanes nobody has read yet could hold more: say so, never "none".
      const waiting = programs => { const n = programs.flatMap(p => list(p.lanes) || []).filter(l => !list(l.findings) && l.unscanned).length; return n ? `${n} ${n === 1 ? 'lane is' : 'lanes are'} not loaded yet.` : ''; };
      const part = (name, title, items, where, programs) => { const gap = waiting(programs); out.push(group(name, title, gap && !items.length ? null : items.length, (items.length ? rows(items, peer(where), name) : gap ? '' : none('No other open finding in this class.')) + (gap ? none(gap) : ''))); };
      part('class-here', `Open ${esc(label)} in this program`, inside, false, [program]);
      part('class-elsewhere', `Open ${esc(label)} in other programs`, outside, true, ctx.programs().filter(p => p !== program));
    }
    const category = taxonomy()?.normalizeClass(finding.class)?.category, known = category && category !== 'unclassified';
    out.push(`<p class="linked-next">${known ? `<a class="link-button" href="${esc(ctx.hrefFor({view: 'hunt', query: new URLSearchParams({p: text(program.id), c: category}).toString()}))}">What was tried in this class</a><a class="link-button" href="${esc(ctx.hrefFor({view: 'recent', query: new URLSearchParams({within: 'all', class: category}).toString()}))}">Reports in this class</a>` : ''}<a class="link-button" href="${esc(ctx.hrefFor({...here, section: 'coverage'}))}">Coverage of this lane</a></p>`);
    return out.join('');
  }

  // The lane's MapStore index comes separately (app.js lanePart): the body is drawn at once and again when it is here.
  function fill(host, entry, options) {
    host.innerHTML = bodyHtml(entry, options);
    if (entry.lane.map != null || !entry.lane.deferred?.map) return;
    ctx.lanePart(entry.program, entry.lane, 'map').then(() => {
      if (!host.isConnected) return;
      const open = [...host.querySelectorAll('details[open][data-linked-more]')].map(d => d.dataset.linkedMore), active = document.activeElement;
      const href = active && host.contains(active) ? active.getAttribute('href') : null;
      root.BoardPlace.hold(() => {
        host.innerHTML = bodyHtml(entry, options);
        for (const d of host.querySelectorAll('[data-linked-more]')) d.open = open.includes(d.dataset.linkedMore);
      });
      if (href) [...host.querySelectorAll('a')].find(a => a.getAttribute('href') === href)?.focus({preventScroll: true});
    });
  }

  // ---- panel ----------------------------------------------------------------
  function close(refocus = true) {
    if (!sheet) return;
    const {el, trigger, key} = sheet; sheet = null; el.remove();
    if (!refocus) return;
    const again = trigger.isConnected ? trigger : [...ctx.app.querySelectorAll('[data-linked-open]')].find(b => keyOf(entryOf(b)) === key);
    again?.focus({preventScroll: true});
  }
  const keyOf = entry => entry ? JSON.stringify([entry.program.id, entry.lane.name, text(entry.row.id)]) : '';
  function open(entry, trigger) {
    if (sheet?.key === keyOf(entry)) { close(); return; }
    close(false);
    const el = document.createElement('aside');
    el.className = 'linked-sheet'; el.setAttribute('role', 'dialog'); el.setAttribute('aria-labelledby', 'linked-title'); el.dataset.linkedSheet = '';
    el.innerHTML = `<header class="linked-head"><div><p class="eyebrow">${icon('link')}<span>Linked to ${esc(entry.row.id)} · ${esc(entry.program.name || entry.program.id)} / ${esc(entry.lane.name)}</span></p><h3 id="linked-title">${esc(entry.row.title || 'Untitled finding')}</h3><p class="linked-meta">${root.BoardUI.severityBadge(entry.row.severity)}${root.BoardUI.duplicateRiskBadge(entry.row)}${root.BoardUI.submissionBadge(entry.row)}</p></div><button type="button" class="button ghost icon-only sm" data-linked-close aria-label="Close linked items">${icon('times')}</button></header><div class="linked-body"></div>`;
    fill(el.querySelector('.linked-body'), entry);
    (document.querySelector('#ui-layer') || document.body).append(el);
    sheet = {el, trigger, key: keyOf(entry), hash: location.hash};
    el.addEventListener('click', event => { if (event.target.closest('[data-linked-close]')) close(); });
    el.querySelector('[data-linked-close]').focus({preventScroll: true});
  }
  document.addEventListener('click', event => {
    const button = event.target.closest?.('[data-linked-open]'); if (!button || !ctx?.app.contains(button)) return;
    const entry = entryOf(button); if (entry) open(entry, button); else root.BoardUI.toast('That finding is not in the loaded data. Refresh the Board and try again.', 'warning');
  });
  document.addEventListener('keydown', event => {
    if (event.key !== 'Escape' || !sheet || event.defaultPrevented || document.querySelector('dialog[open], #ui-layer .popover')) return;
    event.preventDefault(); close();
  }, true);

  // ---- rows and the report card ----------------------------------------------
  function decorate() {
    if (!root.BoardFindingActions) return;
    for (const node of ctx.app.querySelectorAll('li.frow .row-links, tr[data-finding-id] .finding-meta')) {
      if (node.querySelector('[data-linked-open]')) continue;
      const inTable = node.classList.contains('finding-meta'), entry = entryOf(node); if (!entry) continue;
      const count = naming(entry.lane.gadgets, entry.row.id)?.length || 0, gadgets = count ? `, ${count} ${count === 1 ? 'gadget' : 'gadgets'}` : '';
      node.insertAdjacentHTML('beforeend', inTable
        ? `<button type="button" class="linked-ref" data-linked-open aria-label="Linked items for ${esc(entry.row.id)}${gadgets}">${icon('link')}<span>Linked${gadgets}</span></button>`
        : `<button type="button" class="row-icon" data-linked-open aria-label="Linked items for ${esc(entry.row.id)}${gadgets}" data-tip="Linked: report, evidence${gadgets}, same class">${icon('link')}</button>`);
    }
  }
  function paintReport() {
    const host = ctx.app.querySelector('#report-linked-host'); if (!host) return;
    const bar = ctx.app.querySelector('#report-finding-host'), report = bar && ctx.reportById(bar.dataset.reportId);
    const entry = report?.finding_fid ? root.BoardFindingActions?.entry(bar.dataset.programId, bar.dataset.lane, report.finding_fid) : null;
    host.innerHTML = entry ? `<details class="linked-card" data-linked-card${cardOpen ? ' open' : ''}><summary>Linked</summary><div class="linked-body"></div></details>` : '';
    if (entry) fill(host.querySelector('.linked-body'), entry, {onReport: true});
    host.querySelector('summary')?.addEventListener('click', event => { cardOpen = !event.currentTarget.parentElement.open; });
  }
  root.registerBoardModule({
    name: 'linked',
    afterRender(context) {
      ctx = context;
      if (sheet && sheet.hash !== location.hash) close(false);
      if (!ctx.state.data || ctx.state.loading) return;
      decorate(); paintReport();
    },
  });
  root.BoardLinked = Object.freeze({open, close});
})(typeof window !== 'undefined' ? window : globalThis);
