const {test, after} = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const {chromium} = require('playwright');
// Severity is a pill picker: open it from the trigger, then pick the value's pill.
const pickSeverity=async(trigger,value,options={})=>{await trigger.click(options);await trigger.page().locator(`.pill-popover [data-value="${value}"]`).click(options);};

const root = path.resolve(__dirname,'..');
let instance='a'.repeat(64), writes=[];
// The finding is confirmed so the Findings ledger lists it by default (feat/board-primitives); status is not under test here.
const data=()=>({root_identity:'f'.repeat(64),root_instance:instance,programs:[{id:'p',name:'Program',family:'test',lanes:[{name:'web',findings:[{id:'same',title:'Finding',severity:'LOW',status:'confirmed',severity_rationale:'source',metadata_revision:'1'.repeat(64)}],coverage:[],reports:[],map:[],gadgets:[],warnings:[]}]}],capabilities:{findingMetadata:{enabled:true,method:'PATCH',url:'/api/meta',options:{severity:['LOW','HIGH']},textFields:['severity_rationale']}},warnings:[]});
const server=http.createServer((req,res)=>{
  const pathname=new URL(req.url,'http://localhost').pathname;
  if(pathname==='/api/data'){res.setHeader('content-type','application/json');return res.end(JSON.stringify(data()));}
  if(pathname==='/api/meta') {let body='';req.on('data',c=>body+=c);return req.on('end',()=>{const parsed=JSON.parse(body);writes.push(parsed);res.setHeader('content-type','application/json');if(JSON.stringify(Object.keys(parsed).sort())!==JSON.stringify(['field','findingId','lane','programId','value'].sort())){res.statusCode=400;return res.end('{}');}res.end(JSON.stringify({value:parsed.value}));});}
  const file=path.join(root,pathname==='/'?'index.html':pathname.slice(1));
  if(!file.startsWith(root+path.sep)){res.statusCode=403;return res.end();}
  fs.readFile(file,(err,bytes)=>{if(err){res.statusCode=404;return res.end();}res.setHeader('content-type',({'.html':'text/html','.js':'text/javascript','.css':'text/css'})[path.extname(file)]||'text/plain');res.end(bytes);});
});
let browser, base;
test.before(async()=>{await new Promise(r=>server.listen(0,'127.0.0.1',r));base=`http://127.0.0.1:${server.address().port}`;browser=await chromium.launch({headless:true,executablePath:process.env.CHROME_BIN||'/usr/bin/google-chrome',args:['--no-sandbox','--disable-dev-shm-usage']});});
after(async()=>{await browser?.close();await new Promise(r=>server.close(r));});
const editor=p=>p.getByRole('textbox',{name:'Severity rationale for Finding'});
const copy=p=>p.getByLabel('Pending severity rationale — copy before leaving');
async function open(p){await p.goto(base);await p.getByRole('link',{name:'Programs',exact:true}).click();}
async function refresh(p){await p.getByRole('button',{name:'Refresh'}).click();await p.waitForFunction(()=>!document.querySelector('#refresh').disabled);}

test('a hidden and replaced-root rationale remains copyable without becoming a new-root editor',async()=>{
  instance='a'.repeat(64);const p=await browser.newPage();await open(p);
  await p.getByRole('button',{name:'Edit severity rationale for Finding'}).click();const text='</textarea><img src=x onerror="window.pwned=1">';await editor(p).fill(text);
  await p.getByLabel('Search findings').fill('absent');assert.equal(await copy(p).inputValue(),text);assert.equal(await p.evaluate(()=>window.pwned),undefined);
  await p.getByLabel('Search findings').fill('');assert.equal(await editor(p).inputValue(),text);
  instance='b'.repeat(64);await refresh(p);assert.equal(await copy(p).inputValue(),text);assert.equal(await editor(p).count(),0);
  await p.getByRole('button',{name:'Edit severity rationale for Finding'}).click();assert.equal(await editor(p).inputValue(),'source');await p.getByRole('button',{name:'Cancel',exact:true}).click();assert.equal(await copy(p).inputValue(),text);
  instance='a'.repeat(64);await refresh(p);assert.equal(await editor(p).inputValue(),text);assert.equal(await copy(p).count(),0);await p.close();
});

test('replacement at the same logical root never attaches the old draft to the new row',async()=>{
  instance='a'.repeat(64);const p=await browser.newPage();await open(p);
  await p.getByRole('button',{name:'Edit severity rationale for Finding'}).click();await editor(p).fill('original root draft');
  instance='b'.repeat(64);await refresh(p);assert.equal(await editor(p).count(),0);assert.equal(await copy(p).inputValue(),'original root draft');await p.close();
});

test('strict legacy writer receives exactly the documented own keys',async()=>{
  instance='a'.repeat(64);writes=[];const p=await browser.newPage();await open(p);await pickSeverity(p.getByLabel('severity for Finding'),'HIGH');await p.waitForFunction(()=>!document.querySelector('[data-metadata=severity]')?.disabled);assert.deepEqual(writes,[{programId:'p',lane:'web',findingId:'same',field:'severity',value:'HIGH'}]);assert.equal(await p.getByLabel('severity for Finding').getAttribute('value'),'HIGH');await p.close();
});

for(const unidentified of [null,'malformed']) test(`unidentified instance ${unidentified} becomes copy-only after refresh`,async()=>{
  instance=unidentified;writes=[];const p=await browser.newPage();await open(p);
  await p.getByRole('button',{name:'Edit severity rationale for Finding'}).click();await editor(p).fill('unknown origin');
  await p.getByRole('link',{name:'Dashboard',exact:true}).click();assert.equal(await copy(p).inputValue(),'unknown origin');
  await p.getByRole('link',{name:'Programs',exact:true}).click();assert.equal(await editor(p).inputValue(),'unknown origin');
  await refresh(p);assert.equal(await editor(p).count(),0);assert.equal(await copy(p).inputValue(),'unknown origin');assert.equal(writes.length,0);
  await p.getByRole('button',{name:'Edit severity rationale for Finding'}).click();await p.getByRole('button',{name:'Cancel',exact:true}).click();assert.equal(await copy(p).inputValue(),'unknown origin');await p.close();
});

test('program and lane navigation with identical finding IDs keeps the origin draft separate',async()=>{
  instance='a'.repeat(64);const p=await browser.newPage();const fixture=data();
  const original=fixture.programs[0].lanes[0];fixture.programs[0].lanes.push({...structuredClone(original),name:'api'});
  fixture.programs.push({...structuredClone(fixture.programs[0]),id:'q',name:'Other program'});
  await p.route('**/api/data*',route=>route.fulfill({json:fixture}));await open(p);
  await p.getByRole('button',{name:'Edit severity rationale for Finding'}).click();await editor(p).fill('web p draft');
  await p.getByLabel('Lane').selectOption('api');assert.equal(await editor(p).count(),0);assert.equal(await copy(p).inputValue(),'web p draft');
  await p.getByRole('button',{name:'Edit severity rationale for Finding'}).click();await p.getByRole('button',{name:'Cancel',exact:true}).click();assert.equal(await copy(p).inputValue(),'web p draft');
  await p.locator('#program-select').selectOption('q');assert.equal(await editor(p).count(),0);assert.equal(await copy(p).inputValue(),'web p draft');
  await p.locator('#program-select').selectOption('p');assert.equal(await editor(p).inputValue(),'web p draft');assert.equal(await copy(p).count(),0);await p.close();
});

test('storage failure, focused search and navigation retain the in-tab rationale',async()=>{
  instance='a'.repeat(64);const p=await browser.newPage();
  await p.addInitScript(()=>{for(const name of ['getItem','setItem','removeItem'])Object.defineProperty(Storage.prototype,name,{value(){throw new Error('blocked');}});});
  await open(p);await p.getByRole('button',{name:'Edit severity rationale for Finding'}).click();await editor(p).fill('only in tab');
  const search=p.getByLabel('Search findings');await search.fill('not found');assert.equal(await search.evaluate(el=>document.activeElement===el),true);assert.equal(await copy(p).inputValue(),'only in tab');
  await p.getByRole('link',{name:'Dashboard',exact:true}).click();assert.equal(await copy(p).inputValue(),'only in tab');
  await p.getByRole('link',{name:'Programs',exact:true}).click();await p.getByLabel('Search findings').fill('');assert.equal(await editor(p).inputValue(),'only in tab');await p.close();
});

test('late metadata failures remain individually copyable across navigation until discarded',async()=>{
  instance='a'.repeat(64);const p=await browser.newPage();let release,arrived;const gate=new Promise(r=>release=r),seen=new Promise(r=>arrived=r);let calls=0;
  await p.route('**/api/meta',async route=>{calls++;if(calls===1){arrived();await gate;}await route.fulfill({status:409,json:{error:'finding_changed'}}).catch(()=>{});});
  try {
    await open(p);await pickSeverity(p.getByLabel('severity for Finding'),'HIGH');await seen;
    await p.getByRole('link',{name:'Dashboard',exact:true}).click();release();
    const pending=p.getByLabel('Pending severity value — copy before leaving');await pending.waitFor();assert.equal(await pending.inputValue(),'HIGH');
    await p.getByRole('link',{name:'Programs',exact:true}).click();await pickSeverity(p.getByLabel('severity for Finding'),'HIGH');
    await p.waitForFunction(()=>document.querySelectorAll('[data-discard-metadata]').length===2);assert.deepEqual(await pending.allTextContents(),['HIGH','HIGH']);
    await p.getByRole('button',{name:'Discard pending value'}).first().click();assert.equal(await pending.count(),1);assert.equal(await pending.inputValue(),'HIGH');
  } finally {release();await p.close();}
});

for (const unidentified of [undefined,'malformed']) test(`failed metadata survives a successful edit after unidentified root refresh (${unidentified})`,async()=>{
  instance=unidentified;const p=await browser.newPage();let count=0;
  await p.route('**/api/meta',async route=>{
    const body=route.request().postDataJSON();count++;
    assert.deepEqual(Object.keys(body).sort(),['field','findingId','lane','programId','value'].sort());
    await route.fulfill(count===1?{status:409,json:{error:'finding_changed'}}:{json:{value:body.value}});
  });
  await p.route('**/api/data*',route=>{const fixture=data();fixture.capabilities.findingMetadata.options.severity.push('MEDIUM');return route.fulfill({json:fixture});});
  await open(p);await pickSeverity(p.getByLabel('severity for Finding'),'HIGH');
  const pending=p.getByLabel('Pending severity value — copy before leaving');await pending.waitFor();assert.equal(await pending.inputValue(),'HIGH');
  await refresh(p);assert.equal(await pending.inputValue(),'HIGH');
  await pickSeverity(p.getByLabel('severity for Finding'),'MEDIUM');
  await p.waitForFunction(()=>document.querySelector('[data-metadata=severity]')?.value==='MEDIUM'&&!document.querySelector('[data-metadata=severity]')?.disabled);
  assert.equal(count,2);assert.equal(await pending.inputValue(),'HIGH');
  await p.getByLabel('Search findings').fill('not found');assert.equal(await pending.inputValue(),'HIGH');await p.close();
});
