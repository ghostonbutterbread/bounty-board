// The Board keeps the reader's place when it repaints itself (static/modules/keep-place.js), in real
// Chromium against tests/keep_place_fixture.py. Synthetic data only.
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const os=require('node:os');
const {spawn}=require('node:child_process');
const {chromium}=require('playwright');

const repo=path.resolve(__dirname,'../..');
const LANE='#/programs/web_bounty%2Forchard/web/', REPORT=`${LANE}reports/F001-item%2Forchard.example-F001.md`;
// [rows, the box they scroll in (null: the window)]
const RECENT=['.recent-table tr[data-recent-row]','.recent-panel .table-wrap'], FINDINGS=['.table-wrap tr[data-finding-id]','.table-wrap'], LINKS=['[data-report-row]','.report-links'];
const DRILL=['.drill li[data-finding-row]',null], ENTRIES=['[data-batch-list] > .record',null];

async function withBoard(mode,run){
  const base=fs.mkdtempSync(path.join(os.tmpdir(),'keep-place-'));
  const child=spawn('python3',['-u','tests/keep_place_fixture.py',base,mode],{cwd:repo,env:{...process.env,PYTHONPATH:`${repo}:${repo}/tests`},stdio:['ignore','pipe','ignore']});
  let browser;
  try {
    const port=await new Promise((resolve,reject)=>{child.once('error',reject);child.once('exit',code=>reject(Error(`fixture exited ${code}`)));child.stdout.once('data',d=>resolve(Number(String(d).trim())));});
    browser=await chromium.launch({headless:true,executablePath:process.env.CHROME_BIN,args:['--no-sandbox','--disable-dev-shm-usage','--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1']});
    let added=0;
    const errors=[];
    // Opens a page of its own. clock: polls are fast-forwarded. hold: requests whose URL matches wait for release().
    const open=async(hash,ready,{clock=false,hold}={})=>{
      const page=await (await browser.newContext({viewport:{width:1360,height:800}})).newPage();page.setDefaultTimeout(15000);page.on('pageerror',e=>errors.push(String(e)));
      if(clock)await page.clock.install();
      let release;if(hold){const gate=new Promise(resolve=>{release=resolve;});await page.route(hold,async route=>{await gate;await route.continue();});}
      await page.goto(`http://127.0.0.1:${port}/${hash}`);await page.locator(ready).first().waitFor();await page.waitForTimeout(600);
      return {page,release};
    };
    const addReport=()=>{const name=`new-${++added}.md`;fs.writeFileSync(path.join(base,'data/web_bounty/orchard/web/reports',name),`# New report ${added}\n`);return name;};
    await run({open,addReport});
    assert.deepEqual(errors,[]);
  } finally {
    if(browser)await browser.close();
    child.kill('SIGTERM');await new Promise(r=>child.exitCode!==null||child.signalCode!==null?r():child.once('exit',r));
    fs.rmSync(base,{recursive:true,force:true});
  }
}
// The first row in view and how far it is from the top of its box (or of the window).
const look=(page,[rows,box],id)=>page.evaluate(([rows,box,id])=>{
  const frame=box ? document.querySelector(box) : null, line=frame ? frame.getBoundingClientRect().top+(frame.querySelector('thead')?.offsetHeight||0) : document.querySelector('.topbar').getBoundingClientRect().bottom;
  const name=el=>el.dataset.path || el.dataset.findingId || el.querySelector('a[href]')?.getAttribute('href') || el.querySelector('strong').textContent;
  const all=[...document.querySelectorAll(rows)], row=id ? all.find(el=>name(el)===id) : all.find(el=>el.getBoundingClientRect().bottom>line+2);
  return {id:row && name(row),at:row && Math.round(row.getBoundingClientRect().top-line),top:Math.round(frame ? frame.scrollTop : scrollY)};
},[rows,box,id]);
async function scrollTo(page,[,box],y){await page.evaluate(([box,y])=>{(box ? document.querySelector(box) : document.scrollingElement).scrollTop=y;},[box,y]);await page.waitForTimeout(250);}
// Scrolls to y, runs change and checks that the row in view did not move on screen, at any painted frame it was there.
async function stays(page,where,y,change,what){
  await scrollTo(page,where,y);
  const was=await look(page,where);assert.ok(was.id && was.top>0,`${what}: scrolled to a row`);
  await change();await page.waitForTimeout(500);
  const now=await look(page,where,was.id);
  assert.ok(now.id,`${what}: ${was.id} is still listed`);
  assert.ok(Math.abs(now.at-was.at)<=2,`${what}: ${was.id} was ${was.at}px from the top and is now ${now.at}px (scrolled ${was.top} to ${now.top})`);
  return {was,now};
}
const answered=(page,part)=>page.waitForResponse(r=>r.url().includes(part) && r.ok());
const refresh=async page=>{const done=answered(page,'/api/data');await page.locator('#refresh').click();await done;};
// Polls until the lists show the new report.
async function pollFor(page,name){
  for(let i=0;i<20;i++){const done=answered(page,'/api/recent-reports');await page.clock.fastForward(61000);const body=await (await done).json();if(body.items.some(item=>item.path===name))return;await page.waitForTimeout(300);}
  throw Error(`${name} never reached the list`);
}
// Clicks a control in the third row in view, so the row that is watched is not the one that is changed.
async function inThirdRow(page,where,control){
  const {id}=await look(page,where);
  const handle=await page.evaluateHandle(([rows,id,control])=>{const all=[...document.querySelectorAll(rows)];const at=all.findIndex(el=>(el.dataset.path||el.dataset.findingId)===id);return all.slice(at+2).map(el=>el.querySelector(control)).find(Boolean);},[where[0],id,control]);
  await handle.asElement().click();
}
async function saveSeverity(page,where,control){
  await inThirdRow(page,where,control);
  const done=answered(page,'/api/finding');await page.getByRole('menuitemradio',{name:/critical/i}).first().click();await done;
}

test('Recent and Submissions: polls, new rows above, marks, pills and Refresh leave the row in view where it is',{timeout:180000},()=>withBoard('writer',async({open,addReport})=>{
  const {page}=await open('#/recent?within=all&order=newest',RECENT[0],{clock:true});
  const rose=await stays(page,RECENT,900,()=>pollFor(page,addReport()),'new report above');
  assert.ok(rose.now.top>rose.was.top+20,'the list scrolled by the height of the new row');
  await stays(page,RECENT,900,async()=>{const done=answered(page,'/api/report-hard-path');await inThirdRow(page,RECENT,'[data-hard-toggle]');await done;},'Hard path mark');
  // A marked N/A row leaves the list; focus moves to "Show" above it without taking the page there.
  await stays(page,RECENT,900,async()=>{const done=answered(page,'/api/report-na');await inThirdRow(page,RECENT,'[data-na-toggle]');await done;},'N/A mark');
  await stays(page,RECENT,900,()=>saveSeverity(page,RECENT,'[data-recent-pick="sev"]'),'severity pill');
  await stays(page,RECENT,900,()=>refresh(page),'Refresh');
  // The list's own button, with a new report above.
  const listed=await stays(page,RECENT,900,async()=>{
    const name=addReport();
    for(let i=0;i<20 && !await page.locator(`tr[data-path="${name}"]`).count();i++){const done=answered(page,'/api/recent-reports');await page.locator('[data-recent-refresh]').click();await done;await page.waitForTimeout(250);}   // the server indexes new files in the background
  },'Refresh list');
  assert.ok(listed.now.top>listed.was.top+20,'the list scrolled by the height of the new row');
  // At the very top the reader sees new reports arrive.
  await scrollTo(page,RECENT,0);const name=addReport();await pollFor(page,name);await page.waitForTimeout(300);
  const first=await look(page,RECENT);assert.deepEqual([first.id,first.top],[name,0]);

  const {page:subs}=await open('#/submissions?within=all&order=newest',RECENT[0],{clock:true});
  await subs.route('**/api/recent-reports?**',async route=>{const response=await route.fetch(),json=await response.json();json.now+=7200;await route.fulfill({response,json});});
  await stays(subs,RECENT,900,async()=>{const done=answered(subs,'/api/recent-reports');await subs.clock.fastForward(31000);await done;},'the times in the rows changed');
}));

test('Findings and dashboard: a saved pill and Refresh keep the row in view and what was opened',{timeout:180000},()=>withBoard('writer',async({open})=>{
  const {page}=await open(`${LANE}findings`,FINDINGS[0]);
  await stays(page,FINDINGS,1500,()=>saveSeverity(page,FINDINGS,'[data-metadata="severity"]'),'severity in the table');
  await stays(page,FINDINGS,1500,()=>refresh(page),'Refresh');

  const {page:dash}=await open('#/dashboard','.breakdown-row');
  await dash.locator('[data-breakdown="sev:high"]').click();await dash.locator(DRILL[0]).first().waitFor();
  // Its finding leaves the opened severity: the ones left stay put.
  await stays(dash,DRILL,1300,()=>saveSeverity(dash,DRILL,'[data-sev-pick]'),'severity in an opened breakdown');
  await stays(dash,DRILL,900,()=>refresh(dash),'Refresh');
  assert.equal(await dash.locator('[data-breakdown="sev:high"]').getAttribute('aria-expanded'),'true');
}));

test('Report list and open report: new reports, Refresh and marks keep both places',{timeout:120000},()=>withBoard('writer',async({open,addReport})=>{
  const {page}=await open(REPORT,'#live-report-host .CodeMirror-line');
  await page.locator('#report-finding-host [data-hard-toggle]').first().waitFor();
  await stays(page,LINKS,1500,async()=>{addReport();const name=addReport();await refresh(page);await page.locator(`[data-report-row] a[href$="${name}"]`).waitFor({state:'attached'});},'two new reports above');
  const list=await look(page,LINKS);
  await scrollTo(page,[null,null],900);
  await refresh(page);await page.waitForTimeout(500);
  assert.equal(await page.evaluate(()=>scrollY),900);assert.deepEqual(await look(page,LINKS),list);
  const done=answered(page,'/api/report-hard-path');
  await page.locator('[data-hard-toggle]').filter({visible:true}).evaluateAll(all=>all.find(b=>{const r=b.getBoundingClientRect();return r.top>=0 && r.bottom<=innerHeight;}).click());
  await done;await page.waitForTimeout(500);
  assert.equal(await page.evaluate(()=>scrollY),900);assert.deepEqual(await look(page,LINKS),list);
}));

test('data that loads in the background keeps the place, opened details, Show all and opened observations',{timeout:180000},()=>withBoard('readonly',async({open})=>{
  const complete=/phase=complete/, arrives=async({page,release})=>{const done=answered(page,'phase=complete');release();await done;await page.locator('.toast').first().waitFor();};
  const findings=await open(`${LANE}findings`,FINDINGS[0],{hold:complete});
  await findings.page.locator('.availability summary').click();
  await stays(findings.page,FINDINGS,1500,()=>arrives(findings),'Findings');
  assert.equal(await findings.page.locator('.availability details').evaluate(el=>el.open),true,'the details opened by hand stay open');

  // The message above the page goes away and the open report is read again.
  const report=await open(REPORT,'.CodeMirror-line',{hold:complete});
  await stays(report.page,LINKS,1500,()=>arrives(report),'report list');

  const map=await open(`${LANE}map`,'[data-batch-all]',{hold:complete});
  await map.page.locator('[data-batch-all]').click();
  const entry=map.page.locator(ENTRIES[0]).nth(60);
  await entry.locator('[data-observation]').click();await entry.locator('.observation-body').waitFor();
  await stays(map.page,ENTRIES,12000,()=>arrives(map),'MapStore');
  assert.equal(await map.page.locator(ENTRIES[0]).count(),250);
  assert.equal(await entry.locator('.observation-body').textContent(),'Body of orchard entry 060\n');
}));

test('a menu that is open when background data arrives stays open; the data is shown once it closes',{timeout:90000},()=>withBoard('readonly',async({open})=>{
  const {page,release}=await open('#/dashboard','[data-program-picker]',{hold:/phase=complete/});
  await page.getByRole('button',{name:'Switch program'}).click();
  const picker=page.getByRole('combobox',{name:'Search programs'});await picker.fill('orch');
  const done=answered(page,'phase=complete');release();await done;await page.waitForTimeout(1200);
  assert.equal(await picker.count(),1,'the picker was not closed by the new data');
  assert.equal(await picker.inputValue(),'orch');assert.equal(await picker.evaluate(el=>el===document.activeElement),true,'and still has the keyboard');
  assert.equal(await page.locator('.toast').count(),0,'the data waits');
  await page.keyboard.press('Escape');
  await page.locator('.toast',{hasText:'Reports loaded'}).waitFor();
}));
test('a sort, a filter, another page or another view chosen by the reader is not held back',{timeout:120000},()=>withBoard('writer',async({open})=>{
  const {page}=await open(`${LANE}findings`,FINDINGS[0]);
  await scrollTo(page,FINDINGS,1500);await page.locator('.table-wrap [data-sort="title"]').click();await page.waitForTimeout(300);
  assert.equal((await look(page,FINDINGS)).top,0,'a new sort starts at its first row');
  await scrollTo(page,FINDINGS,1500);await page.locator('#finding-search').fill('F08');await page.waitForTimeout(300);
  const first=await look(page,FINDINGS);assert.deepEqual([first.id,first.top],['F080',0],'a filter starts at its first row');

  await page.goto(page.url().replace(/#.*$/,'')+'#/recent?within=all&order=newest');await page.locator(RECENT[0]).first().waitFor();await page.waitForTimeout(500);
  await scrollTo(page,RECENT,900);let done=answered(page,'offset=50');await page.locator('[data-recent-page="1"]').click();await done;await page.waitForTimeout(300);
  assert.equal((await look(page,RECENT)).top,0,'the next page starts at its first row');
  await scrollTo(page,RECENT,900);done=answered(page,'order=oldest');await page.locator('select[aria-label="Sort"]').selectOption('oldest');await done;await page.waitForTimeout(300);
  assert.equal((await look(page,RECENT)).top,0,'a new order starts at its first row');
  // Back from another view, nothing is dragged to a remembered row.
  await scrollTo(page,RECENT,900);await page.getByRole('link',{name:'Submissions',exact:true}).click();await page.locator('#submissions-host tr[data-recent-row]').first().waitFor();
  assert.equal((await look(page,RECENT)).top,0,'another view starts at its first row');
}));

test('a poll does not repaint the list under somebody who is scrolling it',{timeout:90000},()=>withBoard('writer',async({open,addReport})=>{
  const {page}=await open('#/recent?within=all&order=newest',RECENT[0]);
  const name=addReport(), polls=async()=>{const done=answered(page,'/api/recent-reports');await page.evaluate(()=>window.dispatchEvent(new CustomEvent('board-report-hard-path',{detail:{}})));return (await done).json();};
  // Once the index knows the new report, the next answer is the one that is held until the list is moving.
  let release;const gate=new Promise(resolve=>{release=resolve;});
  await page.route('**/api/recent-reports?**',async route=>{const response=await route.fetch(),json=await response.json();if(json.items.some(item=>item.path===name))await gate;await route.fulfill({response,json});});
  for(let i=0;i<40;i++){if(!(await Promise.race([polls(),page.waitForTimeout(1500)])))break;await page.waitForTimeout(200);}
  await scrollTo(page,RECENT,600);
  const moving=page.evaluate(()=>new Promise(resolve=>{
    const box=document.querySelector('.recent-panel .table-wrap'), end=performance.now()+1500;let last=0, gap=null, step=9;
    box.addEventListener('scroll',()=>{last=performance.now();});
    new MutationObserver((_,watch)=>{if(!box.isConnected){gap=performance.now()-last;watch.disconnect();}}).observe(document.querySelector('[data-recent-results]'),{childList:true});
    const move=()=>{if(performance.now()<end){box.scrollTop+=step;if(box.scrollTop>1200 || box.scrollTop<400)step=-step;requestAnimationFrame(move);}else setTimeout(()=>resolve(gap),1500);};move();
  }));
  release();
  const gap=await moving;
  assert.ok(gap!==null,'the new report was shown');
  assert.ok(gap>=140,`shown ${Math.round(gap)}ms after the last scroll event`);
  await page.locator(`.recent-table tr[data-path="${name}"]`).waitFor({state:'attached'});
  assert.ok((await look(page,RECENT)).top>300,'and the place was kept');
}));
