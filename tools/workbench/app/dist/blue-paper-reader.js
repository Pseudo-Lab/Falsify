/* Interactive BLUE PDF reader with side-by-side split view and quote jump-and-highlight.
   Reuses FalsifyPreview (PDF.js) and FalsifyChangeMarks normalization. Zero network calls. */
(function(root,factory){
  const api=factory(root);
  if(typeof module==='object'&&module.exports)module.exports=api;
  else root.FalsifyBlueReader=api;
})(typeof globalThis==='object'?globalThis:this,function(root){
  'use strict';

  const ZOOMS=Object.freeze([0.75,1,1.25,1.5,2]);
  const MAX_CANVAS_PIXELS=16777216,MAX_CANVAS_SIDE=4096;

  function normalizeText(raw){
    const text=String(raw||'');
    const mapped=root.FalsifyChangeMarks?.mapped;
    if(typeof mapped==='function')return mapped(text);
    let value='';const starts=[],ends=[];
    for(let i=0;i<text.length;){
      const from=i;
      if(/\s/u.test(text[i])){while(i<text.length&&/\s/u.test(text[i]))i++;value+=' ';starts.push(from);ends.push(i);}
      else{value+=text[i];starts.push(i);ends.push(++i);}
    }
    return {value,starts,ends};
  }

  function parsePageHint(detail){
    if(!detail||typeof detail!=='object')return null;
    if(Number.isInteger(detail.pageIndex)&&detail.pageIndex>=0)return detail.pageIndex+1;
    if(Number.isInteger(detail.page)&&detail.page>=1)return detail.page;
    const label=String(detail.label||detail.locationLabel||'');
    const m=/(?:p\.?\s*|page\s*)(\d{1,4})\b|(\d{1,4})\s*쪽/i.exec(label);
    const num=m?Number(m[1]||m[2]):0;
    return num>=1?num:null;
  }

  function candidateQueries(quote){
    const clean=normalizeText(String(quote||'')).value.trim();
    if(!clean)return [];
    const out=[clean];
    const parts=clean.split(/\s*(?:\.{2,}|…|[;—])\s*/).map(s=>s.trim()).filter(s=>s.length>=16);
    for(const part of parts)if(!out.includes(part))out.push(part);
    if(clean.length>64)out.push(clean.slice(0,64).trim());
    return out;
  }

  function buildSpanIndex(items){
    let text='';const spans=[];
    const list=Array.isArray(items)?items:[];
    for(let i=0;i<list.length;i++){
      const str=typeof list[i]?.str==='string'?list[i].str:'';
      const start=text.length;
      text+=str;
      if(str)spans.push({i,start,end:text.length});
      text+=list[i]?.hasEOL?'\n':' ';
    }
    return {text,spans,hay:normalizeText(text)};
  }

  function findQuoteRange(index,quote){
    for(const needle of candidateQueries(quote)){
      const at=index.hay.value.toLowerCase().indexOf(needle.toLowerCase());
      if(at<0)continue;
      const start=index.hay.starts[at];
      const end=index.hay.ends[at+needle.length-1];
      const hits=index.spans.filter(s=>s.end>start&&s.start<end);
      if(hits.length)return {hits,start,end,matched:needle};
    }
    return null;
  }

  function isPdfLike(file){
    if(!file||typeof file.arrayBuffer!=='function')return false;
    return file.type==='application/pdf'||/\.pdf$/i.test(String(file.name||''));
  }

  function hasPdfHeader(bytes){
    return bytes.byteLength>=5&&bytes[0]===0x25&&bytes[1]===0x50&&bytes[2]===0x44&&bytes[3]===0x46&&bytes[4]===0x2d;
  }

  function createDomHelper(doc){
    return function el(tag,cls,text){
      const node=doc.createElement(tag);
      if(cls)node.className=cls;
      if(text!==undefined)node.textContent=text;
      return node;
    };
  }

  function buildViewerDom(el,flow,viewHost){
    const aside=el('aside','blue-paper-viewer');
    aside.id='blue-paper-viewer';aside.hidden=true;
    aside.setAttribute?.('aria-label','BLUE 논문 원문 보기');
    const head=el('div','blue-reader-head');
    const titleBox=el('div','blue-reader-title-wrap');
    const badge=el('span','blue-reader-code','PDF');
    const title=el('h2','blue-reader-title','논문 원문 대조');
    titleBox.append(badge,title);
    const makeBtn=(id,label,cls='button secondary')=>{const b=el('button',cls,label);b.id=id;b.type='button';return b;};
    const splitBtn=makeBtn('blue-split-toggle','1단 위아래 보기','button secondary blue-split-toggle');
    const collapseBtn=makeBtn('blue-viewer-collapse','원문 접기 ▴','button secondary blue-viewer-collapse');
    collapseBtn.setAttribute('aria-controls','blue-reader-body');
    head.append(titleBox,splitBtn,collapseBtn);

    const toolbar=el('div','blue-reader-toolbar');
    const prevBtn=makeBtn('blue-page-prev','이전 쪽');prevBtn.disabled=true;
    const pageLabel=el('span','blue-reader-page','0 / 0쪽');pageLabel.id='blue-page-label';
    const nextBtn=makeBtn('blue-page-next','다음 쪽');nextBtn.disabled=true;
    const findingsBtn=makeBtn('blue-page-findings-btn','','button secondary blue-page-findings-btn');
    findingsBtn.hidden=true;
    const zoomOut=makeBtn('blue-zoom-out','축소');
    const zoomLabel=el('span','blue-reader-zoom','100%');zoomLabel.id='blue-zoom-label';
    const zoomIn=makeBtn('blue-zoom-in','확대');
    toolbar.append(prevBtn,pageLabel,nextBtn,zoomOut,zoomLabel,zoomIn,findingsBtn);

    const highlightBar=el('div','blue-highlight-bar');
    highlightBar.id='blue-highlight-bar';highlightBar.hidden=true;
    const highlightText=el('span','blue-highlight-text','');highlightText.id='blue-highlight-text';
    const clearHighlightBtn=makeBtn('blue-highlight-clear','강조 지우기','text-button');
    highlightBar.append(highlightText,clearHighlightBtn);

    const stage=el('div','blue-reader-stage');stage.id='blue-reader-stage';
    const status=el('p','form-feedback blue-reader-status','');status.id='blue-reader-status';
    status.setAttribute?.('role','status');

    const body=el('div','blue-reader-body');body.id='blue-reader-body';
    body.append(toolbar,highlightBar,stage,status);
    aside.append(head,body);
    if(typeof flow.before==='function')flow.before(aside);
    else viewHost.insertBefore?.(aside,flow);
    return {aside,title,splitBtn,collapseBtn,prevBtn,pageLabel,nextBtn,zoomOut,zoomLabel,zoomIn,findingsBtn,highlightBar,highlightText,clearHighlightBtn,stage,status};
  }

  function resolveBlueHosts(doc,suppliedView,suppliedFlow){
    const viewHost=suppliedView||doc.getElementById?.('view-blue')||doc.querySelector?.('#view-blue');
    const flow=suppliedFlow||doc.getElementById?.('document-blue')||viewHost?.querySelector?.('#document-blue');
    if(!viewHost||!flow)return null;
    const existing=doc.getElementById?.('blue-paper-viewer')||viewHost.querySelector?.('#blue-paper-viewer');
    return {viewHost,flow,existing};
  }

  function mount(doc,suppliedView,suppliedFlow){
    doc=doc||root.document;
    if(!doc)return null;
    const resolved=resolveBlueHosts(doc,suppliedView,suppliedFlow);
    if(!resolved)return null;
    if(resolved.existing?._readerApi)return resolved.existing._readerApi;
    const {viewHost,flow}=resolved;
    const el=createDomHelper(doc);
    const ui=buildViewerDom(el,flow,viewHost);

    const state={
      epoch:0,renderSeq:0,file:null,pdfDoc:null,loadingTask:null,opening:null,
      page:1,pages:0,pageCounts:{},zoomIdx:1,split:true,activeQuote:'',stageWidth:0,pageTextCache:new Map()
    };
    const isLive=(epoch,seq)=>epoch===state.epoch&&seq===state.renderSeq;
    const isStacked=()=>viewHost.dataset?.blueLayout!=='split'||Boolean(root.matchMedia?.('(max-width:1099px)').matches);

    function syncSplitMode(){
      const active=!ui.aside.hidden&&state.split;
      if(viewHost.dataset)viewHost.dataset.blueLayout=active?'split':'stack';
      ui.splitBtn.textContent=state.split?'1단 위아래 보기':'원문과 나란히 보기';
      ui.splitBtn.setAttribute?.('aria-pressed',String(state.split));
    }

    function setCollapsed(collapsed){
      ui.aside.dataset.collapsed=String(collapsed);
      ui.collapseBtn.textContent=collapsed?'원문 펼치기 ▾':'원문 접기 ▴';
      ui.collapseBtn.setAttribute('aria-expanded',String(!collapsed));
    }

    function toggleCollapsed(){
      const collapsed=ui.aside.dataset.collapsed!=='true';
      setCollapsed(collapsed);
      if(!collapsed&&state.pdfDoc&&ui.stage.clientWidth!==state.stageWidth)void renderPage(state.page,state.activeQuote);
    }

    function syncToolbar(){
      const ready=Boolean(state.pdfDoc&&state.pages>0);
      ui.prevBtn.disabled=!ready||state.page<=1;
      ui.nextBtn.disabled=!ready||state.page>=state.pages;
      ui.zoomOut.disabled=!ready||state.zoomIdx<=0;
      ui.zoomIn.disabled=!ready||state.zoomIdx>=ZOOMS.length-1;
      ui.pageLabel.textContent=ready?state.page+' / '+state.pages+'쪽':'0 / 0쪽';
      ui.zoomLabel.textContent=Math.round(ZOOMS[state.zoomIdx]*100)+'%';
      const n=state.pageCounts[state.page]||0;
      ui.findingsBtn.hidden=!(ready&&n>0);
      if(!ui.findingsBtn.hidden)ui.findingsBtn.textContent='이 쪽 지적 '+n+'건';
    }

    function destroyDoc(){
      const old=state.loadingTask;
      state.loadingTask=null;state.pdfDoc=null;state.pages=0;state.pageTextCache.clear();
      state.pageCounts={};
      if(typeof old?.destroy==='function')Promise.resolve().then(()=>old.destroy()).catch(()=>{});
    }

    function clear(){
      state.epoch++;state.renderSeq++;state.file=null;state.activeQuote='';state.opening=null;
      destroyDoc();
      ui.stage.replaceChildren();
      ui.highlightBar.hidden=true;ui.highlightText.textContent='';ui.status.textContent='';
      ui.aside.hidden=true;
      syncSplitMode();syncToolbar();
    }

    function paintSpanHit(layer,baseBox,textNode,hit,rangeHit){
      const len=textNode.textContent.length;
      const from=Math.max(0,Math.min(len,rangeHit.start-hit.start));
      const to=Math.max(from,Math.min(len,rangeHit.end-hit.start));
      if(from>=to)return [];
      const r=doc.createRange();r.setStart(textNode,from);r.setEnd(textNode,to);
      const marks=[];
      for(const rect of r.getClientRects()){
        if(!(rect.width>0&&rect.height>0))continue;
        const mark=el('span','blue-quote-highlight');
        mark.style.left=(rect.left-baseBox.left)+'px';
        mark.style.top=(rect.top-baseBox.top)+'px';
        mark.style.width=rect.width+'px';
        mark.style.height=rect.height+'px';
        layer.append(mark);
        marks.push(mark);
      }
      return marks;
    }

    function paintQuoteRects(container,divs,rangeHit){
      if(!rangeHit||!doc.createRange)return 0;
      const layer=el('div','blue-highlight-layer');
      layer.setAttribute?.('aria-hidden','true');
      container.append(layer);
      const baseBox=container.getBoundingClientRect?.()||{left:0,top:0};
      const allMarks=[];
      for(const hit of rangeHit.hits){
        const textNode=divs?.[hit.i]?.firstChild;
        if(textNode?.nodeType===3)allMarks.push(...paintSpanHit(layer,baseBox,textNode,hit,rangeHit));
      }
      if(allMarks[0])scrollStageToMark(ui.stage,allMarks[0]);
      return allMarks.length;
    }

    function scrollStageToMark(stage,mark){
      const box=stage.getBoundingClientRect(),rect=mark.getBoundingClientRect();
      stage.scrollTo?.({
        top:stage.scrollTop+rect.top-box.top-(stage.clientHeight-rect.height)/2,
        left:stage.scrollLeft+rect.left-box.left-(stage.clientWidth-rect.width)/2,
        behavior:'smooth'
      });
    }

    async function loadPageIndex(pageNum){
      if(state.pageTextCache.has(pageNum))return state.pageTextCache.get(pageNum);
      if(!state.pdfDoc)return null;
      const page=await state.pdfDoc.getPage(pageNum);
      const content=await page.getTextContent();
      const entry={content,indexed:buildSpanIndex(content.items)};
      state.pageTextCache.set(pageNum,entry);
      return entry;
    }

    function computePageScale(page){
      state.stageWidth=ui.stage.clientWidth;
      const baseWidth=Math.max(260,(state.stageWidth||520)-24);
      const fit=root.FalsifyPreview.fitScale(page.getViewport({scale:1}),baseWidth,1);
      return Math.max(0.4,Math.min(3,(fit||1)*ZOOMS[state.zoomIdx]));
    }

    // Like paper-workspace.js: CSS size stays in CSS px; the backing store gets devicePixelRatio (max 3)
    // device px per CSS px, lowered so it stays within 16.7M pixels and 4096 px a side.
    function canvasOutputScale(cssWidth,cssHeight){
      const wanted=Math.min(Math.max(root.devicePixelRatio||1,1),3);
      const fit=Math.min(Math.sqrt(MAX_CANVAS_PIXELS/(cssWidth*cssHeight)),MAX_CANVAS_SIDE/cssWidth,MAX_CANVAS_SIDE/cssHeight);
      return Math.max(1,Math.min(wanted,fit));
    }

    async function drawPageSurface(page,viewport){
      const cssWidth=Math.max(1,Math.floor(viewport.width)),cssHeight=Math.max(1,Math.floor(viewport.height));
      const frame=el('div','blue-page-surface paper-page');
      frame.style.width=cssWidth+'px';
      frame.style.height=cssHeight+'px';
      const canvas=el('canvas','blue-paper-canvas');
      const outputScale=canvasOutputScale(cssWidth,cssHeight);
      canvas.width=Math.floor(cssWidth*outputScale);
      canvas.height=Math.floor(cssHeight*outputScale);
      canvas.style.width=cssWidth+'px';
      canvas.style.height=cssHeight+'px';
      const ctx=canvas.getContext?.('2d');
      const params={canvasContext:ctx,canvas,viewport};
      if(outputScale!==1)params.transform=[outputScale,0,0,outputScale,0,0];
      if(ctx)await page.render(params).promise;
      frame.append(canvas);
      return frame;
    }

    async function renderQuoteOverlay(pdfLib,pageNum,frame,viewport,scale,quote,epoch,seq){
      if(!quote||!pdfLib.TextLayer)return 0;
      const cached=await loadPageIndex(pageNum);
      if(!isLive(epoch,seq))return 0;
      const hit=cached?findQuoteRange(cached.indexed,quote):null;
      if(!hit)return 0;
      const textWrap=el('div','paper-text-layer textLayer');
      frame.style.setProperty('--total-scale-factor',String(scale));
      frame.style.setProperty('--scale-round-x','1px');
      frame.style.setProperty('--scale-round-y','1px');
      frame.append(textWrap);
      const tl=new pdfLib.TextLayer({textContentSource:cached.content,container:textWrap,viewport});
      await tl.render();
      if(!isLive(epoch,seq))return 0;
      const count=paintQuoteRects(frame,tl.textDivs,hit);
      textWrap.remove?.();
      return count;
    }

    function updateRenderStatus(pageNum,quote,highlighted,located){
      ui.status.textContent='';
      if(!quote&&!located)return;
      ui.highlightBar.hidden=false;
      if(!quote){ui.highlightText.textContent=pageNum+'쪽으로 이동했습니다.';return;}
      ui.highlightText.textContent=highlighted>0
        ?pageNum+'쪽에서 인용 구간을 강조했습니다.'
        :pageNum+'쪽으로 이동했습니다 (정확한 문자열 일치 없음).';
    }

    async function renderPage(pageNum,quoteToHighlight,located=false){
      if(!state.pdfDoc||pageNum<1||pageNum>state.pages)return false;
      const seq=++state.renderSeq,epoch=state.epoch;
      state.page=pageNum;syncToolbar();
      ui.status.textContent=pageNum+'쪽을 그리는 중…';
      try{
        const pdfLib=await root.FalsifyPreview.defaultImport();
        const page=await state.pdfDoc.getPage(pageNum);
        if(!isLive(epoch,seq))return false;
        const scale=computePageScale(page),viewport=page.getViewport({scale});
        const frame=await drawPageSurface(page,viewport);
        if(!isLive(epoch,seq))return false;
        ui.stage.replaceChildren(frame);
        const highlighted=await renderQuoteOverlay(pdfLib,pageNum,frame,viewport,scale,quoteToHighlight,epoch,seq);
        if(!isLive(epoch,seq))return false;
        updateRenderStatus(pageNum,quoteToHighlight,highlighted,located);
        return highlighted>0;
      }catch{
        if(isLive(epoch,seq))ui.status.textContent=pageNum+'쪽 미리보기를 그리지 못했습니다.';
        return false;
      }
    }

    function configureWorker(pdfLib){
      if(pdfLib.GlobalWorkerOptions&&doc.baseURI){
        pdfLib.GlobalWorkerOptions.workerSrc=new URL('./vendor/pdf.worker.mjs',doc.baseURI).href;
      }
    }

    async function loadPdfDocument(preview,bytes,epoch){
      const pdfLib=await preview.defaultImport();
      if(epoch!==state.epoch)return null;
      const base=doc.baseURI||'http://127.0.0.1/';
      const shared=preview.sharedWorker?.(pdfLib,base);
      if(!shared)configureWorker(pdfLib);
      const params=preview.pdfParams(bytes,base);
      if(shared)params.worker=shared;
      const task=pdfLib.getDocument(params);
      state.loadingTask=task;
      const pdfDoc=await task.promise;
      if(epoch!==state.epoch){task.destroy?.().catch(()=>{});return null;}
      return pdfDoc;
    }

    async function loadFile(file){
      const preview=root.FalsifyPreview;
      if(!isPdfLike(file)||!preview?.defaultImport){clear();return false;}
      if(state.file===file&&state.pdfDoc)return true;
      const epoch=++state.epoch;
      destroyDoc();
      state.file=file;state.activeQuote='';
      ui.highlightBar.hidden=true;ui.highlightText.textContent='';
      ui.aside.hidden=false;ui.title.textContent=file.name||'논문 원문 대조';
      syncSplitMode();setCollapsed(isStacked());syncToolbar();
      ui.status.textContent='PDF 원문을 여는 중…';
      try{
        const bytes=new Uint8Array(await file.arrayBuffer());
        if(epoch!==state.epoch)return false;
        if(!hasPdfHeader(bytes)){clear();return false;}
        const pdfDoc=await loadPdfDocument(preview,bytes,epoch);
        if(!pdfDoc)return false;
        state.pdfDoc=pdfDoc;state.pages=pdfDoc.numPages||1;state.page=1;
        syncToolbar();
        await renderPage(1,'');
        decorateBlueFindings();
        return true;
      }catch{
        if(epoch===state.epoch)ui.status.textContent='PDF 미리보기를 열지 못했습니다.';
        return false;
      }
    }

    function openFile(file){
      if(state.file===file&&(state.opening||state.pdfDoc))return state.opening||Promise.resolve(true);
      const task=loadFile(file);
      state.opening=task;
      const settle=()=>{if(state.opening===task)state.opening=null;};
      task.then(settle,settle);
      return task;
    }

    async function pageContainsQuote(pageNum,quote){
      const entry=await loadPageIndex(pageNum);
      return Boolean(entry&&findQuoteRange(entry.indexed,quote));
    }

    async function searchAllPages(quote,skipPage){
      for(let p=1;p<=state.pages;p++){
        if(p!==skipPage&&await pageContainsQuote(p,quote))return p;
      }
      return null;
    }

    async function findPageForQuote(quote,hintPage){
      const validHint=hintPage>=1&&hintPage<=state.pages?hintPage:null;
      if(validHint&&(!quote||await pageContainsQuote(validHint,quote)))return validHint;
      const found=quote?await searchAllPages(quote,validHint):null;
      return found||validHint;
    }

    function showQuoteMissing(quote){
      state.activeQuote='';
      ui.stage.querySelector('.blue-highlight-layer')?.remove();
      ui.highlightBar.hidden=false;
      ui.highlightText.textContent=quote?'원문에서 해당 문구를 찾지 못했습니다.':'쪽 번호가 지정되지 않아 원문 위치를 특정할 수 없습니다.';
      return false;
    }

    async function locate(detail){
      if(state.opening)await state.opening;
      if(!detail||!state.pdfDoc)return false;
      setCollapsed(false);
      if(isStacked())ui.aside.scrollIntoView?.({behavior:'smooth',block:'start'});
      const quote=String(detail.quote||detail.excerpt||detail.before||'').trim();
      state.activeQuote=quote;
      const targetPage=await findPageForQuote(quote,parsePageHint(detail));
      if(targetPage===null)return showQuoteMissing(quote);
      return renderPage(targetPage,quote,true);
    }

    function extractCardQuote(card){
      const bq=card.querySelector?.('blockquote, code, .blue-sensor-item-quote');
      if(bq?.textContent)return bq.textContent.replace(/^인용:\s*/,'').trim();
      for(const p of card.querySelectorAll?.('p')||[]){
        const txt=p.textContent||'';
        if(txt.startsWith('인용:'))return txt.slice(3).trim();
      }
      return '';
    }

    function decorateSingleCard(card){
      if(card.dataset?.blueLocateReady)return;
      const headText=card.querySelector?.('h4, .blue-sensor-item-head, label span')?.textContent||'';
      const quote=extractCardQuote(card);
      if(!quote&&!parsePageHint({label:headText}))return;
      if(card.dataset)card.dataset.blueLocateReady='true';
      const btn=el('button','button secondary blue-locate-btn','원문에서 보기');
      btn.type='button';
      btn.addEventListener('click',()=>{void locate({quote,label:headText});});
      card.append(btn);
    }

    function decorateCardList(selector){
      if(!state.pdfDoc)return;
      for(const card of doc.querySelectorAll?.(selector)||[])decorateSingleCard(card);
    }

    function decorateBlueFindings(){
      decorateCardList('#doc-blue-findings article, #doc-blue-findings section');
      decorateCardList('#external-blue article');
      decorateCardList('#blue-defect-sensor .blue-sensor-item');
    }

    function resolveBlueStateFile(ev){
      return ev?.detail?.file||root.FalsifyDocumentBlueExternal?.getPdfFile?.()||doc.getElementById?.('doc-blue-file')?.files?.[0]||null;
    }

    function wireControls(){
      ui.findingsBtn.addEventListener('click',()=>{
        doc.dispatchEvent(new CustomEvent('falsify:blue-page-select',{detail:{page:state.page}}));
      });
      ui.prevBtn.addEventListener('click',()=>{if(state.page>1)void renderPage(state.page-1,state.activeQuote);});
      ui.nextBtn.addEventListener('click',()=>{if(state.page<state.pages)void renderPage(state.page+1,state.activeQuote);});
      ui.zoomOut.addEventListener('click',()=>{if(state.zoomIdx>0){state.zoomIdx--;void renderPage(state.page,state.activeQuote);}});
      ui.zoomIn.addEventListener('click',()=>{if(state.zoomIdx<ZOOMS.length-1){state.zoomIdx++;void renderPage(state.page,state.activeQuote);}});
      ui.splitBtn.addEventListener('click',()=>{state.split=!state.split;syncSplitMode();if(state.pdfDoc)void renderPage(state.page,state.activeQuote);});
      ui.clearHighlightBtn.addEventListener('click',()=>{state.activeQuote='';ui.highlightBar.hidden=true;if(state.pdfDoc)void renderPage(state.page,'');});
      ui.collapseBtn.addEventListener('click',toggleCollapsed);
    }

    // Observe the non-scrolling aside, not the stage, so the stage's own scrollbar cannot trigger re-renders.
    function watchAsideWidth(){
      if(typeof root.ResizeObserver!=='function')return;
      // The first callback reports the starting width, so no synchronous clientWidth read is needed here.
      let lastAsideWidth=null;
      new root.ResizeObserver(entries=>{
        const entry=entries&&entries[0];
        const nextWidth=Math.round(entry&&entry.contentRect?entry.contentRect.width:ui.aside.clientWidth);
        const first=lastAsideWidth===null;
        const changed=nextWidth!==lastAsideWidth;
        lastAsideWidth=nextWidth;
        if(!changed||nextWidth<=0||!state.pdfDoc||ui.aside.hidden||ui.aside.dataset.collapsed==='true')return;
        if(first&&ui.stage.clientWidth===state.stageWidth)return;
        void renderPage(state.page,state.activeQuote);
      }).observe(ui.aside);
    }

    function wireDocumentEvents(){
      doc.addEventListener?.('falsify:blue-page-counts',ev=>{
        state.pageCounts={};
        for(const [page,count] of Object.entries(ev.detail?.countsByPage||{})){
          if(/^[1-9]\d*$/.test(page)&&Number.isSafeInteger(count)&&count>0)state.pageCounts[page]=count;
        }
        syncToolbar();
      });
      doc.addEventListener?.('falsify:blue-file',ev=>{if(ev?.detail?.file)void openFile(ev.detail.file);});
      doc.addEventListener?.('falsify:blue-state',ev=>{
        const f=resolveBlueStateFile(ev);
        if(f)void openFile(f);else if(!ev?.detail?.name)clear();
      });
      doc.addEventListener?.('falsify:workspace-reset',clear);
      doc.addEventListener?.('falsify:blue-locate',ev=>{if(ev?.detail)void locate(ev.detail);});
      const hostedFile=doc.getElementById?.('hosted-ai-file');
      hostedFile?.addEventListener?.('change',()=>{
        if(doc.getElementById?.('hosted-ai-role')?.value==='blue'&&hostedFile.files?.[0])void openFile(hostedFile.files[0]);
      });
      if(typeof MutationObserver==='function'){
        for(const id of ['doc-blue-findings','external-blue','blue-defect-sensor']){
          const box=doc.getElementById?.(id);
          if(box)new MutationObserver(decorateBlueFindings).observe(box,{childList:true,subtree:true});
        }
      }
    }

    wireControls();
    wireDocumentEvents();
    watchAsideWidth();

    const apiObj={mount,openFile,locate,clear,getState:()=>({hasPdf:Boolean(state.pdfDoc),page:state.page,pages:state.pages,split:state.split,activeQuote:state.activeQuote})};
    ui.aside._readerApi=apiObj;
    return apiObj;
  }

  let defaultInstance=null;
  function boot(){if(root.document)defaultInstance=mount(root.document);}
  if(root.document){
    if(root.document.readyState==='loading')root.document.addEventListener('DOMContentLoaded',boot,{once:true});
    else boot();
  }

  return {
    mount,
    parsePageHint,
    candidateQueries,
    findQuoteRange,
    buildSpanIndex,
    locate:detail=>defaultInstance?.locate(detail)??Promise.resolve(false),
    openFile:file=>defaultInstance?.openFile(file)??Promise.resolve(false),
    getState:()=>defaultInstance?.getState()??null
  };
});
