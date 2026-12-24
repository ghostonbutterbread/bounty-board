// Column sorting (static/modules/sort-stack.js) in real Chromium against
// tests/recent_actions_fixture.py: clicking headers combines columns in Recent, the
// Findings table, the dashboard's Programs table and a lane's report list; links,
// reload and the narrow layout keep it. Synthetic only.
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const os=require('node:os');
const {spawn}=require('node:child_process');
const {chromium}=require('playwright');

const repo=path.resolve(__dirname,'../..');

const until=async(fn,label='condition',ms=10000)=>{const end=Date.now()+ms;let last;while(Date.now()<end){try{if(await fn())return;}catch(e){last=e;}await new Promise(r=>setTimeout(r,50));}throw new Error(`timed out waiting for ${label}${last?`: ${last.message}`:''}`);};
async function withBoard(mode,run,{viewport={width:1360,height:900},theme}={}){
  const base=fs.mkdtempSync(path.join(os.tmpdir(),'column-sort-'));
  const child=spawn('python3',['-u','tests/recent_actions_fixture.py',base,mode],{cwd:repo,env:{...process.env,PYTHONPATH:`${repo}:${repo}/tests`},stdio:['ignore','pipe','inherit']});
  let browser;
  try {
    const port=await new Promise((resolve,reject)=>{child.once('error',reject);child.once('exit',code=>reject(Error(`fixture exited ${code}`)));child.stdout.once('data',d=>resolve(Number(String(d).trim())));});
    // Duplicate risks before the page loads: high and low severities each get a spread.
    for(const [name,fid,risk] of [['orchard','F001','HIGH'],['lantern','L010','LOW'],['orchard','F006','LOW'],['orchard','F003','MEDIUM']]){
      const file=path.join(base,'data/web_bounty',name,'web/ledgers/ledger.json'), data=JSON.parse(fs.readFileSync(file,'utf8'));
      data.findings.find(f=>f.fid===fid).duplicate_risk=risk;fs.writeFileSync(file,JSON.stringify(data));
    }
    await until(async()=>{const d=await (await fetch(`http://127.0.0.1:${port}/api/recent-reports?limit=50`)).json();return d.index_state==='ready' && d.items.filter(i=>i.finding?.duplicate_risk).length===4;},'risks indexed',20000);
    browser=await chromium.launch({headless:true,executablePath:process.env.CHROME_BIN,args:['--no-sandbox','--disable-dev-shm-usage','--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1']});
    const context=await browser.newContext({viewport});
    await context.grantPermissions(['clipboard-read','clipboard-write'],{origin:`http://127.0.0.1:${port}`});
    await context.route('**/*',route=>new URL(route.request().url()).hostname==='127.0.0.1' ? route.continue() : route.abort());
    if(theme)await context.addInitScript(t=>{try{localStorage.setItem('bounty-board-theme',t);}catch{}},theme);
    const page=await context.newPage();page.setDefaultTimeout(10000);
    const errors=[];page.on('pageerror',e=>errors.push(String(e)));
    await page.goto(`http://127.0.0.1:${port}`);
    await page.locator('.breakdown-row').first().waitFor();
    const lanePath=name=>path.join(base,'data/web_bounty',name,'web');
    const finding=(name,fid)=>JSON.parse(fs.readFileSync(path.join(lanePath(name),'ledgers/ledger.json'),'utf8')).findings.find(f=>f.fid===fid);
    const touch=(name,fid,patch)=>{const file=path.join(lanePath(name),'ledgers/ledger.json');const data=JSON.parse(fs.readFileSync(file,'utf8'));Object.assign(data.findings.find(f=>f.fid===fid),patch);fs.writeFileSync(file,JSON.stringify(data));};
    await run({page,context,finding,touch,base,lanePath,url:`http://127.0.0.1:${port}/`});
    assert.deepEqual(errors,[]);
  } finally {
    if(browser)await browser.close();
    child.kill('SIGTERM');await new Promise(r=>child.exitCode!==null||child.signalCode!==null?r():child.once('exit',r));
    fs.rmSync(base,{recursive:true,force:true});
  }
}

const fids=page=>page.locator('.recent-table [data-recent-row]').evaluateAll(rs=>rs.map(r=>r.querySelector('a.id-link')?.textContent ?? '-').join(' '));
const shows=(page,read,want,label)=>until(async()=>{const got=await read(page);if(got!==want)throw new Error(`got ${got}`);return true;},label);
const head=(page,key)=>page.locator(`thead [data-recent-sort="${key}"]`);

test('Recent: headers combine, flip and leave; the link, reload and Reset sort',{timeout:120000},()=>withBoard('writer',async({page,url})=>{
  await page.goto(`${url}#/recent?within=all&order=newest`);await page.locator('[data-recent-row]').first().waitFor();
  await head(page,'severity').click();
  await shows(page,fids,'F002 L010 F001 F006 F003 L011 F004 - -','severity high first, ties by lowest duplicate risk');
  await head(page,'duplicate_risk').click();await head(page,'duplicate_risk').click();
  await shows(page,fids,'F002 F001 L010 F006 F003 L011 F004 - -','high severity, highest duplicate risk first');
  assert.match(page.url(),/order=severity&order=-duplicate_risk$/);
  assert.deepEqual(await page.locator('thead .sort-rank').allTextContents(),['1','2']);
  assert.match(await page.locator('[data-recent-status]').innerText(),/Sorted by severity \(high first\), then duplicate risk \(high first\), then newest\./);
  assert.equal(await head(page,'duplicate_risk').evaluate(el=>el===document.activeElement),true,'focus stays on the header');
  await head(page,'severity').click();
  await shows(page,fids,'F004 F003 L011 F006 F001 L010 F002 - -','low severity first, no finding still last');
  await page.reload();await page.locator('[data-recent-row]').first().waitFor();
  await shows(page,fids,'F004 F003 L011 F006 F001 L010 F002 - -','reload keeps both columns');
  assert.equal(await page.locator('#recent-order').inputValue(),'','no preset matches');
  await head(page,'severity').click();
  await until(()=>/order=-duplicate_risk$/.test(page.url()),'a third click removes the column');
  await head(page,'title').click();
  await until(()=>/order=title$/.test(page.url()),'a title sorts alone');
  await page.locator('[data-recent-sort-reset]').click();
  await until(()=>/order=newest$/.test(page.url()),'reset');
  assert.equal(await page.locator('[data-recent-sort-reset]').count(),0);
  assert.equal(await page.locator('#recent-order').inputValue(),'newest');
  // A new visit without a link remembers the combined order.
  await head(page,'program').click();await head(page,'severity').click();
  await shows(page,fids,'L010 L011 - F002 F001 F006 F003 F004 -','by program, then severity');
  await until(()=>page.evaluate(()=>JSON.stringify(JSON.parse(localStorage.getItem('bounty-board-recent-reports')).order)==='["program","severity"]'),'saved');
  await page.goto(`${url}#/dashboard`);await page.goto(`${url}#/recent`);await page.reload();
  await shows(page,fids,'L010 L011 - F002 F001 F006 F003 F004 -','remembered');
}));

test('Recent: a wrong order in a link is newest first; narrow lists get the sort bar; Show only filters',{timeout:120000},()=>withBoard('writer',async({page,url})=>{
  await page.goto(`${url}#/recent?within=all&order=severity&order=newest`);await page.locator('[data-recent-row]').first().waitFor();
  await until(()=>/within=all&order=newest$/.test(page.url()),'normalized');
  assert.equal(await page.locator('.recent-sort-bar').isVisible(),false);
  await page.locator('[data-recent-row]').filter({hasText:'Open redirect on logout'}).locator('.recent-link').click({button:'right'});
  await page.getByRole('menuitem',{name:'Show only severity low',exact:true}).click();
  await shows(page,fids,'F003 L011','only low');
  assert.match(page.url(),/within=all&sev=low&order=newest$/);
  await page.setViewportSize({width:620,height:900});
  const bar=page.locator('.recent-sort-bar');await bar.waitFor();
  assert.equal(await page.locator('.recent-table thead').isVisible(),false);
  await bar.locator('[data-recent-sort="program"]').click();
  await shows(page,fids,'L011 F003','sorted from the bar');
  assert.equal(await bar.locator('[data-recent-sort="program"]').evaluate(el=>el===document.activeElement),true,'focus stays in the bar');
  assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),'no sideways scroll');
}));

test('Findings, Programs, lane reports and the dashboard panel sort the same way',{timeout:150000},()=>withBoard('writer',async({page,url})=>{
  const ids=p=>p.locator('tr[data-finding-id]').evaluateAll(rs=>rs.map(r=>r.dataset.findingId).join(' '));
  await page.goto(`${url}#/programs/web_bounty%2Forchard/web/findings`);await page.locator('tr[data-finding-id]').first().waitFor();
  await page.locator('[data-sort="duplicate_risk"]').click();await page.locator('[data-sort="severity"]').click();
  assert.deepEqual((await ids(page)).split(' ').slice(0,2),['F006','F003'],'low, then medium duplicate risk');
  assert.deepEqual(await page.locator('.ledger-table .sort-rank').allTextContents(),['2','1']);
  assert.match(await page.locator('[data-sort-menu]').innerText(),/Sorted by duplicate risk \(low first\), then severity/);
  const combined=await ids(page);
  await page.reload();await page.locator('tr[data-finding-id]').first().waitFor();
  assert.equal(await ids(page),combined,'both columns are remembered');
  // The lane's report list: the same buttons above the list, updated in place.
  await page.goto(`${url}#/programs/web_bounty%2Forchard/web/reports`);
  const list=p=>p.locator('[data-report-row]').evaluateAll(rs=>rs.map(r=>r.querySelector('.report-link-meta .id')?.textContent ?? '-').filter((id,i,all)=>id!==all[i-1]).join(' ')); // a finding's own files sit together
  await page.locator('[data-report-sort="severity"]').click();
  await shows(page,list,'F002 F001 F006 F003 F004 -','lane reports by severity');
  await page.locator('[data-report-sort="severity"]').click();
  await shows(page,list,'F004 F003 F006 F001 F002 -','flipped; no finding last');
  assert.equal(await page.locator('[data-report-sort="severity"]').evaluate(el=>el===document.activeElement),true);
  // Dashboard: Focus instead of newest, then the Programs table without a page jump.
  await page.goto(`${url}#/dashboard`);await page.locator('.recent-dash-list li').first().waitFor();
  await page.locator('[data-recent-panel-order="focus"]').click();
  await until(async()=>/F001|L010/.test(await page.locator('.recent-dash-list li').first().innerText()) && /L010/.test(await page.locator('.recent-dash-list li').first().innerText()),'the open high with the lowest duplicate risk leads');
  assert.equal(await page.locator('[data-recent-panel-order="focus"]').getAttribute('aria-pressed'),'true');
  assert.match(await page.locator('.recent-dash a.button').getAttribute('href'),/order=focus/);
  const programs=p=>p.locator('[data-program-row]').evaluateAll(rs=>rs.map(r=>r.querySelector('a').textContent).join(' '));
  const names=(await programs(page)).split(' ');assert.deepEqual(names,[...names].sort(),'A to Z by default');
  const by=page.locator('[data-program-sort="findings"]');await by.scrollIntoViewIfNeeded();
  const top=()=>by.evaluate(el=>Math.round(el.getBoundingClientRect().top)), before=await top();
  await by.click();
  assert.equal((await programs(page)).split(' ')[0],'orchard','most findings first');
  assert.equal(await top(),before,'the page does not move');
}));

test('Findings: a long severity rationale is folded to two lines until opened',{timeout:90000},()=>withBoard('writer',async({page,url,touch})=>{
  touch('orchard','F001',{severity_rationale:'Long reason. '.repeat(60)});touch('orchard','F006',{severity_rationale:'Short reason.'});
  await page.goto(`${url}#/programs/web_bounty%2Forchard/web/findings`);await page.reload();
  const row=id=>page.locator(`tr[data-finding-id="${id}"]`);await row('F001').waitFor();
  const text=row('F001').locator('.rationale-text');
  await until(async()=>/Long reason/.test(await text.innerText()),'rationale loaded');
  const folded=(await text.boundingBox()).height;assert.ok(folded<50,`folded to two lines, was ${folded}px`);
  await page.getByRole('button',{name:/^Show all of the severity rationale for/}).click();
  assert.ok((await text.boundingBox()).height>folded*1.5,'opens');
  assert.equal(await row('F001').locator('[data-rationale-toggle]').getAttribute('aria-expanded'),'true');
  assert.equal(await row('F006').locator('[data-rationale-toggle]').count(),0,'a short one has nothing to open');
}));

test('the Board still opens when sort-stack.js fails to load',{timeout:60000},()=>withBoard('readonly',async({page,url})=>{
  await page.route('**/modules/sort-stack.js*',route=>route.abort());
  await page.goto(`${url}#/dashboard`);await page.reload();
  await page.locator('[data-program-row]').first().waitFor();
  assert.equal(await page.locator('[data-program-sort]').count(),0);
  await page.goto(`${url}#/recent?within=all&order=severity`);await page.locator('[data-recent-row]').first().waitFor();
  await shows(page,fids,'F002 L010 F001 F006 F003 L011 F004 - -','the server still sorts');
  await page.goto(`${url}#/programs/web_bounty%2Forchard/web/findings`);await page.locator('tr[data-finding-id]').first().waitFor();
}));
