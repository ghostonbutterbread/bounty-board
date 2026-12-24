// Duplicate risk (feat/duplicate-risk) in real Chromium against
// tests/recent_actions_fixture.py: the badge beside every severity, its picker
// with Undo, the reason, filters, the Focus order, and a writer that does not
// know the field. Synthetic only.
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const os=require('node:os');
const {spawn}=require('node:child_process');
const {chromium}=require('playwright');

const repo=path.resolve(__dirname,'../..');
const REPORT='F001-stored-xss/orchard.example-xss-F001.md', SUBMITTED='F002-invoice-idor/billing.orchard.example-idor-F002.md';
const HTML='<img src=x onerror="window.__xss=1"> "quoted" & common';
// F002 (submitted, valid) and F005 (dropped) have no value; L012 has one the Board does not know.
const FINDINGS={F001:{duplicate_risk:'LOW',duplicate_risk_reason:'New queue'},F003:{duplicate_risk:'HIGH',duplicate_risk_reason:HTML},F004:{duplicate_risk:'UNKNOWN'},
  F006:{duplicate_risk:''},L010:{duplicate_risk:'HIGH'},L012:{duplicate_risk:'certain'}};

async function withBoard(mode,run,{viewport={width:1360,height:900}}={}){
  const base=fs.mkdtempSync(path.join(os.tmpdir(),'duplicate-risk-'));
  const child=spawn('python3',['-u','tests/recent_actions_fixture.py',base,mode],{cwd:repo,env:{...process.env,PYTHONPATH:`${repo}:${repo}/tests`,FIXTURE_FINDINGS:JSON.stringify(FINDINGS)},stdio:['ignore','pipe','inherit']});
  let browser;
  try {
    const port=await new Promise((resolve,reject)=>{child.once('error',reject);child.once('exit',code=>reject(Error(`fixture exited ${code}`)));child.stdout.once('data',d=>resolve(Number(String(d).trim())));});
    browser=await chromium.launch({headless:true,executablePath:process.env.CHROME_BIN,args:['--no-sandbox','--disable-dev-shm-usage','--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1']});
    const context=await browser.newContext({viewport});
    await context.route('**/*',route=>new URL(route.request().url()).hostname==='127.0.0.1' ? route.continue() : route.abort());
    const page=await context.newPage();page.setDefaultTimeout(15000);
    const errors=[];page.on('pageerror',e=>errors.push(String(e)));
    const url=`http://127.0.0.1:${port}/`;
    const finding=(fid,program='orchard')=>JSON.parse(fs.readFileSync(path.join(base,'data/web_bounty',program,'web/ledgers/ledger.json'),'utf8')).findings.find(f=>f.fid===fid);
    const risk=fid=>{const f=finding(fid);return [f.duplicate_risk,f.duplicate_risk_reason];};
    const calls=()=>fs.existsSync(path.join(base,'writer.log')) ? fs.readFileSync(path.join(base,'writer.log'),'utf8').split('\n').filter(Boolean).length : 0;
    await run({page,url,finding,risk,calls});
    assert.equal(await page.evaluate(()=>window.__xss),undefined,'the reason never runs as HTML');
    assert.deepEqual(errors,[]);
  } finally {
    if(browser)await browser.close();
    child.kill('SIGTERM');await new Promise(r=>child.exitCode!==null||child.signalCode!==null?r():child.once('exit',r));
    fs.rmSync(base,{recursive:true,force:true});
  }
}
const until=async(fn,label='condition',ms=15000)=>{const end=Date.now()+ms;let last;while(Date.now()<end){try{if(await fn())return;}catch(e){last=e;}await new Promise(r=>setTimeout(r,50));}throw new Error(`timed out waiting for ${label}${last?`: ${last.message}`:''}`);};
const text=async locator=>(await locator.innerText()).replace(/\s+/g,' ').trim();
const table=async(page,url)=>{await page.goto(`${url}#/programs/web_bounty%2Forchard/web/findings`);await page.locator('tr[data-finding-id]').first().waitFor();};
const row=(page,fid)=>page.locator(`tr[data-finding-id="${fid}"]`);
const ids=page=>page.locator('tr[data-finding-id]').evaluateAll(rows=>rows.map(r=>r.dataset.findingId));
const report=async(page,url,rel)=>{await page.goto(`${url}#/programs/web_bounty%2Forchard/web/reports/${encodeURIComponent(rel)}`);await page.locator('[data-finding-bar]').waitFor();};
const picker=page=>page.getByRole('menu',{name:'Change duplicate risk'});
const pick=(page,name)=>picker(page).getByRole('menuitemradio',{name,exact:true}).click();
const undo=(page,message)=>page.locator('.toast').filter({hasText:message}).getByRole('button',{name:'Undo'}).click();

test('the badge sits beside the severity everywhere, says what it is, and stays quiet when there is nothing to say',{timeout:150000},()=>withBoard('writer-live',async({page,url})=>{
  // Dashboard: drill-down rows and the recently updated reports.
  await page.goto(url);
  await page.locator('#dashboard-recent-host li').first().waitFor();
  const dash=await page.locator('#dashboard-recent-host li').evaluateAll(rows=>Object.fromEntries(rows.map(r=>[r.querySelector('[data-fid]')?.dataset.fid ?? r.dataset.path,r.querySelector('.dup-risk')?.textContent ?? null])));
  assert.deepEqual([dash.F001,dash.F002,dash.F003,dash.F004,dash.F006],['Dup low',null,'Dup high','Dup unknown','Dup not set']);
  await page.getByRole('button',{name:'By class',exact:true}).click();
  await page.locator('[data-breakdown="class:ssti"]').click();
  const unknown=page.locator('li[data-finding-id="L012"] .dup-risk');
  assert.equal(await text(unknown),'Dup unknown','a value the Board does not know is never shown as a level');
  assert.match(await unknown.getAttribute('title'),/the recorded value certain is not one the Board knows/);
  await page.locator('[data-breakdown="class:ssrf"]').click();
  await page.locator('li[data-finding-id="F005"]').waitFor();
  assert.equal(await page.locator('li[data-finding-id="F005"] .dup-risk').count(),0,'dropped with no value: nothing');
  // Findings table: its own column with the reason as text, escaped.
  await table(page,url);
  assert.equal(await text(row(page,'F001').locator('td.dup')),'Dup risk: Low New queue');
  assert.equal(await row(page,'F003').locator('.dup-reason').textContent(),HTML);
  assert.equal(await row(page,'F003').locator('.dup-risk').getAttribute('title'),`Duplicate risk: High. ${HTML}`);
  assert.equal(await text(row(page,'F006').locator('td.dup')),'Dup risk: not set');
  assert.equal(await text(row(page,'F002').locator('td.dup')),'','submitted with no value: nothing');
  assert.equal(await page.locator('td.dup img').count(),0);
  // LOW is the good one. Only the icon wears the colour; the word stays in text colour, so severity is the one loud pill.
  const look=await page.evaluate(()=>{const css=q=>getComputedStyle(document.querySelector(q)),token=n=>{const s=document.createElement('i');s.style.color=`var(${n})`;document.body.append(s);const c=getComputedStyle(s).color;s.remove();return c;};
    return {low:css('.dup-risk[data-dup=low] .fa-clone').color===token('--success'),high:css('.dup-risk[data-dup=high] .fa-clone').color===token('--danger'),quiet:css('.dup-risk[data-dup=high]').color!==token('--danger'),radius:css('.dup-risk[data-dup=low]').borderRadius!==css('.sev').borderRadius,icon:!!document.querySelector('.dup-risk[data-dup=low] .fa-clone')};});
  assert.deepEqual(look,{low:true,high:true,quiet:true,radius:true,icon:true});
  // Report page: finding bar with the reason as text, status dock, lane list.
  await report(page,url,REPORT);
  assert.equal(await text(page.locator('[data-fbar="dup"]')),'Dup risk: Low');
  assert.equal(await text(page.locator('.fbar-dup-reason')),'Dup risk reason: New queue');
  assert.equal(await text(page.locator('#report-status-dock .dup-risk')),'Dup risk: Low');
  assert.equal(await text(page.locator('[data-report-row]').filter({hasText:'orchard.example-xss-F001.md'}).first().locator('.dup-risk')),'Dup low');
  await report(page,url,SUBMITTED);
  assert.equal(await page.locator('[data-fbar="dup"], .fbar-dup-reason, #report-status-dock .dup-risk').count(),0);
  // Search results.
  await page.keyboard.press('Control+k');
  await page.locator('#global-search-input').fill('Open redirect on logout');
  await page.locator('.search-item .dup-risk').first().waitFor();
  assert.equal(await text(page.locator('.search-item').filter({hasText:'F003'}).first().locator('.dup-risk')),'Dup high');
}));

test('picking a level clears the old reason in the same write, and Undo restores both',{timeout:150000},()=>withBoard('writer-live',async({page,url,risk,calls,finding})=>{
  await report(page,url,REPORT);
  await page.locator('[data-fbar="dup"]').click();
  assert.deepEqual(await picker(page).getByRole('menuitemradio').evaluateAll(items=>items.map(i=>[i.textContent.trim(),i.getAttribute('aria-checked')])),
    [['High','false'],['Medium','false'],['Low','true'],['Unknown','false'],['Not set','false']]);
  await page.locator('.pill-popover').getByText('Undo restores both').waitFor();
  await pick(page,'High');
  await until(()=>risk('F001')[0]==='HIGH','HIGH saved');
  assert.deepEqual([risk('F001'),calls()],[['HIGH',''],1]);
  await until(async()=>await text(page.locator('[data-fbar="dup"]'))==='Dup risk: High','bar shows High');
  assert.equal(await page.locator('.fbar-dup-reason').count(),0);
  await undo(page,'Duplicate risk set to High');
  await until(()=>risk('F001')[0]==='LOW','undone');
  assert.deepEqual([risk('F001'),calls()],[['LOW','New queue'],2]);
  await page.locator('.fbar-dup-reason').getByText('New queue').waitFor();
  // The reason has its own dialog; it is stored as one line.
  await page.locator('[data-fbar="more"]').click();
  await page.getByRole('menuitem',{name:'Duplicate risk reason…'}).click();
  await page.locator('#finding-risk-reason').fill('  Shipped last month,\n nobody looked yet ');
  await page.getByRole('button',{name:'Save reason'}).click();
  await until(()=>risk('F001')[1]==='Shipped last month, nobody looked yet','reason saved');
  await page.locator('.fbar-dup-reason').getByText('nobody looked yet').waitFor();
  // Findings table: from never recorded, Undo goes back to "not set" ('' in the ledger), not to Unknown.
  await table(page,url);
  assert.equal(finding('F006').duplicate_risk,'');
  await row(page,'F006').locator('[data-dup-pick]').click();
  await pick(page,'Unknown');
  await until(()=>risk('F006')[0]==='UNKNOWN','UNKNOWN saved');
  await until(async()=>await text(row(page,'F006').locator('.dup-risk'))==='Dup risk: Unknown','row shows Unknown');
  await undo(page,'Duplicate risk set to Unknown');
  await until(()=>risk('F006')[0]==='','back to not set');
  await until(async()=>await text(row(page,'F006').locator('.dup-risk'))==='Dup risk: not set','row shows not set');
  // A submitted finding with no value has no badge; its menu still offers the picker. Clearing works too.
  await row(page,'F002').locator('.finding-title').click({button:'right'});
  await page.getByRole('menuitem',{name:'Duplicate risk…'}).click();
  await pick(page,'Medium');
  await until(()=>risk('F002')[0]==='MEDIUM','F002 MEDIUM');
  await until(async()=>await text(row(page,'F002').locator('.dup-risk'))==='Dup risk: Medium','F002 shows Medium');
  await row(page,'F002').locator('[data-dup-pick]').click();
  await pick(page,'Not set');
  await until(()=>risk('F002')[0]==='','F002 cleared');
  await until(async()=>await row(page,'F002').locator('.dup-risk').count()===0,'no badge again');
}));

test('bulk change and Undo keep each finding\'s own previous value and reason',{timeout:120000},()=>withBoard('writer',async({page,url,risk})=>{
  await table(page,url);
  for(const fid of ['F001','F003','F004'])await page.getByRole('checkbox',{name:`Select finding ${fid}`}).check();
  await page.locator('[data-bulk="duplicate-risk"]').click();
  await page.getByRole('menu',{name:'Duplicate risk for 3 findings'}).getByRole('menuitemradio',{name:'Medium'}).click();
  await until(()=>['F001','F003','F004'].every(f=>risk(f)[0]==='MEDIUM' && risk(f)[1]===''),'three saved');
  await undo(page,'Duplicate risk set to Medium for 3 of 3');
  await until(()=>risk('F001')[0]==='LOW' && risk('F003')[0]==='HIGH' && risk('F004')[0]==='UNKNOWN','three restored');
  assert.deepEqual([risk('F001')[1],risk('F003')[1],risk('F004')[1]],['New queue',HTML,'']);
}));

test('filters and the Focus order in the Findings table and in Recent',{timeout:150000},()=>withBoard('writer',async({page,url})=>{
  await table(page,url);
  assert.deepEqual(await ids(page),['F001','F002','F003','F004','F005','F006'],'the default order is unchanged');
  const sort=async name=>{await page.locator('[data-sort-menu]').click();await page.getByRole('menuitemradio',{name,exact:true}).click();};
  await sort('Focus: work on first');
  // Open: high, medium, low, info. Then the valid critical and the dropped medium.
  assert.deepEqual(await ids(page),['F001','F006','F003','F004','F002','F005']);
  await sort('Duplicate risk, lowest first');
  assert.deepEqual((await ids(page)).at(0),'F001');assert.equal((await ids(page)).at(-1),'F003');
  await page.locator('[data-filter="duplicate_risk"]').click();
  await page.locator('label.option').filter({hasText:'Not set'}).locator('input').check();
  await until(async()=>JSON.stringify((await ids(page)).sort())==='["F002","F005","F006"]','table filtered');
  // Recent: the server's order and filter, kept in the URL.
  await page.goto(`${url}#/recent?within=all&order=focus`);
  await page.locator('[data-recent-row]').first().waitFor();
  const recent=()=>page.locator('[data-recent-row]').evaluateAll(rows=>rows.map(r=>r.querySelector('[data-fid]')?.dataset.fid ?? null));
  assert.deepEqual(await recent(),['F001','L010','F006','F003','F004','F002','L011',null,null]);
  await page.locator('[data-facet-open="dup"]').click();
  const options=page.locator('.facet-popover label.option');
  assert.deepEqual(await options.evaluateAll(ls=>ls.map(l=>[l.querySelector('.facet-option-label').textContent.trim(),l.querySelector('.count').textContent])),
    [['High','2'],['Medium','0'],['Low','1'],['Unknown','1'],['Not set','3'],['No linked finding','2']]);
  await options.filter({hasText:'High'}).locator('input').check();
  await until(async()=>JSON.stringify(await recent())==='["L010","F003"]','Recent filtered');
  assert.match(page.url(),/dup=high/);
  await page.reload();
  await until(async()=>JSON.stringify(await recent())==='["L010","F003"]','the link restores the filter');
}));

test('a writer without support: the value still shows, nothing offers to change it',{timeout:120000},()=>withBoard('norisk-live',async({page,url,calls,risk})=>{
  await table(page,url);
  assert.equal(await text(row(page,'F001').locator('.dup-risk')),'Dup risk: Low');
  assert.equal(await page.locator('[data-dup-pick]').count(),0);
  assert.ok(await row(page,'F001').locator('[data-metadata="severity"]').isEnabled(),'severity stays editable');
  await row(page,'F001').locator('.finding-title').click({button:'right'});
  assert.equal(await page.getByRole('menuitem',{name:'Duplicate risk…'}).isDisabled(),true);
  assert.equal(await page.getByRole('menuitem',{name:'Duplicate risk reason…'}).isDisabled(),true);
  await page.keyboard.press('Escape');
  await page.getByRole('checkbox',{name:'Select finding F001'}).check();
  assert.equal(await page.locator('[data-bulk="duplicate-risk"]').isDisabled(),true);
  await report(page,url,REPORT);
  assert.equal(await page.locator('[data-fbar="dup"]').count(),0);
  assert.equal(await text(page.locator('[data-finding-bar] .dup-risk')),'Dup risk: Low');
  assert.equal(await page.locator('[data-recent-pick="dup"]').count(),0);
  assert.deepEqual([calls(),risk('F001')],[0,['LOW','New queue']]);
}));

test('phone width: rows keep their badges inside the row without overlaps',{timeout:120000},()=>withBoard('writer',async({page,url})=>{
  await page.goto(url);
  await page.locator('#dashboard-recent-host li').first().waitFor();
  await page.getByRole('button',{name:'By class',exact:true}).click();
  await page.locator('[data-breakdown="class:xss"]').click();
  await page.locator('.drill li.frow').first().waitFor();
  const clashes=await page.evaluate(()=>{const out=[];
    for(const li of document.querySelectorAll('#dashboard-recent-host li, .drill li.frow')){
      const parts=[...li.querySelectorAll('.sev,.dup-risk,.frow-subm .badge,.recent-when,[data-na-toggle],.row-links,.frow-title,.recent-link')].map(n=>[n.className,n.getBoundingClientRect()]).filter(([,r])=>r.width), edge=li.getBoundingClientRect().right+1;
      parts.forEach(([a,x],i)=>{if(x.right>edge)out.push([a,'outside']);for(const [b,y] of parts.slice(i+1))if(x.left<y.right-1 && y.left<x.right-1 && x.top<y.bottom-1 && y.top<x.bottom-1)out.push([a,b]);});
    }
    return out;});
  assert.deepEqual(clashes,[]);
  await page.goto(`${url}#/programs/web_bounty%2Forchard/web/reports`);
  const title=page.locator('[data-report-row] .report-link-title').first();await title.waitFor();
  assert.ok((await title.boundingBox()).width>120,'the report name keeps its room');
  assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),true);
},{viewport:{width:360,height:800}}));
