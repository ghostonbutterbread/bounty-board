'use strict';
const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const {spawn} = require('node:child_process');
const {chromium} = require('playwright');
const {assertPreferencesOnly} = require('./preference-write-check.cjs');

// Synthetic backend (tests/primitives_browser_fixture.py, data from tests/primitives_fixture.py) and browser.
// SHOT_DIR (optional) receives light and phone screenshots of synthetic data.
async function start() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'bpv-'));
  const root = path.join(base, 'root');
  fs.mkdirSync(root);
  const repo = path.resolve(__dirname, '../..');
  const child = spawn('python3', ['-u', 'tests/primitives_browser_fixture.py', root], {cwd: repo, env: {...process.env, PYTHONPATH: repo}, stdio: ['ignore', 'pipe', 'inherit']});
  const port = await new Promise((resolve, reject) => {child.once('error', reject); child.once('exit', code => reject(new Error(`fixture exited ${code}`))); child.stdout.once('data', d => resolve(Number(String(d).trim())));});
  const browser = await chromium.launch({headless: true, executablePath: process.env.CHROME_BIN || '/usr/bin/google-chrome', args: ['--no-sandbox', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1']});
  return {child, browser, origin: `http://127.0.0.1:${port}`};
}
async function newPage(browser, origin, init) {
  const context = await browser.newContext({viewport: {width: 1360, height: 1000}});
  if (init) await context.addInitScript(init);
  const page = await context.newPage();
  const errors = [], outside = [], writes = [];
  page.on('pageerror', e => errors.push(String(e)));
  // Only Board preference saves (POST /api/user-preferences) may leave the page; checked by assertPreferencesOnly.
  page.on('request', r => { if (!['GET', 'HEAD'].includes(r.method())) writes.push({method: r.method(), url: r.url(), body: r.postData()}); });
  await page.route('**/*', route => { const u = new URL(route.request().url()); if (u.hostname === '127.0.0.1') return route.continue(); outside.push(u.hostname); return route.abort(); });
  return {page, errors, outside, writes};
}

test('primitives view: sidebar item, cross-program rows, hidden by default, filters, detail, read-only', async () => {
  const {child, browser, origin} = await start();
  try {
    const {page, errors, outside, writes} = await newPage(browser, origin);
    const shots = process.env.SHOT_DIR;
    if (shots) fs.mkdirSync(shots, {recursive: true});
    const shot = async name => { if (shots) await page.screenshot({path: path.join(shots, name), fullPage: true}); };
    await page.goto(origin + '/#/dashboard');
    const nav = page.locator('.sidebar a[data-view="primitives"]');
    await nav.waitFor({timeout: 20000});
    assert.equal(await nav.getAttribute('href'), '#/gadgets');
    assert.equal(await nav.innerText(), 'Gadgets');
    // Distinct accessible name: each lane also has a "Gadgets" tab.
    assert.equal(await nav.getAttribute('aria-label'), 'Gadgets across all programs');
    // The item sits after Submissions and before Recon intel in the Workspace navigation.
    assert.deepEqual(await page.locator('.sidebar .nav:not(.nav-foot) a[data-view]').evaluateAll(as => as.map(a => a.dataset.view)),
      ['dashboard', 'hunt', 'recent', 'next', 'submissions', 'primitives', 'recon', 'agents', 'program']);
    await nav.click();
    await page.waitForFunction(() => location.hash === '#/gadgets');
    const host = page.locator('#primitives-host');
    await host.locator('[data-pv-state="loaded"]').waitFor({timeout: 20000});
    assert.equal(await page.locator('#breadcrumb').innerText(), 'Gadgets');
    assert.equal(await page.title(), 'Gadgets · Bounty Board');
    assert.equal(await nav.getAttribute('aria-current'), 'page');

    // Every program and lane, each primitive once; archived and superseded hidden behind the toggle.
    const rows = host.locator('[data-pv-row]');
    assert.equal(await rows.count(), 12);
    assert.equal(await host.locator('[data-pv-count]').innerText(), '12 of 12');
    assert.equal(await host.locator('[data-pv-hidden-count]').innerText(), 'Hidden 2');
    const text = await host.innerText();
    for (const title of ['Ready redirect primitive', 'API watch primitive', 'Globex upload primitive', 'APK exported activity primitive', 'Duplicate path new title'])
      assert.match(text, new RegExp(title));
    for (const title of ['Archived primitive', 'Superseded primitive', 'Duplicate path old title', 'Dropped gadget tag', 'Not a gadget', 'Campaign gadget', 'Unknown lane gadget'])
      assert.doesNotMatch(text, new RegExp(title));
    assert.equal((text.match(/Duplicate path/g) || []).length, 1);
    assert.doesNotMatch(text, /acme-alias/);
    // User-facing view text says "gadget" (fixture titles may still contain "primitive").
    assert.doesNotMatch((await host.locator('.panel-head, .pv-summary, .pv-filters').allInnerTexts()).join(' '), /primitive/i);
    assert.equal(await host.locator('#pv-search').getAttribute('placeholder'), 'Search gadgets');
    assert.match(await host.locator('[data-pv-warnings]').innerText(), /web_bounty\/broken-demo \/ web/);

    // A full row: needs -> gives pill, program and lane, title, surface, chain, source, age; details open on click.
    const ready = rows.filter({hasText: 'Ready redirect primitive'});
    assert.match(await ready.locator('[data-pv-pill]').innerText(), /^XSS on app \+1 more\s*→\s*ATO$/);
    assert.match(await ready.locator('[data-pv-pill]').getAttribute('title'), /Needs XSS on app\.acme\.example\.test, or Victim session on app\.acme\.example\.test\. Gives ATO\./);
    assert.equal(await ready.locator('[data-pv-keys]').isHidden(), true);   // collapsed: skim line only
    // A headline replaces an unclear title for skimming; the recorded title stays on hover.
    const residualName = rows.locator('.pv-name', {hasText: 'Login timing reveals which accounts exist'});
    assert.equal(await residualName.getAttribute('title'), 'Residual oracle primitive');
    // Gadgets without needs and gives show a one-line preview of what they grant.
    assert.match(await rows.filter({hasText: 'API watch primitive'}).locator('[data-pv-preview]').innerText(), /reads of public order ids/);
    await ready.locator('[data-pv-open]').click();
    assert.equal(await ready.locator('[data-pv-keys]').isVisible(), true);
    assert.match(await ready.locator('[data-pv-field="needs"]').innerText(), /Needs\s+XSS on app\.acme\.example\.test\s+or Victim session on app\.acme\.example\.test/);
    assert.match(await ready.locator('[data-pv-field="gives"]').innerText(), /Gives\s+ATO/);
    assert.match(await ready.locator('[data-pv-field="url"]').innerText(), /Where\s+https:\/\/app\.acme\.example\.test\//);
    assert.equal(await ready.locator('.pv-where').innerText(), 'acme-demo / web');
    assert.equal(await ready.locator('.pv-where').getAttribute('href'), '#/programs/web_bounty%2Facme-demo/web/gadgets');
    assert.equal(await ready.locator('.pv-surface').innerText(), 'open-redirect');
    assert.equal(await ready.locator('[data-pv-chain]').first().innerText(), 'Ready');
    assert.match(await ready.locator('[data-pv-field="grants"]').innerText(), /Grants\s+navigation of the victim/);
    assert.match(await ready.locator('[data-pv-field="requires"]').innerText(), /Still needs\s+a victim who follows/);
    assert.match(await ready.locator('[data-pv-field="chain_watch"]').innerText(), /Chain watch\s+any token-in-fragment/);
    assert.equal(await ready.locator('[data-pv-field="tried"] li').count(), 2);
    assert.match(await ready.locator('[data-pv-field="untried"]').innerText(), /unicode dot host/);
    assert.match(await ready.locator('[data-pv-field="blocked"]').innerText(), /needs a second account/);
    await ready.locator('[data-pv-open]').click();
    assert.equal(await ready.locator('[data-pv-keys]').isHidden(), true);
    assert.equal(await ready.locator('a[data-pv-source]').innerText(), 'A01');
    assert.equal(await ready.locator('a[data-pv-source]').getAttribute('href'), '#/programs/web_bounty%2Facme-demo/web/findings/A01');
    assert.match(await ready.locator('time.pv-age').getAttribute('datetime'), /^2026-11-30T10:00:00Z$/);
    // close-to-bug: badge on the row, a chip with its count, a filter kept in the link, and a sort.
    // Tagged on 2026-11-01 (fixture tag_history), so the badge shows its age and reads stale.
    assert.match(await ready.locator('[data-pv-close]').innerText(), /^Close to a bug · \d+d · stale$/);
    assert.equal(await ready.locator('[data-pv-close-stale]').count(), 1);
    assert.match(await ready.locator('[data-pv-close]').getAttribute('title'), /^Tagged \d+ days ago with no result since/);
    assert.equal(await host.locator('[data-pv-close-stale-count]').innerText(), '1 stale');
    assert.equal(await ready.getAttribute('data-close'), '');
    assert.equal(await host.locator('[data-pv-close]').count(), 1);
    const closeChip = host.locator('[data-pv-close-chip]');
    assert.match(await closeChip.innerText(), /Close to a bug\s*1/);
    await closeChip.click();
    await page.waitForFunction(() => location.hash === '#/gadgets?close=1');
    assert.deepEqual(await rows.locator('.pv-name').allInnerTexts(), ['Ready redirect primitive']);
    assert.equal(await host.locator('[data-pv-close-chip]').getAttribute('aria-pressed'), 'true');
    await host.locator('[data-pv-close-chip]').click();
    await page.waitForFunction(() => location.hash === '#/gadgets');
    assert.equal(await rows.count(), 12);
    const residual = rows.filter({has: page.locator('.pv-name', {hasText: 'Login timing reveals which accounts exist'})});
    assert.equal(await residual.locator('.pv-class').innerText(), 'oracle');
    assert.equal(await residual.locator('[data-pv-field="tried"]').count(), 0); // no promotion record: nothing extra
    assert.equal(await residual.locator('[data-pv-chain]').first().innerText(), 'Deferred');
    assert.match(await rows.filter({hasText: 'Other chain primitive'}).locator('[data-pv-chain]').first().innerText(), /Chain: d19-filed/);
    assert.match(await rows.filter({hasText: 'No path primitive'}).locator('[data-pv-keys]').textContent(), /No body recorded/);

    // Hostile strings stay inert.
    assert.equal(await page.evaluate(() => window.__pwned), undefined);
    assert.match(text, /<img src=x onerror=/);
    await shot('primitives-light.png');

    // Hidden toggle (kept in the link) shows archived and superseded entries, marked.
    await host.locator('[data-pv-hidden-toggle]').check();
    await page.waitForFunction(() => location.hash === '#/gadgets?hidden=show');
    assert.equal(await rows.count(), 14);
    assert.equal(await host.locator('[data-pv-hidden]').count(), 2);
    await host.locator('[data-pv-hidden-toggle]').uncheck();
    assert.equal(await rows.count(), 12);

    // Filters: program, surface, class, chain status (chips too) and text, with counts and links.
    for (const facet of ['program', 'surface', 'class', 'chain'])  // nothing is preselected
      assert.equal(await host.locator(`select[data-pv-facet="${facet}"]`).inputValue(), '', facet);
    await host.locator('select[data-pv-facet="class"]').selectOption('-');  // "(none)": no residual class recorded
    await page.waitForFunction(() => location.hash === '#/gadgets?class=-');
    assert.equal(await rows.count(), 10);
    await host.locator('select[data-pv-facet="class"]').selectOption('');
    await host.locator('select[data-pv-facet="program"]').selectOption('web_bounty/globex-demo');
    assert.equal(await rows.count(), 2);
    await page.waitForFunction(() => location.hash === '#/gadgets?program=web_bounty%2Fglobex-demo');
    await host.locator('[data-pv-clear]').first().click();
    assert.equal(await rows.count(), 12);
    await host.locator('select[data-pv-facet="surface"]').selectOption('intent');
    assert.deepEqual(await rows.locator('.pv-name').allInnerTexts(), ['APK exported activity primitive']);
    await host.locator('select[data-pv-facet="surface"]').selectOption('');
    await host.locator('select[data-pv-facet="class"]').selectOption('oracle');
    assert.deepEqual(await rows.locator('.pv-name').allInnerTexts(), ['Login timing reveals which accounts exist']);
    await host.locator('select[data-pv-facet="class"]').selectOption('');
    await host.locator('[data-pv-chain-chip="ready"]').click();
    assert.deepEqual(await rows.locator('.pv-name').allInnerTexts(), ['Ready redirect primitive']);
    assert.equal(await host.locator('select[data-pv-facet="chain"]').inputValue(), 'ready');
    await host.locator('[data-pv-chain-chip="ready"]').click();
    assert.equal(await rows.count(), 12);
    await host.locator('#pv-search').fill('svg cdn');
    assert.deepEqual(await rows.locator('.pv-name').allInnerTexts(), ['Globex upload primitive']);
    assert.equal(await page.evaluate(() => document.activeElement?.id), 'pv-search'); // typing keeps focus
    await page.waitForFunction(() => location.hash === '#/gadgets?q=svg+cdn');
    await page.reload();
    await host.locator('[data-pv-state="loaded"]').waitFor({timeout: 20000});
    assert.equal(await rows.count(), 1);
    assert.equal(await host.locator('#pv-search').inputValue(), 'svg cdn');
    await host.locator('#pv-search').fill('');
    assert.equal(await rows.count(), 12);

    // Chain keywords: "get xss" (gives XSS or a piece of it), "xss can" (needs what XSS provides), "xss" (both, grouped).
    await host.locator('#pv-search').fill('get xss');
    assert.deepEqual(await rows.locator('.pv-name').allInnerTexts(), ['Missing body primitive', 'Other chain primitive']);
    await host.locator('#pv-search').fill('xss can');
    assert.deepEqual(await rows.locator('.pv-name').allInnerTexts(), ['Ready redirect primitive']);
    await host.locator('#pv-search').fill('xss');
    assert.deepEqual((await host.locator('[data-pv-group]').allInnerTexts()).map(x => x.replace(/\s+/g, ' ')),
      ['What XSS can do needs XSS, or what it provides · 1', 'How to get XSS gives XSS or a piece of it · 2']);
    assert.deepEqual(await rows.locator('.pv-name').allInnerTexts(), ['Ready redirect primitive', 'Missing body primitive', 'Other chain primitive']);
    assert.match(await host.locator('[data-pv-kw="get xss"]').innerText(), /get xss\s+ways to get XSS\s+2/);
    await host.locator('[data-pv-kw="xss can"]').click();
    await page.waitForFunction(() => location.hash === '#/gadgets?q=xss+can');
    assert.equal(await rows.count(), 1);
    await host.locator('#pv-search').fill('');

    // Picking a program shows its chain map: the chain, what is wanted, and per-word links into chain search.
    assert.equal(await host.locator('[data-pv-map]').count(), 0);
    await host.locator('select[data-pv-facet="program"]').selectOption('web_bounty/acme-demo');
    const map = host.locator('[data-pv-map]');
    assert.match(await map.locator('.pv-map-head').innerText(), /web_bounty\/acme-demo: 4 gadgets with needs and gives/);
    // Two links: html injection (Other chain -> Missing body), then XSS (Missing body -> Ready redirect, which gives ATO, so first).
    assert.deepEqual((await map.locator('[data-pv-chains] .pv-linkrow').allInnerTexts()).map(x => x.replace(/\s+/g, ' ')), [
      'HTML injection on app + CSP bypass on app → XSS on app Missing body primitive ↓ XSS on app.acme.example.test XSS on app +1 more → ATO Ready redirect primitive',
      'Own account → HTML injection on app Other chain primitive ↓ HTML injection on app.acme.example.test HTML injection on app + CSP bypass on app → XSS on app Missing body primitive']);
    assert.match(await map.locator('[data-pv-wanted]').innerText(), /^CSP bypass on app\.acme\.example\.test would unlock 1: Missing body primitive \(XSS on app\)$/);
    await map.locator('[data-pv-wanted] [data-pv-kw]').click();
    await page.waitForFunction(() => location.hash === '#/gadgets?program=web_bounty%2Facme-demo&q=csp-bypass+can');
    assert.deepEqual(await rows.locator('.pv-name').allInnerTexts(), ['Missing body primitive']);
    await host.locator('[data-pv-clear]').first().click();
    assert.equal(await rows.count(), 12);

    // A row opens the existing MapStore detail (GET /api/map-observation), shown as inert text.
    await ready.locator('[data-pv-open]').click();
    const detail = ready.locator('[data-pv-detail]');
    await detail.locator('pre.observation-body').waitFor({timeout: 10000});
    assert.equal(await ready.locator('[data-pv-open]').getAttribute('aria-expanded'), 'true');
    assert.match(await detail.locator('pre.observation-body').innerText(), /Capability:\n- grants: navigation of the victim/);
    await rows.filter({hasText: 'hostile title'}).locator('[data-pv-open]').click();
    const hostile = rows.filter({hasText: 'hostile title'}).locator('pre.observation-body');
    await hostile.waitFor({timeout: 10000});
    assert.match(await hostile.innerText(), /<script>window.__pwned=2<\/script>/);
    assert.equal(await page.evaluate(() => window.__pwned), undefined);
    await ready.locator('[data-pv-open]').click();
    assert.equal(await detail.isHidden(), true);

    // The source FID opens the ledger finding.
    await ready.locator('a[data-pv-source]').click();
    await page.locator('tr[data-finding-id="A01"].highlight').waitFor({timeout: 10000});
    assert.match(await page.evaluate(() => location.hash), /^#\/programs\/web_bounty%2Facme-demo\/web\/findings/);

    // Phone: no horizontal overflow.
    await page.setViewportSize({width: 390, height: 844});
    await page.goto(origin + '/#/primitives');   // the earlier route still opens the Gadgets view
    await host.locator('[data-pv-state="loaded"]').waitFor({timeout: 20000});
    await page.waitForFunction(() => location.hash === '#/gadgets');
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1), 'phone layout overflows');
    await shot('primitives-phone.png');

    assertPreferencesOnly(writes, origin, []);   // read-only: preference saves at most
    assert.deepEqual(errors, []);
    assert.deepEqual(outside, []);
  } finally {
    await browser.close();
    child.kill();
  }
});

test('findings ledger lists confirmed findings by default; primitives, unproven and archived behind toggles', async () => {
  const {child, browser, origin} = await start();
  try {
    const {page, errors, outside, writes} = await newPage(browser, origin);
    await page.goto(origin + '/#/programs/web_bounty%2Facme-demo/web/findings');
    const table = page.locator('.ledger-table');
    await table.waitFor({timeout: 20000});
    const ids = () => page.locator('.ledger-table tbody tr').evaluateAll(trs => trs.map(tr => tr.dataset.findingId));
    // A06 is confirmed by status despite a DORMANT_ACTIVE tier; A07 has a CONFIRMED tier.
    assert.deepEqual(await ids(), ['A01', 'A06', 'A07']);
    const toggle = page.locator('label.archive-toggle:has([data-show-unconfirmed])');
    assert.match(await toggle.innerText(), /Show gadgets, unproven and unconfirmed\s*Gadget 1\s*Unproven 1\s*Unconfirmed 1/);
    assert.equal(await page.locator('[data-archived-count]').innerText(), 'Archived 1');
    assert.equal(await page.locator('.filters .result-count').innerText(), '3 of 3');
    assert.doesNotMatch(await page.locator('#app').innerText(), /dormant/i);

    await page.locator('[data-show-unconfirmed]').check();
    assert.deepEqual(await ids(), ['A01', 'A02', 'A03', 'A05', 'A06', 'A07']);
    // Display labels replace "dormant" in the status column (stored values are unchanged).
    const status = id => page.locator(`tr[data-finding-id="${id}"] select[data-metadata="status"]`);
    assert.equal(await status('A02').locator('option:checked').innerText(), 'Gadget');
    assert.equal(await status('A02').inputValue(), 'dormant');
    assert.equal(await status('A03').locator('option:checked').innerText(), 'Unproven');
    assert.equal(await status('A05').locator('option:checked').innerText(), 'raw');
    assert.doesNotMatch(await page.locator('.ledger-table').innerText(), /dormant/i);
    // The Status filter offers the same labels.
    await page.locator('.filter-trigger[data-filter="status"]').click();
    const values = await page.locator('.filter-popover .option span:nth-of-type(1)').allInnerTexts();
    assert.ok(values.includes('Gadget') && values.includes('Unproven') && !values.some(v => /dormant/i.test(v)), values.join(','));
    await page.locator('.filter-popover .option', {hasText: 'Unproven'}).locator('input').check();
    await page.locator('.filter-popover [data-filter-done]').click();
    assert.deepEqual(await ids(), ['A03']);
    await page.locator('[data-clear-filters]').first().click();

    // The choice persists like "Show archived"; archived stays behind its own toggle.
    await page.reload();
    await table.waitFor({timeout: 20000});
    assert.deepEqual(await ids(), ['A01', 'A02', 'A03', 'A05', 'A06', 'A07']);
    await page.getByLabel('Show archived').check();
    assert.ok((await ids()).includes('A04'));
    await page.getByLabel('Show archived').uncheck();
    await page.locator('[data-show-unconfirmed]').uncheck();
    assert.deepEqual(await ids(), ['A01', 'A06', 'A07']);

    // A finding opened by link (search, dashboard, report) is shown even when hidden by default.
    await page.goto(origin + '/#/programs/web_bounty%2Facme-demo/web/findings/A02');
    await page.locator('tr[data-finding-id="A02"].highlight').waitFor({timeout: 10000});
    // An archived finding opened by link (a primitive's source FID) is shown too, without "Show archived".
    await page.goto(origin + '/#/programs/web_bounty%2Facme-demo/web/findings/A04');
    await page.locator('tr[data-finding-id="A04"].highlight').waitFor({timeout: 10000});
    assert.equal(await page.getByLabel('Show archived').isChecked(), false);

    assertPreferencesOnly(writes, origin, []);   // display only: no ledger writes
    assert.deepEqual(errors, []);
    assert.deepEqual(outside, []);
  } finally {
    await browser.close();
    child.kill();
  }
});
