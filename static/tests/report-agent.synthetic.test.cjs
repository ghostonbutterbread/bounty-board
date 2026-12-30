// Report agent UI on a synthetic fixture (tests/report_agent_browser_fixture.py): Board +
// terminal service (test-only local backend) with the fake CLI as "claude", a fake TLS model
// upstream and a fake Herdr. Never a real CLI, login, Herdr or Anthropic.
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const os=require('node:os');
const {spawn}=require('node:child_process');
const {chromium}=require('playwright');

const repo=path.resolve(__dirname,'../..');
const shots=process.env.REPORT_AGENT_SCREENSHOT_DIR;
const REPORT='D1-sqli-login/example-com-sqli-D1.md';
const UNSAFE_MESSAGE='This block contains control characters and cannot be typed; copy it manually after review.';

async function withFixture(mode,fn){
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'ra-'));
  const child=spawn('python3',['-u','tests/report_agent_browser_fixture.py',dir,mode],{cwd:repo,env:{...process.env,PYTHONPATH:repo},stdio:['ignore','pipe','inherit']});
  let browser;
  try {
    const info=await new Promise((resolve,reject)=>{child.once('error',reject);child.once('exit',code=>reject(Error(`fixture exited ${code}`)));let buf='';child.stdout.on('data',d=>{buf+=d;if(buf.includes('\n'))resolve(JSON.parse(buf.split('\n')[0]));});});
    browser=await chromium.launch({headless:true,executablePath:process.env.CHROME_BIN,args:['--no-sandbox','--disable-dev-shm-usage','--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1']});
    const newPage=async(options={})=>{
      const context=await browser.newContext({viewport:{width:1280,height:900},...options});
      await context.route('**/*',route=>new URL(route.request().url()).hostname==='127.0.0.1'?route.continue():route.abort());
      const page=await context.newPage();
      page.errors=[];page.on('pageerror',e=>page.errors.push(String(e)));
      page.starts=[];page.on('request',r=>{if(r.method()==='POST'&&r.url().endsWith('/api/agent/start'))page.starts.push(JSON.parse(r.postData()));});
      return page;
    };
    await fn({...info,base:`http://127.0.0.1:${info.port}`,newPage,dir});
  } finally {
    if(browser)await browser.close();
    child.kill('SIGTERM');await new Promise(resolve=>child.exitCode!==null||child.signalCode!==null?resolve():child.once('exit',resolve));
    fs.rmSync(dir,{recursive:true,force:true,maxRetries:10,retryDelay:200});   // the fixture's programs may still be writing
  }
}
async function openReport(page,base,{live=true,report=REPORT}={}){
  await page.goto(base);
  await page.getByRole('button',{name:'Open workspace'}).click();
  await page.getByRole('link',{name:'Reports',exact:true}).click();
  await page.locator('#report-select').selectOption(report);
  if(live){
    await page.locator('#live-report-host .live-editor .CodeMirror').waitFor({timeout:15000});
    await page.locator('[data-live-status]').filter({hasText:/^(Saved|Read-only)$/}).waitFor({timeout:15000});
  }
}
async function sideBySide(page){
  await page.locator('#live-report-host .editor-toolbar button.side-by-side').click();
  await page.locator('#live-report-host .editor-preview-side pre').first().waitFor();
}
const tabText=(page,id)=>page.evaluate(id=>{const t=window.BoardReportAgent.tabTerm(id);if(!t)return '';const b=t.buffer.active;const out=[];for(let i=0;i<b.length;i++)out.push(b.getLine(i).translateToString(true));return out.join('\n');},id);
async function waitTab(page,id,re,label){
  for(let i=0;i<150;i++){const text=await tabText(page,id);if(re.test(text))return text;await page.waitForTimeout(100);}
  throw new Error(`tab ${id} never showed ${label}: ${JSON.stringify((await tabText(page,id)).split('\n').filter(Boolean).slice(-12))}`);
}
async function typeInTab(page,id,text){await page.locator(`[data-term-tab-screen="${id}"] textarea`).focus();await page.keyboard.type(text);}
const agentButton=page=>page.locator('[data-agent-toggle]');
// Puts the report bar near the top, as when working on a report, so the popover opens below at full height.
const barToTop=page=>page.evaluate(()=>{const b=document.querySelector('[data-agent-toggle]');window.scrollBy(0,b.getBoundingClientRect().top-80);});
const popover=page=>page.locator('[data-agent-popover]');
async function shot(page,name,locator){if(!shots)return;fs.mkdirSync(shots,{recursive:true});const file=path.join(shots,`report-agent-ui-${name}.png`);if(locator)await locator.screenshot({path:file});else await page.screenshot({path:file});}
// Toasts ("Reports loaded") sit over the Settings card; dismiss them before a screenshot (review U5).
async function dismissToasts(page){
  await page.waitForLoadState('networkidle').catch(()=>{});
  let quiet=0;
  for(let i=0;i<60&&quiet<5;i++){
    const b=page.locator('#toasts .toast button');
    if(await b.count()){quiet=0;await b.first().click().catch(()=>{});}else quiet++;
    await page.waitForTimeout(150);
  }
}
// Every hint in the Agent section fits on one line at the screenshot width (review U5).
async function oneLineHints(page){
  const wrapped=await page.evaluate(()=>[...document.querySelectorAll('[data-settings-section="agent"] .hint')].filter(e=>e.offsetParent&&e.textContent.trim()).map(e=>({t:e.textContent,h:e.getBoundingClientRect().height,lh:parseFloat(getComputedStyle(e).lineHeight)||18})).filter(x=>x.h>x.lh*1.5));
  assert.deepEqual(wrapped,[],'hints wrap');
}
// One capture of everything the page saw, and one scan for a token in all of it (review U4):
// request URLs, headers and bodies; response headers and bodies; console messages; page errors;
// the DOM and every field value; local and session storage; the URL. `allowed` lists the request
// bodies that may carry a token (the login POSTs), each exactly once.
// WebSocket frames, sent and received, come from CDP (Network.webSocketFrameSent/Received, review rv2 V7);
// binary frames are base64-decoded before the scan (review rv3 W1).
async function tokenCapture(page){
  const cap={requests:[],responses:[],console:[],errors:[],pending:[],frames:[],unreadable:[]};
  page.on('request',r=>cap.requests.push({url:r.url(),body:r.postData()||'',headers:JSON.stringify(r.headers())}));
  page.on('response',r=>cap.pending.push((async()=>{let body='';try{body=await r.text();}catch{cap.unreadable.push(`${r.status()} ${r.url()}`);}cap.responses.push({url:r.url(),body,headers:JSON.stringify(await r.allHeaders().catch(()=>({})))});})()));
  const cdp=await page.context().newCDPSession(page);
  await cdp.send('Network.enable');
  cdp.on('Network.webSocketCreated',e=>cap.frames.push({dir:'created',data:e.url}));
  // Binary frames (opcode 2: the terminal's output) arrive base64-encoded in payloadData; decode them so a
  // token echoed in terminal output is seen (review rv3 W1). Text frames (opcode 1) are scanned as they are.
  const frame=(dir,r)=>cap.frames.push({dir,opcode:r.opcode,data:r.opcode===2?Buffer.from(r.payloadData,'base64').toString('latin1'):r.payloadData});
  cdp.on('Network.webSocketFrameSent',e=>frame('sent',e.response));
  cdp.on('Network.webSocketFrameReceived',e=>frame('received',e.response));
  page.on('console',m=>cap.console.push(m.text()));
  page.on('pageerror',e=>cap.errors.push(String(e)));
  cap.scan=async(label,mark,allowed=[])=>{
    await Promise.all(cap.pending);
    const page_=await page.evaluate(()=>({dom:document.documentElement.outerHTML,values:[...document.querySelectorAll('input,textarea')].map(i=>i.value).join('|'),
      local:JSON.stringify({...localStorage}),session:JSON.stringify({...sessionStorage}),url:location.href}));
    for(const [where,text] of Object.entries(page_))assert.doesNotMatch(text,mark,`${label}: token in ${where}`);
    for(const r of cap.responses)assert.doesNotMatch(r.url+r.body+r.headers,mark,`${label}: token in the response of ${r.url}`);
    assert.doesNotMatch(cap.console.join('\n'),mark,`${label}: token in the console`);
    assert.doesNotMatch(cap.errors.join('\n'),mark,`${label}: token in a page error`);
    for(const f of cap.frames)assert.doesNotMatch(f.data,mark,`${label}: token in a WebSocket frame (${f.dir})`);
    // A body Playwright cannot read is said, not skipped silently; the Board's and the service's API bodies must be readable.
    assert.deepEqual(cap.unreadable.filter(u=>/\/api\//.test(u)),[],`${label}: unreadable API response bodies`);
    const carrying=cap.requests.filter(r=>mark.test(r.url+r.body+r.headers));
    assert.deepEqual(carrying.map(r=>r.body).sort(),allowed.map(a=>JSON.stringify(a)).sort(),`${label}: only the login POST bodies carry a token`);
    for(const r of carrying){assert.match(r.url,/\/terminal\/api\/agent\/login$/);assert.doesNotMatch(r.url+r.headers,mark);}
    return {requests:cap.requests.length,responses:cap.responses.length,console:cap.console.length,frames:cap.frames.length,unreadable:cap.unreadable.length};
  };
  return cap;
}
async function theme(page,value){await page.evaluate(v=>{localStorage.setItem('bounty-board-theme',v);document.documentElement.dataset.theme=v;},value);}
async function noWrap(page,selector,label){
  const bad=await page.evaluate(sel=>[...document.querySelectorAll(sel)].filter(el=>el.offsetParent!==null).map(el=>{const r=el.getBoundingClientRect();const lh=parseFloat(getComputedStyle(el).lineHeight)||18;return {text:el.textContent,h:r.height,lh,cut:el.scrollWidth>el.clientWidth+1&&getComputedStyle(el).textOverflow!=='ellipsis'};}).filter(x=>x.h>x.lh*1.6+6||x.cut),selector);
  assert.deepEqual(bad,[],`${label}: wrapped or cut`);
}
async function insideViewport(page,locator,label){
  const box=await locator.boundingBox();const vp=page.viewportSize();
  assert.ok(box&&box.x>=0&&box.y>=0&&box.x+box.width<=vp.width+1&&box.y+box.height<=vp.height+1,`${label} is inside the window: ${JSON.stringify(box)}`);
}

test('settings: Agent section loads and saves the CLI and model; login and connect status',{timeout:180000},async()=>{
  await withFixture('',async({base,newPage,dir})=>{
    const page=await newPage();
    await page.goto(`${base}/#/settings`);
    const section=page.locator('[data-settings-group="terminal"] [data-settings-section="agent"]');
    await section.locator('select[name="set-agent-cli"]').waitFor({timeout:15000});
    assert.equal(await section.locator('h3').textContent(),'Agent');
    const options=await section.locator('select[name="set-agent-cli"] option').evaluateAll(os=>os.map(o=>({v:o.value,t:o.textContent,d:o.disabled})));
    assert.deepEqual(options.map(o=>o.v),['claude','codex','omp','opencode'],'every CLI is listed');
    assert.equal(options[0].d,false);
    for(const o of options.slice(1)){assert.equal(o.d,false,`${o.v} selectable for its login flow`);assert.match(o.t,/Needs a sandbox login on Hoster/);}
    for(const id of ['codex','omp','opencode']){
      const row=section.locator(`[data-agent-provider-login-block="${id}"]`);
      assert.equal(await row.locator('[data-agent-provider-login]').textContent(),'Not logged in');
      assert.equal(await row.locator(`[data-agent-provider-login-open="${id}"]`).textContent(),'Log in');
      assert.match(await row.locator(`[data-agent-provider-login-help="${id}"]`).textContent(),/login on Hoster; copied into each sandbox at start/);
    }
    // Named models, no "Default model" (Ryu); labels name the version.
    assert.deepEqual(await section.locator('select[name="set-agent-model"] option').evaluateAll(os=>os.map(o=>o.value)),
      ['claude-opus-5-5','claude-opus-5','opus','claude-fable-5-2','claude-sonnet-5-5','claude-sonnet-5','claude-haiku-5-5','__custom']);
    assert.deepEqual((await section.locator('select[name="set-agent-model"] option').allTextContents()).slice(0,3),['Opus 5.5','Opus 5','Opus (newest)']);
    assert.equal(await section.locator('select[name="set-agent-model"]').inputValue(),'claude-opus-5-5');
    assert.deepEqual(await section.locator('select[name="set-agent-effort"] option').allTextContents(),['Low','Medium','High','Extra high','Max']);
    assert.equal(await section.locator('select[name="set-agent-effort"]').inputValue(),'high');
    assert.deepEqual(await section.locator('select[name="set-agent-permissions"] option').evaluateAll(os=>os.map(o=>[o.value,o.textContent])),
      [['ask','Ask before commands'],['auto','Auto mode'],['bypass','Skip all permission checks (dangerous)']]);
    assert.equal(await section.locator('select[name="set-agent-permissions"]').inputValue(),'ask');
    assert.equal(await section.locator('[data-agent-login]').textContent(),'Sandbox login ready');
    assert.equal(await section.locator('[data-agent-connect-flag]').textContent(),'Connect to running agents: on');
    assert.match(await section.textContent(),/every device/,'host-wide setting says so');
    assert.equal(await section.locator('input[type="checkbox"]').count(),0,'connect is a service flag: no toggle');
    const save=section.locator('[data-agent-save]');
    assert.equal(await save.isDisabled(),true,'nothing to save yet');
    await section.locator('select[name="set-agent-model"]').selectOption('opus');
    await save.click();
    await section.locator('[data-agent-settings-msg]').filter({hasText:'Saved for every device.'}).waitFor();
    const stored=()=>JSON.parse(fs.readFileSync(path.join(dir,'term-state','agent-settings.json'),'utf8'));
    assert.equal(stored().report_agent_model,'opus');
    // Custom model: validated before saving.
    await section.locator('select[name="set-agent-model"]').selectOption('__custom');
    const custom=section.locator('input[name="set-agent-custom"]');
    await custom.fill('Bad_Model');
    assert.equal(await save.isDisabled(),true);
    assert.match(await section.locator('[data-agent-settings-msg]').textContent(),/lowercase letters/);
    assert.equal(await custom.getAttribute('aria-invalid'),'true');
    await custom.fill('claude-synthetic-9');
    assert.equal(await save.isDisabled(),false);
    await save.click();
    await section.locator('[data-agent-settings-msg]').filter({hasText:'Saved for every device.'}).waitFor();
    assert.equal(stored().report_agent_model,'claude-synthetic-9');
    await page.reload();
    await section.locator('input[name="set-agent-custom"]').waitFor({timeout:15000});
    assert.equal(await section.locator('select[name="set-agent-model"]').inputValue(),'__custom');
    assert.equal(await section.locator('input[name="set-agent-custom"]').inputValue(),'claude-synthetic-9');
    assert.doesNotMatch(await section.textContent(),/sk-ant/,'never a token');
    assert.equal(await section.locator('.ra-login-controls [data-agent-login]').count(),1,'login pill right-aligned with the controls');
    await oneLineHints(page);
    await dismissToasts(page);
    assert.equal(await page.locator('#toasts .toast').count(),0,'no toast over the card');
    for(const t of ['light','dark']){await theme(page,t);await page.waitForTimeout(150);await shot(page,`settings-${t}`,page.locator('[data-settings-group="terminal"]'));}
    await noWrap(page,'[data-settings-section="agent"] .badge','settings badges');
    assert.deepEqual(page.errors,[]);
  });
  for(const [mode,check] of [
    ['nologin',async section=>{
      assert.equal(await section.locator('[data-agent-login]').textContent(),'No sandbox login on Hoster yet');
      assert.match(await section.locator('[data-agent-login-help]').textContent(),/Run claude setup-token on Hoster and paste the token here/);
    }],
    ['agentoff,noconnect',async section=>{
      assert.match(await section.locator('[data-agent-settings-off]').textContent(),/The report agent is off on this Board/);
      assert.equal(await section.locator('select').count(),0);
      assert.equal(await section.locator('[data-agent-connect-flag]').textContent(),'Connect to running agents: off');
    }],
  ]){
    await withFixture(mode,async({base,newPage})=>{
      const page=await newPage();
      await page.goto(`${base}/#/settings`);
      const section=page.locator('[data-settings-section="agent"]');
      await section.locator('[data-agent-connect-flag]').waitFor({timeout:15000});
      await page.waitForFunction(()=>!/Loading/.test(document.querySelector('[data-settings-section="agent"]').textContent));
      await check(section);
      assert.deepEqual(page.errors,[]);
    });
  }
});

test('settings: sandbox login saved from Settings; Replace, Remove; the token never stays in the page',{timeout:240000},async()=>{
  const SENTINEL='sk-ant-oat01-SENTINELbrowserZ8q-FAKEFAKEFAKE_0123456789';
  const SENTINEL2='sk-ant-oat01-SENTINELreplaceW3k-FAKEFAKEFAKE_9876543210';
  const MARK=/SENTINEL|FAKEFAKEFAKE|Z8q|W3k/;
  await withFixture('nologin',async({base,newPage,token})=>{
    const page=await newPage();
    const cap=await tokenCapture(page);
    const requests=cap.requests;
    await page.goto(`${base}/#/settings`);
    const row=page.locator('[data-agent-login-row]');
    await row.waitFor({timeout:15000});
    assert.equal(await row.locator('.set-label').textContent(),'Sandbox login (Claude)');
    assert.equal(await page.locator('[data-agent-login-help]').textContent(),"Run claude setup-token on Hoster and paste the token here. It is stored on Hoster only, readable by the Board's user.");
    const input=row.locator('input[name="set-agent-token"]');
    // Not a password field (Chrome offers to save formless password fields, review U1): a text field
    // masked by CSS, with every password manager's ignore attribute.
    // The section repaints once its config loads; read the connected field until its style settles (review U1).
    const fieldState=()=>page.evaluate(()=>{const i=document.querySelector('input[name="set-agent-token"]');return i&&{type:i.type,autocomplete:i.getAttribute('autocomplete'),spellcheck:i.spellcheck,inForm:!!i.closest('form'),
      mask:getComputedStyle(i).getPropertyValue('-webkit-text-security'),ignore:['data-1p-ignore','data-lpignore','data-bwignore','data-form-type'].map(a=>i.getAttribute(a))};}).catch(()=>null);
    let field=null;
    for(let i=0;i<50;i++){field=await fieldState();if(field?.mask==='disc')break;await page.waitForTimeout(200);}
    assert.deepEqual(field,
    {type:'text',autocomplete:'off',spellcheck:false,inForm:false,mask:'disc',ignore:['','true','','other']});
    assert.equal(await page.locator('input[type="password"]').count(),0,'no password input on the page');
    assert.equal(await row.locator('[data-agent-login]').textContent(),'No sandbox login on Hoster yet');
    assert.equal(await row.locator('.ra-login-controls [data-agent-login]').count(),1,'the pill sits with the controls, right-aligned');
    await dismissToasts(page);
    await oneLineHints(page);
    for(const t of ['light','dark']){await theme(page,t);await page.waitForTimeout(150);await shot(page,`login-field-${t}`,page.locator('[data-agent-login-block]'));}
    await theme(page,'light');
    // A value that is not a setup token is refused in the page: nothing sent, field cleared.
    await input.fill('hunter2-not-a-token');
    await row.locator('[data-agent-login-action="save"]').click();
    await page.locator('[data-agent-login-msg]').filter({hasText:'not a Claude setup token'}).waitFor();
    assert.equal(await input.inputValue(),'');
    assert.equal(requests.filter(r=>r.url.endsWith('/api/agent/login')).length,0);
    // Save.
    await input.fill(SENTINEL);
    await row.locator('[data-agent-login-action="save"]').click();
    await page.locator('[data-agent-login-msg]').filter({hasText:'Saved on Hoster.'}).waitFor({timeout:15000});
    assert.equal(fs.readFileSync(token,'utf8'),SENTINEL+'\n');
    assert.equal(fs.statSync(token).mode&0o777,0o600);
    assert.equal(await row.locator('[data-agent-login]').textContent(),'Sandbox login ready');
    assert.match(await row.locator('[data-agent-login-saved]').textContent(),/^Saved (under a minute|\d+ min) ago$/);
    assert.equal(await row.locator('input[name="set-agent-token"]').count(),0,'the field is gone once saved');
    assert.equal(await row.locator('.ra-login-controls [data-agent-login]').count(),1);
    await oneLineHints(page);
    await dismissToasts(page);
    for(const t of ['light','dark']){await theme(page,t);await page.waitForTimeout(150);await shot(page,`login-saved-${t}`,page.locator('[data-agent-login-block]'));}
    await theme(page,'light');
    const first=await cap.scan('after Save',MARK,[{cli:'claude',token:SENTINEL}]);
    assert.ok(first.responses>0&&first.requests>0,'the capture saw traffic');
    // Replace opens the field again; Cancel keeps the saved login; a second Save replaces it.
    await row.locator('[data-agent-login-action="replace"]').click();
    await row.locator('input[name="set-agent-token"]').waitFor();
    await row.locator('[data-agent-login-action="cancel"]').click();
    assert.equal(await row.locator('[data-agent-login]').textContent(),'Sandbox login ready');
    await row.locator('[data-agent-login-action="replace"]').click();
    await row.locator('input[name="set-agent-token"]').fill(SENTINEL2);
    await row.locator('[data-agent-login-action="save"]').click();
    await page.locator('[data-agent-login-msg]').filter({hasText:'Saved on Hoster.'}).waitFor({timeout:15000});
    assert.equal(fs.readFileSync(token,'utf8'),SENTINEL2+'\n');
    await cap.scan('after Replace',MARK,[{cli:'claude',token:SENTINEL},{cli:'claude',token:SENTINEL2}]);
    // Remove asks first.
    await row.locator('[data-agent-login-action="remove"]').click();
    const dialog=page.locator('dialog.ledger-dialog');
    await dialog.waitFor();
    assert.equal(await dialog.locator('h2').textContent(),'Remove the sandbox login?');
    await dialog.getByRole('button',{name:'Cancel'}).click();
    assert.equal(fs.existsSync(token),true,'Cancel keeps it');
    await row.locator('[data-agent-login-action="remove"]').click();
    await dialog.getByRole('button',{name:'Remove login'}).click();
    await page.locator('[data-agent-login-msg]').filter({hasText:'Login removed.'}).waitFor({timeout:15000});
    assert.equal(fs.existsSync(token),false);
    assert.equal(await row.locator('[data-agent-login]').textContent(),'No sandbox login on Hoster yet');
    await cap.scan('after Remove',MARK,[{cli:'claude',token:SENTINEL},{cli:'claude',token:SENTINEL2}]);
    await row.locator('input[name="set-agent-token"]').waitFor();
    assert.deepEqual(page.errors,[]);
  });
  await withFixture('notokenflag',async({base,newPage})=>{
    const page=await newPage();
    await page.goto(`${base}/#/settings`);
    const section=page.locator('[data-settings-section="agent"]');
    await section.locator('[data-agent-login-hint]').waitFor({timeout:15000});
    assert.match(await section.locator('[data-agent-login-hint]').textContent(),/claude setup-token.*report-agent\.token.*0600/);
    assert.equal(await section.locator('input[type="password"]').count(),0,'not editable: the manual hint instead of the field');
    assert.deepEqual(page.errors,[]);
  });
});

test('provider login: click from the spawn prompt or Settings, finish in the host terminal, saved and removed',{timeout:180000},async()=>{
  await withFixture('nologin',async({base,newPage})=>{
    const page=await newPage();
    await openReport(page,base);
    await page.waitForFunction(()=>{const b=document.querySelector('[data-agent-toggle]');return b&&!b.disabled&&/No sandbox login/.test(b.title);},null,{timeout:20000});
    await barToTop(page);
    await agentButton(page).click();
    const pop=popover(page);
    await pop.locator('select[name="agent-cli"]').selectOption('omp');
    await pop.locator('[data-agent-login-needed="omp"]').waitFor();
    assert.match(await pop.locator('[data-agent-login-needed="omp"]').textContent(),/OMP needs a sandbox login on Hoster — Log in/);
    assert.equal(await pop.locator('[data-agent-action="start"]').isDisabled(),true);
    assert.match(await pop.locator('[data-agent-hint]').textContent(),/No OMP sandbox login on Hoster yet\./);
    await pop.locator('[data-agent-login-open="omp"]').click();
    const dialog=page.locator('[data-agent-login-dialog="omp"]');
    await dialog.waitFor();
    await dialog.locator('[data-agent-login-term="omp"] textarea').waitFor({timeout:15000});
    await page.waitForFunction(()=>document.querySelector('[data-agent-login-status]')?.textContent.startsWith('Complete the login'),null,{timeout:15000});
    await dialog.locator('[data-agent-login-term="omp"] textarea').focus();
    await page.keyboard.type('finish');
    await page.keyboard.press('Enter');
    await dialog.locator('[data-agent-login-status]').filter({hasText:'Login saved on Hoster.'}).waitFor({timeout:20000});
    assert.notEqual(await dialog.locator('[data-agent-login-status]').getAttribute('data-tone'),'warn');
    await dialog.locator('[data-agent-login-close]').click();
    await dialog.waitFor({state:'detached'});
    assert.equal(await pop.locator('[data-agent-login-needed="omp"]').count(),0,'the spawn prompt clears once logged in');
    await pop.locator('textarea[name="agent-ask"]').fill('Check the login');
    assert.equal(await pop.locator('[data-agent-action="start"]').isDisabled(),false);
    await page.keyboard.press('Escape');
    await page.goto(`${base}/#/settings`);
    const section=page.locator('[data-settings-group="terminal"] [data-settings-section="agent"]');
    const ompRow=section.locator('[data-agent-provider-login-block="omp"]');
    await ompRow.waitFor({timeout:15000});
    await page.waitForFunction(()=>document.querySelector('[data-agent-provider-login-block="omp"] [data-agent-provider-login]')?.textContent==='Sandbox login ready',null,{timeout:15000});
    assert.equal(await ompRow.locator('[data-agent-provider-login]').textContent(),'Sandbox login ready');
    assert.equal(await ompRow.locator('[data-agent-provider-login-open="omp"]').textContent(),'Replace');
    // Remove asks first; Cancel keeps it, Remove deletes only OMP's isolated login.
    await ompRow.locator('[data-agent-provider-logout="omp"]').click();
    const confirm=page.locator('dialog.ledger-dialog');
    await confirm.waitFor();
    assert.match(await confirm.locator('h2').textContent(),/Remove the OMP login\?/);
    await confirm.getByRole('button',{name:'Cancel'}).click();
    assert.equal(await ompRow.locator('[data-agent-provider-login]').textContent(),'Sandbox login ready');
    await ompRow.locator('[data-agent-provider-logout="omp"]').click();
    await confirm.getByRole('button',{name:'Remove login'}).click();
    await page.waitForFunction(()=>document.querySelector('[data-agent-provider-login-block="omp"] [data-agent-provider-login]')?.textContent==='Not logged in',null,{timeout:15000});
    assert.equal(await ompRow.locator('[data-agent-provider-login-open="omp"]').textContent(),'Log in');
    // Settings has its own Log in button for a provider.
    await ompRow.locator('[data-agent-provider-login-open="omp"]').click();
    const again=page.locator('[data-agent-login-dialog="omp"]');
    await again.waitFor();
    await again.locator('[data-agent-login-term="omp"] textarea').waitFor({timeout:15000});
    await page.waitForFunction(()=>document.querySelector('[data-agent-login-status]')?.textContent.startsWith('Complete the login'),null,{timeout:15000});
    await again.locator('[data-agent-login-term="omp"] textarea').focus();
    await page.keyboard.type('finish');
    await page.keyboard.press('Enter');
    await again.locator('[data-agent-login-status]').filter({hasText:'Login saved on Hoster.'}).waitFor({timeout:20000});
    await again.locator('[data-agent-login-close]').click();
    await page.waitForFunction(()=>document.querySelector('[data-agent-provider-login-block="omp"] [data-agent-provider-login]')?.textContent==='Sandbox login ready',null,{timeout:15000});
    assert.equal(page.errors.length,0,JSON.stringify(page.errors));
  });
});

test('Agent button: disabled only when neither the agent nor connect can be used; outside a packet it offers running agents only',{timeout:300000},async()=>{
  const reasonOf=async page=>{
    const button=agentButton(page);
    await button.waitFor({timeout:15000});
    await page.waitForFunction(()=>{const b=document.querySelector('[data-agent-toggle]');return b&&!/Checking/.test(b.title);},null,{timeout:15000});
    return {disabled:await button.isDisabled(),title:await button.getAttribute('title'),text:(await page.locator('[data-agent-reason]').textContent())||'',hidden:await page.locator('[data-agent-reason]').isHidden()};
  };
  await withFixture('noconnect',async({base,newPage})=>{
    const page=await newPage();
    await openReport(page,base,{report:'active.md'});
    await page.locator('[data-term-toggle]').waitFor();
    // Next to the Terminal button, after Download PoC.
    await page.locator('[data-poc-download]').waitFor();
    assert.equal(await page.evaluate(()=>{const t=document.querySelector('[data-term-toggle]');return t.nextElementSibling.matches('[data-term-reason]')&&t.nextElementSibling.nextElementSibling.matches('[data-poc-download]')&&t.nextElementSibling.nextElementSibling.nextElementSibling.matches('[data-agent-toggle]');}),true);
    await page.waitForFunction(()=>document.querySelector('[data-agent-toggle]')?.disabled&&/finding folder/.test(document.querySelector('[data-agent-toggle]').title));
    const r=await reasonOf(page);
    assert.equal(r.disabled,true);
    assert.equal(r.title,'This report is not inside a finding folder (reports/<FID>-…/).','reuses the terminal /api/mount message');
    assert.equal(r.text,r.title);assert.equal(r.hidden,false);
    // The non-live view gets the button too.
    await openReport(page,base,{report:REPORT});
    await page.waitForFunction(()=>document.querySelector('[data-agent-toggle]')&&!document.querySelector('[data-agent-toggle]').disabled,null,{timeout:15000});
    assert.deepEqual(page.errors,[]);
  });
  // Outside a finding packet, with connect on: enabled; the popover has only the running agents.
  await withFixture('',async({base,newPage})=>{
    const page=await newPage();
    await openReport(page,base,{report:'active.md'});
    await page.waitForFunction(()=>{const b=document.querySelector('[data-agent-toggle]');return b&&!b.disabled&&/finding folder/.test(b.title);},null,{timeout:20000});
    assert.equal(await page.locator('[data-agent-reason]').isHidden(),true);
    assert.equal(await page.locator('[data-term-toggle]').isDisabled(),true,'the Terminal button stays disabled');
    await barToTop(page);
    await agentButton(page).click();
    const pop=popover(page);
    await pop.locator('[data-agent-list] .ra-row').first().waitFor({timeout:15000});
    assert.equal(await pop.locator('[data-agent-start-off]').textContent(),'This report is not inside a finding folder (reports/<FID>-…/).');
    assert.equal(await pop.locator('[data-agent-format], textarea, [data-agent-action="start"]').count(),0,'no chips, ask box or Start');
    assert.equal(await pop.locator('[data-agent-action="spawn-open"]').count(),0,'no spawn outside a finding folder');
    assert.match(await pop.locator('[data-agent-spawn-off]').textContent(),/needs a report inside a finding folder.*Agents page.*lane/);
    assert.deepEqual(await pop.locator('.ra-row').evaluateAll(rs=>rs.map(r=>r.dataset.agentPane)),['w1:p2','w1:p4','w1:p1'],'matched by the report\'s lane and program');
    await pop.locator('[data-agent-action="show-all"]').waitFor();
    for(const t of ['light','dark']){await theme(page,t);await page.waitForTimeout(150);await shot(page,`popover-outside-packet-${t}`,pop);}
    await theme(page,'light');
    await pop.locator('.ra-row[data-agent-pane="w1:p1"]').click();
    const id=await page.evaluate(()=>window.BoardTerminal.activeTab());
    assert.match(id,/^connect-/);
    await waitTab(page,id,/ATTACHED w1:p1/,'the attach from a report outside a packet');
    assert.equal(await page.locator('[data-term-tab-select="terminal"]').isDisabled(),true,'no shell outside a packet');
    assert.equal(await page.evaluate(()=>window.BoardTerminal.status),'idle');
    await page.locator(`[data-term-tab-close="${id}"]`).click();
    await page.waitForFunction(()=>!window.BoardTerminal.open,null,{timeout:5000});
    assert.deepEqual(page.errors,[]);
  });
  // No login, connect on or off: the button stays clickable so the popover can offer Log in.
  for(const mode of ['nologin','nologin,noconnect']){
    await withFixture(mode,async({base,newPage})=>{
      const page=await newPage();
      await openReport(page,base);
      await page.waitForFunction(()=>{const b=document.querySelector('[data-agent-toggle]');return b&&!b.disabled&&/Report agent: No sandbox login/.test(b.title);},null,{timeout:20000});
      await agentButton(page).click();
      const pop=popover(page);
      await pop.locator('[data-agent-login-needed="claude"]').waitFor();
      assert.equal(await pop.locator('[data-agent-start-off]').count(),0,'missing login is not a feature-off blocker');
      assert.equal(await pop.locator('[data-agent-login-settings="claude"]').textContent(),'Claude Code needs a sandbox login on Hoster — Open Settings');
      assert.equal(await pop.locator('[data-agent-action="start"]').isDisabled(),true);
      if(mode==='nologin,noconnect')await shot(page,'disabled-nologin-light',page.locator('#live-report-host .live-bar'));
      assert.deepEqual(page.errors,[]);
    });
  }
  for(const [mode,reason] of [['agentoff,noconnect','The report agent is off on this Board.'],['down','Terminal service unavailable.']]){
    await withFixture(mode,async({base,newPage})=>{
      const page=await newPage();
      await openReport(page,base);
      await page.waitForFunction(r=>document.querySelector('[data-agent-toggle]')?.title===r,reason,{timeout:20000});
      const r=await reasonOf(page);
      assert.equal(r.disabled,true,`${mode}: disabled`);
      assert.equal(r.text,reason,`${mode}: visible reason`);
      assert.deepEqual(page.errors,[]);
    });
  }
  await withFixture('nolive',async({base,newPage})=>{
    const page=await newPage();
    await openReport(page,base,{live:false});
    await page.waitForFunction(()=>document.querySelector('[data-agent-toggle]')&&!document.querySelector('[data-agent-toggle]').disabled,null,{timeout:20000});
    // Download PoC comes with the report's file list, a moment after the other two.
    await page.waitForFunction(()=>{const t=document.querySelector('[data-term-toggle]');const r=t?.nextElementSibling;return !document.getElementById('live-report-host')&&r?.matches('[data-term-reason]')&&r.nextElementSibling?.matches('[data-poc-download]')&&!!r.nextElementSibling.nextElementSibling?.matches('[data-agent-toggle]');},null,{timeout:10000})
      .catch(async()=>assert.fail(`non-live view: Terminal, Download PoC, Agent; is: ${await page.evaluate(()=>[...document.querySelector('[data-term-toggle]').parentElement.children].map(e=>Object.keys(e.dataset)[0]||e.tagName).join(' ')).catch(String)}`));
    assert.deepEqual(page.errors,[]);
  });
  await withFixture('noconnect',async({base,newPage})=>{
    const page=await newPage();
    await openReport(page,base);
    await page.waitForFunction(()=>document.querySelector('[data-agent-toggle]')&&!document.querySelector('[data-agent-toggle]').disabled,null,{timeout:15000});
    await agentButton(page).click();
    await popover(page).locator('[data-agent-connect-off]').waitFor();
    assert.equal(await popover(page).locator('[data-agent-connect-off]').textContent(),'Connecting to running agents is off on this Board.');
    assert.equal(await popover(page).locator('[data-agent-list],.ra-row').count(),0);
    assert.deepEqual(page.errors,[]);
  });
});

test('popover start, Agent tab output and typing through the filter, status dot, Stop with confirm, ask',{timeout:240000},async()=>{
  await withFixture('',async({base,newPage,dir})=>{
    const marker=path.join(dir,'pasted-marker');
    const page=await newPage();
    const wsCap=await tokenCapture(page);
    await openReport(page,base);
    const button=agentButton(page);
    await page.waitForFunction(()=>document.querySelector('[data-agent-toggle]')&&!document.querySelector('[data-agent-toggle]').disabled,null,{timeout:15000});
    await barToTop(page);
    await button.click();
    const pop=popover(page);
    await pop.waitFor();
    assert.deepEqual(await pop.locator('[data-agent-format]').allTextContents(),['Python','curl','Browser JS','Raw HTTP','Best fit']);
    await pop.locator('[data-agent-list] .ra-row').first().waitFor({timeout:15000});
    await insideViewport(page,pop,'popover');
    await noWrap(page,'[data-agent-popover] .badge, [data-agent-popover] .ra-chip, [data-agent-popover] .ra-row-title, [data-agent-popover] .ra-row-sub','popover pills and rows');
    for(const t of ['light','dark']){await theme(page,t);await page.waitForTimeout(150);await shot(page,`popover-${t}`,pop);}
    await theme(page,'light');
    const start=pop.locator('[data-agent-action="start"]');
    assert.equal(await start.isDisabled(),false,'no prompt is needed');
    assert.equal((await start.textContent()).trim(),'Spawn');
    assert.equal(await pop.locator('[data-agent-area-label]').textContent(),'First prompt (optional)');
    assert.equal(await pop.locator('input[name="agent-sandbox"]').isChecked(),true,'the sandbox side is the default');
    assert.equal(await pop.locator('select[name="agent-cli"]').inputValue(),'claude','defaults to the Settings choice');
    assert.equal(await pop.locator('select[name="agent-model"]').inputValue(),'claude-opus-5-5');
    assert.equal(await pop.locator('select[name="agent-effort"]').inputValue(),'high');
    assert.equal(await pop.locator('select[name="agent-permissions"]').inputValue(),'ask');
    assert.equal(await pop.locator('[data-agent-action="make-default"]').count(),0,'nothing differs from Settings');
    // Unsafe question text is refused before sending.
    await pop.locator('textarea[name="agent-ask"]').fill('why ‮ this');
    assert.match(await pop.locator('[data-agent-hint]').textContent(),/control or invisible characters/);
    assert.equal(await start.isDisabled(),true);
    await pop.locator('textarea[name="agent-ask"]').fill('');
    await pop.locator('[data-agent-format="python"]').click();
    assert.equal(await pop.locator('[data-agent-format="python"]').getAttribute('aria-pressed'),'true');
    assert.match(await start.textContent(),/Convert to Python/);
    // Under a picked chip the textarea is optional extra instructions, sent as note.
    assert.equal(await pop.locator('[data-agent-area-label]').textContent(),'Anything else? (optional)');
    await pop.locator('textarea[name="agent-ask"]').fill('Keep the curl as a fallback.');
    assert.match(await start.textContent(),/Convert to Python/);
    await pop.locator('select[name="agent-model"]').selectOption('opus');   // per-run override
    await start.click();
    await page.waitForFunction(()=>window.BoardTerminal.activeTab()==='agent',null,{timeout:15000});   // D1's running agent was on screen until now
    assert.deepEqual(page.starts[0],{selector:{family:'web_bounty',program:'synthetic-term',lane:'web',path:REPORT},task:{kind:'poc_format',format:'python',note:'Keep the curl as a fallback.'},cli:'claude',model:'opus',permissions:'ask',effort:'high'});
    assert.equal(await pop.count(),0,'popover closes after start');
    // Drawer on the Agent tab.
    // D1's running agent may have its tab too: it shows by itself when the report opens.
    assert.deepEqual((await page.locator('[data-term-tab-select]').allTextContents()).filter(t=>!t.includes('Lane hunter on D1')),['Terminal','Agent']);
    assert.equal(await page.locator('[data-term-tab-select="agent"]').getAttribute('aria-selected'),'true');
    let text=await waitTab(page,'agent',/READY/,'the fake CLI start');
    assert.match(text,/FAKE-CLI-START/);
    assert.match(text,/ARGV .*"--model", ?"opus"/);
    assert.match(text,/standalone Python PoC/,'the rendered task reached the CLI');
    assert.match(text,/Ryu's extra instructions for this change[^]*Keep the curl as a fallback\./,'the note reached the task');
    assert.match(text,/TOKEN_IS_DUMMY True/);
    assert.match(text,/MODEL-REPLY FAKE-REPLY-OK/,'model calls go through the relay to the fake upstream');
    assert.equal(await page.evaluate(()=>window.BoardTerminal.status),'idle','the shell is not attached while only the Agent tab was shown');
    // Typing goes to the agent.
    await typeInTab(page,'agent','hello-agent\n');
    await waitTab(page,'agent',/ECHO hello-agent/,'typed input');
    // The token scan's WebSocket capture sees the terminal frames both ways (review rv2 V7).
    assert.ok(wsCap.frames.some(f=>f.dir==='sent'&&/"t":"in"/.test(f.data)),'sent frames captured');
    assert.ok(wsCap.frames.some(f=>f.dir==='received'),'received frames captured');
    // Terminal output arrives as binary frames; the capture decodes them, so the echo is readable (review rv3 W1).
    assert.ok(wsCap.frames.some(f=>f.dir==='received'&&f.opcode===2&&/ECHO hello-agent/.test(f.data)),'binary output frames decoded for the scan');
    // The paste guard applies: unsafe clipboard text is refused, nothing reaches the CLI.
    const refused=await page.evaluate(marker=>{
      const area=document.querySelector('[data-term-tab-screen="agent"] textarea');
      const data=new DataTransfer();data.setData('text/plain',`echo hi\u001b[201~\ntouch ${marker}\n`);
      const event=new ClipboardEvent('paste',{clipboardData:data,bubbles:true,cancelable:true});
      area.dispatchEvent(event);return event.defaultPrevented;
    },marker);
    assert.equal(refused,true);
    assert.equal(await page.locator('[data-term-note]').textContent(),'Paste refused: the clipboard text contains control characters.');
    await page.waitForTimeout(400);
    assert.doesNotMatch(await tabText(page,'agent'),/pasted-marker/);
    // Status dot: quiet -> Waiting for you; output -> Working.
    await page.locator('[data-agent-state]').filter({hasText:'Waiting for you'}).waitFor({timeout:20000});
    assert.equal(await page.locator('[data-term-status]').textContent(),'Waiting for you','the drawer pill follows the Agent tab');
    await typeInTab(page,'agent','spam\n');
    await page.locator('[data-agent-state]').filter({hasText:'Working'}).waitFor({timeout:15000});
    await page.locator('[data-term-tab-select="agent"] .term-tab-dot[data-state="working"]').waitFor({timeout:5000});
    // Another device sees the running agent and joins the same session (scrollback included).
    const other=await newPage();
    await openReport(other,base);
    await other.locator('[data-agent-state]').filter({hasText:/Working|Waiting for you/}).waitFor({timeout:15000});
    assert.deepEqual(await other.evaluate(()=>window.BoardTerminal.tabs()),['agent']);
    await agentButton(other).click();
    await other.locator('[data-agent-action="stop"]').waitFor();
    assert.equal(await popover(other).locator('[data-agent-action="start"]').count(),0,'no second start while one runs');
    await waitTab(other,'agent',/ECHO hello-agent/,'scrollback on the second device');
    await other.close();
    for(const t of ['light','dark']){await theme(page,t);await page.waitForTimeout(150);await shot(page,`drawer-tabs-${t}`);}
    await theme(page,'light');
    await noWrap(page,'.term-tab-btn, [data-agent-state], .term-pill','tabs and status pills');
    // Switching tabs keeps the Agent tab attached (scrollback stays, no reattach).
    await page.locator('[data-term-tab-select="terminal"]').click();
    await page.locator('#term-drawer [data-term-status]').filter({hasText:'Connected'}).waitFor({timeout:20000});
    assert.equal(await page.locator('[data-term-reset]').isVisible(),true);
    await page.locator('[data-term-tab-select="agent"]').click();
    assert.match(await tabText(page,'agent'),/ECHO hello-agent/);
    assert.equal(await page.locator('[data-term-reset]').isVisible(),false,'shell actions hide on the Agent tab');
    // Stop asks first; Cancel keeps it running.
    await page.locator('[data-agent-state]').filter({hasText:/Waiting for you|Working/}).waitFor();
    await button.click();
    await pop.locator('[data-agent-action="stop"]').click();
    const dialog=page.locator('dialog.ledger-dialog');
    await dialog.waitFor();
    assert.equal(await dialog.locator('h2').textContent(),'Stop the agent?');
    await dialog.getByRole('button',{name:'Cancel'}).click();
    await page.waitForTimeout(300);
    assert.equal(await page.evaluate(()=>window.BoardReportAgent.session.state!=='none'),true,'still running after Cancel');
    if(await pop.count()===0)await button.click();
    await pop.locator('[data-agent-action="stop"]').click();
    await dialog.getByRole('button',{name:'Stop agent'}).click();
    await page.waitForFunction(()=>!window.BoardTerminal.tabs().includes('agent'),null,{timeout:20000});
    assert.equal(await page.locator('[data-agent-state]').isHidden(),true);
    assert.equal(await page.evaluate(()=>window.BoardReportAgent.session.state),'none');
    // Ask: the question is the task; no override when the Settings choice is kept.
    await button.click();
    await pop.locator('[data-agent-format="python"]').waitFor();
    await pop.locator('select[name="agent-model"]').selectOption('claude-opus-5-5');
    await pop.locator('textarea[name="agent-ask"]').fill('Which header does poc.py need?\r\nThanks');
    assert.equal(await pop.locator('[data-agent-action="start"]').isDisabled(),false);
    await pop.locator('[data-agent-action="start"]').click();
    await page.waitForFunction(()=>window.BoardTerminal.activeTab()==='agent',null,{timeout:15000});
    assert.deepEqual(page.starts[1].task,{kind:'ask',text:'Which header does poc.py need?\nThanks'},'LF line ends');
    // Every start names what the popover showed (review: never the server's current default).
    assert.deepEqual([page.starts[1].cli,page.starts[1].model,page.starts[1].permissions,page.starts[1].effort],['claude','claude-opus-5-5','ask','high']);
    text=await waitTab(page,'agent',/READY/,'second start');
    assert.match(text,/Which header does poc\.py need\?/);
    // Exit: the button and the tab say so.
    await typeInTab(page,'agent','quit\n');
    await page.locator('[data-agent-state]').filter({hasText:'Exited'}).waitFor({timeout:15000});
    await page.locator('[data-term-meta]').filter({hasText:'exit code 7'}).waitFor({timeout:5000});
    assert.equal(fs.existsSync(marker),false);
    assert.deepEqual(page.errors,[]);
  });
});

test('Convert on code blocks: starts with task.block; report and editor stay byte-identical; copies clean; unsafe block disabled',{timeout:240000},async()=>{
  await withFixture('',async({base,newPage,lane})=>{
    const reportFile=path.join(lane,'reports/D1-sqli-login/example-com-sqli-D1.md');
    const original=fs.readFileSync(reportFile,'utf8');
    const page=await newPage();
    await openReport(page,base);
    await sideBySide(page);
    const bars=page.locator('#live-report-host .editor-preview-side [data-term-controls]');
    await page.waitForFunction(()=>document.querySelectorAll('#live-report-host .editor-preview-side [data-term-action="agent-convert"]').length===6,null,{timeout:15000});
    // Convert sits in the Board-only bar, before Checked.
    assert.equal(await bars.nth(2).evaluate(b=>b.querySelector('[data-term-action="agent-convert"]').nextElementSibling.matches('.term-check')),true);
    await bars.nth(2).locator('[data-term-action="agent-convert"]').click();
    const menu=page.locator('[data-agent-convert-menu]');
    await menu.waitFor();
    assert.deepEqual(await menu.locator('[data-agent-format]').allTextContents(),['Python','curl','Browser JS','Raw HTTP','Best fit']);
    await insideViewport(page,menu,'convert menu');
    await noWrap(page,'[data-agent-convert-menu] .ra-chip','convert chips');
    for(const t of ['light','dark']){await theme(page,t);await page.waitForTimeout(150);await shot(page,`convert-menu-${t}`);}
    await theme(page,'light');
    await menu.locator('[data-agent-format="curl"]').click();
    await page.waitForFunction(()=>window.BoardTerminal.activeTab()==='agent',null,{timeout:15000});
    assert.deepEqual(page.starts[0].task,{kind:'poc_format',format:'curl',block:{text:'print("hello from python")\n',lang:'python',index:2}});
    assert.deepEqual([page.starts[0].cli,page.starts[0].model,page.starts[0].permissions,page.starts[0].effort],['claude','claude-opus-5-5','ask','high'],'Convert sends the Settings choice it names');
    const text=await waitTab(page,'agent',/READY/,'the fake CLI start');
    assert.match(text,/block 3, language `python`/);
    assert.match(text,/hello from python/);
    // While it runs, Convert is disabled with the reason.
    await page.waitForFunction(()=>document.querySelector('#live-report-host .editor-preview-side [data-term-action="agent-convert"]').disabled);
    assert.match(await bars.nth(0).locator('[data-term-action="agent-convert"]').getAttribute('title'),/already running/);
    // The report and the editor are untouched; copies of the preview carry no control text.
    assert.equal(await page.evaluate(()=>document.querySelector('#live-report-host .CodeMirror').CodeMirror.getValue()),original);
    assert.equal(fs.readFileSync(reportFile,'utf8'),original);
    const copied=await page.evaluate(()=>{
      const preview=document.querySelector('#live-report-host .editor-preview-side');
      const range=document.createRange();range.selectNodeContents(preview);
      const s=window.getSelection();s.removeAllRanges();s.addRange(range);
      const data=new DataTransfer();
      document.dispatchEvent(new ClipboardEvent('copy',{clipboardData:data,bubbles:true,cancelable:true}));
      return {text:data.getData('text/plain'),html:data.getData('text/html')};
    });
    assert.match(copied.text,/hello from python/);
    assert.doesNotMatch(copied.text,/Convert|Checked/);
    assert.doesNotMatch(copied.html,/agent-convert|fa-exchange|data-term/);
    assert.equal(await bars.nth(2).locator('[data-term-action="agent-convert"]').evaluate(b=>getComputedStyle(b.closest('[data-term-controls]')).userSelect),'none');
    // A block that fails the typing filter: Convert disabled with the same message.
    await openReport(page,base,{report:'D11-ctrl/example-com-ctrl-D11.md'});
    await sideBySide(page);
    await page.waitForFunction(()=>document.querySelector('#live-report-host .editor-preview-side [data-term-unsafe]'),null,{timeout:15000});
    await page.waitForFunction(()=>[...document.querySelectorAll('#live-report-host .editor-preview-side [data-term-controls]')].some(b=>b.querySelector('[data-term-unsafe]')&&b.querySelector('[data-term-action="agent-convert"]')),null,{timeout:15000});
    const unsafeConvert=await page.evaluate(()=>{const b=[...document.querySelectorAll('#live-report-host .editor-preview-side [data-term-controls]')].find(x=>x.querySelector('[data-term-unsafe]')).querySelector('[data-term-action="agent-convert"]');return {disabled:b.disabled,title:b.title};});
    assert.deepEqual(unsafeConvert,{disabled:true,title:UNSAFE_MESSAGE});
    assert.deepEqual(page.errors,[]);
  });
});

test('connect list: lane matches first, Show all, escaped strings; a connect tab attaches and takes input',{timeout:240000},async()=>{
  await withFixture('',async({base,newPage,herdr_log})=>{
    const page=await newPage();
    await openReport(page,base);
    await page.waitForFunction(()=>document.querySelector('[data-agent-toggle]')&&!document.querySelector('[data-agent-toggle]').disabled,null,{timeout:15000});
    await barToTop(page);
    await agentButton(page).click();
    const pop=popover(page);
    await pop.locator('[data-agent-list] .ra-row').first().waitFor({timeout:15000});
    assert.equal(await pop.locator('.ra-connect h3').textContent(),'Agents on Hoster');
    assert.match(await pop.locator('.ra-connect').textContent(),/real sessions on Hoster.*What you type goes straight to the agent/);
    const rows=()=>pop.locator('.ra-row').evaluateAll(rs=>rs.map(r=>({pane:r.dataset.agentPane,match:r.dataset.agentMatch,title:r.querySelector('.ra-row-title').textContent,sub:r.querySelector('.ra-row-sub').textContent,kind:r.querySelector('[data-agent-kind]').textContent,status:r.querySelector('[data-agent-status]').textContent,unsafe:!!r.querySelector('[data-agent-unsafe]')})));
    let list=await rows();
    assert.deepEqual(list.map(r=>r.pane),['w1:p2','w1:p4','w1:p1'],'lane matches first, then program');
    assert.deepEqual(list[0],{pane:'w1:p2',match:'lane',title:'Lane hunter on D1',sub:'web_bounty/synthetic-term/web/reports/D1-sqli-login',kind:'OMP',status:'working',unsafe:false});
    assert.equal(list[1].title,'evil\\x1b]0;x\\x07\\u202etitle','escaped value shown as text');
    assert.equal(list[1].unsafe,true);
    assert.equal(await page.evaluate(()=>document.querySelector('[data-agent-popover]').innerHTML.includes('‮')),false);
    // Show all reloads with all=1 and includes agents outside Shared.
    await pop.locator('[data-agent-action="show-all"]').click();
    await pop.locator('.ra-connect h3').filter({hasText:'All agents on Hoster'}).waitFor();
    await page.waitForFunction(()=>[...document.querySelectorAll('.ra-row')].some(r=>r.dataset.agentPane==='w1:p3'),null,{timeout:15000});
    list=await rows();
    const outside=list.find(r=>r.pane==='w1:p3');
    assert.equal(outside.sub,'outside Shared');
    assert.equal(outside.match,'');
    assert.deepEqual(list.map(r=>r.pane),['w1:p2','w1:p4','w1:p1','w1:p3'],'Show all keeps lane, then program matches first; the rest last');
    for(const t of ['light','dark']){await theme(page,t);await page.waitForTimeout(150);await shot(page,`connect-list-${t}`,pop);}
    await theme(page,'light');
    await noWrap(page,'.ra-row .badge, .ra-row-title, .ra-row-sub','connect rows');
    // Connect to the lane agent: a closable tab, attached over kind=connect.
    await pop.locator('.ra-row[data-agent-pane="w1:p2"]').click();
    const id=await page.evaluate(()=>window.BoardTerminal.activeTab());
    assert.match(id,/^connect-[0-9a-f]{12}$/);
    assert.equal(await page.locator(`[data-term-tab-select="${id}"]`).textContent(),'OMP · Lane hunter on D1');
    await waitTab(page,id,/ATTACHED w1:p2/,'the fake Herdr attach');
    await page.locator('[data-term-status]').filter({hasText:'Connected'}).waitFor({timeout:10000});
    assert.match(await page.locator('[data-term-meta]').textContent(),/Real session on Hoster/);
    assert.equal(await page.locator('#term-drawer .term-title-text').textContent(),'Hoster','not called a sandbox');
    await typeInTab(page,id,'hello-herdr\n');
    await waitTab(page,id,/AGENT-ECHO hello-herdr/,'typed input');
    const log=fs.readFileSync(herdr_log,'utf8').split('\n').filter(Boolean).map(JSON.parse);
    const attach=log.find(e=>e.argv&&e.argv.includes('attach'));
    assert.deepEqual(attach.argv,['--session','test-session','agent','attach','w1:p2'],'no --takeover');
    for(const t of ['light','dark']){await theme(page,t);await page.waitForTimeout(150);await shot(page,`connect-tab-${t}`);}
    await theme(page,'light');
    // Closing the tab detaches it.
    await page.locator(`[data-term-tab-close="${id}"]`).click();
    assert.equal(await page.locator(`[data-term-tab-select="${id}"]`).count(),0);
    assert.equal(await page.evaluate(()=>window.BoardTerminal.activeTab()),'terminal');
    assert.deepEqual(page.errors,[]);
  });
});

test('a finished agent clears in Herdr when it is opened or used, never from an idle or unfocused view',{timeout:120000},async()=>{
  await withFixture('',async({base,newPage,herdr_state})=>{
    const page=await newPage();
    const read=()=>JSON.parse(fs.readFileSync(herdr_state,'utf8')), status=()=>read().agents.find(a=>a.pane_id==='w1:p4').agent_status;
    const write=change=>{const data=read();change(data);fs.writeFileSync(herdr_state+'.t',JSON.stringify(data));fs.renameSync(herdr_state+'.t',herdr_state);};
    const finish=()=>write(d=>{d.agents.find(a=>a.pane_id==='w1:p4').agent_status='done';});
    const becomes=async(want,label)=>{for(let i=0;i<80&&status()!==want;i++)await page.waitForTimeout(50);assert.equal(status(),want,label);};
    const stays=async(ms,label)=>{await page.waitForTimeout(ms);assert.equal(status(),'done',label);};
    write(d=>{d.focused_pane_id='w1:p2';});
    await openReport(page,base);
    await barToTop(page);
    await agentButton(page).click();
    await popover(page).locator('.ra-row[data-agent-pane="w1:p4"]').waitFor({timeout:15000});
    await stays(300,'listing it is not opening it');
    await popover(page).locator('.ra-row[data-agent-pane="w1:p4"]').click();
    const id=await page.evaluate(()=>window.BoardTerminal.activeTab());
    await waitTab(page,id,/ATTACHED w1:p4/,'attached');
    await becomes('idle','opening it clears it');
    for(let i=0;i<80&&read().focused_pane_id!=='w1:p2';i++)await page.waitForTimeout(50); // the step after clearing it
    assert.equal(read().focused_pane_id,'w1:p2','Herdr went back to where it was');
    // It finishes again with the mouse resting in the open view and the page moving under it: nobody is there.
    const box=await page.locator(`[data-term-tab-screen="${id}"]`).boundingBox(), x=box.x+box.width/2, y=box.y+box.height/2;
    await page.mouse.move(x,y);await page.mouse.move(x+5,y);
    await page.waitForTimeout(2000);
    finish();
    await page.evaluate(()=>{document.querySelector('#term-drawer').style.transform='translateY(3px)';});
    await stays(2500,'an open view nobody touches');
    await page.evaluate(()=>{document.querySelector('#term-drawer').style.transform='';});
    await page.mouse.move(x+40,y+10);
    await becomes('idle','moving the mouse over it');
    // Input while another window has the focus does not count; the next key once it is back does.
    await page.waitForTimeout(1600);
    finish();
    await page.evaluate(()=>{document.hasFocus=()=>false;});
    await page.mouse.move(x,y);
    await stays(1800,'the Board window is not focused');
    await page.evaluate(()=>{delete document.hasFocus;});
    await typeInTab(page,id,'a');
    await becomes('idle','typing in it');
    // Working elsewhere on the page is not looking at the agent.
    await page.waitForTimeout(1600);
    finish();
    await page.locator('#live-report-host .CodeMirror').click({position:{x:80,y:20}});await page.keyboard.press('ArrowRight');
    await stays(1800,'using the report beside it');
    // Reloading brings the tab back by itself; that is not a look either.
    await page.reload();
    await waitTab(page,id,/ATTACHED w1:p4/,'attached again');
    await stays(1800,'a tab that came back after a reload');
    // A failure says so and leaves the status alone.
    write(d=>{d.api_error={'agent.focus':{code:'boom',message:'x'}};});
    await typeInTab(page,id,'b');
    await page.locator('#term-drawer').getByText('still shows as done in Herdr').waitFor({timeout:5000});
    assert.equal(status(),'done');
    assert.deepEqual(page.errors,[]);
  });
});

// -- agent controls (Ryu, 2026-12-11): named models, reasoning, permission modes, Update Claude --------
const SECOND_REPORT='D10-xss/example-com-xss-D10.md';
test('agent controls: reasoning and permissions in Settings and the popover, Make default, Update Claude; the mode reaches the CLI',{timeout:240000},async()=>{
  await withFixture('',async({base,newPage,dir})=>{
    const page=await newPage();
    await page.goto(`${base}/#/settings`);
    const section=page.locator('[data-settings-group="terminal"] [data-settings-section="agent"]');
    await section.locator('select[name="set-agent-permissions"]').waitFor({timeout:15000});
    // The Settings view re-renders when the Board's data finishes loading (unsaved picks reset: BUGFIXES.md).
    await dismissToasts(page);
    const stored=()=>JSON.parse(fs.readFileSync(path.join(dir,'term-state','agent-settings.json'),'utf8'));
    await section.locator('select[name="set-agent-permissions"]').selectOption('bypass');
    assert.match(await section.locator('[data-agent-perm-note="bypass"]').textContent(),/without asking/,'the dangerous mode says what it does');
    await section.locator('select[name="set-agent-effort"]').selectOption('max');
    await section.locator('[data-agent-save]').click();
    await section.locator('[data-agent-settings-msg]').filter({hasText:'Saved for every device.'}).waitFor();
    assert.equal(stored().report_agent_permissions,'bypass');
    assert.equal(stored().report_agent_effort,'max');
    // Update Claude runs the configured binary's updater on Hoster (the fake CLI prints like "claude update").
    const upd=section.locator('[data-agent-update]');
    assert.match(await upd.textContent(),/Claude Code \(version unknown\) on Hoster/);
    await upd.locator('[data-agent-action="update-cli"]').click();
    await section.locator('[data-agent-update-msg]').filter({hasText:/Already up to date/}).waitFor({timeout:30000});
    for(const t of ['light','dark']){await theme(page,t);await page.waitForTimeout(150);await dismissToasts(page);await shot(page,`controls-settings-${t}`,page.locator('[data-settings-group="terminal"]'));}
    await theme(page,'light');
    // The popover starts from the Settings choice and can change it for one run or for good.
    await openReport(page,base);
    const button=agentButton(page);
    await page.waitForFunction(()=>{const b=document.querySelector('[data-agent-toggle]');return b&&!b.disabled;},null,{timeout:15000});
    await barToTop(page);
    await button.click();
    const pop=popover(page);
    await pop.locator('select[name="agent-permissions"]').waitFor();
    assert.equal(await pop.locator('select[name="agent-permissions"]').inputValue(),'bypass','defaults to Settings');
    assert.equal(await pop.locator('select[name="agent-effort"]').inputValue(),'max');
    assert.match(await pop.locator('[data-agent-perm-note="bypass"]').textContent(),/without asking/);
    await pop.locator('select[name="agent-permissions"]').selectOption('auto');
    await pop.locator('select[name="agent-effort"]').selectOption('low');
    await pop.locator('[data-agent-action="make-default"]').click();
    await pop.locator('[data-agent-saved]').waitFor();
    assert.equal(stored().report_agent_permissions,'auto');
    assert.equal(stored().report_agent_effort,'low');
    assert.equal(await pop.locator('[data-agent-action="make-default"]').count(),0,'matches the default now');
    await pop.locator('select[name="agent-effort"]').selectOption('xhigh');   // this run only
    await pop.locator('textarea[name="agent-ask"]').fill('Hi');
    await insideViewport(page,pop,'popover with the agent controls');
    for(const t of ['light','dark']){await theme(page,t);await page.waitForTimeout(150);await shot(page,`controls-popover-${t}`,pop);}
    await theme(page,'light');
    await pop.locator('[data-agent-action="start"]').click();
    await page.waitForFunction(()=>window.BoardTerminal.activeTab()==='agent',null,{timeout:15000});
    assert.deepEqual(page.starts[0],{selector:{family:'web_bounty',program:'synthetic-term',lane:'web',path:REPORT},task:{kind:'ask',text:'Hi'},cli:'claude',model:'claude-opus-5-5',permissions:'auto',effort:'xhigh'});
    const text=await waitTab(page,'agent',/READY/,'start');
    assert.match(text,/ARGV .*"--effort", ?"xhigh", ?"--permission-mode", ?"auto"/);
    assert.match(text.replace(/\s+/g,' '),/runs in auto mode/,'the prompt says what the mode means');
    await page.waitForFunction(()=>window.BoardReportAgent.session.permissions==='auto',null,{timeout:15000});
    await button.click();
    await pop.locator('.ra-live').waitFor();
    // The live section shows the run's settings as chips (they can be changed in place: "live settings" test).
    const chips=pop.locator('[data-agent-live-controls="pop"]');
    assert.equal(await chips.locator('.ra-chip-static').textContent(),'Claude Code');
    assert.deepEqual([await chips.locator('select[name="pop-live-model"]').inputValue(),await chips.locator('select[name="pop-live-effort"]').inputValue(),await chips.locator('select[name="pop-live-permissions"]').inputValue()],['claude-opus-5-5','xhigh','auto']);
    assert.match(await chips.locator('select[name="pop-live-effort"] option:checked').textContent(),/Extra high reasoning/);
    assert.equal(await pop.locator('[data-agent-mode-copy]').getAttribute('data-agent-mode-copy'),'auto');
    assert.equal(await page.locator('#term-drawer select[name="drawer-live-permissions"]').inputValue(),'auto','the Agent tab header chips');
    assert.deepEqual(page.errors,[]);
  });
});

test('writer and layout: the agent that wrote the report comes first; drawer tabs come back after Settings, another report and a reload',{timeout:240000},async()=>{
  await withFixture('writer',async({base,newPage})=>{
    const page=await newPage();
    await openReport(page,base);
    const button=agentButton(page);
    await page.waitForFunction(()=>{const b=document.querySelector('[data-agent-toggle]');return b&&!b.disabled;},null,{timeout:15000});
    // The Agent button says the writer runs (one quiet list request per report).
    await page.locator('[data-agent-writer-live]:not([hidden])').waitFor({timeout:15000});
    assert.match(await button.getAttribute('title'),/agent that wrote this report is running/);
    await barToTop(page);
    await button.click();
    const pop=popover(page);
    const writer=pop.locator('[data-agent-writer="session"]');
    await writer.waitFor({timeout:15000});
    assert.equal(await writer.locator('.ra-row-title').textContent(),'Outside agent','listed although it works outside the program');
    assert.equal(await writer.locator('[data-agent-writer-match]').textContent(),'Same session');
    assert.equal(await pop.locator('[data-agent-list] [data-agent-pane="w1:p3"]').count(),0,'not listed twice');
    await insideViewport(page,pop,'popover with the writer');
    await noWrap(page,'[data-agent-popover] .badge, [data-agent-popover] .ra-row-title','writer pills');
    for(const t of ['light','dark']){await theme(page,t);await page.waitForTimeout(150);await shot(page,`writer-${t}`,pop);}
    await theme(page,'light');
    await writer.locator('[data-agent-action="open-writer"]').click();
    const connectId=await page.evaluate(()=>window.BoardTerminal.activeTab());
    assert.match(connectId,/^connect-/);
    await waitTab(page,connectId,/ATTACHED w1:p3/,'attach to the writer');
    // Settings and back: the connect tab is registered again and active; the shell never attached.
    await page.locator('a[data-view="settings"]').first().click();
    await page.locator('[data-settings-section="agent"]').waitFor({timeout:15000});
    assert.deepEqual(await page.evaluate(()=>window.BoardTerminal.tabs()),[]);
    await page.goBack();
    await page.locator('#live-report-host .live-editor .CodeMirror').waitFor({timeout:15000});
    if(await page.locator('#report-select').inputValue()!==REPORT)await page.locator('#report-select').selectOption(REPORT);
    await page.waitForFunction(id=>window.BoardTerminal.activeTab()===id,connectId,{timeout:15000});
    assert.equal(await page.evaluate(()=>window.BoardTerminal.status),'idle','no shell behind the restored tab');
    await waitTab(page,connectId,/ATTACHED w1:p3/,'reattached after Settings');
    // Another report starts on its own layout (Terminal); coming back restores this one.
    await page.locator('#report-select').selectOption(SECOND_REPORT);
    await page.waitForFunction(()=>window.BoardTerminal.selector()?.path==='D10-xss/example-com-xss-D10.md',null,{timeout:15000});
    await page.waitForFunction(()=>window.BoardTerminal.activeTab()==='terminal'&&window.BoardTerminal.tabs().length===0,null,{timeout:15000});
    await page.locator('#report-select').selectOption(REPORT);
    await page.waitForFunction(id=>window.BoardTerminal.activeTab()===id,connectId,{timeout:15000});
    // The Agent tab too: start one, leave, come back, also after a reload.
    await button.click();
    await pop.locator('textarea[name="agent-ask"]').fill('Hi');
    await pop.locator('[data-agent-action="start"]').click();
    await page.waitForFunction(()=>window.BoardTerminal.activeTab()==='agent',null,{timeout:15000});
    await page.locator('a[data-view="settings"]').first().click();
    await page.locator('[data-settings-section="agent"]').waitFor({timeout:15000});
    await page.goBack();
    if(await page.locator('#report-select').inputValue()!==REPORT)await page.locator('#report-select').selectOption(REPORT);
    await page.waitForFunction(()=>window.BoardTerminal.activeTab()==='agent',null,{timeout:15000});
    assert.deepEqual((await page.evaluate(()=>window.BoardTerminal.tabs())).sort(),['agent',connectId].sort(),'both tabs are back');
    await page.reload();
    await page.locator('#live-report-host .live-editor .CodeMirror').waitFor({timeout:15000}).catch(()=>{});
    if(await page.locator('#report-select').count()&&await page.locator('#report-select').inputValue()!==REPORT)await openReport(page,base);
    await page.waitForFunction(()=>window.BoardTerminal.activeTab()==='agent',null,{timeout:20000});
    // Picking Terminal is remembered as well.
    await page.locator('[data-term-tab-select="terminal"]').click();
    await page.locator('#report-select').selectOption(SECOND_REPORT);
    await page.waitForFunction(()=>window.BoardTerminal.selector()?.path==='D10-xss/example-com-xss-D10.md',null,{timeout:15000});
    await page.locator('#report-select').selectOption(REPORT);
    await page.waitForFunction(()=>window.BoardTerminal.selector()?.path==='D1-sqli-login/example-com-sqli-D1.md',null,{timeout:15000});
    await page.waitForTimeout(1500);
    assert.equal(await page.evaluate(()=>window.BoardTerminal.activeTab()),'terminal');
    assert.deepEqual(page.errors,[]);
  });
});

// -- a running agent's settings changed in place; copying from the Agent tab (Ryu, 2026-12-11) -------------
test('live settings: model, reasoning and mode chips restart the running agent with --continue; OSC 52 copies need the user',{timeout:240000},async()=>{
  await withFixture('',async({base,newPage})=>{
    const page=await newPage();
    await page.context().grantPermissions(['clipboard-read','clipboard-write'],{origin:base});
    const reconfigures=[];page.on('request',r=>{if(r.method()==='POST'&&r.url().endsWith('/api/agent/reconfigure'))reconfigures.push(JSON.parse(r.postData()));});
    await openReport(page,base);
    const button=agentButton(page);
    await page.waitForFunction(()=>{const b=document.querySelector('[data-agent-toggle]');return b&&!b.disabled;},null,{timeout:15000});
    await barToTop(page);
    await button.click();
    const pop=popover(page);
    await pop.locator('textarea[name="agent-ask"]').fill('Hi');
    await pop.locator('[data-agent-action="start"]').click();
    await page.waitForFunction(()=>window.BoardTerminal.activeTab()==='agent',null,{timeout:15000});
    await waitTab(page,'agent',/READY/,'start');
    // The Agent tab header: CLI, model, reasoning, mode as chips.
    const head=page.locator('#term-drawer [data-agent-live-controls="drawer"]');
    await head.locator('select[name="drawer-live-model"]').waitFor({timeout:15000});
    assert.equal(await head.locator('.ra-chip-static').textContent(),'Claude Code');
    assert.equal(await head.locator('select[name="drawer-live-model"]').inputValue(),'claude-opus-5-5');
    assert.equal(await head.locator('select[name="drawer-live-effort"]').inputValue(),'high');
    assert.equal(await head.locator('select[name="drawer-live-permissions"]').inputValue(),'ask');
    assert.doesNotMatch(await page.locator('#term-drawer [data-term-meta]').textContent(),/Opus|reasoning/,'the chips replace the text');
    for(const t of ['light','dark']){await theme(page,t);await page.waitForTimeout(150);await shot(page,`live-chips-${t}`,page.locator('#term-drawer .term-head'));}
    await theme(page,'light');
    // Model and reasoning: waiting agent, no question; restarted with --continue, no new message.
    await page.waitForFunction(()=>window.BoardReportAgent.session.state==='waiting',null,{timeout:20000});
    await head.locator('select[name="drawer-live-model"]').selectOption('claude-opus-5');
    await page.waitForFunction(()=>window.BoardReportAgent.session.model==='claude-opus-5',null,{timeout:15000});
    assert.deepEqual(reconfigures[0],{selector:{family:'web_bounty',program:'synthetic-term',lane:'web',path:REPORT},model:'claude-opus-5'});
    let text=await waitTab(page,'agent',/ARGV \["--continue", ?"--model", ?"claude-opus-5"/,'restart with the new model');
    assert.equal(await page.locator('dialog').count(),0,'no question while the agent waits');
    await page.waitForFunction(()=>window.BoardReportAgent.session.state==='waiting',null,{timeout:20000});   // a working agent asks first
    await head.locator('select[name="drawer-live-effort"]').waitFor();
    await page.locator('#term-drawer select[name="drawer-live-effort"]').selectOption('max');
    await page.waitForFunction(()=>window.BoardReportAgent.session.effort==='max',null,{timeout:15000});
    await waitTab(page,'agent',/"--effort", ?"max"/,'restart with max reasoning');
    // Dangerous mode asks first; the agent is told about the change.
    await page.waitForFunction(()=>window.BoardReportAgent.session.state==='waiting',null,{timeout:20000});
    await page.locator('#term-drawer select[name="drawer-live-permissions"]').selectOption('bypass');
    const dialog=page.locator('dialog[open]');
    await dialog.waitFor();
    assert.match(await dialog.textContent(),/without asking/);
    await dialog.getByRole('button',{name:'Restart with it'}).click();
    await page.waitForFunction(()=>window.BoardReportAgent.session.permissions==='bypass',null,{timeout:15000});
    text=await waitTab(page,'agent',/--dangerously-skip-permissions/,'restart in bypass');
    assert.match(text.replace(/\s+/g,' '),/permission mode to/,'the message about the change reached the agent');
    assert.equal(await page.locator('#term-drawer select[name="drawer-live-permissions"]').getAttribute('data-mode'),'bypass');
    // Back to a stricter mode needs a Reset: refused, chip back to the running mode.
    await page.locator('#term-drawer select[name="drawer-live-permissions"]').selectOption('ask');
    await page.locator('#toasts .toast').filter({hasText:/Start over/}).waitFor({timeout:15000});
    assert.equal(await page.locator('#term-drawer select[name="drawer-live-permissions"]').inputValue(),'bypass');
    // The popover shows the same chips, and Start over for a running agent.
    await button.click();
    await pop.locator('[data-agent-live-controls="pop"] select[name="pop-live-model"]').waitFor();
    assert.equal(await pop.locator('select[name="pop-live-model"]').inputValue(),'claude-opus-5');
    assert.equal(await pop.locator('.ra-live [data-agent-action="start-over"]').count(),1);
    await page.keyboard.press('Escape');
    // Copy: Claude Code's full-screen view copies with OSC 52 after the user's selection; a write long after
    // the user's last action is ignored.
    await page.evaluate(()=>navigator.clipboard.writeText('BEFORE'));
    await typeInTab(page,'agent','osc52\n');
    await waitTab(page,'agent',/OSC52-SENT osc52$/m,'osc52');
    await page.waitForFunction(async()=>(await navigator.clipboard.readText())==='COPIED-FROM-AGENT',null,{timeout:5000});
    await typeInTab(page,'agent','osc52late\n');
    await waitTab(page,'agent',/OSC52-SENT osc52late/,'late osc52');
    await page.waitForTimeout(300);
    assert.equal(await page.evaluate(()=>navigator.clipboard.readText()),'COPIED-FROM-AGENT','a write without a recent user action is ignored');
    assert.match(await page.locator('#term-drawer').textContent(),/tried to set the clipboard without your action/);
    assert.deepEqual(page.errors,[]);
  });
});

// -- Agents page and saved conversations (Ryu, 2026-12-11) --------------------------------------------
test('agents page: rename, stop, saved conversation, resume, open, clean up; Herdr names; popover resume; Settings clean up all',{timeout:300000},async()=>{
  await withFixture('',async({base,newPage})=>{
    const page=await newPage();
    await openReport(page,base);
    const button=agentButton(page);
    await page.waitForFunction(()=>{const b=document.querySelector('[data-agent-toggle]');return b&&!b.disabled;},null,{timeout:15000});
    await barToTop(page);
    await button.click();
    const pop=popover(page);
    await pop.locator('textarea[name="agent-ask"]').fill('Hi');
    await pop.locator('[data-agent-action="start"]').click();
    await page.waitForFunction(()=>window.BoardTerminal.activeTab()==='agent',null,{timeout:15000});
    await waitTab(page,'agent',/TRANSCRIPT saved/,'the transcript in the saved folder');
    // The Agents page from the sidebar.
    await page.locator('a[data-view="agents"]').first().click();
    const row=page.locator('[data-ag-sandbox] .ag-row').first();
    await row.waitFor({timeout:15000});
    assert.equal(await page.locator('#breadcrumb').textContent(),'Agents');
    assert.match(await row.locator('.ag-sub').textContent(),/synthetic-term \/ web \/ D1-sqli-login\/example-com-sqli-D1\.md/);
    assert.match(await row.locator('.ra-pill').textContent(),/Working|Waiting for you|Starting/);
    assert.equal(await row.locator('select[name="ag-model"]').inputValue(),'claude-opus-5-5');
    // Rename it.
    await row.locator('[data-ag-rename]').click();
    await row.locator('.ag-name-input').fill('SQLi helper');
    await row.locator('.ag-name-input').press('Enter');
    await page.waitForFunction(()=>document.querySelector('[data-ag-sandbox] .ag-title')?.textContent==='SQLi helper',null,{timeout:15000});
    // Herdr agents: listed, named in the Board, never stopped from here.
    const herdr=page.locator('[data-ag-herdr] .ag-row');
    await herdr.first().waitFor({timeout:15000});
    assert.equal(await herdr.count(),4);
    assert.equal(await page.locator('[data-ag-herdr] [data-ag-clean], [data-ag-herdr] [data-ag-stop]').count(),0,'no stop or clean up for real Hoster sessions');
    const recon=page.locator('[data-ag-herdr-row="term_a1"]');
    await recon.locator('[data-ag-rename]').click();
    await recon.locator('.ag-name-input').fill('Recon lead');
    await recon.locator('[data-ag-name-save]').click();
    await page.waitForFunction(()=>document.querySelector('[data-ag-herdr-row="term_a1"] .ag-title')?.textContent==='Recon lead',null,{timeout:15000});
    for(const t of ['light','dark']){await theme(page,t);await page.waitForTimeout(200);await dismissToasts(page);await shot(page,`agents-page-${t}`,page.locator('#agents-host'));}
    await theme(page,'light');
    // Stop: the conversation is kept ("Stopped" with Resume), as after a service restart.
    await row.locator('[data-ag-stop]').click();
    await page.locator('dialog[open]').getByRole('button',{name:'Stop agent'}).click();
    await page.locator('[data-ag-sandbox] .ag-row[data-ag-state="stopped"]').waitFor({timeout:15000});
    // Resume with another model from the page.
    const stopped=page.locator('[data-ag-sandbox] .ag-row').first();
    await stopped.locator('select[name="ag-model"]').selectOption('claude-opus-5');
    await stopped.locator('[data-ag-resume]').click();
    await page.locator('[data-ag-sandbox] .ag-row[data-ag-state="working"], [data-ag-sandbox] .ag-row[data-ag-state="waiting"]').waitFor({timeout:20000});
    // Open: the report, on its Agent tab, named.
    await page.locator('[data-ag-sandbox] [data-ag-open]').first().click();
    await page.waitForFunction(()=>window.BoardTerminal.activeTab()==='agent',null,{timeout:20000});
    await page.locator('[data-term-tab-select="agent"]').filter({hasText:'SQLi helper'}).waitFor({timeout:15000}); // the name comes with the next status
    assert.equal(await page.locator('[data-term-tab-select="agent"]').textContent(),'Agent · SQLi helper');
    const text=await waitTab(page,'agent',/ARGV \["--continue", ?"--model", ?"claude-opus-5"/,'resumed with --continue');
    assert.equal(await page.locator('[data-term-tab-select="agent"]').textContent(),'Agent · SQLi helper','connecting the terminal does not drop the name');
    assert.doesNotMatch(text,/"--", ?"Read/,'no new task message on resume');
    // Popover: stop, then the saved conversation offers Resume.
    await button.click();
    await pop.locator('[data-agent-action="stop"]').click();
    await page.locator('dialog[open]').getByRole('button',{name:'Stop agent'}).click();
    await page.waitForFunction(()=>window.BoardReportAgent.session.stored,null,{timeout:20000});
    if(await pop.count()===0)await button.click();
    const saved=pop.locator('[data-agent-saved]');
    await saved.waitFor({timeout:15000});
    assert.match(await saved.locator('h3').textContent(),/Saved conversation: SQLi helper/);
    assert.equal(await saved.locator('select[name="resume-model"]').inputValue(),'claude-opus-5');
    await insideViewport(page,pop,'popover with a saved conversation');
    for(const t of ['light','dark']){await theme(page,t);await page.waitForTimeout(150);await shot(page,`saved-conversation-${t}`,pop);}
    await theme(page,'light');
    await saved.locator('[data-agent-action="resume"]').click();
    await page.waitForFunction(()=>['working','waiting','starting'].includes(window.BoardReportAgent.session.state),null,{timeout:20000});
    // Clean up from the Agents page: gone, and nothing to resume.
    await page.locator('a[data-view="agents"]').first().click();
    await page.locator('[data-ag-sandbox] [data-ag-clean]').first().waitFor({timeout:15000});
    await page.locator('[data-ag-sandbox] [data-ag-clean]').first().click();
    await page.locator('dialog[open]').getByRole('button',{name:'Clean up'}).click();
    await page.locator('[data-ag-empty]').waitFor({timeout:20000});
    // Settings: Clean up all (start one again first).
    await openReport(page,base);
    await page.waitForFunction(()=>{const b=document.querySelector('[data-agent-toggle]');return b&&!b.disabled;},null,{timeout:15000});
    await barToTop(page);
    await button.click();
    assert.equal(await pop.locator('[data-agent-saved]').count(),0,'nothing saved after Clean up');
    await pop.locator('textarea[name="agent-ask"]').fill('Again');
    await pop.locator('[data-agent-action="start"]').click();
    await page.waitForFunction(()=>window.BoardTerminal.activeTab()==='agent',null,{timeout:15000});
    await page.goto(`${base}/#/settings`);
    const all=page.locator('[data-agent-cleanup-all]');
    await all.waitFor({timeout:15000});
    await dismissToasts(page);
    await all.click();
    await page.locator('dialog[open]').getByRole('button',{name:'Clean up all'}).click();
    await page.locator('#toasts .toast').filter({hasText:/1 stopped, 1 saved conversations cleared/}).waitFor({timeout:15000});
    assert.deepEqual(page.errors,[]);
  });
});
test('spawn non-sandbox agents: report popover in the report folder, Agents page in a lane',{timeout:300000},async()=>{
  await withFixture('',async({base,newPage,lane,herdr_log})=>{
    const page=await newPage();
    await openReport(page,base);
    const button=agentButton(page);
    await page.waitForFunction(()=>{const b=document.querySelector('[data-agent-toggle]');return b&&!b.disabled;},null,{timeout:15000});
    await barToTop(page);
    await button.click();
    const pop=popover(page);
    const slider=pop.locator('input[name="agent-sandbox"]');
    assert.equal(await slider.isChecked(),true);
    await slider.click();
    const form=pop.locator('[data-agent-start-form="hoster"]');
    await form.waitFor({timeout:15000});
    assert.equal(await pop.locator('[data-agent-format], select[name="agent-model"]').count(),0,'no sandbox settings on the Hoster side');
    assert.equal(await page.evaluate(()=>document.activeElement?.name),'agent-sandbox','the slider keeps the keyboard');
    await page.keyboard.press('Space');
    await pop.locator('[data-agent-start-form="sandbox"]').waitFor();
    await page.keyboard.press('Space');
    await form.waitFor();
    assert.equal(await page.evaluate(()=>{const p=document.querySelector('[data-agent-popover]'),f=document.querySelector('[data-agent-start-form="hoster"]');if(!p||!f)return false;const a=p.getBoundingClientRect(),b=f.getBoundingClientRect();return b.top>=a.top-1&&b.bottom<=a.bottom+1;}),true,'the whole spawn form is visible inside the popover');
    assert.match(await form.locator('.ra-switch').textContent(),/Straight on Hoster, in this report's folder/);
    await form.locator('select[name="spawn-kind"]').selectOption('omp');
    await form.locator('input[name="spawn-name"]').fill('spawned-helper');
    await form.locator('textarea[name="agent-ask"]').fill('Review the report');
    await insideViewport(page,pop,'popover with the spawn form');
    await dismissToasts(page);
    for(const t of ['light','dark']){await theme(page,t);await page.waitForTimeout(150);await shot(page,`popover-spawn-${t}`,pop);}
    await theme(page,'light');
    const shown=await page.evaluate(()=>window.BoardTerminal.activeTab());   // D1's running agent, on screen by itself
    await pop.locator('[data-agent-action="start"]').click();
    await page.waitForFunction(old=>{const id=String(window.BoardTerminal.activeTab()||'');return id.startsWith('connect-')&&id!==old;},shown,{timeout:20000});
    const tabId=await page.evaluate(()=>window.BoardTerminal.activeTab());
    await waitTab(page,tabId,/ATTACHED w2:p1/,'the spawned agent');
    const laneReal=fs.realpathSync(lane), packet=fs.realpathSync(path.join(lane,'reports','D1-sqli-login'));
    const argvs=()=>fs.readFileSync(herdr_log,'utf8').trim().split('\n').map(JSON.parse).filter(e=>e.argv).map(e=>e.argv);
    let log=argvs();
    assert.ok(log.some(a=>JSON.stringify(a)===JSON.stringify(['--session','test-session','workspace','create','--cwd',packet,'--label','synthetic-term','--no-focus'])),'the program\'s workspace, in the report folder');
    assert.ok(log.some(a=>JSON.stringify(a)===JSON.stringify(['--session','test-session','tab','rename','w2:t1','spawned-helper'])),'a typed name names the tab');
    await page.locator('#toasts .toast').filter({hasText:'Agent spawned in Herdr: synthetic-term, tab spawned-helper.'}).waitFor({timeout:5000});
    assert.ok(log.some(a=>JSON.stringify(a)===JSON.stringify(['--session','test-session','agent','start','spawned-helper','--kind','omp','--pane','w2:p1'])),'agent start');
    assert.ok(log.some(a=>JSON.stringify(a)===JSON.stringify(['--session','test-session','agent','prompt','spawned-helper','Review the report'])),'first prompt');
    // The spawned agent is listed for this report and can be connected again. The slider stays where it was put.
    await button.click();
    assert.equal(await pop.locator('input[name="agent-sandbox"]').isChecked(),false,'remembered');
    await pop.locator('[data-agent-list] [data-agent-pane="w2:p1"]').waitFor({timeout:15000});
    await page.keyboard.press('Escape');
    // Agents page: spawn in a lane.
    await page.locator('a[data-view="agents"]').first().click();
    await page.locator('[data-ag-spawn-open]').waitFor({timeout:15000});
    await page.locator('[data-ag-spawn-open]').click();
    await page.locator('[data-ag-spawn-form]').waitFor({timeout:15000});
    const opts=await page.locator('[data-ag-spawn-form] select[name="ag-spawn-lane"] option').allTextContents();
    assert.ok(opts.some(t=>t.includes('synthetic-term / web')),JSON.stringify(opts));
    await page.locator('[data-ag-spawn-form] select[name="ag-spawn-kind"]').selectOption('codex');
    await page.locator('[data-ag-spawn-form] input[name="ag-spawn-name"]').fill('lane-helper');
    await page.locator('[data-ag-spawn-form] textarea[name="ag-spawn-prompt"]').fill('Look for missing auth checks in this lane');
    await dismissToasts(page);
    for(const t of ['light','dark']){await theme(page,t);await page.waitForTimeout(150);await shot(page,`agents-page-spawn-${t}`,page.locator('#agents-host'));}
    await theme(page,'light');
    await page.locator('[data-ag-spawn-form] [data-ag-spawn]').click();
    const row=page.locator('[data-ag-herdr-row="term_s2_2"]');
    await row.waitFor({timeout:15000});
    assert.match(await row.textContent(),/Codex/);
    log=argvs();
    assert.ok(log.some(a=>JSON.stringify(a)===JSON.stringify(['--session','test-session','tab','create','--workspace','w2','--cwd',laneReal,'--label','lane-helper','--no-focus'])),'a tab beside it, in the lane folder');
    assert.equal(await page.locator('[data-ag-spawn-form]').count(),0,'the form closes after a spawn');
    // The same slider here: on, it picks a report and starts its sandbox agent without a prompt.
    await page.locator('[data-ag-spawn-open]').click();
    await page.locator('input[name="ag-sandbox"]').click();
    const picked=page.locator('[data-ag-spawn-form] select[name="ag-spawn-report"]');
    await page.waitForFunction(r=>[...document.querySelectorAll('select[name="ag-spawn-report"] option')].some(o=>o.value===r),REPORT,{timeout:15000});
    assert.equal(await picked.locator('option[value="active.md"]').count(),0,'only reports in finding folders');
    await picked.selectOption(REPORT);
    await dismissToasts(page);
    await shot(page,'agents-page-spawn-sandbox',page.locator('#agents-host'));
    await page.locator('[data-ag-spawn-form] [data-ag-spawn]').click();
    await page.waitForFunction(()=>window.BoardTerminal.activeTab()==='agent',null,{timeout:20000});
    assert.deepEqual(page.starts.map(s=>[s.task,s.selector.path]),[[{kind:'ready'},REPORT]]);
    const text=await waitTab(page,'agent',/READY/,'the agent started from the Agents page');
    assert.match(text,/has not asked for anything yet/,'the ready task reached the CLI');
    assert.deepEqual(page.errors,[]);
  });
});
test('spawn is hidden when the client is not on localhost or the tailnet (farip)',{timeout:300000},async()=>{
  await withFixture('farip',async({base,newPage})=>{
    const page=await newPage();
    await openReport(page,base);
    const button=agentButton(page);
    await page.waitForFunction(()=>{const b=document.querySelector('[data-agent-toggle]');return b&&!b.disabled;},null,{timeout:15000});
    await barToTop(page);
    await button.click();
    const pop=popover(page);
    await pop.locator('[data-agent-spawn-off]').waitFor({timeout:15000});
    assert.equal(await pop.locator('input[name="agent-sandbox"]').isDisabled(),true,'only the sandbox side can start from here');
    assert.equal(await pop.locator('input[name="agent-sandbox"]').isChecked(),true);
    assert.equal(await pop.locator('[data-agent-start-form="sandbox"] [data-agent-action="start"]').isDisabled(),false);
    await page.keyboard.press('Escape');
    await page.locator('a[data-view="agents"]').first().click();
    await page.locator('[data-ag-spawn-off]').waitFor({timeout:15000});
    await page.locator('[data-ag-spawn-open]').click();
    await page.locator('[data-ag-spawn-form] select[name="ag-spawn-report"]').waitFor();
    assert.equal(await page.locator('[data-ag-sandbox], select[name="ag-spawn-kind"]').count(),0,'sandbox only');
    assert.deepEqual(page.errors,[]);
  });
});
test('spawn controls stay hidden without a misleading line when status omits agent_spawn (old service)',{timeout:300000},async()=>{
  await withFixture('',async({base,newPage})=>{
    const page=await newPage();
    await page.route('**/terminal/api/status',async route=>{
      const response=await route.fetch();
      const data=await response.json();
      delete data.agent_spawn;
      await route.fulfill({response,json:data});
    });
    await openReport(page,base);
    const button=agentButton(page);
    await page.waitForFunction(()=>{const b=document.querySelector('[data-agent-toggle]');return b&&!b.disabled;},null,{timeout:15000});
    await barToTop(page);
    await button.click();
    const pop=popover(page);
    await pop.locator('[data-agent-list] .ra-row').first().waitFor({timeout:15000});
    assert.equal(await pop.locator('.ra-connect h3').textContent(),'Agents on Hoster');
    assert.equal(await pop.locator('input[name="agent-sandbox"]').count(),0,'nothing to choose');
    assert.equal(await pop.locator('[data-agent-start-form="sandbox"]').count(),1);
    assert.equal(await pop.locator('[data-agent-spawn-off]').count(),0,'no misleading IP line for an old service');
    await page.keyboard.press('Escape');
    await page.locator('a[data-view="agents"]').first().click();
    await page.locator('[data-ag-herdr]').waitFor({timeout:15000});
    assert.equal(await page.locator('[data-ag-spawn-off]').count(),0,'no misleading IP line on the Agents page');
    assert.deepEqual(page.errors,[]);
  });
});
