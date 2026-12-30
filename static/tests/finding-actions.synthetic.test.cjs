// Finding actions (pickers, context menu, multi-select, bulk, drag, archive and
// permanent delete, report markers) in real Chromium against a synthetic root
// and the fake BBH writer from tests/test_ledger_actions.py.
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const os=require('node:os');
const {spawn}=require('node:child_process');
const {chromium}=require('playwright');
const newTab=require('./new-tab.cjs');

const repo=path.resolve(__dirname,'../..');

async function withBoard(mode,run,{theme}={}){
  const base=fs.mkdtempSync(path.join(os.tmpdir(),'finding-actions-'));
  const child=spawn('python3',['-u','tests/finding_actions_fixture.py',base,mode],{cwd:repo,env:{...process.env,PYTHONPATH:`${repo}:${repo}/tests`},stdio:['ignore','pipe','inherit']});
  let browser;
  try {
    const port=await new Promise((resolve,reject)=>{child.once('error',reject);child.once('exit',code=>reject(Error(`fixture exited ${code}`)));child.stdout.once('data',d=>resolve(Number(String(d).trim())));});
    browser=await chromium.launch({headless:true,executablePath:process.env.CHROME_BIN,args:['--no-sandbox','--disable-dev-shm-usage','--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1']});
    const context=await browser.newContext({viewport:{width:1360,height:900}});
    await context.grantPermissions(['clipboard-read','clipboard-write'],{origin:`http://127.0.0.1:${port}`});
    await context.route('**/*',route=>new URL(route.request().url()).hostname==='127.0.0.1' ? route.continue() : route.abort());
    if(theme)await context.addInitScript(t=>{try{localStorage.setItem('bounty-board-theme',t);}catch{}},theme);
    // The Findings ledger lists only confirmed findings by default (feat/board-primitives); these
    // fixtures exercise unconfirmed rows too, so the page opts in to show them, as a user would.
    await context.addInitScript(()=>{try{localStorage.setItem('bounty-board-show-unconfirmed','true');}catch{}});
    const page=await context.newPage();page.setDefaultTimeout(10000);
    const errors=[];page.on('pageerror',e=>errors.push(String(e)));
    await page.goto(`http://127.0.0.1:${port}`);
    await page.locator('.breakdown-row').first().waitFor();
    const lanePath=name=>path.join(base,'data/web_bounty',name,'web');
    const ledger=name=>JSON.parse(fs.readFileSync(path.join(lanePath(name),'ledgers/ledger.json'),'utf8')).findings;
    const finding=(name,fid)=>ledger(name).find(f=>f.fid===fid);
    // An outside edit that keeps the ledger inode, so only this entry's revision changes.
    const touch=(name,fid,patch)=>{const file=path.join(lanePath(name),'ledgers/ledger.json');const data=JSON.parse(fs.readFileSync(file,'utf8'));Object.assign(data.findings.find(f=>f.fid===fid),patch);fs.writeFileSync(file,JSON.stringify(data));};
    const calls=()=>fs.existsSync(path.join(base,'writer.log')) ? fs.readFileSync(path.join(base,'writer.log'),'utf8').split('\n').filter(Boolean).map(JSON.parse) : [];
    await run({page,context,ledger,finding,touch,calls,base,lanePath,port});
    assert.deepEqual(errors,[]);
  } finally {
    if(browser)await browser.close();
    child.kill('SIGTERM');await new Promise(r=>child.exitCode!==null||child.signalCode!==null?r():child.once('exit',r));
    fs.rmSync(base,{recursive:true,force:true});
  }
}
const until=async(fn,label='condition',ms=10000)=>{const end=Date.now()+ms;let last;while(Date.now()<end){try{if(await fn())return;}catch(e){last=e;}await new Promise(r=>setTimeout(r,50));}throw new Error(`timed out waiting for ${label}${last?`: ${last.message}`:''}`);};
const openAlpha=async page=>{await page.getByRole('link',{name:'Programs',exact:true}).click();await page.locator('#program-select').selectOption('web_bounty/alpha');await page.locator('tr[data-finding-id]').first().waitFor();};
const tableIds=page=>page.locator('tbody tr[data-finding-id]').evaluateAll(rows=>rows.map(r=>r.dataset.findingId));
const expand=async(page,key)=>{if(key.startsWith('class:'))await page.getByRole('button',{name:'By class',exact:true}).click();await page.locator(`[data-breakdown="${key}"]`).click();await page.locator('.drill li[data-finding-id]').first().waitFor();};
const pillNames=menu=>menu.getByRole('menuitemradio').evaluateAll(items=>items.map(i=>[i.textContent.trim(),i.getAttribute('aria-checked'),i.disabled]));
const menuNames=menu=>menu.locator('[role^="menuitem"]').evaluateAll(items=>items.map(i=>i.textContent.trim()));
const active=page=>page.evaluate(()=>document.activeElement?.getAttribute('aria-label') || document.activeElement?.textContent.trim());
const bar=page=>page.getByRole('region',{name:'Selected findings'});

test('severity and submission pills save one finding through the edit and submission paths',{timeout:90000},()=>withBoard('writer',async({page,finding,calls})=>{
  await expand(page,'class:xss');
  // Every drill-down row shows its submission badge as a picker.
  assert.equal(await page.locator('.drill li[data-finding-id]').count(),await page.locator('.drill li[data-finding-id] [data-submission-pick]').count());
  const row=page.locator('li[data-finding-id="A02"]');
  await row.locator('[data-sev-pick]').click();
  const pills=page.getByRole('menu',{name:'Change severity'});
  // Gadget (feat/board-gadget-quick) follows the severities for one finding; it opens the quick gadget form, not a severity write.
  assert.deepEqual(await pillNames(pills),[['Exceptional','false',false],['Critical','false',false],['High','true',false],['Medium','false',false],['Low','false',false],['Info','false',false],['Unknown','false',false],['Gadget','false',false]]);
  assert.equal(await active(page),'High','focus starts on the current value');
  const bg=await page.locator('.pill-popover').evaluate(n=>getComputedStyle(n).backgroundColor);
  assert.match(bg,/^rgb\(/,'the popover is opaque');
  await page.keyboard.press('ArrowRight');assert.equal(await active(page),'Medium');
  await page.keyboard.press('Enter');
  await until(()=>finding('alpha','A02').severity==='MEDIUM','A02 saved as MEDIUM');
  await until(async()=>(await page.locator('li[data-finding-id="A02"] [data-sev-pick]').innerText())==='MEDIUM','row shows MEDIUM');
  assert.deepEqual(calls().at(-1).slice(-4),['--edit-finding','A02','--patch-file',calls().at(-1).at(-1)]);
  // Escape closes the pills and returns focus to the badge.
  await page.locator('li[data-finding-id="A03"] [data-sev-pick]').click();await pills.waitFor();
  await page.keyboard.press('Escape');await pills.waitFor({state:'detached'});
  assert.match(await active(page),/^Severity MEDIUM/);
  // Submission: results need Submitted first.
  const sub=page.locator('li[data-finding-id="A03"] [data-submission-pick]');
  await sub.click();
  const subMenu=page.getByRole('menu',{name:'Submission'});
  assert.deepEqual(await pillNames(subMenu),[['Not submitted','true',false],['Submitted','false',false],['Dropped','false',false],['Valid','false',true],['Duplicate','false',true]]);
  await page.locator('.pill-popover').getByText('Nothing is sent to a platform').waitFor();
  await subMenu.getByRole('menuitemradio',{name:'Submitted',exact:true}).click();
  await until(()=>finding('alpha','A03').submission?.state==='submitted','A03 submitted');
  await until(async()=>/submitted/i.test(await page.locator('li[data-finding-id="A03"] [data-submission-pick]').innerText()),'badge shows submitted');
  await page.locator('li[data-finding-id="A03"] [data-submission-pick]').click();
  await subMenu.getByRole('menuitemradio',{name:'Valid'}).click();
  await until(()=>finding('alpha','A03').submission?.result==='valid','A03 valid');
  const last=calls().at(-1);
  assert.deepEqual(last.slice(last.indexOf('--set-submission')),['--set-submission','A03','--submission-state','submitted','--submission-result','valid']);
}));

test('context menu by right-click and keyboard, navigation items, copy and viewport fit',{timeout:90000},()=>withBoard('writer',async({page})=>{
  await openAlpha(page);
  await page.locator('tr[data-finding-id="A01"] .finding-title').click({button:'right'});
  const menu=page.getByRole('menu',{name:'Actions for Alpha critical idor'});
  await menu.waitFor();
  assert.deepEqual(await menuNames(menu),['Open finding','Open finding in new tab','Go to report','Open report in new tab','Change severity…','Duplicate risk…','Duplicate risk reason…','Change class…','Submission…','Move to Gadgets…','Move to MapStore…','Copy ID','Delete…']);
  assert.equal(await active(page),'Open finding');
  assert.match(await page.locator('.context-menu').evaluate(n=>getComputedStyle(n).backgroundColor),/^rgb\(/);
  await page.keyboard.press('Escape');await menu.waitFor({state:'detached'});
  assert.equal(await active(page),'Select finding A01','focus returns to the row');
  // Copy ID
  await page.locator('tr[data-finding-id="A01"] .finding-title').click({button:'right'});
  await menu.getByRole('menuitem',{name:'Copy ID'}).click();
  await page.getByText('Finding ID copied.').waitFor();
  assert.equal(await page.evaluate(()=>navigator.clipboard.readText()),'A01');
  // Keyboard: Shift+F10 on a focused row, typeahead, pills by keyboard.
  await page.getByRole('checkbox',{name:'Select finding A02'}).focus();
  await page.keyboard.press('Shift+F10');
  const menu2=page.getByRole('menu',{name:'Actions for Alpha high xss'});await menu2.waitFor();
  assert.ok((await menuNames(menu2)).includes('No linked report (see Possible report)'));
  assert.equal(await menu2.getByRole('menuitem',{name:'No linked report (see Possible report)'}).isDisabled(),true);
  await page.keyboard.press('c');assert.equal(await active(page),'Change severity…');
  await page.keyboard.press('Enter');
  const pills=page.getByRole('menu',{name:'Change severity'});await pills.waitFor();
  assert.equal(await active(page),'High');
  await page.keyboard.press('Escape');await pills.waitFor({state:'detached'});
  assert.equal(await active(page),'Select finding A02');
  // The ContextMenu key works too.
  await page.keyboard.press('ContextMenu');await menu2.waitFor();
  await page.keyboard.press('Escape');await menu2.waitFor({state:'detached'});
  // Near the bottom-right corner the menu stays inside the viewport.
  await page.setViewportSize({width:900,height:600});
  // A right-click at the bottom-right corner (dispatched at exact coordinates).
  await page.locator('tr[data-finding-id="A08"] .finding-title').evaluate(n=>n.dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,cancelable:true,clientX:895,clientY:595,button:2})));
  const menu3=page.getByRole('menu',{name:'Actions for Alpha submitted high'});await menu3.waitFor();
  const rect=await page.locator('.context-menu').boundingBox();
  assert.ok(rect.x>=0 && rect.y>=0 && rect.x+rect.width<=900 && rect.y+rect.height<=600,`menu inside viewport: ${JSON.stringify(rect)}`);
  await page.keyboard.press('Escape');
  await page.setViewportSize({width:1360,height:900});
  // Go to report navigates to the linked report.
  await page.locator('tr[data-finding-id="A01"] .finding-title').click({button:'right'});
  await menu.getByRole('menuitem',{name:'Go to report'}).click();
  await until(()=>page.evaluate(()=>location.hash==='#/programs/web_bounty%2Falpha/web/reports/A01%2FREPORT.md'),'report route');
  // Open in new tab uses the real link.
  await page.goBack();await page.locator('tr[data-finding-id]').first().waitFor();
  const popup=await newTab(page.context(),async()=>{await page.locator('tr[data-finding-id="A01"] .finding-title').click({button:'right'});await menu.getByRole('menuitem',{name:'Open finding in new tab'}).click();});
  await until(()=>popup.url().endsWith('#/programs/web_bounty%2Falpha/web/findings/A01'),'new tab url');
  await popup.close();
}));

test('delete archives with confirm and undo; archived hidden by default, shown with the toggle, restored',{timeout:90000},()=>withBoard('writer',async({page,finding,calls})=>{
  // Dashboard counts exclude archived findings.
  const stat=()=>page.locator('.stat').filter({hasText:'findings'}).locator('strong').innerText();
  assert.equal(await stat(),'9');
  // A07 has status archive and A09 the Bounty Core value archived; both are hidden.
  await page.getByText('Archived 2').waitFor();
  await page.getByLabel('Show archived').check();
  assert.equal(await stat(),'11');
  await page.getByLabel('Show archived').uncheck();
  await openAlpha(page);
  assert.deepEqual(await tableIds(page),['A01','A02','A03','A04','A05','A06','A08']);
  const writes=calls().length;
  await page.locator('tr[data-finding-id="A04"] .finding-title').click({button:'right'});
  await page.getByRole('menuitem',{name:'Delete…'}).click();
  const dialog=page.getByRole('dialog',{name:'Delete 1 finding?'});
  await dialog.getByText('hidden from the dashboard and lists. The ledger keeps them').waitFor();
  await dialog.getByRole('button',{name:'Cancel'}).click();
  assert.equal(calls().length,writes,'cancel writes nothing');
  assert.equal(finding('alpha','A04').status,'pending-review');
  await page.locator('tr[data-finding-id="A04"] .finding-title').click({button:'right'});
  await page.getByRole('menuitem',{name:'Delete…'}).click();
  await dialog.getByRole('button',{name:'Delete (archive)'}).click();
  await until(()=>finding('alpha','A04').status==='archive','A04 archived');
  await until(async()=>!(await tableIds(page)).includes('A04'),'A04 hidden');
  const toast=page.locator('.toast').filter({hasText:'Archived 1 of 1 finding'});
  await toast.getByRole('button',{name:'Undo'}).click();
  // Undo writes back the exact previous status, a Bounty Core value.
  await until(()=>finding('alpha','A04').status==='pending-review','A04 restored by undo');
  await until(async()=>(await tableIds(page)).includes('A04'),'A04 visible again');
  // Toggle shows archived findings (archive and archived) and persists.
  await page.getByText('Archived 2').waitFor();
  await page.getByLabel('Show archived').check();
  await until(async()=>(await tableIds(page)).includes('A07') && (await tableIds(page)).includes('A09'),'A07 and A09 shown');
  await page.reload();await page.locator('tr[data-finding-id]').first().waitFor();
  assert.ok((await tableIds(page)).includes('A07'),'toggle persists');
  // Restore: nothing is stored for A07 (archived outside the Board), so Previous status falls back to confirmed, with a note.
  await page.locator('tr[data-finding-id="A07"] .finding-title').click({button:'right'});
  const menu=page.getByRole('menu',{name:'Actions for Alpha archived info'});
  assert.deepEqual(await menuNames(menu),['Open finding','Open finding in new tab','No linked report','Open report in new tab','Copy ID','Restore…','Delete permanently…']);
  await menu.getByRole('menuitem',{name:'Restore…'}).click();
  const pills=page.getByRole('menu',{name:'Restore as'});
  await page.locator('.pill-popover').getByText('No previous status is stored for this finding; Previous status restores it as confirmed.').waitFor();
  assert.deepEqual(await pills.getByRole('menuitemradio').evaluateAll(b=>b.map(x=>x.textContent.trim())),['Previous status','raw','confirmed','active','pending-review','dormant','novel','complete']);
  await pills.getByRole('menuitemradio',{name:'Previous status'}).click();
  await until(()=>finding('alpha','A07').status==='confirmed','A07 restored as confirmed');
  await page.locator('.toast').filter({hasText:'1 had no stored previous status and was restored as confirmed.'}).waitFor();
  // Archive here, restore from another device (a fresh browser context): the server remembers pending-review.
  await page.locator('tr[data-finding-id="A04"] .finding-title').click({button:'right'});
  await page.getByRole('menuitem',{name:'Delete…'}).click();
  await dialog.getByRole('button',{name:'Delete (archive)'}).click();
  await until(()=>finding('alpha','A04').status==='archive','A04 archived again');
  const other=await page.context().browser().newContext({viewport:{width:1360,height:900}});
  try {
    await other.addInitScript(()=>{try{localStorage.setItem('bounty-board-show-unconfirmed','true');}catch{}});
    const page2=await other.newPage();page2.setDefaultTimeout(10000);
    await page2.goto(page.url());await page2.locator('tr[data-finding-id]').first().waitFor();
    await page2.getByLabel('Show archived').check();
    await page2.locator('tr[data-finding-id="A04"] .finding-title').click({button:'right'});
    await page2.getByRole('menuitem',{name:'Restore…'}).click();
    await page2.locator('.pill-popover').getByText('Previous status restores the status each finding had when the Board archived it.').waitFor();
    await page2.getByRole('menu',{name:'Restore as'}).getByRole('menuitemradio',{name:'Previous status'}).click();
    await until(()=>finding('alpha','A04').status==='pending-review','A04 restored to pending-review from another device');
  } finally {await other.close();}
}));

test('shift-click range, ctrl-click, select all and Escape; drill-down select all',{timeout:90000},()=>withBoard('writer',async({page})=>{
  await expand(page,'class:xss');
  await page.getByRole('button',{name:'Select all 4'}).click();
  await bar(page).getByText('4 selected').waitFor();
  await page.keyboard.press('Escape');
  await until(async()=>await bar(page).isHidden(),'bar hidden');
  await openAlpha(page);
  const check=id=>page.getByRole('checkbox',{name:`Select finding ${id}`});
  await check('A01').click();
  await check('A04').click({modifiers:['Shift']});
  await bar(page).getByText('4 selected').waitFor();
  for(const id of ['A01','A02','A03','A04'])assert.equal(await check(id).isChecked(),true,id);
  assert.equal(await check('A05').isChecked(),false);
  await page.locator('tr[data-finding-id="A06"] .finding-title').click({modifiers:['Control']});
  await bar(page).getByText('5 selected').waitFor();
  // Space toggles the focused checkbox.
  await check('A08').focus();await page.keyboard.press('Space');
  await bar(page).getByText('6 selected').waitFor();
  await bar(page).getByRole('button',{name:'Select all (7)'}).click();
  await bar(page).getByText('7 selected').waitFor();
  // Shift+click a selected checkbox clears a range.
  await check('A02').click();
  await check('A05').click({modifiers:['Shift']});
  await bar(page).getByText('3 selected').waitFor();
  await page.keyboard.press('Escape');
  await until(async()=>await bar(page).isHidden(),'bar hidden after Escape');
  assert.equal(await page.locator('.row-select:checked').count(),0);
  // Filter-bar select all.
  await page.getByRole('button',{name:'Select all',exact:true}).click();
  await bar(page).getByText('7 selected').waitFor();
  await bar(page).getByRole('button',{name:'Clear'}).click();
  await until(async()=>await bar(page).isHidden(),'cleared');
}));

test('bulk severity and bulk class report a stale item, keep it selected, save the rest, then undo',{timeout:120000},()=>withBoard('writer',async({page,finding,touch})=>{
  await openAlpha(page);
  const check=id=>page.getByRole('checkbox',{name:`Select finding ${id}`});
  await check('A02').click();await check('A04').click({modifiers:['Shift']});
  await bar(page).getByText('3 selected').waitFor();
  touch('alpha','A03',{title:'Alpha medium xss (edited elsewhere)'});
  await bar(page).getByRole('button',{name:'Change severity'}).click();
  const pills=page.getByRole('menu',{name:'Change severity for 3 findings'});
  assert.deepEqual((await pillNames(pills)).map(p=>p[1]),['false','false','false','false','false','false','false'],'mixed values: none marked');
  await pills.getByRole('menuitemradio',{name:'Info'}).click();
  const status=bar(page).getByRole('status');
  await status.getByText('Severity set to Info for 2 of 3 findings.').waitFor();
  await status.getByText(/A03 changed since it was loaded \(stale\)/).waitFor();
  assert.equal(finding('alpha','A02').severity,'INFO');
  assert.equal(finding('alpha','A04').severity,'INFO');
  assert.equal(finding('alpha','A03').severity,'MEDIUM','stale item not overwritten');
  await bar(page).getByText('1 selected').waitFor();
  assert.equal(await check('A03').isChecked(),true,'failed item stays selected');
  // Retry after the refresh succeeds.
  await bar(page).getByRole('button',{name:'Change severity'}).click();
  await page.getByRole('menu',{name:'Change severity'}).getByRole('menuitemradio',{name:'Info'}).click();
  await until(()=>finding('alpha','A03').severity==='INFO','A03 retried');
  // Bulk class with one stale item, then Undo restores the others.
  await until(async()=>await bar(page).getByRole('button',{name:'Change severity'}).isHidden(),'selection cleared after success');
  await check('A02').click();await check('A04').click({modifiers:['Shift']});
  await bar(page).getByText('3 selected').waitFor();
  touch('alpha','A02',{title:'Alpha high xss (edited elsewhere)'});
  await bar(page).getByRole('button',{name:'Change class'}).click();
  const dialog=page.getByRole('dialog',{name:'Change class: 3 findings'});
  await dialog.getByRole('combobox',{name:'Class'}).fill('csrf');
  await dialog.getByText('New class; it will be created on save.').waitFor();
  await dialog.getByRole('button',{name:'Save class'}).click();
  await status.getByText('Class set to csrf for 2 of 3 findings.').waitFor();
  await status.getByText(/A02 changed since it was loaded/).waitFor();
  assert.deepEqual(['A02','A03','A04'].map(id=>finding('alpha',id).class_name),['xss','csrf','csrf']);
  await bar(page).getByRole('button',{name:'Undo'}).click();
  await until(()=>finding('alpha','A03').class_name==='xss' && finding('alpha','A04').class_name==='ssrf','undo restored classes');
  assert.equal(finding('alpha','A02').class_name,'xss');
}));

test('drag selected rows onto a class row and one row onto a severity row',{timeout:90000},()=>withBoard('writer',async({page,finding})=>{
  await expand(page,'class:xss');
  await page.getByRole('checkbox',{name:'Select finding A02'}).click();
  await page.getByRole('checkbox',{name:'Select finding A03'}).click();
  const source=page.locator('li[data-finding-id="A02"] a.link-button');
  const target=page.locator('.breakdown-row[data-class-name="idor"]');
  // A manual pointer drag cannot reach a row outside the viewport: put the target
  // row mid-screen first, clear of the sticky header (the dashboard's recon card
  // moves the classes panel down).
  await target.evaluate(n=>n.scrollIntoView({block:'center'}));
  await source.hover();await page.mouse.down();
  const t=await target.boundingBox();
  for(let i=0;i<5;i++)await page.mouse.move(t.x+20+i*10,t.y+t.height/2,{steps:3});
  await until(async()=>(await page.locator('.drop-preview').count())===1,'drop preview');
  assert.equal(await page.locator('.drop-preview').innerText(),'Set class to idor for 2 findings. You will confirm first.');
  assert.equal(await target.evaluate(n=>n.classList.contains('drop-active')),true);
  await page.mouse.up();
  const dialog=page.getByRole('dialog',{name:'Set class to idor for 2 findings?'});
  await dialog.getByRole('button',{name:'Set class to idor'}).click();
  await until(()=>finding('alpha','A02').class_name==='idor' && finding('alpha','A03').class_name==='idor','classes moved');
  // A single row needs no confirm.
  await page.locator('li[data-finding-id="B01"]').waitFor();
  await page.locator('li[data-finding-id="B01"] a.link-button').dragTo(page.locator('.breakdown-row[data-breakdown="sev:low"]'));
  await until(()=>finding('beta','B01').severity==='LOW','B01 severity');
}));

test('writer disabled: pickers, context menu and selection bar are disabled with a hint',{timeout:60000},()=>withBoard('readonly',async({page,calls})=>{
  await expand(page,'class:xss');
  await page.locator('li[data-finding-id="A02"] [data-sev-pick]').click();
  const pills=page.getByRole('menu',{name:'Change severity'});
  assert.ok((await pillNames(pills)).every(p=>p[2]===true));
  await page.locator('.pill-popover').getByText('Editing is off: the backend has not enabled the BBH writer.').waitFor();
  await page.keyboard.press('Escape');
  await page.locator('li[data-finding-id="A02"] a.link-button').click({button:'right'});
  const menu=page.getByRole('menu',{name:'Actions for Alpha high xss'});
  await menu.getByText('Editing is off: the backend has not enabled the BBH writer.').waitFor();
  for(const name of ['Change severity…','Duplicate risk…','Duplicate risk reason…','Change class…','Submission…','Move to Gadgets…','Delete…'])assert.equal(await menu.getByRole('menuitem',{name}).isDisabled(),true,name);
  assert.equal(await menu.getByRole('menuitem',{name:'Open finding',exact:true}).isDisabled(),false);
  await page.keyboard.press('Escape');
  await page.getByRole('checkbox',{name:'Select finding A02'}).click();
  for(const name of ['Change severity','Change class','Submission','Delete'])assert.equal(await bar(page).getByRole('button',{name,exact:true}).isDisabled(),true,name);
  await bar(page).getByText('Editing is off').waitFor();
  assert.deepEqual(calls(),[]);
}));

test('report markers, template placeholders, archive then delete permanently',{timeout:120000},()=>withBoard('writer',async({page,finding,ledger,calls,lanePath})=>{
  // The dashboard groups the raw template severity and labels it.
  await page.locator('.breakdown-row[data-breakdown="sev:raw:LOW|MEDIUM|HIGH|CRITICAL"]').getByText('Template placeholder').waitFor();
  await openAlpha(page);
  const row=id=>page.locator(`tr[data-finding-id="${id}"]`);
  assert.equal(await row('A01').locator('.report-ref').count(),1);
  assert.equal(await row('A01').locator('.report-missing, .possible-report').count(),0);
  assert.match(await row('A02').locator('.report-missing').getAttribute('data-tip'),/no report_path/);
  assert.equal(await row('A02').locator('.possible-report').getAttribute('href'),'#/programs/web_bounty%2Falpha/web/reports/drafts%2FA02-notes.md');
  assert.match(await row('A02').locator('.possible-report').getAttribute('aria-label'),/unlinked/);
  assert.match(await row('A03').locator('.report-missing').getAttribute('data-tip'),/missing or moved/);
  assert.equal(await row('A04').locator('.possible-report').count(),0,'no partial ID matches');
  // The generated evidence file is linked as Evidence (real anchor), after any possible report.
  assert.equal(await row('A04').locator('.evidence-report').getAttribute('href'),'#/programs/web_bounty%2Falpha/web/reports/A04%2FEVIDENCE.md');
  assert.match(await row('A04').locator('.evidence-report').getAttribute('aria-label'),/^Evidence: A04\/EVIDENCE\.md$/);
  assert.equal(await row('A02').locator('.evidence-report').count(),0);
  await row('A02').locator('.report-missing').focus();
  await page.getByRole('tooltip').getByText(/no report_path/).waitFor();
  // Focus that has to scroll to its target still shows the tooltip.
  const size=page.viewportSize();await page.setViewportSize({width:size.width,height:480});
  await page.evaluate(()=>{document.activeElement.blur();scrollTo(0,0);});await page.getByRole('tooltip').waitFor({state:'detached'});
  await row('A02').locator('.report-missing').focus();
  await page.getByRole('tooltip').getByText(/no report_path/).waitFor();
  assert.ok(await page.evaluate(()=>scrollY>0),'the focus scrolled');
  await page.setViewportSize(size);
  assert.equal(await row('A05').locator('.placeholder-badge').innerText(),'Template placeholder');
  assert.equal(await row('A06').locator('.placeholder-badge').count(),1);
  assert.equal(await row('A04').locator('.placeholder-badge').count(),0);
  // Possible report is a real link.
  await row('A02').locator('.possible-report').click();
  await until(()=>page.evaluate(()=>location.hash.endsWith('reports/drafts%2FA02-notes.md')),'possible report route');
  await page.goBack();await row('A05').waitFor();
  // Step 1: select the placeholders and delete (archive).
  await page.getByRole('button',{name:'Select template placeholders (2)'}).click();
  await bar(page).getByText('2 selected').waitFor();
  await bar(page).getByRole('button',{name:'Delete',exact:true}).click();
  await page.getByRole('dialog',{name:'Delete 2 findings?'}).getByRole('button',{name:'Delete (archive)'}).click();
  await until(()=>finding('alpha','A05').status==='archive' && finding('alpha','A06').status==='archive','placeholders archived');
  await until(async()=>(await row('A05').count())===0,'placeholders hidden');
  // Step 2: show archived, select them again and delete permanently.
  await page.getByLabel('Show archived').check();
  await page.getByRole('button',{name:'Select template placeholders (2)'}).click();
  await bar(page).getByRole('button',{name:'Delete permanently'}).click();
  const dialog=page.getByRole('dialog',{name:'Permanently delete 2 findings?'});
  await dialog.getByText('Delete permanently removes the 2 findings and their generated report files. It cannot be undone.').waitFor();
  await dialog.getByText('Archive is how to keep something recoverable.').waitFor();
  await dialog.getByRole('button',{name:'Delete permanently'}).click();
  await bar(page).getByRole('status').getByText('Permanently deleted 2 of 2 findings.').waitFor();
  assert.deepEqual(ledger('alpha').map(f=>f.fid),['A01','A02','A03','A04','A07','A08','A09']);
  assert.equal(fs.existsSync(path.join(lanePath('alpha'),'reports/A05/REPORT.md')),false,'generated report deleted');
  assert.equal(fs.existsSync(path.join(lanePath('alpha'),'reports/drafts/A02-notes.md')),true);
  assert.deepEqual(calls().filter(c=>c.includes('--delete-finding')).map(c=>c.slice(c.indexOf('--delete-finding'))),[['--delete-finding','A05','--actor','bounty-board'],['--delete-finding','A06','--actor','bounty-board']]);
  assert.equal(await bar(page).getByRole('button',{name:'Undo'}).count(),0,'no undo for permanent delete');
  await until(async()=>(await row('A05').count())===0,'deleted rows gone');
  // A non-archived finding cannot be deleted permanently from the UI.
  await page.locator('tr[data-finding-id="A01"] .finding-title').click({button:'right'});
  assert.equal(await page.getByRole('menuitem',{name:/permanently/}).count(),0);
  await page.keyboard.press('Escape');
}));

test('without the BBH delete feature, archived rows offer Restore but no permanent delete',{timeout:60000},()=>withBoard('nodelete',async({page})=>{
  await openAlpha(page);
  await page.getByLabel('Show archived').check();
  await page.getByRole('checkbox',{name:'Select finding A07'}).click();
  await bar(page).getByRole('button',{name:'Restore'}).waitFor();
  assert.equal(await bar(page).getByRole('button',{name:/permanently/}).count(),0);
  await page.locator('tr[data-finding-id="A07"] .finding-title').click({button:'right'});
  assert.equal(await page.getByRole('menuitem',{name:/permanently/}).count(),0);
}));


test('Findings table severity uses the pills with full keyboard support',{timeout:90000},()=>withBoard('writer',async({page,finding})=>{
  await openAlpha(page);
  const trigger=page.getByLabel('severity for Alpha high xss');
  assert.equal(await trigger.getAttribute('value'),'HIGH');
  await trigger.focus();await page.keyboard.press('Enter');
  const pills=page.getByRole('menu',{name:'Change severity for Alpha high xss'});await pills.waitFor();
  assert.deepEqual(await pillNames(pills),[['Exceptional','false',false],['Critical','false',false],['High','true',false],['Medium','false',false],['Low','false',false],['Info','false',false],['Unknown','false',false],['N/A','false',true],['Gadget','false',false]]);
  assert.equal(await pills.getByRole('menuitemradio',{name:'Info'}).getAttribute('title'),'Informational (INFO)');
  assert.equal(await active(page),'High');
  await page.keyboard.press('Escape');await pills.waitFor({state:'detached'});
  assert.match(await active(page),/^severity for Alpha high xss/,'focus returns to the trigger');
  await page.keyboard.press('Space');await pills.waitFor();
  await page.keyboard.press('ArrowRight');assert.equal(await active(page),'Medium');
  await page.keyboard.press('Enter');
  await until(()=>finding('alpha','A02').severity==='MEDIUM','A02 saved from the table');
  await until(async()=>(await page.getByLabel('severity for Alpha high xss').getAttribute('value'))==='MEDIUM','table shows MEDIUM');
  assert.equal(await page.locator('tr[data-finding-id="A02"] [data-metadata="severity"] .sev').getAttribute('data-sev'),'medium');
}));

test('table severity pills are disabled without the writer',{timeout:60000},()=>withBoard('readonly',async({page})=>{
  await openAlpha(page);
  assert.equal(await page.getByLabel('severity for Alpha high xss').isDisabled(),true);
}));

test('submission pills: one click, ledger-only note shown once per browser',{timeout:60000},()=>withBoard('writer',async({page,finding})=>{
  await openAlpha(page);
  const note='Records state in the ledger only. Nothing is sent to a platform.';
  await page.locator('tr[data-finding-id="A02"] [data-submission-pick]').click();
  await page.locator('.pill-popover').getByText(note).waitFor();
  await page.getByRole('menu',{name:'Submission'}).getByRole('menuitemradio',{name:'Dropped'}).click();
  await until(()=>finding('alpha','A02').submission?.state==='dropped','A02 dropped without a confirmation step');
  await page.locator('tr[data-finding-id="A03"] [data-submission-pick]').click();
  await page.getByRole('menu',{name:'Submission'}).waitFor();
  assert.equal(await page.locator('.pill-popover').getByText(note).count(),0,'note shown once');
  await page.keyboard.press('Escape');
}));

test('permanent delete: archived is set to archive first; BBH refusal reason and warnings are shown',{timeout:120000},()=>withBoard('writer',async({page,finding,ledger,calls,base})=>{
  await openAlpha(page);
  await page.getByLabel('Show archived').check();
  await page.locator('tr[data-finding-id="A09"] .finding-title').click({button:'right'});
  await page.getByRole('menuitem',{name:'Delete permanently…'}).click();
  const dialog=page.getByRole('dialog',{name:'Permanently delete 1 finding?'});
  await dialog.getByText('Delete permanently removes the finding and its generated report files. It cannot be undone.').waitFor();
  await dialog.getByText('It is marked archived; the Board first sets archive, then deletes.').waitFor();
  await dialog.getByRole('button',{name:'Delete permanently'}).click();
  await until(()=>!ledger('alpha').some(f=>f.fid==='A09'),'A09 deleted');
  const mine=calls().filter(c=>c.includes('A09'));
  assert.equal(mine.length,2);
  assert.ok(mine[0].includes('--edit-finding'),'archive set first through the edit path');
  assert.deepEqual(mine[1].slice(mine[1].indexOf('--delete-finding')),['--delete-finding','A09','--actor','bounty-board']);
  // BBH refuses the highest FID of a prefix: the reason is shown plainly and the finding stays selected.
  fs.writeFileSync(path.join(base,'mode'),'delete-highest');
  await page.getByRole('checkbox',{name:'Select finding A07'}).click();
  await bar(page).getByRole('button',{name:'Delete permanently'}).click();
  await page.getByRole('dialog',{name:'Permanently delete 1 finding?'}).getByRole('button',{name:'Delete permanently'}).click();
  await bar(page).getByRole('status').getByText(/A07 BBH refused: refusing to delete A07: it is the highest FID of its prefix; delete it after a newer finding exists/).waitFor();
  assert.equal(finding('alpha','A07').status,'archive');
  await bar(page).getByText('1 selected').waitFor();
  // Exit 3: deleted, with a non-blocking warning notice.
  fs.writeFileSync(path.join(base,'mode'),'delete-warn');
  await bar(page).getByRole('button',{name:'Delete permanently'}).click();
  await page.getByRole('dialog',{name:'Permanently delete 1 finding?'}).getByRole('button',{name:'Delete permanently'}).click();
  await page.locator('.toast.warning').filter({hasText:'BBH warnings: A07: could not delete reports/notes.md (kept)'}).waitFor();
  assert.equal(ledger('alpha').some(f=>f.fid==='A07'),false);
}));
