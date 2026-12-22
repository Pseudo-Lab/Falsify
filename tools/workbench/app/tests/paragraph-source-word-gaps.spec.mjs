import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createRequire} from 'node:module';
import {fileURLToPath, pathToFileURL} from 'node:url';
import {resolve, join} from 'node:path';
import {restoreSourceWordGaps} from '../src/paragraph-vendor/engine/foreign-gap.mjs';

const owned = new Set([1, 2]);
const chars = () => [
  {index:0,ch:'b',obj:1,box:[0,1,0,2]},
  {index:1,ch:' ',obj:2,box:[1.1,1.9,.2,.3]},
  {index:2,ch:'a',obj:2,box:[2,3,0,2]},
  {index:3,ch:'n',obj:2,box:[3,4,0,2]},
  {index:4,ch:'d',obj:2,box:[4,5,0,2]},
];
const model = [{text:'b'}, {text:' and'}];
const runs = () => [{text:'b',sourceIndex:0,font:'bold'}, {text:' and',sourceIndex:1,font:'regular'}];

test('preserves a source-proven space at a styled run boundary', () => {
  const input = runs();
  const out = restoreSourceWordGaps(model,input,chars(),owned);
  assert.deepEqual(out.map(r => r.text), ['b ','and']);
  assert.deepEqual(out.map(r => r.font), ['bold','regular']);
  assert.deepEqual(input.map(r => r.text), ['b',' and']);
});

test('restores a source-proven missing model gap only in unchanged text', () => {
  const src = [{text:'band!'}], output = [{text:'band?',sourceIndex:0}];
  const cs = [...chars(), {index:5,ch:'!',obj:2,box:[5,6,0,2]}];
  assert.equal(restoreSourceWordGaps(src,output,cs,owned)[0].text,'b and?');
  const suffixSource = [{text:'!band'}];
  const suffixChars = [{index:0,ch:'!',obj:1,box:[-1,0,0,2]}, ...chars().map(c=>({...c,index:c.index+1}))];
  assert.equal(restoreSourceWordGaps(suffixSource,[{text:'?band',sourceIndex:0}],suffixChars,owned)[0].text,'?b and');
  assert.equal(restoreSourceWordGaps(src,[{text:'bXand!',sourceIndex:0}],cs,owned)[0].text,'bXand!');
  assert.equal(restoreSourceWordGaps(src,[{text:'b and!',sourceIndex:0}],cs,owned)[0].text,'b and!');
});

test('foreign glyphs and unsupported whitespace cannot establish a word gap', () => {
  const cs = chars(); cs[1] = {...cs[1],ch:'1',obj:3};
  assert.deepEqual(restoreSourceWordGaps(model,runs(),cs,owned).map(r=>r.text), ['b',' and']);
  const unknown = chars(); unknown[1] = {...unknown[1],obj:3};
  assert.deepEqual(restoreSourceWordGaps(model,runs(),unknown,owned).map(r=>r.text), ['b',' and']);
});

test('edits over a boundary or a changed adjacent run are respected', () => {
  for (const input of [
    [{text:'b',sourceIndex:0},{text:'and',sourceIndex:1}],
    [{text:'B',sourceIndex:0},{text:' and',sourceIndex:1}],
    [{text:'b',sourceIndex:0},{text:' Xand',sourceIndex:1}],
  ]) assert.deepEqual(restoreSourceWordGaps(model,input,chars(),owned),input);
});

const require = createRequire(import.meta.url), {build} = require('esbuild');
const root = new URL('../src/', import.meta.url);
const runtime = process.env.PARAGRAPH_RUNTIME_DIR || fileURLToPath(new URL('paragraph-vendor/runtime/', root));
const {default: create} = await import(pathToFileURL(resolve(runtime, 'editcore.js')));
const bundle = await build({entryPoints:[fileURLToPath(new URL('paragraph-vendor/engine/core.js', root))], bundle:true, write:false, format:'esm', platform:'node', plugins:[{name:'adapter', setup(b) {
  b.onResolve({filter:/^\.\/engine-loader\.js$/}, () => ({path:fileURLToPath(new URL('paragraph-pdf-engine-loader.mjs', root))}));
  b.onResolve({filter:/freetext-script$/}, () => ({path:fileURLToPath(new URL('paragraph-vendor/utils/freetext-script.ts', root))}));
}}]});
const {PdfEngine} = await import('data:text/javascript;base64,' + Buffer.from(bundle.outputFiles[0].contents).toString('base64'));

// Synthetic TeX-style page: Times-Roman with code 2 = /fi, word gaps as TJ kerns.
function texPdf(stream) {
  const objects = ['<< /Type /Catalog /Pages 2 0 R >>', '<< /Type /Pages /Kids [4 0 R] /Count 1 >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Times-Roman /Encoding << /Type /Encoding /BaseEncoding /WinAnsiEncoding /Differences [2 /fi] >> >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 500 500] /Resources << /Font << /F1 3 0 R >> >> /Contents 5 0 R >>',
    `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`];
  let pdf = '%PDF-1.4\n'; const offsets = [];
  for (const [i, obj] of objects.entries()) { offsets.push(pdf.length); pdf += `${i+1} 0 obj\n${obj}\nendobj\n`; }
  const x = pdf.length;
  pdf += `xref\n0 ${objects.length+1}\n0000000000 65535 f \n` + offsets.map(n => String(n).padStart(10, '0') + ' 00000 n \n').join('') + `trailer\n<< /Size ${objects.length+1} /Root 1 0 R >>\nstartxref\n${x}\n%%EOF\n`;
  return Buffer.from(pdf, 'latin1');
}
async function open(bytes) {
  const M = await create({wasmBinary:readFileSync(join(runtime, 'editcore.wasm')), print(){}, printErr(){}});
  const cfg = M._malloc(48); M.HEAPU8.fill(0, cfg, cfg+48); M.HEAPU32[cfg>>2] = 2; M._FPDF_InitLibraryWithConfig(cfg); M._free(cfg);
  const e = new PdfEngine(M); e.open(bytes); e.loadPage(0); return e;
}
function glyphs(e) {
  const M = e.M, tp = M._FPDFText_LoadPage(e.page), p = M._malloc(16), out = [];
  try { for (let i = 0, n = M._FPDFText_CountChars(tp); i < n; i++) {
    const u = M._FPDFText_GetUnicode(tp, i);
    if (u && M._FPDFText_GetCharOrigin(tp, i, p, p+8)) out.push({c:String.fromCodePoint(u), x:M.HEAPF64[p>>3], y:M.HEAPF64[(p+8)>>3]});
  } } finally { M._free(p); M._FPDFText_ClosePage(tp); }
  return out;
}
const edit = (e, from, to) => {
  const para = e.buildModel().find(p => p.runs.some(r => r.text.includes(from)));
  assert.ok(para && e.commitParagraph(para.id, para.runs.map((r, i) => ({...r, sourceIndex:i, text:r.text.replace(from, to)})), para.format));
  e.generateContent(); e.reopen(e.save(), 0);
};

test('an unedited source ligature keeps its one-glyph advance through measure and re-emit', async () => {
  const e = await open(texPdf(String.raw`BT /F1 10 Tf 1 0 0 1 60 200 Tm [(classi\002cation) -333 (of) -333 (the) -333 (old) -333 (text)] TJ ET`));
  try {
    const at = gs => { const s = gs.map(g => g.c).join(''), k = s.indexOf('fi'); return [gs[k].x, gs[k+1].x, gs[k+2].x]; };
    const source = at(glyphs(e));
    assert.ok(Math.abs(source[0] - source[1]) < 0.01 && Math.abs(source[2] - source[0] - 5.56) < 0.01);
    edit(e, 'old', 'new');
    const out = glyphs(e);
    assert.ok(out.map(g => g.c).join('').includes('classification of the new text'));
    at(out).forEach((x, i) => assert.ok(Math.abs(x - source[i]) < 0.02, `fi cluster unit ${i}: ${x} vs ${source[i]}`));
  } finally { e.close(); }
});

test('justified reflow gives kept and edited gaps one base and reaches the right edge', async () => {
  const W = {a:444,b:500,c:444,d:500,e:444,f:333,g:500,h:500,i:278,j:278,k:500,l:278,m:778,n:500,o:500,p:500,q:500,r:333,s:389,t:278,u:500,v:500,w:722,x:500,y:500,z:444};
  const width = w => [...w].reduce((s, c) => s + W[c], 0) / 100;
  const words = 'the quick brown fox jumps over the lazy dog while seven merry bakers knead dough for a small village market near the river bank every morning before the quiet hills wake'.split(' ');
  const lines = [[]];
  for (const w of words) { const l = lines.at(-1); if (l.length && l.reduce((s, v) => s + width(v) + 2.5, width(w)) > 200) lines.push([w]); else l.push(w); }
  const stream = lines.map((l, i) => {
    const gap = i < lines.length - 1 ? (200 - l.reduce((s, w) => s + width(w), 0)) / (l.length - 1) : 2.5;
    return `1 0 0 1 60 ${400 - 12 * i} Tm [${l.map(w => `(${w})`).join(` -${(gap * 100).toFixed(1)} `)}] TJ`;
  });
  const e = await open(texPdf(`BT /F1 10 Tf ${stream.join(' ')} ET`));
  try {
    edit(e, 'quick', 'remarkably quick');
    const byY = new Map();
    for (const g of glyphs(e)) if (g.c !== ' ' && g.c.trim()) (byY.get(g.y.toFixed(1)) ?? byY.set(g.y.toFixed(1), []).get(g.y.toFixed(1))).push(g);
    const rows = [...byY.values()].map(gs => gs.sort((a, b) => a.x - b.x));
    assert.ok(rows.length >= lines.length);
    for (const gs of rows.slice(0, -1)) {
      const gaps = [];
      for (let i = 1; i < gs.length; i++) { const d = gs[i].x - gs[i-1].x - W[gs[i-1].c] / 100; if (d > 1) gaps.push(d); }
      const right = gs.at(-1).x + W[gs.at(-1).c] / 100;
      assert.ok(Math.max(...gaps) / Math.min(...gaps) <= 1.25, `gaps ${gaps.map(g => g.toFixed(2))}`);
      assert.ok(Math.abs(right - 260) <= 0.1, `right edge ${right}`);
    }
  } finally { e.close(); }
});
