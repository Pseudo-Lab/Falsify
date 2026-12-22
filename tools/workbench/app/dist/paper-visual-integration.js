/* RED visual edits use the existing paper evidence, human provenance and BLUE file handoff. */
(function(root){
  'use strict';
  const hash=async bytes=>[...new Uint8Array(await root.crypto.subtle.digest('SHA-256',bytes))].map(x=>x.toString(16).padStart(2,'0')).join('');
  const b64=bytes=>{let raw='';for(let i=0;i<bytes.length;i+=32768)raw+=String.fromCharCode(...bytes.subarray(i,i+32768));return root.btoa(raw);};
  function appendChartEdits(edits,base,change){
        const before=[],after=[];
        const old=change.before,next=change.after;
        const meta=value=>({kind:value.kind,title:value.title,xAxis:value.xAxis,yAxis:value.yAxis});
        if(JSON.stringify(meta(old))!==JSON.stringify(meta(next))){before.push({chart:meta(old)});after.push({chart:meta(next)});}
        const ids=[...new Set([...old.series,...next.series].map(x=>x.id))];
        for(const id of ids){
          const a=old.series.find(x=>x.id===id),b=next.series.find(x=>x.id===id);
          if(JSON.stringify([a?.name,a?.color])!==JSON.stringify([b?.name,b?.color])){before.push({series:id,name:a?.name??null,color:a?.color??null});after.push({series:id,name:b?.name??null,color:b?.color??null});}
          for(let i=0;i<Math.max(a?.points?.length||0,b?.points?.length||0);i++){
            const x=a?.points?.[i]??null,y=b?.points?.[i]??null;
            if(JSON.stringify(x)!==JSON.stringify(y)){before.push({series:id,point:i,value:x});after.push({series:id,point:i,value:y});}
          }
        }
        for(let i=0;i<before.length;i+=25)edits.push({...base,id:base.id+'-'+i/25,before:JSON.stringify(before.slice(i,i+25)),after:JSON.stringify(after.slice(i,i+25))});
  }
  function manualEdits(changes){
    const edits=[];
    for(const [index,change] of changes.entries()){
      const origin=change.origin==='external-ai-import'?'external-ai-import':'human';
      const base={id:('visual-'+String(change.id||index)).slice(0,65),enabled:true,pageIndex:change.pageIndex,origin,anchor:Array.isArray(change.bbox)?{bbox:[...change.bbox]}:null};
      if(Array.isArray(change.before?.series)&&Array.isArray(change.after?.series)){
        appendChartEdits(edits,base,change);
      }else edits.push({...base,before:describe(change.before),after:describe(change.after)});
    }
    return edits;
  }
  function cloneValue(value){return value===undefined?undefined:JSON.parse(JSON.stringify(value));}
  const nonEmptyString=v=>typeof v==='string'&&v.length>0;
  function verifyProposalSource(snapshotOrItems,options={}){
    const expected=nonEmptyString(options?.fileHash)?options.fileHash:null;
    if(Array.isArray(snapshotOrItems)){
      if(!expected)throw Error('원본 파일 해시(fileHash)를 확인할 수 없습니다.');
      return {fileHash:expected,items:snapshotOrItems};
    }
    if(!snapshotOrItems||typeof snapshotOrItems!=='object'||!Array.isArray(snapshotOrItems.items))throw Error('외부 제안 목록 형식이 올바르지 않습니다.');
    const actual=nonEmptyString(snapshotOrItems.fileHash)?snapshotOrItems.fileHash:null;
    if(!actual)throw Error('제안 스냅샷에 fileHash가 없습니다.');
    if(expected&&actual!==expected)throw Error('원본 파일 해시(fileHash)가 일치하지 않습니다.');
    return {fileHash:expected||actual,items:snapshotOrItems.items};
  }
  const cloneRefs=item=>Array.isArray(item.sourceRefs)?cloneValue(item.sourceRefs):[];
  const itemOrigin=item=>item.origin||'external-ai-import';
  const matchedOfKind=(item,kind,targetKey)=>!!(item&&item.enabled&&item.kind===kind&&item.matchStatus==='matched'&&item[targetKey]);
  function toTableCellPatch(item){
    if(!matchedOfKind(item,'table-cell','tableTarget'))return null;
    const t=item.tableTarget;
    if(!Number.isInteger(t.pageIndex)||t.pageIndex<0)return null;
    const beforeText=typeof t.before==='string'?t.before:item.before;
    const afterText=typeof item.after==='string'?item.after:t.after;
    if(!nonEmptyString(beforeText)||typeof afterText!=='string'||beforeText===afterText)return null;
    const bbox=Array.isArray(t.bbox)?t.bbox.slice():null;
    return {id:item.id,pageIndex:t.pageIndex,tableId:t.tableId??null,row:t.row??null,column:t.column??null,bbox,beforeText,afterText,origin:itemOrigin(item),sourceRefs:cloneRefs(item)};
  }
  function tableCellPatchesFromProposals(snapshotOrItems,options={}){
    const {items}=verifyProposalSource(snapshotOrItems,options);
    return items.map(toTableCellPatch).filter(Boolean);
  }
  function chartSeriesSide(v,value){
    if(v.pointIndex!=null&&Number.isSafeInteger(v.pointIndex)&&v.pointIndex>=0&&v.pointIndex<=4096){
      const points=new Array(v.pointIndex+1).fill(null);
      points[v.pointIndex]=cloneValue(value);
      const seriesId=v.series||'series-0';
      return {kind:'chart',title:v.figureId||'',xAxis:{},yAxis:{},series:[{id:seriesId,name:seriesId,points}]};
    }
    return {figureId:v.figureId??null,series:v.series??null,markIndex:v.markIndex??null,value:cloneValue(value)};
  }
  function toVisualChartEdit(item){
    if(!matchedOfKind(item,'chart-point','visualTarget'))return null;
    const v=item.visualTarget;
    if(!Number.isInteger(v.pageIndex)||v.pageIndex<0||v.beforeValue===undefined||v.afterValue===undefined)return null;
    if(JSON.stringify(v.beforeValue)===JSON.stringify(v.afterValue))return null;
    return {
      id:item.id,kind:'chart-point',itemId:v.figureId??null,pageIndex:v.pageIndex,
      bbox:Array.isArray(v.bbox)?v.bbox.slice():null,
      series:v.series??null,pointIndex:v.pointIndex??null,markIndex:v.markIndex??null,
      beforeValue:cloneValue(v.beforeValue),afterValue:cloneValue(v.afterValue),
      before:chartSeriesSide(v,v.beforeValue),after:chartSeriesSide(v,v.afterValue),
      origin:itemOrigin(item),sourceRefs:cloneRefs(item)
    };
  }
  function visualChartEditsFromProposals(snapshotOrItems,options={}){
    const {items}=verifyProposalSource(snapshotOrItems,options);
    return items.map(toVisualChartEdit).filter(Boolean);
  }
  function stageExternalProposals(snapshotOrItems,options={}){
    const {fileHash,items}=verifyProposalSource(snapshotOrItems,options);
    return {
      fileHash,
      tableCells:items.map(toTableCellPatch).filter(Boolean),
      chartEdits:items.map(toVisualChartEdit).filter(Boolean)
    };
  }
  const HOSTED_OFFLINE='웹 실행 서버에 연결하지 못했습니다. 잠시 후 다시 시도하세요.';
  function bridge(){return root.FalsifyLocalBridge||null;}
  function localOn(){
    const link=bridge();
    if(!link||typeof link.state!=='function'||typeof link.session!=='function') return false;
    try{return !!(link.state()&&link.state().connected&&link.session());}catch{return false;}
  }
  function hostedOn(){
    const hosted=root.FalsifyHostedPaperSession;
    return !!(hosted&&typeof hosted.available==='function'&&hosted.available());
  }
  function paperSession(){
    const link=bridge();
    if(localOn()) return link.session();
    if(hostedOn()) return root.FalsifyHostedPaperSession.session();
    return link&&typeof link.session==='function'?link.session():null;
  }
  function paperCapabilities(){
    const link=bridge();
    if(localOn()) return typeof link.capabilities==='function'?link.capabilities():null;
    if(hostedOn()) return root.FalsifyHostedPaperSession.capabilities();
    return link&&typeof link.capabilities==='function'?link.capabilities():null;
  }
  function paperUsesHosted(){return !localOn()&&hostedOn();}
  function prepareError(){return paperUsesHosted()?HOSTED_OFFLINE:'PDF와 PC 연결을 확인하세요.';}
  function prepareKey(src){
    const caps=paperCapabilities();
    const kind=localOn()?'local':(hostedOn()?'hosted':'bridge');
    const instance=caps&&caps.companionInstance||null;
    return kind+':'+src.fileHash+':'+JSON.stringify(instance);
  }
  function describe(value){
    if(typeof value==='string'&&value.length<=8000)return value;
    const raw=JSON.stringify(value??null);
    if(raw.length<=8000)return raw;
    if(value&&typeof value==='object'){
      const sha=value.sha256||value.imageSha256||value.hash;
      if(typeof sha==='string')return '이미지 SHA-256 '+sha;
    }
    throw Error('변경 기록은 JSON 파일로 저장하세요.');
  }
  function mappedPage(map,page){
    const rows=Array.isArray(map)?map.filter(row=>row?.sourcePageIndex===page):[];
    if(rows.length!==1||!Number.isSafeInteger(rows[0].outputPageIndex)||rows[0].outputPageIndex<0)return null;
    if(!Array.isArray(rows[0].continuationPageIndices)||rows[0].continuationPageIndices.length)return null;
    if(map.filter(row=>row?.outputPageIndex===rows[0].outputPageIndex||row?.continuationPageIndices?.includes(rows[0].outputPageIndex)).length!==1)return null;
    return rows[0].outputPageIndex;
  }
  function mount(){
    const doc=root.document,host=doc?.getElementById('red-visual-edit-host'),section=doc?.getElementById('red-visual-section');
    const B=root.FalsifyLocalBridge;
    if(!host||!section||!B||!root.FalsifyVisualEditUI)return null;
    const analysisHost=doc.getElementById('red-visual-analysis'),status=doc.getElementById('red-visual-record-status');
    let editor=null,enrichment=null,localBusy=false,enrichmentBusy=false,redBusy=false,announced=false,sourceKey='',prepared=null,recordId=null,recordRevision=0,editorRelease=null,stagedChanges=[],lastRecordHash=null;
    const say=text=>{if(status)status.textContent=text;};
    let fullRecord=null,chainAutoFocus=false;
    const chainBanner=doc.createElement('div');chainBanner.id='red-visual-chain-banner';chainBanner.className='visual-chain-banner';chainBanner.hidden=true;
    const chainNote=doc.createElement('p');chainNote.id='red-visual-chain-note';chainNote.className='visual-chain-note';
    const chainBtn=doc.createElement('button');chainBtn.id='red-visual-chain-apply';chainBtn.type='button';chainBtn.className='button primary';
    chainBtn.textContent='본문 수정 반영하고 표·그래프 열기';
    chainBanner.append(chainNote,chainBtn);
    if(typeof host.before==='function')host.before(chainBanner);else section.append(chainBanner);
    const recordButton=doc.createElement('button');recordButton.type='button';recordButton.className='button secondary';recordButton.textContent='변경 기록 JSON 저장';recordButton.hidden=true;
    section.append(recordButton);
    chainBtn.addEventListener('click',()=>{
      const genBtn=doc.getElementById('paper-generate');
      if(!genBtn||genBtn.disabled)return;
      chainAutoFocus=true;chainBtn.disabled=true;
      chainNote.textContent='본문 수정본 PDF를 만드는 중입니다… 완료되면 표·그래프·그림 편집기가 바로 열립니다.';
      genBtn.click();
    });
    recordButton.addEventListener('click',()=>{
      if(!fullRecord)return;
      const url=root.URL.createObjectURL(new root.Blob([JSON.stringify(fullRecord,null,2)],{type:'application/json'}));
      const a=doc.createElement('a');a.href=url;a.download='falsify-visual-edits.json';doc.body.append(a);a.click();a.remove();setTimeout(()=>root.URL.revokeObjectURL(url),1000);
    });

    function source(){
      const ws=root.FalsifyPaperWorkspace,original=ws?.getSource?.();
      if(!original?.file||!original.fileHash||!(/\.pdf$/i.test(original.file.name)||original.file.type==='application/pdf'))return null;
      const current=ws.getCurrentOutput?.();
      const snapshot=ws.getEditSnapshot?.();
      if(snapshot?.edits?.some(edit=>edit.enabled!==false)&&(!current?.file||current.originalSourceSha256!==original.fileHash))return null;
      const selected=current?.file&&current.originalSourceSha256===original.fileHash?{file:current.file,fileHash:current.sha256}:original;
      return {file:selected.file,fileHash:selected.fileHash,revision:String(snapshot?.revision??0),name:selected.file.name,
        segments:selected.fileHash===original.fileHash?original.segments:[]};
    }
    function selectionPage(src){
      const ws=root.FalsifyPaperWorkspace,original=ws?.getSource?.(),page=ws?.getPageIndex?.();
      if(!src||!original||!Number.isSafeInteger(page)||page<0)return null;
      if(src.file===original.file&&src.fileHash===original.fileHash)return page;
      const current=ws.getCurrentOutput?.();
      if(!current||current.file!==src.file||current.sha256!==src.fileHash||current.originalSourceSha256!==original.fileHash)return null;
      return mappedPage(current.pageMap,page);
    }
    function sync(){
      editor?.setBusy?.(redBusy||enrichmentBusy);
      enrichment?.setBusy?.(redBusy||localBusy);
      const active=localBusy||enrichmentBusy;
      if(active!==announced){announced=active;doc.dispatchEvent(new CustomEvent('falsify:visual-edit-busy',{detail:{busy:active}}));}
    }
    function hold(){
      if(localBusy||enrichmentBusy||redBusy)return null;
      localBusy=true;sync();let released=false;
      return ()=>{if(released)return;released=true;localBusy=false;sync();};
    }
    async function prepare(){
      const src=source(),session=paperSession();if(!src||!session)throw Error(prepareError());
      const key=prepareKey(src);
      if(prepared?.key===key)return prepared.promise;
      const pending=(async()=>{
        const bytes=new Uint8Array(await src.file.arrayBuffer());if(await hash(bytes)!==src.fileHash)throw Error('원본 파일이 달라졌습니다.');
        const result=await session.request('/api/paper/evidence/prepare',{fileHash:src.fileHash,file:b64(bytes)});
        if(source()?.fileHash!==src.fileHash||result.fileHash!==src.fileHash)throw Error('선택한 PDF가 바뀌었습니다.');
        return result;
      })();prepared={key,promise:pending};
      try{return await pending;}catch(error){if(prepared?.promise===pending)prepared=null;throw error;}
    }
    async function onOutput(output,detail){
      if(detail?.intent==='blue'){
        if(!doc.dispatchEvent(new CustomEvent('falsify:blue-file',{cancelable:true,detail:{file:output.file}})))throw Error('BLUE 입력을 유지했습니다.');
        const button=[...doc.querySelectorAll('[data-view=blue]')].find(x=>x.getClientRects().length);button?.click();return;
      }
      const src=source();if(!src||!Array.isArray(output.changes))return;
      if(lastRecordHash===output.outputFileHash)return;
      const changes=output.changes.map(change=>{const staged=stagedChanges.find(x=>x.id===change.id);return staged?{...change,before:staged.before,after:staged.after}:change;});
      fullRecord={schema:'falsify.visual-edit-record.v1',sourceFileHash:src.fileHash,sourceName:src.name,outputFileHash:output.outputFileHash,createdAt:new Date().toISOString(),author:'human',changes,report:output.changes,verification:output.verification};recordButton.hidden=false;
      const records=root.FalsifyPaperManualRecords;
      if(!records?.capture){say('PDF와 변경 기록 JSON을 다운로드할 수 있습니다.');return;}
      recordId=recordId||'pvr-'+root.crypto.randomUUID();recordRevision++;
      try{
        const snapshot={schema:'falsify.paper-edits.v1',fileHash:src.fileHash,revision:recordRevision,edits:manualEdits(changes)};
        await records.capture({recordId,source:{fileHash:src.fileHash,name:src.name,segments:src.segments||[]},snapshot,
          output:{sha256:output.outputFileHash,revision:recordRevision,verification:output.verification||{}},now:Date.now()});
        if(source()?.fileHash===src.fileHash){lastRecordHash=output.outputFileHash;say('변경 전후와 위치를 사람 편집 기록에 남겼습니다.');}
      }catch{say('PDF는 준비됐습니다. 전체 변경 기록은 JSON으로 저장하세요.');}
    }
    editor=root.FalsifyVisualEditUI.create({host,getSource:source,getSelectionPage:selectionPage,getSession:()=>paperSession(),hold:request=>{if(!request)return hold();if(request.active){editorRelease=hold();return !!editorRelease;}editorRelease?.();editorRelease=null;return true;},onChange:value=>{stagedChanges=structuredClone(value.changes||[]);},onOutput});
    if(root.FalsifyPaperEnrichmentUI&&analysisHost){
      enrichment=root.FalsifyPaperEnrichmentUI.create({host:analysisHost,getSource:source,getSession:()=>paperSession(),getCapabilities:()=>paperCapabilities(),preparePaper:prepare,
        onBusyChange:value=>{enrichmentBusy=!!value;sync();},
        onResult:result=>{if(result.kind==='chart'&&editor.setAnalysis)editor.setAnalysis(result);else if(result.kind==='ocr'&&editor.setOcrAnalysis)editor.setOcrAnalysis(result);else void editor.refresh?.();}});
    }
    function hasOriginalPdf(){
      const original=root.FalsifyPaperWorkspace?.getSource?.();
      return Boolean(original?.file&&original.fileHash&&(/\.pdf$/i.test(original.file.name)||original.file.type==='application/pdf'));
    }
    function pendingTextEditsCount(){
      if(!hasOriginalPdf()||source())return 0;
      const edits=root.FalsifyPaperWorkspace?.getEditSnapshot?.()?.edits;
      return Array.isArray(edits)?edits.filter(e=>e&&e.enabled!==false).length:0;
    }
    /* Booth with no paper tools keeps 표·그래프·그림 closed. Index still opens it. */
    function boothVisualClosed(){
      const cfg=root.FalsifyCloudConfig;
      if(!(cfg&&cfg.booth&&cfg.booth.enabled===true)) return false;
      const ai=root.FalsifyHostedAI||root.FalsifyHostedAi;
      const tools=ai&&ai.paperTools;
      return !(tools&&tools.enabled===true);
    }
    function hideClosedVisual(){
      if(!boothVisualClosed()) return false;
      section.hidden=true;
      syncChainBanner(0,false);
      return true;
    }
    function showVisualSection(){
      const src=source(),pendingCount=pendingTextEditsCount();
      section.hidden=!src&&pendingCount===0;
      syncChainBanner(pendingCount,Boolean(src));
    }
    function syncChainBanner(pendingCount,hasSource){
      chainBanner.hidden=pendingCount===0;
      host.hidden=pendingCount>0;
      if(pendingCount>0){
        const genBtn=doc.getElementById('paper-generate');
        chainBtn.disabled=Boolean(genBtn&&genBtn.disabled);
        if(!chainAutoFocus){
          chainNote.textContent='본문 수정 '+pendingCount+'건이 아직 PDF에 반영되지 않았습니다. 먼저 본문 수정본을 만들면 그 PDF 위에서 표·그래프·그림을 바로 이어서 고칠 수 있습니다.';
        }
        return;
      }
      if(chainAutoFocus&&hasSource){
        chainAutoFocus=false;
        section.scrollIntoView?.({block:'nearest'});
      }else if(!hasSource){
        chainAutoFocus=false;
      }
    }
    function refresh(){
      const src=source(),pendingCount=pendingTextEditsCount(),key=src?src.fileHash+':'+src.revision:'pending:'+pendingCount;
      if(hideClosedVisual()){sync();return;}
      showVisualSection();
      if(key!==sourceKey){sourceKey=key;prepared=null;recordId=null;recordRevision=0;stagedChanges=[];lastRecordHash=null;fullRecord=null;recordButton.hidden=true;editor.clear?.();enrichment?.clear?.();say('');if(src)void editor.refresh?.();}
      sync();
    }
    doc.addEventListener('falsify:paper-workspace-source',refresh);
    doc.addEventListener('falsify:paper-workspace-output',refresh);
    doc.addEventListener('falsify:document-clear',refresh);
    if(typeof MutationObserver==='function'){
      const editsList=doc.getElementById('paper-edits');
      if(editsList)new MutationObserver(refresh).observe(editsList,{childList:true,subtree:true});
    }
    function resetPrepared(){
      prepared=null;
      if(hideClosedVisual()){sync();return;}
      showVisualSection();
      sync();
      if(source()&&!editor.snapshot?.()?.paperId)void editor.refresh?.();
    }
    doc.addEventListener('falsify:local-bridge',resetPrepared);
    doc.addEventListener('falsify:hosted-paper',resetPrepared);
    doc.addEventListener('falsify:document-state',event=>{const value=!!event.detail?.busy;if(redBusy!==value){redBusy=value;sync();}});
    function stageFromProposals(snapshotOrItems,options={}){
      const src=source();
      const expectedHash=options?.fileHash||src?.fileHash||null;
      if(!expectedHash)throw Error('원본 파일 해시(fileHash)를 확인할 수 없습니다.');
      const staged=stageExternalProposals(snapshotOrItems,{fileHash:expectedHash});
      const chartIds=new Set(staged.chartEdits.map(c=>c.id));
      stagedChanges=stagedChanges.filter(x=>!chartIds.has(x.id)).concat(staged.chartEdits);
      return staged;
    }
    refresh();return {refresh,source,editor,enrichment,stageFromProposals};
  }
  const api={mount,manualEdits,tableCellPatchesFromProposals,visualChartEditsFromProposals,stageExternalProposals,paperSession,paperCapabilities,paperUsesHosted};
  root.FalsifyVisualEditIntegration=api;
  root.FalsifyPaperVisualIntegration=api;
  if(typeof module==='object'&&module.exports)module.exports=api;
  if(root.document){const start=()=>{api.instance=mount();};if(root.document.readyState==='loading')root.document.addEventListener('DOMContentLoaded',start,{once:true});else start();}
})(typeof globalThis==='object'?globalThis:this);
