// Engagement button in the program header (tests/engagement_fixture.py; fictional programs only).
const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {spawn} = require('node:child_process');
const {chromium} = require('playwright');

const repo = path.resolve(__dirname, '../..');
const shots = process.env.ENGAGEMENT_SCREENSHOT_DIR;
const workspace = program => `#/programs/${encodeURIComponent(`web_bounty/${program}`)}/web`;

async function withFixture(run) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'eng-'));
  const child = spawn('python3', ['-u', 'tests/engagement_fixture.py', root], {cwd: repo, env: {...process.env, PYTHONPATH: repo}, stdio: ['ignore', 'pipe', 'inherit']});
  let browser;
  try {
    const port = await new Promise((resolve, reject) => {child.once('error', reject); child.once('exit', code => reject(Error(`fixture exited ${code}`))); child.stdout.once('data', d => resolve(Number(String(d).trim())));});
    browser = await chromium.launch({headless: true, executablePath: process.env.CHROME_BIN, args: ['--no-sandbox', '--disable-dev-shm-usage', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1']});
    const context = await browser.newContext({viewport: {width: 1280, height: 800}});
    await context.route('**/*', route => new URL(route.request().url()).hostname === '127.0.0.1' ? route.continue() : route.abort());
    const page = await context.newPage();
    page.setDefaultTimeout(15000);
    const errors = [];
    page.on('pageerror', e => errors.push(String(e)));
    await run({page, context, url: `http://127.0.0.1:${port}/`});
    assert.deepEqual(errors, []);
  } finally {
    if (browser) await browser.close();
    child.kill('SIGTERM'); await new Promise(r => child.exitCode !== null || child.signalCode !== null ? r() : child.once('exit', r));
    fs.rmSync(root, {recursive: true, force: true});
  }
}
async function open(page, url, program) {
  await page.goto(url + workspace(program));
  await page.locator('.titlebar h1').filter({hasText: program}).waitFor();
  await page.locator('[data-engagement-wrap]').waitFor();
}

test('Engagement button: found links open the platform page; set, override and clear a link; it is synced', {timeout: 180000}, async () => {
  await withFixture(async ({page, context, url}) => {
    // Found in scope-pull.json: the source_url's handle, not the folder name.
    await open(page, url, 'acme-cloud');
    const link = page.locator('a[data-engagement]');
    assert.equal(await link.getAttribute('href'), 'https://bugcrowd.com/engagements/acme-cloud-bbp');
    assert.equal(await link.getAttribute('target'), '_blank');
    assert.equal(await link.getAttribute('rel'), 'noopener noreferrer');
    assert.equal(await link.getAttribute('data-engagement'), 'scope-pull.json');
    assert.match(await link.getAttribute('title'), /Bugcrowd/);
    // Clicking opens a new tab (the request itself is blocked in tests).
    const [popup] = await Promise.all([context.waitForEvent('page'), link.click()]);
    assert.ok(popup, 'a new tab opened');   // its request is blocked by the test's offline route
    await popup.close();
    for (const t of ['light', 'dark']) {
      await page.evaluate(v => { document.documentElement.dataset.theme = v; }, t);
      if (shots) { fs.mkdirSync(shots, {recursive: true}); await page.locator('.titlebar').screenshot({path: path.join(shots, `engagement-header-${t}.png`)}); }
    }
    await page.evaluate(() => { document.documentElement.dataset.theme = 'light'; });
    // Found in testing-policy.md: the first program page, skipping report links.
    await open(page, url, 'initech');
    assert.equal(await page.locator('a[data-engagement]').getAttribute('href'), 'https://hackerone.com/initech_vdp');
    // Found in the shared scopes/ folder, where the scope puller writes.
    await open(page, url, 'hooli');
    assert.equal(await page.locator('a[data-engagement]').getAttribute('href'), 'https://hackerone.com/hooli_bbp');
    // Nothing found: set it once.
    await open(page, url, 'globex');
    assert.equal(await page.locator('a[data-engagement]').count(), 0);
    await page.getByRole('button', {name: 'Set engagement link'}).click();
    const dialog = page.locator('dialog.engagement-dialog');
    await dialog.waitFor();
    await dialog.locator('input[name="engagement-url"]').fill('not a link');
    await dialog.locator('[data-engagement-save]').click();
    assert.match(await dialog.locator('[data-engagement-hint]').textContent(), /https:\/\//);
    if (shots) await dialog.screenshot({path: path.join(shots, 'engagement-dialog-light.png')});
    await dialog.locator('input[name="engagement-url"]').fill('https://bugcrowd.com/engagements/globex');
    await dialog.locator('[data-engagement-save]').click();
    await page.locator('a[data-engagement="set"]').waitFor();
    assert.equal(await page.locator('a[data-engagement]').getAttribute('href'), 'https://bugcrowd.com/engagements/globex');
    // Synced through the server's preferences: a fresh browser context sees it.
    await page.waitForFunction(() => !window.BoardPreferences.hasPending(), null, {timeout: 15000});
    const fresh = await context.browser().newContext();
    await fresh.route('**/*', route => new URL(route.request().url()).hostname === '127.0.0.1' ? route.continue() : route.abort());
    const other = await fresh.newPage();
    await open(other, url, 'globex');
    await other.locator('a[data-engagement="set"]').waitFor();
    assert.equal(await other.locator('a[data-engagement]').getAttribute('href'), 'https://bugcrowd.com/engagements/globex');
    await fresh.close();
    // Override a found link, then go back to it.
    await open(page, url, 'acme-cloud');
    await page.locator('[data-engagement-edit]').click();
    assert.match(await dialog.locator('[data-engagement-hint]').textContent(), /Found in scope-pull\.json/);
    await dialog.locator('input[name="engagement-url"]').fill('https://hackerone.com/acme_private');
    await dialog.locator('[data-engagement-save]').click();
    await page.locator('a[data-engagement="set"]').waitFor();
    assert.equal(await page.locator('a[data-engagement]').getAttribute('href'), 'https://hackerone.com/acme_private');
    await page.locator('[data-engagement-edit]').click();
    await dialog.locator('[data-engagement-clear]').click();
    await page.locator('a[data-engagement="scope-pull.json"]').waitFor();
    // Not on dashboards or settings.
    await page.goto(url + '#/dashboard');
    await page.waitForTimeout(500);
    assert.equal(await page.locator('[data-engagement-wrap]').count(), 0);
  });
});
