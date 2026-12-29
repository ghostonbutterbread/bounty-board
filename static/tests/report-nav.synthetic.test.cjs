// Report navigation and live view (feat/board-report-nav), on synthetic fixtures only:
// the sticky report bar, Edit / Split / Preview, double-click to edit, Back to report,
// live updates through a stream that dies silently, and the in-place Refresh.
// Fixtures: tests/report_agent_browser_fixture.py (Board + terminal service with the
// test-only local backend and the fake agent CLI) and tests/live_browser_fixture.py.
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const net=require('node:net');
const path=require('node:path');
const os=require('node:os');
const {spawn}=require('node:child_process');
const {chromium}=require('playwright');

const repo=path.resolve(__dirname,'../..');
const shots=process.env.REPORT_NAV_SCREENSHOT_DIR;
const D1='D1-sqli-login/example-com-sqli-D1.md', D10='D10-xss/example-com-xss-D10.md';
const LAUNCH={headless:true,executablePath:process.env.CHROME_BIN,args:['--no-sandbox','--disable-dev-shm-usage','--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1']};

async function stopChild(child){
  if(child.exitCode!==null||child.signalCode!==null)return;
  const done=new Promise(resolve=>child.once('exit',resolve));child.kill('SIGTERM');await done;
}
async function newPage(browser,viewport={width:1440,height:900}){
  const context=await browser.newContext({viewport});
  await context.route('**/*',route=>new URL(route.request().url()).hostname==='127.0.0.1'?route.continue():route.abort());
  const page=await context.newPage();
  page.errors=[];page.on('pageerror',e=>page.errors.push(String(e)));
  page.setDefaultTimeout(15000);
  return page;
}
// Board + terminal service + fake agent; D1 gets a long tail so the report scrolls.
async function withAgentFixture(mode,fn){
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'rn-'));
  const child=spawn('python3',['-u','tests/report_agent_browser_fixture.py',dir,mode],{cwd:repo,env:{...process.env,PYTHONPATH:repo},stdio:['ignore','pipe','inherit']});
  let browser;
  try {
    const info=await new Promise((resolve,reject)=>{child.once('error',reject);child.once('exit',code=>reject(Error(`fixture exited ${code}`)));let buf='';child.stdout.on('data',d=>{buf+=d;if(buf.includes('\n'))resolve(JSON.parse(buf.split('\n')[0]));});});
    const file=path.join(info.lane,'reports',D1);
    let tail='\n## Details\n\n';
    for(let i=1;i<=60;i++)tail+=`Paragraph ${i} explains step ${i} with token${i} and **bold** text.\n\n`+(i%20===0?`\`\`\`bash\necho block-${i}\n\`\`\`\n\n`:'');
    fs.appendFileSync(file,tail);
    browser=await chromium.launch(LAUNCH);
    await fn({...info,base:`http://127.0.0.1:${info.port}`,file,dir,page:viewport=>newPage(browser,viewport)});
  } finally {
    if(browser)await browser.close();
    await stopChild(child);
    fs.rmSync(dir,{recursive:true,force:true});
  }
}
async function openReport(page,base,{report=D1,live=true}={}){
  await page.goto(base);
  await page.getByRole('button',{name:'Open workspace'}).click();
  await page.getByRole('link',{name:'Reports',exact:true}).click();
  await page.locator('#report-select').selectOption(report);
  if(live)await page.locator('[data-live-status]').filter({hasText:/^(Saved|Read-only)$/}).waitFor({timeout:20000});
}
const mode=(page,view)=>page.locator(`#live-report-host [data-live-mode="${view}"]`);
const pressed=page=>page.evaluate(()=>[...document.querySelectorAll('#live-report-host [data-live-mode]')].filter(b=>b.getAttribute('aria-pressed')==='true').map(b=>b.dataset.liveMode));
const rect=(page,selector)=>page.evaluate(s=>{const r=document.querySelector(s)?.getBoundingClientRect();return r?{top:r.top,bottom:r.bottom,left:r.left,right:r.right,width:r.width,height:r.height}:null;},selector);
const cmEval=(page,fn,arg)=>page.evaluate(([source,a])=>{const cm=document.querySelector('#live-report-host .CodeMirror').CodeMirror;return new Function('cm','a',`return (${source})(cm,a);`)(cm,a);},[fn.toString(),arg]);
// Each control's center is on screen and not covered by anything else.
const reachable=(page,selectors)=>page.evaluate(list=>list.map(s=>{const el=document.querySelector(s);if(!el)return `${s}: missing`;const r=el.getBoundingClientRect();
  if(r.top<0||r.bottom>innerHeight)return `${s}: off screen ${r.top}..${r.bottom}`;const hit=document.elementFromPoint(r.left+r.width/2,r.top+r.height/2);return el.contains(hit)?'ok':`${s}: covered by ${hit?.className}`;}),selectors);
async function shot(page,name,options={}){if(shots){fs.mkdirSync(shots,{recursive:true});await page.screenshot({path:path.join(shots,`report-nav-${name}.png`),...options});}}
// Theme colors transition (--dur); screenshots wait for them to settle.
const setTheme=async(page,theme)=>{await page.evaluate(t=>{document.documentElement.dataset.theme=t;},theme);await page.waitForTimeout(400);};
// Double-clicks the middle of a word inside the first element matching selector that contains it.
async function dblclickWord(page,selector,word){
  const point=await page.evaluate(({selector,word})=>{
    const el=[...document.querySelectorAll(selector)].find(e=>e.textContent.includes(word));if(!el)return null;
    el.scrollIntoView({block:'center'});
    const walker=document.createTreeWalker(el,NodeFilter.SHOW_TEXT);let node;
    while((node=walker.nextNode())){const i=node.textContent.indexOf(word);if(i<0)continue;const r=document.createRange();r.setStart(node,i);r.setEnd(node,i+word.length);const b=r.getBoundingClientRect();return {x:b.left+b.width/2,y:b.top+b.height/2};}
    return null;
  },{selector,word});
  assert.ok(point,`${word} in ${selector}`);
  await page.mouse.dblclick(point.x,point.y);
}
const lineOf=(file,match)=>fs.readFileSync(file,'utf8').split('\n').findIndex(line=>line.includes(match));

test('the report bar sticks under the top bar with Terminal, Agent, History and the view modes',{timeout:180000},async()=>{
  await withAgentFixture('tailnet',async({base,page:open})=>{
    const page=await open();
    await openReport(page,base);
    await page.waitForFunction(()=>document.querySelector('[data-agent-toggle]')&&!document.querySelector('[data-agent-toggle]').disabled,null,{timeout:20000});
    // Terminal and Agent are placed in the bar, before History.
    assert.deepEqual(await page.evaluate(()=>[...document.querySelector('#live-report-host .live-bar').querySelectorAll('button')].map(b=>b.textContent.trim()).filter(Boolean)),['Edit','Split','Preview','Terminal','Agent','History']);
    const controls=['#live-report-host [data-term-toggle]','#live-report-host [data-agent-toggle]','#live-report-host [data-live-history]','#live-report-host [data-live-mode="split"]','#live-report-host [data-live-status]'];
    for(const theme of ['light','dark','dusk']){
      await setTheme(page,theme);
      await page.evaluate(()=>window.scrollTo(0,document.documentElement.scrollHeight));
      await page.waitForFunction(()=>document.querySelector('#live-report-host .live-bar').classList.contains('is-stuck'));
      const bar=await rect(page,'#live-report-host .live-bar'), top=await rect(page,'.topbar');
      assert.ok(Math.abs(bar.top-top.bottom)<=1,`${theme}: bar ${JSON.stringify(bar)} sits under the top bar ${JSON.stringify(top)}`);
      assert.deepEqual(await reachable(page,controls),controls.map(()=>'ok'),theme);
      // In line (Ryu): the view switch is as tall as Terminal, Agent and History and centred with them, and the
      // formatting toolbar sits right under the bar instead of peeking out from below it.
      const seg=await rect(page,'#live-report-host .live-views'), term=await rect(page,'#live-report-host [data-term-toggle]'), hist=await rect(page,'#live-report-host [data-live-history]');
      assert.ok(Math.abs(seg.height-term.height)<=1&&Math.abs(seg.top-term.top)<=1&&Math.abs(hist.top-term.top)<=1,`${theme}: bar controls in line: ${JSON.stringify({seg,term,hist})}`);
      const toolbar=await rect(page,'#live-report-host .editor-toolbar');
      assert.ok(Math.abs(toolbar.top-bar.bottom)<=1,`${theme}: toolbar ${JSON.stringify(toolbar)} sticks under the bar ${JSON.stringify(bar)}`);
      assert.notEqual(await page.evaluate(()=>getComputedStyle(document.querySelector('#live-report-host .live-bar')).backgroundColor),'rgba(0, 0, 0, 0)',`${theme}: the bar is opaque`);
      if(theme!=='dusk')await shot(page,`bar-${theme}`);
    }
    await setTheme(page,'light');
    // History opens under the stuck bar, where the report is scrolled to.
    await page.locator('#live-report-host [data-live-history]').click();
    await page.locator('.live-history-entry').filter({hasText:'Opened from disk'}).waitFor();
    const panel=await rect(page,'#live-report-host [data-live-drawer]');
    assert.ok(panel.top>=(await rect(page,'#live-report-host .live-bar')).bottom-1&&panel.bottom<=900,`history panel in view: ${JSON.stringify(panel)}`);
    await page.locator('.live-history-entry').filter({hasText:'Opened from disk'}).press('Escape');
    assert.equal(await page.locator('#live-report-host [data-live-drawer]').isHidden(),true);
    // Terminal works from the stuck bar.
    await page.locator('#live-report-host [data-term-toggle]').click();
    await page.locator('#term-drawer [data-term-status]').filter({hasText:'Connected'}).waitFor({timeout:20000});
    assert.deepEqual(await reachable(page,controls.slice(0,3)),['ok','ok','ok'],'bar stays clear of the bottom drawer');
    // Phone: the top bar scrolls away, so the bar sticks at the top edge.
    const phone=await open({width:390,height:844});
    await openReport(phone,base);
    // The lane's list and files follow the report on a phone, so scroll to the report's own end.
    await phone.evaluate(()=>{const r=document.querySelector('#live-report-host .CodeMirror').getBoundingClientRect();window.scrollTo(0,scrollY+r.bottom-innerHeight);});
    await phone.waitForFunction(()=>document.querySelector('#live-report-host .live-bar').classList.contains('is-stuck'));
    assert.ok(Math.abs((await rect(phone,'#live-report-host .live-bar')).top)<=1);
    assert.deepEqual(await reachable(phone,controls),controls.map(()=>'ok'),'phone');
    assert.equal(await phone.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),true,'no horizontal overflow on a phone');
    await shot(phone,'phone-light');
    assert.deepEqual([...page.errors,...phone.errors],[]);
  });
});

test('non-live report view: the Reports heading row sticks with Terminal and Agent; double-click edits the source',{timeout:120000},async()=>{
  await withAgentFixture('nolive',async({base,file,page:open})=>{
    const page=await open();
    await openReport(page,base,{live:false});
    await page.locator('#report-preview').filter({hasText:'token33'}).waitFor({timeout:20000});
    await page.waitForFunction(()=>document.querySelector('[data-agent-toggle]')&&!document.querySelector('[data-agent-toggle]').disabled,null,{timeout:20000});
    assert.equal(await page.evaluate(()=>{const bar=document.querySelector('.report-bar');return !!bar.querySelector('h2')&&!!bar.querySelector('[data-term-toggle]')&&!!bar.querySelector('[data-agent-toggle]');}),true);
    await page.evaluate(()=>window.scrollTo(0,document.documentElement.scrollHeight));
    await page.waitForFunction(()=>document.querySelector('.report-bar').classList.contains('is-stuck'));
    assert.ok(Math.abs((await rect(page,'.report-bar')).top-(await rect(page,'.topbar')).bottom)<=1);
    assert.deepEqual(await reachable(page,['.report-bar [data-term-toggle]','.report-bar [data-agent-toggle]']),['ok','ok']);
    await dblclickWord(page,'#report-preview [data-line]','token33');
    const cursor=await page.evaluate(()=>{const cm=document.querySelector('.report-layout .CodeMirror').CodeMirror;return {line:cm.getCursor('from').line,selected:cm.getSelection(),focused:cm.hasFocus()};});
    assert.deepEqual(cursor,{line:lineOf(file,'token33 '),selected:'token33',focused:true});
    assert.deepEqual(page.errors,[]);
  });
});

test('Edit, Split and Preview from the bar: remembered across reports and reloads, synced by line, block controls kept',{timeout:180000},async()=>{
  await withAgentFixture('tailnet,noagents',async({base,file,page:open})=>{
    const page=await open();
    await openReport(page,base);
    assert.deepEqual(await pressed(page),['edit']);
    await page.evaluate(()=>window.scrollTo(0,2000));
    await mode(page,'split').click();
    const side=page.locator('#live-report-host .editor-preview-side.editor-preview-active-side');
    await side.waitFor();
    assert.deepEqual(await pressed(page),['split']);
    assert.equal(await page.locator('.CodeMirror-fullscreen').count(),0,'Split stays inside the page');
    assert.equal(await page.evaluate(()=>localStorage.getItem('bounty-board-report-view:v1')),'split');
    // Both panes beside each other, filling the window under the stuck bar.
    await page.waitForTimeout(100);
    const editor=await rect(page,'#live-report-host .CodeMirror'), preview=await rect(page,'#live-report-host .editor-preview-side'), bar=await rect(page,'#live-report-host .live-bar');
    assert.ok(editor.right<=preview.left+1&&editor.width>250&&preview.width>250,`side by side: ${JSON.stringify({editor,preview})}`);
    assert.ok(editor.top>=bar.bottom&&editor.bottom<=900&&preview.bottom<=900,`panes in view: ${JSON.stringify({bar,editor,preview})}`);
    assert.ok(editor.height>500,`the panes use the window: ${editor.height}`);
    // Board-only block controls (play, Run, Checked, Convert) decorate the side preview, not the text.
    await page.waitForFunction(()=>document.querySelectorAll('#live-report-host .editor-preview-side [data-term-action="agent-convert"]').length===9,null,{timeout:20000});
    assert.equal(await page.locator('#live-report-host .editor-preview-side [data-term-controls]').count(),9);
    // Typing shows in the preview; scrolling the source brings the same line into the preview.
    await cmEval(page,cm=>{const line=cm.lineCount()-1;cm.focus();cm.setCursor({line,ch:0});});
    await page.keyboard.insertText('Typed in split view.');
    await side.filter({hasText:'Typed in split view.'}).waitFor();
    await page.waitForFunction(()=>document.querySelectorAll('#live-report-host .editor-preview-side [data-term-controls]').length===9);
    assert.doesNotMatch(await cmEval(page,cm=>cm.getValue()),/Checked|Convert/);
    const target=lineOf(file,'token40 ');
    await cmEval(page,(cm,line)=>cm.scrollTo(null,cm.heightAtLine(line,'local')),target);
    await page.waitForFunction(line=>{const pane=document.querySelector('#live-report-host .editor-preview-side');const el=pane.querySelector(`[data-line="${line}"]`);return el&&Math.abs(el.getBoundingClientRect().top-pane.getBoundingClientRect().top)<40;},target,{timeout:5000});
    // Scrolling the preview (here the wheel) brings its top line into the source.
    const editorTop=await cmEval(page,cm=>cm.getScrollInfo().top), pv=await rect(page,'#live-report-host .editor-preview-side');
    await page.mouse.move(pv.left+pv.width/2,pv.top+pv.height/2);
    await page.mouse.wheel(0,-1200);
    await page.waitForFunction(before=>{
      const pane=document.querySelector('#live-report-host .editor-preview-side'), top=pane.getBoundingClientRect().top, cm=document.querySelector('#live-report-host .CodeMirror').CodeMirror;
      const el=[...pane.querySelectorAll('[data-line]')].find(e=>e.getBoundingClientRect().bottom>top+1), line=cm.lineAtHeight(cm.getScrollInfo().top,'local');
      return before-cm.getScrollInfo().top>300&&el&&Math.abs(Number(el.dataset.line)-line)<=3;
    },editorTop,{timeout:5000});
    await page.locator('[data-live-status]').filter({hasText:/^Saved$/}).waitFor();
    await setTheme(page,'light');await shot(page,'split-light');
    await setTheme(page,'dark');await shot(page,'split-dark');
    await setTheme(page,'light');
    // Another report opens in Split; so does this one after a reload.
    await page.locator('#report-select').selectOption(D10);
    await page.locator('[data-live-status]').filter({hasText:/^Saved$/}).waitFor();
    await side.waitFor();
    assert.deepEqual(await pressed(page),['split']);
    await page.reload();
    await page.locator('[data-live-status]').filter({hasText:/^Saved$/}).waitFor({timeout:20000});
    await side.waitFor();
    assert.deepEqual(await pressed(page),['split']);
    await page.locator('#report-select').selectOption(D1);
    await page.locator('[data-live-status]').filter({hasText:/^(Saved|Unsaved|Saving)$/}).waitFor();
    // Preview: the rendered report with its block controls; Edit: the source alone.
    await mode(page,'preview').click();
    const full=page.locator('#live-report-host .editor-preview-full.editor-preview-active');
    await full.waitFor();
    assert.deepEqual(await pressed(page),['preview']);
    assert.equal(await side.count(),0);
    await page.waitForFunction(()=>document.querySelectorAll('#live-report-host .editor-preview-full [data-term-controls]').length===9,null,{timeout:20000});
    await mode(page,'edit').click();
    await page.waitForFunction(()=>!document.querySelector('#live-report-host .editor-preview-active,#live-report-host .editor-preview-active-side'));
    assert.deepEqual(await pressed(page),['edit']);
    // The toolbar's side-by-side button still opens full screen side by side.
    await page.locator('#live-report-host .editor-toolbar button.side-by-side').click();
    await page.locator('.CodeMirror-fullscreen').waitFor();
    await page.locator('#live-report-host .editor-preview-side pre').first().waitFor();
    await page.locator('#live-report-host .editor-toolbar button.side-by-side').click();
    await page.locator('#live-report-host .CodeMirror textarea').focus();
    await page.keyboard.press('Escape');
    await page.waitForFunction(()=>!document.querySelector('.CodeMirror-fullscreen'));
    assert.deepEqual(await pressed(page),['edit']);
    assert.deepEqual(page.errors,[]);
  });
});

test('double-clicking the preview puts the cursor on that source line; Preview opens Split beside it',{timeout:150000},async()=>{
  await withAgentFixture('tailnet',async({base,file,page:open})=>{
    const page=await open();
    await openReport(page,base);
    await mode(page,'preview').click();
    await page.locator('#live-report-host .editor-preview-full.editor-preview-active').waitFor();
    await page.waitForFunction(()=>document.querySelectorAll('#live-report-host .editor-preview-full [data-term-controls]').length===9,null,{timeout:20000});
    const state=()=>cmEval(page,cm=>({line:cm.getCursor('from').line,selected:cm.getSelection(),focused:cm.hasFocus()}));
    // A paragraph, from Preview: Split opens and the word is selected on its line, in view.
    await dblclickWord(page,'#live-report-host .editor-preview-full [data-line]','token30');
    await page.locator('#live-report-host .editor-preview-side.editor-preview-active-side').waitFor();
    assert.deepEqual(await pressed(page),['split']);
    const line30=lineOf(file,'token30 ');
    assert.deepEqual(await state(),{line:line30,selected:'token30',focused:true});
    await page.waitForTimeout(150);
    const visible=await cmEval(page,(cm,line)=>{const box=cm.getWrapperElement().getBoundingClientRect(), y=cm.charCoords({line,ch:0},'window').top;return y>=box.top&&y<=box.bottom;},line30);
    assert.equal(visible,true,'the source line is on screen');
    assert.equal(await page.evaluate(()=>localStorage.getItem('bounty-board-report-view:v1')),'preview','the jump does not change the remembered view');
    // Inside a code block, the double-clicked line of the block.
    await dblclickWord(page,'#live-report-host .editor-preview-side pre','loop');
    assert.deepEqual(await state(),{line:lineOf(file,'echo loop-$i'),selected:'loop',focused:true});
    // The Board-only block bar is not report text: nothing moves.
    await cmEval(page,cm=>cm.setCursor({line:2,ch:0}));
    await page.locator('#live-report-host .editor-preview-side [data-term-controls] .term-lang').first().dblclick();
    assert.equal((await state()).line,2);
    assert.deepEqual(await pressed(page),['split']);
    assert.deepEqual(page.errors,[]);
  });
});

test('Refresh on an open report keeps the page: view, scroll, drawer and session stay; Shift+click reloads everything',{timeout:180000},async()=>{
  await withAgentFixture('tailnet',async({base,file,page:open})=>{
    const page=await open();
    await openReport(page,base);
    await mode(page,'split').click();
    await page.locator('#live-report-host .editor-preview-side.editor-preview-active-side').waitFor();
    await page.locator('#live-report-host [data-term-toggle]').click();
    await page.locator('#term-drawer [data-term-status]').filter({hasText:'Connected'}).waitFor({timeout:20000});
    await page.evaluate(()=>window.scrollTo(0,1200));
    await cmEval(page,(cm,line)=>cm.scrollTo(null,cm.heightAtLine(line,'local')),lineOf(file,'token25 '));
    await page.waitForTimeout(300);
    const before=await page.evaluate(()=>{window.__session=document.querySelector('[data-live-session]');window.__term=window.BoardTerminal.term;const cm=document.querySelector('#live-report-host .CodeMirror').CodeMirror;
      return {y:scrollY,editor:cm.getScrollInfo().top,preview:document.querySelector('#live-report-host .editor-preview-side').scrollTop};});
    // An agent writes a new finding report and edits this one meanwhile.
    const added=path.join(path.dirname(path.dirname(file)),'D12-new-finding');
    fs.mkdirSync(added);fs.writeFileSync(path.join(added,'example-com-new-D12.md'),'# New finding\n');
    fs.appendFileSync(file,'\nAppended by an agent before Refresh.\n');
    assert.match(await page.locator('#refresh').getAttribute('title'),/without resetting the page/);
    await page.locator('#refresh').click();
    await page.getByText('Refreshed. The page was kept as it was.').waitFor({timeout:20000});
    await page.locator('[data-report-row]').filter({hasText:'example-com-new-D12.md'}).waitFor();
    await page.locator('#live-report-host .editor-preview-side').filter({hasText:'Appended by an agent before Refresh.'}).waitFor();
    const after=await page.evaluate(()=>{const cm=document.querySelector('#live-report-host .CodeMirror').CodeMirror;
      return {same:document.querySelector('[data-live-session]')===window.__session,term:window.BoardTerminal.term===window.__term,drawer:!document.querySelector('#term-drawer').hidden,
        view:document.querySelector('[data-live-session]').dataset.view,y:scrollY,editor:cm.getScrollInfo().top,preview:document.querySelector('#live-report-host .editor-preview-side').scrollTop};});
    assert.deepEqual({same:after.same,term:after.term,drawer:after.drawer,view:after.view},{same:true,term:true,drawer:true,view:'split'});
    assert.ok(Math.abs(after.y-before.y)<=2&&Math.abs(after.editor-before.editor)<=2&&Math.abs(after.preview-before.preview)<=40,`positions kept: ${JSON.stringify({before,after})}`);
    assert.equal(await page.locator('.skeleton-page').count(),0);
    // Shift+click: the full reload (the editor is rebuilt, still in Split).
    await page.locator('#refresh').click({modifiers:['Shift']});
    await page.waitForFunction(()=>document.querySelector('[data-live-session]')&&document.querySelector('[data-live-session]')!==window.__session,null,{timeout:30000});
    await page.locator('[data-live-status]').filter({hasText:/^Saved$/}).waitFor({timeout:20000});
    await page.locator('#live-report-host .editor-preview-side.editor-preview-active-side').waitFor();
    assert.deepEqual(page.errors,[]);
  });
});

// ---- live fixture (tests/live_browser_fixture.py) ----
const ORIGINAL='# Synthetic report\n\nIntro line.\n\nMiddle line.\n\nClosing line.\n';
async function withLive(env,fn){
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'rn-live-'));
  const child=spawn('python3',['-u','tests/live_browser_fixture.py',root],{cwd:repo,env:{...process.env,PYTHONPATH:repo,...env},stdio:['ignore','pipe','inherit']});
  let browser;
  try {
    const port=await new Promise((resolve,reject)=>{child.once('error',reject);child.once('exit',code=>reject(Error(`fixture exited ${code}`)));child.stdout.once('data',d=>resolve(Number(String(d).trim())));});
    browser=await chromium.launch(LAUNCH);
    await fn({root,port,reports:path.join(root,'source/web_bounty/alpha/web/reports'),page:viewport=>newPage(browser,viewport)});
  } finally {
    try{fs.writeFileSync(path.join(root,'release-save'),'released');}catch{}
    if(browser)await browser.close();
    await stopChild(child);
    fs.rmSync(root,{recursive:true,force:true});
  }
}
async function openLive(page,base,report){
  await page.goto(base);
  await page.getByRole('button',{name:'Open workspace'}).click();
  await page.getByRole('link',{name:'Reports',exact:true}).click();
  if(report)await page.locator('#report-select').selectOption(report);
  await page.locator('[data-live-status]').filter({hasText:/^(Saved|Read-only)$/}).waitFor({timeout:15000});
}
// A loopback TCP proxy whose open connections can be frozen: nothing more passes
// either way and nothing is closed, like a connection that died while a laptop
// slept. New connections pass. Host and Origin are rewritten to the Board's port.
function freezableProxy(target){
  const conns=new Set();
  const server=net.createServer(client=>{
    const upstream=net.connect(target,'127.0.0.1'), conn={client,upstream,frozen:false};conns.add(conn);
    let head=Buffer.alloc(0), passed=false;
    client.on('data',chunk=>{
      if(conn.frozen)return;
      if(passed){upstream.write(chunk);return;}
      head=Buffer.concat([head,chunk]);const end=head.indexOf('\r\n\r\n');if(end<0)return;passed=true;
      const text=head.subarray(0,end).toString('latin1').replace(/^(host|origin): (http:\/\/)?127\.0\.0\.1:\d+/gim,(m,name,scheme)=>`${name}: ${scheme||''}127.0.0.1:${target}`);
      upstream.write(Buffer.concat([Buffer.from(text,'latin1'),head.subarray(end)]));
    });
    upstream.on('data',chunk=>{if(!conn.frozen)client.write(chunk);});
    const close=()=>{if(conn.frozen)return;conns.delete(conn);client.destroy();upstream.destroy();};
    client.on('close',close);upstream.on('close',close);client.on('error',()=>{});upstream.on('error',()=>{});
  });
  return new Promise(resolve=>server.listen(0,'127.0.0.1',()=>resolve({port:server.address().port,
    freeze(){for(const c of conns)c.frozen=true;},
    close(){for(const c of conns){c.client.destroy();c.upstream.destroy();}server.close();}})));
}
function outsideWrite(file,text,how){
  if(how==='in place'){fs.writeFileSync(file,text);return;}
  const tmp=`${file}.tmp-${process.pid}`;fs.writeFileSync(tmp,text);fs.renameSync(tmp,file);
}
async function waitText(page,read,text,label,timeout=8000){
  const deadline=Date.now()+timeout;
  while(!(await read()).includes(text)){if(Date.now()>deadline)throw Error(`timed out: ${label}`);await page.waitForTimeout(50);}
}

test('Back to report: remembered across reloads, shown elsewhere, hidden on the report and once it is gone',{timeout:120000},async()=>{
  await withLive({},async({port,reports,page:open})=>{
    fs.writeFileSync(path.join(reports,'second.md'),'# Second report\n\nSecond body.\n');
    const base=`http://127.0.0.1:${port}`, page=await open();
    const back=page.locator('[data-report-return]');
    await page.goto(base);
    await page.getByRole('heading',{name:'Portfolio overview'}).waitFor();
    assert.equal(await back.isHidden(),true,'nothing remembered yet');
    await openLive(page,base,'report.md');
    assert.equal(await back.isHidden(),true,'hidden on the report itself');
    await page.getByRole('link',{name:'Dashboard'}).click();
    await back.waitFor();
    assert.match(await back.textContent(),/^Back to report\.md$/);
    assert.match(await back.getAttribute('href'),/^#\/programs\/[^/]+\/web\/reports\/report\.md$/);
    await setTheme(page,'light');await shot(page,'back-light',{clip:{x:0,y:0,width:1440,height:56}});
    await setTheme(page,'dark');await shot(page,'back-dark',{clip:{x:0,y:0,width:1440,height:56}});
    await setTheme(page,'light');
    // Phone: the link fits the wrapped top bar.
    await page.setViewportSize({width:390,height:844});
    await back.waitFor();
    assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),true,'no horizontal overflow on a phone');
    assert.deepEqual(await reachable(page,['[data-report-return]']),['ok']);
    await page.setViewportSize({width:1440,height:900});
    await page.getByRole('link',{name:'Settings'}).click();
    await back.waitFor();
    await page.reload();
    await page.locator('#settings-host').waitFor();
    await back.waitFor();
    await back.click();
    await page.locator('[data-live-status]').filter({hasText:/^Saved$/}).waitFor();
    assert.match(page.url(),/\/reports\/report\.md$/);
    assert.equal(await back.isHidden(),true);
    // Another report becomes the one to go back to.
    await page.locator('#report-select').selectOption('second.md');
    await page.locator('[data-live-status]').filter({hasText:/^Saved$/}).waitFor();
    await page.getByRole('link',{name:'Findings',exact:true}).click();
    await back.filter({hasText:'Back to second.md'}).waitFor();
    // Gone after a reload of the data: hidden.
    fs.rmSync(path.join(reports,'second.md'));
    await page.getByRole('link',{name:'Dashboard'}).click();
    await page.locator('#refresh').click();
    await page.getByRole('heading',{name:'Portfolio overview'}).waitFor();
    await page.waitForFunction(()=>document.querySelector('#refresh')&&!document.querySelector('#refresh').disabled);
    await page.waitForFunction(()=>document.querySelector('[data-report-return]').hidden,null,{timeout:15000});
    assert.deepEqual(page.errors,[]);
  });
});

test('outside writes show in Edit, Split and Preview, focused or not; a silently dead stream is noticed and caught up',{timeout:150000},async()=>{
  await withLive({LIVE_HEARTBEAT:'0.5'},async({port,reports,page:open})=>{
    const proxy=await freezableProxy(port), report=path.join(reports,'report.md');
    try {
      const page=await open({width:1280,height:900});
      await openLive(page,`http://127.0.0.1:${proxy.port}`);
      await page.waitForFunction(()=>[...window.BoardLiveEditor.sessions.values()][0]?.heartbeat===0.5,null,{timeout:10000});
      const editorText=()=>cmEval(page,cm=>cm.getValue());
      const paneText=selector=>()=>page.evaluate(s=>document.querySelector(s)?.textContent||'',selector);
      const views={edit:editorText,split:paneText('#live-report-host .editor-preview-side.editor-preview-active-side'),preview:paneText('#live-report-host .editor-preview-full.editor-preview-active')};
      let n=0;
      for(const [view,read] of Object.entries(views)){
        await mode(page,view).click();
        for(const focused of [false,true]){
          await cmEval(page,(cm,focus)=>{if(focus){cm.focus();cm.setCursor({line:2,ch:3});}else cm.getInputField().blur();},focused);
          for(const how of ['rename','in place']){
            const marker=`marker-${++n}`;
            outsideWrite(report,ORIGINAL.replace('Closing line.',`Closing line ${marker}.`),how);
            await waitText(page,read,marker,`${view}, ${focused?'focused':'not focused'}, ${how}`);
          }
        }
      }
      assert.equal(await page.locator('[data-live-status]').textContent(),'Saved');
      // The stream now dies without closing. The heartbeat stops, the editor
      // reopens the stream and rereads the report.
      await mode(page,'edit').click();
      proxy.freeze();
      outsideWrite(report,ORIGINAL.replace('Closing line.','Closing line written while the stream was dead.'),'rename');
      await waitText(page,editorText,'written while the stream was dead','caught up after a dead stream',15000);
      await page.getByText('Updated with changes saved elsewhere').waitFor();
      assert.deepEqual(page.errors,[]);
    } finally {proxy.close();}
  });
});

test('a page render right after the preview is redrawn keeps the same block in view',{timeout:120000},async()=>{
  await withAgentFixture('tailnet',async({base,file,page:open})=>{
    const page=await open();
    await openReport(page,base);
    await mode(page,'split').click();
    await page.locator('#live-report-host .editor-preview-side.editor-preview-active-side [data-term-controls]').first().waitFor();
    await cmEval(page,(cm,line)=>cm.scrollTo(null,cm.heightAtLine(line,'local')),lineOf(file,'token25 '));
    await page.waitForTimeout(400);
    const seen=await page.evaluate(async()=>{
      const pane=()=>document.querySelector('#live-report-host .editor-preview-side'), bars=()=>pane().querySelectorAll('[data-term-controls]').length;
      const session=[...window.BoardLiveEditor.sessions.values()][0], cm=session.cm, all=[];
      let ctx;window.registerBoardModule({name:'probe',afterRender(c){ctx=c;}});ctx.render();
      const frame=()=>new Promise(r=>requestAnimationFrame(r));
      await frame();await frame();
      const firstVisible=()=>{const box=pane().getBoundingClientRect(), blocks=[...pane().querySelectorAll('[data-line]')], at=blocks.findIndex(el=>el.getBoundingClientRect().bottom>box.top+1);return {at,y:Math.round(blocks[at].getBoundingClientRect().top-box.top)};};
      all.push({bars:bars(),...firstVisible()});
      cm.replaceRange('\nOne more line.\n',{line:cm.lastLine()});
      const short=pane().scrollTop, without=bars(); // the bars are gone until the next frame
      while(!bars())await frame();
      session.paneTops.side=short; // the scroll event for the bars' return has not come yet
      ctx.render();
      all.push({bars:bars(),...firstVisible()});
      return {all,without};
    });
    assert.ok(seen.all[0].bars>0&&seen.without===0,JSON.stringify(seen));
    assert.equal(seen.all[1].bars,seen.all[0].bars);
    assert.equal(seen.all[1].at,seen.all[0].at,JSON.stringify(seen));
    assert.ok(Math.abs(seen.all[1].y-seen.all[0].y)<=2,JSON.stringify(seen));
    assert.deepEqual(page.errors,[]);
  });
});

test('coming back to the tab does not wait for a reread that was stuck on a dead connection',{timeout:120000},async()=>{
  await withLive({},async({port,reports,page:open})=>{
    const report=path.join(reports,'report.md'), page=await open({width:1280,height:900});
    let hold=false, held=0;
    await page.route('**/api/live/report?*',route=>{if(hold){hold=false;held++;return;}return route.continue();}); // never answered
    await openLive(page,`http://127.0.0.1:${port}`,'report.md');
    await page.waitForFunction(()=>{const s=[...window.BoardLiveEditor.sessions.values()][0];return s?.heartbeat===5&&!s.refreshing;},null,{timeout:10000});
    hold=true;
    outsideWrite(report,ORIGINAL.replace('Intro line.','Intro while a reread was stuck.'),'rename');
    for(const end=Date.now()+10000;!held;){assert.ok(Date.now()<end,'the change started a reread');await page.waitForTimeout(50);}
    await page.evaluate(()=>document.dispatchEvent(new Event('visibilitychange')));
    await waitText(page,()=>cmEval(page,cm=>cm.getValue()),'Intro while a reread was stuck.','caught up without waiting for the stuck one',6000);
    assert.deepEqual(page.errors,[]);
  });
});

test('coming back to the tab or pressing Refresh rereads the open report at once',{timeout:120000},async()=>{
  await withLive({},async({port,reports,page:open})=>{
    const proxy=await freezableProxy(port), report=path.join(reports,'report.md');
    try {
      const page=await open({width:1280,height:900});
      await openLive(page,`http://127.0.0.1:${proxy.port}`,'report.md');
      const editorText=()=>cmEval(page,cm=>cm.getValue());
      await page.evaluate(()=>{window.__session=document.querySelector('[data-live-session]');});
      await page.waitForFunction(()=>[...window.BoardLiveEditor.sessions.values()][0]?.heartbeat===5,null,{timeout:10000});
      // Default heartbeat (5 s): the watchdog would wait 16 s; becoming visible does not.
      proxy.freeze();
      outsideWrite(report,ORIGINAL.replace('Intro line.','Intro while the tab was hidden.'),'rename');
      await page.waitForTimeout(500);
      assert.doesNotMatch(await editorText(),/while the tab was hidden/,'the frozen stream delivered nothing');
      await page.evaluate(()=>document.dispatchEvent(new Event('visibilitychange')));
      await waitText(page,editorText,'Intro while the tab was hidden.','caught up when visible',6000);
      proxy.freeze();
      outsideWrite(report,ORIGINAL.replace('Intro line.','Intro before Refresh.'),'in place');
      await page.locator('#refresh').click();
      await waitText(page,editorText,'Intro before Refresh.','caught up on Refresh',6000);
      await page.getByText('Refreshed. The page was kept as it was.').waitFor({timeout:15000});
      assert.equal(await page.evaluate(()=>document.querySelector('[data-live-session]')===window.__session),true,'the editor was not rebuilt');
      assert.deepEqual(page.errors,[]);
    } finally {proxy.close();}
  });
});
