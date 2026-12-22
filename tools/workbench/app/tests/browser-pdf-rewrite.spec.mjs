import assert from 'node:assert/strict';
import {existsSync, readFileSync} from 'node:fs';
import {createRequire} from 'node:module';
import {test} from 'node:test';
import {fileURLToPath} from 'node:url';
import vm from 'node:vm';
import * as mupdf from '../dist/browser-pdf-vendor/mupdf.js';
import {rewrite, warm} from '../dist/browser-pdf.mjs';
import {prepare} from '../src/browser-pdf.mjs';
import {parseToUnicode2Byte} from '../src/browser-pdf-source-font.mjs';

const require = createRequire(import.meta.url);
const pdfOracle = require('./helpers/pdf-oracle.cjs');

// The mission paper is a private local copy (not in the repo or CI). Tests that read it skip without it.
const MISSION_PDF_PATH = [
  process.env.FALSIFY_BOOTH_MISSION_PDF,
  fileURLToPath(new URL('../../data/missions/2309.15217.pdf', import.meta.url)),
].find(p => p && existsSync(p));
const NO_MISSION = MISSION_PDF_PATH ? false : 'FALSIFY_BOOTH_MISSION_PDF is not set';
const missionBytes = MISSION_PDF_PATH ? new Uint8Array(readFileSync(MISSION_PDF_PATH)) : new Uint8Array();

/**
 * Extract structured-text characters & line boxes from a page via MuPDF,
 * returning both raw chars and a helper converting display boxes to page fractions.
 */
function inspectPage(pdfBytes, pageIndex) {
  const doc = mupdf.Document.openDocument(pdfBytes, 'application/pdf').asPDF();
  try {
    const page = doc.loadPage(pageIndex);
    try {
      const bounds = page.getBounds();
      const bx0 = bounds[0], by0 = bounds[1];
      const bw = bounds[2] - bx0, bh = bounds[3] - by0;
      const st = page.toStructuredText('preserve-whitespace');
      const lines = new Map();
      const chars = [];
      let lineId = -1;
      try {
        st.walk({
          beginLine() { lineId += 1; },
          onChar(c, _origin, font, size, quad) {
            try {
              const x0 = Math.min(quad[0], quad[2], quad[4], quad[6]);
              const y0 = Math.min(quad[1], quad[3], quad[5], quad[7]);
              const x1 = Math.max(quad[0], quad[2], quad[4], quad[6]);
              const y1 = Math.max(quad[1], quad[3], quad[5], quad[7]);
              const entry = {c, lineId, size, font: font.getName(), box: [x0, y0, x1, y1]};
              chars.push(entry);
              let arr = lines.get(lineId);
              if (!arr) { arr = []; lines.set(lineId, arr); }
              arr.push(entry);
            } finally {
              font.destroy();
            }
          },
        });
        const text = st.asText();
        const toFrac = ([x0, y0, x1, y1]) => ({
          x: (x0 - bx0) / bw,
          y: (y0 - by0) / bh,
          w: (x1 - x0) / bw,
          h: (y1 - y0) / bh,
        });
        const lineList = [...lines.entries()].map(([id, arr]) => {
          const drawn = arr.filter(ch => ch.c.trim());
          const src = drawn.length ? drawn : arr;
          const box = [
            Math.min(...src.map(ch => ch.box[0])),
            Math.min(...src.map(ch => ch.box[1])),
            Math.max(...src.map(ch => ch.box[2])),
            Math.max(...src.map(ch => ch.box[3])),
          ];
          return {id, text: arr.map(ch => ch.c).join(''), chars: arr, box, frac: toFrac(box)};
        });
        return {bounds, text, chars, lines: lineList, toFrac};
      } finally {
        st.destroy();
      }
    } finally {
      page.destroy();
    }
  } finally {
    doc.destroy();
  }
}

/**
 * Find every occurrence of `needle` inside MuPDF structured-text lines and return its page-fraction rect.
 */
function findStructuredRects(pdfBytes, pageIndex, needle) {
  const info = inspectPage(pdfBytes, pageIndex);
  const results = [];
  for (const line of info.lines) {
    let from = 0;
    while (from <= line.text.length) {
      const at = line.text.indexOf(needle, from);
      if (at < 0) break;
      from = at + needle.length;
      const slice = line.chars.slice(at, at + needle.length).filter(ch => ch.c.trim());
      if (!slice.length) continue;
      const box = [
        Math.min(...slice.map(ch => ch.box[0])),
        Math.min(...slice.map(ch => ch.box[1])),
        Math.max(...slice.map(ch => ch.box[2])),
        Math.max(...slice.map(ch => ch.box[3])),
      ];
      results.push({rect: info.toFrac(box), box, lineText: line.text});
    }
  }
  return results;
}

/**
 * R2 oracle: open output PDF with MuPDF, verify valid %PDF-, no NUL bytes, page count,
 * extract text and search, and read raw /Contents stream bytes per page.
 */
function readOracle(pdfBytes) {
  assert.ok(pdfBytes instanceof Uint8Array, 'output must be Uint8Array');
  assert.equal(String.fromCharCode(...pdfBytes.slice(0, 5)), '%PDF-');
  const doc = mupdf.Document.openDocument(pdfBytes, 'application/pdf').asPDF();
  try {
    const pageCount = doc.countPages();
    const pages = [];
    for (let i = 0; i < pageCount; i++) {
      const page = doc.loadPage(i);
      try {
        const st = page.toStructuredText('preserve-whitespace');
        let text;
        try {
          text = st.asText();
        } finally {
          st.destroy();
        }
        assert.equal(text.includes('\0'), false, `page ${i + 1} extracted text must not contain NUL bytes`);
        const contentsObj = page.getObject().get('Contents');
        const streams = [];
        const decodedStreams = [];
        const pushStream = (obj) => {
          const resolved = obj.resolve();
          if (resolved.isStream()) {
            const raw = resolved.readRawStream();
            try { streams.push(raw.asUint8Array().slice()); } finally { raw.destroy(); }
            const dec = resolved.readStream();
            try { decodedStreams.push(Buffer.from(dec.asUint8Array()).toString('latin1')); } finally { dec.destroy(); }
          }
        };
        if (contentsObj.isArray()) {
          for (let j = 0; j < contentsObj.length; j++) pushStream(contentsObj.get(j));
        } else if (!contentsObj.isNull()) {
          pushStream(contentsObj);
        }
        pages.push({
          text,
          streams,
          decodedText: decodedStreams.join('\n'),
          search(needle) {
            const d2 = mupdf.Document.openDocument(pdfBytes, 'application/pdf').asPDF();
            try {
              const p2 = d2.loadPage(i);
              try { return p2.search(needle).length; } finally { p2.destroy(); }
            } finally {
              d2.destroy();
            }
          },
        });
      } finally {
        page.destroy();
      }
    }
    return {pageCount, pages};
  } finally {
    doc.destroy();
  }
}

function streamsEqual(a, b) {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i].length !== b[i].length) return false;
    for (let j = 0; j < a[i].length; j++) {
      if (a[i][j] !== b[i][j]) return false;
    }
  }
  return true;
}

const sourceOracle = MISSION_PDF_PATH ? readOracle(missionBytes) : null;

test('page 5: 0.95 -> 0.50 and only the second 0.52 -> 0.11 by rect geometry, untouched pages byte-identical', {skip: NO_MISSION}, async () => {
  const hits095 = findStructuredRects(missionBytes, 4, '0.95');
  const hits052 = findStructuredRects(missionBytes, 4, '0.52');
  assert.equal(hits095.length, 1);
  assert.equal(hits052.length, 2);

  const out = await rewrite(missionBytes, [
    {id: 'e1', pageIndex: 4, rects: [hits095[0].rect], originalText: '0.95', newText: '0.50', source: 'tap'},
    {id: 'e2', pageIndex: 4, rects: [hits052[1].rect], originalText: '0.52', newText: '0.11', source: 'tap'},
  ]);

  const oracle = readOracle(out);
  assert.equal(oracle.pageCount, sourceOracle.pageCount);
  const p5 = oracle.pages[4];
  assert.equal(p5.search('0.95'), 0, 'original 0.95 must be removed');
  assert.equal(p5.text.includes('0.95'), false, 'original 0.95 must not extract');
  assert.equal(p5.decodedText.includes('0.95'), false, 'original 0.95 must be gone from page content stream');
  assert.ok(p5.search('0.50') >= 1 && p5.text.includes('0.50'), 'replacement 0.50 must be extractable and searchable');
  assert.ok(p5.search('0.11') >= 1 && p5.text.includes('0.11'), 'replacement 0.11 must be extractable and searchable');
  assert.equal(p5.search('0.52'), 1, 'only the second 0.52 must be replaced; first 0.52 stays');

  for (let i = 0; i < oracle.pageCount; i++) {
    if (i === 4) continue;
    assert.equal(streamsEqual(sourceOracle.pages[i].streams, oracle.pages[i].streams), true, `untouched page ${i + 1} content stream must stay byte-identical`);
  }
});

test('page 5: deleting the whole Table 1 caption removes all caption text and preserves surrounding table/body', {skip: NO_MISSION}, async () => {
  const p5Info = inspectPage(missionBytes, 4);
  const captionLines = p5Info.lines.filter(l =>
    l.text.includes('Table 1: Agreement') ||
    l.text.includes('comparisons of faithfulness') ||
    l.text.includes('using the WikEval dataset')
  );
  assert.equal(captionLines.length, 3, 'expected 3 caption lines on page 5');

  const out = await rewrite(missionBytes, [
    {
      id: 'del-caption',
      pageIndex: 4,
      rects: captionLines.map(l => l.frac),
      originalText: captionLines.map(l => l.text).join(' '),
      newText: '',
      source: 'paragraph',
    },
  ]);

  const oracle = readOracle(out);
  const p5 = oracle.pages[4];
  assert.equal(p5.search('Agreement with human annotators'), 0);
  assert.equal(p5.search('Table 1:'), 0);
  assert.equal(p5.text.includes('Agreement with human annotators'), false);
  assert.equal(p5.text.includes('comparisons of faithfulness'), false);
  assert.equal(p5.decodedText.includes('Agreement'), false, 'redacted caption must be gone from content stream');
  assert.equal(p5.decodedText.includes('WikEval'), false, 'redacted WikEval must be gone from content stream');
  // Table values and body prose stay intact
  assert.ok(p5.search('0.95') >= 1);
  assert.ok(p5.search('0.78') >= 1);
  assert.ok(p5.search('5 Experiments') >= 1);

  for (let i = 0; i < oracle.pageCount; i++) {
    if (i === 4) continue;
    assert.equal(streamsEqual(sourceOracle.pages[i].streams, oracle.pages[i].streams), true, `untouched page ${i + 1} content stream must stay byte-identical`);
  }
});

test('page 1: dagger † -> 1 by rect keeps neighboring letters and other daggers intact', {skip: NO_MISSION}, async () => {
  const daggers = findStructuredRects(missionBytes, 0, '†');
  assert.equal(daggers.length, 3);

  const out = await rewrite(missionBytes, [
    {id: 'dagger', pageIndex: 0, rects: [daggers[0].rect], originalText: '†', newText: '1', source: 'tap'},
  ]);

  const oracle = readOracle(out);
  const p1 = oracle.pages[0];
  assert.equal(p1.search('†'), 2, 'only the targeted dagger must be replaced');
  assert.ok(p1.text.includes('Shahul Es'), 'neighboring author name stays intact');
  assert.ok(p1.search('1') >= 1 && p1.text.includes('1'), 'replacement 1 must be extractable');

  for (let i = 1; i < oracle.pageCount; i++) {
    assert.equal(streamsEqual(sourceOracle.pages[i].streams, oracle.pages[i].streams), true, `untouched page ${i + 1} content stream must stay byte-identical`);
  }
});

test('page 4: 95% -> 950 by rect', {skip: NO_MISSION}, async () => {
  const hits = findStructuredRects(missionBytes, 3, '95%');
  assert.equal(hits.length, 1);

  const out = await rewrite(missionBytes, [
    {id: 'pct', pageIndex: 3, rects: [hits[0].rect], originalText: '95%', newText: '950', source: 'tap'},
  ]);

  const oracle = readOracle(out);
  const p4 = oracle.pages[3];
  assert.equal(p4.search('95%'), 0);
  assert.equal(p4.text.includes('95%'), false);
  assert.ok(p4.search('950') >= 1 && p4.text.includes('950'));

  for (let i = 0; i < oracle.pageCount; i++) {
    if (i === 3) continue;
    assert.equal(streamsEqual(sourceOracle.pages[i].streams, oracle.pages[i].streams), true);
  }
});

test('long replacement text (single-rect overflow + multi-rect wrap) never refuses and extracts cleanly', {skip: NO_MISSION}, async () => {
  const hits095 = findStructuredRects(missionBytes, 4, '0.95');
  const p5Info = inspectPage(missionBytes, 4);
  const captionLines = p5Info.lines.filter(l =>
    l.text.includes('Table 1: Agreement') ||
    l.text.includes('comparisons of faithfulness') ||
    l.text.includes('using the WikEval dataset')
  );
  const longSingle = '0.9512345 (extended synthetic confidence interval note)';
  const longMulti = 'Table 1: Greatly expanded multi-line replacement caption verifying that automatic word wrapping flows across all selected line rects and continues cleanly even when the new text is much longer than the original three-line caption on page five.';

  const out = await rewrite(missionBytes, [
    {id: 'long-single', pageIndex: 4, rects: [hits095[0].rect], originalText: '0.95', newText: longSingle, source: 'tap'},
    {id: 'long-multi', pageIndex: 4, rects: captionLines.map(l => l.frac), originalText: 'Table 1', newText: longMulti, source: 'paragraph'},
  ]);

  const oracle = readOracle(out);
  const p5 = oracle.pages[4];
  const flat = p5.text.replace(/\s+/g, ' ');
  assert.equal(p5.search('0.9512345') >= 1, true);
  assert.ok(flat.includes('extended synthetic confidence interval note'));
  assert.ok(flat.includes('Greatly expanded multi-line replacement caption'));
  assert.ok(flat.includes('longer than the original three-line caption on page five.'));
});

test('Hangul replacement extracts exact Unicode via MuPDF', {skip: NO_MISSION}, async () => {
  const hits095 = findStructuredRects(missionBytes, 4, '0.95');
  const hangul = '수정된 정확도 0.50';

  const out = await rewrite(missionBytes, [
    {id: 'ko', pageIndex: 4, rects: [hits095[0].rect], originalText: '0.95', newText: hangul, source: 'tap'},
  ]);

  const oracle = readOracle(out);
  const p5 = oracle.pages[4];
  assert.equal(p5.search('0.95'), 0);
  assert.ok(p5.text.includes('수정된'), 'Hangul word 1 must extract');
  assert.ok(p5.text.includes('정확도'), 'Hangul word 2 must extract');
  assert.ok(p5.search('수정된') >= 1);
  assert.ok(p5.search('0.50') >= 1);
});

test('math symbols ± × ≤ extract exact Unicode via MuPDF', {skip: NO_MISSION}, async () => {
  const hits095 = findStructuredRects(missionBytes, 4, '0.95');
  const expr = '0.50 ± 0.02 × 10 ≤ 6';

  const out = await rewrite(missionBytes, [
    {id: 'sym', pageIndex: 4, rects: [hits095[0].rect], originalText: '0.95', newText: expr, source: 'tap'},
  ]);

  const oracle = readOracle(out);
  const p5 = oracle.pages[4];
  assert.equal(p5.search('0.95'), 0);
  assert.ok(p5.text.includes('±') && p5.search('±') >= 1, '± must extract and be searchable');
  assert.ok(p5.text.includes('×') && p5.search('×') >= 1, '× must extract and be searchable');
  assert.ok(p5.text.includes('≤') && p5.search('≤') >= 1, '≤ must extract and be searchable');
  assert.ok(p5.text.includes('0.50') && p5.text.includes('0.02'));
});

test('never refuses empty-glyph rects or overlapping edits; rejects invalid PDF only with engine_unavailable', {skip: NO_MISSION}, async () => {
  // Empty margin rect (no underlying glyphs) still inserts text
  const outEmpty = await rewrite(missionBytes, [
    {id: 'blank', pageIndex: 0, rects: [{x: 0.02, y: 0.02, w: 0.2, h: 0.02}], originalText: '', newText: 'MARGIN_NOTE', source: 'tap'},
  ]);
  const oracleEmpty = readOracle(outEmpty);
  assert.ok(oracleEmpty.pages[0].text.includes('MARGIN_NOTE'));

  // Overlapping edits on the same rect never throw
  const hits095 = findStructuredRects(missionBytes, 4, '0.95');
  const outOverlap = await rewrite(missionBytes, [
    {id: 'ov1', pageIndex: 4, rects: [hits095[0].rect], originalText: '0.95', newText: '0.40', source: 'tap'},
    {id: 'ov2', pageIndex: 4, rects: [hits095[0].rect], originalText: '0.95', newText: '0.60', source: 'tap'},
  ]);
  const oracleOverlap = readOracle(outOverlap);
  assert.equal(oracleOverlap.pages[4].search('0.95'), 0);
  assert.ok(oracleOverlap.pages[4].text.includes('0.60'));

  // Invalid bytes -> rejects ONLY with code 'engine_unavailable'
  await assert.rejects(rewrite(new Uint8Array([1, 2, 3]), []), err => {
    assert.equal(err.code, 'engine_unavailable');
    return true;
  });

  // warm() resolves cleanly
  assert.equal(await warm(), true);
});

test('classic loader warm() pre-spawns worker and rewrite() resolves Uint8Array or rejects engine_unavailable', async () => {
  const loaderSource = readFileSync(new URL('../dist/browser-pdf.js', import.meta.url), 'utf8');
  const workers = [];
  let failStartup = false;
  class StubWorker {
    constructor(url, options) {
      this.url = String(url);
      this.options = options;
      this.terminated = false;
      this.messages = [];
      workers.push(this);
      queueMicrotask(() => {
        if (this.terminated) return;
        if (failStartup) { this.onerror?.(); return; }
        this.onmessage?.({data: {ready: true}});
      });
    }
    postMessage(data, transfer) {
      this.messages.push({data, transfer});
      const reply = Uint8Array.from([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31]).buffer;
      queueMicrotask(() => {
        if (!this.terminated) this.onmessage?.({data: {id: data.id, ok: true, op: 'rewrite', bytes: reply}});
      });
    }
    terminate() { this.terminated = true; }
  }

  const prev = {document: globalThis.document, Worker: globalThis.Worker};
  globalThis.document = {currentScript: {src: 'http://127.0.0.1:19900/dist/browser-pdf.js'}};
  globalThis.Worker = StubWorker;
  try {
    vm.runInThisContext(loaderSource, {filename: 'dist/browser-pdf.js'});
    const api = globalThis.FalsifyBrowserPdf;
    assert.equal(workers.length, 0, 'evaluating loader does not spawn worker');
    assert.equal(await api.warm(), true);
    assert.equal(workers.length, 1, 'warm() pre-spawns the persistent worker');

    const src = Uint8Array.from([0x25, 0x50, 0x44, 0x46, 0x2d]);
    const out = await api.rewrite(src, [{pageIndex: 0, rects: [{x: 0.1, y: 0.1, w: 0.1, h: 0.02}], originalText: 'a', newText: 'b'}]);
    assert.equal(workers.length, 1, 'rewrite() reuses the warmed worker');
    assert.ok(out instanceof Uint8Array);
    assert.equal(out.byteLength, 6);
    assert.equal(src.byteLength, 5, 'caller sourceBytes buffer is not neutered');
    assert.equal(workers[0].messages[0].data.op, 'rewrite');

    // Simulate worker offline failure -> warm() resolves false, rewrite() rejects with code 'engine_unavailable'
    workers[0].onerror();
    failStartup = true;
    assert.equal(await api.warm(), false);
    await assert.rejects(api.rewrite(src, []), err => {
      assert.equal(err.code, 'engine_unavailable');
      return true;
    });
  } finally {
    globalThis.document = prev.document;
    globalThis.Worker = prev.Worker;
  }
});

test('page 5 (a): 2-line Ties paragraph randomly -> deterministically extracts contiguously and keeps other text byte-equal', {skip: NO_MISSION}, async () => {
  const p5Info = inspectPage(missionBytes, 4);
  const tiesLines = p5Info.lines.filter(l =>
    l.text.includes('Ties, where the same score') ||
    l.text.includes('broken randomly.')
  );
  assert.equal(tiesLines.length, 2, 'expected 2 lines for the Ties paragraph on page 5');
  const origPara = tiesLines.map(l => l.text).join('\n');
  const newPara = origPara.replace('randomly', 'deterministically');
  assert.notEqual(newPara, origPara);

  const out = await rewrite(missionBytes, [{
    id: 'ties-para',
    pageIndex: 4,
    rects: tiesLines.map(l => l.frac),
    originalText: origPara,
    newText: newPara,
    source: 'paragraph',
  }]);

  const origText = await pdfOracle.extractText(missionBytes, 4);
  const outText = await pdfOracle.extractText(out, 4);
  const expectedContiguous = newPara.replace(/\s+/g, ' ').trim();
  const flatOut = outText.replace(/\s+/g, ' ');

  for (const word of expectedContiguous.split(' ')) {
    assert.equal(outText.includes(word), true, `missing word ${JSON.stringify(word)} from Ties paragraph`);
  }
  assert.equal(flatOut.includes(expectedContiguous), true, 'inserted paragraph must extract as one contiguous readable string');
  assert.ok((await pdfOracle.search(out, 4, 'deterministically')).length >= 1, 'search(pdf, 4, "deterministically") must hit');
  assert.ok((await pdfOracle.search(out, 4, 'broken deterministically.')).length >= 1, 'phrase search must hit');
  assert.equal((await pdfOracle.search(out, 4, 'randomly')).length, 0, 'original "randomly" must be removed');

  // Other text on page 5 outside the replaced paragraph must stay byte-equal in extraction
  const stripOrig = origText.replace(/Ties,[\s\S]*?broken randomly\.\s*/g, '');
  const stripOut = outText.replace(/Ties,[\s\S]*?broken deterministically\.\s*/g, '');
  assert.equal(stripOut, stripOrig, 'other text on page 5 must stay byte-equal outside the replaced paragraph');

  const oracle = readOracle(out);
  for (let i = 0; i < oracle.pageCount; i++) {
    if (i === 4) continue;
    assert.equal(streamsEqual(sourceOracle.pages[i].streams, oracle.pages[i].streams), true, `untouched page ${i + 1} content stream must stay byte-identical`);
  }
});

test('page 5 (b): 10 line rects with newText twice as long extracts every word contiguously (mid-column and bottom-of-page)', {skip: NO_MISSION}, async () => {
  const p5Info = inspectPage(missionBytes, 4);
  const midStart = p5Info.lines.findIndex(l => l.text.includes('Table 1 analyses the agreement'));
  assert.ok(midStart >= 0, 'expected Experiments body paragraph on page 5');
  const midTen = p5Info.lines.slice(midStart, midStart + 10);
  const botTen = p5Info.lines.slice(p5Info.lines.length - 10);
  assert.equal(midTen.length, 10);
  assert.equal(botTen.length, 10);

  for (const [label, slice] of [['mid-10', midTen], ['bottom-10', botTen]]) {
    const orig = slice.map(l => l.text).join('\n');
    const doubled = `${orig}\n${orig.replace(/WikiEval/g, 'DoubledEval').replace(/Ragas/g, 'DoubledRagas')} FINAL_TAIL_MARKER`;
    assert.ok(doubled.length > orig.length * 2, `${label}: newText must be at least 2x original length`);

    const out = await rewrite(missionBytes, [{
      id: label,
      pageIndex: 4,
      rects: slice.map(l => l.frac),
      originalText: orig,
      newText: doubled,
      source: 'paragraph',
    }]);

    const outText = await pdfOracle.extractText(out, 4);
    const flatOut = outText.replace(/\s+/g, ' ');
    const expectedFlat = doubled.replace(/\s+/g, ' ').trim();
    const words = expectedFlat.split(' ');
    for (const word of words) {
      assert.equal(flatOut.includes(word), true, `${label}: missing word ${JSON.stringify(word)}`);
    }
    assert.equal(flatOut.includes(expectedFlat), true, `${label}: full 2x replacement must extract contiguously`);
    assert.ok((await pdfOracle.search(out, 4, 'FINAL_TAIL_MARKER')).length >= 1, `${label}: overflow tail marker must be searchable`);
  }
});

test('page 5 (c): one-word rect with 60-character newText extracts every character (mid-line and right-edge)', {skip: NO_MISSION}, async () => {
  const hits095 = findStructuredRects(missionBytes, 4, '0.95');
  const hitsEspecially = findStructuredRects(missionBytes, 4, 'especially');
  assert.equal(hits095.length, 1);
  assert.ok(hitsEspecially.length >= 1);

  const spaced60 = 'sixty character replacement text replacing one single word!!';
  const unbroken60 = 'supercalifragilistic_replacement_word_spanning_sixty_chars00';
  assert.equal(spaced60.length, 60);
  assert.equal(unbroken60.length, 60);

  for (const [label, targetRect, origWord, nextText] of [
    ['mid-spaced-60', hits095[0].rect, '0.95', spaced60],
    ['right-spaced-60', hitsEspecially[hitsEspecially.length - 1].rect, 'especially', spaced60],
    ['right-unbroken-60', hitsEspecially[hitsEspecially.length - 1].rect, 'especially', unbroken60],
  ]) {
    const out = await rewrite(missionBytes, [{
      id: label,
      pageIndex: 4,
      rects: [targetRect],
      originalText: origWord,
      newText: nextText,
      source: 'tap',
    }]);
    const outText = await pdfOracle.extractText(out, 4);
    const flatOut = outText.replace(/\s+/g, ' ');
    assert.equal(flatOut.includes(nextText), true, `${label}: all 60 characters must extract contiguously`);
    const firstToken = nextText.split(' ')[0];
    const lastToken = nextText.split(' ').at(-1);
    assert.ok((await pdfOracle.search(out, 4, firstToken)).length >= 1, `${label}: search for start token must hit`);
    assert.ok((await pdfOracle.search(out, 4, lastToken)).length >= 1, `${label}: search for end token must hit`);
  }
});

test('page 5 (regression): 25+ unsorted multi-column rects with long newText never drop words and keep contiguous extraction', {skip: NO_MISSION}, async () => {
  const p5Info = inspectPage(missionBytes, 4);
  const start = p5Info.lines.findIndex(l => l.text.includes('To put the results in context'));
  assert.ok(start >= 0);
  // Take 25 lines spanning left column through Ties and right column Conclusions
  const picked = [
    ...p5Info.lines.slice(start, start + 23),
    ...p5Info.lines.slice(p5Info.lines.length - 5),
  ];
  assert.ok(picked.length >= 25);
  // Reverse rect order to confirm reading-order sorting (y, then x)
  const reversedRects = [...picked].reverse().map(l => l.frac);
  const orig = picked.map(l => l.text).join('\n');
  const next = orig.replace('broken randomly', 'broken deterministically') + '\nREGRESSION_END_OK';

  const out = await rewrite(missionBytes, [{
    id: 'many-rects',
    pageIndex: 4,
    rects: reversedRects,
    originalText: orig,
    newText: next,
    source: 'paragraph',
  }]);

  const outText = await pdfOracle.extractText(out, 4);
  const flatOut = outText.replace(/\s+/g, ' ');
  const expectedFlat = next.replace(/\s+/g, ' ').trim();
  for (const word of expectedFlat.split(' ')) {
    assert.equal(flatOut.includes(word), true, `many-rects: missing word ${JSON.stringify(word)}`);
  }
  assert.equal(flatOut.includes(expectedFlat), true, 'many-rects: inserted text must extract contiguously');
  assert.ok((await pdfOracle.search(out, 4, 'deterministically')).length >= 1, 'many-rects: search("deterministically") must hit');
  assert.ok((await pdfOracle.search(out, 4, 'REGRESSION_END_OK')).length >= 1, 'many-rects: final overflow token must hit');
  assert.equal((await pdfOracle.search(out, 4, 'broken randomly')).length, 0, 'many-rects: original text must be removed');
});

test('page 5 (d): rect for "randomly." shifted right by +0.022 aligns to full word and produces "broken deterministically."', {skip: NO_MISSION}, async () => {
  const hits = findStructuredRects(missionBytes, 4, 'randomly.');
  assert.equal(hits.length, 1);
  const shifted = {...hits[0].rect, x: hits[0].rect.x + 0.022};

  const out = await rewrite(missionBytes, [{
    id: 'shift-right',
    pageIndex: 4,
    rects: [shifted],
    originalText: 'randomly.',
    newText: 'deterministically.',
    source: 'paragraph',
  }]);

  const outText = await pdfOracle.extractText(out, 4);
  assert.equal(outText.includes('broken deterministically.'), true, `expected "broken deterministically." in page 5 text, got snippet: ${JSON.stringify(outText.slice(Math.max(0, outText.indexOf('broken') - 20), outText.indexOf('broken') + 60))}`);
  assert.equal(outText.includes('broken ran'), false, 'must not leave "ran" fragment before deterministically.');
  assert.equal(outText.includes('randomly'), false, '"randomly" must not occur');
  assert.equal((await pdfOracle.search(out, 4, 'randomly')).length, 0);
  assert.ok((await pdfOracle.search(out, 4, 'broken deterministically.')).length >= 1);
});

test('page 5 (e): rect for "randomly." shifted left by -0.02 aligns to full word and preserves "broken"', {skip: NO_MISSION}, async () => {
  const hits = findStructuredRects(missionBytes, 4, 'randomly.');
  assert.equal(hits.length, 1);
  const shifted = {...hits[0].rect, x: hits[0].rect.x - 0.02};

  const out = await rewrite(missionBytes, [{
    id: 'shift-left',
    pageIndex: 4,
    rects: [shifted],
    originalText: 'randomly.',
    newText: 'deterministically.',
    source: 'paragraph',
  }]);

  const outText = await pdfOracle.extractText(out, 4);
  assert.equal(outText.includes('broken deterministically.'), true, `expected "broken deterministically." in page 5 text, got snippet: ${JSON.stringify(outText.slice(Math.max(0, outText.indexOf('broken') - 20), outText.indexOf('broken') + 60))}`);
  assert.equal(outText.includes('broken ran'), false, 'must not leave "ran" fragment before deterministically.');
  assert.equal(outText.includes('randomly'), false, '"randomly" must not occur');
  assert.equal((await pdfOracle.search(out, 4, 'randomly')).length, 0);
  assert.ok((await pdfOracle.search(out, 4, 'broken deterministically.')).length >= 1);
});

test('page 5 (f): originalText not occurring on candidate lines falls back to rect selection and still extracts newText', {skip: NO_MISSION}, async () => {
  const hits = findStructuredRects(missionBytes, 4, '0.95');
  assert.equal(hits.length, 1);

  const out = await rewrite(missionBytes, [{
    id: 'miss-orig',
    pageIndex: 4,
    rects: [hits[0].rect],
    originalText: 'NONEXISTENT_PDFJS_STRING',
    newText: '0.42',
    source: 'tap',
  }]);

  const outText = await pdfOracle.extractText(out, 4);
  assert.equal(outText.includes('0.95'), false, 'rect selection must still redact 0.95');
  assert.equal(outText.includes('0.42'), true, 'newText must still extract');
  assert.ok((await pdfOracle.search(out, 4, '0.42')).length >= 1);
});

test('page 1 (rv90 P1-5): dagger † -> 1 in "Shahul Es†, Jithin" preserves comma and extracts "Es1,"', {skip: NO_MISSION}, async () => {
  const daggers = findStructuredRects(missionBytes, 0, '†');
  assert.equal(daggers.length, 3);
  // Widen rect slightly to simulate pdf.js span box bordering the adjacent comma
  const widened = {...daggers[0].rect, w: daggers[0].rect.w + 0.004};

  const out = await rewrite(missionBytes, [{
    id: 'dagger-comma',
    pageIndex: 0,
    rects: [widened],
    originalText: '†',
    newText: '1',
    source: 'tap',
  }]);

  const outText = await pdfOracle.extractText(out, 0);
  const flat = outText.replace(/\s+/g, ' ');
  assert.equal(flat.includes('Es1,'), true, `expected "Es1," in page 1 text, got: ${JSON.stringify(flat.slice(0, 200))}`);
  assert.equal(flat.includes('Shahul Es1, Jithin'), true, `expected "Shahul Es1, Jithin" in page 1 text, got: ${JSON.stringify(flat.slice(0, 200))}`);
  assert.equal((await pdfOracle.search(out, 0, '†')).length, 2, 'only the first dagger must be replaced');
});

function makeRotatedPdf(rotateDeg, lines = ['Hello World 0.95 End']) {
  const doc = new mupdf.PDFDocument();
  try {
    const font = doc.addSimpleFont(new mupdf.Font('Helvetica'), 'Latin');
    const resources = doc.newDictionary();
    const fontsDict = doc.newDictionary();
    fontsDict.put('F1', font);
    resources.put('Font', fontsDict);
    let stream = 'BT /F1 12 Tf ';
    lines.forEach((line, idx) => {
      stream += `1 0 0 1 72 ${700 - idx * 18} Tm (${line}) Tj `;
    });
    stream += 'ET\n';
    const pageObj = doc.addPage([0, 0, 612, 792], rotateDeg, resources, stream);
    doc.insertPage(-1, pageObj);
    const buf = doc.saveToBuffer('garbage=compact');
    try {
      return buf.asUint8Array().slice();
    } finally {
      buf.destroy();
    }
  } finally {
    doc.destroy();
  }
}

test('rotated pages (rv90 P1-4): "0.95" -> "0.50" on /Rotate 90, 180, and 270', async () => {
  for (const deg of [90, 180, 270]) {
    const src = makeRotatedPdf(deg, ['Hello World 0.95 End', 'Second line value 1.23']);
    const hits = findStructuredRects(src, 0, '0.95');
    assert.equal(hits.length, 1, `expected 0.95 on /Rotate ${deg}`);

    const out = await rewrite(src, [{
      id: `rot-${deg}`,
      pageIndex: 0,
      rects: [hits[0].rect],
      originalText: '0.95',
      newText: '0.50',
      source: 'tap',
    }]);

    const outText = await pdfOracle.extractText(out, 0);
    assert.equal((await pdfOracle.search(out, 0, '0.50')).length >= 1, true, `/Rotate ${deg}: search("0.50") must hit (text=${JSON.stringify(outText)})`);
    assert.equal((await pdfOracle.search(out, 0, '0.95')).length, 0, `/Rotate ${deg}: "0.95" must be gone`);
    assert.equal(outText.includes('0.95'), false, `/Rotate ${deg}: "0.95" must not extract`);
    assert.equal(outText.includes('0.50'), true, `/Rotate ${deg}: "0.50" must extract`);
    assert.equal(outText.includes('Second line value 1.23'), true, `/Rotate ${deg}: second line must stay intact`);
  }
});

test('overlapping direct edits (rv90 P2-5): newest edit wins and emits only one inserted text', {skip: NO_MISSION}, async () => {
  const hits095 = findStructuredRects(missionBytes, 4, '0.95');
  assert.equal(hits095.length, 1);

  const out = await rewrite(missionBytes, [
    {id: 'old-edit', pageIndex: 4, rects: [hits095[0].rect], originalText: '0.95', newText: 'FIRST_VAL', source: 'tap'},
    {id: 'new-edit', pageIndex: 4, rects: [hits095[0].rect], originalText: '0.95', newText: 'SECOND_VAL', source: 'tap'},
  ]);

  const outText = await pdfOracle.extractText(out, 4);
  assert.equal(outText.includes('0.95'), false, 'original 0.95 must be removed');
  assert.equal(outText.includes('SECOND_VAL'), true, 'newest overlapping edit must extract');
  assert.equal(outText.includes('FIRST_VAL'), false, 'superseded older edit must not be emitted');
  assert.equal((await pdfOracle.search(out, 4, 'FIRST_VAL')).length, 0);
  assert.ok((await pdfOracle.search(out, 4, 'SECOND_VAL')).length >= 1);
});

function makeStreamPdf(streamText) {
  const doc = new mupdf.PDFDocument();
  try {
    const font = doc.addSimpleFont(new mupdf.Font('Helvetica'), 'Latin');
    const resources = doc.newDictionary();
    const fontsDict = doc.newDictionary();
    fontsDict.put('F1', font);
    resources.put('Font', fontsDict);
    const pageObj = doc.addPage([0, 0, 612, 792], 0, resources, streamText);
    doc.insertPage(-1, pageObj);
    const buf = doc.saveToBuffer('garbage=compact');
    try {
      return buf.asUint8Array().slice();
    } finally {
      buf.destroy();
    }
  } finally {
    doc.destroy();
  }
}

function wordBoxesOnPage(pdfBytes, pageIndex) {
  const info = inspectPage(pdfBytes, pageIndex);
  const words = [];
  for (const line of info.lines) {
    let i = 0;
    while (i < line.chars.length) {
      while (i < line.chars.length && !line.chars[i].c.trim()) i++;
      if (i >= line.chars.length) break;
      const start = i;
      while (i < line.chars.length && line.chars[i].c.trim()) i++;
      const slice = line.chars.slice(start, i);
      const text = slice.map(ch => ch.c).join('');
      const box = [
        Math.min(...slice.map(ch => ch.box[0])),
        Math.min(...slice.map(ch => ch.box[1])),
        Math.max(...slice.map(ch => ch.box[2])),
        Math.max(...slice.map(ch => ch.box[3])),
      ];
      words.push({text, box, frac: info.toFrac(box), lineId: line.id});
    }
  }
  return words;
}

const TIMES = new mupdf.Font('Times-Roman');
const timesWidth = (cp) => TIMES.advanceGlyph(TIMES.encodeCharacter(cp), 0) * 1000;
const fiBytes = (word) => word.replace(/fi/g, '\x02');
const wordUnits = (word) => [...fiBytes(word)].reduce((sum, ch) => sum + (ch === '\x02' ? timesWidth(0xfb01) : timesWidth(ch.charCodeAt(0))), 0);

/* TeX-style Type1 font: /Differences only (no /space, byte 2 = /fi), /Widths, no /ToUnicode. */
function makeType1ParagraphPdf(lines, {width = 300, size = 10} = {}) {
  const names = [];
  for (let b = 2; b <= 126; b++) names[b] = b === 2 ? 'fi' : null;
  const diff = ['2/fi', '44/comma/hyphen/period', '48/zero/one/two/three/four/five/six/seven/eight/nine'];
  diff.push('65/' + Array.from({length: 26}, (_, i) => String.fromCharCode(65 + i)).join('/'));
  diff.push('97/' + Array.from({length: 26}, (_, i) => String.fromCharCode(97 + i)).join('/'));
  const widths = [];
  for (let b = 2; b <= 126; b++) widths.push(b === 2 ? timesWidth(0xfb01) : b < 44 ? 0 : timesWidth(b));
  const streams = lines.map((words, li) => {
    const justified = li < lines.length - 1;
    const total = words.reduce((sum, w) => sum + wordUnits(w), 0);
    const gap = justified ? (width * 1000 / size - total) / (words.length - 1) : 250;
    assert.ok(gap >= 150 && gap <= 1200, 'fixture line ' + li + ' gap ' + gap);
    const parts = words.map(w => '(' + fiBytes(w).replace(/\x02/g, '\\002') + ')').join(' ' + (-gap).toFixed(3) + ' ');
    return 'BT /F1 ' + size + ' Tf 1 0 0 1 72 ' + (700 - li * 12) + ' Tm [' + parts + ']TJ ET';
  });
  const doc = new mupdf.PDFDocument();
  try {
    const font = doc.addObject(doc.newDictionary());
    font.put('Type', doc.newName('Font'));
    font.put('Subtype', doc.newName('Type1'));
    font.put('BaseFont', doc.newName('Times-Roman'));
    font.put('FirstChar', 2);
    font.put('LastChar', 126);
    const w = doc.newArray();
    for (const v of widths) w.push(v);
    font.put('Widths', w);
    const enc = doc.newDictionary();
    enc.put('Type', doc.newName('Encoding'));
    const d = doc.newArray();
    for (const item of diff.join(' ').split(/(?=\/)|\s+/).filter(Boolean)) {
      for (const tok of item.split('/').filter(Boolean)) d.push(/^\d+$/.test(tok) ? Number(tok) : doc.newName(tok));
    }
    enc.put('Differences', d);
    font.put('Encoding', enc);
    const resources = doc.newDictionary();
    const fonts = doc.newDictionary();
    fonts.put('F1', font);
    resources.put('Font', fonts);
    doc.insertPage(-1, doc.addPage([0, 0, 612, 792], 0, resources, streams.join('\n') + '\n'));
    const buf = doc.saveToBuffer('garbage=compact');
    try { return buf.asUint8Array().slice(); } finally { buf.destroy(); }
  } finally {
    doc.destroy();
  }
}

const PARAGRAPH = [
  ['The', 'first', 'official', 'result', 'shows', 'that', 'the', 'final', 'model', 'is', 'better', 'than', 'the', 'old', 'one'],
  ['baseline', 'in', 'every', 'setting', 'and', 'the', 'figures', 'confirm', 'a', 'clear', 'and', 'steady', 'gain', 'over'],
  ['prior', 'work', 'on', 'all', 'five', 'benchmarks', 'we', 'tested'],
];

function pageFontNames(pdfBytes) {
  const doc = mupdf.Document.openDocument(pdfBytes, 'application/pdf').asPDF();
  try {
    const names = [];
    doc.findPage(0).getInheritable('Resources').get('Font').forEach((_v, key) => names.push(String(key)));
    return names;
  } finally {
    doc.destroy();
  }
}

const normalizeLigatures = (text) => text.replace(/ﬁ/g, 'fi').replace(/\s+/g, ' ').trim();

function wordsByRow(pdfBytes) {
  const rows = new Map();
  for (const w of wordBoxesOnPage(pdfBytes, 0)) {
    const key = Math.round(w.box[3]);
    if (!rows.has(key)) rows.set(key, []);
    rows.get(key).push({...w, text: normalizeLigatures(w.text)});
  }
  return [...rows.values()].map(row => row.sort((a, b) => a.box[0] - b.box[0]));
}

function editFor(pdfBytes, row, text, newText, id) {
  const word = wordsByRow(pdfBytes)[row].find(w => w.text === text);
  assert.ok(word, 'fixture word ' + text);
  return {id, pageIndex: 0, rects: [word.frac], originalText: text, newText, source: 'tap'};
}

test('source font with /Differences, fi ligature and no ToUnicode: first, middle and last words redistribute TJ gaps inline', async () => {
  const src = makeType1ParagraphPdf(PARAGRAPH);
  const before = wordsByRow(src);
  const out = await rewrite(src, [
    editFor(src, 0, 'The', 'Our', 'first'),
    editFor(src, 0, 'official', 'final', 'mid-1'),
    editFor(src, 0, 'better', 'superior', 'mid-2'),
    editFor(src, 1, 'over', 'above', 'last'),
    editFor(src, 2, 'benchmarks', 'tasks', 'ragged-shrink'),
    editFor(src, 2, 'tested', 'evaluated', 'ragged-end'),
  ]);
  assert.deepEqual(pageFontNames(out), ['F1'], 'replacements stay in the source font resource');
  const ligatures = (pdf) => {
    const doc = mupdf.Document.openDocument(pdf, 'application/pdf');
    try { return doc.loadPage(0).toStructuredText('preserve-ligatures').asText().match(/\ufb01/g).length; } finally { doc.destroy(); }
  };
  assert.equal(ligatures(out), ligatures(src), 'the new "final" is drawn with the /fi ligature byte');
  const text = normalizeLigatures(await pdfOracle.extractText(out, 0));
  assert.equal(text, 'Our first final result shows that the final model is superior than the old one '
    + 'baseline in every setting and the figures confirm a clear and steady gain above prior work on all five tasks we evaluated');
  const after = wordsByRow(out);
  for (let r = 0; r < 3; r++) {
    for (let i = 1; i < after[r].length; i++) {
      assert.ok(after[r][i].box[0] >= after[r][i - 1].box[2] - 0.1, 'row ' + r + ' word ' + after[r][i].text + ' overlaps');
    }
    assert.ok(Math.abs(after[r][0].box[0] - before[r][0].box[0]) < 0.5, 'row ' + r + ' keeps its left edge');
  }
  for (const r of [0, 1]) {
    const edge = (row) => row[row.length - 1].box[2];
    assert.ok(Math.abs(edge(after[r]) - edge(before[r])) < 0.5, 'justified row ' + r + ' keeps its right edge');
  }
  const at = (rows, text) => rows[2].find(w => w.text === text).box[0];
  const shrink = (wordUnits('tasks') - wordUnits('benchmarks')) / 100;
  assert.ok(Math.abs(at(after, 'five') - at(before, 'five')) < 0.5, 'ragged line keeps words before the edit');
  assert.ok(Math.abs(at(after, 'we') - at(before, 'we') - shrink) < 0.1, 'ragged line pulls later words left by the width change');
});

test('Base14 source font without /Widths is measured and rewritten inline in a justified paragraph', async () => {
  const lines = [[72, 700, '(Several)-600(models)-600(were)-600(trained)-600(on)-600(the)-600(same)-600(data)'],
    [72, 688, '(and)-600(their)-600(results)-600(were)-600(compared)-600(across)-600(tasks)'],
    [72, 676, '(using)-250(one)-250(metric)']];
  const helv = new mupdf.Font('Helvetica');
  const unitsOf = (s) => [...s].reduce((sum, ch) => sum + helv.advanceGlyph(helv.encodeCharacter(ch.charCodeAt(0)), 0) * 1000, 0);
  const justify = (words) => {
    const gap = (30000 - words.reduce((sum, w) => sum + unitsOf(w), 0)) / (words.length - 1);
    return words.map(w => '(' + w + ')').join(' ' + (-gap).toFixed(3) + ' ');
  };
  lines[0][2] = justify(['Several', 'models', 'were', 'trained', 'on', 'the', 'same', 'data']);
  lines[1][2] = justify(['and', 'their', 'results', 'were', 'compared', 'across', 'all', 'tasks']);
  const src = makeStreamPdf(lines.map(([x, y, tj]) => 'BT /F1 10 Tf 1 0 0 1 ' + x + ' ' + y + ' Tm [' + tj + ']TJ ET').join('\n') + '\n');
  const before = wordsByRow(src);
  const out = await rewrite(src, [editFor(src, 0, 'trained', 'evaluated', 'b14')], {strictFit: true});
  assert.deepEqual(pageFontNames(out), ['F1']);
  const after = wordsByRow(out);
  assert.equal(after[0].map(w => w.text).join(' '), 'Several models were evaluated on the same data');
  assert.ok(Math.abs(after[0][after[0].length - 1].box[2] - before[0][before[0].length - 1].box[2]) < 0.5);
  for (let i = 1; i < after[0].length; i++) assert.ok(after[0][i].box[0] >= after[0][i - 1].box[2] - 0.1);
});

test('strictFit collects every overflowing edit with ligature-normalized unique context', async () => {
  const src = makeType1ParagraphPdf(PARAGRAPH);
  const edits = [
    editFor(src, 0, 'official', 'extraordinarily unconventional', 'o-1'),
    editFor(src, 1, 'and', 'unbelievably and remarkably', 'o-2'),
    editFor(src, 0, 'model', 'net', 'fits'),
  ];
  await assert.rejects(rewrite(src, edits, {strictFit: true}), (err) => {
    assert.equal(err.code, 'edit_overflow');
    assert.deepEqual(err.details.overflows, [
      {editId: 'o-1', pageIndex: 0, uniqueBefore: 'official', uniqueAfter: 'extraordinarily unconventional'},
      {editId: 'o-2', pageIndex: 0, uniqueBefore: 'setting and the', uniqueAfter: 'setting unbelievably and remarkably the'},
    ]);
    return true;
  });
  assert.ok((await rewrite(src, edits)) instanceof Uint8Array, 'without strictFit rewrite still returns a PDF');
});

test('worker and classic loader pass options through and keep edit_overflow code and details', async () => {
  const posted = [];
  const prevSelf = globalThis.self;
  globalThis.self = {postMessage: (msg) => posted.push(msg)};
  try {
    await import('../dist/browser-pdf-worker.mjs?edit-overflow');
    const src = makeType1ParagraphPdf(PARAGRAPH);
    const edit = editFor(src, 0, 'official', 'extraordinarily unconventional', 'w-1');
    await globalThis.self.onmessage({data: {id: 7, op: 'rewrite', bytes: src.slice().buffer, edits: [edit], options: {strictFit: true}}});
    const reply = posted.find(m => m.id === 7);
    assert.equal(reply.error.code, 'edit_overflow');
    assert.equal(reply.error.details.overflows[0].uniqueBefore, 'official');
  } finally {
    globalThis.self = prevSelf;
  }

  const loaderSource = readFileSync(new URL('../dist/browser-pdf.js', import.meta.url), 'utf8');
  const sent = [];
  class OverflowWorker {
    constructor() { queueMicrotask(() => this.onmessage?.({data: {ready: true}})); }
    postMessage(data) {
      sent.push(data);
      const error = {name: 'BrowserPdfError', message: 'overflow', code: 'edit_overflow', details: {overflows: [{editId: 'x', pageIndex: 0, uniqueBefore: 'a', uniqueAfter: 'b'}]}};
      queueMicrotask(() => this.onmessage?.({data: {id: data.id, ok: false, op: 'rewrite', error}}));
    }
    terminate() {}
  }
  const prev = {document: globalThis.document, Worker: globalThis.Worker};
  globalThis.document = {currentScript: {src: 'http://127.0.0.1:19900/dist/browser-pdf.js'}};
  globalThis.Worker = OverflowWorker;
  try {
    vm.runInThisContext(loaderSource, {filename: 'dist/browser-pdf.js'});
    await assert.rejects(globalThis.FalsifyBrowserPdf.rewrite(Uint8Array.from([0x25]), [], {strictFit: true}), (err) => {
      assert.equal(err.code, 'edit_overflow');
      assert.equal(err.details.overflows[0].editId, 'x');
      return true;
    });
    assert.deepEqual(sent[0].options, {strictFit: true});
  } finally {
    globalThis.document = prev.document;
    globalThis.Worker = prev.Worker;
  }
});

test('rv90b P0-2: -8000 TJ gap does not teleport wordA when replacing "in" -> "on"', async () => {
  const src = makeStreamPdf('BT /F1 10 Tf 1 0 0 1 70 700 Tm [(col1)-8000(wordA)-300(in)-300(wordB)]TJ ET\n');
  const srcWords = wordBoxesOnPage(src, 0);
  const wIn = srcWords.find(w => w.text === 'in');
  const wWordA = srcWords.find(w => w.text === 'wordA');
  const wWordB = srcWords.find(w => w.text === 'wordB');
  assert.ok(wIn && wWordA && wWordB);

  const out = await rewrite(src, [{
    id: 'tj-8000',
    pageIndex: 0,
    rects: [wIn.frac],
    originalText: 'in',
    newText: 'on',
    source: 'tap',
  }]);

  const outInfo = inspectPage(out, 0);
  const outAllChars = outInfo.lines.flatMap(l => l.chars);
  const findSpanX = (token) => {
    const text = outAllChars.map(c => c.c).join('');
    const idx = text.indexOf(token);
    return idx >= 0 ? outAllChars[idx].box[0] : NaN;
  };
  const outWordAX = findSpanX('wordA');
  const outOnX = findSpanX('on');
  const outWordBX = findSpanX('wordB');
  assert.ok(Number.isFinite(outWordAX) && Number.isFinite(outOnX) && Number.isFinite(outWordBX), 'wordA, on, and wordB must survive intact');
  assert.ok(Math.abs(outWordAX - wWordA.box[0]) < 0.5, `wordA must not teleport (was ${wWordA.box[0]}, now ${outWordAX})`);
  assert.ok(Math.abs(outOnX - wIn.box[0]) < 0.5, `"on" must sit at "in"'s origin (was ${wIn.box[0]}, now ${outOnX})`);
  assert.ok(Math.abs(outWordBX - wWordB.box[0]) < 0.5, `wordB must not move (was ${wWordB.box[0]}, now ${outWordBX})`);
  const flat = (await pdfOracle.extractText(out, 0)).replace(/\s+/g, ' ').trim();
  assert.equal(flat.includes('onwordA'), false, `wordA must not be placed after "on": ${JSON.stringify(flat)}`);
  assert.equal(/wordA\s+on\s*wordB/.test(flat), true, `expected "wordA on wordB" order, got ${JSON.stringify(flat)}`);
});

test('rv90b P0-2: two holes in one TJ ("in" -> "at" and "faithfulness" -> "accuracy") preserve positions and order', async () => {
  const src = makeStreamPdf('BT /F1 10 Tf 1 0 0 1 70 700 Tm [(first)-300(in)-300(middle)-300(faithfulness)-300(last)]TJ ET\n');
  const srcWords = wordBoxesOnPage(src, 0);
  const wIn = srcWords.find(w => w.text === 'in');
  const wFaith = srcWords.find(w => w.text === 'faithfulness');
  const wMid = srcWords.find(w => w.text === 'middle');
  const wLast = srcWords.find(w => w.text === 'last');
  assert.ok(wIn && wFaith && wMid && wLast);

  const out = await rewrite(src, [
    {id: 'two-1', pageIndex: 0, rects: [wIn.frac], originalText: 'in', newText: 'at', source: 'tap'},
    {id: 'two-2', pageIndex: 0, rects: [wFaith.frac], originalText: 'faithfulness', newText: 'accuracy', source: 'tap'},
  ]);

  const outWords = wordBoxesOnPage(out, 0);
  const outMid = outWords.find(w => w.text === 'middle');
  const outLast = outWords.find(w => w.text === 'last');
  assert.ok(outMid && outLast, 'middle and last must survive intact');
  assert.ok(Math.abs(outMid.box[0] - wMid.box[0]) < 0.5, `middle must not move (was ${wMid.box[0]}, now ${outMid.box[0]})`);
  assert.ok(Math.abs(outLast.box[0] - wLast.box[0]) < 0.5, `last must not move (was ${wLast.box[0]}, now ${outLast.box[0]})`);
  const flat = (await pdfOracle.extractText(out, 0)).replace(/\s+/g, ' ').trim();
  assert.equal(flat, 'first at middle accuracy last', `expected exact order, got ${JSON.stringify(flat)}`);
});

test('rv90b P1-2: 5 Ts text rise does not split TJ or shift "gamma" vertically', async () => {
  const src = makeStreamPdf('BT /F1 10 Tf 5 Ts 1 0 0 1 70 700 Tm [(alpha)-300(beta)-300(gamma)]TJ ET\n');
  const srcWords = wordBoxesOnPage(src, 0);
  const wBeta = srcWords.find(w => w.text === 'beta');
  const wGamma = srcWords.find(w => w.text === 'gamma');
  assert.ok(wBeta && wGamma);

  const out = await rewrite(src, [{
    id: 'rise-5',
    pageIndex: 0,
    rects: [wBeta.frac],
    originalText: 'beta',
    newText: 'BETA',
    source: 'tap',
  }]);

  const outWords = wordBoxesOnPage(out, 0);
  const outGamma = outWords.find(w => w.text === 'gamma');
  assert.ok(outGamma, 'gamma must survive');
  assert.ok(Math.abs(outGamma.box[1] - wGamma.box[1]) < 0.5, `gamma y must not shift (was ${wGamma.box[1]}, now ${outGamma.box[1]})`);
  assert.ok(Math.abs(outGamma.box[0] - wGamma.box[0]) < 0.5, `gamma x must not shift (was ${wGamma.box[0]}, now ${outGamma.box[0]})`);
  const outText = await pdfOracle.extractText(out, 0);
  assert.equal(outText.includes('BETA'), true);
  assert.equal(outText.includes('beta'), false);
});

test('rv90b P1-1: cross-column "the" in "the following prompt:" does not splice into left-column Table 1 "0.63"', {skip: NO_MISSION}, async () => {
  const p5Info = inspectPage(missionBytes, 4);
  const promptLine = p5Info.lines.find(l => l.text.trim() === 'the following prompt:');
  assert.ok(promptLine, 'expected right-column "the following prompt:" on page 5');
  const theSlice = promptLine.chars.slice(0, 3);
  const theBox = [
    Math.min(...theSlice.map(c => c.box[0])),
    Math.min(...theSlice.map(c => c.box[1])),
    Math.max(...theSlice.map(c => c.box[2])),
    Math.max(...theSlice.map(c => c.box[3])),
  ];

  const out = await rewrite(missionBytes, [{
    id: 'cross-col-the',
    pageIndex: 4,
    rects: [p5Info.toFrac(theBox)],
    originalText: 'the',
    newText: 'ZZZ',
    source: 'tap',
  }]);

  const flat = (await pdfOracle.extractText(out, 4)).replace(/\s+/g, ' ');
  assert.equal(flat.includes('ZZZ 0.63'), false, 'must not splice ZZZ next to left-column 0.63');
  assert.equal(flat.includes('0.63 ZZZ'), false, 'must not splice ZZZ after left-column 0.63');
  assert.equal(flat.includes('0.72 0.52 0.63'), true, 'Table 1 GPT Score row must stay intact');
  assert.equal(flat.includes('ZZZ'), true, 'replacement ZZZ must extract');
});

test('rv90b P0-1: "in" next to "line" with +18 pt drifted rect replaces "in" and keeps "line" intact', {skip: NO_MISSION}, async () => {
  const p5Info = inspectPage(missionBytes, 4);
  const bw = p5Info.bounds[2] - p5Info.bounds[0];
  const targetLine = p5Info.lines.find(l => l.text.includes('in line with that'));
  assert.ok(targetLine, 'expected "in line with that" line on page 5');
  const at = targetLine.text.indexOf('in line');
  const inSlice = targetLine.chars.slice(at, at + 2);
  const inBox = [
    Math.min(...inSlice.map(c => c.box[0])),
    Math.min(...inSlice.map(c => c.box[1])),
    Math.max(...inSlice.map(c => c.box[2])),
    Math.max(...inSlice.map(c => c.box[3])),
  ];
  const drifted = {...p5Info.toFrac(inBox), x: p5Info.toFrac(inBox).x + 18 / bw};

  const out = await rewrite(missionBytes, [{
    id: 'drift-in-line',
    pageIndex: 4,
    rects: [drifted],
    originalText: 'in',
    newText: 'ZZZ',
    source: 'tap',
  }]);

  const flat = (await pdfOracle.extractText(out, 4)).replace(/\s+/g, ' ');
  assert.equal(flat.includes('lZZZe'), false, 'must not hijack "in" inside "line"');
  assert.equal(flat.includes('answer/context in line'), false, 'original "in" must be replaced');
  const lineAt = flat.indexOf('line with that');
  assert.equal(/answer\/context ZZZ\s*line with that/.test(flat), true, `expected "answer/context ZZZ line with that", got snippet: ${JSON.stringify(flat.slice(Math.max(0, lineAt - 35), lineAt + 30))}`);
});

test('rv90b P0-1: right-edge "to" pushed 18 pt into gutter is still aligned and replaced', {skip: NO_MISSION}, async () => {
  const p5Info = inspectPage(missionBytes, 4);
  const bw = p5Info.bounds[2] - p5Info.bounds[0];
  const targetLine = p5Info.lines.find(l => l.text.includes('and then asks to'));
  assert.ok(targetLine, 'expected "and then asks to" line on page 5');
  const at = targetLine.text.lastIndexOf('to');
  const toSlice = targetLine.chars.slice(at, at + 2);
  const toBox = [
    Math.min(...toSlice.map(c => c.box[0])),
    Math.min(...toSlice.map(c => c.box[1])),
    Math.max(...toSlice.map(c => c.box[2])),
    Math.max(...toSlice.map(c => c.box[3])),
  ];
  const drifted = {...p5Info.toFrac(toBox), x: p5Info.toFrac(toBox).x + 18 / bw};

  const out = await rewrite(missionBytes, [{
    id: 'gutter-to',
    pageIndex: 4,
    rects: [drifted],
    originalText: 'to',
    newText: 'ZZZ',
    source: 'tap',
  }]);

  const flat = (await pdfOracle.extractText(out, 4)).replace(/\s+/g, ' ');
  assert.equal(flat.includes('then asks ZZZ'), true, `expected "then asks ZZZ", got snippet: ${JSON.stringify(flat.slice(Math.max(0, flat.indexOf('then asks') - 10), flat.indexOf('then asks') + 40))}`);
  assert.equal(flat.includes('then asks to'), false, 'original "to" must be removed');
});

test('rv90b P2-1: centerNarrowSingleSlot does not shift into space-separated next word ("in" -> "Q" before "Table")', {skip: NO_MISSION}, async () => {
  const p5Info = inspectPage(missionBytes, 4);
  const targetLine = p5Info.lines.find(l => l.text.includes('Ragas in Table 1)'));
  assert.ok(targetLine);
  const at = targetLine.text.indexOf(' in Table') + 1;
  const inSlice = targetLine.chars.slice(at, at + 2);
  const inBox = [
    Math.min(...inSlice.map(c => c.box[0])),
    Math.min(...inSlice.map(c => c.box[1])),
    Math.max(...inSlice.map(c => c.box[2])),
    Math.max(...inSlice.map(c => c.box[3])),
  ];

  const out = await rewrite(missionBytes, [{
    id: 'narrow-space',
    pageIndex: 4,
    rects: [p5Info.toFrac(inBox)],
    originalText: 'in',
    newText: 'Q',
    source: 'tap',
  }]);

  const flat = (await pdfOracle.extractText(out, 4)).replace(/\s+/g, ' ');
  assert.equal(flat.includes('QTable'), false, 'must not glue Q into Table');
  assert.equal(flat.includes('Ragas Q Table 1)'), true, `expected "Ragas Q Table 1)", got snippet: ${JSON.stringify(flat.slice(Math.max(0, flat.indexOf('Ragas Q') - 10), flat.indexOf('Ragas Q') + 40))}`);
});

test('rv90b P2-3: PDF % comment after show does not trick nextOpAllowsSplice', async () => {
  const src = makeStreamPdf('BT /F1 10 Tf 1 0 0 1 70 700 Tm (hello) Tj % Tm\n ( world) Tj ET\n');
  const srcWords = wordBoxesOnPage(src, 0);
  const wWorld = srcWords.find(w => w.text === 'world');
  assert.ok(wWorld);
  const out = await rewrite(src, [{
    id: 'comment-check',
    pageIndex: 0,
    rects: [wWorld.frac],
    originalText: 'world',
    newText: 'earth',
    source: 'tap',
  }]);
  const outText = await pdfOracle.extractText(out, 0);
  assert.equal(outText.includes('hello'), true);
  assert.equal(outText.includes('earth'), true);
  assert.equal(outText.includes('world'), false);
});

test('fast mission PDF fuzzer: 8 pages x 15 words keeps every unedited word intact and extracts new word', {skip: NO_MISSION}, async () => {
  let seed = 20261120;
  const rand = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 0x100000000; };
  const docPages = sourceOracle.pageCount;
  assert.equal(docPages, 8);
  let totalEdits = 0;

  for (let p = 0; p < docPages; p++) {
    const words = wordBoxesOnPage(missionBytes, p).filter(w => /^[A-Za-z0-9.,%-]{2,}$/.test(w.text));
    const pool = [...words];
    for (let i = pool.length - 1; i > 0; i--) {
      const j = Math.floor(rand() * (i + 1));
      [pool[i], pool[j]] = [pool[j], pool[i]];
    }
    const chosen = pool.slice(0, 15);
    for (let k = 0; k < chosen.length; k++) {
      const target = chosen[k];
      const replacement = k % 2 === 0 ? `FZ${p}X${k}` : `FUZZ${p}W${k}LONG`;
      const out = await rewrite(missionBytes, [{
        id: `fz-${p}-${k}`,
        pageIndex: p,
        rects: [target.frac],
        originalText: target.text,
        newText: replacement,
        source: 'tap',
      }]);
      const outText = await pdfOracle.extractText(out, p);
      assert.equal(outText.includes(replacement), true, `p${p + 1} edit ${k} (${target.text} -> ${replacement}): new word missing`);

      // Other rows stay within 0.5 pt; the edited row keeps order, does not overlap and moves by at most the width change
      const outWords = wordBoxesOnPage(out, p);
      const maxShift = Math.max(target.box[2] - target.box[0], replacement.length * (target.box[3] - target.box[1])) + 0.5;
      const row = [];
      for (const orig of words) {
        if (orig === target) continue;
        const sameRow = Math.abs(orig.box[1] - target.box[1]) <= 0.5;
        const found = outWords.find(ow =>
          ow.text.includes(orig.text) &&
          Math.abs(ow.box[0] - orig.box[0]) <= (sameRow ? maxShift : 0.5) &&
          Math.abs(ow.box[1] - orig.box[1]) <= 0.5
        );
        assert.ok(found, `p${p + 1} edit ${k} (${target.text} -> ${replacement}): unedited word ${JSON.stringify(orig.text)} moved or lost`);
        if (sameRow) row.push([orig, found]);
      }
      row.sort((a, b) => a[0].box[0] - b[0].box[0]);
      for (let r = 1; r < row.length; r++) {
        assert.ok(row[r][1].box[0] >= row[r - 1][1].box[2] - 0.5, `p${p + 1} edit ${k}: ${row[r][0].text} overlaps or reorders on the edited row`);
      }
      totalEdits += 1;
    }
  }
  assert.equal(totalEdits, 120);
});


test('RAGAS table replacements retain the original numeric font and size', {skip: NO_MISSION}, async () => {
  const pageIndex = 4;
  const changes = [['0.95', '0.65'], ['0.78', '0.48']];
  const hits = changes.map(([originalText, newText]) => {
    const hit = findStructuredRects(missionBytes, pageIndex, originalText)[0];
    assert.ok(hit);
    return { pageIndex, rects: [hit.rect], originalText, newText, source: 'tap' };
  });
  const out = await rewrite(missionBytes, hits);
  const before = inspectPage(missionBytes, pageIndex);
  const after = inspectPage(out, pageIndex);
  for (const [original, replacement] of changes) {
    const originalCell = before.lines.find(line => line.text.trim() === original);
    const revisedCell = after.lines.find(line => line.text.trim() === replacement);
    assert.ok(originalCell && revisedCell, replacement);
    assert.deepEqual(revisedCell.chars.map(ch => [ch.font, ch.size.toFixed(2)]), originalCell.chars.map(ch => [ch.font, ch.size.toFixed(2)]));
  }
});

/* ---- Phase 17: multi-show chains, link annotations and Type0 source fonts ---- */

const NOTO_BYTES = new Uint8Array(readFileSync(new URL('../dist/recomposition-vendor/NotoSerif-Regular.ttf', import.meta.url)));

function savePdf(doc) {
  const buf = doc.saveToBuffer('garbage=compact');
  try { return buf.asUint8Array().slice(); } finally { buf.destroy(); doc.destroy(); }
}

/* One page with simple Helvetica F1 and Times F2; links: [{rect, dest, quads?, indirectRect?}]. */
function makeLinkedPdf(content, {links = [], rotate = 0, media = [0, 0, 612, 792]} = {}) {
  const doc = new mupdf.PDFDocument();
  const fonts = {F1: doc.addSimpleFont(new mupdf.Font('Helvetica'), 'Latin'), F2: doc.addSimpleFont(new mupdf.Font('Times-Roman'), 'Latin')};
  const pageObj = doc.addPage(media, rotate, {Font: fonts}, content);
  const annots = doc.newArray();
  for (const l of links) {
    const a = doc.newDictionary();
    a.put('Type', doc.newName('Annot'));
    a.put('Subtype', doc.newName('Link'));
    const rect = doc.newArray();
    l.rect.forEach(v => rect.push(v));
    a.put('Rect', l.indirectRect ? doc.addObject(rect) : rect);
    if (l.quads) { const q = doc.newArray(); l.quads.forEach(v => q.push(v)); a.put('QuadPoints', q); }
    a.put('Dest', doc.newString(l.dest));
    annots.push(doc.addObject(a));
  }
  if (links.length) pageObj.put('Annots', annots);
  doc.insertPage(-1, pageObj);
  return savePdf(doc);
}

/* Type0/Identity-H page; words are drawn as 2-byte glyph ids of the font. */
function makeType0Pdf(lines, {noto = false, subset = false, tweak = null, size = 10} = {}) {
  const doc = new mupdf.PDFDocument();
  const font = noto ? new mupdf.Font('NotoSerif', NOTO_BYTES) : new mupdf.Font('Times-Roman');
  const ref = doc.addFont(font);
  const hex = (t) => '<' + [...t].map(ch => font.encodeCharacter(ch.codePointAt(0)).toString(16).padStart(4, '0')).join('') + '>';
  const content = lines.map(([x, y, words, gap]) => 'BT /F1 ' + size + ' Tf 1 0 0 1 ' + x + ' ' + y + ' Tm [' + words.map(hex).join(' ' + (-gap) + ' ') + ']TJ ET').join('\n') + '\n';
  doc.insertPage(-1, doc.addPage([0, 0, 612, 792], 0, {Font: {F1: ref}}, content));
  if (tweak) tweak(doc, ref.resolve(), font);
  if (subset) doc.subsetFonts();
  return savePdf(doc);
}

const fontUnits = (font, s) => [...s].reduce((sum, ch) => sum + font.advanceGlyph(font.encodeCharacter(ch.codePointAt(0)), 0) * 1000, 0);
const HELV = new mupdf.Font('Helvetica');
const NOTO = new mupdf.Font('NotoSerif', NOTO_BYTES);

/* Structured-text chars with their box in PDF user space (x0..y1) and in the page view (disp). */
function pageChars(pdf) {
  const doc = mupdf.Document.openDocument(pdf, 'application/pdf');
  try {
    const page = doc.loadPage(0);
    const inv = mupdf.Matrix.invert(page.getTransform());
    const box = (pts) => [Math.min(...pts.map(p => p[0])), Math.min(...pts.map(p => p[1])), Math.max(...pts.map(p => p[0])), Math.max(...pts.map(p => p[1]))];
    const out = [];
    page.toStructuredText('preserve-whitespace').walk({
      onChar(c, origin, font, size, q, color) {
        const pts = [0, 2, 4, 6].map(i => [q[i], q[i + 1]]);
        const [x0, y0, x1, y1] = box(pts.map(([x, y]) => [inv[0] * x + inv[2] * y + inv[4], inv[1] * x + inv[3] * y + inv[5]]));
        out.push({c, x0, y0, x1, y1, disp: box(pts), color: [...(color || [])], font: font.getName()});
      },
    });
    return out;
  } finally { doc.destroy(); }
}

/* Words on the baseline whose text contains needle, left to right; a word
 * ends at a space or a > 1 pt gap (split text objects are separate stext lines). */
function lineWordsOf(pdf, needle) {
  const byLine = new Map();
  for (const ch of pageChars(pdf)) {
    const key = Math.round(ch.y0 * 2);
    byLine.set(key, [...(byLine.get(key) || []), ch]);
  }
  for (const chars of byLine.values()) {
    chars.sort((p, q) => p.x0 - q.x0);
    if (!chars.map(ch => ch.c).join('').includes(needle.replace(/ /g, '')) && !chars.map(ch => ch.c).join('').includes(needle)) continue;
    const words = [];
    let cur = null;
    for (const ch of chars) {
      if (!ch.c.trim()) { cur = null; continue; }
      if (cur && ch.x0 - cur.x1 > 1) cur = null;
      if (!cur) words.push(cur = {t: '', x0: ch.x0, chars: []});
      cur.t += ch.c;
      cur.x1 = ch.x1;
      cur.chars.push(ch);
    }
    return words;
  }
  assert.fail('no line containing ' + needle);
}

function wordEdit(pdf, needle, word, newText, id = word) {
  const doc = mupdf.Document.openDocument(pdf, 'application/pdf');
  const [, , pw, ph] = doc.loadPage(0).getBounds();
  doc.destroy();
  const w = lineWordsOf(pdf, needle).find(x => x.t === word);
  assert.ok(w, 'fixture word ' + word);
  return {id, pageIndex: 0, rects: [dispRect(w.chars, pw, ph)], originalText: word, newText, source: 'tap'};
}

function dispRect(chars, pw, ph) {
  const [x0, y0, x1, y1] = [0, 1, 2, 3].map(k => (k < 2 ? Math.min : Math.max)(...chars.map(c => c.disp[k])));
  return {x: x0 / pw, y: y0 / ph, w: (x1 - x0) / pw, h: (y1 - y0) / ph};
}

/* Edit of chars [from, to) of a word, e.g. the "11" inside "[11]". */
function partEdit(pdf, needle, word, from, to, newText) {
  const doc = mupdf.Document.openDocument(pdf, 'application/pdf');
  const [, , pw, ph] = doc.loadPage(0).getBounds();
  doc.destroy();
  const chars = lineWordsOf(pdf, needle).find(x => x.t === word).chars.slice(from, to);
  return {id: word + from, pageIndex: 0, rects: [dispRect(chars, pw, ph)], originalText: word.slice(from, to), newText, source: 'tap'};
}

function pageLinkInfo(pdf) {
  const doc = mupdf.Document.openDocument(pdf, 'application/pdf').asPDF();
  try {
    const annots = doc.findPage(0).get('Annots');
    const out = [];
    for (let i = 0; !annots.isNull() && i < annots.resolve().length; i++) {
      const a = annots.resolve().get(i).resolve();
      const nums = (o) => (o.isNull() ? null : Array.from({length: o.resolve().length}, (_, k) => o.resolve().get(k).asNumber()));
      out.push({rect: nums(a.get('Rect')), quads: nums(a.get('QuadPoints')), dest: a.get('Dest').isNull() ? null : a.get('Dest').asString()});
    }
    return out;
  } finally { doc.destroy(); }
}

function pageContent(pdf) {
  const doc = mupdf.Document.openDocument(pdf, 'application/pdf').asPDF();
  try {
    const c = doc.findPage(0).get('Contents');
    const list = c.isArray() ? Array.from({length: c.length}, (_, i) => c.get(i)) : [c];
    return list.map(s => new TextDecoder('latin1').decode(s.readStream().asUint8Array())).join('\n');
  } finally { doc.destroy(); }
}

/* Dark pixels (gray < 128) of the page rendered at 1x inside a page-view box. */
function inkIn(pdf, [x0, y0, x1, y1]) {
  const doc = mupdf.Document.openDocument(pdf, 'application/pdf');
  try {
    const pix = doc.loadPage(0).toPixmap(mupdf.Matrix.identity, mupdf.ColorSpace.DeviceGray, false);
    const w = pix.getWidth();
    const px = pix.getPixels();
    let n = 0;
    for (let y = Math.floor(y0); y < Math.ceil(y1); y++) for (let x = Math.floor(x0); x < Math.ceil(x1); x++) if (px[y * w + x] < 128) n++;
    pix.destroy();
    return n;
  } finally { doc.destroy(); }
}

/* PDF-space box of a word, or its page-view box with disp. */
const wordBox = (pdf, needle, word, disp = false) => {
  const w = lineWordsOf(pdf, needle).find(x => x.t === word);
  assert.ok(w, 'output word ' + word);
  const k = (c, i) => (disp ? c.disp[i] : [c.x0, c.y0, c.x1, c.y1][i]);
  return [0, 1, 2, 3].map(i => (i < 2 ? Math.min : Math.max)(...w.chars.map(c => k(c, i))));
};

function assertNoOverlap(words, label) {
  for (let i = 1; i < words.length; i++) assert.ok(words[i].x0 >= words[i - 1].x1 - 0.1, label + ': ' + words[i].t + ' overlaps ' + words[i - 1].t);
}

const GREEN = '0 1 0 rg 0 1 0 RG';

/* The 2201.00978 p.0 citation line: black text, green citation numbers in their own TJ. */
function citationPdf() {
  const tj = (s) => '[' + s + ']TJ';
  const line0 = [tj('(original)-368(TNT)92(-S)-368([)'), GREEN, tj('(11)'), '0 g 0 G', tj('(])-368(and)-368(Swin-T)-368([)'), GREEN, tj('(22)'), '0 g 0 G', tj('(].)-665(F)15(or)-368(COCO)-368(detec-)')].join('\n');
  const content = 'BT /F2 9.963 Tf 11.955 TL 1 0 0 1 308.862 209.662 Tm ' + line0 + ' T* [(tion,)-377(PyramidTNT)92(-S)-351(achie)25(v)15(es)-351(42.0)-352(mAP)-351(with)-351(fe)25(wer)-352(com-)]TJ ET\n';
  const draft = makeLinkedPdf(content);
  const box = (word) => { const [x0, , x1] = wordBox(draft, 'original', word); return [x0, x1]; };
  const [l11x0, l11x1] = box('[11]');
  const [l22x0, l22x1] = box('[22].');
  const links = [
    {rect: [l11x0 + 2.3, 208.666, l11x1 - 2.3, 217.453], dest: 'cite.tnt'},
    {rect: [l22x0 + 2.3, 208.666, l22x0 + 14.3, 217.453], dest: 'cite.liu2021swin'},
  ];
  return {pdf: makeLinkedPdf(content, {links}), links};
}

/* Each link still covers the centre of the glyphs it covered before. */
function assertLinksFollow(before, after, srcPdf, outPdf, words) {
  for (const [dest, word, outWord] of words) {
    const l0 = before.find(l => l.dest === dest);
    const l1 = after.find(l => l.dest === dest);
    assert.ok(l1, 'link ' + dest + ' kept');
    const [w0x0, , w0x1] = wordBox(srcPdf, 'TNT', word);
    const [w1x0, , w1x1] = wordBox(outPdf, 'TNT', outWord);
    const dx = (w1x0 + w1x1) / 2 - (w0x0 + w0x1) / 2;
    assert.ok(Math.abs(l1.rect[0] - l0.rect[0] - dx) < 0.3 && Math.abs(l1.rect[2] - l0.rect[2] - dx) < 0.3, dest + ' moved with its glyphs by ' + dx.toFixed(2));
    assert.equal(l1.rect[1], l0.rect[1]);
  }
}

test('multi-show line with colour and font switches: first, middle and last word edits redistribute gaps and keep right margin, colour and font', async () => {
  const TIMESF = new mupdf.Font('Times-Roman');
  const words = [['Alpha', 'F1', '0 g'], ['beta', 'F1', '0 g'], ['red', 'F1', '1 0 0 rg'], ['times', 'F2', '0 g'], ['gamma', 'F2', '0 g'], ['delta', 'F1', '0 g'], ['omega', 'F1', '0 g']];
  const width = (w, f) => fontUnits(f === 'F1' ? HELV : TIMESF, w) / 100;
  const natural = words.reduce((s, [w, f]) => s + width(w, f), 0);
  const lineW = natural + 6 * 3.5;
  const gapUnits = ((lineW - natural) / 6 * 100).toFixed(3);
  // each run of one font and colour is its own TJ; the gap after a run's last word stays in that run
  const runs = [];
  for (const [w, f, color] of words) {
    const last = runs[runs.length - 1];
    if (last && last.f === f && last.color === color) last.parts.push('(' + w + ')');
    else runs.push({f, color, parts: ['(' + w + ')']});
  }
  const line0 = runs.map((r, i) => r.color + ' /' + r.f + ' 10 Tf [' + r.parts.join(' -' + gapUnits + ' ') + (i < runs.length - 1 ? ' -' + gapUnits : '') + ']TJ').join('\n');
  const tail = ['and', 'all', 'the', 'tail', 'words'];
  const tailGap = ((lineW - fontUnits(HELV, tail.join('')) / 100) / (tail.length - 1) * 100).toFixed(3);
  const line1 = '0 g /F1 10 Tf [' + tail.map(w => '(' + w + ')').join(' -' + tailGap + ' ') + ']TJ';
  const src = makeLinkedPdf('BT 1 0 0 1 72 700 Tm ' + line0 + '\n1 0 0 1 72 688 Tm ' + line1 + ' ET\n');
  const before = lineWordsOf(src, 'Alpha');
  assert.deepEqual(before.map(w => w.t), words.map(w => w[0]));
  const out = await rewrite(src, [wordEdit(src, 'Alpha', 'Alpha', 'Omega'), wordEdit(src, 'Alpha', 'times', 'serif'), wordEdit(src, 'Alpha', 'omega', 'end')]);
  const after = lineWordsOf(out, 'Omega');
  assert.deepEqual(after.map(w => w.t), ['Omega', 'beta', 'red', 'serif', 'gamma', 'delta', 'end']);
  assertNoOverlap(after, 'edited line');
  assert.ok(Math.abs(after[0].x0 - before[0].x0) < 0.5, 'left edge kept');
  assert.ok(Math.abs(after[6].x1 - before[6].x1) < 0.5, 'right margin kept: ' + after[6].x1 + ' vs ' + before[6].x1);
  assert.deepEqual(after[2].chars.map(c => c.color.join(',')), ['1,0,0', '1,0,0', '1,0,0'], 'red word stays red');
  assert.equal(after[3].chars[0].font, before[3].chars[0].font, 'serif drawn in the Times show');
  assert.equal(after[0].chars[0].font, before[0].chars[0].font, 'first word keeps its font');
  assert.ok(after[1].chars.every(c => c.color.join(',') === '0,0,0') && after[6].chars.every(c => c.color.join(',') === '0,0,0'), 'black words stay black');
  assert.deepEqual(pageFontNames(out), ['F1', 'F2'], 'no fallback font');
  assert.doesNotMatch(pageContent(out), /\((Omega|serif|end)\)\]?\s*TJ\s*\nET Q/, 'edits are spliced, not appended');
});

test('B1 post-redaction boundaries: Tj mid-word delete, a-side and b-side deletes across a show join', async () => {
  const one = makeLinkedPdf('BT /F1 10 Tf 1 0 0 1 72 700 Tm (foo bar baz) Tj ET\n');
  const out1 = await rewrite(one, [wordEdit(one, 'foo', 'bar', '')]);
  const w1 = lineWordsOf(out1, 'foo');
  assert.deepEqual(w1.map(w => w.t), ['foo', 'baz']);
  assertNoOverlap(w1, 'Tj delete');
  assert.match(pageContent(out1), /\[[^\]]*\(foo\)?[^\]]*-?\d[^\]]*\]TJ/, 'the hole is a numeric TJ adjustment');
  assert.ok(pageFontNames(out1).every(n => n === 'F1' || n === 'F2'), 'no fallback font');

  const chain = 'BT /F1 10 Tf 1 0 0 1 72 700 Tm [(one)-278(two)-278]TJ 1 0 0 rg [(red)-278(three)]TJ 0 g [-278(four)]TJ ET\n';
  const src = makeLinkedPdf(chain);
  const before = lineWordsOf(src, 'one');
  const colors = (words) => Object.fromEntries(words.map(w => [w.t, w.chars[0].color.join(',')]));
  for (const [word, kept] of [['two', ['one', 'red', 'three', 'four']], ['red', ['one', 'two', 'three', 'four']], ['three', ['one', 'two', 'red', 'four']]]) {
    const out = await rewrite(src, [wordEdit(src, 'one', word, '')]);
    const after = lineWordsOf(out, 'one');
    assert.deepEqual(after.map(w => w.t), kept, 'delete ' + word);
    assertNoOverlap(after, 'delete ' + word);
    const c = colors(after);
    if (c.red) assert.equal(c.red, '1,0,0', 'red stays red after deleting ' + word);
    if (c.three) assert.equal(c.three, '1,0,0');
    assert.equal(c.four, '0,0,0', 'four stays black after deleting ' + word);
    assert.ok(Math.abs(after[0].x0 - before[0].x0) < 0.5);
  }
});

test('B1 vanished green [(11)]TJ with a simultaneous earlier edit: no overlap, green kept, links kept and shifted', async () => {
  const {pdf: src} = citationPdf();
  const linksBefore = pageLinkInfo(src);
  const single = await rewrite(src, [wordEdit(src, 'TNT', 'original', 'prior')]);
  const sw = lineWordsOf(single, 'TNT');
  assert.deepEqual(sw.map(w => w.t), ['prior', 'TNT-S', '[11]', 'and', 'Swin-T', '[22].', 'For', 'COCO', 'detec-']);
  assert.ok(Math.abs(sw[8].x1 - lineWordsOf(src, 'TNT')[8].x1) < 0.5, 'right edge kept');
  assert.ok(Math.abs(sw[1].x0 - sw[0].x1 - 5.33) < 0.6, 'gap after prior ' + (sw[1].x0 - sw[0].x1));
  assertLinksFollow(linksBefore, pageLinkInfo(single), src, single, [['cite.tnt', '[11]', '[11]'], ['cite.liu2021swin', '[22].', '[22].']]);

  const out = await rewrite(src, [wordEdit(src, 'TNT', 'original', 'prior'), partEdit(src, 'TNT', '[11]', 1, 3, '12')]);
  const words = lineWordsOf(out, 'TNT');
  assert.equal(words.map(w => w.t).join(' '), 'prior TNT-S [12] and Swin-T [22]. For COCO detec-');
  assertNoOverlap(words, 'simultaneous');
  const cite = words[2].chars;
  assert.deepEqual(cite.map(c => c.color.join(',')), ['0,0,0', '0,1,0', '0,1,0', '0,0,0'], 'only 12 is green');
  assert.ok(cite[3].x0 >= cite[2].x1 - 0.1, '] does not overlap 12');
  const linksAfter = pageLinkInfo(out);
  assert.equal(linksAfter.length, linksBefore.length, 'link annotations preserved');
  assertLinksFollow(linksBefore, linksAfter, src, out, [['cite.tnt', '[11]', '[12]'], ['cite.liu2021swin', '[22].', '[22].']]);
  assert.match(await pdfOracle.extractText(out, 0), /prior TNT-S \[12\] and Swin-T \[22\]\. For COCO detec-/);
});

test('B1 deleting a linked citation number drops its link like MuPDF redaction does', async () => {
  const {pdf: src} = citationPdf();
  const out = await rewrite(src, [partEdit(src, 'TNT', '[11]', 1, 3, '')]);
  assert.deepEqual(pageLinkInfo(out).map(l => l.dest), ['cite.liu2021swin']);
});

/* Two ragged lines; "later" carries a link with QuadPoints and an indirect /Rect. */
function linkedRaggedPdf(opts = {}) {
  const content = 'BT /F1 10 Tf 1 0 0 1 72 700 Tm [(short)-278(text)-278(then)-278(later)-278(words)]TJ 1 0 0 1 72 688 Tm [(and)-278(a)-278(second)-278(line)-278(that)-278(runs)-278(much)-278(longer)]TJ ET\n';
  const [x0, y0, x1, y1] = wordBox(makeLinkedPdf(content, opts), 'short', 'later');
  return makeLinkedPdf(content, {...opts, links: [{rect: [x0, y0, x1, y1], quads: [x0, y1, x1, y1, x0, y0, x1, y0], dest: 'sec.later', indirectRect: true}]});
}

for (const [label, opts] of [['unrotated', {}], ['/Rotate 90', {rotate: 90}]]) {
  test('B2 ' + label + ': a /Link with indirect /Rect and QuadPoints moves with the words after a shorter edit', async () => {
    const src = linkedRaggedPdf(opts);
    const [l0] = pageLinkInfo(src);
    const out = await rewrite(src, [wordEdit(src, 'short', 'text', 'tx')]);
    const [l1] = pageLinkInfo(out);
    const [ax, ay] = wordBox(src, 'short', 'later');
    const [bx, by] = wordBox(out, 'short', 'later');
    const dx = bx - ax;
    assert.ok(Math.abs(by - ay) < 0.05 && dx < -1, 'later moved left in PDF space by ' + dx.toFixed(2));
    assert.equal(l1.dest, 'sec.later');
    assert.ok(Math.abs(l1.rect[0] - l0.rect[0] - dx) < 0.2 && Math.abs(l1.rect[2] - l0.rect[2] - dx) < 0.2, 'rect shifted');
    assert.deepEqual([l1.rect[1], l1.rect[3]], [l0.rect[1], l0.rect[3]]);
    for (let k = 0; k < 8; k++) assert.ok(Math.abs(l1.quads[k] - l0.quads[k] - (k % 2 ? 0 : dx)) < 0.2, 'quad point ' + k);
  });
}

/* A justified two-line paragraph (the second line reversed) with gaps of gap pt, optionally led by a Helvetica show. */
function tightPdf(words, {font = 'F1', tz = 100, size = 10, gap = 2, lead = null} = {}) {
  const unit = size * tz / 100 / 1000;
  const tj = (ws) => '[' + ws.map(w => '(' + w + ')').join(' -' + (gap / unit).toFixed(3) + ' ') + ']TJ';
  const head = lead ? '/F1 ' + size + ' Tf 100 Tz [(' + lead + ') -' + (gap / (size / 1000)).toFixed(3) + ']TJ ' : '';
  const line = (ws) => head + '/' + font + ' ' + size + ' Tf ' + tz + ' Tz ' + tj(ws);
  return makeLinkedPdf('BT 1 0 0 1 72 700 Tm ' + line(words) + ' 1 0 0 1 72 688 Tm ' + line([...words].reverse()) + ' ET\n');
}

test('B3 strictFit: a replacement wider than gap compression plus tracking is reported as edit_overflow', async () => {
  const src = tightPdf(['one', 'two', 'three', 'four']);
  await assert.rejects(rewrite(src, [wordEdit(src, 'one two', 'two', 'twentytwo')], {strictFit: true}), e => e.code === 'edit_overflow');
});

test('B3 one-glyph widening i -> w has no tracking capacity and never emits NaN', async () => {
  const src = tightPdf(['a', 'i', 'b', 'c']);
  const out = await rewrite(src, [wordEdit(src, 'a i', 'i', 'w')]);
  assert.doesNotMatch(pageContent(out), /NaN|Infinity|null/);
  // no gap or tracking room: without strictFit the glyph is drawn in its old slot
  assert.equal(lineWordsOf(out, 'a').flatMap(w => w.chars).map(c => c.c).join(''), 'awbc');
  await assert.rejects(rewrite(src, [wordEdit(src, 'a i', 'i', 'wwwww')], {strictFit: true}), e => e.code === 'edit_overflow');
  // with room in the gaps the single glyph widens inline without tracking
  const roomy = tightPdf(['a', 'i', 'b', 'c'], {gap: 6});
  const wide = await rewrite(roomy, [wordEdit(roomy, 'a i', 'i', 'w')], {strictFit: true});
  assert.doesNotMatch(pageContent(wide), /NaN|Infinity|null/);
  assert.equal(lineWordsOf(wide, 'a w').map(w => w.t).join(' '), 'a w b c');
});

/* Numbers between single-glyph strings of the new word are tracking, in 1/1000 text space units. */
function trackingUnits(content, word, hex = null) {
  const glyphs = hex || [...word].map(ch => '\\(' + ch + '\\)');
  const re = new RegExp(glyphs.join('\\s*(-?[\\d.]+)\\s*'), 'i');
  const m = content.match(re);
  return m ? m.slice(1).map(Number) : null;
}

test('B3 tracking stays within 0.010 em in a 90% Tz Times show next to a Helvetica show', async () => {
  const T = new mupdf.Font('Times-Roman');
  const pick = 'gammas';
  const extra = (fontUnits(T, pick) - fontUnits(T, 'gamma')) * 10 * 0.9 / 1000;
  // five gaps compress by 0.30 of their width; the rest needs half the tracking capacity
  const gap = (extra - 0.5 * 0.010 * 10 * 0.9 * (pick.length - 1)) / (5 * 0.3);
  const src = tightPdf(['alpha', 'beta', 'gamma', 'delta', 'kappa'], {font: 'F2', tz: 90, gap, lead: 'Lead'});
  const out = await rewrite(src, [wordEdit(src, 'alpha beta', 'gamma', pick)], {strictFit: true});
  const units = trackingUnits(pageContent(out), pick);
  assert.ok(units && units.length === pick.length - 1, 'per-glyph tracked TJ');
  for (const u of units) assert.ok(u > 0.1 && u <= 10 + 1e-6, 'tracking ' + u + ' within 0.010 em');
  const after = lineWordsOf(out, 'alpha beta');
  const before = lineWordsOf(src, 'alpha beta');
  assert.equal(after.map(w => w.t).join(' '), 'Lead alpha beta gammas delta kappa');
  assert.ok(Math.abs(after[5].x1 - before[5].x1) < 0.3, 'right edge kept');
  assert.equal(after[0].chars[0].font, before[0].chars[0].font, 'Helvetica lead keeps its font');
});

test('B3 appended replacement text resets Tc/Tw/Ts/Tr so an outer 1 Tc does not leak', async () => {
  const src = makeLinkedPdf('1 Tc 2 Tw BT /F1 10 Tf 1 0 0 1 72 700 Tm (alpha beta) Tj ET\n');
  const out = await rewrite(src, [wordEdit(src, 'alpha', 'beta', 'gamma')]);
  const content = pageContent(out);
  assert.match(content, /BT 0 Tc 0 Tw 0 Ts 0 Tr/);
  const [, tz, size] = content.match(/0 Tc 0 Tw 0 Ts 0 Tr\n[^\n]*?([\d.]+) Tz [^\n]*\/F1 ([\d.]+) Tf \(gamma\) Tj/).map(Number);
  const g = lineWordsOf(out, 'gamma').find(w => w.t === 'gamma').chars;
  const natural = (ch) => fontUnits(HELV, ch) * size * tz / 100 / 1000;
  for (let i = 1; i < g.length; i++) assert.ok(Math.abs(g[i].x0 - g[i - 1].x0 - natural(g[i - 1].c)) < 0.05, 'no extra char spacing after ' + g[i - 1].c);
});

/* ---- Type0 / Identity-H source fonts ---- */

const cidOf = (font, ch) => font.encodeCharacter(ch.codePointAt(0));
const GLYPH_SET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789 ';

/* /W with alternating c [w] and c c w entries for every glyph of GLYPH_SET. */
function mixedWidths(doc, fontObj, font) {
  const desc = fontObj.get('DescendantFonts').get(0).resolve();
  const cids = [...new Set([...GLYPH_SET].map(ch => cidOf(font, ch)))].sort((p, q) => p - q);
  const w = doc.newArray();
  cids.forEach((cid, i) => {
    const width = Math.round(font.advanceGlyph(cid, 0) * 1000);
    w.push(cid);
    if (i % 2) { w.push(cid); w.push(width); } else { const one = doc.newArray(); one.push(width); w.push(one); }
  });
  desc.put('W', w);
  desc.put('DW', 1000);
  return desc;
}

function identityGidStream(doc, count, zeroCid = -1) {
  const bytes = new Uint8Array(count * 2);
  for (let c = 0; c < count; c++) if (c !== zeroCid) { bytes[2 * c] = c >> 8; bytes[2 * c + 1] = c & 255; }
  return doc.addStream(bytes, doc.newDictionary());
}

const TYPE0_VARIANTS = [
  ['CIDFontType0 /W mixed', {noto: false, tweak: (doc, f, font) => mixedWidths(doc, f, font)}],
  ['CIDFontType2 /Identity', {noto: true, tweak: (doc, f, font) => mixedWidths(doc, f, font).put('CIDToGIDMap', doc.newName('Identity'))}],
  ['CIDFontType2 CIDToGIDMap stream', {noto: true, tweak: (doc, f, font) => mixedWidths(doc, f, font).put('CIDToGIDMap', identityGidStream(doc, 4096))}],
];

const type0Font = (noto) => (noto ? NOTO : new mupdf.Font('Times-Roman'));
const type0Units = (noto, s) => fontUnits(type0Font(noto), s);

/* Justified two lines of Type0 text (the second reversed) with gap pt between words. */
const type0Paragraph = (words, opts, gap = 3) => makeType0Pdf([[72, 700, words, gap * 100], [72, 688, [...words].reverse(), gap * 100]], opts);

const textOf = (pdf) => { const d = mupdf.Document.openDocument(pdf, 'application/pdf'); try { return d.loadPage(0).toStructuredText().asText().replace(/\s+/g, ' ').trim(); } finally { d.destroy(); } };

for (const [label, opts] of TYPE0_VARIANTS) {
  test('B5 ' + label + ': inline 2-byte rewrite redistributes gaps and keeps the right edge', async () => {
    const words = ['Alpha', 'beta', 'gamma', 'delta'];
    const src = type0Paragraph(words, opts);
    const before = lineWordsOf(src, 'Alpha beta');
    const out = await rewrite(src, [wordEdit(src, 'Alpha beta', 'beta', 'bet'), wordEdit(src, 'Alpha beta', 'delta', 'deltas')], {strictFit: true});
    const after = lineWordsOf(out, 'Alpha bet');
    assert.equal(after.map(w => w.t).join(' '), 'Alpha bet gamma deltas');
    assertNoOverlap(after, label);
    assert.ok(Math.abs(after[3].x1 - before[3].x1) < 0.3, 'right edge kept ' + after[3].x1 + ' vs ' + before[3].x1);
    assert.deepEqual(pageFontNames(out), ['F1'], 'source Type0 font only');
    assert.match(pageContent(out), /<[0-9a-f]{12}>/, 'bet as 2-byte hex codes');
  });

  test('B5 ' + label + ': 2-byte tracking stays within 0.010 em', async () => {
    const words = ['Alpha', 'beta', 'gamma', 'delta'];
    const font = type0Font(opts.noto);
    const pick = 'gammas';
    const extra = (type0Units(opts.noto, pick) - type0Units(opts.noto, 'gamma')) / 100;
    const gap = (extra - 0.5 * 0.1 * (pick.length - 1)) / (3 * 0.3);
    const src = makeType0Pdf([[72, 700, words, gap * 100], [72, 688, [...words].reverse(), gap * 100]], opts);
    const out = await rewrite(src, [wordEdit(src, 'Alpha beta', 'gamma', pick)], {strictFit: true});
    const hex = [...pick].map(ch => '<' + cidOf(font, ch).toString(16).padStart(4, '0') + '>');
    const units = trackingUnits(pageContent(out), pick, hex);
    assert.ok(units && units.length === pick.length - 1, 'per-glyph tracked hex TJ');
    for (const u of units) assert.ok(u > 0.1 && u <= 10 + 1e-6, 'tracking ' + u);
    assert.equal(lineWordsOf(out, 'Alpha beta').map(w => w.t).join(' '), 'Alpha beta gammas delta');
  });

  test('B5 ' + label + ': sole-text page keeps the source font for same-length and multi-word numerics', async () => {
    const src = makeType0Pdf([[72, 700, ['1234'], 0]], opts);
    const out = await rewrite(src, [wordEdit(src, '1234', '1234', '4321')]);
    assert.equal(textOf(out), '4321');
    assert.deepEqual(pageFontNames(out), ['F1'], 'redaction-dropped resource re-attached');
    const wide = makeType0Pdf([[72, 700, ['123456'], 0]], opts);
    const spaced = await rewrite(wide, [wordEdit(wide, '123456', '123456', '43 21')]);
    assert.deepEqual(pageFontNames(spaced), ['F1'], 'multi-word numeric stays in the source font');
    assert.doesNotMatch(pageContent(spaced), /null/);
    assert.equal(textOf(spaced), '43 21');
    const result = await prepare({file: {name: 'n.pdf', bytes: src}, edits: [{id: 'n', pageIndex: 0, before: '1234', after: '4321'}]});
    assert.equal(result.verification.edits[0].fontSubstituted, false);
    assert.equal(result.verification.edits[0].encoding, 'source-font');
    const prepared = new Uint8Array(await result.file.arrayBuffer());
    assert.equal(textOf(prepared), '4321');
    assert.deepEqual(pageFontNames(prepared), ['F1']);
  });
}

test('B5 spaceless Type0 font: 123456 -> 43 21 draws two words with a -250 TJ gap', async () => {
  const digitsOnly = (doc, f, font) => {
    const entries = [...'0123456789'].map(ch => '<' + cidOf(font, ch).toString(16).padStart(4, '0') + '> <' + ch.codePointAt(0).toString(16).padStart(4, '0') + '>');
    const cmap = '/CIDInit /ProcSet findresource begin 12 dict begin begincmap\n1 begincodespacerange\n<0000> <FFFF>\nendcodespacerange\n'
      + entries.length + ' beginbfchar\n' + entries.join('\n') + '\nendbfchar\nendcmap CMapName currentdict /CMap defineresource pop end end\n';
    f.put('ToUnicode', doc.addStream(cmap, doc.newDictionary()));
  };
  const src = makeType0Pdf([[72, 700, ['123456'], 0]], {tweak: digitsOnly});
  const out = await rewrite(src, [wordEdit(src, '123456', '123456', '43 21')]);
  assert.deepEqual(pageFontNames(out), ['F1']);
  const T = new mupdf.Font('Times-Roman');
  const hex = (s) => '<' + [...s].map(ch => cidOf(T, ch).toString(16).padStart(4, '0')).join('') + '>';
  assert.ok(pageContent(out).includes('[' + hex('43') + ' -250 ' + hex('21') + '] TJ'), 'words joined by -250, no space glyph');
  const words = lineWordsOf(out, '43');
  assert.equal(words.map(w => w.t).join(' '), '43 21');
  for (const w of words) assert.ok(inkIn(out, wordBox(out, '43', w.t, true)) > 0, w.t + ' has ink');
});

test('B4 subset CIDFontType0: missing glyphs fall back, present glyphs stay native, all with ink', async () => {
  const ab = makeType0Pdf([[72, 700, ['AB'], 0]], {subset: true});
  const z = await rewrite(ab, [wordEdit(ab, 'AB', 'AB', 'Z')]);
  assert.ok(pageFontNames(z).length > 1, 'Z is not in the AB subset: fallback font');
  assert.ok(inkIn(z, wordBox(z, 'Z', 'Z', true)) > 0, 'fallback Z has ink');

  const az = makeType0Pdf([[72, 700, ['AZ'], 0]], {subset: true});
  const zz = await rewrite(az, [partEdit(az, 'AZ', 'AZ', 0, 1, 'Z')]);
  assert.deepEqual(pageFontNames(zz), ['F1'], 'Z is drawn by the page: native');
  assert.equal(textOf(zz).replace(/\s/g, ''), 'ZZ');
  const firstZ = lineWordsOf(zz, 'Z')[0].chars[0];
  assert.ok(inkIn(zz, firstZ.disp) > 0, 'native Z has ink');

  const fi = makeType0Pdf([[72, 700, ['\ufb01A'], 0]], {subset: true});
  const fiWord = lineWordsOf(fi, 'A')[0].t;
  const fa = await rewrite(fi, [wordEdit(fi, 'A', fiWord, 'fA')]);
  assert.ok(pageFontNames(fa).length > 1, 'only the fi ligature is in the subset, not f');
  assert.equal(textOf(fa), 'fA');
  assert.ok(inkIn(fa, wordBox(fa, 'fA', 'fA', true)) > 0);
});

test('B4 CIDFontType2 with CIDToGIDMap sending the needed CID to gid 0 falls back', async () => {
  const src = makeType0Pdf([[72, 700, ['AB'], 0]], {noto: true, tweak: (doc, f, font) => mixedWidths(doc, f, font).put('CIDToGIDMap', identityGidStream(doc, 4096, cidOf(font, 'Z')))});
  const out = await rewrite(src, [wordEdit(src, 'AB', 'AB', 'BZ')]);
  assert.ok(pageFontNames(out).length > 1, 'gid 0 is .notdef: fallback font');
  assert.equal(textOf(out), 'BZ');
  assert.ok(inkIn(out, wordBox(out, 'BZ', 'BZ', true)) > 0);
});

test('B6 2-byte ToUnicode bfrange array indexes a non-BMP target before <0042>', async () => {
  const cmap = '/CIDInit /ProcSet findresource begin 12 dict begin begincmap\n1 begincodespacerange\n<0000> <FFFF>\nendcodespacerange\n'
    + '1 beginbfrange\n<0010> <0011> [<D840DC3E> <0042>]\nendbfrange\n1 beginbfchar\n<0012> <0043>\nendbfchar\nendcmap CMapName currentdict /CMap defineresource pop end end\n';
  const map = parseToUnicode2Byte(cmap);
  assert.equal(map.codeToCp.get(0x11), 0x42);
  assert.equal(map.cpToCode.get(0x42), 0x11);
  assert.equal(map.cpToCode.get(0x43), 0x12);
  assert.notEqual(map.codeToCp.get(0x10), 0x42);
  assert.equal(map.cpToCode.has(0x2003e), false, 'non-BMP target is not encodable');
  assert.equal(parseToUnicode2Byte(cmap.replace('<0010> <0011> [<D840DC3E> <0042>]', '<0010> <0012> [<D840DC3E> <0042>]')), null, 'array length must match the range');
  assert.equal(parseToUnicode2Byte(cmap.replace('1 begincodespacerange\n<0000> <FFFF>', '1 begincodespacerange\n<00> <FF>')), null, '1-byte codespace');
  assert.equal(parseToUnicode2Byte(cmap.replace('<0012> <0043>', '<0012> <D800>')), null, 'lone surrogate');

  const noto = (tweakToUnicode) => makeType0Pdf([[72, 700, ['BC'], 0]], {noto: true, tweak: (doc, f, font) => {
    const b = cidOf(font, 'B');
    const h = (n) => '<' + n.toString(16).padStart(4, '0') + '>';
    const text = tweakToUnicode(b, h);
    f.put('ToUnicode', doc.addStream(text, doc.newDictionary()));
  }});
  const src = noto((b, h) => cmap.replace('<0010> <0011> [<D840DC3E> <0042>]', h(b - 1) + ' ' + h(b) + ' [<D840DC3E> <0042>]').replace('<0012> <0043>', h(b + 1) + ' <0043>'));
  assert.equal(textOf(src), 'BC');
  const out = await rewrite(src, [wordEdit(src, 'BC', 'BC', 'CB')]);
  assert.deepEqual(pageFontNames(out), ['F1'], 'B and C encode through the array slot');
  assert.equal(textOf(out), 'CB');
});

test('B6 non-Identity-H, non-embedded and ambiguous Type0 fonts fall back', async () => {
  const customCMap = (doc, f) => {
    const cm = '/CIDInit /ProcSet findresource begin 12 dict begin begincmap /CMapName /Custom def 1 begincodespacerange <0000> <FFFF> endcodespacerange 1 begincidrange <0000> <FFFF> 0 endcidrange endcmap CMapName currentdict /CMap defineresource pop end end';
    const dict = doc.newDictionary();
    dict.put('Type', doc.newName('CMap'));
    dict.put('CMapName', doc.newName('Custom'));
    f.put('Encoding', doc.addStream(cm, dict));
  };
  const notEmbedded = (doc, f) => f.get('DescendantFonts').get(0).resolve().get('FontDescriptor').resolve().delete('FontFile2');
  const twoObjects = () => {
    const doc = new mupdf.PDFDocument();
    const ref = doc.addFont(NOTO);
    const hex = (t) => '<' + [...t].map(ch => cidOf(NOTO, ch).toString(16).padStart(4, '0')).join('') + '>';
    doc.insertPage(-1, doc.addPage([0, 0, 612, 792], 0, {Font: {F1: ref, F2: doc.addObject(ref.resolve())}},
      'BT /F1 10 Tf 1 0 0 1 72 700 Tm [' + hex('Alpha') + ']TJ /F2 10 Tf 1 0 0 1 72 680 Tm [' + hex('beta') + ']TJ ET\n'));
    return savePdf(doc);
  };
  for (const [label, src] of [
    ['custom CMap encoding', makeType0Pdf([[72, 700, ['Alpha'], 0]], {noto: true, tweak: customCMap})],
    ['not embedded', makeType0Pdf([[72, 700, ['Alpha'], 0]], {noto: true, tweak: notEmbedded})],
    ['two font objects with one BaseFont', twoObjects()],
  ]) {
    const out = await rewrite(src, [wordEdit(src, 'Alpha', 'Alpha', 'Omega')]);
    assert.ok(pageFontNames(out).some(n => n !== 'F1' && n !== 'F2'), label + ': fallback font');
    assert.match(textOf(out), /Omega/, label);
  }
});
