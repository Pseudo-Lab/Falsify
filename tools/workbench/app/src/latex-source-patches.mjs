import {createLatexProject} from './latex-project.mjs';
import {analyzeLatexSource} from './latex-source-model.mjs';
import {hex} from './paragraph-pdf-crypto.mjs';
const dec=new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}),enc=new TextEncoder();
const escapeText=s=>s.replace(/[\\{}%$&#_^~]/g,c=>({'\\':'\\textbackslash{}','{':'\\{','}':'\\}','%':'\\%','$':'\\$','&':'\\&','#':'\\#','_':'\\_','^':'\\textasciicircum{}','~':'\\textasciitilde{}'}[c]));

function splitsSurrogate(source,at) {
  return at>0&&at<source.length&&/[\uD800-\uDBFF]/.test(source[at-1])&&/[\uDC00-\uDFFF]/.test(source[at]);
}
function validSourceRange(a,n,change,source) {
  return !(!Number.isInteger(a.start)||!Number.isInteger(a.end)||a.start<(typeof change.afterSource==='string'?n.start:n.contentStart)||a.end>(typeof change.afterSource==='string'?n.end:n.contentEnd)||a.start>a.end||(a.start===a.end&&(typeof change.afterSource==='string'||change.before!==''||(a.start!==n.contentStart&&a.start!==n.contentEnd)))||splitsSurrogate(source,a.start)||splitsSurrogate(source,a.end)||source.slice(a.start,a.end)!==change.before);
}
function validAnchor(a,n,file,project,change) {
  return !!a&&a.projectId===project.id&&!!n&&n.path===a.path&&n.kind===a.kind&&change.kind===n.kind&&!!file&&hex(file.bytes)===file.sha256;
}
export async function applySourceChanges(project,changes,{allowRawLatex=false}={}) { const diagnostics=[],applied=[],edits=[];const fail=(code,message,id)=>diagnostics.push({code,message,...(id?{id}:{})});const verified=await createLatexProject({files:project.files,mainFile:project.mainFile,engine:project.engine,origin:project.origin,sourcePdfHash:project.sourcePdfHash});if(verified.id!==project.id||project.files.some(f=>hex(f.bytes)!==f.sha256)){fail('STALE_PROJECT','Project contents do not match its identity');return {project,applied:[],diagnostics};}const model=analyzeLatexSource(project),byId=new Map(model.nodes.map(n=>[n.id,n]));const files=new Map(project.files.map(f=>[f.path,f]));
 function checkOverlaps(){edits.sort((a,b)=>a.path.localeCompare(b.path)||a.start-b.start);for(let i=1;i<edits.length;i++)if(edits[i].path===edits[i-1].path&&(edits[i].start<edits[i-1].end||(edits[i].start===edits[i-1].start&&(edits[i].start===edits[i].end||edits[i-1].start===edits[i-1].end))))fail('OVERLAPPING_CHANGES','Changes overlap',edits[i].id);}
 function collectChange(change){const a=change.anchor,n=byId.get(a?.nodeId),file=files.get(a?.path);if(!validAnchor(a,n,file,project,change)){fail('STALE_ANCHOR','Change does not bind to the current source',change.id);return}const source=dec.decode(file.bytes);if(!validSourceRange(a,n,change,source)){fail('STALE_RANGE','Source range does not match before',change.id);return}if(typeof change.afterSource!=='string'&&!allowRawLatex&&/[\\\\{}]/.test(source.slice(a.start,a.end))){fail('STRUCTURED_RANGE','Replacement crosses source syntax',change.id);return}if(change.mode==='display-override'&&typeof change.afterSource!=='string'){fail('UNSUPPORTED_MODE','Display override requires an explicit policy patch',change.id);return} if(typeof change.after!=='string'){fail('INVALID_CHANGE','Replacement must be text',change.id);return}const replacement=typeof change.afterSource==='string'?change.afterSource:allowRawLatex?change.after:escapeText(change.after); edits.push({id:change.id,path:a.path,start:a.start,end:a.end,replacement}); }
 for(const change of changes.filter(c=>c.enabled!==false))collectChange(change);
 checkOverlaps();if(diagnostics.length)return {project,applied:[],diagnostics};
 const changed=project.files.map(f=>{const group=edits.filter(e=>e.path===f.path);if(!group.length)return {path:f.path,bytes:new Uint8Array(f.bytes)};let s=dec.decode(f.bytes);for(const e of group.reverse()){s=s.slice(0,e.start)+e.replacement+s.slice(e.end);applied.push(e.id)}return {path:f.path,bytes:enc.encode(s)};});if(!edits.length)return {project,applied,diagnostics};const next=await createLatexProject({files:changed,mainFile:project.mainFile,engine:project.engine,origin:project.origin,sourcePdfHash:project.sourcePdfHash});next.revision=project.revision+1;return {project:next,applied,diagnostics}; }
