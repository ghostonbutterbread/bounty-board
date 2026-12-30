/* Agents page (feat/board-agents-page, route #/agents).
 *
 * Report agents: every agent the terminal service started for a report (running, waiting, exited) and every
 * saved conversation ("Stopped": after a restart, Stop or an exit), from GET /api/agents/sandbox. Each row:
 * Ryu's name (editable), the report (link), status, model / reasoning / mode chips (a running agent restarts
 * with --continue, a stopped one resumes with them), and Open, Resume, Stop, Clean up.
 * New agent: one form with the Sandbox slider of the report's Agent menu. On, it picks a report and starts
 * the report agent in its sandbox; off, a Herdr agent in the lane's folder on Hoster.
 * Agents on Hoster: Herdr agents (GET /api/agents/active?all=1) with a Board name (POST /api/agents/label);
 * they are real sessions on Hoster, so this page never stops or removes them.
 *
 * Every string from the service is set with textContent. Uses the report agent module's confirm dialog and
 * its one-shot "open the Agent tab" key when it opens a report.
 */
(() => {
  'use strict';
  const RANK = {working: 0, starting: 0, waiting: 1, exited: 2, stopped: 3};
  const STATE = {starting: 'Starting', working: 'Working', waiting: 'Waiting for you', exited: 'Exited', stopped: 'Stopped'};
  const LIVE = new Set(['starting', 'working', 'waiting']);
  const KIND = {claude: 'Claude', omp: 'OMP', codex: 'Codex', opencode: 'OpenCode'};
  const PERM_SHORT = {ask: 'Asks first', auto: 'Auto mode', bypass: 'No permission checks'};
  const NAME_MAX = 80;
  // Control, bidi and invisible characters (code points, so no tool can rewrite the pattern).
  const BAD_RANGES = [[0x00, 0x1f], [0x7f, 0x9f], [0xad, 0xad], [0x61c, 0x61c], [0x200b, 0x200f], [0x202a, 0x202e], [0x2060, 0x2069], [0xfeff, 0xfeff]];
  const UNSAFE = {test: text => [...String(text)].some(ch => { const c = ch.codePointAt(0); return BAD_RANGES.some(([a, b]) => c >= a && c <= b); })};

  let ctx = null, base = null, timer = null, alive = false;
  const view = {config: null, status: null, sandbox: null, herdr: null, error: '', herdrError: '', editing: null, draft: '', busy: new Set(), choices: new Map(),
    spawn: {open: false, laneKey: '', kind: 'claude', name: '', prompt: '', path: '', reports: null, reportsFor: '', reportsError: '', busy: false, error: ''}};
  const SPAWN_KINDS = ['claude', 'codex', 'omp', 'opencode'];
  const SPAWN_NAME_RE = /^[a-z][a-z0-9_-]{0,31}$/;
  const SPAWN_PROMPT_MAX = 8 * 1024;
  const SPAWN_BAD_RANGES = [[0x00, 0x08], [0x0b, 0x1f], [0x7f, 0x9f], [0xad, 0xad], [0x61c, 0x61c], [0x200b, 0x200f], [0x202a, 0x202e], [0x2060, 0x2069], [0xfeff, 0xfeff], [0x2028, 0x2029]];
  const spawnUnsafe = text => [...String(text)].some(ch => { const c = ch.codePointAt(0); return SPAWN_BAD_RANGES.some(([a, b]) => c >= a && c <= b); });

  function h(tag, props = {}, ...children) {
    const node = document.createElement(tag);
    for (const [key, value] of Object.entries(props)) {
      if (value == null || value === false) continue;
      if (key === 'text') node.textContent = value;
      else if (key === 'value') node.value = value;
      else if (key === 'className') node.className = value;
      else if (key === 'dataset') Object.assign(node.dataset, value);
      else if (key.startsWith('on') && typeof value === 'function') node.addEventListener(key.slice(2), value);
      else if (key in node && typeof value !== 'string') node[key] = value;
      else node.setAttribute(key, value === true ? '' : value);
    }
    for (const child of children.flat()) if (child != null && child !== false) node.append(child);
    return node;
  }
  const icon = name => h('i', {className: `fa fa-${name}`, 'aria-hidden': 'true'});
  const ago = seconds => {
    if (!seconds) return '';
    const s = Math.max(0, Math.round(Date.now() / 1000 - seconds));
    return s < 60 ? 'under a minute ago' : s < 3600 ? `${Math.floor(s / 60)} min ago` : s < 86400 ? `${Math.floor(s / 3600)} h ago` : `${Math.floor(s / 86400)} d ago`;
  };
  const toast = (text, tone, timeout) => window.BoardUI?.toast?.(text, tone, {timeout: timeout || 4000});
  const keyOf = s => JSON.stringify([s.family, s.program, s.lane, s.path]);
  const cliOf = id => view.config?.clis?.find(c => c.id === id) || null;
  const modelLabel = (m, cli) => cliOf(cli)?.model_labels?.[m] || m || '';
  const effortLabel = e => view.config?.effort_levels?.find(x => x.id === e)?.label || e || '';

  async function api(path, body) {
    const options = body
      ? {method: 'POST', credentials: 'same-origin', headers: {'Content-Type': 'application/json', 'X-Requested-With': 'Bounty-Board'}, body: JSON.stringify(body)}
      : {credentials: 'same-origin', cache: 'no-store'};
    const response = await fetch(base + path, {...options, signal: AbortSignal.timeout(body ? 90000 : 20000)});
    let data = null;
    try { data = await response.json(); } catch {}
    if (!response.ok) { const error = new Error(data?.message || `Request failed (${response.status})`); error.status = response.status; error.code = data?.error; throw error; }
    return data || {};
  }
  function confirmDialog(options) {
    const fn = window.BoardReportAgent?.confirm;
    return fn ? fn(options) : Promise.resolve(window.confirm(options.title));
  }

  // -- loading --------------------------------------------------------------------------------
  async function load() {
    if (!base || !alive) return;
    try {
      const [config, status, sandbox] = await Promise.all([api('api/agent/config'), api('api/status').catch(() => null), api('api/agents/sandbox')]);
      Object.assign(view, {config, status, sandbox, error: ''});
    } catch (error) {
      view.error = error.status === 401 ? 'Sign in to the terminal to see the agents.' : `The terminal service is not reachable (${error.message}).`;
    }
    if (view.status?.agent_connect) {
      try { view.herdr = await api('api/agents/active?all=1'); view.herdrError = ''; }
      catch (error) { view.herdrError = error.message || 'Herdr did not answer.'; }
    } else view.herdr = null;
    paint();
  }
  function schedule() {
    clearTimeout(timer);
    if (!alive) return;
    timer = setTimeout(async () => { if (!document.hidden && !view.editing && !view.spawn.open) await load(); schedule(); }, 5000);
  }

  // -- painting -------------------------------------------------------------------------------
  function paint() {
    const host = document.getElementById('agents-host');
    if (!host || !alive) return;
    if (!base) { host.replaceChildren(h('div', {className: 'panel state', text: 'The sandbox terminal is not enabled on this Board, so there are no report agents.'})); return; }
    const focused = document.activeElement && host.contains(document.activeElement) ? document.activeElement : null;
    const keep = focused?.dataset?.agKeep || null, caret = focused && 'selectionStart' in focused ? [focused.selectionStart, focused.selectionEnd] : null;
    host.replaceChildren(...[spawnPanel(), sandboxPanel(), herdrPanel()].filter(Boolean));
    if (keep) { const again = host.querySelector(`[data-ag-keep="${CSS.escape(keep)}"]`); if (again) { again.focus({preventScroll: true}); if (caret) try { again.setSelectionRange(...caret); } catch {} } }
  }

  function sandboxPanel() {
    const items = view.sandbox?.agents || [];
    const head = h('div', {className: 'blockhead'},
      h('div', {}, h('h2', {text: 'Report agents'}),
        h('p', {className: 'hint', text: 'Started from a report, in its sandbox. A restart keeps the conversation: Resume continues it.'})),
      h('div', {className: 'ag-tools'},
        h('button', {type: 'button', className: 'button sm subtle', dataset: {agRefresh: ''}, onclick: () => load()}, icon('refresh'), ' Refresh'),
        h('button', {type: 'button', className: 'button sm danger-button', dataset: {agCleanupAll: ''}, disabled: !items.length,
          onclick: async () => { if (await window.BoardReportAgent?.cleanupAll?.()) load(); }}, 'Clean up all')));
    let body;
    if (view.error) body = h('p', {className: 'hint ra-error', text: view.error});
    else if (!view.sandbox) body = h('p', {className: 'hint', text: 'Loading...'});
    else if (view.sandbox.enabled === false) body = h('p', {className: 'hint', text: 'The report agent is off on this Board (terminal service flag --report-agent).'});
    else if (!items.length) body = h('p', {className: 'hint', dataset: {agEmpty: ''}, text: 'No report agents. Start one from a report\'s Agent button.'});
    else body = h('ul', {className: 'ag-list', dataset: {agSandbox: ''}}, [...items].sort((a, b) => (RANK[a.state] ?? 4) - (RANK[b.state] ?? 4)).map(sandboxRow));
    return h('section', {className: 'panel panel-pad ag-panel'}, head, body);
  }

  function nameCell(id, name, fallback, save) {
    if (view.editing === id) {
      // The draft survives repaints (a refresh that lands while typing must not reset the field).
      const input = h('input', {type: 'text', className: 'ag-name-input', value: view.draft, maxlength: String(NAME_MAX), 'aria-label': 'Name', spellcheck: 'false', autocomplete: 'off', dataset: {agKeep: `name-${id}`},
        oninput: event => { view.draft = event.target.value; },
        onkeydown: event => { if (event.key === 'Enter') { event.preventDefault(); commit(); } else if (event.key === 'Escape') { event.preventDefault(); view.editing = null; paint(); } }});
      const commit = async () => {
        const value = view.draft.trim();
        if (value.length > NAME_MAX || UNSAFE.test(value)) { toast('A name is plain text of at most 80 characters.', 'warning'); return; }
        view.editing = null;
        try { await save(value); toast(value ? `Named "${value}".` : 'Name removed.', 'success', 2500); }
        catch (error) { toast(`Not renamed: ${error.message}`, 'warning', 8000); }
        load();
      };
      if (view.focusedEdit !== id) { view.focusedEdit = id; queueMicrotask(() => { input.focus(); input.select(); }); }
      return h('span', {className: 'ag-name editing'}, input,
        h('button', {type: 'button', className: 'button sm primary', dataset: {agNameSave: id}, onclick: commit}, 'Save'),
        h('button', {type: 'button', className: 'button sm ghost', onclick: () => { view.editing = null; paint(); }}, 'Cancel'));
    }
    return h('span', {className: 'ag-name'},
      h('span', {className: `ag-title${name ? '' : ' unnamed'}`, text: name || fallback, title: name || fallback}),
      h('button', {type: 'button', className: 'button sm ghost icon-only ag-rename', dataset: {agRename: id}, 'aria-label': 'Rename', title: 'Rename',
        onclick: () => { view.editing = id; view.draft = name; view.focusedEdit = null; paint(); }}, icon('pencil')));
  }

  function chips(item, id) {
    const spec = cliOf(item.cli);
    const wrap = h('span', {className: 'ra-live-controls'}, h('span', {className: 'ra-chip-static', text: spec?.label || item.cli || 'Agent'}));
    if (!spec || !item.model) return wrap;
    const live = LIVE.has(item.state);
    const choice = view.choices.get(id) || {};
    const busy = view.busy.has(id);
    const current = field => choice[field] ?? item[field];
    const chip = (field, label, values, text) => h('select', {name: `ag-${field}`, className: 'ra-chip-select', 'aria-label': label, disabled: busy,
      title: live ? `${label}: pick another to restart the agent with it (it keeps the conversation)` : `${label} when it resumes`,
      dataset: {mode: field === 'permissions' ? current(field) : null, agField: field},
      onchange: event => live ? reconfigure(item, id, field, event.target.value) : (view.choices.set(id, {...choice, [field]: event.target.value}), paint())},
    values.map(value => h('option', {value, selected: value === current(field)}, text(value))));
    const models = [...(spec.models || [])];
    if (!models.includes(current('model'))) models.push(current('model'));
    wrap.append(chip('model', 'Model', models, m => modelLabel(m, item.cli)));
    if ((spec.efforts || []).length && item.effort) wrap.append(chip('effort', 'Reasoning', spec.efforts, e => `${effortLabel(e)} reasoning`));
    wrap.append(chip('permissions', 'Permissions', spec.permissions || ['ask'], m => PERM_SHORT[m] || m));
    return wrap;
  }

  function reportHref(sel) {
    return ctx?.hrefFor ? ctx.hrefFor({program: `${sel.family}/${sel.program}`, lane: sel.lane, section: 'reports', report: sel.path})
      : `#/programs/${encodeURIComponent(`${sel.family}/${sel.program}`)}/${encodeURIComponent(sel.lane)}/reports/${encodeURIComponent(sel.path)}`;
  }
  function openReport(sel) {
    try { sessionStorage.setItem(window.BoardReportAgent?.openAgentKey || 'bounty-board-open-agent:v1', keyOf(sel)); } catch {}
    location.hash = reportHref(sel);
  }

  function sandboxRow(item) {
    const sel = item.selector, id = keyOf(sel);
    const live = LIVE.has(item.state), busy = view.busy.has(id);
    const file = sel.path.split('/').pop();
    const when = live ? (item.started ? `Started ${ago(item.started)}` : '') : item.updated ? `Last active ${ago(item.updated)}` : '';
    const actions = [];
    if (live) {
      actions.push(h('button', {type: 'button', className: 'button sm primary', dataset: {agOpen: id}, onclick: () => openReport(sel)}, icon('terminal'), ' Open'));
      actions.push(h('button', {type: 'button', className: 'button sm subtle', dataset: {agStop: id}, disabled: busy, onclick: () => stop(item, id)}, 'Stop'));
    } else {
      if (item.saved) actions.push(h('button', {type: 'button', className: 'button sm primary', dataset: {agResume: id}, disabled: busy, onclick: () => resume(item, id)}, icon('play'), busy ? ' Resuming' : ' Resume'));
      actions.push(h('a', {className: 'button sm subtle', href: reportHref(sel), dataset: {agReport: id}}, 'Report'));
    }
    actions.push(h('button', {type: 'button', className: 'button sm ghost ag-clean', dataset: {agClean: id}, disabled: busy, title: 'Stop it and clear its saved conversation',
      onclick: () => forget(item, id)}, 'Clean up'));
    return h('li', {className: 'ag-row', dataset: {agRow: id, agState: item.state}},
      h('div', {className: 'ag-main'},
        nameCell(`s:${id}`, item.name || '', file, name => api('api/agent/rename', {selector: sel, name})),
        h('a', {className: 'ag-sub', href: reportHref(sel), title: `${sel.family}/${sel.program}/${sel.lane}/reports/${sel.path}`, text: `${sel.program} / ${sel.lane} / ${sel.path}`})),
      h('div', {className: 'ag-meta'},
        h('span', {className: 'ra-pill', dataset: {state: item.state === 'stopped' ? 'exited' : item.state}}, h('span', {className: 'ra-dot', 'aria-hidden': 'true'}), STATE[item.state] || item.state),
        chips(item, id),
        when ? h('span', {className: 'hint ag-when', text: when}) : null),
      h('div', {className: 'ag-actions'}, actions));
  }

  async function act(id, run) {
    view.busy.add(id); paint();
    try { await run(); } finally { view.busy.delete(id); await load(); }
  }
  function reconfigure(item, id, field, value) {
    const label = field === 'model' ? modelLabel(value, item.cli) : field === 'effort' ? `${effortLabel(value)} reasoning` : PERM_SHORT[value];
    return act(id, async () => {
      if (item.state === 'working' || value === 'bypass') {
        const ok = await confirmDialog({title: `Switch the agent to ${label}?`, confirm: 'Restart with it', id: 'ag-reconfigure',
          lines: ['It restarts and continues the same conversation (claude --continue).', ...(item.state === 'working' ? ['It is working right now: the current step stops.'] : [])]});
        if (!ok) return;
      }
      try { await api('api/agent/reconfigure', {selector: item.selector, [field]: value}); toast(`Agent restarted: ${label}.`, 'success', 3000); }
      catch (error) { toast(`Not changed: ${error.message}`, 'warning', 8000); }
    });
  }
  function resume(item, id) {
    return act(id, async () => {
      const body = {selector: item.selector};
      for (const [field, value] of Object.entries(view.choices.get(id) || {})) if (value !== item[field]) body[field] = value;
      try { await api('api/agent/resume', body); view.choices.delete(id); toast('Agent resumed. Open it from its row.', 'success', 3000); }
      catch (error) { toast(`Not resumed: ${error.message}`, 'warning', 10000); }
    });
  }
  function stop(item, id) {
    return act(id, async () => {
      const ok = await confirmDialog({title: 'Stop the agent?', confirm: 'Stop agent', id: 'ag-stop',
        lines: ['It stops now, even in the middle of a step.', 'Its conversation is saved: Resume continues it.']});
      if (!ok) return;
      try { await api('api/agent/stop', {selector: item.selector}); } catch (error) { toast(`Not stopped: ${error.message}`, 'warning', 8000); }
    });
  }
  function forget(item, id) {
    return act(id, async () => {
      const ok = await confirmDialog({title: 'Clean up this agent?', confirm: 'Clean up', id: 'ag-forget',
        lines: ['It stops (if running) and its saved conversation is cleared; it cannot be resumed.', 'Its /work folder (scratch files and installed tools) goes too, unless the sandbox is still up. Files in the report folder stay.']});
      if (!ok) return;
      try { await api('api/agent/forget', {selector: item.selector}); toast('Agent cleaned up.', 'success', 2500); }
      catch (error) { toast(`Not cleaned up: ${error.message}`, 'warning', 8000); }
    });
  }

  function spawnLanes() {
    const out = [];
    const programs = ctx?.programs ? ctx.programs() : (ctx?.state?.data?.programs || []);
    for (const p of programs) {
      const family = p.family, program = p.name || String(p.id || '').split('/').slice(1).join('/');
      if (!family || !program) continue;
      for (const lane of (p.lanes || [])) {
        if (!lane?.name) continue;
        out.push({key: JSON.stringify([family, program, lane.name]), label: `${family} / ${program} / ${lane.name}`, lane: {family, program, lane: lane.name}});
      }
    }
    out.sort((a, b) => a.label.localeCompare(b.label));
    return out;
  }
  // The reports of the picked lane, newest first (the Recent page's list), for a sandbox agent.
  async function loadLaneReports(lane) {
    const key = lane.key;
    Object.assign(view.spawn, {reportsFor: key, reports: null, reportsError: ''});
    try {
      const params = new URLSearchParams({program: `${lane.lane.family}/${lane.lane.program}`, lane: lane.lane.lane, limit: '200'});
      const response = await fetch(`/api/recent-reports?${params}`, {cache: 'no-store', signal: AbortSignal.timeout(20000)});
      if (!response.ok) throw new Error(`Request failed (${response.status})`);
      const body = await response.json();
      if (view.spawn.reportsFor !== key) return;
      view.spawn.reports = (body.items || []).filter(item => typeof item.path === 'string' && item.path.includes('/'))   // a sandbox needs a finding folder
        .map(item => ({path: item.path, label: item.title ? `${item.title} (${item.path.split('/')[0]})` : item.path}));
    } catch (error) { if (view.spawn.reportsFor === key) { view.spawn.reports = []; view.spawn.reportsError = `The reports of this lane could not be listed (${error.message}).`; } }
    if (alive && view.spawn.open) paint();
  }
  const canSandbox = () => view.config?.enabled === true;
  const canHoster = () => view.status?.agent_spawn === true;
  const spawnSandboxed = () => canSandbox() && (!canHoster() || window.BoardReportAgent?.wantsSandbox?.() !== false);
  function spawnPanel() {
    if (!base || (!canSandbox() && !canHoster() && !(view.status?.agent_connect && view.status.agent_spawn === false))) return null;
    const allowed = canSandbox() || canHoster();
    return h('section', {className: 'panel panel-pad ag-panel'},
      h('div', {className: 'blockhead'},
        h('div', {}, h('h2', {text: 'New agent'}), h('p', {className: 'hint', text: 'In a report\'s sandbox, or straight on Hoster in a lane.'})),
        allowed ? h('div', {className: 'ag-tools'}, h('button', {type: 'button', className: `button sm ${view.spawn.open ? 'subtle' : 'primary'}`, dataset: {agSpawnOpen: ''}, 'aria-expanded': String(view.spawn.open),
          onclick: () => { view.spawn.open = !view.spawn.open; view.spawn.error = ''; paint(); if (view.spawn.open) document.querySelector('[data-ag-spawn-form] input, [data-ag-spawn-form] select')?.focus({preventScroll: true}); }},
          icon(view.spawn.open ? 'times' : 'plus'), view.spawn.open ? ' Close' : ' Spawn agent')) : null),
      view.status?.agent_connect && view.status.agent_spawn === false
        ? h('p', {className: 'hint', dataset: {agSpawnOff: ''}, text: 'Spawning agents on Hoster is only allowed from localhost or Tailscale addresses.'}) : null,
      allowed && view.spawn.open ? spawnForm() : null);
  }
  function spawnForm() {
    const lanes = spawnLanes(), sandboxed = spawnSandboxed();
    if (!view.spawn.laneKey || !lanes.some(l => l.key === view.spawn.laneKey)) view.spawn.laneKey = lanes[0]?.key || '';
    const lane = lanes.find(l => l.key === view.spawn.laneKey);
    if (sandboxed && lane && view.spawn.reportsFor !== lane.key) loadLaneReports(lane);
    const reports = view.spawn.reports || [];
    if (!reports.some(r => r.path === view.spawn.path)) view.spawn.path = reports[0]?.path || '';
    const slider = canSandbox() && canHoster() ? h('label', {className: 'ra-switch', dataset: {agSandbox: sandboxed ? 'on' : 'off'}},
      h('input', {type: 'checkbox', role: 'switch', name: 'ag-sandbox', className: 'set-switch', checked: sandboxed, dataset: {agKeep: 'spawn-sandbox'},
        onchange: event => { window.BoardReportAgent?.setWantsSandbox?.(event.target.checked); view.spawn.error = ''; paint(); }}),
      h('span', {className: 'ra-switch-text'}, h('span', {className: 'ra-switch-name', text: 'Sandbox'}),
        h('span', {className: 'hint', text: sandboxed ? 'Isolated, with browsers and tools. It has the report you pick.' : 'Straight on Hoster, in the lane\'s folder.'}))) : null;
    const laneSelect = h('select', {name: 'ag-spawn-lane', dataset: {agKeep: 'spawn-lane'}, disabled: !lanes.length,
      onchange: event => { view.spawn.laneKey = event.target.value; view.spawn.error = ''; paint(); }},
      lanes.map(l => h('option', {value: l.key, selected: l.key === view.spawn.laneKey}, l.label)));
    const reportSelect = h('select', {name: 'ag-spawn-report', dataset: {agKeep: 'spawn-report'}, disabled: !reports.length,
      onchange: event => { view.spawn.path = event.target.value; view.spawn.error = ''; refresh(); }},
      reports.length ? reports.map(r => h('option', {value: r.path, selected: r.path === view.spawn.path}, r.label))
        : h('option', {value: ''}, view.spawn.reports ? 'No reports in finding folders here' : 'Loading...'));
    const kindSelect = h('select', {name: 'ag-spawn-kind', dataset: {agKeep: 'spawn-kind'},
      onchange: event => { view.spawn.kind = event.target.value; view.spawn.error = ''; refresh(); }},
      SPAWN_KINDS.map(id => h('option', {value: id, selected: id === (view.spawn.kind || 'claude')}, KIND[id] || id)));
    const nameInput = h('input', {type: 'text', name: 'ag-spawn-name', value: view.spawn.name, maxlength: '32', placeholder: 'Optional',
      spellcheck: 'false', autocomplete: 'off', dataset: {agKeep: 'spawn-name'}, 'aria-label': 'Agent name',
      oninput: event => { view.spawn.name = event.target.value; refresh(); }});
    const promptArea = h('textarea', {name: 'ag-spawn-prompt', rows: 2, placeholder: 'Empty: it starts and waits for you', dataset: {agKeep: 'spawn-prompt'},
      'aria-label': 'First prompt (optional)', oninput: event => { view.spawn.prompt = event.target.value; refresh(); }});
    promptArea.value = view.spawn.prompt;
    const hint = h('p', {className: 'hint', dataset: {agSpawnHint: ''}, role: 'status'});
    const spawnBtn = h('button', {type: 'button', className: 'button sm primary', dataset: {agSpawn: ''}, onclick: () => doSpawn()}, icon('play'), ' Spawn');
    const cancel = h('button', {type: 'button', className: 'button sm ghost', onclick: () => { view.spawn.open = false; view.spawn.error = ''; paint(); document.querySelector('[data-ag-spawn-open]')?.focus({preventScroll: true}); }}, 'Cancel');
    const field = (label, control, size = '') => h('label', {className: `ag-field${size}`}, h('span', {className: 'ag-field-label', text: label}), control);
    const form = h('div', {className: 'ag-spawn', role: 'form', 'aria-label': 'Spawn an agent', dataset: {agSpawnForm: ''}},
      slider, field('Lane', laneSelect),
      sandboxed ? field('Report', reportSelect) : [field('Agent', kindSelect, ' ag-field-small'), field('Name', nameInput, ' ag-field-small')],
      field('First prompt (optional)', promptArea, ' ag-field-wide'),
      hint,
      h('div', {className: 'ag-spawn-actions'},
        h('span', {className: 'hint', text: sandboxed ? 'Uses the default agent from Settings and opens the report.' : 'Open a report in the lane to connect.'}), cancel, spawnBtn));
    function problem() {
      const name = sandboxed ? '' : view.spawn.name.trim();
      if (sandboxed && view.spawn.reportsError) return {bad: true, text: view.spawn.reportsError};
      if (name && !SPAWN_NAME_RE.test(name)) return {bad: true, text: 'A name is 1-32 lowercase letters, digits, dashes or underscores, starting with a letter.'};
      const prompt = view.spawn.prompt.replace(/\r\n?/g, '\n');
      if (prompt.trim()) {
        if (spawnUnsafe(prompt)) return {bad: true, text: 'The first prompt contains control or invisible characters.'};
        if (new TextEncoder().encode(prompt).length > SPAWN_PROMPT_MAX) return {bad: true, text: 'The first prompt is too long (8 KiB at most).'};
      }
      return {bad: false, text: ''};
    }
    function refresh() {
      const p = problem();
      hint.textContent = view.spawn.error || p.text;
      hint.dataset.tone = view.spawn.error || p.bad ? 'warn' : '';
      spawnBtn.disabled = view.spawn.busy || p.bad || !lanes.length || (sandboxed && !view.spawn.path);
      spawnBtn.lastChild.textContent = view.spawn.busy ? ' Spawning' : ' Spawn';
    }
    async function doSpawn() {
      if (view.spawn.busy || problem().bad) return;
      if (!lane) { view.spawn.error = 'Pick a lane.'; refresh(); return; }
      if (sandboxed) return startSandboxed(lane);
      view.spawn.busy = true; view.spawn.error = ''; refresh();
      const body = {lane: lane.lane, kind: SPAWN_KINDS.includes(view.spawn.kind) ? view.spawn.kind : 'claude'};
      const name = view.spawn.name.trim();
      if (name) body.name = name;
      const prompt = view.spawn.prompt.replace(/\r\n?/g, '\n');
      if (prompt.trim()) body.prompt = prompt;
      try {
        const result = await api('api/agents/spawn', body);
        view.spawn.open = false; view.spawn.busy = false; view.spawn.error = '';
        view.spawn.name = ''; view.spawn.prompt = ''; view.spawn.kind = 'claude';
        if (result.warning) toast(result.warning, 'warning', 8000);
        else toast(`Agent spawned in Herdr: ${result.workspace}, tab ${result.tab}.`, 'success', 5000);
        await load();
      } catch (error) {
        view.spawn.busy = false; view.spawn.error = error.message || 'The agent could not be spawned.';
        refresh();
      }
    }
    async function startSandboxed(lane) {
      const prompt = view.spawn.prompt.replace(/\r\n?/g, '\n'), sel = {...lane.lane, path: view.spawn.path};
      view.spawn.busy = true; view.spawn.error = ''; refresh();
      try {
        await api('api/agent/start', {selector: sel, task: prompt.trim() ? {kind: 'ask', text: prompt} : {kind: 'ready'}});
        Object.assign(view.spawn, {open: false, busy: false, prompt: ''});
        openReport(sel);
      } catch (error) {
        view.spawn.busy = false;
        if (error.code === 'agent_running') { openReport(sel); return; }
        view.spawn.error = error.message || 'The agent could not be started.';
        refresh();
      }
    }
    refresh();
    return form;
  }
  function herdrPanel() {
    const head = h('div', {className: 'blockhead'},
      h('div', {}, h('h2', {text: 'Agents on Hoster'}),
        h('p', {className: 'hint', text: 'Real Herdr sessions, outside any sandbox. Names are kept in the Board; the agents themselves are never stopped from here. Connect to one from a report\'s Agent button.'})));
    const parts = [head];
    let body;
    if (!view.status?.agent_connect) body = h('p', {className: 'hint', dataset: {agHerdrOff: ''}, text: 'Connecting to running agents is off on this Board (terminal service flag --agent-connect).'});
    else if (view.herdrError) body = h('p', {className: 'hint ra-error', text: view.herdrError});
    else if (!view.herdr) body = h('p', {className: 'hint', text: 'Loading...'});
    else if (!(view.herdr.agents || []).length) body = h('p', {className: 'hint', text: 'No agents are running on Hoster.'});
    else body = h('ul', {className: 'ag-list', dataset: {agHerdr: ''}}, view.herdr.agents.map(herdrRow));
    return h('section', {className: 'panel panel-pad ag-panel'}, ...parts, body);
  }
  function herdrRow(item) {
    const id = `h:${item.terminal_id}`;
    const where = item.cwd_relative == null ? 'outside Shared' : item.cwd_relative || '.';
    return h('li', {className: 'ag-row', dataset: {agHerdrRow: item.terminal_id || ''}},
      h('div', {className: 'ag-main'},
        nameCell(id, item.label || '', item.title || item.pane_id || 'Untitled agent',
          name => api('api/agents/label', {terminal_id: item.terminal_id, name})),
        h('span', {className: 'ag-sub', title: where, text: item.label ? `${item.title || ''} · ${where}` : where})),
      h('div', {className: 'ag-meta'},
        item.unsafe_chars ? h('span', {className: 'badge warning', title: 'Shown escaped: the original text has control or invisible characters.'}, 'escaped') : null,
        h('span', {className: 'badge outline', text: KIND[item.agent] || item.agent || 'Agent'}),
        h('span', {className: 'badge', dataset: {agentStatus: item.status || ''}, text: item.status || 'unknown'}),
        h('span', {className: 'hint ag-when', text: item.pane_id || ''})),
      h('div', {className: 'ag-actions'}));
  }

  window.registerBoardModule?.({
    name: 'agents',
    afterRender(context) {
      ctx = context;
      const nextBase = context.state?.data?.capabilities?.terminal_url || null;
      const onPage = context.state?.view === 'agents' && !!document.getElementById('agents-host');
      if (nextBase !== base) { base = nextBase; view.config = view.sandbox = view.herdr = null; view.spawn.open = false; view.spawn.error = ''; view.spawn.busy = false; }
      if (!onPage) { if (alive) { alive = false; clearTimeout(timer); view.editing = null; } return; }
      const fresh = !alive;
      alive = true;
      if (fresh) { load().then(schedule); } else paint();
    },
  });
  document.addEventListener('visibilitychange', () => { if (!document.hidden && alive) load(); });
  // The Board's Refresh keeps this page on screen, so it lists the agents again here.
  window.addEventListener('board:refresh', () => { if (alive) load(); });
})();
