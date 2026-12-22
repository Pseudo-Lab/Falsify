'use strict';
// Isolated synthetic PDF only; no private documents or model calls.
const {chromium}=require('playwright');
const fs=require('node:fs/promises'),path=require('node:path'),crypto=require('node:crypto'),assert=require('node:assert/strict');
const {pathToFileURL}=require('node:url');
const http=require('node:http');
const root=path.resolve(__dirname,'../..'),out=path.resolve(process.env.FALSIFY_UI_CAPTURE_DIR||path.join(root,'.local/red-output-captures'));
let url=process.env.FALSIFY_UI_TEST_URL,localServer;
const sha=b=>crypto.createHash('sha256').update(b).digest('hex');
const first='The trial shows a modest benefit in adults.',second='Effects were observed only in the treated cohort.',page2='Second page remains intact.';
const before='shows a modest benefit',after='shows no benefit',marker='FALSIFY RED TEAM TRAINING COPY | INTENTIONALLY ALTERED | NOT ORIGINAL',banner='q\n25 13 562 14 re\nh\n.98 .94 .87 rg f\nQ';
(async()=>{
 await fs.mkdir(out,{recursive:true});
 if(!url){
  const dist=path.join(root,'app/dist'),types={'.html':'text/html; charset=utf-8','.js':'text/javascript','.mjs':'text/javascript','.css':'text/css','.wasm':'application/wasm','.svg':'image/svg+xml','.png':'image/png','.json':'application/json'};
  localServer=http.createServer(async(req,res)=>{try{const pathname=decodeURIComponent(new URL(req.url,'http://127.0.0.1').pathname),file=path.resolve(dist,'.'+(pathname==='/'?'/index.html':pathname));if(!file.startsWith(dist+path.sep)||req.method!=='GET'){res.writeHead(404).end();return;}const bytes=await fs.readFile(file);res.writeHead(200,{'Content-Type':types[path.extname(file)]||'application/octet-stream'});res.end(bytes);}catch{res.writeHead(404).end();}});
  await new Promise(resolve=>localServer.listen(0,'127.0.0.1',resolve));url='http://127.0.0.1:'+localServer.address().port+'/';
 }
 const m=await import(pathToFileURL(path.join(root,'app/dist/browser-pdf-vendor/mupdf.js')).href);
 const d=new m.PDFDocument(),font=d.addSimpleFont(new m.Font('Times-Roman')),footerFont=d.addSimpleFont(new m.Font('Helvetica'));
 for(const content of [`BT /F1 12 Tf 72 700 Td (${first}) Tj 0 -50 Td (${second}) Tj ET`,`BT /F1 12 Tf 72 700 Td (${page2}) Tj ET`])d.insertPage(-1,d.addPage([0,0,612,792],0,{Font:{F1:font,helv:footerFont}},content));
 const p=d.findPage(0),body=p.get('Contents'),markerHex=Buffer.from(marker.replaceAll(' | ','  | '),'ascii').toString('hex');p.put('Contents',[body,d.addStream(banner,{}),d.addStream('q\nBT\n1 0 0 1 30 17.8 Tm\n/helv 7.1 Tf .55 .25 .14 RG .55 .25 .14 rg [<'+markerHex+'>]TJ\nET\nQ',{})]);
 const b=d.saveToBuffer(),source=Buffer.from(b.asUint8Array());b.destroy();d.destroy();await fs.writeFile(path.join(out,'synthetic-source.pdf'),source);
 const readPdf=bytes=>{const pdf=m.Document.openDocument(bytes,'application/pdf'),texts=[],streams=[];try{for(let i=0;i<pdf.countPages();i++){const page=pdf.loadPage(i),st=page.toStructuredText();texts.push(st.asText().replace(/\s+/g,' ').trim());st.destroy();const c=page.getObject().get('Contents');for(let j=0;j<(c.isArray()?c.length:1);j++){const obj=c.isArray()?c.get(j):c;const x=obj.readStream();if(x){streams.push(new TextDecoder().decode(x.asUint8Array()));x.destroy();}}page.destroy();}}finally{pdf.destroy();}return {texts,streams};};
 const browser=await chromium.launch({channel:process.platform==='win32'?'msedge':undefined,headless:true}),results=[];
 try{for(const [name,width,height] of [['desktop',1440,1000],['mobile',390,844]]){
  const r={name,checks:{},errors:[],requests:[],downloads:[]};results.push(r);const ctx=await browser.newContext({viewport:{width,height},reducedMotion:'reduce',acceptDownloads:true}),page=await ctx.newPage();
  page.on('pageerror',e=>r.errors.push(e.message));page.on('request',req=>{if(req.method()==='POST'||/\/api\/(?:red|blue)\/jobs/.test(req.url()))r.requests.push({method:req.method(),url:req.url()});});page.on('download',dl=>r.downloads.push(dl));
  await page.route('**/*',route=>{const u=new URL(route.request().url());if(u.pathname.endsWith('/cloud-config.js'))return route.fulfill({status:200,contentType:'text/javascript',body:'globalThis.FalsifyCloudConfig=Object.freeze({apiBase:"https://falsify-cloud-api.ai-gongbu.workers.dev",provider:"confluence",hostedAi:Object.freeze({enabled:false,apiBase:""})});'});return u.hostname==='127.0.0.1'||u.hostname==='localhost'?route.continue():route.fulfill({status:401,body:''});});
  try{
   await page.goto(url);await page.evaluate(()=>FalsifyVisual.ready);await page.locator('#paper-file').setInputFiles({name:'synthetic.pdf',mimeType:'application/pdf',buffer:source});
   await page.locator('#document-red').waitFor({state:'attached',timeout:90000});await page.waitForFunction(()=>!document.querySelector('#document-red').hidden,null,{timeout:90000});
   await page.locator('[data-view=workbench]:visible').first().click();await page.locator('#red-request').evaluate(e=>{for(let a=e;a;a=a.parentElement)if(a.tagName==='DETAILS')a.open=true;});
   const [reqDownload]=await Promise.all([page.waitForEvent('download'),page.locator('#red-request').click()]);const req=JSON.parse(await fs.readFile(await reqDownload.path(),'utf8'));r.downloads.length=0;
   r.checks.koreanDefault=req.explanationLanguage==='ko'&&req.instructions.includes('in Korean')&&req.instructions.includes('never translate exact source quotations');
   const segment=req.segments.find(s=>s.text.includes(first)&&s.text.includes(second));assert.ok(segment,'both synthetic quotes in request segment');
   const cand=(id,before,after)=>({id,segmentId:segment.id,level:1,before,after,rationale:'Synthetic contradiction.',evidence:[{segmentId:segment.id,quote:before,relation:'Synthetic relation.'}],uncertainty:'Synthetic only; domain review pending.'});
   await page.locator('#red-response').fill(JSON.stringify({schema:req.schema,revision:req.revision,sourceHash:req.sourceHash,status:'ok',candidates:[cand('c1',before,'shows a clear benefit'),cand('c2','only in the treated cohort','in all cohorts')]}));await page.locator('#red-import-response').click();
   await page.locator('#red-candidates input[type=checkbox]').first().check();await page.locator('#red-after-0').fill(after);r.checks.collapsedDetails=await page.locator('#red-candidates details.red-candidate-notes:not([open])').count()===2;r.checks.consentRemoved=await page.locator('#red-export-consent').count()===0;
   await page.screenshot({path:path.join(out,name+'-before-download.png'),fullPage:true});await page.locator('#red-download').scrollIntoViewIfNeeded();const location=await page.evaluate(()=>({href:location.href,y:scrollY}));
   await page.locator('#red-download').click();await page.waitForFunction(()=>!document.querySelector('#red-download').disabled&&/다운로드|차단/.test(document.querySelector('#red-export-status').textContent),null,{timeout:120000});await page.waitForTimeout(750);
   r.status=await page.locator('#red-export-status').innerText();r.checks.onePdf=r.downloads.length===1&&r.downloads[0].suggestedFilename()==='paper.pdf';r.checks.noRedirectOrScroll=await page.evaluate(x=>location.href===x.href&&Math.abs(scrollY-x.y)<2,location);
   assert.equal(r.checks.onePdf,true,'one paper.pdf download');const output=await fs.readFile(await r.downloads[0].path());await fs.writeFile(path.join(out,name+'-output.pdf'),output);r.outputHash=sha(output);
   await page.waitForFunction(()=>document.querySelector('#red-preview-stage .paper-change-mark.is-after'));
   r.checks.finalPreviewMarked=await page.locator('#red-preview-stage .paper-change-mark.is-after').count()>0;
   r.checks.candidateTextMarked=await page.locator('#red-candidates mark.is-before').count()>0&&await page.locator('#red-candidates mark.is-after').count()>0;
   const parsed=readPdf(output),original=readPdf(source);r.outputTexts=parsed.texts;r.checks.content=parsed.texts[0].includes(after)&&parsed.texts[0].includes(second)&&parsed.texts[1]?.includes(page2);r.checks.markerRemoved=!parsed.texts.join('\n').includes(marker);r.checks.bannerRemoved=!parsed.streams.some(s=>/25\s+13\s+562\s+14\s+re/.test(s));r.checks.originalUnchanged=sha(await fs.readFile(path.join(out,'synthetic-source.pdf')))===sha(source)&&original.texts.join('\n').includes(marker)&&original.streams.some(s=>s.includes(banner));
   const [planDownload]=await Promise.all([page.waitForEvent('download'),page.locator('#red-plan').click()]);const plan=JSON.parse(await fs.readFile(await planDownload.path(),'utf8'));r.checks.explicitPlanHash=plan.outputFileHash===r.outputHash;r.checks.planSelection=plan.selected.length===1&&plan.selected[0].after===after;r.checks.planProvenance=plan.reviewProvenance==='manual-unverified';
   await page.waitForFunction(h=>{const data=JSON.parse(localStorage.getItem('falsify.experiment-ledger.v1')||'{"runs":[]}');return data.runs.some(x=>x.finalState?.outputFileHash===h);},r.outputHash,{timeout:10000});r.checks.recordHash=true;
   // Direct-edit preview uses the same PDF.js text geometry. A pure deletion leaves a caret in After.
   await page.evaluate(({id,before})=>FalsifyPaperWorkspace.acceptProposals([{segmentId:id,before,after:'shows a benefit'}],{origin:'external-ai-import'}),{id:segment.id,before});
   await page.locator('#paper-proposal-list button').first().click();await page.locator('#paper-generate').click();
   await page.waitForFunction(()=>FalsifyPaperWorkspace.getOutput(),null,{timeout:120000});
   const paneGeometry=async(stage,mark)=>{
    await page.locator(stage+' '+mark).first().waitFor({state:'visible',timeout:30000});
    return page.locator(stage).evaluate((node,selector)=>{const canvas=node.querySelector('canvas').getBoundingClientRect(),marks=[...node.querySelectorAll(selector)];return marks.length>0&&marks.every(item=>{const rect=item.getBoundingClientRect();return rect.width>0&&rect.height>0&&rect.left>=canvas.left-2&&rect.right<=canvas.right+3&&rect.top>=canvas.top-2&&rect.bottom<=canvas.bottom+2;});},mark);
   };
   const bar=page.getByRole('group',{name:'원본과 수정본 비교'});
   if(name==='mobile')await bar.getByRole('button',{name:'원본',exact:true}).click();
   r.checks.beforeGeometry=await paneGeometry('#paper-before-stage','.paper-change-mark.is-before');
   if(name==='mobile')await bar.getByRole('button',{name:'수정본',exact:true}).click();
   r.checks.afterGeometry=await paneGeometry('#paper-after-stage','.paper-change-mark.is-caret');
   const handoffBefore=await page.evaluate(async()=>{const f=FalsifyPaperWorkspace.getOutput().file;return {hash:Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',await f.arrayBuffer()))).map(x=>x.toString(16).padStart(2,'0')).join(''),snapshot:JSON.stringify(FalsifyPaperWorkspace.getEditSnapshot())};});
   await page.locator('.visual-details').filter({has:page.locator('#paper-show-changes')}).locator('> summary').click();
   await page.locator('#paper-show-changes').uncheck();r.checks.toggleHides=await page.locator(name==='mobile'?'#paper-after-stage .paper-change-mark':'#paper-before-stage .paper-change-mark').first().isHidden();
   await page.locator('#paper-show-changes').check();await page.locator('#paper-edits button[data-act=compare]').first().click();
   if(name==='desktop')r.checks.compareKeepsBothPanes=await page.locator('#paper-before-stage').isVisible()&&await page.locator('#paper-after-stage').isVisible()&&await page.locator('#paper-inline').isHidden();
   if(name==='mobile'){
    await bar.getByRole('button',{name:'원본',exact:true}).click();r.checks.beforeAfterCompare=await paneGeometry('#paper-before-stage','.paper-change-mark.is-before');
    await bar.getByRole('button',{name:'수정본',exact:true}).click();r.checks.afterAfterCompare=await paneGeometry('#paper-after-stage','.paper-change-mark.is-caret');
   }
   r.geometry=await page.evaluate(()=>[...document.querySelectorAll('#paper-before-stage .paper-change-mark,#paper-after-stage .paper-change-mark')].map(el=>({class:el.className,left:el.style.left,top:el.style.top,width:el.style.width})));
   const handoffAfter=await page.evaluate(async()=>{const f=FalsifyPaperWorkspace.getOutput().file;return {hash:Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',await f.arrayBuffer()))).map(x=>x.toString(16).padStart(2,'0')).join(''),snapshot:JSON.stringify(FalsifyPaperWorkspace.getEditSnapshot())};});
   r.checks.marksNeverChangeBytesOrEdits=JSON.stringify(handoffBefore)===JSON.stringify(handoffAfter);
   r.checks.noHighlightInPdf=!readPdf(Buffer.from(await page.evaluate(async()=>[...new Uint8Array(await FalsifyPaperWorkspace.getOutput().file.arrayBuffer())]))).streams.some(x=>x.includes('paper-change'));
   await page.screenshot({path:path.join(out,name+'-change-comparison.png'),fullPage:true});await page.locator('.paper-compare').screenshot({path:path.join(out,name+'-comparison-detail.png')});
 }catch(e){r.failure=String(e.stack||e);try{r.status=await page.locator('#red-export-status').innerText();r.importStatus=await page.locator('#import-status').innerText();}catch{}}
  r.checks.noModelPost=r.requests.length===0;r.checks.noPageErrors=r.errors.length===0;r.downloads=r.downloads.map(x=>x.suggestedFilename());await ctx.close();
 }}finally{await browser.close();if(localServer)await new Promise(resolve=>localServer.close(resolve));}
 const matchingOutput=results.length===2&&!!results[0].outputHash&&results[0].outputHash===results[1].outputHash;
 const report={url,sourceHash:sha(source),matchingOutput,results,limitations:['Synthetic fixture and isolated headless contexts only; warnings are not domain approval.']};await fs.writeFile(path.join(out,'red-output-result.json'),JSON.stringify(report,null,2));console.log(JSON.stringify(report,null,2));if(!matchingOutput||results.some(r=>r.failure||Object.values(r.checks).includes(false)))process.exitCode=1;
})().catch(async e=>{console.error(e);if(localServer?.listening)await new Promise(resolve=>localServer.close(resolve));process.exitCode=1;});
