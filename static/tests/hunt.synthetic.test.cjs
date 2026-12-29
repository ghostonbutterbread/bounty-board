'use strict';
const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const {spawn} = require('node:child_process');
const {chromium} = require('playwright');
const {assertPreferencesOnly} = require('./preference-write-check.cjs');

// Synthetic backend (tests/hunt_browser_fixture.py, data from tests/hunt_fixture.py) and browser.
// SHOT_DIR (optional) receives screenshots of synthetic data.
async function start() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'bhm-'));
  const root = path.join(base, 'root');
  fs.mkdirSync(root);
  const repo = path.resolve(__dirname, '../..');
  const child = spawn('python3', ['-u', 'tests/hunt_browser_fixture.py', root], {cwd: repo, env: {...process.env, PYTHONPATH: repo}, stdio: ['ignore', 'pipe', 'inherit']});
  const port = await new Promise((resolve, reject) => {child.once('error', reject); child.once('exit', code => reject(new Error(`fixture exited ${code}`))); child.stdout.once('data', d => resolve(Number(String(d).trim())));});
  const browser = await chromium.launch({headless: true, executablePath: process.env.CHROME_BIN || '/usr/bin/google-chrome', args: ['--no-sandbox', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1']});
  return {child, browser, origin: `http://127.0.0.1:${port}`};
}
async function newPage(browser, origin) {
  const context = await browser.newContext({viewport: {width: 1360, height: 1000}});
  const page = await context.newPage();
  const errors = [], outside = [], writes = [];
  page.on('pageerror', e => errors.push(String(e)));
  page.on('request', r => { if (!['GET', 'HEAD'].includes(r.method())) writes.push({method: r.method(), url: r.url(), body: r.postData()}); });
  await page.route('**/*', route => { const u = new URL(route.request().url()); if (u.hostname === '127.0.0.1') return route.continue(); outside.push(u.hostname); return route.abort(); });
  return {page, errors, outside, writes};
}
const chips = page => page.locator('.hunt-chip a').allInnerTexts();
const saved = (writes, key) => writes.map(w => JSON.parse(w.body)).filter(b => b.set && Object.hasOwn(b.set, key)).map(b => b.set[key]).at(-1);
const savedSet = writes => JSON.parse(saved(writes, 'bounty-board-hunt-set') ?? 'null');
// The page changes at once; its save goes out after the one before it was answered.
const savesSet = async (writes, expected) => {
  for (const end = Date.now() + 8000; Date.now() < end && JSON.stringify(savedSet(writes)) !== JSON.stringify(expected);) await new Promise(r => setTimeout(r, 30));
  assert.deepEqual(savedSet(writes), expected);
};
// [program, state] for each chip, in order.
const chipStates = page => page.locator('.hunt-chip').evaluateAll(cs => cs.map(c => [c.dataset.program, c.dataset.state]));
const waitChips = (page, want) => page.waitForFunction(w => JSON.stringify([...document.querySelectorAll('.hunt-chip')].map(c => c.dataset.program)) === JSON.stringify(w), want, {timeout: 20000});

test('hunt view: set from agents, window, pins, matrix, class panel, URL attempts, full screen, read-only', async () => {
  const {child, browser, origin} = await start();
  try {
    const {page, errors, outside, writes} = await newPage(browser, origin);
    const shots = process.env.SHOT_DIR;
    if (shots) fs.mkdirSync(shots, {recursive: true});
    const shot = async name => { if (shots) await page.screenshot({path: path.join(shots, name), fullPage: true}); };
    await page.goto(origin + '/#/dashboard');
    const nav = page.locator('.sidebar a[data-view="hunt"]');
    await nav.waitFor({timeout: 20000});
    assert.equal(await nav.getAttribute('href'), '#/hunt');
    await nav.click();
    await page.waitForFunction(() => location.hash === '#/hunt');
    assert.equal(await page.locator('#breadcrumb').innerText(), 'Hunt');

    // The set comes from the agents: acme-demo's agent wrote just now (no terminal here, so that counts as active),
    // globex-demo's two days ago (recent within the default 3 days); initech-demo's ten days ago is left out.
    await waitChips(page, ['web_bounty/acme-demo', 'web_bounty/globex-demo']);
    assert.deepEqual(await chipStates(page), [['web_bounty/acme-demo', 'working'], ['web_bounty/globex-demo', 'recent']]);
    assert.equal(await page.locator('.hunt-chip[data-program="web_bounty/globex-demo"] .hunt-chip-age').innerText(), '2 d');
    await page.locator('.hunt-matrix').waitFor({timeout: 20000});
    assert.deepEqual(await page.locator('.hunt-prog-name').allInnerTexts(), ['acme-demo', 'globex-demo']);
    assert.match(await page.locator('tr:has(a.hunt-prog-name:text-is("globex-demo")) .hunt-prog').innerText(), /Agent 2 d ago/);

    // A wider window brings initech-demo back, last; "active only" keeps acme-demo alone. Both choices are saved.
    await page.selectOption('.hunt-window', '14');
    await waitChips(page, ['web_bounty/acme-demo', 'web_bounty/globex-demo', 'web_bounty/initech-demo']);
    assert.equal(saved(writes, 'bounty-board-hunt-recent'), '14');
    await page.locator('tr:has(a.hunt-prog-name:text-is("initech-demo"))').waitFor({timeout: 20000});
    await page.selectOption('.hunt-window', 'active');
    await waitChips(page, ['web_bounty/acme-demo']);

    // Pins keep a program whatever the window: Add program pins, the chip's pin toggles, pinned chips drag.
    await page.locator('.hunt-setbar button', {hasText: 'Add program'}).click();
    await page.locator('.popover input[role="combobox"]').fill('globex-demo');
    await page.keyboard.press('Enter');
    await waitChips(page, ['web_bounty/acme-demo', 'web_bounty/globex-demo']);
    await savesSet(writes, ['web_bounty/globex-demo']);
    await page.selectOption('.hunt-window', '14');
    await waitChips(page, ['web_bounty/acme-demo', 'web_bounty/globex-demo', 'web_bounty/initech-demo']);
    await page.locator('.hunt-chip[data-program="web_bounty/initech-demo"] .hunt-chip-pin').click();
    await savesSet(writes, ['web_bounty/globex-demo', 'web_bounty/initech-demo']);
    assert.equal(await page.locator('.hunt-chip[data-program="web_bounty/initech-demo"] .hunt-chip-pin').getAttribute('aria-pressed'), 'true');
    await page.selectOption('.hunt-window', 'off');
    await waitChips(page, ['web_bounty/globex-demo', 'web_bounty/initech-demo']);
    await page.locator('.hunt-chip[data-program="web_bounty/initech-demo"]').dragTo(page.locator('.hunt-chip[data-program="web_bounty/globex-demo"]'));
    await waitChips(page, ['web_bounty/initech-demo', 'web_bounty/globex-demo']);
    await savesSet(writes, ['web_bounty/initech-demo', 'web_bounty/globex-demo']);
    await page.locator('.hunt-chip[data-program="web_bounty/initech-demo"] .hunt-chip-pin').click();
    await waitChips(page, ['web_bounty/globex-demo']);
    await savesSet(writes, ['web_bounty/globex-demo']);
    await page.selectOption('.hunt-window', '3');
    await waitChips(page, ['web_bounty/acme-demo', 'web_bounty/globex-demo']);
    assert.deepEqual(await chipStates(page), [['web_bounty/acme-demo', 'working'], ['web_bounty/globex-demo', 'recent']]);
    assert.equal(await page.locator('.hunt-chip[data-program="web_bounty/globex-demo"]').getAttribute('data-pinned'), '1');
    await page.locator('tr:has(a.hunt-prog-name:text-is("acme-demo"))').waitFor({timeout: 20000});

    // Matrix: a row per program, a column per class with records; verdicts from the fixture.
    const cell = (program, cls) => page.locator(`tr:has(a.hunt-prog-name:text-is("${program}")) td.hunt-cell[data-verdict]`).filter({has: page.locator(`a[href*="c=${cls}"]`)});
    assert.equal(await cell('acme-demo', 'xss').getAttribute('data-verdict'), 'close');
    assert.equal(await cell('acme-demo', 'ssrf').getAttribute('data-verdict'), 'found');
    assert.equal(await cell('globex-demo', 'xss').getAttribute('data-verdict'), 'touched');
    assert.match(await cell('acme-demo', 'xss').innerText(), /3 tries · 1 runs/);
    const headers = await page.locator('.hunt-matrix thead th').allInnerTexts();
    assert.equal(headers.at(-1).toLowerCase(), 'unclassified');
    // Without BBH the closest list holds the close-to-bug gadget.
    assert.match(await page.locator('.hunt-close').innerText(), /Profile title stored raw/);
    assert.match(await page.locator('.hunt-matrix-panel').innerText(), /Live agents need the sandbox terminal/);
    await shot('hunt-overview.png');

    // Class panel: what stops us first, the control's observed structure on demand.
    await cell('acme-demo', 'xss').locator('a').click();
    const detail = page.locator('.hunt-detail');
    await detail.locator('.hunt-stopping').waitFor({timeout: 20000});
    assert.match(page.url(), /p=web_bounty%2Facme-demo&c=xss/);
    const stopping = await detail.locator('.hunt-stopping').innerText();
    assert.match(stopping, /app CSP[\s\S]*help CSP/);
    assert.match(stopping, /BBH bypass board unavailable here \(bbh_disabled\)/);
    assert.match(stopping, /stored XSS needs a second account/);
    assert.match(stopping, /CSP blocks inline script/);
    assert.match(stopping, /1 control already bypassed or retired/);
    await detail.locator('button', {hasText: 'What it accepts and rejects'}).click();
    assert.match(await detail.locator('.hunt-control-rows').innerText(), /script from cdn\.example\.test\s+accepted/);
    assert.match(await detail.locator('.hunt-gadgets').innerText(), /Close to a bug[\s\S]*Profile title stored raw/);
    assert.doesNotMatch(await detail.innerText(), /Old archived gadget/);
    assert.match(await detail.locator('section[aria-labelledby="hunt-sec-runs"]').innerText(), /Bunny[\s\S]*bunny-acme-xss-20261201T000000Z/);
    await shot('hunt-class.png');

    // A class with a finding: its duplicate risk sits beside the severity, with the reason in the title.
    await cell('acme-demo', 'ssrf').locator('a').click();
    await detail.locator('.hunt-list .dup-risk').waitFor({timeout: 20000});
    assert.deepEqual(await detail.locator('.hunt-list .dup-risk').evaluateAll(n => n.map(b => [b.textContent, b.title])), [['Dup low', 'Duplicate risk: Low. New importer']]);
    await page.goBack();
    await detail.locator('.hunt-stopping').waitFor({timeout: 20000});

    // A URL opens every attempt on it; Back returns to the list.
    await detail.locator('a.hunt-mono', {hasText: 'https://app.example.test/search'}).click();
    await detail.locator('.hunt-attempts').waitFor({timeout: 20000});
    assert.equal(await detail.locator('.hunt-attempts tbody tr').count(), 3);
    assert.match(await detail.locator('.hunt-attempts').innerText(), /<img src=x onerror=alert\(1\)>/);   // shown as text
    assert.equal(await page.evaluate(() => typeof window.alert === 'function' && !document.querySelector('.hunt-attempts img')), true);
    await page.goBack();
    await detail.locator('a.hunt-mono').first().waitFor();
    assert.equal(await detail.locator('.hunt-attempts').count(), 0);

    // Coverage tab, then full screen and Escape.
    await detail.locator('[role="tab"]', {hasText: 'Coverage registry'}).click();
    await detail.locator('tr[data-status="blocked"]').first().waitFor();
    await detail.locator('a', {hasText: 'Full screen'}).click();
    await page.locator('.hunt-detail-full').waitFor();
    assert.equal(await page.evaluate(() => document.body.classList.contains('hunt-full-open')), true);
    await page.keyboard.press('Escape');
    await page.waitForFunction(() => !document.querySelector('.hunt-detail-full'));
    assert.doesNotMatch(page.url(), /full=1/);

    // A shared link shows its own fixed set without saving it.
    const before = writes.length;
    await page.goto(origin + '/#/hunt?set=web_bounty/globex-demo');
    await page.locator('.hunt-set-note', {hasText: 'Fixed set from the link'}).waitFor({timeout: 20000});
    assert.deepEqual(await chips(page), ['globex-demo']);
    assert.equal(writes.length, before);

    assert.deepEqual(errors, []);
    assert.deepEqual(outside, []);
    assertPreferencesOnly(writes, origin, []);
  } finally {
    await browser.close();
    child.kill();
  }
});
