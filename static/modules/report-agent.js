/* Report agent UI (feature module, phase 2 of docs/integrations/report-agent.md).
 *
 * - Settings: an "Agent" section in the Terminal card (CLI, named model, reasoning
 *   effort and permission mode, host-wide, saved by the terminal service; Update
 *   Claude on Hoster; login and connect status, read-only).
 * - Report view: an "Agent" button next to the Terminal button. Its popover has one
 *   start form with a Sandbox slider: on, the report agent in this report's sandbox
 *   (first prompt optional; or change the PoC format), off, a Herdr agent on Hoster in
 *   the report's folder. It shows a running agent with Stop, and lists agents already
 *   running on Hoster (agent connect), the agent that wrote this report first (recorded
 *   in the ledger by BBH). Model, reasoning and permissions can be picked there and
 *   saved as the default.
 * - "Last agent" tab: the end of a finished agent's conversation, with Continue.
 * - Code blocks: a "Convert" action in the terminal's block bar starts the agent on
 *   that block (task.block).
 * - Drawer tabs: "Agent" (WebSocket kind=agent) and one tab per connect session
 *   (kind=connect), registered through BoardTerminal.registerTab.
 *
 * sandbox-terminal.js owns the drawer, the typing filter and the code-block bar;
 * this module only uses its seams (registerTab, openTab, registerBlockAction,
 * mount, unsafeText). Every string from the service is set with textContent.
 * Nothing here reaches the report Markdown: the Convert control lives in the
 * Board-only block bar, which the preview copy handler strips.
 */
(() => {
  'use strict';
  const FORMATS = [['python', 'Python'], ['curl', 'curl'], ['browser_js', 'Browser JS'], ['raw_http', 'Raw HTTP'], ['best_fit', 'Best fit']];
  const FORMAT_LABEL = Object.fromEntries(FORMATS);
  const LANG_RE = /^[A-Za-z0-9_+.#-]{0,32}$/;
  const CUSTOM_RE = /^[a-z0-9]([a-z0-9.-]{0,62}[a-z0-9])?$/;
  const SETUP_TOKEN_RE = /^sk-ant-oat[A-Za-z0-9_-]{20,500}$/;   // same shape the service accepts
  const MAX_ASK = 8 * 1024, MAX_NOTE = 2 * 1024, MAX_BLOCK = 64 * 1024;
  const STATE_LABEL = {starting: 'Starting', working: 'Working', waiting: 'Waiting for you', exited: 'Exited'};
  const LIVE = new Set(['starting', 'working', 'waiting']);
  const KIND_LABEL = {claude: 'Claude', omp: 'OMP', codex: 'Codex', opencode: 'OpenCode'};
  const STATUS_TONE = {working: 'accent', blocked: 'warning', idle: '', done: 'success'};
  const NEEDS_LOGIN = 'Needs a sandbox login on Hoster';
  // Deploy step 1 of docs/integrations/report-agent.md, as one plain line.
  const LOGIN_HINT = 'Run claude setup-token on Hoster and save the token in ~/.config/bounty-board/report-agent.token (0600).';
  const LOGIN_HELP = "Run claude setup-token on Hoster and paste the token here. It is stored on Hoster only, readable by the Board's user.";
  const UNSAFE_TEXT = 'The text contains control or invisible characters. Remove them and try again.';
  const CONNECT_COPY = 'These are the agents\' real sessions on Hoster, outside any sandbox. What you type goes straight to the agent.';
  const SPAWN_KINDS = ['claude', 'codex', 'omp', 'opencode'];
  const SPAWN_NAME_RE = /^[a-z][a-z0-9_-]{0,31}$/;
  const SPAWN_PROMPT_MAX = 8 * 1024;

  let ctx = null, base = null, sel = null, selKey = '';
  let config = null, configError = null, configAt = 0, configLoading = null;
  let status = null;          // GET /api/status (agent_connect flag)
  let session = {state: 'none'}, sessionSig = '', pollTimer = null, pollKey = '';
  let pop = null, popAnchor = null, convertMenu = null;
  const form = {format: null, text: '', cli: null, model: null, custom: '', effort: null, permissions: null, busy: false, error: '', saved: ''};
  const agentsView = {all: false, loading: false, enabled: null, items: [], error: '', author: null, key: ''};
  const spawnView = {open: false, kind: 'claude', name: ''};   // the Hoster side of the start form
  const lastAgents = {key: '', sandbox: null, writer: null, busy: false};   // ended conversations of this report
  const update = {busy: false, message: '', tone: ''};   // Update Claude (shared by Settings and the popover)
  const resumeForm = {model: null, effort: null, permissions: null, busy: false, error: '', key: ''};   // saved conversation
  const OPEN_AGENT = 'bounty-board-open-agent:v1';   // one-shot: the Agents page asks to open this report's Agent tab
  // The Sandbox slider, remembered in this browser.
  const SANDBOX_PREF = 'bounty-board-agent-sandbox:v1';
  const wantsSandbox = () => { try { return localStorage.getItem(SANDBOX_PREF) !== 'off'; } catch { return true; } };
  const setWantsSandbox = on => { try { localStorage.setItem(SANDBOX_PREF, on ? 'on' : 'off'); } catch {} };
  let agentTab = null;        // tab api of the Agent tab while attached
  const handles = new Map();  // tab id -> terminal handle (tests and diagnostics)
  const BT = () => window.BoardTerminal;

  // -- small helpers -------------------------------------------------------------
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
  const query = s => new URLSearchParams({family: s.family, program: s.program, lane: s.lane, path: s.path}).toString();
  const keyOf = s => JSON.stringify([s.family, s.program, s.lane, s.path]);
  const bytes = text => new TextEncoder().encode(text).length;
  const unsafe = text => (BT()?.unsafeText ? BT().unsafeText(text) : false);
  const ago = seconds => {
    const s = Math.max(0, Math.round(Date.now() / 1000 - seconds));
    return s < 60 ? 'under a minute ago' : s < 3600 ? `${Math.floor(s / 60)} min ago` : s < 172800 ? `${Math.floor(s / 3600)} h ${Math.floor((s % 3600) / 60)} min ago` : `${Math.floor(s / 86400)} days ago`;
  };
  const cliLabel = id => config?.clis?.find(c => c.id === id)?.label || id || '';
  const cliOf = id => config?.clis?.find(c => c.id === id) || null;
  // Named models (Ryu: "name what it is"); a custom id shows as itself.
  const modelLabel = (m, cliId) => cliOf(cliId || config?.selected?.cli)?.model_labels?.[m] || (m === 'default' ? 'CLI default' : m);
  const effortLabel = id => config?.effort_levels?.find(e => e.id === id)?.label || id;
  const PERM_SHORT = {ask: 'Asks first', auto: 'Auto mode', bypass: 'No permission checks'};
  const PERM_COPY = {
    ask: 'Answer its questions in the Agent tab. It asks before every shell command or web request.',
    auto: 'Auto mode: it approves routine commands itself and asks only about risky ones. It still asks you before a live run.',
    bypass: 'Permission checks are off: it runs commands and web requests without asking. It still asks you before a live run.',
  };
  const PERM_HINT = {
    ask: 'Every shell command, web request and tool call asks you in the Agent tab.',
    auto: "Claude Code's auto mode approves routine actions and asks about risky ones.",
    bypass: 'Runs every command without asking, inside the sandbox and its egress filter. It can read /tmp/bb-auth through the shell.',
  };

  async function api(path, body, timeout) {
    const options = body
      ? {method: 'POST', credentials: 'same-origin', headers: {'Content-Type': 'application/json', 'X-Requested-With': 'Bounty-Board'}, body: JSON.stringify(body)}
      : {credentials: 'same-origin', cache: 'no-store'};
    const response = await fetch(base + path, {...options, signal: AbortSignal.timeout(timeout || (body ? 90000 : 15000))});
    let data = null;
    try { data = await response.json(); } catch {}
    if (!response.ok) {
      const error = new Error(data?.message || `Request failed (${response.status})`);
      error.status = response.status; error.code = data?.error; error.data = data;
      throw error;
    }
    return data || {};
  }

  async function loadConfig(force) {
    if (!base) return null;
    if (!force && config && Date.now() - configAt < 30000) return config;
    if (configLoading) return configLoading;
    configLoading = (async () => {
      try {
        const [next, st] = await Promise.all([api('api/agent/config'), api('api/status').catch(() => null)]);
        config = next; status = st; configError = null;
      } catch (error) { configError = error; config = null; }
      configAt = Date.now();
      configLoading = null;
      paintButton(); paintPopover(); BT()?.refreshBlocks?.();
      return config;
    })();
    return configLoading;
  }

  const cliSpec = id => (config?.clis || []).find(c => c.id === id) || null;
  const loginState = id => (config?.logins && config.logins[id]) || (id === 'claude' ? config?.login : null) || {ready: false, reason: 'missing', editable: false};
  const loginReady = id => !!loginState(id).ready;
  function loginMessage(id) {
    if (id === 'claude') return 'No sandbox login on Hoster yet.';
    return `No ${cliSpec(id)?.label || id} sandbox login on Hoster yet.`;
  }
  // Why the report agent feature itself cannot start here (before the CLI login check).
  function baseUnavailable() {
    if (!base) return 'The sandbox terminal is not enabled on this Board.';
    if (configError) return configError.status === 401 ? 'Sign in to the terminal to use the agent.' : 'Terminal service unavailable.';
    if (!config) return 'Checking the agent...';
    if (!config.enabled) return 'The report agent is off on this Board.';
    const mount = BT()?.mount?.();
    if (mount?.ok === false) return mount.message || 'This report is not inside a finding folder.';
    return '';
  }
  // Why the agent cannot start for this report ('' when it can). A missing
  // per-CLI login is reported separately so the UI can offer Log in right there.
  function unavailable(cliId = config?.selected?.cli) {
    const baseReason = baseUnavailable();
    if (baseReason) return baseReason;
    if (cliId && cliSpec(cliId)?.sandbox_ready && !loginReady(cliId)) return loginMessage(cliId);
    return '';
  }
  function loginPrompt(cliId) {
    const spec = cliSpec(cliId);
    if (!spec || !spec.sandbox_ready || loginReady(cliId)) return null;
    if (cliId === 'claude') {
      return h('p', {className: 'hint ra-login-needed', dataset: {agentLoginNeeded: 'claude'}},
        h('a', {className: 'link-button', href: '#/settings', dataset: {agentLoginSettings: 'claude'}, onclick: () => closePopover()},
          'Claude Code needs a sandbox login on Hoster — Open Settings'));
    }
    return h('p', {className: 'hint ra-login-needed', dataset: {agentLoginNeeded: cliId}},
      h('button', {type: 'button', className: 'link-button', dataset: {agentLoginOpen: cliId}, onclick: () => openLogin(cliId)},
        `${spec.label} needs a sandbox login on Hoster — Log in`));
  }
  let loginDialog = null;
  function openLogin(cliId) {
    if (cliId === 'claude') { closePopover(); location.hash = '#/settings'; return; }
    const spec = cliSpec(cliId);
    if (!spec || !BT()?.connectTerminal) { window.BoardUI?.toast?.('The terminal service is not available for login.', 'warning', {timeout: 5000}); return; }
    if (loginDialog) loginDialog.close();
    const host = h('div', {className: 'ra-login-term', dataset: {agentLoginTerm: cliId}});
    const status = h('p', {className: 'hint ra-login-status', dataset: {agentLoginStatus: ''}, role: 'status', 'aria-live': 'polite', text: 'Starting login…'});
    const dialog = h('dialog', {className: 'ledger-dialog ra-login-dialog', dataset: {agentLoginDialog: cliId}},
      h('div', {className: 'ra-login-head'}, h('h2', {text: `Log in to ${spec.label}`}),
        h('button', {type: 'button', className: 'button sm ghost', dataset: {agentLoginClose: ''}, onclick: () => dialog.close()}, 'Close')),
      h('p', {className: 'hint', text: `Runs ${spec.label}'s normal login on Hoster in an isolated home. Finish it here; it is saved for sandbox agents.`}),
      status, host);
    document.body.appendChild(dialog);
    dialog.showModal();
    let handle = null, finished = false, closed = false;
    const notify = () => {
      paintPopover(); paintButton();
      updateListeners.forEach(fn => { try { fn(); } catch {} });
      BT()?.refreshBlocks?.();
    };
    dialog.addEventListener('close', () => {
      closed = true;
      try { handle?.dispose(); } catch {}
      dialog.remove();
      if (loginDialog === dialog) loginDialog = null;
    });
    (async () => {
      try {
        handle = await BT().connectTerminal(host, wsUrl(`kind=login&cli=${encodeURIComponent(cliId)}`), {
          open() { if (status.textContent === 'Starting login…') status.textContent = 'Complete the login in the terminal above. It ends when done.'; handle?.focus?.(); },
          msg(message) {
            if (closed) return;
            if (message.type === 'error') { status.textContent = message.message || 'The login could not start.'; status.dataset.tone = 'warn'; }
            else if (message.type === 'exit') {
              if (message.code === 0 && !finished) {
                finished = true; status.textContent = 'Login finished. Saving…';
                setTimeout(async () => {
                  let ready = false;
                  for (let attempt = 0; attempt < 10 && !closed; attempt++) {
                    await loadConfig(true);
                    ready = loginReady(cliId);
                    if (ready) break;
                    await new Promise(resolve => setTimeout(resolve, 150));
                  }
                  if (closed) return;
                  notify();
                  status.textContent = ready ? 'Login saved on Hoster.' : 'Login ended without saved credentials.';
                  status.dataset.tone = ready ? '' : 'warn';
                }, 150);
              } else if (message.code !== 0) { status.textContent = `Login ended (exit ${message.code}).`; status.dataset.tone = 'warn'; }
            }
          },
          note(text) { if (!closed) { status.textContent = text; status.dataset.tone = 'warn'; } },
          close() { if (!closed && !finished && status.textContent === 'Starting login…') { status.textContent = 'The login connection closed.'; status.dataset.tone = 'warn'; } },
        });
        if (closed) { try { handle.dispose(); } catch {} return; }
        handle.focus?.();
      } catch { if (!closed) { status.textContent = 'The login terminal could not open.'; status.dataset.tone = 'warn'; } }
    })();
    loginDialog = dialog;
  }
  // Agent connect needs no sandbox: it works for any report while the service flag is on.
  const connectAvailable = () => !!base && !configError && status?.agent_connect === true;
  const hasSession = () => session && session.state && session.state !== 'none';
  const running = () => LIVE.has(session?.state);

  // -- session polling -------------------------------------------------------------
  // GET /api/agent/session while the report is visible: every 3 s while the agent
  // is starting or working, every 10 s otherwise. Redraw only on change.
  function schedulePoll(delay) {
    clearTimeout(pollTimer);
    if (!sel || !base) return;
    const fast = session.state === 'starting' || session.state === 'working';
    pollTimer = setTimeout(pollSession, delay ?? (fast ? 3000 : 10000));
  }
  // The first poll for a report: when the drawer remembered the Agent tab but no agent runs
  // any more, tell it to stop waiting for that tab.
  async function firstPoll(key) {
    await pollSession();
    if (key === selKey && !hasSession() && BT()?.rememberedTab?.() === 'agent') BT()?.settleRestore?.();
    let wanted = null;
    try { wanted = sessionStorage.getItem(OPEN_AGENT); } catch {}
    if (wanted && wanted === key) {
      try { sessionStorage.removeItem(OPEN_AGENT); } catch {}
      if (hasSession()) { ensureAgentTab(); BT()?.openTab?.('agent'); }
    }
  }
  // Opening a report shows the agent working on it, if one is running: the report's own sandbox agent,
  // else a Herdr agent (the session that wrote it, one running in its finding folder, or the pane it was
  // written in), else the sandbox agent that just ended, else the last messages of an agent that
  // finished in the last days. Nothing is started or resumed here.
  const ATTACH_WITHIN = 8000;   // a slower answer comes too late: the user is reading by then
  async function attachOnOpen(key, polled, listed) {
    const opened = Date.now();
    try {
      await polled;
      if (key !== selKey) return;
      if (!running()) await listed;
      if (key !== selKey || Date.now() - opened > ATTACH_WITHIN) return;
      const T = BT(), item = running() ? null : await workingAgent();
      const last = item || hasSession() ? null : await recentLast(key);
      if (key !== selKey || pop) return;   // the Agent menu is open: the user is choosing by hand
      if (item) {
        const id = connectId(item);
        if (T?.autoOpens?.(id) && registerConnect(item)) T.autoOpenTab(id);
      } else if (hasSession()) { ensureAgentTab(); T?.autoOpenTab?.('agent'); }
      else if (last && T?.autoOpens?.(LAST_TAB)) { registerLast(last); T.autoOpenTab(LAST_TAB); }
    } catch (error) { console.error('Opening the report\'s agent failed:', error); }
    finally { if (key === selKey) BT()?.agentSettled?.(); }
  }
  async function workingAgent() {
    if (agentsView.key !== selKey) return null;
    const items = agentsView.items, lane = `${sel.family}/${sel.program}/${sel.lane}`;
    const wrote = items.find(item => item.author_match === 'session');
    if (wrote || !items.length) return wrote || null;
    // The finding folder as the terminal service resolves it (terminal_sandbox.py resolve_mount): 'reports/<FID>-…'.
    const mount = await BT()?.mountReady?.(), folder = mount?.ok && mount.folder ? `${lane}/${mount.folder}` : null;
    return (folder && items.find(item => item.cwd_relative === folder || item.cwd_relative?.startsWith(`${folder}/`)))
      || items.find(item => item.author_match === 'pane') || null;
  }
  let soonPoll = false;
  async function pollSession() {
    soonPoll = false;
    if (!sel || !base) return;
    const key = selKey;
    if (!document.hidden) {
      try { const next = await api(`api/agent/session?${query(sel)}`); if (key === selKey) setSession(next); }
      catch { /* quiet: the button keeps its last state */ }
    }
    if (key === selKey) schedulePoll();
  }
  function setSession(next) {
    next = next && typeof next === 'object' ? next : {state: 'none'};
    // The terminal's hello and the start answers do not carry the name: it stays until a status says otherwise.
    if (next.state !== 'none' && next.name === undefined && session.name) next = {...next, name: session.name};
    const sig = JSON.stringify([next.state, next.cli, next.model, next.permissions, next.effort, next.started, next.exit_code, next.viewers,
      next.name, next.stored]);
    if (sig === sessionSig) return;
    const wasLive = hasSession();
    session = next; sessionSig = sig;
    if (running() && lastAgents.sandbox) { lastAgents.sandbox = null; if (lastShown === 'sandbox') BT()?.removeTab?.(LAST_TAB); }   // it goes on in the Agent tab
    if (hasSession()) { ensureAgentTab(); BT()?.updateTab?.('agent', {label: session.name ? `Agent · ${session.name}` : 'Agent'}); }
    else if (wasLive) BT()?.removeTab?.('agent');
    paintAgentTab();
    paintButton(); paintPopover(); BT()?.refreshBlocks?.();
  }

  // -- the Agent button --------------------------------------------------------------
  function placeButton() {
    const toggle = document.querySelector('[data-term-toggle]');
    if (!toggle) { removeButton(); return null; }
    let button = document.querySelector('[data-agent-toggle]');
    if (button && button.isConnected) return button;
    let after = toggle.nextElementSibling?.matches('[data-term-reason]') ? toggle.nextElementSibling : toggle;
    if (after.nextElementSibling?.matches('[data-poc-download]')) after = after.nextElementSibling;   // Terminal, Download PoC, Agent
    button = h('button', {type: 'button', className: 'button subtle ra-toggle', dataset: {agentToggle: ''}, 'aria-haspopup': 'dialog', 'aria-expanded': 'false', onclick: onButton},
      icon('magic'), h('span', {className: 'ra-toggle-label', text: 'Agent'}),
      h('span', {className: 'ra-state', dataset: {agentState: ''}, hidden: true}, h('span', {className: 'ra-dot', 'aria-hidden': 'true'}), h('span', {className: 'ra-state-text'})),
      h('span', {className: 'ra-writer-dot', dataset: {agentWriterLive: ''}, hidden: true, 'aria-hidden': 'true'}));
    const reason = h('span', {className: 'hint ra-reason', dataset: {agentReason: ''}, id: `agent-reason-${Date.now().toString(36)}`, hidden: true});
    button.setAttribute('aria-describedby', reason.id);
    after.after(button, reason);
    paintButton();
    return button;
  }
  function removeButton() {
    document.querySelectorAll('[data-agent-toggle],[data-agent-reason]').forEach(el => el.remove());
    closePopover();
  }
  function paintButton() {
    const button = document.querySelector('[data-agent-toggle]');
    if (!button) return;
    const baseReason = baseUnavailable();
    const cli = config?.selected?.cli;
    const loginNeeded = !baseReason && cli && cliSpec(cli)?.sandbox_ready && !loginReady(cli);
    const agentReason = baseReason || (loginNeeded ? loginMessage(cli) : '');
    // Disabled only for a feature blocker (never just a missing CLI login: the
    // popover opens so Log in can be clicked right there).
    const blocked = !hasSession() && !connectAvailable();
    const reason = blocked && baseReason ? baseReason : '';
    const visibleReason = reason || (blocked && loginNeeded ? agentReason : '');
    const loading = !configError && !config && !!base;
    button.disabled = !!reason;
    const writer = writerItem();
    button.title = reason || (hasSession() ? `Agent: ${STATE_LABEL[session.state] || session.state}. Open the session.`
      : writer ? 'The agent that wrote this report is running. Open it from here.'
      : baseReason ? `Running agents on Hoster. ${baseReason}`
      : loginNeeded ? `Report agent: ${agentReason}`
      : 'Report agent: change the PoC format or ask a question');
    const dot = button.querySelector('[data-agent-writer-live]');
    if (dot) dot.hidden = !writer || hasSession();
    const reasonEl = document.querySelector('[data-agent-reason]');
    if (reasonEl) { reasonEl.textContent = loading ? '' : visibleReason; reasonEl.hidden = loading || !visibleReason; }
    const stateEl = button.querySelector('[data-agent-state]');
    stateEl.hidden = !hasSession();
    stateEl.dataset.state = session.state;
    stateEl.querySelector('.ra-state-text').textContent = STATE_LABEL[session.state] || '';
    button.dataset.state = session.state;
  }
  function onButton(event) {
    const button = event.currentTarget;
    if (pop && popAnchor === button) { closePopover(); return; }
    if (hasSession()) { ensureAgentTab(); BT()?.openTab?.('agent'); }
    openPopover(button, !hasSession());
  }

  // -- popover -----------------------------------------------------------------------
  function openPopover(anchor, focusForm) {
    closePopover();
    closeConvert();
    popAnchor = anchor;
    form.error = '';
    spawnView.open = false;
    const cfgCli = config?.selected?.cli, ready = c => c?.sandbox_ready && c.id;
    if (!form.cli || !config?.clis?.some(c => c.id === form.cli && c.sandbox_ready)) {
      form.cli = ready(config?.clis?.find(c => c.id === cfgCli)) || ready(config?.clis?.find(c => c.sandbox_ready)) || cfgCli || null;
      form.model = form.cli === cfgCli ? config?.selected?.model : config?.clis?.find(c => c.id === form.cli)?.default_model;
      form.effort = form.cli === cfgCli ? config?.selected?.effort : cliOf(form.cli)?.default_effort;
      form.permissions = form.cli === cfgCli ? config?.selected?.permissions : 'ask';
      form.custom = '';
    }
    form.saved = '';
    loadConfig();   // at most 30 s old when a run starts from here
    pop = h('div', {className: 'popover ra-pop', role: 'dialog', 'aria-label': 'Report agent', dataset: {agentPopover: ''}});
    document.body.appendChild(pop);
    anchor.setAttribute('aria-expanded', 'true');
    paintPopover();
    position(pop, anchor);
    loadAgents();
    loadLast();
    document.addEventListener('pointerdown', onOutside, true);
    document.addEventListener('keydown', onPopKey, true);
    window.addEventListener('resize', reposition);
    if (focusForm) pop.querySelector('[name="agent-sandbox"]:enabled, [data-agent-format], textarea')?.focus({preventScroll: true});
  }
  function closePopover(returnFocus) {
    if (!pop) return;
    pop.remove(); pop = null;
    popAnchor?.setAttribute('aria-expanded', 'false');
    if (returnFocus) popAnchor?.focus({preventScroll: true});
    popAnchor = null;
    document.removeEventListener('pointerdown', onOutside, true);
    document.removeEventListener('keydown', onPopKey, true);
    window.removeEventListener('resize', reposition);
  }
  const reposition = () => { if (pop && popAnchor) position(pop, popAnchor); if (convertMenu) position(convertMenu.el, convertMenu.anchor); };
  function onOutside(event) {
    if (pop?.contains(event.target) || popAnchor?.contains(event.target) || event.target.closest?.('dialog')) return;
    closePopover();
  }
  function onPopKey(event) {
    if (event.key === 'Escape' && !event.target.closest?.('dialog')) { event.preventDefault(); event.stopPropagation(); closePopover(true); }
  }
  // Below the anchor when it fits, else above; when neither fits, the side with
  // more room, with the height capped so the popover never covers its anchor.
  function position(el, anchor) {
    const r = anchor.getBoundingClientRect(), m = 8, gap = 6;
    el.style.maxHeight = '';
    const w = el.offsetWidth, natural = el.scrollHeight + 2;
    const below = window.innerHeight - r.bottom - gap - m, above = r.top - gap - m;
    const down = natural <= below || (natural > above && below >= above);
    const room = Math.max(120, down ? below : above);
    const ht = Math.min(natural, room);
    el.style.maxHeight = `${Math.round(room)}px`;
    const left = Math.max(m, Math.min(r.left, window.innerWidth - w - m));
    const top = down ? r.bottom + gap : r.top - gap - ht;
    Object.assign(el.style, {left: `${Math.round(left)}px`, top: `${Math.round(top)}px`});
  }

  function paintPopover() {
    if (!pop) return;
    const active = document.activeElement && pop.contains(document.activeElement) ? document.activeElement : null;
    const focusedKey = active ? focusKey(active) : null;
    const caret = active && 'selectionStart' in active ? [active.selectionStart, active.selectionEnd] : null;
    const live = running();
    const head = h('div', {className: 'ra-head'}, h('h2', {className: 'ra-title', text: 'Report agent'}),
      hasSession() ? statePill(session.state) : null);
    const parts = [head];
    if (hasSession()) parts.push(liveSection());
    // Without a usable report agent (outside a finding folder, feature off) the
    // popover offers only the running agents, with one muted line saying why.
    // A missing CLI login is handled inside startForm with a clickable Log in.
    const startReason = baseUnavailable(), hosterReason = hosterUnavailable();
    if (!live && !startReason && session.stored) parts.push(savedSection());
    if (live ? spawnView.open && !hosterReason : !startReason || !hosterReason) parts.push(startForm(startReason, hosterReason));
    else if (!live) parts.push(h('p', {className: 'hint ra-start-off', dataset: {agentStartOff: ''}, text: startReason}));
    else if (!hosterReason) {
      parts.push(h('button', {type: 'button', className: 'button sm ghost ra-another', dataset: {agentAction: 'spawn-open'}, title: 'Start another agent on Hoster in this report\'s folder, without a sandbox',
        onclick: () => { spawnView.open = true; paintPopover(); pop?.querySelector('[name="agent-ask"]')?.focus({preventScroll: true}); }}, icon('plus'), ' Another agent, without a sandbox'));
    }
    parts.push(connectSection());
    if (config?.enabled && !configError) parts.push(updateLine());
    parts.push(h('a', {className: 'ra-manage hint', href: '#/agents', dataset: {agentManage: ''}, onclick: () => closePopover()}, icon('magic'), ' Manage all agents'));
    pop.replaceChildren(...parts);
    paintConnect();
    const again = focusedKey ? pop.querySelector(focusedKey) : null;
    if (again) { again.focus({preventScroll: true}); if (caret) { try { again.setSelectionRange(caret[0], caret[1]); } catch {} } }
    if (popAnchor) position(pop, popAnchor);
  }
  const focusKey = el => (el.dataset.agentFormat ? `[data-agent-format="${el.dataset.agentFormat}"]` : el.name ? `[name="${el.name}"]` : el.dataset.agentAction ? `[data-agent-action="${el.dataset.agentAction}"]` : null);
  function statePill(state) {
    return h('span', {className: 'ra-pill', dataset: {state}}, h('span', {className: 'ra-dot', 'aria-hidden': 'true'}), STATE_LABEL[state] || state);
  }

  function liveSection() {
    const live = running();
    const bits = [session.started ? `Started ${ago(session.started)}` : null].filter(Boolean);
    if (session.state === 'exited') bits.push(`exit code ${session.exit_code ?? '?'}`);
    const stop = h('button', {type: 'button', className: 'button sm subtle', dataset: {agentAction: 'stop'}, text: live ? 'Stop' : 'Close session',
      title: live ? 'Stop the agent' : 'End the finished session and clear its output', onclick: () => stopAgent(live)});
    const openTab = h('button', {type: 'button', className: 'button sm primary', dataset: {agentAction: 'open'}, onclick: () => { ensureAgentTab(); BT()?.openTab?.('agent'); closePopover(); }},
      icon('terminal'), ' Open Agent tab');
    return h('div', {className: 'ra-live'},
      h('div', {className: 'ra-live-row'}, liveControls('pop')),
      bits.length ? h('p', {className: 'ra-sub', text: bits.join(' · ')}) : null,
      live ? h('p', {className: 'hint ra-copy', dataset: {agentModeCopy: session.permissions || 'ask'}, text: PERM_COPY[session.permissions] || PERM_COPY.ask}) : null,
      h('div', {className: 'ra-actions'}, stop, startOverButton(() => closePopover()), openTab));
  }

  // Why no agent can start on Hoster from here ('' when one can).
  function hosterUnavailable() {
    if (!base || configError || status?.agent_connect !== true) return 'Agents on Hoster are off on this Board.';
    if (BT()?.mount?.()?.ok === false) return 'Spawning here needs a report inside a finding folder. Use the Agents page to spawn in a lane.';
    if (status.agent_spawn === false) return 'Spawning agents is only allowed from localhost or Tailscale addresses.';
    return status.agent_spawn === true ? '' : 'This terminal service does not spawn agents.';
  }
  // One form for both kinds of agent. The Sandbox slider picks where it runs and which settings show; the
  // first prompt is optional everywhere. When only one side can start, the slider is fixed and says why.
  function startForm(sandboxReason, hosterReason) {
    const live = running();
    const inSandbox = !live && !sandboxReason && (!!hosterReason || wantsSandbox());
    const fixed = live ? 'The sandbox agent of this report is already running.' : sandboxReason || (status?.agent_connect === true && status.agent_spawn === false ? hosterReason : '');
    const choice = !fixed && !hosterReason;
    const loginNeeded = inSandbox && form.cli && cliSpec(form.cli)?.sandbox_ready && !loginReady(form.cli);
    const slider = !choice && !fixed ? null : h('label', {className: 'ra-switch', dataset: {agentSandbox: inSandbox ? 'on' : 'off'}},
      h('input', {type: 'checkbox', role: 'switch', name: 'agent-sandbox', className: 'set-switch', checked: inSandbox, disabled: !choice || form.busy,
        onchange: event => { setWantsSandbox(event.target.checked); form.error = ''; form.errorCode = ''; paintPopover(); }}),
      h('span', {className: 'ra-switch-text'}, h('span', {className: 'ra-switch-name', text: 'Sandbox'}),
        h('span', {className: 'hint', dataset: fixed && !live && !sandboxReason ? {agentSpawnOff: 'client-ip'} : {},
          text: fixed || (inSandbox ? 'Isolated, with browsers and tools. It has this report.' : 'Straight on Hoster, in this report\'s folder.')})));
    const chips = inSandbox ? h('div', {className: 'ra-chips', role: 'group', 'aria-label': 'Change PoC format'},
      FORMATS.map(([id, label]) => h('button', {type: 'button', className: 'ra-chip', dataset: {agentFormat: id}, 'aria-pressed': String(form.format === id),
        onclick: () => { form.format = form.format === id ? null : id; form.error = ''; syncChips(); paintHint(); }}, label))) : null;
    // With a chip picked the textarea holds optional extra instructions (sent as task.note);
    // without one it is the first prompt. Empty: the agent starts and waits.
    const areaLabel = h('div', {className: 'ra-label', dataset: {agentAreaLabel: ''}});
    const area = h('textarea', {name: 'agent-ask', className: 'ra-ask', rows: 2, value: form.text,
      oninput: event => { form.text = event.target.value; form.error = ''; paintHint(); }});
    const converting = () => inSandbox && !!form.format;
    const syncChips = () => {
      chips?.querySelectorAll('[data-agent-format]').forEach(b => b.setAttribute('aria-pressed', String(b.dataset.agentFormat === form.format)));
      areaLabel.textContent = converting() ? 'Anything else? (optional)' : 'First prompt (optional)';
      area.placeholder = converting() ? 'Anything else? (optional)' : inSandbox ? 'Empty: it reads the report and waits for you' : 'Empty: it starts and waits for you';
      area.setAttribute('aria-label', converting() ? 'Extra instructions for the format change (optional)' : 'First prompt (optional)');
    };
    syncChips();
    const fields = inSandbox ? modelFields(form, quiet => { form.error = ''; form.saved = ''; if (quiet) paintHint(); else paintPopover(); }, 'agent') : [
      h('label', {className: 'ra-field'}, h('span', {className: 'ra-field-label', text: 'Agent'}),
        h('select', {name: 'spawn-kind', className: 'ra-select', 'aria-label': 'Agent kind', onchange: event => { spawnView.kind = event.target.value; form.error = ''; paintHint(); }},
          SPAWN_KINDS.map(id => h('option', {value: id, selected: id === spawnView.kind}, KIND_LABEL[id] || id)))),
      h('label', {className: 'ra-field'}, h('span', {className: 'ra-field-label', text: 'Name'}),
        h('input', {type: 'text', name: 'spawn-name', value: spawnView.name, maxlength: '32', placeholder: 'Optional', autocomplete: 'off', spellcheck: 'false', 'aria-label': 'Agent name (optional)',
          oninput: event => { spawnView.name = event.target.value; form.error = ''; paintHint(); }}))];
    // "Make default": the popover is where Ryu works, so the default can be set there too.
    const differs = inSandbox && differsFromDefault(form.cli, effectiveModel(form), form.permissions, form.effort);
    const makeDefault = h('button', {type: 'button', className: 'button sm ghost ra-make-default', dataset: {agentAction: 'make-default'},
      title: 'Save this CLI, model, reasoning and permission mode as the default (Settings)',
      onclick: () => saveDefaultFromForm()}, 'Make default');
    const savedNote = inSandbox && form.saved ? h('span', {className: 'hint ra-saved', dataset: {agentSaved: ''}, text: form.saved}) : null;
    const permNote = inSandbox && form.permissions && form.permissions !== 'ask' ? h('p', {className: 'hint ra-perm-note', dataset: {agentPermNote: form.permissions}, text: PERM_HINT[form.permissions]}) : null;
    const hint = h('p', {className: 'hint ra-hint', dataset: {agentHint: ''}, role: 'status', 'aria-live': 'polite'});
    const startOver = inSandbox && form.errorCode === 'start_over_needed' ? startOverButton(() => { form.error = ''; form.errorCode = ''; }) : null;
    const start = h('button', {type: 'button', className: 'button primary sm', dataset: {agentAction: 'start'}, onclick: () => (inSandbox ? startFromForm() : spawnFromForm())}, icon('play'), ' Spawn');
    const wrap = h('div', {className: 'ra-form', dataset: {agentStartForm: inSandbox ? 'sandbox' : 'hoster'}},
      slider, areaLabel, area,
      chips ? h('div', {className: 'ra-label', text: 'Or change the PoC format'}) : null, chips,
      h('div', {className: 'ra-models'}, fields),
      permNote,
      (differs || savedNote) ? h('div', {className: 'ra-default-row'}, savedNote, differs && effectiveModel(form) !== null ? makeDefault : null) : null,
      hint, startOver,
      h('div', {className: 'ra-actions'}, start));
    function paintHint() {
      const problem = inSandbox ? formProblem() : spawnProblem();
      const reason = loginNeeded ? loginMessage(form.cli) : '';
      hint.textContent = form.error || reason || problem.text;
      hint.dataset.tone = form.error || reason || problem.bad ? 'warn' : '';
      start.disabled = !!reason || problem.bad || form.busy;
      start.lastChild.textContent = form.busy ? ' Starting' : converting() ? ` Convert to ${FORMAT_LABEL[form.format]}` : ' Spawn';
    }
    paintHint();
    return wrap;
  }
  // {bad, text} for each side of the start form.
  function promptProblem(text, limit, tooLong) {
    if (!text.trim()) return {bad: false, text: ''};
    if (unsafe(text)) return {bad: true, text: UNSAFE_TEXT};
    return bytes(text) > limit ? {bad: true, text: tooLong} : {bad: false, text: ''};
  }
  const formText = () => form.text.replace(/\r\n?/g, '\n');
  function formProblem() {
    if (effectiveModel(form) === null) return {bad: true, text: 'Custom model ids use lowercase letters, digits, dots and dashes.'};
    if (!form.format) return promptProblem(formText(), MAX_ASK, 'The first prompt is too long (8 KiB at most).');
    const problem = promptProblem(formText(), MAX_NOTE, 'The extra instructions are too long (2 KiB at most).');
    return problem.bad || !form.text.trim() ? problem : {bad: false, text: 'Sent with the format change as your extra instructions.'};
  }
  function spawnProblem() {
    const name = spawnView.name.trim();
    if (name && !SPAWN_NAME_RE.test(name)) return {bad: true, text: 'A name is 1-32 lowercase letters, digits, dashes or underscores, starting with a letter.'};
    return promptProblem(formText(), SPAWN_PROMPT_MAX, 'The first prompt is too long (8 KiB at most).');
  }
  // The model to send: the select, or the custom field (null when the custom id is invalid).
  function effectiveModel(state) {
    if (state.model !== '__custom') return state.model;
    return CUSTOM_RE.test(state.custom) ? state.custom : null;
  }

  // CLI and model selects (popover override and Settings). onChange repaints.
  function modelFields(state, onChange, prefix) {
    const clis = config?.clis || [];
    const cliSelect = h('select', {name: `${prefix}-cli`, className: 'ra-select', 'aria-label': 'CLI',
      onchange: event => { state.cli = event.target.value; const next = clis.find(c => c.id === state.cli); state.model = next?.default_model || 'default'; state.custom = '';
        state.effort = next?.default_effort ?? null; if (!(next?.permissions || ['ask']).includes(state.permissions)) state.permissions = 'ask'; onChange(); }},
    clis.map(c => {
      const login = c.sandbox_ready && !loginReady(c.id);
      return h('option', {value: c.id, disabled: !c.sandbox_ready, selected: c.id === state.cli},
        c.sandbox_ready ? `${c.label}${login ? ` (${NEEDS_LOGIN})` : ''}${c.available ? '' : ' (not found on Hoster)'}` : `${c.label} (${NEEDS_LOGIN})`);
    }));
    const cli = clis.find(c => c.id === state.cli);
    const models = cli?.models || ['default'];
    if (state.model && state.model !== '__custom' && !models.includes(state.model)) { state.custom = state.model; state.model = cli?.custom_models ? '__custom' : (cli?.default_model || 'default'); }
    const modelSelect = h('select', {name: `${prefix}-model`, className: 'ra-select', 'aria-label': 'Model',
      onchange: event => { state.model = event.target.value; onChange(); }},
    models.map(m => h('option', {value: m, selected: m === state.model}, cli?.model_labels?.[m] || (m === 'default' ? 'CLI default' : m))),
    cli?.custom_models ? h('option', {value: '__custom', selected: state.model === '__custom'}, 'Custom...') : null);
    const out = [h('label', {className: 'ra-field'}, h('span', {className: 'ra-field-label', text: 'CLI'}), cliSelect),
      h('label', {className: 'ra-field'}, h('span', {className: 'ra-field-label', text: 'Model'}), modelSelect)];
    const efforts = cli?.efforts || [];
    if (!efforts.length) state.effort = null;
    else if (!efforts.includes(state.effort)) state.effort = cli.default_effort || efforts[0];
    const perms = cli?.permissions || ['ask'];
    if (!perms.includes(state.permissions)) state.permissions = 'ask';
    if (efforts.length) {
      out.push(h('label', {className: 'ra-field'}, h('span', {className: 'ra-field-label', text: 'Reasoning'}),
        h('select', {name: `${prefix}-effort`, className: 'ra-select', 'aria-label': 'Reasoning effort', onchange: event => { state.effort = event.target.value; onChange(); }},
          efforts.map(e => h('option', {value: e, selected: e === state.effort}, effortLabel(e))))));
    }
    out.push(h('label', {className: 'ra-field'}, h('span', {className: 'ra-field-label', text: 'Permissions'}),
      h('select', {name: `${prefix}-permissions`, className: 'ra-select', 'aria-label': 'Permission mode', disabled: perms.length < 2,
        dataset: {mode: state.permissions}, onchange: event => { state.permissions = event.target.value; onChange(); }},
      perms.map(m => h('option', {value: m, selected: m === state.permissions}, config?.permission_modes?.find(x => x.id === m)?.label || m)))));
    if (state.model === '__custom') {
      const valid = CUSTOM_RE.test(state.custom);
      const input = h('input', {name: `${prefix}-custom`, className: 'ra-custom', type: 'text', value: state.custom, placeholder: 'model id', spellcheck: 'false', autocomplete: 'off',
        'aria-label': 'Custom model id', 'aria-invalid': String(!!state.custom && !valid),
        oninput: event => { state.custom = event.target.value.trim(); event.target.setAttribute('aria-invalid', String(!!state.custom && !CUSTOM_RE.test(state.custom))); onChange(true); }});
      out.push(h('label', {className: 'ra-field ra-field-custom'}, h('span', {className: 'ra-field-label', text: 'Model id'}), input));
    }
    const prompt = state.cli && !String(prefix).startsWith('set-') && loginPrompt(state.cli);
    if (prompt) out.push(prompt);
    return out;
  }

  // -- saved conversation (kept across sandbox resets and service restarts) -----------------------
  // "Start over": stop, clear the saved conversation and reset the sandbox (every trace of a looser run).
  function startOverButton(after) {
    return h('button', {type: 'button', className: 'button sm subtle ra-start-over', dataset: {agentAction: 'start-over'},
      title: 'Stop the agent, clear its saved conversation and reset the sandbox (the Terminal shell restarts too)',
      onclick: async () => {
        const ok = await confirmDialog({title: 'Start over?', confirm: 'Start over', id: 'start-over',
          lines: ['The agent stops, its saved conversation is cleared and the sandbox is reset (the Terminal shell restarts).', 'Its /work folder (scratch files and installed tools) is emptied. Files in the report folder stay.']});
        if (!ok) return;
        const key = selKey;
        try { await api('api/agent/forget', {selector: sel, reset: true}); }
        catch (error) { window.BoardUI?.toast?.(`Not done: ${error.message}`, 'warning', {timeout: 8000}); return; }
        if (key !== selKey) return;
        after?.();
        setSession({state: 'none'});
        window.BoardUI?.toast?.('Started over: a new sandbox and no saved conversation.', 'success', {timeout: 4000});
        paintPopover();
      }}, icon('refresh'), ' Start over');
  }
  function savedSection() {
    const stored = session.stored || {};
    if (resumeForm.key !== selKey) Object.assign(resumeForm, {model: stored.model, effort: stored.effort, permissions: stored.permissions || 'ask', busy: false, error: '', key: selKey, code: ''});
    const spec = cliOf(stored.cli);
    const chip = (field, label, values, text) => h('select', {name: `resume-${field}`, className: 'ra-chip-select', 'aria-label': label, title: `${label} for the resumed agent`,
      disabled: resumeForm.busy, dataset: {mode: field === 'permissions' ? resumeForm[field] : null},
      onchange: event => { resumeForm[field] = event.target.value; resumeForm.error = ''; paintPopover(); }},
    values.map(value => h('option', {value, selected: value === resumeForm[field]}, text(value))));
    const chips = h('span', {className: 'ra-live-controls'}, h('span', {className: 'ra-chip-static', text: cliLabel(stored.cli) || 'Agent'}));
    if (spec) {
      const models = [...(spec.models || [])];
      if (resumeForm.model && !models.includes(resumeForm.model)) models.push(resumeForm.model);
      chips.append(chip('model', 'Model', models, m => modelLabel(m, stored.cli)));
      if ((spec.efforts || []).length && resumeForm.effort) chips.append(chip('effort', 'Reasoning', spec.efforts, e => `${effortLabel(e)} reasoning`));
      chips.append(chip('permissions', 'Permissions', spec.permissions || ['ask'], m => PERM_SHORT[m] || m));
    }
    const resume = h('button', {type: 'button', className: 'button primary sm', dataset: {agentAction: 'resume'}, disabled: resumeForm.busy,
      onclick: () => resumeSaved()}, icon('play'), resumeForm.busy ? ' Resuming' : ' Resume');
    const clean = h('button', {type: 'button', className: 'button sm subtle', dataset: {agentAction: 'forget'}, disabled: resumeForm.busy,
      title: 'Clear the saved conversation', onclick: () => forgetSaved()}, 'Clean up');
    return h('section', {className: 'ra-saved-conv', dataset: {agentSaved: ''}},
      h('div', {className: 'ra-saved-head'}, h('h3', {text: session.name ? `Saved conversation: ${session.name}` : 'Saved conversation'}),
        stored.updated ? h('span', {className: 'hint', text: `Last active ${ago(stored.updated)}`}) : null),
      h('p', {className: 'hint ra-copy', text: 'The agent stopped (a restart, Stop or its own exit). Resume continues the same conversation; Spawn below starts a fresh one.'}),
      h('div', {className: 'ra-live-row'}, chips),
      resumeForm.error ? h('p', {className: 'hint ra-error', role: 'status', text: resumeForm.error}) : null,
      resumeForm.code === 'start_over_needed' ? startOverButton(() => { resumeForm.key = ''; }) : null,
      h('div', {className: 'ra-actions'}, clean, resume));
  }
  async function resumeSaved() {
    const key = selKey, stored = session.stored || {};
    const body = {selector: sel};
    for (const field of ['model', 'effort', 'permissions']) if (resumeForm[field] && resumeForm[field] !== stored[field]) body[field] = resumeForm[field];
    resumeForm.busy = true; resumeForm.error = ''; resumeForm.code = ''; paintPopover();
    try {
      const info = await api('api/agent/resume', body);
      if (key !== selKey) return;
      resumeForm.busy = false; resumeForm.key = '';
      setSession(info);
      ensureAgentTab();
      BT()?.openTab?.('agent');
      closePopover();
      schedulePoll(1500);
    } catch (error) {
      if (key !== selKey) return;
      resumeForm.busy = false; resumeForm.error = error.message || 'The agent could not resume.'; resumeForm.code = error.code || '';
      paintPopover();
    }
  }
  async function forgetSaved() {
    const ok = await confirmDialog({title: 'Clean up this agent?', confirm: 'Clean up', id: 'forget',
      lines: ['Its saved conversation is cleared; it cannot be resumed.', 'Its /work folder (scratch files and installed tools) goes too, unless the sandbox is still up. Files in the report folder stay.']});
    if (!ok) return;
    const key = selKey;
    try { await api('api/agent/forget', {selector: sel}); }
    catch (error) { window.BoardUI?.toast?.(`Not cleaned up: ${error.message}`, 'warning', {timeout: 8000}); return; }
    if (key !== selKey) return;
    resumeForm.key = '';
    setSession({state: 'none'});
    paintPopover();
  }

  // -- start and stop ----------------------------------------------------------------
  // Every start says exactly what the user sees (review: a start that left the mode to the server's
  // current default could run in bypass while this tab still showed "Ask", after a change elsewhere).
  function runChoice(cli, model, permissions, effort) {
    const out = {cli, model, permissions: permissions || 'ask'};
    if (effort) out.effort = effort;
    return out;
  }
  // The popover's choice differs from the saved default (offers Make default).
  function differsFromDefault(cli, model, permissions, effort) {
    const selected = config?.selected || {};
    return cli !== selected.cli || model !== selected.model || (permissions || 'ask') !== (selected.permissions || 'ask')
      || (effort ?? null) !== (selected.effort ?? null);
  }
  async function saveDefaultFromForm() {
    const model = effectiveModel(form);
    if (model === null || !form.cli) return;
    const body = {cli: form.cli, model, permissions: form.permissions || 'ask'};
    if (form.effort) body.effort = form.effort;
    try {
      config = await api('api/agent/config', body); configAt = Date.now(); configError = null;
      form.saved = 'Saved as the default for every device.';
    } catch (error) { form.error = `Not saved: ${error.message}`; }
    paintPopover(); paintButton();
  }
  // Off the slider: a Herdr agent on Hoster in this report's folder.
  async function spawnFromForm() {
    if (spawnProblem().bad || form.busy) return;
    const key = selKey, body = {selector: sel, kind: SPAWN_KINDS.includes(spawnView.kind) ? spawnView.kind : 'claude'};
    if (spawnView.name.trim()) body.name = spawnView.name.trim();
    if (form.text.trim()) body.prompt = formText();
    form.busy = true; form.error = ''; paintPopover();
    try {
      const result = await api('api/agents/spawn', body);
      form.busy = false;
      window.BoardUI?.toast?.(result.warning || `Agent spawned in Herdr: ${result.workspace}, tab ${result.tab}.`, result.warning ? 'warning' : 'success', {timeout: result.warning ? 8000 : 5000});
      if (key !== selKey) return;
      form.text = ''; spawnView.name = ''; spawnView.kind = 'claude'; spawnView.open = false;
      const item = result.agent;
      if (item?.pane_id && item.terminal_id && item.session_ref) openConnect(item);
      else { paintPopover(); loadAgents(); }
    } catch (error) {
      form.busy = false;
      if (key === selKey) { form.error = error.message || 'The agent could not be spawned.'; paintPopover(); }
    }
  }
  async function startFromForm() {
    if (formProblem().bad || form.busy) return;
    const spec = cliSpec(form.cli);
    if (spec?.sandbox_ready && !loginReady(form.cli)) { openLogin(form.cli); return; }
    const text = formText(), typed = !!text.trim();
    const task = form.format ? {kind: 'poc_format', format: form.format, ...(typed ? {note: text} : {})} : typed ? {kind: 'ask', text} : {kind: 'ready'};
    form.busy = true; form.error = ''; paintPopover();
    const error = await start(task, runChoice(form.cli, effectiveModel(form), form.permissions, form.effort));
    form.busy = false;
    if (error) {
      form.error = error; form.errorCode = lastErrorCode; paintPopover();
      if (lastErrorCode === 'login_missing' && form.cli) openLogin(form.cli);
      return;
    }
    form.errorCode = '';
    form.text = ''; form.format = null; form.cli = null;   // the next start begins from the saved default again
    closePopover();
  }
  // Returns '' on success, else the message to show (its code in lastErrorCode).
  let lastErrorCode = '';
  async function start(task, extra = {}) {
    const key = selKey;
    lastErrorCode = '';
    try {
      const info = await api('api/agent/start', {selector: sel, task, ...extra});
      if (key !== selKey) return '';
      setSession(info);
    } catch (error) {
      if (key !== selKey) return '';
      if (error.code === 'agent_running' && error.data?.agent) { setSession(error.data.agent); ensureAgentTab(); BT()?.openTab?.('agent'); return 'An agent is already running for this report. Opened it.'; }
      if (error.code === 'login_missing' || error.code === 'report_agent_disabled' || error.code === 'cli_not_sandbox_ready') loadConfig(true);
      lastErrorCode = error.code || '';
      return error.message || 'The agent could not start.';
    }
    ensureAgentTab();
    BT()?.openTab?.('agent');
    schedulePoll(1500);
    return '';
  }
  async function stopAgent(confirmFirst) {
    if (confirmFirst && !(await confirmStop())) return;
    const key = selKey;
    try { await api('api/agent/stop', {selector: sel}); }
    catch (error) { window.BoardUI?.toast?.(`Not stopped: ${error.message}`, 'warning'); return; }
    if (key !== selKey) return;
    setSession({state: 'none'});
    closePopover();
    window.BoardUI?.toast?.('Agent stopped. Its edits stay in the report folder.', 'success', {timeout: 4000});
  }
  // Same dialog as finding-actions.js confirmDialog(), through BoardLedgerActions.dialog.
  function confirmDialog({title, lines, confirm, id}) {
    const LA = window.BoardLedgerActions;
    if (typeof LA?.dialog !== 'function') return Promise.resolve(window.confirm(title));
    return new Promise(resolve => {
      const node = LA.dialog(title, `report-agent-${id}-text`);
      node.classList.add('ra-dialog');
      let answer = false;
      const yes = h('button', {type: 'button', className: 'button danger-button', dataset: {agentConfirm: id}, text: confirm, onclick: () => { answer = true; node.close(); }});
      const no = h('button', {type: 'button', className: 'button subtle', text: 'Cancel', onclick: () => node.close()});
      node.append(h('div', {id: `report-agent-${id}-text`}, lines.map(text => h('p', {className: 'hint', text}))),
        h('div', {className: 'ledger-dialog-actions'}, yes, no));
      node.addEventListener('close', () => resolve(answer));
      node.showModal(); no.focus();
    });
  }
  const confirmStop = () => confirmDialog({title: 'Stop the agent?', confirm: 'Stop agent', id: 'stop',
    lines: ['The agent stops now, even in the middle of a step.', 'Edits it already made stay in the report folder. The Agent tab closes.']});

  // -- Agent tab (kind=agent) ------------------------------------------------------
  function ensureAgentTab() {
    const T = BT();
    if (!T?.registerTab || !sel || T.tabs().includes('agent')) return;
    T.registerTab({id: 'agent', label: session.name ? `Agent · ${session.name}` : 'Agent', title: 'Report agent session (in the sandbox)', connect: connectAgent});
  }
  // CLI, model, reasoning and mode are the chips (liveControls); the meta line keeps the rest.
  function agentMeta() {
    const bits = [];
    if (session.viewers > 1) bits.push(`${session.viewers} viewers`);
    if (session.state === 'exited') bits.push(`exit code ${session.exit_code ?? '?'}`);
    return bits.join(' · ');
  }
  function paintAgentTab() {
    if (!agentTab?.connected) return;
    const state = session.state === 'none' ? 'exited' : session.state;
    agentTab.api.setStatus(state, STATE_LABEL[state] || state, state === 'waiting' ? 'The agent is quiet: it is probably waiting for your answer.' : '');
    agentTab.api.setMeta(agentMeta());
    agentTab.api.setControls?.(hasSession() ? liveControls('drawer') : null);
  }

  // -- a running agent's model, reasoning and permission mode, changed in place ------------------
  // Chips in the Agent tab header and the popover's live section (Ryu: "click on those and modify them
  // right then and there"). A change restarts the CLI with --continue: same sandbox, files and
  // conversation (POST /api/agent/reconfigure). Claude Code reads its permission policy once, so a mode
  // can only change this way.
  let applying = false;
  function liveControls(where) {
    const spec = cliOf(session.cli);
    const wrap = h('span', {className: 'ra-live-controls', dataset: {agentLiveControls: where}},
      h('span', {className: 'ra-chip-static', text: cliLabel(session.cli) || 'Agent'}));
    if (!spec || !session.model) return wrap;
    const locked = applying || !running();
    const chip = (field, label, values, current, text) => h('select', {name: `${where}-live-${field}`, className: 'ra-chip-select', 'aria-label': label,
      title: locked ? `${label}: ${text(current)}` : `${label}: pick another to restart the agent with it (it keeps the conversation)`,
      disabled: locked, dataset: {liveField: field, mode: field === 'permissions' ? current : null},
      onchange: event => applyLive(field, event.target.value)},
    values.map(value => h('option', {value, selected: value === current}, text(value))));
    const models = [...(spec.models || [])];
    if (!models.includes(session.model)) models.push(session.model);
    wrap.append(chip('model', 'Model', models, session.model, m => modelLabel(m, session.cli)));
    if ((spec.efforts || []).length && session.effort) wrap.append(chip('effort', 'Reasoning', spec.efforts, session.effort, e => `${effortLabel(e)} reasoning`));
    wrap.append(chip('permissions', 'Permissions', spec.permissions || ['ask'], session.permissions || 'ask', m => PERM_SHORT[m] || m));
    if (applying) wrap.append(h('span', {className: 'hint ra-applying', dataset: {agentApplying: ''}, text: 'Restarting...'}));
    return wrap;
  }
  function paintAgentControls() { paintAgentTab(); paintPopover(); }
  async function applyLive(field, value) {
    if (applying || !running()) return;
    const key = selKey;
    const label = field === 'model' ? modelLabel(value, session.cli) : field === 'effort' ? `${effortLabel(value)} reasoning` : PERM_SHORT[value] || value;
    // Ask only when something is lost (a step in progress) or the change is the dangerous mode.
    if (session.state === 'working' || value === 'bypass') {
      const lines = ['It restarts and continues the same conversation (claude --continue). Files in the report folder stay.'];
      if (session.state === 'working') lines.unshift('It is working right now: the current step stops.');
      if (field === 'permissions') lines.push(PERM_HINT[value]);
      const ok = await confirmDialog({title: `Switch the agent to ${label}?`, confirm: 'Restart with it', id: 'reconfigure', lines});
      if (!ok || key !== selKey) { paintAgentControls(); return; }
    }
    applying = true; paintAgentControls();
    try {
      const info = await api('api/agent/reconfigure', {selector: sel, [field]: value});
      if (key === selKey) {
        setSession(info);
        handles.get('agent')?.reconnect?.();   // attach to the new process (scrollback replays the conversation)
        window.BoardUI?.toast?.(`Agent restarted: ${label}.`, 'success', {timeout: 3000});
      }
    } catch (error) {
      if (key === selKey) window.BoardUI?.toast?.(`Not changed: ${error.message}`, 'warning', {timeout: 8000});
    }
    applying = false;
    if (key === selKey) { paintAgentControls(); schedulePoll(1000); }
  }
  const wsUrl = q => `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}${base}ws?${q}`;

  // Shared WebSocket attach for a tab: same messages for kind=agent and kind=connect.
  function attachSocket(id, container, tabApi, q, handlers) {
    const made = tabApi.createTerm({onData: d => send({t: 'in', d}), agent: true, localDrag: !!handlers.localDrag});
    let ws = null, closed = false, failed = false, retry = 0, timer = null;
    function send(message) { if (!ws || ws.readyState !== 1) return false; ws.send(JSON.stringify(message)); return true; }
    function open() {
      if (closed) return;
      failed = false;
      tabApi.setStatus(retry ? 'reconnecting' : 'connecting', retry ? 'Reconnecting' : 'Connecting');
      const socket = new WebSocket(wsUrl(q));
      socket.binaryType = 'arraybuffer';
      ws = socket;
      made.size.attach(send, {fresh: !retry});
      socket.onopen = () => { if (ws === socket) made.refit(); };
      socket.onmessage = event => {
        if (ws !== socket) return;
        if (typeof event.data !== 'string') { made.term.write(new Uint8Array(event.data)); handlers.output?.(); return; }
        let message; try { message = JSON.parse(event.data); } catch { return; }
        made.size.message(message);
        if (message.type === 'hello') { made.term.reset(); retry = 0; tabApi.note(''); }
        if (message.type === 'error') { failed = true; tabApi.note(message.message || 'Could not attach.'); tabApi.setStatus('error', 'Error'); }
        if (message.type === 'closed') tabApi.note(message.message || 'The session closed.');
        handlers.message?.(message);
      };
      socket.onclose = () => {
        if (ws !== socket) return;
        ws = null;
        if (closed || failed || handlers.ended?.()) return;
        retry = Math.min((retry || 1000) * 2, 30000);
        tabApi.setStatus('reconnecting', 'Reconnecting');
        timer = setTimeout(open, retry);
      };
    }
    open();
    const handle = {
      dispose() { closed = true; clearTimeout(timer); const old = ws; ws = null; try { old?.close(); } catch {} made.dispose(); if (handles.get(id) === handle) handles.delete(id); handlers.disposed?.(); },
      // Attach again at once (the agent process was replaced by reconfigure).
      reconnect() { if (closed) return; clearTimeout(timer); const old = ws; ws = null; try { old?.close(); } catch {} retry = 0; failed = false; open(); },
      focus() { made.term.focus(); },
      refit: made.refit,
      term: made.term,
      send,
    };
    handles.set(id, handle);
    return handle;
  }

  function connectAgent(container, tabApi) {
    const mine = {api: tabApi, connected: false};
    agentTab = mine;
    const key = selKey;
    let exited = false;
    return attachSocket('agent', container, tabApi, `${query(sel)}&kind=agent`, {
      message(message) {
        if (message.type === 'hello') { mine.connected = true; if (message.agent && key === selKey) setSession(message.agent); paintAgentTab(); }
        else if (message.type === 'viewers') { if (key === selKey) setSession({...session, viewers: message.count}); }
        else if (message.type === 'exit') { if (applying) return; exited = true; if (key === selKey) setSession({...session, state: 'exited', exit_code: message.code}); paintAgentTab(); }
        else if (message.type === 'error' && message.code === 'no_agent') { tabApi.note('No agent is running for this report. Start one from the Agent button.'); }
      },
      // Output while the button says waiting: check the session soon instead of
      // at the slow poll, so the dot turns Working while the agent prints.
      output() { if (key === selKey && session.state !== 'working' && session.state !== 'starting' && !soonPoll) { soonPoll = true; schedulePoll(400); } },
      ended: () => exited && session.state === 'none',
      disposed() { if (agentTab === mine) agentTab = null; },
    });
  }

  // -- agent connect (kind=connect, no sandbox) ---------------------------------------
  // Also called once per report without the popover, so the Agent button can say that the
  // agent which wrote this report is running (quiet: errors keep the last state).
  async function loadAgents(quiet) {
    if (!sel || (!pop && !quiet)) return;
    if (quiet && !connectAvailable()) return;
    const key = selKey, all = agentsView.all;
    agentsView.loading = true; if (!quiet) agentsView.error = '';
    paintConnect();
    try {
      // all=1 carries no selector, so its items have match null: the scoped list
      // (fetched alongside) says which of them are in this lane or program.
      const [data, scoped] = await Promise.all([api(all ? 'api/agents/active?all=1' : `api/agents/active?${query(sel)}`),
        all ? api(`api/agents/active?${query(sel)}`).catch(() => null) : null]);
      if (key !== selKey || all !== agentsView.all) return;
      if (scoped?.agents) {
        const id = item => JSON.stringify([item.pane_id, item.terminal_id]);
        const matches = new Map(scoped.agents.map(item => [id(item), item]));
        data.agents = (data.agents || []).map(item => { const m = matches.get(id(item)); return item.match == null && m ? {...item, match: m.match, author_match: m.author_match} : item; });
      }
      agentsView.enabled = !!data.enabled;
      agentsView.author = all ? (scoped?.author ?? agentsView.author) : (data.author ?? null);
      agentsView.key = key;
      const rank = item => (item.author_match === 'session' ? -2 : item.author_match === 'pane' ? -1 : item.match === 'lane' ? 0 : item.match === 'program' ? 1 : 2);
      agentsView.items = (data.agents || []).map((item, i) => ({item, i})).sort((a, b) => rank(a.item) - rank(b.item) || a.i - b.i).map(x => x.item);
    } catch (error) {
      if (key !== selKey) return;
      if (!quiet) { agentsView.error = error.message || 'Could not list the agents.'; agentsView.items = []; }
    }
    agentsView.loading = false;
    paintConnect(); paintButton();
  }
  // The running agent that wrote this report (session match first), or null.
  function writerItem() {
    if (agentsView.key !== selKey) return null;
    return agentsView.items.find(item => item.author_match === 'session') || agentsView.items.find(item => item.author_match === 'pane') || null;
  }
  function connectSection() {
    return h('section', {className: 'ra-connect', dataset: {agentConnect: ''}, 'aria-label': 'Agents on Hoster'});
  }
  function spawnOff(kind, text) {
    return h('p', {className: 'hint ra-off ra-spawn-off', dataset: {agentSpawnOff: kind}, text});
  }
  function paintConnect() {
    const host = pop?.querySelector('[data-agent-connect]');
    if (!host) return;
    const off = agentsView.enabled === false || (agentsView.enabled === null && status && status.agent_connect === false);
    if (off) {
      host.replaceChildren(h('p', {className: 'hint ra-off', dataset: {agentConnectOff: ''}, text: 'Connecting to running agents is off on this Board.'}));
      return;
    }
    const showAll = h('button', {type: 'button', className: 'button sm ghost ra-showall', dataset: {agentAction: 'show-all'}, 'aria-pressed': String(agentsView.all),
      title: agentsView.all ? 'Show only agents in this program' : 'Show every agent on Hoster',
      onclick: () => { agentsView.all = !agentsView.all; loadAgents(); }}, agentsView.all ? 'This program' : 'Show all');
    const refresh = h('button', {type: 'button', className: 'button sm ghost icon-only', dataset: {agentAction: 'refresh'}, 'aria-label': 'Refresh the list', title: 'Refresh the list', onclick: () => loadAgents()}, icon('refresh'));
    const tools = h('span', {className: 'ra-connect-tools'}, refresh, showAll);
    const head = h('div', {className: 'ra-connect-head'}, h('h3', {text: agentsView.all ? 'All agents on Hoster' : 'Agents on Hoster'}), tools);
    const body = [];
    const writer = writerItem();
    const rest = agentsView.items.filter(item => item !== writer);
    if (agentsView.loading && !agentsView.items.length) body.push(h('p', {className: 'hint', text: 'Loading...'}));
    else if (agentsView.error) body.push(h('p', {className: 'hint ra-error', text: agentsView.error}));
    else if (!rest.length) body.push(h('p', {className: 'hint', text: writer ? 'No other agents are running in this program.' : agentsView.all ? 'No agents are running on Hoster.' : 'No agents are running in this program. Show all lists every agent.'}));
    else body.push(h('ul', {className: 'ra-agents', dataset: {agentList: ''}}, rest.map(agentRow)));
    const copy = h('p', {className: 'hint ra-copy', text: CONNECT_COPY});
    const parts = [...writerBlock(writer), head, copy, ...body];
    if (status?.agent_spawn === true && BT()?.mount?.()?.ok === false) parts.push(spawnOff('outside-packet', hosterUnavailable()));
    else if (status?.agent_connect === true && status.agent_spawn === false && baseUnavailable()) parts.push(spawnOff('client-ip', hosterUnavailable()));
    host.replaceChildren(...parts);
    if (popAnchor) position(pop, popAnchor);
  }
  // -- finished agents ------------------------------------------------------------------
  // The end of an ended conversation of this report: its sandbox agent's (GET /api/agent/finished) and the
  // Hoster agent's that wrote it (GET /api/agents/finished). Continue resumes that same conversation.
  const LAST_TAB = 'last-agent', LAST_WITHIN = 3 * 86400;   // older ones open from the Agent menu, not by themselves
  let lastShown = null, lastLoading = null;
  function loadLast() {
    const key = selKey;
    if (!sel || lastAgents.key === key) return lastLoading || Promise.resolve();
    Object.assign(lastAgents, {key, sandbox: null, writer: null, busy: false});
    const get = async (path, kind) => {
      try { const data = await api(`${path}?${query(sel)}`); if (key === selKey && data.messages?.length) lastAgents[kind] = {...data, kind}; }
      catch (error) { if (error.status !== 404) console.error('Reading a finished agent failed:', error); }   // 404: an older terminal service
    };
    lastLoading = Promise.all([config?.enabled ? get('api/agent/finished', 'sandbox') : null, connectAvailable() ? get('api/agents/finished', 'writer') : null])
      .then(() => { if (key === selKey) { lastLoading = null; paintConnect(); } });
    return lastLoading;
  }
  async function recentLast(key) {
    await loadLast();
    if (key !== selKey) return null;
    const latest = [lastAgents.sandbox, lastAgents.writer].filter(Boolean).sort((a, b) => b.finished - a.finished)[0];
    return latest && Date.now() / 1000 - latest.finished < LAST_WITHIN ? latest : null;
  }
  function registerLast(last) {
    const T = BT(), key = selKey, label = KIND_LABEL[last.cli] || 'Agent';
    lastShown = last.kind;
    T.registerTab({id: LAST_TAB, label: `Last agent · ${last.name || label}`, title: 'The end of a finished agent\'s conversation', heading: 'Finished', closable: true,
      onClose: () => { if (key === selKey) T.noteClosed?.(true); },
      connect: (container, tabApi) => {
        tabApi.setStatus('exited', 'Finished');
        tabApi.setMeta(`${last.kind === 'sandbox' ? 'Sandbox agent' : 'The agent that wrote this report'} · finished ${ago(last.finished)}`);
        const again = last.kind === 'sandbox' || last.resume ? h('button', {type: 'button', className: 'button sm primary', dataset: {agentAction: 'continue-last'}, onclick: () => continueLast(last, tabApi.note)}, icon('play'), ' Continue') : null;
        tabApi.setControls(again);
        const list = h('div', {className: 'ra-last', tabindex: '0', role: 'log', 'aria-label': 'Last messages of the finished agent', dataset: {agentLast: last.kind}},
          last.messages.map(m => h('div', {className: 'ra-last-msg', dataset: {role: m.role}},
            h('div', {className: 'ra-last-who', text: m.role === 'agent' ? label : 'You'}), h('div', {className: 'ra-last-text', text: m.text + (m.cut ? ' […]' : '')}))));
        container.append(list);
        list.scrollTop = list.scrollHeight;
        return {dispose() {}, focus: () => list.focus({preventScroll: true})};
      }});
  }
  function showLast(last) { registerLast(last); closePopover(); BT().openTab(LAST_TAB); }
  async function continueLast(last, note) {
    if (lastAgents.busy) return;
    const key = selKey, say = text => (note ? note(text) : window.BoardUI?.toast?.(text, 'warning', {timeout: 8000}));
    lastAgents.busy = true; note?.('Starting it again. This can take a few seconds.'); paintConnect();
    try {
      const result = await api(last.kind === 'sandbox' ? 'api/agent/resume' : 'api/agents/resume', {selector: sel});
      if (key !== selKey) return;
      lastAgents.busy = false; lastAgents[last.kind] = null;
      if (last.kind === 'sandbox') { setSession(result); ensureAgentTab(); BT()?.openTab?.('agent'); closePopover(); schedulePoll(1500); }
      else if (result.agent?.pane_id && result.agent.terminal_id && result.agent.session_ref) openConnect(result.agent);
      else { say('It is running again on Hoster. Open it from the list in the Agent menu.'); loadAgents(true); return; }
      if (lastShown === last.kind) BT()?.removeTab?.(LAST_TAB);
    } catch (error) {
      if (key === selKey) { lastAgents.busy = false; say(`Not continued: ${error.message}`); paintConnect(); }
    }
  }
  // "Wrote this report": the agent BBH recorded when it added the finding to the ledger.
  function writerBlock(writer) {
    const author = agentsView.key === selKey ? agentsView.author : null;
    if (!author) return [];
    const kind = KIND_LABEL[author.cli] || author.cli || 'Agent';
    const when = author.recorded_at && !Number.isNaN(Date.parse(author.recorded_at)) ? ` ${ago(Date.parse(author.recorded_at) / 1000)}` : '';
    const where = author.pane_id ? `pane ${author.pane_id}` : 'an unknown pane';
    if (!writer) {
      const why = author.other_herdr_session ? `It ran in another Herdr session (${author.herdr_session}), which this Board does not list.`
        : `It is not running in Herdr now (${kind}, ${where}).`;
      const last = lastAgents.key === selKey ? lastAgents.writer : null;
      return [h('section', {className: 'ra-writer ra-writer-gone', dataset: {agentWriter: 'gone'}},
        h('h3', {text: 'Agent that wrote this report'}), h('p', {className: 'hint', text: last ? `${kind}, finished ${ago(last.finished)}.` : why}),
        last ? h('div', {className: 'ra-actions'},
          h('button', {type: 'button', className: 'button sm subtle', dataset: {agentAction: 'show-last'}, onclick: () => showLast(last)}, 'Show its last messages'),
          last.resume ? h('button', {type: 'button', className: 'button sm primary', dataset: {agentAction: 'continue-writer'}, disabled: lastAgents.busy,
            title: 'Open the same conversation again on Hoster', onclick: () => continueLast(last)}, icon('play'), lastAgents.busy ? ' Starting' : ' Continue') : null) : null)];
    }
    const exact = writer.author_match === 'session';
    const open = h('button', {type: 'button', className: 'button sm primary ra-writer-open', dataset: {agentAction: 'open-writer'},
      title: `Connect to ${writer.title || writer.pane_id} (real session on Hoster)`, onclick: () => openConnect(writer)}, icon('plug'), ' Open its session');
    return [h('section', {className: 'ra-writer', dataset: {agentWriter: writer.author_match}},
      h('div', {className: 'ra-writer-head'}, h('h3', {text: 'Agent that wrote this report'}),
        h('span', {className: `badge ${exact ? 'success' : 'warning'}`, dataset: {agentWriterMatch: writer.author_match},
          title: exact ? 'Same agent session that added the finding to the ledger.'
            : `The same pane${author.cli_recorded ? ' and CLI' : ' (the CLI was not recorded)'}, but the session id differs or was not recorded: it may be another agent.`,
          text: exact ? 'Same session' : 'Same pane'})),
      h('ul', {className: 'ra-agents ra-writer-row'}, agentRow(writer)),
      h('div', {className: 'ra-actions'}, h('span', {className: 'hint ra-where', title: 'Recorded by BBH when this agent added the finding to the ledger.', text: `Recorded${when}`}), open))];
  }
  // "Claude Code 2.1.346 on Hoster · Update" (popover footer and Settings).
  function updateLine(settings) {
    const claude = cliOf('claude');
    if (!claude?.updatable) return null;
    const button = h('button', {type: 'button', className: 'button sm ghost', dataset: {agentAction: 'update-cli'}, disabled: update.busy,
      title: 'Run claude update on Hoster. New agents use the new version; a running sandbox picks it up after Reset.', onclick: () => updateCli()},
    icon(update.busy ? 'spinner fa-spin' : 'download'), update.busy ? ' Updating' : ' Update Claude');
    return h('div', {className: `ra-update${settings ? ' ra-update-settings' : ''}`, dataset: {agentUpdate: ''}},
      h('span', {className: 'hint', dataset: {agentVersion: claude.version || ''}, text: `${claude.label} ${claude.version || '(version unknown)'} on Hoster`}),
      button,
      update.message ? h('p', {className: `hint ra-update-msg${update.tone ? ` ${update.tone}` : ''}`, dataset: {agentUpdateMsg: ''}, role: 'status', text: update.message}) : null);
  }
  const updateListeners = new Set();
  async function updateCli() {
    if (update.busy) return;
    update.busy = true; update.message = 'Updating Claude Code on Hoster. This can take a minute.'; update.tone = '';
    paintPopover(); updateListeners.forEach(fn => fn());
    try {
      const result = await api('api/agent/update', {cli: 'claude'}, 330000);
      if (result.config) { config = result.config; configAt = Date.now(); }
      update.message = !result.ok ? `Update failed (exit ${result.exit_code}). ${result.output ? result.output.split('\n').slice(-2).join(' ') : ''}`.trim()
        : result.changed ? `Updated ${result.before || ''} to ${result.after || 'a new version'}. New agents use it; a running sandbox picks it up after Reset.`
        : `Already up to date${result.after ? ` (${result.after})` : ''}.`;
      update.tone = result.ok ? '' : 'ra-error';
    } catch (error) { update.message = `Not updated: ${error.message}`; update.tone = 'ra-error'; }
    update.busy = false;
    paintPopover(); updateListeners.forEach(fn => fn());
  }

  function agentRow(item) {
    const kind = KIND_LABEL[item.agent] || item.agent || 'Agent';
    const title = item.title || item.pane_id || 'Untitled agent';
    const where = item.cwd_relative == null ? 'outside Shared' : item.cwd_relative || '.';
    const pills = h('span', {className: 'ra-row-pills'},
      item.unsafe_chars ? h('span', {className: 'badge warning ra-unsafe', dataset: {agentUnsafe: ''}, title: 'Shown escaped: the original text has control or invisible characters.'}, icon('exclamation-triangle'), 'escaped') : null,
      h('span', {className: 'badge outline', dataset: {agentKind: item.agent || ''}, text: kind}),
      h('span', {className: `badge ${STATUS_TONE[item.status] ?? ''}`.trim(), dataset: {agentStatus: item.status || ''}, text: item.status || 'unknown'}));
    const button = h('button', {type: 'button', className: 'ra-row', dataset: {agentPane: item.pane_id || '', agentMatch: item.match || ''},
      title: `Connect to ${title}`, onclick: () => openConnect(item)},
    h('span', {className: 'ra-row-main'}, h('span', {className: 'ra-row-title', text: title}), h('span', {className: 'ra-row-sub', text: where})),
    pills);
    return h('li', {}, button);
  }
  // -- seen: a finished agent's green "done" clears when the user is really at it ------
  // Herdr does not count an attached view as looking, so this view says when it is looked
  // at: on input made inside it, or when it takes the keyboard right after a click or key
  // (opening it), and only while this window has focus. A view left open on another device
  // says nothing, so an agent that finishes there stays "done" until someone is back.
  const SEEN_EVERY = 1500, SEEN_OWED = 15000, SEEN_RETRY = 30000, OPENED_WITHIN = 5000;
  let lastInput = 0;   // the last real click or key anywhere on the page
  for (const type of ['pointerdown', 'keydown']) window.addEventListener(type, event => { if (event.isTrusted) lastInput = Date.now(); }, {capture: true, passive: true});
  function watchPresence(el, send) {
    let ready = false, owed = 0, next = 0, timer = null, at = null;
    const here = () => document.visibilityState === 'visible' && document.hasFocus();
    function tell() {
      clearTimeout(timer); timer = null;
      if (!ready || !owed) return;
      if (!here() || Date.now() - owed > SEEN_OWED) { owed = 0; return; }
      if (Date.now() < next) { timer = setTimeout(tell, next - Date.now()); return; }
      if (!send({t: 'seen'})) { ready = false; return; }   // told again after the next hello
      owed = 0; next = Date.now() + SEEN_EVERY;
    }
    const present = () => { if (here()) { owed = Date.now(); if (!timer) tell(); } };
    const onInput = event => { if (event.isTrusted) present(); };
    // Browsers also send a move when the page shifts under a resting mouse: only a new position counts.
    const onMove = event => {
      const was = at; at = `${event.screenX},${event.screenY}`;
      if (event.isTrusted && was !== null && was !== at) present();
    };
    // Not when the drawer opened by itself with the report (attachOnOpen): that click was on the report.
    const onFocus = () => { if (!BT()?.autoFocusing && Date.now() - lastInput < OPENED_WITHIN) present(); };
    const listeners = [['keydown', onInput], ['pointerdown', onInput], ['pointerup', onInput], ['wheel', onInput], ['pointermove', onMove], ['focusin', onFocus]];
    for (const [type, fn] of listeners) el.addEventListener(type, fn, {capture: true, passive: true});
    return {
      ready() { ready = true; tell(); },
      failed() { next = Date.now() + SEEN_RETRY; },
      stop() { clearTimeout(timer); timer = null; ready = false; for (const [type, fn] of listeners) el.removeEventListener(type, fn, {capture: true}); },
    };
  }
  function connectId(item) {
    const hash = BT()?.sha256hex ? BT().sha256hex(JSON.stringify([item.pane_id, item.terminal_id, item.session_ref])).slice(0, 12) : String(Date.now());
    return `connect-${hash}`;
  }
  // Connect tabs are remembered per report (sessionStorage, like the drawer's dock), so coming back
  // to a report from Settings or another report shows the same tabs; the drawer reselects the
  // remembered active tab when it is registered again.
  const CONNECT_STORE = 'bounty-board-agent-connect-tabs:v1', CONNECT_REPORTS_MAX = 50;
  function readConnectStore() {
    try { const v = JSON.parse(sessionStorage.getItem(CONNECT_STORE) || '{}'); return v && typeof v === 'object' && !Array.isArray(v) ? v : {}; } catch { return {}; }
  }
  function writeConnectTabs(key, items) {
    const all = readConnectStore();
    delete all[key];
    if (items.length) all[key] = items;
    const keys = Object.keys(all);
    for (const old of keys.slice(0, Math.max(0, keys.length - CONNECT_REPORTS_MAX))) delete all[old];
    try { sessionStorage.setItem(CONNECT_STORE, JSON.stringify(all)); } catch {}
  }
  const str = value => (typeof value === 'string' ? value : null);
  const connectFields = item => ({pane_id: str(item.pane_id), terminal_id: str(item.terminal_id), session_ref: str(item.session_ref), agent: str(item.agent), title: str(item.title)});
  function rememberConnect(item, keep) {
    if (!selKey) return;
    const items = (readConnectStore()[selKey] || []).filter(x => connectId(x) !== connectId(item));
    if (keep) items.push(connectFields(item));
    writeConnectTabs(selKey, items.slice(-4));
  }
  // Stored values are re-checked: only strings are kept, at most 4 tabs, and a bad entry never stops the report view.
  function restoreConnectTabs() {
    try {
      const items = readConnectStore()[selKey];
      if (!Array.isArray(items)) return;
      for (const raw of items.slice(-4)) {
        if (!raw || typeof raw !== 'object') continue;
        const item = connectFields(raw);
        if (item.pane_id && item.terminal_id && item.session_ref) registerConnect(item);
      }
    } catch (error) { console.error('Restoring agent tabs failed:', error); }
  }
  function openConnect(item) {
    const T = BT();
    if (!T?.registerTab) return;
    const id = registerConnect(item);
    rememberConnect(item, true);
    closePopover();
    T.openTab(id);
  }
  function registerConnect(item) {
    const T = BT();
    if (!T?.registerTab) return null;
    const id = connectId(item);
    if (!T.tabs().includes(id)) {
      const kind = KIND_LABEL[item.agent] || item.agent || 'Agent';
      const short = String(item.title || item.pane_id || '').slice(0, 22);
      const q = new URLSearchParams({kind: 'connect', pane: item.pane_id, terminal_id: item.terminal_id, session_ref: item.session_ref}).toString();
      const key = selKey;
      T.registerTab({id, label: short ? `${kind} · ${short}` : kind, title: `${kind}: ${item.title || item.pane_id} (real session on Hoster)`, heading: 'Hoster', closable: true,
        onClose: () => { if (key === selKey) { rememberConnect(item, false); T.noteClosed?.(true); } },
        connect: (container, tabApi) => {
          tabApi.setMeta(`Real session on Hoster, no sandbox. Typing goes to the agent.${item.author_match === 'pane' ? ' It runs in the pane this report was written in, but may be another conversation.' : ''}`);
          let ended = false, noted = false, handle = null;
          const presence = watchPresence(container, message => !!handle?.send(message));
          handle = attachSocket(id, container, tabApi, q, {
            localDrag: true,   // Herdr takes the mouse and passes no clipboard write on
            message(message) {
              if (message.type === 'hello') { tabApi.setStatus('connected', 'Connected', 'Attached to the agent through Herdr.'); presence.ready(); }
              else if (message.type === 'seen') {
                if (message.cleared) { if (noted) tabApi.note(''); noted = false; if (key === selKey) loadAgents(true); }
                else { presence.failed(); noted = true; tabApi.note(`The agent still shows as done in Herdr: ${message.message || 'it did not answer.'}`); }
              }
              else if (message.type === 'exit') { ended = true; tabApi.setStatus('exited', 'Ended', 'The attach ended. Close the tab and connect again from the list.'); }
            },
            ended: () => ended,
            disposed: () => presence.stop(),
          });
          return handle;
        }});
    }
    return id;
  }

  // -- Convert on code blocks (BoardTerminal.registerBlockAction) ---------------------
  function convertReason(block) {
    if (block.unsafe) return block.unsafeMessage;
    if (running()) return 'An agent is already running for this report. Open it from the Agent button.';
    const reason = unavailable();
    if (reason) return reason;
    if (!block.text || bytes(block.text) > MAX_BLOCK) return 'This block is too large for the agent (64 KiB at most).';
    return '';
  }
  function decorateBlock(bar, block) {
    let button = bar.querySelector('[data-term-action="agent-convert"]');
    if (!base || !config?.enabled) { button?.remove(); return; }
    if (!button) {
      button = h('button', {type: 'button', className: 'button sm subtle ra-convert', dataset: {termAction: 'agent-convert'}}, icon('exchange'), ' Convert');
      const check = bar.querySelector('.term-check');
      if (check) check.before(button); else bar.appendChild(button);
    }
    const reason = convertReason(block);
    button.disabled = !!reason;
    button.title = reason || 'Have the agent rewrite this block as another PoC format';
    button._block = {text: block.text, lang: LANG_RE.test(block.lang) ? block.lang : '', index: block.index};
  }
  document.addEventListener('click', event => {
    const button = event.target.closest?.('[data-term-action="agent-convert"]');
    if (!button || button.disabled) return;
    event.preventDefault();
    if (convertMenu?.anchor === button) { closeConvert(); return; }
    openConvert(button);
  });
  function openConvert(anchor) {
    closeConvert();
    closePopover();
    const block = anchor._block;
    const status = h('p', {className: 'hint ra-hint', role: 'status', 'aria-live': 'polite'});
    const el = h('div', {className: 'popover ra-pop ra-convert-menu', role: 'dialog', 'aria-label': 'Convert this block', dataset: {agentConvertMenu: ''}},
      h('div', {className: 'ra-head'}, h('h2', {className: 'ra-title', text: 'Convert this block'})),
      h('p', {className: 'ra-sub', text: `Block ${block.index + 1}${block.lang ? ` (${block.lang})` : ''}. The agent updates every place in the report that uses it.`}),
      h('div', {className: 'ra-chips', role: 'group', 'aria-label': 'Format'}, FORMATS.map(([id, label]) => h('button', {type: 'button', className: 'ra-chip', dataset: {agentFormat: id},
        onclick: async event => {
          el.querySelectorAll('button').forEach(b => { b.disabled = true; });
          event.currentTarget.setAttribute('aria-pressed', 'true');
          status.textContent = 'Starting the agent...';
          const sel_ = config?.selected || {};
          const error = await start({kind: 'poc_format', format: id, block: {text: block.text, lang: block.lang, index: block.index}},
            runChoice(sel_.cli, sel_.model, sel_.permissions, sel_.effort));
          if (error) { status.textContent = error; status.dataset.tone = 'warn'; el.querySelectorAll('button').forEach(b => { b.disabled = false; }); return; }
          closeConvert();
        }}, label))),
      status,
      h('p', {className: 'hint', text: `Uses ${cliLabel(config?.selected?.cli)}, ${modelLabel(config?.selected?.model || 'default')}${config?.selected?.effort ? `, ${effortLabel(config.selected.effort)} reasoning` : ''}, ${(PERM_SHORT[config?.selected?.permissions] || PERM_SHORT.ask).toLowerCase()} (Settings).`}));
    document.body.appendChild(el);
    convertMenu = {el, anchor};
    anchor.setAttribute('aria-expanded', 'true');
    position(el, anchor);
    el.querySelector('[data-agent-format]')?.focus({preventScroll: true});
    document.addEventListener('pointerdown', onConvertOutside, true);
    document.addEventListener('keydown', onConvertKey, true);
  }
  function closeConvert(returnFocus) {
    if (!convertMenu) return;
    const {el, anchor} = convertMenu;
    convertMenu = null;
    el.remove();
    anchor.setAttribute('aria-expanded', 'false');
    if (returnFocus && anchor.isConnected) anchor.focus({preventScroll: true});
    document.removeEventListener('pointerdown', onConvertOutside, true);
    document.removeEventListener('keydown', onConvertKey, true);
  }
  function onConvertOutside(event) { if (!convertMenu?.el.contains(event.target) && !convertMenu?.anchor.contains(event.target)) closeConvert(); }
  function onConvertKey(event) { if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); closeConvert(true); } }

  // -- Settings: Agent section ------------------------------------------------------
  function renderSettings(host) {
    const state = {cli: null, model: null, custom: '', effort: null, permissions: null, saving: false, message: '', tone: '', replacing: false, loginBusy: false, loginMsg: '', loginTone: '', loginMsgKey: null};
    let alive = true;
    const isDirty = model => state.cli !== config.selected?.cli || model !== config.selected?.model
      || (state.permissions || 'ask') !== (config.selected?.permissions || 'ask') || (state.effort ?? null) !== (config.selected?.effort ?? null);
    const paint = () => {
      if (!alive) return;
      const parts = [];
      if (configError) {
        parts.push(h('p', {className: 'hint ra-set-off', dataset: {agentSettingsOff: ''}, text: configError.status === 401 ? 'Sign in to the terminal to see the agent settings.' : 'The terminal service is not reachable, so the agent settings cannot load. Try again later.'}));
      } else if (!config) {
        parts.push(h('p', {className: 'hint', text: 'Loading...'}));
      } else if (!config.enabled) {
        parts.push(h('p', {className: 'hint ra-set-off', dataset: {agentSettingsOff: ''}, text: 'The report agent is off on this Board. The terminal service needs the --report-agent flag.'}));
      } else {
        if (state.cli === null) { state.cli = config.selected?.cli; state.model = config.selected?.model; state.effort = config.selected?.effort ?? null; state.permissions = config.selected?.permissions || 'ask'; }
        const fields = modelFields(state, quiet => { state.message = ''; if (quiet) paintSave(); else paint(); }, 'set-agent');
        const model = effectiveModel(state);
        const save = h('button', {type: 'button', className: 'button sm primary', dataset: {agentSave: ''}, disabled: state.saving || !isDirty(model) || model === null, onclick: saveSettings}, state.saving ? 'Saving' : 'Save');
        parts.push(h('div', {className: 'set-row ra-set-row'},
          h('div', {className: 'set-text'}, h('span', {className: 'set-label', text: 'Default agent'}),
            h('p', {className: 'hint', text: 'Saved on Hoster, for every device.'})),
          h('div', {className: 'set-controls ra-set-controls'}, fields, save)));
        if (state.permissions && state.permissions !== 'ask') {
          parts.push(h('p', {className: `hint ra-perm-note ra-set-perm${state.permissions === 'bypass' ? ' ra-error' : ''}`, dataset: {agentPermNote: state.permissions}, text: PERM_HINT[state.permissions]}));
        }
        parts.push(h('p', {className: `hint ra-set-msg${state.tone ? ` ${state.tone}` : ''}`, dataset: {agentSettingsMsg: ''}, role: 'status', 'aria-live': 'polite',
          text: state.message || (model === null ? 'Custom model ids use lowercase letters, digits, dots and dashes.' : '')}));
        parts.push(...loginRow());
        parts.push(...providerLoginRows());
        parts.push(h('div', {className: 'set-row ra-cleanup-row'},
          h('div', {className: 'set-text'}, h('span', {className: 'set-label', text: 'Report agents'}),
            h('p', {className: 'hint', text: 'Stop every report agent and clear every saved conversation.'})),
          h('div', {className: 'set-controls'},
            h('a', {className: 'button sm subtle', href: '#/agents', text: 'Open Agents'}),
            h('button', {type: 'button', className: 'button sm danger-button', dataset: {agentCleanupAll: ''}, onclick: () => cleanupAll()}, 'Clean up all'))));
        const upd = updateLine(true);
        if (upd) parts.push(h('div', {className: 'set-row ra-update-row'},
          h('div', {className: 'set-text'}, h('span', {className: 'set-label', text: 'Claude Code on Hoster'}),
            h('p', {className: 'hint', text: 'A running sandbox keeps its version until Reset.'})), upd));
      }
      const connectOn = status ? !!status.agent_connect : null;
      parts.push(h('div', {className: 'set-row'},
        h('div', {className: 'set-text'}, h('span', {className: 'set-label', text: connectOn === null ? 'Connect to running agents: unknown' : `Connect to running agents: ${connectOn ? 'on' : 'off'}`, dataset: {agentConnectFlag: connectOn === null ? 'unknown' : connectOn ? 'on' : 'off'}}),
          h('p', {className: 'hint', text: 'Set by the --agent-connect service flag.'}))));
      host.replaceChildren(...parts);
    };
    const loginLayout = (left, controls, note, dataset) => [
      h('div', {className: 'set-row ra-login-row', dataset: dataset || {}},
        h('div', {className: 'set-text'}, left), h('div', {className: 'set-controls ra-login-controls'}, controls)),
      note];
    // "Sandbox login (Claude)": saved on Hoster through POST /api/agent/login. The token
    // lives only in the password field until Save, which clears it whatever happens.
    function loginRow() {
      const login = config.login || {};
      const pill = h('span', {className: `badge ${login.ready ? 'success' : 'warning'}`, dataset: {agentLogin: login.ready ? 'ready' : 'missing'},
        text: login.ready ? 'Sandbox login ready' : 'No sandbox login on Hoster yet'});
      // Layout: label (and a short status line) left, pill and buttons right, like the other rows;
      // the explanation is one full-width line under the row.
      const row = (left, controls, note) => loginLayout(left, controls, note, {agentLoginRow: ''});
      if (!login.editable) {
        return [h('div', {className: 'ra-login', dataset: {agentLoginBlock: ''}}, ...row([h('span', {className: 'set-label', text: 'Sandbox login'})], [pill],
          h('p', {className: 'hint ra-login-note', dataset: login.ready ? {} : {agentLoginHint: ''},
            text: login.ready ? 'The token stays on Hoster and never enters the sandbox.' : LOGIN_HINT})))];
      }
      const left = [h('span', {className: 'set-label', text: 'Sandbox login (Claude)'})];
      let controls, note;
      if (login.ready && !state.replacing) {
        if (login.saved_at) left.push(h('p', {className: 'hint', dataset: {agentLoginSaved: ''}, text: `Saved ${ago(login.saved_at)}`}));
        note = h('p', {className: 'hint ra-login-note', text: 'The token stays on Hoster and never enters the sandbox.'});
        controls = [pill,
          h('button', {type: 'button', className: 'button sm subtle', dataset: {agentLoginAction: 'remove'}, disabled: state.loginBusy, onclick: removeLogin}, 'Remove'),
          h('button', {type: 'button', className: 'button sm', dataset: {agentLoginAction: 'replace'}, disabled: state.loginBusy,
            onclick: () => { state.replacing = true; state.loginMsg = ''; paint(); host.querySelector('input[name="set-agent-token"]')?.focus(); }}, 'Replace')];
      } else {
        note = h('p', {className: 'hint ra-login-note', dataset: {agentLoginHelp: ''}, text: LOGIN_HELP});
        controls = [
          state.replacing ? h('button', {type: 'button', className: 'button sm ghost', dataset: {agentLoginAction: 'cancel'}, onclick: () => { state.replacing = false; state.loginMsg = ''; paint(); }}, 'Cancel') : pill,
          tokenInput(),
          h('button', {type: 'button', className: 'button sm primary', dataset: {agentLoginAction: 'save'}, disabled: state.loginBusy, onclick: saveLogin}, state.loginBusy ? 'Saving' : 'Save')];
      }
      const problem = !login.ready && login.reason && login.reason !== 'missing' ? login.message : '';
      const rowMsg = state.loginMsgKey === 'claude' ? state.loginMsg : '';
      const rowTone = state.loginMsgKey === 'claude' ? state.loginTone : '';
      return [h('div', {className: 'ra-login', dataset: {agentLoginBlock: ''}}, ...row(left, controls, note),
        h('p', {className: `hint ra-set-msg${rowTone ? ` ${rowTone}` : ''}`, dataset: {agentLoginMsg: ''}, role: 'status', 'aria-live': 'polite', text: rowMsg || problem || ''}))];
    }
    function providerLoginRows() {
      const out = [];
      for (const spec of (config?.clis || []).filter(c => c.id !== 'claude' && c.sandbox_ready)) {
        const login = loginState(spec.id);
        const pill = h('span', {className: `badge ${login.ready ? 'success' : 'warning'}`, dataset: {agentProviderLogin: login.ready ? 'ready' : 'missing'},
          text: login.ready ? 'Sandbox login ready' : 'Not logged in'});
        const left = [h('span', {className: 'set-label', text: `Sandbox login (${spec.label})`})];
        if (login.ready && login.saved_at) left.push(h('p', {className: 'hint', dataset: {agentProviderLoginSaved: spec.id}, text: `Saved ${ago(login.saved_at)}`}));
        const controls = login.ready
          ? [pill,
             h('button', {type: 'button', className: 'button sm subtle', dataset: {agentProviderLogout: spec.id}, disabled: state.loginBusy, onclick: () => removeProviderLogin(spec)}, 'Remove'),
             h('button', {type: 'button', className: 'button sm', dataset: {agentProviderLoginOpen: spec.id}, disabled: state.loginBusy, onclick: () => openLogin(spec.id)}, 'Replace')]
          : [pill,
             h('button', {type: 'button', className: 'button sm primary', dataset: {agentProviderLoginOpen: spec.id}, disabled: state.loginBusy, onclick: () => openLogin(spec.id)}, 'Log in')];
        const note = h('p', {className: 'hint ra-login-note', dataset: {agentProviderLoginHelp: spec.id},
          text: `Runs ${spec.label}'s login on Hoster; copied into each sandbox at start.`});
        const rowMsg = state.loginMsgKey === spec.id ? state.loginMsg : '';
        const rowTone = state.loginMsgKey === spec.id ? state.loginTone : '';
        out.push(h('div', {className: 'ra-login', dataset: {agentProviderLoginBlock: spec.id}},
          ...loginLayout(left, controls, note, {agentProviderLoginRow: spec.id}),
          h('p', {className: `hint ra-set-msg${rowTone ? ` ${rowTone}` : ''}`, dataset: {agentProviderLoginMsg: spec.id}, role: 'status', 'aria-live': 'polite',
            text: rowMsg || (login.ready ? '' : (login.reason === 'missing' ? '' : login.message || ''))})));
      }
      return out;
    }
    async function removeProviderLogin(spec) {
      const ok = await confirmDialog({title: `Remove the ${spec.label} login?`, confirm: 'Remove login', id: `logout-${spec.id}`,
        lines: [`${spec.label} agents cannot start in a sandbox until a new login is saved.`, 'Only the isolated login files on Hoster are deleted; your own CLI configuration is untouched.']});
      if (!ok) return;
      state.loginBusy = true; paint();
      try {
        const result = await api('api/agent/logout', {cli: spec.id});
        config = {...config, login: result.login || config.login, logins: result.logins || config.logins}; configAt = Date.now();
        state.loginMsg = `${spec.label} login removed.`; state.loginTone = '';
      } catch (error) { state.loginMsg = `Not removed: ${error.message}`; state.loginTone = 'ra-error'; }
      state.loginMsgKey = spec.id;
      state.loginBusy = false;
      paint(); paintButton(); BT()?.refreshBlocks?.();
    }
    // The token field (review U1). A formless <input type=password> that disappears after a fetch is
    // what Chrome's password manager offers to save (it ignores autocomplete=off there), so the field
    // is a text input masked by CSS, with every password manager's ignore attribute. Chromium, Safari
    // and Firefox (checked: Firefox 158) support -webkit-text-security; where a browser does not, the
    // value must still be hidden, so it falls back to type=password with autocomplete=one-time-code.
    function tokenInput() {
      const masked = !!window.CSS?.supports?.('-webkit-text-security', 'disc');
      const input = h('input', {type: masked ? 'text' : 'password', name: 'set-agent-token', className: 'ra-token',
        autocomplete: masked ? 'off' : 'one-time-code', spellcheck: 'false', autocapitalize: 'off', autocorrect: 'off',
        'data-1p-ignore': '', 'data-lpignore': 'true', 'data-bwignore': '', 'data-form-type': 'other',
        placeholder: 'sk-ant-oat...', 'aria-label': 'Claude setup token', disabled: state.loginBusy,
        onkeydown: event => { if (event.key === 'Enter') { event.preventDefault(); saveLogin(); } }});
      input.spellcheck = false;
      if (masked) input.style.setProperty('-webkit-text-security', 'disc');   // masked even before the stylesheet applies
      return input;
    }
    async function saveLogin() {
      const input = host.querySelector('input[name="set-agent-token"]');
      if (!input || state.loginBusy) return;
      let value = input.value.trim();
      input.value = '';
      state.loginMsgKey = 'claude';
      if (!value) { state.loginMsg = 'Paste the token first.'; state.loginTone = 'ra-error'; paint(); return; }
      if (!SETUP_TOKEN_RE.test(value)) {
        value = '';
        state.loginMsg = 'That is not a Claude setup token. Run claude setup-token on Hoster and paste the whole token.'; state.loginTone = 'ra-error'; paint(); return;
      }
      state.loginBusy = true; state.loginMsg = ''; state.loginMsgKey = 'claude'; paint();
      try {
        const result = await api('api/agent/login', {cli: 'claude', token: value});
        config = {...config, login: result.login, logins: result.logins || config.logins}; configAt = Date.now();
        state.replacing = false; state.loginMsg = 'Saved on Hoster.'; state.loginTone = '';
      } catch (error) { state.loginMsg = `Not saved: ${error.message}`; state.loginTone = 'ra-error'; }
      value = '';
      state.loginBusy = false;
      paint(); paintButton(); BT()?.refreshBlocks?.();
    }
    async function removeLogin() {
      const ok = await confirmDialog({title: 'Remove the sandbox login?', confirm: 'Remove login', id: 'logout',
        lines: ['The report agent cannot start until a new login is saved.', 'A running agent loses access to the model at its next call.']});
      if (!ok) return;
      state.loginBusy = true; paint();
      try {
        const result = await api('api/agent/logout', {cli: 'claude'});
        config = {...config, login: result.login, logins: result.logins || config.logins}; configAt = Date.now();
        state.loginMsg = 'Login removed.'; state.loginTone = '';
      } catch (error) { state.loginMsg = `Not removed: ${error.message}`; state.loginTone = 'ra-error'; }
      state.loginMsgKey = 'claude';
      state.loginBusy = false;
      paint(); paintButton(); BT()?.refreshBlocks?.();
    }
    const paintSave = () => {
      const model = effectiveModel(state);
      const button = host.querySelector('[data-agent-save]');
      if (button) button.disabled = state.saving || model === null || !isDirty(model);
      const msg = host.querySelector('[data-agent-settings-msg]');
      if (msg) msg.textContent = state.message || (model === null ? 'Custom model ids use lowercase letters, digits, dots and dashes.' : '');
    };
    async function saveSettings() {
      const model = effectiveModel(state);
      if (model === null) return;
      state.saving = true; state.message = ''; paint();
      try {
        const body = {cli: state.cli, model, permissions: state.permissions || 'ask'};
        if (state.effort) body.effort = state.effort;
        config = await api('api/agent/config', body);
        configAt = Date.now(); configError = null;
        state.cli = config.selected.cli; state.model = config.selected.model; state.custom = '';
        state.effort = config.selected.effort ?? null; state.permissions = config.selected.permissions || 'ask';
        state.message = 'Saved for every device.'; state.tone = '';
        paintButton(); BT()?.refreshBlocks?.();
      } catch (error) { state.message = `Not saved: ${error.message}`; state.tone = 'ra-error'; }
      state.saving = false;
      paint();
    }
    paint();
    updateListeners.add(paint);
    // base is set by this module's afterRender, which runs after the Settings module's in the same pass.
    Promise.resolve().then(() => loadConfig(true)).then(paint);
    return () => { alive = false; updateListeners.delete(paint); };
  }
  async function cleanupAll() {
    const ok = await confirmDialog({title: 'Clean up all report agents?', confirm: 'Clean up all', id: 'cleanup-all',
      lines: ['Every report agent stops and every saved conversation is cleared.', 'Sandboxes, their shells and the report folders stay. Agents on Hoster (Herdr) are not touched.']});
    if (!ok) return false;
    try {
      const result = await api('api/agents/cleanup', {});
      window.BoardUI?.toast?.(`Cleaned up: ${result.stopped} stopped, ${result.cleared} saved conversations cleared.`, 'success', {timeout: 5000});
      if (sel) { setSession({state: 'none'}); schedulePoll(500); }
      return true;
    } catch (error) { window.BoardUI?.toast?.(`Not cleaned up: ${error.message}`, 'warning', {timeout: 8000}); return false; }
  }
  window.BoardSettings?.register?.({id: 'agent', group: 'terminal', title: 'Agent', order: 20, render: renderSettings});

  // -- module hook ---------------------------------------------------------------------
  BT()?.registerBlockAction?.({id: 'agent-convert', order: 50, decorate: decorateBlock});
  BT()?.on?.('mount', () => { paintButton(); paintPopover(); });

  window.registerBoardModule?.({
    name: 'report-agent',
    afterRender(context) {
      ctx = context;
      const nextBase = context.state?.data?.capabilities?.terminal_url || null;
      if (nextBase !== base) { base = nextBase; config = null; configError = null; configAt = 0; }
      const host = document.getElementById('live-report-host') || document.getElementById('report-artifacts-host');
      const next = base && host?.dataset.path ? {family: host.dataset.family, program: host.dataset.program, lane: host.dataset.lane, path: host.dataset.path} : null;
      if (!next) {
        if (sel) { sel = null; selKey = ''; clearTimeout(pollTimer); session = {state: 'none'}; sessionSig = ''; agentTab = null; }
        removeButton(); closeConvert();
        return;
      }
      const key = keyOf(next);
      if (key !== selKey) {
        sel = next; selKey = key;
        session = {state: 'none'}; sessionSig = ''; agentTab = null;
        agentsView.all = false; agentsView.items = []; agentsView.enabled = null;
        spawnView.open = false; spawnView.name = '';
        form.format = null; form.text = ''; form.error = ''; form.cli = null; form.busy = false;   // each report starts from the saved default
        closePopover(); closeConvert();
        agentsView.author = null; agentsView.key = '';
        restoreConnectTabs();
        attachOnOpen(key, firstPoll(key), loadConfig().then(() => (key === selKey ? loadAgents(true) : null)));
      }
      placeButton();
      paintButton();
    },
  });
  document.addEventListener('visibilitychange', () => { if (!document.hidden && sel) schedulePoll(0); });

  // For synthetic browser tests and diagnostics only.
  window.BoardReportAgent = {attaches: true, get session() { return {...session}; }, get config() { return config; }, tabTerm: id => handles.get(id)?.term || null, unavailable,
    cleanupAll, confirm: confirmDialog, openAgentKey: OPEN_AGENT, keyOf, wantsSandbox, setWantsSandbox};
})();
