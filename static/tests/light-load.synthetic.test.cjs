// The light portfolio load: a lane's MapStore index and coverage come when their page is opened,
// Refresh never blanks a page, and the first data request starts before the scripts.
const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const {spawn} = require('node:child_process');
const {chromium} = require('playwright');
const repo = path.resolve(__dirname, '../..');

async function withBoard(run) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bll-'));
  const child = spawn('python3', ['-u', 'tests/perf_browser_fixture.py', root], {cwd: repo, env: {...process.env, PYTHONPATH: repo, WRITER_FIXTURE: '1'}, stdio: ['ignore', 'pipe', 'inherit']});
  let browser;
  try {
    const port = await new Promise((resolve, reject) => { child.once('error', reject); child.once('exit', code => reject(new Error(`fixture exited ${code}`))); child.stdout.once('data', data => resolve(Number(String(data).trim()))); });
    browser = await chromium.launch({headless: true, executablePath: process.env.CHROME_BIN});
    const page = await browser.newPage(), errors = [], calls = [];
    page.on('pageerror', error => errors.push(String(error)));
    page.on('request', r => { const u = new URL(r.url()); if (/^\/api\/(data|lane-details)$/.test(u.pathname)) calls.push(u.pathname.slice(5) + (u.searchParams.get('part') ? `:${u.searchParams.get('part')}` : '')); });
    await page.route('**/*', route => new URL(route.request().url()).hostname === '127.0.0.1' ? route.continue() : route.abort());
    await run({page, calls, base: `http://127.0.0.1:${port}/`, lane: path.join(root, 'web_bounty/alpha/web')});
    assert.deepEqual(errors, []);
  } finally {
    if (browser) await browser.close();
    child.kill('SIGTERM'); await new Promise(resolve => child.exitCode !== null || child.signalCode !== null ? resolve() : child.once('exit', resolve));
    fs.rmSync(root, {recursive: true, force: true});
  }
}
const LANE = '#/programs/web_bounty%2Falpha/web';
const tab = (page, name) => page.getByRole('link', {name: new RegExp(`^${name}`)}).first();

test('a lane shows its counts at once and fetches MapStore and coverage only when they are opened', {timeout: 120000}, async () => {
  await withBoard(async ({page, calls, base}) => {
    await page.goto(base + LANE);
    await page.getByText('Assessment questions').waitFor();
    assert.match(await tab(page, 'Coverage').textContent(), /250/);
    assert.match(await tab(page, 'MapStore').textContent(), /250/);
    assert.deepEqual(calls, ['data'], 'one request, started by the page itself');
    let release; const held = new Promise(resolve => { release = resolve; });
    await page.route('**/api/lane-details?*', async route => { await held; await route.continue(); });
    await tab(page, 'MapStore').click();
    await page.getByText('Loading the MapStore index…').waitFor();
    release();
    await page.getByText('entry 000', {exact: true}).waitFor();
    assert.deepEqual(calls, ['data', 'lane-details:map']);
    await tab(page, 'Coverage').click();
    await page.getByText('Showing 100 of 250.').waitFor();
    await tab(page, 'MapStore').click();
    await page.getByText('entry 000', {exact: true}).waitFor();
    assert.deepEqual(calls, ['data', 'lane-details:map', 'lane-details:coverage'], 'each part once');
  });
});

test('a part that cannot be loaded says so and can be tried again', {timeout: 120000}, async () => {
  await withBoard(async ({page, base}) => {
    let fail = true;
    await page.route('**/api/lane-details?*', route => fail ? route.fulfill({status: 500, contentType: 'application/json', body: '{"error":"internal"}'}) : route.continue());
    await page.goto(`${base}${LANE}/map`);
    await page.getByText('MapStore could not be loaded.').waitFor();
    assert.equal(await page.locator('.record').count(), 0);
    fail = false;
    await page.getByRole('button', {name: 'Try again'}).click();
    await page.getByText('entry 000', {exact: true}).waitFor();
    assert.equal(await page.getByText('MapStore could not be loaded.').count(), 0);
  });
});

test('Refresh keeps the page on screen until the new data is here', {timeout: 120000}, async () => {
  await withBoard(async ({page, calls, base, lane}) => {
    await page.goto(`${base}${LANE}/map`);
    await page.getByText('entry 000', {exact: true}).waitFor();
    fs.appendFileSync(path.join(lane, 'recon/maps/map.jsonl'), JSON.stringify({title: 'entry added later', path: 'late/index.md', tags: []}) + '\n');
    // Whatever is drawn during the refresh is looked at: the list must never be gone.
    await page.evaluate(() => { window.gaps = 0; new MutationObserver(() => { if (!document.querySelector('.record')) window.gaps++; }).observe(document.body, {childList: true, subtree: true}); });
    await page.getByRole('button', {name: 'Refresh'}).click();
    await page.getByText('Showing 100 of 251.').waitFor();
    assert.match(await tab(page, 'MapStore').textContent(), /251/);
    assert.equal(await page.evaluate(() => window.gaps), 0);
    assert.deepEqual(calls, ['data', 'lane-details:map', 'data', 'lane-details:map']);
  });
});

test('a failed refresh keeps the loaded page and says so', {timeout: 120000}, async () => {
  await withBoard(async ({page, base}) => {
    await page.goto(`${base}${LANE}/map`);
    await page.getByText('entry 000', {exact: true}).waitFor();
    await page.route('**/api/data?*', route => route.fulfill({status: 500, contentType: 'application/json', body: '{"error":"internal"}'}));
    await page.getByRole('button', {name: 'Refresh'}).click();
    await page.getByText('Refresh failed. The page shows the data loaded before').waitFor();
    assert.equal(await page.locator('.record').count(), 100);
  });
});

test('Refresh reads again what the pages load by themselves', {timeout: 120000}, async () => {
  await withBoard(async ({page, base}) => {
    const asked = [];
    page.on('request', r => asked.push(new URL(r.url()).pathname));
    for (const [hash, api] of [['#/hunt', '/api/hunt/activity'], ['#/recent', '/api/recent-reports'], ['#/submit-next', '/api/recent-reports'], ['#/gadgets', '/api/primitives']]) {
      const first = page.waitForResponse(r => new URL(r.url()).pathname === api);
      await page.goto(base + hash); await page.reload(); await first;
      await page.waitForLoadState('networkidle');
      asked.length = 0;
      await page.locator('#refresh').click();
      await page.getByText('Refreshed. The page was kept as it was.').waitFor();
      for (let i = 0; i < 60 && !asked.includes(api); i++) await page.waitForTimeout(50);
      assert.ok(asked.includes(api), `${hash} asks ${api} again: ${asked}`);
    }
  });
});
