// Report artifacts panel on a synthetic fixture (tests/report_artifacts_fixture.py).
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const os=require('node:os');
const {spawn}=require('node:child_process');
const {chromium}=require('playwright');

const repo=path.resolve(__dirname,'../..');
const shots=process.env.ARTIFACT_SCREENSHOT_DIR;

async function withBoard(mode,fn){
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'ba-'));
  const child=spawn('python3',['-u','tests/report_artifacts_fixture.py',dir,mode],{cwd:repo,env:{...process.env,PYTHONPATH:repo},stdio:['ignore','pipe','inherit']});
  let browser;
  try {
    const port=await new Promise((resolve,reject)=>{child.once('error',reject);child.once('exit',code=>reject(Error(`fixture exited ${code}`)));child.stdout.once('data',data=>resolve(Number(String(data).trim())));});
    browser=await chromium.launch({headless:true,executablePath:process.env.CHROME_BIN,args:['--no-sandbox','--disable-dev-shm-usage','--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1','--autoplay-policy=no-user-gesture-required']});
    const context=await browser.newContext({acceptDownloads:true,viewport:{width:1280,height:1400}});
    await context.route('**/*',route=>new URL(route.request().url()).hostname==='127.0.0.1' ? route.continue() : route.abort());
    const page=await context.newPage();
    const errors=[];page.on('pageerror',e=>errors.push(String(e)));
    await fn({page,context,base:`http://127.0.0.1:${port}`,lane:path.join(dir,'root/web_bounty/alpha/web'),errors});
  } finally {
    if(browser)await browser.close();
    child.kill('SIGTERM');await new Promise(resolve=>child.exitCode!==null||child.signalCode!==null?resolve():child.once('exit',resolve));
    fs.rmSync(dir,{recursive:true,force:true});
  }
}

async function openReport(page,base,report){
  await page.goto(base);
  await page.getByRole('button',{name:'Open workspace'}).click();
  await page.getByRole('link',{name:'Reports',exact:true}).click();
  await page.locator('#report-select').selectOption(report);
  await page.locator(`#report-artifacts-host[data-path="${report}"] .artifact-row`).first().waitFor({timeout:10000});
}

test('non-live report view lists, previews and downloads artifacts safely',{timeout:60000},async()=>{
  await withBoard('plain',async({page,base,lane,errors})=>{
    await openReport(page,base,'F1/REPORT.md');
    const host=page.locator('#report-artifacts-host');
    assert.equal(await host.getAttribute('data-program'),'alpha');
    assert.match(await host.locator('h3').textContent(),/Artifacts \(11\)/);
    const rows=await host.locator('.artifact-row').evaluateAll(rs=>rs.map(r=>r.dataset.artifact));
    for(const name of ['reports/F1/poc/demo.mp4','reports/F1/poc/exploit.py','reports/F1/poc/payload.js','reports/F1/evidence/screenshot.png','reports/F1/evidence/diagram.svg','reports/F1/evidence/page.html','evidence/F1-replay.js'])assert.ok(rows.includes(name),name);
    assert.ok(!rows.some(r=>/REPORT\.md|_meta|\.hidden|escape|pycache/.test(r)));
    // Groups and link reasons.
    assert.deepEqual(await host.locator('.artifact-group').evaluateAll(gs=>gs.map(g=>g.dataset.category)),['video','image','code','data','capture']);
    assert.match(await host.locator('[data-artifact="reports/F1/poc/demo.mp4"] .artifact-reason').textContent(),/Report folder: report_dir of finding F1; Linked from report: poc\/demo\.mp4/);
    assert.match(await host.locator('[data-artifact="evidence/F1-replay.js"] .artifact-reason').textContent(),/Finding field: poc of finding F1/);
    assert.match(await host.locator('[data-artifact="evidence/F1-replay.js"] .artifact-meta').textContent(),/Outside the report folder/);
    assert.doesNotMatch(await host.locator('[data-artifact="reports/F1/poc/exploit.py"] .artifact-meta').textContent(),/Outside/);
    // Sensitive: badge and no preview button.
    const har=host.locator('[data-artifact="reports/F1/evidence/capture.har"]');
    assert.equal(await har.locator('.artifact-badge').count(),1);
    assert.equal(await har.locator('[data-artifact-preview]').count(),0);
    assert.equal(await page.locator('#report-artifacts-host video, #report-artifacts-host img, #report-artifacts-host pre').count(),0,'no automatic previews');

    // Text preview uses textContent: script markup stays text.
    await host.locator('[data-artifact-preview="reports/F1/evidence/page.html"]').click();
    const pre=host.locator('[data-artifact="reports/F1/evidence/page.html"] pre');
    await pre.waitFor();
    assert.match(await pre.textContent(),/<script>window\.htmlRan=1<\/script>/);
    assert.equal(await host.locator('[data-artifact="reports/F1/evidence/page.html"] script').count(),0);
    await host.locator('[data-artifact-preview="reports/F1/evidence/diagram.svg"]').click();
    await host.locator('[data-artifact="reports/F1/evidence/diagram.svg"] pre').waitFor();
    assert.equal(await host.locator('[data-artifact="reports/F1/evidence/diagram.svg"] svg, [data-artifact="reports/F1/evidence/diagram.svg"] img').count(),0);
    // Long text is capped.
    await host.locator('[data-artifact-preview="reports/F1/evidence/notes.txt"]').click();
    await host.getByText(/Showing the first 64 KB of/).waitFor();
    const notesLength=await host.locator('[data-artifact="reports/F1/evidence/notes.txt"] pre').evaluate(p=>p.textContent.length);
    assert.equal(notesLength,64*1024);
    assert.doesNotMatch(await host.locator('[data-artifact="reports/F1/evidence/notes.txt"] .artifact-preview').textContent(),/null/);
    // Image and video previews through the media endpoint.
    await host.locator('[data-artifact-preview="reports/F1/evidence/screenshot.png"]').click();
    const img=host.locator('[data-artifact="reports/F1/evidence/screenshot.png"] img');
    await page.waitForFunction(()=>document.querySelector('[data-artifact="reports/F1/evidence/screenshot.png"] img')?.naturalWidth===24);
    assert.match(await img.getAttribute('src'),/^\/api\/report-artifact-media\?/);
    await host.locator('[data-artifact-preview="reports/F1/poc/demo.mp4"]').click();
    await page.waitForFunction(()=>document.querySelector('[data-artifact="reports/F1/poc/demo.mp4"] video')?.readyState>=1,null,{timeout:10000});
    assert.equal(await host.locator('[data-artifact-preview="reports/F1/poc/demo.mp4"]').getAttribute('aria-expanded'),'true');
    await page.evaluate(()=>window.scrollTo(0,document.querySelector('#report-artifacts-host').offsetTop-20));
    if(shots){
      fs.mkdirSync(shots,{recursive:true});await page.locator('#report-artifacts-host').screenshot({path:path.join(shots,'report-artifacts-panel.png')});
      await page.locator('#theme').selectOption('dark');
      await host.locator('[data-artifact="reports/F1/poc/demo.mp4"] video').waitFor();
      await page.locator('#report-artifacts-host').screenshot({path:path.join(shots,'report-artifacts-panel-dark.png')});
      await page.locator('#theme').selectOption('light');
    }

    // SVG, HTML and JS download rather than render; nothing executed.
    for(const [artifact,file] of [['reports/F1/evidence/diagram.svg','diagram.svg'],['reports/F1/evidence/page.html','page.html'],['reports/F1/poc/payload.js','payload.js'],['reports/F1/poc/exploit.py','exploit.py'],['reports/F1/poc/demo.mp4','demo.mp4']]){
      const [download]=await Promise.all([page.waitForEvent('download'),host.locator(`[data-artifact-download="${artifact}"]`).click()]);
      assert.equal(download.suggestedFilename(),file);
      assert.deepEqual(fs.readFileSync(await download.path()),fs.readFileSync(path.join(lane,artifact)),artifact);
    }
    assert.equal(await page.evaluate(()=>[window.svgRan,window.htmlRan].filter(Boolean).length),0);
    // Navigating straight to the SVG or HTML URL does not render it either.
    const direct=await page.context().newPage();
    const [download]=await Promise.all([direct.waitForEvent('download'),direct.goto(`${base}/api/report-artifact?family=web_bounty&program=alpha&lane=web&path=F1%2FREPORT.md&artifact=reports%2FF1%2Fevidence%2Fpage.html`).catch(()=>null)]);
    assert.equal(download.suggestedFilename(),'page.html');
    await direct.close();
    // Download all.
    const [zip]=await Promise.all([page.waitForEvent('download'),host.locator('[data-artifacts-zip]').click()]);
    assert.equal(zip.suggestedFilename(),'F1-artifacts.zip');
    assert.equal(fs.readFileSync(await zip.path()).subarray(0,2).toString(),'PK');

    // The editor keeps working and keeps its draft while the panel is open.
    await page.locator('.CodeMirror textarea').focus();
    await page.keyboard.press('Control+End');await page.keyboard.insertText('\nlocal draft line');
    assert.match(await page.locator('#report-preview').textContent(),/local draft line/);
    await host.locator('[data-artifact="reports/F1/poc/demo.mp4"] video').waitFor();
    assert.equal(await host.locator('[data-artifact-preview="reports/F1/evidence/page.html"]').getAttribute('aria-expanded'),'true','open previews survive re-render');

    // Selecting another report swaps the list; a flat shared folder shows only its links.
    await page.locator('#report-select').selectOption('findings/confirmed/F2 - HIGH - sample.md');
    await page.locator('#report-artifacts-host[data-path="findings/confirmed/F2 - HIGH - sample.md"] .artifact-row').waitFor();
    assert.deepEqual(await host.locator('.artifact-row').evaluateAll(rs=>rs.map(r=>r.dataset.artifact)),['reports/findings/confirmed/F2-log.txt']);
    await host.getByText(/shared with other findings/).waitFor();
    await page.locator('#report-select').selectOption('findings/confirmed/F3 - LOW - other.md');
    await page.locator('#report-artifacts-host[data-path="findings/confirmed/F3 - LOW - other.md"]').getByText('No artifacts found for this report.').waitFor();
    // Back to F1: draft retained.
    await page.locator('#report-select').selectOption('F1/REPORT.md');
    await page.locator('#report-artifacts-host[data-path="F1/REPORT.md"] .artifact-row').first().waitFor();
    assert.match(await page.locator('#report-preview').textContent(),/local draft line/);

    // Refresh picks up a new file.
    fs.writeFileSync(path.join(lane,'reports/F1/poc/added.py'),'print(2)\n');
    await host.locator('[data-artifacts-refresh]').click();
    await host.locator('[data-artifact="reports/F1/poc/added.py"]').waitFor();
    assert.equal(await page.getByRole('button',{name:'Refresh'}).count(),1,'global Refresh stays unique');
    assert.deepEqual(errors,[]);
  });
});

test('live report view mounts the artifacts panel and handles unavailable reports',{timeout:45000},async()=>{
  await withBoard('live',async({page,base,errors})=>{
    await openReport(page,base,'F1/REPORT.md');
    assert.equal(await page.locator('#live-report-host').count(),1);
    assert.match(await page.locator('#report-artifacts-host h3').textContent(),/Artifacts \(11\)/);
    await page.route('**/api/report-artifacts?*',route=>route.fulfill({status:404,contentType:'application/json',body:'{"error":"artifact_not_found_or_unavailable"}'}));
    // A failed reload says so on the button and keeps the list that was there.
    await page.locator('[data-artifacts-refresh]').click();
    await page.locator('[data-artifacts-refresh]').getByText('Reload failed').waitFor();
    assert.match(await page.locator('#report-artifacts-host h3').textContent(),/Artifacts \(11\)/);
    // Without a list to keep, the panel says it.
    await page.locator('#report-select').selectOption('findings/confirmed/F2 - HIGH - sample.md');
    await page.getByText('The artifact list failed to load for this report. Reload the list to retry.').waitFor();
    assert.equal(await page.locator('[data-poc-download]').getAttribute('aria-disabled'),'true');
    assert.deepEqual(errors,[]);
  });
});

test('Reload list keeps the page, open previews, a playing video and the focus where they are',{timeout:60000},async()=>{
  await withBoard('live',async({page,base,lane,errors})=>{
    await page.setViewportSize({width:1000,height:560});
    await openReport(page,base,'F1/REPORT.md');
    const host=page.locator('#report-artifacts-host'), button=host.locator('[data-artifacts-refresh]');
    await host.locator('[data-artifact-preview="reports/F1/evidence/notes.txt"]').click();
    await host.getByText(/Showing the first 64 KB of/).waitFor();
    await host.locator('[data-artifact-preview="reports/F1/poc/demo.mp4"]').click();
    await page.waitForFunction(()=>document.querySelector('[data-artifact="reports/F1/poc/demo.mp4"] video')?.readyState>=1);
    await page.evaluate(()=>{document.querySelector('[data-artifact="reports/F1/evidence/notes.txt"] pre').scrollTop=300;window.__video=document.querySelector('[data-artifact="reports/F1/poc/demo.mp4"] video');window.__video.loop=true;window.__video.muted=true;return window.__video.play();});
    const place=artifact=>page.evaluate(a=>({row:Math.round(document.querySelector(`[data-artifact="${a}"]`).getBoundingClientRect().top),page:Math.round(scrollY),pre:document.querySelector('[data-artifact="reports/F1/evidence/notes.txt"] pre').scrollTop,playing:document.contains(window.__video)&&!window.__video.paused}),artifact);
    const slow=async route=>{await new Promise(r=>setTimeout(r,400));await route.continue().catch(()=>{});};   // the 4 s poll can be under way when it is taken off
    // Reload with the button at the top of the window, and with a row further down in view.
    for(const [top,artifact] of [['[data-artifacts-refresh]','reports/F1/poc/demo.mp4'],['[data-artifact="reports/F1/evidence/notes.txt"]','reports/F1/evidence/notes.txt']]){
      await page.locator(top).first().evaluate(el=>scrollTo(0,el.getBoundingClientRect().top+scrollY-120));
      const before=await place(artifact);
      assert.ok(before.page>0,'scrolled');
      await page.route('**/api/report-artifacts?*',slow);
      await button.evaluate(el=>{el.focus({preventScroll:true});el.click();});
      await page.waitForTimeout(150);
      assert.equal(await button.getAttribute('aria-busy'),'true');
      assert.deepEqual(await place(artifact),before,'nothing moves while it reads');
      await button.getByText('Up to date').waitFor();
      assert.deepEqual(await place(artifact),before,'nor when nothing changed');
      assert.ok(await button.evaluate(el=>document.activeElement===el),'focus stays');
      await page.unroute('**/api/report-artifacts?*',slow);
    }
    // New files above the reader: the row being read stays where it is, and is not rebuilt.
    const before=await place('reports/F1/evidence/notes.txt');
    for(const name of ['a1.py','a2.py','a3.py'])fs.writeFileSync(path.join(lane,'reports/F1/poc',name),'print(1)\n');
    await button.evaluate(el=>el.click());
    await host.locator('[data-artifact="reports/F1/poc/a3.py"]').waitFor();
    const after=await place('reports/F1/evidence/notes.txt');
    assert.ok(Math.abs(after.row-before.row)<=1,`row moved from ${before.row} to ${after.row}`);
    assert.deepEqual([after.pre,after.playing],[before.pre,true]);
    // The file being read changed: its preview shows the new text and the row stays.
    fs.writeFileSync(path.join(lane,'reports/F1/evidence/notes.txt'),'new notes\n');
    await button.evaluate(el=>el.click());
    await page.waitForFunction(()=>document.querySelector('[data-artifact="reports/F1/evidence/notes.txt"] pre')?.textContent==='new notes\n');
    assert.ok(Math.abs((await place('reports/F1/evidence/notes.txt')).row-before.row)<=1);
    assert.deepEqual(errors,[]);
  });
});

test('Download PoC: one file as itself, more as a zip, and a reason when there is none',{timeout:60000},async()=>{
  await withBoard('live',async({page,base,lane,errors})=>{
    await openReport(page,base,'F1/REPORT.md');
    const button=page.locator('.live-bar-actions [data-poc-download]');
    await page.locator('[data-poc-download][aria-disabled="false"]').waitFor();
    assert.equal(await page.locator('[data-poc-download]').count(),1);
    assert.match(await button.getAttribute('title'),/^Download F1-replay\.js \(/,'the file the finding records');
    const download=async()=>(await Promise.all([page.waitForEvent('download'),button.click()]))[0];
    let got=await download();
    assert.equal(got.suggestedFilename(),'F1-replay.js');
    assert.deepEqual(fs.readFileSync(await got.path()),fs.readFileSync(path.join(lane,'evidence/F1-replay.js')));
    if(shots)await page.locator('.live-bar').screenshot({path:path.join(shots,'download-poc.png')});
    // Without a recorded one: the files in poc/, without the recording next to them.
    const ledger=path.join(lane,'ledgers/ledger.json'), data=JSON.parse(fs.readFileSync(ledger,'utf8'));
    for(const finding of data.findings)delete finding.poc;
    fs.writeFileSync(ledger,JSON.stringify(data));
    await page.waitForFunction(()=>/2 files as a zip: exploit\.py, payload\.js/.test(document.querySelector('[data-poc-download]').title),null,{timeout:12000});
    got=await download();
    assert.equal(got.suggestedFilename(),'F1-poc.zip');
    const names=require('node:child_process').execFileSync('python3',['-c','import sys,zipfile;print(" ".join(zipfile.ZipFile(sys.argv[1]).namelist()))',await got.path()],{encoding:'utf8'}).trim();
    assert.equal(names,'F1-poc/exploit.py F1-poc/payload.js');
    // None at all.
    await page.locator('#report-select').selectOption('findings/confirmed/F2 - HIGH - sample.md');
    await page.waitForFunction(()=>/^No PoC file in this report/.test(document.querySelector('[data-poc-download]').title));
    assert.equal(await button.getAttribute('aria-disabled'),'true');
    assert.equal(await button.getAttribute('href'),null);
    assert.deepEqual(errors,[]);
  });
});

test('artifact list refreshes by itself when files are added, changed or removed',{timeout:60000},async()=>{
  await withBoard('live',async({page,base,lane,errors})=>{
    await openReport(page,base,'F1/REPORT.md');
    const host=page.locator('#report-artifacts-host');
    assert.match(await host.locator('h3').textContent(),/Artifacts \(11\)/);
    let lists=0;page.on('request',r=>{if(r.url().includes('/api/report-artifacts?'))lists++;});
    // An agent drops a new PoC file into the report folder: no reload needed.
    fs.writeFileSync(path.join(lane,'reports/F1/poc/new-exploit.sh'),'echo synthetic\n');
    const added=host.locator('[data-artifact="reports/F1/poc/new-exploit.sh"]');
    await added.waitFor({timeout:12000});
    assert.match(await host.locator('h3').textContent(),/Artifacts \(12\)/);
    assert.ok(await added.evaluate(r=>r.classList.contains('artifact-new')),'new file is highlighted');
    assert.equal(await added.locator('.artifact-new-badge').textContent(),'New');
    // An open text preview follows the file's new content.
    await host.locator('[data-artifact-preview="reports/F1/poc/exploit.py"]').click();
    await host.locator('[data-artifact="reports/F1/poc/exploit.py"] pre').waitFor();
    fs.writeFileSync(path.join(lane,'reports/F1/poc/exploit.py'),'print("improved synthetic proof")\n');
    await page.waitForFunction(()=>document.querySelector('[data-artifact="reports/F1/poc/exploit.py"] pre')?.textContent.includes('improved'),null,{timeout:12000});
    // Removal is picked up too.
    fs.unlinkSync(path.join(lane,'reports/F1/poc/new-exploit.sh'));
    await added.waitFor({state:'detached',timeout:12000});
    assert.match(await host.locator('h3').textContent(),/Artifacts \(11\)/);
    // Quiet refresh: no loading flash and polling stops while the tab is hidden.
    assert.ok(lists>=3,`polled ${lists} times`);
    await page.evaluate(()=>{Object.defineProperty(document,'visibilityState',{configurable:true,get:()=>'hidden'});document.dispatchEvent(new Event('visibilitychange'));});
    const hiddenStart=lists;await page.waitForTimeout(9000);
    assert.equal(lists,hiddenStart,'no refresh while the tab is hidden');
    assert.deepEqual(errors,[]);
  });
});
