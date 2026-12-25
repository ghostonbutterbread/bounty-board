// Copy and paste in the drawer's terminals (shell, sandbox agent, Herdr-connected agent) on the
// report agent fixture. The programs are tests/fake_fullscreen.py: it logs every read, so the tests see
// what an agent is really given, and in a Herdr tab it behaves like the real attach client.
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const os=require('node:os');
const {spawn}=require('node:child_process');
const {chromium}=require('playwright');

const repo=path.resolve(__dirname,'../..');
const FULLSCREEN=path.join(repo,'tests/fake_fullscreen.py');
const REPORT='D1-sqli-login/example-com-sqli-D1.md';
const OPEN='\x1b[200~',CLOSE='\x1b[201~';

async function withFixture(fn){
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'tc-'));
  const child=spawn('python3',['-u','tests/report_agent_browser_fixture.py',dir,''],{cwd:repo,env:{...process.env,PYTHONPATH:repo},stdio:['ignore','pipe','inherit']});
  let browser;
  try {
    const info=await new Promise((resolve,reject)=>{child.once('error',reject);child.once('exit',code=>reject(Error(`fixture exited ${code}`)));let buf='';child.stdout.on('data',d=>{buf+=d;if(buf.includes('\n'))resolve(JSON.parse(buf.split('\n')[0]));});});
    browser=await chromium.launch({headless:true,executablePath:process.env.CHROME_BIN,args:['--no-sandbox','--disable-dev-shm-usage','--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1']});
    const newPage=async(init)=>{
      const context=await browser.newContext({viewport:{width:1280,height:900},permissions:['clipboard-read','clipboard-write']});
      await context.route('**/*',route=>new URL(route.request().url()).hostname==='127.0.0.1'?route.continue():route.abort());
      const page=await context.newPage();
      page.errors=[];page.on('pageerror',e=>page.errors.push(String(e)));
      if(init)await page.addInitScript(init);
      await openReport(page,`http://127.0.0.1:${info.port}`);
      return page;
    };
    const log=name=>{const file=path.join(dir,`${name}.log`);if(!fs.existsSync(file))fs.writeFileSync(file,'');return file;};
    // Everything the program was given, from a point on.
    const given=(name,from=0)=>fs.readFileSync(log(name),'utf8').split('\n').filter(Boolean).map(l=>JSON.parse(l).d).join('').slice(from);
    const state=JSON.parse(fs.readFileSync(info.herdr_state,'utf8'));
    state.fullscreen={'w1:p2':log('herdr')};
    fs.writeFileSync(info.herdr_state,JSON.stringify(state));
    await fn({newPage,log,given});
  } finally {
    if(browser)await browser.close();
    child.kill('SIGTERM');await new Promise(resolve=>child.exitCode!==null||child.signalCode!==null?resolve():child.once('exit',resolve));
    fs.rmSync(dir,{recursive:true,force:true,maxRetries:10,retryDelay:200});   // the fixture's programs may still be writing
  }
}
async function openReport(page,base){
  await page.goto(base);
  await page.getByRole('button',{name:'Open workspace'}).click();
  await page.getByRole('link',{name:'Reports',exact:true}).click();
  await page.locator('#report-select').selectOption(REPORT);
  await page.waitForFunction(()=>document.querySelector('[data-agent-toggle]')&&!document.querySelector('[data-agent-toggle]').disabled,null,{timeout:20000});
}
// The active tab's terminal: window.__term() and its screen element window.__screen().
const helpers=page=>page.evaluate(()=>{
  const T=window.BoardTerminal;
  window.__term=()=>T.activeTab()==='terminal'?T.term:window.BoardReportAgent.tabTerm(T.activeTab());
  window.__screen=()=>document.querySelector(T.activeTab()==='terminal'?'[data-term-screen]':`[data-term-tab-screen="${T.activeTab()}"]`);
});
const lines=page=>page.evaluate(()=>{const b=window.__term()?.buffer.active;const out=[];for(let i=0;b&&i<b.length;i++)out.push(b.getLine(i).translateToString(true));return out;});
async function waitText(page,re){
  await helpers(page);
  for(let i=0;i<200;i++){if(re.test((await lines(page)).join('\n')))return;await page.waitForTimeout(100);}
  throw new Error(`never showed ${re}: ${JSON.stringify((await lines(page)).filter(Boolean).slice(-8))}`);
}
async function until(check,label){for(let i=0;i<150;i++){if(await check())return;await new Promise(r=>setTimeout(r,100));}throw new Error(`never: ${label}`);}
async function type(page,text){await helpers(page);await page.evaluate(()=>window.__screen().querySelector('textarea').focus());await page.keyboard.type(text);}
const paste=(page,text)=>page.evaluate(t=>{const data=new DataTransfer();data.setData('text/plain',t);window.__screen().querySelector('textarea').dispatchEvent(new ClipboardEvent('paste',{clipboardData:data,bubbles:true,cancelable:true}));},text);
const note=page=>page.evaluate(()=>{const e=document.querySelector('[data-term-note]');return e.hidden?'':e.textContent;});
const openShell=async page=>{await page.locator('[data-term-toggle]').click();await waitText(page,/sandbox\$/);};
const openAgent=async page=>{
  await page.locator('[data-agent-toggle]').click();
  await page.locator('[data-agent-popover] [data-agent-format="python"]').click();
  await page.locator('[data-agent-popover] [data-agent-action="start"]').click();
  await waitText(page,/^READY/m);
};
const openHerdr=async page=>{
  await page.locator('[data-agent-toggle]').click();
  await page.locator('[data-agent-popover] .ra-row[data-agent-pane="w1:p2"]').click();
  await waitText(page,/FULLSCREEN-READY|FLOOD-DONE/);
};
const flood=async page=>{await type(page,'f');await waitText(page,/FLOOD-DONE/);};
// Mouse over the words "pick-these-words": cell(i) is the middle of their i-th character.
async function words(page){
  const p=await page.evaluate(()=>{const t=window.__term(),b=t.buffer.active,r=window.__screen().querySelector('.xterm-screen').getBoundingClientRect();
    for(let y=b.length-1;y>=0;y--){const s=b.getLine(y).translateToString(true);if(s.trimEnd()==='pick-these-words'&&y>=b.viewportY)return {x:r.x,y:r.y+(y-b.viewportY+.5)*r.height/t.rows,w:r.width/t.cols};}return null;});
  assert.ok(p,'the words are on screen');
  return i=>[p.x+(i+.5)*p.w,p.y];
}
async function drag(page){
  const at=await words(page);
  await page.mouse.move(...at(0));await page.mouse.down();
  await page.mouse.move(...at(6),{steps:4});await page.mouse.move(at(15)[0]+3,at(15)[1],{steps:4});
  await page.mouse.up();
}
const setClip=(page,text)=>page.evaluate(t=>navigator.clipboard.writeText(t),text);
const clip=page=>page.evaluate(()=>navigator.clipboard.readText());
// Polled from here: page.waitForFunction takes an async predicate's promise as true at once.
async function waitClip(page,text){let last;for(let i=0;i<60;i++){last=await clip(page);if(last===text)return;await page.waitForTimeout(100);}assert.equal(last,text,'the clipboard');}

test('a multi-line paste is one paste after the program\'s start left the replay: shell reload, sandbox agent reload',{timeout:240000},async()=>{
  await withFixture(async({newPage,log,given})=>{
    const page=await newPage();
    await openShell(page);
    await type(page,`python3 ${FULLSCREEN} ${log('shell')} paste mouse\n`);
    await waitText(page,/FULLSCREEN-READY/);
    await flood(page);
    await page.reload();
    await waitText(page,/FLOOD-DONE/);
    let from=given('shell').length;
    await paste(page,'one\ntwo\r\nthree\n');
    await until(()=>given('shell',from).endsWith(CLOSE)||given('shell',from).includes('three\r'),'the paste');
    assert.equal(given('shell',from),`${OPEN}one\rtwo\rthree\r${CLOSE}`);
    // A paste of hundreds of KB arrives whole and in order, as one paste.
    const big=Array.from({length:9000},(_,i)=>`line ${String(i).padStart(6,'0')} ${'y'.repeat(30)}`).join('\n');
    from=given('shell').length;
    await paste(page,big);
    await until(()=>given('shell',from).length>=big.length+OPEN.length+CLOSE.length,'the large paste');
    assert.ok(given('shell',from)===`${OPEN}${big.replaceAll('\n','\r')}${CLOSE}`,'the large paste is whole');

    const agent=await newPage();
    await openAgent(agent);
    await type(agent,`fullscreen ${log('agent')} paste mouse copies\n`);
    await waitText(agent,/FULLSCREEN-READY/);
    await flood(agent);
    await agent.reload();
    await waitText(agent,/FLOOD-DONE/);
    from=given('agent').length;
    await paste(agent,'one\ntwo\nthree');
    await until(()=>given('agent',from).includes('three'),'the paste in the agent');
    await agent.waitForTimeout(200);
    assert.equal(given('agent',from),`${OPEN}one\rtwo\rthree${CLOSE}`);
    // The program says it takes no paste now: nothing is sent line by line to an agent, and the note says so.
    await type(agent,'p');await waitText(agent,/PASTE-OFF/);
    from=given('agent').length;
    await paste(agent,'one\ntwo');
    assert.match(await note(agent),/Not pasted: the agent cannot take a multi-line paste/);
    await paste(agent,'single');
    await until(()=>given('agent',from)!=='','the one-line paste');
    assert.equal(given('agent',from),'single');
    assert.equal(await note(agent),'','a paste that went through clears the note');
    // A plain shell program without it reads lines, so it gets them, and the note says how.
    await helpers(page);await type(page,'p');await waitText(page,/PASTE-OFF/);
    from=given('shell').length;
    await paste(page,'one\ntwo');
    await until(()=>given('shell',from).includes('two'),'the lines');
    assert.equal(given('shell',from),'one\rtwo');
    assert.match(await note(page),/Pasted line by line/);
    assert.deepEqual([...page.errors,...agent.errors],[]);
  });
});

test('Herdr agent: a second viewer pastes as one paste, whole while the first one types',{timeout:240000},async()=>{
  await withFixture(async({newPage,given})=>{
    const first=await newPage();
    await openHerdr(first);
    await flood(first);
    const second=await newPage();
    await openHerdr(second);
    await waitText(second,/FLOOD-DONE/);
    let from=given('herdr').length;
    await paste(second,'one\ntwo\nthree');
    await until(()=>given('herdr',from).includes('three'),'the paste');
    await second.waitForTimeout(200);
    assert.equal(given('herdr',from),`${OPEN}one\rtwo\rthree${CLOSE}`);
    const big=Array.from({length:8000},(_,i)=>`row ${String(i).padStart(6,'0')} ${'w'.repeat(30)}`).join('\n');
    from=given('herdr').length;
    await type(first,'z');
    const typing=first.keyboard.type('z'.repeat(200),{delay:2});
    await paste(second,big);
    await typing;
    await until(()=>given('herdr',from).includes(CLOSE),'the large paste');
    assert.ok(given('herdr',from).includes(`${OPEN}${big.replaceAll('\n','\r')}${CLOSE}`),'no key of the other viewer inside the paste');
    assert.deepEqual([...first.errors,...second.errors],[]);
  });
});

test('copy: a drag copies in a Herdr agent, clicks and wheel still reach it; elsewhere a drag that copied nothing says how',{timeout:240000},async()=>{
  await withFixture(async({newPage,log,given})=>{
    const page=await newPage();
    await openHerdr(page);
    await setClip(page,'BEFORE');
    let from=given('herdr').length;
    await drag(page);
    await waitClip(page,'pick-these-words');
    assert.doesNotMatch(given('herdr',from),/\x1b\[<(0|32);/,'the drag was not also given to the agent');
    // A double click selects and copies one word; its first click goes to the agent as a click.
    await setClip(page,'BEFORE');
    const at=await words(page);
    await page.mouse.dblclick(...at(2));
    await waitClip(page,'pick-these-words');
    // A triple click copies the line without the spaces Herdr pads it with.
    await setClip(page,'BEFORE');
    await page.waitForTimeout(600);
    await page.mouse.click(...at(2),{clickCount:3});
    await waitClip(page,'pick-these-words');
    // A single click is the agent's (press and release, in order), and does not copy the old selection again.
    await setClip(page,'BEFORE');
    await page.waitForTimeout(600);
    from=given('herdr').length;
    await page.mouse.click(...at(3));
    await until(()=>/\x1b\[<0;4;\d+M\x1b\[<0;4;\d+m/.test(given('herdr',from)),'press and release');
    await page.mouse.wheel(0,-200);
    await until(()=>/\x1b\[<64;/.test(given('herdr',from)),'the wheel');
    await page.waitForTimeout(300);
    assert.equal(await clip(page),'BEFORE');

    // Plain shell: a drag copies. Under a program that has the mouse and copies nothing, the drawer says how.
    await page.locator('[data-term-tab-select="terminal"]').click();
    await waitText(page,/sandbox\$/);
    await type(page,'echo pick-these-words\n');
    await waitText(page,/^pick-these-words$/m);
    await drag(page);
    await waitClip(page,'pick-these-words');
    await type(page,`python3 ${FULLSCREEN} ${log('shell')} paste mouse\n`);
    await waitText(page,/FULLSCREEN-READY/);
    await setClip(page,'BEFORE');
    await drag(page);
    const hint=page.locator('[data-term-flash]').filter({hasText:'Not copied. Use Shift+drag here'});
    await hint.waitFor({timeout:5000});
    assert.equal(await clip(page),'BEFORE');
    await page.keyboard.down('Shift');await drag(page);await page.keyboard.up('Shift');
    await waitClip(page,'pick-these-words');
    assert.deepEqual(page.errors,[]);
  });
});

test('copy works without the async clipboard: selection in a Herdr agent, and an agent that copies by itself',{timeout:240000},async()=>{
  await withFixture(async({newPage,log})=>{
    const plain=()=>{Object.defineProperty(navigator,'clipboard',{value:undefined,configurable:true});window.__copies=[];document.addEventListener('copy',()=>window.__copies.push(String(document.activeElement?.value||'')));};
    const page=await newPage(plain);
    await openHerdr(page);
    await drag(page);
    await page.waitForFunction(()=>window.__copies.at(-1)==='pick-these-words',null,{timeout:5000});
    await page.locator('[data-term-flash]').filter({hasText:'Copied'}).waitFor({timeout:3000});
    await page.locator('#term-drawer [data-term-tab-close]').last().click();
    await openAgent(page);
    await type(page,`fullscreen ${log('agent')} paste mouse copies\n`);
    await waitText(page,/FULLSCREEN-READY/);
    await drag(page);
    await page.waitForFunction(()=>window.__copies.at(-1)==='PICKED-BY-PROGRAM',null,{timeout:5000});
    await page.waitForTimeout(1400);
    assert.doesNotMatch(await page.locator('[data-term-flash]').textContent(),/Not copied/,'no hint after the program copied');
    assert.deepEqual(page.errors,[]);
  });
});

test('a viewer that joins after the replay limit gets the program\'s modes: mouse, alternate screen, paste',{timeout:180000},async()=>{
  await withFixture(async({newPage,given})=>{
    const first=await newPage();
    await openHerdr(first);
    await flood(first);
    const second=await newPage();
    await openHerdr(second);
    await waitText(second,/FLOOD-DONE/);
    const state=page=>page.evaluate(()=>{const t=window.__term();return {mouse:t.modes.mouseTrackingMode,paste:t.modes.bracketedPasteMode,wrap:t.modes.wraparoundMode,screen:t.buffer.active.type};});
    assert.deepEqual(await state(second),{mouse:'any',paste:true,wrap:false,screen:'alternate'});
    assert.deepEqual(await state(second),await state(first));
    const at=await words(second),from=given('herdr').length;
    await second.mouse.move(...at(1));await second.mouse.wheel(0,-200);
    await until(()=>/\x1b\[<64;/.test(given('herdr',from)),'the wheel reaches the agent from the second viewer');
    assert.deepEqual([...first.errors,...second.errors],[]);
  });
});
