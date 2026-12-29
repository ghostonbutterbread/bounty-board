// Opening a report shows the agent working on it (report-agent.js attachOnOpen), on the synthetic
// fixture of report-agent.synthetic.test.cjs: test-only local backend, fake CLI, fake Herdr.
const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const {spawn} = require('node:child_process');
const {chromium} = require('playwright');
const repo = path.resolve(__dirname, '../..');
const REPORT = 'D1-sqli-login/example-com-sqli-D1.md', OTHER = 'D10-xss/example-com-xss-D10.md';
const shots = process.env.REPORT_AGENT_SCREENSHOT_DIR;

async function withFixture(mode, fn, {starts = []} = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'raa-'));
  const child = spawn('python3', ['-u', 'tests/report_agent_browser_fixture.py', dir, mode], {cwd: repo, env: {...process.env, PYTHONPATH: repo}, stdio: ['ignore', 'pipe', 'inherit']});
  let browser;
  try {
    const info = await new Promise((resolve, reject) => { child.once('error', reject); child.once('exit', code => reject(Error(`fixture exited ${code}`))); let buf = ''; child.stdout.on('data', d => { buf += d; if (buf.includes('\n')) resolve(JSON.parse(buf.split('\n')[0])); }); });
    browser = await chromium.launch({headless: true, executablePath: process.env.CHROME_BIN, args: ['--no-sandbox', '--disable-dev-shm-usage', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1']});
    const context = await browser.newContext({viewport: {width: 1280, height: 900}});
    await context.route('**/*', route => new URL(route.request().url()).hostname === '127.0.0.1' ? route.continue() : route.abort());
    const page = await context.newPage(), errors = [], started = [];
    page.on('pageerror', e => errors.push(String(e)));
    page.on('request', r => { if (r.method() === 'POST' && /\/api\/agents?\/(start|resume|spawn)$/.test(r.url())) started.push(r.url()); });
    const agents = change => { const state = JSON.parse(fs.readFileSync(info.herdr_state, 'utf8')); state.agents = change(state.agents); fs.writeFileSync(info.herdr_state, JSON.stringify(state)); };
    const status = pane => JSON.parse(fs.readFileSync(info.herdr_state, 'utf8')).agents.find(a => a.pane_id === pane).agent_status;
    const fail = change => fs.writeFileSync(info.herdr_state, JSON.stringify({...JSON.parse(fs.readFileSync(info.herdr_state, 'utf8')), ...change}));
    await fn({page, agents, status, fail, base: `http://127.0.0.1:${info.port}`});
    assert.deepEqual(errors, []);
    assert.deepEqual(started.map(u => u.replace(/^.*\/api\//, '')), starts, 'opening a report never starts or resumes an agent');
  } finally {
    if (browser) await browser.close();
    child.kill('SIGTERM'); await new Promise(resolve => child.exitCode !== null || child.signalCode !== null ? resolve() : child.once('exit', resolve));
    fs.rmSync(dir, {recursive: true, force: true, maxRetries: 10, retryDelay: 200});   // the fixture's programs may still be writing
  }
}
async function open(page, base, report = REPORT) {
  await page.goto(base);
  await page.getByRole('button', {name: 'Open workspace'}).click();
  await page.getByRole('link', {name: 'Reports', exact: true}).click();
  await pick(page, report);
  await page.locator('#live-report-host .live-editor .CodeMirror').waitFor({timeout: 15000});
}
async function pick(page, report) {
  await page.locator('#report-select').selectOption(report);
  await page.waitForFunction(p => window.BoardTerminal.selector()?.path === p, report, {timeout: 15000});
}
const T = (page, name) => page.evaluate(n => { const v = window.BoardTerminal[n]; return typeof v === 'function' ? v() : v; }, name);
const savedOpen = page => page.evaluate(() => !!JSON.parse(localStorage.getItem('bounty-board-terminal:v1') || '{}').open);
async function attached(page, pane) {
  await page.waitForFunction(() => window.BoardTerminal.open && /^connect-/.test(window.BoardTerminal.activeTab()), null, {timeout: 20000});
  await page.waitForFunction(p => { const t = window.BoardReportAgent.tabTerm(window.BoardTerminal.activeTab()); if (!t) return false; const b = t.buffer.active; for (let i = 0; i < b.length; i++) if (b.getLine(i).translateToString(true).includes(`ATTACHED ${p}`)) return true; return false; }, pane, {timeout: 20000});
}
// The lookup for the open report is over: nothing more opens by itself.
const settled = page => page.waitForTimeout(2500);

test('the agent that wrote the report is on screen when the report opens; a report without one opens none; closing it lasts', {timeout: 180000}, async () => {
  await withFixture('writer', async ({page, base}) => {
    await open(page, base);
    await attached(page, 'w1:p3');
    assert.equal(await T(page, 'status'), 'idle', 'no sandbox shell was started');
    assert.equal(await savedOpen(page), false, 'the open drawer is not saved as the choice for every report');
    await page.waitForFunction(() => document.activeElement?.closest('[data-term-tab-screen]'), null, {timeout: 5000});
    if (shots) { fs.mkdirSync(shots, {recursive: true}); await page.screenshot({path: path.join(shots, 'report-agent-attach.png')}); }
    await pick(page, OTHER);
    await settled(page);
    assert.equal(await T(page, 'open'), false, 'the next report has no agent');
    await pick(page, REPORT);
    await attached(page, 'w1:p3');
    // Closed by the user: not again for this report, also after a reload; the button still opens it.
    await page.locator('#term-drawer [data-term-close]').click();
    assert.equal(await T(page, 'open'), false);
    await pick(page, OTHER); await pick(page, REPORT);
    await settled(page);
    assert.equal(await T(page, 'open'), false, 'it stays closed');
    await open(page, base);
    await settled(page);
    assert.equal(await T(page, 'open'), false, 'it stays closed after a reload');
    await page.locator('[data-agent-toggle]').click();
    await page.locator('[data-agent-popover] [data-agent-action="open-writer"]').click();
    await attached(page, 'w1:p3');
  });
});

test('an agent running in the finding folder is attached without taking the keyboard from the editor', {timeout: 180000}, async () => {
  await withFixture('', async ({page, base}) => {
    let release; const held = new Promise(resolve => { release = resolve; });
    await page.route(url => url.pathname.endsWith('/terminal/api/agents/active'), async route => { await held; await route.continue(); });
    await open(page, base);
    await page.locator('#live-report-host .CodeMirror').click();
    release();
    await attached(page, 'w1:p2');
    await page.waitForTimeout(300);
    assert.equal(await page.evaluate(() => !!document.activeElement.closest('.CodeMirror')), true, 'typing still goes to the report');
  });
});

test('the pane a report was written in is attached with a warning that it may be another conversation', {timeout: 180000}, async () => {
  await withFixture('writer', async ({page, base, agents}) => {
    agents(list => list.filter(a => a.pane_id === 'w1:p3').map(a => ({...a, agent_session: {...a.agent_session, value: 'uuid-later'}})));
    await open(page, base);
    await attached(page, 'w1:p3');
    await page.getByText('may be another conversation').waitFor({timeout: 5000});
  });
});

test('no agent on the report: a closed drawer stays closed and an open one gets its shell', {timeout: 180000}, async () => {
  await withFixture('', async ({page, base, agents}) => {
    // Agents elsewhere in the lane and the program are not this report's.
    agents(list => list.filter(a => a.pane_id !== 'w1:p2'));
    await open(page, base);
    await settled(page);
    assert.equal(await T(page, 'open'), false);
    await page.locator('[data-term-toggle]').first().click();
    await page.waitForFunction(() => window.BoardTerminal.status === 'connected', null, {timeout: 20000});
    assert.equal(await savedOpen(page), true);
    await pick(page, OTHER);
    await page.waitForFunction(() => window.BoardTerminal.open && window.BoardTerminal.activeTab() === 'terminal' && window.BoardTerminal.status === 'connected', null, {timeout: 20000});
  });
});

test('a choice made in the drawer is kept over the agent that opened by itself, also after a reload', {timeout: 180000}, async () => {
  await withFixture('', async ({page, base}) => {
    await open(page, base);
    await attached(page, 'w1:p2');
    await page.locator('[data-agent-toggle]').click();
    await page.locator('[data-agent-popover] .ra-row[data-agent-pane="w1:p4"]').click();
    await attached(page, 'w1:p4');
    const chosen = await T(page, 'activeTab');
    assert.equal(await savedOpen(page), true, 'now it is the user\'s open drawer');
    await page.reload();
    await page.waitForFunction(p => window.BoardTerminal?.selector()?.path === p, REPORT, {timeout: 15000});
    await attached(page, 'w1:p4');
    await settled(page);
    assert.equal(await T(page, 'activeTab'), chosen);
  });
});

test('the Terminal button switches from an agent that opened by itself to the shell', {timeout: 180000}, async () => {
  await withFixture('', async ({page, base}) => {
    await open(page, base);
    await attached(page, 'w1:p2');
    await page.locator('[data-term-toggle]').first().click();
    await page.waitForFunction(() => window.BoardTerminal.open && window.BoardTerminal.activeTab() === 'terminal' && window.BoardTerminal.status === 'connected', null, {timeout: 20000});
    assert.equal(await savedOpen(page), true);
    await page.locator('[data-term-toggle]').first().click();
    assert.equal(await T(page, 'open'), false, 'now it closes, as before');
  });
});

test('an agent that finished: its last messages show when the report opens, and Continue starts the same conversation again', {timeout: 180000}, async () => {
  await withFixture('noagents,finished', async ({page, base}) => {
    await open(page, base);
    await page.waitForFunction(() => window.BoardTerminal.open && window.BoardTerminal.activeTab() === 'last-agent', null, {timeout: 20000});
    const last = page.locator('[data-agent-last="writer"]');
    await last.waitFor();
    assert.deepEqual(await last.locator('.ra-last-text').allTextContents(), ['Write up the login injection', 'Report written.\n<img src=x onerror=alert(1)> stays text.']);
    assert.equal(await last.locator('img').count(), 0);
    assert.match(await page.locator('[data-term-meta]').textContent(), /The agent that wrote this report · finished 30 min ago/);
    assert.equal(await savedOpen(page), false);
    if (shots) await page.screenshot({path: path.join(shots, 'last-agent.png')});
    // The Agent menu offers the same, and closing the tab lasts.
    await page.locator('[data-term-tab-close="last-agent"]').click();
    await page.locator('[data-agent-toggle]').click();
    const gone = page.locator('[data-agent-writer="gone"]');
    assert.match(await gone.textContent(), /Claude, finished 30 min ago\./);
    if (shots) await page.locator('[data-agent-popover]').screenshot({path: path.join(shots, 'last-agent-menu.png')});
    await gone.locator('[data-agent-action="show-last"]').click();
    await last.waitFor();
    await page.locator('[data-agent-action="continue-last"]').click();
    await attached(page, 'w1:p1');
    assert.equal((await T(page, 'tabs')).includes('last-agent'), false, 'its live tab replaces it');
    await page.reload();
    await pick(page, REPORT);
    await attached(page, 'w1:p1');
  }, {starts: ['agents/resume']});
});

test('an agent that finished weeks ago stays in the Agent menu; one that cannot start again says why', {timeout: 180000}, async () => {
  await withFixture('noagents,oldfinished', async ({page, base, fail}) => {
    await open(page, base);
    await settled(page);
    assert.equal(await T(page, 'open'), false);
    fail({start_error: {code: 'agent_start_failed', message: 'x'}});
    await page.locator('[data-agent-toggle]').click();
    await page.locator('[data-agent-writer="gone"] [data-agent-action="continue-writer"]').click();
    await page.locator('#toasts .toast').filter({hasText: 'Not continued: Herdr could not start the agent'}).waitFor({timeout: 15000});
    assert.equal(await page.locator('[data-agent-action="continue-writer"]').isEnabled(), true, 'can be tried again');
  }, {starts: ['agents/resume']});
});

test('nothing opens by itself while the Agent menu is open', {timeout: 180000}, async () => {
  await withFixture('writer', async ({page, base}) => {
    let release; const held = new Promise(resolve => { release = resolve; });
    await page.route(url => url.pathname.endsWith('/terminal/api/agents/active'), async route => { await held; await route.continue(); });
    await open(page, base);
    await page.waitForFunction(() => { const b = document.querySelector('[data-agent-toggle]'); return b && !b.disabled; }, null, {timeout: 15000});
    await page.locator('[data-agent-toggle]').click();
    await page.locator('[data-agent-popover]').waitFor();
    release();
    await page.locator('[data-agent-popover] [data-agent-action="open-writer"]').waitFor({timeout: 15000});
    await settled(page);
    assert.equal(await page.locator('[data-agent-popover]').count(), 1, 'the menu stays');
    assert.equal(await T(page, 'open'), false);
  });
});

test('an agent shown by itself stays "done" in Herdr until the user really uses it', {timeout: 180000}, async () => {
  await withFixture('', async ({page, base, agents, status}) => {
    agents(list => list.map(a => a.pane_id === 'w1:p2' ? {...a, agent_status: 'done'} : a));
    await open(page, base);
    await attached(page, 'w1:p2');
    await page.waitForFunction(() => document.activeElement?.closest('[data-term-tab-screen]'), null, {timeout: 5000});
    await page.waitForTimeout(2000);
    assert.equal(status('w1:p2'), 'done', 'opening the report is not looking at the agent');
    await page.keyboard.type('a');
    for (let i = 0; i < 80 && status('w1:p2') === 'done'; i++) await page.waitForTimeout(50);
    assert.equal(status('w1:p2'), 'idle', 'typing to it is');
  });
});
