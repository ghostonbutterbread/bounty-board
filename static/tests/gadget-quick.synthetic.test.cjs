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
  assert.equal(calls().length,0,'Enter with a missing field writes nothing');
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
  // Several selected findings: no Gadget choice (one finding at a time).
  await page.getByLabel('severity for Alpha critical').click();
  assert.equal(await page.locator('.pill-popover [data-value="gadget:move"]').count(),1);
  await page.keyboard.press('Escape');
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
  await dialog.getByRole('button',{name:'Full form…'}).click();
  const full=page.getByRole('dialog',{name:'Move to Gadgets: Alpha high'});await full.waitFor();
  assert.equal(await full.getByLabel('Also set the finding status to archive').isChecked(),true,'gadget moves archive by default');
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
