/* W8 workbench arXiv search. Mounts the search form into #w8-search, lists public search
   results from GET /v1/papers/search and loads a chosen paper through GET /v1/papers/pdf as a
   File. Requests carry no credentials. Extracted from the retired event booth (booth.js). */
(function(root){
  'use strict';
  /* Desktop layout (min-width 1024px): the search is one open row instead of a disclosure. */
  const DESK_QUERY='(min-width:1024px)';
  const ARXIV_ID=/^(?:\d{4}\.\d{4,5}(?:v\d{1,3})?|[a-z-]+(?:\.[A-Z]{2})?\/\d{7}(?:v\d{1,3})?)$/;
  const PAPER_TITLE_MAX=300;
  const LICENSE_NAMES={'cc-by-sa':'CC BY-SA','cc-by':'CC BY','cc0':'CC0','public-domain':'Public domain'};
  const LICENSE_PARSE=/^(cc-by-sa|cc-by|cc0|public-domain)(?:-(\d+\.\d+))?$/;
  const ERROR_TEXT={
    rate_limited:'지금 요청이 몰려 있어요. 잠시 뒤 다시 시도해 주세요.',
    license_not_allowed:'이 논문은 라이선스 때문에 쓸 수 없어요. CC BY, CC BY-SA, CC0 논문을 골라 주세요.',
    payload_too_large:'논문 파일이 너무 커서 열지 못했어요. 다른 논문을 골라 주세요.',
    not_found:'논문을 찾지 못했어요. ID나 주소를 다시 확인해 주세요.',
    invalid_request:'입력 내용을 확인해 주세요.',
    network:'서버에 연결하지 못했어요. 네트워크를 확인한 뒤 다시 시도해 주세요.',
    offline:'인터넷 연결이 끊겼어요. 연결되면 다시 눌러 주세요.'
  };

  function errorMessage(code){
    return Object.prototype.hasOwnProperty.call(ERROR_TEXT,code)?ERROR_TEXT[code]:'처리하지 못했어요. 잠시 뒤 다시 시도해 주세요.';
  }
  function trimCodePoints(text, max){
    const chars=[...text];
    if(chars.length<=max&&text.length<=max) return text;
    let out='';
    let count=0;
    for(const ch of chars){
      if(count>=max||out.length+ch.length>max) break;
      out+=ch;
      count+=1;
    }
    return out;
  }
  function sanitizePaperTitle(value){
    if(typeof value!=='string') return '';
    const clean=value.replace(/[\u0000-\u001f\u007f]+/g,' ').replace(/\s+/g,' ').trim();
    return clean?trimCodePoints(clean,PAPER_TITLE_MAX).trim():'';
  }
  function parseLicense(id){
    const raw=id&&typeof id==='object'?id.id:id;
    const text=typeof raw==='string'?raw.trim().toLowerCase():'';
    const match=LICENSE_PARSE.exec(text);
    if(!match) return null;
    if(match[1]==='public-domain'&&match[2]) return null;
    if(match[1]==='cc0'&&match[2]&&match[2]!=='1.0') return null;
    return {kind:match[1],version:match[2]||''};
  }
  function licenseLabel(id){
    const parsed=parseLicense(id);
    if(!parsed) return '';
    if(parsed.kind==='cc0') return 'CC0';
    const name=LICENSE_NAMES[parsed.kind];
    return parsed.version?name+' '+parsed.version:name;
  }
  function licenseUrl(id){
    const parsed=parseLicense(id);
    if(!parsed) return '';
    if(parsed.kind==='cc-by') return 'https://creativecommons.org/licenses/by/'+(parsed.version||'4.0')+'/';
    if(parsed.kind==='cc-by-sa') return 'https://creativecommons.org/licenses/by-sa/'+(parsed.version||'4.0')+'/';
    return 'https://creativecommons.org/publicdomain/zero/1.0/';
  }
  function licenseId(paperLike){
    if(!paperLike||paperLike.license==null) return '';
    if(typeof paperLike.license==='string') return paperLike.license;
    return typeof paperLike.license.id==='string'?paperLike.license.id:'';
  }
  function arxivUrl(id){
    const text=typeof id==='string'?id.trim():'';
    return ARXIV_ID.test(text)?'https://arxiv.org/abs/'+text:'';
  }
  function paperSearchPath(query, page){
    const q=typeof query==='string'?query.trim():'';
    const n=Number(page);
    if(!q||q.length>200||!Number.isSafeInteger(n)||n<1) return '';
    const params=new URLSearchParams();
    params.set('q',q);
    params.set('page',String(n));
    return '/v1/papers/search?'+params.toString();
  }
  /* Same shapes as the server's idFromUrl: a bare id, arXiv:id, or an arxiv.org / doi.org address. */
  function arxivIdFrom(text){
    const raw=String(text||'').trim().replace(/^arxiv:\s*/i,'');
    if(ARXIV_ID.test(raw)) return raw;
    let url;
    try{url=new URL(raw);}catch{return '';}
    if(!/^(?:(?:www\.|export\.)?arxiv\.org|(?:dx\.)?doi\.org)$/i.test(url.hostname)) return '';
    const pieces=url.pathname.split('/').filter(Boolean);
    for(let n=1;n<=2&&n<=pieces.length;n+=1){
      const id=pieces.slice(-n).join('/').replace(/\.pdf$/i,'').replace(/^arxiv\./i,'');
      if(ARXIV_ID.test(id)) return id;
    }
    return '';
  }
  function paperPdfPath(id){
    if(typeof id!=='string'||!ARXIV_ID.test(id)) return '';
    return '/v1/papers/pdf?id='+encodeURIComponent(id);
  }
  function errorCodeFrom(data){
    if(!data||typeof data!=='object') return '';
    if(typeof data.error==='string'&&/^[a-z0-9_]{1,64}$/.test(data.error)) return data.error;
    const nested=data.error&&typeof data.error==='object'?data.error:null;
    const code=nested&&typeof nested.code==='string'?nested.code:'';
    return /^[a-z0-9_]{1,64}$/.test(code)?code:'';
  }
  function parseBase(value){
    if(typeof value!=='string'||!value) return '';
    try{
      const url=new URL(value,root.location&&root.location.href);
      const loop=url.hostname==='127.0.0.1'||url.hostname==='localhost';
      if(url.protocol!=='https:'&&!(loop&&url.protocol==='http:')) return '';
      if(url.username||url.password||url.search||url.hash) return '';
      return url.origin+url.pathname.replace(/\/+$/,'');
    }catch{return '';}
  }
  /* A failed request while the browser reports no connection is 'offline', not network. */
  function offlineCode(fallback){
    try{return root.navigator&&root.navigator.onLine===false?'offline':fallback;}catch{return fallback;}
  }
  function failureCode(status, pdf){
    if(status===429) return 'rate_limited';
    if(!pdf) return 'invalid_request';
    if(status===413) return 'payload_too_large';
    if(status===403) return 'license_not_allowed';
    return 'not_found';
  }
  function createRequest(base, fetchImpl){
    function coded(code){
      const error=Error(code);
      error.code=code;
      return error;
    }
    async function readJson(res){
      try{return await res.json();}catch{return null;}
    }
    /* GET only, no credentials. pdf: true resolves the body bytes, otherwise the JSON body. */
    return async function request(path, pdf){
      if(!base) throw coded('network');
      let res;
      try{
        res=await fetchImpl(base+path,{
          method:'GET',headers:{Accept:'application/json'},
          credentials:'omit',cache:pdf?'default':'no-store',redirect:'error'
        });
      }catch{throw coded(offlineCode('network'));}
      if(res.ok) return pdf?new Uint8Array(await res.arrayBuffer()):readJson(res);
      throw coded(errorCodeFrom(await readJson(res))||failureCode(res.status,pdf));
    };
  }
  function paperWidgets(doc){
    const directProps=new Set(['className','textContent','id','type','value','checked','hidden','disabled']);
    function assignProp(node, key, value){
      if(value==null||value===false) return;
      if(directProps.has(key)) node[key]=value;
      else node.setAttribute(key,String(value));
    }
    function el(tag,props,...kids){
      const node=doc.createElement(tag);
      for(const [key,value] of Object.entries(props||{})) assignProp(node,key,value);
      for(const kid of kids) if(kid!=null&&kid!==false) node.append(kid);
      return node;
    }
    function extLink(href, text){
      return el('a',{href,target:'_blank',rel:'noopener noreferrer',textContent:text});
    }
    function paperTicket(label, title, line){
      return el('button',{type:'button',className:'booth-tk booth-tk-h booth-mission'},
        el('span',{className:'main'},
          label?el('span',{className:'booth-lab',textContent:label}):null,
          el('span',{className:'title',textContent:title}),
          line?el('span',{className:'hint',textContent:line}):null),
        el('span',{className:'stub'},el('span',{className:'go',textContent:'열기 →'})));
    }
    return {el,extLink,paperTicket};
  }
  function createPaperSearch({doc,widgets,request,deskQuery,chooseSearchResult,say}){
    const {el,extLink,paperTicket}=widgets;
    const byId=id=>doc.getElementById(id);
    let searchOpenedForDesk=false;
    let searchPage=1;
    let searchQuery='';
    let searchGeneration=0;
    function buildSearch(){
      return el('details',{id:'booth-search-box',className:'booth-more'},
        el('summary',{textContent:'arXiv 논문 검색'}),
        el('form',{id:'booth-search',className:'booth-search'},
          el('label',{for:'booth-search-q',className:'booth-field'},el('span',{className:'booth-klab',textContent:'논문 검색 · 제목, arXiv ID 또는 주소'}),
            el('input',{id:'booth-search-q',type:'search',maxlength:'200',placeholder:'영어 제목 또는 주제',autocomplete:'off'})),
          el('button',{id:'booth-search-go',type:'submit',className:'booth-btn line',textContent:'검색'}),
          el('p',{id:'booth-search-status',className:'booth-feedback',role:'status','aria-live':'polite'}),
          el('div',{id:'booth-search-results',className:'booth-search-results'}),
          el('div',{id:'booth-search-pages',className:'booth-row',hidden:true})));
    }
    function searchMeta(item){
      const authors=Array.isArray(item.authors)?item.authors.slice(0,3).join(', '):'';
      return [authors,item.year].filter(value=>value!=null&&value!=='').join(' · ');
    }
    function searchSourceLink(item){
      const id=typeof item.id==='string'?item.id.trim():'';
      const url=arxivUrl(id);
      if(!url) return null;
      const lic=licenseId(item);
      const label=licenseLabel(lic);
      const lUrl=licenseUrl(lic);
      const parts=['원문 ',extLink(url,'arXiv '+id)];
      if(label&&lUrl) parts.push(' · ',extLink(lUrl,label));
      return el('p',{className:'booth-credit booth-search-source'},...parts);
    }
    function searchResultCard(item){
      const title=sanitizePaperTitle(item.title)||item.id;
      const label=['arXiv '+item.id,licenseLabel(licenseId(item))].filter(Boolean).join(' · ');
      const button=paperTicket(label,title,String(searchMeta(item)));
      button.setAttribute('aria-label',title+' · 논문 열기');
      button.addEventListener('click',()=>{void chooseSearchResult(item);});
      const source=searchSourceLink(item);
      return source?el('div',{className:'booth-search-item'},button,source):button;
    }
    function pageButton(text, step){
      const button=el('button',{type:'button',className:'booth-btn line',textContent:text});
      button.addEventListener('click',()=>{searchPage+=step;void runSearch();});
      return button;
    }
    function searchPager(pages, payload){
      const more=!!(payload&&payload.hasMore);
      pages.hidden=searchPage<=1&&!more;
      if(searchPage>1) pages.append(pageButton('이전',-1));
      if(more) pages.append(pageButton('다음',1));
    }
    /* OpenAlex and arXiv index English text, so a Hangul query that finds nothing points to English. */
    function emptySearchLine(){
      return /[ᄀ-ᇿ㄰-㆏가-힯]/.test(searchQuery)
        ?'검색 결과가 없어요. 영어로 찾아볼까요? 예: medical imaging'
        :'검색 결과가 없어요. 다른 단어로 찾아볼까요?';
    }
    function renderSearch(payload){
      const box=byId('booth-search-results');
      const pages=byId('booth-search-pages');
      box.textContent='';
      pages.textContent='';
      const results=payload&&Array.isArray(payload.results)?payload.results:[];
      const eligible=results.filter(item=>item&&ARXIV_ID.test(item.id));
      say('booth-search-status',eligible.length?'':emptySearchLine());
      for(const item of eligible) box.append(searchResultCard(item));
      searchPager(pages, payload);
    }
    async function runSearch(){
      const generation=++searchGeneration;
      const path=paperSearchPath(searchQuery,searchPage);
      if(!path){say('booth-search-status',errorMessage('invalid_request'));return;}
      say('booth-search-status','검색 중…');
      try{
        const result=await request(path,false);
        if(generation===searchGeneration) renderSearch(result);
      }catch(error){
        if(generation===searchGeneration) say('booth-search-status',errorMessage(error.code));
      }
    }
    /* On desktop the paper search is always open as one row; phones keep the disclosure. */
    function applyDesk(){
      const desk=!!(deskQuery&&deskQuery.matches);
      const box=byId('booth-search-box');
      if(desk&&!box.open){box.open=true;searchOpenedForDesk=true;}
      else if(!desk&&searchOpenedForDesk){box.open=false;searchOpenedForDesk=false;}
      byId('booth-search-go').textContent=desk?'찾기':'검색';
      byId('booth-search-q').setAttribute('placeholder',desk?'arXiv 논문 찾기 · 영어 제목 또는 주제':'영어 제목 또는 주제');
    }
    function bind(on){
      on(byId('booth-search'),'submit',event=>{
        if(event&&typeof event.preventDefault==='function') event.preventDefault();
        const input=byId('booth-search-q');
        searchQuery=input?input.value:'';
        searchPage=1;
        const direct=arxivIdFrom(searchQuery);
        if(direct){void chooseSearchResult({id:direct});return;}
        void runSearch();
      });
      on(deskQuery,'change',applyDesk);
      applyDesk();
    }
    return {element:buildSearch(),bind,sourceLink:searchSourceLink};
  }
  function mountWorkbenchSearch(container, open){
    const doc=container.ownerDocument;
    const request=createRequest(parseBase(container.dataset.apiBase),root.fetch.bind(root));
    const registerTrust=typeof root.FalsifyBlindPdf?.claimTrust==='function'?root.FalsifyBlindPdf.claimTrust():null;
    async function load(item){
      const id=typeof item==='string'?item.trim():(item&&typeof item.id==='string'?item.id.trim():'');
      const path=paperPdfPath(id);
      if(!path) throw new Error(errorMessage('invalid_request'));
      /* Start the pdf.js download now so it overlaps the arXiv fetch. */
      if(typeof root.FalsifyPreview?.defaultImport==='function') void Promise.resolve(root.FalsifyPreview.defaultImport()).catch(()=>{});
      let bytes;
      try{bytes=await request(path,true);}
      catch(error){throw new Error(errorMessage(error.code));}
      if(typeof registerTrust==='function') void Promise.resolve(registerTrust(bytes)).catch(()=>{});
      return new File([bytes],'arxiv-'+id.replaceAll('/','-')+'.pdf',{type:'application/pdf'});
    }
    const search=createPaperSearch({
      doc,widgets:paperWidgets(doc),request,
      deskQuery:typeof root.matchMedia==='function'?root.matchMedia(DESK_QUERY):null,
      chooseSearchResult:item=>open(()=>load(item),{id:item.id,title:sanitizePaperTitle(item.title),license:licenseId(item)}),
      say:(id,text)=>{doc.getElementById(id).textContent=text;}
    });
    container.append(search.element);
    search.bind((node,type,fn)=>node?.addEventListener(type,fn));
    return Object.assign({},search,{load});
  }

  root.FalsifyW8Search=Object.freeze({mount:mountWorkbenchSearch});
})(typeof window==='object'?window:globalThis);
