// The dashboard's "what needs you" numbers, severity x dup risk grid, hunting strip and
// folds, the Linked panel, and the report-first page, in real Chromium against
// tests/recent_actions_fixture.py. Synthetic only.
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const os=require('node:os');
const {spawn}=require('node:child_process');
const {chromium}=require('playwright');

const repo=path.resolve(__dirname,'../..');
const REPORT='F001-stored-xss/orchard.example-xss-F001.md';
const RISKS={F001:'LOW',L010:'HIGH',F006:'LOW',F003:'MEDIUM'};

async function withBoard(run,{mode='readonly',viewport={width:1360,height:900},before}={}){
  const base=fs.mkdtempSync(path.join(os.tmpdir(),'dash-overview-'));
  const child=spawn('python3',['-u','tests/recent_actions_fixture.py',base,mode],{cwd:repo,env:{...process.env,PYTHONPATH:`${repo}:${repo}/tests`},stdio:['ignore','pipe','inherit']});
  let browser;
  try {
    const port=await new Promise((resolve,reject)=>{child.once('error',reject);child.once('exit',code=>reject(Error(`fixture exited ${code}`)));child.stdout.once('data',d=>resolve(Number(String(d).trim())));});
    for(const name of ['orchard','lantern']){
      const file=path.join(base,'data/web_bounty',name,'web/ledgers/ledger.json'), data=JSON.parse(fs.readFileSync(file,'utf8'));
      for(const f of data.findings)if(RISKS[f.fid])f.duplicate_risk=RISKS[f.fid];
      fs.writeFileSync(file,JSON.stringify(data));
    }
    browser=await chromium.launch({headless:true,executablePath:process.env.CHROME_BIN,args:['--no-sandbox','--disable-dev-shm-usage','--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1']});
    const context=await browser.newContext({viewport});
    await context.route('**/*',route=>new URL(route.request().url()).hostname==='127.0.0.1' ? route.continue() : route.abort());
    const page=await context.newPage();page.setDefaultTimeout(10000);
    const errors=[];page.on('pageerror',e=>errors.push(String(e)));
    if(before)await before(page);
    const url=`http://127.0.0.1:${port}/`;
    await page.goto(url);
    await page.locator('[data-breakdown^="sev:"]').first().waitFor();
    await page.waitForFunction(()=>![...document.querySelectorAll('.need-note')].some(n=>/so far|Not loaded/.test(n.textContent)));
    await run({page,url});
    assert.deepEqual(errors,[]);
  } finally {
    if(browser)await browser.close();
    child.kill('SIGTERM');await new Promise(r=>child.exitCode!==null||child.signalCode!==null?r():child.once('exit',r));
    fs.rmSync(base,{recursive:true,force:true});
  }
}
const listed=page=>page.locator('[data-pick-panel] li[data-finding-id]').evaluateAll(rows=>rows.map(r=>r.dataset.findingId));

test('every number opens exactly the findings it counted; Back and Close return',{timeout:120000},()=>withBoard(async({page,url})=>{
  const numbers=await page.locator('[data-need]').evaluateAll(as=>as.map(a=>[a.dataset.need,Number(a.querySelector('strong').textContent)]));
  assert.equal(numbers.length,4);
  assert.deepEqual(numbers.slice(0,3).map(([,n])=>n),[2,1,0],'open critical and high; of those low dup risk; of those not set');
  for(const [need,count] of numbers){
    await page.locator(`[data-need="${need}"]`).click();
    await page.locator('[data-pick-panel]').waitFor();
    assert.equal((await listed(page)).length,count,need);
    assert.equal(await page.locator(`[data-need="${need}"]`).getAttribute('aria-current'),'true');
    await page.getByRole('link',{name:'Close this list'}).click();
    await page.locator('[data-pick-panel]').waitFor({state:'detached'});
  }
  // The grid: every cell, row total and column total.
  const cells=await page.locator('[data-grid-cell]').evaluateAll(as=>as.map(a=>[a.dataset.gridCell,Number(a.textContent)]));
  assert.ok(cells.length>=8,`cells ${cells.length}`);
  for(const [key,count] of cells){
    await page.locator(`[data-grid-cell="${key}"]`).click();
    await page.locator('[data-pick-panel]').waitFor();
    assert.equal((await listed(page)).length,count,key);
  }
  const body=cells.filter(([k])=>!k.startsWith('|') && !k.endsWith('|')).reduce((n,[,c])=>n+c,0);
  assert.equal(body,Number(await page.locator('.sev-dup-grid tfoot td').last().innerText()),'cells add up to the total');
  // Highest severity first, then lowest dup risk; the list is a link that survives a reload.
  await page.goto(`${url}#/dashboard?sev=critical,high,medium`);
  await page.locator('[data-pick-panel]').waitFor();
  const order=await listed(page);
  assert.deepEqual(order.slice(0,2),['F001','L010']);
  await page.reload();await page.locator('[data-pick-panel]').waitFor();
  // While lanes load the list says it can still grow.
  await page.waitForFunction(()=>{const p=document.querySelector('[data-pick-panel]');return p && !p.textContent.includes('may be more');});
  assert.deepEqual(await listed(page),order);
  // An unknown value in the link is ignored, not an error.
  await page.goto(`${url}#/dashboard?sev=nope&zzz=1`);
  await page.locator('#dashboard-recent-host').waitFor();
  assert.equal(await page.locator('[data-pick-panel]').count(),0);
}));

test('hunting strip: programs in work order; a source that fails is named, never "nobody"',{timeout:120000},async()=>{
  const now=Date.now(), iso=m=>new Date(now-m*60000).toISOString();
  await withBoard(async({page})=>{
    const chips=page.locator('[data-hunting]');
    await chips.first().waitFor();
    assert.deepEqual(await chips.evaluateAll(as=>as.map(a=>a.dataset.hunting)),['web_bounty/lantern','web_bounty/orchard']);
    // The same activity orders the Programs table.
    await page.waitForFunction(()=>document.querySelector('[data-program-row]')?.textContent.includes('lantern'));
    await chips.first().click();
    await page.locator('#program-select').waitFor();
    assert.equal(await page.locator('#program-select').inputValue(),'web_bounty/lantern');
  },{before:page=>page.route('**/api/hunt/activity',r=>r.fulfill({json:{programs:[{program:'web_bounty/orchard',last:iso(20),sessions:1},{program:'web_bounty/lantern',last:iso(2),sessions:1}]}}))});
  await withBoard(async({page})=>{
    const strip=page.getByRole('region',{name:'Being hunted now'});
    await strip.locator('[aria-label*="Agent history did not load"]').or(strip.getByText('Agent history did not load')).first().waitFor();
  },{before:page=>page.route('**/api/hunt/activity',r=>r.fulfill({status:500,json:{error:'x'}}))});
});

test('Linked panel: report, evidence and class peers of one finding; Escape returns focus',{timeout:90000},()=>withBoard(async({page,url})=>{
  await page.goto(`${url}#/programs/web_bounty%2Forchard/web/findings`);
  const button=page.locator('tr[data-finding-id="F001"] [data-linked-open]');
  await button.click();
  const panel=page.getByRole('dialog').filter({hasText:'Linked to F001'});
  await panel.waitFor();
  assert.equal(await panel.locator(`a[href$="${encodeURIComponent(REPORT)}"]`).count(),1);
  assert.match(await panel.locator('[data-linked-group="class-here"]').innerText(),/Reflected XSS in search suggestions/);
  // L013 has the same class but was submitted: only open findings are listed.
  assert.match(await panel.locator('[data-linked-group="class-elsewhere"]').innerText(),/No other open finding in this class/);
  assert.equal(await panel.getByText('not loaded yet').count(),0);
  await page.keyboard.press('Escape');
  await panel.waitFor({state:'detached'});
  assert.equal(await button.evaluate(n=>n===document.activeElement),true);
  // From the submitted finding itself, the open ones elsewhere are listed.
  await page.goto(`${url}#/programs/web_bounty%2Flantern/web/findings`);
  await page.locator('tr[data-finding-id="L013"] [data-linked-open]').click();
  const sent=page.getByRole('dialog').filter({hasText:'Linked to L013'});
  const elsewhere=sent.locator('[data-linked-group="class-elsewhere"]');
  await elsewhere.waitFor();
  assert.deepEqual((await elsewhere.locator('.id').allInnerTexts()).sort(),['F001','F006']);
}));

test('a report opens on its text: list beside it when wide, below it when narrow',{timeout:120000},()=>withBoard(async({page,url})=>{
  await page.goto(`${url}#/programs/web_bounty%2Forchard/web/reports/${encodeURIComponent(REPORT)}`);
  await page.locator('#live-report-host .CodeMirror').waitFor();
  const box=s=>page.locator(s).first().evaluate(n=>{const r=n.getBoundingClientRect();return {x:r.x,y:r.y+scrollY,right:r.right};});
  const editor=await box('#live-report-host .CodeMirror'), rail=await box('.report-rail');
  assert.ok(editor.y<760,`editor starts at ${editor.y}`);
  assert.ok(rail.right<=editor.x+1,'the list is beside the report');
  assert.ok(await page.locator('#report-linked-host').innerText(),'linked items sit in the same column');
  await page.setViewportSize({width:800,height:900});
  await page.waitForFunction(()=>document.querySelector('.report-rail').getBoundingClientRect().top>document.querySelector('#live-report-host').getBoundingClientRect().top);
  assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),'no sideways scroll');
},{mode:'writer-live'}));

test('without the overview, linked or filter parts the Board still opens and says what is missing',{timeout:120000},async()=>{
  await withBoard(async({page})=>{
    assert.equal(await page.locator('[data-need]').count(),4);
    assert.ok(await page.locator('[data-breakdown]').count());
  },{before:page=>page.route(/modules\/(overview|linked)\.js/,r=>r.fulfill({status:404,body:''}))});
  await withBoard(async({page})=>{
    await page.getByText('Dup risk is unavailable: a part of the Board did not load. Reload the page.').waitFor();
  },{before:page=>page.route(/modules\/filter-bar\.js/,r=>r.fulfill({status:404,body:''}))});
});
