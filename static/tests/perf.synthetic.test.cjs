// feat/board-perf: long lists render in batches; large responses are gzipped; scripts are versioned.
const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const {spawn} = require('node:child_process');
const {chromium} = require('playwright');

test('long MapStore and coverage lists show 100 records with Show more and Show all; gzip and versioned assets', {timeout: 120000}, async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bpf-'));
  const repo = path.resolve(__dirname, '../..');
  const child = spawn('python3', ['-u', 'tests/perf_browser_fixture.py', root], {cwd: repo, env: {...process.env, PYTHONPATH: repo}, stdio: ['ignore', 'pipe', 'inherit']});
  let browser;
  try {
    const port = await new Promise((resolve, reject) => { child.once('error', reject); child.once('exit', code => reject(new Error(`fixture exited ${code}`))); child.stdout.once('data', data => resolve(Number(String(data).trim()))); });
    browser = await chromium.launch({headless: true, executablePath: process.env.CHROME_BIN});
    const page = await browser.newPage();
    const errors = [];
    page.on('pageerror', error => errors.push(String(error)));
    await page.route('**/*', route => new URL(route.request().url()).hostname === '127.0.0.1' ? route.continue() : route.abort());
    const data = page.waitForResponse(r => new URL(r.url()).pathname === '/api/data');
    await page.goto(`http://127.0.0.1:${port}/#/programs/web_bounty%2Falpha/web/map`);
    assert.equal((await (await data).allHeaders())['content-encoding'], 'gzip');
    const scripts = await page.evaluate(() => [...document.querySelectorAll('script[src]')].map(s => s.getAttribute('src')));
    assert.ok(scripts.length > 10 && scripts.every(src => /\?v=[0-9a-f]{20}$/.test(src)), scripts.join(' '));

    await page.getByText('entry 000', {exact: true}).waitFor();
    const records = () => page.locator('[data-batch-list] > .record').count();
    assert.equal(await records(), 100);
    await page.getByText('Showing 100 of 250.').waitFor();
    await page.getByRole('button', {name: 'Show 100 more'}).click();
    assert.equal(await records(), 200);
    await page.getByText('Showing 200 of 250.').waitFor();
    await page.getByRole('button', {name: 'Show all 250'}).click();
    assert.equal(await records(), 250);
    assert.equal(await page.locator('[data-batch-more]').count(), 0);
    assert.ok(await page.evaluate(() => document.activeElement?.matches('[data-batch-list]')));
    // A record from a later batch keeps its index in the full list.
    const late = page.locator('.record').filter({hasText: 'entry 229'});
    await late.getByRole('button', {name: 'Open observation'}).click();
    await late.getByText('body of entry 229').waitFor();

    // A re-render keeps the list open (Refresh rereads the data and renders again).
    await page.locator('#refresh').click();
    await page.getByText('entry 249', {exact: true}).waitFor();
    assert.equal(await records(), 250);
    assert.equal(await page.locator('[data-batch-more]').count(), 0);

    await page.getByRole('link', {name: /^Coverage/}).click();
    await page.getByText('Showing 100 of 250.').waitFor();
    assert.equal(await page.locator('[data-batch-list] > .record').count(), 100);
    await page.getByRole('button', {name: 'Show all 250'}).click();
    assert.equal(await page.locator('[data-batch-list] > .record').count(), 250);
    assert.deepEqual(errors, []);
  } finally {
    if (browser) await browser.close();
    child.kill('SIGTERM'); await new Promise(resolve => child.exitCode !== null || child.signalCode !== null ? resolve() : child.once('exit', resolve));
    fs.rmSync(root, {recursive: true, force: true});
  }
});
