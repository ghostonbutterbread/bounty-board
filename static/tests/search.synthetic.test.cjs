const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const os=require('node:os');
const {spawn}=require('node:child_process');
const {chromium}=require('playwright');

const repo=path.resolve(__dirname,'../..');
async function withBoard(run){
  const root=fs.mkdtempSync(path.join(process.env.TMPDIR||os.tmpdir(),'bb-search-'));
  const child=spawn('python3',['-u','tests/search_browser_fixture.py',root],{cwd:repo,env:{...process.env,PYTHONPATH:repo},stdio:['ignore','pipe','inherit']});
  let browser;
  try {
    const port=await new Promise((resolve,reject)=>{child.once('error',reject);child.once('exit',code=>reject(Error(`fixture exited ${code}`)));child.stdout.once('data',d=>resolve(Number(String(d).trim())));});
    browser=await chromium.launch({headless:true,executablePath:process.env.CHROME_BIN,args:['--no-sandbox','--disable-dev-shm-usage','--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1']});
    const context=await browser.newContext({viewport:{width:1280,height:800}});
    await context.route('**/*',route=>new URL(route.request().url()).hostname==='127.0.0.1'?route.continue():route.abort());
    const page=await context.newPage();
    const errors=[];page.on('pageerror',e=>errors.push(String(e)));page.on('dialog',d=>{errors.push('dialog:'+d.message());d.dismiss();});
    await page.goto(`http://127.0.0.1:${port}`);
    await page.waitForSelector('#global-search-field');
    await page.waitForSelector('[data-open-program]');
    await run({page,root,errors,base:`http://127.0.0.1:${port}`});
    assert.deepEqual(errors,[]);
  } finally {
    if(browser)await browser.close();
    child.kill('SIGTERM');await new Promise(r=>child.exitCode!==null||child.signalCode!==null?r():child.once('exit',r));
    fs.rmSync(root,{recursive:true,force:true});
  }
}
const palette=page=>page.locator('.search-dialog');
async function openPalette(page,query){
  await page.keyboard.press('Control+K');
  await palette(page).waitFor();
  assert.equal(await page.evaluate(()=>document.activeElement.id),'global-search-input');
  if(query){await page.keyboard.type(query);await page.locator(`.search-results[data-results-for=${JSON.stringify(query.trim().replace(/\s+/g,' ').toLowerCase()===query?query:query)}]`).waitFor();await page.locator('.search-item').first().waitFor();}
}

test('palette keyboard flow: open, move, select a finding, open its report',{timeout:60000},async()=>{
  await withBoard(async({page})=>{
    await page.getByRole('button',{name:'Refresh'}).focus();
    await openPalette(page,'xss');
    assert.deepEqual(await page.locator('.search-group-title').allTextContents(),['Findings','Reports']);
    const first=page.locator('.search-item').first();
    assert.equal(await first.getAttribute('aria-selected'),'true');
    assert.match(await first.textContent(),/Stored XSS in profile bio/);
    assert.match(await first.textContent(),/HIGH/);
    assert.equal(await page.locator('.search-mark').first().textContent(),'XSS');
    await page.keyboard.press('ArrowDown');
    assert.equal(await page.locator('.search-item').nth(1).getAttribute('aria-selected'),'true');
    await page.keyboard.press('ArrowUp');
    assert.equal(await page.locator('#global-search-input').getAttribute('aria-activedescendant'),'global-search-option-0');
    // Enter goes to the finding's report, not to the findings list.
    await page.keyboard.press('Enter');
    await palette(page).waitFor({state:'hidden'});
    await page.waitForFunction(()=>document.querySelector('#report-select')?.value==='confirmed/xss-profile.md');
    assert.equal(await page.locator('[data-section="reports"]').getAttribute('aria-current'),'page');
    assert.match(await page.locator('.search-followup').innerText(),/^Report for finding AC-1\./);
    // Shift+Enter shows it in the findings list.
    await openPalette(page,'xss');
    assert.match(await page.locator('.search-item').first().locator('.search-other').getAttribute('href'),/\/findings\/AC-1$/);
    await page.keyboard.press('Shift+Enter');
    await palette(page).waitFor({state:'hidden'});
    assert.equal(await page.locator('#breadcrumb').textContent(),'Programs');
    assert.equal(await page.locator('#program-select').inputValue(),'web_bounty/acme');
    assert.equal(await page.locator('#lane-select').inputValue(),'web');
    const row=page.locator('tr[data-finding-id="AC-1"]');
    await row.waitFor();
    await page.waitForFunction(()=>document.querySelector('tr[data-finding-id="AC-1"]')?.classList.contains('highlight'));
    // Integrated navigation: the result updated the URL hash and history.
    assert.match(page.url(),/#\/programs\/web_bounty%2Facme\/web\/findings$/);
    await page.locator('.search-followup').getByRole('button',{name:'Open report'}).click();
    assert.equal(await page.locator('#report-select').inputValue(),'confirmed/xss-profile.md');
    assert.equal(await page.locator('[data-section="reports"]').getAttribute('aria-current'),'page');
    assert.match(page.url(),/\/reports\//);
    await page.goBack();
    await page.waitForFunction(()=>document.querySelector('[data-section="findings"]')?.getAttribute('aria-current')==='page');
    await page.goBack();
    await page.waitForFunction(()=>document.querySelector('[data-section="reports"]')?.getAttribute('aria-current')==='page');
    await page.goBack();
    await page.waitForFunction(()=>document.querySelector('#breadcrumb')?.textContent==='Dashboard');
  });
});

test('inline topbar field opens the palette on pointer focus and on typing',{timeout:60000},async()=>{
  await withBoard(async({page})=>{
    const field=page.locator('#global-search-field');
    assert.equal(await page.locator('#global-search-host').count(),1);
    // Pointer focus opens the palette; Esc returns to the field without reopening.
    await field.click();
    await palette(page).waitFor();
    assert.equal(await page.evaluate(()=>document.activeElement.id),'global-search-input');
    assert.equal(await field.getAttribute('aria-expanded'),'true');
    await page.keyboard.press('Escape');
    await palette(page).waitFor({state:'hidden'});
    assert.equal(await page.evaluate(()=>document.activeElement.id),'global-search-field');
    assert.equal(await palette(page).isHidden(),true,'keyboard focus alone does not reopen');
    // Typing in the field opens the palette seeded with the text.
    await page.keyboard.type('xss');
    await palette(page).waitFor();
    assert.equal(await page.locator('#global-search-input').inputValue(),'xss');
    await page.locator('.search-results[data-results-for="xss"]').waitFor();
    assert.equal(await field.inputValue(),'');
    await page.keyboard.press('Escape');
  });
});

test('selecting a report opens Reports on it and offers the owning finding',{timeout:60000},async()=>{
  await withBoard(async({page})=>{
    await openPalette(page,'zebra');
    assert.deepEqual(await page.locator('.search-group-title').allTextContents(),['Reports']);
    await page.keyboard.press('Enter');
    await page.waitForSelector('#report-select');
    assert.equal(await page.locator('#report-select').inputValue(),'raw/unowned.md');
    await openPalette(page,'profile xss');
    await page.locator('.search-item').filter({hasText:'confirmed/xss-profile.md'}).click();
    await page.waitForFunction(()=>document.querySelector('#report-select')?.value==='confirmed/xss-profile.md');
    await page.locator('.search-followup').getByRole('button',{name:'Show finding'}).click();
    await page.waitForFunction(()=>document.querySelector('tr[data-finding-id="AC-1"]')?.classList.contains('highlight'));
  });
});

test('palette is safe, restores focus on Esc, leaves an editor intact, keeps recents and program jumps',{timeout:60000},async()=>{
  await withBoard(async({page})=>{
    // Report text is rendered as text: the snippet contains markup that must stay inert.
    await openPalette(page,'onerror');
    assert.match(await page.locator('.search-snippet').first().textContent(),/<img src=x onerror=alert\(1\)>/);
    assert.equal(await palette(page).locator('img').count(),0);
    await page.keyboard.press('Escape');
    await palette(page).waitFor({state:'hidden'});
    // Esc restores the previously focused control.
    await page.getByRole('button',{name:'Refresh'}).focus();
    await openPalette(page);
    await page.keyboard.press('Escape');
    assert.equal(await page.evaluate(()=>document.activeElement.id),'refresh');
    // Typing in the editor is not disturbed; the shortcut opens, Esc returns to the editor.
    await page.locator('[data-open-program]').first().click();
    await page.locator('#lane-select').selectOption('web');
    await page.locator('[data-section="reports"]').click();
    await page.locator('.CodeMirror textarea').focus();
    await page.keyboard.type('draft text');
    await openPalette(page);
    await page.keyboard.press('Escape');
    assert.equal(await page.evaluate(()=>!!document.activeElement.closest('.CodeMirror')),true);
    assert.match(await page.evaluate(()=>document.querySelector('.CodeMirror').CodeMirror.getValue()),/draft text/);
    // Recent search shown after use; program jump from an empty query.
    await openPalette(page,'redirect');
    await page.keyboard.press('Shift+Enter');
    await page.waitForFunction(()=>document.querySelector('tr[data-finding-id="AC-3"]')?.classList.contains('highlight'));
    await openPalette(page);
    assert.ok((await page.locator('.search-group-title').allTextContents()).includes('Recent searches'));
    assert.ok((await page.locator('.search-item').allTextContents()).some(t=>t.startsWith('redirect')));
    await page.keyboard.type('globex');
    await page.locator('.search-results[data-results-for="globex"]').waitFor();
    await page.keyboard.press('Enter');
    await page.waitForFunction(()=>document.querySelector('#program-select')?.value==='web_bounty/globex');
    assert.equal(await page.locator('#lane-select').inputValue(),'web');
    // Jump list for an empty query.
    await openPalette(page);
    await page.locator('.search-item').filter({hasText:'initech'}).first().click();
    await page.waitForFunction(()=>document.querySelector('#program-select')?.value==='binaries/initech');
  });
});

test('Enter opens a report, not a program that only starts with the typed word',{timeout:60000},async()=>{
  await withBoard(async({page})=>{
    let name='profilelab';
    await page.route('**/api/search?q=prof*',async route=>{
      const response=await route.fetch(), data=await response.json();
      data.results.programs=[{kind:'program',id:'web_bounty/globex',name,family:'web_bounty',lanes:['web'],finding_count:0,report_count:0,score:80,title_ranges:[],target:{program:'web_bounty/globex',section:'findings'}}];
      await route.fulfill({response,json:data});
    });
    const groups=()=>page.locator('.search-group-title').allTextContents();
    await openPalette(page,'profile');
    assert.deepEqual(await groups(),['Findings','Reports','Programs']);
    await page.keyboard.press('Enter');
    await page.waitForFunction(()=>document.querySelector('#report-select')?.value==='confirmed/xss-profile.md');
    // The start of the name that no title has as a word, and the full name, still lead to the program.
    await openPalette(page,'prof');
    assert.equal((await groups())[0],'Programs');
    await page.keyboard.press('Escape');
    name='profile';
    await openPalette(page,'profile');
    assert.equal((await groups())[0],'Programs');
    await page.keyboard.press('Enter');
    await page.waitForFunction(()=>document.querySelector('#program-select')?.value==='web_bounty/globex');
  });
});

test('Enter before the answer opens what is typed, never the last search',{timeout:60000},async()=>{
  await withBoard(async({page})=>{
    await openPalette(page,'zebra');await page.keyboard.press('Enter');
    await page.waitForFunction(()=>document.querySelector('#report-select')?.value==='raw/unowned.md');
    let answer;const gate=new Promise(r=>{answer=r;});
    const hold=async route=>{await gate;await route.continue();};
    await page.route('**/api/search?q=pro*',hold);
    await openPalette(page);
    assert.match(await page.locator('.search-item').first().textContent(),/^zebra/,'the last search is first in the empty palette');
    await page.keyboard.type('profile');
    assert.equal(await page.locator('.search-item').count(),0,'recent searches leave the list with the first letter');
    await page.keyboard.press('Enter');
    await page.waitForTimeout(200);
    assert.equal(await page.locator('#global-search-input').inputValue(),'profile');
    assert.equal(await page.locator('.search-status').textContent(),'Searching…');
    answer();
    await palette(page).waitFor({state:'hidden'});
    await page.waitForFunction(()=>document.querySelector('#report-select')?.value==='confirmed/xss-profile.md');
    // Typing on after an early Enter takes it back.
    await page.unroute('**/api/search?q=pro*',hold);
    let late;const second=new Promise(r=>{late=r;});
    await page.route('**/api/search?q=zeb&*',async route=>{await second;await route.continue().catch(()=>{});});
    await openPalette(page);
    await page.keyboard.type('zeb');await page.keyboard.press('Enter');await page.keyboard.type('ra');late();
    await page.locator('.search-results[data-results-for="zebra"]').waitFor();
    await page.waitForTimeout(200);
    assert.equal(await palette(page).isVisible(),true);
  });
});

test('while the index is being built: Enter waits for the best match, the picked row stays, and it keeps asking',{timeout:60000},async()=>{
  await withBoard(async({page})=>{
    let state='empty',asked=0;
    await page.route('**/api/search?q=xss*',async route=>{
      const response=await route.fetch(),body=await response.json();asked++;
      if(state!=='done')body.index_state='building';
      if(state==='empty')body.results={programs:[],findings:[],reports:[]};
      await route.fulfill({response,json:body});
    });
    await page.clock.install();
    const again=async()=>{const n=asked;await page.clock.fastForward(1600);for(let i=0;i<100&&asked===n;i++)await new Promise(r=>setTimeout(r,20));assert.ok(asked>n,`asked again after ${n}`);};
    await page.keyboard.press('Control+K');await palette(page).waitFor();
    await page.keyboard.type('xss');await page.clock.fastForward(100);
    await page.locator('.search-results').getByText('Indexing…').waitFor();
    for(let i=0;i<18;i++)await again();   // it used to stop after 15
    state='some';await again();
    await page.locator('.search-item').nth(1).waitFor();
    // A row picked with the arrows stays picked when the list is asked for again.
    await page.keyboard.press('ArrowDown');
    await again();await page.waitForTimeout(100);
    assert.equal(await page.locator('.search-item').nth(1).getAttribute('aria-selected'),'true');
    // Enter with nothing to open yet: it opens when the index is done.
    state='empty';await again();
    await page.locator('.search-results').getByText('Indexing…').waitFor();
    await page.keyboard.press('Enter');
    await page.locator('.search-status').getByText('The best match opens when it is done').waitFor();
    assert.equal(await page.locator('#global-search-input').inputValue(),'xss');
    state='some';await again();await page.waitForTimeout(100);
    assert.equal(await palette(page).isVisible(),true,'a half-read index does not decide');
    state='done';await again();
    await page.waitForFunction(()=>document.querySelector('#report-select')?.value==='confirmed/xss-profile.md');
  });
});

test('screenshot of the palette on synthetic data',{timeout:60000},async()=>{
  await withBoard(async({page})=>{
    await openPalette(page,'xss');
    await page.waitForTimeout(150);
    const out=path.join(process.env.SEARCH_SHOTS||os.tmpdir(),'search-palette.png');
    fs.mkdirSync(path.dirname(out),{recursive:true});
    await page.screenshot({path:out});
  });
});

test('going back to a query shows its answer without asking again; a reopened palette asks',{timeout:60000},async()=>{
  await withBoard(async({page})=>{
    const asked=[];
    page.on('request',r=>{const u=new URL(r.url());if(u.pathname==='/api/search'&&u.searchParams.get('q'))asked.push(u.searchParams.get('q'));});
    await openPalette(page,'xss');
    await page.keyboard.type('zz');
    await page.locator('.search-results[data-results-for="xsszz"]').waitFor();
    const before=asked.length;
    await page.keyboard.press('Backspace');await page.keyboard.press('Backspace');
    await page.locator('.search-results[data-results-for="xss"]').waitFor();
    await page.locator('.search-item').first().waitFor();
    assert.equal(asked.slice(before).filter(q=>q==='xss').length,0,`asked again: ${asked}`);
    await page.keyboard.press('Escape');
    const closed=asked.length;
    await openPalette(page,'xss');
    assert.ok(asked.slice(closed).includes('xss'),'a new palette reads the index again');
  });
});
