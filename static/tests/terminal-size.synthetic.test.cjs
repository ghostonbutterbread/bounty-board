// One terminal on several devices: the size follows the device in use
// (static/modules/terminal-size.js). Synthetic fixtures only: the shell from
// tests/terminal_browser_fixture.py running tests/size_probe.py, and the fake
// Herdr and login CLIs from tests/report_agent_browser_fixture.py.
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const os=require('node:os');
const {spawn}=require('node:child_process');
const {chromium}=require('playwright');

const repo=path.resolve(__dirname,'../..');
const REPORT='D1-sqli-login/example-com-sqli-D1.md';
const BIG={width:1600,height:1000},SMALL={width:1000,height:700};

async function withFixture(script,mode,fn){
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'bz-'));
  const child=spawn('python3',['-u',`tests/${script}`,dir,mode],{cwd:repo,env:{...process.env,PYTHONPATH:repo},stdio:['ignore','pipe','inherit']});
  let browser;
  try {
    const info=await new Promise((resolve,reject)=>{child.once('error',reject);child.once('exit',code=>reject(Error(`fixture exited ${code}`)));let buf='';child.stdout.on('data',d=>{buf+=d;if(buf.includes('\n'))resolve(JSON.parse(buf.split('\n')[0]));});});
    browser=await chromium.launch({headless:true,executablePath:process.env.CHROME_BIN,args:['--no-sandbox','--disable-dev-shm-usage','--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1']});
    // Every device is its own context: nothing is shared through the browser.
    const device=async(viewport,options={})=>{
      const context=await browser.newContext({viewport,...options});
      await context.route('**/*',route=>new URL(route.request().url()).hostname==='127.0.0.1'?route.continue():route.abort());
      const page=await context.newPage();
      page.errors=[];page.on('pageerror',e=>page.errors.push(String(e)));
      await page.addInitScript(()=>{
        const Real=window.WebSocket;window.__sent=[];window.__sockets=[];
        window.WebSocket=class extends Real{
          constructor(...a){super(...a);window.__sockets.push(this);}
          send(d){try{window.__sent.push(JSON.parse(d));}catch{}return super.send(d);}
        };
      });
      return page;
    };
    await fn({...info,base:`http://127.0.0.1:${info.port}`,device,dir});
  } finally {
    if(browser)await browser.close();
    child.kill('SIGTERM');await new Promise(resolve=>child.exitCode!==null||child.signalCode!==null?resolve():child.once('exit',resolve));
    fs.rmSync(dir,{recursive:true,force:true});
  }
}
async function openReport(page,base){
  await page.goto(base);
  await page.getByRole('button',{name:'Open workspace'}).click();
  await page.getByRole('link',{name:'Reports',exact:true}).click();
  await page.locator('#report-select').selectOption(REPORT);
  await page.locator('#live-report-host .live-editor .CodeMirror').waitFor({timeout:15000});
}
const connected=page=>page.locator('#term-drawer [data-term-status]').filter({hasText:'Connected'}).waitFor({timeout:20000});
async function openShell(page,base){
  await openReport(page,base);
  await page.locator('[data-term-toggle]').click();
  await connected(page);
}
const until=async(fn,label,ms=10000)=>{
  const end=Date.now()+ms;let last;
  while(Date.now()<end){last=await fn();if(last)return last;await new Promise(r=>setTimeout(r,60));}
  throw new Error(`never: ${label} (last ${JSON.stringify(last)})`);
};
const settle=ms=>new Promise(r=>setTimeout(r,ms));
// The size this page's window has room for, whatever it shows now.
const room=page=>page.evaluate(()=>window.__room?.()??(()=>{const t=window.BoardTerminal.term;return `${t.cols}x${t.rows}`;})());
const lines=page=>page.evaluate(()=>{const b=window.BoardTerminal.term.buffer.active;const out=[];for(let i=0;i<window.BoardTerminal.term.rows;i++)out.push(b.getLine(b.viewportY+i)?.translateToString(true)??'');return out;});
const resizes=page=>page.evaluate(()=>window.__sent.filter(m=>m.t==='resize').length);
// What the shared program was told: its sizes and its input, in order.
function probeLog(file){
  const read=()=>fs.existsSync(file)?fs.readFileSync(file,'utf8').split('\n').filter(Boolean).map(l=>JSON.parse(l)):[];
  return {read,size:()=>read().filter(e=>e.size).at(-1)?.size,sizes:()=>read().filter(e=>e.size).map(e=>e.size),input:()=>read().filter(e=>e.in).map(e=>e.in).join('')};
}
async function runProbe(page,lane,...args){
  const file=path.join(lane,'reports/D1-sqli-login/probe.log');
  fs.rmSync(file,{force:true});
  await page.locator('[data-term-screen] textarea').focus();
  await page.keyboard.type(`python3 '${path.join(repo,'tests/size_probe.py')}' '${file}' ${args.join(' ')}`);
  await page.keyboard.press('Enter');
  const log=probeLog(file);
  await until(()=>log.size(),'the program started');
  return log;
}
const screenBox=page=>page.locator('#term-drawer .xterm-screen').first().boundingBox();
async function clickTerminal(page){const b=await screenBox(page);await page.mouse.click(b.x+30,b.y+30);}
// Nobody touched this page for a while (the page's own clock moves on).
const goIdle=page=>page.evaluate(()=>{const now=Date.now;Date.now=()=>now()+60000;});
const reconnect=page=>page.evaluate(()=>window.__sockets.at(-1).close());

test('two devices: the size follows the one in use; an idle one never takes it',{timeout:240000},async()=>{
  await withFixture('terminal_browser_fixture.py','tailnet',async({device,base,lane})=>{
    const big=await device(BIG);
    await openShell(big,base);
    const log=await runProbe(big,lane);
    const bigSize=await room(big);
    await until(()=>log.size()===bigSize,`alone, it has its own size ${bigSize}`);

    // Opening it on the second device with a click is using that device.
    const small=await device(SMALL);
    await openShell(small,base);
    const smallSize=await room(small);
    assert.notEqual(smallSize,bigSize);
    await until(()=>log.size()===smallSize,'opened on the small device');

    // Typing on the big one takes it back, before the key arrives.
    await big.bringToFront();
    await big.locator('[data-term-screen] textarea').focus();
    await big.keyboard.type('k');
    await until(()=>log.size()===bigSize&&log.input().includes('k'),'typing on the big device');

    // The small one is idle now: a reconnect, a layout change and a background refit change nothing.
    await goIdle(small);
    const before=log.sizes().length;
    await reconnect(small);
    await until(()=>small.evaluate(()=>window.__sockets.length>1&&window.__sockets.at(-1).readyState===1),'the small one reconnects',15000);
    await connected(small);
    await small.setViewportSize({width:940,height:640});
    await small.evaluate(()=>window.dispatchEvent(new Event('resize')));
    await settle(4000);
    assert.equal(log.size(),bigSize,'the idle device did not take the size');
    assert.equal(log.sizes().length,before,'and the program was never resized');

    // A click in the small one's terminal is use: its own size, once.
    await clickTerminal(small);
    const now=await until(async()=>{const r=await room(small);return log.size()===r&&r;},'a click on the small device');
    assert.notEqual(now,bigSize);
    // The window of the device in use still resizes the terminal.
    await small.setViewportSize(SMALL);
    await until(()=>log.size()===smallSize,'resizing the window in use');
    assert.deepEqual([...big.errors,...small.errors],[]);
  });
});

test('one device: open, window, dock and a tab shown again all fit, as before',{timeout:240000},async()=>{
  await withFixture('terminal_browser_fixture.py','tailnet',async({device,base,lane})=>{
    const page=await device(BIG);
    await openShell(page,base);
    const log=await runProbe(page,lane);
    const fits=async label=>until(async()=>{const r=await room(page);return log.size()===r&&r;},label);
    const sizes=[await fits('open')];
    await page.setViewportSize({width:1300,height:900});
    await until(async()=>await room(page)!==sizes[0],'the terminal fits the new window');
    sizes.push(await fits('window resize'));
    await page.getByRole('button',{name:'Dock right'}).click();
    await until(async()=>await room(page)!==sizes[1],'the terminal fits the side');
    sizes.push(await fits('dock right'));
    // A hidden terminal keeps its size until it shows again. Idle or not: nobody else is there.
    await page.evaluate(()=>{window.BoardTerminal.registerTab({id:'other',label:'Other',connect:()=>({})});window.BoardTerminal.openTab('other');});
    await page.locator('[data-term-screen]').waitFor({state:'hidden'});
    await goIdle(page);
    await page.setViewportSize({width:1700,height:950});
    await settle(500);
    assert.equal(log.size(),sizes[2],'hidden: not resized');
    await page.evaluate(()=>window.BoardTerminal.openTab('terminal'));
    await until(async()=>await room(page)!==sizes[2],'the terminal fits again');
    sizes.push(await fits('shown again'));
    assert.equal(new Set(sizes).size,4,JSON.stringify(sizes));
    assert.deepEqual(page.errors,[]);
  });
});

test('loading a page is not use, reloading it is; the last device left gets its size without a click',{timeout:240000},async()=>{
  await withFixture('terminal_browser_fixture.py','tailnet',async({device,base,lane})=>{
    const big=await device(BIG),small=await device(SMALL);
    // The small device has the drawer open for this report already.
    await openShell(small,base);
    const smallSize=await room(small),url=small.url();
    await small.goto('about:blank');
    await openShell(big,base);
    const log=await runProbe(big,lane),bigSize=await room(big);
    await until(()=>log.size()===bigSize,'alone on the big device');
    await small.goto(url);
    await connected(small);
    await until(()=>small.evaluate(()=>window.BoardTerminal.session()?.viewers===2),'both are attached');
    await settle(700);
    assert.deepEqual(log.sizes().filter(s=>s!==bigSize),[],'a page that only loaded did not take the size');

    // Reloading the page in use: the other device waits, so the program is not resized twice.
    const before=log.sizes().length;
    const start=Date.now();
    await big.reload();
    await connected(big);
    const slow=Date.now()-start>2500;   // a busy machine: the other device may have had it in between
    await settle(4000);
    assert.equal(log.size(),bigSize);
    if(!slow)assert.equal(log.sizes().length,before,'a reload resized nothing');
    // Reloading the other one is somebody using it.
    await small.reload();
    await until(()=>log.size()===smallSize,'reloaded on the small device',20000);
    await big.reload();
    await until(()=>log.size()===bigSize,'and back',20000);

    await big.close();
    await until(()=>log.size()===smallSize,'the last device left gets its own size',9000);
    assert.deepEqual(small.errors,[]);
  });
});

test('the click and the key that take the size arrive once and where they were made; switching quickly does not flap',{timeout:240000},async()=>{
  await withFixture('terminal_browser_fixture.py','tailnet',async({device,base,lane})=>{
    const big=await device(BIG),small=await device(SMALL);
    await openShell(big,base);
    const log=await runProbe(big,lane,'mouse'),bigSize=await room(big);
    await openShell(small,base);
    const smallSize=await room(small);
    await until(()=>log.size()===smallSize,'opened on the small device');

    // A click on the big device: press and release arrive for the cell under the pointer, then the new size.
    const [cols,rows]=(await big.evaluate(()=>[window.BoardTerminal.term.cols,window.BoardTerminal.term.rows]));
    const box=await screenBox(big),start=log.read().length;
    await big.mouse.click(box.x+(9+.5)*box.width/cols,box.y+(4+.5)*box.height/rows);
    await until(()=>log.size()===bigSize,'the click took the size');
    let events=log.read().slice(start);
    assert.equal(events.filter(e=>e.in).map(e=>e.in).join(''),'\x1b[<0;10;5M\x1b[<0;10;5m');
    assert.ok(events.findIndex(e=>e.size)>events.findLastIndex(e=>e.in),`the click came first: ${JSON.stringify(events)}`);
    assert.deepEqual(events.filter(e=>e.size).map(e=>e.size),[bigSize]);

    // The first key on the other device: its size, then the key, nothing lost.
    const at=log.read().length;
    await small.locator('[data-term-screen] textarea').evaluate(el=>el.focus());
    await goIdle(small);
    await small.keyboard.type('xyz');
    await until(()=>log.input().endsWith('xyz'),'every key arrived');
    events=log.read().slice(at);
    assert.deepEqual(events.filter(e=>e.size).map(e=>e.size),[smallSize]);
    assert.equal(events.filter(e=>e.in).map(e=>e.in).join(''),'xyz');

    // Selecting text to copy it is not a reason to resize (Shift+drag, the program has the mouse).
    const sb=await screenBox(big),quiet=log.sizes().length;
    await big.keyboard.down('Shift');
    await big.mouse.move(sb.x+20,sb.y+40);await big.mouse.down();await big.mouse.move(sb.x+200,sb.y+40,{steps:4});await big.mouse.up();
    await big.keyboard.up('Shift');
    await settle(600);
    assert.ok(await big.evaluate(()=>window.BoardTerminal.term.hasSelection()));
    assert.equal(log.sizes().length,quiet);
    // The next plain click is use again, though the program's mouse mode leaves the text selected.
    await big.mouse.click(sb.x+30,sb.y+20);
    await until(()=>log.size()===bigSize,'a click after a selection');

    // Back and forth, quickly: one size per switch, the last one wins.
    const from=log.sizes().length;
    for(const page of [big,small,big,small,big])await page.keyboard.type('.');
    await until(()=>log.input().endsWith('.....'),'every key arrived');
    await settle(1200);
    assert.equal(log.size(),bigSize);
    assert.ok(log.sizes().length-from<=5,`at most one size per switch: ${JSON.stringify(log.sizes().slice(from))}`);
    assert.deepEqual([...big.errors,...small.errors],[]);
  });
});

test('a connected Herdr agent and a provider login follow the same rule; a tap on a phone takes the size',{timeout:240000},async()=>{
  await withFixture('report_agent_browser_fixture.py','x',async({device,base,herdr_log,dir})=>{
    const tab=page=>page.evaluate(()=>{const id=window.BoardTerminal.activeTab(),t=window.BoardReportAgent.tabTerm(id);if(!t)return null;const b=t.buffer.active;const out=[];for(let i=0;i<b.length;i++)out.push(b.getLine(i).translateToString(true));return {size:`${t.cols}x${t.rows}`,text:out.join('\n')};});
    const connect=async page=>{
      await openReport(page,base);
      await page.waitForFunction(()=>{const b=document.querySelector('[data-agent-toggle]');return !!b&&!b.disabled;},null,{timeout:20000});
      await page.evaluate(()=>{const b=document.querySelector('[data-agent-toggle]');window.scrollBy(0,b.getBoundingClientRect().top-80);});
      await page.locator('[data-agent-toggle]').click();
      await page.locator('[data-agent-popover] .ra-row[data-agent-pane="w1:p2"]').click({timeout:15000});
      return (await until(async()=>{const t=await tab(page);return t&&/ATTACHED w1:p2/.test(t.text)&&t;},'attached')).size;
    };
    // The fake prints its size when it starts and whenever it changes.
    const desktop=await device(BIG);
    const sizeNow=async()=>[...(await tab(desktop)).text.replace(/\n/g,'').matchAll(/(?:SIZE|ATTACHED w1:p2) (\d+x\d+)/g)].at(-1)?.[1];
    const size=await connect(desktop);
    await until(async()=>await sizeNow()===size,'the agent has the desktop size');
    const phone=await device({width:390,height:800},{hasTouch:true,isMobile:true});
    const small=await connect(phone);
    assert.notEqual(small,size);
    await until(async()=>await sizeNow()===small,'opened on the phone');
    await desktop.locator('[data-term-tab-screen] textarea').evaluate(el=>el.focus());
    await desktop.keyboard.type('a');
    await until(async()=>await sizeNow()===size,'typed on the desktop');
    const box=await phone.locator('#term-drawer [data-term-tab-screen] .xterm-screen').boundingBox();
    await phone.touchscreen.tap(box.x+60,box.y+40);
    await until(async()=>await sizeNow()===small,'tapped on the phone');
    const log=fs.readFileSync(herdr_log,'utf8').split('\n').filter(Boolean).map(l=>JSON.parse(l));
    assert.equal(log.filter(e=>e.argv?.includes('attach')).length,1,'one shared attach');
    assert.deepEqual([...desktop.errors,...phone.errors],[]);

    // Provider login: a standalone terminal in a dialog, same socket messages.
    const sent=page=>page.evaluate(()=>window.__sent.filter(m=>m.t==='resize').map(m=>`${m.cols}x${m.rows}`));
    for(const page of [desktop,phone])await page.evaluate(()=>{window.__sent.length=0;const el=document.createElement('div');el.id='login-host';el.style.cssText='position:fixed;left:10px;top:10px;width:300px;height:200px;z-index:9999;background:#fff';document.body.append(el);const url=window.__sockets.at(-1).url.replace(/\?.*/,'?kind=login&cli=codex');return window.BoardTerminal.connectTerminal(el,url).then(h=>{window.__login=h;});});
    await until(async()=>(await sent(desktop)).length>0,'the login terminal says its size when alone');
    await settle(500);
    const quiet=(await sent(desktop)).length;
    await phone.evaluate(()=>window.__login.focus());
    await phone.locator('#login-host textarea').evaluate(el=>el.focus());
    await phone.keyboard.type('b');
    await until(async()=>(await sent(phone)).length>0,'typing in the second login terminal');
    await desktop.evaluate(()=>{const now=Date.now;Date.now=()=>now()+60000;document.getElementById('login-host').style.width='360px';});
    await settle(500);
    assert.equal((await sent(desktop)).length,quiet,'an idle login terminal says nothing');
    for(const page of [desktop,phone])await page.evaluate(()=>window.__login.dispose());
  });
});
