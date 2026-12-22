/* Bounded source-stream edit. The caller supplies glyphs previously selected from
 * MuPDF structured text in PDF user coordinates; unsupported inputs return null. */
import {parseFont} from './browser-fonts.mjs';

const enc = new TextEncoder();
const near = (a,b) => Number.isFinite(a) && Math.abs(a-b) < 0.025;
const hex = n => n.toString(16).padStart(4,'0').toUpperCase();
function cmapByte(cmap, byte) {
  // Only accept explicit one-byte bfchar or scalar bfrange mappings. Reject
  // duplicates; array destinations, usecmap and multi-code-unit mappings fail.
  if (/\busecmap\b/.test(cmap)) return null;
  const matches = [];
  for (const section of cmap.matchAll(/\d+\s+beginbfchar\b([\s\S]*?)endbfchar/g))
    for (const m of section[1].matchAll(/<([\da-fA-F]{2})>\s*<([\da-fA-F]{4})>/g))
      if (parseInt(m[1],16) === byte) matches.push(parseInt(m[2],16));
  for (const section of cmap.matchAll(/\d+\s+beginbfrange\b([\s\S]*?)endbfrange/g))
    for (const m of section[1].matchAll(/<([\da-fA-F]{2})>\s*<([\da-fA-F]{2})>\s*<([\da-fA-F]{4})>/g)) {
      const lo=parseInt(m[1],16), hi=parseInt(m[2],16);
      if (byte>=lo && byte<=hi) matches.push(parseInt(m[3],16)+byte-lo);
    }
  return matches.length === 1 ? matches[0] : null;
}
function copyDict(doc, dict) {
  const copy=doc.newDictionary();
  if (!dict.isNull()) dict.resolve().forEach((v,k) => copy.put(k,v));
  return copy;
}
function readStream(obj) { const b=obj.readStream(); try { return b.asUint8Array().slice(); } finally { b.destroy(); } }
const text = bytes => new TextDecoder('latin1').decode(bytes);
function pageGlyphs(page, mupdf) {
  const matrix=mupdf.Matrix.invert(page.getTransform()), result=[];
  const structured=page.toStructuredText('preserve-whitespace');
  try { structured.walk({onChar(c,o,f,size,quad) {
    result.push({c, fontName:f.getName(), size, pdf:[o[0]*matrix[0]+o[1]*matrix[2]+matrix[4],o[0]*matrix[1]+o[1]*matrix[3]+matrix[5]],quad:[...quad]});
  }}); } finally { structured.destroy(); }
  return result;
}
function glyphEquals(a,b) {
  return a.c===b.c && a.fontName===b.fontName && near(a.size,b.size) && near(a.pdf?.[0],b.pdf?.[0]) && near(a.pdf?.[1],b.pdf?.[1]);
}
function compareMarkerPixels(pixA,pixB,xs,ys) {
    const x0=Math.floor(Math.min(...xs)*2)-pixA.getX()-2, x1=Math.ceil(Math.max(...xs)*2)-pixA.getX()+2, y0=Math.floor(Math.min(...ys)*2)-pixA.getY()-2, y1=Math.ceil(Math.max(...ys)*2)-pixA.getY()+2;
    const pa=pixA.getPixels(), pb=pixB.getPixels(), width=pixA.getWidth(); let changed=0;
    for (let i=0;i<pa.length;i+=3) if (pa[i]!==pb[i] || pa[i+1]!==pb[i+1] || pa[i+2]!==pb[i+2]) {
      const n=i/3, x=n%width, y=Math.floor(n/width); if (x<x0 || x>x1 || y<y0 || y>y1) return null; changed++;
    }
    return changed || null;
}

/* A narrower replacement (a digit for a wide symbol such as ♢) leaves a gap the text extractor reads as a space
   right after it; that one inferred space is not a changed glyph. */
const rightOf = q => Math.max(q[2],q[6]), leftOf = q => Math.min(q[0],q[4]);
/* A wider replacement may not run into the next inked glyph on its line any further than the old glyph did. */
function collides(a, b, at) {
  let k=at+1; while (k<a.length && /\s/u.test(a[k].c)) k++;
  const next=a[k];
  if (!next || Math.abs(next.pdf[1]-a[at].pdf[1])>a[at].size) return false;
  const room=Math.max(leftOf(next.quad), rightOf(a[at].quad));
  return rightOf(b[at].quad)>room+0.05;
}
function verifyResult(original, edited, selected, replacement, changedAt, shift, mupdf) {
  const a=pageGlyphs(original, mupdf);
  const hits=[];
  for (let i=0;i<=a.length-selected.length;i++) if (selected.every((g,j)=>glyphEquals(g,a[i+j]))) hits.push(i);
  const at=hits[0]+changedAt, b=pageGlyphs(edited, mupdf);
  if (hits.length!==1 || a.length!==b.length) return null;
  if (!a.every((g,i)=>i===at ? b[i].c===replacement && near(g.pdf[0]+shift,b[i].pdf[0]) && near(g.pdf[1],b[i].pdf[1]) && near(g.size,b[i].size) : glyphEquals(g,b[i]))) return null;
  if (collides(a,b,at)) return null;
  /* The changed glyph, and the glyphs after it in the same show (redrawn at the same origins), may differ in pixels. */
  const redrawn=a.slice(at+1,hits[0]+selected.length).flatMap(g=>g.quad);
  const bounds=[...a[at].quad,...b[at].quad,...redrawn], xs=bounds.filter((_,i)=>i%2===0), ys=bounds.filter((_,i)=>i%2===1);
  const pixA=original.toPixmap([2,0,0,2,0,0],mupdf.ColorSpace.DeviceRGB,false);
  let pixB;
  try {
    pixB=edited.toPixmap([2,0,0,2,0,0],mupdf.ColorSpace.DeviceRGB,false);
    if (pixA.getWidth()!==pixB.getWidth() || pixA.getHeight()!==pixB.getHeight() || pixA.getX()!==pixB.getX() || pixA.getY()!==pixB.getY() || pixA.getWidth()*pixA.getHeight()>50000000) return null;
    return compareMarkerPixels(pixA,pixB,xs,ys);
  } finally { pixA.destroy(); pixB?.destroy(); }
}
function sourceMapping(font, bytes) {
  if (font.get('Subtype').asName() !== 'Type1') return null;
  const map=font.get('ToUnicode');
  if (!map.isStream()) return null;
  const cmap=text(readStream(map));
  return [...bytes].map(b => cmapByte(cmap,b));
}
async function validatedFace(snapshot, name) {
  if (!snapshot || !Array.isArray(snapshot.fonts) || !Number.isSafeInteger(snapshot.revision) || snapshot.revision < 0) return null;
  const digest = async b => [...new Uint8Array(await crypto.subtle.digest('SHA-256',b))].map(x=>x.toString(16).padStart(2,'0')).join('');
  if (await digest(enc.encode(JSON.stringify(snapshot.fonts.map(({bytes,...meta})=>meta)))) !== snapshot.digest?.toLowerCase()) return null;
  for (const f of snapshot.fonts) {
    if (!(f.bytes instanceof Uint8Array) || typeof f.sha256 !== 'string' || await digest(f.bytes) !== f.sha256.toLowerCase()) return null;
    let p; try { p=parseFont(f.bytes); } catch { return null; }
    if (typeof f.id !== 'string' || !['local','file','bundled'].includes(f.source) || ['family','postscriptName','weight','italic','fsType'].some(k=>f[k]!==p[k])) return null;
  }
  return snapshot.fonts.find(f => f.postscriptName === name) || null;
}
/** `glyphs`: selected complete source show, each {c,pdf:[x,y],fontName,size}.
 * Exactly one character may change; scanTextShows is the parser API. */
function markerOriginsMatch(p,source,show,glyphs) {
        // Confirm every byte's origin from the source font's widths and text state.
        let x=glyphs[0].pdf[0], ok=true; const first=source.get('FirstChar').asNumber(), widths=source.get('Widths');
        for (let i=0;i<p.bytes.length;i++) {
          const g=glyphs[i], wi=p.bytes[i]-first, width=widths.get(wi);
          if (!near(g.pdf?.[0],x) || !near(g.pdf?.[1],glyphs[0].pdf[1]) || g.fontName!==glyphs[0].fontName || !near(g.size,show.fontSize) || wi<0 || wi>=widths.length || !width.isNumber()) { ok=false; break; }
          x += (width.asNumber()/1000*show.fontSize + show.charSpace + (p.bytes[i]===32 ? show.wordSpace : 0))*show.hScale/100;
        }
        return ok;
}

function markerTextState(show) {
        if (show.uncertain || !['Tj','TJ'].includes(show.kind) || show.renderMode!==0 || show.parts.length!==1 || show.parts[0].type!=='string' || !show.textMatrix || !show.ctm) return null;
        const tm=show.textMatrix, cm=show.ctm;
        if (![tm[0],tm[3],cm[0],cm[3]].every(n=>near(n,1)) || ![tm[1],tm[2],cm[1],cm[2]].every(n=>near(n,0))) return null;
        if (!/^[A-Za-z0-9_.-]+$/.test(show.fontName)) return null;
        return {tm,cm};
}

function matchMarkerShow(show,si,raw,fontDict,glyphs) {
        const state=markerTextState(show);if(!state)return null;const {tm,cm}=state;
        const p=show.parts[0], source=fontDict.get(show.fontName), mapping=sourceMapping(source,p.bytes);
        if (source.get('BaseFont').asName()!==glyphs[0].fontName) return null;
        if (!mapping || mapping.length!==glyphs.length || mapping.some((v,i)=>v!==glyphs[i].c.codePointAt(0))) return null;
        if (!near(tm[4]+cm[4],glyphs[0].pdf?.[0]) || !near(tm[5]+cm[5]+show.rise,glyphs[0].pdf?.[1]) || !near(show.fontSize,glyphs[0].size)) return null;
        const ok=markerOriginsMatch(p,source,show,glyphs);
        if (ok) return {si,raw,show,p};
        return null;
}

function findMarkerShows(streams,scanTextShows,fontDict,glyphs) {
    const candidates=[];
    for (let si=0;si<streams.length;si++) {
      const raw=readStream(streams[si]), parsed=scanTextShows(raw);
      if (!parsed || parsed.diagnostics?.length) return null;
      for (const show of parsed.shows) {
        const candidate=matchMarkerShow(show,si,raw,fontDict,glyphs);
        if(candidate) candidates.push(candidate);
      }
    }
    return candidates;
}

function validMarkerRequest(bytes,pageIndex,glyphs,after,scanTextShows,mupdf) {
  if (!mupdf || !(bytes instanceof Uint8Array) || !Number.isInteger(pageIndex) || !Array.isArray(glyphs) || !glyphs.length || typeof after !== 'string' || [...after].length !== glyphs.length || typeof scanTextShows !== 'function') return false;
  return true;
}

/* The one glyph that changes (its index), or -1. */
function markerChangeAt(before,chars,glyphs,fontSnapshot) {
  const old=[...before];
  if (old.length!==glyphs.length || chars.length!==old.length) return -1;
  const diff=old.map((c,i)=>c!==chars[i]?i:-1).filter(i=>i>=0);
  if (diff.length!==1 || chars[diff[0]].codePointAt(0)>0xffff || /\s/u.test(old[diff[0]])) return -1;
  if (!Array.isArray(fontSnapshot?.fonts) || fontSnapshot.fonts.some(f=>!(f?.bytes instanceof Uint8Array))) return -1;
  return diff[0];
}

function markerPageSource(page,scanTextShows,glyphs) {
    const obj=page.getObject();
    if (obj.getInheritable('Rotate').asNumber() % 360 !== 0) return null;
    const contents=obj.get('Contents');
    const streams=contents.isArray() ? Array.from({length:contents.length},(_,i)=>contents.get(i)) : [contents];
    if (streams.some(s=>!s.isStream())) return null;
    const resources=obj.getInheritable('Resources'), fontDict=resources.get('Font');
    const candidates=findMarkerShows(streams,scanTextShows,fontDict,glyphs);
    if (!candidates) return null;
    if (candidates.length!==1) return null;
    return {obj,contents,streams,resources,fontDict,candidate:candidates[0]};
}

const hexBytes = bytes => [...bytes].map(b=>b.toString(16).padStart(2,'0')).join('');
const thousandths = n => Math.round(n*1000)/1000;
/* Old and new advances in thousandths of the font size (as the source Widths are). A narrower glyph sits centred in
   the old advance (pad before it, its own width set to fill the rest), so nothing after it moves and no gap reads as
   a space; a wider one keeps its origin and the glyphs after it in the show keep theirs through a TJ offset. */
function markerFit(source,p,at,font,gid) {
  const first=source.get('FirstChar').asNumber(), old=source.get('Widths').get(p.bytes[at]-first).asNumber();
  const advance=font.advanceGlyph(gid,0)*1000, pad=advance<old ? thousandths((old-advance)/2) : 0;
  return {old,advance,pad,width:pad ? thousandths(old-pad) : thousandths(advance)};
}
function markerTail(p,at,fit) {
  const tail=p.bytes.slice(at+1);
  if (!tail.length) return '';
  return ` [${thousandths(fit.pad+fit.width-fit.old)} <${hexBytes(tail)}>] TJ`;
}
function writeMarkerReplacement(doc,source,face,font,gid,chars,at) {
    const fit=markerFit(source.fontDict.get(source.candidate.show.fontName),source.candidate.p,at,font,gid);
    const {obj,contents,streams,resources,fontDict,candidate:{si,raw,show,p}}=source;
    const newResources=copyDict(doc,resources), newFonts=copyDict(doc,fontDict);
    let name='F'+face.sha256.slice(0,12); while (!newFonts.get(name).isNull()) name+='x';
    const pdfFont=doc.addFont(font), cmap=`/CIDInit /ProcSet findresource begin\n12 dict begin\nbegincmap\n/CIDSystemInfo << /Registry (Adobe) /Ordering (UCS) /Supplement 0 >> def\n/CMapName /Unicode def\n/CMapType 2 def\n1 begincodespacerange\n<0000> <FFFF>\nendcodespacerange\n1 beginbfchar\n<${hex(gid)}> <${hex(chars[at].codePointAt(0))}>\nendbfchar\nendcmap\nCMapName currentdict /CMap defineresource pop\nend\nend\n`;
    const widths=doc.newArray(), one=doc.newArray(); one.push(fit.width); widths.push(gid); widths.push(one);
    pdfFont.get('DescendantFonts').get(0).put('W',widths);
    pdfFont.put('ToUnicode',doc.addStream(enc.encode(cmap),{})); newFonts.put(name,pdfFont); newResources.put('Font',newFonts); obj.put('Resources',newResources);
    const prefix=hexBytes(p.bytes.slice(0,at));
    const glyph=fit.pad ? `[${-fit.pad} <${hex(gid)}>] TJ` : `<${hex(gid)}> Tj`;
    const replacement=`<${prefix}> Tj /${name} ${show.fontSize} Tf ${glyph} /${show.fontName} ${show.fontSize} Tf`+markerTail(p,at,fit);
    const repl=enc.encode(replacement), out=new Uint8Array(show.start+repl.length+raw.length-show.end);
    out.set(raw.slice(0,show.start)); out.set(repl,show.start); out.set(raw.slice(show.end),show.start+repl.length);
    const stream=doc.addStream(out,{});
    if (contents.isArray()) { const a=doc.newArray(); streams.forEach((s,i)=>a.push(i===si?stream:s)); obj.put('Contents',a); } else obj.put('Contents',stream);
    return fit.pad/1000*show.fontSize*show.hScale/100;
}

export async function replaceMarkerGlyph({bytes,pageIndex,glyphs,after,fontSnapshot,fontPostscriptName,scanTextShows,mupdf}) {
  if (!validMarkerRequest(bytes,pageIndex,glyphs,after,scanTextShows,mupdf)) return null;
  bytes=bytes.slice(); glyphs=glyphs.map(g=>({...g,pdf:Array.isArray(g?.pdf) ? [...g.pdf] : null}));
  const before=glyphs.map(g=>g.c).join(''), chars=[...after];
  const at=markerChangeAt(before,chars,glyphs,fontSnapshot); if (at<0) return null;
  const captured={...fontSnapshot,fonts:fontSnapshot.fonts.map(f=>({...f,bytes:f.bytes.slice()}))};
  const face=await validatedFace(captured,fontPostscriptName); if (!face) return null;
  let doc, font, saved, check, page;
  try {
    doc=mupdf.Document.openDocument(bytes,'application/pdf').asPDF();
    if (!doc || doc.needsPassword() || pageIndex<0 || pageIndex>=doc.countPages()) return null;
    page=doc.loadPage(pageIndex);
    const source=markerPageSource(page,scanTextShows,glyphs);if(!source)return null;
    const {show}=source.candidate;
    font=new mupdf.Font(face.postscriptName || face.family,face.bytes);
    const gid=font.encodeCharacter(chars[at].codePointAt(0)); if (!gid || gid>65535) return null;
    const shift=writeMarkerReplacement(doc,source,face,font,gid,chars,at);
    saved=doc.saveToBuffer(''); const result=saved.asUint8Array().slice();
    check=new mupdf.PDFDocument(result);
    const originalDoc=new mupdf.PDFDocument(bytes);
    let changed, originalPage, checkPage; try { originalPage=originalDoc.loadPage(pageIndex); checkPage=check.loadPage(pageIndex); changed=verifyResult(originalPage,checkPage,glyphs,chars[at],at,shift,mupdf); } finally { originalPage?.destroy(); checkPage?.destroy(); originalDoc.destroy(); }
    if (!changed) return null;
    return {bytes:result,report:{method:'source-stream-marker',pageIndex,sourceFont:show.fontName,font:face.postscriptName,changedPixels:changed}};
  } catch { return null; } finally { check?.destroy(); saved?.destroy(); font?.destroy(); page?.destroy(); doc?.destroy(); }
}
