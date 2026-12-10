const {test} = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const {chromium} = require('playwright');

// No real backend, source directories, or writes: serve a fixed synthetic API.
// The dashboard's "Report state" panel counts confirmed findings the ledger
// links to no report file (feat/board-report-debt).
const root=path.resolve(__dirname,'..');
const lane=(name,findings,reports,warnings=[])=>({name,warnings,findings,coverage:[],map:[],gadgets:[],reports});
const fixture={warnings:[],programs:[
  {id:'web_bounty/alpha',family:'web_bounty',name:'alpha',lanes:[lane('web',[
    // Confirmed, report_path names a listed report: linked, not debt.
    {id:'A1',fid:'A1',title:'Alpha linked',severity:'HIGH',class:'xss',class_name:'xss',status:'confirmed',
     report_path:'reports/A1-alpha/www-alpha-test-xss-A1.md',submission:{state:'not_submitted'}},
    // Confirmed, no report_path and no report file: debt.
    {id:'A2',fid:'A2',title:'Alpha needs a report',severity:'MEDIUM',class:'idor',class_name:'idor',status:'confirmed',
     submission:{state:'not_submitted'}},
    // Unconfirmed with no report: never debt (nothing is submittable yet).
    {id:'A3',fid:'A3',title:'Alpha unconfirmed',severity:'LOW',class:'idor',class_name:'idor',status:'raw'},
  ],[{id:'A1-alpha/www-alpha-test-xss-A1.md',path:'A1-alpha/www-alpha-test-xss-A1.md',name:'www-alpha-test-xss-A1.md',kind:'report',owner_fids:['A1']}])]},
  // A lane whose report index did not load cannot be judged: its confirmed
  // finding must not be counted as debt.
  {id:'web_bounty/beta',family:'web_bounty',name:'beta',lanes:[lane('web',[
    {id:'B1',fid:'B1',title:'Beta unknown report state',severity:'HIGH',class:'ssrf',class_name:'ssrf',status:'confirmed'},
  ],null,['reports_missing'])]},
]};
const server=http.createServer((req,res)=>{
  const url=new URL(req.url,'http://127.0.0.1');
  if(url.pathname==='/api/data'){res.setHeader('content-type','application/json');return res.end(JSON.stringify(fixture));}
  if(url.pathname.startsWith('/api/')){res.setHeader('content-type','application/json');return res.end('{}');}
  const file=url.pathname==='/'?'index.html':url.pathname.replace(/^\//,'');
  const full=path.join(root,file);
  if(!full.startsWith(root+path.sep)||!fs.existsSync(full)||!fs.statSync(full).isFile()){res.writeHead(404);return res.end();}
  const type=file.endsWith('.js')?'text/javascript':file.endsWith('.css')?'text/css':file.endsWith('.html')?'text/html':'application/octet-stream';
  res.setHeader('content-type',type);res.end(fs.readFileSync(full));
});

test('dashboard Report state counts confirmed findings with no linked report and drills into them',async()=>{
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  let browser;
  try{
    browser=await chromium.launch({headless:true,executablePath:process.env.CHROME_BIN||'/usr/bin/google-chrome'});
    const page=await browser.newPage({viewport:{width:1366,height:900}});
    const origin=`http://127.0.0.1:${server.address().port}`;
    await page.route('**/*',route=>route.request().url().startsWith(origin+'/')?route.continue():route.abort());
    await page.goto(origin);
    const panel=page.getByRole('region',{name:'Report state'});
    await panel.waitFor();
    const hint=await panel.locator('.hint').innerText();
    // One debt finding (A2). A1 is linked, A3 is unconfirmed, B1's lane did not load.
    assert.match(hint,/\b1\b/,`hint did not name one debt finding: ${hint}`);
    assert.match(hint,/do not appear in Recent or Submissions|does not appear in Recent or Submissions/);
    const rows=panel.locator('.breakdown-row');
    const labels=await rows.locator('.label').allInnerTexts();
    assert.deepEqual(labels,['No report','Report linked'],`unexpected rows: ${labels}`);
    assert.deepEqual(await rows.locator('strong').allInnerTexts(),['1','1']);
    // Expanding "No report" lists the finding, by program, and not the others.
    await rows.first().click();
    const drill=panel.locator('.drill');
    await drill.waitFor();
    const text=await drill.innerText();
    assert.match(text,/Alpha needs a report/);
    assert.ok(!text.includes('Alpha linked'),'linked finding appeared under No report');
    assert.ok(!text.includes('Beta unknown report state'),'unjudgeable lane appeared as debt');
    assert.match(text,/alpha \/ web/);
  } finally {
    if(browser)await browser.close();
    await new Promise(resolve=>server.close(resolve));
  }
});
