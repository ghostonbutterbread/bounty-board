// Quick gadget (feat/board-gadget-quick): "Gadget" in the severity picker and
// Recent report rows dropped on the sidebar's Gadgets link, in real Chromium
// against a synthetic root and the fake BBH writer of the ledger-actions tests.
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const os=require('node:os');
const {spawn}=require('node:child_process');
const {chromium}=require('playwright');

const repo=path.resolve(__dirname,'../..');
const shots=process.env.GADGET_SCREENSHOTS || '';
const snap=async(page,name)=>{if(shots){fs.mkdirSync(shots,{recursive:true});await page.screenshot({path:path.join(shots,name)});}};

async function withBoard(run){
  const base=fs.mkdtempSync(path.join(os.tmpdir(),'gadget-quick-'));
  const child=spawn('python3',['-u','tests/ledger_actions_browser_fixture.py',base,'writer'],{cwd:repo,env:{...process.env,GADGET_REPORTS:'1',PYTHONPATH:`${repo}:${repo}/tests`},stdio:['ignore','pipe','inherit']});
  let browser;
  try {
    const port=await new Promise((resolve,reject)=>{child.once('error',reject);child.once('exit',code=>reject(Error(`fixture exited ${code}`)));child.stdout.once('data',d=>resolve(Number(String(d).trim())));});
    browser=await chromium.launch({headless:true,executablePath:process.env.CHROME_BIN,args:['--no-sandbox','--disable-dev-shm-usage','--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1']});
    const context=await browser.newContext({viewport:{width:1360,height:900}});
    await context.route('**/*',route=>new URL(route.request().url()).hostname==='127.0.0.1' ? route.continue() : route.abort());
    await context.addInitScript(()=>{try{localStorage.setItem('bounty-board-show-unconfirmed','true');}catch{}});
    const page=await context.newPage();page.setDefaultTimeout(10000);
    const errors=[];page.on('pageerror',e=>errors.push(String(e)));
    await page.goto(`http://127.0.0.1:${port}`);
    const ledger=name=>JSON.parse(fs.readFileSync(path.join(base,'data/web_bounty',name,'web/ledgers/ledger.json'),'utf8')).findings;
    const mapEntries=name=>fs.readFileSync(path.join(base,'data/web_bounty',name,'web/recon/maps/map.jsonl'),'utf8').split('\n').filter(Boolean).map(JSON.parse);
    const calls=()=>fs.existsSync(path.join(base,'writer.log')) ? fs.readFileSync(path.join(base,'writer.log'),'utf8').split('\n').filter(Boolean).map(JSON.parse) : [];
    await run({page,ledger,mapEntries,calls});
    assert.deepEqual(errors,[]);
  } finally {
    if(browser)await browser.close();
    child.kill('SIGTERM');await new Promise(r=>child.exitCode!==null||child.signalCode!==null?r():child.once('exit',r));
    fs.rmSync(base,{recursive:true,force:true});
  }
}
const openAlpha=async page=>{await page.getByRole('link',{name:'Programs',exact:true}).click();await page.locator('#program-select').selectOption('web_bounty/alpha');await page.locator('tr[data-finding-id]').first().waitFor();};

test('severity picker: Gadget opens the quick form, Enter saves, the finding is archived',{timeout:60000},()=>withBoard(async({page,ledger,mapEntries,calls})=>{
  const posts=[];page.on('request',r=>{if(r.method()==='POST' && r.url().includes('/api/finding/reclassify'))posts.push(r.url());});
  await openAlpha(page);
  await page.getByLabel('severity for Alpha high').click();
  const pill=page.locator('.pill-popover [data-value="gadget:move"]');
  assert.equal((await pill.innerText()).trim(),'Gadget');
  assert.equal(await pill.isDisabled(),false);
  await page.locator('.pill-popover').getByText('Not a bug on its own?').waitFor();
  await snap(page,'severity-picker.png');
  await pill.click();
  const dialog=page.getByRole('dialog',{name:'Make a gadget: Alpha high'});await dialog.waitFor();
  assert.equal(await dialog.getByLabel('Grants').inputValue(),'Alpha high');
  assert.equal(await dialog.getByLabel('Crosses',{exact:true}).inputValue(),'client->server-side fetch');
  assert.equal(await dialog.getByLabel('Chain status').inputValue(),'deferred');
  assert.equal(await page.evaluate(()=>document.activeElement?.id),'ledger-cap-requires');
  assert.equal(await dialog.getByLabel(/Archive the finding/).isChecked(),true);
  assert.equal(await dialog.getByLabel('Surface').isVisible(),false,'surface folds away under More fields');
  const confirm=dialog.getByRole('button',{name:'Make gadget'});
  assert.equal(await confirm.isDisabled(),true);
  await dialog.getByText(/Fill in: requires\./).waitFor();
  await page.keyboard.press('Enter');
  await page.waitForTimeout(200);
  assert.deepEqual(posts,[],'Enter with a missing field sends nothing');
  assert.equal(await dialog.isVisible(),true);
  await page.keyboard.type('an internal URL the server will fetch');
  await snap(page,'quick-form.png');
  await page.keyboard.press('Enter');
  await page.getByText(/D05 is now a gadget: recon\/maps\/ssrf\/_surface\/.+\. The finding was archived\./).waitFor();
  assert.equal(await dialog.isVisible(),false);
  const entry=mapEntries('alpha')[0];
  assert.deepEqual(entry.tags,['finding-d05','from-ledger','gadget']);
  assert.equal(entry.title,'Alpha high');
  const finding=ledger('alpha').find(f=>f.fid==='D05');
  assert.equal(finding.status,'archive');assert.equal(finding.severity,'HIGH');
  assert.deepEqual(calls().map(c=>c[0]),['agents/map_store.py','agents/manual_hunter.py']);
  assert.equal(posts.length,1);
  // Another finding's picker offers Gadget too; several selected findings get none (one gadget at a time).
  await page.getByLabel('severity for Alpha critical').click();
  assert.equal(await page.locator('.pill-popover [data-value="gadget:move"]').count(),1);
  await page.keyboard.press('Escape');
  await page.locator('tr[data-finding-id="D02"] input[type=checkbox]').check();
  await page.locator('tr[data-finding-id="D03"] input[type=checkbox]').check();
  await page.locator('[data-bulk="severity"]').click();
  await page.locator('.pill-popover [data-value="CRITICAL"]').waitFor();
  assert.equal(await page.locator('.pill-popover [data-value="gadget:move"]').count(),0);
  await page.keyboard.press('Escape');
}));

test('a Recent copy of a finding (lane not loaded) keeps its class: surface and crosses come from it',{timeout:60000},()=>withBoard(async({page})=>{
  await openAlpha(page);
  // The shape recent-reports.js hands over before the lane's findings load: class is {raw, category, ...}.
  await page.evaluate(()=>window.BoardLedgerActions.openQuickGadget({program:{id:'web_bounty/alpha',name:'alpha',family:'web_bounty'},lane:{name:'web',findings:[]},
    row:{id:'D05',title:'x'.repeat(260),class:{raw:'ssrf',category:'ssrf',label:'SSRF'},metadata_revision:'a'.repeat(64)}}));
  const dialog=page.getByRole('dialog',{name:/^Make a gadget: x+/});await dialog.waitFor();
  await dialog.getByText('More fields: title, surface, tier, chain watch, crosses detail, tags, note').click();
  assert.equal(await dialog.getByLabel('Surface').inputValue(),'ssrf');
  assert.equal(await dialog.getByLabel('Crosses',{exact:true}).inputValue(),'client->server-side fetch');
  assert.equal((await dialog.getByLabel('Title').inputValue()).length,200,'titles are cut to the 200 characters BBH accepts');
  assert.match(await dialog.locator('#ledger-move-preview').innerText(),/class ssrf;/);
  await dialog.getByRole('button',{name:'Close'}).click();
  // A loaded row whose class was just changed inline: row.class is current, class_name is not.
  await page.evaluate(()=>window.BoardLedgerActions.openQuickGadget({program:{id:'web_bounty/alpha',name:'alpha',family:'web_bounty'},lane:{name:'web',findings:[]},
    row:{id:'D05',title:'Alpha high',class:'idor',class_name:'ssrf',class_category:'ssrf',metadata_revision:'a'.repeat(64)}}));
  const again=page.getByRole('dialog',{name:'Make a gadget: Alpha high'});await again.waitFor();
  assert.equal(await again.getByLabel('Crosses',{exact:true}).inputValue(),"user->another user's object");
  await again.getByText(/^More fields/).click();
  assert.equal(await again.getByLabel('Surface').inputValue(),'idor');
  // Full form… carries every field typed in the quick form, folded ones too.
  await again.getByLabel('Extra tags').fill('chain-a');
  await again.getByLabel('Chain watch').fill('a second bug on login');
  await again.getByLabel('Gadget tier').selectOption('residual');
  await again.getByLabel('Disclosed by').fill('allowlist on fetch host');
  await again.getByRole('button',{name:'Full form…'}).click();
  const full=page.getByRole('dialog',{name:'Move to Gadgets: Alpha high'});await full.waitFor();
  assert.deepEqual([await full.getByLabel('Extra tags').inputValue(),await full.getByLabel('Chain watch').inputValue(),await full.getByLabel('Gadget tier').inputValue(),await full.getByLabel('Disclosed by').inputValue()],
    ['chain-a','a second bug on login','residual','allowlist on fetch host']);
  await full.getByRole('button',{name:'Close'}).click();
}));

test('drag a Recent reports row onto the sidebar Gadgets link; Full form switches dialogs',{timeout:60000},()=>withBoard(async({page,ledger,mapEntries,calls})=>{
  await page.getByRole('link',{name:'Recent reports',exact:true}).click();
  const row=page.locator('#recent-reports-host [data-recent-row][data-recent-drag]').filter({hasText:'D05'}).first();
  await row.waitFor();
  assert.equal(await page.locator('#recent-reports-host [data-recent-row]:not([data-recent-drag])').count(),0,'every listed report here has a finding');
  const gadgets=page.locator('.sidebar a[data-view="primitives"]');
  assert.equal(await gadgets.getAttribute('data-drop-target'),'gadgets');
  await row.dragTo(gadgets,{sourcePosition:{x:40,y:10}});
  const dialog=page.getByRole('dialog',{name:'Make a gadget: Alpha high'});await dialog.waitFor();
  await dialog.getByLabel('Requires',{exact:true}).fill('typed before switching');
  await dialog.getByRole('button',{name:'Full form…'}).click();
  const full=page.getByRole('dialog',{name:'Move to Gadgets: Alpha high'});await full.waitFor();
  assert.equal(await full.getByLabel('Also set the finding status to archive').isChecked(),true,'gadget moves archive by default');
  assert.equal(await full.getByLabel('Requires',{exact:true}).inputValue(),'typed before switching','the full form keeps what was typed');
  await full.getByRole('button',{name:'Close'}).click();
  await row.dragTo(gadgets,{sourcePosition:{x:40,y:10}});
  await dialog.waitFor();
  await dialog.getByLabel('Requires',{exact:true}).fill('a victim on the internal network');
  await dialog.getByLabel(/Archive the finding/).uncheck();
  await dialog.getByRole('button',{name:'Make gadget'}).click();
  await page.getByText(/D05 is now a gadget: recon\/maps\/ssrf\/_surface\/[^ ]+\.$/).waitFor();
  assert.deepEqual(mapEntries('alpha')[0].tags,['finding-d05','from-ledger','gadget']);
  assert.notEqual(ledger('alpha').find(f=>f.fid==='D05').status,'archive');
  assert.deepEqual(calls().map(c=>c[0]),['agents/map_store.py','agents/manual_hunter.py']);
  // Dropping a row elsewhere does nothing.
  await row.dragTo(page.locator('.sidebar a[data-view="hunt"]'),{sourcePosition:{x:40,y:10}});
  assert.equal(await page.getByRole('dialog').count(),0);
}));
