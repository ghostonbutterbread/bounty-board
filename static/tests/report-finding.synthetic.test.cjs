// Report finding bar (feat/board-report-finding-bar) in real Chromium against
// tests/recent_actions_fixture.py with live editing on: the open report's
// finding, with submission, severity, class, status, N/A and the finding menu
// above the editor, saved through the fake BBH writer. Synthetic only.
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const os=require('node:os');
const {spawn}=require('node:child_process');
const {chromium}=require('playwright');

const repo=path.resolve(__dirname,'../..');
const REPORT='F001-stored-xss/orchard.example-xss-F001.md';
const LEGACY='findings/medium/F006 - Reflected XSS in search suggestions.md';

async function withBoard(mode,run,{viewport={width:1360,height:900}}={}){
  const base=fs.mkdtempSync(path.join(os.tmpdir(),'report-finding-'));
  const child=spawn('python3',['-u','tests/recent_actions_fixture.py',base,mode],{cwd:repo,env:{...process.env,PYTHONPATH:`${repo}:${repo}/tests`},stdio:['ignore','pipe','inherit']});
  let browser;
  try {
    const port=await new Promise((resolve,reject)=>{child.once('error',reject);child.once('exit',code=>reject(Error(`fixture exited ${code}`)));child.stdout.once('data',d=>resolve(Number(String(d).trim())));});
    browser=await chromium.launch({headless:true,executablePath:process.env.CHROME_BIN,args:['--no-sandbox','--disable-dev-shm-usage','--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1']});
    const context=await browser.newContext({viewport});
    await context.grantPermissions(['clipboard-read','clipboard-write'],{origin:`http://127.0.0.1:${port}`});
    await context.route('**/*',route=>new URL(route.request().url()).hostname==='127.0.0.1' ? route.continue() : route.abort());
    const page=await context.newPage();page.setDefaultTimeout(10000);
    const errors=[];page.on('pageerror',e=>errors.push(String(e)));
    const url=`http://127.0.0.1:${port}/`;
    const open=async report=>{await page.goto(`${url}#/programs/web_bounty%2Forchard/web/reports/${encodeURIComponent(report)}`);await page.locator('#live-report-host').waitFor();};
    const lanePath=path.join(base,'data/web_bounty/orchard/web');
    const finding=fid=>JSON.parse(fs.readFileSync(path.join(lanePath,'ledgers/ledger.json'),'utf8')).findings.find(f=>f.fid===fid);
    const touch=(fid,patch)=>{const file=path.join(lanePath,'ledgers/ledger.json');const data=JSON.parse(fs.readFileSync(file,'utf8'));Object.assign(data.findings.find(f=>f.fid===fid),patch);fs.writeFileSync(file,JSON.stringify(data));};
    await run({page,context,open,finding,touch,url});
    assert.deepEqual(errors,[]);
  } finally {
    if(browser)await browser.close();
    child.kill('SIGTERM');await new Promise(r=>child.exitCode!==null||child.signalCode!==null?r():child.once('exit',r));
    fs.rmSync(base,{recursive:true,force:true});
  }
}
const until=async(fn,label='condition',ms=10000)=>{const end=Date.now()+ms;let last;while(Date.now()<end){try{if(await fn())return;}catch(e){last=e;}await new Promise(r=>setTimeout(r,50));}throw new Error(`timed out waiting for ${label}${last?`: ${last.message}`:''}`);};
const bar=page=>page.locator('#report-finding-host [data-finding-bar]');
const pick=(page,kind)=>page.locator(`#report-finding-host [data-fbar="${kind}"]`);
const text=async locator=>(await locator.innerText()).replace(/\s+/g,' ').trim();
const menuNames=menu=>menu.locator('[role^="menuitem"]').evaluateAll(items=>items.map(i=>i.textContent.trim()));

test('the finding bar sits above the editor and records submission, severity and status through BBH',{timeout:120000},()=>withBoard('writer-live',async({page,open,finding})=>{
  await open(REPORT);
  await bar(page).waitFor();
  // Placed between the report picker/list and the editor workspace.
  assert.equal(await page.evaluate(()=>{const host=document.querySelector('#report-finding-host'), ws=document.querySelector('.report-workspace');return !!(host.compareDocumentPosition(ws) & Node.DOCUMENT_POSITION_FOLLOWING) && !host.hidden;}),true);
  assert.equal(await text(bar(page).locator('.fbar-fid')),'F001');
  assert.match(await bar(page).locator('.fbar-title').innerText(),/^Stored cross-site scripting/);
  assert.equal(await text(pick(page,'submission')),'Not submitted');
  assert.equal(await text(pick(page,'severity')),'HIGH');
  assert.equal(await text(pick(page,'class')),'xss');
  assert.equal(await text(pick(page,'status')),'confirmed');
  assert.equal(await bar(page).locator('[data-na-toggle]').count(),1);

  // Submission: one click on the pill, one on Submitted.
  await pick(page,'submission').click();
  const sub=page.getByRole('menu',{name:'Submission'});
  await sub.getByRole('menuitemradio',{name:'Submitted',exact:true}).click();
  await until(()=>finding('F001').submission?.state==='submitted','F001 submitted in the ledger');
  await until(async()=>/^submitted/i.test(await text(pick(page,'submission'))),'bar shows submitted');
  await pick(page,'submission').click();
  await sub.getByRole('menuitemradio',{name:'Valid'}).click();
  await until(()=>finding('F001').submission?.result==='valid','result valid');
  await until(async()=>/valid/i.test(await text(pick(page,'submission'))),'bar shows valid');
  // The editor stayed open through the writes (the host is kept across renders).
  assert.equal(await page.locator('#live-report-host').count(),1);

  // Severity, with Undo from the toast.
  await pick(page,'severity').click();
  await page.getByRole('menu',{name:'Change severity'}).getByRole('menuitemradio',{name:'Critical'}).click();
  await until(()=>finding('F001').severity==='CRITICAL','CRITICAL saved');
  await until(async()=>await text(pick(page,'severity'))==='CRITICAL','bar shows CRITICAL');
  await page.locator('.toast').filter({hasText:'Severity set to Critical'}).getByRole('button',{name:'Undo'}).click();
  await until(()=>finding('F001').severity==='HIGH','undo restored HIGH');
  await until(async()=>await text(pick(page,'severity'))==='HIGH','bar back to HIGH');

  // Status: the capability's values, archive left to Delete.
  await pick(page,'status').click();
  const status=page.getByRole('menu',{name:'Change status'});
  const values=await status.getByRole('menuitemradio').evaluateAll(items=>items.map(i=>i.textContent.trim()));
  assert.ok(values.includes('active') && !values.includes('archive'),values.join(','));
  await status.getByRole('menuitemradio',{name:'active',exact:true}).click();
  await until(()=>finding('F001').status==='active','status active');
  await until(async()=>await text(pick(page,'status'))==='active','bar shows active');
  // Focus returns to the pill after a pick.
  await until(()=>page.evaluate(()=>document.activeElement?.dataset?.fbar==='status'),'focus back on Status');
}));

test('class, rationale, submission reference and the finding menu from the bar',{timeout:120000},()=>withBoard('writer-live',async({page,open,finding,context})=>{
  await open(REPORT);
  await bar(page).waitFor();
  // Class: the dashboard's class dialog.
  await pick(page,'class').click();
  const dialog=page.locator('dialog.ledger-dialog');
  await dialog.locator('#finding-actions-class').fill('stored-xss');
  await dialog.getByRole('button',{name:'Save class'}).click();
  await until(()=>finding('F001').class_name==='stored-xss','class saved');
  await until(async()=>await text(pick(page,'class'))==='stored-xss','bar shows the class');

  // More actions: the dashboard menu without the report links or the inline pickers.
  await pick(page,'more').click();
  const menu=page.getByRole('menu',{name:/^Actions for/});
  assert.deepEqual(await menuNames(menu),['Open finding','Open finding in new tab','Submission details and reference…','Severity rationale…','Duplicate risk reason…','Move to Gadgets…','Move to MapStore…','Copy ID','Delete…']);
  await menu.getByRole('menuitem',{name:'Copy ID'}).click();
  await page.getByText('Finding ID copied.').waitFor();
  assert.equal(await page.evaluate(()=>navigator.clipboard.readText()),'F001');

  // Severity rationale.
  await pick(page,'more').click();
  await page.getByRole('menu',{name:/^Actions for/}).getByRole('menuitem',{name:'Severity rationale…'}).click();
  await page.locator('#fbar-rationale').fill('Admin moderation queue renders it; session cookies are HttpOnly.');
  await page.locator('dialog.ledger-dialog').getByRole('button',{name:'Save rationale'}).click();
  await until(()=>finding('F001').severity_rationale==='Admin moderation queue renders it; session cookies are HttpOnly.','rationale saved');
  await page.getByText('Severity rationale saved for F001.').waitFor();

  // Submission details: state plus the platform report reference.
  await pick(page,'more').click();
  await page.getByRole('menu',{name:/^Actions for/}).getByRole('menuitem',{name:'Submission details and reference…'}).click();
  const sd=page.locator('dialog.ledger-dialog');
  await sd.locator('#ledger-submission-state').selectOption('submitted');
  await sd.locator('#ledger-submission-report').fill('BC-12345');
  await sd.locator('#ledger-submission-confirm').check();
  await sd.getByRole('button',{name:'Record state'}).click();
  await until(()=>finding('F001').submission?.report==='BC-12345','reference saved');
  await sd.getByRole('button',{name:'Cancel'}).click();
  await until(async()=>/^submitted/i.test(await text(pick(page,'submission'))),'bar shows submitted');

  // Open finding goes to the Findings ledger with the row highlighted.
  await pick(page,'more').click();
  await page.getByRole('menu',{name:/^Actions for/}).getByRole('menuitem',{name:'Open finding',exact:true}).click();
  await page.locator('tr.highlight[data-finding-id="F001"]').waitFor();
}));

test('delete archives from the bar; an archived finding locks the pickers until Restore',{timeout:120000},()=>withBoard('writer-live',async({page,open,finding})=>{
  await open(REPORT);
  await bar(page).waitFor();
  await pick(page,'more').click();
  await page.getByRole('menu',{name:/^Actions for/}).getByRole('menuitem',{name:'Delete…'}).click();
  await page.getByRole('button',{name:'Delete (archive)'}).click();
  await until(()=>finding('F001').status==='archive','archived');
  await until(async()=>await bar(page).locator('.badge',{hasText:'Archived'}).count()===1,'bar shows Archived');
  assert.equal(await pick(page,'submission').isDisabled(),true);
  assert.equal(await pick(page,'severity').isDisabled(),true);
  await pick(page,'more').click();
  const menu=page.getByRole('menu',{name:/^Actions for/});
  assert.deepEqual(await menuNames(menu),['Open finding','Open finding in new tab','Copy ID','Restore…','Delete permanently…']);
  await menu.getByRole('menuitem',{name:'Restore…'}).click();
  await page.getByRole('menu',{name:'Restore as'}).getByRole('menuitemradio',{name:'Previous status'}).click();
  await until(()=>finding('F001').status==='confirmed','restored to confirmed');
  await until(async()=>!(await pick(page,'severity').isDisabled()),'pickers back');
}));

test('a stale finding is refused, not overwritten',{timeout:120000},()=>withBoard('writer-live',async({page,open,finding,touch})=>{
  await open(REPORT);
  await bar(page).waitFor();
  touch('F001',{title:'Stored XSS (edited elsewhere)'});
  await pick(page,'severity').click();
  await page.getByRole('menu',{name:'Change severity'}).getByRole('menuitemradio',{name:'Low'}).click();
  await page.locator('.toast.warning').filter({hasText:/not saved/}).first().waitFor();
  assert.equal(finding('F001').severity,'HIGH');
}));

test('legacy, unlinked and navigation reports; N/A from the bar',{timeout:120000},()=>withBoard('writer-live',async({page,open,url})=>{
  // A legacy "<FID> - Title.md" report maps by file name, like Recent.
  await open(LEGACY);
  await bar(page).waitFor();
  assert.equal(await text(bar(page).locator('.fbar-fid')),'F006');
  // A report no finding owns: says so and still offers N/A.
  await open('scratch/unmapped-notes.md');
  await page.locator('#report-finding-host .finding-bar.is-unlinked').waitFor();
  assert.equal(await page.locator('#report-finding-host [data-fbar]').count(),0);
  const na=page.locator('#report-finding-host [data-na-toggle]');
  assert.equal(await na.getAttribute('aria-pressed'),'false');
  await na.click();
  await page.locator('.toast').filter({hasText:'Marked N/A'}).waitFor();
  await until(async()=>await page.locator('#report-finding-host [data-na-toggle]').getAttribute('aria-pressed')==='true','N/A on');
  // The persistent status dock says no finding is linked.
  await until(async()=>(await page.locator('#report-status-dock').innerText()).includes('Not linked'),'dock shows not linked');
  // Generated navigation: no bar and no dock.
  await page.goto(`${url}#/programs/web_bounty%2Forchard/web/reports/active.md`);
  await page.locator('#live-report-host').waitFor();
  assert.equal(await page.locator('#report-finding-host').isHidden(),true);
  await until(async()=>await page.locator('#report-status-dock').evaluate(el=>el.hidden),'dock hidden on generated navigation');
}));

test('lane report rows and the fixed status dock show submission and severity',{timeout:120000},()=>withBoard('writer-live',async({page,open,finding,url})=>{
  await open(REPORT);
  await bar(page).waitFor();
  const F001='f001-stored-xss/orchard.example-xss-f001.md', F002='f002-invoice-idor/billing.orchard.example-idor-f002.md', UNLINKED='scratch/unmapped-notes.md';
  const meta=path=>(page.locator(`[data-report-row][data-search*="${path}"]`).locator('.report-link-meta').innerText());
  const dock=page.locator('#report-status-dock');
  // The list replaces the report kind with the mapped finding's severity and submission state.
  await until(async()=>/HIGH/.test(await meta(F001)) && /Not submitted/.test(await meta(F001)),'F001 row shows HIGH / Not submitted');
  assert.doesNotMatch(await meta(F001),/Registered/i);
  await until(async()=>/CRITICAL/.test(await meta(F002)) && /submitted/i.test(await meta(F002)) && /valid/i.test(await meta(F002)),'F002 row shows CRITICAL / Submitted valid');
  await until(async()=>/No finding/.test(await meta(UNLINKED)),'unlinked row says No finding');
  // The dock is fixed bottom-right and shows the save state plus the finding status.
  await dock.waitFor();
  assert.equal(await dock.evaluate(el=>getComputedStyle(el).position),'fixed');
  const atTop=await dock.boundingBox(), view=await page.evaluate(()=>({w:innerWidth,h:innerHeight}));
  assert.ok(atTop && atTop.x>=0 && atTop.y+atTop.height<=view.h,'dock is inside the viewport');
  assert.ok(view.w-(atTop.x+atTop.width)<=20,'dock is anchored to the right edge');
  // A terminal docked on the right shrinks the content column; the dock stays clear of it.
  await page.evaluate(()=>{document.documentElement.classList.add('term-drawer-open','term-dock-right');document.documentElement.style.setProperty('--term-space-right','380px');});
  await page.waitForTimeout(50);
  const withTerm=await dock.boundingBox();
  assert.ok(withTerm.x+withTerm.width<=view.w-380,'dock clears a right-docked terminal');
  await page.evaluate(()=>{document.documentElement.classList.remove('term-drawer-open','term-dock-right');document.documentElement.style.setProperty('--term-space-right','0px');});
  await page.waitForTimeout(50);
  await until(async()=>/^Saved\b/.test((await dock.innerText()).trim()) && /Not submitted/.test(await dock.innerText()) && /HIGH/.test(await dock.innerText()),'dock shows Saved, submission and severity');
  // Changes from the finding bar update the list row and the dock together.
  await pick(page,'severity').click();
  await page.getByRole('menu',{name:'Change severity'}).getByRole('menuitemradio',{name:'Critical'}).click();
  await until(()=>finding('F001').severity==='CRITICAL','CRITICAL saved');
  await until(async()=>/CRITICAL/.test(await dock.innerText()) && /CRITICAL/.test(await meta(F001)),'dock and row show CRITICAL');
  await pick(page,'submission').click();
  await page.getByRole('menu',{name:'Submission'}).getByRole('menuitemradio',{name:'Submitted',exact:true}).click();
  await until(async()=>/submitted/i.test(await dock.innerText()) && /submitted/i.test(await meta(F001)),'dock and row show Submitted');
  // Typing mirrors the live save pill into the dock and back to Saved.
  await page.locator('#live-report-host .CodeMirror').evaluate(el=>{const cm=el.CodeMirror;cm.focus();cm.setValue(cm.getValue()+'\n\nDock sync line.\n');});
  await until(async()=>await page.locator('[data-dock-save]').textContent()===(await page.locator('[data-live-status]').textContent()),'dock save pill matches the live bar');
  await until(async()=>/^Saved$/.test((await page.locator('[data-dock-save]').textContent()).trim()),'dock returns to Saved');
  // Fixed positioning keeps it in the viewport when the page scrolls a long report.
  const beforeScroll=await dock.boundingBox();
  await page.evaluate(()=>window.scrollTo(0, document.documentElement.scrollHeight));
  const scrolled=await dock.boundingBox();
  assert.equal(Math.round(scrolled.y),Math.round(beforeScroll.y),'dock stays at the same viewport bottom while scrolling');
  assert.equal(Math.round(scrolled.x+scrolled.width),Math.round(beforeScroll.x+beforeScroll.width),'dock stays at the same viewport right while scrolling');
  // Leaving Reports hides it.
  await page.goto(`${url}#/programs/web_bounty%2Forchard/web/findings`);
  await page.locator('.tabs').waitFor();
  await until(async()=>await dock.evaluate(el=>el.hidden),'dock hidden outside Reports');
}));

test('without the BBH writer the bar shows values and the pickers explain why they are off',{timeout:120000},()=>withBoard('readonly-live',async({page,open})=>{
  await open(REPORT);
  await bar(page).waitFor();
  assert.equal(await text(pick(page,'severity')),'HIGH');
  await pick(page,'submission').click();
  await page.locator('.pill-popover .pill-note.warning').filter({hasText:/Recording submission state is off/}).waitFor();
  assert.equal(await page.getByRole('menu',{name:'Submission'}).getByRole('menuitemradio',{name:'Submitted',exact:true}).isDisabled(),true);
}));

test('the bar wraps on a narrow panel without overflowing',{timeout:120000},()=>withBoard('writer-live',async({page,open})=>{
  await open(REPORT);
  await bar(page).waitFor();
  const box=await bar(page).boundingBox(), host=await page.locator('.report-panel').boundingBox();
  assert.ok(box.x>=host.x && box.x+box.width<=host.x+host.width+1,'inside the panel');
  assert.equal(await page.evaluate(()=>{const b=document.querySelector('[data-finding-bar]');return b.scrollWidth<=b.clientWidth+1;}),true);
},{viewport:{width:760,height:900}}));
