/* Hunt view (#/hunt?<query>, sidebar "Hunt"): the programs being hunted, side by side, by
 * vulnerability class. Data: GET /api/hunt (hunt_map.py, see BACKEND_API.md), the recon overview
 * for depth (URLs, JS files) and, when the terminal service runs with --agent-connect, its
 * Herdr agent list for what is running now.
 *
 *   Hunting set   built from the agents: programs with a live Herdr agent first (working, then idle), then
 *                 programs an agent worked in within the chosen window (GET /api/hunt/activity: agent session
 *                 folder times), newest first, so they sink as they go quiet; then pinned programs. "Add
 *                 program" pins one (Board program picker); the pin on a chip toggles it; pinned chips drag
 *                 to reorder. Pins: bounty-board-hunt-set; window: bounty-board-hunt-recent. A link may carry
 *                 set=<id>,<id> to show a fixed set instead.
 *   Closest       per program: the bypass board's gem/candidate controls and close-to-bug gadgets.
 *   Matrix        rows are programs, columns are class categories that have any record. A cell says
 *                 found / close / blocked / working / bounded / touched, with tries, runs and flags.
 *   Class panel   opening a cell (p=<program>, c=<class>): what is stopping us (controls with their
 *                 observed structure, external blockers, blocked surfaces by reason), gadgets that could
 *                 help, runs (how and with what result), where we looked (URLs tried, coverage).
 *                 "Full screen" (full=1) gives it the whole window. A URL (t=<url>) opens its attempts.
 *
 * Read-only apart from the hunting-set preference. Server strings only ever reach the page as text.
 */
(function (root) {
  'use strict';
  const PREF = 'bounty-board-hunt-set';               // pinned programs, in the user's order
  const RECENT_PREF = 'bounty-board-hunt-recent';      // how long a program stays after its agents stop
  const RECENT_CHOICES = [['active', 'Active agents only'], ['1', 'Agents in the last day'], ['3', 'Agents in the last 3 days'],
    ['7', 'Agents in the last 7 days'], ['14', 'Agents in the last 14 days'], ['off', 'Pinned only']];
  const RECENT_DEFAULT = '3';
  const MAX_ROWS = 24;                                 // /api/hunt takes at most 24 programs
  const ACTIVE_PROXY_MS = 10 * 60 * 1000;              // without Herdr, this recent a transcript write counts as active
  const VERDICTS = {
    found: ['Found', 'A confirmed finding in this class'],
    close: ['Close', 'A close-to-bug gadget or a gem on the bypass board'],
    blocked: ['Blocked', 'An open control, an open blocker or blocked surfaces'],
    working: ['Working', 'Surfaces in progress'],
    bounded: ['Bounded', 'Reviewed to a stated boundary'],
    touched: ['Touched', 'Tried or mapped, no verdict recorded'],
  };
  const COVERAGE_LABELS = {blocked: 'Blocked', in_progress: 'In progress', stale: 'Stale', bounded_review: 'Bounded', no_assessment: 'Not assessed'};
  const BOARD_STATES = {gem: 'Gem', candidate: 'Candidate', knowledge: 'Knowledge', 'not-target': 'Not a target', sink: 'Sink'};
  const SHORT = {broken_access_control: 'Access control', authentication_session: 'Auth / session', xss: 'XSS',
    server_injection: 'Server injection', client_injection: 'Client injection', rce: 'RCE', ssrf: 'SSRF',
    sensitive_data_exposure: 'Data exposure / secrets', misconfiguration: 'Misconfig', business_logic: 'Business logic',
    csrf: 'CSRF', open_redirect: 'Open redirect', file_handling: 'File handling', app_integration: 'App integration',
    memory_safety: 'Memory safety', ai_security: 'AI security', denial_of_service: 'DoS', unclassified: 'Unclassified'};

  // ---- pure helpers (exported for Node tests) ------------------------------------------------
  const str = value => value == null ? '' : String(value);
  function parseQuery(query) {
    const q = new URLSearchParams(str(query));
    const set = (q.get('set') || '').split(',').map(s => s.trim()).filter(Boolean);
    return {set: set.length ? [...new Set(set)].slice(0, 24) : null, p: (q.get('p') || '').slice(0, 300),
      c: /^[a-z_]{1,60}$/.test(q.get('c') || '') ? q.get('c') : '', t: (q.get('t') || '').slice(0, 2000),
      full: q.get('full') === '1', tab: ['urls', 'coverage'].includes(q.get('tab')) ? q.get('tab') : 'urls'};
  }
  function buildQuery(s) {
    const q = new URLSearchParams();
    if (s.set) q.set('set', s.set.join(','));
    if (s.p) q.set('p', s.p);
    if (s.p && s.c) q.set('c', s.c);
    if (s.p && s.c && s.t) q.set('t', s.t);
    if (s.p && s.c && s.tab && s.tab !== 'urls') q.set('tab', s.tab);
    if (s.p && s.c && s.full) q.set('full', '1');
    return q.toString();
  }
  function readSet(raw) {
    try { const v = JSON.parse(raw || '[]'); return Array.isArray(v) ? [...new Set(v.filter(x => typeof x === 'string' && x))].slice(0, 24) : []; }
    catch { return []; }
  }
  // Columns: every class with a record in any program of the set, most tries first, unclassified last.
  function columns(programs) {
    const weight = new Map();
    for (const p of programs) for (const [cls, s] of Object.entries(p?.classes || {})) {
      weight.set(cls, (weight.get(cls) || 0) + (s.attempts || 0) + (s.runs || 0) * 5 + (s.verdict === 'found' || s.verdict === 'close' ? 1000 : 0) + 1);
    }
    return [...weight.keys()].sort((a, b) => (a === 'unclassified') - (b === 'unclassified') || weight.get(b) - weight.get(a) || a.localeCompare(b));
  }
  // The Herdr agents running in a program's folder (cwd_relative web_bounty/<program>/...).
  function agentsFor(agents, programId) {
    const prefix = str(programId) + '/';
    return (agents || []).filter(a => str(a.cwd_relative) === str(programId) || str(a.cwd_relative).startsWith(prefix));
  }
  // The program of a Herdr agent from its folder relative to the data root (web_bounty/<name>/...).
  function programOf(cwdRelative) {
    const parts = str(cwdRelative).split('/');
    return parts[0] === 'web_bounty' && parts[1] ? `web_bounty/${parts[1]}` : '';
  }
  // The hunting set: live Herdr agents first (working before idle, newest activity first), then programs an agent
  // worked in within the window (newest first), then pinned ones in the user's order; at most MAX_ROWS.
  // agents null means the Herdr list is unavailable: a transcript write within ACTIVE_PROXY_MS counts as active.
  function huntRows({pinned = [], activity = [], agents = null, recent = RECENT_DEFAULT, now = Date.now()} = {}) {
    const live = new Map();
    for (const agent of agents || []) {
      const program = programOf(agent.cwd_relative);
      if (!program) continue;
      const entry = live.get(program) || {working: 0, idle: 0, agents: []};
      if (agent.status === 'working') entry.working++; else entry.idle++;
      entry.agents.push(agent);
      live.set(program, entry);
    }
    const last = new Map();
    for (const a of activity || []) { const t = Date.parse(str(a.last)); if (a.program && Number.isFinite(t)) last.set(a.program, t); }
    const days = Number(recent);
    const windowMs = Number.isFinite(days) && days > 0 ? days * 86400000 : 0;
    const rows = new Map();
    const add = (program, why) => {
      if (rows.has(program)) return;
      const t = last.get(program);
      rows.set(program, {program, why, pinned: pinned.includes(program), live: live.get(program) || null,
        last: t == null ? null : new Date(t).toISOString()});
    };
    if (recent !== 'off') {
      for (const program of live.keys()) add(program, 'active');
      if (agents == null) for (const [program, t] of last) if (now - t < ACTIVE_PROXY_MS) add(program, 'active');
      for (const [program, t] of last) if (windowMs && now - t < windowMs) add(program, 'recent');
    }
    for (const program of pinned) add(program, 'pinned');
    const rank = r => r.why === 'active' ? (r.live && !r.live.working ? 1 : 0) : r.why === 'recent' ? 2 : 3;
    const when = r => r.last ? Date.parse(r.last) : 0;
    return [...rows.values()].sort((a, b) => rank(a) - rank(b) ||
      (rank(a) < 3 ? when(b) - when(a) : pinned.indexOf(a.program) - pinned.indexOf(b.program))).slice(0, MAX_ROWS);
  }
  // Recon depth for a program: the web and api lanes of the recon overview, added up.
  function depthFor(recon, programId) {
    const rows = (recon?.programs || []).filter(r => r.id === programId);
    if (!rows.length) return null;
    // Recon counts are numbers or {value, approximate} (large stores are estimated).
    const num = v => typeof v === 'number' ? v : typeof v?.value === 'number' ? v.value : null;
    const sum = key => rows.some(r => num(r[key]) != null) ? rows.reduce((n, r) => n + (num(r[key]) ?? 0), 0) : null;
    return {urls: sum('urls'), routes: sum('routes'), hosts: sum('hosts'), js_files: sum('js_files'), tested_urls: sum('tested_urls'),
      parameters: sum('parameters'), pending: rows.some(r => Object.values(r.states || {}).some(s => s?.pending))};
  }
  const compact = n => typeof n !== 'number' ? '–' : n >= 10000 ? `${Math.round(n / 1000)}k` : n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n);
  function age(iso, now = Date.now()) {
    const t = Date.parse(str(iso));
    if (!Number.isFinite(t)) return '';
    const s = Math.max(0, (now - t) / 1000);
    return s < 3600 ? `${Math.max(1, Math.floor(s / 60))} min ago` : s < 86400 ? `${Math.floor(s / 3600)} h ago` : s < 86400 * 60 ? `${Math.floor(s / 86400)} d ago` : str(iso).slice(0, 10);
  }
  // Closest to a bug across the set: every gem first, then per program in set order up to PER_PROGRAM
  // bypass-board candidates and PER_PROGRAM close-to-bug gadgets, taken round-robin so one program
  // cannot fill the list; an entry repeating an earlier title of the same program is dropped.
  const PER_PROGRAM = 2;
  function closestPick(programs) {
    const lists = programs.map(p => {
      const seen = new Set();
      const items = (p.top || []).map(item => ({...item, program: p.program})).filter(item => {
        const key = `${item.kind}\n${str(item.title).trim().toLowerCase()}`;
        if (seen.has(key)) return false;
        seen.add(key); return true;
      });
      return {gems: items.filter(i => i.kind === 'control' && i.state === 'gem'),
        rest: [...items.filter(i => i.kind === 'control' && i.state !== 'gem').slice(0, PER_PROGRAM), ...items.filter(i => i.kind === 'gadget').slice(0, PER_PROGRAM)]};
    });
    const out = lists.flatMap(l => l.gems);
    for (let round = 0; round < PER_PROGRAM * 2; round++) for (const l of lists) if (l.rest[round]) out.push(l.rest[round]);
    return out;
  }
  const programName = id => str(id).split('/').slice(1).join('/') || str(id);
  const classLabel = cls => SHORT[cls] || window.BoardTaxonomy?.categoryLabel?.(cls) || cls;
  const runOutcome = run => {
    const g = run.goal;
    if (g && (g.goal_outcome || g.decision)) return [g.goal_outcome, g.decision].filter(Boolean).join(' · ');
    return run.recent_outcomes?.[0] || '';
  };

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = {parseQuery, buildQuery, readSet, columns, agentsFor, depthFor, compact, age, runOutcome, closestPick, huntRows, programOf};
    return;
  }

  // ---- DOM -------------------------------------------------------------------------------------
  function h(tag, props = {}, ...children) {
    const node = document.createElement(tag);
    for (const [key, value] of Object.entries(props || {})) {
      if (value == null || value === false) continue;
      if (key === 'text') node.textContent = value;
      else if (key === 'className') node.className = value;
      else if (key === 'dataset') Object.assign(node.dataset, value);
      else if (key.startsWith('on') && typeof value === 'function') node.addEventListener(key.slice(2), value);
      else node.setAttribute(key, value === true ? '' : value);
    }
    for (const child of children.flat(3)) if (child != null && child !== false) node.append(child instanceof Node ? child : String(child));
    return node;
  }
  const icon = name => h('i', {className: `fa fa-${name}`, 'aria-hidden': 'true'});
  const badge = (text, kind = '', title) => h('span', {className: `badge ${kind}`.trim(), title}, text);
  // The shared duplicate risk badge (escaped markup), or null when it shows nothing.
  const riskBadge = f => {
    const node = document.createElement('template');
    node.innerHTML = window.BoardUI.duplicateRiskBadge({...f, submission: {state: f.submission_key}}, {short: true});
    return node.content.firstElementChild;
  };
  const when = iso => iso ? h('time', {datetime: iso, title: iso}, age(iso)) : null;

  let ctx = null, alive = false, timer = null;
  const view = {query: parseQuery(''), data: null, error: '', loading: false, loadedKey: '', recon: null, agents: null, agentsNote: '',
    activity: [], sourcesLoaded: false,
    detail: null, detailKey: '', detailError: '', target: null, targetKey: '', dragging: null, expanded: new Set()};

  const savedSet = () => readSet(window.BoardPreferences?.get(PREF));
  const recentChoice = () => { const v = window.BoardPreferences?.get(RECENT_PREF); return RECENT_CHOICES.some(([k]) => k === v) ? v : RECENT_DEFAULT; };
  const rows = () => huntRows({pinned: savedSet(), activity: view.activity, agents: view.agents, recent: recentChoice()});
  const currentSet = () => view.query.set || rows().map(r => r.program);
  function go(changes) {
    const next = {...view.query, ...changes};
    const query = buildQuery(next);
    if (window.BoardUI?.navigate) window.BoardUI.navigate({view: 'hunt', huntQuery: query});
    else { view.query = parseQuery(query); paint(); }
  }
  function saveSet(set) {
    window.BoardPreferences?.set(PREF, JSON.stringify(set));
    if (view.query.set) go({set: null}); else load();
  }
  const togglePin = id => { const pinned = savedSet(); saveSet(pinned.includes(id) ? pinned.filter(x => x !== id) : [...pinned, id]); };

  async function getJSON(url) {
    const response = await fetch(url, {credentials: 'same-origin', cache: 'no-store', headers: {'X-Requested-With': 'Bounty-Board'}});
    let body = null;
    try { body = await response.json(); } catch {}
    if (!response.ok) { const e = new Error(body?.error || `HTTP ${response.status}`); e.status = response.status; throw e; }
    return body;
  }
  async function load(refresh = false) {
    const set = currentSet();
    const key = JSON.stringify(set);
    if (!set.length) { view.data = {programs: []}; view.loadedKey = key; paint(); return; }
    if (!refresh && key === view.loadedKey && view.data) { paint(); return; }
    view.loadedKey = key;
    view.loading = true; view.error = ''; paint();
    try {
      const params = new URLSearchParams(); set.forEach(p => params.append('program', p)); if (refresh) params.set('refresh', '1');
      const data = await getJSON(`/api/hunt?${params}`);
      if (view.loadedKey !== key) return;   // the set changed meanwhile; its own load paints
      view.data = data;
    } catch (error) { view.error = error.message || 'The hunt map did not load.'; if (view.loadedKey === key) view.loadedKey = ''; }
    view.loading = false;
    paint();
    loadDetail(refresh);
    loadRecon();
  }
  async function loadRecon() {
    try { view.recon = await getJSON('/api/recon/overview'); } catch { view.recon = null; }
    window.BoardPlace.refresh(paint);
  }
  // Activity and live agents decide the set: reload the matrix when the set changed, else repaint.
  async function loadSources(refresh = false) {
    const [activity] = await Promise.all([getJSON(`/api/hunt/activity${refresh ? '?refresh=1' : ''}`).catch(() => null), loadAgents()]);
    view.activity = activity?.programs || [];
    view.sourcesLoaded = true;
    if (!alive) return;
    if (JSON.stringify(currentSet()) !== view.loadedKey) load(); else window.BoardPlace.refresh(paint);
  }
  // {agents, note}: agents is null when the list is unavailable, and note says why.
  async function liveAgents(base) {
    if (!base) return {agents: null, note: 'Live agents need the sandbox terminal (--terminal-url) with --agent-connect.'};
    try {
      const status = await getJSON(base + 'api/status').catch(() => null);
      if (status && !status.agent_connect) return {agents: null, note: 'The terminal service runs without --agent-connect, so Herdr agents are not listed.'};
      const r = await getJSON(base + 'api/agents/active?all=1');
      return {agents: r.agents || [], note: ''};
    } catch (error) { return {agents: null, note: error.status === 401 ? 'Sign in to the terminal to see running agents.' : 'Herdr agents are unavailable.'}; }
  }
  async function loadAgents() {
    const live = await liveAgents(ctx?.state?.data?.capabilities?.terminal_url);
    view.agents = live.agents; view.agentsNote = live.note;
  }
  // The dashboard's "Being hunted now" strip (overview.js) shows the same set.
  window.BoardHunt = Object.freeze({huntRows, programName, age, getJSON, liveAgents, pinnedSet: savedSet, recentChoice});
  async function loadDetail(refresh = false) {
    const {p, c, t} = view.query;
    const key = p && c ? `${p}\n${c}` : '';
    if (!key) { view.detail = null; view.detailKey = ''; view.target = null; view.targetKey = ''; paint(); return; }
    if (refresh || key !== view.detailKey) {
      view.detail = null; view.detailError = ''; view.detailKey = key; paint();
      try { view.detail = await getJSON(`/api/hunt/class?${new URLSearchParams({program: p, class: c})}`); }
      catch (error) { view.detailError = error.message || 'The class did not load.'; }
      if (view.detailKey !== key) return;
    }
    const tkey = t ? `${key}\n${t}` : '';
    if (tkey !== view.targetKey || refresh) {
      view.target = null; view.targetKey = tkey;
      if (tkey) {
        try { view.target = await getJSON(`/api/hunt/target?${new URLSearchParams({program: p, class: c, target: t})}`); }
        catch (error) { view.target = {error: error.message}; }
      }
    }
    paint();
  }

  // ---- painting ----------------------------------------------------------------------------------
  function paint() {
    const host = document.getElementById('hunt-host');
    if (!host || !alive) return;
    const scroll = host.querySelector('.hunt-detail')?.scrollTop;
    host.replaceChildren(setBar(), body());
    document.body.classList.toggle('hunt-full-open', !!(view.query.full && view.query.p && view.query.c));
    if (scroll) { const d = host.querySelector('.hunt-detail'); if (d) d.scrollTop = scroll; }
    if (view.target && !view.target.error && view.scrolledTarget !== view.targetKey) {
      view.scrolledTarget = view.targetKey;
      host.querySelector('.hunt-target')?.scrollIntoView({block: 'start'});
    }
  }

  function chipFor(row, pinned) {
    const id = row.program, live = row.live;
    const state = live ? (live.working ? 'working' : 'idle') : row.why === 'active' ? 'working' : row.why === 'recent' ? 'recent' : 'pinned';
    const ageText = state === 'working' ? 'now' : row.last ? age(row.last).replace(' ago', '') : '';
    const tip = [live ? live.agents.map(a => `${a.status}: ${a.label || a.title || a.agent}`).join('\n') : '',
      row.last ? `Last agent activity ${row.last}` : 'No agent activity recorded', row.pinned ? 'Pinned' : ''].filter(Boolean).join('\n');
    // Recent chips fade as they age through the window.
    const days = Number(recentChoice());
    const fade = state === 'recent' && row.last && days > 0 ? Math.min(1, (Date.now() - Date.parse(row.last)) / (days * 86400000)) : 0;
    const chip = h('span', {className: 'hunt-chip', role: 'listitem', draggable: row.pinned ? 'true' : null, title: tip,
      dataset: {state, program: id, pinned: row.pinned ? '1' : null}, style: fade ? `--hunt-fade:${(1 - fade * 0.45).toFixed(2)}` : null},
      h('span', {className: 'hunt-chip-dot', 'aria-hidden': 'true'}),
      h('a', {href: `#/programs/${encodeURIComponent(id)}/web/findings`}, programName(id)),
      live && live.agents.length > 1 ? h('span', {className: 'hunt-chip-n', title: `${live.agents.length} agents`}, live.agents.length) : null,
      ageText ? h('span', {className: 'hunt-chip-age'}, ageText) : null,
      h('button', {type: 'button', className: 'hunt-chip-pin', 'aria-pressed': String(row.pinned),
        'aria-label': row.pinned ? `Unpin ${programName(id)}` : `Pin ${programName(id)} so it stays in the list`,
        title: row.pinned ? 'Unpin' : 'Pin: keep it in the list after its agents go quiet', onclick: () => togglePin(id)}, icon('thumb-tack')));
    if (row.pinned) {
      chip.addEventListener('dragstart', e => { view.dragging = id; e.dataTransfer.effectAllowed = 'move'; e.dataTransfer.setData('text/plain', id); chip.classList.add('dragging'); });
      chip.addEventListener('dragend', () => { view.dragging = null; chip.classList.remove('dragging'); });
      chip.addEventListener('dragover', e => { if (view.dragging && view.dragging !== id) { e.preventDefault(); chip.classList.add('drop'); } });
      chip.addEventListener('dragleave', () => chip.classList.remove('drop'));
      chip.addEventListener('drop', e => {
        e.preventDefault(); chip.classList.remove('drop');
        const from = pinned.indexOf(view.dragging), to = pinned.indexOf(id);
        if (from < 0 || to < 0 || from === to) return;
        const next = pinned.slice(); const [moved] = next.splice(from, 1); next.splice(to, 0, moved); saveSet(next);
      });
    }
    return chip;
  }

  function setBar() {
    const temporary = !!view.query.set;
    const pinned = savedSet();
    const add = h('button', {type: 'button', className: 'button sm', title: 'Pin a program so it is always listed', onclick: event => {
      window.BoardUI?.openProgramPicker(event.currentTarget, id => {
        if (!id.startsWith('web_bounty/')) { window.BoardUI?.toast?.('The hunt map reads web programs only.', 'warning'); return; }
        if (!savedSet().includes(id)) saveSet([...savedSet(), id]);
      }, {align: 'start'});
    }}, icon('plus'), ' Add program');
    const windowSelect = h('select', {'aria-label': 'Which programs come from agents', className: 'hunt-window', onchange: event => {
      window.BoardPreferences?.set(RECENT_PREF, event.target.value); load();
    }}, RECENT_CHOICES.map(([value, label]) => h('option', {value, selected: value === recentChoice() ? 'true' : null}, label)));
    const tools = h('div', {className: 'hunt-set-tools'},
      temporary ? null : windowSelect,
      view.data?.programs?.length ? h('span', {className: 'muted'}, 'Read ', age(new Date(Math.min(...view.data.programs.map(p => (p.built_at || Date.now() / 1000) * 1000))).toISOString())) : null,
      h('button', {type: 'button', className: 'button sm ghost', onclick: () => { loadSources(true); load(true); }, disabled: view.loading ? 'true' : null}, icon('refresh'), ' Refresh'));
    let chips;
    if (temporary) chips = view.query.set.map(id => h('span', {className: 'hunt-chip', role: 'listitem', dataset: {state: 'pinned'}, title: id},
      h('a', {href: `#/programs/${encodeURIComponent(id)}/web/findings`}, programName(id))));
    else chips = rows().map(row => chipFor(row, pinned));
    const note = temporary ? h('span', {className: 'hunt-set-note'}, 'Fixed set from the link. ',
      h('button', {type: 'button', className: 'link-button', onclick: () => saveSet([...new Set([...savedSet(), ...view.query.set])])}, 'Pin these'), ' · ',
      h('button', {type: 'button', className: 'link-button', onclick: () => go({set: null})}, 'Back to my agents'))
      : h('span', {className: 'hunt-set-note'}, recentChoice() === 'off' ? 'Pinned programs only.' : 'Live agents first, then recent agent work, then pins.');
    return h('div', {className: 'panel hunt-setbar'},
      h('div', {className: 'hunt-set-label'}, h('strong', {}, 'Hunting'), note), tools,
      h('div', {className: 'hunt-chips', role: 'list', 'aria-label': 'Programs in the hunting set'}, chips, temporary ? null : add));
  }

  function body() {
    const set = currentSet();
    if (!view.query.set && !view.sourcesLoaded) return h('div', {className: 'panel state'}, 'Looking for agents…');
    if (!set.length) return h('div', {className: 'panel state'}, recentChoice() === 'off'
      ? 'Nothing is pinned. Add the programs you are hunting, or show the programs your agents work in.'
      : 'No agent is working in a program and none worked in one within this window. Widen the window, or add a program to pin it.');
    if (view.error) return h('div', {className: 'message danger'}, view.error);
    if (!view.data?.programs) return h('div', {className: 'panel state'}, 'Reading attempts, coverage, controls and gadgets…');
    const programs = view.data.programs;
    const parts = [closest(programs), matrix(programs)];
    if (view.query.p && view.query.c) parts.push(detailPanel());
    return h('div', {className: 'stack hunt-body'}, parts);
  }

  function closest(programs) {
    const pick = closestPick(programs);
    if (!pick.length) return null;
    const row = item => h('li', {className: 'hunt-close-row', dataset: {kind: item.kind}},
      h('a', {href: '#/hunt?' + buildQuery({...view.query, p: item.program, c: item.cls, t: ''}), className: 'hunt-close-link'},
        h('span', {className: 'hunt-close-where'}, programName(item.program), ' · ', classLabel(item.cls)),
        item.kind === 'control' ? badge(BOARD_STATES[item.state] || item.state, item.state === 'gem' ? 'success' : 'warning', 'Bypass board state (BBH)') : badge('Close to a bug', 'danger', 'Gadget tagged close-to-bug'),
        item.suggested ? badge('Suggested pick', 'accent', 'The bypass board suggests this control next') : null,
        h('span', {className: 'hunt-close-title'}, item.title || item.id)),
      h('div', {className: 'hunt-close-why'},
        item.kind === 'control'
          ? [item.payoff ? h('span', {}, h('em', {}, 'Gives '), item.payoff) : null, item.next ? h('span', {}, h('em', {}, 'Next '), item.next) : null,
             item.chain ? h('span', {}, h('em', {}, 'Chains '), `${item.chain} gadget${item.chain === 1 ? '' : 's'}`) : null,
             typeof item.chance === 'number' ? h('span', {}, h('em', {}, 'Chance '), `${Math.round(item.chance * 100)}%`) : null]
          : [item.headline ? h('span', {}, item.headline) : null, item.needs?.length ? h('span', {}, h('em', {}, 'Needs '), item.needs.flat().join(', ')) : null,
             item.timestamp ? h('span', {className: 'muted'}, age(item.timestamp)) : null]));
    return h('section', {className: 'panel hunt-close', 'aria-labelledby': 'hunt-close-h'},
      h('div', {className: 'panel-head'}, h('h2', {id: 'hunt-close-h'}, icon('bullseye'), ' Closest to a bug'),
        h('span', {className: 'muted'}, 'Bypass-board gems and candidates (BBH ranking), then close-to-bug gadgets')),
      h('ul', {className: 'hunt-close-list'}, pick.map(row)));
  }

  const lastAgent = program => view.activity.find(a => a.program === program)?.last || null;
  function matrix(programs) {
    const cols = columns(programs);
    const head = h('tr', {}, h('th', {scope: 'col', className: 'hunt-prog-h'}, 'Program'),
      cols.map(cls => h('th', {scope: 'col', title: cls}, classLabel(cls))));
    const rows = programs.map(p => {
      if (p.missing) return h('tr', {}, h('th', {scope: 'row'}, programName(p.program)), h('td', {colspan: String(cols.length), className: 'muted'}, 'No web_bounty folder for this program.'));
      const running = view.agents ? agentsFor(view.agents, p.program) : null;
      const depth = depthFor(view.recon, p.program);
      const working = running ? running.filter(a => a.status === 'working').length : 0;
      const th = h('th', {scope: 'row', className: 'hunt-prog'},
        h('a', {href: `#/programs/${encodeURIComponent(p.program)}/${encodeURIComponent(p.lanes?.[0] || 'web')}/coverage`, className: 'hunt-prog-name'}, programName(p.program)),
        running && running.length ? h('span', {className: 'hunt-live', title: running.map(a => `${a.status}: ${a.label || a.title}`).join('\n')},
          h('span', {className: 'hunt-live-dot', dataset: {working: working ? '1' : '0'}}), `${running.length} agent${running.length === 1 ? '' : 's'}${working ? `, ${working} working` : ''}`) : null,
        h('span', {className: 'hunt-depth'},
          depth ? [h('span', {title: 'URLs in the URL index'}, compact(depth.urls), ' URLs'), h('span', {title: 'JS files in the JS library'}, compact(depth.js_files), ' JS'),
            h('span', {title: 'URLs with a test run'}, compact(depth.tested_urls), ' tested')] : null,
          h('span', {title: 'Surfaces in the coverage registry'}, compact(p.totals?.surfaces), ' surfaces'),
          h('span', {title: 'Attempts recorded / runs'}, compact(p.totals?.attempts), ' tries / ', compact(p.totals?.runs), ' runs')),
        !(running && running.length) && lastAgent(p.program) ? h('span', {className: 'hunt-last'}, 'Agent ', when(lastAgent(p.program))) : null,
        p.totals?.last ? h('span', {className: 'hunt-last'}, 'Last try ', when(p.totals.last)) : null,
        p.bypass && !p.bypass.available && p.bypass.reason !== 'no_controls' ? h('span', {className: 'hunt-note', title: p.bypass.reason}, 'Bypass board unavailable') : null);
      const cells = cols.map(cls => {
        const s = p.classes?.[cls];
        if (!s) return h('td', {className: 'hunt-cell empty'}, h('span', {className: 'sr-only'}, 'No records'));
        const selected = view.query.p === p.program && view.query.c === cls;
        const flags = [
          s.findings?.confirmed ? h('span', {className: 'hunt-flag found', title: 'Confirmed findings'}, icon('flag'), s.findings.confirmed) : null,
          s.close ? h('span', {className: 'hunt-flag close', title: 'Close-to-bug gadgets'}, icon('dot-circle-o'), s.close) : null,
          s.bypass?.gem || s.bypass?.candidate ? h('span', {className: 'hunt-flag cand', title: 'Bypass board gems / candidates'}, icon('diamond'), (s.bypass.gem || 0) + (s.bypass.candidate || 0)) : null,
          s.controls?.open || s.blockers ? h('span', {className: 'hunt-flag block', title: 'Open controls and open blockers'}, icon('ban'), (s.controls?.open || 0) + (s.blockers || 0)) : null,
          s.gadgets ? h('span', {className: 'hunt-flag gad', title: 'Live gadgets'}, icon('puzzle-piece'), s.gadgets) : null];
        return h('td', {className: 'hunt-cell', dataset: {verdict: s.verdict, selected: selected ? '1' : null}},
          h('a', {href: '#/hunt?' + buildQuery({...view.query, p: p.program, c: cls, t: '', tab: 'urls'}), className: 'hunt-cell-link',
            'aria-label': `${programName(p.program)} ${classLabel(cls)}: ${VERDICTS[s.verdict]?.[0] || s.verdict}`},
            h('span', {className: 'hunt-verdict', title: VERDICTS[s.verdict]?.[1]}, VERDICTS[s.verdict]?.[0] || s.verdict),
            h('span', {className: 'hunt-counts'}, `${compact(s.attempts)} tries · ${s.runs} runs`),
            h('span', {className: 'hunt-flags'}, flags),
            s.last ? h('span', {className: 'hunt-cell-age'}, age(s.last)) : null));
      });
      return h('tr', {}, th, cells);
    });
    return h('section', {className: 'panel hunt-matrix-panel', 'aria-labelledby': 'hunt-matrix-h'},
      h('div', {className: 'panel-head'}, h('h2', {id: 'hunt-matrix-h'}, 'Coverage by class'),
        h('span', {className: 'hunt-legend'}, Object.entries(VERDICTS).map(([k, [label, why]]) => h('span', {className: 'hunt-legend-item', dataset: {verdict: k}, title: why}, label))),
        view.agentsNote ? h('span', {className: 'muted hunt-note'}, view.agentsNote) : null),
      h('div', {className: 'hunt-matrix-scroll'}, h('table', {className: 'hunt-matrix'}, h('thead', {}, head), h('tbody', {}, rows))));
  }

  // ---- class panel ---------------------------------------------------------------------------------
  function section(title, count, content, opts = {}) {
    const id = `hunt-sec-${title.replace(/\W+/g, '-').toLowerCase()}`;
    return h('section', {className: `hunt-sec ${opts.className || ''}`.trim(), 'aria-labelledby': id},
      h('h3', {id}, opts.icon ? icon(opts.icon) : null, ' ', title, count != null ? h('span', {className: 'hunt-count'}, count) : null, opts.hint ? h('span', {className: 'muted hunt-hint'}, opts.hint) : null),
      content);
  }
  const empty = text => h('p', {className: 'muted hunt-empty'}, text);

  function detailPanel() {
    const {p, c, full} = view.query;
    const d = view.detail;
    const close = h('a', {href: '#/hunt?' + buildQuery({...view.query, p: '', c: '', t: '', full: false}), className: 'button sm ghost', 'aria-label': 'Close the class panel'}, icon('times'));
    const fullBtn = h('a', {href: '#/hunt?' + buildQuery({...view.query, full: !full}), className: 'button sm ghost', title: full ? 'Back to the hunting view' : 'Give this panel the whole window'},
      icon(full ? 'compress' : 'expand'), full ? ' Exit full screen' : ' Full screen');
    const head = h('div', {className: 'hunt-detail-head'},
      h('h2', {}, programName(p), h('span', {className: 'sep'}, ' · '), classLabel(c)),
      d?.signals ? h('span', {className: 'hunt-verdict', dataset: {verdict: d.signals.verdict}}, VERDICTS[d.signals.verdict]?.[0] || d.signals.verdict) : null,
      d?.raw_classes?.length ? h('span', {className: 'hunt-raw', title: 'Class values as recorded on attempts'}, d.raw_classes.slice(0, 6).map(([k, n]) => h('span', {className: 'chip'}, `${k} ${n}`))) : null,
      h('span', {className: 'hunt-detail-tools'}, fullBtn, close));
    let content;
    if (view.detailError) content = h('div', {className: 'message danger'}, view.detailError);
    else if (!d) content = h('div', {className: 'panel state'}, 'Loading…');
    else content = [stopping(d), gadgets(d), runs(d), looked(d), findingsAndLeads(d)];
    return h('section', {className: `panel hunt-detail${full ? ' hunt-detail-full' : ''}`, 'aria-label': `${programName(p)} ${classLabel(c)}`, tabindex: '-1'}, head, h('div', {className: 'hunt-detail-body'}, content));
  }

  function controlCard(control) {
    const b = control.board;
    const open = view.expanded.has(`ctl:${control.id}`);
    const observe = (control.rows || []).filter(r => r.type === 'observe');
    const families = (control.rows || []).filter(r => r.type === 'family');
    return h('article', {className: 'hunt-control', dataset: {status: str(control.status).toLowerCase()}},
      h('div', {className: 'hunt-control-head'},
        h('strong', {}, control.name || control.id),
        control.layer ? badge(control.layer, 'outline', 'Layer') : null,
        badge(control.status || 'open', /bypassed/.test(str(control.status)) && !/not-/.test(str(control.status)) ? 'success' : '', 'Card status'),
        b?.state ? badge(BOARD_STATES[b.state] || b.state, b.state === 'gem' ? 'success' : b.state === 'candidate' ? 'warning' : 'outline', 'Bypass board state (BBH)') : null,
        control.suggested ? badge('Suggested pick', 'accent') : null,
        typeof b?.chance === 'number' ? h('span', {className: 'muted'}, `${Math.round(b.chance * 100)}% chance`) : null,
        b?.difficulty || control.difficulty ? h('span', {className: 'muted'}, b?.difficulty || control.difficulty) : null),
      control.summary ? h('p', {className: 'hunt-control-sum'}, control.summary) : null,
      h('dl', {className: 'hunt-kv'},
        control.stops ? [h('dt', {}, 'Stops'), h('dd', {}, control.stops)] : null,
        b?.payoff || control.payoff ? [h('dt', {}, 'Getting past it gives'), h('dd', {}, b?.payoff || control.payoff)] : null,
        b?.next ? [h('dt', {}, 'Next test'), h('dd', {}, b.next)] : null,
        b?.needs?.length ? [h('dt', {}, 'Still needs'), h('dd', {}, b.needs.join(' · '))] : null,
        b?.then ? [h('dt', {}, 'Then'), h('dd', {}, b.then)] : null,
        b?.chain?.length ? [h('dt', {}, 'Chains with'), h('dd', {}, b.chain.map(link => h('span', {className: 'chip', title: link.gadget}, link.title || link.gadget)))] : null,
        control.attempts ? [h('dt', {}, 'Attempts naming it'), h('dd', {}, String(control.attempts))] : null),
      observe.length || families.length ? h('button', {type: 'button', className: 'link-button', 'aria-expanded': String(open),
        onclick: () => { open ? view.expanded.delete(`ctl:${control.id}`) : view.expanded.add(`ctl:${control.id}`); paint(); }},
        icon(open ? 'caret-down' : 'caret-right'), ` What it accepts and rejects (${observe.length} observed, ${families.length} bypass famil${families.length === 1 ? 'y' : 'ies'})`) : null,
      open ? h('div', {className: 'hunt-control-rows'},
        observe.length ? h('table', {className: 'hunt-table'}, h('thead', {}, h('tr', {}, ['Input', 'Outcome', 'Output', 'Context'].map(t => h('th', {}, t)))),
          h('tbody', {}, observe.map(r => h('tr', {dataset: {outcome: str(r.outcome).toLowerCase()}}, h('td', {}, r.input || ''), h('td', {}, badge(r.outcome || '?', /accept|pass|allow/.test(str(r.outcome)) ? 'success' : /reject|block|deny/.test(str(r.outcome)) ? 'danger' : 'outline')), h('td', {}, r.output || ''), h('td', {className: 'muted'}, r.context || ''))))) : null,
        families.length ? h('table', {className: 'hunt-table'}, h('thead', {}, h('tr', {}, ['Bypass family', 'State', 'Result', 'Next'].map(t => h('th', {}, t)))),
          h('tbody', {}, families.map(r => h('tr', {}, h('td', {}, r.family || ''), h('td', {}, badge(r.state || '', r.state === 'walked-positive' ? 'success' : r.state === 'walked-negative' ? 'outline' : 'warning')), h('td', {}, r.result || ''), h('td', {className: 'muted'}, r.next || ''))))) : null,
        control.rows_total > (control.rows || []).length ? h('p', {className: 'muted'}, `Showing the latest ${(control.rows || []).length} of ${control.rows_total} rows.`) : null) : null);
  }

  function stopping(d) {
    const open = d.controls.filter(c => !/^(bypassed|retired)$/.test(str(c.status).toLowerCase()));
    const closed = d.controls.length - open.length;
    const blockers = d.blockers.filter(b => str(b.lifecycle).toLowerCase() !== 'resolved');
    const parts = [];
    if (open.length) parts.push(h('div', {className: 'hunt-controls'}, open.map(controlCard)));
    if (closed) parts.push(h('p', {className: 'muted'}, `${closed} control${closed === 1 ? '' : 's'} already bypassed or retired.`));
    if (blockers.length) parts.push(h('div', {className: 'hunt-sub'}, h('h4', {}, 'Open blockers (prerequisites we could not supply)'),
      h('ul', {className: 'hunt-list'}, blockers.map(b => h('li', {}, badge(b.type || 'blocker', 'warning'), ' ', h('strong', {}, b.subject || b.key || b.id),
        b.reason ? h('div', {}, b.reason) : null, b.unblock_condition ? h('div', {className: 'muted'}, 'Unblocked when: ', b.unblock_condition) : null, b.timestamp ? h('div', {className: 'muted'}, age(b.timestamp)) : null)))));
    if (d.blocked_reasons.length) parts.push(h('div', {className: 'hunt-sub'}, h('h4', {}, 'Blocked surfaces, by recorded reason'),
      h('ul', {className: 'hunt-list hunt-reasons'}, d.blocked_reasons.map(g => h('li', {},
        h('span', {className: 'hunt-count'}, g.count), ' ', g.reason,
        g.surfaces?.length ? h('div', {className: 'hunt-surfaces'}, g.surfaces.map(s => h('code', {}, s))) : null,
        g.reopen_when ? h('div', {className: 'muted'}, 'Reopen when: ', g.reopen_when) : null)))));
    if (!parts.length) parts.push(empty('Nothing recorded as stopping this class: no control cards, open blockers or blocked surfaces.'));
    if (!d.bypass?.available && d.controls.length) parts.unshift(h('p', {className: 'muted'}, 'BBH bypass board unavailable here (', d.bypass?.reason || 'unknown', '): cards are shown as recorded, without ranking or chains.'));
    return section("What's stopping us", open.length + blockers.length + d.blocked_reasons.reduce((n, g) => n + g.count, 0), parts,
      {icon: 'ban', className: 'hunt-stopping', hint: 'controls (CSP, WAF, sanitizers), blockers, blocked surfaces'});
  }

  function gadgets(d) {
    if (!d.gadgets.length) return section('Gadgets that could help', 0, empty('No live gadget in this class, and none the bypass board chains past its controls.'), {icon: 'puzzle-piece'});
    return section('Gadgets that could help', d.gadgets.length, h('ul', {className: 'hunt-list hunt-gadgets'}, d.gadgets.slice(0, 60).map(g => h('li', {dataset: {close: g.close ? '1' : null}},
      h('div', {className: 'hunt-gadget-head'}, g.close ? badge('Close to a bug', 'danger') : null,
        g.chains_past?.length ? badge(`Chains past ${g.chains_past.join(', ')}`, 'accent', 'The bypass board links this gadget to a control in this class') : null,
        h('strong', {}, g.title || g.path), g.timestamp ? h('span', {className: 'muted'}, age(g.timestamp)) : null),
      g.headline ? h('div', {}, g.headline) : null,
      g.gives?.length || g.needs?.length ? h('div', {className: 'hunt-gives'},
        g.gives?.length ? [h('em', {}, 'Gives '), g.gives.map(x => h('code', {}, x))] : null,
        g.needs?.length ? [h('em', {}, ' Needs '), g.needs.map(x => h('code', {}, Array.isArray(x) ? x.join(' or ') : str(x)))] : null) : null))),
      {icon: 'puzzle-piece', hint: 'chained by the bypass board first, then close-to-bug'});
  }

  function runs(d) {
    if (!d.runs.length) return section('Runs', 0, empty('No attempts or goal runs recorded for this class.'), {icon: 'history'});
    const rows = d.runs.slice(0, 80).map(run => {
      const open = view.expanded.has(`run:${run.run_id}`);
      const main = h('tr', {className: 'hunt-run'},
        h('td', {}, when(run.last)),
        h('td', {}, badge(run.method, 'outline')),
        h('td', {}, h('button', {type: 'button', className: 'link-button hunt-mono', 'aria-expanded': String(open), onclick: () => { open ? view.expanded.delete(`run:${run.run_id}`) : view.expanded.add(`run:${run.run_id}`); paint(); }}, run.run_id)),
        h('td', {className: 'muted'}, (run.models[0] || run.agents[0] || '').split('/').pop()),
        h('td', {className: 'num'}, run.attempts), h('td', {className: 'num'}, run.targets),
        h('td', {}, h('div', {className: 'hunt-clamp', title: runOutcome(run)}, runOutcome(run))));
      if (!open) return main;
      const g = run.goal;
      return [main, h('tr', {className: 'hunt-run-more'}, h('td', {colspan: '7'}, h('dl', {className: 'hunt-kv'},
        g?.objective ? [h('dt', {}, 'Objective'), h('dd', {}, g.objective)] : null,
        g?.mode ? [h('dt', {}, 'Mode'), h('dd', {}, g.mode, g.pressure ? ` · ${g.pressure}` : '')] : null,
        g?.next_step ? [h('dt', {}, 'Next step'), h('dd', {}, g.next_step)] : null,
        g?.remaining ? [h('dt', {}, 'Remaining'), h('dd', {}, g.remaining)] : null,
        g?.skills?.length ? [h('dt', {}, 'Skills'), h('dd', {}, g.skills.map(s => h('span', {className: 'chip'}, s)))] : null,
        run.models.length ? [h('dt', {}, 'Models'), h('dd', {}, run.models.join(', '))] : null,
        run.agents.length ? [h('dt', {}, 'Agents'), h('dd', {}, run.agents.join(', '))] : null,
        run.transports.length ? [h('dt', {}, 'Transport'), h('dd', {}, run.transports.join(', '))] : null,
        run.classes.length ? [h('dt', {}, 'Classes recorded'), h('dd', {}, run.classes.join(', '))] : null,
        run.recent_outcomes.length ? [h('dt', {}, 'Latest outcomes'), h('dd', {}, h('ul', {}, run.recent_outcomes.map(o => h('li', {}, o))))] : null,
        run.first ? [h('dt', {}, 'Started'), h('dd', {}, run.first)] : null)))];
    });
    return section('Runs', d.runs_total, h('div', {className: 'hunt-scroll'}, h('table', {className: 'hunt-table'},
      h('thead', {}, h('tr', {}, ['Last', 'How', 'Run', 'Model', 'Tries', 'URLs', 'Outcome'].map(t => h('th', {}, t)))), h('tbody', {}, rows))),
      {icon: 'history', hint: 'how each run was done and how it ended; open a run for its goal, skills and outcomes'});
  }

  function looked(d) {
    const tab = view.query.tab;
    const tabs = h('div', {className: 'segmented', role: 'tablist'},
      [['urls', `URLs tried (${d.targets_total})`], ['coverage', `Coverage registry (${d.coverage_total})`]].map(([key, label]) =>
        h('a', {href: '#/hunt?' + buildQuery({...view.query, tab: key, t: ''}), role: 'tab', 'aria-selected': String(tab === key), className: tab === key ? 'active' : ''}, label)));
    let content;
    if (view.query.t) content = targetView();
    else if (tab === 'coverage') {
      content = d.coverage.length ? h('div', {className: 'hunt-scroll'}, h('table', {className: 'hunt-table'},
        h('thead', {}, h('tr', {}, ['Status', 'Surface', 'Reason / boundary', 'Updated'].map(t => h('th', {}, t)))),
        h('tbody', {}, d.coverage.map(c => h('tr', {dataset: {status: c.status}},
          h('td', {}, badge(COVERAGE_LABELS[c.status] || c.status, c.status === 'blocked' ? 'danger' : c.status === 'bounded_review' ? 'success' : c.status === 'in_progress' ? 'warning' : 'outline')),
          h('td', {}, h('code', {}, [c.host, c.surface_key].filter(Boolean).join(' ')), c.input_key ? h('div', {className: 'muted'}, c.input_key) : null),
          h('td', {}, c.reason || c.boundary || '', c.reopen_when ? h('div', {className: 'muted'}, 'Reopen when: ', c.reopen_when) : null),
          h('td', {className: 'muted'}, age(c.updated_at))))))) : empty('No coverage assessments in this class.');
    } else {
      content = d.targets.length ? h('div', {className: 'hunt-scroll'}, h('table', {className: 'hunt-table'},
        h('thead', {}, h('tr', {}, ['URL', 'Tries', 'Runs', 'Inputs', 'Payload families', 'Last outcome'].map(t => h('th', {}, t)))),
        h('tbody', {}, d.targets.map(t => h('tr', {},
          h('td', {}, h('a', {href: '#/hunt?' + buildQuery({...view.query, t: t.target}), className: 'hunt-mono'}, t.target)),
          h('td', {className: 'num'}, t.attempts), h('td', {className: 'num'}, t.runs),
          h('td', {className: 'muted'}, t.inputs.join(', ')), h('td', {className: 'muted'}, t.families.join(', ')),
          h('td', {}, h('div', {className: 'hunt-clamp', title: t.last_outcome || ''}, t.last_outcome || ''), t.last ? h('div', {className: 'muted'}, age(t.last)) : null)))))) : empty('No attempts in this class.');
    }
    const shown = tab === 'coverage' ? [d.coverage.length, d.coverage_total] : [d.targets.length, d.targets_total];
    return section('Where we looked', null, [tabs, content, !view.query.t && shown[0] < shown[1] ? h('p', {className: 'muted'}, `Showing ${shown[0]} of ${shown[1]}.`) : null],
      {icon: 'map-o', hint: 'open a URL for every attempt on it'});
  }

  function targetView() {
    const t = view.target;
    const back = h('a', {href: '#/hunt?' + buildQuery({...view.query, t: ''}), className: 'button sm ghost'}, icon('arrow-left'), ' All URLs');
    if (!t) return h('div', {}, back, h('p', {className: 'muted'}, 'Loading attempts…'));
    if (t.error) return h('div', {}, back, h('div', {className: 'message danger'}, t.error));
    return h('div', {className: 'hunt-target'}, h('div', {className: 'hunt-target-head'}, back, h('code', {}, t.target), h('span', {className: 'muted'}, `${t.attempts_total} attempts`)),
      t.map?.length ? h('div', {className: 'hunt-sub'}, h('h4', {}, 'MapStore entries for this URL'), h('ul', {className: 'hunt-list'}, t.map.map(e => h('li', {}, (e.tags || []).slice(0, 4).map(x => h('span', {className: 'chip'}, x)), ' ', e.title || e.path)))) : null,
      t.coverage?.length ? h('div', {className: 'hunt-sub'}, h('h4', {}, 'Coverage'), h('ul', {className: 'hunt-list'}, t.coverage.map(c => h('li', {}, badge(COVERAGE_LABELS[c.status] || c.status), ' ', h('code', {}, c.surface_key), c.reason ? ` · ${c.reason}` : '')))) : null,
      h('div', {className: 'hunt-scroll'}, h('table', {className: 'hunt-table hunt-attempts'},
        h('thead', {}, h('tr', {}, ['When', 'Input', 'Technique', 'Changed', 'Outcome', 'Run'].map(x => h('th', {}, x)))),
        h('tbody', {}, t.attempts.map(a => h('tr', {},
          h('td', {className: 'muted'}, age(a.timestamp)),
          h('td', {}, a.input_location || '', a.event_type ? h('div', {className: 'muted'}, a.event_type) : null),
          h('td', {}, a.payload_family || a.technique || '', a.payload ? h('pre', {className: 'hunt-payload'}, a.payload) : null),
          h('td', {}, a.variable_changed || ''),
          h('td', {}, a.outcome || '', a.stop_reason ? h('div', {className: 'muted'}, 'Stopped: ', a.stop_reason) : null, a.control_id ? h('div', {}, badge(`control ${a.control_id}`, 'outline')) : null),
          h('td', {className: 'muted hunt-mono'}, a.run_id || '', a.models?.[0] ? h('div', {}, a.models[0].split('/').pop()) : null)))))));
  }

  function findingsAndLeads(d) {
    return section('Findings and open leads', d.findings.length + d.leads.length, h('div', {className: 'hunt-two'},
      h('div', {}, h('h4', {}, 'Findings'), d.findings.length ? h('ul', {className: 'hunt-list'}, d.findings.map(f => h('li', {},
        badge(f.severity || '?', `sev sev-${str(f.severity).toLowerCase()}`), ' ', riskBadge(f), ' ', badge(f.group, f.group === 'confirmed' ? 'success' : 'outline'), ' ',
        h('a', {href: `#/programs/${encodeURIComponent(d.program)}/${encodeURIComponent(f.lane)}/findings/${encodeURIComponent(f.fid || '')}`}, f.title || f.fid),
        f.submission ? h('span', {className: 'muted'}, ` · ${f.submission}`) : null))) : empty('None in this class.')),
      h('div', {}, h('h4', {}, 'Open leads'), d.leads.length ? h('ul', {className: 'hunt-list'}, d.leads.slice(0, 40).map(l => h('li', {}, l.title || l.path,
        l.timestamp ? h('span', {className: 'muted'}, ` · ${age(l.timestamp)}`) : null))) : empty('None in this class.'))), {icon: 'flag'});
  }

  // ---- module --------------------------------------------------------------------------------------
  document.addEventListener('keydown', event => {
    if (event.key === 'Escape' && alive && view.query.full && !document.querySelector('.popover')) { event.preventDefault(); go({full: false}); }
  });
  // The Board's Refresh keeps this page on screen, so it reads who is hunting again here.
  window.addEventListener('board:refresh', () => { if (alive) loadSources(); });
  window.registerBoardModule?.({
    name: 'hunt',
    afterRender(context) {
      ctx = context;
      const onPage = context.state?.view === 'hunt' && !!document.getElementById('hunt-host');
      if (!onPage) { if (alive) { alive = false; clearInterval(timer); document.body.classList.remove('hunt-full-open'); } return; }
      const fresh = !alive;
      alive = true;
      const query = parseQuery(context.state.huntQuery || '');
      const before = view.query;
      view.query = query;
      if (fresh) {
        timer = setInterval(() => { if (!document.hidden) loadSources(); }, 30000);
        loadSources();
        if (query.set) load();
        paint();
        return;
      }
      const setChanged = JSON.stringify(currentSet()) !== view.loadedKey;
      if (setChanged) load();
      else if (before.p !== query.p || before.c !== query.c || before.t !== query.t) { paint(); loadDetail(); }
      else paint();
    },
  });
})(typeof window !== 'undefined' ? window : globalThis);
