// Column sorting (static/modules/sort-stack.js) in real Chromium against
// tests/recent_actions_fixture.py: clicking headers combines columns in Recent, the
// Findings table, the dashboard's Programs table and a lane's report list; links,
// reload, a second tab and the narrow layout keep it, and rows follow it while agents
// edit the ledgers. Synthetic only.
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
    // poll(page) runs the lists' 30 s refresh now.
    await context.addInitScript(()=>{const real=window.setInterval;window.__polls=[];window.setInterval=(fn,ms,...rest)=>{if(ms===30000)window.__polls.push(fn);return real(fn,ms,...rest);};});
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
const poll=page=>page.evaluate(()=>{if(!window.__polls.length)throw Error('no 30 s refresh was set');window.__polls.forEach(run=>run());});
const saved=async(url,key)=>JSON.parse((await (await fetch(`${url}api/user-preferences`)).json()).preferences[key] ?? 'null');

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
  await shows(page,fids,'F002 F001 L010 F006 F003 L011 F004 - -','a third click on an earlier column flips it back');
  assert.match(page.url(),/order=severity&order=-duplicate_risk$/);
  assert.deepEqual(await page.locator('thead .sort-rank').allTextContents(),['1','2'],'the numbers stay');
  await head(page,'duplicate_risk').click();
  await until(()=>/within=all&order=severity$/.test(page.url()),'a third click removes the last column');
  await head(page,'modified').click();await head(page,'modified').click();
  await until(()=>/within=all&order=severity&order=oldest$/.test(page.url()),'a date joins as the last column');
  await shows(page,fids,'F002 L010 F001 F006 L011 F003 F004 - -','high first, the oldest of each first');
  assert.match(await page.locator('[data-recent-status]').innerText(),/Sorted by severity \(high first\), then modified \(oldest first\)\./);
  await head(page,'title').click();
  await until(()=>/within=all&order=severity&order=title$/.test(page.url()),'a title takes the place of the date');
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
  await page.goto(`${url}#/recent?within=all&order=newest&order=severity`);await page.locator('[data-recent-row]').first().waitFor();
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

test('Recent: the link and the server accept the same orders',{timeout:90000},()=>withBoard('readonly',async({page,url})=>{
  for(const {order,ok} of require('./facet-cases.json').orders){
    const query=order.map(o=>`order=${encodeURIComponent(o)}`).join('&');
    assert.equal((await fetch(`${url}api/recent-reports?${query}`)).status,ok?200:400,`server: ${query}`);
    await page.goto(`${url}#/settings`);await page.goto(`${url}#/recent?within=all&${query}`);await page.locator('[data-recent-row]').first().waitFor();
    await until(()=>page.url().endsWith(`#/recent?within=all&${ok?query:'order=newest'}`),`link: ${query}`);
  }
}));

test('Recent with filters: rows an agent edits keep to the order and the filter',{timeout:120000},()=>withBoard('writer',async({page,url,touch})=>{
  await page.goto(`${url}#/recent?within=all&sev=critical&sev=high&order=severity&order=duplicate_risk`);await page.locator('[data-recent-row]').first().waitFor();
  await shows(page,fids,'F002 L010 F001','critical, then high by lowest duplicate risk');
  const agent=async(patch,matches)=>{touch('orchard','F003',patch);
    await until(async()=>(await (await fetch(`${url}api/recent-reports?limit=50&severity=critical&severity=high`)).json()).items.some(i=>i.finding?.fid==='F003')===matches,'the index saw the edit',20000);await poll(page);};
  await agent({severity:'HIGH'},true);
  await shows(page,fids,'F002 L010 F003 F001','a row that now matches takes its place');
  const row=page.locator('[data-recent-row]').filter({hasText:'Open redirect on logout'});
  assert.match(await row.locator('.recent-sev').innerText(),/high/i,'it shows the value it was sorted by');
  assert.equal(await page.locator('[data-recent-row].is-stale').count(),0,'and is not marked as no longer matching');
  await agent({severity:'INFO'},false);
  await shows(page,fids,'F002 L010 F001','it leaves again instead of staying at its old place');
  // An edit made here still keeps its row in place until the filter changes.
  await page.locator('[data-recent-row]').filter({hasText:'Account takeover'}).locator('[data-recent-pick="sev"]').click();
  await page.getByRole('menuitemradio',{name:/^Low/}).first().click();
  await page.locator('[data-recent-row].is-stale').filter({hasText:'Account takeover'}).waitFor();await poll(page);
  await until(async()=>!/updating/.test(await page.locator('[data-recent-status]').innerText()),'refreshed');
  assert.equal(await fids(page),'F002 L010 F001');
  await head(page,'class').click();
  await shows(page,fids,'F002 F001','a new sort drops it');
}));

test('two tabs: the newest sort is remembered, with nothing to resolve',{timeout:90000},()=>withBoard('readonly',async({page,context,url})=>{
  const open=async()=>{const tab=await context.newPage();await tab.goto(`${url}#/recent?within=all&order=newest`);await tab.locator('[data-recent-row]').first().waitFor();return tab;};
  const a=await open(), b=await open();
  const order=async want=>until(async()=>{const got=JSON.stringify(await saved(url,'list.recent.order'));if(got!==want)throw new Error(`saved ${got}`);return true;},`saved ${want}`);
  await head(b,'program').click();await order('"program"');
  await head(a,'severity').click();await head(a,'duplicate_risk').click();await order('["severity","duplicate_risk"]');
  await head(b,'class').click();await order('["program","class"]');
  for(const tab of [a,b])assert.equal(await tab.locator('#preferences-save-error').count(),0);
  await page.close();const visit=await context.newPage();await visit.goto(`${url}#/recent`);await visit.locator('[data-recent-row]').first().waitFor();
  await until(()=>/order=program&order=class$/.test(visit.url()),'a new visit gets the newest choice');
}));

test('every column of Programs, Findings and a lane is remembered, and a click acts on the order shown',{timeout:120000},()=>withBoard('readonly',async({page,url})=>{
  for(const [route,attr,key] of [['#/dashboard','data-program-sort','bounty-board-program-sort'],['#/programs/web_bounty%2Forchard/web/findings','data-sort','bounty-board-finding-sort'],['#/programs/web_bounty%2Forchard/web/reports','data-report-sort','bounty-board-report-list-sort']]){
    await page.goto(url+route);const button=name=>page.locator(`[${attr}="${name}"]`);await page.locator(`[${attr}]`).first().waitFor();
    const names=await page.locator(`[${attr}]`).evaluateAll((els,a)=>els.map(el=>el.getAttribute(a)),attr);assert.ok(names.length>=5,route);
    if(attr!=='data-sort'){ // these two mark their own order in the header before anything is chosen
      const shown=await page.locator(`[${attr}].is-sorted`).getAttribute(attr), icon=()=>button(shown).locator('i').getAttribute('class'), before=await icon();
      await button(shown).click();assert.notEqual(await icon(),before,`${route}: the first click on ${shown} flips it`);
    }
    for(const name of names){
      await button(name).click();
      const local=await page.evaluate(k=>localStorage.getItem(k),key);
      await until(async()=>JSON.stringify(await saved(url,key))===local,`${key} saved after ${name}`,5000);
    }
  }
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
