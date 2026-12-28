/* Ledger actions module (feat/board-ledger-actions).
 *
 * Adds the ledger actions to the Findings view: items in the row menu (change
 * class, record submission state, move to Gadgets/MapStore), drag-and-drop
 * onto the Gadgets/MapStore section tabs, an Add finding form, and bulk class
 * review from the dashboard class breakdown.
 *
 * Integration (feat/board-workspace-integrated): sorting (severity rank and
 * first/last seen dates), the first-seen filter, severity option labels, the
 * Add finding button and the Reclassify button in expanded class rows live in
 * app.js. This module contributes menu items via
 * BoardUI.registerFindingActions, opens the dialogs, and handles drag and drop
 * using the redesign's [data-drop-target] / .drop-active / .dragging-finding hooks.
 *
 * Every write goes through a backend endpoint that runs a supported BBH
 * command. Unsupported actions stay visible but disabled with a reason; this
 * module never simulates a successful write.
 */
(() => {
  'use strict';
  const SEVERITY_ORDER = ['EXCEPTIONAL', 'CRITICAL', 'HIGH', 'MEDIUM', 'LOW', 'INFO', 'N/A', 'UNKNOWN'];
  const SEVERITY_ALIASES = {INFORMATIONAL: 'INFO', NA: 'N/A', 'N/A': 'N/A', NONE: 'N/A', 'NOT APPLICABLE': 'N/A'};
  const SEVERITY_LABELS = {INFO: 'Informational (INFO)', 'N/A': 'N/A', UNKNOWN: 'Unknown'};
  const CLASS_PATTERN = /^[a-z0-9][a-z0-9_.-]{0,99}$/;
  const STATE_LABELS = {not_submitted: 'Not submitted', submitted: 'Submitted', dropped: 'Dropped'};
  const RESULT_LABELS = {valid: 'Valid', duplicate: 'Duplicate'};
  const DESTINATIONS = {gadgets: 'Gadgets', map: 'MapStore'};
  let ctx = null;
  let busy = false;

  const severityKey = value => {
    const text = String(value ?? '').trim().toUpperCase();
    if (!text) return 'UNKNOWN';
    const key = SEVERITY_ALIASES[text] || text;
    return SEVERITY_ORDER.includes(key) ? key : 'UNKNOWN';
  };
  const severityRank = value => SEVERITY_ORDER.indexOf(severityKey(value));
  // After a verified write the server returns {fid: [oldRevision, newRevision]}
  // for entries its write left unchanged (BBH rewrites the whole ledger file).
  // Roll a sibling row forward only if it holds exactly the old revision.
  function rebase(row, revisions) {
    if (!row || !revisions || typeof revisions !== 'object' || !ctx) return;
    const lane = ctx.programs().flatMap(p => Array.isArray(p.lanes) ? p.lanes : []).find(l => Array.isArray(l.findings) && l.findings.includes(row));
    for (const other of lane?.findings || []) {
      const pair = revisions[other.id];
      if (other !== row && Array.isArray(pair) && pair.length === 2 && pair[0] === other.metadata_revision && /^[a-f0-9]{64}$/.test(pair[1])) other.metadata_revision = pair[1];
    }
  }
  // Consumed by app.js metadata edit flows (inline severity/class/status and
  // severity rationale) so untouched sibling rows stay writable.
  window.BoardFindingView = {rebase};

  // ---------------------------------------------------------------- helpers
  const el = (tag, attrs = {}, ...children) => {
    const node = document.createElement(tag);
    for (const [key, value] of Object.entries(attrs)) {
      if (value === false || value == null) continue;
      if (key === 'text') node.textContent = value;
      else if (key === 'className') node.className = value;
      else node.setAttribute(key, value === true ? '' : String(value));
    }
    for (const child of children.flat()) if (child != null) node.append(child);
    return node;
  };
  const caps = () => ctx?.state?.data?.capabilities?.ledger_actions || null;
  const metadataCap = () => ctx?.api?.capability(ctx.state.data, 'findingMetadata');
  const classWritable = () => !!metadataCap()?.textFields?.includes('class');
  const rootInstance = () => /^[a-f0-9]{64}$/.test(ctx?.state?.data?.root_instance || '') ? ctx.state.data.root_instance : null;
  const failure = error => ({
    finding_changed: 'Conflict: the finding changed since it was loaded. Refresh and review before retrying.',
    root_changed: 'Conflict: the source root changed. Refresh before retrying.',
    finding_not_found: 'The finding is no longer available. Refresh.',
    not_added: 'BBH did not add a new finding; it may match an existing one. Refresh and review.',
    writer_unavailable: 'The BBH writer is unavailable. Refresh before retrying.',
    reclassify_unsupported: 'Not supported by BBH yet.',
    already_reclassified: 'A MapStore entry for this finding already exists. Refresh and review it.',
    unsafe_writer_tree: 'The source tree is not safe for the writer. Refresh and inspect it.',
    invalid_ledger_action: 'The request was rejected as invalid.',
  }[error?.code] || 'Update failed or was not verified. Refresh before retrying.');

  async function post(url, body) {
    const response = await fetch(url, {method: 'POST', headers: {'Content-Type': 'application/json', 'X-Requested-With': 'Bounty-Board'}, body: JSON.stringify(body)});
    let payload = null; try { payload = await response.json(); } catch {}
    if (!response.ok) { const error = new Error(`Request failed (${response.status})`); error.status = response.status; error.code = payload?.error; throw error; }
    return payload;
  }
  const normalized = finding => ({...finding, id: finding.fid, class: finding.class_name});

  // Every loaded finding with the location needed to write it.
  function allFindings() {
    const out = [];
    for (const program of ctx.programs()) for (const lane of Array.isArray(program.lanes) ? program.lanes : [])
      for (const row of Array.isArray(lane.findings) ? lane.findings : []) out.push({program, lane, row});
    return out;
  }
  const knownClasses = () => [...new Set(allFindings().map(({row}) => row.class).filter(v => typeof v === 'string' && v))].sort();
  const currentEntry = id => {
    const program = ctx.currentProgram(), lane = ctx.currentLane();
    const row = (Array.isArray(lane?.findings) ? lane.findings : []).find(r => String(r.id) === String(id));
    return row ? {program, lane, row} : null;
  };
  const location = ({program, lane, row}) => ({family: program.family, program: program.name, lane: lane.name, fid: String(row.id)});
  const label = ({row}) => String(row.title || row.id || 'finding');

  // Writes hold the app's metadata lock so Refresh and other edits wait.
  async function exclusive(task) {
    if (busy || ctx.state.metadataPending) throw Object.assign(new Error('busy'), {code: 'busy'});
    busy = true; ctx.state.metadataPending = true; ctx.render();
    try { return await task(); }
    finally { busy = false; ctx.state.metadataPending = false; }
  }

  // ---------------------------------------------------------------- dialogs
  function dialog(title, describedBy) {
    document.querySelector('dialog.ledger-dialog')?.remove();
    const heading = el('h2', {id: 'ledger-dialog-title', text: title});
    const node = el('dialog', {className: 'ledger-dialog panel', 'aria-labelledby': 'ledger-dialog-title', ...(describedBy ? {'aria-describedby': describedBy} : {})}, heading);
    node.addEventListener('close', () => node.remove());
    document.body.append(node);
    return node;
  }
  const status = () => el('div', {className: 'ledger-status', role: 'status', 'aria-live': 'polite'});
  const show = (box, text, kind = '') => { box.className = `ledger-status${kind ? ` message ${kind}` : ''}`; box.textContent = text; };
  const closeButton = (node, text = 'Cancel') => { const b = el('button', {type: 'button', className: 'button subtle', text}); b.addEventListener('click', () => node.close()); return b; };

  // Searchable class combobox (ARIA 1.2 pattern). Free text is allowed when
  // it is a valid BBH class identifier; existing classes are suggested.
  function classPicker(id, initial, onPick) {
    const classes = knownClasses();
    const wrap = el('div', {className: 'ledger-combobox'});
    const input = el('input', {id, role: 'combobox', 'aria-autocomplete': 'list', 'aria-expanded': 'false', 'aria-controls': `${id}-list`, autocomplete: 'off', spellcheck: 'false', value: initial || ''});
    const listbox = el('ul', {id: `${id}-list`, role: 'listbox', className: 'ledger-options', hidden: true, 'aria-label': 'Existing classes'});
    const hint = el('p', {className: 'hint', id: `${id}-hint`});
    input.setAttribute('aria-describedby', `${id}-hint`);
    let active = -1, options = [];
    const update = () => {
      const query = input.value.trim().toLowerCase();
      options = classes.filter(c => c.includes(query)).slice(0, 50);
      listbox.replaceChildren(...options.map((c, i) => {
        const count = allFindings().filter(({row}) => row.class === c).length;
        const li = el('li', {role: 'option', id: `${id}-opt-${i}`, 'aria-selected': i === active ? 'true' : 'false', 'data-value': c}, el('span', {text: c}), el('span', {className: 'muted', text: ` ${count}`}));
        li.addEventListener('mousedown', event => { event.preventDefault(); choose(c); });
        return li;
      }));
      const open = options.length > 0 && document.activeElement === input;
      listbox.hidden = !open; input.setAttribute('aria-expanded', String(open));
      if (active >= 0 && options[active]) input.setAttribute('aria-activedescendant', `${id}-opt-${active}`); else input.removeAttribute('aria-activedescendant');
      const value = input.value.trim();
      hint.textContent = !value ? 'Type to search existing classes.' : !CLASS_PATTERN.test(value) ? 'Use lowercase letters, digits, dot, dash or underscore.' : classes.includes(value) ? 'Existing class.' : 'New class; it will be created on save.';
      onPick?.(value, CLASS_PATTERN.test(value));
    };
    const choose = value => { input.value = value; active = -1; update(); listbox.hidden = true; input.setAttribute('aria-expanded', 'false'); };
    input.addEventListener('input', () => { active = -1; update(); });
    input.addEventListener('focus', update);
    input.addEventListener('blur', () => { listbox.hidden = true; input.setAttribute('aria-expanded', 'false'); });
    input.addEventListener('keydown', event => {
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        event.preventDefault(); if (!options.length) return;
        active = event.key === 'ArrowDown' ? (active + 1) % options.length : (active <= 0 ? options.length - 1 : active - 1); update();
      } else if (event.key === 'Enter' && active >= 0 && options[active]) { event.preventDefault(); choose(options[active]); }
      else if (event.key === 'Escape' && !listbox.hidden) { event.preventDefault(); event.stopPropagation(); listbox.hidden = true; input.setAttribute('aria-expanded', 'false'); }
    });
    wrap.append(input, listbox, hint);
    queueMicrotask(update);
    return {wrap, input};
  }

  async function writeClass(entry, value) {
    const {row} = entry, where = location(entry);
    const response = await ctx.api.write(ctx.state.data, 'findingMetadata', {programId: entry.program.id, program: where.program, family: where.family, lane: where.lane, findingId: where.fid, field: 'class', value, expectedRevision: row.metadata_revision, rootInstance: ctx.state.data?.root_instance});
    if (response?.value !== value) throw new Error('Unverified value');
    row.class = response.value; row.class_name = response.value; row.metadata_revision = response.revision;
    rebase(row, response.revisions);
  }

  function openClassDialog(entry) {
    const node = dialog(`Change class: ${label(entry)}`);
    const box = status();
    let valid = false;
    const save = el('button', {type: 'button', className: 'button', text: 'Save class', disabled: true});
    const picker = classPicker('ledger-class-input', entry.row.class || '', (value, ok) => { valid = ok && value !== entry.row.class; save.disabled = !valid || busy; });
    const writable = classWritable() && entry.row.id != null;
    node.append(
      el('p', {className: 'hint', text: `${entry.program.name} / ${entry.lane.name} / ${entry.row.id}. Current class: ${entry.row.class || 'not recorded'}. Class is separate from severity.`}),
      el('label', {for: 'ledger-class-input', text: 'Class'}), picker.wrap,
      writable ? null : el('p', {className: 'message warning', text: 'Class editing is unavailable: the backend has not enabled the BBH writer.'}),
      box, el('div', {className: 'ledger-dialog-actions'}, save, closeButton(node)));
    if (!writable) { save.disabled = true; picker.input.disabled = true; }
    save.addEventListener('click', async () => {
      const value = picker.input.value.trim(); if (!valid) return;
      save.disabled = true; show(box, 'Saving class through BBH; waiting for confirmation.');
      try { await exclusive(() => writeClass(entry, value)); show(box, `Saved. Class is now ${value}.`, 'success'); ctx.render(); }
      catch (error) { show(box, `${error.code === 'busy' ? 'Another update is in progress.' : failure(error)} Pending value: ${value}`, 'warning'); save.disabled = false; ctx.render(); }
    });
    node.showModal(); picker.input.focus();
  }

  function openSubmissionDialog(entry) {
    const cap = caps()?.submission;
    const current = entry.row.submission && typeof entry.row.submission === 'object' ? entry.row.submission : {};
    const node = dialog(`Submission state: ${label(entry)}`, 'ledger-submission-note');
    const box = status();
    const stateSelect = el('select', {id: 'ledger-submission-state'}, ...(cap?.states || Object.keys(STATE_LABELS)).map(s => el('option', {value: s, text: STATE_LABELS[s] || s, selected: s === (current.state || 'not_submitted')})));
    const results = cap?.results || Object.keys(RESULT_LABELS);
    const resultSelect = el('select', {id: 'ledger-submission-result'},
      el('option', {value: '', text: current.result ? `Keep recorded result (${RESULT_LABELS[current.result] || current.result})` : 'Not known yet'}),
      ...results.map(r => el('option', {value: r, text: RESULT_LABELS[r] || r, selected: false})));
    const report = el('input', {id: 'ledger-submission-report', maxlength: '200', placeholder: 'Optional, for example a report number', value: ''});
    const confirm = el('input', {type: 'checkbox', id: 'ledger-submission-confirm'});
    const save = el('button', {type: 'button', className: 'button', text: 'Record state', disabled: true});
    const enabled = !!cap?.enabled && rootInstance() && entry.row.metadata_revision;
    node.append(
      el('p', {className: 'message warning', id: 'ledger-submission-note', text: 'This records local state in the ledger only. It does not submit or send anything to a platform.'}),
      el('p', {className: 'hint', text: `Recorded now: ${STATE_LABELS[current.state] || current.state || 'not recorded'}${current.result ? `, result ${current.result}` : ''}${current.report ? `, reference ${current.report}` : ''}. BBH cannot clear a recorded result.`}),
      el('div', {className: 'ledger-form'},
        el('label', {for: 'ledger-submission-state', text: 'Submission state'}), stateSelect,
        el('label', {for: 'ledger-submission-result', text: 'Platform result'}), resultSelect,
        el('label', {for: 'ledger-submission-report', text: 'Report reference'}), report),
      el('label', {className: 'ledger-check'}, confirm, ' I understand this only records local state.'),
      enabled ? null : el('p', {className: 'message warning', text: 'Recording submission state is unavailable: the backend has not enabled a BBH writer that supports it.'}),
      box, el('div', {className: 'ledger-dialog-actions'}, save, closeButton(node)));
    const sync = () => { save.disabled = !enabled || !confirm.checked || busy; };
    confirm.addEventListener('change', sync); sync();
    save.addEventListener('click', async () => {
      const submission = {state: stateSelect.value, ...(resultSelect.value ? {result: resultSelect.value} : {}), ...(report.value.trim() ? {report: report.value.trim()} : {})};
      save.disabled = true; show(box, 'Recording state through BBH; waiting for confirmation.');
      try {
        const result = await exclusive(() => post('/api/finding/submission', {...location(entry), expected_revision: entry.row.metadata_revision, root_instance: rootInstance(), submission}));
        if (result?.finding?.fid !== entry.row.id) throw new Error('Unverified finding');
        Object.assign(entry.row, normalized(result.finding)); rebase(entry.row, result.revisions);
        const saved = entry.row.submission || {};
        show(box, `Recorded locally: ${STATE_LABELS[saved.state] || saved.state}${saved.result ? `, result ${saved.result}` : ''}. Nothing was sent to a platform.`, 'success');
        ctx.render();
      } catch (error) { show(box, `${error.code === 'busy' ? 'Another update is in progress.' : failure(error)} Your choice is still selected here.`, 'warning'); sync(); ctx.render(); }
    });
    node.showModal(); stateSelect.focus();
  }

  const slug = value => String(value ?? '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 64);
  const CHAIN = [['ready', 'Ready: keep in synthesis'], ['deferred', 'Deferred: revisit on chain_watch'], ['watch', 'Watch: wake on a named condition']];
  const RESIDUAL = ['reachability', 'format', 'enforcement-point', 'trust-anchor', 'oracle', 'capability'];

  // Quick gadget (feat/board-gadget-quick): where a gadget usually crosses, by
  // the finding's class category. Only a starting value; always editable.
  const CROSSES = {xss: 'attacker origin->victim browser', client_injection: 'attacker input->victim browser',
    csrf: 'attacker site->victim session', open_redirect: 'trusted origin->attacker URL', ssrf: 'client->server-side fetch',
    broken_access_control: "user->another user's object", authentication_session: 'anonymous->authenticated session',
    server_injection: 'client input->server interpreter', rce: 'client input->server execution',
    sensitive_data_exposure: 'server->client (exposed data)', file_handling: 'client file or path->server filesystem',
    misconfiguration: 'client->server configuration', business_logic: 'user->business rule', app_integration: 'web->native app',
    ai_security: 'untrusted content->AI agent'};
  // A loaded ledger row carries class / class_name strings; a Recent index copy (recent-reports.js
  // entryFor before its lane loads) carries class: {raw, category, ...}.
  // row.class first: an inline class change (app.js saveMetadata) updates only row.class, not class_name.
  const classOf = row => typeof row?.class === 'string' ? row.class : (row?.class_name ?? row?.class?.raw ?? null);
  const categoryOf = row => {
    const t = window.BoardTaxonomy, raw = classOf(row);
    if (t?.ready?.() && raw) return t.normalizeClass(raw)?.category;
    if (row.class && typeof row.class === 'object' && row.class.category && row.class.category !== 'unclassified') return row.class.category;
    return row.class_category && row.class_category !== 'unclassified' ? row.class_category : null;
  };
  const crossesGuess = row => CROSSES[categoryOf(row)] || 'client->server';
  // The "Gadget" choice in severity pickers. Not a severity: it opens the quick
  // gadget form, which moves the finding to Gadgets and archives it.
  const GADGET = 'gadget:move';
  function gadgetOption(entry) {
    const cap = caps()?.reclassify?.gadgets;
    const reason = !cap?.enabled ? (cap?.reason || 'Gadgets need the BBH writer.')
      : !rootInstance() ? 'The workspace is still loading. Try again in a moment.'
      : !entry?.row?.metadata_revision ? 'This finding has no revision yet. Refresh, then try again.' : '';
    return {value: GADGET, label: 'Gadget', tone: 'gadget', disabled: !!reason,
      title: reason || 'Not a severity: make this finding a gadget (MapStore) and archive it'};
  }
  const gadgetGroup = entry => ({label: 'Not a bug on its own?', options: [gadgetOption(entry)]});
  const openQuickGadget = entry => openMoveDialog(entry, 'gadgets', {quick: true});

  function openMoveDialog(entry, destination, {quick = false, prefill = {}} = {}) {
    const cap = caps()?.reclassify?.[destination];
    const name = DESTINATIONS[destination];
    const row = entry.row;
    const quickGadget = quick && destination === 'gadgets';
    const node = dialog(quickGadget ? `Make a gadget: ${label(entry)}` : `Move to ${name}: ${label(entry)}`, 'ledger-move-preview');
    const box = status();
    const field = (id, text, input, help) => [el('label', {for: id, text}), help ? el('div', {}, input, el('p', {className: 'hint', text: help})) : input];
    const input = (id, value, attrs = {}) => el('input', {id, value: value ?? '', ...attrs});
    const title = input('ledger-move-title', prefill.title ?? String(row.title || row.id || '').slice(0, 200), {maxlength: '200'});
    const surface = input('ledger-move-surface', prefill.surface ?? (slug(classOf(row)) || 'ledger'), {maxlength: '64'});
    const tags = input('ledger-move-tags', prefill.tags ?? '', {placeholder: 'Optional, comma separated'});
    const note = el('textarea', {id: 'ledger-move-note', rows: '3', maxlength: '4000', placeholder: 'Optional context for future agents'});
    note.value = prefill.note ?? '';
    // A gadget is not reportable on its own, so moving one archives the finding by default.
    const archive = el('input', {type: 'checkbox', id: 'ledger-move-archive', checked: prefill.archive ?? destination === 'gadgets'});
    const fields = [
      ...field('ledger-move-title', 'Title', title),
      ...field('ledger-move-surface', 'Surface', surface, 'MapStore surface, for example xss or auth.'),
      ...field('ledger-move-tags', 'Extra tags', tags),
      ...field('ledger-move-note', 'Note', note),
    ];
    const gadget = {};
    if (destination === 'gadgets') {
      gadget.tier = el('select', {id: 'ledger-move-tier'}, el('option', {value: 'confirmed', text: 'Confirmed gadget'}), el('option', {value: 'residual', text: 'Residual (tags gadget, residual)', selected: prefill.tier === 'residual'}));
      gadget.grants = input('ledger-cap-grants', prefill.grants ?? (quickGadget ? String(row.title || '').slice(0, 300) : ''), {maxlength: '300', placeholder: 'Access or effect this primitive gives'});
      gadget.requires = input('ledger-cap-requires', prefill.requires ?? '', {maxlength: '300', placeholder: quickGadget ? 'What it still needs: auth state, a victim action, a second bug…' : 'Preconditions, auth state, user interaction'});
      gadget.crosses = input('ledger-cap-crosses', prefill.crosses ?? (quickGadget ? crossesGuess(row) : ''), {maxlength: '300', placeholder: 'For example client->server'});
      gadget.crosses_detail = input('ledger-cap-crosses-detail', prefill.crosses_detail ?? '', {maxlength: '300', placeholder: 'Optional'});
      gadget.chain_status = el('select', {id: 'ledger-cap-chain'}, ...CHAIN.map(([v, t]) => el('option', {value: v, text: t, selected: v === (prefill.chain_status || 'deferred')})));
      gadget.chain_watch = input('ledger-cap-watch', prefill.chain_watch ?? '', {maxlength: '300', placeholder: 'What should wake this gadget'});
      gadget.residual_class = el('select', {id: 'ledger-cap-residual'}, ...RESIDUAL.map(v => el('option', {value: v, text: v, selected: v === prefill.residual_class})));
      gadget.disclosed_by = input('ledger-cap-disclosed', prefill.disclosed_by ?? '', {maxlength: '300', placeholder: 'Defended control and what it enforced'});
      gadget.composes_with = input('ledger-cap-composes', prefill.composes_with ?? 'none known', {maxlength: '300'});
      fields.push(...field('ledger-move-tier', 'Gadget tier', gadget.tier),
        ...field('ledger-cap-grants', 'Grants', gadget.grants), ...field('ledger-cap-requires', 'Requires', gadget.requires),
        ...field('ledger-cap-crosses', 'Crosses', gadget.crosses), ...field('ledger-cap-crosses-detail', 'Crosses detail', gadget.crosses_detail),
        ...field('ledger-cap-chain', 'Chain status', gadget.chain_status), ...field('ledger-cap-watch', 'Chain watch', gadget.chain_watch));
      const residualRows = [...field('ledger-cap-residual', 'Residual class', gadget.residual_class), ...field('ledger-cap-disclosed', 'Disclosed by', gadget.disclosed_by), ...field('ledger-cap-composes', 'Composes with', gadget.composes_with)];
      residualRows.forEach(n => n.classList.add('ledger-residual'));
      fields.push(...residualRows);
    }
    let form;
    const preview = el('div', {id: 'ledger-move-preview'});
    if (quickGadget) {
      // The four capability fields first; title, surface, tier, watch, tags, note and the preview fold away.
      const pick = (...ids) => ids.flatMap(id => {
        const at = fields.findIndex(n => n.getAttribute?.('for') === id);
        return at < 0 ? [] : fields.splice(at, 2);
      });
      const main = pick('ledger-cap-grants', 'ledger-cap-requires', 'ledger-cap-crosses', 'ledger-cap-chain');
      const more = el('details', {className: 'ledger-more'}, el('summary', {text: 'More fields: title, surface, tier, chain watch, crosses detail, tags, note'}),
        el('div', {className: 'ledger-form'}, ...fields), preview);
      form = el('div', {}, el('p', {className: 'hint', text: `Saves ${row.id} as a gadget in ${entry.program.name} / ${entry.lane.name} (a MapStore entry tagged gadget, pointing back to the finding). The finding, its evidence and report stay. Enter saves.`}),
        el('div', {className: 'ledger-form'}, ...main), more);
    } else form = el('div', {className: 'ledger-form'}, ...fields);
    const confirm = el('button', {type: 'button', className: 'button', text: quickGadget ? 'Make gadget' : `Move to ${name}`, disabled: true, 'aria-describedby': 'ledger-move-reason'});
    const reason = el('p', {className: 'message warning', id: 'ledger-move-reason'});
    const dl = pairs => el('dl', {className: 'ledger-preview'}, ...pairs.flatMap(([k, v]) => [el('dt', {text: k}), el('dd', {className: 'record-value', text: v || 'Not recorded'})]));
    const tagList = () => tags.value.split(',').map(t => slug(t)).filter(Boolean);
    const residual = () => gadget.tier?.value === 'residual';
    // Every capability field as typed ("Full form…" carries them over).
    const gadgetValues = () => Object.fromEntries(['grants', 'requires', 'crosses', 'crosses_detail', 'chain_status', 'chain_watch',
      'residual_class', 'disclosed_by', 'composes_with'].map(k => [k, gadget[k]?.value ?? '']));
    const details = () => {
      const out = {title: title.value.trim(), surface: surface.value.trim(), note: note.value, tags: tagList(), archive_original: archive.checked};
      if (destination === 'gadgets') {
        out.tier = gadget.tier.value;
        const keys = ['grants', 'requires', 'crosses', 'crosses_detail', 'chain_status', 'chain_watch', ...(residual() ? ['residual_class', 'disclosed_by', 'composes_with'] : [])];
        out.capability = Object.fromEntries(keys.map(k => [k, gadget[k].value.trim()]));
      }
      return out;
    };
    const problem = () => {
      const d = details();
      if (d.title.length < 3) return 'Enter a title of at least 3 characters.';
      if (d.title.length > 200) return 'Shorten the title to 200 characters.';
      if (!/^[a-z0-9][a-z0-9_-]{0,63}$/.test(d.surface)) return 'Surface must be lowercase letters, digits, dash or underscore.';
      if (d.tags.some(t => t === 'gadget' || t === 'residual' || t.startsWith('finding-'))) return 'Extra tags cannot be gadget, residual or finding-*; they are set for you.';
      if (destination === 'gadgets') {
        const missing = ['grants', 'requires', 'crosses', ...(residual() ? ['disclosed_by', 'composes_with'] : [])].filter(k => !d.capability[k]);
        if (missing.length) return `Gadgets need a capability block. Fill in: ${missing.join(', ').replace(/_/g, ' ')}.`;
      }
      return '';
    };
    const refresh = () => {
      const d = details();
      document.querySelectorAll('.ledger-residual').forEach(n => { n.hidden = !residual(); });
      const storeTags = [...(destination === 'gadgets' ? ['gadget', ...(residual() ? ['residual'] : [])] : []), `finding-${String(row.id).toLowerCase()}`, 'from-ledger', ...d.tags];
      preview.replaceChildren(
        el('h3', {text: 'Would create'}),
        dl([['Store', destination === 'gadgets' ? 'MapStore entry tagged gadget (shown under Gadgets)' : 'MapStore observation'], ['Title', d.title], ['Location', `recon/maps/${d.surface || '?'}/_surface/…`], ['Tags', storeTags.join(', ')], ['Provenance', `${row.id} in ${entry.program.name} / ${entry.lane.name}; class ${classOf(row) || 'not recorded'}; evidence ${row.evidence_path || row.report_dir || 'not recorded'}`]]),
        el('h3', {text: 'What happens to the original'}),
        dl([['Ledger entry', `Kept. ${row.id} stays in the ledger with its evidence, report files and history.`], ['Review notes', 'A line pointing to the new entry is appended.'], ['Status', archive.checked ? `Set to archive (now ${row.status || 'not recorded'}).` : `Unchanged (${row.status || 'not recorded'}).`], ['Severity', `${row.severity || 'Unknown'} stays on the finding. Severity and classification are separate.`]]));
      const issue = problem();
      reason.textContent = !cap?.enabled ? (cap?.reason || 'Not supported by BBH yet.') : issue || 'Ready. Runs BBH map_store write, then annotates the finding.';
      reason.className = `message${!cap?.enabled || issue ? ' warning' : ''}`;
      confirm.disabled = !cap?.enabled || !!issue || busy || !rootInstance() || !row.metadata_revision;
    };
    const fullForm = quickGadget ? el('button', {type: 'button', className: 'button subtle', text: 'Full form…'}) : null;
    fullForm?.addEventListener('click', () => {
      const d = details();
      node.close();
      openMoveDialog(entry, 'gadgets', {prefill: {title: d.title, surface: d.surface, tags: tags.value, note: d.note, tier: d.tier,
        ...gadgetValues(), archive: archive.checked}});
    });
    node.append(form, el('label', {className: 'ledger-check'}, archive, quickGadget ? ' Archive the finding (hidden from the ledger; Show archived brings it back)' : ' Also set the finding status to archive'),
      ...(quickGadget ? [] : [preview]), reason, box,
      el('div', {className: 'ledger-dialog-actions'}, confirm, fullForm, closeButton(node, 'Close')));
    node.addEventListener('input', refresh); node.addEventListener('change', refresh);
    if (quickGadget) node.addEventListener('keydown', event => {
      if (event.key !== 'Enter' || event.isComposing || !event.target.matches?.('input:not([type=checkbox])')) return;
      event.preventDefault();
      if (!confirm.disabled) confirm.click();
    });
    confirm.addEventListener('click', async () => {
      if (problem()) return;
      confirm.disabled = true; show(box, `Creating the ${name} entry through BBH; waiting for confirmation.`);
      try {
        const result = await exclusive(() => post('/api/finding/reclassify', {...location(entry), expected_revision: row.metadata_revision, root_instance: rootInstance(), destination, details: details()}));
        if (result?.finding?.fid !== row.id || !result?.map_entry?.path) throw new Error('Unverified result');
        Object.assign(row, normalized(result.finding)); rebase(row, result.revisions);
        const lane = entry.lane;
        if (Array.isArray(lane.map)) lane.map.push(result.map_entry);
        if (lane.deferred?.map != null) lane.deferred.map++; // the count shown while the index itself is not loaded
        if (Array.isArray(lane.gadgets) && (result.map_entry.tags || []).includes('gadget')) lane.gadgets.push(result.map_entry);
        show(box, `Created ${name} entry recon/maps/${result.map_entry.path}. The finding and its evidence were kept.`, 'success');
        ctx.render();
        if (quickGadget) {
          node.close();
          window.BoardUI?.toast?.(`${row.id} is now a gadget: recon/maps/${result.map_entry.path}${archive.checked ? '. The finding was archived.' : '.'}`, 'success', {timeout: 6000});
        }
      } catch (error) {
        const partial = error.code === 'partial_reclassify';
        show(box, partial ? 'The MapStore entry was created, but the finding changed and was not annotated. Refresh and review.' : `${error.code === 'busy' ? 'Another update is in progress.' : failure(error)} Your entries are still in this form.`, 'warning');
        refresh(); ctx.render();
      }
    });
    refresh();
    node.showModal(); (quickGadget ? gadget.requires : title).focus();
  }

  function openAddDialog() {
    const cap = caps()?.add_finding, program = ctx.currentProgram(), lane = ctx.currentLane();
    const node = dialog(`Add finding to ${program?.name || 'program'} / ${lane?.name || 'lane'}`);
    const box = status();
    let classOk = false;
    const title = el('input', {id: 'ledger-add-title', maxlength: '200', required: true});
    const severities = metadataCap()?.options?.severity || SEVERITY_ORDER.filter(s => s !== 'N/A');
    const severity = el('select', {id: 'ledger-add-severity'}, ...severities.map(s => el('option', {value: s, text: SEVERITY_LABELS[s] || s, selected: s === 'UNKNOWN'})));
    const file = el('input', {id: 'ledger-add-file', maxlength: '300', placeholder: 'Affected file, asset or route', required: true});
    const description = el('textarea', {id: 'ledger-add-description', rows: '3', maxlength: '2000', placeholder: 'One paragraph', required: true});
    const save = el('button', {type: 'button', className: 'button', text: 'Add finding', disabled: true});
    const picker = classPicker('ledger-add-class', '', (_value, ok) => { classOk = ok; sync(); });
    const enabled = !!cap?.enabled && rootInstance() && program && lane;
    const sync = () => { save.disabled = !enabled || busy || !classOk || title.value.trim().length < 3 || !file.value.trim() || !description.value.trim(); };
    for (const field of [title, file, description]) field.addEventListener('input', sync);
    node.append(
      el('p', {className: 'hint', text: 'BBH records the finding with a new ID and an evidence packet. Title, class, file and description are required. BBH skips a note that matches an existing finding.'}),
      el('div', {className: 'ledger-form'},
        el('label', {for: 'ledger-add-title', text: 'Title'}), title,
        el('label', {for: 'ledger-add-class', text: 'Class'}), picker.wrap,
        el('label', {for: 'ledger-add-severity', text: 'Severity'}), severity,
        el('label', {for: 'ledger-add-file', text: 'File or asset'}), file,
        el('label', {for: 'ledger-add-description', text: 'Description'}), description),
      enabled ? null : el('p', {className: 'message warning', text: 'Adding findings is unavailable: the backend has not enabled a BBH writer that supports it.'}),
      box, el('div', {className: 'ledger-dialog-actions'}, save, closeButton(node)));
    sync();
    save.addEventListener('click', async () => {
      const finding = {title: title.value.trim(), class_name: picker.input.value.trim(), severity: severity.value, file: file.value.trim(), description: description.value.replace(/\s+/g, ' ').trim()};
      save.disabled = true; show(box, 'Adding through BBH; waiting for confirmation.');
      try {
        const result = await exclusive(() => post('/api/finding/new', {family: program.family, program: program.name, lane: lane.name, root_instance: rootInstance(), finding}));
        if (!result?.finding?.fid) throw new Error('Unverified finding');
        if (Array.isArray(lane.findings)) { const added = normalized(result.finding); lane.findings.push(added); rebase(added, result.revisions); }
        // A new finding is usually unconfirmed, which the ledger hides by default; highlight it so it stays in view.
        ctx.state.highlight = String(result.finding.fid);
        show(box, `Added ${result.finding.fid}.`, 'success'); ctx.render();
      } catch (error) { show(box, `${error.code === 'busy' ? 'Another update is in progress.' : failure(error)} Your entries are still in this form.`, 'warning'); sync(); ctx.render(); }
    });
    node.showModal(); title.focus();
  }

  // Review and bulk-reclassify every loaded finding in one class.
  function openClassReview(className) {
    const node = dialog(`Class: ${className}`);
    const box = status();
    const entries = allFindings().filter(({row}) => row.class === className);
    const writable = classWritable();
    let target = '', valid = false;
    const apply = el('button', {type: 'button', className: 'button', text: 'Move selected', disabled: true});
    const picker = classPicker('ledger-review-class', '', (value, ok) => { target = value; valid = ok && value !== className; sync(); });
    const checks = entries.map((entry, i) => el('input', {type: 'checkbox', id: `ledger-review-${i}`, checked: true, disabled: !writable || entry.row.id == null}));
    const sync = () => { apply.disabled = !writable || busy || !valid || !checks.some(c => c.checked && !c.disabled); };
    checks.forEach(c => c.addEventListener('change', sync));
    const list = el('ul', {className: 'ledger-review-list'}, ...entries.map((entry, i) => el('li', {},
      checks[i], el('label', {for: `ledger-review-${i}`}, el('strong', {text: label(entry)}), el('span', {className: 'id', text: `${entry.program.name} / ${entry.lane.name} / ${entry.row.id ?? 'ID unavailable'} · ${entry.row.severity || 'Unknown'}`})))));
    node.append(
      el('p', {className: 'hint', text: `${entries.length} loaded findings in this class. Each change runs a separate BBH edit for that finding.`}),
      list, el('label', {for: 'ledger-review-class', text: 'New class for selected findings'}), picker.wrap,
      writable ? null : el('p', {className: 'message warning', text: 'Class editing is unavailable: the backend has not enabled the BBH writer.'}),
      box, el('div', {className: 'ledger-dialog-actions'}, apply, closeButton(node, 'Close')));
    if (!writable) picker.input.disabled = true;
    apply.addEventListener('click', async () => {
      const chosen = entries.filter((_, i) => checks[i].checked && !checks[i].disabled), value = target;
      apply.disabled = true; let done = 0; const failed = [];
      try {
        await exclusive(async () => {
          for (const entry of chosen) {
            show(box, `Saving ${done + failed.length + 1} of ${chosen.length} through BBH.`);
            try { await writeClass(entry, value); done++; }
            catch (error) { failed.push(`${entry.row.id}: ${failure(error)}`); if (error.code === 'writer_unavailable' || error.status === 502 || error.status === 503) break; }
          }
        });
      } catch (error) { failed.push(error.code === 'busy' ? 'Another update is in progress.' : failure(error)); }
      checks.forEach((c, i) => { if (entries[i].row.class !== className) { c.checked = false; c.disabled = true; } });
      show(box, `Moved ${done} of ${chosen.length} to ${value}.${failed.length ? ` Not moved: ${failed.join(' ')}` : ''}`, failed.length ? 'warning' : 'success');
      sync(); ctx.render();
    });
    sync(); node.showModal(); picker.input.focus();
  }

  // ---------------------------------------------------------------- row menu
  // Items for the app's row menu (kebab). Dialogs explain when BBH does not
  // support an action, so items stay enabled and reachable by keyboard.
  function menuItems(row) {
    const entry = ctx && currentEntry(row.id); if (!entry || row.id == null) return [];
    return [
      {heading: 'Ledger actions'},
      {label: 'Change class…', icon: 'tag', onSelect: () => openClassDialog(entry)},
      {label: 'Set submission state…', icon: 'paper-plane-o', onSelect: () => openSubmissionDialog(entry)},
      {label: 'Move to Gadgets…', icon: 'puzzle-piece', onSelect: () => openMoveDialog(entry, 'gadgets')},
      {label: 'Move to MapStore…', icon: 'map-o', onSelect: () => openMoveDialog(entry, 'map')},
    ];
  }
  window.BoardUI?.registerFindingActions?.(menuItems);

  // ------------------------------------------------------------ drag and drop
  // Rows drag onto the section tabs marked [data-drop-target] (Gadgets,
  // MapStore). Styling comes from the redesign: .dragging-finding on <body>
  // outlines every target, .drop-active marks the one under the pointer.
  const DRAG_TYPE = 'application/x-bounty-board-finding';
  // Rows from other lists (Recent reports, Submissions, dashboard drill-downs)
  // name their finding by key, and the module that started the drag hands over
  // the entry (setDraggedEntry); they drop on the sidebar's Gadgets link, which
  // opens the quick gadget form (feat/board-gadget-quick).
  const KEY_TYPE = 'application/x-bounty-board-finding-key';
  const FINDINGS_TYPE = 'application/x-bounty-board-findings';
  let dragged = null, draggedEntry = null;
  const dropTarget = event => event.target.closest?.('[data-drop-target]');
  const clearDrag = () => { dragged = null; draggedEntry = null; document.body.classList.remove('dragging-finding'); document.querySelectorAll('.drop-active').forEach(n => n.classList.remove('drop-active')); };
  function setDraggedEntry(entry) {
    draggedEntry = entry || null;
    if (draggedEntry) document.body.classList.add('dragging-finding');
  }
  // The one finding a drill-down drag carries (finding-actions.js), when it is one.
  function drillEntry() {
    const keys = window.BoardFindingActions?.dragged?.();
    if (!Array.isArray(keys) || keys.length !== 1) return null;
    try { const [pid, lane, fid] = JSON.parse(keys[0]); return window.BoardFindingActions.entry(pid, lane, fid); } catch { return null; }
  }
  // Every drag starts clean: a row repainted mid-drag never delivers its dragend, so state from an
  // earlier drag must not survive into the next one (capture runs before the modules' own dragstart).
  document.addEventListener('dragstart', () => { dragged = null; draggedEntry = null; }, true);
  const types = event => event.dataTransfer?.types || [];
  const accepts = (target, event) => {
    const t = types(event);
    if (dragged || t.includes(DRAG_TYPE)) return true;
    if (!target.hasAttribute('data-drop-quick')) return false;
    return (t.includes(KEY_TYPE) && !!draggedEntry) || (t.includes(FINDINGS_TYPE) && !!drillEntry());
  };
  const keyOfEntry = e => e ? JSON.stringify([String(e.program?.id), String(e.lane?.name), String(e.row?.id)]) : '';
  function droppedEntry(event) {
    const t = types(event);
    if (t.includes(KEY_TYPE)) {
      // The handed-over entry must be the one this drag carries.
      const key = event.dataTransfer.getData(KEY_TYPE);
      return draggedEntry && keyOfEntry(draggedEntry) === key ? draggedEntry : null;
    }
    const id = event.dataTransfer?.getData(DRAG_TYPE) || dragged;
    if (id) return currentEntry(id);
    return t.includes(FINDINGS_TYPE) ? drillEntry() : null;
  }
  document.addEventListener('dragstart', event => {
    const row = event.target.closest?.('tr[data-finding-id][draggable="true"]');
    if (!row || !ctx) return;
    // Starting a drag from a form control would steal text selection; ignore.
    if (event.target.closest?.('input, select, textarea, button, a')) { event.preventDefault(); return; }
    dragged = row.dataset.findingId;
    event.dataTransfer.setData(DRAG_TYPE, dragged);
    event.dataTransfer.setData('text/plain', dragged);
    event.dataTransfer.effectAllowed = 'move';
    document.body.classList.add('dragging-finding');
  });
  document.addEventListener('dragend', clearDrag);
  document.addEventListener('dragover', event => {
    const target = dropTarget(event);
    if (!target || !accepts(target, event)) return;
    // Only the sidebar's Gadgets link takes rows from outside the open lane.
    if (!target.hasAttribute('data-drop-quick') && !(dragged || types(event).includes(DRAG_TYPE))) return;
    event.preventDefault(); event.dataTransfer.dropEffect = 'move'; target.classList.add('drop-active');
  });
  document.addEventListener('dragleave', event => { const target = dropTarget(event); if (target && !target.contains(event.relatedTarget)) target.classList.remove('drop-active'); });
  document.addEventListener('drop', event => {
    const target = dropTarget(event); if (!target || !accepts(target, event)) return;
    const quick = target.hasAttribute('data-drop-quick');
    event.preventDefault();
    const entry = droppedEntry(event); clearDrag();
    if (entry && DESTINATIONS[target.dataset.dropTarget]) openMoveDialog(entry, target.dataset.dropTarget, {quick});
  });
  // The sidebar's Gadgets link (index.html, outside #app) is a drop target on every page.
  const sidebarGadgets = document.querySelector('.sidebar a[data-view="primitives"]');
  if (sidebarGadgets) {
    sidebarGadgets.dataset.dropTarget = 'gadgets';
    sidebarGadgets.setAttribute('data-drop-quick', '');
    sidebarGadgets.classList.add('drop-target');
  }

  window.registerBoardModule({
    name: 'ledger-actions',
    afterRender(context) {
      ctx = context;
      if (context.state.view !== 'program' || context.state.section !== 'findings') return;
      for (const tr of context.app.querySelectorAll('tbody tr[data-finding-id]')) if (tr.dataset.findingId) tr.draggable = true;
    },
  });
  // Dialog entry points used by app.js buttons; severity helpers for tests.
  // Shared with finding-actions.js (bulk/context-menu actions): the dialog
  // shell, class combobox, error text and the move dialog for one finding.
  window.BoardLedgerActions = {severityKey, severityRank, SEVERITY_ORDER, openAddDialog, openClassReview,
    openMoveDialog, openSubmissionDialog, dialog, classPicker, failure, post, el, statusBox: status, showStatus: show, closeButton, CLASS_PATTERN,
    // Quick gadget: the severity pickers' "Gadget" choice and cross-list drags.
    GADGET, gadgetGroup, openQuickGadget, setDraggedEntry, KEY_TYPE, crossesGuess,
    gadgetGroupFor: id => { const entry = ctx && currentEntry(id); return entry ? gadgetGroup(entry) : null; },
    openQuickGadgetFor: id => { const entry = ctx && currentEntry(id); if (entry) openQuickGadget(entry); }};
})();
