var __defProp = Object.defineProperty;
var __getOwnPropNames = Object.getOwnPropertyNames;
var __esm = (fn, res, err) => function __init() {
  if (err) throw err[0];
  try {
    return fn && (res = (0, fn[__getOwnPropNames(fn)[0]])(fn = 0)), res;
  } catch (e) {
    throw err = [e], e;
  }
};
var __export = (target, all) => {
  for (var name in all)
    __defProp(target, name, { get: all[name], enumerable: true });
};

// src/paragraph-pdf-crypto.mjs
function rotr(x, n) {
  return (x >>> n | x << 32 - n) >>> 0;
}
function sha256(bytes) {
  const bitLen = bytes.length * 8, withPad = new Uint8Array(bytes.length + 9 + 63 >> 6 << 6);
  withPad.set(bytes);
  withPad[bytes.length] = 128;
  const view = new DataView(withPad.buffer);
  view.setUint32(withPad.length - 4, bitLen >>> 0, false);
  const H = Uint32Array.from([1779033703, 3144134277, 1013904242, 2773480762, 1359893119, 2600822924, 528734635, 1541459225]);
  const w = new Uint32Array(64);
  for (let i = 0; i < withPad.length; i += 64) {
    for (let t = 0; t < 16; t++) w[t] = view.getUint32(i + t * 4, false);
    for (let t = 16; t < 64; t++) {
      const s0 = rotr(w[t - 15], 7) ^ rotr(w[t - 15], 18) ^ w[t - 15] >>> 3, s1 = rotr(w[t - 2], 17) ^ rotr(w[t - 2], 19) ^ w[t - 2] >>> 10;
      w[t] = w[t - 16] + s0 + w[t - 7] + s1 >>> 0;
    }
    let a = H[0], b = H[1], c = H[2], d = H[3], e = H[4], f = H[5], g = H[6], h = H[7];
    for (let t = 0; t < 64; t++) {
      const s1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25), ch = (e & f ^ ~e >>> 0 & g) >>> 0, t1 = h + s1 + ch + K[t] + w[t] >>> 0;
      const s0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22), maj = (a & b ^ a & c ^ b & c) >>> 0, t2 = s0 + maj >>> 0;
      h = g;
      g = f;
      f = e;
      e = d + t1 >>> 0;
      d = c;
      c = b;
      b = a;
      a = t1 + t2 >>> 0;
    }
    H[0] = H[0] + a >>> 0;
    H[1] = H[1] + b >>> 0;
    H[2] = H[2] + c >>> 0;
    H[3] = H[3] + d >>> 0;
    H[4] = H[4] + e >>> 0;
    H[5] = H[5] + f >>> 0;
    H[6] = H[6] + g >>> 0;
    H[7] = H[7] + h >>> 0;
  }
  const out = new Uint8Array(32), ov = new DataView(out.buffer);
  for (let i = 0; i < 8; i++) ov.setUint32(i * 4, H[i], false);
  return out;
}
var K, hex;
var init_paragraph_pdf_crypto = __esm({
  "src/paragraph-pdf-crypto.mjs"() {
    K = Uint32Array.from([
      1116352408,
      1899447441,
      3049323471,
      3921009573,
      961987163,
      1508970993,
      2453635748,
      2870763221,
      3624381080,
      310598401,
      607225278,
      1426881987,
      1925078388,
      2162078206,
      2614888103,
      3248222580,
      3835390401,
      4022224774,
      264347078,
      604807628,
      770255983,
      1249150122,
      1555081692,
      1996064986,
      2554220882,
      2821834349,
      2952996808,
      3210313671,
      3336571891,
      3584528711,
      113926993,
      338241895,
      666307205,
      773529912,
      1294757372,
      1396182291,
      1695183700,
      1986661051,
      2177026350,
      2456956037,
      2730485921,
      2820302411,
      3259730800,
      3345764771,
      3516065817,
      3600352804,
      4094571909,
      275423344,
      430227734,
      506948616,
      659060556,
      883997877,
      958139571,
      1322822218,
      1537002063,
      1747873779,
      1955562222,
      2024104815,
      2227730452,
      2361852424,
      2428436474,
      2756734187,
      3204031479,
      3329325298
    ]);
    hex = (bytes) => Array.from(sha256(bytes), (x) => x.toString(16).padStart(2, "0")).join("");
  }
});

// src/paper-furniture.mjs
var paper_furniture_exports = {};
__export(paper_furniture_exports, {
  buildFurniturePlan: () => buildFurniturePlan
});
function unsupportedFurnitureText(p, item, bs, isEdited) {
  return !p || item.inline || item.assetIds?.length || item.blockIds?.length !== 1 || !bs[0] || !bs[0].text || isEdited(bs[0]) || bs[0].source?.pageIndex !== item.source.pageIndex || JSON.stringify(bs[0].source?.bbox) !== JSON.stringify(item.source.bbox) || !inside(bs[0].source?.bbox, p) || !inside(item.source?.bbox, p);
}
function unsupportedCounter(b, pi, item, isEdited, nearEdge, document) {
  return !b || b.source?.pageIndex !== pi || JSON.stringify(b.source?.bbox) !== JSON.stringify(item.source?.bbox) || isEdited(b) || !nearEdge(item, "footer") || b.text.trim() !== `${pi + 1} / ${document.pages.length}` && b.text.trim() !== `${pi + 1}/${document.pages.length}`;
}
function assetAtEdge(item, edge, nearEdge, supported, pageMap, flow, blocks) {
  return nearEdge(item, edge) || edge === "header" && supported.filter((peer) => nearEdge(peer, edge)).length >= 2 && !pageMap.get(item.source.pageIndex).plan[edge].some((e) => e.kind === "text") && inside(item.source.bbox, pageMap.get(item.source.pageIndex).page) && item.source.bbox[1] < pageMap.get(item.source.pageIndex).page.height * 0.12 && flow.items.filter((x) => x.source?.pageIndex === item.source.pageIndex && !["header", "footer", "asset"].includes(x.kind) && (x.blockIds || []).some((id3) => blocks.get(id3)?.text) && boxOK3(x.source.bbox)).every((x) => x.source.bbox[2] <= item.source.bbox[0] || x.source.bbox[0] >= item.source.bbox[2] || item.source.bbox[3] <= x.source.bbox[1]);
}
function selectTextFurniture(flow, pageMap, blocks, isEdited, diagnostics, add, textEntry) {
  for (const item of flow.items) {
    if (!["header", "footer"].includes(item.kind)) continue;
    const p = pageMap.get(item.source?.pageIndex)?.page, bs = (item.blockIds || []).map((id3) => blocks.get(id3));
    if (unsupportedFurnitureText(p, item, bs, isEdited)) {
      diagnostics.push({ code: "furniture-retained", itemId: item.id, reason: "edited or unsupported ownership or geometry" });
      continue;
    }
    const ordinary = flow.items.filter((x) => x.source?.pageIndex === item.source.pageIndex && ["paragraph", "heading"].includes(x.kind) && boxOK3(x.source?.bbox) && (x.blockIds || []).some((id3) => blocks.get(id3)?.text?.trim()));
    if (bs[0].kind !== item.kind && ordinary.some((x) => item.kind === "header" ? x.source.bbox[3] <= item.source.bbox[1] : x.source.bbox[1] >= item.source.bbox[3])) {
      diagnostics.push({ code: "furniture-retained", itemId: item.id, reason: "ordinary text outside inferred edge" });
      continue;
    }
    add(item, item.kind, textEntry(item, bs[0], "text"));
  }
}
function groupFurnitureAssets(flow, assets, blocks, isEdited) {
  const assetGroups = /* @__PURE__ */ new Map();
  for (const item of flow.items.filter((i) => i.kind === "asset")) {
    const as = (item.assetIds || []).map((id3) => assets.get(id3)), bs = (item.blockIds || []).map((id3) => blocks.get(id3));
    if (!as.length || as.some((a) => !a || a.kind !== "image" || a.source?.pageIndex !== item.source?.pageIndex) || bs.some((b) => !b || b.text || isEdited(b)) || bs.some((b) => !(b.assetIds || []).some((id3) => item.assetIds.includes(id3))) || item.captionIds?.length) continue;
    const keys = as.map((a) => {
      const c = a.content, png = bytesKey(c?.bytes), mask = c?.mask ? bytesKey(c.mask.bytes) : "none";
      return png && mask && c.representation === "mupdf-decoded-png" && Array.isArray(a.source.transform) ? [png, mask, c.width, c.height, c.alpha, a.source.bbox, a.source.transform] : null;
    });
    if (keys.some((x) => !x)) continue;
    const key = JSON.stringify([item.source.bbox, keys]);
    if (!assetGroups.has(key)) assetGroups.set(key, []);
    assetGroups.get(key).push(item);
  }
  return assetGroups;
}
function selectAssetFurniture(flow, assets, blocks, isEdited, nearEdge, pageMap, add) {
  const assetGroups = groupFurnitureAssets(flow, assets, blocks, isEdited);
  for (const group of assetGroups.values()) {
    const first = group[0].assetIds.map((id3) => assets.get(id3).content);
    const identical = group.filter((item) => item.assetIds.every((id3, i) => {
      const c = assets.get(id3).content, ref = first[i];
      return sameBytes(c.bytes, ref.bytes) && (!c.mask && !ref.mask || c.mask && ref.mask && sameBytes(c.mask.bytes, ref.mask.bytes));
    }));
    if (new Set(identical.map((i) => i.source.pageIndex)).size < 2) continue;
    const supported = identical.filter((item) => nearEdge(item, "header") || nearEdge(item, "footer"));
    for (const item of identical) for (const edge of ["header", "footer"]) if (assetAtEdge(item, edge, nearEdge, supported, pageMap, flow, blocks)) {
      add(item, edge, { kind: "asset", itemId: item.id, source: clone(item.source), sourcePage: item.source.pageIndex, bbox: clone(item.source.bbox), blockIds: [...item.blockIds || []], assetIds: [...item.assetIds], renderAssetId: item.renderAssetId ?? null, assets: item.assetIds.map((id3) => ({ id: id3, source: clone(assets.get(id3).source) })) });
      break;
    }
  }
}
function selectPageCounters(flow, selected, blocks, isEdited, nearEdge, document, add, textEntry) {
  const counters = /* @__PURE__ */ new Map();
  for (const item of flow.items) {
    if (selected.has(item.id) || item.kind !== "paragraph" || item.inline || item.assetIds?.length || item.blockIds?.length !== 1) continue;
    const b = blocks.get(item.blockIds[0]), pi = item.source?.pageIndex;
    if (unsupportedCounter(b, pi, item, isEdited, nearEdge, document)) continue;
    const style = (b.source.characters || []).map((c) => c.styleId).filter((id3, i, a) => i === 0 || id3 !== a[i - 1]);
    const key = JSON.stringify([b.source.bbox, b.styleId, style]);
    if (!counters.has(key)) counters.set(key, []);
    counters.get(key).push({ item, b });
  }
  for (const group of counters.values()) if (new Set(group.map((x) => x.item.source.pageIndex)).size >= 2) for (const { item, b } of group) add(item, "footer", textEntry(item, b, "counter"));
}
function buildFurniturePlan({ document, flow, editedBlockIds = [] } = {}) {
  if (document?.schema !== "falsify.paper-document.v1" || !Array.isArray(document.pages) || !Array.isArray(document.blocks) || !Array.isArray(document.assets) || flow?.schema !== "falsify.paper-flow.v1" || flow.sourceSha256 !== document.sourceSha256 || !Array.isArray(flow.items) || !Array.isArray(editedBlockIds)) throw new TypeError("Expected source-bound document and flow");
  const blocks = new Map([...document.blocks, ...flow.fragments || []].map((b) => [b.id, b]));
  const assets = new Map(document.assets.map((a) => [a.id, a]));
  const edited = new Set(editedBlockIds), diagnostics = [], pages = document.pages.map((p) => ({ sourcePage: p.sourcePageIndex, header: [], footer: [] }));
  const pageMap = new Map(document.pages.map((p, i) => [p.sourcePageIndex, { page: p, plan: pages[i] }]));
  const selected = /* @__PURE__ */ new Set();
  const isEdited = (b) => edited.has(b.id) || b.parentBlockId && edited.has(b.parentBlockId);
  const textEntry = (item, b, kind) => ({ kind, itemId: item.id, blockId: b.id, source: clone(b.source), bbox: clone(b.source.bbox), sourcePage: b.source.pageIndex, text: b.text, styleId: b.styleId ?? null, parentBlockId: b.parentBlockId ?? null });
  const add = (item, edge, entry) => {
    pageMap.get(item.source.pageIndex).plan[edge].push(entry);
    selected.add(item.id);
  };
  selectTextFurniture(flow, pageMap, blocks, isEdited, diagnostics, add, textEntry);
  const nearEdge = (item, edge) => {
    const pair = pageMap.get(item.source?.pageIndex), box5 = item.source?.bbox;
    if (!pair || !inside(box5, pair.page)) return false;
    const refs = pair.plan[edge].filter((e) => e.kind === "text");
    if (!refs.length) return false;
    const near3 = refs.some((e) => box5[1] <= e.bbox[3] + 20 && box5[3] >= e.bbox[1] - 20);
    if (!near3) return false;
    const body = flow.items.filter((x) => x.source?.pageIndex === item.source.pageIndex && !["header", "footer", "asset"].includes(x.kind) && x.id !== item.id && (x.blockIds || []).some((id3) => blocks.get(id3)?.text) && boxOK3(x.source?.bbox));
    return edge === "header" ? body.every((x) => x.source.bbox[2] <= box5[0] || x.source.bbox[0] >= box5[2] || box5[3] <= x.source.bbox[1]) : body.every((x) => x.source.bbox[2] <= box5[0] || x.source.bbox[0] >= box5[2] || box5[1] >= x.source.bbox[3]);
  };
  selectAssetFurniture(flow, assets, blocks, isEdited, nearEdge, pageMap, add);
  selectPageCounters(flow, selected, blocks, isEdited, nearEdge, document, add, textEntry);
  const margins = { top: 36, right: 36, bottom: 36, left: 36 };
  for (const { sourcePage, header, footer } of pages) {
    const p = pageMap.get(sourcePage).page;
    for (const e of header) margins.top = Math.max(margins.top, e.bbox[3] + Math.max(4, e.bbox[3] - e.bbox[1]));
    for (const e of footer) margins.bottom = Math.max(margins.bottom, p.height - e.bbox[1] + Math.max(4, e.bbox[3] - e.bbox[1]));
  }
  if (document.pages.some((p) => margins.top + margins.bottom >= p.height || margins.left + margins.right >= p.width)) {
    diagnostics.push({ code: "furniture-impossible-space", margins: { ...margins }, pages: document.pages.filter((p) => margins.top + margins.bottom >= p.height || margins.left + margins.right >= p.width).map((p) => ({ sourcePage: p.sourcePageIndex, width: p.width, height: p.height })) });
    for (const p of pages) {
      p.header = [];
      p.footer = [];
    }
    selected.clear();
    margins.top = 36;
    margins.bottom = 36;
  }
  const excludedItemIds = flow.items.filter((i) => selected.has(i.id)).map((i) => i.id);
  const excludedBlockIds = flow.items.filter((i) => selected.has(i.id)).flatMap((i) => i.blockIds || []);
  return { sourceSha256: document.sourceSha256, margins, pages, excludedBlockIds, excludedItemIds, diagnostics };
}
var boxOK3, inside, clone, bytesKey, sameBytes;
var init_paper_furniture = __esm({
  "src/paper-furniture.mjs"() {
    init_paragraph_pdf_crypto();
    boxOK3 = (b) => Array.isArray(b) && b.length === 4 && b.every(Number.isFinite) && b[0] < b[2] && b[1] < b[3];
    inside = (b, p) => boxOK3(b) && b[0] >= 0 && b[1] >= 0 && b[2] <= p.width && b[3] <= p.height;
    clone = (value) => structuredClone(value);
    bytesKey = (b) => b instanceof Uint8Array && b.length ? `${b.length}:${hex(b)}` : null;
    sameBytes = (a, b) => a instanceof Uint8Array && b instanceof Uint8Array && a.length === b.length && a.every((v, i) => v === b[i]);
  }
});

// src/paper-document.mjs
init_paragraph_pdf_crypto();
import * as mupdf from "./browser-pdf-vendor/mupdf.js";
var HASH = /^[a-f0-9]{64}$/;
var MAX_BYTES = 25 * 1024 * 1024;
var id = (kind, value) => `${kind}-${hex(new TextEncoder().encode(JSON.stringify(value))).slice(0, 24)}`;
var checkAbort = (signal) => {
  if (signal?.aborted) {
    const e = new Error("Document reading cancelled");
    e.name = "AbortError";
    e.code = "aborted";
    throw e;
  }
};
var boxOK = (b) => Array.isArray(b) && b.length === 4 && b.every(Number.isFinite) && b[0] <= b[2] && b[1] <= b[3];
var cloneBox = (b) => boxOK(b) ? [...b] : null;
var quadBox = (q) => q?.length === 8 ? [Math.min(q[0], q[2], q[4], q[6]), Math.min(q[1], q[3], q[5], q[7]), Math.max(q[0], q[2], q[4], q[6]), Math.max(q[1], q[3], q[5], q[7])] : null;
function validObservedPage(page) {
  return !(!page || !Number.isFinite(page.width) || !Number.isFinite(page.height) || page.width <= 0 || page.height <= 0 || !Array.isArray(page.blocks) || !Array.isArray(page.images));
}
function validLineRanges(item, chars) {
  return !(item.lines && (!Array.isArray(item.lines) || item.lines.some((line) => !Number.isInteger(line.start) || !Number.isInteger(line.end) || line.start < 0 || line.start > line.end || line.end > chars.length)));
}
function observedStyle(c) {
  return { fontName: typeof c.fontName === "string" ? c.fontName : null, size: Number.isFinite(c.size) ? c.size : null, color: Array.isArray(c.color) ? [...c.color] : null };
}
function normalizeDocument({ sourceSha256, pages, signal } = {}) {
  checkAbort(signal);
  if (typeof sourceSha256 !== "string" || !HASH.test(sourceSha256) || !Array.isArray(pages)) throw new TypeError("Expected lowercase sourceSha256 and observed pages");
  const model = { schema: "falsify.paper-document.v1", sourceSha256, pages: [], blocks: [], styles: [], assets: [], relations: [], diagnostics: [] };
  const styles = /* @__PURE__ */ new Map();
  function normalizePage(pageIndex) {
    checkAbort(signal);
    const page = pages[pageIndex];
    if (!validObservedPage(page)) throw new TypeError("Invalid observed page");
    let offset = 0, pageText = "";
    const blocks = [];
    function normalizeBlock(index) {
      checkAbort(signal);
      const item = page.blocks[index];
      if (!Array.isArray(item.chars)) throw new TypeError("Invalid observed block characters");
      const start = offset, chars = [], styleIds = [];
      let text = "";
      for (const c of item.chars) {
        if (typeof c.text !== "string") throw new TypeError("Invalid observed character");
        const from = offset;
        offset += c.text.length;
        text += c.text;
        const style = observedStyle(c);
        const key = JSON.stringify(style);
        let styleId = styles.get(key);
        if (!styleId) {
          styleId = id("style", [sourceSha256, style]);
          styles.set(key, styleId);
          model.styles.push({ id: styleId, ...style });
        }
        styleIds.push(styleId);
        chars.push({ start: from, end: offset, bbox: cloneBox(c.bbox), styleId });
      }
      pageText += text;
      if (!text.length) return;
      const bbox = cloneBox(item.bbox);
      if (!bbox || chars.some((c) => !c.bbox)) model.diagnostics.push({ code: "text-geometry-unavailable", pageIndex, blockIndex: index });
      if (!validLineRanges(item, chars)) throw new TypeError("Invalid observed line ranges");
      const lines = Array.isArray(item.lines) ? item.lines.map((line) => ({
        range: { start: line.start === chars.length ? offset : chars[line.start].start, end: line.end === 0 ? start : chars[line.end - 1].end },
        bbox: cloneBox(line.bbox),
        direction: Array.isArray(line.direction) ? [...line.direction] : null,
        writingMode: Number.isFinite(line.writingMode) ? line.writingMode : null,
        baseline: line.baseline ? line.baseline.map((p) => [...p]) : null
      })) : [];
      if (!lines.length) model.diagnostics.push({ code: "line-boundaries-unavailable", pageIndex, blockIndex: index });
      blocks.push({ id: id("block", [sourceSha256, pageIndex, start, offset]), kind: "paragraph", text, source: { pageIndex, bbox, range: { start, end: offset }, characters: chars, lines, readerPosition: Number.isInteger(item.readerPosition) ? item.readerPosition : null }, styleId: styleIds.every((s) => s === styleIds[0]) ? styleIds[0] : null, assetIds: [], captionIds: [] });
    }
    for (let index = 0; index < page.blocks.length; index++) normalizeBlock(index);
    let ordered = blocks, gutter = null;
    orderColumns();
    function orderColumns() {
      if (blocks.length >= 2 && blocks.every((b) => b.source.bbox)) {
        const edges = [...new Set(blocks.flatMap((b) => [b.source.bbox[0], b.source.bbox[2]]))].sort((a, b) => a - b);
        const candidates = [];
        for (let i = 0; i < edges.length - 1; i++) {
          const l = edges[i], r = edges[i + 1], mid = (l + r) / 2;
          if (r - l >= Math.max(12, page.width * 0.025) && blocks.every((b) => b.source.bbox[2] <= mid || b.source.bbox[0] >= mid)) {
            const left = blocks.filter((b) => b.source.bbox[2] <= mid), right = blocks.filter((b) => b.source.bbox[0] >= mid);
            if (left.length >= 2 && right.length >= 2 && Math.max(...left.map((b) => b.source.bbox[3])) >= Math.min(...right.map((b) => b.source.bbox[1])) && Math.max(...right.map((b) => b.source.bbox[3])) >= Math.min(...left.map((b) => b.source.bbox[1]))) candidates.push({ l, r, left, right });
          }
        }
        if (candidates.length === 1) {
          const c = candidates[0];
          gutter = [c.l, c.r];
          const order = (a, b) => a.source.bbox[1] - b.source.bbox[1] || a.source.bbox[0] - b.source.bbox[0] || a.source.range.start - b.source.range.start;
          ordered = [...c.left.sort(order), ...c.right.sort(order)];
        }
      }
    }
    if (!gutter && blocks.length > 1) model.diagnostics.push({ code: "reading-order-unresolved", pageIndex, detail: "Reader order retained; no unique page-wide column gutter established." });
    model.pages.push({ sourcePageIndex: pageIndex, width: page.width, height: page.height, text: pageText, geometry: page.geometry ?? { frame: "caller-observed", originalPageMapping: "unverified" }, readingOrder: gutter ? "geometry-columns" : "reader", columnGutter: gutter });
    if (gutter) model.diagnostics.push({ code: "reading-order-heuristic", pageIndex, detail: "Column gutter ordering is geometric, not semantic proof." });
    if (page.geometry?.originalPageMapping !== "verified") model.diagnostics.push({ code: "original-page-geometry-unverified", pageIndex, detail: "Source boxes are in the observed frame; mapping to original PDF coordinates is not established." });
    model.blocks.push(...ordered);
    function normalizeImage(index) {
      const image = page.images[index], bbox = cloneBox(image.bbox), assetId = id("asset", [sourceSha256, pageIndex, index, bbox]);
      const source = { pageIndex, bbox, occurrence: index, readerPosition: Number.isInteger(image.readerPosition) ? image.readerPosition : null, transform: Array.isArray(image.transform) ? [...image.transform] : null };
      model.assets.push({ id: assetId, kind: "image", source, content: image.content ?? null });
      model.blocks.push({ id: id("figure", [sourceSha256, pageIndex, index, bbox]), kind: "figure", text: "", source, styleId: null, assetIds: [assetId], captionIds: [] });
      if (!bbox) model.diagnostics.push({ code: "image-geometry-unavailable", pageIndex, occurrence: index });
      if (!image.content) model.diagnostics.push({ code: "image-content-unavailable", pageIndex, occurrence: index });
    }
    for (let index = 0; index < page.images.length; index++) normalizeImage(index);
    if (!blocks.length) model.diagnostics.push({ code: "no-extracted-text", pageIndex });
  }
  for (let pageIndex = 0; pageIndex < pages.length; pageIndex++) normalizePage(pageIndex);
  model.diagnostics.push({ code: "font-program-unavailable", detail: "Structured-text Font exposes observed names, not source font programs or verified PDF resource identity." });
  model.diagnostics.push({ code: "semantic-structure-unavailable", detail: "Text block kinds are placeholders; caption links, vector assets and OCR are not recovered." });
  return model;
}
function matchRemaining(source, remaining) {
  const matched = /* @__PURE__ */ new Set();
  for (const x of remaining) {
    const candidates = [];
    for (let i = 0; i < source.length; i++) {
      const y = source[i];
      if (!matched.has(i) && String.fromCharCode(y.text.codePointAt(0)) === x.text && y.c.bbox?.every((v, j) => Math.abs(v - x.bbox[j]) < 0.02)) candidates.push(i);
    }
    if (candidates.length !== 1) return null;
    matched.add(candidates[0]);
  }
  return matched;
}
function sameRaster(before, after) {
  return !(before.width !== after.width || before.height !== after.height || before.pixels.length !== after.pixels.length || before.pixels.some((v, i) => v !== after.pixels[i]));
}
function canProbePage(box5, transform, pageInfo) {
  return !(!boxOK(box5) || !transform || transform[1] !== 0 || transform[2] !== 0 || pageInfo.width * pageInfo.height * 4 > 12e6);
}
function probeOcclusion(bytes, model, pageIndex, asset, signal) {
  const pageInfo = model.pages[pageIndex], box5 = asset.source.bbox, transform = pageInfo.geometry?.pageTransform;
  if (!canProbePage(box5, transform, pageInfo)) return null;
  const source = model.blocks.filter((b) => b.text && b.source.pageIndex === pageIndex).flatMap((b) => b.source.characters.map((c) => ({ c, text: pageInfo.text.slice(c.start, c.end) })));
  const overlaps5 = (b) => boxOK(b) && b[0] < box5[2] && box5[0] < b[2] && b[1] < box5[3] && box5[1] < b[3];
  if (!source.some((x) => overlaps5(x.c.bbox))) return null;
  let doc, page, annot, st, pix;
  try {
    checkAbort(signal);
    doc = mupdf.Document.openDocument(bytes, "application/pdf").asPDF();
    page = doc.loadPage(pageIndex);
    const raster = () => {
      pix = page.toPixmap([2, 0, 0, 2, 0, 0], mupdf.ColorSpace.DeviceRGB, false);
      try {
        return { width: pix.getWidth(), height: pix.getHeight(), pixels: Uint8Array.from(pix.getPixels()) };
      } finally {
        pix.destroy();
        pix = null;
      }
    };
    const before = raster();
    annot = page.createAnnotation("Redact");
    annot.setRect(box5);
    annot.update();
    page.applyRedactions(false, mupdf.PDFPage.REDACT_IMAGE_NONE, mupdf.PDFPage.REDACT_LINE_ART_NONE, mupdf.PDFPage.REDACT_TEXT_REMOVE);
    const after = raster();
    if (!sameRaster(before, after)) return null;
    st = page.toStructuredText("preserve-whitespace,preserve-images");
    const remaining = [];
    st.walk({ onChar(text, origin, font, size, quad) {
      remaining.push({ text, bbox: quadBox(quad) });
    }, onImageBlock(b, t, image) {
      image.destroy();
    } });
    const matched = matchRemaining(source, remaining);
    if (!matched) return null;
    const removed = source.filter((x, i) => !matched.has(i));
    if (!removed.length || removed.some((x) => !overlaps5(x.c.bbox))) return null;
    const ranges = [];
    for (const x of removed) {
      const last = ranges.at(-1);
      if (last && last.end === x.c.start) last.end = x.c.end;
      else ranges.push({ start: x.c.start, end: x.c.end });
    }
    return { sourceSha256: model.sourceSha256, pageIndex, assetId: asset.id, bbox: [...box5], ranges, proof: { scale: 2, changedChannels: 0, removedCharacters: removed.length } };
  } catch (e) {
    if (e?.name === "AbortError") throw e;
    return null;
  } finally {
    pix?.destroy();
    st?.destroy();
    annot?.destroy();
    page?.destroy();
    doc?.destroy();
  }
}
function validateDocumentInput(file, fileHash) {
  if (fileHash !== void 0 && (typeof fileHash !== "string" || !/^[a-f0-9]{64}$/i.test(fileHash))) throw new TypeError("fileHash must be a SHA-256 hex digest");
  if (Number.isFinite(file?.size) && file.size > MAX_BYTES) throw new Error("PDF exceeds 25 MiB");
}
async function readDocument({ file, fileHash, signal } = {}) {
  checkAbort(signal);
  validateDocumentInput(file, fileHash);
  const bytes = file instanceof Uint8Array ? new Uint8Array(file) : file?.bytes instanceof Uint8Array ? new Uint8Array(file.bytes) : typeof file?.arrayBuffer === "function" ? new Uint8Array(await file.arrayBuffer()) : null;
  checkAbort(signal);
  if (!bytes?.length || bytes.length > MAX_BYTES) throw new Error("Expected a PDF within 25 MiB");
  const sourceSha256 = hex(bytes);
  if (fileHash && sourceSha256 !== fileHash.toLowerCase()) {
    const e = new Error("Source hash mismatch");
    e.code = "stale-source";
    throw e;
  }
  let doc;
  const pages = [];
  function readPage(i) {
    checkAbort(signal);
    let page, st;
    try {
      page = doc.loadPage(i);
      const bounds = page.getBounds();
      if (bounds[0] !== 0 || bounds[1] !== 0) throw new Error("Unsupported page origin");
      const observed = { width: bounds[2] - bounds[0], height: bounds[3] - bounds[1], geometry: { frame: "mupdf-display", bounds: [...bounds], pageTransform: [...page.getTransform()], originalPageMapping: "unverified" }, blocks: [], images: [] };
      let block, line, readerPosition = 0;
      st = page.toStructuredText("preserve-whitespace,preserve-images");
      st.walk({
        beginTextBlock(bbox) {
          checkAbort(signal);
          block = { bbox: [...bbox], chars: [], lines: [], readerPosition: readerPosition++ };
          observed.blocks.push(block);
        },
        beginLine(bbox, writingMode, direction) {
          checkAbort(signal);
          line = { bbox: [...bbox], writingMode, direction: [...direction], start: block.chars.length, end: block.chars.length, baseline: null };
          block.lines.push(line);
        },
        onChar(text, origin, font, size, quad, color) {
          checkAbort(signal);
          if (!block || !line) throw new Error("Unexpected character outside text line");
          block.chars.push({ text, bbox: quadBox(quad), fontName: font.getName(), size, color: color ? [...color] : null });
          line.end = block.chars.length;
          const point = [...origin];
          if (!line.baseline) line.baseline = [point, point];
          else line.baseline[1] = point;
        },
        endLine() {
          line = null;
        },
        endTextBlock() {
          block = null;
        },
        onImageBlock(bbox, transform, image) {
          checkAbort(signal);
          let pixmap, mask, maskPixmap, content = null;
          try {
            pixmap = image.toPixmap();
            mask = image.getMask();
            if (mask) maskPixmap = mask.toPixmap();
            content = { representation: "mupdf-decoded-png", bytes: pixmap.asPNG().slice(), width: pixmap.getWidth(), height: pixmap.getHeight(), alpha: !!pixmap.getAlpha(), mask: maskPixmap ? { bytes: maskPixmap.asPNG().slice(), width: maskPixmap.getWidth(), height: maskPixmap.getHeight(), alpha: !!maskPixmap.getAlpha() } : null };
          } catch {
          } finally {
            maskPixmap?.destroy();
            mask?.destroy();
            pixmap?.destroy();
            image.destroy();
          }
          observed.images.push({ bbox: [...bbox], transform: [...transform], readerPosition: readerPosition++, content });
        }
      });
      let scalarText;
      try {
        const json = JSON.parse(st.asJSON());
        if (!Array.isArray(json.blocks)) throw new Error("Missing blocks");
        scalarText = json.blocks.filter((b) => b.type === "text").flatMap((b) => {
          if (!Array.isArray(b.lines)) throw new Error("Missing lines");
          return b.lines.flatMap((l) => {
            if (typeof l.text !== "string") throw new Error("Missing text");
            return [...l.text];
          });
        });
        const chars = observed.blocks.flatMap((b) => b.chars);
        if (chars.length !== scalarText.length || scalarText.some((s, j) => {
          const cp = s.codePointAt(0);
          return cp >= 55296 && cp <= 57343 || chars[j].text !== String.fromCharCode(cp);
        })) throw new Error("Reader streams differ");
        chars.forEach((c, j) => {
          c.text = scalarText[j];
        });
      } catch (cause) {
        const e = new Error("Unicode-preserving structured text correspondence unavailable", { cause });
        e.code = "unicode-extraction-unavailable";
        throw e;
      }
      pages.push(observed);
    } finally {
      st?.destroy();
      page?.destroy();
    }
  }
  try {
    doc = mupdf.Document.openDocument(bytes, "application/pdf").asPDF();
    if (!doc || doc.needsPassword()) throw new Error("Unsupported PDF");
    for (let i = 0; i < doc.countPages(); i++) {
      readPage(i);
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
  } finally {
    doc?.destroy();
  }
  checkAbort(signal);
  const model = normalizeDocument({ sourceSha256, pages, signal });
  model.occlusions = [];
  function inspectOcclusion(index, asset) {
    checkAbort(signal);
    const b = asset.source.bbox, pi = asset.source.pageIndex;
    const candidate = boxOK(b) && model.blocks.some((x) => x.text && x.source.pageIndex === pi && x.source.characters.some((c) => boxOK(c.bbox) && c.bbox[0] < b[2] && b[0] < c.bbox[2] && c.bbox[1] < b[3] && b[1] < c.bbox[3]));
    if (!candidate) return;
    const evidence = index < 32 ? probeOcclusion(bytes, model, pi, asset, signal) : null;
    if (evidence) model.occlusions.push(evidence);
    else model.diagnostics.push({ code: "occlusion-unavailable", pageIndex: pi, assetId: asset.id, detail: "Candidate did not establish unchanged raster and unambiguous removed source characters." });
  }
  for (const [index, asset] of model.assets.entries()) inspectOcclusion(index, asset);
  return model;
}

// src/paper-source-spacing.mjs
init_paragraph_pdf_crypto();
var abort = (signal) => {
  if (signal?.aborted) throw new DOMException("Source spacing cancelled", "AbortError");
};
var near = (a, b, t = 0.5) => Number.isFinite(a) && Number.isFinite(b) && Math.abs(a - b) <= t;
var validBox = (b) => Array.isArray(b) && b.length === 4 && b.every(Number.isFinite) && b[0] <= b[2] && b[1] <= b[3];
var strip = (text) => text.replace(/\s/gu, "");
function validSpacingLine(r, range, line, base) {
  return !(!r || !range || !Number.isInteger(r.start) || !Number.isInteger(r.end) || r.start < range.start || r.end > range.end || r.start >= r.end) && validSpacingOrientation(line, base);
}
function validSpacingOrientation(line, base) {
  return !(line.writingMode !== 0 || !Array.isArray(line.direction) || !near(line.direction[0], 1, 0.01) || !near(line.direction[1], 0, 0.01) || !Array.isArray(base) || base.length !== 2 || !near(base[0]?.[1], base[1]?.[1], 0.1));
}
function validSpacingItem(item) {
  return !(typeof item.str !== "string" || !/\s/u.test(item.str) || item.dir !== "ltr" || !Array.isArray(item.transform) || item.transform.length !== 6 || !item.transform.every(Number.isFinite) || !near(item.transform[1], 0, 0.01) || !near(item.transform[2], 0, 0.01) || !Number.isFinite(item.width) || item.width <= 0);
}
function sourceLines(view, p) {
  const lines = [];
  for (const b of view.blocks || []) if (b.source?.pageIndex === p && typeof b.text === "string") for (const line of b.source.lines || []) {
    const r = line.range, base = line.baseline, range = b.source.range;
    if (!validSpacingLine(r, range, line, base)) continue;
    const chars = (b.source.characters || []).filter((c) => c.start >= r.start && c.end <= r.end);
    if (!chars.length || chars.some((c) => !validBox(c.bbox)) || chars[0].start !== r.start || chars.at(-1).end !== r.end || chars.some((c, i) => i && c.start !== chars[i - 1].end)) continue;
    const text = b.text.slice(r.start - range.start, r.end - range.start);
    if (view.pages[p].text?.slice(r.start, r.end) !== text) continue;
    lines.push({ b, r, base, chars, text });
  }
  return lines;
}
function spacingOffsets(l, item) {
  const raw = [];
  for (let i = 0; i < l.text.length; i++) if (!/\s/u.test(l.text[i])) raw.push(i);
  let n = 0, pending = false;
  const offsets = [];
  for (let i = 0; i < item.str.length; i++) {
    if (/\s/u.test(item.str[i])) {
      if (n) pending = true;
      continue;
    }
    const pos = raw[n++];
    if (pending && n > 1 && pos === raw[n - 2] + 1) offsets.push(l.r.start + pos);
    pending = false;
  }
  return offsets;
}
function matchSpacingItems(content, lines, vp, evidence) {
  for (const item of content.items || []) {
    if (!validSpacingItem(item)) continue;
    const x = vp.transform[0] * item.transform[4] + vp.transform[2] * item.transform[5] + vp.transform[4], y = vp.transform[1] * item.transform[4] + vp.transform[3] * item.transform[5] + vp.transform[5];
    const candidates = lines.filter((l2) => near(l2.base[0][1], y, 0.5) && near(l2.chars[0].bbox[0], x, 1) && near(l2.chars.at(-1).bbox[2], x + item.width, 2) && strip(l2.text) === strip(item.str));
    if (candidates.length !== 1) continue;
    const l = candidates[0];
    const same2 = (content.items || []).filter((q) => q !== item && typeof q.str === "string" && Array.isArray(q.transform) && near(q.transform[4], item.transform[4], 0.5) && near(q.transform[5], item.transform[5], 0.5) && strip(q.str) === strip(item.str));
    if (same2.length) continue;
    const offsets = spacingOffsets(l, item);
    if (offsets.length) {
      l.b.source.wordSpaceOffsets = [.../* @__PURE__ */ new Set([...l.b.source.wordSpaceOffsets || [], ...offsets])].sort((a, b) => a - b);
      evidence.hints += offsets.length;
    }
    evidence.matchedLines++;
  }
}
function matchingFrame(frame, vp, model) {
  return !(frame?.frame !== "mupdf-display" || !Array.isArray(frame.pageTransform) || !Array.isArray(vp.transform) || frame.pageTransform.length !== 6 || vp.transform.length !== 6 || !frame.pageTransform.every((v, i) => near(v, vp.transform[i], 0.01)) || !near(model.width, vp.width, 0.01) || !near(model.height, vp.height, 0.01));
}
async function recoverSourceSpaces({ bytes, document, pdfjs, signal } = {}) {
  abort(signal);
  if (!(bytes instanceof Uint8Array) || !bytes.length || !document) throw new TypeError("Expected source bytes and document");
  const sourceSha256 = hex(bytes);
  if (document.sourceSha256 !== sourceSha256) {
    const e = new Error("Source hash mismatch");
    e.code = "stale-source";
    throw e;
  }
  const view = structuredClone(document), evidence = { pages: 0, matchedLines: 0, hints: 0 };
  for (const b of view.blocks || []) if (b.source) delete b.source.wordSpaceOffsets;
  if (!pdfjs?.getDocument) return { document: view, sourceSha256, evidence };
  const task = pdfjs.getDocument({ data: Uint8Array.from(bytes) });
  try {
    const pdf = await task.promise;
    abort(signal);
    if (pdf.numPages !== view.pages?.length) return { document: view, sourceSha256, evidence };
    for (let p = 0; p < pdf.numPages; p++) {
      abort(signal);
      const page = await pdf.getPage(p + 1);
      try {
        const vp = page.getViewport({ scale: 1 }), model = view.pages[p], frame = model?.geometry;
        if (!matchingFrame(frame, vp, model)) continue;
        evidence.pages++;
        const content = await page.getTextContent();
        abort(signal);
        const lines = sourceLines(view, p);
        matchSpacingItems(content, lines, vp, evidence);
      } finally {
        page.cleanup?.();
      }
    }
  } finally {
    await task.destroy();
  }
  abort(signal);
  return { document: view, sourceSha256, evidence };
}

// src/paper-source-links.mjs
init_paragraph_pdf_crypto();
import * as mupdf2 from "./browser-pdf-vendor/mupdf.js";
var abort2 = (signal) => {
  if (signal?.aborted) {
    const e = new Error("Source link reading cancelled");
    e.name = "AbortError";
    throw e;
  }
};
var box = (b) => Array.isArray(b) && b.length === 4 && b.every(Number.isFinite) && b[0] < b[2] && b[1] < b[3];
var SOURCE_LINK_TOLERANCE = 0.1;
var sourceGlyphInsideLink = (a, b) => a[0] >= b[0] - SOURCE_LINK_TOLERANCE && a[1] >= b[1] - SOURCE_LINK_TOLERANCE && a[2] <= b[2] + SOURCE_LINK_TOLERANCE && a[3] <= b[3] + SOURCE_LINK_TOLERANCE;
var overlaps = (a, b) => a[0] < b[2] && b[0] < a[2] && a[1] < b[3] && b[1] < a[3];
var pointIn = (p, b) => box(b) && p[0] >= b[0] && p[0] <= b[2] && p[1] >= b[1] && p[1] <= b[3];
var freeze = (value) => {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    Object.values(value).forEach(freeze);
    Object.freeze(value);
  }
  return value;
};
var same = (a, b) => Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((v, i) => Number.isFinite(v) && Math.abs(v - b[i]) < 0.01);
function characterRanges(selected, ambiguous) {
  const ranges = [];
  if (!ambiguous) for (const { block, c } of selected) {
    const last = ranges.at(-1);
    if (last && last.blockId === block.id && last.end === c.start) last.end = c.end;
    else ranges.push({ blockId: block.id, start: c.start, end: c.end });
  }
  return ranges;
}
function selectLinkCharacters(blocks, bounds) {
  const selected = [];
  for (const block of blocks) for (const c of block.source.characters) {
    if (box(c.bbox) && sourceGlyphInsideLink(c.bbox, bounds)) selected.push({ block, c });
  }
  return selected;
}
function sourceRelation(document, pageIndex, bounds, verified) {
  if (!verified || !box(bounds)) return { status: "unresolved", reason: verified ? "invalid-link-bounds" : "page-frame-unverified", ranges: [], assetIds: [] };
  const blocks = (document.blocks || []).filter((b) => b.source?.pageIndex === pageIndex && b.source.range && Array.isArray(b.source.characters));
  const selected = selectLinkCharacters(blocks, bounds);
  const ambiguous = selected.some((x, i) => selected.some((y, j) => i !== j && same(x.c.bbox, y.c.bbox)));
  const ranges = characterRanges(selected, ambiguous);
  const assetIds = (document.assets || []).filter((a) => a.source?.pageIndex === pageIndex && box(a.source.bbox) && overlaps(a.source.bbox, bounds)).map((a) => a.id);
  return { status: ambiguous ? "unresolved" : ranges.length ? "text" : assetIds.length ? "asset" : "unresolved", reason: ambiguous ? "ambiguous-character-geometry" : ranges.length ? "characters-within-subpixel-tolerance" : assetIds.length ? "overlapping-assets" : "no-unique-geometry", ranges, assetIds };
}
function targetRelation(document, pageIndex, point, verified) {
  if (!verified || !point || !point.every(Number.isFinite)) return { status: "page-anchor", reason: verified ? "position-unavailable" : "page-frame-unverified" };
  const chars = (document.blocks || []).filter((b) => b.source?.pageIndex === pageIndex && b.source.range).flatMap((b) => (b.source.characters || []).filter((c) => pointIn(point, c.bbox)).map((c) => ({ blockId: b.id, start: c.start, end: c.end })));
  if (chars.length === 1) return { status: "text", ...chars[0] };
  const assets = (document.assets || []).filter((a) => a.source?.pageIndex === pageIndex && pointIn(point, a.source.bbox));
  if (!chars.length && assets.length === 1) return { status: "asset", assetId: assets[0].id };
  return { status: "page-anchor", reason: chars.length > 1 || assets.length > 1 ? "ambiguous-geometry" : "no-unique-geometry" };
}
function validateSourceRanges(model) {
  for (const b of model.blocks) if (b.source?.range) {
    const r = b.source.range, text = model.pages[b.source.pageIndex]?.text;
    if (!Number.isSafeInteger(r.start) || !Number.isSafeInteger(r.end) || r.start < 0 || r.end < r.start || typeof b.text !== "string" || typeof text !== "string" || text.slice(r.start, r.end) !== b.text || !Array.isArray(b.source.characters) || b.source.characters.some((c) => !Number.isSafeInteger(c.start) || !Number.isSafeInteger(c.end) || c.start < r.start || c.end > r.end || c.start >= c.end)) throw new Error("Unsafe source character range");
  }
}
function describeDestination(dest, pageIndex, pdf) {
  const pos = dest.type === "XYZ" && Number.isFinite(dest.x) && Number.isFinite(dest.y) ? [dest.x, dest.y] : null;
  return { status: Number.isInteger(pageIndex) && pageIndex >= 0 && pageIndex < pdf.countPages() ? "resolved" : "unresolved", pageIndex: Number.isInteger(pageIndex) && pageIndex >= 0 && pageIndex < pdf.countPages() ? pageIndex : null, position: pos, destination: { type: dest.type, chapter: dest.chapter, page: dest.page, x: Number.isFinite(dest.x) ? dest.x : null, y: Number.isFinite(dest.y) ? dest.y : null, width: Number.isFinite(dest.width) ? dest.width : null, height: Number.isFinite(dest.height) ? dest.height : null, zoom: Number.isFinite(dest.zoom) ? dest.zoom : null } };
}
async function readSourceLinks({ bytes, document, signal } = {}) {
  abort2(signal);
  if (!(bytes instanceof Uint8Array) || !bytes.length || !document || !Array.isArray(document.pages) || !Array.isArray(document.blocks)) throw new TypeError("Expected source bytes and document");
  const snapshot = Uint8Array.from(bytes), sourceSha256 = hex(snapshot), model = structuredClone(document);
  if (model.sourceSha256 !== sourceSha256) throw new Error("Source hash mismatch");
  validateSourceRanges(model);
  let pdf;
  const links = [], frames = [];
  function inspectPage(i) {
    abort2(signal);
    const page = pdf.loadPage(i);
    let nativeLinks = [];
    try {
      let inspectLink = function(j) {
        abort2(signal);
        const link = nativeLinks[j], bbox = [...link.getBounds()], uri = link.getURI(), external = link.isExternal();
        let target = null;
        if (!external) {
          try {
            const dest = pdf.resolveLinkDestination(link), pageIndex = pdf.resolveLink(link);
            target = describeDestination(dest, pageIndex, pdf);
          } catch {
            target = { status: "unresolved", pageIndex: null, position: null };
          }
        }
        links.push({ id: `link-${hex(new TextEncoder().encode(JSON.stringify([sourceSha256, i, j]))).slice(0, 24)}`, source: { pageIndex: i, occurrence: j, bbox, frame: "mupdf-display", frameVerified: verified }, uri, external, relation: sourceRelation(model, i, bbox, verified), target });
      };
      const bounds = page.getBounds(), transform = page.getTransform(), p = model.pages[i], g = p.geometry;
      const verified = g?.frame === "mupdf-display" && same(g.bounds, bounds) && same(g.pageTransform, transform) && Math.abs(p.width - (bounds[2] - bounds[0])) < 0.01 && Math.abs(p.height - (bounds[3] - bounds[1])) < 0.01;
      frames.push({ pageIndex: i, bounds: [...bounds], pageTransform: [...transform], verified });
      nativeLinks = page.getLinks();
      for (let j = 0; j < nativeLinks.length; j++) inspectLink(j);
    } finally {
      for (const link of nativeLinks) link.destroy();
      page.destroy();
    }
  }
  try {
    pdf = mupdf2.Document.openDocument(snapshot, "application/pdf").asPDF();
    if (!pdf || pdf.needsPassword()) throw new Error("Unsupported PDF");
    if (pdf.countPages() !== model.pages.length) throw new Error("Source page count mismatch");
    for (let i = 0; i < pdf.countPages(); i++) {
      inspectPage(i);
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
    abort2(signal);
    for (const link of links) if (link.target?.status === "resolved") link.target.relation = targetRelation(model, link.target.pageIndex, link.target.position, frames[link.target.pageIndex].verified);
    return freeze({ schema: "falsify.paper-source-links.v1", sourceSha256, frames, links });
  } finally {
    pdf?.destroy();
  }
}

// src/paper-flow.mjs
init_paragraph_pdf_crypto();
var boxOK2 = (b) => Array.isArray(b) && b.length === 4 && b.every(Number.isFinite) && b[0] < b[2] && b[1] < b[3];
var overlap = (a, b) => a[0] < b[2] && b[0] < a[2] && a[1] < b[3] && b[1] < a[3];
var union = (boxes) => [Math.min(...boxes.map((b) => b[0])), Math.min(...boxes.map((b) => b[1])), Math.max(...boxes.map((b) => b[2])), Math.max(...boxes.map((b) => b[3]))];
var contains = (a, b) => b[0] >= a[0] - 1 && b[1] >= a[1] - 1 && b[2] <= a[2] + 1 && b[3] <= a[3] + 1;
var median = (xs) => {
  const a = [...xs].sort((x, y) => x - y);
  return a.length ? a[Math.floor(a.length / 2)] : 0;
};
var reading = (a, b) => (a.pos ?? Infinity) - (b.pos ?? Infinity) || a.index - b.index;
var geom = (a, b) => a.box[1] - b.box[1] || a.box[0] - b.box[0] || reading(a, b);
var textKey = (b) => (b.text || "").trim().replace(/\s+/g, " ");
var captionText = (text) => /^\s*(?:extended\s+data\s+)?(?:fig(?:ure)?\.?|table)\s*\d+[a-z]?\b/i.test(text || "") && !/^\s*(?:extended\s+data\s+)?(?:fig(?:ure)?\.?|table)\s*\d+[a-z]?\s+(?:shows?|is|are|was|were|illustrates?|presents?|reports?|demonstrates?|depicts?|lists?|contains?|summarizes?|provides?|compares?)\b/i.test(text || "");
var sameNumbers = (a, b, tolerance = 0.01) => Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((v, i) => Number.isFinite(v) && Number.isFinite(b[i]) && Math.abs(v - b[i]) < tolerance);
function validLinkedFrame(page, frame, s, g, link) {
  return !!page && !!frame?.verified && !!s?.frameVerified && s.frame === "mupdf-display" && g?.frame === "mupdf-display" && sameNumbers(frame.bounds, g.bounds) && sameNumbers(frame.pageTransform, g.pageTransform) && boxOK2(s.bbox) && typeof link.uri === "string" && !!link.uri && link.relation?.status === "text" && ["fully-contained-characters", "characters-within-subpixel-tolerance"].includes(link.relation.reason);
}
function validLinkedCharacters(chars, br, bbox) {
  return Array.isArray(chars) && chars.length && chars[0].start === br.start && chars.at(-1).end === br.end && !chars.some((c, i) => !boxOK2(c.bbox) || i && chars[i - 1].end !== c.start || !sourceGlyphInsideLink(c.bbox, bbox));
}
function linkedEdgeCandidates(document, inventory) {
  if (inventory?.schema !== "falsify.paper-source-links.v1" || inventory.sourceSha256 !== document.sourceSha256 || !Array.isArray(inventory.frames) || !Array.isArray(inventory.links)) return [];
  const result = [];
  function inspectLink(link) {
    const s = link.source, page = document.pages.find((p) => p.sourcePageIndex === s?.pageIndex), frame = inventory.frames.find((f) => f.pageIndex === s?.pageIndex), g = page?.geometry;
    if (!validLinkedFrame(page, frame, s, g, link)) return;
    const ranges = link.relation.ranges;
    if (!Array.isArray(ranges) || ranges.length !== 1) return;
    const r = ranges[0], b = document.blocks.find((b2) => b2.id === r.blockId && b2.source?.pageIndex === s.pageIndex), br = b?.source?.range;
    if (!br || r.start !== br.start || r.end !== br.end || !textKey(b) || !boxOK2(b.source.bbox) || page.text?.slice(br.start, br.end) !== b.text) return;
    const chars = b.source.characters;
    if (!validLinkedCharacters(chars, br, s.bbox)) return;
    const edge = b.source.bbox[3] <= page.height * 0.12 ? "header" : b.source.bbox[1] >= page.height * 0.88 ? "footer" : null;
    if (edge) result.push({ b, link, edge });
  }
  for (const link of inventory.links) inspectLink(link);
  return result.filter((x) => result.some((y) => y !== x && y.b.source.pageIndex !== x.b.source.pageIndex && y.edge === x.edge && y.link.uri === x.link.uri && textKey(y.b) === textKey(x.b) && sameNumbers(y.b.source.bbox, x.b.source.bbox, 2) && sameNumbers(y.link.source.bbox, x.link.source.bbox, 2)));
}
function physicalLine(prev, line, h, widestLine) {
  return prev && Math.abs(line.bbox[1] - prev.bbox[1]) < 0.5 && line.bbox[0] >= prev.bbox[2] - 1 && line.bbox[0] - prev.bbox[2] <= h * 2 && line.bbox[2] - prev.bbox[0] <= widestLine * 1.3;
}
function startsLineGroup(prev, sameColumn, samePhysicalLine, gap, h, indent, sizeChange) {
  return !prev || !sameColumn && !samePhysicalLine || gap < -h * 0.5 && !samePhysicalLine || gap > h * 0.8 || indent && !samePhysicalLine || sizeChange;
}
function splitBlock(b, hash2, styles) {
  const { lines, characters, range } = b.source || {};
  if (!b.text || !Array.isArray(lines) || lines.length < 2 || !Array.isArray(characters) || !range || lines.some((l) => !boxOK2(l.bbox) || !l.range)) return [b];
  if (lines[0].range.start !== range.start || lines.at(-1).range.end !== range.end || lines.some((l, i) => l.range.start >= l.range.end || i && lines[i - 1].range.end !== l.range.start)) return [b];
  const groups = [];
  const widestLine = Math.max(...lines.map((l) => l.bbox[2] - l.bbox[0]));
  function groupLine(line) {
    const group = groups.at(-1), prev = group?.at(-1), h = line.bbox[3] - line.bbox[1];
    const gap = prev ? line.bbox[1] - prev.bbox[3] : 0;
    const sameColumn = prev && Math.min(line.bbox[2], prev.bbox[2]) - Math.max(line.bbox[0], prev.bbox[0]) > Math.min(line.bbox[2] - line.bbox[0], prev.bbox[2] - prev.bbox[0]) * 0.3;
    const samePhysicalLine = physicalLine(prev, line, h, widestLine);
    const indent = prev && line.bbox[0] - prev.bbox[0] > h;
    const lineSize2 = (l) => median(characters.filter((c) => c.start >= l.range.start && c.end <= l.range.end).map((c) => styles.get(c.styleId)?.size).filter(Number.isFinite));
    const a = prev && lineSize2(prev), z = lineSize2(line);
    const sizeChange = a && z && Math.max(a, z) > Math.min(a, z) * 1.2;
    if (startsLineGroup(prev, sameColumn, samePhysicalLine, gap, h, indent, sizeChange)) groups.push([line]);
    else group.push(line);
  }
  for (const line of lines) groupLine(line);
  if (groups.length === 1) return [b];
  return groups.map((group) => {
    const start = group[0].range.start, end = group.at(-1).range.end;
    const chars = characters.filter((c) => c.start >= start && c.end <= end);
    const id3 = `fragment-${hex(new TextEncoder().encode(JSON.stringify([hash2, b.source.pageIndex, start, end]))).slice(0, 24)}`;
    return { ...b, id: id3, parentBlockId: b.id, text: b.text.slice(start - range.start, end - range.start), source: { ...b.source, bbox: union(group.map((l) => l.bbox)), range: { start, end }, characters: chars, lines: group } };
  });
}
function validInlineHost(host, lines, chars, range, replacements) {
  return !replacements.has(host.id) && !!host.text && Array.isArray(lines) && Array.isArray(chars) && !!range && lines.length >= 1 && boxOK2(host.source?.bbox);
}
function inlineFragments(blocks, hash2) {
  const replacements = /* @__PURE__ */ new Map(), groups = [];
  function inspectHost(host) {
    const lines = host.source?.lines, chars = host.source?.characters, range = host.source?.range;
    if (!validInlineHost(host, lines, chars, range, replacements)) return;
    const inserts = [];
    function inspectGuest(guest) {
      if (guest === host || replacements.has(guest.id) || !guest.text || guest.text.length > 80 || !boxOK2(guest.source?.bbox) || guest.source.pageIndex !== host.source.pageIndex) return;
      const gb = guest.source.bbox;
      if (!contains(host.source.bbox, gb) || gb[2] - gb[0] > (host.source.bbox[2] - host.source.bbox[0]) * 0.45) return;
      const line = lines.filter((l) => boxOK2(l.bbox) && l.range && gb[1] < l.bbox[3] && gb[3] > l.bbox[1] && gb[2] >= l.bbox[0] - 20 && gb[0] <= l.bbox[2] + 3).sort((a, b) => Math.min(gb[3], b.bbox[3]) - Math.max(gb[1], b.bbox[1]) - (Math.min(gb[3], a.bbox[3]) - Math.max(gb[1], a.bbox[1])))[0];
      if (!line) return;
      const lc = chars.filter((c) => c.start >= line.range.start && c.end <= line.range.end && boxOK2(c.bbox));
      const next = lc.find((c) => (c.bbox[0] + c.bbox[2]) / 2 >= (gb[0] + gb[2]) / 2);
      const at = next?.start ?? line.range.end;
      if (at < range.start || at >= range.end) return;
      inserts.push({ guest, at });
    }
    for (const guest of blocks) inspectGuest(guest);
    if (!inserts.length) return;
    inserts.sort((a, b) => a.at - b.at || a.guest.source.bbox[0] - b.guest.source.bbox[0]);
    const cuts = [range.start, ...new Set(inserts.map((x) => x.at).filter((at) => at > range.start)), range.end], parts = [];
    for (let i = 0; i < cuts.length - 1; i++) {
      const start = cuts[i], end = cuts[i + 1], partChars = chars.filter((c) => c.start >= start && c.end <= end);
      const partLines = lines.filter((l) => l.range && l.range.start < end && l.range.end > start).map((l) => ({ ...l, range: { start: Math.max(start, l.range.start), end: Math.min(end, l.range.end) }, bbox: union(partChars.filter((c) => c.start < l.range.end && c.end > l.range.start && boxOK2(c.bbox)).map((c) => c.bbox)) })).filter((l) => boxOK2(l.bbox));
      if (!partLines.length) {
        parts.length = 0;
        break;
      }
      const id3 = `fragment-${hex(new TextEncoder().encode(JSON.stringify([hash2, host.source.pageIndex, start, end]))).slice(0, 24)}`;
      parts.push({ ...host, id: id3, parentBlockId: host.parentBlockId || host.id, text: host.text.slice(start - range.start, end - range.start), source: { ...host.source, bbox: union(partLines.map((l) => l.bbox)), range: { start, end }, characters: partChars, lines: partLines } });
    }
    if (!parts.length) return;
    const order = inserts.filter((x) => x.at === range.start).map((x) => x.guest);
    for (let i = 0; i < parts.length; i++) {
      order.push(parts[i]);
      order.push(...inserts.filter((x) => x.at === cuts[i + 1]).map((x) => x.guest));
    }
    replacements.set(host.id, parts);
    for (const x of inserts) replacements.set(x.guest.id, null);
    groups.push(order);
  }
  for (const host of blocks) inspectHost(host);
  return { replacements, groups };
}
function occlusionFragments(block, evidence, hash2) {
  const range = block.source?.range, chars = block.source?.characters, lines = block.source?.lines;
  if (!range || !chars?.length || !lines?.length) return [block];
  const cuts = /* @__PURE__ */ new Set([range.start, range.end]);
  for (const e of evidence) for (const r of e.ranges) if (r.start >= range.start && r.end <= range.end) {
    cuts.add(r.start);
    cuts.add(r.end);
  }
  const sorted = [...cuts].sort((a, b) => a - b);
  if (sorted.length === 2) return [block];
  const parts = [];
  for (let i = 0; i < sorted.length - 1; i++) {
    const start = sorted[i], end = sorted[i + 1], cs = chars.filter((c) => c.start >= start && c.end <= end);
    if (!cs.length || cs.some((c) => !boxOK2(c.bbox))) return [block];
    const ls = lines.filter((l) => l.range.start < end && l.range.end > start).map((l) => ({ ...l, range: { start: Math.max(start, l.range.start), end: Math.min(end, l.range.end) }, bbox: union(cs.filter((c) => c.start < l.range.end && c.end > l.range.start).map((c) => c.bbox)) }));
    parts.push({ ...block, id: `fragment-${hex(new TextEncoder().encode(JSON.stringify([hash2, block.source.pageIndex, start, end]))).slice(0, 24)}`, parentBlockId: block.id, text: block.text.slice(start - range.start, end - range.start), source: { ...block.source, range: { start, end }, characters: cs, lines: ls, bbox: union(cs.map((c) => c.bbox)) } });
  }
  return parts;
}
function groupAndAssociateCaptions({ entries, flowBlocks, styles, page, pi, diagnostics, relations }) {
  const blockMap = new Map(flowBlocks.map((b) => [b.id, b]));
  const signature = (e) => {
    const chars = e.blockIds.flatMap((id3) => blockMap.get(id3)?.source?.characters || []);
    const counts = /* @__PURE__ */ new Map();
    for (const c of chars) {
      const s = styles.get(c.styleId);
      if (!s?.fontName || !Number.isFinite(s.size)) continue;
      const key = `${s.fontName.replace(/(?:Bold|Semibold|Italic|Oblique)/gi, "")}|${Math.round(s.size * 10) / 10}`;
      counts.set(key, (counts.get(key) || 0) + 1);
    }
    return [...counts].sort((a, b) => b[1] - a[1])[0]?.[0];
  };
  const bounds = (e) => e.blockIds.map((id3) => blockMap.get(id3)?.source?.range).filter(Boolean);
  const start = (e) => Math.min(...bounds(e).map((r) => r.start));
  const end = (e) => {
    const ranges = bounds(e).sort((a, b) => a.start - b.start || a.end - b.end);
    let last = ranges[0]?.end;
    for (const r of ranges.slice(1)) {
      if (r.start > last) break;
      last = Math.max(last, r.end);
    }
    return last;
  };
  const lineCount = (e) => e.blockIds.reduce((n, id3) => n + (blockMap.get(id3)?.source?.lines?.length || 0), 0);
  function groupCaption(caption) {
    let last = caption;
    const members = [caption];
    while (true) {
      const lastEnd = end(last), sig = signature(last);
      if (!Number.isFinite(lastEnd) || !sig) break;
      const next = entries.filter((e) => e.kind === "paragraph" && !members.includes(e) && boxOK2(e.box) && start(e) === lastEnd && signature(e) === sig && lineCount(e) >= 1);
      const eligible = next.filter((e) => {
        const h = median(last.blockIds.flatMap((id3) => (blockMap.get(id3)?.source?.lines || []).map((l) => boxOK2(l.bbox) ? l.bbox[3] - l.bbox[1] : 0)).filter(Boolean));
        if (!h) return false;
        const sameColumn = Math.min(last.box[2], e.box[2]) - Math.max(last.box[0], e.box[0]) > Math.min(last.box[2] - last.box[0], e.box[2] - e.box[0]) * 0.5;
        const gap = e.box[1] - last.box[3];
        const adjacent = sameColumn && gap >= -h && gap <= h;
        const wrap = !sameColumn && e.box[0] > last.box[2] && lineCount(last) >= 2 && lineCount(e) >= 2 && Math.abs(e.box[1] - caption.box[1]) <= h && last.box[3] > e.box[1] + 2 * h;
        if (!adjacent && !wrap) return false;
        const corridor = wrap ? [e.box[0], e.box[1], e.box[2], e.box[1] + h] : [Math.min(last.box[0], e.box[0]), Math.min(last.box[3], e.box[1]), Math.max(last.box[2], e.box[2]), Math.max(last.box[3], e.box[1])];
        return !entries.some((x) => x !== last && x !== e && !members.includes(x) && !["header", "footer"].includes(x.kind) && boxOK2(x.box) && overlap(corridor, x.box));
      });
      if (eligible.length !== 1) break;
      last = eligible[0];
      members.push(last);
    }
    if (members.length > 1) {
      const ids = [], joiners = [];
      for (const member of members) {
        if (ids.length) joiners.push(" ");
        ids.push(...member.blockIds);
        if (member.inline) joiners.push(...member.joiners);
        else for (let i = 1; i < member.blockIds.length; i++) joiners.push("");
      }
      caption.blockIds = ids;
      caption.inline = true;
      caption.joiners = joiners;
      caption.memberBoxes = members.map((e) => [...e.box]);
      caption.box = union(caption.memberBoxes);
      caption.source.bbox = [...caption.box];
      for (const member of members.slice(1)) entries.splice(entries.indexOf(member), 1);
      diagnostics.push({ code: "caption-continuation-grouped", pageIndex: pi, itemId: caption.id, memberItemIds: members.map((e) => e.id), blockIds: [...ids] });
    }
  }
  for (const caption of entries.filter((e) => e.kind === "caption" && boxOK2(e.box))) groupCaption(caption);
  const captionCandidates = (caption) => {
    return entries.filter((x) => x.kind === "asset" && boxOK2(x.box) && x.box[0] < caption.box[2] && caption.box[0] < x.box[2]).map((x) => {
      const position = caption.box[3] <= x.box[1] ? "above" : caption.box[1] >= x.box[3] ? "below" : null;
      const gap = position === "above" ? x.box[1] - caption.box[3] : position === "below" ? caption.box[1] - x.box[3] : Infinity;
      const area3 = (x.box[2] - x.box[0]) * (x.box[3] - x.box[1]);
      return { x, position, gap, area: area3 };
    }).filter((c) => c.position && c.gap <= Math.max(30, page.height * 0.05)).sort((a, b) => a.gap - b.gap || b.area - a.area);
  };
  const captionEntries = entries.filter((x) => x.kind === "caption" && boxOK2(x.box));
  const clear = captionEntries.filter((c) => !/^\s*table\s*\d/i.test(c.blockIds.map((id3) => flowBlocks.find((b) => b.id === id3)?.text || "").join(""))).map((c) => captionCandidates(c)).filter((xs) => xs.length === 1 || xs.length > 1 && xs[1].gap - xs[0].gap > 10).map((xs) => xs[0].position);
  const below = clear.filter((x) => x === "below").length, above = clear.filter((x) => x === "above").length, preferred = below >= 2 && above === 0 ? "below" : above >= 2 && below === 0 ? "above" : null;
  function associateCaption(caption) {
    const table = /^\s*(?:extended\s+data\s+)?table\s*\d/i.test(caption.blockIds.map((id3) => flowBlocks.find((b) => b.id === id3)?.text || "").join(""));
    let near3 = captionCandidates(caption);
    if (!table && preferred && near3.length > 1 && near3[1].gap - near3[0].gap <= 10) {
      const consistent = near3.filter((x) => x.position === preferred);
      if (consistent.length === 1) near3 = consistent;
    }
    const best = near3[0];
    if (best && (near3.length === 1 || near3[1].gap - best.gap > 10 || table && best.position === "above" && best.area > near3[1].area * 2 && best.gap < near3[1].gap)) {
      best.x.captionIds.push(...caption.blockIds);
      best.x.captionPositions ||= {};
      for (const id3 of caption.blockIds) best.x.captionPositions[id3] = best.position;
      relations.push({ kind: "caption", assetItemId: best.x.id, captionItemId: caption.id, position: best.position });
    } else diagnostics.push({ code: "caption-association-unresolved", pageIndex: pi, itemId: caption.id });
  }
  for (const caption of captionEntries) associateCaption(caption);
}
function validCrossPageArtwork(region, box5, next, artwork) {
  return !(!region || !boxOK2(box5) || !sameNumbers(region.bbox, box5) || box5[2] - box5[0] < next.width * 0.7 || box5[3] - box5[1] < next.height * 0.7 || artwork.captionIds.length || region.blockIds.length !== artwork.blockIds.length || region.assetIds.length !== artwork.assetIds.length || region.blockIds.some((id3) => !artwork.blockIds.includes(id3)) || region.assetIds.some((id3) => !artwork.assetIds.includes(id3)));
}
function eligibleCrossPageCaption(caption, page, relations) {
  return !(caption?.kind !== "caption" || !boxOK2(caption.source.bbox) || caption.source.bbox[3] < page.height * 0.88 || relations.some((r) => r.kind === "caption" && r.captionItemId === caption.id));
}
function associateCrossPageCaptions({ document, fragments, items, relations, diagnostics, regions }) {
  const blockMap = new Map([...document.blocks, ...fragments].map((b) => [b.id, b]));
  const frameOK = (p) => p && p.geometry?.frame === "mupdf-display" && sameNumbers(p.geometry.bounds, [0, 0, p.width, p.height]) && Array.isArray(p.geometry.pageTransform) && p.geometry.pageTransform.length === 6 && p.geometry.pageTransform.every(Number.isFinite);
  function associatePage(page) {
    const next = document.pages.find((p) => p.sourcePageIndex === page.sourcePageIndex + 1);
    if (!frameOK(page) || !frameOK(next) || !sameNumbers(page.geometry.bounds, next.geometry.bounds) || !sameNumbers(page.geometry.pageTransform, next.geometry.pageTransform)) return;
    const current = items.filter((i) => i.source.pageIndex === page.sourcePageIndex && !["header", "footer"].includes(i.kind));
    const caption = current.at(-1);
    if (!eligibleCrossPageCaption(caption, page, relations)) return;
    const blocks = caption.blockIds.map((id3) => blockMap.get(id3));
    if (blocks.some((b) => !b || b.source?.pageIndex !== page.sourcePageIndex || !b.source.range || page.text?.slice(b.source.range.start, b.source.range.end) !== b.text)) return;
    const text = blocks.map((b) => b.text).join("");
    if (!/^\s*(?:extended\s+data\s+)?fig(?:ure)?\.?\s*\d/i.test(text) || !/[.!?][)\]"'\u2019\u201d]*\s*$/.test(text)) return;
    const following = items.filter((i) => i.source.pageIndex === next.sourcePageIndex && !["header", "footer"].includes(i.kind));
    if (following.length !== 1 || following[0].kind !== "asset") return;
    const artwork = following[0], box5 = artwork.source.bbox;
    const region = regions.find((r) => r.id === artwork.renderAssetId && r.pageIndex === next.sourcePageIndex && r.classification === "compound-figure");
    if (!validCrossPageArtwork(region, box5, next, artwork)) return;
    artwork.captionIds.push(...caption.blockIds);
    artwork.captionPositions ||= {};
    for (const id3 of caption.blockIds) artwork.captionPositions[id3] = "above";
    relations.push({ kind: "caption", assetItemId: artwork.id, captionItemId: caption.id, position: "above", provenance: { rule: "adjacent-page-bottom-caption-full-page-artwork", sourceSha256: document.sourceSha256, captionPageIndex: page.sourcePageIndex, artworkPageIndex: next.sourcePageIndex, frame: "mupdf-display", regionId: region.id } });
    const unresolved = diagnostics.findIndex((d) => d.code === "caption-association-unresolved" && d.itemId === caption.id);
    if (unresolved >= 0) diagnostics.splice(unresolved, 1);
  }
  for (const page of document.pages) associatePage(page);
}
function captureOutlineArtwork({ blocks, assets, paths, page, pi, document, make, entries, regions, owned, represented }) {
  const centralText = blocks.filter((x) => x.b.text?.trim() && (!boxOK2(x.box) || x.box[1] < page.height * 0.9 && x.box[3] > page.height * 0.1));
  let form = false;
  if (paths.length >= 2e3 && centralText.length === 0 && blocks.every((x) => boxOK2(x.box)) && assets.every((x) => boxOK2(x.box))) {
    const raw = union([...paths, ...blocks.map((x) => x.box), ...assets.map((x) => x.box)]);
    const box5 = [Math.max(0, raw[0] - 1), Math.max(0, raw[1] - 1), Math.min(page.width, raw[2] + 1), Math.min(page.height, raw[3] + 1)];
    if (boxOK2(box5) && box5[2] - box5[0] > page.width * 0.5 && box5[3] - box5[1] > page.height * 0.5 && [...paths, ...blocks.map((x) => x.box), ...assets.map((x) => x.box)].every((b) => contains(box5, b))) {
      const id3 = `region-${hex(new TextEncoder().encode(JSON.stringify([document.sourceSha256, pi, box5]))).slice(0, 24)}`;
      const entry = make("asset", blocks, assets, box5, Math.min(...blocks.map((x) => x.pos ?? Infinity)), 0);
      entry.renderAssetId = id3;
      entries.push(entry);
      regions.push({ id: id3, pageIndex: pi, bbox: [...box5], blockIds: blocks.map((x) => x.b.id), assetIds: assets.map((x) => x.a.id), classification: "outline-artwork" });
      blocks.forEach((x) => owned.add(x.b.id));
      assets.forEach((x) => represented.add(x.a.id));
      form = true;
    }
  }
  return form;
}
function captureCompoundFigures({ form, blocks, assets, paths, page, pi, document, make, entries, regions, owned, represented, captions, bodySize, sizeOf }) {
  let plot = false;
  if (!form) {
    const central = blocks.filter((x) => x.b.text && boxOK2(x.box) && x.box[1] >= page.height * 0.05 && x.box[3] <= page.height * 0.9);
    const narrative = (x) => {
      const lines = x.b.source?.lines || [];
      return captions.includes(x) || bodySize && sizeOf(x.b) >= bodySize * 0.88 && x.box[2] - x.box[0] >= page.width * 0.3 && (lines.length >= 2 || x.b.text.trim().length >= 55);
    };
    const barriers = central.filter(narrative).sort(geom);
    const limits = [page.height * 0.05, ...barriers.flatMap((x) => [x.box[1], x.box[3]]), page.height * 0.9].sort((a, b) => a - b);
    for (let i = 0; i < limits.length - 1; i++) {
      const top = limits[i], bottom = limits[i + 1];
      if (bottom <= top || barriers.some((x) => x.box[1] < bottom && x.box[3] > top)) continue;
      const as = assets.filter((x) => !represented.has(x.a.id) && boxOK2(x.box) && x.box[1] >= top && x.box[3] <= bottom);
      if (as.length < 2) continue;
      const labels = central.filter((x) => !owned.has(x.b.id) && !narrative(x) && x.box[1] >= top && x.box[3] <= bottom);
      if (labels.length < 3) continue;
      const ps = paths.filter((b) => b[1] >= top && b[3] <= bottom);
      const raw = union([...as.map((x) => x.box), ...labels.map((x) => x.box), ...ps]);
      const box5 = [Math.max(0, raw[0] - 2), Math.max(0, raw[1] - 2), Math.min(page.width, raw[2] + 2), Math.min(page.height, raw[3] + 2)];
      if (box5[2] - box5[0] < page.width * 0.4 || box5[3] - box5[1] < page.height * 0.2) continue;
      if (blocks.some((x) => x.b.text && boxOK2(x.box) && overlap(box5, x.box) && !labels.includes(x)) || assets.some((x) => boxOK2(x.box) && overlap(box5, x.box) && !as.includes(x))) continue;
      const bs = [...labels, ...blocks.filter((x) => !owned.has(x.b.id) && (x.b.assetIds || []).some((id4) => as.some((a) => a.a.id === id4)))];
      bs.forEach((x) => owned.add(x.b.id));
      as.forEach((x) => represented.add(x.a.id));
      const id3 = `region-${hex(new TextEncoder().encode(JSON.stringify([document.sourceSha256, pi, box5]))).slice(0, 24)}`;
      const entry = make("asset", bs, as, box5, Math.min(...bs.map((x) => x.pos ?? Infinity)), Math.min(...bs.map((x) => x.index)));
      entry.renderAssetId = id3;
      entries.push(entry);
      regions.push({ id: id3, pageIndex: pi, bbox: [...box5], blockIds: bs.map((x) => x.b.id), assetIds: as.map((x) => x.a.id), classification: "compound-figure" });
      plot = true;
    }
  }
  return plot;
}
function smallPlotLabel(text, x, bodySize, sizeOf) {
  return text.length <= 2 || !bodySize || !sizeOf(x.b) || sizeOf(x.b) <= bodySize * 1.1;
}
function captureVectorPlot({ form, plot, plotPaths, plotText, blocks, assets, page, pi, document, make, entries, regions, owned, represented, bodySize, sizeOf, plotBottom }) {
  if (!form && !plot && plotPaths.length >= 1e3) {
    const artwork = union(plotPaths);
    const plotBlocks = plotText.filter((x) => {
      const text = x.b.text.trim(), lines = x.b.source?.lines || [];
      const dx = Math.max(artwork[0] - x.box[2], x.box[0] - artwork[2], 0);
      const dy = Math.max(artwork[1] - x.box[3], x.box[1] - artwork[3], 0);
      const distance = Math.max(10, Math.min(15, (sizeOf(x.b) || x.box[3] - x.box[1]) * 1.5));
      const smallArtworkText = contains(artwork, x.box) && bodySize && sizeOf(x.b) && sizeOf(x.b) <= bodySize * 0.9;
      return smallArtworkText || text.length <= 30 && text.split(/\s+/).length <= 3 && !/[.!?]\s*$/.test(text) && lines.length <= 1 && smallPlotLabel(text, x, bodySize, sizeOf) && dx <= distance && dy <= distance;
    });
    let box5 = union([artwork, ...plotBlocks.map((x) => x.box)]);
    const touching = assets.filter((x) => boxOK2(x.box) && overlap(box5, x.box));
    if (touching.every((x) => x.box[0] >= 0 && x.box[1] >= page.height * 0.05 && x.box[2] <= page.width && x.box[3] <= plotBottom)) box5 = union([box5, ...touching.map((x) => x.box)]);
    if (plotBlocks.length >= 20 && !blocks.some((x) => x.b.text && boxOK2(x.box) && overlap(box5, x.box) && !plotBlocks.includes(x)) && touching.every((x) => contains(box5, x.box)) && box5[2] - box5[0] > page.width * 0.4 && box5[3] - box5[1] > page.height * 0.2) {
      const as = assets.filter((x) => boxOK2(x.box) && contains(box5, x.box));
      const figureBlocks = blocks.filter((x) => (x.b.assetIds || []).some((id4) => as.some((a) => a.a.id === id4)));
      plotBlocks.push(...figureBlocks.filter((x) => !plotBlocks.includes(x)));
      plotBlocks.forEach((x) => owned.add(x.b.id));
      as.forEach((x) => represented.add(x.a.id));
      const id3 = `region-${hex(new TextEncoder().encode(JSON.stringify([document.sourceSha256, pi, box5]))).slice(0, 24)}`;
      const entry = make("asset", plotBlocks, as, box5, Math.min(...plotBlocks.map((x) => x.pos ?? Infinity)), plotBlocks[0].index);
      entry.renderAssetId = id3;
      entries.push(entry);
      regions.push({ id: id3, pageIndex: pi, bbox: [...box5], blockIds: plotBlocks.map((x) => x.b.id), assetIds: as.map((x) => x.a.id) });
      plot = true;
    }
  }
  return plot;
}
function isolatedTable(box5, bs, blocks, assets) {
  return bs.length >= 4 && !blocks.some((x) => x.b.text && boxOK2(x.box) && overlap(box5, x.box) && !bs.includes(x)) && !assets.some((x) => boxOK2(x.box) && overlap(box5, x.box) && !contains(box5, x.box));
}
function captureVectorTables({ form, plot, paths, blocks, assets, pi, document, make, entries, regions, owned, represented }) {
  const seen = /* @__PURE__ */ new Set();
  function inspectTableCluster(n) {
    if (seen.has(n)) return;
    const cluster = [n];
    seen.add(n);
    for (let k = 0; k < cluster.length; k++) for (let j = 0; j < paths.length; j++) {
      if (seen.has(j)) continue;
      const a = paths[cluster[k]], b = paths[j];
      if (a[0] <= b[2] + 1 && b[0] <= a[2] + 1 && a[1] <= b[3] + 1 && b[1] <= a[3] + 1) {
        seen.add(j);
        cluster.push(j);
      }
    }
    if (cluster.length < 10) return;
    const boxes = cluster.map((i) => paths[i]), box5 = union(boxes);
    const horizontal = boxes.filter((b) => b[2] - b[0] > 10 && b[3] - b[1] < 3).length;
    const vertical = boxes.filter((b) => b[3] - b[1] > 10 && b[2] - b[0] < 3).length;
    if (horizontal < 3 || vertical < 3 || box5[2] - box5[0] < 40 || box5[3] - box5[1] < 20) return;
    const bs = blocks.filter((x) => x.b.text && !owned.has(x.b.id) && boxOK2(x.box) && contains(box5, x.box));
    if (!isolatedTable(box5, bs, blocks, assets)) return;
    const as = assets.filter((x) => !represented.has(x.a.id) && boxOK2(x.box) && contains(box5, x.box));
    bs.push(...blocks.filter((x) => !owned.has(x.b.id) && !bs.includes(x) && (x.b.assetIds || []).some((id4) => as.some((a) => a.a.id === id4))));
    bs.forEach((x) => owned.add(x.b.id));
    as.forEach((x) => represented.add(x.a.id));
    const id3 = `region-${hex(new TextEncoder().encode(JSON.stringify([document.sourceSha256, pi, box5]))).slice(0, 24)}`;
    const entry = make("asset", bs, as, box5, Math.min(...bs.map((x) => x.pos ?? Infinity)), bs[0].index);
    entry.renderAssetId = id3;
    entries.push(entry);
    regions.push({ id: id3, pageIndex: pi, bbox: [...box5], blockIds: bs.map((x) => x.b.id), assetIds: as.map((x) => x.a.id) });
  }
  for (let n = 0; n < (form || plot || paths.length > 2e3 ? 0 : paths.length); n++) inspectTableCluster(n);
}
function captureImageAssets({ assets, blocks, pi, document, make, entries, regions, owned, represented, evidence }) {
  for (const a of assets) {
    if (represented.has(a.a.id)) continue;
    const group = [a];
    represented.add(a.a.id);
    if (boxOK2(a.box)) {
      for (let i = 0; i < group.length; i++) for (const other of assets) if (!represented.has(other.a.id) && boxOK2(other.box) && overlap(group[i].box, other.box)) {
        group.push(other);
        represented.add(other.a.id);
      }
    }
    const box5 = group.every((x) => boxOK2(x.box)) ? union(group.map((x) => x.box)) : null;
    const proofs = evidence.filter((e) => e.pageIndex === pi && group.some((y) => y.a.id === e.assetId));
    const confirmed = (x) => x.b.text && x.b.source?.range && proofs.some((e) => {
      const r = x.b.source.range;
      return e.ranges.some((z) => z.start <= r.start && z.end >= r.end);
    });
    const bs = blocks.filter((x) => !owned.has(x.b.id) && ((x.b.assetIds || []).some((id3) => group.some((y) => y.a.id === id3)) || confirmed(x)));
    bs.forEach((x) => owned.add(x.b.id));
    const entry = make("asset", bs, group, box5, a.pos, a.index);
    if (proofs.length && bs.some(confirmed) && boxOK2(box5)) {
      const id3 = `region-${hex(new TextEncoder().encode(JSON.stringify([document.sourceSha256, pi, box5]))).slice(0, 24)}`;
      entry.renderAssetId = id3;
      regions.push({ id: id3, pageIndex: pi, bbox: [...box5], blockIds: bs.map((x) => x.b.id), assetIds: group.map((x) => x.a.id), classification: "verified-occlusion" });
    }
    entries.push(entry);
  }
}
function isPageNumber(b, box5, page, pi, sizeOf, bodySize) {
  return /^\s*\d+\s*$/.test(b.text || "") && Number(b.text) === pi + 1 && box5[1] > page.height * 0.93 && Math.abs((box5[0] + box5[2]) / 2 - page.width / 2) < page.width * 0.12 && (sizeOf(b) || 0) < bodySize * 0.9;
}
function isHeading(b, bodySize, sizeOf) {
  return b.kind === "heading" || bodySize > 0 && sizeOf(b) > bodySize * 1.3 && (b.text || "").trim().length >= 12 && (b.text || "").length < 150;
}
function classifyPageText({ paths, assets, blocks, repeats, linkedEdges, bodySize, sizeOf, page, pi, decoratedFooter, owned, entries, make, flowBlocks }) {
  const artworkNear = (x) => paths.some((p) => overlap(p, x.box)) || assets.some((a) => boxOK2(a.box) && a.box[0] < x.box[2] + 15 && a.box[2] > x.box[0] - 15 && a.box[1] < x.box[3] + 15 && a.box[3] > x.box[1] - 15);
  const repeated = (x) => repeats.get(textKey(x.b))?.size >= 2;
  const peer = (x) => blocks.some((y) => y !== x && y.b.text?.trim() && boxOK2(y.box) && repeated(y) && y.box[1] < x.box[3] && x.box[1] < y.box[3] && (y.box[2] < x.box[0] || x.box[2] < y.box[0]) && !artworkNear(y));
  const separatedBody = (x) => blocks.some((y) => y !== x && y.b.text && boxOK2(y.box) && y.box[1] >= page.height * 0.12 && y.box[3] <= page.height * 0.88);
  const linked = (x) => linkedEdges.find((e) => e.b.id === x.b.id && e.b.source.range.start === x.b.source.range?.start && e.b.source.range.end === x.b.source.range?.end);
  const inferredEdge = (x) => boxOK2(x.box) && repeated(x) && bodySize && sizeOf(x.b) && separatedBody(x) && !artworkNear(x) && (sizeOf(x.b) < bodySize * 0.9 || peer(x) || linked(x));
  function classifyBlock(x) {
    if (owned.has(x.b.id)) return;
    owned.add(x.b.id);
    const b = x.b, box5 = x.box;
    let kind = "paragraph";
    if (b.kind === "figure" || b.kind === "table") kind = "asset";
    else if (b.kind === "caption" || captionText(b.text)) kind = "caption";
    else if (b.kind === "header" || b.kind === "footer") kind = b.kind;
    else if (isPageNumber(b, box5, page, pi, sizeOf, bodySize)) kind = "footer";
    else if (decoratedFooter.has(b.id)) kind = "footer";
    else if (inferredEdge(x)) {
      if (box5[1] < page.height * 0.12) kind = "header";
      else if (box5[3] > page.height * 0.88) kind = "footer";
    } else if (isHeading(b, bodySize, sizeOf)) kind = "heading";
    entries.push(make(kind, [x], [], box5, x.pos, x.index));
  }
  for (const x of blocks) classifyBlock(x);
  for (const edge of entries.filter((x) => ["header", "footer"].includes(x.kind))) {
    if (edge.blockIds.some((id3) => flowBlocks.find((b) => b.id === id3)?.kind === edge.kind) || !boxOK2(edge.box)) continue;
    const ordinary = entries.filter((x) => ["paragraph", "heading"].includes(x.kind) && boxOK2(x.box) && x.blockIds.some((id3) => flowBlocks.find((b) => b.id === id3)?.text?.trim()));
    if (ordinary.some((x) => edge.kind === "header" ? x.box[3] <= edge.box[1] : x.box[1] >= edge.box[3])) edge.kind = "paragraph";
  }
}
function groupInlineText({ flowBlocks, pi, inline, entries }) {
  const parentGroups = /* @__PURE__ */ new Map();
  for (const b of flowBlocks.filter((b2) => b2.parentBlockId && b2.source.pageIndex === pi)) {
    if (!parentGroups.has(b.parentBlockId)) parentGroups.set(b.parentBlockId, []);
    parentGroups.get(b.parentBlockId).push(b);
  }
  for (const group of parentGroups.values()) {
    if (group.length < 3 || group.some((b) => inline.groups.some((g) => g.includes(b)))) continue;
    group.sort((a, b) => a.source.range.start - b.source.range.start);
    const box5 = union(group.map((b) => b.source.bbox));
    if (!boxOK2(box5) || box5[3] - box5[1] > 60 || group.some((b, i) => i && group[i - 1].source.range.end !== b.source.range.start)) continue;
    const members = group.map((b) => entries.find((e) => e.blockIds.length === 1 && e.blockIds[0] === b.id));
    if (members.some((x) => !x || x.kind !== "paragraph")) continue;
    const first = members[0];
    first.blockIds = group.map((b) => b.id);
    first.inline = true;
    first.joiners = Array(group.length - 1).fill("");
    first.box = box5;
    first.source.bbox = [...box5];
    for (const member of members.slice(1)) entries.splice(entries.indexOf(member), 1);
  }
  for (const group of inline.groups) {
    const members = group.map((b) => entries.find((e) => e.blockIds.length === 1 && e.blockIds[0] === b.id));
    if (members.some((x) => !x || x.kind !== "paragraph")) continue;
    const first = members[0];
    first.blockIds = group.map((b) => b.id);
    first.inline = true;
    first.joiners = Array(group.length - 1).fill("");
    first.box = union(members.map((x) => x.box));
    first.source.bbox = [...first.box];
    for (const member of members.slice(1)) entries.splice(entries.indexOf(member), 1);
  }
}
function orderPageEntries({ entries, blocks, page, pi, diagnostics }) {
  const headers = entries.filter((x) => x.kind === "header").sort(geom), footers = entries.filter((x) => x.kind === "footer").sort(geom);
  for (const edge of [...headers, ...footers]) entries.splice(entries.indexOf(edge), 1);
  let continuousOrder = null;
  if (entries.some((x) => !boxOK2(x.box)) || !Number.isFinite(page.width)) {
    diagnostics.push({ code: "reading-order-fallback", pageIndex: pi, detail: "Missing geometry; reader order retained." });
    entries.sort(reading);
  } else {
    let findGutter = function() {
      const lineBoxes = blocks.filter((x) => x.b.text && !ownedByAsset(x, entries)).flatMap((x) => {
        const lines = x.b.source?.lines?.map((l) => l.bbox).filter(boxOK2) || [];
        return lines.length ? lines : [x.box];
      }).filter(boxOK2);
      const candidates = [];
      for (let mid = page.width * 0.25; mid <= page.width * 0.75; mid += Math.max(1, page.width / 400)) {
        const left = lineBoxes.filter((b) => b[2] < mid && b[2] > page.width * 0.2 && b[2] - b[0] > page.width * 0.25), right = lineBoxes.filter((b) => b[0] > mid && b[0] < page.width * 0.8 && b[2] - b[0] > page.width * 0.25);
        if (left.length < 2 || right.length < 2 || !left.some((a) => right.some((b) => a[1] < b[3] && b[1] < a[3]))) continue;
        const l = Math.max(...left.map((b) => b[2])), r = Math.min(...right.map((b) => b[0]));
        if (r - l >= Math.max(8, page.width * 0.015)) candidates.push({ mid: (l + r) / 2, l, r, score: Math.min(left.length, right.length) });
      }
      candidates.sort((a, b) => b.score - a.score || Math.abs(a.mid - page.width / 2) - Math.abs(b.mid - page.width / 2));
      return candidates[0];
    };
    const g = findGutter();
    if (!g) {
      entries.sort(geom);
      diagnostics.push({ code: "single-column-or-unresolved", pageIndex: pi });
    } else {
      let orderSplitCaptions = function() {
        if (entries.some(splitCaption)) {
          let markCaptionBands = function() {
            for (const c of side2.filter((x) => x.kind === "caption")) if (side2.some((x) => x !== c && x.kind === "paragraph" && x.box[3] < c.box[1] - 5) && !groups2.some((g2) => c.box[1] >= g2.top && c.box[1] < g2.bottom)) groups2.push({ items: [], top: c.box[1], bottom: c.box[1] });
          };
          const layoutBox = (x) => splitCaption(x) ? x.memberBoxes[0] : x.box;
          const spans2 = entries.filter((x) => !splitCaption(x) && x.box[0] < g.mid && x.box[2] > g.mid).sort(geom);
          const side2 = entries.filter((x) => !spans2.includes(x)), groups2 = [];
          for (const s of spans2) {
            const last = groups2.at(-1);
            if (last && s.box[1] < last.bottom) {
              last.items.push(s);
              last.bottom = Math.max(last.bottom, s.box[3]);
            } else groups2.push({ items: [s], top: s.box[1], bottom: s.box[3] });
          }
          markCaptionBands();
          groups2.sort((a, b) => a.top - b.top);
          const bands2 = Array.from({ length: groups2.length + 1 }, () => []);
          for (const x of side2) {
            let n = groups2.findIndex((g2) => x.box[1] < g2.bottom && x.box[3] > g2.top);
            if (n >= 0) groups2[n].items.push(x);
            else {
              n = groups2.findIndex((g2) => x.box[3] <= g2.top);
              bands2[n < 0 ? groups2.length : n].push(x);
            }
          }
          continuousOrder = [];
          for (let i = 0; i < bands2.length; i++) {
            const xs = bands2[i], left = xs.filter((x) => layoutBox(x)[2] <= g.mid).sort(geom), right = xs.filter((x) => layoutBox(x)[0] >= g.mid).sort(geom), both = left.length && right.length || xs.some(splitCaption);
            for (const x of xs) x.continuousColumns = both ? 2 : 1;
            continuousOrder.push(...left, ...right);
            if (groups2[i]) continuousOrder.push(...groups2[i].items.sort(geom));
          }
        }
      }, orderBands = function() {
        const spans = entries.filter((x) => x.box[0] < g.mid && x.box[2] > g.mid).sort(geom);
        const side = entries.filter((x) => !spans.includes(x));
        const groups = [];
        for (const s of spans) {
          const last = groups.at(-1);
          if (last && s.box[1] < last.bottom) {
            last.items.push(s);
            last.bottom = Math.max(last.bottom, s.box[3]);
          } else groups.push({ items: [s], top: s.box[1], bottom: s.box[3] });
        }
        for (const c of side.filter((x) => x.kind === "caption")) if (side.some((x) => x !== c && x.kind === "paragraph" && x.box[3] < c.box[1] - 5) && !groups.some((g2) => c.box[1] >= g2.top && c.box[1] < g2.bottom)) groups.push({ items: [], top: c.box[1], bottom: c.box[1] });
        groups.sort((a, b) => a.top - b.top);
        const bands = Array.from({ length: groups.length + 1 }, () => []);
        for (const x of side) {
          let n = groups.findIndex((g2) => x.box[1] < g2.bottom && x.box[3] > g2.top);
          if (n >= 0) {
            groups[n].items.push(x);
            diagnostics.push({ code: "band-overlap", pageIndex: pi, itemId: x.id });
          } else {
            n = groups.findIndex((g2) => x.box[3] <= g2.top);
            bands[n < 0 ? groups.length : n].push(x);
          }
        }
        const orderBand = (xs) => {
          const left = xs.filter((x) => x.box[2] <= g.mid).sort(geom), right = xs.filter((x) => x.box[0] >= g.mid).sort(geom);
          const both = left.length && right.length;
          for (const x of xs) {
            x.columns = both ? 2 : 1;
            x.span = both ? "column" : "page";
          }
          return [...left, ...right];
        };
        const ordered = [];
        for (let i = 0; i < bands.length; i++) {
          ordered.push(...orderBand(bands[i]));
          if (groups[i]) ordered.push(...groups[i].items.sort(geom));
        }
        entries.splice(0, entries.length, ...ordered);
      };
      const splitCaption = (x) => x.kind === "caption" && x.memberBoxes?.length > 1 && x.memberBoxes.every((b) => b[2] <= g.mid || b[0] >= g.mid) && x.memberBoxes.some((b) => b[2] <= g.mid) && x.memberBoxes.some((b) => b[0] >= g.mid);
      for (const item of entries.filter(splitCaption)) item.measuredColumns = 2;
      orderSplitCaptions();
      orderBands();
      diagnostics.push({ code: "geometry-order-heuristic", pageIndex: pi, gutter: [g.l, g.r] });
    }
  }
  for (const header of headers) {
    const at = entries.findIndex((e) => boxOK2(e.box) && e.box[1] >= header.box[1]);
    entries.splice(at < 0 ? entries.length : at, 0, header);
    if (continuousOrder) {
      const n = continuousOrder.findIndex((e) => boxOK2(e.box) && e.box[1] >= header.box[1]);
      continuousOrder.splice(n < 0 ? continuousOrder.length : n, 0, header);
    }
  }
  if (continuousOrder) [...continuousOrder, ...footers].forEach((item, i) => item.continuousPosition = i);
  return { entries, footers };
}
function findRepeatedEdges({ textBlocks, document, drawings }) {
  const repeats = /* @__PURE__ */ new Map();
  for (const b of textBlocks) {
    const page = document.pages.find((p) => p.sourcePageIndex === b.source?.pageIndex), box5 = b.source?.bbox;
    if (!page || !boxOK2(box5) || !(box5[1] < page.height * 0.12 || box5[3] > page.height * 0.88)) continue;
    const key = b.text.trim().replace(/\s+/g, " ");
    if (key) {
      if (!repeats.has(key)) repeats.set(key, /* @__PURE__ */ new Set());
      repeats.get(key).add(b.source.pageIndex);
    }
  }
  const decoratedFooter = /* @__PURE__ */ new Set();
  function inspectFooterPage(page) {
    const pi = page.sourcePageIndex;
    const candidates = textBlocks.filter((b) => b.source?.pageIndex === pi && boxOK2(b.source.bbox) && b.source.bbox[1] >= page.height * 0.94 && textKey(b) && repeats.get(textKey(b))?.size >= 3);
    for (const band of drawings.filter((d) => d.pageIndex === pi && d.operation === "fill" && boxOK2(d.bbox) && d.bbox[1] >= page.height * 0.94 && d.bbox[2] - d.bbox[0] >= page.width * 0.8 && d.bbox[3] - d.bbox[1] <= page.height * 0.035)) {
      const members = candidates.filter((b) => overlap(b.source.bbox, band.bbox));
      if (new Set(members.map(textKey)).size < 2) continue;
      if (document.assets.some((a) => a.source?.pageIndex === pi && boxOK2(a.source.bbox) && overlap(a.source.bbox, band.bbox))) continue;
      if (drawings.some((d) => d !== band && d.pageIndex === pi && boxOK2(d.bbox) && overlap(d.bbox, band.bbox))) continue;
      const matchingPages = document.pages.filter((p) => {
        if (p.width !== page.width || p.height !== page.height || !members.every((b) => textBlocks.filter((other) => other.source?.pageIndex === p.sourcePageIndex && textKey(other) === textKey(b) && sameNumbers(other.source.bbox, b.source.bbox, 2)).length === 1)) return false;
        const decorations = drawings.filter((d) => d.pageIndex === p.sourcePageIndex && d.operation === "fill" && sameNumbers(d.bbox, band.bbox, 2));
        if (decorations.length !== 1) return false;
        const decoration = decorations[0];
        return !document.assets.some((a) => a.source?.pageIndex === p.sourcePageIndex && boxOK2(a.source.bbox) && overlap(a.source.bbox, decoration.bbox)) && !drawings.some((d) => d !== decoration && d.pageIndex === p.sourcePageIndex && boxOK2(d.bbox) && overlap(d.bbox, decoration.bbox));
      });
      const bodyPages = matchingPages.filter((p) => textBlocks.some((b) => b.source?.pageIndex === p.sourcePageIndex && boxOK2(b.source.bbox) && b.source.bbox[1] >= p.height * 0.12 && b.source.bbox[3] <= p.height * 0.88 && (b.text || "").trim().length >= 100));
      if (matchingPages.length >= 3 && bodyPages.length >= 2) for (const b of members) decoratedFooter.add(b.id);
    }
  }
  for (const page of document.pages) inspectFooterPage(page);
  return { repeats, decoratedFooter };
}
function buildPaperFlow(document, { drawings = document?.drawings || [], links } = {}) {
  if (document?.schema !== "falsify.paper-document.v1" || !Array.isArray(document.pages) || !Array.isArray(document.blocks) || !Array.isArray(document.assets)) throw new TypeError("Expected falsify.paper-document.v1");
  const items = [], relations = [], diagnostics = [], fragments = [], regions = [];
  const styles = new Map((document.styles || []).map((s) => [s.id, s]));
  const evidence = (document.occlusions || []).filter((e) => e.sourceSha256 === document.sourceSha256 && Array.isArray(e.ranges) && e.proof?.changedChannels === 0 && e.proof?.removedCharacters > 0);
  let flowBlocks = document.blocks.flatMap((b) => occlusionFragments(b, evidence.filter((e) => e.pageIndex === b.source?.pageIndex), document.sourceSha256)).flatMap((b) => splitBlock(b, document.sourceSha256, styles));
  const inline = inlineFragments(flowBlocks, document.sourceSha256);
  flowBlocks = flowBlocks.flatMap((b) => inline.replacements.has(b.id) ? inline.replacements.get(b.id) || [b] : [b]);
  fragments.push(...flowBlocks.filter((b) => b.parentBlockId));
  const textBlocks = flowBlocks.filter((b) => b.text);
  const sizeOf = (b) => median((b.source?.characters || []).map((c) => styles.get(c.styleId)?.size).filter(Number.isFinite)) || styles.get(b.styleId)?.size || 0;
  const bodySize = median(textBlocks.flatMap((b) => (b.source?.characters || []).map((c) => styles.get(c.styleId)?.size).filter(Number.isFinite))) || median(textBlocks.map(sizeOf).filter(Boolean));
  const linkedEdges = linkedEdgeCandidates(document, links);
  const { repeats, decoratedFooter } = findRepeatedEdges({ textBlocks, document, drawings });
  for (const page of document.pages) {
    const pi = page.sourcePageIndex;
    const blocks = flowBlocks.map((b, index) => ({ b, index, box: b.source?.bbox, pos: b.source?.readerPosition })).filter((x) => x.b.source?.pageIndex === pi);
    const assets = document.assets.map((a, index) => ({ a, index, box: a.source?.bbox, pos: a.source?.readerPosition })).filter((x) => x.a.source?.pageIndex === pi);
    const owned = /* @__PURE__ */ new Set(), represented = /* @__PURE__ */ new Set();
    let serial = 0;
    const make = (kind, bs, as, box5, pos, index) => ({ id: `flow-${pi}-${serial++}`, kind, blockIds: bs.map((x) => x.b.id), assetIds: as.map((x) => x.a.id), source: { pageIndex: pi, bbox: boxOK2(box5) ? [...box5] : null }, columns: 1, span: "page", captionIds: [], box: box5, pos, index });
    const entries = [];
    const paths = drawings.filter((d) => d.pageIndex === pi && boxOK2(d.bbox)).map((d) => d.bbox);
    const form = captureOutlineArtwork({ blocks, assets, paths, page, pi, document, make, entries, regions, owned, represented });
    const captions = blocks.filter((x) => boxOK2(x.box) && /^\s*(?:extended\s+data\s+)?(?:fig(?:ure)?\.?|table)\s*\d/i.test(x.b.text || ""));
    const plotBottom = Math.min(page.height * 0.9, ...captions.map((x) => x.box[1]));
    const plotText = blocks.filter((x) => x.b.text && boxOK2(x.box) && x.box[1] >= page.height * 0.05 && x.box[3] <= plotBottom);
    const plotPaths = paths.filter((b) => b[0] >= 0 && b[1] >= page.height * 0.05 && b[2] <= page.width && b[3] <= plotBottom);
    let plot = captureCompoundFigures({ form, blocks, assets, paths, page, pi, document, make, entries, regions, owned, represented, captions, bodySize, sizeOf });
    plot = captureVectorPlot({ form, plot, plotPaths, plotText, blocks, assets, page, pi, document, make, entries, regions, owned, represented, bodySize, sizeOf, plotBottom });
    if (!form && !plot && paths.length > 2e3) diagnostics.push({ code: "dense-vector-region-unresolved", pageIndex: pi });
    captureVectorTables({ form, plot, paths, blocks, assets, pi, document, make, entries, regions, owned, represented });
    captureImageAssets({ assets, blocks, pi, document, make, entries, regions, owned, represented, evidence });
    classifyPageText({ paths, assets, blocks, repeats, linkedEdges, bodySize, sizeOf, page, pi, decoratedFooter, owned, entries, make, flowBlocks });
    groupInlineText({ flowBlocks, pi, inline, entries });
    groupAndAssociateCaptions({ entries, flowBlocks, styles, page, pi, diagnostics, relations });
    const { footers } = orderPageEntries({ entries, blocks, page, pi, diagnostics });
    items.push(...[...entries, ...footers].map(({ box: box5, pos, index, memberBoxes, ...item }) => item));
  }
  associateCrossPageCaptions({ document, fragments, items, relations, diagnostics, regions });
  return { schema: "falsify.paper-flow.v1", sourceSha256: document.sourceSha256, items, relations, diagnostics, fragments, regions };
}
function ownedByAsset(x, entries) {
  return entries.some((e) => e.kind === "asset" && e.blockIds.includes(x.b.id));
}

// src/paper-source-assets.mjs
init_paragraph_pdf_crypto();
import * as mupdf3 from "./browser-pdf-vendor/mupdf.js";
var abort3 = (signal) => {
  if (signal?.aborted) {
    const e = new Error("Source asset reading cancelled");
    e.name = "AbortError";
    throw e;
  }
};
var validBox2 = (b) => Array.isArray(b) && b.length === 4 && b.every(Number.isFinite) && b[0] < b[2] && b[1] < b[3];
function collectFonts(resources, pageIndex, path, fonts, seen, ancestors = /* @__PURE__ */ new Set()) {
  if (!resources || resources.isNull()) return;
  const dict = resources.get("Font");
  if (dict.isDictionary()) dict.forEach((ref, name) => {
    const obj = ref.resolve(), descendants = obj.get("DescendantFonts");
    const descendant = descendants.isArray() && descendants.length ? descendants.get(0) : null;
    const descriptor = (descendant && !descendant.isNull() ? descendant : obj).get("FontDescriptor");
    const baseName = obj.get("BaseFont").asName() || null;
    const identity = { pageIndex, resourcePath: `${path}/Font/${name}`, objectNumber: ref.isIndirect() ? ref.asIndirect() : null };
    const key = `${pageIndex}:${identity.resourcePath}`;
    if (seen.has(key)) return;
    seen.add(key);
    let bytes = null, format = null;
    for (const field of ["FontFile", "FontFile2", "FontFile3"]) {
      const stream = descriptor.isNull() ? null : descriptor.get(field);
      if (stream?.isStream()) {
        const buffer = stream.readStream();
        try {
          bytes = buffer.asUint8Array().slice();
        } finally {
          buffer.destroy();
        }
        format = field;
        break;
      }
    }
    fonts.push({ id: `font-${hex(new TextEncoder().encode(JSON.stringify(identity))).slice(0, 24)}`, family: baseName, source: identity, bytes, format, subtype: obj.get("Subtype").asName() || null, flags: !descriptor.isNull() && descriptor.get("Flags").isNumber() ? descriptor.get("Flags").asNumber() : null, embedded: !!bytes, embeddingPermissions: "unknown", subset: !!baseName && /^[A-Z]{6}\+/.test(baseName), coverage: "unverified" });
  });
  const xobjects = resources.get("XObject");
  if (xobjects.isDictionary()) xobjects.forEach((ref, name) => {
    const key = ref.isIndirect() ? ref.asIndirect() : null;
    if (key !== null && ancestors.has(key)) return;
    const obj = ref.resolve();
    if (obj.get("Subtype").asName() !== "Form") return;
    const next = new Set(ancestors);
    if (key !== null) next.add(key);
    collectFonts(obj.get("Resources"), pageIndex, `${path}/XObject/${name}/Resources`, fonts, seen, next);
  });
}
function unsafeBlockRange(r, block, document) {
  return r && (!Number.isSafeInteger(r.start) || !Number.isSafeInteger(r.end) || r.start < 0 || r.end < r.start || typeof block.text !== "string" || r.end - r.start !== block.text.length || document.pages?.[block.source.pageIndex]?.text?.slice(r.start, r.end) !== block.text);
}
function validateSourceInventory(assets, regions, document) {
  const ids = /* @__PURE__ */ new Set(), occurrences = /* @__PURE__ */ new Set();
  for (const asset of assets) {
    if (!asset.id || ids.has(asset.id)) throw new Error(`Duplicate or missing asset ID: ${asset.id}`);
    ids.add(asset.id);
    if (asset.source?.occurrence != null) {
      const key = `${asset.source.pageIndex}:${asset.source.occurrence}`;
      if (occurrences.has(key)) throw new Error(`Duplicate asset occurrence: ${key}`);
      occurrences.add(key);
    }
  }
  for (const region of regions) {
    if (!region?.id || ids.has(region.id)) throw new Error(`Duplicate or missing region ID: ${region?.id}`);
    ids.add(region.id);
  }
  for (const block of document.blocks || []) {
    const r = block.source?.range;
    if (unsafeBlockRange(r, block, document)) throw new Error(`Unsafe source range for block: ${block.id}`);
  }
}
function validRegion(region, pdf) {
  return !(!region || typeof region.id !== "string" || !region.id || !Number.isInteger(region.pageIndex) || region.pageIndex < 0 || region.pageIndex >= pdf.countPages() || !validBox2(region.bbox) || !Array.isArray(region.blockIds));
}
async function readSourceAssets({ bytes, document, regions = [], signal } = {}) {
  abort3(signal);
  if (!(bytes instanceof Uint8Array) || !bytes.length || !document || !Array.isArray(regions)) throw new TypeError("Expected source bytes, document and regions");
  const snapshot = Uint8Array.from(bytes), sourceSha256 = hex(snapshot);
  document = structuredClone(document);
  regions = structuredClone(regions);
  if (document.sourceSha256 !== sourceSha256) throw new Error("Source hash mismatch");
  const assets = document.assets || [], fonts = [], diagnostics = [], drawings = [];
  validateSourceInventory(assets, regions, document);
  let pdf;
  try {
    let collectPage = function(i) {
      abort3(signal);
      const page = pdf.loadPage(i);
      try {
        collectFonts(page.getObject().getInheritable("Resources"), i, "Resources", fonts, seen);
        const dev = new mupdf3.Device({
          fillPath(path, evenOdd, ctm, colorspace) {
            try {
              drawings.push({ pageIndex: i, bbox: path.getBounds(null, ctm), operation: "fill" });
            } finally {
              path.destroy();
              colorspace.destroy();
            }
          },
          strokePath(path, stroke, ctm, colorspace) {
            try {
              drawings.push({ pageIndex: i, bbox: path.getBounds(stroke, ctm), operation: "stroke" });
            } finally {
              path.destroy();
              stroke.destroy();
              colorspace.destroy();
            }
          }
        });
        try {
          page.run(dev, mupdf3.Matrix.identity);
          dev.close();
        } finally {
          dev.destroy();
        }
      } finally {
        page.destroy();
      }
    }, cropRegion = function(region) {
      abort3(signal);
      if (!validRegion(region, pdf)) throw new TypeError("Invalid source region");
      const page = pdf.loadPage(region.pageIndex);
      let device, pixmap;
      try {
        const bounds = page.getBounds(), b = region.bbox;
        if (b[0] < bounds[0] || b[1] < bounds[1] || b[2] > bounds[2] || b[3] > bounds[3]) throw new RangeError("Region outside source page");
        const scale = 3, width = b[2] - b[0], height = b[3] - b[1];
        const pw = Math.ceil(width * scale), ph = Math.ceil(height * scale);
        if (pw * ph > 1e8) throw new RangeError("Region raster exceeds 100 million pixels");
        pixmap = new mupdf3.Pixmap(mupdf3.ColorSpace.DeviceRGB, [0, 0, pw, ph], true);
        pixmap.clear();
        device = new mupdf3.DrawDevice(mupdf3.Matrix.identity, pixmap);
        page.run(device, [scale, 0, 0, scale, -b[0] * scale, -b[1] * scale]);
        device.close();
        device.destroy();
        device = null;
        const png = pixmap.asPNG();
        let binary = "";
        for (let i = 0; i < png.length; i += 32768) binary += String.fromCharCode(...png.subarray(i, i + 32768));
        const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}"><image width="${pw / scale}" height="${ph / scale}" href="data:image/png;base64,${btoa(binary)}"/></svg>`;
        assets.push({ id: region.id, kind: "region", source: { pageIndex: region.pageIndex, bbox: [...b], blockIds: [...region.blockIds], assetIds: [...region.assetIds || []] }, content: { representation: "mupdf-cropped-svg", encoding: "raster-png", dpi: 216, bytes: new TextEncoder().encode(svg), width, height } });
      } finally {
        device?.destroy();
        pixmap?.destroy();
        page.destroy();
      }
    };
    pdf = mupdf3.Document.openDocument(snapshot, "application/pdf").asPDF();
    if (!pdf || pdf.needsPassword()) throw new Error("Unsupported PDF");
    const seen = /* @__PURE__ */ new Set();
    for (let i = 0; i < pdf.countPages(); i++) collectPage(i);
    for (const region of regions) cropRegion(region);
  } finally {
    pdf?.destroy();
  }
  return { sourceSha256, assets, fonts, drawings, diagnostics };
}

// src/paper-fonts.mjs
async function inspectFonts(text, fonts = {}) {
  const codepoints = [...new Set(Array.from(text, (c) => c.codePointAt(0)))].filter((cp) => cp !== 9 && cp !== 10 && cp !== 13);
  if (typeof fonts.hasGlyph !== "function") return { status: "unavailable", missing: [], detail: "Font coverage API unavailable; full-font coverage and fallback are unverified." };
  try {
    const missing = [];
    for (const cp of codepoints) if (!await fonts.hasGlyph(cp)) missing.push(cp);
    return { status: missing.length ? "missing" : "covered", missing };
  } catch (error2) {
    return { status: "unavailable", missing: [], detail: `Font coverage failed: ${error2.message}` };
  }
}
var isScalar = (cp) => Number.isInteger(cp) && cp >= 0 && cp <= 1114111 && !(cp >= 55296 && cp <= 57343);
var isLayoutControl = (cp) => cp === 9 || cp === 10 || cp === 13;
var hex2 = (bytes) => Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
function fontFamily(bytes) {
  try {
    const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength), tables = v.getUint16(4), decoder = new TextDecoder("utf-16be");
    for (let i = 0; i < tables; i++) {
      const t = 12 + i * 16;
      if (v.getUint32(t) !== 1851878757) continue;
      const base = v.getUint32(t + 8), count = v.getUint16(base + 2), strings = base + v.getUint16(base + 4), names = [];
      for (let j = 0; j < count; j++) {
        const n = base + 6 + j * 12, platform = v.getUint16(n), language = v.getUint16(n + 4), id3 = v.getUint16(n + 6), len = v.getUint16(n + 8), off = v.getUint16(n + 10);
        if (id3 !== 1 && id3 !== 16 || platform !== 0 && platform !== 3) continue;
        const value = decoder.decode(bytes.subarray(strings + off, strings + off + len)).replace(/\0/g, "").trim();
        if (value) names.push({ value, rank: (id3 === 16 ? 4 : 0) + (language === 1033 ? 2 : 0) + (platform === 3 ? 1 : 0) });
      }
      return names.sort((a, b) => b.rank - a.rank)[0]?.value || null;
    }
  } catch {
  }
  return null;
}
function candidateCoverage(detail, glyphCodepoints, glyphs) {
  return detail ? { status: "unavailable", missing: [], detail } : { status: glyphCodepoints.every((cp) => glyphs.get(cp)) ? "covered" : "missing", missing: glyphCodepoints.filter((cp) => !glyphs.get(cp)) };
}
function summarizeFontPlan(candidates, codepoints, layoutControls) {
  const selected = candidates.find((c) => c.coverage.status === "covered") || null;
  const fallback = codepoints.map((codepoint) => {
    if (isLayoutControl(codepoint)) return Object.freeze({ codepoint, kind: "layout-control", fontId: null, family: null });
    const candidate = selected || candidates.find((c) => c.hasGlyph(codepoint) === true);
    return Object.freeze({ codepoint, kind: "glyph", fontId: candidate?.id ?? null, family: candidate?.family ?? null });
  });
  const missing = fallback.filter((x) => x.kind === "glyph" && x.fontId === null).map((x) => x.codepoint);
  const unavailable = missing.length > 0 && candidates.some((c) => c.coverage.status === "unavailable") || candidates.length === 0;
  const status = unavailable ? "unavailable" : missing.length ? "missing" : "covered";
  return Object.freeze({
    status,
    selected,
    candidates: Object.freeze(candidates),
    codepoints: Object.freeze(codepoints),
    layoutControls: Object.freeze(layoutControls),
    missing: Object.freeze(missing),
    fallback: Object.freeze(fallback),
    hasGlyph: (cp) => isScalar(cp) && codepoints.includes(cp) && !isLayoutControl(cp) ? fallback.find((x) => x.codepoint === cp).fontId !== null ? true : unavailable ? null : false : null
  });
}
async function createFontPlan({ text, fonts = [] }, { mupdf: mupdf7 } = {}) {
  if (typeof text !== "string" || !Array.isArray(fonts)) throw new TypeError("Expected text and fonts array");
  const codepoints = [...new Set(Array.from(text, (c) => c.codePointAt(0)))];
  if (!codepoints.every(isScalar)) throw new TypeError("Text contains an invalid Unicode scalar");
  const glyphCodepoints = codepoints.filter((cp) => !isLayoutControl(cp));
  const layoutControls = codepoints.filter(isLayoutControl);
  const ids = /* @__PURE__ */ new Set();
  const snapshots = fonts.map((input) => {
    const id3 = input?.id, family = input?.family, source = input?.bytes;
    if (typeof id3 !== "string" || !id3 || ids.has(id3) || typeof family !== "string" || !family) throw new TypeError("Each font needs a unique id and family");
    ids.add(id3);
    return { id: id3, family, bytes: source instanceof ArrayBuffer ? new Uint8Array(source.slice(0)) : source instanceof Uint8Array ? Uint8Array.from(source) : null };
  });
  const candidates = [];
  for (const { id: id3, family: suppliedFamily, bytes: snapshot } of snapshots) {
    let bytes, sha2562 = null, buffer, font;
    const family = fontFamily(snapshot || new Uint8Array()) || suppliedFamily;
    const glyphs = /* @__PURE__ */ new Map();
    let detail = null;
    try {
      if (!snapshot) throw new TypeError("Font bytes unavailable");
      bytes = snapshot;
      sha2562 = hex2(new Uint8Array(await globalThis.crypto.subtle.digest("SHA-256", bytes)));
      if (!mupdf7?.Buffer || !mupdf7?.Font) throw new Error("MuPDF font API unavailable");
      buffer = new mupdf7.Buffer(bytes);
      font = new mupdf7.Font(id3, buffer);
      for (const cp of glyphCodepoints) {
        const gid = font.encodeCharacter(cp);
        if (!Number.isInteger(gid) || gid < 0) throw new Error("Invalid glyph result");
        glyphs.set(cp, gid !== 0);
      }
    } catch (error2) {
      detail = String(error2?.message || error2);
      glyphs.clear();
    } finally {
      try {
        font?.destroy();
      } finally {
        buffer?.destroy();
      }
    }
    const coverage = candidateCoverage(detail, glyphCodepoints, glyphs);
    candidates.push(Object.freeze({
      id: id3,
      family,
      sha256: sha2562,
      coverage: Object.freeze({ ...coverage, missing: Object.freeze(coverage.missing) }),
      getBytes: () => bytes?.slice() ?? null,
      hasGlyph: (cp) => isScalar(cp) && glyphs.has(cp) ? glyphs.get(cp) : null
    }));
  }
  return summarizeFontPlan(candidates, codepoints, layoutControls);
}

// src/paper-style-profile.mjs
var median2 = (values) => {
  const a = values.filter(Number.isFinite).sort((x, y) => x - y);
  return a.length ? a[Math.floor(a.length / 2)] : null;
};
function bodyRhythm(body) {
  const rhythm = [];
  for (const b of body) {
    const lines = b.source?.lines || [];
    for (let i = 1; i < lines.length; i++) {
      const a = lines[i - 1].bbox, z = lines[i].bbox;
      if (Array.isArray(a) && Array.isArray(z)) {
        const d = z[1] - a[1];
        if (d > 0 && d < 50) rhythm.push(d);
      }
    }
  }
  return rhythm;
}
function deriveLayoutProfile(document, flow) {
  const styles = new Map((document.styles || []).map((s) => [s.id, s]));
  const blocks = new Map((document.blocks || []).map((b) => [b.id, b]));
  const items = flow?.items || [];
  const byKind = (kind) => items.filter((i) => i.kind === kind).flatMap((i) => (i.blockIds || []).map((id3) => blocks.get(id3)).filter(Boolean));
  const body = byKind("paragraph");
  const stats = (bs) => {
    const sizes = [], names = [];
    for (const b of bs) {
      const chars = b.source?.characters || [];
      if (chars.length) for (const c of chars) {
        const s = styles.get(c.styleId);
        const n = Math.max(1, (c.end || 0) - (c.start || 0));
        if (s?.size > 0) for (let i = 0; i < Math.min(n, 256); i++) sizes.push(s.size);
        if (s?.fontName) names.push(s.fontName);
      }
      else {
        const s = styles.get(b.styleId);
        if (s?.size > 0) sizes.push(s.size);
        if (s?.fontName) names.push(s.fontName);
      }
    }
    return { size: median2(sizes), fontNames: [...new Set(names)] };
  };
  const rhythm = bodyRhythm(body);
  const bodyStats = stats(body), headingStats = stats(byKind("heading")), captionStats = stats(byKind("caption"));
  const columnGroups = /* @__PURE__ */ new Map();
  for (const i of items) {
    const box5 = i.source?.bbox, pi = i.source?.pageIndex, page = document.pages?.find((p) => p.sourcePageIndex === pi) || document.pages?.[pi];
    if (i.columns !== 2 || !Array.isArray(box5) || !Number.isFinite(page?.width)) continue;
    const side = (box5[0] + box5[2]) / 2 < page.width / 2 ? "left" : "right", key = `${pi}:${side}`;
    const prev = columnGroups.get(key);
    columnGroups.set(key, { pageIndex: pi, bbox: prev ? [Math.min(prev.bbox[0], box5[0]), Math.min(prev.bbox[1], box5[1]), Math.max(prev.bbox[2], box5[2]), Math.max(prev.bbox[3], box5[3])] : [...box5] });
  }
  const columns = [...columnGroups.values()];
  const captions = items.filter((i) => i.kind === "asset").flatMap((i) => (i.captionIds || []).map((id3) => ({ text: blocks.get(id3)?.text || "", assetPageIndex: i.source?.pageIndex, assetBbox: i.source?.bbox ? [...i.source.bbox] : null })));
  return { coordinateSpace: "source", bodyFontSize: bodyStats.size, bodyFontNames: bodyStats.fontNames, bodyLineHeight: median2(rhythm), headingFontSize: headingStats.size, headingFontNames: headingStats.fontNames, captionFontSize: captionStats.size, captionFontNames: captionStats.fontNames, captions, headings: byKind("heading").map((b) => ({ text: b.text })), columns };
}

// src/paper-link-plan.mjs
init_paragraph_pdf_crypto();
var overlaps2 = (a, b) => a.start < b.end && b.start < a.end;
var labelFor = (key) => `link-target-${hex(new TextEncoder().encode(JSON.stringify(key))).slice(0, 24)}`;
var validRange = (r) => Number.isSafeInteger(r?.start) && Number.isSafeInteger(r?.end) && r.start >= 0 && r.start < r.end;
function buildLinkPlan({ document, flow, links, edits = [] } = {}) {
  if (!document || !flow || !links || !Array.isArray(flow.items) || !Array.isArray(links.links) || !Array.isArray(edits)) throw new TypeError("Expected document, flow, link inventory and edits");
  if (!document.sourceSha256 || document.sourceSha256 !== flow.sourceSha256 || document.sourceSha256 !== links.sourceSha256) throw new Error("Source hash mismatch");
  const blocks = new Map([...document.blocks || [], ...flow.fragments || []].map((b) => [b.id, b]));
  const parents = new Map((document.blocks || []).map((b) => [b.id, b]));
  const owned = [];
  function collectOwnedBlocks() {
    for (const item of flow.items) for (const id3 of item.blockIds || []) {
      const block = blocks.get(id3);
      if (block?.source?.range) owned.push({ item, block, parentId: block.parentBlockId || id3 });
    }
  }
  collectOwnedBlocks();
  const assetItem = (id3) => flow.items.find((i) => i.kind === "asset" && (i.assetIds || []).includes(id3));
  const diagnostics = [], targets = [], targetMap = /* @__PURE__ */ new Map(), raw = [], sourceAssets = [];
  const nativeEdits = [];
  function collectNativeEdits() {
    for (const e of edits) {
      if (e.enabled === false) continue;
      const p = parents.get(e.blockId), r = p?.source?.range;
      if (!p || !validRange(e) || e.pageIndex !== p.source.pageIndex || e.start < r.start || e.end > r.end || typeof e.before !== "string" || typeof e.after !== "string" || p.text.slice(e.start - r.start, e.end - r.start) !== e.before) {
        diagnostics.push({ code: "edit-unmapped", editId: e.id ?? null });
        continue;
      }
      nativeEdits.push(e);
    }
  }
  collectNativeEdits();
  function pageAnchor(page) {
    for (const i of flow.items) {
      if (i.source?.pageIndex !== page || i.kind === "header" || i.kind === "footer") continue;
      if (i.kind === "asset") {
        return { assetItemId: i.id };
      }
      for (const id3 of i.blockIds || []) {
        const b = blocks.get(id3), r = b?.source?.range;
        if (!r) continue;
        let at = r.start;
        while (at < r.end) {
          const edit = nativeEdits.find((e) => e.blockId === (b.parentBlockId || b.id) && e.start <= at && at < e.end);
          if (!edit) break;
          at = edit.end;
        }
        if (at < r.end) {
          return { blockId: b.id, start: at, end: at };
        }
      }
    }
  }
  function target(link) {
    const t = link.target, rel = t?.relation;
    if (t?.status !== "resolved" || !rel) {
      diagnostics.push({ code: "target-unresolved", linkId: link.id });
      return null;
    }
    const page = t.pageIndex;
    let loc;
    if (rel.status === "text") {
      const matches = owned.filter((o) => o.parentId === rel.blockId && o.item.kind !== "asset" && o.block.source.pageIndex === page && o.block.source.range.start <= rel.start && o.block.source.range.end >= rel.end);
      const changed = nativeEdits.filter((e) => e.blockId === rel.blockId && overlaps2(e, rel));
      if (changed.length) {
        const change = changed.some((e) => e.after === "") ? "deleted" : "replaced";
        targets.push({ status: change, sourcePage: page, sourceRelation: { ...rel }, linkIds: [link.id], editIds: changed.map((e) => e.id ?? null) });
        diagnostics.push({ code: "target-changed", linkId: link.id, editIds: changed.map((e) => e.id ?? null), change });
        return null;
      }
      if (matches.length === 1) loc = { blockId: matches[0].block.id, start: rel.start, end: rel.end };
      else {
        const assets = owned.filter((o) => o.parentId === rel.blockId && o.item.kind === "asset" && o.block.source.pageIndex === page && o.block.source.range.start <= rel.start && o.block.source.range.end >= rel.end);
        if (assets.length === 1) loc = { assetItemId: assets[0].item.id };
      }
    } else if (rel.status === "asset") {
      const i = assetItem(rel.assetId);
      if (i && i.source?.pageIndex === page) loc = { assetItemId: i.id };
    } else if (rel.status === "page-anchor") {
      loc = pageAnchor(page);
    }
    if (!loc) {
      diagnostics.push({ code: "target-unmapped", linkId: link.id, sourcePage: page });
      return null;
    }
    const key2 = [document.sourceSha256, page, loc], label = labelFor(key2);
    if (!targetMap.has(label)) {
      const x = { label, sourcePage: page, ...loc };
      targetMap.set(label, x);
      targets.push(x);
    }
    return label;
  }
  function projectRanges(link, dest) {
    for (const range of link.relation?.ranges || []) {
      if (!validRange(range)) {
        diagnostics.push({ code: "source-range-invalid", linkId: link.id });
        continue;
      }
      let found = false;
      for (const o of owned) {
        if (o.parentId !== range.blockId || o.block.source.pageIndex !== link.source?.pageIndex || o.item.kind === "asset") continue;
        const r = o.block.source.range, start = Math.max(range.start, r.start), end = Math.min(range.end, r.end);
        if (start < end) {
          raw.push({ blockId: o.block.id, parentBlockId: o.parentId, start, end, ...dest, linkIds: [link.id] });
          found = true;
        }
      }
      if (!found && !owned.some((o) => o.parentId === range.blockId && o.item.kind === "asset" && overlaps2(o.block.source.range, range))) diagnostics.push({ code: "source-unmapped", linkId: link.id, blockId: range.blockId });
    }
  }
  function projectLinkSources() {
    for (const link of links.links) {
      const destinationLabel = link.external ? null : target(link);
      const dest = link.external ? { uri: link.uri } : destinationLabel ? { destinationLabel, uri: link.uri } : { uri: link.uri, destinationStatus: targets.find((t) => t.linkIds?.includes(link.id))?.status || "unresolved" };
      projectRanges(link, dest);
      for (const id3 of link.relation?.assetIds || []) {
        const item = assetItem(id3);
        if (item) sourceAssets.push({ assetItemId: item.id, assetId: id3, ...dest, linkIds: [link.id] });
        else diagnostics.push({ code: "source-asset-unmapped", linkId: link.id, assetId: id3 });
      }
    }
  }
  projectLinkSources();
  const key = (r) => JSON.stringify([r.blockId, r.uri, r.destinationLabel, r.destinationStatus]);
  raw.sort((a, b) => a.blockId.localeCompare(b.blockId) || a.start - b.start || a.end - b.end || key(a).localeCompare(key(b)));
  const sourceRuns = [];
  function mergeSourceRuns() {
    for (const r of raw) {
      const prior = sourceRuns.find((x) => key(x) === key(r) && r.start < x.end && x.start < r.end);
      if (prior) {
        prior.start = Math.min(prior.start, r.start);
        prior.end = Math.max(prior.end, r.end);
        prior.linkIds = [.../* @__PURE__ */ new Set([...prior.linkIds, ...r.linkIds])];
      } else sourceRuns.push({ ...r, linkIds: [...r.linkIds] });
    }
    for (let i = 0; i < sourceRuns.length; i++) for (let j = i + 1; j < sourceRuns.length; ) {
      const a = sourceRuns[i], b = sourceRuns[j];
      if (key(a) === key(b) && overlaps2(a, b)) {
        a.start = Math.min(a.start, b.start);
        a.end = Math.max(a.end, b.end);
        a.linkIds = [.../* @__PURE__ */ new Set([...a.linkIds, ...b.linkIds])];
        sourceRuns.splice(j, 1);
        j = i + 1;
      } else j++;
    }
    for (let i = 0; i < sourceRuns.length; i++) for (let j = i + 1; j < sourceRuns.length; j++) {
      const a = sourceRuns[i], b = sourceRuns[j];
      if (a.blockId === b.blockId && key(a) !== key(b) && overlaps2(a, b)) {
        a.conflicted = true;
        b.conflicted = true;
        diagnostics.push({ code: "source-link-conflict", blockId: a.blockId, start: Math.max(a.start, b.start), end: Math.min(a.end, b.end), linkIds: [.../* @__PURE__ */ new Set([...a.linkIds, ...b.linkIds])] });
      }
    }
  }
  mergeSourceRuns();
  const changes = nativeEdits.map((e) => {
    const portions = sourceRuns.filter((r) => r.parentBlockId === e.blockId && overlaps2(r, e)).map((r) => ({ blockId: r.blockId, start: Math.max(r.start, e.start), end: Math.min(r.end, e.end), linkIds: [...r.linkIds], ...r.destinationLabel ? { destinationLabel: r.destinationLabel, uri: r.uri } : { uri: r.uri }, conflicted: !!r.conflicted }));
    const candidates = links.links.filter((l) => (l.relation?.ranges || []).some((r) => r.blockId === e.blockId && r.start <= e.start && r.end >= e.end));
    const destinations = new Set(candidates.map((l) => JSON.stringify([l.external, l.uri, l.target])));
    const ordered = [...portions].sort((a, b) => a.start - b.start);
    let cursor = e.start;
    for (const p of ordered) if (p.start <= cursor) cursor = Math.max(cursor, p.end);
    const covered = cursor >= e.end && portions.every((p) => !p.conflicted) && candidates.length && destinations.size === 1 && candidates.every((l) => l.external || sourceRuns.some((r) => r.linkIds.includes(l.id) && r.destinationLabel));
    return { editId: e.id ?? null, blockId: e.blockId, start: e.start, end: e.end, portions, inherit: covered ? { linkIds: candidates.map((l) => l.id), ...candidates[0].external ? { uri: candidates[0].uri } : { destinationLabel: targetMap.size ? sourceRuns.find((r) => r.linkIds.includes(candidates[0].id))?.destinationLabel : void 0, uri: candidates[0].uri } } : null };
  });
  return { schema: "falsify.paper-link-plan.v1", sourceSha256: document.sourceSha256, sourceRuns, sourceAssets, targets, changes, diagnostics };
}

// src/paper-source-glyphs.mjs
import * as mupdf4 from "./browser-pdf-vendor/mupdf.js";
function unmappedSourceCharacter(value, cp) {
  return value.length === 1 && (cp === 65533 || cp < 32 && cp !== 9 && cp !== 10 && cp !== 13 || cp === 127 || cp >= 55296 && cp <= 57343);
}
function matchesTarget(target, pageIndex, name, b, matrix, wmode) {
  return !(target.pageIndex !== pageIndex || target.font !== name || !b || !Number.isFinite(target.baseline) || !matrix.every(Number.isFinite) || Math.abs(matrix[4] - b[0]) > 0.05 || matrix[5] < b[1] - 0.05 || matrix[5] > b[3] + 0.05 || wmode !== 0 || Math.abs(matrix[1]) > 1e-3 || Math.abs(matrix[2]) > 1e-3 || matrix[0] <= 0 || matrix[3] >= 0);
}
function readSourceGlyphs({ bytes, document, changes = /* @__PURE__ */ new Map() }) {
  const styles = new Map((document.styles || []).map((s) => [s.id, s]));
  const targets = [];
  function collectGlyphTargets() {
    for (const block of document.blocks) for (const c of block.source?.characters || []) {
      const start = c.start - block.source.range.start, end = c.end - block.source.range.start;
      const value = block.text.slice(start, end), cp = value.codePointAt(0);
      if (!unmappedSourceCharacter(value, cp)) continue;
      if ((changes.get(block.id) || []).some((e) => start < e.end && end > e.start)) continue;
      const line = (block.source.lines || []).find((l) => l.range.start <= c.start && l.range.end >= c.end);
      targets.push({ blockId: block.id, pageIndex: block.source.pageIndex, start: c.start, end: c.end, bbox: c.bbox, font: styles.get(c.styleId)?.fontName, baseline: line?.baseline?.[0]?.[1], matches: [] });
    }
  }
  collectGlyphTargets();
  if (!targets.length) return { glyphs: [], unavailable: [] };
  let doc, failure;
  try {
    doc = mupdf4.Document.openDocument(bytes, "application/pdf");
    for (const pageIndex of new Set(targets.map((t) => t.pageIndex))) {
      const page = doc.loadPage(pageIndex);
      const dev = new mupdf4.Device({ fillText(text, ctm, cs, color, alpha) {
        try {
          text.walk({ showGlyph(font, trm, gid, scalar, wmode) {
            try {
              if (!(scalar === 65533 || scalar < 32 || scalar === 127 || scalar >= 55296 && scalar <= 57343 || scalar > 1114111)) return;
              const matrix = mupdf4.Matrix.concat(trm, ctm), name = font.getName();
              for (const target of targets) {
                const b = target.bbox;
                if (!matchesTarget(target, pageIndex, name, b, matrix, wmode)) continue;
                const glyph = new mupdf4.Text();
                let buffer, writer, out;
                try {
                  glyph.showGlyph(font, trm, gid, scalar, wmode);
                  const ink = glyph.getBounds(null, ctm), width = ink[2] - ink[0], height = ink[3] - ink[1];
                  const advance = font.advanceGlyph(gid, wmode) * Math.hypot(matrix[0], matrix[1]);
                  if (!ink.every(Number.isFinite) || width <= 0 || height <= 0 || advance <= 0) continue;
                  buffer = new mupdf4.Buffer();
                  writer = new mupdf4.DocumentWriter(buffer, "svg", "");
                  out = writer.beginPage([0, 0, width, height]);
                  out.fillText(glyph, mupdf4.Matrix.concat(ctm, [1, 0, 0, 1, -ink[0], -ink[1]]), cs, color, alpha);
                  writer.endPage();
                  writer.close();
                  target.matches.push({ gid, scalar, trm: [...trm], ctm: [...ctm], ink, origin: [matrix[4], matrix[5]], width, height, advance, baselineShift: ink[3] - target.baseline, offsetX: ink[0] - matrix[4], bytes: new Uint8Array(buffer.asUint8Array()) });
                } finally {
                  out?.destroy();
                  writer?.destroy();
                  buffer?.destroy();
                  glyph.destroy();
                }
              }
            } finally {
              font.destroy();
            }
          } });
        } finally {
          text.destroy();
          cs?.destroy();
        }
      } });
      try {
        page.run(dev, mupdf4.Matrix.identity);
        dev.close();
      } finally {
        dev.destroy();
        page.destroy();
      }
    }
  } catch (error2) {
    failure = String(error2?.message || error2);
  } finally {
    doc?.destroy();
  }
  const glyphs = [], unavailable = [];
  function classifyGlyphMatches() {
    for (const { matches, ...target } of targets) {
      const shared = matches.length === 1 && targets.some((other) => other !== targets.find((t) => t.matches === matches) && other.pageIndex === target.pageIndex && other.matches.some((m) => JSON.stringify(m.ctm) === JSON.stringify(matches[0].ctm) && JSON.stringify(m.trm) === JSON.stringify(matches[0].trm) && m.gid === matches[0].gid));
      if (!failure && matches.length === 1 && !shared) glyphs.push({ ...target, ...matches[0] });
      else unavailable.push({ ...target, reason: failure ? "paint-read-failed" : matches.length || shared ? "ambiguous-paint-match" : "no-paint-match", ...failure ? { detail: failure } : {} });
    }
  }
  classifyGlyphMatches();
  return { glyphs, unavailable };
}

// src/paper-source-wrap.mjs
init_paragraph_pdf_crypto();
var box2 = (b) => Array.isArray(b) && b.length === 4 && b.every(Number.isFinite) && b[0] < b[2] && b[1] < b[3];
var near2 = (a, b, t = 0.01) => Number.isFinite(a) && Number.isFinite(b) && Math.abs(a - b) <= t;
var tokenChar = (c) => !!c && /[\p{L}\p{N}\p{M}_\-−–]/u.test(c);
var addressLike = (text) => /(?:https?:\/\/|www\.|@|[\\/])/iu.test(text);
function validSourcePage(block, s, p, r) {
  return !(p?.sourcePageIndex !== s.pageIndex || p.geometry?.frame !== "mupdf-display" || !Array.isArray(p.geometry.pageTransform) || p.geometry.pageTransform.length !== 6 || !p.geometry.pageTransform.every(Number.isFinite) || !near2(p.geometry.pageTransform[1], 0) || !near2(p.geometry.pageTransform[2], 0) || p.geometry.pageTransform[0] <= 0 || p.geometry.pageTransform[3] >= 0 || p.text?.slice(r.start, r.end) !== block.text);
}
function validSourceBlock(block, s, p, r) {
  if (!block.text || !r || !Number.isInteger(r.start) || !Number.isInteger(r.end) || r.start < 0 || r.end - r.start !== block.text.length) return false;
  if (!validSourcePage(block, s, p, r)) return false;
  if (!Array.isArray(s.lines) || !Array.isArray(s.characters)) return false;
  return true;
}
function validLineOrientation(line) {
  return !(line.writingMode !== 0 || !near2(line.direction?.[0], 1) || !near2(line.direction?.[1], 0) || !Array.isArray(line.baseline) || line.baseline.length !== 2 || !near2(line.baseline[0]?.[1], line.baseline[1]?.[1], 0.1));
}
function validSourceLine(line, lr, chars, cursor, r, styles) {
  if (!lr || lr.start !== cursor || !Number.isInteger(lr.end) || lr.end <= lr.start || lr.end > r.end || !box2(line.bbox)) return false;
  if (!validLineOrientation(line)) return false;
  if (!chars.length || chars[0].start !== lr.start || chars.at(-1).end !== lr.end || chars.some((c, i) => !box2(c.bbox) || !Number.isInteger(c.start) || !Number.isInteger(c.end) || c.end <= c.start || /mono|courier|consolas/iu.test(styles.get(c.styleId)?.fontName || "") || i > 0 && c.start !== chars[i - 1].end)) return false;
  return true;
}
function verifiedSourceBlocks(document) {
  const verified = [], styles = new Map((document.styles || []).map((s) => [s.id, s]));
  for (const block of document.blocks) {
    const s = block.source, p = document.pages[s?.pageIndex], r = s?.range;
    if (!validSourceBlock(block, s, p, r)) continue;
    const lines = [];
    let cursor = r.start;
    for (const line of s.lines) {
      const lr = line.range, chars = s.characters.filter((c) => c.start >= lr?.start && c.end <= lr?.end);
      if (!validSourceLine(line, lr, chars, cursor, r, styles)) {
        lines.length = 0;
        break;
      }
      lines.push({ line, chars, text: p.text.slice(lr.start, lr.end) });
      cursor = lr.end;
    }
    if (lines.length && cursor === r.end && s.characters.length === lines.reduce((n, l) => n + l.chars.length, 0)) verified.push({ block, lines });
  }
  return verified;
}
function sourceOccurrences(verified) {
  return (word, exclude) => verified.flatMap(({ block, lines }) => lines.flatMap(({ line, text }) => {
    const found = [];
    let at = -1;
    while ((at = text.indexOf(word, at + 1)) !== -1) {
      if (!addressLike(text) && !tokenChar(text[at - 1]) && !tokenChar(text[at + word.length])) {
        const start = line.range.start + at, end = start + word.length;
        if (!(exclude && block.source.pageIndex === exclude.pageIndex && start < exclude.end && end > exclude.start) && !(block.source.wordSpaceOffsets || []).some((x) => x > start && x < end)) found.push({ pageIndex: block.source.pageIndex, blockId: block.id, start, end });
      }
    }
    return found;
  }));
}
function collectWrapOmissions(verified, occurrences) {
  const omissions = [];
  for (const { block, lines } of verified) for (let i = 0; i + 1 < lines.length; i++) {
    const a = lines[i], b = lines[i + 1], boundary = a.line.range.end;
    if (boundary !== b.line.range.start || b.line.baseline[0][1] <= a.line.baseline[0][1] || b.line.baseline[0][1] - a.line.baseline[0][1] > 3 * Math.max(a.line.bbox[3] - a.line.bbox[1], b.line.bbox[3] - b.line.bbox[1])) continue;
    if ((block.source.wordSpaceOffsets || []).includes(boundary)) continue;
    if (addressLike(a.text + b.text)) continue;
    const left = a.text.match(/(?:^|[^\p{L}\p{N}\p{M}_\-−–])([a-z]{3,})-$/u), right = b.text.match(/^([a-z]{2,})(?=$|[^\p{L}\p{N}\p{M}_\-−–])/u);
    if (!left || !right) continue;
    const start = boundary - 1 - left[1].length, end = boundary + right[1].length;
    if ((block.source.wordSpaceOffsets || []).some((x) => x > start && x < end)) continue;
    const joined = left[1] + right[1], compound = left[1] + "-" + right[1];
    const corroboration = occurrences(joined, { pageIndex: block.source.pageIndex, start, end });
    if (!corroboration.length || occurrences(compound).length) continue;
    omissions.push({ blockId: block.id, pageIndex: block.source.pageIndex, start: boundary - 1, end: boundary, evidence: { joined, sourceRange: { start, end }, lineRanges: [{ ...a.line.range }, { ...b.line.range }], corroboration } });
  }
  return omissions;
}
function findSourceWrapOmissions({ document, bytes } = {}) {
  if (!document || !/^[a-f0-9]{64}$/.test(document.sourceSha256 || "") || !Array.isArray(document.pages) || !Array.isArray(document.blocks)) throw new TypeError("Expected source document");
  if (bytes !== void 0) {
    if (!(bytes instanceof Uint8Array) || !bytes.length) throw new TypeError("Expected source bytes");
    if (hex(bytes) !== document.sourceSha256) {
      const e = new Error("Source hash mismatch");
      e.code = "stale-source";
      throw e;
    }
  }
  const verified = verifiedSourceBlocks(document);
  const occurrences = sourceOccurrences(verified);
  const omissions = collectWrapOmissions(verified, occurrences);
  return { sourceSha256: document.sourceSha256, omissions };
}
function sourceWrapOffsetsForBlock(block, omissions) {
  const r = block?.source?.range;
  if (!r || !Number.isInteger(r.start) || !Number.isInteger(r.end) || typeof block.text !== "string" || r.end - r.start !== block.text.length) return [];
  return (omissions || []).filter((o) => o.pageIndex === block.source.pageIndex && (o.blockId === block.id || o.blockId === block.parentBlockId) && o.start >= r.start && o.end === o.start + 1 && o.end <= r.end && block.text[o.start - r.start] === "-").map((o) => o.start - r.start);
}

// src/paper-compose.mjs
var abort4 = (signal) => {
  if (signal?.aborted) throw new DOMException("Composition cancelled", "AbortError");
};
var fail = (message) => {
  throw new Error(message);
};
var captionOrder = (item) => [...(item.captionIds || []).filter((id3) => item.captionPositions?.[id3] === "above"), ...(item.captionIds || []).filter((id3) => item.captionPositions?.[id3] !== "above")];
var hash = async (bytes) => Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)), (x) => x.toString(16).padStart(2, "0")).join("");
function typstString(value) {
  return '"' + Array.from(value, (c) => {
    const n = c.codePointAt(0);
    if (c === '"' || c === "\\") return "\\" + c;
    if (n < 32 || n === 127) return `\\u{${n.toString(16)}}`;
    return c;
  }).join("") + '"';
}
function lineBoundaries(block) {
  const { range, lines = [] } = block.source;
  if (!range || range.end - range.start !== block.text.length) fail("Invalid block source range");
  let prev = range.start;
  const bounds = [];
  for (const line of lines) {
    const r = line.range;
    if (!r || r.start !== prev || r.end < r.start || r.end > range.end) fail("Invalid line ranges");
    if (r.start > range.start) bounds.push(r.start - range.start);
    prev = r.end;
  }
  if (lines.length && prev !== range.end) fail("Incomplete line ranges");
  return bounds;
}
function separators(block) {
  const raw = block.text, base = block.source.range.start;
  const hints = new Set((block.source.wordSpaceOffsets || []).filter((x) => Number.isInteger(x) && x > base && x < base + raw.length).map((x) => x - base));
  const guessed = lineBoundaries(block).filter((i) => i > 0 && i < raw.length && !/\s/u.test(raw[i - 1]) && !/\s/u.test(raw[i]) && raw[i - 1] !== "-" && !(raw[i - 1] === "\u2212" && /[0-9]/u.test(raw[i])));
  return new Set([...guessed, ...hints].filter((i) => !/\s/u.test(raw[i - 1]) && !/\s/u.test(raw[i])));
}
function logicalText(block, changes, omitted = /* @__PURE__ */ new Set(), spaces = separators(block)) {
  const raw = block.text;
  let logical = "";
  const before = [], after = [];
  for (let i = 0; i <= raw.length; i++) {
    before[i] = logical.length;
    if (spaces.has(i)) logical += " ";
    after[i] = logical.length;
    if (i < raw.length && !omitted.has(i)) logical += raw[i];
  }
  let out = "", cursor = 0;
  for (const edit of [...changes].sort((a, b) => a.start - b.start)) {
    const start = after[edit.start], end = before[edit.end];
    out += logical.slice(cursor, start) + edit.after;
    cursor = end;
  }
  return out + logical.slice(cursor);
}
function ambiguousBoundaries(block, changes) {
  const raw = block.text;
  return lineBoundaries(block).filter((i) => !(block.source.wordSpaceOffsets || []).includes(i + block.source.range.start) && i > 0 && i < raw.length && !changes.some((e) => e.start < i && i < e.end) && !/\s/u.test(raw[i - 1]) && !/\s/u.test(raw[i]) && raw[i - 1] !== "-" && !(raw[i - 1] === "\u2212" && /[0-9]/u.test(raw[i])));
}
async function composeDocument({ document, edits = [], flow, assets, links, signal, sourceBytes, runningFurniture = false, layoutPolicy, layoutMode, figurePlacement = "float" } = {}, { compile, fonts = {}, outputCheck, furniturePlanner } = {}) {
  abort4(signal);
  function snapshotRequest() {
    if (document) document = structuredClone(document);
    flow = flow == null ? null : structuredClone(flow);
    assets = assets == null ? null : structuredClone(assets);
    links = links == null ? null : structuredClone(links);
    edits = edits.map((e) => ({ ...e }));
    layoutPolicy = layoutPolicy == null ? layoutPolicy : structuredClone(layoutPolicy);
    sourceBytes = sourceBytes instanceof Uint8Array ? new Uint8Array(sourceBytes) : sourceBytes;
  }
  snapshotRequest();
  const plannerDocument = structuredClone(document);
  function snapshotFonts(fonts2) {
    const originalFonts = fonts2, glyphLookup = fonts2.hasGlyph;
    const snapshots = (fonts2.candidates || []).map((c) => {
      const b = c.getBytes?.();
      const bytes2 = b instanceof Uint8Array ? Uint8Array.from(b) : null;
      return { id: c.id, family: c.family, sha256: c.sha256, getBytes: () => bytes2?.slice() ?? null };
    });
    const glyphResults = /* @__PURE__ */ new Map();
    function primeGlyphLookups() {
      if (typeof glyphLookup === "function") for (const cp of new Set(Array.from((document?.blocks || []).map((b) => b.text || "").join("") + edits.map((e) => e.after || "").join("") + " ", (c) => c.codePointAt(0)))) {
        if (cp === 9 || cp === 10 || cp === 13) continue;
        try {
          const pending = Promise.resolve(glyphLookup.call(originalFonts, cp));
          pending.catch(() => {
          });
          glyphResults.set(cp, pending);
        } catch (error2) {
          const pending = Promise.reject(error2);
          pending.catch(() => {
          });
          glyphResults.set(cp, pending);
        }
      }
    }
    primeGlyphLookups();
    return { ...fonts2, candidates: snapshots, selected: fonts2.selected ? { ...fonts2.selected } : null, fallback: (fonts2.fallback || []).map((x) => ({ ...x })), hasGlyph: typeof glyphLookup === "function" ? (cp) => glyphResults.get(cp) : void 0 };
  }
  fonts = snapshotFonts(fonts);
  function validateDocumentInput2() {
    if (document?.schema !== "falsify.paper-document.v1" || !/^[a-f0-9]{64}$/.test(document.sourceSha256) || !Array.isArray(document.blocks) || !Array.isArray(document.pages) || !document.pages.length) fail("Invalid paper document");
  }
  validateDocumentInput2();
  if (!(sourceBytes instanceof Uint8Array) || await hash(sourceBytes) !== document.sourceSha256) fail("Source hash mismatch or source bytes unavailable");
  abort4(signal);
  if (typeof compile !== "function") fail("Compiler is required");
  function validateBlockIds() {
    for (const block of document.blocks) {
      if (!block.id || ids.has(block.id) || block.text != null && typeof block.text !== "string") fail("Ambiguous block ID or invalid text");
      ids.add(block.id);
    }
  }
  const ids = /* @__PURE__ */ new Set();
  validateBlockIds();
  function resolveLinkPlan() {
    return links ? buildLinkPlan({ document, flow, links, edits }) : null;
  }
  const linkPlan = resolveLinkPlan();
  const changes = /* @__PURE__ */ new Map();
  function collectChanges() {
    for (const edit of edits) {
      const matches = document.blocks.filter((b2) => b2.id === edit.blockId && b2.source?.pageIndex === edit.pageIndex && b2.source?.range && edit.start >= b2.source.range.start && edit.end <= b2.source.range.end);
      if (matches.length !== 1 || !Number.isInteger(edit.start) || !Number.isInteger(edit.end) || edit.start >= edit.end || typeof edit.before !== "string" || typeof edit.after !== "string") fail("Ambiguous or invalid edit target");
      const b = matches[0], start = edit.start - b.source.range.start, end = edit.end - b.source.range.start;
      if (b.text.slice(start, end) !== edit.before) fail("Edit before text mismatch");
      const list = changes.get(b.id) || [];
      if (list.some((e) => start < e.end && end > e.start)) fail("Overlapping edit targets");
      list.push({ start, end, after: edit.after, inherit: linkPlan?.changes.find((c) => c.blockId === edit.blockId && c.start === edit.start && c.end === edit.end)?.inherit || null });
      changes.set(b.id, list);
    }
  }
  collectChanges();
  const sourceWrap = findSourceWrapOmissions({ document, bytes: sourceBytes });
  const sourceWrapCandidates = sourceWrap.omissions.filter((o) => {
    const r = o.evidence.sourceRange;
    return !edits.some((e) => e.blockId === o.blockId && e.pageIndex === o.pageIndex && e.start < r.end && e.end > r.start) && !(links?.links || []).some((l) => l.source?.pageIndex === o.pageIndex && l.relation?.ranges?.some((x) => x.blockId === o.blockId && x.start < r.end && x.end > r.start));
  });
  const projectedSpaces = /* @__PURE__ */ new Map(), projectedAmbiguous = [];
  function projectFragments() {
    if (flow?.fragments?.length) {
      let collectFragments = function() {
        for (const f of flow.fragments) {
          const parent = parents.get(f.parentBlockId), r = f.source?.range, pr = parent?.source?.range;
          if (!parent || !r || !pr || f.id === parent.id || ids.has(f.id) || f.source.pageIndex !== parent.source.pageIndex || r.start < pr.start || r.end > pr.end || r.start >= r.end || f.text !== parent.text.slice(r.start - pr.start, r.end - pr.start)) fail("Invalid flow fragment");
          ids.add(f.id);
          const group = groups.get(parent.id) || [];
          group.push(f);
          groups.set(parent.id, group);
        }
      }, projectGroups = function() {
        for (const [id3, group] of groups) {
          const parent = parents.get(id3), pr = parent.source.range;
          group.sort((a, b) => a.source.range.start - b.source.range.start);
          let cursor = pr.start;
          for (const f of group) {
            if (f.source.range.start !== cursor) fail("Flow fragments do not cover parent exactly");
            cursor = f.source.range.end;
          }
          if (cursor !== pr.end) fail("Flow fragments do not cover parent exactly");
          const parentChanges = changes.get(id3) || [], parentSpaces = separators(parent);
          const ambiguous2 = new Set(ambiguousBoundaries(parent, parentChanges));
          for (const f of group) {
            const start = f.source.range.start - pr.start, end = f.source.range.end - pr.start;
            const spaces = new Set([...parentSpaces].filter((i) => i >= start && i < end && !parentChanges.some((e) => e.start < i && i < e.end)).map((i) => i - start));
            projectedSpaces.set(f.id, spaces);
            for (const i of ambiguous2) if (i >= start && i < end) projectedAmbiguous.push({ blockId: f.id, offset: pr.start + i });
          }
          for (const edit of parentChanges) {
            const a = pr.start + edit.start, b = pr.start + edit.end, overlap3 = group.filter((x) => a < x.source.range.end && b > x.source.range.start);
            for (const [i, f] of overlap3.entries()) {
              const r = f.source.range, list = changes.get(f.id) || [];
              list.push({ start: Math.max(a, r.start) - r.start, end: Math.min(b, r.end) - r.start, after: i === 0 ? edit.after : "", inherit: i === 0 ? edit.inherit : null });
              changes.set(f.id, list);
            }
          }
          changes.delete(id3);
        }
      };
      const parents = new Map(document.blocks.map((b) => [b.id, b])), groups = /* @__PURE__ */ new Map();
      collectFragments();
      projectGroups();
      document.blocks = document.blocks.flatMap((b) => groups.get(b.id) || [b]);
      for (const id3 of groups.keys()) ids.delete(id3);
    }
  }
  projectFragments();
  function validateFlow() {
    if (flow) {
      if (flow.schema !== "falsify.paper-flow.v1" || flow.sourceSha256 !== document.sourceSha256 || !Array.isArray(flow.items)) fail("Invalid paper flow");
      const owners = /* @__PURE__ */ new Set();
      for (const item of flow.items) for (const id3 of item.blockIds || []) {
        if (!ids.has(id3) || owners.has(id3)) fail("Unknown or duplicate flow block");
        owners.add(id3);
        if (item.kind === "asset" && changes.has(id3)) fail("Cannot edit text owned by a source asset");
      }
      for (const block of document.blocks) if (block.text && !owners.has(block.id)) fail("Flow omits text block");
    }
  }
  validateFlow();
  const bodyText = new Map(document.blocks.map((b) => [b.id, b.text || ""]));
  function applyContinuousOrder() {
    if (layoutMode === "measured-continuous" && flow?.items.some((i) => i.columns === 2 && i.span !== "page" && i.kind === "paragraph" && (i.blockIds || []).reduce((n, id3) => n + (bodyText.get(id3)?.length || 0), 0) >= 150)) {
      const pages = /* @__PURE__ */ new Map();
      for (const item of flow.items) {
        const page2 = item.source?.pageIndex;
        if (!pages.has(page2)) pages.set(page2, []);
        pages.get(page2).push(item);
      }
      for (const group of pages.values()) if (group.length && group.every((i) => Number.isInteger(i.continuousPosition))) {
        const ordered = [...group].sort((a, b) => a.continuousPosition - b.continuousPosition);
        let n = 0;
        flow.items = flow.items.map((i) => group.includes(i) ? ordered[n++] : i);
        for (const item of ordered) if (item.continuousColumns) {
          item.columns = item.continuousColumns;
          item.span = item.continuousColumns === 2 ? "column" : "page";
        }
      }
    }
  }
  applyContinuousOrder();
  function adjustInlineSpaces() {
    for (const item of flow?.items || []) if (item.inline && Array.isArray(item.joiners)) for (let i = 1; i < (item.blockIds || []).length; i++) {
      if (/\s$/u.test(item.joiners[i - 1] || "")) projectedSpaces.get(item.blockIds[i])?.delete(0);
    }
  }
  adjustInlineSpaces();
  const spacesFor = (b) => projectedSpaces.get(b.id) || separators(b);
  function collectOwnedArtwork() {
    const assetOwned2 = new Set((flow?.items || []).filter((item) => item.kind === "asset").flatMap((item) => item.blockIds || []));
    const wrapOmissions2 = sourceWrapCandidates.filter((o) => document.blocks.some((b) => !assetOwned2.has(b.id) && sourceWrapOffsetsForBlock(b, [o]).length));
    return { assetOwned: assetOwned2, wrapOmissions: wrapOmissions2 };
  }
  const { assetOwned, wrapOmissions } = collectOwnedArtwork();
  function orderedSourceBlocks() {
    const orderedById = new Map(document.blocks.map((b) => [b.id, b]));
    const linked = new Set((flow?.items || []).filter((i) => i.kind === "asset").flatMap((i) => i.captionIds || []));
    const orderedBlocks2 = flow ? flow.items.flatMap((i) => i.kind === "asset" ? captionOrder(i).map((id3) => orderedById.get(id3)) : (i.blockIds || []).filter((id3) => !linked.has(id3)).map((id3) => orderedById.get(id3))) : document.blocks;
    return orderedBlocks2;
  }
  const orderedBlocks = orderedSourceBlocks();
  const sourceGlyphResult = readSourceGlyphs({ bytes: sourceBytes, document: { ...document, blocks: document.blocks.filter((b) => !assetOwned.has(b.id)) }, changes });
  function indexSourceGlyphs() {
    const glyphsByBlock2 = /* @__PURE__ */ new Map();
    for (const glyph of sourceGlyphResult.glyphs) {
      const list = glyphsByBlock2.get(glyph.blockId) || [];
      list.push(glyph);
      glyphsByBlock2.set(glyph.blockId, list);
    }
    return glyphsByBlock2;
  }
  const glyphsByBlock = indexSourceGlyphs();
  const wrapOffsetsFor = (b) => new Set(sourceWrapOffsetsForBlock(b, wrapOmissions));
  const omittedFor = (b) => /* @__PURE__ */ new Set([...wrapOffsetsFor(b), ...(glyphsByBlock.get(b.id) || []).flatMap((g) => Array.from({ length: g.end - g.start }, (_, i) => g.start - b.source.range.start + i))]);
  let expectedBlocks = orderedBlocks.filter((b) => typeof b?.text === "string" && b.text.length).map((b) => ({ id: b.id, text: logicalText(b, changes.get(b.id) || [], omittedFor(b), spacesFor(b)) }));
  function mergeExpectedInlineBlocks() {
    if (flow) for (const item of flow.items.filter((i) => i.inline)) {
      if (!Array.isArray(item.joiners) || item.joiners.length !== (item.blockIds || []).length - 1 || item.joiners.some((j) => typeof j !== "string")) fail("Invalid inline joiners");
      const indexes = item.blockIds.map((id3) => expectedBlocks.findIndex((b) => b.id === id3));
      if (indexes.some((x, i) => x < 0 || i && x !== indexes[0] + i)) fail("Inline blocks must be consecutive");
      const text = indexes.map((idx, i) => expectedBlocks[idx].text + (item.joiners[i] || "")).join("");
      expectedBlocks.splice(indexes[0], indexes.length, { id: item.blockIds[0], text });
    }
  }
  mergeExpectedInlineBlocks();
  const artworkBlocks = document.blocks.filter((b) => assetOwned.has(b.id) && b.text).map((b) => ({ id: b.id, text: logicalText(b, [], /* @__PURE__ */ new Set(), spacesFor(b)) }));
  const texts = expectedBlocks.map((b) => b.text);
  const ambiguous = [...projectedAmbiguous, ...document.blocks.filter((b) => !projectedSpaces.has(b.id) && typeof b.text === "string" && b.text.length).flatMap((b) => ambiguousBoundaries(b, changes.get(b.id) || []).map((offset) => ({ blockId: b.id, offset: offset + b.source.range.start })))];
  const coverage = await inspectFonts(texts.join("\n"), fonts);
  abort4(signal);
  function validatePageSize(page2) {
    if (!Number.isFinite(page2.width) || !Number.isFinite(page2.height) || page2.width <= 0 || page2.height <= 0) fail("Invalid page size");
  }
  const page = document.pages[0];
  validatePageSize(page);
  let plan = null;
  if (runningFurniture === true && flow) {
    const build = furniturePlanner || (await Promise.resolve().then(() => (init_paper_furniture(), paper_furniture_exports))).buildFurniturePlan;
    plan = build({ document: { ...plannerDocument, assets: plannerDocument.assets || [] }, flow, editedBlockIds: edits.map((e) => e.blockId) });
    for (const id3 of plan.excludedBlockIds || []) projectedSpaces.get(id3)?.delete(0);
  }
  function collectSuppressedLabels() {
    return new Set((linkPlan?.targets || []).filter((t) => t.label && (t.blockId && plan?.excludedBlockIds?.includes(t.blockId) || t.assetItemId && plan?.excludedItemIds?.includes(t.assetItemId))).map((t) => t.label));
  }
  const suppressedLabels = collectSuppressedLabels();
  function reportLinkConflicts() {
    if (linkPlan) for (const label of suppressedLabels) linkPlan.diagnostics.push({ code: "target-furniture-unresolved", label });
    if (linkPlan) for (const id3 of new Set(linkPlan.sourceAssets.map((a) => a.assetItemId))) {
      const candidates = linkPlan.sourceAssets.filter((a) => a.assetItemId === id3);
      const destinations = new Set(candidates.map((a) => JSON.stringify([a.destinationLabel || null, a.destinationLabel ? null : a.uri, a.destinationStatus || null])));
      if (destinations.size > 1) linkPlan.diagnostics.push({ code: "source-asset-link-conflict", assetItemId: id3, linkIds: [...new Set(candidates.flatMap((a) => a.linkIds))] });
    }
  }
  reportLinkConflicts();
  const margins = plan?.margins || { top: 36, right: 36, bottom: 36, left: 36 };
  const sourceProfile = deriveLayoutProfile(document, flow);
  const layoutProfile = { coordinateSpace: "output", sourceProfile, headings: sourceProfile.headings };
  const policy = layoutPolicy ?? {};
  function validatePolicyObject() {
    if (!policy || typeof policy !== "object" || Array.isArray(policy)) fail("Invalid layout policy");
  }
  validatePolicyObject();
  const bounds = { lineHeightScale: [0.95, 1.05], paragraphSpacingEm: [0.25, 1], columnGutterEm: [0.8, 2] };
  function validatePolicy() {
    for (const [key, value] of Object.entries(policy)) {
      const limit = bounds[key];
      if (!limit || !Number.isFinite(value) || value < limit[0] || value > limit[1]) fail("Invalid layout policy: " + key);
      if (!sourceProfile.bodyFontSize || key === "lineHeightScale" && !sourceProfile.bodyLineHeight) fail("Layout policy requires source measurements: " + key);
    }
  }
  validatePolicy();
  function validateLayoutMode2() {
    if (layoutMode != null && layoutMode !== "measured-continuous") fail("Invalid layout mode");
    if (!["float", "page"].includes(figurePlacement)) fail("Invalid figure placement");
  }
  validateLayoutMode2();
  function chooseLayoutEngine() {
    const flowBlockText = new Map(document.blocks.map((b) => [b.id, b.text || ""]));
    const firstBodyIndex2 = flow?.items.findIndex((i) => i.columns === 2 && i.span !== "page" && i.kind === "paragraph" && (i.blockIds || []).reduce((n, id3) => n + (flowBlockText.get(id3)?.length || 0), 0) >= 150) ?? -1;
    const lastBodyIndex2 = flow?.items.findLastIndex((i) => i.columns === 2 && i.span !== "page" && i.kind === "paragraph" && (i.blockIds || []).reduce((n, id3) => n + (flowBlockText.get(id3)?.length || 0), 0) >= 150) ?? -1;
    const measuredContinuous2 = layoutMode === "measured-continuous" && firstBodyIndex2 >= 0;
    const enginePlan2 = { requested: layoutMode || "existing", actual: measuredContinuous2 ? "measured-continuous" : "existing", figurePlacement: measuredContinuous2 ? figurePlacement : null, reason: layoutMode && !measuredContinuous2 ? "no explicit two-column body" : null };
    const continuousColumns2 = measuredContinuous2 || !!flow?.items.length && flow.items.every((i) => i.columns === 2 && i.span !== "page" && i.kind !== "asset");
    return { firstBodyIndex: firstBodyIndex2, lastBodyIndex: lastBodyIndex2, measuredContinuous: measuredContinuous2, enginePlan: enginePlan2, continuousColumns: continuousColumns2 };
  }
  const { firstBodyIndex, lastBodyIndex, measuredContinuous, enginePlan, continuousColumns } = chooseLayoutEngine();
  function pageSettings() {
    return `#set page(width: ${page.width}pt, height: ${page.height}pt, margin: (top: ${margins.top}pt, right: ${margins.right}pt, bottom: ${margins.bottom}pt, left: ${margins.left}pt)${continuousColumns ? ", columns: 2" : ""})
`;
  }
  let source = pageSettings();
  function emitTextSettings() {
    const candidates = fonts.candidates?.filter((c) => c.getBytes?.()) || [];
    const families = [...new Set([fonts.selected?.family, ...candidates.map((c) => c.family)].filter(Boolean))];
    if (!families.length && fonts.family) families.push(String(fonts.family));
    const bodySize2 = sourceProfile.bodyFontSize;
    if (families.length || bodySize2) source += `#set text(${families.length ? `font: (${families.map(typstString).join(", ")},)` : ""}${families.length && bodySize2 ? ", " : ""}${bodySize2 ? `size: ${bodySize2}pt` : ""})
`;
    return bodySize2;
  }
  const bodySize = emitTextSettings();
  function emitParagraphSettings() {
    source += `#set par(justify: true${policy.paragraphSpacingEm !== void 0 ? `, spacing: ${policy.paragraphSpacingEm * bodySize}pt` : ""})
#set text(hyphenate: false)
`;
    if (policy.columnGutterEm !== void 0) source += `#set columns(gutter: ${policy.columnGutterEm * bodySize}pt)
`;
  }
  emitParagraphSettings();
  const files = {};
  function selectAssetList() {
    return Array.isArray(assets) ? assets : assets?.assets || document.assets || [];
  }
  const assetList = selectAssetList();
  function targetImageFormats(rep, bytes2) {
    const svg = rep.includes("svg") && bytes2 instanceof Uint8Array && /^\s*(?:<\?xml[^>]*>\s*)?<svg(?:\s|>)/i.test(new TextDecoder().decode(bytes2));
    const png = rep.includes("png") && bytes2 instanceof Uint8Array && bytes2.length >= 45 && [137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82].every((b, i) => bytes2[i] === b) && [73, 69, 78, 68, 174, 66, 96, 130].every((b, i) => bytes2[bytes2.length - 8 + i] === b);
    return { svg, png };
  }
  function targetProvenance(item, asset, id3) {
    const same2 = (a, b) => a.length === b.length && a.every((x) => b.includes(x));
    const captureValid = !item?.renderAssetId || asset && same2(asset.source?.assetIds || [], item.assetIds || []) && same2(asset.source?.blockIds || [], item.blockIds || []) && asset.source?.pageIndex === item.source?.pageIndex && JSON.stringify(asset.source?.bbox) === JSON.stringify(item.source?.bbox);
    const original = (document.assets || []).find((a) => a.id === id3), originalValid = !original?.source || asset?.source && asset.source.pageIndex === original.source.pageIndex && JSON.stringify(asset.source.bbox) === JSON.stringify(original.source.bbox);
    return { captureValid, originalValid };
  }
  function validateTarget(target) {
    const item = flow?.items.find((i) => i.id === target.assetItemId);
    const id3 = item?.renderAssetId || (item?.assetIds?.length === 1 ? item.assetIds[0] : null);
    const asset = assetList.find((a) => a.id === id3), content = asset?.content, bytes2 = content?.bytes, rep = String(content?.representation || "").toLowerCase();
    const { svg, png } = targetImageFormats(rep, bytes2);
    const { captureValid, originalValid } = targetProvenance(item, asset, id3);
    if (!id3 || !(svg || png) || content?.mask || asset?.mask || !captureValid || !originalValid) {
      suppressedLabels.add(target.label);
      linkPlan.diagnostics.push({ code: "target-asset-unavailable", label: target.label, assetItemId: target.assetItemId });
    }
  }
  function validateTargetAssets() {
    for (const target of linkPlan?.targets || []) if (target.label && target.assetItemId && !suppressedLabels.has(target.label)) validateTarget(target);
  }
  validateTargetAssets();
  const blockById = new Map(document.blocks.map((b) => [b.id, b]));
  const styleById = new Map((document.styles || []).map((s) => [s.id, s]));
  const textById = new Map(document.blocks.filter((b) => typeof b.text === "string" && b.text.length && !assetOwned.has(b.id)).map((b) => [b.id, logicalText(b, changes.get(b.id) || [], /* @__PURE__ */ new Set(), spacesFor(b))]));
  function collectParagraphSizes(blocks, sizes) {
    for (const block of blocks) {
      if (!block) continue;
      const chars = block.source?.characters || [];
      if (chars.length) for (const c of chars) {
        const size = styleById.get(c.styleId)?.size;
        if (Number.isFinite(size) && size > 0) for (let n = 0; n < Math.min(256, Math.max(1, (c.end || 0) - (c.start || 0))); n++) sizes.push(size);
      }
      else {
        const size = styleById.get(block.styleId)?.size;
        if (Number.isFinite(size) && size > 0) sizes.push(size);
      }
    }
  }
  function paragraphContext(blocks, kind, rendered) {
    if (!rendered) return "";
    const sizes = [];
    collectParagraphSizes(blocks, sizes);
    sizes.sort((a, b) => a - b);
    const size = sizes[Math.floor(sizes.length / 2)];
    const heading = kind === "heading";
    const settings = [size ? `#set text(size: ${size}pt)` : "", heading ? "#set par(justify: false)\n#set text(hyphenate: false)" : "", kind === "paragraph" && policy.lineHeightScale !== void 0 ? `#set par(leading: ${0.65 * policy.lineHeightScale}em)` : ""].filter(Boolean).join("\n");
    return settings ? `#block[${settings}
${rendered}]` : rendered;
  }
  const furniture = { enabled: runningFurniture === true, templates: [], retained: [] };
  const furnitureIds = /* @__PURE__ */ new Set();
  furniture.plan = plan;
  const placedAssets = /* @__PURE__ */ new Set(), assetFindings = [];
  function validateAssetOwnership() {
    if (assets?.sourceSha256 && assets.sourceSha256 !== document.sourceSha256) fail("Asset source hash mismatch");
    const suppliedIds = /* @__PURE__ */ new Set();
    for (const a of assetList) {
      if (!a?.id || suppliedIds.has(a.id)) fail("Unknown or duplicate asset occurrence ID");
      suppliedIds.add(a.id);
    }
    const ownedIds = /* @__PURE__ */ new Set();
    for (const item of flow?.items || []) for (const id3 of item.assetIds || []) {
      if (ownedIds.has(id3)) fail("Duplicate flow asset ownership");
      ownedIds.add(id3);
    }
    for (const a of document.assets || []) if (flow && !ownedIds.has(a.id)) assetFindings.push({ code: "asset-unowned", assetId: a.id });
  }
  validateAssetOwnership();
  function spanMarker(id3, sourcePage, edge) {
    return `#context [#let p = here().position();#metadata((id: ${typstString(id3)}, page: p.page, x: p.x / 1pt, y: p.y / 1pt, sourcePage: ${Number.isInteger(sourcePage) ? sourcePage : "none"}, edge: ${typstString(edge)}))#label(${typstString(`paper-${edge === "start" ? "block" : "block-end"}`)})]`;
  }
  function renderBlock(block, mark = true) {
    const text = textById.get(block.id);
    if (!text) return "";
    const marker = mark ? spanMarker(block.id, block.source?.pageIndex, "start") : "";
    const endMarker = mark ? spanMarker(block.id, block.source?.pageIndex, "end") : "";
    const chars = block.source?.characters || [];
    function canRenderPlainBlock() {
      return !linkPlan && (!chars.length || !styleById.size) && !fonts.fallback?.length && !(glyphsByBlock.get(block.id) || []).length && !text.includes("	") && !(changes.get(block.id) || []).some((e) => e.after.includes("\n"));
    }
    if (canRenderPlainBlock()) return marker + `#text(${typstString(text)})` + endMarker;
    const raw = block.text, spaces = spacesFor(block), wrapOffsets = wrapOffsetsFor(block);
    let logical = "", styles = [], glyphMap = [], destinations = [], offsets = [], before = [], after = [];
    const destinationAt = (offset) => {
      const active = (linkPlan?.sourceRuns || []).filter((r2) => r2.blockId === block.id && r2.start <= offset && offset < r2.end);
      const keys = new Map(active.map((r2) => [JSON.stringify([r2.destinationLabel || null, r2.destinationLabel ? null : r2.uri, r2.destinationStatus || null]), r2]));
      const r = keys.size === 1 ? [...keys.values()][0] : null;
      return r && !r.destinationStatus && !suppressedLabels.has(r.destinationLabel) ? r : null;
    };
    const sourceGlyphs = new Map((glyphsByBlock.get(block.id) || []).map((g) => [g.start - block.source.range.start, g]));
    const styleAt = (i) => chars.find((c) => c.start <= i + block.source.range.start && c.end > i + block.source.range.start)?.styleId || block.styleId;
    function mapSourceCharacters() {
      for (let i = 0; i <= raw.length; i++) {
        before[i] = logical.length;
        if (spaces.has(i)) {
          logical += " ";
          styles.push(styleAt(Math.max(0, i - 1)));
          glyphMap.push(null);
          destinations.push(null);
          offsets.push(null);
        }
        after[i] = logical.length;
        if (i < raw.length && !wrapOffsets.has(i)) {
          logical += raw[i];
          styles.push(styleAt(i));
          glyphMap.push(sourceGlyphs.get(i) || null);
          destinations.push(destinationAt(block.source.range.start + i));
          offsets.push(block.source.range.start + i);
        }
      }
    }
    mapSourceCharacters();
    let result = "", mapped = [], mappedGlyphs = [], mappedDest = [], mappedOffsets = [], cursor = 0;
    function applyBlockEdits() {
      for (const edit of [...changes.get(block.id) || []].sort((a, b) => a.start - b.start)) {
        const a = after[edit.start], b = before[edit.end];
        result += logical.slice(cursor, a) + edit.after;
        for (let i = cursor; i < a; i++) {
          mapped.push(styles[i]);
          mappedGlyphs.push(glyphMap[i]);
          mappedDest.push(destinations[i]);
          mappedOffsets.push(offsets[i]);
        }
        const editStyle = styleAt(edit.start);
        for (let i = 0; i < edit.after.length; i++) {
          mapped.push(editStyle);
          mappedGlyphs.push(null);
          mappedDest.push(suppressedLabels.has(edit.inherit?.destinationLabel) ? null : edit.inherit);
          mappedOffsets.push(null);
        }
        cursor = b;
      }
      result += logical.slice(cursor);
      for (let i = cursor; i < styles.length; i++) {
        mapped.push(styles[i]);
        mappedGlyphs.push(glyphMap[i]);
        mappedDest.push(destinations[i]);
        mappedOffsets.push(offsets[i]);
      }
    }
    applyBlockEdits();
    const familyAt = (i) => fonts.fallback?.find((entry) => entry.codepoint === result.codePointAt(i) && entry.kind === "glyph")?.family || null;
    const labels = /* @__PURE__ */ new Map();
    if (mark) {
      for (const target of linkPlan?.targets || []) if (target.label && !suppressedLabels.has(target.label) && target.blockId === block.id) {
        const at = mappedOffsets.indexOf(target.start);
        if (at >= 0) {
          const list = labels.get(at) || [];
          list.push(target.label);
          labels.set(at, list);
        }
      }
    }
    const key = (d) => d?.destinationLabel ? `label:${d.destinationLabel}` : d?.uri ? `uri:${d.uri}` : "";
    const wrap = (content, d) => d?.destinationLabel ? `#link(label(${typstString(d.destinationLabel)}))[${content}]` : d?.uri ? `#link(${typstString(d.uri)})[${content}]` : content;
    const emitLabels = (i) => (labels.get(i) || []).map((l) => `#box[]#label(${typstString(l)})`).join("");
    function renderRunContent(i, j, glyph, family, editLineBreak, tab) {
      let content;
      if (glyph) {
        const path = `source-glyphs/${glyph.pageIndex}-${glyph.start}.svg`;
        files[path] = new Uint8Array(glyph.bytes);
        content = `#box(width: ${glyph.advance}pt, height: ${glyph.height}pt, baseline: ${glyph.baselineShift}pt)[#move(dx: ${glyph.offsetX}pt)[#image(${typstString(path)}, width: ${glyph.width}pt)]]`;
      } else {
        const style = styleById.get(mapped[i]), size = style?.size;
        let opts = Number.isFinite(size) && size > 0 ? `size: ${size}pt, ` : "";
        if (family) opts += `font: ${typstString(family)}, `;
        const name = style?.fontName || "";
        if (/bold/i.test(name)) opts += 'weight: "bold", ';
        if (/italic|oblique/i.test(name)) opts += 'style: "italic", ';
        content = editLineBreak ? `#text(${opts}${typstString(" ")})#linebreak()` : `#text(${opts}${typstString(tab ? " " : result.slice(i, j))})`;
      }
      return content;
    }
    function emitBlockRuns() {
      for (let i = 0; i < result.length; ) {
        let canExtendRun = function() {
          return !glyph && !editLineBreak && !tab && j < result.length && result[j] !== "	" && !(result[j] === "\n" && mappedOffsets[j] === null) && !labels.has(j) && !mappedGlyphs[j] && mapped[j] === mapped[i] && familyAt(j) === family && key(mappedDest[j]) === key(mappedDest[i]);
        };
        let j = i + (result.codePointAt(i) > 65535 ? 2 : 1);
        const family = familyAt(i), glyph = mappedGlyphs[i];
        const editLineBreak = result[i] === "\n" && mappedOffsets[i] === null, tab = result[i] === "	";
        while (canExtendRun()) j += result.codePointAt(j) > 65535 ? 2 : 1;
        const content = renderRunContent(i, j, glyph, family, editLineBreak, tab);
        runs.push(emitLabels(i) + wrap(content, mappedDest[i]));
        i = j;
      }
    }
    const runs = [];
    emitBlockRuns();
    return marker + runs.join("") + endMarker;
  }
  function validateAssetContent(asset, id3) {
    const content = asset?.content;
    const bytes2 = content?.bytes;
    const rep = String(content?.representation || "").toLowerCase();
    const ext = rep.includes("svg") ? "svg" : rep.includes("png") ? "png" : null;
    const validPng = ext === "png" && bytes2 instanceof Uint8Array && bytes2.length >= 45 && [137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82].every((b, i) => bytes2[i] === b) && [73, 69, 78, 68, 174, 66, 96, 130].every((b, i) => bytes2[bytes2.length - 8 + i] === b);
    const validSvg = ext === "svg" && bytes2 instanceof Uint8Array && /^\s*(?:<\?xml[^>]*>\s*)?<svg(?:\s|>)/i.test(new TextDecoder().decode(bytes2));
    if (!validPng && !validSvg) {
      assetFindings.push({ code: asset ? "asset-invalid-format" : "asset-missing", assetId: id3 });
      return null;
    }
    if (content?.mask || asset?.mask) {
      assetFindings.push({ code: "asset-mask-unsupported", assetId: id3 });
      return null;
    }
    return { bytes: bytes2, ext };
  }
  function fitAssetDimensions(sourceWidth, sourceHeight, maxHeight, available, fit) {
    const heightLimited = Number.isFinite(sourceHeight) && sourceHeight > 0 && Number.isFinite(sourceWidth) && sourceWidth > 0 ? maxHeight * sourceWidth / sourceHeight : Infinity;
    const width = Number.isFinite(sourceWidth) && sourceWidth > 0 ? fit && Number.isFinite(sourceHeight) && sourceHeight > 0 ? "paper-fit-width" : `${Math.min(sourceWidth, available, heightLimited)}pt` : "100%";
    return { heightLimited, width };
  }
  function assetDimensions(asset, item, fit) {
    const bbox = asset.source?.bbox || item?.source?.bbox;
    const sourceWidth = Array.isArray(bbox) ? bbox[2] - bbox[0] : null;
    const sourceHeight = Array.isArray(bbox) ? bbox[3] - bbox[1] : null;
    const available = (page.width - margins.left - margins.right) / (item?.span === "page" || item?.columns !== 2 ? 1 : 2);
    const maxHeight = Math.max(1, page.height - margins.top - margins.bottom - ((item?.captionIds || []).length ? 20 : 0));
    const { heightLimited, width } = fitAssetDimensions(sourceWidth, sourceHeight, maxHeight, available, fit);
    return { sourceWidth, sourceHeight, available, heightLimited, width };
  }
  function assetDestination(item) {
    const candidates = (linkPlan?.sourceAssets || []).filter((a) => a.assetItemId === item?.id);
    const unique = new Map(candidates.map((a) => [JSON.stringify([a.destinationLabel || null, a.destinationLabel ? null : a.uri, a.destinationStatus || null]), a]));
    const only = unique.size === 1 ? [...unique.values()][0] : null;
    const dest = only && !only.destinationStatus && !suppressedLabels.has(only.destinationLabel) ? only : null;
    return dest;
  }
  function renderAsset(id3, item, mark = true, fit = null) {
    const asset = assetList.find((a) => a.id === id3);
    const original = (document.assets || []).find((a) => a.id === id3);
    if (original?.source && (!asset?.source || asset.source.pageIndex !== original.source.pageIndex || JSON.stringify(asset.source.bbox) !== JSON.stringify(original.source.bbox))) {
      assetFindings.push({ code: "asset-source-mismatch", assetId: id3 });
      return "";
    }
    const checked = validateAssetContent(asset, id3);
    if (!checked) return "";
    const { bytes: bytes2, ext } = checked;
    const path = `assets/${placedAssets.size}.${ext}`;
    files[path] = new Uint8Array(bytes2);
    placedAssets.add(id3);
    const { sourceWidth, sourceHeight, available, heightLimited, width } = assetDimensions(asset, item, fit);
    const sourcePage = asset.source?.pageIndex ?? item?.source?.pageIndex;
    const marker = mark ? spanMarker(id3, sourcePage, "start") : "", endMarker = mark ? spanMarker(id3, sourcePage, "end") : "";
    const labels = mark ? (linkPlan?.targets || []).filter((t) => t.label && !suppressedLabels.has(t.label) && t.assetItemId === item?.id).map((t) => `#box[]#label(${typstString(t.label)})`).join("") : "";
    const dest = assetDestination(item);
    const image = `#image(${typstString(path)}, width: ${width})`;
    const linked = dest?.destinationLabel ? `#link(label(${typstString(dest.destinationLabel)}))[${image}]` : dest?.uri ? `#link(${typstString(dest.uri)})[${image}]` : image;
    function renderSizedAsset() {
      if (Number.isFinite(sourceWidth) && sourceWidth > 0 && Number.isFinite(sourceHeight) && sourceHeight > 0) {
        const w = Math.min(sourceWidth, available, heightLimited), h = w * sourceHeight / sourceWidth;
        if (fit) Object.assign(fit, { width: w, height: h, ratio: sourceWidth / sourceHeight });
        const frameWidth = fit ? width : `${w}pt`, frameHeight = fit ? `(${width} * ${sourceHeight / sourceWidth})` : `${h}pt`;
        return `#box(width: ${frameWidth}, height: ${frameHeight}, baseline: ${frameHeight})[#place(top + left)[${linked}]#place(top + left)[#box(width: 0pt, height: 0pt)[${marker}${labels}]]#place(bottom + left)[#box(width: 0pt, height: 0pt)[${endMarker}]]]`;
      }
      return null;
    }
    const framed = renderSizedAsset();
    if (framed !== null) return framed;
    return `#box[${marker}${labels}${linked}${endMarker}]`;
  }
  function renderFurniture() {
    if (plan) {
      let validFurnitureCapture = function(capture, item) {
        const same2 = (a, b) => a.length === b.length && a.every((x) => b.includes(x));
        return !item.renderAssetId || capture && same2(capture.source?.assetIds || [], item.assetIds || []) && same2(capture.source?.blockIds || [], item.blockIds || []) && capture.source?.pageIndex === item.source?.pageIndex && JSON.stringify(capture.source?.bbox) === JSON.stringify(item.source?.bbox);
      }, renderFurnitureCounter = function(block) {
        const style = styleById.get(block.source?.characters?.[0]?.styleId || block.styleId), size = style?.size, name = style?.fontName || "";
        let opts = Number.isFinite(size) && size > 0 ? `size: ${size}pt, ` : "";
        if (/bold/i.test(name)) opts += 'weight: "bold", ';
        if (/italic|oblique/i.test(name)) opts += 'style: "italic", ';
        return `#text(${opts}counter(page).display("1 / 1", both: true))`;
      }, renderFurnitureEntry = function(pg, kind, entry) {
        let content = "";
        if (entry.kind === "asset") {
          const item = flow.items.find((i) => i.id === entry.itemId);
          const id3 = entry.renderAssetId || (entry.assetIds?.length === 1 ? entry.assetIds[0] : null);
          if (id3 && item) {
            const capture = assetList.find((a) => a.id === id3);
            const validCapture = validFurnitureCapture(capture, item);
            if (validCapture) content = renderAsset(id3, { ...item, span: "page", columns: 1 }, false);
            else assetFindings.push({ code: "asset-capture-mismatch", assetId: id3 });
          }
          if (!content) {
            excludedItems.delete(entry.itemId);
            for (const id4 of entry.blockIds || []) excludedBlocks.delete(id4);
            return;
          }
          for (const id4 of entry.assetIds || []) placedAssets.add(id4);
        } else {
          const block = blockById.get(entry.blockId);
          if (!block) {
            excludedItems.delete(entry.itemId);
            excludedBlocks.delete(entry.blockId);
            return;
          }
          if (entry.kind === "counter") {
            content = renderFurnitureCounter(block);
          } else content = renderBlock(block, false);
        }
        rendered.set(entry, content);
        furniture.templates.push({ kind, sourcePage: pg.sourcePage, text: entry.kind === "text" ? textById.get(entry.blockId) : entry.text, originalText: entry.text, bbox: entry.bbox, occurrences: [{ itemId: entry.itemId, blockId: entry.blockId, source: entry.source }], entryKind: entry.kind });
      };
      const excludedItems = new Set(plan.excludedItemIds), excludedBlocks = new Set(plan.excludedBlockIds);
      const rendered = /* @__PURE__ */ new Map();
      for (const pg of plan.pages) for (const kind of ["header", "footer"]) for (const entry of pg[kind]) renderFurnitureEntry(pg, kind, entry);
      for (const id3 of excludedBlocks) furnitureIds.add(id3);
      expectedBlocks = expectedBlocks.filter((b) => !furnitureIds.has(b.id));
      source += `#let paper-source-page() = { let p = here().page(); let starts = query(<paper-block>).filter(m => m.value.sourcePage != none); let ends = query(<paper-block-end>); let covering = starts.filter(s => { let e = ends.find(x => x.value.id == s.value.id); e != none and s.value.page <= p and e.value.page >= p }); if covering.len() > 0 { covering.first().value.sourcePage } else { none } }
`;
      for (const kind of ["header", "footer"]) {
        const cases = plan.pages.filter((pg) => pg[kind].some((e) => rendered.has(e))).map((pg) => {
          const rows = [];
          for (const entry of pg[kind].filter((e) => rendered.has(e)).sort((a, b) => a.bbox[1] - b.bbox[1] || a.bbox[0] - b.bbox[0])) {
            const row = rows.find((r) => Math.min(r.bottom, entry.bbox[3]) - Math.max(r.top, entry.bbox[1]) > 0);
            if (row) {
              row.entries.push(entry);
              row.top = Math.min(row.top, entry.bbox[1]);
              row.bottom = Math.max(row.bottom, entry.bbox[3]);
            } else rows.push({ top: entry.bbox[1], bottom: entry.bbox[3], entries: [entry] });
          }
          const parts = rows.map((row, ri) => {
            const entries = row.entries.sort((a, b) => a.bbox[0] - b.bbox[0]);
            const defs = entries.map((entry, i) => {
              const content = rendered.get(entry), x = entry.bbox[0];
              const bandTop = kind === "header" ? 0 : page.height - margins.bottom;
              const bandBottom = kind === "header" ? margins.top : page.height;
              const limit = Math.min(bandBottom, rows[ri + 1]?.top ?? bandBottom);
              return `let c${i} = box[${content}]; let size${i} = measure(c${i}); let w${i} = size${i}.width; let fits${i} = ${entry.bbox[1]}pt >= ${bandTop}pt and ${entry.bbox[1]}pt + size${i}.height <= ${limit}pt; let x${i} = ${i ? `calc.max(${x}pt, x${i - 1} + w${i - 1} + 3pt)` : `calc.max(0pt, ${x}pt)`};`;
            }).join(" ");
            const last = entries.length - 1;
            const placements = entries.map((entry, i) => {
              const y = entry.bbox[1], dy = kind === "header" ? y : y - (page.height - margins.bottom);
              const id3 = entry.blockId || entry.itemId;
              return `place(top + left, dx: (if fits { x${i} - shift } else { ${entry.bbox[0]}pt }) - ${margins.left}pt, dy: ${dy}pt)[#context [#let p = here().position();#box(width: 0pt, height: 0pt)[#metadata((id: ${typstString(id3)}, sourcePage: ${pg.sourcePage}, page: p.page, x: p.x / 1pt, y: p.y / 1pt, kind: ${typstString(kind)}))#label("paper-furniture")]]#c${i}];`;
            }).join(" ");
            return `#context { ${defs} let shift = calc.max(0pt, x${last} + w${last} - ${page.width}pt); let fits = x0 - shift >= 0pt and ${entries.map((_, i) => `fits${i}`).join(" and ")}; box(width: 0pt, height: 0pt)[#metadata((sourcePage: ${pg.sourcePage}, kind: ${typstString(kind)}, row: ${ri}, status: if fits { "measured" } else { "source-position-fallback" }))#label("paper-furniture-layout")]; ${placements} }`;
          });
          return `if sp == ${pg.sourcePage} [${parts.join("")}]`;
        });
        if (cases.length) source += `#set page(${kind}-ascent: 0pt, ${kind}: context { let sp = paper-source-page(); box(height: ${kind === "header" ? margins.top : margins.bottom}pt)[#${cases.join(" else ")}] })
`.replace("footer-ascent", "footer-descent");
      }
      plan.excludedItemIds = [...excludedItems];
    }
  }
  renderFurniture();
  function renderDocumentFlow() {
    if (flow) {
      let predecessorGeometry = function(sourcePage, src, cs, as, box5, cb) {
        return !(!sourcePage || src.pageIndex !== cs?.pageIndex || as?.pageIndex !== src.pageIndex + 1 || !Array.isArray(box5) || !Array.isArray(cb) || box5.length !== 4 || cb.length !== 4 || !box5.every(Number.isFinite) || !cb.every(Number.isFinite) || box5[1] < sourcePage.height * 0.5 || box5[3] > cb[1] || cb[1] - box5[3] > sourcePage.height * 0.08);
      }, eligiblePredecessor = function(item, src) {
        const blocks = (item.blockIds || []).map((id3) => blockById.get(id3));
        if (!blocks.length || blocks.some((b) => !b || b.source?.pageIndex !== src.pageIndex || !b.source?.range || b.source.range.end - b.source.range.start !== b.text?.length || !b.source.lines?.length)) return false;
        const lines = blocks.reduce((n, b) => n + b.source.lines.length, 0);
        const current = blocks.reduce((n, b) => n + logicalText(b, changes.get(b.id) || [], omittedFor(b), spacesFor(b)).length, 0) + (item.joiners || []).reduce((n, j) => n + j.length, 0);
        if (lines > 3 || current > 240) return false;
        return true;
      }, completeAboveCaption = function(caption, asset) {
        const ids2 = caption.blockIds || [];
        if (!ids2.length || ids2.some((id3) => !asset.captionIds.includes(id3) || asset.captionPositions?.[id3] !== "above") || asset.captionIds.length !== ids2.length) return false;
        return true;
      }, planPredecessor = function(assetIndex, asset) {
        if (assetIndex < firstBodyIndex || asset.kind !== "asset" || asset.span !== "page" || !asset.captionIds?.length) return;
        const significant = flow.items.slice(0, assetIndex).filter((i) => !plan?.excludedItemIds.includes(i.id));
        const caption = significant.at(-1), item = significant.at(-2);
        if (!caption || caption.kind !== "caption" || !item || item.kind !== "paragraph" || item.span === "page" || item.columns !== 2) return;
        if (!completeAboveCaption(caption, asset)) return;
        const src = item.source, cs = caption.source, as = asset.source, box5 = src?.bbox, cb = cs?.bbox, sourcePage = document.pages[src?.pageIndex];
        if (!predecessorGeometry(sourcePage, src, cs, as, box5, cb)) return;
        if (!eligiblePredecessor(item, src)) return;
        keepBeforeAsset.set(asset, item);
        deferredItems.add(item);
      }, planCaptionPredecessors = function() {
        if (measuredContinuous && figurePlacement === "page") for (const [assetIndex, asset] of flow.items.entries()) planPredecessor(assetIndex, asset);
      }, isBottomNoteBox = function(box5) {
        return box5[1] >= page.height * 0.8 && box5[3] <= page.height && box5[3] > box5[1] && box5[3] - box5[1] <= page.height * 0.08;
      }, isTitlePageNote = function(item, itemIndex, box5, noteSizes) {
        return measuredContinuous && itemIndex >= firstBodyIndex && item.kind === "paragraph" && item.span === "page" && item.source?.pageIndex === 0 && Array.isArray(box5) && box5.length === 4 && box5.every(Number.isFinite) && box5[0] >= 0 && box5[2] <= page.width && box5[2] > box5[0] && isBottomNoteBox(box5) && noteSizes.length > 0 && Number.isFinite(bodySize) && noteSizes.every((size) => Number.isFinite(size) && size > 0 && size <= bodySize * 0.95);
      }, itemColumns = function(itemIndex, item, titlePageNote) {
        return measuredContinuous && itemIndex < firstBodyIndex ? 1 : titlePageNote || measuredContinuous && item.measuredColumns === 2 ? 2 : item.span === "page" ? 1 : item.columns === 2 ? 2 : 1;
      }, renderItem = function(itemIndex, item) {
        if (plan?.excludedItemIds.includes(item.id) || deferredItems.has(item)) return;
        if (item.kind === "caption" && (item.blockIds || []).every((id3) => linkedCaptions.has(id3))) return;
        const box5 = item.source?.bbox, noteBlocks = (item.blockIds || []).map((id3) => blockById.get(id3));
        const noteSizes = noteBlocks.flatMap((b) => (b?.source?.characters || []).map((c) => styleById.get(c.styleId)?.size));
        const titlePageNote = isTitlePageNote(item, itemIndex, box5, noteSizes);
        const count = itemColumns(itemIndex, item, titlePageNote);
        if (count !== columns) {
          flush();
          columns = count;
        }
        let parts = [], fit = null;
        function renderItemAsset() {
          if (measuredContinuous && itemIndex >= firstBodyIndex && item.span === "page" && item.captionIds?.length) fit = {};
          function validFlowCapture(item2) {
            const capture = assetList.find((a) => a.id === item2.renderAssetId), owned = capture?.source?.assetIds || [], blocks = capture?.source?.blockIds || [];
            const same2 = (a, b) => a.length === b.length && a.every((x) => b.includes(x));
            return !(!capture || !same2(owned, item2.assetIds || []) || !same2(blocks, item2.blockIds || []) || capture.source.pageIndex !== item2.source?.pageIndex || JSON.stringify(capture.source.bbox) !== JSON.stringify(item2.source?.bbox));
          }
          function renderSourceAsset() {
            if (item.renderAssetId) {
              if (!validFlowCapture(item)) assetFindings.push({ code: "asset-capture-mismatch", assetId: item.renderAssetId });
              else {
                parts = [renderAsset(item.renderAssetId, item, true, fit)].filter(Boolean);
                if (parts.length) for (const id3 of item.assetIds || []) placedAssets.add(id3);
              }
            } else if ((item.assetIds || []).length > 1) assetFindings.push({ code: "asset-union-required", assetIds: [...item.assetIds] });
            else parts = (item.assetIds || []).map((id3) => renderAsset(id3, item, true, fit)).filter(Boolean);
          }
          renderSourceAsset();
          const captionItems = [...new Set(captionOrder(item).map((id3) => captionById.get(id3)))];
          for (const caption of captionItems) {
            const ids2 = caption.blockIds || [], position = (id3) => item.captionPositions?.[id3] === "above" ? "above" : "below";
            if (ids2.some((id3) => !(item.captionIds || []).includes(id3) || position(id3) !== position(ids2[0]))) fail("Incomplete or inconsistent caption link");
          }
          const above = captionItems.filter((c) => item.captionPositions?.[c.blockIds[0]] === "above").map(renderCaption).filter(Boolean);
          const below = captionItems.filter((c) => item.captionPositions?.[c.blockIds[0]] !== "above").map(renderCaption).filter(Boolean);
          if (parts.length && below.length) parts = [`#block(sticky: true)[${parts.join("\n")}]`];
          const kept = keepBeforeAsset.get(item);
          const aboveParts = [...kept ? [renderFlowItem(kept)] : [], ...above.map((caption) => `#block(sticky: true)[${caption}]`)];
          if (fit?.width && parts.length === 1) {
            const emptyFrame = `#box(width: ${fit.width}pt, height: 0pt)[]`;
            const probe = [...aboveParts, below.length ? `#block(sticky: true)[${emptyFrame}]` : emptyFrame, ...below].join("\n\n");
            const content = [...aboveParts, ...parts, ...below].join("\n\n");
            const budget = Math.max(1, fullHeight - 20);
            parts = [`#context { let overhead = measure(block(width: ${fullWidth}pt, [${probe}])).height; let remaining = ${budget}pt - overhead; let paper-fit-width = if remaining >= ${fit.height / 2}pt { calc.min(${fit.width}pt, remaining * ${fit.ratio}) } else { ${fit.width}pt }; [${content}] }`];
          } else parts = [...aboveParts, ...parts, ...below];
        }
        function renderTable() {
          const table = item.table, cells = table?.cells;
          if (!Number.isSafeInteger(table?.rows) || !Number.isSafeInteger(table?.cols) || table.rows < 1 || table.cols < 1 || !Array.isArray(cells) || cells.length !== table.rows * table.cols || cells.some((c, i) => c.row !== Math.floor(i / table.cols) || c.col !== i % table.cols || !Array.isArray(c.blockIds) || c.blockIds.length !== 1 || c.blockIds[0] !== item.blockIds[i])) fail("Invalid structured table");
          parts = [`#table(columns: ${table.cols}, stroke: ${table.ruled ? "0.5pt" : "none"}, ${cells.map((c) => `[${renderBlock(blockById.get(c.blockIds[0]))}]`).join(", ")})`];
        }
        if (item.kind === "asset") renderItemAsset();
        else if (item.kind === "table") renderTable();
        else {
          parts = (item.blockIds || []).filter((id3) => !linkedCaptions.has(id3)).map((id3) => blockById.get(id3)).filter(Boolean).map((b) => renderBlock(b));
          if (!item.inline) parts = parts.filter(Boolean);
        }
        function appendFlowItem() {
          if (parts.length) {
            const rendered = item.inline ? parts.map((p, i) => p + (i < parts.length - 1 ? `#text(${typstString(item.joiners[i])})` : "")).join("") : parts.join(item.kind === "asset" ? "\n\n" : "\n");
            const scoped = item.kind === "asset" ? rendered : paragraphContext((item.blockIds || []).map((id3) => blockById.get(id3)), item.kind, rendered);
            const result = item.kind === "heading" ? `#block(sticky: true)[${scoped}]` : scoped;
            if (measuredContinuous && itemIndex >= firstBodyIndex && item.kind === "asset" && item.span === "page") {
              flush();
              source += (figurePlacement === "float" && item.captionIds?.length && itemIndex <= lastBodyIndex ? measured(result) : `#page(columns: 1)[${result}]`) + "\n";
            } else group.push(result);
          }
        }
        appendFlowItem();
      };
      if (flow.schema !== "falsify.paper-flow.v1" || flow.sourceSha256 !== document.sourceSha256 || !Array.isArray(flow.items)) fail("Invalid paper flow");
      let group = [], columns = 0, bodyStarted = false;
      const fullWidth = page.width - margins.left - margins.right, fullHeight = page.height - margins.top - margins.bottom;
      const measured = (content) => `#context { let group = [${content}]; if measure(block(width: ${fullWidth}pt, group)).height > ${Math.max(1, fullHeight - 20)}pt { page(columns: 1, group) } else { place(top, float: true, scope: "parent", block(width: 100%, group)) } }`;
      const flush = () => {
        if (!group.length) return;
        const content = group.join("\n\n");
        if (measuredContinuous && columns === 1) source += bodyStarted ? `#page(columns: 1)[${content}]
` : measured(content) + "\n";
        else source += columns === 2 && !continuousColumns ? `#columns(2)[
${content}
]
` : content + "\n";
        if (columns === 2) bodyStarted = true;
        group = [];
      };
      const captionById = new Map(flow.items.filter((i) => i.kind === "caption").flatMap((i) => (i.blockIds || []).map((id3) => [id3, i]))), linkedCaptions = /* @__PURE__ */ new Set();
      for (const item of flow.items) if (item.kind === "asset") for (const id3 of item.captionIds || []) {
        if (!captionById.has(id3) || linkedCaptions.has(id3)) fail("Unknown or duplicate caption link");
        linkedCaptions.add(id3);
      }
      const keepBeforeAsset = /* @__PURE__ */ new Map(), deferredItems = /* @__PURE__ */ new Set();
      planCaptionPredecessors();
      const renderFlowItem = (item) => {
        const blocks = (item.blockIds || []).map((id3) => blockById.get(id3));
        const parts = blocks.map((b) => renderBlock(b));
        const rendered = item.inline ? parts.map((p, i) => p + (i < parts.length - 1 ? `#text(${typstString(item.joiners[i])})` : "")).join("") : parts.filter(Boolean).join("\n");
        return paragraphContext(blocks, item.kind, rendered);
      };
      const renderCaption = renderFlowItem;
      for (const [itemIndex, item] of flow.items.entries()) renderItem(itemIndex, item);
      flush();
    } else {
      source += `#columns(2)[
${document.blocks.map((b) => paragraphContext([b], b.kind || "paragraph", renderBlock(b))).filter(Boolean).join("\n\n")}
]`;
    }
  }
  renderDocumentFlow();
  const compiled = await compile({ source, fonts, files, signal });
  abort4(signal);
  function validatedOutputBytes(compiled2) {
    const returnedBytes = compiled2 instanceof Uint8Array ? compiled2 : compiled2?.bytes;
    const bytes2 = returnedBytes instanceof Uint8Array ? new Uint8Array(returnedBytes) : returnedBytes;
    if (!(bytes2 instanceof Uint8Array) || new TextDecoder().decode(bytes2.subarray(0, 5)) !== "%PDF-") fail("Compiler did not return PDF bytes");
    return bytes2;
  }
  const bytes = validatedOutputBytes(compiled);
  const sha2562 = await hash(bytes);
  abort4(signal);
  const warnings = ["Content, layout and asset preservation have not been independently verified."];
  function collectWarnings() {
    if (sourceGlyphResult.glyphs.length) warnings.push("Source glyph artwork has unknown Unicode and is excluded from searchable-text expectations.");
    if (sourceGlyphResult.unavailable.length) warnings.push("Source glyph artwork unavailable for " + sourceGlyphResult.unavailable.length + " character(s).");
    if (compiled?.queryError) warnings.push(`Output location query failed: ${compiled.queryError}`);
    if (compiled?.furnitureLayout?.some((x) => x.status === "source-position-fallback")) warnings.push("\uC77C\uBD80 \uBA38\uB9AC\uB9D0\xB7\uAF2C\uB9AC\uB9D0\uC740 \uC5EC\uC720 \uACF5\uAC04\uC774 \uBD80\uC871\uD574 \uC6D0\uB798 \uC704\uCE58\uB97C \uC720\uC9C0\uD588\uC2B5\uB2C8\uB2E4.");
    if (document.assets?.some((a) => !placedAssets.has(a.id)) || document.blocks.some((b) => (b.assetIds?.length || b.kind === "figure" || b.kind === "table" || b.kind === "formula") && !(b.assetIds?.length && b.assetIds.every((id3) => placedAssets.has(id3))))) warnings.push("Source assets and non-text figure, table or formula content are not placed by this candidate, including image blocks without source ranges.");
    if (assetFindings.length) warnings.push("Source asset findings: " + assetFindings.map((f) => `${f.code} (${f.assetId || f.assetIds.join(", ")})`).join("; "));
    if (coverage.status !== "covered") warnings.push(`Font coverage ${coverage.status}; output may lose glyphs.`);
  }
  collectWarnings();
  function checkResultStatus(checkReport2) {
    return checkReport2?.findings?.some((f) => f.code === "content-mismatch") ? "finding" : checkReport2?.checks?.content?.status || "unavailable";
  }
  function buildCheckInput() {
    return { bytes: new Uint8Array(bytes), document: structuredClone(document), flow: structuredClone(flow), fontPlan: fonts, assetSpans: structuredClone(compiled?.blockSpans ?? null), expectedBlocks: expectedBlocks.map((b) => ({ ...b })), expectedFurniture: structuredClone(furniture.templates), outputFurniture: structuredClone(compiled?.furnitureMap ?? null), blockSpans: structuredClone(compiled?.blockSpans ?? null), bodyFrame: { left: margins.left, top: margins.top, right: page.width - margins.right, bottom: page.height - margins.bottom }, layoutProfile: structuredClone(layoutProfile) };
  }
  let outputTextCheck = "unavailable", checkReport = null;
  if (typeof outputCheck === "function") {
    try {
      checkReport = await outputCheck(buildCheckInput());
      abort4(signal);
      outputTextCheck = checkResultStatus(checkReport);
    } catch (error2) {
      abort4(signal);
      warnings.push(`Output text check unavailable: ${error2.message}`);
    }
  }
  function deriveFlowCheck() {
    return measuredContinuous ? checkReport?.checks?.flow?.status === "checked" ? structuredClone(checkReport.checks.flow) : ["pass", "normalized"].includes(outputTextCheck) ? { status: "checked", comparison: "Ordered content without caption relocation." } : checkReport?.checks?.flow?.status === "finding" ? structuredClone(checkReport.checks.flow) : { status: "unavailable", reason: "Output caption ownership or ordered content is unavailable." } : { status: "not-requested" };
  }
  function buildVerification() {
    const flowCheck = deriveFlowCheck();
    if (ambiguous.length) {
      warnings.push("Ambiguous source line boundaries use a spacing convention; content verification is unavailable.");
    }
    if (outputTextCheck === "finding") warnings.push("Output text check found content loss or mismatch.");
    const verification2 = { flowCheck, status: outputTextCheck === "finding" || assetFindings.length || flowCheck.status === "finding" ? "finding" : "warning", sourceSha256: document.sourceSha256, contentVerified: flowCheck.status !== "finding" && outputTextCheck === "pass" && !furniture.templates.length && !ambiguous.length && !assetOwned.size && !assetFindings.length && !sourceGlyphResult.glyphs.length && !sourceGlyphResult.unavailable.length, sourceGlyphs: sourceGlyphResult, layoutVerified: false, coverage, outputTextCheck, checkReport, artworkBlocks, assetFindings, ambiguousBoundaries: ambiguous, furniture: { ...furniture, margins: { ...margins }, output: compiled?.furnitureMap ?? null }, edits: edits.map((e) => ({ blockId: e.blockId, start: e.start, end: e.end, status: "bound" })) };
    verification2.sourceNormalization = { sourceSha256: sourceWrap.sourceSha256, lineWrapHyphens: wrapOmissions.map((o) => ({ pageIndex: o.pageIndex, start: o.start, end: o.end, corroboration: o.evidence.corroboration })) };
    verification2.furniture.spacing = Array.isArray(compiled?.furnitureLayout) ? compiled.furnitureLayout : null;
    return verification2;
  }
  const verification = buildVerification();
  function packageResult() {
    return { linkPlan, layoutProfile, enginePlan, layoutPolicy: { ...policy }, file: new File([bytes], "recomposed.pdf", { type: "application/pdf" }), sha256: sha2562, verification, pageMap: null, blockMap: compiled?.blockMap ?? null, blockSpans: compiled?.blockSpans ?? null, furnitureMap: compiled?.furnitureMap ?? null, warnings };
  }
  return packageResult();
}

// src/paper-layout-quality.mjs
var valid = (b) => Array.isArray(b) && b.length === 4 && b.every(Number.isFinite) && b[2] > b[0] && b[3] > b[1];
var area = (b) => Math.max(0, b[2] - b[0]) * Math.max(0, b[3] - b[1]);
var intersection = (a, b) => [Math.max(a[0], b[0]), Math.max(a[1], b[1]), Math.min(a[2], b[2]), Math.min(a[3], b[3])];
var contains2 = (a, b) => a[0] <= b[0] + 1 && a[1] <= b[1] + 1 && a[2] >= b[2] - 1 && a[3] >= b[3] - 1;
var union2 = (boxes) => [Math.min(...boxes.map((b) => b[0])), Math.min(...boxes.map((b) => b[1])), Math.max(...boxes.map((b) => b[2])), Math.max(...boxes.map((b) => b[3]))];
var norm = (s) => s.replace(/\s+/gu, " ").trim();
var fontIdentity = (name) => String(name).replace(/^[A-Z]{6}\+/u, "");
var lineSize = (l) => l.chars.length ? l.chars.reduce((s, c) => s + c.size, 0) / l.chars.length : 10;
var roundBox = (b) => b.map((x) => Math.round(x * 100) / 100);
function medianSize(pages) {
  const sizes = pages.flatMap((p) => p.lines.filter((l) => l.horizontal && l.chars.length).map(lineSize)).sort((a, b) => a - b);
  return sizes.length ? sizes[Math.floor(sizes.length / 2)] : 10;
}
function isTwoColumnPage(page, profile) {
  if (profile?.columnCount === 2) return true;
  if (profile?.columnCount === 1) return false;
  const mid = page.bounds[2] / 2;
  const left = page.lines.filter((l) => l.horizontal && l.bbox[2] <= mid + 6).length;
  const right = page.lines.filter((l) => l.horizontal && l.bbox[0] >= mid - 6).length;
  return left >= 2 && right >= 2;
}
function classifyColumn(b, mid, twoCol) {
  if (!twoCol) return "left";
  if (b[0] < mid - 12 && b[2] > mid + 12) return "full";
  return b[0] >= mid - 12 ? "right" : "left";
}
var colsOverlap = (a, b) => a === "full" || b === "full" || a === b;
function geometricFootersForPage(page, mid, twoCol, med) {
  const h = page.bounds[3], bands = [], seenCols = /* @__PURE__ */ new Set(), seenLines = /* @__PURE__ */ new Set();
  for (const rule of page.horizontalRules || []) {
    const col = classifyColumn(rule, mid, twoCol);
    const fl = page.lines.filter((l) => l.horizontal && colsOverlap(classifyColumn(l.bbox, mid, twoCol), col) && l.bbox[1] >= rule[1] - 2 && l.bbox[3] <= h - 10 && lineSize(l) <= med * 0.92 && !/^\d+$/.test(norm(l.text)));
    if (!fl.length) continue;
    seenCols.add(col);
    for (const l of fl) seenLines.add(l);
    bands.push({ bbox: union2([rule, ...fl.map((l) => l.bbox)]), column: col, lines: new Set(fl), ruleY: rule[1], source: "observed-footnote-rule-and-text" });
  }
  const smallBottom = page.lines.filter((l) => l.horizontal && !seenLines.has(l) && l.bbox[1] >= h * 0.78 && l.bbox[3] <= h - 10 && lineSize(l) <= med * 0.92 && !/^\d+$/.test(norm(l.text)));
  const byCol = /* @__PURE__ */ new Map();
  for (const l of smallBottom) {
    const col = classifyColumn(l.bbox, mid, twoCol);
    if (!seenCols.has(col) && !seenCols.has("full")) {
      if (!byCol.has(col)) byCol.set(col, []);
      byCol.get(col).push(l);
    }
  }
  for (const [col, fl] of byCol) bands.push({ bbox: union2(fl.map((l) => l.bbox)), column: col, lines: new Set(fl), ruleY: null, source: "observed-footnote-typography" });
  return bands;
}
function profileFootersForPage(page, profile, mid, twoCol) {
  const out = [];
  for (const f of [...profile?.footers || [], ...profile?.footnotes || []]) {
    if (f?.pageIndex !== page.pageIndex || !valid(f.bbox)) continue;
    const col = f.column || classifyColumn(f.bbox, mid, twoCol), fNorm = f.text ? norm(f.text) : "";
    const inside3 = new Set(page.lines.filter((l) => l.horizontal && contains2(f.bbox, l.bbox) && (!fNorm || norm(l.text) && fNorm.includes(norm(l.text)))));
    out.push({ bbox: f.bbox, column: col, lines: inside3, hasText: Boolean(fNorm), ruleY: null, source: f.source || "profile-footer-geometry" });
  }
  return out;
}
function inspectFootnotes(pages, profile, add) {
  const med = medianSize(pages);
  for (const page of pages) {
    const twoCol = isTwoColumnPage(page, profile), mid = page.bounds[2] / 2;
    const profBands = profileFootersForPage(page, profile, mid, twoCol);
    const geoBands = geometricFootersForPage(page, mid, twoCol, med).filter((g) => !profBands.some((p) => colsOverlap(p.column, g.column) && Math.abs(p.bbox[1] - g.bbox[1]) < 20));
    for (const fb of [...profBands, ...geoBands]) {
      const hits = page.lines.filter((l) => l.horizontal && !fb.lines.has(l) && (!contains2(fb.bbox, l.bbox) || fb.hasText || fb.ruleY !== null) && colsOverlap(classifyColumn(l.bbox, mid, twoCol), fb.column) && (lineSize(l) > med * 0.92 || fb.ruleY !== null && l.bbox[1] < fb.ruleY - 1) && l.bbox[3] > fb.bbox[1] + 1 && l.bbox[1] < fb.bbox[3] - 1);
      if (!hits.length) continue;
      const bodyBbox = union2(hits.map((h) => h.bbox)), deltaBp = Math.round((bodyBbox[3] - fb.bbox[1] + 6) * 100) / 100;
      add("footnote-body-overlap", page.pageIndex, union2([fb.bbox, bodyBbox]), 8, { column: fb.column, deltaBp, footnoteBbox: roundBox(fb.bbox), bodyBbox: roundBox(bodyBbox), source: fb.source });
    }
  }
}
function inspectLayoutQuality({ bytes, mupdf: mupdf7, profile = {}, sourceBytes, sourcePageIndexes } = {}) {
  const issues = [], pages = [], captionObservations = [], limitations = [
    "Text paint bounds are glyph ink extents; structured text character boxes are font metrics.",
    "Only axis-aligned rectangular clip paths are checked; arbitrary clips, transparency, occlusion, rotated text, vector figure ownership, and reading order remain unverified.",
    "Scores measure detected defects only; they are not proof of visual quality."
  ], profileCoverage = { coordinateSpace: profile.coordinateSpace || "unspecified", bodyLines: { checked: 0, skipped: 0 }, fontNames: { checked: 0, skipped: 0 }, captions: { checked: 0, skipped: 0 }, columns: { checked: 0, skipped: 0 }, headings: { checked: 0, skipped: 0 } };
  const add = (type, pageIndex, bbox, penalty, evidence) => issues.push({ type, pageIndex, bbox: bbox.map((x) => Math.round(x * 100) / 100), penalty, evidence });
  if (!mupdf7?.Document || !mupdf7?.Device) return { schema: "falsify.layout-quality.v1", status: "unavailable", score: null, penaltyTerms: {}, issues, limitations: [...limitations, "MuPDF unavailable."] };
  let doc;
  try {
    let inspectPage = function(p) {
      const page = doc.loadPage(p);
      let st, dev;
      try {
        let inspectPaintGeometry = function() {
          for (const b of runs) if (b[0] < -1 || b[1] < -1 || b[2] > bounds[2] + 1 || b[3] > bounds[3] + 1) add("ink-outside-page", p, b, 10, { pageBounds: bounds, source: "text-paint-ink" });
          function inspectTextOverlap() {
            for (let i = 0; i < runs.length; i++) for (let j = i + 1; j < runs.length; j++) {
              const a = runs[i], b = runs[j], over = intersection(a, b), n = area(over);
              if (n > 4 && over[2] - over[0] > 3 && over[3] - over[1] > 2 && n / Math.min(area(a), area(b)) > 0.12 && !contains2(a, b) && !contains2(b, a)) add("text-overlap", p, over, 8, { first: a, second: b, overlapArea: n, source: "text-paint-ink" });
            }
          }
          inspectTextOverlap();
          for (const line2 of lines) if (line2.horizontal) {
            for (const b of images) {
              const overlap3 = intersection(line2.bbox, b), n = area(overlap3);
              if (n > 4 && n / area(line2.bbox) > 0.2 && !contains2(b, line2.bbox)) add("text-image-overlap", p, overlap3, 8, { text: line2.text, image: b, overlapArea: n, source: "structured-text-and-image" });
            }
          }
        };
        const bounds = [...page.getBounds()], runs = [], images = [], lines = [], vectors = [], clips = [];
        let unsupportedClips = 0;
        if (!valid(bounds) || bounds[0] !== 0 || bounds[1] !== 0) throw Error("unsupported page bounds");
        st = page.toStructuredText("preserve-whitespace,preserve-images");
        let line = null;
        st.walk({
          beginLine(_box, wmode, direction) {
            line = { text: "", chars: [], horizontal: wmode === 0 && direction[0] > 0 && Math.abs(direction[1]) < 0.01 };
          },
          onChar(c, _origin, font, size, quad) {
            if (!line) return;
            const b = [Math.min(quad[0], quad[2], quad[4], quad[6]), Math.min(quad[1], quad[3], quad[5], quad[7]), Math.max(quad[0], quad[2], quad[4], quad[6]), Math.max(quad[1], quad[3], quad[5], quad[7])];
            line.text += c;
            if (valid(b) && c.trim()) line.chars.push({ bbox: b, size, font: font.getName() });
          },
          endLine() {
            if (line?.chars.length) lines.push({ ...line, bbox: union2(line.chars.map((c) => c.bbox)) });
            line = null;
          },
          onImageBlock(bbox, _transform, image) {
            try {
              if (valid(bbox)) images.push([...bbox]);
            } finally {
              image.destroy();
            }
          }
        });
        const collect = (text, ctm, resources, alpha) => {
          try {
            if (alpha > 0) {
              const b = [...text.getBounds(null, ctm)];
              if (valid(b)) {
                runs.push(b);
                const active = clips.filter(Boolean);
                if (active.length && !clips.includes(null)) {
                  const clip = active.reduce(intersection);
                  if (!contains2(clip, b) && area(intersection(clip, b)) < area(b) - 1) add("text-clipped", p, b, 10, { clipBounds: clip, source: "text-paint-and-rectangular-clip" });
                }
              }
            }
          } finally {
            text.destroy();
            resources.forEach((r) => r?.destroy());
          }
        };
        const path = (obj, stroke, ctm, cs, alpha) => {
          try {
            if (alpha > 0) {
              const b = [...obj.getBounds(stroke, ctm)];
              if (valid(b)) vectors.push(b);
            }
          } finally {
            obj.destroy();
            stroke?.destroy();
            cs?.destroy();
          }
        };
        dev = new mupdf7.Device({ clipPath(o, _eo, c) {
          try {
            const points = [];
            let closed = false, complex = false;
            o.walk({ moveTo(x, y) {
              points.push([x, y]);
            }, lineTo(x, y) {
              points.push([x, y]);
            }, curveTo() {
              complex = true;
            }, closePath() {
              closed = true;
            } });
            const axis = Math.abs(c[1]) < 1e-8 && Math.abs(c[2]) < 1e-8;
            const xs = [...new Set(points.map((q) => q[0]))], ys = [...new Set(points.map((q) => q[1]))];
            const rectangle = !complex && closed && points.length === 4 && xs.length === 2 && ys.length === 2 && points.every((q, i) => {
              const n = points[(i + 1) % 4];
              return q[0] === n[0] !== (q[1] === n[1]);
            });
            const b = [...o.getBounds(null, c)];
            if (axis && rectangle && valid(b)) clips.push(b);
            else {
              clips.push(null);
              unsupportedClips++;
            }
          } finally {
            o.destroy();
          }
        }, clipText(t) {
          t.destroy();
          clips.push(null);
          unsupportedClips++;
        }, clipStrokeText(t, stroke) {
          t.destroy();
          stroke.destroy();
          clips.push(null);
          unsupportedClips++;
        }, clipStrokePath(o, stroke) {
          o.destroy();
          stroke.destroy();
          clips.push(null);
          unsupportedClips++;
        }, clipImageMask(image) {
          image.destroy();
          clips.push(null);
          unsupportedClips++;
        }, popClip() {
          clips.pop();
        }, fillText(t, c, cs, _color, a) {
          collect(t, c, [cs], a);
        }, strokeText(t, s, c, cs, _color, a) {
          collect(t, c, [s, cs], a);
        }, fillPath(o, _eo, c, cs, _color, a) {
          path(o, null, c, cs, a);
        }, strokePath(o, s, c, cs, _color, a) {
          path(o, s, c, cs, a);
        } });
        page.run(dev, mupdf7.Matrix.identity);
        dev.close();
        if (runs.length > 2e3 || lines.length > 1e4 || images.length > 2e3 || vectors.length > 2e4) throw Error("geometry limit exceeded");
        inspectPaintGeometry();
        const horizontalRules = vectors.filter((b) => b[1] >= bounds[3] * 0.68 && b[3] - b[1] <= 3 && b[2] - b[0] >= 20 && b[2] - b[0] <= bounds[2] * 0.92);
        pages.push({ pageIndex: p, bounds, lines, images, horizontalRules, vectorCount: vectors.length, unsupportedClips });
      } finally {
        dev?.destroy();
        st?.destroy();
        page.destroy();
      }
    }, inspectBodyLines = function() {
      function inspectBody(body) {
        const target = norm(body?.text || "");
        const matches = target ? pages.flatMap((page2) => page2.lines.filter((line2) => line2.horizontal && norm(line2.text) === target).map((line2) => ({ page: page2, line: line2 }))) : [];
        if (matches.length !== 1) {
          profileCoverage.bodyLines.skipped++;
          return;
        }
        const { page, line } = matches[0];
        profileCoverage.bodyLines.checked++;
        const sizes = line.chars.map((c) => c.size).filter(Number.isFinite).sort((a, b) => a - b), size = sizes.length ? sizes[Math.floor(sizes.length / 2)] : null;
        const expectedSize = Number.isFinite(body.sourceFontSize) && body.sourceFontSize > 0 ? body.sourceFontSize : profile.bodyFontSize;
        if (Number.isFinite(expectedSize) && size && size < expectedSize * 0.8) add("small-body-text", page.pageIndex, line.bbox, 5, { text: line.text, size, expectedSize, source: "unique-output-body-line" });
        const aliases = profile.outputBodyFontNames;
        if (Array.isArray(aliases) && aliases.length) {
          profileCoverage.fontNames.checked++;
          const allowed = aliases.map(fontIdentity);
          if (!line.chars.some((c) => allowed.includes(fontIdentity(c.font)))) add("body-font-deviation", page.pageIndex, line.bbox, 3, { text: line.text, fonts: [...new Set(line.chars.map((c) => c.font))], expectedFonts: aliases, source: "unique-output-body-line" });
        } else if (profile.bodyFontNames?.length) profileCoverage.fontNames.skipped++;
      }
      for (const body of profile.bodyLines || []) inspectBody(body);
      if (!(profile.bodyLines || []).length && (profile.bodyFontSize || profile.bodyFontNames?.length || profile.outputBodyFontNames?.length)) {
        profileCoverage.bodyLines.skipped++;
        if (profile.bodyFontNames?.length || profile.outputBodyFontNames?.length) profileCoverage.fontNames.skipped++;
      }
    }, inspectCaptions = function() {
      function inspectCaption(caption) {
        if (profile.coordinateSpace !== "output") {
          profileCoverage.captions.skipped++;
          captionObservations.push({ id: caption.id, status: "unavailable" });
          return;
        }
        const target = norm(caption.text || "");
        const matches = [];
        function findCaptionText() {
          if (target) for (const page2 of pages) for (let i = 0; i < page2.lines.length; i++) {
            let text = "";
            const selected = [];
            for (let j = i; j < page2.lines.length && j < i + 20; j++) {
              const line2 = page2.lines[j], previous = selected.at(-1);
              if (previous && (line2.bbox[1] < previous.bbox[1] - 1 || line2.bbox[1] - previous.bbox[3] > Math.max(20, (previous.bbox[3] - previous.bbox[1]) * 1.5) || Math.abs(line2.bbox[0] - previous.bbox[0]) > 30)) break;
              selected.push(line2);
              text = norm(text + " " + line2.text);
              if (text === target) {
                matches.push({ page: page2, line: { text, bbox: union2(selected.map((l) => l.bbox)) } });
                break;
              }
              if (!target.startsWith(text) || text.length >= target.length) break;
            }
          }
        }
        findCaptionText();
        const owner = pages[caption.assetPageIndex], assets = owner?.images.filter((b) => valid(caption.assetBbox) && area(intersection(b, caption.assetBbox)) / area(b) > 0.9 && area(intersection(b, caption.assetBbox)) / area(caption.assetBbox) > 0.9);
        if (matches.length !== 1 || assets?.length !== 1) {
          profileCoverage.captions.skipped++;
          captionObservations.push({ id: caption.id, status: "unavailable" });
          limitations.push("Caption or associated image could not be uniquely observed: " + String(caption.text || "").slice(0, 80));
          return;
        }
        profileCoverage.captions.checked++;
        const { page, line } = matches[0], asset = assets[0];
        const gap = page.pageIndex === owner.pageIndex ? Math.max(0, line.bbox[1] - asset[3], asset[1] - line.bbox[3]) : Infinity;
        const horizontalOverlap = Math.min(line.bbox[2], asset[2]) - Math.max(line.bbox[0], asset[0]);
        const attached = page.pageIndex === owner.pageIndex && gap <= Math.max(36, (line.bbox[3] - line.bbox[1]) * 3) && horizontalOverlap > 0;
        captionObservations.push({ id: caption.id, status: attached ? "observed" : "separated", text: target, pageIndex: page.pageIndex, bbox: line.bbox, assetBbox: asset });
        if (!attached) add("caption-separated", page.pageIndex, line.bbox, 6, { assetPageIndex: owner.pageIndex, assetBbox: asset, gap: Number.isFinite(gap) ? gap : null, text: line.text });
      }
      for (const caption of profile.captions || []) inspectCaption(caption);
    }, inspectHeadings = function() {
      for (const heading of profile.headings || []) {
        const matches = pages.flatMap((p) => p.lines.filter((l) => norm(l.text) === norm(heading.text || "")).map((line2) => ({ page: p, line: line2 })));
        if (matches.length !== 1) {
          profileCoverage.headings.skipped++;
          limitations.push("Heading could not be uniquely observed: " + String(heading.text || "").slice(0, 80));
          continue;
        }
        profileCoverage.headings.checked++;
        const { page, line } = matches[0], next = page.lines.filter((l) => l !== line && l.bbox[1] >= line.bbox[3] - 1 && Math.min(l.bbox[2], line.bbox[2]) - Math.max(l.bbox[0], line.bbox[0]) > 0).sort((a, b) => a.bbox[1] - b.bbox[1])[0];
        if (!next || next.bbox[1] - line.bbox[3] > Math.max(36, (line.bbox[3] - line.bbox[1]) * 3)) add("heading-orphan", page.pageIndex, line.bbox, 4, { text: line.text, nextGap: next ? next.bbox[1] - line.bbox[3] : null });
      }
    }, inspectColumns = function() {
      for (const column of profile.columns || []) {
        if (profile.coordinateSpace !== "output") {
          profileCoverage.columns.skipped++;
          continue;
        }
        const page = pages[column.pageIndex], box5 = column.bbox;
        if (!page || !valid(box5) || !contains2(page.bounds, box5)) {
          profileCoverage.columns.skipped++;
          limitations.push("Column geometry is invalid or unavailable.");
          continue;
        }
        const anchor = norm(column.anchorText || ""), anchorMatches = anchor ? pages.flatMap((p) => p.lines.filter((l) => norm(l.text) === anchor).map((line) => ({ page: p, line }))) : [];
        if (anchorMatches.length !== 1 || anchorMatches[0].page.pageIndex !== page.pageIndex || area(intersection(anchorMatches[0].line.bbox, box5)) > 4) {
          profileCoverage.columns.skipped++;
          limitations.push("Column anchor is unavailable, ambiguous, on another page, or inside the candidate column.");
          continue;
        }
        profileCoverage.columns.checked++;
        const occupied = page.lines.some((l) => area(intersection(l.bbox, box5)) > 4) || page.images.some((b) => area(intersection(b, box5)) > 4);
        if (!occupied) add("blank-column", column.pageIndex, box5, 4, { source: "profile-column-with-no-observed-text-or-image", vectorInk: "unverified" });
      }
    };
    doc = mupdf7.Document.openDocument(bytes, "application/pdf");
    if (doc.countPages() > 500) throw Error("page limit exceeded");
    for (let p = 0; p < doc.countPages(); p++) inspectPage(p);
    inspectBodyLines();
    inspectCaptions();
    inspectHeadings();
    inspectColumns();
    inspectFootnotes(pages, profile, add);
    const measure = (page) => ({ pageIndex: page.pageIndex, textCharacters: page.lines.reduce((n, l) => n + l.chars.length, 0), textAreaRatio: Math.min(1, page.lines.reduce((n, l) => n + area(intersection(l.bbox, page.bounds)), 0) / area(page.bounds)), imageCount: page.images.length, vectorCount: page.vectorCount });
    const measurements = pages.map(measure);
    const source = sourceBytes && Array.isArray(sourcePageIndexes) ? inspectLayoutQuality({ bytes: sourceBytes, mupdf: mupdf7 }) : null;
    const sparsePages = measurements.map((m, i) => {
      const sparse = m.textAreaRatio < 0.08 && m.textCharacters < 1200;
      const sourceIndex = sourcePageIndexes?.[i], sm = Number.isInteger(sourceIndex) ? source?.sparsePageEvidence?.pages?.[sourceIndex] : null;
      let classification = "not-sparse";
      if (sparse) {
        if (m.textCharacters < 40 && (m.imageCount > 0 || m.vectorCount > 0)) classification = "artwork-only";
        else if (i === measurements.length - 1) classification = "document-final";
        else if (sm && sm.textAreaRatio < 0.08 && sm.textCharacters < 1200 && sm.textAreaRatio <= Math.max(m.textAreaRatio * 1.5, m.textAreaRatio + 0.01)) classification = "source-equally-sparse";
        else if (sm) classification = "candidate";
        else classification = "source-context-unavailable";
      }
      return { ...m, classification, sourcePageIndex: sm ? sourceIndex : null, sourceTextAreaRatio: sm?.textAreaRatio ?? null };
    });
    const sparsePageEvidence = { status: "partial", pages: sparsePages, threshold: { textAreaRatioBelow: 0.08, textCharactersBelow: 1200 }, limitation: "Text box area is an approximate occupancy indicator; includes furniture, omits vector/image occupancy and can overlap. Source comparison requires caller-provided page mapping; mappings are not verified ownership. Candidates need visual review." };
    const penaltyTerms = {};
    for (const issue of issues) penaltyTerms[issue.type] = (penaltyTerms[issue.type] || 0) + issue.penalty;
    return { schema: "falsify.layout-quality.v1", status: "partial", score: null, detectedIssuesScore: Math.max(0, 100 - Object.values(penaltyTerms).reduce((a, b) => a + b, 0)), penaltyTerms, issues, captionObservations, sparsePageEvidence, coverage: { profile: profileCoverage, pages: pages.length, textPaint: true, images: true, vectorPlacements: pages.reduce((n, p) => n + p.vectorCount, 0), captionOwnership: "only unique text and image matches", clipping: "partial: axis-aligned rectangular paths only", unsupportedClipOperations: pages.reduce((n, p) => n + p.unsupportedClips, 0) }, limitations };
  } catch (error2) {
    return { schema: "falsify.layout-quality.v1", status: "unavailable", score: null, penaltyTerms: {}, issues: [], limitations: [...limitations, String(error2?.message || error2)] };
  } finally {
    doc?.destroy();
  }
}

// src/paper-output-glyphs.mjs
function readOutputGlyphs({ bytes, mupdf: mupdf7 }) {
  const doc = mupdf7.Document.openDocument(bytes, "application/pdf");
  const pages = [];
  try {
    for (let pageIndex = 0; pageIndex < doc.countPages(); pageIndex++) {
      const page = doc.loadPage(pageIndex), glyphs = [];
      let failed = false;
      const collect = (text, ctm, resources) => {
        try {
          text.walk({ showGlyph(font, trm, gid, scalar) {
            try {
              const matrix = mupdf7.Matrix.concat(trm, ctm);
              if (!Number.isInteger(scalar) || scalar <= 0 || scalar === 65533 || scalar > 1114111 || scalar >= 55296 && scalar <= 57343 || !matrix.every(Number.isFinite)) failed = true;
              else glyphs.push({ scalar, origin: [matrix[4], matrix[5]], pageIndex });
            } catch {
              failed = true;
            } finally {
              font.destroy();
            }
          } });
        } catch {
          failed = true;
        } finally {
          text.destroy();
          for (const resource of resources) resource?.destroy();
        }
      };
      const dev = new mupdf7.Device({
        fillText(text, ctm, cs) {
          collect(text, ctm, [cs]);
        },
        strokeText(text, stroke, ctm, cs) {
          collect(text, ctm, [stroke, cs]);
        }
      });
      try {
        page.run(dev, mupdf7.Matrix.identity);
        dev.close();
      } catch {
        failed = true;
      } finally {
        dev.destroy();
        page.destroy();
      }
      pages.push(failed ? null : glyphs);
    }
  } finally {
    doc.destroy();
  }
  return pages;
}

// src/paper-compose-check.mjs
var normalize = (value) => value.replace(/\s+/gu, " ").trim();
function representationComparison(expected, observed, prefix = false) {
  let i = 0, j = 0;
  const differences = [];
  while (i < expected.length && j < observed.length) {
    const a = expected.codePointAt(i), b = observed.codePointAt(j);
    if (a === b) {
      i += a > 65535 ? 2 : 1;
      j += b > 65535 ? 2 : 1;
      continue;
    }
    if (a === 181 && b === 956) {
      differences.push({ kind: "micro-sign-to-greek-mu", sourceOffset: i, outputOffset: j, source: "U+00B5", output: "U+03BC" });
      i++;
      j++;
      continue;
    }
    if (a === 173 && expected.codePointAt(i + 1) === b) {
      differences.push({ kind: "discretionary-soft-hyphen-omitted", sourceOffset: i, outputOffset: j, source: "U+00AD", output: null });
      i++;
      continue;
    }
    return { matches: false, differences: [] };
  }
  return { matches: i === expected.length && (prefix || j === observed.length), differences, consumed: j };
}
function validCaptionDeclarations(ids, captions) {
  return Array.isArray(ids) && ids.length && new Set(ids).size === ids.length && Array.isArray(captions);
}
function validCaptionObservation(value, declarations, observations) {
  return !(!value || declarations.length !== 1 || normalize(declarations[0].text || "") !== value || observations?.length !== 1);
}
function compareFloatingCaptions({ flowExpectations, layoutProfile, layoutQuality, expected, observed, expectedBlocks, edits }) {
  let flow = { status: "not-requested" }, flowMatches = false, flowDifferences = [];
  if (flowExpectations !== void 0) {
    const ids = flowExpectations?.floatingCaptionBlockIds, captions = layoutProfile?.captions;
    const removeUnique = (stream, value, allowRepresentations = false) => {
      const matches = [];
      for (let at = 0; at < stream.length; at++) {
        if (at && stream[at - 1] !== " ") continue;
        const match2 = allowRepresentations ? representationComparison(value, stream.slice(at), true) : { matches: stream.startsWith(value, at), consumed: value.length, differences: [] };
        const end = at + match2.consumed;
        if (match2.matches && (end === stream.length || stream[end] === " ")) matches.push({ at, end, differences: match2.differences });
      }
      if (matches.length !== 1) return null;
      const match = matches[0];
      return { stream: normalize(stream.slice(0, match.at) + " " + stream.slice(match.end)), differences: match.differences };
    };
    if (validCaptionDeclarations(ids, captions)) {
      let left = expected, right = observed, reason = null;
      for (const id3 of ids) {
        const block = expectedBlocks.find((b) => b.id === id3), declarations = captions.filter((c) => c.id === id3), observations = layoutQuality.captionObservations?.filter((c) => c.id === id3 && c.status === "observed");
        const value = block && normalize(Object.hasOwn(edits, id3) ? edits[id3] : block.text);
        if (!validCaptionObservation(value, declarations, observations)) {
          reason = "Caption declaration or independent image association is ambiguous or unavailable.";
          break;
        }
        const sourceCaption = removeUnique(left, value), outputCaption = removeUnique(right, value, true);
        if (!sourceCaption || !outputCaption) {
          reason = "Caption occurrence is missing or ambiguous.";
          break;
        }
        left = sourceCaption.stream;
        right = outputCaption.stream;
        flowDifferences.push(...outputCaption.differences.map((d) => ({ ...d, scope: "caption", captionId: id3 })));
      }
      if (reason) flow = { status: "unavailable", reason };
      else {
        const body = representationComparison(left, right);
        flowMatches = body.matches;
        if (flowMatches) flowDifferences.push(...body.differences.map((d) => ({ ...d, scope: "body-after-caption-removal" })));
        flow = { status: flowMatches ? "checked" : "finding", comparison: "Ordered body after removing uniquely observed declared captions, allowing documented representation differences." };
      }
    } else flow = { status: "unavailable", reason: "Invalid floating caption declarations." };
  }
  return { flow, flowMatches, flowDifferences };
}
function runSpacing(previousRun, dy, h, gap) {
  if (previousRun.item.hasEOL || dy > h * 0.5 || gap >= h * 0.3) return "space";
  if (dy > h * 0.1 || gap < -h * 0.1 || gap > h * 0.1) return "break";
  return "adjacent";
}
function runWithinBand(marker, run, bodyFrame, viewport) {
  return !(marker.kind === "header" ? run.top < 0 || run.bottom > bodyFrame.top : run.top < bodyFrame.bottom || run.bottom > viewport.height);
}
function findFurnitureRuns({ records, content, marker, bodyFrame, viewport, target }) {
  const candidates = [];
  function scanRun(i) {
    const first = records[i];
    if (!first || Math.abs(first.x - marker.x) > 2 || Math.abs(first.top - marker.y) > Math.max(4, first.item.height)) return;
    let value = "", previousRun = null, indexes = [];
    for (let j = i; j < records.length; j++) {
      const run = records[j];
      if (!run) {
        if (content.items[j]?.str?.trim()) break;
        continue;
      }
      if (!runWithinBand(marker, run, bodyFrame, viewport)) break;
      if (previousRun && !/\s$/u.test(value) && !/^\s/u.test(run.item.str)) {
        const dy = Math.abs(run.y - previousRun.y), h = Math.max(run.item.height, previousRun.item.height), gap = run.x - (previousRun.x + previousRun.item.width);
        const relation = runSpacing(previousRun, dy, h, gap);
        if (relation === "space") value += " ";
        else if (relation === "break") break;
      }
      value += run.item.str;
      indexes.push(j);
      previousRun = run;
      if (normalize(value) === normalize(target)) {
        candidates.push(indexes.slice());
        break;
      }
      if (normalize(value).length > normalize(target).length) break;
    }
  }
  for (let i = 0; i < records.length; i++) scanRun(i);
  return candidates;
}
function claimMergedFurniture({ records, pageMarkers, expectedFurniture, n, numPages, bodyFrame, viewport, excluded, claimed, mergedMarkers }) {
  for (const run of records.filter(Boolean)) {
    const group = pageMarkers.filter((m) => m.kind && Math.abs(m.y - run.top) <= Math.max(4, run.item.height) && m.x >= run.x - 2 && m.x < run.x + run.item.width - 0.01).sort((a, b) => a.x - b.x);
    if (group.length < 2 || Math.abs(group[0].x - run.x) > 2 || group.some((m) => m.kind !== group[0].kind || m.sourcePage !== group[0].sourcePage)) continue;
    const templates = group.map((m) => expectedFurniture.filter((t) => t.sourcePage === m.sourcePage && t.kind === m.kind && t.occurrences?.some((o) => (o.blockId || o.itemId) === m.id)));
    if (templates.some((ts) => ts.length !== 1 || !["text", "counter"].includes(ts[0].entryKind))) continue;
    const expected = templates.map((ts) => ts[0].entryKind === "counter" ? `${n} / ${numPages}` : ts[0].text);
    if (expected.some((t) => typeof t !== "string") || ![expected.join(" "), expected.join("")].some((text) => normalize(text) === normalize(run.item.str))) continue;
    if (group[0].kind === "header" ? run.top < 0 || run.bottom > bodyFrame.top : run.top < bodyFrame.bottom || run.bottom > viewport.height) continue;
    excluded.add(run.index);
    claimed.add(run.index);
    group.forEach((m) => mergedMarkers.add(m));
  }
}
function validFurnitureStyle(style) {
  return !(!Number.isFinite(style?.ascent) || !Number.isFinite(style?.descent) || style.ascent < 0 || style.descent > 0);
}
function validFurnitureFrame(frameSupported, t) {
  return !(!frameSupported || !Array.isArray(t) || t.length !== 6 || !t.every(Number.isFinite));
}
function validFurnitureRecord(item, style, frameSupported, t) {
  return !(typeof item.str !== "string" || !item.str.trim() || !validFurnitureFrame(frameSupported, t) || !Number.isFinite(item.width) || item.width < 0 || !Number.isFinite(item.height) || item.height <= 0 || t[0] <= 0 || t[3] <= 0 || Math.abs(t[1]) > 1e-6 || Math.abs(t[2]) > 1e-6 || item.dir !== "ltr") && validFurnitureStyle(style);
}
function spanBoxFromRecords(records, indexes) {
  const rs = indexes.map((i) => records[i]).filter(Boolean);
  return [Math.min(...rs.map((r) => r.x)), Math.min(...rs.map((r) => r.top)), Math.max(...rs.map((r) => r.x + r.item.width)), Math.max(...rs.map((r) => r.bottom))];
}
function classifyFooterBandColumn(bbox, midpoint, twoColumn) {
  if (!twoColumn) return "left";
  if (bbox[0] < midpoint - 12 && bbox[2] > midpoint + 12) return "full";
  return bbox[0] >= midpoint - 12 ? "right" : "left";
}
function detectFooterBodyOverlap({ records, excluded, footerBoxes, bodyFrame, pageIndex, findings }) {
  if (!footerBoxes.length) return;
  const round2 = (x) => Math.round(x * 100) / 100;
  const mid = (bodyFrame.left + bodyFrame.right) / 2;
  const body = records.filter((r) => r && !excluded.has(r.index));
  const twoColumn = body.some((r) => r.x + r.item.width < mid - 6) && body.some((r) => r.x > mid + 6);
  const colsMatch = (a, b) => a === "full" || b === "full" || a === b;
  for (const fb of footerBoxes) {
    fb.column = classifyFooterBandColumn(fb.bbox, mid, twoColumn);
    const hits = body.filter((r) => r.bottom > fb.bbox[1] + 1 && r.top < fb.bbox[3] - 1 && colsMatch(classifyFooterBandColumn([r.x, r.top, r.x + r.item.width, r.bottom], mid, twoColumn), fb.column));
    if (!hits.length) continue;
    const bodyBbox = [Math.min(...hits.map((r) => r.x)), Math.min(...hits.map((r) => r.top)), Math.max(...hits.map((r) => r.x + r.item.width)), Math.max(...hits.map((r) => r.bottom))];
    const deltaBp = Math.round((bodyBbox[3] - fb.bbox[1] + 6) * 100) / 100;
    findings.push({ code: "footnote-body-overlap", pageIndex, column: fb.column, deltaBp, footnoteBbox: fb.bbox.map(round2), bodyBbox: bodyBbox.map(round2) });
  }
}
function inspectPageFurniture({ content, viewport, frameSupported, furnitureValid, expectedFurniture, outputFurniture, bodyFrame, selectedSources, n, numPages, findings }) {
  const excluded = /* @__PURE__ */ new Set(), footerBoxes = [];
  let furnitureAssets = false;
  if (furnitureValid) {
    let furnitureRecord = function(item, index) {
      const t = item.transform, style = content.styles?.[item.fontName];
      if (!validFurnitureRecord(item, style, frameSupported, t)) return null;
      const [x, y] = viewport.convertToViewportPoint(t[4], t[5]);
      return { index, item, x, y, top: y - style.ascent * item.height, bottom: y - style.descent * item.height };
    }, inspectMarker = function(marker) {
      if (mergedMarkers.has(marker)) return;
      const matches = expectedFurniture.filter((t) => t?.sourcePage === marker.sourcePage && t.kind === marker.kind && t.occurrences?.some((o) => (o.blockId || o.itemId) === marker.id));
      if (matches.length !== 1 || !["header", "footer"].includes(marker.kind) || !Number.isFinite(marker.x) || !Number.isFinite(marker.y)) {
        findings.push({ code: "furniture-unavailable", pageIndex: n - 1, reason: "Invalid or ambiguous furniture map entry." });
        return;
      }
      const template = matches[0];
      if (template.entryKind === "asset") {
        furnitureAssets = true;
        return;
      }
      const target = template.entryKind === "counter" ? `${n} / ${numPages}` : template.text;
      if (typeof target !== "string" || !normalize(target)) {
        findings.push({ code: "furniture-unavailable", pageIndex: n - 1, reason: "Furniture text unavailable." });
        return;
      }
      const candidates = findFurnitureRuns({ records, content, marker, bodyFrame, viewport, target });
      if (candidates.length !== 1 || candidates[0].some((i) => claimed.has(i))) {
        findings.push({ code: candidates.length ? "ambiguous-furniture" : "missing-furniture", pageIndex: n - 1, id: marker.id });
        return;
      }
      for (const i of candidates[0]) {
        excluded.add(i);
        claimed.add(i);
      }
      if (marker.kind === "footer") footerBoxes.push({ pageIndex: n - 1, bbox: spanBoxFromRecords(records, candidates[0]), text: target });
    }, inspectSelectedSources = function() {
      if (selectedSources) {
        const sourcePage = selectedSources[n - 1];
        for (const marker of pageMarkers) if (marker.sourcePage !== sourcePage)
          findings.push({ code: "wrong-furniture-source", pageIndex: n - 1, sourcePage: marker.sourcePage, expectedSourcePage: sourcePage });
        for (const t of expectedFurniture.filter((t2) => t2.sourcePage === sourcePage)) {
          for (const occurrence of t.occurrences || []) {
            const id3 = occurrence.blockId || occurrence.itemId;
            if (!pageMarkers.some((m) => m.sourcePage === sourcePage && m.kind === t.kind && m.id === id3))
              findings.push({ code: "missing-furniture", pageIndex: n - 1, id: id3, sourcePage, reason: "Template occurrence has no output map entry." });
          }
        }
      }
    };
    const records = content.items.map(furnitureRecord);
    const claimed = /* @__PURE__ */ new Set(), mergedMarkers = /* @__PURE__ */ new Set();
    const pageMarkers = outputFurniture.filter((m) => m?.page === n);
    claimMergedFurniture({ records, pageMarkers, expectedFurniture, n, numPages, bodyFrame, viewport, excluded, claimed, mergedMarkers });
    for (const run of records.filter(Boolean)) if (excluded.has(run.index) && pageMarkers.some((m) => mergedMarkers.has(m) && m.kind === "footer")) {
      footerBoxes.push({ pageIndex: n - 1, bbox: [run.x, run.top, run.x + run.item.width, run.bottom], text: run.item.str });
    }
    for (const marker of outputFurniture.filter((m) => m?.page === n)) inspectMarker(marker);
    inspectSelectedSources();
    for (const r of records) if (r && !excluded.has(r.index) && (r.bottom <= bodyFrame.top || r.top >= bodyFrame.bottom)) {
      findings.push({ code: "unexpected-margin-text", pageIndex: n - 1, text: r.item.str });
    }
    detectFooterBodyOverlap({ records, excluded, footerBoxes, bodyFrame, pageIndex: n - 1, findings });
  }
  return { excluded, furnitureAssets, footerBoxes };
}
function resolveGlyphBoundaries({ boundaries, glyphPages, n, itemScalars, parts, spacingEvidence, findings }) {
  if (boundaries.length) {
    let resolveBoundary = function(boundary) {
      const left = mapped[boundary.ordinal - 1], right = mapped[boundary.ordinal];
      const near3 = (glyph, pos) => pos && glyph && Math.abs(glyph.origin[1] - pos.y) < Math.max(1, pos.height * 0.2) && glyph.origin[0] >= pos.x - 1 && glyph.origin[0] <= pos.x + pos.width + 1;
      if (aligned && left !== void 0 && right !== void 0 && left < right && near3(glyphs[left], boundary.leftPosition) && near3(glyphs[right], boundary.rightPosition)) {
        const spaces = glyphs.slice(left + 1, right).filter((g) => /\s/u.test(String.fromCodePoint(g.scalar)));
        const resolved = spaces.length ? " " : "";
        if (parts[boundary.part] !== resolved) spacingEvidence.push({ pageIndex: n - 1, action: resolved ? "retain-encoded-space" : "remove-inferred-space", leftScalar: glyphs[left].scalar, rightScalar: glyphs[right].scalar, leftOrigin: glyphs[left].origin, rightOrigin: glyphs[right].origin, encodedWhitespace: spaces.map((g) => g.scalar) });
        parts[boundary.part] = resolved;
      } else {
        findings.push({ code: "ambiguous-text-geometry", pageIndex: n - 1, reason: "PDF.js may discard an encoded space at a line-final hyphen or citation boundary, or infer one before a closing quote; glyph stream unavailable or misaligned." });
      }
    };
    const glyphs = glyphPages?.[n - 1];
    const mapped = [], encoded = [];
    if (Array.isArray(glyphs)) {
      for (let i = 0; i < glyphs.length; i++) {
        const char = String.fromCodePoint(glyphs[i].scalar);
        if (!/\s/u.test(char)) {
          mapped.push(i);
          encoded.push(char);
        }
      }
    }
    const glyphKey = (char) => char === "\xB5" ? "\u03BC" : char;
    const aligned = encoded.length === itemScalars.length && encoded.every((char, i) => glyphKey(char) === glyphKey(itemScalars[i]));
    for (const boundary of boundaries) resolveBoundary(boundary);
  }
}
function supportsTextGeometry(frameSupported, t, item, style) {
  return frameSupported && Array.isArray(t) && t.length === 6 && t.every(Number.isFinite) && Number.isFinite(item.width) && item.width >= 0 && Number.isFinite(item.height) && item.height > 0 && t[0] > 0 && t[3] > 0 && Math.abs(t[1]) < 1e-6 && Math.abs(t[2]) < 1e-6 && item.dir === "ltr" && !style?.vertical;
}
function inspectTextGeometry({ item, content, frameSupported, viewport, n, findings }) {
  const t = item.transform, style = content.styles?.[item.fontName];
  const supported = supportsTextGeometry(frameSupported, t, item, style);
  let position = null;
  if (supported) {
    const [x, y] = viewport.convertToViewportPoint(t[4], t[5]);
    if (Number.isFinite(x) && Number.isFinite(y)) position = { x, y, width: item.width, height: item.height };
  }
  if (item.str.trim()) {
    if (!position || !Number.isFinite(style?.ascent) || !Number.isFinite(style?.descent) || style.ascent < 0 || style.descent > 0) {
      findings.push({ code: "unsupported-text-geometry", pageIndex: n - 1, text: item.str });
    } else {
      const top = position.y - style.ascent * position.height;
      const bottom = position.y - style.descent * position.height;
      if (position.x < -1 || position.x + position.width > viewport.width + 1 || top < -1 || bottom > viewport.height + 1) findings.push({ code: "text-outside-page", pageIndex: n - 1, text: item.str });
    }
  }
  return position;
}
function needsGlyphBoundary(paragraphGap, columnTurn, recent, item, previous, url) {
  return (!paragraphGap || columnTurn) && (/\S[–\-/]$/u.test(recent) && /^[\p{L}\p{N}_−]/u.test(item.str) || /(?:^|\s)-$/u.test(recent) && /^\p{L}/u.test(item.str) || /\S$/u.test(previous.str) && /^\[/u.test(item.str) || /\S*\/\S*[?=&]$/u.test(previous.str) && /^[\p{L}\p{N}]/u.test(item.str) || url && /^[\p{L}\p{N}]/u.test(item.str));
}
function appendTextBoundary({ previous, item, position, parts, boundaries, ordinal, lineHeight, viewport, n, findings }) {
  if (previous && item.str && !/\s$/u.test(previous.str) && !/^\s/u.test(item.str)) {
    if (previous.hasEOL) {
      let appendEolBoundary = function() {
        const recent = parts.slice(-8).join("");
        const paragraphGap = position && previous.position && Math.abs(position.y - previous.position.y) > Math.max(position.height, previous.position.height, lineHeight) * 1.9;
        const columnTurn = /\S[–\-/]$/u.test(recent) && /^[\p{L}\p{N}_−]/u.test(item.str) && position && previous.position && previous.position.y > viewport.height * 0.8 && position.y < viewport.height * 0.2 && position.x > previous.position.x + previous.position.width;
        const url = /(?:https?:\/\/|www\.)[^\s]*$/iu.test(recent) && (/[./?=&-]$/u.test(recent) || /\p{L}$/u.test(recent) && /^\p{N}/u.test(item.str) || /^[\p{L}\p{N}_-]+[./]/u.test(item.str));
        if (needsGlyphBoundary(paragraphGap, columnTurn, recent, item, previous, url)) {
          boundaries.push({ part: parts.length, ordinal, leftPosition: previous.position, rightPosition: position });
        }
        parts.push(" ");
      };
      appendEolBoundary();
    } else if (!position || !previous.position) findings.push({ code: "ambiguous-text-geometry", pageIndex: n - 1 });
    else {
      const height = Math.max(position.height, previous.position.height);
      const dy = Math.abs(position.y - previous.position.y);
      const gap = position.x - (previous.position.x + previous.position.width);
      if (dy > height * 0.5) parts.push(" ");
      else if (dy > height * 0.1 || gap < -height * 0.1 || gap > height * 0.1 && gap < height * 0.3) findings.push({ code: "ambiguous-text-geometry", pageIndex: n - 1 });
      else if (gap >= height * 0.3) parts.push(" ");
    }
  }
}
function observePageText({ content, viewport, furnitureValid, expectedFurniture, outputFurniture, bodyFrame, selectedSources, n, numPages, findings, glyphPages, spacingEvidence }) {
  const parts = [];
  let inspectedItems = 0;
  let previous = null, ordinal = 0, pendingQuoteSpace = null, lineHeight = 0;
  const boundaries = [], itemScalars = [];
  const frame = viewport.transform;
  const frameSupported = viewport.rotation === 0 && Array.isArray(frame) && frame.length === 6 && frame.every(Number.isFinite) && frame[0] === 1 && frame[1] === 0 && frame[2] === 0 && frame[3] === -1 && Number.isFinite(viewport.width) && Number.isFinite(viewport.height) && viewport.width > 0 && viewport.height > 0;
  const furniture = inspectPageFurniture({ content, viewport, frameSupported, furnitureValid, expectedFurniture, outputFurniture, bodyFrame, selectedSources, n, numPages, findings });
  const excluded = furniture.excluded;
  function observeQuoteSpace(itemIndex, item, position) {
    if (pendingQuoteSpace && item.str && !/^\s+$/u.test(item.str)) {
      if (/^[”’]/u.test(item.str)) {
        pendingQuoteSpace.rightPosition = position;
        boundaries.push(pendingQuoteSpace);
      }
      pendingQuoteSpace = null;
    }
    if (item.str === " " && item.height === 0 && previous?.position && !previous.hasEOL && /^[”’]/u.test(content.items[itemIndex + 1]?.str || "")) {
      pendingQuoteSpace = { part: parts.length, ordinal, leftPosition: previous.position };
    }
  }
  function observeItem(itemIndex, item) {
    if (typeof item.str !== "string") return;
    const position = inspectTextGeometry({ item, content, frameSupported, viewport, n, findings });
    if (item.str.trim()) inspectedItems++;
    if (excluded.has(itemIndex)) {
      for (const scalar of item.str) if (!/\s/u.test(scalar)) {
        itemScalars.push(scalar);
        ordinal++;
      }
      previous = null;
      return;
    }
    observeQuoteSpace(itemIndex, item, position);
    appendTextBoundary({ previous, item, position, parts, boundaries, ordinal, lineHeight, viewport, n, findings });
    if (previous?.hasEOL && item.str) lineHeight = 0;
    if (position) lineHeight = Math.max(lineHeight, position.height);
    parts.push(item.str);
    for (const scalar of item.str) if (!/\s/u.test(scalar)) {
      itemScalars.push(scalar);
      ordinal++;
    }
    if (item.str) previous = { str: item.str, hasEOL: item.hasEOL, position };
    else if (item.hasEOL && previous) previous.hasEOL = true;
  }
  for (const [itemIndex, item] of content.items.entries()) observeItem(itemIndex, item);
  resolveGlyphBoundaries({ boundaries, glyphPages, n, itemScalars, parts, spacingEvidence, findings });
  return { text: normalize(parts.join("")), inspectedItems, furnitureAssets: furniture.furnitureAssets, footerBoxes: furniture.footerBoxes };
}
function associateFurnitureSources({ furnitureValid, blockSpans, numPages, expectedFurniture }) {
  let sourceAssociation = { status: "unavailable", reason: "Complete valid block spans are unavailable." };
  let selectedSources = null;
  if (furnitureValid) {
    const validSpan = (s) => typeof s?.id === "string" && s.id.length > 0 && Number.isInteger(s.sourcePage) && s.sourcePage >= 0 && [s.start, s.end].every((p) => Number.isInteger(p?.page) && p.page >= 1 && p.page <= numPages && Number.isFinite(p.x) && Number.isFinite(p.y) && (p.id === void 0 || p.id === s.id) && (p.sourcePage === void 0 || p.sourcePage === s.sourcePage)) && s.start.page <= s.end.page;
    if (Array.isArray(blockSpans) && blockSpans.length && blockSpans.every(validSpan) && new Set(blockSpans.map((s) => s.id)).size === blockSpans.length && blockSpans.every((s, i) => i === 0 || s.start.page >= blockSpans[i - 1].start.page)) {
      const selections = Array.from({ length: numPages }, (_, i) => blockSpans.find((s) => s.start.page <= i + 1 && s.end.page >= i + 1));
      if (selections.every(Boolean)) {
        selectedSources = selections.map((s) => s.sourcePage);
        sourceAssociation = {
          status: "declared",
          pages: selectedSources.map((sourcePage, i) => ({ page: i + 1, sourcePage })),
          unusedVariants: [...new Set(expectedFurniture.map((t) => t.sourcePage))].filter((p) => !selectedSources.includes(p)),
          limitation: "Source association is declared by span metadata; PDF bytes establish text and geometry."
        };
      }
    }
  }
  return { sourceAssociation, selectedSources };
}
function mergeFooterProfile(layoutProfile, observedFooters) {
  if (!observedFooters?.length) return layoutProfile;
  return { ...layoutProfile || {}, footers: [...layoutProfile?.footers || [], ...observedFooters] };
}
function appendFootnoteOverlapFindings(layoutQuality, findings) {
  for (const issue of layoutQuality.issues || []) {
    if (issue.type !== "footnote-body-overlap") continue;
    const col = issue.evidence?.column || "left";
    const exists = findings.some((f) => f.code === "footnote-body-overlap" && f.pageIndex === issue.pageIndex && (f.column === col || f.column === "full" || col === "full"));
    if (!exists) findings.push({ code: "footnote-body-overlap", pageIndex: issue.pageIndex, column: col, deltaBp: issue.evidence?.deltaBp, footnoteBbox: issue.evidence?.footnoteBbox, bodyBbox: issue.evidence?.bodyBbox });
  }
}
function alignRecompositionLocations({ alignmentAvailable, pages, expectedBlocks, edits, locations }) {
  if (!alignmentAvailable) return;
  const pageRanges = [];
  let offset = 0;
  for (const page of pages) {
    if (!page) {
      pageRanges.push(null);
      continue;
    }
    if (offset) offset++;
    pageRanges.push({ start: offset, end: offset + page.length });
    offset += page.length;
  }
  offset = 0;
  for (const block of expectedBlocks) {
    const value = normalize(Object.hasOwn(edits, block.id) ? edits[block.id] : block.text);
    if (!value) {
      locations.push({ id: block.id, pageIndexes: [] });
      continue;
    }
    if (offset) offset++;
    const start = offset, end = start + value.length;
    const pageIndexes = pageRanges.flatMap((range, i) => range && range.start < end && range.end > start ? [i] : []);
    locations.push({ id: block.id, pageIndexes });
    offset = end;
  }
}
function describeIndependentExporter(exporter) {
  if (typeof exporter === "string" && exporter.trim() && !/pdf\.?js/i.test(exporter)) {
    return { status: "declared", reader: "PDF.js text extraction", exporter, limitation: "Distinct named engines only; exporter identity is caller supplied." };
  }
  return { status: "unavailable", reader: "PDF.js text extraction", reason: "Exporter path not supplied or uses PDF.js." };
}
function computeContentStatus({ findings, observed, expected, flowMatches, flowDifferences, representation }) {
  if (findings.some((f) => f.code === "ambiguous-text-geometry" || f.code === "unsupported-text-geometry")) return "unavailable";
  if (observed === expected || flowMatches && !flowDifferences.length) return "pass";
  return representation.matches || flowMatches ? "normalized" : "finding";
}
function describeFurnitureCheck({ furnitureEnabled, findings, furnitureValid, selectedSources, sourceAssociation, furnitureAssets }) {
  if (!furnitureEnabled) return void 0;
  const hasFinding = findings.some((f) => f.code === "missing-furniture" || f.code === "unexpected-margin-text" || f.code === "wrong-furniture-source");
  const unavailable = !furnitureValid || !selectedSources || findings.some((f) => f.code === "furniture-unavailable" || f.code === "ambiguous-furniture");
  const status = hasFinding ? "finding" : unavailable ? "unavailable" : "checked";
  const assets = furnitureAssets ? { status: "unavailable", reason: "Furniture assets require independent visual inspection." } : { status: "not-applicable" };
  return { status, sourceAssociation, assets };
}
function computeBoundsStatus(findings, inspectedItems) {
  if (findings.some((f) => f.code === "text-outside-page")) return "finding";
  if (!inspectedItems || findings.some((f) => f.code === "unsupported-text-geometry")) return "unavailable";
  return "checked";
}
function assembleRecompositionReport({ pages, expectedBlocks, edits, bytes, mupdf: mupdf7, layoutProfile, observedFooters, sourceBytes, sourcePageIndexes, flowExpectations, findings, spacingEvidence, locations, exporter, furnitureEnabled, furnitureValid, selectedSources, sourceAssociation, furnitureAssets, inspectedItems }) {
  const observed = normalize(pages.join(" "));
  const expected = normalize(expectedBlocks.map((b) => Object.hasOwn(edits, b.id) ? edits[b.id] : b.text).join(" "));
  const mergedProfile = mergeFooterProfile(layoutProfile, observedFooters);
  const layoutQuality = inspectLayoutQuality({ bytes, mupdf: mupdf7, profile: mergedProfile, sourceBytes, sourcePageIndexes });
  appendFootnoteOverlapFindings(layoutQuality, findings);
  const { flow, flowMatches, flowDifferences } = compareFloatingCaptions({ flowExpectations, layoutProfile, layoutQuality, expected, observed, expectedBlocks, edits });
  const representation = representationComparison(expected, observed);
  const reportedDifferences = representation.matches ? representation.differences : flowMatches ? flowDifferences : [];
  if (!representation.matches && !flowMatches) findings.push({ code: "content-mismatch", expected, observed });
  const alignmentAvailable = observed === expected && !findings.some((f) => f.code === "ambiguous-text-geometry" || f.code === "unsupported-text-geometry");
  alignRecompositionLocations({ alignmentAvailable, pages, expectedBlocks, edits, locations });
  const independent = describeIndependentExporter(exporter);
  const contentStatus = computeContentStatus({ findings, observed, expected, flowMatches, flowDifferences, representation });
  const furniture = describeFurnitureCheck({ furnitureEnabled, findings, furnitureValid, selectedSources, sourceAssociation, furnitureAssets });
  const boundsStatus = computeBoundsStatus(findings, inspectedItems);
  const movement = alignmentAvailable ? { status: "observed", locations } : { status: "unavailable", locations: null, reason: "Complete ordered text alignment or supported geometry is unavailable." };
  return { schema: "falsify.recomposition-check.v1", readable: true, layoutQuality, checks: { flow, furniture, content: { status: contentStatus, comparison: "ordered text with whitespace runs collapsed; ambiguous item geometry is unavailable", representationDifferences: reportedDifferences, spacingEvidence, offsetUnit: "UTF-16 offsets in whitespace-normalized source expectation and PDF.js output; scoped flow differences use caption-local or body-after-caption-removal offsets", limitation: reportedDifferences.length ? "The listed representation differences are not byte-exact preservation." : void 0 }, bounds: { status: boundsStatus, limitation: "Extracted upright text items only, estimated from font ascent and descent; PDF.js may omit off-page text. Not clipping or ink bounds." }, movement, independent, visual: { status: "unavailable", reason: "No raster or visibility inspection." }, overlap: { status: "unavailable", reason: "Text and asset ownership not established." }, captionOwnership: { status: "unavailable", reason: "Relations not established from PDF bytes." } }, findings };
}
function validateRecompositionInput(bytes, expectedBlocks, edits, pdfjs) {
  if (!(bytes instanceof Uint8Array) || !bytes.length || !pdfjs?.getDocument) throw new TypeError("PDF bytes and PDF.js are required");
  if (!Array.isArray(expectedBlocks) || !expectedBlocks.length || expectedBlocks.some((b) => typeof b.id !== "string" || typeof b.text !== "string") || new Set(expectedBlocks.map((b) => b.id)).size !== expectedBlocks.length) throw new TypeError("unique expected blocks are required");
  if (Object.keys(edits).some((id3) => !expectedBlocks.some((b) => b.id === id3) || typeof edits[id3] !== "string")) throw new TypeError("invalid edit");
}
function validFurnitureDeclarations(expectedFurniture, outputFurniture, bodyFrame) {
  return Array.isArray(expectedFurniture) && Array.isArray(outputFurniture) && bodyFrame && ["left", "top", "right", "bottom"].every((k) => Number.isFinite(bodyFrame[k])) && bodyFrame.left < bodyFrame.right && bodyFrame.top < bodyFrame.bottom;
}
async function checkRecomposition({ bytes, expectedBlocks, edits = {}, pdfjs, exporter, mupdf: mupdf7, expectedFurniture, outputFurniture, bodyFrame, blockSpans, layoutProfile, flowExpectations, sourceBytes, sourcePageIndexes } = {}) {
  validateRecompositionInput(bytes, expectedBlocks, edits, pdfjs);
  const findings = [], pages = [], locations = [], spacingEvidence = [];
  const furnitureEnabled = expectedFurniture !== void 0 || outputFurniture !== void 0 || bodyFrame !== void 0;
  const furnitureValid = validFurnitureDeclarations(expectedFurniture, outputFurniture, bodyFrame);
  if (furnitureEnabled && !furnitureValid) findings.push({ code: "furniture-unavailable", reason: "Furniture declarations, output map or body frame unavailable." });
  let sourceAssociation = { status: "unavailable", reason: "Complete valid block spans are unavailable." };
  let selectedSources = null;
  let furnitureAssets = false;
  let inspectedItems = 0;
  let glyphPages = null;
  const observedFooters = [];
  if (mupdf7) {
    try {
      glyphPages = readOutputGlyphs({ bytes: bytes.slice(), mupdf: mupdf7 });
    } catch {
      glyphPages = null;
    }
  }
  const task = pdfjs.getDocument({ data: bytes.slice(), useSystemFonts: true, isEvalSupported: false });
  let doc;
  try {
    doc = await task.promise;
    ({ sourceAssociation, selectedSources } = associateFurnitureSources({ furnitureValid, blockSpans, numPages: doc.numPages, expectedFurniture }));
    for (let n = 1; n <= doc.numPages; n++) {
      const page = await doc.getPage(n), viewport = page.getViewport({ scale: 1 });
      const content = await page.getTextContent();
      const observation = observePageText({ content, viewport, furnitureValid, expectedFurniture, outputFurniture, bodyFrame, selectedSources, n, numPages: doc.numPages, findings, glyphPages, spacingEvidence });
      furnitureAssets ||= observation.furnitureAssets;
      if (observation.footerBoxes?.length) observedFooters.push(...observation.footerBoxes);
      inspectedItems += observation.inspectedItems;
      pages.push(observation.text);
      page.cleanup();
    }
  } finally {
    await task.destroy();
  }
  validateFurniturePages();
  function validateFurniturePages() {
    if (furnitureValid) {
      for (const m of outputFurniture) if (!Number.isInteger(m?.page) || m.page < 1 || m.page > (doc?.numPages || 0)) findings.push({ code: "furniture-unavailable", reason: "Furniture map page is invalid." });
      if (expectedFurniture.some((t) => t.entryKind === "asset")) furnitureAssets = true;
    }
  }
  return assembleRecompositionReport({ pages, expectedBlocks, edits, bytes, mupdf: mupdf7, layoutProfile, observedFooters, sourceBytes, sourcePageIndexes, flowExpectations, findings, spacingEvidence, locations, exporter, furnitureEnabled, furnitureValid, selectedSources, sourceAssociation, furnitureAssets, inspectedItems });
}

// src/browser-fonts.mjs
var error = (message) => new Error(message);
function parseFont(bytes) {
  const bad = () => {
    throw error("\uC62C\uBC14\uB978 TTF \uB610\uB294 OTF \uAE00\uAF34 \uD30C\uC77C\uC744 \uC120\uD0DD\uD574 \uC8FC\uC138\uC694.");
  };
  if (!(bytes instanceof Uint8Array) || bytes.length < 12) bad();
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const u16 = (o) => {
    if (o < 0 || o + 2 > bytes.length) bad();
    return view.getUint16(o);
  };
  const u32 = (o) => {
    if (o < 0 || o + 4 > bytes.length) bad();
    return view.getUint32(o);
  };
  const tag = (o) => String.fromCharCode(...bytes.subarray(o, o + 4));
  function validateHeader() {
    const sig = u32(0);
    if (sig === 1953784678) throw error("\uAE00\uAF34 \uCEEC\uB809\uC158(TTC/OTC)\uC740 \uC9C0\uC6D0\uD558\uC9C0 \uC54A\uC2B5\uB2C8\uB2E4. \uB2E8\uC77C TTF \uB610\uB294 OTF\uB97C \uC120\uD0DD\uD574 \uC8FC\uC138\uC694.");
    if (sig !== 65536 && sig !== 1330926671 && sig !== 1953658213) bad();
    const count2 = u16(4), tables2 = /* @__PURE__ */ new Map();
    if (!count2 || 12 + count2 * 16 > bytes.length) bad();
    return { count: count2, tables: tables2 };
  }
  const { count, tables } = validateHeader();
  function readTables() {
    for (let i = 0; i < count; i++) {
      const p = 12 + i * 16, name = tag(p), offset = u32(p + 8), length = u32(p + 12);
      if (offset > bytes.length || length > bytes.length - offset || tables.has(name)) bad();
      tables.set(name, { offset, length });
    }
  }
  readTables();
  function requiredTables() {
    if (tables.has("fvar")) throw error("\uAC00\uBCC0 \uAE00\uAF34\uC740 \uC9C0\uC6D0\uD558\uC9C0 \uC54A\uC2B5\uB2C8\uB2E4. \uACE0\uC815 \uAD75\uAE30\uC758 TTF \uB610\uB294 OTF\uB97C \uC120\uD0DD\uD574 \uC8FC\uC138\uC694.");
    const names2 = tables.get("name"), os22 = tables.get("OS/2"), head2 = tables.get("head");
    if (!names2 || names2.length < 6 || !os22 || os22.length < 64 || !head2 || head2.length < 46) bad();
    return { names: names2, os2: os22, head: head2 };
  }
  const { names, os2, head } = requiredTables();
  const n = names.offset, entries = u16(n + 2), strings = n + u16(n + 4), end = n + names.length;
  if (n + 6 + entries * 12 > end || strings > end) bad();
  const values = /* @__PURE__ */ new Map();
  function decodeName(platform, encoding, length, start) {
    let text;
    if (platform === 0 || platform === 3) {
      if (length % 2) bad();
      text = "";
      for (let j = 0; j < length; j += 2) text += String.fromCharCode(u16(start + j));
    } else if (platform === 1 && encoding === 0) text = String.fromCharCode(...bytes.subarray(start, start + length));
    else return null;
    return text;
  }
  function readNames() {
    for (let i = 0; i < entries; i++) {
      const p = n + 6 + i * 12, platform = u16(p), encoding = u16(p + 2), language = u16(p + 4), id3 = u16(p + 6), length = u16(p + 8), start = strings + u16(p + 10);
      if (start > end || length > end - start) bad();
      if (![1, 2, 6, 16, 17].includes(id3)) continue;
      let text;
      text = decodeName(platform, encoding, length, start);
      if (text === null) continue;
      text = text.replace(/\0/g, "").trim();
      const score = (platform === 3 ? 4 : platform === 0 ? 3 : 1) + (language === 1033 ? 2 : 0);
      if (text && (!values.has(id3) || values.get(id3).score < score)) values.set(id3, { text, score });
    }
  }
  readNames();
  const get = (id3) => values.get(id3)?.text;
  const family = get(16) || get(1), postscriptName = get(6);
  if (!family) bad();
  function fontMetadata() {
    const weight = u16(os2.offset + 4), fsType = u16(os2.offset + 8), selection = u16(os2.offset + 62), macStyle = u16(head.offset + 44);
    if (weight < 1 || weight > 1e3) bad();
    if (fsType & 512 || fsType & 2 && !(fsType & 12)) throw error("\uC774 \uAE00\uAF34\uC740 \uC784\uBCA0\uB529 \uC81C\uD55C \uB610\uB294 \uBE44\uD2B8\uB9F5 \uC804\uC6A9 \uC81C\uD55C\uC774 \uC788\uC5B4 PDF\uC5D0 \uC0AC\uC6A9\uD560 \uC218 \uC5C6\uC2B5\uB2C8\uB2E4. \uB2E4\uB978 \uAE00\uAF34\uC744 \uC120\uD0DD\uD574 \uC8FC\uC138\uC694.");
    return { family, ...postscriptName ? { postscriptName } : {}, weight, italic: Boolean(selection & 1 || macStyle & 2), fsType };
  }
  return fontMetadata();
}

// src/paper-output-profile.mjs
var norm2 = (s) => String(s ?? "").replace(/\s+/gu, " ").trim();
var valid2 = (b) => Array.isArray(b) && b.length === 4 && b.every(Number.isFinite) && b[2] > b[0] && b[3] > b[1];
var area2 = (b) => (b[2] - b[0]) * (b[3] - b[1]);
var overlap2 = (a, b) => Math.max(0, Math.min(a[2], b[2]) - Math.max(a[0], b[0])) * Math.max(0, Math.min(a[3], b[3]) - Math.max(a[1], b[1]));
function indexExpectedBlocks(expectedBlocks) {
  const expected = /* @__PURE__ */ new Map(), duplicate = /* @__PURE__ */ new Set();
  for (const b of expectedBlocks) {
    if (expected.has(b.id)) duplicate.add(b.id);
    else expected.set(b.id, norm2(b.text));
  }
  return { expected, duplicate };
}
function applySourceBodySize(profile, document, flow) {
  const source = deriveLayoutProfile(document, flow);
  if (source.bodyFontSize > 0) profile.bodyFontSize = source.bodyFontSize;
}
function buildOutputProfile({ bytes, mupdf: mupdf7, document = {}, flow = {}, expectedBlocks = [], fontPlan, selectedFamilyAliases, assetSpans = [] } = {}) {
  const evidence = { body: [], captions: [], headings: [], font: { status: "unavailable" }, columns: { status: "unavailable", reason: "Output column bounds are not independently established." } };
  const profile = { coordinateSpace: "output", bodyLines: [], captions: [], columns: [], headings: [] };
  applySourceBodySize(profile, document, flow);
  const aliases = Array.isArray(selectedFamilyAliases) ? selectedFamilyAliases.filter((x) => typeof x === "string" && x.trim()) : [];
  collectFontAliases();
  function collectFontAliases() {
    if (!aliases.length && fontPlan) {
      const used = new Set((fontPlan.fallback || []).filter((x) => x.kind === "glyph" && x.family).map((x) => x.family));
      if (fontPlan.selected?.family) used.add(fontPlan.selected.family);
      for (const candidate of [fontPlan.selected, ...fontPlan.candidates || []].filter(Boolean)) {
        if (!candidate.getBytes || candidate !== fontPlan.selected && !used.has(candidate.family)) continue;
        try {
          const meta = parseFont(candidate.getBytes());
          if (candidate !== fontPlan.selected && !used.has(meta.family)) continue;
          aliases.push(meta.family);
          if (meta.postscriptName) aliases.push(meta.postscriptName);
        } catch {
        }
      }
    }
  }
  describeSelectedFont();
  function describeSelectedFont() {
    if (aliases.length) {
      profile.outputBodyFontNames = [...new Set(aliases)];
      evidence.font = { status: "available", aliases: profile.outputBodyFontNames, source: selectedFamilyAliases?.length ? "explicit-selected-aliases" : "selected-font-plan-family", limitation: "Font family may differ from the name exposed by PDF extraction; supply verified aliases." };
    } else evidence.font.reason = "No independently resolved selected family aliases.";
  }
  let doc;
  const pages = [];
  try {
    let observePage = function(i) {
      const page = doc.loadPage(i);
      let st;
      try {
        const lines = [], images = [];
        st = page.toStructuredText("preserve-whitespace,preserve-images");
        let line;
        st.walk({ beginLine(_box, wmode, direction) {
          line = { text: "", horizontal: wmode === 0 && direction[0] > 0 && Math.abs(direction[1]) < 0.01 };
        }, onChar(c) {
          if (line) line.text += c;
        }, endLine() {
          if (line?.horizontal && norm2(line.text)) lines.push(norm2(line.text));
          line = null;
        }, onImageBlock(b, _t, image) {
          try {
            if (valid2(b)) images.push([...b]);
          } finally {
            image.destroy();
          }
        } });
        if (lines.length > 1e4 || images.length > 2e3) throw Error("geometry limit exceeded");
        pages.push({ lines, images });
      } finally {
        st?.destroy();
        page.destroy();
      }
    };
    if (!mupdf7?.Document) throw Error("MuPDF unavailable");
    doc = mupdf7.Document.openDocument(bytes, "application/pdf");
    if (doc.countPages() > 500) throw Error("page limit exceeded");
    for (let i = 0; i < doc.countPages(); i++) observePage(i);
  } catch (error2) {
    evidence.error = String(error2?.message || error2);
    return { profile, evidence };
  } finally {
    doc?.destroy();
  }
  const { expected, duplicate } = indexExpectedBlocks(expectedBlocks);
  const occurrence = (target) => {
    const found = [];
    if (!target) return found;
    for (let p = 0; p < pages.length; p++) {
      const lines = pages[p].lines;
      for (let i = 0; i < lines.length; i++) {
        let text = "";
        for (let j = i; j < lines.length; j++) {
          text = norm2(text + " " + lines[j]);
          if (text === target) {
            found.push({ pageIndex: p, start: i, end: j });
            break;
          }
          if (!target.startsWith(text) || text.length >= target.length) break;
        }
      }
    }
    return found;
  };
  const uniqueExpected = (target) => !!target && [...expected.values()].filter((x) => x === target).length === 1;
  const kinds = (kind) => (flow.items || []).filter((x) => x.kind === kind).flatMap((x) => x.blockIds || []);
  const allLines = pages.flatMap((p) => p.lines), sourceBlocks = new Map((document.blocks || []).map((b) => [b.id, b])), sourceIds = new Set(sourceBlocks.keys()), styles = new Map((document.styles || []).map((s) => [s.id, s]));
  const sourceSize = (id3) => {
    const b = sourceBlocks.get(id3), sizes = [];
    for (const c of b?.source?.characters || []) {
      const size = styles.get(c.styleId)?.size;
      if (Number.isFinite(size) && size > 0) for (let n = 0; n < Math.min(256, Math.max(1, c.end - c.start)); n++) sizes.push(size);
    }
    if (!sizes.length) {
      const size = styles.get(b?.styleId)?.size;
      if (Number.isFinite(size) && size > 0) sizes.push(size);
    }
    sizes.sort((a, b2) => a - b2);
    return sizes[Math.floor(sizes.length / 2)];
  };
  function nominateBody(id3) {
    const target = expected.get(id3);
    if (!sourceIds.has(id3) || duplicate.has(id3) || !uniqueExpected(target)) {
      evidence.body.push({ id: id3, status: "unavailable", reason: "Missing or ambiguous source/expected block." });
      return;
    }
    const matches = occurrence(target);
    if (matches.length !== 1) {
      evidence.body.push({ id: id3, status: "unavailable", reason: matches.length ? "Ambiguous output block." : "Output block not observed." });
      return;
    }
    const m = matches[0], lines = pages[m.pageIndex].lines.slice(m.start, m.end + 1);
    let count = 0;
    for (const text of lines) if (allLines.filter((x) => x === text).length === 1) {
      profile.bodyLines.push({ text, sourceFontSize: sourceSize(id3) });
      count++;
    }
    evidence.body.push({ id: id3, status: count ? "observed" : "unavailable", pageIndex: m.pageIndex, matchedLines: lines.length, nominatedLines: count, reason: count < lines.length ? "Repeated output lines skipped." : void 0 });
  }
  for (const id3 of kinds("paragraph")) nominateBody(id3);
  function nominateHeading(id3) {
    const target = expected.get(id3), matches = occurrence(target);
    if (sourceIds.has(id3) && !duplicate.has(id3) && uniqueExpected(target) && matches.length === 1 && matches[0].start === matches[0].end && allLines.filter((x) => x === target).length === 1) {
      profile.headings.push({ text: target });
      evidence.headings.push({ id: id3, status: "observed" });
    } else evidence.headings.push({ id: id3, status: "unavailable" });
  }
  for (const id3 of kinds("heading")) nominateHeading(id3);
  function nominateCaption(item, id3) {
    const target = expected.get(id3), matches = occurrence(target), ids = [item.renderAssetId, ...item.assetIds || []].filter(Boolean), spans = assetSpans.filter((s) => ids.includes(s.id) && Number.isInteger(s.pageIndex) && valid2(s.bbox));
    const candidates = [];
    for (const [pageIndex, page] of pages.entries()) for (const b of page.images) if (spans.some((s) => s.pageIndex === pageIndex && overlap2(b, s.bbox) / area2(b) > 0.9 && overlap2(b, s.bbox) / area2(s.bbox) > 0.9)) candidates.push({ pageIndex, bbox: b });
    const reason = !sourceIds.has(id3) || duplicate.has(id3) || !uniqueExpected(target) ? "Missing or ambiguous source/expected caption." : matches.length !== 1 ? "Caption output missing or ambiguous." : matches[0].end - matches[0].start + 1 > 20 ? "Caption exceeds checker 20-line limit." : candidates.length !== 1 ? "Image placement unavailable or ambiguous (vector assets are unsupported)." : null;
    if (reason) evidence.captions.push({ id: id3, status: "unavailable", reason });
    else {
      profile.captions.push({ id: id3, text: target, assetPageIndex: candidates[0].pageIndex, assetBbox: candidates[0].bbox });
      evidence.captions.push({ id: id3, status: "observed", pageIndex: matches[0].pageIndex, lineCount: matches[0].end - matches[0].start + 1 });
    }
  }
  for (const item of (flow.items || []).filter((x) => x.kind === "asset")) for (const id3 of item.captionIds || []) nominateCaption(item, id3);
  return { profile, evidence };
}

// src/paper-asset-spans.mjs
var box3 = (b) => Array.isArray(b) && b.length === 4 && b.every(Number.isFinite) && b[0] < b[2] && b[1] < b[3];
var overlaps3 = (a, b) => a[0] < b[2] && a[2] > b[0] && a[1] < b[3] && a[3] > b[1];
var inside2 = (b, p, t = 0.5) => b[0] >= p[0] - t && b[1] >= p[1] - t && b[2] <= p[2] + t && b[3] <= p[3] + t;
function readOutputPlacements(doc, mupdf7) {
  const pages = [];
  for (let pi = 0; pi < doc.countPages(); pi++) {
    const page = doc.loadPage(pi), placements = [], clips = [];
    let failed = false, maskDepth = 0, dev;
    try {
      const bounds = [...page.getBounds()];
      dev = new mupdf7.Device({
        clipPath(path, evenOdd, ctm) {
          try {
            const points = [];
            let complex = false, closed = false;
            path.walk({ moveTo(x, y) {
              points.push([x, y]);
            }, lineTo(x, y) {
              points.push([x, y]);
            }, curveTo() {
              complex = true;
            }, closePath() {
              closed = true;
            } });
            if (points.length > 1 && points[0][0] === points.at(-1)[0] && points[0][1] === points.at(-1)[1]) points.pop();
            const xs = new Set(points.map((p) => p[0])), ys = new Set(points.map((p) => p[1]));
            const axis = Math.abs(ctm[1]) < 1e-8 && Math.abs(ctm[2]) < 1e-8;
            const rect2 = axis && !complex && closed && points.length === 4 && xs.size === 2 && ys.size === 2 && points.every((p, i) => {
              const n = points[(i + 1) % 4];
              return p[0] === n[0] !== (p[1] === n[1]);
            });
            clips.push(rect2 ? [...path.getBounds(null, ctm)] : null);
          } catch {
            clips.push(null);
          } finally {
            path.destroy();
          }
        },
        clipStrokePath(path, stroke) {
          path.destroy();
          stroke.destroy();
          clips.push(null);
        },
        clipText(text) {
          text.destroy();
          clips.push(null);
        },
        clipStrokeText(text, stroke) {
          text.destroy();
          stroke.destroy();
          clips.push(null);
        },
        clipImageMask(image, ctm) {
          clips.push({ mask: image, ctm: [...ctm] });
        },
        popClip() {
          if (clips.length) clips.pop()?.mask?.destroy();
          else failed = true;
        },
        fillImage(image, ctm, alpha) {
          try {
            const [a, b, c, d, e, f] = ctm;
            const bbox = [Math.min(e, e + a, e + c, e + a + c), Math.min(f, f + b, f + d, f + b + d), Math.max(e, e + a, e + c, e + a + c), Math.max(f, f + b, f + d, f + b + d)];
            if (!maskDepth) {
              const mask = image.getMask();
              let intrinsicMasks = 0;
              const clipOK = clips.every((clip) => {
                if (clip?.mask) {
                  intrinsicMasks++;
                  return intrinsicMasks === 1 && mask && mask.pointer === clip.mask.pointer && clip.ctm.every((v, i) => Math.abs(v - ctm[i]) < 1e-5);
                }
                return clip && inside2(bbox, clip);
              });
              mask?.destroy();
              placements.push({ bbox, valid: ctm.every(Number.isFinite) && a > 0 && d > 0 && Math.abs(b) < 1e-5 && Math.abs(c) < 1e-5 && alpha === 1 && box3(bbox) && inside2(bbox, bounds) && clipOK, uncertainClip: !clipOK });
            }
          } finally {
            image.destroy();
          }
        },
        fillImageMask(image, ctm) {
          try {
            if (!maskDepth) {
              const [a, b, c, d, e, f] = ctm;
              placements.push({ bbox: [Math.min(e, e + a, e + c, e + a + c), Math.min(f, f + b, f + d, f + b + d), Math.max(e, e + a, e + c, e + a + c), Math.max(f, f + b, f + d, f + b + d)], valid: false });
            }
          } finally {
            image.destroy();
          }
        },
        beginMask(area3, luminosity, colorspace) {
          maskDepth++;
          colorspace?.destroy();
        },
        endMask() {
          if (maskDepth) {
            maskDepth--;
            clips.push(null);
          } else failed = true;
        }
      });
      page.run(dev, mupdf7.Matrix.identity);
      dev.close();
      pages.push({ bounds, placements, failed });
    } catch {
      pages.push({ bounds: null, placements: [], failed: true });
    } finally {
      for (const clip of clips) clip?.mask?.destroy();
      dev?.destroy();
      page.destroy();
    }
  }
  return pages;
}
function validMarker(s, e, sourcePage, item, pages) {
  return !(!s || !e || !Number.isInteger(item.source?.pageIndex) || sourcePage !== item.source.pageIndex || !Number.isInteger(s.page) || s.page !== e.page || s.page < 1 || s.page > pages.length || ![s.x, s.y, e.x, e.y].every(Number.isFinite) || e.y - s.y < 5 || Math.abs(e.x - s.x) > 1 || sourcePage != null && sourcePage !== item.source?.pageIndex);
}
function sourceClaimReason(id3, ids, ns, b, item, items, counts) {
  if (!id3 || !Array.isArray(ids) || ids.some((x) => typeof x !== "string" || !x) || new Set(ids).size !== ids.length || [id3, ...ids].some((x) => counts.get(x) !== 1)) return "unbound-or-duplicate-id";
  else if (ns.length !== 1) return "missing-or-duplicate-marker";
  else if (box3(b) && items.some((other) => other !== item && other.source?.pageIndex === item.source?.pageIndex && box3(other.source?.bbox) && overlaps3(b, other.source.bbox))) return "overlapping-source-assets";
  return null;
}
function nominatePlacement(item, items, idFor, counts, nominations, pages, claims, evidence) {
  const id3 = idFor(item), ids = item.assetIds || [], ns = nominations.get(id3) || [], b = item.source?.bbox;
  let reason = null, candidates = [];
  reason = sourceClaimReason(id3, ids, ns, b, item, items, counts);
  if (!reason) {
    const { start: s, end: e, sourcePage } = ns[0];
    if (!validMarker(s, e, sourcePage, item, pages)) reason = "invalid-marker";
    else {
      const pg = pages[s.page - 1], height = e.y - s.y, tol = 1.5;
      if (pg.failed || !box3(pg.bounds) || !inside2([s.x, s.y, s.x + 1e-3, e.y], pg.bounds)) reason = "unavailable-page";
      else {
        const matching = pg.placements.filter((p) => Math.abs(p.bbox[0] - s.x) <= tol && Math.abs(p.bbox[1] - s.y) <= tol && Math.abs(p.bbox[3] - e.y) <= tol && Math.abs(p.bbox[3] - p.bbox[1] - height) <= 2 * tol && (!box3(b) || Math.abs(Math.log((p.bbox[2] - p.bbox[0]) / (p.bbox[3] - p.bbox[1]) / ((b[2] - b[0]) / (b[3] - b[1])))) <= 0.02));
        candidates = matching.filter((p) => p.valid);
        if (candidates.length !== 1) reason = candidates.length ? "ambiguous-placement" : matching.some((p) => p.uncertainClip) ? "masked-or-clipped-placement" : "no-matching-placement";
        else if (pg.placements.some((p) => p !== candidates[0] && box3(p.bbox) && overlaps3(p.bbox, candidates[0].bbox))) reason = "overlapping-placement";
        else claims.push({ id: id3, ids, pageIndex: s.page - 1, placement: candidates[0] });
      }
    }
  }
  evidence.push({ id: id3, reason: reason || "candidate", candidateCount: candidates.length });
}
function resolveClaims(items, idFor, counts, nominations, pages, spans, evidence) {
  const claims = [];
  for (const item of items) {
    nominatePlacement(item, items, idFor, counts, nominations, pages, claims, evidence);
  }
  for (const claim of claims) {
    const shared = claims.filter((c) => c.pageIndex === claim.pageIndex && c.placement === claim.placement).length > 1;
    const entry = evidence.find((e) => e.id === claim.id);
    if (shared) {
      entry.reason = "placement-claimed-more-than-once";
      continue;
    }
    entry.reason = "resolved";
    for (const id3 of /* @__PURE__ */ new Set([claim.id, ...claim.ids])) spans.push({ id: id3, pageIndex: claim.pageIndex, bbox: [...claim.placement.bbox] });
  }
}
function resolveOutputAssetSpans({ bytes, mupdf: mupdf7, flow, blockSpans } = {}) {
  const spans = [], evidence = [];
  if (!mupdf7 || !(bytes instanceof Uint8Array) || !flow || !Array.isArray(flow.items) || !Array.isArray(blockSpans)) return { spans, evidence: [{ reason: "invalid-input" }] };
  const items = flow.items.filter((x) => x?.kind === "asset");
  const idFor = (i) => i.renderAssetId || (i.assetIds?.length === 1 ? i.assetIds[0] : null);
  const counts = /* @__PURE__ */ new Map();
  for (const i of items) for (const id3 of new Set([idFor(i), ...i.assetIds || []].filter(Boolean))) counts.set(id3, (counts.get(id3) || 0) + 1);
  const nominations = /* @__PURE__ */ new Map();
  for (const s of blockSpans) if (typeof s?.id === "string") nominations.set(s.id, [...nominations.get(s.id) || [], s]);
  let doc;
  try {
    doc = mupdf7.Document.openDocument(bytes, "application/pdf");
    const pages = readOutputPlacements(doc, mupdf7);
    resolveClaims(items, idFor, counts, nominations, pages, spans, evidence);
  } catch {
    return { spans: [], evidence: [{ reason: "pdf-unavailable" }] };
  } finally {
    doc?.destroy();
  }
  return { spans, evidence };
}

// src/paper-recompose.mjs
init_paragraph_pdf_crypto();
import * as mupdf5 from "./browser-pdf-vendor/mupdf.js";

// src/table-vendor/detection.mjs
var RULE_COVERAGE = 0.5;
var RULE_EDGE_MARGIN_PT = 12;
var ROW_GAP_TOLERANCE = 2;
var DEFAULT_TABLE_OPTIONS = {
  rowTolFactor: 0.6,
  colTolFactor: 0.9,
  maxRowGapFactor: 2.5,
  minRows: 2,
  minCols: 2
};
function median3(values) {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? (sorted[mid - 1] + sorted[mid]) / 2 : sorted[mid];
}
function toCandidates(run) {
  if (run.locked) return [];
  if (!run.text || run.text.trim().length === 0) return [];
  const { x, y, width, height } = run.bounds;
  if (width <= 0 || height <= 0) return [];
  const lines = run.paragraphLineCount ?? 1;
  if (lines <= 1) {
    return [
      {
        run,
        left: x,
        right: x + width,
        cx: x + width / 2,
        cy: y + height / 2,
        height
      }
    ];
  }
  return expandParagraph(run, lines);
}
function expandParagraph(run, lines) {
  const baselines = run.paragraphBaselines;
  const lefts = run.paragraphLineLefts;
  const texts = run.text.split("\n");
  if (!baselines || baselines.length !== lines || texts.length < lines)
    return [];
  const { x, y, width, height } = run.bounds;
  const descent = baselines[lines - 1] - y;
  const ascent = y + height - baselines[0];
  const lineHeight = ascent + descent;
  if (lineHeight <= 0) return [];
  const lengths = texts.slice(0, lines).map((s) => s.trim().length);
  const maxLen = Math.max(...lengths, 1);
  const out = [];
  for (let i = 0; i < lines; i++) {
    if (lengths[i] === 0) continue;
    const left = lefts?.[i] ?? x;
    const w = Math.max(1, width * lengths[i] / maxLen);
    const bottom = baselines[i] - descent;
    out.push({
      run,
      left,
      right: left + w,
      cx: left + w / 2,
      cy: bottom + lineHeight / 2,
      height: lineHeight
    });
  }
  return out;
}
function groupRows(cands, rowTol) {
  const sorted = [...cands].sort((a, b) => b.cy - a.cy);
  const rows = [];
  let current = [];
  let ref = 0;
  for (const c of sorted) {
    if (current.length === 0 || Math.abs(c.cy - ref) <= rowTol) {
      if (current.length === 0) ref = c.cy;
      current.push(c);
      ref += (c.cy - ref) / current.length;
    } else {
      rows.push(finishRow(current));
      current = [c];
      ref = c.cy;
    }
  }
  if (current.length > 0) rows.push(finishRow(current));
  return rows;
}
function finishRow(cands) {
  const ordered = [...cands].sort((a, b) => a.left - b.left);
  const tops = ordered.map((c) => c.cy + c.height / 2);
  const bottoms = ordered.map((c) => c.cy - c.height / 2);
  return {
    cands: ordered,
    cy: ordered.reduce((s, c) => s + c.cy, 0) / ordered.length,
    top: Math.max(...tops),
    bottom: Math.min(...bottoms)
  };
}
function columnBands(cands, minGap) {
  const intervals = cands.map((c) => ({ left: c.left, right: c.right })).sort((a, b) => a.left - b.left);
  const bands = [];
  for (const iv of intervals) {
    const last = bands[bands.length - 1];
    if (last && iv.left - last.right <= minGap) {
      last.right = Math.max(last.right, iv.right);
    } else {
      bands.push({ left: iv.left, right: iv.right });
    }
  }
  return bands;
}
function mergeAlignmentBands(bands, rows) {
  let merged = bands;
  let changed = true;
  while (changed && merged.length > 1) {
    changed = false;
    for (let i = 0; i < merged.length - 1; i++) {
      const together = rows.some((r) => {
        let a = false;
        let b = false;
        for (const c of r.cands) {
          const idx = bandIndex(merged, c.cx);
          if (idx === i) a = true;
          else if (idx === i + 1) b = true;
        }
        return a && b;
      });
      if (together) continue;
      merged = [
        ...merged.slice(0, i),
        { left: merged[i].left, right: merged[i + 1].right },
        ...merged.slice(i + 2)
      ];
      changed = true;
      break;
    }
  }
  return merged;
}
var RULE_COLLINEAR_EPS = 0.75;
var RULE_JOIN_GAP = 2;
function ruleLines(rules, vertical) {
  const pieces = [];
  for (const r of rules) {
    if (r.width <= r.height !== vertical) continue;
    pieces.push(
      vertical ? { at: r.x + r.width / 2, from: r.y, to: r.y + r.height } : { at: r.y + r.height / 2, from: r.x, to: r.x + r.width }
    );
  }
  pieces.sort((a, b) => a.at - b.at || a.from - b.from);
  const out = [];
  for (const piece of pieces) {
    const last = out[out.length - 1];
    if (last && Math.abs(piece.at - last.at) <= RULE_COLLINEAR_EPS && piece.from <= last.to + RULE_JOIN_GAP) {
      last.to = Math.max(last.to, piece.to);
      continue;
    }
    out.push({ ...piece });
  }
  return out;
}
function pinsAcross(lines, lo, hi, minCover, atLo, atHi) {
  const span = hi - lo;
  if (span <= 0) return [];
  const hits = lines.filter(
    (l) => (
      // Running the length of the table is not enough on its own: a second
      // table further down the page has rules just as wide, and taking those
      // in wrecks the grid. The line must sit within this table's extent too.
      l.at >= atLo - RULE_EDGE_MARGIN_PT && l.at <= atHi + RULE_EDGE_MARGIN_PT && (Math.min(l.to, hi) - Math.max(l.from, lo)) / span >= minCover
    )
  ).map((l) => l.at).sort((a, b) => a - b);
  const merged = [];
  for (const v of hits) {
    if (merged.length > 0 && v - merged[merged.length - 1] < 0.75) continue;
    merged.push(v);
  }
  return merged;
}
function pinsSeparate(centres, pins) {
  if (pins.length !== centres.length + 1) return false;
  const sorted = [...centres].sort((a, b) => a - b);
  for (let i = 0; i < sorted.length; i++) {
    if (sorted[i] <= pins[i] || sorted[i] >= pins[i + 1]) return false;
  }
  return true;
}
function snapAxis(edges, pins, centres, tol) {
  if (pins.length === 0) return { edges, drawn: false };
  const descending = edges[0] > edges[edges.length - 1];
  if (pinsSeparate(centres, pins)) {
    return { edges: descending ? [...pins].reverse() : pins, drawn: true };
  }
  const snapped = edges.map((e) => {
    let best = e;
    let bestDist = tol;
    for (const p of pins) {
      const d = Math.abs(p - e);
      if (d < bestDist) {
        bestDist = d;
        best = p;
      }
    }
    return best;
  });
  for (let i = 1; i < snapped.length; i++) {
    const ordered = descending ? snapped[i] < snapped[i - 1] : snapped[i] > snapped[i - 1];
    if (!ordered) return { edges, drawn: false };
  }
  return { edges: snapped, drawn: false };
}
var PIN_ROW_COVERAGE = 0.6;
var PIN_EDGE_MARGIN_FRACTION = 0.2;
function rowPins(lines, colEdges, lo, hi) {
  const cols = colEdges.length - 1;
  const margin = Math.max(
    RULE_EDGE_MARGIN_PT,
    (hi - lo) * PIN_EDGE_MARGIN_FRACTION
  );
  const out = [];
  for (const line of lines) {
    if (line.at < lo - margin || line.at > hi + margin) continue;
    const covered = /* @__PURE__ */ new Set();
    for (let c = 0; c < cols; c++) {
      const width = colEdges[c + 1] - colEdges[c];
      if (width <= 0) continue;
      const overlap3 = Math.min(line.to, colEdges[c + 1]) - Math.max(line.from, colEdges[c]);
      if (overlap3 / width >= PIN_ROW_COVERAGE) covered.add(c);
    }
    if (covered.size === 0) continue;
    const near3 = out.find((p) => Math.abs(p.at - line.at) < 0.75);
    if (near3) {
      for (const c of covered) near3.cols.add(c);
    } else {
      out.push({ at: line.at, cols: covered });
    }
  }
  return out.sort((a, b) => b.at - a.at);
}
function clusterRowPins(pins) {
  if (pins.length < 2) return pins.length > 0 ? [pins] : [];
  const gaps = [];
  for (let i = 1; i < pins.length; i++) gaps.push(pins[i - 1].at - pins[i].at);
  const typical = median3(gaps.filter((g) => g > 0));
  const limit = typical > 0 ? typical * ROW_GAP_TOLERANCE : Infinity;
  const out = [[pins[0]]];
  for (let i = 1; i < pins.length; i++) {
    if (pins[i - 1].at - pins[i].at > limit) out.push([]);
    out[out.length - 1].push(pins[i]);
  }
  return out;
}
function bandByRules(cands, pins) {
  if (pins.length < 3) return null;
  const rows = [];
  for (let i = 0; i < pins.length - 1; i++) {
    const hi = pins[i].at;
    const lo = pins[i + 1].at;
    const inBand = cands.filter((c) => c.cy <= hi && c.cy >= lo);
    rows.push({
      cands: [...inBand].sort((a, b) => a.left - b.left),
      cy: (hi + lo) / 2,
      top: hi,
      bottom: lo
    });
  }
  return rows;
}
function columnPins(lines, rows, atLo, atHi) {
  const margin = Math.max(
    RULE_EDGE_MARGIN_PT,
    (atHi - atLo) * PIN_EDGE_MARGIN_FRACTION
  );
  const out = [];
  for (const line of lines) {
    if (line.at < atLo - margin) continue;
    if (line.at > atHi + margin) continue;
    const covered = /* @__PURE__ */ new Set();
    for (let r = 0; r < rows.length; r++) {
      const band = rows[r].top - rows[r].bottom;
      if (band <= 0) continue;
      const overlap3 = Math.min(line.to, rows[r].top) - Math.max(line.from, rows[r].bottom);
      if (overlap3 / band >= PIN_ROW_COVERAGE) covered.add(r);
    }
    if (covered.size === 0) continue;
    const near3 = out.find((p) => Math.abs(p.at - line.at) < 0.75);
    if (near3) {
      for (const r of covered) near3.rows.add(r);
    } else {
      out.push({ at: line.at, rows: covered });
    }
  }
  return out.sort((a, b) => a.at - b.at);
}
function rowSpans(pins, cols, row) {
  const out = [];
  let start = 0;
  for (let c = 1; c < cols; c++) {
    const pin = pins[c];
    if (pin && !pin.rows.has(row)) continue;
    out.push({ start, span: c - start });
    start = c;
  }
  out.push({ start, span: cols - start });
  return out;
}
function downSpan(pins, rows, row, start, span) {
  let reach = 1;
  while (row + reach < rows) {
    const pin = pins[row + reach];
    if (!pin) break;
    let dividesAll = true;
    for (let c = start; c < start + span; c++) {
      if (!pin.cols.has(c)) dividesAll = false;
    }
    if (dividesAll) break;
    reach++;
  }
  return reach;
}
function edgeIndex(edges, x) {
  const descending = edges[0] > edges[edges.length - 1];
  for (let i = 0; i < edges.length - 1; i++) {
    const lo = descending ? edges[i + 1] : edges[i];
    const hi = descending ? edges[i] : edges[i + 1];
    if (x >= lo && x <= hi) return i;
  }
  const firstMid = (edges[0] + edges[1]) / 2;
  return Math.abs(x - firstMid) <= Math.abs(x - edges[edges.length - 1]) ? 0 : edges.length - 2;
}
function bandIndex(bands, x) {
  for (let i = 0; i < bands.length; i++) {
    if (x >= bands[i].left && x <= bands[i].right) return i;
  }
  let best = 0;
  let bestDist = Infinity;
  for (let i = 0; i < bands.length; i++) {
    const centre = (bands[i].left + bands[i].right) / 2;
    const d = Math.abs(centre - x);
    if (d < bestDist) {
      bestDist = d;
      best = i;
    }
  }
  return best;
}
function trimEdgeRows(block) {
  let start = 0;
  let end = block.length;
  while (start < end && block[start].cands.length < 2) start++;
  while (end > start && block[end - 1].cands.length < 2) end--;
  return block.slice(start, end);
}
function splitBlocks(rows, minGap) {
  const gaps = [];
  for (let i = 1; i < rows.length; i++) {
    gaps.push(rows[i - 1].bottom - rows[i].top);
  }
  const typical = median3(gaps.filter((g) => g > 0));
  const maxGap = Math.max(minGap, typical * ROW_GAP_TOLERANCE);
  const blocks = [];
  let current = [];
  for (let i = 0; i < rows.length; i++) {
    if (current.length === 0) {
      current.push(rows[i]);
      continue;
    }
    const prev = current[current.length - 1];
    const gap = prev.bottom - rows[i].top;
    if (gap > maxGap) {
      blocks.push(current);
      current = [rows[i]];
    } else {
      current.push(rows[i]);
    }
  }
  if (current.length > 0) blocks.push(current);
  return blocks;
}
function ruledColumnBands(block, rules) {
  const cands = block.flatMap((row) => row.cands);
  if (cands.length === 0) return null;
  const pins = columnPins(
    ruleLines(rules, true),
    block,
    Math.min(...cands.map((c) => c.left)),
    Math.max(...cands.map((c) => c.right))
  );
  if (pins.length < 3) return null;
  const edges = pins.map((pin) => pin.at);
  const horizontal = rowPins(
    ruleLines(rules, false),
    edges,
    block[block.length - 1].bottom,
    block[0].top
  );
  const rows = [block[0].top, ...block.map((row) => row.bottom)];
  if (horizontal.length !== rows.length || horizontal.some((pin, i) => Math.abs(pin.at - rows[i]) > RULE_COLLINEAR_EPS))
    return null;
  const bands = edges.slice(0, -1).map((left, i) => ({
    left,
    right: edges[i + 1]
  }));
  if (bands.some(
    (band) => block.filter(
      (row) => row.cands.some((c) => c.cx > band.left && c.cx < band.right)
    ).length < 2
  ))
    return null;
  return bands;
}
function buildTable(block, bands, pageIndex, index, opts, rules, snapTol) {
  const cols = bands.length;
  const rows = block.length;
  if (rows < opts.minRows || cols < opts.minCols) return null;
  const colGaps = [];
  for (let i = 1; i < cols; i++)
    colGaps.push(bands[i].left - bands[i - 1].right);
  const colPad = Math.max(1, median3(colGaps) / 2);
  const derivedCols = [bands[0].left - colPad];
  for (let i = 1; i < cols; i++) {
    derivedCols.push((bands[i - 1].right + bands[i].left) / 2);
  }
  derivedCols.push(bands[cols - 1].right + colPad);
  const rowGaps = [];
  for (let i = 1; i < rows; i++)
    rowGaps.push(block[i - 1].bottom - block[i].top);
  const rowPad = Math.max(1, median3(rowGaps) / 2);
  const derivedRows = [block[0].top + rowPad];
  for (let i = 1; i < rows; i++) {
    derivedRows.push((block[i - 1].bottom + block[i].top) / 2);
  }
  derivedRows.push(block[rows - 1].bottom - rowPad);
  const pins = columnPins(
    ruleLines(rules, true),
    block,
    derivedCols[0],
    derivedCols[cols]
  );
  const snappedCols = snapAxis(
    derivedCols,
    pins.map((p) => p.at),
    bands.map((b) => (b.left + b.right) / 2),
    snapTol
  );
  const colEdges = snappedCols.edges;
  const snappedRows = snapAxis(
    derivedRows,
    pinsAcross(
      ruleLines(rules, false),
      colEdges[0],
      colEdges[cols],
      RULE_COVERAGE,
      derivedRows[rows],
      derivedRows[0]
    ),
    block.map((r) => r.cy),
    snapTol
  );
  const rowEdges = snappedRows.edges;
  const spannable = snappedCols.drawn && pins.length === cols + 1;
  const hPins = rowPins(
    ruleLines(rules, false),
    colEdges,
    rowEdges[rows],
    rowEdges[0]
  );
  const downMergeable = spannable && hPins.length === rows + 1;
  const byCol = block.map((row) => {
    const map = /* @__PURE__ */ new Map();
    for (const c of row.cands) {
      const col = edgeIndex(colEdges, c.cx);
      const list = map.get(col) ?? [];
      list.push(c.run.id);
      map.set(col, list);
    }
    return map;
  });
  const cells = [];
  const covered = /* @__PURE__ */ new Set();
  let occupiedCells = 0;
  for (let r = 0; r < rows; r++) {
    const spans = spannable ? rowSpans(pins, cols, r) : Array.from({ length: cols }, (_, col) => ({ start: col, span: 1 }));
    for (const { start, span } of spans) {
      if (covered.has(`${r},${start}`)) continue;
      const rowSpan = downMergeable ? downSpan(hPins, rows, r, start, span) : 1;
      const runIds = [];
      for (let rr = r; rr < r + rowSpan; rr++) {
        for (let col = start; col < start + span; col++) {
          runIds.push(...byCol[rr]?.get(col) ?? []);
        }
      }
      for (let rr = r; rr < r + rowSpan; rr++) {
        for (let cc = start; cc < start + span; cc++) {
          if (rr !== r || cc !== start) covered.add(`${rr},${cc}`);
        }
      }
      if (runIds.length > 0) occupiedCells++;
      cells.push({
        row: r,
        col: start,
        runIds,
        colSpan: span,
        rowSpan,
        rect: {
          x: colEdges[start],
          y: rowEdges[r + rowSpan],
          width: colEdges[start + span] - colEdges[start],
          height: rowEdges[r] - rowEdges[r + rowSpan]
        }
      });
    }
  }
  const fill = occupiedCells / cells.length;
  if (fill < 0.4) return null;
  const rowsWithMultipleCols = block.filter(
    (r) => new Set(r.cands.map((c) => edgeIndex(colEdges, c.cx))).size >= 2
  ).length;
  if (rowsWithMultipleCols < 2) return null;
  const bounds = {
    x: colEdges[0],
    y: rowEdges[rows],
    width: colEdges[cols] - colEdges[0],
    height: rowEdges[0] - rowEdges[rows]
  };
  const confidence = Math.min(
    1,
    0.5 * fill + 0.5 * (rowsWithMultipleCols / rows)
  );
  return {
    id: `p${pageIndex}-table-${index}`,
    pageIndex,
    rows,
    cols,
    colEdges,
    rowEdges,
    bounds,
    cells,
    confidence,
    synthetic: false,
    // Only adoption can tell: it needs the render modes behind the text.
    scanned: false,
    ruled: false,
    pageRuled: snappedCols.drawn && snappedRows.drawn,
    adopted: false,
    // Styles are read off the runs when the table is adopted for editing.
    columnStyles: [],
    headerStyle: null
  };
}
function detectTables(runs, pageIndex, options = {}, rules = []) {
  const opts = { ...DEFAULT_TABLE_OPTIONS, ...options };
  const cands = runs.flatMap(toCandidates);
  if (cands.length < opts.minRows * opts.minCols) return [];
  const medHeight = median3(cands.map((c) => c.height)) || 1;
  const rowTol = medHeight * opts.rowTolFactor;
  const minColGap = Math.max(3, medHeight * opts.colTolFactor);
  const maxGap = medHeight * opts.maxRowGapFactor;
  const allPins = rowPins(
    ruleLines(rules, false),
    [
      Math.min(...cands.map((c) => c.left)),
      Math.max(...cands.map((c) => c.right))
    ],
    Math.min(...cands.map((c) => c.cy)),
    Math.max(...cands.map((c) => c.cy))
  );
  const blocks = [];
  const claimed = /* @__PURE__ */ new Set();
  for (const group of clusterRowPins(allPins)) {
    if (group.length < 3) continue;
    const top = group[0].at;
    const bottom = group[group.length - 1].at;
    const inside3 = cands.filter((c) => c.cy <= top && c.cy >= bottom);
    if (inside3.length < opts.minRows * opts.minCols) continue;
    const banded = bandByRules(inside3, group);
    if (!banded) continue;
    blocks.push(banded);
    for (const c of inside3) claimed.add(c);
  }
  const loose = cands.filter((c) => !claimed.has(c));
  if (loose.length > 0) {
    blocks.push(
      ...splitBlocks(
        groupRows(loose, rowTol).filter((r) => r.cands.length >= 1),
        maxGap
      )
    );
  }
  const tables = [];
  for (const raw of blocks) {
    const block = trimEdgeRows(raw);
    const multiRunRows = block.filter((r) => r.cands.length >= 2);
    if (multiRunRows.length < opts.minRows) continue;
    const bands = ruledColumnBands(block, rules) ?? mergeAlignmentBands(
      columnBands(
        multiRunRows.flatMap((r) => r.cands),
        minColGap
      ),
      block
    );
    const table = buildTable(
      block,
      bands,
      pageIndex,
      tables.length,
      opts,
      rules,
      Math.max(4, medHeight * 1.5)
    );
    if (table) tables.push(table);
  }
  return tables;
}

// src/table-adapter.mjs
var TABLE_LIMITS = Object.freeze({ maxBytes: 25 * 1024 * 1024, maxPages: 200, maxRuns: 12e3, maxRules: 12e3, maxChars: 15e4, maxCellChars: 4e3 });
var SCHEMA = "falsify.source-tables.v1";
var issued = /* @__PURE__ */ new WeakSet();
var TableAdapterError = class extends Error {
  constructor(code) {
    super(code);
    this.name = "TableAdapterError";
    this.code = code;
  }
};
var fail2 = (code) => {
  throw new TableAdapterError(code);
};
var boxOK4 = (b) => Array.isArray(b) && b.length === 4 && b.every(Number.isFinite) && b[2] > b[0] && b[3] > b[1];
var union3 = (bs) => [Math.min(...bs.map((b) => b[0])), Math.min(...bs.map((b) => b[1])), Math.max(...bs.map((b) => b[2])), Math.max(...bs.map((b) => b[3]))];
var contains3 = (outer, inner, tol = 0) => outer[0] - tol <= inner[0] && outer[1] - tol <= inner[1] && outer[2] + tol >= inner[2] && outer[3] + tol >= inner[3];
function frozen(v) {
  if (v && typeof v === "object") {
    for (const x of Object.values(v)) frozen(x);
    Object.freeze(v);
  }
  return v;
}
async function digest(data) {
  return [...new Uint8Array(await globalThis.crypto.subtle.digest("SHA-256", data))].map((x) => x.toString(16).padStart(2, "0")).join("");
}
var id2 = async (prefix, value) => prefix + (await digest(new TextEncoder().encode(JSON.stringify(value)))).slice(0, 24);
var rect = (b) => ({ x: b[0], y: b[1], width: b[2] - b[0], height: b[3] - b[1] });
var publicBox = (r, h) => [r.x, h - r.y - r.height, r.x + r.width, h - r.y];
function validateTableInput(sourceBytes, revision) {
  if (!(sourceBytes instanceof Uint8Array) || sourceBytes.byteLength > TABLE_LIMITS.maxBytes || sourceBytes.byteLength < 5) fail2("invalid-source");
  if (typeof revision !== "string" || !revision || revision.length > 200) fail2("invalid-revision");
}
function validateTablePage(page, p) {
  if (page.pageIndex !== p || !(page.width > 0 && page.height > 0) || ![page.width, page.height].every(Number.isFinite) || page.coordinateSpace !== "top-left-page") fail2("invalid-page");
  if (!Array.isArray(page.runs) || page.runs.length > TABLE_LIMITS.maxRuns || !Array.isArray(page.rules) || page.rules.length > TABLE_LIMITS.maxRules) fail2("snapshot-limit");
}
function numericCells(table, runs) {
  const numeric = table.cells.filter((c) => c.runIds.some((rid) => /^[\s$€£¥+−\-\d.,()%±:eE/]+$/.test(runs.find((r) => r.id === rid)?.text || "") && /\d/.test(runs.find((r) => r.id === rid)?.text || ""))).length;
  return numeric;
}
function validateTableReader(sourceSha256, sha, readPages) {
  if (typeof sourceSha256 !== "string" || sha !== sourceSha256) fail2("stale-source");
  if (readPages !== void 0 && typeof readPages !== "function") fail2("invalid-reader");
}
function makePageModel(page, p, runs) {
  if (page.chars && (!Array.isArray(page.chars) || page.chars.length > TABLE_LIMITS.maxChars)) fail2("character-limit");
  const pm = { pageIndex: p, width: page.width, height: page.height, rotation: page.rotation, runs, chars: page.chars?.map((c) => ({ c: c.c, bbox: [...c.bbox], lineId: c.lineId })) ?? null };
  if (pm.chars && pm.chars.some((c) => typeof c.c !== "string" || !boxOK4(c.bbox) || !Number.isInteger(c.lineId))) fail2("invalid-characters");
  return pm;
}
function credibleTable(table, numeric) {
  return !(!table.pageRuled && (table.rows < 3 || numeric < 2));
}
async function detectSourceTables({ sourceBytes, sourceSha256, revision, mupdf: mupdf7, readPages } = {}) {
  validateTableInput(sourceBytes, revision);
  const bytes = sourceBytes.slice(), sha = await digest(bytes);
  validateTableReader(sourceSha256, sha, readPages);
  const pages = await (readPages ? readPages(bytes) : readMuPdfTablePages(bytes, mupdf7));
  if (await digest(bytes) !== sha) fail2("reader-mutated-source");
  if (!Array.isArray(pages) || !pages.length || pages.length > TABLE_LIMITS.maxPages) fail2("page-limit");
  const tables = [], pageModels = [];
  let charsTotal = 0;
  for (let p = 0; p < pages.length; p++) {
    let normalizeRun = function(r) {
      if (typeof r.id !== "string" || !r.id || seen.has(r.id) || typeof r.text !== "string" || !boxOK4(r.bbox) || !contains3([0, 0, page.width, page.height], r.bbox, 0.1)) fail2("invalid-run");
      seen.add(r.id);
      charsTotal += r.text.length;
      if (charsTotal > TABLE_LIMITS.maxChars) fail2("character-limit");
      return { id: r.id, text: r.text, bbox: [...r.bbox], horizontal: r.horizontal !== false };
    };
    const page = pages[p];
    validateTablePage(page, p);
    const seen = /* @__PURE__ */ new Set();
    const runs = page.runs.map(normalizeRun);
    const rules = page.rules.map((r) => {
      if (!boxOK4(r.bbox)) fail2("invalid-rule");
      return rect([r.bbox[0], page.height - r.bbox[3], r.bbox[2], page.height - r.bbox[1]]);
    });
    const pm = makePageModel(page, p, runs);
    pageModels.push(pm);
    if (page.rotation !== 0) continue;
    const candidates = detectTables(runs.map((r) => ({ id: r.id, text: r.text, bounds: rect([r.bbox[0], page.height - r.bbox[3], r.bbox[2], page.height - r.bbox[1]]), locked: !r.horizontal })), p, {}, rules);
    for (const table of candidates) {
      const numeric = numericCells(table, runs);
      if (!credibleTable(table, numeric)) continue;
      const bbox = publicBox(table.bounds, page.height), tableId = await id2("tbl-", [sha, revision, p, bbox, table.rowEdges, table.colEdges]);
      const cells = [];
      for (const cell of table.cells) {
        const bbox2 = publicBox(cell.rect, page.height), cellId = await id2("cell-", [sha, revision, p, tableId, cell.row, cell.col, bbox2, cell.runIds]);
        cells.push({ id: cellId, row: cell.row, col: cell.col, rowSpan: cell.rowSpan, colSpan: cell.colSpan, bbox: bbox2, runIds: [...cell.runIds] });
      }
      tables.push({ id: tableId, pageIndex: p, bbox, rows: table.rows, cols: table.cols, ruled: table.pageRuled, confidence: table.confidence, cells });
    }
  }
  const model = frozen({ schema: SCHEMA, authority: "structure-hint", sourceBinding: readPages ? "verified-bytes-reader-adapter" : "mupdf-source-read", sourceSha256: sha, revision, coordinateSpace: "top-left-page", tables, pages: pageModels });
  issued.add(model);
  return model;
}
function readMuPdfTablePages(bytes, mupdf7) {
  if (!mupdf7?.Document || !mupdf7?.Device) fail2("reader-unavailable");
  let doc;
  const pages = [];
  try {
    doc = mupdf7.Document.openDocument(bytes, "application/pdf").asPDF();
    if (!doc || doc.needsPassword()) fail2("unsupported-document");
    if (doc.countPages() > TABLE_LIMITS.maxPages) fail2("page-limit");
    for (let p = 0; p < doc.countPages(); p++) {
      const page = doc.loadPage(p), runs = [], chars = [], rules = [];
      let st, dev;
      try {
        const bounds = page.getBounds(), width = bounds[2] - bounds[0], height = bounds[3] - bounds[1];
        const object = page.getObject(), rotation = object.getInheritable("Rotate").asNumber() || 0;
        if (bounds[0] !== 0 || bounds[1] !== 0) fail2("unsupported-page-origin");
        let lineChars = [], horizontal = true, lineId = -1, lastY = null;
        const transform = page.getTransform();
        const finish = () => {
          if (!lineChars.length) return;
          let start = 0;
          for (let i = 1; i <= lineChars.length; i++) {
            const a = lineChars[i - 1], b = lineChars[i];
            if (!b || b.bbox[0] - a.bbox[2] > Math.max(3, a.size * 1.5)) {
              const group = lineChars.slice(start, i);
              while (group.length && !group[0].c.trim()) group.shift();
              while (group.length && !group.at(-1).c.trim()) group.pop();
              if (group.length) runs.push({ id: `p${p}-run${runs.length}`, text: group.map((c) => c.c).join(""), bbox: union3(group.map((c) => c.bbox)), horizontal });
              start = i;
            }
          }
          lineChars = [];
        };
        st = page.toStructuredText("preserve-whitespace,preserve-images");
        st.walk({ beginLine(_b, wmode, direction) {
          finish();
          horizontal = wmode === 0 && Math.abs(direction[1]) < 0.01 && direction[0] > 0;
        }, onChar(c, origin, _font, size, quad) {
          const bbox = [Math.min(quad[0], quad[2], quad[4], quad[6]), Math.min(quad[1], quad[3], quad[5], quad[7]), Math.max(quad[0], quad[2], quad[4], quad[6]), Math.max(quad[1], quad[3], quad[5], quad[7])];
          const y = transform[1] * origin[0] + transform[3] * origin[1] + transform[5];
          if (lastY === null || Math.abs(y - lastY) > 1.25) {
            lineId++;
            lastY = y;
          }
          if (boxOK4(bbox)) {
            const item = { c, bbox, lineId, size };
            chars.push(item);
            lineChars.push(item);
          }
          if (chars.length > TABLE_LIMITS.maxChars) fail2("character-limit");
        }, endLine() {
          finish();
        } });
        finish();
        dev = new mupdf7.Device({ strokePath(path, stroke, ctm, _cs, _color, alpha) {
          if (alpha !== 1) return;
          let current = null, first = null;
          const point = (x, y) => [ctm[0] * x + ctm[2] * y + ctm[4], ctm[1] * x + ctm[3] * y + ctm[5]];
          const segment = (next) => {
            if (current) {
              const dx = Math.abs(next[0] - current[0]), dy = Math.abs(next[1] - current[1]), t = Math.max(0.1, stroke.getLineWidth() * Math.hypot(ctm[0], ctm[1]));
              if (dx < 0.1 && dy > 2 || dy < 0.1 && dx > 2) rules.push({ bbox: [Math.min(current[0], next[0]) - t / 2, Math.min(current[1], next[1]) - t / 2, Math.max(current[0], next[0]) + t / 2, Math.max(current[1], next[1]) + t / 2] });
            }
            current = next;
            if (rules.length > TABLE_LIMITS.maxRules) fail2("rule-limit");
          };
          path.walk({ moveTo(x, y) {
            current = first = point(x, y);
          }, lineTo(x, y) {
            segment(point(x, y));
          }, curveTo() {
            current = null;
          }, closePath() {
            if (first) segment(first);
          } });
        } });
        page.run(dev, [1, 0, 0, 1, 0, 0]);
        dev.close();
        pages.push({ pageIndex: p, width, height, rotation, coordinateSpace: "top-left-page", runs, rules, chars });
      } finally {
        dev?.destroy();
        st?.destroy();
        page.destroy();
      }
    }
    return pages;
  } finally {
    doc?.destroy();
  }
}

// src/paper-recompose.mjs
var abort5 = (signal) => {
  if (signal?.aborted) throw new DOMException("Recomposition cancelled", "AbortError");
};
var fail3 = (code, message, details = {}) => {
  const e = new Error(message);
  e.code = code;
  e.details = details;
  throw e;
};
var box4 = (b) => Array.isArray(b) && b.length === 4 && b.every(Number.isFinite) && b[0] < b[2] && b[1] < b[3];
var overlaps4 = (a, b) => a[0] < b[2] && b[0] < a[2] && a[1] < b[3] && b[1] < a[3];
function attachStructuredTables(document, flow, tables) {
  const blocks = new Map([...document.blocks, ...flow.fragments || []].map((b) => [b.id, b]));
  for (const table of tables) {
    if (!table.ruled || table.cells.length !== table.rows * table.cols || table.cells.some((c) => c.rowSpan !== 1 || c.colSpan !== 1)) continue;
    if (document.assets.some((a) => a.source?.pageIndex === table.pageIndex && box4(a.source.bbox) && overlaps4(a.source.bbox, table.bbox))) continue;
    const cells = table.cells.slice().sort((a, b) => a.row - b.row || a.col - b.col), owned = [];
    let valid3 = true;
    for (const cell of cells) {
      const matches = flow.items.filter((item2) => item2.source?.pageIndex === table.pageIndex && item2.blockIds?.length === 1 && item2.kind === "paragraph" && !item2.inline && (() => {
        const b = blocks.get(item2.blockIds[0]), q = b?.source?.bbox;
        return box4(q) && q[0] >= cell.bbox[0] - 0.2 && q[1] >= cell.bbox[1] - 0.2 && q[2] <= cell.bbox[2] + 0.2 && q[3] <= cell.bbox[3] + 0.2;
      })());
      if (matches.length !== 1 || owned.includes(matches[0])) {
        valid3 = false;
        break;
      }
      owned.push(matches[0]);
    }
    if (!valid3) continue;
    const indices = owned.map((i) => flow.items.indexOf(i)).sort((a, b) => a - b);
    if (indices.some((n, i) => n !== indices[0] + i) || flow.items.some((i) => !owned.includes(i) && i.source?.pageIndex === table.pageIndex && box4(i.source.bbox) && overlaps4(i.source.bbox, table.bbox))) continue;
    const first = flow.items[indices[0]], item = { ...first, id: `table-${table.id}`, kind: "table", source: { pageIndex: table.pageIndex, bbox: [...table.bbox] }, blockIds: owned.map((i) => i.blockIds[0]), table: { rows: table.rows, cols: table.cols, ruled: true, cells: cells.map((c, i) => ({ row: c.row, col: c.col, blockIds: [owned[i].blockIds[0]] })) } };
    flow.items.splice(indices[0], indices.length, item);
  }
  return flow;
}
function needsWrapSpace(boundaries, i, b, visibleWrap) {
  return boundaries.has(i) && i > 0 && !/\s/u.test(b.text[i - 1]) && !/\s/u.test(b.text[i]) && (visibleWrap || b.text[i - 1] !== "-") && !(b.text[i - 1] === "\u2212" && /[0-9]/u.test(b.text[i]));
}
function pageStreams(document, flow, visibleWrap = false) {
  const lookup = new Map([...document.blocks, ...flow.fragments || []].map((b) => [b.id, b]));
  const streams = /* @__PURE__ */ new Map();
  function appendItem(item) {
    if (item.kind === "asset") return;
    const blocks = (item.blockIds || []).map((id3) => lookup.get(id3)).filter((b) => b?.text);
    function appendBlock(index, b) {
      const p = b.source.pageIndex, s = streams.get(p) || { chars: [] };
      streams.set(p, s);
      if (s.chars.length) {
        const sep = index && item.inline ? item.joiners[index - 1] : " ";
        for (const ch of sep) s.chars.push({ ch, source: null });
      }
      const boundaries = new Set((b.source.lines || []).slice(1).map((l) => l.range.start - b.source.range.start));
      const spaces = new Set(b.source.wordSpaceOffsets || []);
      function appendCharacter(i) {
        if (needsWrapSpace(boundaries, i, b, visibleWrap)) s.chars.push({ ch: " ", source: null });
        const offset = b.source.range.start + i;
        const parent = lookup.get(b.parentBlockId || b.id), parentIndex = offset - (parent?.source?.range?.start ?? offset);
        if (spaces.has(offset) && parentIndex > 0 && !/\s/u.test(parent.text[parentIndex - 1]) && !/\s/u.test(b.text[i])) s.chars.push({ ch: " ", source: null });
        const character = (b.source.characters || []).find((c) => c.start <= offset && c.end > offset);
        s.chars.push({ ch: b.text[i], source: { blockId: b.parentBlockId || b.id, start: offset, end: offset + 1, bbox: character?.bbox || null, fragmentId: b.id } });
      }
      for (let i = 0; i < b.text.length; i++) appendCharacter(i);
    }
    for (const [index, b] of blocks.entries()) appendBlock(index, b);
  }
  for (const item of flow.items) appendItem(item);
  for (const s of streams.values()) {
    s.text = "";
    s.map = [];
    for (const entry of s.chars) {
      if (/\s/u.test(entry.ch)) {
        if (s.text.endsWith(" ")) {
          s.map.at(-1).push(entry.source);
          continue;
        }
        s.text += " ";
        s.map.push([entry.source]);
      } else {
        s.text += entry.ch;
        s.map.push([entry.source]);
      }
    }
  }
  return streams;
}
function explicitInventory(flow, lookup) {
  const units = [], assetRanges = [];
  for (const item of flow.items) {
    if (item.kind === "asset") {
      for (const id3 of item.blockIds || []) {
        const b = lookup.get(id3);
        if (b?.source?.range) assetRanges.push({ blockId: b.parentBlockId || b.id, ...b.source.range });
      }
      units.push(null);
      continue;
    }
    for (const id3 of item.blockIds || []) {
      const b = lookup.get(id3);
      if (!b?.text || !b.source?.range) continue;
      for (let offset = b.source.range.start; offset < b.source.range.end; offset++) units.push({ blockId: b.parentBlockId || b.id, pageIndex: b.source.pageIndex, offset });
    }
  }
  return { units, assetRanges };
}
function validateExplicitOwnership(parts, units, bad) {
  const selected = parts.flatMap((p) => Array.from({ length: p.end - p.start }, (_, i) => ({ blockId: p.blockId, pageIndex: p.pageIndex, offset: p.start + i })));
  const same2 = (a, b) => a && a.blockId === b.blockId && a.pageIndex === b.pageIndex && a.offset === b.offset;
  const counts = /* @__PURE__ */ new Map();
  for (const u of units) if (u) {
    const key = JSON.stringify([u.blockId, u.pageIndex, u.offset]);
    counts.set(key, (counts.get(key) || 0) + 1);
  }
  if (selected.some((u) => counts.get(JSON.stringify([u.blockId, u.pageIndex, u.offset])) !== 1)) bad("Explicit source units must have unique flow ownership.", "AMBIGUOUS_EXPLICIT");
  let hits = 0;
  for (let i = 0; i <= units.length - selected.length; i++) if (selected.every((u, j) => same2(units[i + j], u))) hits++;
  if (hits !== 1) bad("Explicit parts must select one contiguous, uniquely owned text range in flow order.", hits ? "AMBIGUOUS_EXPLICIT" : "INVALID_EXPLICIT");
}
function explicitParts(document, flow, edit, selection, index) {
  const bad = (message, code = "INVALID_EXPLICIT") => fail3("source-binding", message, { index, id: edit.id, code });
  if (typeof selection.sourceSha256 !== "string" || selection.sourceSha256 !== document.sourceSha256) fail3("stale-source", "Explicit selection source hash mismatch.", { index, id: edit.id });
  if (!Array.isArray(selection.parts) || !selection.parts.length) bad("Explicit selection requires parts.");
  const blocks = new Map(document.blocks.map((b) => [b.id, b]));
  const lookup = new Map([...document.blocks, ...flow.fragments || []].map((b) => [b.id, b]));
  const { units, assetRanges } = explicitInventory(flow, lookup);
  function validatePart(p) {
    const b = blocks.get(p?.blockId), r = b?.source?.range;
    if (!b || !r || p.pageIndex !== edit.pageIndex || b.source.pageIndex !== p.pageIndex || !Number.isInteger(p.start) || !Number.isInteger(p.end) || p.start < r.start || p.end > r.end || p.start >= p.end || typeof p.before !== "string" || b.text.slice(p.start - r.start, p.end - r.start) !== p.before) bad("Explicit part does not match its native source.");
    const splitsScalar = (offset) => offset > 0 && offset < b.text.length && /[\uD800-\uDBFF]/u.test(b.text[offset - 1]) && /[\uDC00-\uDFFF]/u.test(b.text[offset]);
    if (splitsScalar(p.start - r.start) || splitsScalar(p.end - r.start)) bad("Explicit part splits a Unicode scalar.");
    if (assetRanges.some((a) => a.blockId === p.blockId && p.start < a.end && p.end > a.start)) bad("Explicit selection includes asset-owned text.");
    return { blockId: p.blockId, pageIndex: p.pageIndex, start: p.start, end: p.end, before: p.before };
  }
  const parts = selection.parts.map(validatePart);
  validateExplicitOwnership(parts, units, bad);
  return parts;
}
function invalidSelectionIdentity(selection, byId, byIndex, length) {
  return selection.id != null && byId === void 0 || byIndex != null && (!Number.isInteger(byIndex) || byIndex < 0 || byIndex >= length) || byId != null && byIndex != null && byId !== byIndex;
}
function bindEdits(document, flow, edits, explicit = []) {
  const streams = pageStreams(document, flow), wrapped = pageStreams(document, flow, true), blocks = new Map(document.blocks.map((b) => [b.id, b]));
  const bindings = [], changes = [], used = /* @__PURE__ */ new Map(), selections = /* @__PURE__ */ new Map(), ids = /* @__PURE__ */ new Map();
  for (const [index, e] of edits.entries()) if (e?.id != null) {
    if (typeof e.id !== "string" || !e.id || ids.has(e.id)) fail3("invalid-edit", "Edit IDs must be unique nonempty strings.", { index, id: e.id });
    ids.set(e.id, index);
  }
  indexExplicitSelections();
  function indexExplicitSelections() {
    if (!Array.isArray(explicit)) fail3("source-binding", "Explicit bindings must be an array.", { code: "INVALID_EXPLICIT" });
    for (const selection of explicit) {
      if (!selection || selection.id == null && selection.index == null) fail3("source-binding", "Explicit binding requires an edit id or index.", { code: "INVALID_EXPLICIT" });
      const byId = selection.id == null ? null : ids.get(selection.id), byIndex = selection.index == null ? null : selection.index;
      if (invalidSelectionIdentity(selection, byId, byIndex, edits.length)) fail3("source-binding", "Explicit binding identifies an unknown or inconsistent edit.", { code: "INVALID_EXPLICIT" });
      const target = byId ?? byIndex;
      if (selections.has(target)) fail3("source-binding", "Duplicate explicit binding.", { index: target, code: "INVALID_EXPLICIT" });
      selections.set(target, selection);
    }
  }
  function matchQuote(e, index) {
    const needle = e.before.replace(/\s+/gu, " "), hits = [];
    const variants = /-[^\S\r\n]*[\r\n]/u.test(e.before) ? [streams, wrapped] : [streams];
    function inspectHit(stream, at) {
      const refs = [];
      for (let pos = at; pos < at + needle.length; pos++) {
        refs.push(...stream.map[pos]);
      }
      const selected = refs.filter(Boolean);
      refs.splice(0, refs.length, ...selected);
      if (!refs.length) return;
      const segmentKnown = blocks.has(e.segmentId) || (flow.fragments || []).some((f) => f.id === e.segmentId);
      if (segmentKnown && !refs.some((r) => r.blockId === e.segmentId || r.fragmentId === e.segmentId)) return;
      const geometry = e.anchor?.bbox;
      if (box4(geometry) && !refs.some((r) => box4(r.bbox) && overlaps4(geometry, r.bbox))) return;
      if (!hits.some((hit) => JSON.stringify(hit.map((r) => [r.blockId, r.start, r.end])) === JSON.stringify(refs.map((r) => [r.blockId, r.start, r.end])))) hits.push(refs);
    }
    for (const variant of variants) {
      const stream = variant.get(e.pageIndex);
      if (stream) for (let at = stream.text.indexOf(needle); at >= 0; at = stream.text.indexOf(needle, at + 1)) {
        inspectHit(stream, at);
      }
    }
    if (hits.length !== 1) fail3("source-binding", hits.length ? "Source quote is ambiguous." : "Source quote was not found.", { index, id: e.id, pageIndex: e.pageIndex, code: hits.length ? "AMBIGUOUS_MATCH" : "NO_MATCH", hits: hits.length });
    const parts = [];
    for (const r of hits[0]) {
      const last = parts.at(-1);
      if (last && last.blockId === r.blockId && last.end === r.start) last.end = r.end;
      else if (!last || last.blockId !== r.blockId || last.end !== r.end) parts.push({ blockId: r.blockId, pageIndex: e.pageIndex, start: r.start, end: r.end });
    }
    return parts;
  }
  function bindEdit(index, e) {
    if (e?.enabled === false) return;
    if (!Number.isInteger(e.pageIndex) || typeof e.before !== "string" || !e.before.trim() || typeof e.after !== "string") fail3("invalid-edit", "Edit requires pageIndex, Before and After.", { index, id: e.id });
    const selection = selections.get(index);
    let parts;
    if (selection) parts = explicitParts(document, flow, e, selection, index);
    else {
      parts = matchQuote(e, index);
    }
    function bindPart(i, p) {
      const b = blocks.get(p.blockId);
      if (!b || !b.source.range) fail3("source-binding", "Source block is unavailable.", { index, id: e.id });
      const before = b.text.slice(p.start - b.source.range.start, p.end - b.source.range.start);
      if (!before || before.length !== p.end - p.start) fail3("source-binding", "Source range is invalid.", { index, id: e.id });
      const prior = used.get(p.blockId) || [];
      if (prior.some((x) => p.start < x.end && p.end > x.start)) fail3("source-binding", "Selected edits overlap.", { index, id: e.id, code: "OVERLAP" });
      prior.push(p);
      used.set(p.blockId, prior);
      p.before = before;
      changes.push({ ...p, after: i === 0 ? e.after : "" });
    }
    for (const [i, p] of parts.entries()) bindPart(i, p);
    bindings.push({ id: e.id || `edit-${index}`, matchMethod: selection ? "explicit-source" : "quote", pageIndex: e.pageIndex, segmentId: e.segmentId ?? null, before: e.before, after: e.after, request: structuredClone(e), sourceBefore: parts.map((p) => p.before).join(""), parts });
  }
  for (const [index, e] of edits.entries()) bindEdit(index, e);
  return { bindings, changes };
}
var issueCounts = (result) => {
  const counts = {};
  for (const issue of result.verification.checkReport?.layoutQuality?.issues || []) counts[issue.type] = (counts[issue.type] || 0) + 1;
  for (const finding of result.verification.checkReport?.findings || []) if (finding.code === "text-outside-page") counts[finding.code] = (counts[finding.code] || 0) + 1;
  return counts;
};
var attemptSummary = (result) => ({ placement: result.enginePlan.figurePlacement, content: result.verification.outputTextCheck, layout: result.verification.checkReport?.layoutQuality?.status || "unavailable", issues: issueCounts(result) });
function candidateIsEligible(candidate, b, report) {
  if (!["pass", "normalized"].includes(b.outputTextCheck) || report?.readable !== true || report.checks?.independent?.status !== "declared") return false;
  if (b.coverage?.status !== "covered" || b.sourceGlyphs?.unavailable?.length || b.assetFindings?.length) return false;
  if (report.checks?.furniture?.status === "finding" || b.furniture?.templates?.length && report.checks?.furniture?.status !== "checked") return false;
  if (candidate.warnings.some((w) => w.startsWith("Source assets and non-text"))) return false;
  if (report.checks?.bounds?.status !== "checked" || report.layoutQuality?.status === "unavailable" || !report.layoutQuality) return false;
  return true;
}
function repairIsBetter(first, candidate) {
  const a = first.verification, b = candidate.verification, report = b.checkReport;
  if (!candidateIsEligible(candidate, b, report)) return false;
  const before = issueCounts(first), after = issueCounts(candidate);
  if (Object.keys(after).some((type) => after[type] > (before[type] || 0))) return false;
  return !["pass", "normalized"].includes(a.outputTextCheck) || Object.keys(before).some((type) => (after[type] || 0) < before[type]);
}
function validateSelectedTables(edits, flow) {
  for (const edit of edits.filter((e) => e?.enabled !== false && String(e?.segmentId || "").startsWith("table:"))) {
    const matching = flow.items.filter((i) => i.kind === "table" && i.source.pageIndex === edit.pageIndex && box4(edit.anchor?.bbox) && overlaps4(i.source.bbox, edit.anchor.bbox));
    if (matching.length !== 1) fail3("table-structure-unavailable", "The selected table cannot be recomposed with verified cell ownership.", { id: edit.id ?? null, pageIndex: edit.pageIndex });
  }
}
function collectCaptureRegions(flow, document) {
  const regions = (flow.regions || []).map((r) => structuredClone(r));
  const ids = new Set(regions.map((r) => r.id));
  for (const item of flow.items.filter((i) => i.kind === "asset" && !i.renderAssetId)) {
    const p = document.pages[item.source.pageIndex], b = item.source.bbox;
    if (!p || !box4(b)) continue;
    const clipped = [Math.max(0, b[0]), Math.max(0, b[1]), Math.min(p.width, b[2]), Math.min(p.height, b[3])];
    if (!box4(clipped)) continue;
    const id3 = `capture-${item.id}`;
    if (ids.has(id3)) fail3("invalid", "Duplicate capture ID.");
    ids.add(id3);
    item.source.bbox = clipped;
    item.renderAssetId = id3;
    regions.push({ id: id3, pageIndex: item.source.pageIndex, bbox: clipped, blockIds: [...item.blockIds || []], assetIds: [...item.assetIds || []] });
  }
  return regions;
}
function validateEditSnapshot(snapshot) {
  if (!snapshot || !Array.isArray(snapshot.edits) || snapshot.schema && snapshot.schema !== "falsify.paper-edits.v1") fail3("invalid", "Expected edit array or paper edit snapshot.");
}
function prepareInput(request, options) {
  const layoutMode = request.layoutMode;
  if (layoutMode !== void 0 && layoutMode !== "measured-continuous") fail3("invalid", "Unknown layout mode");
  const candidates = (options.fonts || []).map((f) => ({ ...f, bytes: f.bytes instanceof Uint8Array ? Uint8Array.from(f.bytes) : f.bytes instanceof ArrayBuffer ? f.bytes.slice(0) : f.bytes }));
  const snapshot = Array.isArray(request.edits) ? { edits: request.edits } : request.edits;
  validateEditSnapshot(snapshot);
  const edits = structuredClone(snapshot.edits), explicit = structuredClone(request.bindings ?? []), revision = snapshot.revision ?? request.revision ?? null;
  const hash2 = request.fileHash || snapshot.fileHash;
  if (request.fileHash && snapshot.fileHash && request.fileHash.toLowerCase() !== snapshot.fileHash.toLowerCase()) fail3("stale-source", "Request and snapshot hashes differ.");
  return { layoutMode, candidates, edits, explicit, revision, hash: hash2 };
}
async function prepare(request = {}, options = {}) {
  const signal = request.signal;
  abort5(signal);
  const { layoutMode, candidates, edits, explicit, revision, hash: hash2 } = prepareInput(request, options);
  const input = request.file;
  const bytes = input instanceof Uint8Array ? Uint8Array.from(input) : input?.bytes instanceof Uint8Array ? Uint8Array.from(input.bytes) : typeof input?.arrayBuffer === "function" ? new Uint8Array(await input.arrayBuffer()).slice() : null;
  abort5(signal);
  if (!bytes?.length) fail3("invalid", "Source PDF is required.");
  const observed = await readDocument({ file: bytes, fileHash: hash2, signal });
  abort5(signal);
  const spacing = await recoverSourceSpaces({ bytes, document: observed, pdfjs: options.pdfjs, signal });
  const document = spacing.document;
  abort5(signal);
  const inventory = await readSourceAssets({ bytes, document, signal });
  abort5(signal);
  const links = await readSourceLinks({ bytes, document, signal });
  abort5(signal);
  const flow = buildPaperFlow(document, { drawings: inventory.drawings, links });
  const { bindings, changes } = bindEdits(document, flow, edits, explicit);
  const tableModel = await detectSourceTables({ sourceBytes: bytes, sourceSha256: document.sourceSha256, revision: "recomposition", mupdf: mupdf5 });
  abort5(signal);
  attachStructuredTables(document, flow, tableModel.tables);
  validateSelectedTables(edits, flow);
  const regions = collectCaptureRegions(flow, document);
  const captured = await readSourceAssets({ bytes, document: { ...document, blocks: [...document.blocks, ...flow.fragments || []] }, regions, signal });
  abort5(signal);
  const fontPlan = await createFontPlan({ text: document.blocks.map((b) => b.text || "").join("\n") + edits.filter((e) => e?.enabled !== false).map((e) => e.after).join("\n"), fonts: candidates }, { mupdf: options.mupdf });
  abort5(signal);
  const composeOptions = { compile: options.compile, fonts: fontPlan, outputCheck: async (args) => {
    if (!options.pdfjs?.getDocument || !options.mupdf?.Document) return checkRecomposition({ ...args, pdfjs: options.pdfjs, mupdf: options.mupdf, exporter: "Typst" });
    const outputFlow = args.flow || flow;
    const assets = resolveOutputAssetSpans({ bytes: args.bytes, mupdf: options.mupdf, flow: outputFlow, blockSpans: args.blockSpans });
    const { profile, evidence } = buildOutputProfile({ bytes: args.bytes, mupdf: options.mupdf, document: args.document || { ...document, blocks: [...document.blocks, ...flow.fragments || []] }, flow: outputFlow, expectedBlocks: args.expectedBlocks, fontPlan, assetSpans: assets.spans });
    const floatingCaptionBlockIds = profile.captions.map((c) => c.id);
    const flowExpectations = layoutMode === "measured-continuous" && floatingCaptionBlockIds.length ? { floatingCaptionBlockIds } : void 0;
    const report = await checkRecomposition({ ...args, flowExpectations, layoutProfile: { ...args.layoutProfile, ...profile }, pdfjs: options.pdfjs, mupdf: options.mupdf, exporter: "Typst" });
    return { ...report, outputProfileEvidence: { ...evidence, assets: assets.evidence } };
  } };
  const compose = (figurePlacement) => composeDocument({ document, sourceBytes: bytes, flow, assets: captured, links, edits: changes, signal, runningFurniture: options.runningFurniture === true, layoutMode, figurePlacement }, composeOptions);
  const first = await compose("float");
  abort5(signal);
  let result = first, attempts = [attemptSummary(first)], selectedAttempt = 1;
  if (first.enginePlan.actual === "measured-continuous" && (!["pass", "normalized"].includes(first.verification.outputTextCheck) || Object.keys(issueCounts(first)).length)) {
    try {
      const second = await compose("page");
      abort5(signal);
      attempts.push(attemptSummary(second));
      if (repairIsBetter(first, second)) {
        result = second;
        selectedAttempt = 2;
      }
    } catch (error2) {
      abort5(signal);
      if (error2?.name === "AbortError") throw error2;
      attempts.push({ placement: "page", status: "failed" });
    }
  }
  const actual = new Uint8Array(await result.file.arrayBuffer());
  abort5(signal);
  if (hex(actual) !== result.sha256) fail3("output-hash", "Output bytes do not match their hash.");
  return { ...result, repair: { attempts, selectedAttempt }, revision, bindings, sourceLinks: links, sourceBinding: { spacing: spacing.evidence, sourceSha256: document.sourceSha256, editCount: bindings.length, partCount: changes.length }, sourceAssets: { regions: regions.length, diagnostics: captured.diagnostics } };
}

// src/paper-typst.mjs
function queryLayoutMetadata(world) {
  let blockMap = null, blockEnds = null, blockSpans = null, furnitureMap = null, furnitureLayout = null, queryError = null;
  try {
    blockMap = JSON.parse(world.query(0, "<paper-block>", "value"));
  } catch (error2) {
    queryError = String(error2?.message || error2);
  }
  try {
    blockEnds = JSON.parse(world.query(0, "<paper-block-end>", "value"));
  } catch (error2) {
    queryError ||= String(error2?.message || error2);
  }
  if (Array.isArray(blockMap) && Array.isArray(blockEnds)) blockSpans = blockMap.map((start) => {
    const end = blockEnds.find((x) => x.id === start.id);
    return { id: start.id, sourcePage: start.sourcePage, start, end: end || null };
  });
  try {
    furnitureMap = JSON.parse(world.query(0, "<paper-furniture>", "value"));
  } catch (error2) {
    queryError ||= String(error2?.message || error2);
  }
  try {
    furnitureLayout = JSON.parse(world.query(0, "<paper-furniture-layout>", "value"));
  } catch (error2) {
    queryError ||= String(error2?.message || error2);
  }
  return { blockMap, blockSpans, furnitureMap, furnitureLayout, queryError };
}
function createTypstCompile({ createTypstCompiler, createTypstFontBuilder, loadFonts, getModule, getWrapper }) {
  return async ({ source, files = {}, fonts = {}, signal }) => {
    const abort6 = () => {
      if (signal?.aborted) throw new DOMException("Composition cancelled", "AbortError");
    };
    const options = { getModule, getWrapper }, compiler = createTypstCompiler(), builder = createTypstFontBuilder();
    let resolver, world;
    try {
      abort6();
      await compiler.init({ ...options, beforeBuild: [loadFonts([], { assets: false })] });
      abort6();
      await builder.init(options);
      abort6();
      for (const candidate of fonts.candidates || []) {
        const bytes2 = candidate.getBytes?.();
        if (bytes2) await builder.addFontData(bytes2);
      }
      const rawBuilder = builder.fontBuilder;
      builder.fontBuilder = null;
      resolver = await rawBuilder.build();
      abort6();
      compiler.setFonts(resolver);
      compiler.addSource("/main.typ", source);
      for (const [path, bytes2] of Object.entries(files)) compiler.mapShadow("/" + path, bytes2);
      world = compiler.compiler.snapshot(void 0, "/main.typ", void 0);
      const result = world.get_artifact(1, 3);
      abort6();
      const bytes = result instanceof Uint8Array ? result : result?.result;
      if (!(bytes instanceof Uint8Array)) throw new Error("Typst PDF compilation failed: " + JSON.stringify(result));
      return { bytes, ...queryLayoutMetadata(world) };
    } finally {
      world?.free();
      try {
        compiler.resetShadow?.();
      } finally {
        compiler.compiler?.free();
        resolver?.free();
        builder.fontBuilder?.free();
      }
    }
  };
}

// src/paper-recompose-worker.mjs
init_paragraph_pdf_crypto();
import * as mupdf6 from "./browser-pdf-vendor/mupdf.js";
var fail4 = (code, message) => {
  const e = new Error(message);
  e.code = code;
  throw e;
};
var digest2 = async (bytes) => Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)), (x) => x.toString(16).padStart(2, "0")).join("");
var hashOK = (x) => typeof x === "string" && /^[a-f0-9]{64}$/i.test(x);
function resolveAsset(path, manifestURL) {
  if (typeof path !== "string" || !path || path.includes("\\") || /%2f|%5c|%2e/i.test(path)) fail4("asset-path", "Invalid bundled asset path");
  const base = new URL(".", manifestURL), url = new URL(path, base);
  if (url.origin !== base.origin || !url.pathname.startsWith(base.pathname) || url.search || url.hash || url.username || url.password) fail4("asset-path", "Asset escapes the bundled vendor directory");
  return url.href;
}
async function loadAssets(manifestURL, fetcher = fetch) {
  const manifest = new URL(manifestURL), base = new URL("../", manifest);
  const response = await fetcher(manifest.href, { credentials: "omit", redirect: "error" });
  if (!response.ok) fail4("asset-load", "Cannot load recomposition manifest");
  const m = await response.json();
  if (m?.version !== "falsify.recomposition-runtime.v1" || m.compilerModule !== "../recomposition-typst.mjs" || !m.wasm || !Array.isArray(m.fonts)) fail4("asset-manifest", "Invalid recomposition manifest");
  const ids = /* @__PURE__ */ new Set();
  async function asset(x) {
    if (!hashOK(x?.sha256)) fail4("asset-manifest", "Invalid asset hash");
    const url = resolveAsset(x.url, manifest.href), r = await fetcher(url, { credentials: "omit", redirect: "error" });
    if (!r.ok) fail4("asset-load", "Cannot load bundled asset");
    const bytes = new Uint8Array(await r.arrayBuffer());
    if (await digest2(bytes) !== x.sha256.toLowerCase()) fail4("asset-hash", "Bundled asset hash mismatch");
    return bytes;
  }
  const wasm = await asset(m.wasm), fonts = [];
  for (const f of m.fonts) {
    if (typeof f.id !== "string" || !f.id || ids.has(f.id) || typeof f.family !== "string" || !f.family) fail4("asset-manifest", "Invalid font descriptor");
    ids.add(f.id);
    fonts.push({ id: f.id, family: f.family, bytes: await asset(f) });
  }
  return { wasm, fonts, compilerURL: new URL("recomposition-typst.mjs", base).href };
}
function remapBindings(original, prepared, selections) {
  const bad = () => fail4("source-binding", "Cannot map the original selection exactly after footer cleanup");
  if (original.pages.length !== prepared.pages.length) bad();
  const out = [];
  function mapSelection(selection) {
    const parts = [];
    function mapPart(p) {
      const ob = original.blocks.find((b) => b.id === p.blockId), op = original.pages[p.pageIndex], np = prepared.pages[p.pageIndex];
      if (!ob || !op || !np || JSON.stringify([op.width, op.height, op.geometry]) !== JSON.stringify([np.width, np.height, np.geometry]) || ob.source.pageIndex !== p.pageIndex || ob.text.slice(p.start - ob.source.range.start, p.end - ob.source.range.start) !== p.before) bad();
      const selected = ob.source.characters.filter((c) => c.start >= p.start && c.end <= p.end);
      if (!selected.length || selected[0].start !== p.start || selected.at(-1).end !== p.end || selected.some((c, i) => i && selected[i - 1].end !== c.start)) bad();
      function mapCharacter(c) {
        const scalar = ob.text.slice(c.start - ob.source.range.start, c.end - ob.source.range.start);
        if ([...scalar].length !== 1 || !Array.isArray(c.bbox) || c.bbox.length !== 4 || !c.bbox.every(Number.isFinite)) bad();
        const matching = (doc) => doc.blocks.filter((b2) => b2.text && b2.source.pageIndex === p.pageIndex).flatMap((b2) => (b2.source.characters || []).filter((x2) => JSON.stringify(x2.bbox) === JSON.stringify(c.bbox) && b2.text.slice(x2.start - b2.source.range.start, x2.end - b2.source.range.start) === scalar).map((x2) => ({ b: b2, x: x2 })));
        if (matching(original).length !== 1) bad();
        const hits = matching(prepared);
        if (hits.length !== 1) bad();
        const { b, x } = hits[0], last = parts.at(-1);
        if (last && last.blockId === b.id && last.end === x.start) {
          last.end = x.end;
          last.before += scalar;
        } else parts.push({ blockId: b.id, pageIndex: p.pageIndex, start: x.start, end: x.end, before: scalar });
      }
      for (const c of selected) mapCharacter(c);
    }
    for (const p of selection.parts || []) mapPart(p);
    if (!parts.length) bad();
    out.push({ ...selection, sourceSha256: prepared.sourceSha256, parts });
  }
  for (const selection of selections) mapSelection(selection);
  return out;
}
function validateRequestSource(request, snapshot, originalHash) {
  if (!snapshot || !Array.isArray(snapshot.edits)) fail4("invalid", "Expected edits");
  if (request.fileHash == null && snapshot.fileHash == null) fail4("stale-source", "Original source hash is required");
  for (const h of [request.fileHash, snapshot.fileHash].filter((x) => x !== void 0 && x !== null)) if (!hashOK(h) || h.toLowerCase() !== originalHash) fail4("stale-source", "Original source hash mismatch");
}
function partitionBindings(bindings, snapshot, originalHash, preparedHash) {
  const originalBindings = bindings.filter((b) => b.sourceSha256 === originalHash), cleanedBindings = bindings.filter((b) => b.sourceSha256 === preparedHash);
  if (originalBindings.length + cleanedBindings.length !== bindings.length) fail4("stale-source", "Explicit selection source hash mismatch");
  const covered = new Set(bindings.map((b) => b.id != null ? `id:${b.id}` : `index:${b.index}`));
  const unbound = snapshot.edits.map((e, i) => ({ e, i })).filter(({ e, i }) => e.enabled !== false && !covered.has(`id:${e.id}`) && !covered.has(`index:${i}`));
  return { originalBindings, cleanedBindings, unbound };
}
function inputBytes(request) {
  return request.file instanceof Uint8Array ? request.file : request.file instanceof ArrayBuffer ? new Uint8Array(request.file) : request.file?.bytes instanceof Uint8Array ? request.file.bytes : null;
}
function validateLayoutMode(layoutMode) {
  if (layoutMode !== void 0 && layoutMode !== "measured-continuous") fail4("invalid", "Unknown layout mode");
}
function configurePdfWorker(pdfjs) {
  if (pdfjs.GlobalWorkerOptions) pdfjs.GlobalWorkerOptions.workerSrc = new URL("./vendor/pdf.worker.mjs", import.meta.url).href;
}
function selectCompiler(deps, facade, module) {
  return deps.compile || createTypstCompile({ ...facade, getModule: () => module });
}
async function runRequest(request, deps = {}) {
  const layoutMode = request.layoutMode;
  validateLayoutMode(layoutMode);
  const immediate = inputBytes(request);
  const input = immediate ?? new Uint8Array(await request.file.arrayBuffer());
  const original = Uint8Array.from(input), originalHash = await digest2(original);
  const snapshot = Array.isArray(request.edits) ? { edits: request.edits } : structuredClone(request.edits);
  validateRequestSource(request, snapshot, originalHash);
  const clean = deps.clean || (await import("./blind-pdf.mjs")).prepare;
  const cleaned = await clean({ file: { bytes: original.slice() } }), bytes = cleaned.file?.bytes instanceof Uint8Array ? Uint8Array.from(cleaned.file.bytes) : new Uint8Array(await cleaned.file.arrayBuffer()), preparedHash = await digest2(bytes);
  if (cleaned.sha256 !== preparedHash) fail4("source-binding", "Cleaned source hash mismatch");
  let bindings = structuredClone(request.bindings || []);
  let pdfjs = deps.pdfjs;
  if (cleaned.changed) {
    const read = deps.readDocument || readDocument;
    const old = await read({ file: original, fileHash: originalHash }), now = await read({ file: bytes, fileHash: preparedHash });
    const { originalBindings, cleanedBindings, unbound } = partitionBindings(bindings, snapshot, originalHash, preparedHash);
    if (unbound.length) {
      pdfjs ||= await import(new URL("./vendor/pdf.mjs", import.meta.url).href);
      configurePdfWorker(pdfjs);
      const spaced = await recoverSourceSpaces({ bytes: original, document: old, pdfjs });
      const resolved = bindEdits(spaced.document, buildPaperFlow(spaced.document), unbound.map((x) => x.e));
      for (const [j, b] of resolved.bindings.entries()) originalBindings.push({ index: unbound[j].i, sourceSha256: originalHash, parts: b.parts });
    }
    bindings = [...cleanedBindings, ...remapBindings(old, now, originalBindings)];
  }
  const assets = deps.assets || await loadAssets(new URL("./recomposition-vendor/manifest.json", import.meta.url).href);
  const facade = deps.facade || await import(assets.compilerURL);
  const module = deps.compile ? null : await WebAssembly.compile(assets.wasm);
  const compile = selectCompiler(deps, facade, module);
  pdfjs ||= await import(new URL("./vendor/pdf.mjs", import.meta.url).href);
  configurePdfWorker(pdfjs);
  const result = await (deps.recompose || prepare)({ file: bytes, fileHash: preparedHash, edits: { ...snapshot, fileHash: preparedHash, revision: request.revision }, bindings, revision: request.revision, layoutMode }, { compile, fonts: assets.fonts, mupdf: mupdf6, pdfjs, runningFurniture: true });
  return { ...result, sourceBinding: { ...result.sourceBinding, originalSha256: originalHash, preparedSha256: preparedHash, cleanup: cleaned.verification } };
}
if (typeof WorkerGlobalScope !== "undefined" && globalThis instanceof WorkerGlobalScope) {
  globalThis.onmessage = async ({ data }) => {
    if (data?.type !== "prepare" || !Number.isSafeInteger(data.id)) return;
    try {
      const result = await runRequest(data.request);
      globalThis.postMessage({ id: data.id, type: "result", result });
    } catch (e) {
      globalThis.postMessage({ id: data.id, type: "error", error: { message: String(e?.message || e), code: e?.code, details: e?.details } });
    }
  };
}
export {
  loadAssets,
  remapBindings,
  resolveAsset,
  runRequest
};
