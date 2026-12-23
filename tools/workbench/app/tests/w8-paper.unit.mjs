// Unit & integration tests for app/dist/w8-paper.js (window.FalsifyW8Paper)
// Uses real vendored MuPDF (blind-pdf.mjs + browser-pdf.mjs), real booth-edits.js,
// and synthetic PDFs only (no network mutations).
import {test} from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {fileURLToPath} from 'node:url';
import vm from 'node:vm';
import * as mupdf from '../dist/browser-pdf-vendor/mupdf.js';
import * as blindMod from '../dist/blind-pdf.mjs';
import * as browserPdfMod from '../dist/browser-pdf.mjs';

const w8Source = await readFile(fileURLToPath(new URL('../dist/w8-paper.js', import.meta.url)), 'utf8');
const boothEditsSource = await readFile(fileURLToPath(new URL('../dist/booth-edits.js', import.meta.url)), 'utf8');
const boothPageEditSource = await readFile(fileURLToPath(new URL('../dist/booth-pageedit.js', import.meta.url)), 'utf8');
const fixturePdfBytes = new Uint8Array(
  await readFile(fileURLToPath(new URL('./fixtures/paragraph-audit-synthetic.pdf', import.meta.url)))
);

const sha256 = bytes => crypto.createHash('sha256').update(bytes).digest('hex');

const MARKER_HEX = '46414c5349465920524544205445414d20545241494e494e4720434f505920207c2020494e54454e54494f4e414c4c5920414c544552454420207c20204e4f54204f524947494e414c';
const MARKER_STREAM = `\nq\nBT\n1 0 0 1 30 17.8 Tm\n/helv 7.1 Tf .55 .25 .14 RG .55 .25 .14 rg [<${MARKER_HEX}>]TJ\nET\nQ\n`;
const BANNER_STREAM = '\nq\n25 13 562 14 re\nh\n.98 .94 .87 rg f\nQ\n';

function makeSyntheticPdf({marked = false, pages = 2, line1 = 'Alpha score 0.85 stays clear'} = {}) {
  const doc = new mupdf.PDFDocument();
  const font = doc.addSimpleFont(new mupdf.Font('Helvetica'));
  for (let i = 0; i < pages; i += 1) {
    const body = i === 0
      ? `BT /helv 12 Tf 72 700 Td (${line1}) Tj 0 -24 Td (Beta metric 0.42 remains fixed) Tj ET`
      : `BT /helv 12 Tf 72 700 Td (Second page summary value 9.10) Tj ET`;
    doc.insertPage(-1, doc.addPage([0, 0, 612, 792], 0, {Font: {helv: font}}, body));
    if (marked) {
      const p = doc.findPage(i);
      const prev = p.get('Contents');
      p.put('Contents', [prev, doc.addStream(BANNER_STREAM, {}), doc.addStream(MARKER_STREAM, {})]);
    }
  }
  const buf = doc.saveToBuffer();
  const bytes = buf.asUint8Array().slice();
  buf.destroy();
  doc.destroy();
  return bytes;
}

function extractPageText(pdfBytes, pageIndex = 0) {
  const doc = mupdf.Document.openDocument(pdfBytes, 'application/pdf');
  try {
    const page = doc.loadPage(pageIndex);
    try {
      const st = page.toStructuredText();
      try { return st.asText(); } finally { st.destroy(); }
    } finally { page.destroy(); }
  } finally { doc.destroy(); }
}

function findWordFractionRect(pdfBytes, pageIndex, needle) {
  const doc = mupdf.Document.openDocument(pdfBytes, 'application/pdf');
  try {
    const page = doc.loadPage(pageIndex);
    try {
      const bounds = page.getBounds();
      const w = bounds[2] - bounds[0];
      const h = bounds[3] - bounds[1];
      const hits = page.search(needle);
      assert.ok(hits.length >= 1, `expected to find "${needle}" on page ${pageIndex + 1}`);
      const q = hits[0][0];
      const minX = Math.min(q[0], q[2], q[4], q[6]);
      const minY = Math.min(q[1], q[3], q[5], q[7]);
      const maxX = Math.max(q[0], q[2], q[4], q[6]);
      const maxY = Math.max(q[1], q[3], q[5], q[7]);
      return {
        x: (minX - bounds[0]) / w,
        y: (minY - bounds[1]) / h,
        w: (maxX - minX) / w,
        h: (maxY - minY) / h,
      };
    } finally { page.destroy(); }
  } finally { doc.destroy(); }
}

function createFakeEnv(opts = {}) {
  const listeners = new Map();
  const events = [];
  let mountedBar = false;
  let stagePageEl = null;

  const doc = {
    readyState: 'complete',
    visibilityState: 'visible',
    documentElement: {dataset: {}},
    body: {append() {}},
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      listeners.get(type)?.delete(fn);
    },
    dispatchEvent(event) {
      events.push(event);
      for (const fn of [...(listeners.get(event.type) || [])]) fn(event);
      return true;
    },
    getElementById(id) {
      if (id === 'paper-file') return fileInput;
      if (id === 'paper-before-stage') return stage;
      if (id === 'booth-pe-bar') return mountedBar ? {id: 'booth-pe-bar'} : null;
      return null;
    },
    createElement(tag) {
      return {tagName: tag.toUpperCase(), click() {}, remove() {}};
    },
  };

  const stage = {
    querySelector(sel) {
      return sel.includes('.paper-page') ? stagePageEl : null;
    },
  };

  let wsSource = null;
  let wsPages = 0;
  let wsPageIndex = null;
  let wsPdfDoc = null;
  let openDelayMs = opts.openDelayMs || 0;

  const fileInputListeners = new Set();
  const fileInput = {
    files: [],
    addEventListener(type, fn) { if (type === 'change') fileInputListeners.add(fn); },
    removeEventListener(type, fn) { if (type === 'change') fileInputListeners.delete(fn); },
    dispatchEvent(event) {
      if (event.type === 'change') {
        for (const fn of [...fileInputListeners]) fn(event);
      }
      return true;
    },
  };

  // Simulate legacy app.js synchronous falsify:document-clear + paper-workspace.js async PDF load.
  let loadCounter = 0;
  fileInput.addEventListener('change', () => {
    const file = fileInput.files && fileInput.files[0];
    if (!file) return;
    // Mimic app.js firing falsify:document-clear synchronously on replace!
    doc.dispatchEvent(new Event('falsify:document-clear'));
    const token = ++loadCounter;
    void (async () => {
      const bytes = new Uint8Array(await file.arrayBuffer());
      const hash = sha256(bytes);
      if (openDelayMs > 0) await new Promise(r => setTimeout(r, openDelayMs));
      if (token !== loadCounter) return;
      let pageCount;
      try {
        const d = mupdf.Document.openDocument(bytes, 'application/pdf');
        pageCount = d.countPages();
        d.destroy();
      } catch {
        doc.dispatchEvent(new CustomEvent('falsify:paper-workspace-pdf-error', {
          detail: {file, fileHash: hash, code: 'pdf_corrupt', name: 'InvalidPDFException'},
        }));
        return;
      }
      wsSource = {file, fileHash: hash, segments: []};
      wsPages = pageCount;
      wsPageIndex = 0;
      wsPdfDoc = {numPages: pageCount};
      stagePageEl = {className: 'paper-page'};
      doc.dispatchEvent(new CustomEvent('falsify:paper-workspace-source', {detail: {fileHash: hash, name: file.name}}));
      doc.dispatchEvent(new CustomEvent('falsify:paper-workspace-pdf', {detail: {fileHash: hash, file, pages: pageCount}}));
      doc.dispatchEvent(new CustomEvent('falsify:paper-workspace-page', {detail: {fileHash: hash, pageIndex: 0, page: 1, pages: pageCount}}));
    })();
  });

  const workspace = {
    getSource: () => wsSource,
    getPdfDoc: () => wsPdfDoc,
    getPageCount: () => wsPages,
    getPageIndex: () => wsPageIndex,
    getEditSnapshot: () => (opts.wsSnapshot ? opts.wsSnapshot() : null),
    getCurrentOutput: () => (opts.currentOutput ? opts.currentOutput() : null),
    showPage(n) {
      if (!wsSource || n < 1 || n > wsPages) return false;
      wsPageIndex = n - 1;
      stagePageEl = {className: 'paper-page', page: n};
      queueMicrotask(() => {
        doc.dispatchEvent(new CustomEvent('falsify:paper-workspace-page', {
          detail: {fileHash: wsSource.fileHash, pageIndex: n - 1, page: n, pages: wsPages},
        }));
      });
      return true;
    },
  };

  // Load real FalsifyBoothEdits in an isolated VM context.
  const boothCtx = vm.createContext({console});
  vm.runInContext(boothEditsSource, boothCtx, {filename: 'booth-edits.js'});
  const boothEdits = boothCtx.FalsifyBoothEdits;

  const storageMap = opts.storageMap || new Map();
  const storage = {
    getItem: k => (storageMap.has(k) ? storageMap.get(k) : null),
    setItem: (k, v) => { storageMap.set(k, String(v)); },
    removeItem: k => { storageMap.delete(k); },
  };
  const blobMap = opts.blobMap || new Map();
  const sourceBlobs = opts.sourceBlobs || {
    get: async k => blobMap.get(k),
    put: async (k, v) => { blobMap.set(k, v); },
    delete: async k => { blobMap.delete(k); },
  };

  let blindCalls = 0;
  let rewriteCalls = 0;
  const blindPdf = {
    warm() {},
    async prepare(req) {
      blindCalls += 1;
      return blindMod.prepare(req);
    },
  };
  const browserPdf = {
    warm: async () => true,
    async rewrite(bytes, edits) {
      rewriteCalls += 1;
      if (opts.onBeforeRewrite) await opts.onBeforeRewrite(rewriteCalls, edits);
      return browserPdfMod.rewrite(bytes, edits);
    },
  };

  const pageEdit = {
    mount(targetDoc, mountOpts) {
      if (mountOpts?.force || targetDoc.documentElement.dataset.boothStep === 'edit') {
        mountedBar = true;
        return true;
      }
      return false;
    },
  };

  const downloads = [];
  const w8Ctx = vm.createContext({
    console, setTimeout, clearTimeout, File, Blob, Uint8Array, ArrayBuffer,
    Event, CustomEvent, crypto, URL, TextEncoder, TextDecoder,
  });
  vm.runInContext(w8Source, w8Ctx, {filename: 'w8-paper.js'});

  const adapter = w8Ctx.FalsifyW8Paper.create({
    root: {
      document: doc,
      crypto,
      URL,
      Event,
      CustomEvent,
      setTimeout,
      clearTimeout,
      addEventListener() {},
      removeEventListener() {},
    },
    document: doc,
    workspace,
    boothEdits,
    pageEdit,
    blindPdf: opts.blindPdf === undefined ? blindPdf : opts.blindPdf,
    browserPdf: opts.browserPdf === undefined ? browserPdf : opts.browserPdf,
    paragraphPdf: opts.paragraphPdf,
    storage,
    sourceBlobs,
    now: opts.now || (() => Date.now()),
    triggerDownload(file, art) { downloads.push({file, art}); },
  });

  return {
    adapter,
    doc,
    boothEdits,
    events,
    downloads,
    storageMap,
    blobMap,
    getCounts: () => ({blindCalls, rewriteCalls}),
  };
}

test('direct BLUE unchanged PDF runs blind-pdf and preserves clean bytes and SHA-256', async () => {
  const env = createFakeEnv();
  const file = new File([fixturePdfBytes], 'audit.pdf', {type: 'application/pdf'});
  const opened = await env.adapter.open(file);

  assert.equal(opened.ready, true);
  assert.equal(opened.fileHash, sha256(fixturePdfBytes));
  assert.equal(opened.page, 1);
  assert.equal(opened.pageCount, 2);
  assert.equal(opened.revision, 0);
  assert.equal(opened.editCount, 0);
  assert.equal(opened.editorMounted, true);
  assert.equal(env.doc.documentElement.dataset.boothStep, 'edit');

  const art = await env.adapter.artifact();
  assert.equal(env.getCounts().blindCalls, 1, 'must always run blind-pdf on user files');
  assert.equal(env.getCounts().rewriteCalls, 0, 'unchanged PDF skips rewrite');
  assert.equal(art.sha256, sha256(fixturePdfBytes));
  assert.equal(art.sourceSha256, sha256(fixturePdfBytes));
  assert.equal(art.revision, 0);
  assert.equal(art.editCount, 0);
  assert.equal(art.changed, false);

  const reasons = env.events
    .filter(e => e.type === 'falsify:w8-paper-change')
    .map(e => e.detail.reason);
  assert.deepEqual(reasons, ['loading', 'ready', 'artifact']);
  env.adapter.dispose();
});

test('arbitrary user PDF with RED training marker is always stripped even on direct BLUE unchanged path', async () => {
  const markedBytes = makeSyntheticPdf({marked: true, pages: 2});
  assert.match(extractPageText(markedBytes, 0), /FALSIFY RED TEAM TRAINING COPY/);

  const env = createFakeEnv();
  await env.adapter.open(new File([markedBytes], 'arxiv-2309.15217.pdf', {type: 'application/pdf'}));
  const art = await env.adapter.artifact();

  assert.equal(art.editCount, 0);
  assert.equal(art.changed, true);
  assert.equal(art.blinding.changed, true);
  assert.equal(art.blinding.removed.length, 2);
  assert.notEqual(art.sha256, sha256(markedBytes));

  const outBytes = new Uint8Array(await art.file.arrayBuffer());
  assert.equal(sha256(outBytes), art.sha256);
  for (let p = 0; p < 2; p += 1) {
    assert.doesNotMatch(extractPageText(outBytes, p), /FALSIFY RED TEAM/);
  }
  assert.match(extractPageText(outBytes, 0), /Alpha score 0\.85 stays clear/);
  env.adapter.dispose();
});

test('committed edits export blind rewritten PDF and download matches artifact byte-for-byte', async () => {
  const markedBytes = makeSyntheticPdf({marked: true, pages: 2});
  const rect = findWordFractionRect(markedBytes, 0, '0.85');
  const env = createFakeEnv();

  await env.adapter.open(new File([markedBytes], 'study.pdf', {type: 'application/pdf'}));
  env.boothEdits.add({
    pageIndex: 0,
    rects: [rect],
    originalText: '0.85',
    newText: '0.19',
    source: 'tap',
  });

  const st = env.adapter.state();
  assert.equal(st.revision, 1);
  assert.equal(st.editCount, 1);

  const art1 = await env.adapter.artifact();
  const downloaded = await env.adapter.download();
  assert.equal(downloaded.sha256, art1.sha256);
  assert.equal(downloaded.revision, 1);
  assert.equal(env.getCounts().rewriteCalls, 1, 'cached artifact reused for download');
  assert.equal(env.downloads.length, 1);
  assert.equal(env.downloads[0].file.name, 'study-edited.pdf');

  const outBytes = new Uint8Array(await art1.file.arrayBuffer());
  const dlBytes = new Uint8Array(await env.downloads[0].file.arrayBuffer());
  assert.deepEqual(dlBytes, outBytes);

  const page0Text = extractPageText(outBytes, 0);
  assert.match(page0Text, /0\.19/);
  assert.doesNotMatch(page0Text, /0\.85/);
  assert.doesNotMatch(page0Text, /FALSIFY RED TEAM/);
  env.adapter.dispose();
});

test('rapid edits during in-flight export rebuild automatically so callers never get stale bytes', async () => {
  const cleanBytes = makeSyntheticPdf({marked: false, pages: 1});
  const rect1 = findWordFractionRect(cleanBytes, 0, '0.85');
  const rect2 = findWordFractionRect(cleanBytes, 0, '0.42');

  let releaseFirstRewrite;
  const firstRewriteStarted = new Promise(resolve => { releaseFirstRewrite = resolve; });
  let unblockFirstRewrite;
  const holdFirstRewrite = new Promise(resolve => { unblockFirstRewrite = resolve; });

  const env = createFakeEnv({
    async onBeforeRewrite(callNo) {
      if (callNo === 1) {
        releaseFirstRewrite();
        await holdFirstRewrite;
      }
    },
  });

  await env.adapter.open(new File([cleanBytes], 'race.pdf', {type: 'application/pdf'}));
  env.boothEdits.add({pageIndex: 0, rects: [rect1], originalText: '0.85', newText: '0.11', source: 'tap'});

  // Start artifact build at revision 1.
  const p1 = env.adapter.artifact();
  await firstRewriteStarted;

  // Commit edit #2 (revision 2) while rewrite #1 is still running, then call artifact() again.
  env.boothEdits.add({pageIndex: 0, rects: [rect2], originalText: '0.42', newText: '0.99', source: 'tap'});
  const p2 = env.adapter.artifact();
  unblockFirstRewrite();

  const [a1, a2] = await Promise.all([p1, p2]);
  assert.equal(a1.sha256, a2.sha256, 'both callers receive the exact same latest stable bytes');
  assert.equal(a1.revision, 2);
  assert.equal(a2.revision, 2);
  assert.equal(a1.editCount, 2);

  const outBytes = new Uint8Array(await a1.file.arrayBuffer());
  const text = extractPageText(outBytes, 0);
  assert.match(text, /0\.11/);
  assert.match(text, /0\.99/);
  assert.doesNotMatch(text, /0\.85/);
  assert.doesNotMatch(text, /0\.42/);

  // Subsequent edit after resolution leaves previous artifact immutable.
  env.boothEdits.add({pageIndex: 0, rects: [rect1], originalText: '0.85', newText: '0.77', source: 'tap'});
  const a3 = await env.adapter.artifact();
  assert.notEqual(a3.sha256, a1.sha256);
  assert.equal(sha256(new Uint8Array(await a1.file.arrayBuffer())), a1.sha256);
  assert.match(extractPageText(new Uint8Array(await a3.file.arrayBuffer()), 0), /0\.77/);
  env.adapter.dispose();
});

test('rapid open() supersedes earlier load and switching source rejects stale in-flight artifact()', async () => {
  const pdf1 = makeSyntheticPdf({line1: 'First document 1.11'});
  const pdf2 = makeSyntheticPdf({line1: 'Second document 2.22'});
  const env = createFakeEnv({openDelayMs: 25});

  const p1 = env.adapter.open(new File([pdf1], 'first.pdf', {type: 'application/pdf'}));
  const p2 = env.adapter.open(new File([pdf2], 'second.pdf', {type: 'application/pdf'}));

  await assert.rejects(p1, err => err.code === 'superseded');
  const st = await p2;
  assert.equal(st.fileHash, sha256(pdf2));
  assert.equal(st.name, 'second.pdf');
  env.adapter.dispose();
});

test('automatic local persistence and resume() restore source PDF, edits, and last page', async () => {
  const pdfBytes = makeSyntheticPdf({marked: false, pages: 2});
  const rect = findWordFractionRect(pdfBytes, 1, '9.10');
  const storageMap = new Map();
  const blobMap = new Map();
  let clock = 1_700_000_000_000;

  const env1 = createFakeEnv({storageMap, blobMap, now: () => clock});
  await env1.adapter.open(new File([pdfBytes], 'persisted.pdf', {type: 'application/pdf'}));
  assert.equal(await env1.adapter.goToPage(2), true);
  env1.boothEdits.add({pageIndex: 1, rects: [rect], originalText: '9.10', newText: '3.14', source: 'tap'});
  const artBeforeReload = await env1.adapter.artifact();
  assert.equal(env1.getCounts().rewriteCalls, 1);
  await env1.adapter.flushDraft();
  env1.adapter.dispose();

  // New session / page reload using the same localStorage + IndexedDB backing stores.
  const env2 = createFakeEnv({storageMap, blobMap, now: () => clock + 60_000});
  const before = env2.adapter.state();
  assert.equal(before.ready, false);
  assert.ok(before.resumable);
  assert.equal(before.resumable.fileHash, sha256(pdfBytes));
  assert.equal(before.resumable.name, 'persisted.pdf');
  assert.equal(before.resumable.page, 2);
  assert.equal(before.resumable.editCount, 1);
  assert.equal(before.resumable.hasSource, true);
  assert.equal(before.resumable.lastArtifactSha256, artBeforeReload.sha256);

  // Calling artifact() concurrently while resume() is still in flight awaits resume and restores exact bytes without recomputing!
  const resumePromise = env2.adapter.resume();
  const artAfterReload = await env2.adapter.artifact();
  const resumed = await resumePromise;
  assert.equal(resumed.ready, true);
  assert.equal(resumed.fileHash, sha256(pdfBytes));
  assert.equal(resumed.page, 2);
  assert.equal(resumed.editCount, 1);
  assert.equal(env2.boothEdits.list().length, 1);
  assert.equal(env2.boothEdits.list()[0].newText, '3.14');
  assert.equal(artAfterReload.sha256, artBeforeReload.sha256, 'exact SHA-256 must survive reload without recomputing');
  assert.equal(env2.getCounts().rewriteCalls, 0, 'restored persisted artifact must NOT re-run MuPDF rewrite');
  assert.equal(env2.getCounts().blindCalls, 0, 'restored persisted artifact must NOT re-run blind-pdf');

  const outBytes = new Uint8Array(await artAfterReload.file.arrayBuffer());
  assert.match(extractPageText(outBytes, 1), /3\.14/);
  assert.doesNotMatch(extractPageText(outBytes, 1), /9\.10/);
  env2.adapter.dispose();

  // Multi-day private draft survives well beyond 12 hours (e.g. 7 days later) by default.
  const envDay7 = createFakeEnv({storageMap, blobMap, now: () => clock + 7 * 24 * 60 * 60 * 1000});
  assert.ok(envDay7.adapter.state().resumable, 'private draft must survive 7 days by default');
  assert.equal(envDay7.adapter.recent().length, 1);
  envDay7.adapter.dispose();

  // A device clock set back an hour (timezone change, clock correction) keeps the saved draft.
  const envBack = createFakeEnv({storageMap, blobMap, now: () => clock - 60 * 60 * 1000});
  assert.ok(envBack.adapter.state().resumable, 'draft must survive a clock that moved backward');
  assert.equal(envBack.adapter.recent().length, 1);
  assert.equal((await envBack.adapter.resume()).editCount, 1);
  envBack.adapter.dispose();

  // A draft stored with an old finite expiry stamp still opens after that time.
  for (const [key, raw] of storageMap) {
    if (raw.includes('"expiresAt"')) storageMap.set(key, JSON.stringify({...JSON.parse(raw), expiresAt: clock + 10_000}));
  }
  const envOld = createFakeEnv({storageMap, blobMap, now: () => clock + 20_000});
  assert.ok(envOld.adapter.state().resumable, 'old expiry stamp must not drop the draft');
  assert.equal(envOld.adapter.recent().length, 1);
  envOld.adapter.dispose();
});

test('recent() lists multiple drafts with summary shape, keyed resume(fileHash|{fileHash}) restores exact draft, and edits are never truncated', async () => {
  const pdfA = makeSyntheticPdf({line1: 'Paper A value 1.11'});
  const pdfB = makeSyntheticPdf({line1: 'Paper B value 2.22'});
  const hashA = sha256(pdfA);
  const hashB = sha256(pdfB);
  const storageMap = new Map();
  const blobMap = new Map();
  let clock = 1_700_000_000_000;

  const env1 = createFakeEnv({storageMap, blobMap, now: () => (clock += 1000)});
  await env1.adapter.open(new File([pdfA], 'paper-a.pdf', {type: 'application/pdf'}));
  // Add 70 non-overlapping edits to prove no truncation on save.
  for (let i = 0; i < 70; i += 1) {
    env1.boothEdits.add({
      pageIndex: 0,
      rects: [{x: 0.01, y: 0.01 + i * 0.012, w: 0.05, h: 0.008}],
      originalText: 'orig' + i,
      newText: 'edit' + i,
      source: 'tap',
    });
  }
  await env1.adapter.flushDraft();

  await env1.adapter.open(new File([pdfB], 'paper-b.pdf', {type: 'application/pdf'}));
  const rectB = findWordFractionRect(pdfB, 0, '2.22');
  env1.boothEdits.add({pageIndex: 0, rects: [rectB], originalText: '2.22', newText: '8.88', source: 'tap'});
  const artB = await env1.adapter.artifact();
  await env1.adapter.flushDraft();
  env1.adapter.dispose();

  const env2 = createFakeEnv({storageMap, blobMap, now: () => (clock += 1000)});
  const list = env2.adapter.recent();
  assert.equal(list.length, 2);
  assert.deepEqual(list[0], env2.adapter.state().resumable, 'recent()[0] has exact same summary shape as state().resumable');
  assert.equal(list[0].fileHash, hashB);
  assert.equal(list[0].name, 'paper-b.pdf');
  assert.equal(list[0].hasSource, true);
  assert.equal(list[0].editCount, 1);
  assert.equal(list[0].lastArtifactSha256, artB.sha256);
  assert.equal(list[1].fileHash, hashA);
  assert.equal(list[1].name, 'paper-a.pdf');
  assert.equal(list[1].hasSource, true);
  assert.equal(list[1].editCount, 70, 'all 70 user edits preserved without truncation');

  // Keyed resume via string fileHash selects paper A.
  const resumedA = await env2.adapter.resume(hashA);
  assert.equal(resumedA.fileHash, hashA);
  assert.equal(resumedA.editCount, 70);
  assert.equal(env2.boothEdits.list().length, 70);

  // Keyed resume via {fileHash} selects paper B and restores exact artifact SHA-256 without recomputing.
  const resumedB = await env2.adapter.resume({fileHash: hashB});
  assert.equal(resumedB.fileHash, hashB);
  assert.equal(resumedB.editCount, 1);
  const restoredArtB = await env2.adapter.artifact();
  assert.equal(restoredArtB.sha256, artB.sha256);
  assert.equal(env2.getCounts().rewriteCalls, 0);
  env2.adapter.dispose();
});

test('async save race does not write an old file over a newly active draft and rejections leave no unhandledRejection', async () => {
  const pdfA = makeSyntheticPdf({line1: 'Slow save A 1.11'});
  const pdfB = makeSyntheticPdf({line1: 'Fast open B 2.22'});
  const hashA = sha256(pdfA);
  const hashB = sha256(pdfB);
  const storageMap = new Map();
  const blobMap = new Map();
  let releasePutA;
  const putAStarted = new Promise(resolve => { releasePutA = resolve; });
  let unblockPutA;
  const holdPutA = new Promise(resolve => { unblockPutA = resolve; });

  const delayedBlobs = {
    get: async k => blobMap.get(k),
    async put(k, v) {
      if (v.fileHash === hashA) {
        releasePutA();
        await holdPutA;
      }
      blobMap.set(k, v);
    },
    delete: async k => { blobMap.delete(k); },
  };

  let clock = 1_700_000_000_000;
  const env = createFakeEnv({storageMap, blobMap, sourceBlobs: delayedBlobs, now: () => (clock += 1000)});

  // Start opening A (blocks on persistDraft -> delayedBlobs.put(hashA)).
  const openA = env.adapter.open(new File([pdfA], 'slow-a.pdf', {type: 'application/pdf'}));
  await putAStarted;

  // Open B while A's async blob save is still in flight.
  const openedB = await env.adapter.open(new File([pdfB], 'fast-b.pdf', {type: 'application/pdf'}));
  assert.equal(openedB.fileHash, hashB);

  // Release A's stale blob write: openA rejects as superseded and must NOT overwrite B as the latest draft.
  unblockPutA();
  await assert.rejects(openA, err => err.code === 'superseded');
  assert.equal(env.adapter.state().fileHash, hashB);
  assert.equal(env.adapter.recent()[0].fileHash, hashB, 'stale async save must not overwrite newly active draft');
  env.adapter.dispose();

  // Verify rejected resume() and artifact() produce zero unhandledRejection events.
  const unhandled = [];
  const onUnhandled = reason => unhandled.push(reason);
  process.on('unhandledRejection', onUnhandled);
  try {
    const failEnv = createFakeEnv({
      storageMap,
      blobMap: new Map(), // empty blob store -> missing_source on resume
      now: () => clock,
      browserPdf: {warm: async () => true, rewrite: async () => { throw new Error('boom'); }},
    });
    await assert.rejects(failEnv.adapter.resume(hashB), err => err.code === 'missing_source');
    await failEnv.adapter.open(new File([pdfB], 'fail-b.pdf', {type: 'application/pdf'}));
    const rectB = findWordFractionRect(pdfB, 0, '2.22');
    failEnv.boothEdits.add({pageIndex: 0, rects: [rectB], originalText: '2.22', newText: '7.77', source: 'tap'});
    await assert.rejects(failEnv.adapter.artifact(), /boom|PDF/);
    await new Promise(r => setTimeout(r, 20));
    assert.equal(unhandled.length, 0, 'cleanup must never create unhandled promise rejections');
    failEnv.adapter.dispose();
  } finally {
    process.off('unhandledRejection', onUnhandled);
  }
});

test('booth-pageedit.js mount predicate stays off on plain index.html and mounts cleanly with data-booth-step="edit" or force', () => {
  function runPageEdit({withBoothStep = false, withDataAttr = false} = {}) {
    let insertedBar = false;
    const html = {dataset: withDataAttr ? {boothStep: 'edit'} : {}, classList: {toggle() {}}};
    const stage = {
      before() { insertedBar = true; },
      querySelector() { return null; },
      addEventListener() {},
      getBoundingClientRect: () => ({left: 0, top: 0, right: 600, bottom: 800, width: 600, height: 800}),
    };
    const doc = {
      readyState: 'complete',
      documentElement: html,
      body: {append() {}},
      getElementById(id) {
        if (id === 'paper-before-stage') return stage;
        if (id === 'booth-step-edit') return withBoothStep ? {id} : null;
        if (id === 'booth-pe-bar') return insertedBar ? {id} : null;
        return null;
      },
      querySelector() { return null; },
      createElement(tag) {
        return {
          tagName: tag.toUpperCase(),
          className: '',
          style: {},
          dataset: {},
          classList: {toggle() {}},
          setAttribute() {},
          append() {},
          addEventListener() {},
          remove() {},
        };
      },
      addEventListener() {},
    };
    const ctx = vm.createContext({
      document: doc,
      console,
      setTimeout: fn => { fn(); return 1; },
      clearTimeout() {},
      addEventListener() {},
      matchMedia: () => ({matches: false}),
    });
    ctx.window = ctx;
    vm.runInContext(boothPageEditSource, ctx, {filename: 'booth-pageedit.js'});
    return {api: ctx.FalsifyBoothPageEdit, doc, isMounted: () => insertedBar};
  }

  // Plain index.html: no #booth-step-edit and no data-booth-step="edit" -> does NOT mount automatically.
  const plain = runPageEdit();
  assert.equal(plain.isMounted(), false);
  // Explicit force mount (used by w8-paper.js) mounts idempotently.
  assert.equal(plain.api.mount(plain.doc, {force: true}), true);
  assert.equal(plain.isMounted(), true);
  assert.equal(plain.api.mount(plain.doc, {force: true}), false, 'idempotent when already mounted');

  // With data-booth-step="edit" -> auto-mounts without #booth-step-edit.
  const w8 = runPageEdit({withDataAttr: true});
  assert.equal(w8.isMounted(), true);

  // Legacy event.html with #booth-step-edit -> still auto-mounts as before.
  const booth = runPageEdit({withBoothStep: true});
  assert.equal(booth.isMounted(), true);
});


test('a find spanning two lines exports cleanly; a line break in replace is drawn as a space (why the workbench keeps replace on one line)', async () => {
  const bytes = makeSyntheticPdf({pages: 1});
  const exportText = async (rects, originalText, newText) => {
    const env = createFakeEnv();
    await env.adapter.open(new File([bytes], 'study.pdf', {type: 'application/pdf'}));
    env.boothEdits.add({pageIndex: 0, rects, originalText, newText, source: 'myai'});
    const art = await env.adapter.artifact();
    env.adapter.dispose();
    return extractPageText(new Uint8Array(await art.file.arrayBuffer()), 0);
  };
  const twoLines = [findWordFractionRect(bytes, 0, 'stays clear'), findWordFractionRect(bytes, 0, 'Beta metric')];
  const spanned = await exportText(twoLines, 'stays clear\nBeta metric', 'is unclear. Gamma metric');
  assert.match(spanned, /is unclear\.\s+Gamma metric/);
  assert.doesNotMatch(spanned, /stays|clear\s*\n|Beta/);
  assert.match(spanned, /Alpha score 0\.85/);
  assert.match(spanned, /0\.42 remains fixed/);
  const broken = await exportText([findWordFractionRect(bytes, 0, 'stays clear')], 'stays clear', 'goes\nunclear');
  assert.match(broken, /goes unclear/, 'the requested line break became a space');
});


// Stub engines for the inline/paragraph routing contract (Track A's strictFit rewrite is not merged here).
const appendTag = (bytes, tag) => new Uint8Array([...bytes, ...new TextEncoder().encode('\n%' + tag + '\n')]);
function routingEngines({overflows = [], verification = {status: 'applied'}, prepareError = null} = {}) {
  const rewrites = [];
  const prepares = [];
  const browserPdf = {
    warm: async () => true,
    async rewrite(bytes, edits, options) {
      rewrites.push({...JSON.parse(JSON.stringify({ids: edits.map(e => e.source), options})), inSha: sha256(bytes)});
      const pending = overflows.shift();
      if (pending) {
        throw Object.assign(new Error('overflow'), {code: 'edit_overflow', details: {overflows: pending(edits)}});
      }
      return appendTag(bytes, 'inline-' + rewrites.length);
    },
  };
  const paragraphPdf = {
    async prepare(req) {
      const bytes = new Uint8Array(await req.file.arrayBuffer());
      prepares.push({bytes, fileHash: req.fileHash, edits: JSON.parse(JSON.stringify(req.edits)), preview: req.preview});
      if (prepareError) throw prepareError;
      return {file: new File([appendTag(bytes, 'para')], 'out.pdf'), verification};
    },
  };
  return {browserPdf, paragraphPdf, rewrites, prepares};
}
async function routedEnv(engines, edits, opts = {}) {
  const env = createFakeEnv({browserPdf: engines.browserPdf, paragraphPdf: engines.paragraphPdf, ...opts});
  await env.adapter.open(new File([opts.pdf || makeSyntheticPdf({pages: 1})], 'route.pdf', {type: 'application/pdf'}));
  for (const e of edits) env.boothEdits.add({pageIndex: 0, ...e});
  return env;
}
const routeRect = i => ({x: 0.1, y: 0.05 + i * 0.08, w: 0.2, h: 0.02});

test('tap/find/myai edits that fit go through rewrite(strictFit) only; FalsifyParagraphPdf is not called', async () => {
  const engines = routingEngines();
  const env = await routedEnv(engines, [
    {rects: [routeRect(0)], originalText: '0.85', newText: '0.19', source: 'tap'},
    {rects: [routeRect(1)], originalText: 'Beta', newText: 'Gamma', source: 'find'},
    {rects: [routeRect(2)], originalText: 'clear', newText: 'plain', source: 'myai'},
  ]);
  const art = await env.adapter.artifact();
  assert.equal(engines.rewrites.length, 1);
  assert.deepEqual(engines.rewrites[0].options, {strictFit: true});
  assert.equal(engines.prepares.length, 0);
  assert.equal(art.editCount, 3);
  env.adapter.dispose();
});

test('edit_overflow edits move to paragraph reflow on top of the inline result bytes', async () => {
  const engines = routingEngines({overflows: [
    edits => [
      {editId: edits.find(e => e.source === 'tap').id, pageIndex: 0, uniqueBefore: 'score 0.85 stays', uniqueAfter: 'score 0.19 stays'},
      {editId: edits.find(e => e.source === 'find').id, pageIndex: 0},
    ],
  ]});
  const env = await routedEnv(engines, [
    {rects: [routeRect(0)], originalText: '0.85', newText: '0.19', source: 'tap'},
    {rects: [routeRect(1)], originalText: 'e\ufb03cient', newText: '', source: 'find'},
    {rects: [routeRect(2)], originalText: 'Alpha', newText: 'Omega', source: 'myai'},
    {rects: [routeRect(3)], originalText: 'stays', newText: 'is', source: 'paragraph', contextBefore: 'Alpha score 0.85 ', contextAfter: ' clear'},
    {rects: [routeRect(4)], originalText: 'whole \ufb01gure line', newText: '', source: 'paragraph', contextBefore: '', contextAfter: ''},
  ]);
  const art = await env.adapter.artifact();
  assert.deepEqual(engines.rewrites.map(r => r.ids), [['tap', 'find', 'myai'], ['myai']], 'second strictFit pass has only the edits that fit');
  assert.equal(engines.prepares.length, 1);
  const prep = engines.prepares[0];
  assert.match(new TextDecoder().decode(prep.bytes.slice(-12)), /%inline-2/, 'paragraph reflow starts from the inline result');
  assert.equal(prep.fileHash, sha256(prep.bytes), 'fileHash is recomputed for the inline result');
  const bySource = Object.fromEntries(env.boothEdits.list().map(e => [e.id, e.source]));
  const byId = Object.fromEntries(prep.edits.map(e => [bySource[e.id], e]));
  assert.deepEqual(Object.keys(byId.tap).sort(), ['after', 'before', 'id', 'pageIndex']);
  assert.equal(byId.tap.before, 'score 0.85 stays');
  assert.equal(byId.tap.after, 'score 0.19 stays');
  assert.equal(byId.find.before, 'efficient', 'ligatures spelled out');
  assert.equal(byId.find.after, '', 'an overflowed delete stays a delete');
  const paras = prep.edits.filter(e => bySource[e.id] === 'paragraph');
  assert.deepEqual(paras.map(p => [p.before, p.after]), [
    ['Omega score 0.85 stays clear', 'Omega score 0.85 is clear'],
    ['whole figure line', ''],
  ], 'applied inline edit rewrites the paragraph context; empty paragraph delete kept');
  assert.equal(engines.rewrites.length, 2);
  assert.equal(art.edits.find(e => e.source === 'paragraph').contextBefore, 'Alpha score 0.85 ');
  env.adapter.dispose();
});

test('paragraph reflow verification blocks failures but passes warnings and unverified citation links', async () => {
  const link = {code: 'paragraph_link_unverified', status: 'failed'};
  const cases = [
    [{status: 'applied'}, true],
    [{status: 'warning', warnings: [{code: 'tight_fit'}]}, true],
    [{status: 'failed', report: {selfCheck: {status: 'failed', failures: [link]}}}, true],
    [{status: 'failed', checks: [link, {code: 'ok', status: 'passed'}]}, true],
    [{status: 'failed', report: {selfCheck: {status: 'failed', failures: [link, {code: 'glyph_overlap'}]}}}, false],
    [{status: 'failed', checks: [{code: 'document_flow_mismatch', status: 'failed'}]}, false],
    [{status: 'failed'}, false],
    [{status: 'applied', report: {selfCheck: {status: 'error'}}}, false],
    [{status: 'applied', edits: [{id: 'x', status: 'applied'}, {id: 'y', status: 'failed'}]}, false],
  ];
  for (const [verification, ok] of cases) {
    const engines = routingEngines({verification});
    const env = await routedEnv(engines, [
      {rects: [routeRect(0)], originalText: 'stays', newText: 'is', source: 'paragraph', contextBefore: '', contextAfter: ''},
    ]);
    if (ok) assert.equal((await env.adapter.artifact()).editCount, 1, JSON.stringify(verification));
    else await assert.rejects(env.adapter.artifact(), err => err.code === 'edit_reflow_failed', JSON.stringify(verification));
    env.adapter.dispose();
  }
});

test('paragraph reflow errors: aborted and source_changed keep their code, anything else is edit_reflow_failed', async () => {
  for (const [code, expected] of [['aborted', 'aborted'], ['source_changed', 'source_changed'], ['MATCH_FAILED', 'edit_reflow_failed']]) {
    const engines = routingEngines({prepareError: Object.assign(new Error(code), {code})});
    const env = await routedEnv(engines, [
      {rects: [routeRect(0)], originalText: 'stays', newText: 'is', source: 'paragraph', contextBefore: '', contextAfter: ''},
    ]);
    await assert.rejects(env.adapter.artifact(), err => err.code === expected, code);
    env.adapter.dispose();
  }
});

test('changing a paragraph contextBefore/contextAfter changes the spec key and rebuilds the PDF', async () => {
  const engines = routingEngines();
  const para = {rects: [routeRect(0)], originalText: 'stays', newText: 'is', source: 'paragraph', contextBefore: 'score ', contextAfter: ''};
  const env = await routedEnv(engines, [para]);
  await env.adapter.artifact();
  env.boothEdits.remove(env.boothEdits.list()[0].id);
  env.boothEdits.add({pageIndex: 0, ...para});
  await env.adapter.artifact();
  assert.equal(engines.prepares.length, 1, 'same edit and context reuses the artifact');
  env.boothEdits.add({pageIndex: 0, ...para, contextBefore: '0.85 score '});
  await env.adapter.artifact();
  assert.equal(engines.prepares.length, 2);
  assert.equal(engines.prepares[1].edits[0].before, '0.85 score stays');
  env.boothEdits.add({pageIndex: 0, ...para, contextBefore: '0.85 score ', contextAfter: ' clear'});
  await env.adapter.artifact();
  assert.equal(engines.prepares.length, 3);
  env.adapter.dispose();
});

const tapEdit = (i, newText = 'x' + i) => ({rects: [routeRect(i)], originalText: 'w' + i, newText, source: 'tap'});
const paraEdit = {rects: [routeRect(5)], originalText: 'stays', newText: 'is', source: 'paragraph', contextBefore: '', contextAfter: ''};
const artifactKeys = env => [...env.blobMap.keys()].filter(k => k.startsWith('w8-artifact:'));
function gatedBlind() {
  const gates = [];
  let open = false;
  const blind = {
    calls: 0,
    release() { open = true; for (const g of gates) g(); },
    releaseCall(i) { gates[i](); },
    async prepare(req) {
      blind.calls += 1;
      if (!open) await new Promise(resolve => { gates.push(resolve); });
      return blindMod.prepare(req);
    },
  };
  return blind;
}

test('previewArtifact() asks paragraph reflow for preview mode and never becomes the artifact or IndexedDB entry', async () => {
  const engines = routingEngines();
  const env = await routedEnv(engines, [paraEdit]);
  const before = env.events.length;
  const pv = await env.adapter.previewArtifact();
  assert.equal(pv.preview, true);
  assert.equal(engines.prepares.length, 1);
  assert.equal(engines.prepares[0].preview, true);
  assert.equal(env.adapter.state().artifact, null);
  assert.deepEqual(artifactKeys(env), []);
  assert.equal(env.events.slice(before).some(e => e.detail && e.detail.reason === 'artifact'), false);
  assert.equal(await env.adapter.previewArtifact(), pv, 'same spec reuses the preview');
  assert.equal(engines.prepares.length, 1);
  env.adapter.dispose();
});

test('previewArtifact() rewrites the raw source without waiting for blind-pdf; artifact() then uses the blind copy and full reflow', async () => {
  const raw = makeSyntheticPdf({marked: true, pages: 1});
  const engines = routingEngines();
  const blind = gatedBlind();
  const env = await routedEnv(engines, [tapEdit(0), paraEdit], {pdf: raw, blindPdf: blind});
  const pv = await env.adapter.previewArtifact();
  assert.equal(engines.rewrites[0].inSha, sha256(raw), 'preview starts from the raw source');
  assert.equal(engines.prepares[0].preview, true);
  assert.ok(blind.calls >= 1, 'preview starts the blind job in the background');
  blind.release();
  const art = await env.adapter.artifact();
  assert.notEqual(art.sha256, pv.sha256);
  assert.notEqual(art.blinding.cleanSourceSha256, sha256(raw));
  assert.equal(engines.rewrites.at(-1).inSha, art.blinding.cleanSourceSha256, 'full build starts from the blind copy');
  assert.equal(engines.prepares.at(-1).preview, undefined, 'full build does not pass preview');
  assert.equal((await env.adapter.download()).sha256, art.sha256);
  assert.doesNotMatch(extractPageText(new Uint8Array(await art.file.arrayBuffer()), 0), /FALSIFY RED TEAM/);
  env.adapter.dispose();
});

test('a clean inline-only preview is promoted by artifact() without another rewrite', async () => {
  const engines = routingEngines();
  const env = await routedEnv(engines, [tapEdit(0)]);
  await env.adapter.artifact();
  env.boothEdits.add({pageIndex: 0, ...tapEdit(1)});
  const pv = await env.adapter.previewArtifact();
  assert.equal(engines.rewrites.length, 2);
  const art = await env.adapter.artifact();
  assert.equal(engines.rewrites.length, 2, 'promoted, not rewritten');
  assert.equal(art.sha256, pv.sha256);
  assert.equal(art.editCount, 2);
  assert.equal(env.adapter.state().artifact.sha256, art.sha256);
  assert.equal(artifactKeys(env).length, 2);

  env.boothEdits.add({pageIndex: 0, ...paraEdit});
  await env.adapter.previewArtifact();
  await env.adapter.artifact();
  assert.equal(engines.rewrites.length, 2, 'unchanged inline prefix reuses cached rewrite bytes');
  assert.equal(engines.prepares.length, 2, 'a preview that used paragraph reflow is rebuilt by artifact()');
  assert.equal(engines.prepares[0].fileHash, engines.prepares[1].fileHash, 'cached inline bytes keep a stable fileHash for paragraph-pdf caches');
  assert.equal(engines.prepares[0].preview, true);
  assert.equal(engines.prepares[1].preview, undefined);
  env.adapter.dispose();
});

test('previewArtifact() delegates to artifact() for 0-edit and workspace edits', async () => {
  const engines = routingEngines();
  const env = await routedEnv(engines, []);
  const zero = await env.adapter.previewArtifact();
  assert.equal(zero.preview, undefined);
  assert.equal(zero.editCount, 0);
  assert.equal(env.adapter.state().artifact.sha256, zero.sha256);
  env.adapter.dispose();

  const wsEdit = {id: 'w1', segmentId: 'paragraph:1', pageIndex: 0, before: 'stays', after: 'is', enabled: true};
  const wsEngines = routingEngines();
  const wsEnv = await routedEnv(wsEngines, [], {wsSnapshot: () => ({revision: 1, edits: [wsEdit]})});
  const ws = await wsEnv.adapter.previewArtifact();
  assert.equal(ws.preview, undefined);
  assert.equal(ws.editCount, 1);
  assert.equal(wsEngines.prepares.length, 1);
  assert.equal(wsEngines.prepares[0].preview, undefined);
  assert.equal(wsEnv.adapter.state().artifact.sha256, ws.sha256);
  wsEnv.adapter.dispose();
});

test('a second edit while the full build is saving to IndexedDB gives previewArtifact() the latest revision', async () => {
  const engines = routingEngines();
  let putStarted, releasePut;
  const started = new Promise(resolve => { putStarted = resolve; });
  const held = new Promise(resolve => { releasePut = resolve; });
  const blobMap = new Map();
  const sourceBlobs = {
    get: async k => blobMap.get(k),
    put: async (k, v) => { if (k.startsWith('w8-artifact:') && blobMap.size === 1) { putStarted(); await held; } blobMap.set(k, v); },
    delete: async k => { blobMap.delete(k); },
  };
  const env = await routedEnv(engines, [tapEdit(0)], {blobMap, sourceBlobs});
  const first = env.adapter.artifact();
  await started;
  env.boothEdits.add({pageIndex: 0, ...tapEdit(1)});
  const pv = env.adapter.previewArtifact();
  releasePut();
  const [a1, latest] = await Promise.all([first, pv]);
  assert.equal(latest.revision, 2);
  assert.equal(latest.editCount, 2);
  assert.equal(a1.revision, 2);
  env.adapter.dispose();
});

test('source changes drop the clean and preview caches, and a late blind result for an old source is not kept', async () => {
  const pdf = makeSyntheticPdf({marked: true, pages: 1});
  const engines = routingEngines();
  const blind = gatedBlind();
  const env = await routedEnv(engines, [tapEdit(0)], {pdf, blindPdf: blind});
  await env.adapter.previewArtifact();
  assert.equal(blind.calls, 1);
  env.doc.dispatchEvent(new Event('falsify:document-clear'));
  await env.adapter.open(new File([pdf], 'route.pdf', {type: 'application/pdf'}));
  env.boothEdits.add({pageIndex: 0, ...tapEdit(0)});
  blind.releaseCall(0);
  await new Promise(resolve => setTimeout(resolve, 30));
  await env.adapter.previewArtifact();
  blind.release();
  assert.equal(engines.rewrites.length, 2, 'preview rebuilt after clear');
  assert.equal(engines.rewrites[1].inSha, sha256(pdf), 'the late clean copy of the cleared source was not cached');
  const art = await env.adapter.artifact();
  assert.equal(engines.rewrites.length, 3, 'raw preview is not promoted');
  assert.equal(engines.rewrites[2].inSha, art.blinding.cleanSourceSha256);
  assert.notEqual(art.blinding.cleanSourceSha256, sha256(pdf));

  env.doc.dispatchEvent(new CustomEvent('falsify:paper-workspace-source', {detail: {fileHash: 'a'.repeat(64), name: 'other.pdf'}}));
  env.boothEdits.add({pageIndex: 0, ...tapEdit(0)});
  await env.adapter.previewArtifact();
  assert.equal(engines.rewrites.length, 4, 'preview rebuilt after an external source');
  assert.equal(engines.rewrites[3].inSha, sha256(pdf), 'clean cache dropped with the external source');
  env.adapter.dispose();
  await env.adapter.previewArtifact().catch(() => {});
});

test('warm(kind) starts browser-pdf, the blind clean copy, and paragraph-pdf only for paragraph', async () => {
  const counts = {browser: 0, para: 0};
  const engines = routingEngines();
  engines.browserPdf.warm = async () => { counts.browser += 1; return true; };
  engines.paragraphPdf.warm = () => { counts.para += 1; };
  const blind = gatedBlind();
  const env = await routedEnv(engines, [], {blindPdf: blind});
  assert.deepEqual([counts.browser, counts.para, blind.calls], [0, 0, 0], 'open alone warms nothing');
  env.adapter.warm('inline');
  assert.deepEqual([counts.browser, counts.para], [1, 0]);
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.equal(blind.calls, 1);
  blind.release();
  await env.adapter.artifact();
  assert.equal(blind.calls, 2, 'artifact() started before the warm job finished');
  env.adapter.warm('paragraph');
  assert.equal(counts.para, 1);
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.equal(blind.calls, 2, 'cached clean copy is not prepared again');
  env.adapter.dispose();
});

// Workspace (Change Draft) edits export through paragraph-pdf or browser-pdf prepare(); both carry a verification.
const wsParaEdit = {id: 'w1', segmentId: 'paragraph:1', pageIndex: 0, before: 'stays', after: 'is', enabled: true};
const wsLineEdit = {id: 'w2', segmentId: 'line:1', pageIndex: 0, before: 'stays', after: 'is', enabled: true};
function verifiedBrowserPdf(verification) {
  const prepares = [];
  return {prepares, warm: async () => true, async prepare(req) {
    const bytes = new Uint8Array(await req.file.arrayBuffer());
    prepares.push(req.edits);
    return {file: new File([appendTag(bytes, 'browser')], 'out.pdf'), verification};
  }};
}
const wsEnvWith = (engines, edit, opts = {}) => routedEnv(engines, [], {wsSnapshot: () => ({revision: 1, edits: [edit]}), ...opts});

test('a workspace output cached with a failed verification is ignored and the edits are exported again', async () => {
  const cachedBytes = appendTag(makeSyntheticPdf({pages: 1}), 'cached');
  for (const [verification, reused] of [[{status: 'applied'}, true], [{status: 'failed'}, false]]) {
    const engines = routingEngines();
    let env = null;
    const currentOutput = () => ({file: new File([cachedBytes], 'cached.pdf'), sha256: sha256(cachedBytes), revision: env.adapter.state().revision, verification});
    env = await wsEnvWith(engines, wsParaEdit, {currentOutput});
    const art = await env.adapter.artifact();
    assert.equal(engines.prepares.length, reused ? 0 : 1, JSON.stringify(verification));
    assert.equal(art.sha256 === sha256(cachedBytes), reused, JSON.stringify(verification));
    env.adapter.dispose();
  }
});

test('workspace export rejects a failed verification: edit_reflow_failed via paragraph-pdf, edit_verify_failed via browser-pdf', async () => {
  const para = await wsEnvWith(routingEngines({verification: {status: 'failed'}}), wsParaEdit);
  await assert.rejects(para.adapter.artifact(), err => err.code === 'edit_reflow_failed');
  para.adapter.dispose();
  const browserPdf = verifiedBrowserPdf({status: 'failed'});
  const line = await wsEnvWith({browserPdf, paragraphPdf: routingEngines().paragraphPdf}, wsLineEdit);
  await assert.rejects(line.adapter.artifact(), err => err.code === 'edit_verify_failed' && err.message === 'PDF 수정 검증에 실패했습니다. 수정 위치를 확인하세요.');
  assert.equal(browserPdf.prepares.length, 1);
  line.adapter.dispose();
});

test('workspace export passes applied, warning-only and unverified-citation-link-only results under a p17 spec key', async () => {
  const link = {code: 'paragraph_link_unverified', status: 'failed'};
  const passing = [undefined, {status: 'applied'}, {status: 'warning', warnings: [{code: 'tight_fit'}]}, {status: 'failed', checks: [link]}];
  for (const verification of passing) {
    for (const [engines, edit] of [[routingEngines({verification}), wsParaEdit], [{browserPdf: verifiedBrowserPdf(verification)}, wsLineEdit]]) {
      const env = await wsEnvWith(engines, edit);
      const art = await env.adapter.artifact();
      assert.equal(art.editCount, 1, JSON.stringify(verification));
      const [key] = artifactKeys(env);
      assert.equal(JSON.parse(env.blobMap.get(key).specKey).v, 'p17');
      env.adapter.dispose();
    }
  }
});

test('a corrupt %PDF- file rejects and gives back the paper and edits that were open', async () => {
  const env = createFakeEnv();
  const opened = await env.adapter.open(new File([fixturePdfBytes], 'mine.pdf', {type: 'application/pdf'}));
  env.boothEdits.add({pageIndex: 0, rects: [{x: 0.1, y: 0.1, w: 0.1, h: 0.02}], originalText: '0.85', newText: '0.19', source: 'tap'});
  await env.adapter.flushDraft();
  const before = env.adapter.state();
  assert.equal(before.editCount, 1);

  const corrupt = new File(['%PDF-1.7\nnot a real document'], 'broken.pdf', {type: 'application/pdf'});
  await assert.rejects(env.adapter.open(corrupt, {restoreSaved: true}), err => /^pdf_(corrupt|unreadable)$/.test(err.code));
  const after = env.adapter.state();
  assert.equal(after.ready, true);
  assert.equal(after.loading, false);
  assert.equal(after.fileHash, opened.fileHash);
  assert.equal(after.name, 'mine.pdf');
  assert.equal(after.editCount, 1);
  assert.equal(after.revision, before.revision);
  assert.equal(after.edits[0].newText, '0.19');
  env.adapter.dispose();
});

test('a corrupt file with no paper open rejects and leaves nothing open', async () => {
  const env = createFakeEnv();
  await assert.rejects(env.adapter.open(new File(['%PDF-1.7\nbroken'], 'broken.pdf', {type: 'application/pdf'})), err => err.code === 'pdf_corrupt');
  assert.equal(env.adapter.state().ready, false);
  assert.equal(env.adapter.state().fileHash, null);
  env.adapter.dispose();
});
