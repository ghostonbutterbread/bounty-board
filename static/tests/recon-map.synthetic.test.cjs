'use strict';
// feat/board-recon-map: the visual Recon layer in real Chromium against the synthetic recon backend
// (tests/recon_intel_browser_fixture.py). SHOT_DIR (optional) receives screenshots.
const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const {spawn} = require('node:child_process');
const {chromium} = require('playwright');

test('program map, JS panel, host map, chips, "/" filter, host drawer and its links', {timeout: 180000}, async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'brm-'));
  const root = path.join(base, 'root');
  fs.mkdirSync(root);
  const repo = path.resolve(__dirname, '../..');
  const child = spawn('python3', ['-u', 'tests/recon_intel_browser_fixture.py', root], {cwd: repo, env: {...process.env, PYTHONPATH: repo}, stdio: ['ignore', 'pipe', 'inherit']});
  let browser;
  try {
    const port = await new Promise((resolve, reject) => {child.once('error', reject); child.once('exit', code => reject(new Error(`fixture exited ${code}`))); child.stdout.once('data', d => resolve(Number(String(d).trim())));});
    const origin = `http://127.0.0.1:${port}`;
    browser = await chromium.launch({headless: true, executablePath: process.env.CHROME_BIN, args: ['--no-sandbox', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1']});
    const page = await (await browser.newContext({viewport: {width: 1360, height: 1000}})).newPage();
    page.setDefaultTimeout(20000);
    const errors = [], outside = [];
    page.on('pageerror', e => errors.push(String(e)));
    await page.route('**/*', route => { const u = new URL(route.request().url()); if (u.hostname === '127.0.0.1') return route.continue(); outside.push(u.hostname); return route.abort(); });
    const shots = process.env.SHOT_DIR;
    const shot = async name => { if (shots) { fs.mkdirSync(shots, {recursive: true}); await page.screenshot({path: path.join(shots, name)}); } };
    const settled = () => page.waitForFunction(() => !document.querySelector('.ri-computing'), null, {timeout: 60000});

    // Overview: program map and the JS panel; the table is the same slice.
    await page.goto(origin + '/#/recon');
    await page.locator('.rm-map [data-rm-program="web_bounty/acme-demo"]').waitFor();
    await settled();
    const tiles = () => page.locator('.rm-map [data-rm-program]').evaluateAll(n => n.map(e => e.dataset.rmProgram).sort());
    assert.deepEqual(await tiles(), ['web_bounty/acme-demo', 'web_bounty/globex-demo']);
    assert.match(await page.locator('[aria-label="Program map"]').innerText(), /1 program with no URLs recorded is only in the table below/);
    assert.equal(await page.locator('.rm-map [data-rm-program="web_bounty/acme-demo"]').getAttribute('href'), '#/recon?p=web_bounty%2Facme-demo&lane=web');
    assert.match(await page.locator('.rm-map [data-rm-program="web_bounty/acme-demo"]').getAttribute('data-tip'), /acme-demo · \w+ · 98 URLs/);
    const js = page.locator('#rm-js-panel');
    assert.match(await js.innerText(), /15 files/);
    assert.match(await js.locator('.rm-js-row').first().innerText(), /acme-demo[\s\S]*7%\s+swept[\s\S]*endpoints/);
    assert.equal(await js.locator('a.rm-js-name').first().getAttribute('href'), '#/recon?p=web_bounty%2Facme-demo&lane=web', 'the lane survives');
    await shot('recon-map-overview.png');
    // Chips scope the map and the table together, and live in the link.
    await page.getByRole('button', {name: 'Has JS'}).click();
    assert.deepEqual(await tiles(), ['web_bounty/acme-demo']);
    assert.deepEqual(await page.locator('.ri-overview tbody tr[data-ri-program]').evaluateAll(n => n.map(e => e.dataset.riProgram)), ['web_bounty/acme-demo']);
    assert.match(page.url(), /mf=js/);
    assert.equal(await page.getByRole('button', {name: 'Has JS'}).getAttribute('aria-pressed'), 'true');
    await page.getByRole('button', {name: 'Has JS'}).click();
    await page.locator('.rm-seg').getByRole('button', {name: 'JS bytes'}).click();
    assert.deepEqual(await tiles(), ['web_bounty/acme-demo'], 'only programs with JS have a JS-bytes tile');
    assert.match(page.url(), /mk=js/);
    // "/" focuses the filter of the view.
    await page.locator('h1').click();
    await page.keyboard.press('/');
    assert.equal(await page.evaluate(() => document.activeElement?.id), 'ri-filter');
    await page.keyboard.type('glob');
    await page.waitForFunction(() => document.querySelectorAll('.ri-overview tbody tr[data-ri-program]').length === 1);

    // Program: host map, chips, high-signal surface, hot JS.
    await page.goto(origin + '/#/recon?p=web_bounty%2Facme-demo&lane=web');
    await page.locator('#rm-hosts .rm-map [data-rm-host="api.example.test"]').waitFor();
    await settled();
    const hostTiles = () => page.locator('#rm-hosts .rm-map [data-rm-host]').evaluateAll(n => n.map(e => e.dataset.rmHost).sort());
    assert.deepEqual(await hostTiles(), ['api.example.test', 'app.example.test', 'static.example.test']);
    await page.getByRole('button', {name: 'High-signal names'}).click();
    assert.deepEqual(await hostTiles(), ['api.example.test']);
    await page.getByRole('button', {name: 'High-signal names'}).click();
    const signal = page.locator('#rm-signal');
    const urlChip = signal.locator('a.rm-param', {hasText: /^url$/});
    assert.equal(await urlChip.getAttribute('data-state'), 'open', 'url was tested for open-redirect, not ssrf');
    assert.match(await urlChip.getAttribute('href'), /u=1.*un=url|un=url.*u=1/);
    assert.match(await signal.innerText(), /Redirects[\s\S]*next/);
    assert.ok(await page.locator('#rm-hot tbody tr').count() > 0);
    assert.match(await page.locator('#rm-js').innerText(), /how far it has been worked[\s\S]*swept by a lens/i);
    await shot('recon-map-program.png');

    // Host drawer: opens from a tile, lives in the link, closes with Escape back to the tile.
    await page.locator('#rm-hosts .rm-map [data-rm-host="api.example.test"]').click();
    const drawer = page.locator('.rm-drawer');
    await drawer.locator('.rm-d-stats').waitFor();
    assert.match(page.url(), /host=api\.example\.test/);
    const title = drawer.locator('h2 a');
    assert.deepEqual([await title.getAttribute('href'), await title.getAttribute('target'), await title.getAttribute('rel')],
      ['https://api.example.test/', '_blank', 'noopener noreferrer']);
    assert.match(await drawer.innerText(), /F2[\s\S]*Order swap/);
    assert.match(await drawer.innerText(), /30\s*URLs/);
    for (const a of await drawer.locator('a.ri-ext').all()) assert.equal(await a.getAttribute('rel'), 'noopener noreferrer');
    await shot('recon-map-drawer.png');
    // Repaints of the view (typing in the host filter) leave the drawer's content in place.
    await drawer.locator('.rm-d-body').evaluate(n => { n.dataset.kept = '1'; n.scrollTop = 40; });
    await page.locator('#rm-host-q').fill('ap');
    await page.waitForTimeout(400);
    assert.equal(await drawer.locator('.rm-d-body').getAttribute('data-kept'), '1');
    // Escape in the filter belongs to the filter, not the drawer.
    await page.locator('#rm-host-q').press('Escape');
    assert.equal(await drawer.isVisible(), true);
    await page.locator('#rm-host-q').fill('');
    await drawer.locator('h2').click();
    await page.keyboard.press('Escape');
    await drawer.waitFor({state: 'hidden'});
    assert.doesNotMatch(page.url(), /host=/);
    await page.waitForFunction(() => document.activeElement?.dataset?.rmHost === 'api.example.test', null, {timeout: 3000});
    // A deep link opens the drawer; the app host shows its test runs and its finding.
    await page.goto(origin + '/#/recon?p=web_bounty%2Facme-demo&lane=web&host=app.example.test');
    await drawer.locator('.rm-d-stats').waitFor();
    assert.match(await drawer.innerText(), /what was tested[\s\S]*open-redirect/i);
    assert.equal(await drawer.locator('a', {hasText: 'F1'}).getAttribute('href'), '#/programs/web_bounty%2Facme-demo/web/findings/F1');
    assert.deepEqual(await drawer.locator('li', {hasText: 'F1'}).locator('.dup-risk').evaluateAll(n => n.map(b => [b.textContent, b.title])), [['Dup medium', 'Duplicate risk: Medium. Common bug']]);
    // "All URLs of this host" opens the URL browser and leaves the drawer closed.
    assert.doesNotMatch(await drawer.getByRole('link', {name: 'All URLs of this host'}).getAttribute('href'), /host=/);
    await drawer.getByRole('link', {name: 'All URLs of this host'}).click();
    await page.locator('#ri-urls').waitFor();
    await page.waitForTimeout(300);
    assert.equal(await page.locator('.rm-drawer:not([hidden])').count(), 0);
    assert.match(page.url(), /uh=app\.example\.test/);
    await page.goto(origin + '/#/recon?p=web_bounty%2Facme-demo&lane=web&host=app.example.test');
    await drawer.locator('.rm-d-stats').waitFor();
    await drawer.getByRole('button', {name: 'Close host details'}).click();
    await drawer.waitFor({state: 'hidden'});

    // A host whose name was escaped (bidi override) is never sent to the server as a filter.
    await page.goto(origin + '/#/recon?p=web_bounty%2Fglobex-demo&lane=web&oos=1');
    await page.locator('#rm-hosts .rm-map [data-rm-unsafe]').waitFor();
    const hostCalls = [];
    page.on('request', r => { if (r.url().includes('/api/recon/host')) hostCalls.push(r.url()); });
    await page.locator('#rm-hosts .rm-map [data-rm-unsafe]').click();
    await page.waitForTimeout(300);
    assert.deepEqual(hostCalls, []);
    assert.equal(await page.locator('.rm-drawer:not([hidden])').count(), 0);

    assert.deepEqual(errors, []);
    assert.deepEqual(outside, []);
  } finally {
    if (browser) await browser.close();
    child.kill('SIGTERM'); await new Promise(r => child.exitCode !== null || child.signalCode !== null ? r() : child.once('exit', r));
    fs.rmSync(base, {recursive: true, force: true});
  }
});
