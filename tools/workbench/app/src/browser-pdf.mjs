/* Browser PDF content edit. MuPDF.js (AGPL-3.0-or-later) removes matched glyphs
 * with redaction (text only; images and line art stay) and appends a real text
 * showing operator. Not a white overlay, annotation, or full-page raster.
 * Vendor notices: dist/browser-pdf-vendor/NOTICE.md
 */
import * as mupdf from 'mupdf';
import {parseFont, familyKey} from './browser-fonts.mjs';
import {scanTextShows} from './paragraph-pdf-content-operators.mjs';
import {encodePdfBytes, encodePdfHex, isSameLengthNumericReplacement, readCidWidths, resolveSourceFontEncoding, widthForCid} from './browser-pdf-source-font.mjs';

export const ENGINE = Object.freeze({
  name: 'mupdf.js',
  version: '1.28.1',
  license: 'AGPL-3.0-or-later',
  redaction: 'pdf-redact-text-remove-image-none-line-art-none',
});

/* Public anchors use one space only: the top-left of the page view, y down,
 * in points, plus that view's width, height, and /Rotate. PDF user space
 * (bottom-left, y up) is never accepted as an anchor. */
export const COORDINATE_SPACE = 'top-left-page';
export const COORDINATES = Object.freeze({
  space: COORDINATE_SPACE,
  origin: 'top-left',
  yAxis: 'down',
  unit: 'pt',
});

export const LIMITS = Object.freeze({
  maxFileBytes: 25 * 1024 * 1024,
  maxChars: 4000,
  maxWrapLines: 8,
});

const SCHEMA = 'falsify.browser-pdf.v1';
const BASE14 = [
  'Helvetica', 'Helvetica-Bold', 'Helvetica-Oblique', 'Helvetica-BoldOblique',
  'Times-Roman', 'Times-Bold', 'Times-Italic', 'Times-BoldItalic',
  'Courier', 'Courier-Bold', 'Courier-Oblique', 'Courier-BoldOblique',
  'Symbol', 'ZapfDingbats',
];
const FACE_ALIAS = {
  ArialMT: 'Helvetica', Arial: 'Helvetica', 'Arial-BoldMT': 'Helvetica-Bold',
  TimesNewRomanPSMT: 'Times-Roman', 'TimesNewRomanPS-BoldMT': 'Times-Bold',
  'TimesNewRomanPS-ItalicMT': 'Times-Italic', CourierNewPSMT: 'Courier',
};
/* Windows-1252 bytes that are not Latin-1. */
const WINANSI_EXTRA = {
  0x20ac: 0x80, 0x201a: 0x82, 0x0192: 0x83, 0x201e: 0x84, 0x2026: 0x85, 0x2020: 0x86, 0x2021: 0x87,
  0x02c6: 0x88, 0x2030: 0x89, 0x0160: 0x8a, 0x2039: 0x8b, 0x0152: 0x8c, 0x017d: 0x8e, 0x2018: 0x91,
  0x2019: 0x92, 0x201c: 0x93, 0x201d: 0x94, 0x2022: 0x95, 0x2013: 0x96, 0x2014: 0x97, 0x02dc: 0x98,
  0x2122: 0x99, 0x0161: 0x9a, 0x203a: 0x9b, 0x0153: 0x9c, 0x017e: 0x9e, 0x0178: 0x9f,
};

const fonts = new Map();
let queue = Promise.resolve();

export class BrowserPdfError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'BrowserPdfError';
    this.code = code;
    this.details = details;
  }
}

function exclusive(fn) {
  const run = queue.then(fn, fn);
  queue = run.then(() => {}, () => {});
  return run;
}

function aborted() {
  return new BrowserPdfError('aborted', '편집이 취소되었습니다. PDF는 만들지 않았습니다.');
}

function checkAbort(signal) {
  if (signal?.aborted) throw aborted();
}

export async function prepare(request) {
  request ||= {};
  const snapshot = captureFontSnapshot(request.fontSnapshot);
  return exclusive(() => prepareExclusive({...request, fontSnapshot: snapshot}));
}

async function prepareExclusive(request) {
  checkAbort(request.signal);
  const parsed = parseRequest(request);
  const snapshot = await validateFontSnapshot(request.fontSnapshot);
  checkAbort(request.signal);
  const bytes = await readBytes(parsed.file);
  checkAbort(request.signal);
  const sourceSha256 = await sha256(bytes);
  const enabled = validateSourceEdits(parsed, sourceSha256);

  let doc;
  try {
    doc = openPdf(bytes);
    checkAbort(request.signal);
    const pageCount = doc.countPages();
    if (pageCount < 1) throw new BrowserPdfError('empty', '빈 PDF입니다.');
    const models = [];
    for (let i = 0; i < pageCount; i++) {
      checkAbort(request.signal);
      models.push(readPage(doc.loadPage(i)));
    }
    const {plans, failures} = locateEditPlans(enabled, models, pageCount, snapshot);
    checkAbort(request.signal);

    const warnings = [];
    const byPage = layoutEditPlans(plans, models, doc, failures, warnings);

    applyPageEdits(byPage, models, doc, request);
    checkAbort(request.signal);
    const saved = doc.saveToBuffer('garbage=compact');
    const out = new Uint8Array(saved.asUint8Array());
    doc.destroy();
    doc = null;
    checkAbort(request.signal);
    if (out.length < 5 || String.fromCharCode(...out.slice(0, 5)) !== '%PDF-') {
      throw new BrowserPdfError('verification-failed', '저장된 출력이 PDF가 아닙니다. 파일을 반환하지 않습니다.');
    }
    const outputSha256 = await sha256(out);
    const quality = verify(bytes, out, plans, models, outputSha256 === sourceSha256);
    warnings.push(...quality.warnings);
    const checks = quality.checks;
    const status = checks.length ? 'failed' : warnings.some(item => item.severity === 'warning') ? 'warning' : 'applied';
    const file = new File([out], editedName(parsed.name), {type: 'application/pdf'});
    const pageMap = models.map((model, index) => pageMapEntry(model, index));
    const verification = {
      schema: SCHEMA,
      engine: ENGINE.name,
      engineVersion: ENGINE.version,
      license: ENGINE.license,
      redaction: ENGINE.redaction,
      coordinateSpace: COORDINATE_SPACE,
      sourceSha256,
      outputSha256,
      status,
      layoutVerified: status === 'applied',
      independent: false,
      pageCount: {source: pageCount, output: pageCount},
      pages: models.map((model, index) => verificationPage(model, index)),
      edits: plans.map(plan => {
        const editChecks = checks.filter(item => item.id === plan.edit.id);
        return {
          id: plan.edit.id,
          pageIndex: plan.pageIndex,
          status: editChecks.length ? 'failed' : 'applied',
          font: plan.layout.font,
          sourceFont: plan.sourceFont,
          fontSubstituted: plan.layout.substituted,
          encoding: plan.layout.encoding,
          size: plan.size,
          color: plan.color,
          wrappedLines: plan.layout.lines.length,
          checks: editChecks,
        };
      }),
      checks,
      quality: {
        independent: false,
        method: 'mupdf.js structured text, same engine',
        removedBefore: !checks.some(item => item.code === 'removed-before'),
        presentAfter: !checks.some(item => item.code === 'present-after'),
        untouchedText: !checks.some(item => item.code === 'untouched-text'),
        figures: !checks.some(item => item.code === 'figure-changed'),
        limitations: 'Same-engine structural check only. A failed check still returns this readable candidate. Not typography, pixel identity, independent QA, or scientific verification.',
      },
      warnings,
    };
    return {file, sha256: outputSha256, verification, pageMap, warnings};
  } catch (error) {
    if (error instanceof BrowserPdfError) throw error;
    throw new BrowserPdfError('engine', 'PDF 편집 중 엔진 오류가 났습니다. 출력 파일은 만들지 않았습니다.', {reason: error?.name || 'Error'});
  } finally {
    try { doc?.destroy(); } catch { /* already closed */ }
    for (const face of snapshot || []) { try { face.font?.destroy(); } catch { /* already closed */ } }
  }
}

function validateSourceEdits(parsed, sourceSha256) {
  if (parsed.fileHash && parsed.fileHash !== sourceSha256) {
    throw new BrowserPdfError('stale-source', '원본 PDF 해시가 편집 세션과 다릅니다. 파일을 다시 연 뒤 적용하세요. 출력은 만들지 않았습니다.', {
      sourceSha256, expectedSha256: parsed.fileHash,
    });
  }
  const enabled = parsed.edits.filter(edit => edit.enabled !== false);
  if (!enabled.length) throw new BrowserPdfError('no-edits', '적용할 편집이 없습니다. 원본을 변경된 파일로 반환하지 않습니다.');

  return enabled;
}

function locateEditPlans(enabled, models, pageCount, snapshot) {
    const plans = [];
    const failures = [];
    enabled.forEach((edit, index) => {
      const result = locate(edit, index, models, pageCount, snapshot);
      if (result.ok) plans.push(result.plan);
      else failures.push(result.failure);
    });
    const overlaps = overlapping(plans);
    if (overlaps.length) failures.push(...overlaps);
    if (failures.length) throw unsupported(failures, models);
    return {plans, failures};
}

function layoutEditPlans(plans, models, doc, failures, warnings) {
    const byPage = new Map();
    for (const plan of plans) {
      const laid = layout(plan, models[plan.pageIndex], doc.loadPage(plan.pageIndex));
      if (laid.error) failures.push(failure(plan.edit, plan.pageIndex, laid.error));
      else {
        plan.layout = laid;
        if (plan.anchorApproximate) warnings.push(warn('selection-font-metrics', 'warning', plan.pageIndex, plan.edit.id));
        if (laid.substituted) warnings.push(warn('font-substituted', 'warning', plan.pageIndex, plan.edit.id));
        if (laid.lines.length > 1) warnings.push(warn('wrapped-after', 'info', plan.pageIndex, plan.edit.id));
        if (plan.partialLine) warnings.push(warn('extraction-gap', 'info', plan.pageIndex, plan.edit.id));
        const list = byPage.get(plan.pageIndex) || [];
        list.push(plan);
        byPage.set(plan.pageIndex, list);
      }
    }
    if (failures.length) throw unsupported(failures, models);

    return byPage;
}

function applyPageEdits(byPage, models, doc, request) {
    for (const [pageIndex, group] of byPage) {
      checkAbort(request.signal);
      const turned = group.filter(plan => plan.rotation !== 0);
      if (turned.length) throw unsupported(turned.map(plan => failure(plan.edit, plan.pageIndex, 'rotated-page')), models);
      const page = doc.loadPage(pageIndex);
      const selected = new Set(group.flatMap(plan => plan.chars));
      const protectedBoxes = removalBoxes(models[pageIndex].chars.filter(ch => !selected.has(ch)));
      for (const plan of group) redact(page, plan.chars, protectedBoxes);
      page.applyRedactions(false, mupdf.PDFPage.REDACT_IMAGE_NONE, mupdf.PDFPage.REDACT_LINE_ART_NONE, mupdf.PDFPage.REDACT_TEXT_REMOVE);
      for (const plan of group) ensurePageFontResource(doc, page, plan.layout.sourceResource?.resName, plan.layout.sourceResource?.fontRef);
      const piece = group.map(plan => showText(doc, page, plan)).join('');
      if (piece) appendStream(doc, page, piece);
    }
}

function parseRequest(request) {
  const file = request.file;
  const signal = request.signal;
  let edits = request.edits;
  let fileHash = typeof request.fileHash === 'string' ? request.fileHash : '';
  if (edits && !Array.isArray(edits)) {
    if (edits.schema && edits.schema !== 'falsify.paper-edits.v1') {
      throw new BrowserPdfError('invalid', '편집 스냅샷 스키마를 알 수 없습니다.');
    }
    if (typeof edits.fileHash === 'string' && edits.fileHash) {
      if (fileHash && fileHash !== edits.fileHash) throw new BrowserPdfError('stale-source', '요청 해시와 스냅샷 해시가 다릅니다. 출력은 만들지 않았습니다.');
      fileHash = edits.fileHash;
    }
    edits = edits.edits;
  }
  if (!Array.isArray(edits)) throw new BrowserPdfError('invalid', 'edits 배열 또는 falsify.paper-edits.v1 스냅샷이 필요합니다.');
  if (fileHash && !/^[a-f0-9]{64}$/i.test(fileHash)) throw new BrowserPdfError('invalid', 'fileHash는 SHA-256 16진수여야 합니다.');
  return {file, signal, fileHash: fileHash.toLowerCase(), edits, name: file?.name || 'document.pdf'};
}

async function readBytes(file) {
  let bytes;
  if (file instanceof Uint8Array) bytes = new Uint8Array(file);
  else if (file && typeof file.arrayBuffer === 'function') bytes = new Uint8Array(await file.arrayBuffer());
  else if (file?.bytes instanceof Uint8Array) bytes = new Uint8Array(file.bytes);
  else throw new BrowserPdfError('invalid', 'PDF File 또는 bytes가 필요합니다.');
  if (bytes.byteLength > LIMITS.maxFileBytes) throw new BrowserPdfError('limit', 'PDF가 크기 제한을 넘습니다.');
  if (bytes.byteLength < 5 || String.fromCharCode(...bytes.slice(0, 5)) !== '%PDF-') throw new BrowserPdfError('invalid', 'PDF 서명이 없습니다.');
  return bytes;
}

function openPdf(bytes) {
  let doc;
  try { doc = mupdf.Document.openDocument(bytes, 'application/pdf').asPDF(); }
  catch { throw new BrowserPdfError('invalid', 'PDF를 열 수 없습니다.'); }
  if (!doc) throw new BrowserPdfError('invalid', 'PDF 문서가 아닙니다.');
  if (doc.needsPassword()) throw new BrowserPdfError('unsupported', '암호화된 PDF는 이 브라우저 편집에서 지원하지 않습니다. 파일을 만들지 않았습니다.');
  return doc;
}

function readPage(page) {
  const transform = page.getTransform();
  const toPdf = mupdf.Matrix.invert(transform);
  const chars = [];
  const images = [];
  const text = page.toStructuredText('preserve-whitespace,preserve-images');
  let lineId = -1;
  let lastY = null;
  text.walk({
    onChar(ch, origin, font, size, quad, color) {
      const pdf = apply(toPdf, origin[0], origin[1]);
      if (lastY === null || Math.abs(pdf[1] - lastY) > 1.25) { lineId += 1; lastY = pdf[1]; }
      chars.push({
        c: ch, origin: [origin[0], origin[1]], pdf, lineId,
        fontName: font.getName(), font, size: Number(size), quad: [...quad], color: rgb(color),
      });
    },
    onImageBlock(bbox) { images.push([...bbox]); },
  });
  return {chars, images, transform, toPdf, bounds: page.getBounds(), rotation: rotationOf(page)};
}

function validateEditText(edit, pageIndex, pageCount, fail) {
  if (!edit || typeof edit !== 'object') return fail('invalid-edit');
  if (!Number.isInteger(pageIndex) || pageIndex < 0 || pageIndex >= pageCount) return fail('invalid-page');
  if (typeof edit.before !== 'string' || !edit.before.trim() || edit.before.length > LIMITS.maxChars) return fail('invalid-before');
  if (typeof edit.after !== 'string' || edit.after.length > LIMITS.maxChars) return fail('invalid-after');
  return null;
}

function validAnchorRange(anchor) {
  if (anchor && (anchor.start !== undefined || anchor.end !== undefined)) {
    if (!Number.isInteger(anchor.start) || !Number.isInteger(anchor.end) || anchor.end <= anchor.start) return false;
  }
  return true;
}

function validateEditAnchor(edit, pageIndex, pageCount, fail) {
  const anchor = edit.anchor && typeof edit.anchor === 'object' ? edit.anchor : null;
  if (anchorConvention(edit, anchor)) return fail('invalid-anchor');
  if (anchor?.bbox && !validBox(anchor.bbox)) return fail('invalid-anchor');
  if (anchor && anchor.occurrence !== undefined && (!Number.isInteger(anchor.occurrence) || anchor.occurrence < 0)) return fail('invalid-anchor');
  if (!validAnchorRange(anchor)) return fail('invalid-anchor');
  return {anchor};
}

function findAnchoredQuotes(model, edit, anchor) {
  const {text, map} = normalized(model.chars);
  const needle = edit.before.replace(/\s+/g, ' ').trim();
  const hits = [];
  let from = 0, ordinal = 0, foundQuote = false;
  const requestedOrdinal = anchor?.occurrence;
  while (true) {
    const at = text.indexOf(needle, from);
    if (at < 0) break;
    from = at + 1;
    const chars = [];
    for (let i = at; i < at + needle.length; i++) if (map[i] !== null && map[i] !== undefined) chars.push(model.chars[map[i]]);
    if (!chars.length) continue;
    foundQuote = true;
    const occurrence = ordinal++;
    // Numeric table values can repeat many times. Apply the caller's verified
    // geometry while scanning; never truncate the page before reaching its cell.
    if (requestedOrdinal !== undefined && occurrence !== requestedOrdinal) continue;
    if (anchor?.bbox) {
      const box = union(chars);
      if (!contains(box, anchor.bbox, Math.max(4, Math.min(8, (box[3] - box[1]) / 2)))) continue;
    }
    hits.push({at, chars});
    // Two surviving matches already prove ambiguity. A supplied ordinal still
    // counts page-global quotes, before geometry, as in the original contract.
    if (requestedOrdinal !== undefined || hits.length > 1) break;
  }
  return {hits, foundQuote};
}

function buildLocatedPlan(edit, id, pageIndex, model, anchor, chars, snapshot, fail) {
  const drawn = chars.filter(ch => ch.c.trim());
  if (!drawn.length) return fail('not-found');
  if (!drawn.every(ch => horizontalLine(chars.filter(item => item.lineId === ch.lineId)))) return fail('rotated-text');
  const fontsUsed = [...new Set(drawn.map(ch => ch.fontName))];
  const sizes = [...new Set(drawn.map(ch => Math.round(ch.size * 100) / 100))];
  const colors = [...new Set(drawn.map(ch => ch.color ? ch.color.map(n => Math.round(n * 1000) / 1000).join(',') : 'none'))];
  if (fontsUsed.length !== 1 || sizes.length !== 1 || colors.length !== 1 || colors[0] === 'none') return fail(colors[0] === 'none' ? 'unsupported-color' : 'mixed-style');
  const face = base14(fontsUsed[0], drawn[0].font);
  if (!face) return fail('font-unavailable');
  const supplied = snapshot ? chooseSnapshotFont(snapshot, fontsUsed[0], drawn[0].font, edit.after) : null;
  if (snapshot && !supplied) return fail('font-unavailable');
  const encoded = supplied ? {encoding: 'glyph-id', substituted: supplied.substituted} : textEncoding(face, edit.after);
  if (encoded.error) return fail(encoded.error);
  const box = pdfSpan(model.toPdf, chars.filter(ch => ch.lineId === chars[0].lineId));
  const partialLine = model.chars.some(ch => ch.lineId === chars[0].lineId && !chars.includes(ch) && ch.c.trim());
  return {ok: true, plan: {
    edit: {...edit, id}, pageIndex, chars, charIndex: new Set(chars.map(ch => model.chars.indexOf(ch))),
    anchorApproximate: !!anchor?.bbox && !contains(union(chars), anchor.bbox, 4),
    sourceFont: fontsUsed[0], face, supplied, encoding: encoded.encoding, substituted: encoded.substituted,
    size: sizes[0], color: drawn[0].color,
    origin: chars[0].pdf, hole: box[1] - box[0], partialLine, rotation: model.rotation,
  }};
}

function locate(edit, index, models, pageCount, snapshot) {
  const id = typeof edit?.id === 'string' && edit.id ? edit.id : `edit-${index}`;
  const pageIndex = edit?.pageIndex;
  const fail = (code) => ({ok: false, failure: {id, pageIndex: Number.isInteger(pageIndex) ? pageIndex : null, status: 'unapplied', code}});
  const invalid = validateEditText(edit, pageIndex, pageCount, fail);
  if (invalid) return invalid;
  const validated = validateEditAnchor(edit, pageIndex, pageCount, fail);
  if (validated.ok === false) return validated;
  const {anchor} = validated;
  /* start/end are raw segment offsets. They are not page-string offsets and do not choose a hit. */
  const model = models[pageIndex];
  if (model.rotation !== 0) return fail('rotated-page');
  const {hits, foundQuote} = findAnchoredQuotes(model, edit, anchor);
  const pool = hits;
  if (!pool.length) return fail(foundQuote ? 'anchor-mismatch' : 'not-found');
  if (pool.length > 1) return fail('ambiguous');
  const chars = pool[0].chars;
  return buildLocatedPlan(edit, id, pageIndex, model, anchor, chars, snapshot, fail);
}

function tryLayoutSourceNumeric(plan, page, after) {
  if (plan.supplied || !isSameLengthNumericReplacement(plan.edit.before, after)) return null;
  const trimmed = after.trim();
  const sourceRes = resolveSourceFontEncoding(page, plan.sourceFont, trimmed, plan.size, mupdf);
  if (!sourceRes) return null;
  const width = sourceTextWidth(page, sourceRes, plan.size);
  if (!(width <= plan.hole + 0.8)) return null;
  return {lines: [trimmed], font: plan.sourceFont, substituted: false, encoding: 'source-font', sourceResource: sourceRes};
}

function layout(plan, model, page) {
  const after = plan.edit.after;
  const font = plan.supplied?.font || (plan.encoding === 'uniks-utf16' ? cjkFont() : metrics(plan.face.name));
  const fontName = plan.supplied?.name || (plan.encoding === 'uniks-utf16' ? 'ko' : plan.face.name);
  const placed = (lines) => ({lines, font: fontName, substituted: plan.substituted, encoding: plan.encoding});
  if (!after) return placed([]);
  const sourceLaid = tryLayoutSourceNumeric(plan, page, after);
  if (sourceLaid) return sourceLaid;
  const width = measure(font, plan.size, after);
  if (width === null) return {error: 'missing-glyphs'};
  if (width <= plan.hole + 0.8) return placed([after]);
  if (plan.rotation !== 0) return {error: 'long-after-no-room'};
  const room = roomRight(plan, model, page);
  if (width <= room + 0.8) return placed([after]);
  const wrapWidth = Math.max(36, Math.min(room, 468));
  const lines = wrap(font, plan.size, after, wrapWidth);
  if (!lines) return {error: 'missing-glyphs'};
  if (lines.length > LIMITS.maxWrapLines) return {error: 'long-after-no-room'};
  if (!clear(lines, plan, model, font)) return {error: 'long-after-no-room'};
  return placed(lines);
}

/* MuPDF 1.28.1 sizes every horizontal glyph's redaction test from font
 * ascender to descender (FontDescriptor Ascent/Descent), then insets that box
 * by 10%. A raw structured-text quad is the same full metric box. On a tight
 * title those boxes cross the next baseline, and applyRedactions then deletes
 * each intersecting glyph whole. Edge contact counts as a hit. The quad used
 * here stays inside the selected glyph's inset box and outside every other
 * glyph's inset box. */
const REDACTION_GAP = 0.05;
const GLYPH_ORIGIN = 0.01;

function quadBounds(points) {
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (let i = 0; i + 1 < points.length; i += 2) {
    x0 = Math.min(x0, points[i]);
    y0 = Math.min(y0, points[i + 1]);
    x1 = Math.max(x1, points[i]);
    y1 = Math.max(y1, points[i + 1]);
  }
  return [x0, y0, x1, y1];
}

function removalBox(ch) {
  const [x0, y0, x1, y1] = quadBounds(ch.quad);
  const width = x1 - x0;
  const height = y1 - y0;
  if (!(width > 0) || !(height > 0)) return null;
  return [x0 + width / 10, y0 + height / 10, x1 - width / 10, y1 - height / 10];
}

function removalBoxes(chars) {
  const boxes = [];
  for (const ch of chars) {
    const box = removalBox(ch);
    if (box) boxes.push(box);
  }
  return boxes;
}

function subtractRect(rect, obstacle) {
  const [x0, y0, x1, y1] = rect;
  const grown = [obstacle[0] - REDACTION_GAP, obstacle[1] - REDACTION_GAP, obstacle[2] + REDACTION_GAP, obstacle[3] + REDACTION_GAP];
  if (x1 <= grown[0] || x0 >= grown[2] || y1 <= grown[1] || y0 >= grown[3]) return rect;
  const candidates = [];
  if (grown[1] > y0) candidates.push([x0, y0, x1, Math.min(y1, grown[1])]);
  if (grown[3] < y1) candidates.push([x0, Math.max(y0, grown[3]), x1, y1]);
  if (grown[0] > x0) candidates.push([x0, y0, Math.min(x1, grown[0]), y1]);
  if (grown[2] < x1) candidates.push([Math.max(x0, grown[2]), y0, x1, y1]);
  let best = null;
  let area = 0;
  for (const candidate of candidates) {
    const width = candidate[2] - candidate[0];
    const height = candidate[3] - candidate[1];
    if (width > 0 && height > 0 && width * height > area) {
      best = candidate;
      area = width * height;
    }
  }
  return best;
}

function safeRedactionRect(ch, protectedBoxes) {
  let rect = removalBox(ch);
  if (!rect) return null;
  for (let guard = 0; guard < 12; guard++) {
    let next = rect;
    for (const box of protectedBoxes) {
      next = subtractRect(next, box);
      if (!next) return null;
    }
    if (next.every((value, index) => value === rect[index])) return next;
    rect = next;
  }
  if (rect[2] - rect[0] <= 0.02 || rect[3] - rect[1] <= 0.02) return null;
  return rect;
}

function redact(page, chars, protectedBoxes) {
  const quads = [];
  for (const ch of chars) {
    const rect = safeRedactionRect(ch, protectedBoxes);
    if (!rect) {
      if (!ch.c.trim()) continue;
      throw new BrowserPdfError('unsupported', '선택한 글자의 글꼴 상자가 인접 글자와 겹쳐 그 글자만 지울 수 없습니다. 부분 적용 파일은 만들지 않았습니다.', {
        code: 'glyph-overlap',
      });
    }
    const [x0, y0, x1, y1] = rect;
    quads.push([x0, y1, x1, y1, x0, y0, x1, y0]);
  }
  if (!quads.length) return;
  const annot = page.createAnnotation('Redact');
  /* quads.flat() is 8 numbers per glyph. The Rect has to cover every one. */
  const box = quadBounds(quads.flat());
  annot.setRect(box);
  annot.setQuadPoints(quads);
  annot.update();
}

/* Tm is PDF user space and is written only after a zero /Rotate check.
 * The public anchor is never converted into this space. */
function showText(doc, page, plan) {
  if (!plan.layout.lines.length) return '';
  if (plan.layout.sourceResource) {
    const [r, g, b] = plan.color;
    return `q BT 0 Tc 0 Tw 0 Ts 0 Tr /${plan.layout.sourceResource.resName} ${num(plan.size)} Tf ${num(r)} ${num(g)} ${num(b)} rg\n` +
      `1 0 0 1 ${num(plan.origin[0])} ${num(plan.origin[1])} Tm ${sourceWordsTJ(plan.layout.sourceResource)}\nET Q\n`;
  }
  const cjk = plan.layout.encoding === 'uniks-utf16';
  const resource = plan.supplied ? ensureSnapshotFont(doc, page, plan) : cjk ? ensureCjkFont(doc, page) : ensureFont(doc, page, plan.layout.font);
  const [r, g, b] = plan.color;
  const leading = plan.size * 1.2;
  let body = `q BT 0 Tc 0 Tw 0 Ts 0 Tr /${resource} ${num(plan.size)} Tf ${num(r)} ${num(g)} ${num(b)} rg\n`;
  plan.layout.lines.forEach((line, index) => {
    const literal = plan.supplied ? glyphHex(plan.supplied.font, line) : cjk ? utf16hex(line) : winAnsi(line);
    body += `1 0 0 1 ${num(plan.origin[0])} ${num(plan.origin[1] - index * leading)} Tm ${literal} Tj\n`;
  });
  return body + 'ET Q\n';
}

/* applyRedactions drops a font resource nothing draws with any more. */
function ensurePageFontResource(doc, page, resName, fontRef) {
  if (!resName || !fontRef) return;
  const resources = ownResources(doc, page);
  let fonts = resources.get('Font');
  if (fonts.isNull()) { fonts = doc.newDictionary(); resources.put('Font', fonts); } else fonts = fonts.resolve();
  if (fonts.get(resName).isNull()) fonts.put(resName, fontRef);
}

function appendStream(doc, page, text) {
  const stream = doc.addStream(new TextEncoder().encode(text), {});
  const obj = page.getObject();
  const contents = obj.get('Contents');
  if (contents.isArray()) { contents.push(stream); return; }
  const array = doc.newArray();
  if (!contents.isNull()) array.push(contents);
  array.push(stream);
  obj.put('Contents', array);
}

function verify(sourceBytes, outBytes, plans, models, unchanged) {
  const warnings = [];
  const checks = [];
  let check;
  try { check = mupdf.Document.openDocument(outBytes, 'application/pdf').asPDF(); }
  catch { throw new BrowserPdfError('engine', '저장 결과를 다시 열 수 없습니다. 파일을 반환하지 않습니다.'); }
  try {
    if (check.countPages() !== models.length) checks.push({pageIndex: null, status: 'failed', code: 'page-count'});
    verifyUneditedContent(check, plans, models, checks);
    verifyEditText(check, plans, models, warnings, checks);
    if (unchanged || (outBytes.length === sourceBytes.length && outBytes.every((byte, index) => byte === sourceBytes[index]))) {
      checks.push({status: 'failed', code: 'unchanged-output'});
    }
  } finally {
    try { check.destroy(); } catch { /* ignore */ }
  }
  return {warnings, checks};
}

function verifyUneditedContent(check, plans, models, checks) {
    const edited = new Set(plans.map(plan => plan.pageIndex));
    for (let i = 0; i < models.length; i++) {
      const page = check.loadPage(i);
      const again = readPage(page);
      if (!sameImages(models[i].images, again.images)) checks.push({pageIndex: i, status: 'failed', code: 'figure-changed'});
      if (!edited.has(i)) {
        if (normalizeText(again.chars) !== normalizeText(models[i].chars)) checks.push({pageIndex: i, status: 'failed', code: 'untouched-text'});
      } else if (!keptOutsideSelection(models[i].chars, again.chars, selectedCharIndexes(plans, i))) {
        checks.push({pageIndex: i, status: 'failed', code: 'untouched-text'});
      }
    }
}

function verifyEditText(check, plans, models, warnings, checks) {
    for (const plan of plans) {
      const text = normalizeText(readPage(check.loadPage(plan.pageIndex)).chars);
      const before = plan.edit.before.replace(/\s+/g, ' ').trim();
      const after = plan.edit.after.replace(/\s+/g, ' ').trim();
      const sourceText = normalizeText(models[plan.pageIndex].chars);
      if (after && !text.includes(after)) {
        const words = after.split(' ').filter(Boolean);
        if (words.length && words.every(word => text.includes(word))) warnings.push(warn('after-extraction-order', 'warning', plan.pageIndex, plan.edit.id));
        else checks.push({id: plan.edit.id, pageIndex: plan.pageIndex, status: 'failed', code: 'present-after'});
      }
      const expected = Math.max(0, count(sourceText, before) - 1 + count(after, before));
      if (count(text, before) > expected) checks.push({id: plan.edit.id, pageIndex: plan.pageIndex, status: 'failed', code: 'removed-before'});
    }
}

function selectedCharIndexes(plans, pageIndex) {
  const selected = new Set();
  for (const plan of plans) {
    if (plan.pageIndex !== pageIndex) continue;
    for (const index of plan.charIndex) selected.add(index);
  }
  return selected;
}

/* Saved bytes of an edited page: every unselected drawn glyph must come back
 * once, same character, within GLYPH_ORIGIN of its PDF origin. A miss is a
 * failed check on the returned candidate. Spaces are outside the selection map. */
function keptOutsideSelection(sourceChars, outputChars, selected) {
  const pool = outputChars.map(ch => ({c: ch.c, x: ch.pdf[0], y: ch.pdf[1], used: false}));
  for (let index = 0; index < sourceChars.length; index++) {
    if (selected.has(index)) continue;
    const ch = sourceChars[index];
    if (!ch.c.trim()) continue;
    let found = -1;
    for (let i = 0; i < pool.length; i++) {
      const item = pool[i];
      if (item.used || item.c !== ch.c) continue;
      if (Math.abs(item.x - ch.pdf[0]) <= GLYPH_ORIGIN && Math.abs(item.y - ch.pdf[1]) <= GLYPH_ORIGIN) {
        found = i;
        break;
      }
    }
    if (found < 0) return false;
    pool[found].used = true;
  }
  return true;
}

function unsupported(failures, models) {
  const indexes = [...new Set(failures.map(item => item.pageIndex).filter(index => Number.isInteger(index)))];
  return new BrowserPdfError('unsupported', `적용하지 않은 편집이 있습니다 (${failures.map(item => item.code).join(', ')}). 페이지 ${indexes.map(index => index + 1).join(', ') || '-'}. 부분 적용 파일은 만들지 않았습니다.`, {
    coordinateSpace: COORDINATE_SPACE,
    pages: models.map((model, index) => verificationPage(model, index)),
    edits: failures,
  });
}

function anchorConvention(edit, anchor) {
  const spaces = [edit?.coordinateSpace, anchor?.coordinateSpace].filter(value => value !== undefined);
  if (spaces.some(value => value !== COORDINATE_SPACE)) return 'invalid-anchor';
  if (anchor?.origin !== undefined && anchor.origin !== COORDINATES.origin) return 'invalid-anchor';
  const axes = [edit?.yAxis, anchor?.yAxis].filter(value => value !== undefined);
  if (axes.some(value => value !== COORDINATES.yAxis)) return 'invalid-anchor';
  const units = [edit?.unit, anchor?.unit].filter(value => value !== undefined);
  if (units.some(value => value !== COORDINATES.unit)) return 'invalid-anchor';
  return null;
}

function pageMapEntry(model, index) {
  const view = pageView(model);
  return {
    sourcePageIndex: index,
    outputPageIndex: index,
    continuationPageIndices: [],
    coordinateSpace: COORDINATE_SPACE,
    origin: COORDINATES.origin,
    yAxis: COORDINATES.yAxis,
    unit: COORDINATES.unit,
    width: view.width,
    height: view.height,
    rotation: model.rotation,
  };
}

function verificationPage(model, index) {
  const entry = pageMapEntry(model, index);
  return {
    pageIndex: index,
    coordinateSpace: entry.coordinateSpace,
    origin: entry.origin,
    yAxis: entry.yAxis,
    unit: entry.unit,
    width: entry.width,
    height: entry.height,
    rotation: entry.rotation,
    editable: entry.rotation === 0,
  };
}

function pageView(model) {
  const bounds = model.bounds;
  return {
    width: Math.round((bounds[2] - bounds[0]) * 1000) / 1000,
    height: Math.round((bounds[3] - bounds[1]) * 1000) / 1000,
  };
}

function failure(edit, pageIndex, code) {
  return {id: edit.id, pageIndex, status: 'unapplied', code};
}

function warn(code, severity, pageIndex, editId) {
  return {code, severity, pageIndex, editId};
}

function overlapping(plans) {
  const failures = [];
  for (let i = 0; i < plans.length; i++) {
    for (let j = i + 1; j < plans.length; j++) {
      if (plans[i].pageIndex !== plans[j].pageIndex) continue;
      for (const index of plans[i].charIndex) if (plans[j].charIndex.has(index)) {
        failures.push(failure(plans[j].edit, plans[j].pageIndex, 'overlap'));
        break;
      }
    }
  }
  return failures;
}

function normalized(chars) {
  let text = '';
  const map = [];
  let gap = false;
  let line = null;
  for (let index = 0; index < chars.length; index++) {
    const ch = chars[index];
    if (line !== null && ch.lineId !== line) gap = true;
    line = ch.lineId;
    if (!ch.c.trim()) { gap = true; continue; }
    if (gap && text) { text += ' '; map.push(null); }
    gap = false;
    text += ch.c;
    map.push(index);
  }
  return {text, map};
}

function normalizeText(chars) {
  return normalized(chars).text;
}

function horizontalLine(chars) {
  if (chars.length < 2) return true;
  const ys = chars.map(ch => ch.pdf[1]);
  if (Math.max(...ys) - Math.min(...ys) > 1.5) return false;
  for (let i = 1; i < chars.length; i++) if (chars[i].pdf[0] + 0.4 < chars[i - 1].pdf[0]) return false;
  return true;
}


// A snapshot is immutable input to this request, never stored in the global metrics cache.
function captureFontSnapshot(snapshot) {
  if (snapshot == null) return null;
  if (!Array.isArray(snapshot.fonts) || !Number.isSafeInteger(snapshot.revision) || snapshot.revision < 0 || typeof snapshot.digest !== 'string')
    throw new BrowserPdfError('invalid', 'Invalid font snapshot.');
  return {...snapshot, fonts: snapshot.fonts.map(face => {
    if (!face || !(face.bytes instanceof Uint8Array)) throw new BrowserPdfError('invalid', 'Invalid font snapshot bytes.');
    return {...face, bytes: face.bytes.slice()};
  })};
}
async function validateFontSnapshot(snapshot) {
  if (snapshot == null) return null;
  if (!Array.isArray(snapshot.fonts) || !Number.isInteger(snapshot.revision) || typeof snapshot.digest !== 'string')
    throw new BrowserPdfError('invalid', 'Invalid font snapshot.');
  const faces = [];
  for (const face of snapshot.fonts) {
    if (!(face.bytes instanceof Uint8Array) || typeof face.sha256 !== 'string')
      throw new BrowserPdfError('invalid', 'Invalid font snapshot bytes.');
    const bytes = face.bytes.slice();
    if (await sha256(bytes) !== face.sha256.toLowerCase())
      throw new BrowserPdfError('invalid', 'Font snapshot bytes do not match their SHA-256.');
    let parsed;
    try { parsed = parseFont(bytes); } catch { throw new BrowserPdfError('unsupported', 'Font is invalid or embedding is restricted.'); }
    if (typeof face.id !== 'string' || !['local', 'file', 'bundled'].includes(face.source) ||
        ['family', 'postscriptName', 'weight', 'italic', 'fsType'].some(field => face[field] !== parsed[field]))
      throw new BrowserPdfError('invalid', 'Font snapshot metadata does not match its bytes.');
    // MuPDF addFont embeds the complete font. Never invoke save-time font subsetting.
    faces.push({...face, bytes});
  }
  const metadata = snapshot.fonts.map(({bytes, ...rest}) => rest);
  if (await sha256(new TextEncoder().encode(JSON.stringify(metadata))) !== snapshot.digest.toLowerCase())
    throw new BrowserPdfError('invalid', 'Font snapshot metadata digest does not match.');
  return faces;
}

function chooseSnapshotFont(faces, sourceName, sourceFont, text) {
  const source = familyKey(sourceName);
  const matches = face => source && (source === familyKey(face.postscriptName) || source === familyKey(face.family));
  const ranked = faces.filter(face => matches(face) || face.source === 'bundled').sort((a, b) =>
    (matches(a) ? 0 : 10000) - (matches(b) ? 0 : 10000) +
    (a.italic === sourceFont.isItalic() ? 0 : 1000) - (b.italic === sourceFont.isItalic() ? 0 : 1000) +
    Math.abs(a.weight - (sourceFont.isBold() ? 700 : 400)) - Math.abs(b.weight - (sourceFont.isBold() ? 700 : 400)));
  for (const face of ranked) {
    let font;
    try { font = face.font || new mupdf.Font(face.postscriptName || face.family, face.bytes); }
    catch { continue; }
    if ([...text].every(ch => font.encodeCharacter(ch.codePointAt(0))))
      { face.font = font; return {font, name: font.getName(), substituted: !matches(face), face}; }
    if (!face.font) font.destroy();
  }
  return null;
}
function glyphHex(font, text) {
  return '<' + [...text].map(ch => font.encodeCharacter(ch.codePointAt(0)).toString(16).padStart(4, '0')).join('') + '>';
}
function ensureSnapshotFont(doc, page, plan) {
  const resources = ownResources(doc, page);
  let dict = resources.get('Font');
  if (dict.isNull()) { dict = doc.newDictionary(); resources.put('Font', dict); }
  else dict = dict.resolve();
  const taken = new Set(); dict.forEach((_value, key) => taken.add(String(key)));
  let name = 'FwEmbedded'; while (taken.has(name)) name += 'x';
  const pdfFont = doc.addFont(plan.supplied.font);
  const mappings = new Map();
  for (const line of plan.layout.lines) for (const ch of line) {
    const gid = plan.supplied.font.encodeCharacter(ch.codePointAt(0));
    if (mappings.has(gid) && mappings.get(gid) !== ch) throw new BrowserPdfError('unsupported', 'Font maps multiple Unicode characters to one glyph.');
    mappings.set(gid, ch);
  }
  const entries = [...mappings].map(([gid, ch]) => `<${gid.toString(16).padStart(4, '0')}> ${utf16hex(ch)}`);
  let cmap = '/CIDInit /ProcSet findresource begin\n12 dict begin\nbegincmap\n/CIDSystemInfo << /Registry (Adobe) /Ordering (UCS) /Supplement 0 >> def\n/CMapName /FwUnicode def\n/CMapType 2 def\n1 begincodespacerange\n<0000> <FFFF>\nendcodespacerange\n';
  for (let i = 0; i < entries.length; i += 100) {
    const chunk = entries.slice(i, i + 100); cmap += `${chunk.length} beginbfchar\n${chunk.join('\n')}\nendbfchar\n`;
  }
  cmap += 'endcmap\nCMapName currentdict /CMap defineresource pop\nend\nend\n';
  pdfFont.put('ToUnicode', doc.addStream(new TextEncoder().encode(cmap), {}));
  dict.put(name, pdfFont);
  return name;
}

function base14(fontName, font) {
  const bare = String(fontName || '').replace(/^[A-Z]{6}\+/, '');
  if (BASE14.includes(bare)) return {name: bare, substituted: false};
  if (FACE_ALIAS[bare]) return {name: FACE_ALIAS[bare], substituted: true};
  if (!font) return null;
  const bold = font.isBold();
  const italic = font.isItalic();
  const family = font.isMono() ? 'Courier' : font.isSerif() ? 'Times' : 'Helvetica';
  const name = base14Style(family, bold, italic);
  return {name, substituted: true};
}

function base14Style(family, bold, italic) {
  const name = family === 'Times'
    ? (bold && italic ? 'Times-BoldItalic' : bold ? 'Times-Bold' : italic ? 'Times-Italic' : 'Times-Roman')
    : family === 'Courier'
      ? (bold && italic ? 'Courier-BoldOblique' : bold ? 'Courier-Bold' : italic ? 'Courier-Oblique' : 'Courier')
      : (bold && italic ? 'Helvetica-BoldOblique' : bold ? 'Helvetica-Bold' : italic ? 'Helvetica-Oblique' : 'Helvetica');
  return name;
}

function metrics(name) {
  if (!fonts.has(name)) fonts.set(name, new mupdf.Font(name));
  return fonts.get(name);
}

function cjkFont() {
  return metrics('ko');
}

function textEncoding(face, after) {
  if (!after) return {encoding: 'winansi', substituted: face.substituted};
  const latin = metrics(face.name);
  const latinOk = [...after].every(ch => latin.encodeCharacter(ch)) && winAnsi(after) !== null;
  if (latinOk) return {encoding: 'winansi', substituted: face.substituted};
  const ko = cjkFont();
  if ([...after].every(ch => ko.encodeCharacter(ch))) return {encoding: 'uniks-utf16', substituted: true};
  return {error: 'missing-glyphs'};
}

function utf16hex(text) {
  let hex = '';
  for (const ch of text) {
    const code = ch.codePointAt(0);
    if (code > 0xffff) {
      const unit = code - 0x10000;
      hex += (0xd800 + (unit >> 10)).toString(16).padStart(4, '0');
      hex += (0xdc00 + (unit & 0x3ff)).toString(16).padStart(4, '0');
    } else hex += code.toString(16).padStart(4, '0');
  }
  return '<' + hex + '>';
}

function measure(font, size, text) {
  let width = 0;
  for (const ch of text) {
    const gid = font.encodeCharacter(ch.codePointAt(0));
    if (!gid) return null;
    width += font.advanceGlyph(gid) * size;
  }
  return width;
}

function roomRight(plan, model, page) {
  const end = plan.origin[0] + plan.hole;
  // Limit to the visible page, in the same PDF user space as plan.origin.
  let limit = apply(model.toPdf, model.bounds[2], model.bounds[3])[0] - 36;
  for (const ch of model.chars) {
    if (plan.charIndex.has(model.chars.indexOf(ch))) continue;
    if (ch.lineId !== plan.chars[0].lineId || !ch.c.trim()) continue;
    if (ch.pdf[0] > end - 0.5) limit = Math.min(limit, ch.pdf[0] - 1);
  }
  return Math.max(0, limit - plan.origin[0]);
}

function wrap(font, size, text, maxWidth) {
  const lines = [];
  let current = '';
  const flush = () => { if (current.trim()) lines.push(current.trimEnd()); current = ''; };
  for (const part of text.split(/(\s+)/)) {
    if (!part || /^\s+$/.test(part)) {
      if (current && measure(font, size, (current + ' ').trimEnd()) <= maxWidth) current += ' ';
      continue;
    }
    const trial = current ? current + part : part;
    const width = measure(font, size, trial.trimEnd());
    if (width === null) return null;
    if (width <= maxWidth) { current = trial; continue; }
    flush();
    if (measure(font, size, part) <= maxWidth) { current = part; continue; }
    let buffer = '';
    for (const ch of part) {
      const next = buffer + ch;
      const piece = measure(font, size, next);
      if (piece === null) return null;
      if (piece > maxWidth && buffer) { lines.push(buffer); buffer = ch; }
      else buffer = next;
    }
    current = buffer;
  }
  flush();
  return lines.length ? lines : null;
}

function clear(lines, plan, model, font) {
  const leading = plan.size * 1.2;
  for (let index = 1; index < lines.length; index++) {
    const width = measure(font, plan.size, lines[index]);
    const x = plan.origin[0];
    const y = plan.origin[1] - index * leading;
    const corners = [[x, y - plan.size * 0.25], [x + width, y - plan.size * 0.25], [x, y + plan.size * 0.85], [x + width, y + plan.size * 0.85]];
    const pageBox = corners.map(point => apply(model.transform, point[0], point[1]));
    const box = [Math.min(...pageBox.map(point => point[0])), Math.min(...pageBox.map(point => point[1])), Math.max(...pageBox.map(point => point[0])), Math.max(...pageBox.map(point => point[1]))];
    const bounds = model.bounds;
    if (box[0] < -2 || box[1] < -2 || box[2] > bounds[2] + 2 || box[3] > bounds[3] + 2) return false;
    for (const image of model.images) if (intersects(box, image, 1)) return false;
    for (let charIndex = 0; charIndex < model.chars.length; charIndex++) {
      if (plan.charIndex.has(charIndex)) continue;
      if (intersects(box, union([model.chars[charIndex]]), 0.8)) return false;
    }
  }
  return true;
}

function ensureCjkFont(doc, page) {
  const resources = ownResources(doc, page);
  let fontsDict = resources.get('Font');
  if (fontsDict.isNull()) { fontsDict = doc.newDictionary(); resources.put('Font', fontsDict); }
  else fontsDict = fontsDict.resolve();
  let existing = null;
  fontsDict.forEach((value, key) => {
    if (existing) return;
    const item = value.resolve();
    const encoding = item.get('Encoding');
    if (!encoding.isNull() && encoding.asName() === 'UniKS-UTF16-H') existing = String(key);
  });
  if (existing) return existing;
  let name = 'FwKorea';
  const taken = new Set();
  fontsDict.forEach((_value, key) => taken.add(String(key)));
  while (taken.has(name)) name += 'x';
  fontsDict.put(name, doc.addCJKFont(cjkFont(), 'ko', 0, false));
  return name;
}

function ensureFont(doc, page, baseName) {
  const resources = ownResources(doc, page);
  let fontsDict = resources.get('Font');
  if (fontsDict.isNull()) { fontsDict = doc.newDictionary(); resources.put('Font', fontsDict); }
  else fontsDict = fontsDict.resolve();
  let existing = null;
  fontsDict.forEach((value, key) => {
    if (existing) return;
    const item = value.resolve();
    const base = item.get('BaseFont');
    const encoding = item.get('Encoding');
    if (!base.isNull() && base.asName() === baseName && !encoding.isNull() && encoding.asName() === 'WinAnsiEncoding') existing = String(key);
  });
  if (existing) return existing;
  let name = 'Fw' + baseName.replace(/[^A-Za-z0-9]/g, '');
  const taken = new Set();
  fontsDict.forEach((_value, key) => taken.add(String(key)));
  while (taken.has(name)) name += 'x';
  fontsDict.put(name, doc.addObject({Type: 'Font', Subtype: 'Type1', BaseFont: baseName, Encoding: 'WinAnsiEncoding'}));
  return name;
}

function ownResources(doc, page) {
  const obj = page.getObject();
  const own = obj.get('Resources');
  if (!own.isNull()) return own.resolve();
  const copy = doc.newDictionary();
  const inherited = obj.getInheritable('Resources');
  if (!inherited.isNull()) inherited.resolve().forEach((value, key) => copy.put(key, value));
  obj.put('Resources', copy);
  return copy;
}

function winAnsi(text) {
  const bytes = [];
  for (const ch of text) {
    const code = ch.codePointAt(0);
    let byte = null;
    if (code <= 0x7f) byte = code;
    else if (code >= 0xa0 && code <= 0xff) byte = code;
    else if (WINANSI_EXTRA[code] !== undefined) byte = WINANSI_EXTRA[code];
    if (byte === null) return null;
    bytes.push(byte);
  }
  let out = '(';
  for (const byte of bytes) {
    if (byte === 0x28 || byte === 0x29 || byte === 0x5c) out += '\\' + String.fromCharCode(byte);
    else if (byte < 32 || byte > 126) out += '\\' + byte.toString(8).padStart(3, '0');
    else out += String.fromCharCode(byte);
  }
  return out + ')';
}

function rgb(color) {
  if (!Array.isArray(color) || color.some(value => typeof value !== 'number' || !Number.isFinite(value))) return null;
  if (color.length === 1) return [color[0], color[0], color[0]];
  if (color.length === 3) return [color[0], color[1], color[2]];
  return null;
}

function rotationOf(page) {
  const value = page.getObject().get('Rotate');
  if (value.isNull()) return 0;
  return ((value.asNumber() % 360) + 360) % 360;
}

function apply(matrix, x, y) {
  return [matrix[0] * x + matrix[2] * y + matrix[4], matrix[1] * x + matrix[3] * y + matrix[5]];
}

function union(chars) {
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const ch of chars) for (let i = 0; i < 8; i += 2) {
    x0 = Math.min(x0, ch.quad[i]); y0 = Math.min(y0, ch.quad[i + 1]);
    x1 = Math.max(x1, ch.quad[i]); y1 = Math.max(y1, ch.quad[i + 1]);
  }
  return [x0, y0, x1, y1];
}

/* Width in PDF user space. Callers reach this only for rotation 0. */
function pdfSpan(transform, chars) {
  let x0 = Infinity, x1 = -Infinity;
  for (const ch of chars) for (let i = 0; i < 8; i += 2) {
    const x = apply(transform, ch.quad[i], ch.quad[i + 1])[0];
    x0 = Math.min(x0, x); x1 = Math.max(x1, x);
  }
  return [x0, x1];
}

function contains(box, bbox, tol) {
  return box[0] >= bbox[0] - tol && box[1] >= bbox[1] - tol && box[2] <= bbox[2] + tol && box[3] <= bbox[3] + tol;
}

function intersects(a, b, pad) {
  return a[0] < b[2] + pad && a[2] > b[0] - pad && a[1] < b[3] + pad && a[3] > b[1] - pad;
}

function validBox(box) {
  return Array.isArray(box) && box.length === 4 && box.every(value => typeof value === 'number' && Number.isFinite(value)) && box[0] < box[2] && box[1] < box[3];
}

function count(text, needle) {
  if (!needle) return 0;
  let found = 0;
  let from = 0;
  while (from <= text.length) {
    const at = text.indexOf(needle, from);
    if (at < 0) break;
    found += 1;
    from = at + needle.length;
  }
  return found;
}

function num(value) {
  const rounded = Math.round(value * 1000) / 1000;
  return Object.is(rounded, -0) ? '0' : String(rounded);
}

function sameImages(a, b) {
  if (a.length !== b.length) return false;
  const key = box => box.map(value => Math.round(value * 10) / 10).join(',');
  const left = a.map(key).sort();
  const right = b.map(key).sort();
  return left.every((value, index) => value === right[index]);
}

function editedName(name) {
  const base = String(name || 'document.pdf');
  return /\.pdf$/i.test(base) ? base.replace(/\.pdf$/i, '.edited.pdf') : base + '.edited.pdf';
}

async function sha256(bytes) {
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return [...new Uint8Array(digest)].map(byte => byte.toString(16).padStart(2, '0')).join('');
}

export async function warm() {
  return true;
}

function unavailableError(cause) {
  const error = new BrowserPdfError(
    'engine_unavailable',
    'PDF 엔진을 불러오지 못했습니다.',
    cause ? {reason: String(cause.message || cause.name || cause)} : {},
  );
  return error;
}

const SYMBOL_FALLBACK = {
  0x00a0: ' ',
  0x2009: ' ',
  0x200a: ' ',
  0x202f: ' ',
  0x2010: '-',
  0x2011: '-',
  0x2012: '-',
  0x2215: '/',
  0x2217: '*',
  0x2662: '<>',
  0x2192: '->',
  0x2190: '<-',
  0x2194: '<->',
  0x21d2: '=>',
  0x2208: 'in',
  0x2209: 'not in',
  0x226a: '<<',
  0x226b: '>>',
};

const CJK_RANGES = [
  [0x1100, 0x11ff],
  [0x2e80, 0x9fff],
  [0xa960, 0xa97f],
  [0xac00, 0xd7af],
  [0xd7b0, 0xd7ff],
  [0xf900, 0xfaff],
  [0xfe30, 0xfe4f],
  [0xff00, 0xffef],
  [0x20000, 0x2fa1f],
];

function isCjkCodePoint(cp) {
  for (const [lo, hi] of CJK_RANGES) {
    if (cp >= lo && cp <= hi) return true;
  }
  return false;
}

function winAnsiByte(cp) {
  if (cp <= 0x7f) return cp;
  if (cp >= 0xa0 && cp <= 0xff) return cp;
  if (WINANSI_EXTRA[cp] !== undefined) return WINANSI_EXTRA[cp];
  return null;
}

function base14FromStyle(style) {
  const bare = String(style?.fontName || '').replace(/^[A-Z]{6}\+/, '');
  if (BASE14.includes(bare)) return bare;
  if (FACE_ALIAS[bare]) return FACE_ALIAS[bare];
  const bold = !!style?.isBold;
  const italic = !!style?.isItalic;
  const family = style?.isMono ? 'Courier' : style?.isSerif !== false ? 'Times' : 'Helvetica';
  return base14Style(family, bold, italic);
}

function readRewritePage(page) {
  const transform = page.getTransform();
  const toPdf = mupdf.Matrix.invert(transform);
  const bounds = page.getBounds();
  const chars = [];
  const st = page.toStructuredText('preserve-whitespace');
  let lineId = -1;
  let lineDir = [1, 0];
  try {
    st.walk({
      beginLine(_bbox, _wmode, dir) {
        lineId += 1;
        lineDir = [Number(dir?.[0]) || 0, Number(dir?.[1]) || 0];
        if (!lineDir[0] && !lineDir[1]) lineDir = [1, 0];
      },
      onChar(c, origin, font, size, quad, color) {
        try {
          const pdfOrigin = apply(toPdf, origin[0], origin[1]);
          chars.push({
            c,
            origin: [origin[0], origin[1]],
            pdfOrigin,
            lineId,
            lineDir,
            fontName: font.getName(),
            isBold: font.isBold(),
            isItalic: font.isItalic(),
            isSerif: font.isSerif(),
            isMono: font.isMono(),
            size: Number(size) > 0 ? Number(size) : 10,
            quad: [...quad],
            color: rgb(color) || [0, 0, 0],
          });
        } finally {
          try { font.destroy(); } catch { /* ignore */ }
        }
      },
    });
  } finally {
    try { st.destroy(); } catch { /* ignore */ }
  }
  return {chars, bounds, transform, toPdf};
}

function rectsToDisplay(rects, bounds) {
  const bx0 = bounds[0];
  const by0 = bounds[1];
  const bw = bounds[2] - bx0;
  const bh = bounds[3] - by0;
  const out = [];
  for (const r of Array.isArray(rects) ? rects : []) {
    if (!r || typeof r !== 'object') continue;
    const x = Number(r.x);
    const y = Number(r.y);
    const w = Number(r.w);
    const h = Number(r.h);
    if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(w) || !Number.isFinite(h)) continue;
    if (!(w > 0) || !(h > 0)) continue;
    out.push([
      bx0 + x * bw,
      by0 + y * bh,
      bx0 + (x + w) * bw,
      by0 + (y + h) * bh,
    ]);
  }
  return out;
}

function selectGlyphsByRects(chars, displayRects) {
  const selected = [];
  for (const ch of chars) {
    const [gx0, gy0, gx1, gy1] = quadBounds(ch.quad);
    const cx = (gx0 + gx1) / 2;
    const cy = (gy0 + gy1) / 2;
    for (const [rx0, ry0, rx1, ry1] of displayRects) {
      const rw = rx1 - rx0;
      const rh = ry1 - ry0;
      const tolX = rw < rh && rw < 8 ? Math.min(0.5, rw * 0.08) : 0.5;
      const tolY = Math.min(1.5, Math.max(0.5, rh * 0.15));
      if (cx >= rx0 - tolX && cx <= rx1 + tolX && cy >= ry0 - tolY && cy <= ry1 + tolY) {
        selected.push(ch);
        break;
      }
    }
  }
  return selected;
}

const ALIGN_HYPHEN_RE = /[\u00ad\u2010-\u2015\u2212\ufe58\ufe63\uff0d]/g;

function normalizeAlignText(text) {
  return String(text == null ? '' : text)
    .normalize('NFKC')
    .replace(ALIGN_HYPHEN_RE, '-')
    .replace(/\s+/g, '');
}

function rectCenterOf(displayRects) {
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const [rx0, ry0, rx1, ry1] of displayRects) {
    if (rx0 < x0) x0 = rx0;
    if (ry0 < y0) y0 = ry0;
    if (rx1 > x1) x1 = rx1;
    if (ry1 > y1) y1 = ry1;
  }
  return [(x0 + x1) / 2, (y0 + y1) / 2];
}

const ALIGN_WORD_CHAR_RE = /[\p{L}\p{N}]/u;

function lineBoxesByLineId(allChars) {
  const lines = new Map();
  for (const ch of allChars) {
    if (!ch.c.trim()) continue;
    const box = quadBounds(ch.quad);
    let entry = lines.get(ch.lineId);
    if (!entry) {
      entry = {box: [...box], dir: ch.lineDir || [1, 0]};
      lines.set(ch.lineId, entry);
    } else {
      if (box[0] < entry.box[0]) entry.box[0] = box[0];
      if (box[1] < entry.box[1]) entry.box[1] = box[1];
      if (box[2] > entry.box[2]) entry.box[2] = box[2];
      if (box[3] > entry.box[3]) entry.box[3] = box[3];
    }
  }
  return lines;
}

function lineNearRect(entry, rect) {
  const [lx0, ly0, lx1, ly1] = entry.box;
  const [rx0, ry0, rx1, ry1] = rect;
  const vertical = Math.abs(entry.dir[1]) > Math.abs(entry.dir[0]);
  if (vertical) {
    const tol = Math.min(1.5, Math.max(0.5, (rx1 - rx0) * 0.15));
    return lx0 <= rx1 + tol && lx1 >= rx0 - tol && ly0 <= ry1 + 20 && ly1 >= ry0 - 20;
  }
  const tol = Math.min(1.5, Math.max(0.5, (ry1 - ry0) * 0.15));
  return ly0 <= ry1 + tol && ly1 >= ry0 - tol && lx0 <= rx1 + 20 && lx1 >= rx0 - 20;
}

function candidateAlignLineIds(allChars, rectSelected, displayRects) {
  const ids = new Set(rectSelected.map(ch => ch.lineId));
  const lines = lineBoxesByLineId(allChars);
  for (const [lineId, entry] of lines) {
    if (displayRects.some(r => lineNearRect(entry, r))) ids.add(lineId);
  }
  return ids;
}

function buildAlignCorpus(lineChars) {
  let norm = '';
  const charMap = [];
  const indexMap = [];
  for (let idx = 0; idx < lineChars.length; idx++) {
    const ch = lineChars[idx];
    if (!ch.c.trim()) continue;
    const piece = normalizeAlignText(ch.c);
    for (let i = 0; i < piece.length; i++) {
      norm += piece[i];
      charMap.push(ch);
      indexMap.push(idx);
    }
  }
  return {norm, charMap, indexMap};
}

function isWordBoundaryAt(lineChars, firstIdx, lastIdx, needLeft, needRight) {
  if (needLeft && firstIdx > 0) {
    const prev = lineChars[firstIdx - 1];
    if (prev.lineId === lineChars[firstIdx].lineId && ALIGN_WORD_CHAR_RE.test(normalizeAlignText(prev.c))) return false;
  }
  if (needRight && lastIdx + 1 < lineChars.length) {
    const next = lineChars[lastIdx + 1];
    if (next.lineId === lineChars[lastIdx].lineId && ALIGN_WORD_CHAR_RE.test(normalizeAlignText(next.c))) return false;
  }
  return true;
}

function betterAlignCandidate(cand, best) {
  return !best || cand.overlap > best.overlap || (cand.overlap === best.overlap && cand.dist < best.dist);
}

function scoreAlignOccurrence(charMap, at, len, selectedSet, rectCenter) {
  const occSet = new Set();
  for (let i = at; i < at + len; i++) occSet.add(charMap[i]);
  let overlap = 0;
  for (const ch of occSet) if (selectedSet.has(ch)) overlap += 1;
  const box = union([...occSet]);
  const dist = Math.hypot((box[0] + box[2]) / 2 - rectCenter[0], (box[1] + box[3]) / 2 - rectCenter[1]);
  return {at, occSet, overlap, dist};
}

function pickBestAlignOccurrence(lineChars, corpus, needle, selectedSet, rectCenter) {
  const chars = [...needle];
  const needLeft = ALIGN_WORD_CHAR_RE.test(chars[0]);
  const needRight = ALIGN_WORD_CHAR_RE.test(chars[chars.length - 1]);
  let bestWhole = null;
  let bestSub = null;
  for (let from = 0; from <= corpus.norm.length - needle.length;) {
    const at = corpus.norm.indexOf(needle, from);
    if (at < 0) break;
    from = at + 1;
    const cand = scoreAlignOccurrence(corpus.charMap, at, needle.length, selectedSet, rectCenter);
    const firstIdx = corpus.indexMap[at];
    const lastIdx = corpus.indexMap[at + needle.length - 1];
    if (isWordBoundaryAt(lineChars, firstIdx, lastIdx, needLeft, needRight)) {
      if (betterAlignCandidate(cand, bestWhole)) bestWhole = cand;
    }
    if (betterAlignCandidate(cand, bestSub)) bestSub = cand;
  }
  return bestWhole || bestSub;
}

function alignGlyphsToOriginalText(allChars, rectSelected, displayRects, originalText) {
  const needle = normalizeAlignText(originalText);
  if (!needle) return {chars: rectSelected, aligned: false};
  const lineIds = candidateAlignLineIds(allChars, rectSelected, displayRects);
  if (!lineIds.size) return {chars: rectSelected, aligned: false};
  const lineChars = allChars.filter(ch => lineIds.has(ch.lineId));
  const corpus = buildAlignCorpus(lineChars);
  if (corpus.norm.length < needle.length) return {chars: rectSelected, aligned: false};

  const best = pickBestAlignOccurrence(lineChars, corpus, needle, new Set(rectSelected), rectCenterOf(displayRects));
  if (!best) return {chars: rectSelected, aligned: false};

  const firstIdx = corpus.indexMap[best.at];
  const lastIdx = corpus.indexMap[best.at + needle.length - 1];
  const aligned = [];
  for (let i = firstIdx; i <= lastIdx; i++) {
    const ch = lineChars[i];
    if (best.occSet.has(ch) || !ch.c.trim()) aligned.push(ch);
  }
  return {chars: aligned, aligned: aligned.length > 0};
}

function trimUnchangedSymbolEdges(selectedChars, newText) {
  const raw = String(newText == null ? '' : newText);
  if (!raw) return {chars: selectedChars, text: raw};
  const drawn = selectedChars.filter(ch => ch.c.trim());
  const next = [...raw];
  let start = 0;
  let end = drawn.length;
  let nStart = 0;
  let nEnd = next.length;
  const isSymbol = c => winAnsiByte(c.codePointAt(0)) === null && !isCjkCodePoint(c.codePointAt(0));
  while (end - start > 1 && nEnd - nStart > 1 && isSymbol(drawn[start].c) && drawn[start].c === next[nStart]) {
    start += 1;
    nStart += 1;
  }
  while (end - start > 1 && nEnd - nStart > 1 && isSymbol(drawn[end - 1].c) && drawn[end - 1].c === next[nEnd - 1]) {
    end -= 1;
    nEnd -= 1;
  }
  if (start === 0 && end === drawn.length) return {chars: selectedChars, text: raw};
  const firstIdx = selectedChars.indexOf(drawn[start]);
  const lastIdx = selectedChars.lastIndexOf(drawn[end - 1]);
  return {chars: selectedChars.slice(firstIdx, lastIdx + 1), text: next.slice(nStart, nEnd).join('')};
}
function alignedDisplayRects(selectedChars) {
  const byLine = new Map();
  for (const ch of selectedChars) {
    if (!ch.c.trim()) continue;
    let arr = byLine.get(ch.lineId);
    if (!arr) { arr = []; byLine.set(ch.lineId, arr); }
    arr.push(ch);
  }
  return [...byLine.values()].map(arr => union(arr));
}

function fallbackRedactionRect(ch, protectedBoxes) {
  const box = removalBox(ch) || quadBounds(ch.quad);
  const [x0, y0, x1, y1] = box;
  const w = x1 - x0;
  const h = y1 - y0;
  const fracs = [0.5, 0.25, 0.75, 0.15, 0.85];
  if (w > 0.1 && h > 0.1) {
    for (const fy of fracs) {
      for (const fx of fracs) {
        const px = x0 + w * fx;
        const py = y0 + h * fy;
        const cand = [px - 0.05, py - 0.05, px + 0.05, py + 0.05];
        if (!protectedBoxes.some(obs => intersects(cand, obs, 0))) return cand;
      }
    }
  }
  const cx = (x0 + x1) / 2;
  const cy = (y0 + y1) / 2;
  return [cx - 0.1, cy - 0.1, cx + 0.1, cy + 0.1];
}

function redactRewritePage(page, pagePlans, allChars) {
  const selectedSet = new Set();
  for (const plan of pagePlans) {
    for (const ch of plan.selectedChars) selectedSet.add(ch);
  }
  if (!selectedSet.size) return;

  const protectedBoxes = [];
  for (const ch of allChars) {
    if (selectedSet.has(ch) || !ch.c.trim()) continue;
    const box = removalBox(ch);
    if (box) protectedBoxes.push(box);
  }

  const quads = [];
  for (const ch of selectedSet) {
    if (!ch.c.trim()) continue;
    const rect = safeRedactionRect(ch, protectedBoxes) || fallbackRedactionRect(ch, protectedBoxes);
    const [x0, y0, x1, y1] = rect;
    quads.push([x0, y1, x1, y1, x0, y0, x1, y0]);
  }
  if (!quads.length) return;

  const annot = page.createAnnotation('Redact');
  try {
    annot.setRect(quadBounds(quads.flat()));
    annot.setQuadPoints(quads);
    annot.update();
    page.applyRedactions(
      false,
      mupdf.PDFPage.REDACT_IMAGE_NONE,
      mupdf.PDFPage.REDACT_LINE_ART_NONE,
      mupdf.PDFPage.REDACT_TEXT_REMOVE,
    );
  } finally {
    try { annot.destroy(); } catch { /* ignore */ }
  }
}

function pdfDirection(toPdf, dx, dy) {
  const p0 = apply(toPdf, 0, 0);
  const p1 = apply(toPdf, dx, dy);
  let ux = p1[0] - p0[0];
  let uy = p1[1] - p0[1];
  const len = Math.hypot(ux, uy) || 1;
  return [ux / len, uy / len];
}

const REWRITE_PAGE_MARGIN = 2;
const REWRITE_MIN_SCALE = 85;
const REWRITE_MIN_SIZE = 0.85;

function maxDistanceInBounds(ox, oy, dxPdf, dyPdf, transform, bounds, margin = REWRITE_PAGE_MARGIN) {
  const [sx, sy] = apply(transform, ox, oy);
  const [ex, ey] = apply(transform, ox + dxPdf, oy + dyPdf);
  const vx = ex - sx;
  const vy = ey - sy;
  const minX = bounds[0] + margin;
  const minY = bounds[1] + margin;
  const maxX = bounds[2] - margin;
  const maxY = bounds[3] - margin;
  let tMax = Infinity;
  if (vx > 1e-6) tMax = Math.min(tMax, (maxX - sx) / vx);
  else if (vx < -1e-6) tMax = Math.min(tMax, (minX - sx) / vx);
  if (vy > 1e-6) tMax = Math.min(tMax, (maxY - sy) / vy);
  else if (vy < -1e-6) tMax = Math.min(tMax, (minY - sy) / vy);
  return Math.max(0, Number.isFinite(tMax) ? tMax : 0);
}

function unitDisplayDir(dir) {
  const dx = Number(dir?.[0]) || 0;
  const dy = Number(dir?.[1]) || 0;
  const len = Math.hypot(dx, dy);
  return len > 1e-6 ? [dx / len, dy / len] : [1, 0];
}

function rectNormalThickness(rect, dir) {
  const [dx, dy] = unitDisplayDir(dir);
  return Math.abs(-dy) * (rect[2] - rect[0]) + Math.abs(dx) * (rect[3] - rect[1]);
}

function rectsMergeOnBand(line, r, vertical) {
  if (vertical) {
    const minW = Math.min(line[2] - line[0], r[2] - r[0]);
    const overlapX = Math.min(line[2], r[2]) - Math.max(line[0], r[0]);
    const gapY = Math.max(0, r[1] - line[3], line[1] - r[3]);
    return minW > 0 && overlapX >= minW * 0.5 && gapY <= minW * 2.5;
  }
  const minH = Math.min(line[3] - line[1], r[3] - r[1]);
  const overlapY = Math.min(line[3], r[3]) - Math.max(line[1], r[1]);
  const gapX = Math.max(0, r[0] - line[2], line[0] - r[2]);
  return minH > 0 && overlapY >= minH * 0.5 && gapX <= minH * 2.5;
}

function mergeDisplayLineRects(displayRects, dir = [1, 0]) {
  const [dx, dy] = unitDisplayDir(dir);
  const vertical = Math.abs(dy) > Math.abs(dx);
  const sorted = [...displayRects].sort((a, b) => (vertical ? (a[0] - b[0] || a[1] - b[1]) : (a[1] - b[1] || a[0] - b[0])));
  const lines = [];
  for (const r of sorted) {
    let merged = false;
    for (const line of lines) {
      if (rectsMergeOnBand(line, r, vertical)) {
        line[0] = Math.min(line[0], r[0]);
        line[1] = Math.min(line[1], r[1]);
        line[2] = Math.max(line[2], r[2]);
        line[3] = Math.max(line[3], r[3]);
        merged = true;
        break;
      }
    }
    if (!merged) lines.push([...r]);
  }
  const nxD = -dy;
  const nyD = dx;
  lines.sort((a, b) => {
    const na = ((a[0] + a[2]) / 2) * nxD + ((a[1] + a[3]) / 2) * nyD;
    const nb = ((b[0] + b[2]) / 2) * nxD + ((b[1] + b[3]) / 2) * nyD;
    if (Math.abs(na - nb) > 1) return na - nb;
    const ua = ((a[0] + a[2]) / 2) * dx + ((a[1] + a[3]) / 2) * dy;
    const ub = ((b[0] + b[2]) / 2) * dx + ((b[1] + b[3]) / 2) * dy;
    return ua - ub;
  });
  return lines;
}

function rightClearWidth(lineRect, sx, pageAvailW, lineDir, model, selectedSet) {
  if (Math.abs(lineDir[0] - 1) > 0.01 || Math.abs(lineDir[1]) > 0.01) return pageAvailW;
  const [, ry0, rx1, ry1] = lineRect;
  let maxRightX = model.bounds[2] - REWRITE_PAGE_MARGIN;
  for (const ch of model.chars) {
    if (selectedSet.has(ch) || !ch.c.trim()) continue;
    const [gx0, gy0, , gy1] = quadBounds(ch.quad);
    if (gy0 < ry1 && gy1 > ry0 && gx0 >= rx1 - 1) {
      maxRightX = Math.min(maxRightX, gx0 - 1);
    }
  }
  return Math.min(pageAvailW, Math.max(0, maxRightX - sx));
}

function splitCharsIntoLineBands(lineChars, dir = [1, 0]) {
  const [dx, dy] = unitDisplayDir(dir);
  const nxD = -dy;
  const nyD = dx;
  const items = lineChars.map(ch => {
    const box = quadBounds(ch.quad);
    const cx = (box[0] + box[2]) / 2;
    const cy = (box[1] + box[3]) / 2;
    const thick = Math.max(1, Math.abs(nxD) * (box[2] - box[0]) + Math.abs(nyD) * (box[3] - box[1]));
    return {ch, box, nPos: cx * nxD + cy * nyD, uPos: cx * dx + cy * dy, thick};
  });
  items.sort((a, b) => a.nPos - b.nPos || a.uPos - b.uPos);
  const bands = [];
  for (const item of items) {
    let target = null;
    for (const band of bands) {
      const minT = Math.min(band.thick, item.thick);
      if (Math.abs(item.nPos - band.nPos) <= minT * 0.6) { target = band; break; }
    }
    if (!target) {
      bands.push({nPos: item.nPos, uPos: item.uPos, thick: item.thick, box: [...item.box], chars: [item.ch]});
    } else {
      target.chars.push(item.ch);
      target.box[0] = Math.min(target.box[0], item.box[0]);
      target.box[1] = Math.min(target.box[1], item.box[1]);
      target.box[2] = Math.max(target.box[2], item.box[2]);
      target.box[3] = Math.max(target.box[3], item.box[3]);
      const cx = (target.box[0] + target.box[2]) / 2;
      const cy = (target.box[1] + target.box[3]) / 2;
      target.nPos = cx * nxD + cy * nyD;
      target.thick = Math.max(target.thick, item.thick);
    }
  }
  bands.sort((a, b) => a.nPos - b.nPos || a.uPos - b.uPos);
  return bands;
}

function summarizeDrawnStyle(drawn) {
  const defaultStyle = {fontName: 'Times-Roman', isBold: false, isItalic: false, isSerif: true, isMono: false};
  if (!drawn.length) return {medianSize: 10, style: defaultStyle, color: [0, 0, 0]};
  const sizes = drawn.map(c => c.size).filter(s => s > 0).sort((a, b) => a - b);
  const medianSize = sizes.length ? sizes[Math.floor(sizes.length / 2)] : 10;
  const styleCounts = new Map();
  let style = drawn[0];
  let bestCount = 0;
  for (const ch of drawn) {
    const key = `${ch.fontName}|${ch.isBold}|${ch.isItalic}|${ch.isSerif}|${ch.isMono}`;
    const next = (styleCounts.get(key) || 0) + 1;
    styleCounts.set(key, next);
    if (next > bestCount) { bestCount = next; style = ch; }
  }
  return {medianSize, style, color: style.color || [0, 0, 0]};
}

function charsInDisplayRect(drawn, lineRect) {
  const [rx0, ry0, rx1, ry1] = lineRect;
  const tolX = 0.5;
  const tolY = Math.min(1.5, Math.max(0.5, (ry1 - ry0) * 0.15));
  const out = [];
  for (const ch of drawn) {
    const [gx0, gy0, gx1, gy1] = quadBounds(ch.quad);
    const cx = (gx0 + gx1) / 2;
    const cy = (gy0 + gy1) / 2;
    if (cx >= rx0 - tolX && cx <= rx1 + tolX && cy >= ry0 - tolY && cy <= ry1 + tolY) out.push(ch);
  }
  return out;
}

function maxSpanProjection(points, ox, oy, ux, uy, toPdf) {
  let maxProj = 0;
  for (const [px, py] of points) {
    const pt = apply(toPdf, px, py);
    const proj = (pt[0] - ox) * ux + (pt[1] - oy) * uy;
    if (proj > maxProj) maxProj = proj;
  }
  return maxProj;
}

function buildGlyphBandSlot(band, refRect, summary, model, selectedSet) {
  const arr = band.chars;
  const dir = arr[0].lineDir || [1, 0];
  const [ux, uy] = pdfDirection(model.toPdf, dir[0], dir[1]);
  const [nx, ny] = pdfDirection(model.toPdf, -dir[1], dir[0]);
  arr.sort((a, b) => (a.pdfOrigin[0] * ux + a.pdfOrigin[1] * uy) - (b.pdfOrigin[0] * ux + b.pdfOrigin[1] * uy));
  const [ox, oy] = arr[0].pdfOrigin;

  const glyphPts = [];
  for (const ch of arr) {
    for (let i = 0; i < 8; i += 2) glyphPts.push([ch.quad[i], ch.quad[i + 1]]);
  }
  const maxGlyphProj = maxSpanProjection(glyphPts, ox, oy, ux, uy, model.toPdf);
  const rectPts = [[refRect[0], refRect[1]], [refRect[2], refRect[1]], [refRect[0], refRect[3]], [refRect[2], refRect[3]]];
  const maxRectProj = maxSpanProjection(rectPts, ox, oy, ux, uy, model.toPdf);

  const pageAvailW = maxDistanceInBounds(ox, oy, ux, uy, model.transform, model.bounds);
  const pageAvailH = maxDistanceInBounds(ox, oy, nx, ny, model.transform, model.bounds);
  const [sx] = apply(model.transform, ox, oy);
  const rightClearW = rightClearWidth(refRect, sx, pageAvailW, dir, model, selectedSet);
  const rawW = Math.max(summary.medianSize, maxGlyphProj, maxRectProj);
  const slotWidth = pageAvailW > 0 ? Math.min(pageAvailW, rawW) : rawW;

  return {
    ox, oy, ux, uy, nx, ny,
    size: summary.medianSize,
    slotWidth, pageAvailW, pageAvailH, rightClearW,
    color: summary.color,
    style: summary.style,
  };
}

function buildEmptyRectSlot(lineRect, hasDrawn, summary, model, selectedSet) {
  const [rx0, ry0, rx1, ry1] = lineRect;
  const [ux, uy] = pdfDirection(model.toPdf, 1, 0);
  const [nx, ny] = pdfDirection(model.toPdf, 0, 1);
  const rh = Math.max(4, ry1 - ry0);
  const size = hasDrawn ? summary.medianSize : Math.max(6, Math.min(24, rh * 0.8));
  const baseY = ry0 + rh * 0.8;
  const [ox, oy] = apply(model.toPdf, rx0, baseY);
  const [ex, ey] = apply(model.toPdf, rx1, baseY);
  const pageAvailW = maxDistanceInBounds(ox, oy, ux, uy, model.transform, model.bounds);
  const pageAvailH = maxDistanceInBounds(ox, oy, nx, ny, model.transform, model.bounds);
  const rightClearW = rightClearWidth(lineRect, rx0, pageAvailW, [1, 0], model, selectedSet);
  const rawW = Math.max(size, Math.hypot(ex - ox, ey - oy));
  const slotWidth = pageAvailW > 0 ? Math.min(pageAvailW, rawW) : rawW;

  return {
    ox, oy, ux, uy, nx, ny,
    size, slotWidth, pageAvailW, pageAvailH, rightClearW,
    color: summary.color,
    style: summary.style,
  };
}

function sortSlotsAlongNormal(slots, dir, transform) {
  if (slots.length < 2) return slots;
  const [dx, dy] = unitDisplayDir(dir);
  const nxD = -dy;
  const nyD = dx;
  const tol = Math.max(1, slots[0].size * 0.4);
  return slots.sort((a, b) => {
    const [ax, ay] = apply(transform, a.ox, a.oy);
    const [bx, by] = apply(transform, b.ox, b.oy);
    const na = ax * nxD + ay * nyD;
    const nb = bx * nxD + by * nyD;
    if (Math.abs(na - nb) > tol) return na - nb;
    return (ax * dx + ay * dy) - (bx * dx + by * dy);
  });
}

function buildRewriteSlots(selectedChars, displayRects, model) {
  const drawn = selectedChars.filter(ch => ch.c.trim());
  const selectedSet = new Set(selectedChars);
  const summary = summarizeDrawnStyle(drawn);
  const domDir = drawn.length ? unitDisplayDir(drawn[0].lineDir) : [1, 0];
  const lineRects = mergeDisplayLineRects(displayRects, domDir);
  const slots = [];

  for (const lineRect of lineRects) {
    const lineChars = charsInDisplayRect(drawn, lineRect);
    if (!lineChars.length) {
      slots.push(buildEmptyRectSlot(lineRect, drawn.length > 0, summary, model, selectedSet));
      continue;
    }
    const lineDir = unitDisplayDir(lineChars[0].lineDir);
    const thick = rectNormalThickness(lineRect, lineDir);
    const bands = thick > summary.medianSize * 1.8 ? splitCharsIntoLineBands(lineChars, lineDir) : [{box: lineRect, chars: lineChars}];
    const vertical = Math.abs(lineDir[1]) > Math.abs(lineDir[0]);
    for (const band of bands) {
      const refRect = bands.length === 1
        ? lineRect
        : vertical
          ? [band.box[0], lineRect[1], band.box[2], lineRect[3]]
          : [lineRect[0], band.box[1], lineRect[2], band.box[3]];
      slots.push(buildGlyphBandSlot(band, refRect, summary, model, selectedSet));
    }
  }
  return sortSlotsAlongNormal(slots, domDir, model.transform);
}

function sanitizeRewriteText(raw) {
  let text = String(raw == null ? '' : raw);
  text = text.replace(/\r\n?/g, '\n').replace(/\t/g, ' ');
  text = text.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, '');
  text = text.normalize('NFC');
  let out = '';
  for (const ch of text) {
    const cp = ch.codePointAt(0);
    if (SYMBOL_FALLBACK[cp] !== undefined && cp !== 0x2217 && cp !== 0x2662 && cp !== 0x2192 && cp !== 0x2190 && cp !== 0x2194 && cp !== 0x21d2 && cp !== 0x2208 && cp !== 0x2209 && cp !== 0x226a && cp !== 0x226b) {
      out += SYMBOL_FALLBACK[cp];
    } else {
      out += ch;
    }
  }
  return out;
}

function normalizeCharForFont(ch, nimbusFont) {
  const cp = ch.codePointAt(0);
  if (isCjkCodePoint(cp)) return {kind: 'cjk', text: ch};
  if (winAnsiByte(cp) !== null && nimbusFont.encodeCharacter(cp)) return {kind: 'winansi', text: ch};
  if (nimbusFont.encodeCharacter(cp)) return {kind: 'cid', text: ch};
  if (SYMBOL_FALLBACK[cp] !== undefined) return {kind: 'winansi', text: SYMBOL_FALLBACK[cp]};
  const folded = ch.normalize('NFKD');
  let kept = '';
  for (const part of folded) {
    const pcp = part.codePointAt(0);
    if (pcp >= 0x0300 && pcp <= 0x036f) continue; // strip combining marks
    if (nimbusFont.encodeCharacter(pcp)) kept += part;
  }
  if (kept) {
    const allWin = [...kept].every(c => winAnsiByte(c.codePointAt(0)) !== null);
    return {kind: allWin ? 'winansi' : 'cid', text: kept};
  }
  return {kind: 'winansi', text: '?'};
}

function splitRewriteRuns(lineText, baseName) {
  const nimbusFont = metrics(baseName);
  const koFont = cjkFont();
  const pieces = [];
  let needsCid = false;
  for (const ch of lineText) {
    const item = normalizeCharForFont(ch, nimbusFont);
    if (item.kind === 'cid') needsCid = true;
    pieces.push(item);
  }
  // If any non-CJK char on the line needs Tier 2 Nimbus CID, promote all non-CJK chars
  // on this line to Nimbus CID to avoid mid-token Type1/Type0 switches.
  const runs = [];
  for (const item of pieces) {
    const kind = item.kind === 'cjk' ? 'cjk' : (needsCid ? 'cid' : 'winansi');
    const prev = runs[runs.length - 1];
    if (prev && prev.kind === kind) prev.text += item.text;
    else runs.push({kind, text: item.text, font: kind === 'cjk' ? koFont : nimbusFont, baseName});
  }
  return runs;
}

function measureRewriteRun(run, size) {
  let w = 0;
  for (const ch of run.text) {
    const cp = ch.codePointAt(0);
    const gid = run.font.encodeCharacter(cp);
    const adv = gid ? run.font.advanceGlyph(gid, 0) : (run.kind === 'cjk' ? 1.0 : 0.5);
    w += (adv > 0 ? adv : (run.kind === 'cjk' ? 1.0 : 0.5)) * size;
  }
  return w;
}

function measureRewriteLine(lineText, baseName, size) {
  if (!lineText) return 0;
  const runs = splitRewriteRuns(lineText, baseName);
  let total = 0;
  for (const run of runs) total += measureRewriteRun(run, size);
  return total;
}

function wrapRewriteText(text, baseName, size, slotWidths, scaleFactor = 1, overflowWidth = null) {
  const effWidth = (idx) => {
    const raw = idx < slotWidths.length
      ? slotWidths[idx]
      : (overflowWidth || slotWidths[slotWidths.length - 1] || size * 10);
    return Math.max(size * 0.5, raw / scaleFactor);
  };
  const words = text.trim().split(/\s+/).filter(Boolean);
  if (!words.length) return [];
  const lines = [];
  let current = '';
  for (const word of words) {
    const limit = effWidth(lines.length);
    const trial = current ? `${current} ${word}` : word;
    if (measureRewriteLine(trial, baseName, size) <= limit) {
      current = trial;
      continue;
    }
    if (current) {
      lines.push(current);
      current = '';
    }
    const nextLimit = effWidth(lines.length);
    if (measureRewriteLine(word, baseName, size) <= nextLimit) {
      current = word;
      continue;
    }
    // Break long word/CJK run by Unicode code point without ever dropping a char
    let buf = '';
    for (const ch of word) {
      const next = buf + ch;
      if (buf && measureRewriteLine(next, baseName, size) > effWidth(lines.length)) {
        lines.push(buf);
        buf = ch;
      } else {
        buf = next;
      }
    }
    current = buf;
  }
  if (current) lines.push(current);
  return lines;
}

function ensureNimbusCidFont(doc, page, baseName, cidState) {
  let entry = cidState.get(baseName);
  if (!entry) {
    const font = metrics(baseName);
    const pdfFont = doc.addFont(font);
    entry = {font, pdfFont, mappings: new Map()};
    cidState.set(baseName, entry);
  }
  const resources = ownResources(doc, page);
  let fontsDict = resources.get('Font');
  if (fontsDict.isNull()) { fontsDict = doc.newDictionary(); resources.put('Font', fontsDict); }
  else fontsDict = fontsDict.resolve();

  const resKey = 'FwCid' + baseName.replace(/[^A-Za-z0-9]/g, '');
  let existing = null;
  fontsDict.forEach((value, key) => {
    if (existing) return;
    if (String(key).startsWith(resKey) && value.asIndirect() === entry.pdfFont.asIndirect()) existing = String(key);
  });
  if (existing) return {resName: existing, entry};

  let name = resKey;
  const taken = new Set();
  fontsDict.forEach((_value, key) => taken.add(String(key)));
  while (taken.has(name)) name += 'x';
  fontsDict.put(name, entry.pdfFont);
  return {resName: name, entry};
}

function finalizeCidFonts(doc, cidState) {
  for (const entry of cidState.values()) {
    if (!entry.mappings.size) continue;
    const entries = [...entry.mappings].map(([gid, ch]) => `<${gid.toString(16).padStart(4, '0')}> ${utf16hex(ch)}`);
    let cmap = '/CIDInit /ProcSet findresource begin\n12 dict begin\nbegincmap\n/CIDSystemInfo << /Registry (Adobe) /Ordering (UCS) /Supplement 0 >> def\n/CMapName /FwUnicode def\n/CMapType 2 def\n1 begincodespacerange\n<0000> <FFFF>\nendcodespacerange\n';
    for (let i = 0; i < entries.length; i += 100) {
      const chunk = entries.slice(i, i + 100);
      cmap += `${chunk.length} beginbfchar\n${chunk.join('\n')}\nendbfchar\n`;
    }
    cmap += 'endcmap\nCMapName currentdict /CMap defineresource pop\nend\nend\n';
    entry.pdfFont.put('ToUnicode', doc.addStream(new TextEncoder().encode(cmap), {}));
  }
}

function emitRewriteLinesOps(doc, page, items, baseName, cidState) {
  const nonEmpty = items.filter(item => item && item.lineText);
  if (!nonEmpty.length) return '';
  let out = 'q BT 0 Tc 0 Tw 0 Ts 0 Tr\n';
  for (const item of nonEmpty) {
    const runs = splitRewriteRuns(item.lineText, baseName);
    const [r, g, b] = item.color || [0, 0, 0];
    let lineFontSize = item.fontSize;
    let lineScale = item.hScale;
    const rawW = measureRewriteLine(item.lineText, baseName, lineFontSize);
    const maxW = item.availW;
    if (maxW > 0 && rawW * (lineScale / 100) > maxW) {
      lineScale = Math.max(REWRITE_MIN_SCALE, Math.min(lineScale, Math.floor((maxW / rawW) * 1000) / 10));
      const scaledW = rawW * (lineScale / 100);
      if (scaledW > maxW) lineFontSize = Math.max(item.fontSize * REWRITE_MIN_SIZE, (maxW / scaledW) * lineFontSize);
    }
    out += `${num(r)} ${num(g)} ${num(b)} rg ${num(lineScale)} Tz `;
    out += `${num(item.ux)} ${num(item.uy)} ${num(-item.uy)} ${num(item.ux)} ${num(item.ox)} ${num(item.oy)} Tm `;
    for (const run of runs) {
      if (run.kind === 'winansi') {
        const resName = ensureFont(doc, page, baseName);
        const lit = winAnsi(run.text) || winAnsi('?');
        out += `/${resName} ${num(lineFontSize)} Tf ${lit} Tj `;
      } else if (run.kind === 'cjk') {
        const resName = ensureCjkFont(doc, page);
        out += `/${resName} ${num(lineFontSize)} Tf ${utf16hex(run.text)} Tj `;
      } else {
        const {resName, entry} = ensureNimbusCidFont(doc, page, baseName, cidState);
        let hex = '';
        for (const ch of run.text) {
          const gid = entry.font.encodeCharacter(ch.codePointAt(0)) || entry.font.encodeCharacter(0x3f);
          if (!entry.mappings.has(gid)) entry.mappings.set(gid, ch);
          hex += gid.toString(16).padStart(4, '0');
        }
        out += `/${resName} ${num(lineFontSize)} Tf <${hex}> Tj `;
      }
    }
    out += '\n';
  }
  return out + 'ET Q\n';
}

function buildOverflowItems(lastSlot, extraLines, baseName, fontSize, hScale, leading, overflowWidth) {
  if (!extraLines.length) return [];
  const availH = lastSlot.pageAvailH;
  if (availH > 0 && extraLines.length * leading <= availH) {
    return extraLines.map((lineText, idx) => {
      const step = leading * (idx + 1);
      const ox = lastSlot.ox + lastSlot.nx * step;
      const oy = lastSlot.oy + lastSlot.ny * step;
      let lineScale = hScale;
      const rawW = measureRewriteLine(lineText, baseName, fontSize);
      if (rawW * (lineScale / 100) > overflowWidth && overflowWidth > 0) {
        const needed = (overflowWidth / rawW) * 100;
        lineScale = Math.max(REWRITE_MIN_SCALE, Math.min(lineScale, Math.round(needed * 10) / 10));
      }
      return {
        ox, oy,
        ux: lastSlot.ux, uy: lastSlot.uy,
        color: lastSlot.color,
        availW: lastSlot.pageAvailW,
        lineText,
        fontSize,
        hScale: lineScale,
      };
    });
  }

  // Normal leading would cross the bottom page edge (where MuPDF clips glyphs).
  // Re-wrap the overflow text at progressively tighter fontSize/leading inside pageAvailH.
  const safeAvailH = Math.max(0, availH);
  const restText = extraLines.join(' ');
  const restW = Math.max(overflowWidth, lastSlot.pageAvailW);
  let restFontSize = fontSize;
  let restScale = Math.min(hScale, REWRITE_MIN_SCALE);
  let restLeading = Math.min(leading, restFontSize * 1.15);
  let restLines = wrapRewriteText(restText, baseName, restFontSize, [restW], restScale / 100, restW);

  while (restLines.length * restLeading > safeAvailH && restFontSize > 1.5) {
    restFontSize = Math.max(1.5, Math.round(restFontSize * 0.85 * 100) / 100);
    restLeading = Math.min(leading, restFontSize * 1.15);
    restLines = wrapRewriteText(restText, baseName, restFontSize, [restW], restScale / 100, restW);
  }
  if (restLines.length * restLeading > safeAvailH && restLines.length > 0) {
    restLeading = safeAvailH / restLines.length;
    restFontSize = Math.min(restFontSize, Math.max(1, restLeading > 0 ? restLeading * 0.9 : 1.5));
  }

  return restLines.map((lineText, idx) => {
    const step = restLeading * (idx + 1);
    return {
      ox: lastSlot.ox + lastSlot.nx * step,
      oy: lastSlot.oy + lastSlot.ny * step,
      ux: lastSlot.ux, uy: lastSlot.uy,
      color: lastSlot.color,
      availW: lastSlot.pageAvailW,
      lineText,
      fontSize: restFontSize,
      hScale: restScale,
    };
  });
}

function singleLineItem(slot, lineText, fontSize, hScale, availW = slot.pageAvailW) {
  return {
    ox: slot.ox, oy: slot.oy,
    ux: slot.ux, uy: slot.uy,
    color: slot.color,
    availW,
    lineText,
    fontSize,
    hScale,
  };
}

function fitUnbrokenSingleToken(naturalW, baseSize, availW) {
  const fontSize = (availW / (naturalW * (REWRITE_MIN_SCALE / 100))) * baseSize;
  return fontSize >= baseSize * REWRITE_MIN_SIZE ? {fontSize: Math.min(fontSize, baseSize), hScale: REWRITE_MIN_SCALE} : null;
}

const ADJACENT_PUNCT_RE = /^[,.;:)\]}!?'"”’»›]$/;

function centerNarrowSingleSlot(baseSlot, naturalW, rightSibling) {
  if (!rightSibling || !rightSibling.adjacent || !ADJACENT_PUNCT_RE.test(rightSibling.char)) return baseSlot;
  if (Math.abs(baseSlot.ux - 1) > 0.01 || Math.abs(baseSlot.uy) > 0.01) return baseSlot;
  const totalSpan = rightSibling.origin[0] - baseSlot.ox;
  if (!(totalSpan > naturalW && totalSpan <= baseSlot.slotWidth + baseSlot.size * 0.25)) return baseSlot;
  const slack = totalSpan - naturalW;
  if (!(slack > baseSlot.size * 0.2 && slack < baseSlot.size)) return baseSlot;
  const shift = slack / 2;
  return {...baseSlot, ox: baseSlot.ox + baseSlot.ux * shift, oy: baseSlot.oy + baseSlot.uy * shift};
}

/* availW stops at the next surviving glyph when there is one; wrapping, not
 * further shrinking, handles text that cannot fit at the 85% floors. */
function emitSingleSlotRewrite(doc, page, baseSlot, text, baseName, cidState, rightSibling = null) {
  const baseSize = baseSlot.size;
  const minSize = baseSize * REWRITE_MIN_SIZE;
  const naturalW = measureRewriteLine(text, baseName, baseSize);
  let fontSize = baseSize;
  let hScale = 100;
  let targetSlot = baseSlot;
  if (naturalW > baseSlot.slotWidth && baseSlot.slotWidth > 0) {
    const ratio = baseSlot.slotWidth / naturalW;
    hScale = Math.max(REWRITE_MIN_SCALE, Math.round(ratio * 1000) / 10);
    if (ratio < REWRITE_MIN_SCALE / 100) {
      fontSize = Math.max(minSize, (baseSlot.slotWidth / (naturalW * (REWRITE_MIN_SCALE / 100))) * baseSize);
    }
  } else {
    targetSlot = centerNarrowSingleSlot(baseSlot, naturalW, rightSibling);
  }
  const availW = rightSibling ? targetSlot.rightClearW : targetSlot.pageAvailW;
  const renderedW = measureRewriteLine(text, baseName, fontSize) * (hScale / 100);
  if (renderedW <= availW || (!rightSibling && !(availW > 0))) {
    return emitRewriteLinesOps(doc, page, [singleLineItem(targetSlot, text, fontSize, hScale, availW)], baseName, cidState);
  }
  const fitted = /\s/.test(text.trim()) ? null : fitUnbrokenSingleToken(naturalW, baseSize, availW);
  if (fitted) {
    return emitRewriteLinesOps(doc, page, [singleLineItem(baseSlot, text, fitted.fontSize, fitted.hScale, availW)], baseName, cidState);
  }
  const wrapW = Math.max(minSize * 2, availW);
  const wrapped = wrapRewriteText(text, baseName, minSize, [wrapW], REWRITE_MIN_SCALE / 100, wrapW);
  const items = [singleLineItem(baseSlot, wrapped[0], minSize, REWRITE_MIN_SCALE, wrapW)];
  if (wrapped.length > 1) {
    items.push(...buildOverflowItems(baseSlot, wrapped.slice(1), baseName, minSize, REWRITE_MIN_SCALE, baseSize * 1.2, wrapW));
  }
  return emitRewriteLinesOps(doc, page, items, baseName, cidState);
}

function chooseMultiSlotWrap(text, baseName, baseSize, minSize, slotCount, wrapWidths, overflowWidth) {
  let fontSize = baseSize;
  let hScale = 100;
  let wrapped = wrapRewriteText(text, baseName, fontSize, wrapWidths, 1, overflowWidth);
  if (wrapped.length <= slotCount) return {fontSize, hScale, wrapped};
  const candidates = [
    {size: baseSize, scale: REWRITE_MIN_SCALE},
    {size: minSize, scale: REWRITE_MIN_SCALE},
  ];
  for (const cand of candidates) {
    const trial = wrapRewriteText(text, baseName, cand.size, wrapWidths, cand.scale / 100, overflowWidth);
    if (trial.length < wrapped.length) {
      fontSize = cand.size;
      hScale = cand.scale;
      wrapped = trial;
    }
    if (wrapped.length <= slotCount) break;
  }
  return {fontSize, hScale, wrapped};
}

function measureSlotLeading(slots, baseSize) {
  const baseSlot = slots[0];
  const steps = [];
  for (let i = 1; i < slots.length; i++) {
    const step = (slots[i].ox - slots[i - 1].ox) * baseSlot.nx + (slots[i].oy - slots[i - 1].oy) * baseSlot.ny;
    if (step > baseSize * 0.5) steps.push(step);
  }
  if (!steps.length) return baseSize * 1.2;
  steps.sort((a, b) => a - b);
  return steps[Math.floor(steps.length / 2)];
}

function buildInSlotItems(slots, wrapped, wrapWidths, baseName, fontSize, hScale) {
  const items = [];
  const count = Math.min(wrapped.length, slots.length);
  for (let i = 0; i < count; i++) {
    const lineText = wrapped[i];
    if (!lineText) continue;
    const targetW = wrapWidths[i];
    let lineScale = hScale;
    const rawW = measureRewriteLine(lineText, baseName, fontSize);
    if (rawW * (lineScale / 100) > targetW && targetW > 0) {
      const needed = (targetW / rawW) * 100;
      lineScale = Math.max(REWRITE_MIN_SCALE, Math.min(lineScale, Math.round(needed * 10) / 10));
    }
    items.push(singleLineItem(slots[i], lineText, fontSize, lineScale));
  }
  return items;
}

function emitMultiSlotRewrite(doc, page, slots, text, baseName, cidState) {
  const baseSize = slots[0].size;
  const minSize = baseSize * REWRITE_MIN_SIZE;
  const baseWidths = slots.map(s => Math.max(baseSize, s.slotWidth));
  const lastSlot = slots[slots.length - 1];
  const blockW = Math.max(...baseWidths);
  const overflowWidth = Math.max(baseSize, lastSlot.pageAvailW > 0 ? Math.min(lastSlot.pageAvailW, blockW) : blockW);
  const wrapWidths = [...baseWidths];
  if (lastSlot.rightClearW > wrapWidths[wrapWidths.length - 1]) {
    wrapWidths[wrapWidths.length - 1] = Math.min(lastSlot.rightClearW, overflowWidth);
  }
  const {fontSize, hScale, wrapped} = chooseMultiSlotWrap(text, baseName, baseSize, minSize, slots.length, wrapWidths, overflowWidth);
  const leading = measureSlotLeading(slots, baseSize);
  const items = buildInSlotItems(slots, wrapped, wrapWidths, baseName, fontSize, hScale);
  if (wrapped.length > slots.length) {
    items.push(...buildOverflowItems(lastSlot, wrapped.slice(slots.length), baseName, fontSize, hScale, leading, overflowWidth));
  }
  return emitRewriteLinesOps(doc, page, items, baseName, cidState);
}

function planSourceFont(plan) {
  const drawn = plan.selectedChars.filter(ch => ch.c.trim());
  const fontName = drawn[0]?.fontName;
  return fontName && drawn.every(ch => ch.fontName === fontName) ? fontName : null;
}

/* Source-font text that fits the old word's slot, drawn at 100 Tz. Words of
 * a font without a /space glyph are spaced with a 0.25 em TJ adjustment. */
function sourceTextWidth(page, resolved, size) {
  const measure = makePageFontMeasurer(page);
  const state = {fontSize: size, charSpace: 0, wordSpace: 0};
  return resolved.words.reduce((sum, w) => sum + (w.width ?? measure(resolved.resName, w.bytes, state)), 0)
    + size * 0.25 * (resolved.words.length - 1);
}

const sourceWordsTJ = (resolved) => `[${resolved.words.map(w => w.pdfLiteral).join(' -250 ')}] TJ`;

function tryEmitSourceFontRewrite(page, plan, text) {
  const fontName = plan && plan.slots.length === 1 ? planSourceFont(plan) : null;
  const slot = plan?.slots[0];
  const opts = {expectedResName: plan?.src?.fontName, usedCids: plan?.usedCids};
  const resolved = fontName ? resolveSourceFontEncoding(page, fontName, text.trim(), slot.size, mupdf, opts) : null;
  if (!resolved) return null;
  const width = sourceTextWidth(page, resolved, slot.size);
  if (!Number.isFinite(width) || (slot.slotWidth > 0 && width > slot.slotWidth + 0.8)) return null;
  if (slot.pageAvailW > 0 && width > slot.pageAvailW) return null;
  const [r, g, b] = slot.color || [0, 0, 0];
  const shown = sourceWordsTJ(resolved);
  return `q BT 0 Tc 0 Tw 0 Ts 0 Tr\n${num(r)} ${num(g)} ${num(b)} rg 100 Tz ${num(slot.ux)} ${num(slot.uy)} ${num(-slot.uy)} ${num(slot.ux)} ${num(slot.ox)} ${num(slot.oy)} Tm /${resolved.resName} ${num(slot.size)} Tf ${shown}\nET Q\n`;
}

function rewriteLineText(rawNewText) {
  // '\n' in newText is a soft break: normalize newlines to single spaces so words reflow across slots
  return sanitizeRewriteText(rawNewText).replace(/^\n+|\n+$/g, '').replace(/[ ]*\n+[ ]*/g, ' ');
}

function fallbackOverflows(slots, text, baseName) {
  const size = slots[0].size;
  if (slots.length === 1) return measureRewriteLine(text, baseName, size) > slots[0].slotWidth + 0.8;
  const widths = slots.map(s => Math.max(size, s.slotWidth));
  return wrapRewriteText(text, baseName, size, widths, 1, widths[widths.length - 1]).length > slots.length;
}

/* Returns null when strict fitting would need squeezing or extra lines. */
function emitRewriteEdit(doc, page, slots, rawNewText, cidState, rightOrigin = null, plan = null, strict = false) {
  const text = rewriteLineText(rawNewText);
  if (!text.trim() || !slots.length) return '';
  const sourceOps = tryEmitSourceFontRewrite(page, plan, text);
  if (sourceOps) return sourceOps;
  const baseName = base14FromStyle(slots[0].style);
  if (strict && fallbackOverflows(slots, text, baseName)) return null;
  if (slots.length === 1) return emitSingleSlotRewrite(doc, page, slots[0], text, baseName, cidState, rightOrigin);
  return emitMultiSlotRewrite(doc, page, slots, text, baseName, cidState);
}

function toUint8Array(input) {
  if (input instanceof Uint8Array) return input;
  if (input instanceof ArrayBuffer) return new Uint8Array(input);
  if (ArrayBuffer.isView(input)) return new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
  if (input?.bytes instanceof Uint8Array) return input.bytes;
  throw unavailableError(new TypeError('sourceBytes must be a Uint8Array'));
}

function openRewriteDoc(bytes) {
  const head = String.fromCharCode(...bytes.slice(0, Math.min(1024, bytes.byteLength)));
  if (bytes.byteLength < 5 || !head.includes('%PDF-')) throw unavailableError(new Error('not a PDF'));
  const doc = mupdf.Document.openDocument(bytes, 'application/pdf').asPDF();
  if (!doc) throw unavailableError(new Error('not a PDF'));
  if (doc.needsPassword()) {
    try { doc.authenticatePassword(''); } catch { /* best effort */ }
  }
  return doc;
}

function groupRewriteEditsByPage(edits, pageCount) {
  const byPage = new Map();
  for (const edit of Array.isArray(edits) ? edits : []) {
    if (!edit || typeof edit !== 'object') continue;
    const pageIndex = edit.pageIndex;
    if (!Number.isInteger(pageIndex) || pageIndex < 0 || pageIndex >= pageCount) continue;
    if (!Array.isArray(edit.rects) || !edit.rects.length) continue;
    let group = byPage.get(pageIndex);
    if (!group) { group = []; byPage.set(pageIndex, group); }
    group.push(edit);
  }
  return byPage;
}

function isIdentityMatrix(m) {
  const id = [1, 0, 0, 1, 0, 0];
  return Array.isArray(m) && m.length === 6 && m.every((v, i) => Math.abs(v - id[i]) < 1e-3);
}

function restoreTextStateOps(show, matrix = show.lineMatrix) {
  const tm = matrix.map(num).join(' ');
  return `BT /${show.fontName} ${num(show.fontSize)} Tf ${num(show.hScale)} Tz ${num(show.charSpace)} Tc ${num(show.wordSpace)} Tw ${num(show.rise)} Ts ${show.renderMode} Tr ${num(show.leading)} TL ${tm} Tm `;
}

const SPLICE_SAFE_NEXT_OPS = new Set(['Tm', 'Td', 'TD', 'T*', 'ET']);
const SPLICE_SKIP_OPS = new Set(['g', 'G', 'rg', 'RG', 'k', 'K', 'sc', 'SC', 'scn', 'SCN', 'cs', 'CS', 'Tf', 'Tc', 'Tw', 'Tz', 'Ts', 'Tr', 'TL']);

const CONTENT_TOKEN_RE = /\s+|%[^\r\n]*|(\()|(<<|>>|<[\da-fA-F\s]*>|[[\]{}])|\/[^\s()<>[\]{}/%]*|[+-]?(?:\d+\.?\d*|\.\d+)|([^\s()<>[\]{}/%]+)/y;

function skipLiteralString(src, i) {
  for (let depth = 0; i < src.length; i++) {
    if (src[i] === '\\') i++;
    else if (src[i] === '(') depth++;
    else if (src[i] === ')' && --depth === 0) return i + 1;
  }
  return src.length;
}

/* Content-stream tokens from `from`: operators, and 'delim' for strings,
 * arrays, dicts and anything unreadable. Comments, names and numbers are skipped. */
function* contentTokens(src, from = 0) {
  for (let i = from; i < src.length;) {
    CONTENT_TOKEN_RE.lastIndex = i;
    const m = CONTENT_TOKEN_RE.exec(src);
    if (!m) { yield {kind: 'delim'}; return; }
    i = m[1] ? skipLiteralString(src, i) : CONTENT_TOKEN_RE.lastIndex;
    if (m[1] || m[2]) yield {kind: 'delim'};
    else if (m[3]) yield {kind: 'op', value: m[3]};
  }
}

function onlySkipOps(slice) {
  for (const t of contentTokens(slice)) if (t.kind !== 'op' || !SPLICE_SKIP_OPS.has(t.value)) return false;
  return true;
}

function nextOpAllowsSplice(latin1, offset) {
  for (const t of contentTokens(latin1, offset)) {
    if (t.kind === 'op' && !SPLICE_SKIP_OPS.has(t.value)) return SPLICE_SAFE_NEXT_OPS.has(t.value);
  }
  return false;
}

function readMissingWidth(fontObj) {
  const desc = fontObj.get('FontDescriptor');
  if (desc.isNull()) return NaN;
  const missObj = desc.resolve().get('MissingWidth');
  return !missObj.isNull() && missObj.isNumber() ? missObj.asNumber() : NaN;
}

function readSimpleFontWidths(fontObj) {
  const widthsObj = fontObj.get('Widths');
  const firstObj = fontObj.get('FirstChar');
  if (widthsObj.isNull() || !widthsObj.isArray() || firstObj.isNull() || !firstObj.isNumber()) return null;
  const widths = [];
  for (let i = 0; i < widthsObj.length; i++) {
    const item = widthsObj.get(i);
    widths.push(item.isNumber() ? item.asNumber() : NaN);
  }
  return {kind: 'widths', firstChar: firstObj.asNumber(), widths, missingWidth: readMissingWidth(fontObj)};
}

function readType0Widths(fontObj) {
  const subtype = fontObj.get('Subtype');
  const encoding = fontObj.get('Encoding');
  const desc = fontObj.get('DescendantFonts');
  if (subtype.isNull() || subtype.asName() !== 'Type0' || encoding.isNull() || !encoding.isName() || encoding.asName() !== 'Identity-H') return null;
  const descFont = desc.isArray() && desc.length === 1 ? desc.get(0).resolve() : null;
  const widths = descFont ? readCidWidths(descFont) : null;
  return widths ? {kind: 'cid', codeBytes: 2, widths} : null;
}

function loadFontWidthEntry(fontDict, fontName) {
  const raw = fontDict.get(fontName);
  if (!raw || raw.isNull()) return null;
  const fontObj = raw.resolve();
  const type0 = readType0Widths(fontObj);
  if (type0) return type0;
  const simple = readSimpleFontWidths(fontObj);
  if (simple) return simple;
  const baseObj = fontObj.get('BaseFont');
  const bare = baseObj.isNull() ? '' : String(baseObj.asName() || '').replace(/^[A-Z]{6}\+/, '');
  return BASE14.includes(bare) ? {kind: 'base14', font: metrics(bare)} : null;
}

function pageFontDict(page) {
  const resources = page.getObject().getInheritable('Resources');
  const fontDict = !resources.isNull() ? resources.resolve().get('Font') : null;
  return fontDict && !fontDict.isNull() ? fontDict.resolve() : null;
}

function simpleGlyphWidth(info, b, fontSize) {
  if (info.kind === 'base14') {
    const gid = info.font.encodeCharacter(b);
    return gid ? info.font.advanceGlyph(gid, 0) * fontSize : NaN;
  }
  const idx = b - info.firstChar;
  const rawW = idx >= 0 && idx < info.widths.length ? info.widths[idx] : info.missingWidth;
  return (rawW / 1000) * fontSize;
}

/* Advance before Tz. Word spacing applies to single-byte code 32 only (ISO 32000-1 9.3.3). */
function measureCodes(info, bytes, state) {
  const step = info.codeBytes || 1;
  if (bytes.length % step) return NaN;
  let adv = 0;
  for (let i = 0; i < bytes.length; i += step) {
    const w = step === 2 ? widthForCid(info.widths, (bytes[i] << 8) | bytes[i + 1], state.fontSize) : simpleGlyphWidth(info, bytes[i], state.fontSize);
    if (!Number.isFinite(w)) return NaN;
    adv += w + state.charSpace + (step === 1 && bytes[i] === 32 ? state.wordSpace : 0);
  }
  return adv;
}

function makePageFontMeasurer(page) {
  const resolvedDict = pageFontDict(page);
  const cache = new Map();
  const entry = (fontName) => {
    if (!resolvedDict || !fontName) return null;
    if (!cache.has(fontName)) cache.set(fontName, loadFontWidthEntry(resolvedDict, fontName));
    return cache.get(fontName);
  };
  const measure = (fontName, bytes, state) => {
    const info = entry(fontName);
    return info ? measureCodes(info, bytes, state) : NaN;
  };
  measure.codeBytes = (fontName) => entry(fontName)?.codeBytes || 1;
  measure.fontRef = (fontName) => (resolvedDict && fontName ? resolvedDict.get(fontName) : null);
  return measure;
}

function pageContentStreams(page) {
  const contents = page.getObject().get('Contents');
  if (contents.isNull()) return [];
  const out = [];
  const count = contents.isArray() ? contents.length : 1;
  for (let i = 0; i < count; i++) {
    const ref = contents.isArray() ? contents.get(i) : contents;
    if (ref.isStream()) out.push(ref);
  }
  return out;
}

function readStreamLatin1(streamObj) {
  const buf = streamObj.readStream();
  try {
    const u8 = buf.asUint8Array();
    let out = '';
    for (let i = 0; i < u8.length; i += 8192) {
      out += String.fromCharCode(...u8.subarray(i, i + 8192));
    }
    return {bytes: u8.slice(), latin1: out};
  } finally {
    buf.destroy();
  }
}

function writeStreamLatin1(streamObj, latin1) {
  const out = new Uint8Array(latin1.length);
  for (let i = 0; i < latin1.length; i++) out[i] = latin1.charCodeAt(i) & 0xff;
  streamObj.writeStream(out);
}

function horizontalEditDrawn(selectedChars, slot) {
  if (!slot || Math.abs(slot.ux - 1) > 0.01 || Math.abs(slot.uy) > 0.01) return null;
  const drawn = selectedChars.filter(ch => ch.c.trim());
  return drawn.length ? drawn : null;
}

function survivingCharsOnLine(allChars, lineId, allSelectedSet) {
  return allChars.filter(ch => ch.lineId === lineId && !allSelectedSet.has(ch) && ch.c.trim());
}

function leftmostAfterX(chars, minX) {
  let best = null;
  for (const ch of chars) {
    if (ch.pdfOrigin[0] > minX && (!best || ch.pdfOrigin[0] < best.pdfOrigin[0])) best = ch;
  }
  return best;
}

function isAdjacentChars(allChars, firstCh, nextCh) {
  const firstIdx = allChars.indexOf(firstCh);
  const nextIdx = allChars.indexOf(nextCh);
  if (firstIdx < 0 || nextIdx <= firstIdx) return false;
  for (let i = firstIdx + 1; i < nextIdx; i++) {
    if (!allChars[i].c.trim()) return false;
  }
  return true;
}

function findRightSibling(selectedChars, allChars, allSelectedSet, slot) {
  const drawn = horizontalEditDrawn(selectedChars, slot);
  if (!drawn) return null;
  const lineId = drawn[0].lineId;
  if (drawn.some(ch => ch.lineId !== lineId)) return null;
  const lastDrawn = drawn.reduce((a, b) => (b.pdfOrigin[0] > a.pdfOrigin[0] ? b : a));
  const best = leftmostAfterX(survivingCharsOnLine(allChars, lineId, allSelectedSet), lastDrawn.pdfOrigin[0] + 0.5);
  if (!best) return null;
  return {origin: best.pdfOrigin, char: best.c, adjacent: isAdjacentChars(allChars, lastDrawn, best)};
}

const GAP_MIN_UNITS = 150;
const GAP_MAX_UNITS = 1200;
const MAX_TRACKING_EM = 0.010;

function showScaleX(show) {
  return show.textMatrix[0] * (show.hScale / 100);
}

function isInlineShow(show) {
  const [a, b, c] = show.textMatrix;
  return (show.kind === 'TJ' || show.kind === 'Tj') && !!show.fontName && isIdentityMatrix(show.ctm)
    && Math.abs(show.rise) < 0.01 && a > 0 && Math.abs(b) < 1e-6 && Math.abs(c) < 1e-6;
}

/* Every TJ part with its x span on the baseline; null if a width is unknown. */
function layoutShow(show, measure) {
  const scaleX = showScaleX(show);
  let x = show.textMatrix[4];
  const out = [];
  for (const part of show.parts) {
    const w = part.type === 'string'
      ? measure(show.fontName, part.bytes, show) * scaleX
      : -(part.value / 1000) * show.fontSize * scaleX;
    if (!Number.isFinite(w)) return null;
    out.push({part, x0: x, x1: x + w});
    x += w;
  }
  return out;
}

function scanPageShows(page) {
  const measure = makePageFontMeasurer(page);
  const streams = pageContentStreams(page).map(streamObj => ({streamObj, ...readStreamLatin1(streamObj)}));
  for (const entry of streams) entry.parsed = scanTextShows(entry.bytes, {measure});
  const cids = new Map();
  const usedCids = (fontName) => {
    if (!cids.has(fontName)) cids.set(fontName, collectCids(streams, fontName, measure.codeBytes(fontName)));
    return cids.get(fontName);
  };
  return {measure, streams, codeBytes: measure.codeBytes, usedCids};
}

/* The 2-byte codes a Type0 resource actually draws on the page. */
function collectCids(streams, fontName, codeBytes) {
  const out = new Set();
  if (codeBytes !== 2) return out;
  for (const show of streams.flatMap(entry => entry.parsed.shows)) {
    if (show.fontName !== fontName) continue;
    for (const part of show.parts) {
      for (let i = 0; part.type === 'string' && i + 1 < part.bytes.length; i += 2) out.add((part.bytes[i] << 8) | part.bytes[i + 1]);
    }
  }
  return out;
}

function* inlineShowsAt(scan, y) {
  for (const entry of scan.streams) {
    if (entry.parsed.diagnostics.length) continue;
    for (const show of entry.parsed.shows) {
      if (isInlineShow(show) && Math.abs(show.textMatrix[5] - y) < 0.5) yield {entry, show};
    }
  }
}

/* x span of each 1- or 2-byte glyph code of a string part. */
function partGlyphs(scan, show, part, x0) {
  const step = scan.codeBytes(show.fontName);
  const scale = showScaleX(show);
  const out = [];
  for (let i = 0; i + step <= part.bytes.length; i += step) {
    const at = x0 + scan.measure(show.fontName, part.bytes.subarray(0, i), show) * scale;
    out.push({x: at, w: scan.measure(show.fontName, part.bytes.subarray(i, i + step), show) * scale});
  }
  return out;
}

const colorKey = (color) => (color || [0, 0, 0]).map(num).join(',');

/* Before redaction merges the word's gaps: the show drawing a horizontal
 * single-slot edit and the old word's x span measured from its glyphs. */
function captureEditSpan(scan, plan) {
  const drawn = plan.slots.length === 1 ? horizontalEditDrawn(plan.selectedChars, plan.slots[0]) : null;
  if (!drawn || drawn.some(ch => ch.lineId !== drawn[0].lineId)) return null;
  const xs = drawn.map(ch => ch.pdfOrigin[0]);
  const first = Math.min(...xs);
  const last = Math.max(...xs);
  for (const {show} of inlineShowsAt(scan, drawn[0].pdfOrigin[1])) {
    const glyphs = (layoutShow(show, scan.measure) || []).flatMap(({part, x0}) => (part.bytes ? partGlyphs(scan, show, part, x0) : []));
    const end = glyphs.find(gl => Math.abs(gl.x - last) < 0.5);
    if (end && glyphs.some(gl => Math.abs(gl.x - first) < 0.5)) {
      return {
        y: show.textMatrix[5], lmX: show.lineMatrix[4], tmX: show.textMatrix[4], fontName: show.fontName,
        fontRef: scan.measure.fontRef(show.fontName), colorKey: colorKey(drawn[0].color), oldStart: first, oldEnd: end.x + end.w,
      };
    }
  }
  return null;
}

function chainLinks(entry, prev, cur) {
  const [, , , , lx, ly] = prev.lineMatrix;
  return isInlineShow(cur) && !prev.uncertain && !cur.uncertain && Math.abs(cur.textMatrix[5] - prev.textMatrix[5]) < 0.5
    && Math.abs(cur.lineMatrix[4] - lx) < 0.5 && Math.abs(cur.lineMatrix[5] - ly) < 0.5
    && onlySkipOps(entry.latin1.slice(prev.end, cur.start));
}

/* Every str/gap part of a chain on one x axis, with the raw operators between shows. */
function flattenChainParts(entry, shows, layouts) {
  const parts = [];
  shows.forEach((show, k) => {
    if (k) parts.push({kind: 'join', showIdx: k, show, raw: entry.latin1.slice(shows[k - 1].end, show.start)});
    for (const e of layouts[k]) parts.push({kind: e.part.type === 'string' ? 'str' : 'gap', showIdx: k, show, part: e.part, x0: e.x0, x1: e.x1});
  });
  return parts;
}

function acceptChain(scan, entry, shows) {
  if (!shows.length || !nextOpAllowsSplice(entry.latin1, shows[shows.length - 1].end)) return null;
  const layouts = shows.map(show => layoutShow(show, scan.measure));
  if (layouts.some(l => !l)) return null;
  return {entry, shows, parts: flattenChainParts(entry, shows, layouts), y: shows[0].textMatrix[5], lmX: shows[0].lineMatrix[4], x: shows[0].textMatrix[4]};
}

/* Runs of inline shows on one baseline and line matrix separated only by
 * colour/text-state operators; a run is spliced as one unit. */
function buildInlineChains(scan) {
  const chains = [];
  for (const entry of scan.streams) {
    if (entry.parsed.diagnostics.length) continue;
    let run = [];
    const close = () => {
      const chain = acceptChain(scan, entry, run);
      if (chain) chains.push(chain);
      run = [];
    };
    for (const show of entry.parsed.shows) {
      if (run.length && chainLinks(entry, run[run.length - 1], show)) { run.push(show); continue; }
      close();
      if (isInlineShow(show)) run = [show];
    }
    close();
  }
  return chains;
}

function chainForEdit(chains, src) {
  let best = null;
  for (const c of chains) {
    if (Math.abs(c.y - src.y) < 0.5 && Math.abs(c.lmX - src.lmX) < 0.5 && c.x <= src.oldStart + 1 && (!best || c.x > best.x)) best = c;
  }
  return best;
}

/* Which show draws the replacement when the hole spans show boundaries: the
 * side whose font and colour the old word had, else a pinned item in place. */
function holePlacement(chain, a, b, src, colorAt) {
  const {parts, shows} = chain;
  const sideA = a >= 0 ? parts[a] : null;
  const sideB = b < parts.length ? parts[b] : null;
  if (!parts.slice(a + 1, b).some(p => p.kind === 'join')) return {place: 'same', show: (sideA || sideB)?.show ?? shows[0]};
  const matches = (p) => !!p && p.show.fontName === src.fontName && colorAt(p) === src.colorKey;
  if (matches(sideA)) return {place: 'a', show: sideA.show};
  if (matches(sideB)) return {place: 'b', show: sideB.show};
  return {place: 'a', show: sideA?.show ?? shows[0], forcePinned: true};
}

/* After redaction: the strings either side of the merged hole (a, b), in
 * chain-global indices; every adjustment between them is consumed. */
function findChainHole(chain, src, colorAt) {
  const {parts} = chain;
  let a = -1;
  let b = parts.length;
  parts.forEach((p, i) => { if (p.kind === 'str' && p.x1 <= src.oldStart + 1) a = i; });
  for (let i = parts.length - 1; i > a; i--) {
    if (parts[i].kind === 'str' && parts[i].x0 >= src.oldEnd - 1) b = i;
  }
  for (let i = a + 1; i < b; i++) if (parts[i].kind === 'str') return null;
  const xCut = a >= 0 ? parts[a].x1 : chain.x;
  const right = b < parts.length ? parts[b].x0 - src.oldEnd : null;
  return {a, b, left: src.oldStart - xCut, right, ...holePlacement(chain, a, b, src, colorAt)};
}

function inlineItemWords(page, hole, show, scan) {
  const text = rewriteLineText(hole.plan.newText).trim();
  if (!text) return [];
  const fontName = planSourceFont(hole.plan);
  const opts = {expectedResName: show.fontName, usedCids: scan.usedCids(show.fontName)};
  const res = fontName ? resolveSourceFontEncoding(page, fontName, text, show.fontSize, mupdf, opts) : null;
  if (!res || res.resName !== show.fontName) return null;
  const words = res.words.map(wd => ({...wd, w: scan.measure(show.fontName, wd.bytes, show) * showScaleX(show)}));
  return words.every(wd => Number.isFinite(wd.w)) ? words : null;
}

const showUnit = (show) => (show.fontSize * showScaleX(show)) / 1000;

/* Strings, gaps, joins and edit items of one chain; deleting a word also
 * drops one of its two gaps. */
function buildChainTokens(page, chain, holes, scan) {
  const {parts, entry} = chain;
  const tokens = [];
  const gap = (show, w, x0, text) => tokens.push({kind: 'gap', show, unit: showUnit(show), w, w0: w, units: w / showUnit(show), x0, text});
  const pushPart = (p) => {
    const text = p.part ? entry.latin1.slice(p.part.start, p.part.end) : '';
    if (p.kind === 'join') tokens.push(p);
    else if (p.kind === 'str') tokens.push({kind: 'str', show: p.show, unit: showUnit(p.show), w: p.x1 - p.x0, w0: p.x1 - p.x0, x0: p.x0, text});
    else gap(p.show, p.x1 - p.x0, p.x0, text);
  };
  let i = 0;
  for (const h of holes) {
    for (; i <= h.a; i++) pushPart(parts[i]);
    const joins = parts.slice(h.a + 1, h.b).filter(p => p.kind === 'join');
    const words = h.forcePinned ? null : inlineItemWords(page, h, h.show, scan);
    const drop = words && !words.length;
    const left = drop && h.right === null ? 0 : h.left;
    const right = drop && h.right !== null ? 0 : h.right;
    const w0 = h.src.oldEnd - h.src.oldStart + (h.left - left) + (h.right === null ? 0 : h.right - right);
    if (h.place === 'b') tokens.push(...joins);
    gap(h.show, left, h.src.oldStart - h.left);
    tokens.push({
      kind: 'item', show: h.show, unit: showUnit(h.show), codeBytes: scan.codeBytes(h.show.fontName), hole: h, words, w0, w: w0,
      x0: h.src.oldStart - (h.left - left), track: 0, forcePinned: !!h.forcePinned, pinned: !!h.forcePinned,
    });
    if (h.place !== 'b') tokens.push(...joins);
    if (right !== null) gap(parts[h.b].show, right, h.src.oldEnd);
    i = h.b;
  }
  for (; i < parts.length; i++) pushPart(parts[i]);
  return tokens;
}

function waterFill(caps, amount) {
  const out = caps.map(() => 0);
  let rest = amount;
  let open = caps.map((_, i) => i).filter(i => caps[i] > 1e-6);
  while (rest > 1e-6 && open.length) {
    const share = rest / open.length;
    for (const i of open) {
      const take = Math.min(share, caps[i] - out[i]);
      out[i] += take;
      rest -= take;
    }
    open = open.filter(i => caps[i] - out[i] > 1e-6);
  }
  return {out, rest: Math.max(0, rest)};
}

function lineContext(model, y, size, segStart, segEnd) {
  const rights = new Map();
  const overlaps = new Set();
  for (const ch of model.chars) {
    const dy = Math.abs(ch.pdfOrigin[1] - y);
    if (dy < 1 || dy > 3 * size || !ch.c.trim()) continue;
    const x = ch.pdfOrigin[0];
    const advance = Math.hypot(ch.quad[2] - ch.quad[0], ch.quad[3] - ch.quad[1]);
    rights.set(ch.lineId, Math.max(rights.get(ch.lineId) ?? -Infinity, x + advance));
    if (x >= segStart - 1 && x <= segEnd + 1) overlaps.add(ch.lineId);
  }
  if (!overlaps.size) return null;
  const colRight = Math.max(segEnd, ...[...overlaps].map(id => rights.get(id)));
  return {colRight, justified: segEnd >= colRight - 1.5};
}

const glyphGaps = (it) => it.words.reduce((n, wd) => n + wd.bytes.length / it.codeBytes - 1, 0);
const trackLimit = (it) => MAX_TRACKING_EM * it.show.fontSize * showScaleX(it.show);

/* Compress word gaps (floor 0.70 median, 1.5 pt), then track the replaced
 * words by up to 0.010 em of their own font per glyph. Mutates only when everything fits. */
function compressSegment(gaps, items, delta, med) {
  const floor = Math.max(0.7 * med, 1.5);
  const fill = waterFill(gaps.map(gp => Math.max(0, gp.w - floor)), delta);
  const totalCap = items.reduce((sum, it) => sum + trackLimit(it) * glyphGaps(it), 0);
  if (fill.rest > totalCap + 1e-6) return false;
  gaps.forEach((gp, i) => { gp.w -= fill.out[i]; });
  const ratio = totalCap > 0 ? Math.min(1, fill.rest / totalCap) : 0;
  for (const it of items) {
    it.track = ratio * trackLimit(it);
    it.w -= it.track * glyphGaps(it);
  }
  return true;
}

function sizeInlineItems(items, gaps) {
  const med = gaps.map(gp => gp.w).sort((x, y) => x - y)[gaps.length >> 1] ?? NaN;
  for (const it of items) {
    it.inner = Number.isFinite(med) ? med : 0.25 * it.show.fontSize * showScaleX(it.show);
    it.w = it.words.reduce((s, wd) => s + wd.w, 0) + it.inner * Math.max(0, it.words.length - 1);
  }
  return med;
}

/* Justified line: widen word gaps up to max(1.60 median, 0.55 em). */
function expandSegment(gaps, med, fontSize, amount) {
  const cap = Math.max(1.6 * med, 0.55 * fontSize);
  const fill = waterFill(gaps.map(gp => Math.max(0, cap - gp.w)), amount);
  gaps.forEach((gp, i) => { gp.w += fill.out[i]; });
  return 'ok';
}

/* A force-pinned item keeps its width and is drawn in place, so it neither
 * resizes nor pins the rest of the segment. */
function fitSegment(seg, model, y) {
  const items = seg.filter(t => t.kind === 'item' && !t.forcePinned);
  const ink = seg.filter(t => t.kind === 'str' || t.kind === 'item');
  const lastInk = ink[ink.length - 1];
  const segEnd = lastInk ? lastInk.x0 + lastInk.w0 : 0;
  const fontSize = (items[0] || lastInk)?.show.fontSize;
  const ctx = lastInk ? lineContext(model, y, fontSize, ink[0].x0, segEnd) : null;
  if (!items.length || !ctx || items.some(t => !t.words)) return items.length ? 'pinned' : 'ok';
  const gaps = seg.filter(t => t.kind === 'gap' && t.units >= GAP_MIN_UNITS && t.units <= GAP_MAX_UNITS);
  const med = sizeInlineItems(items, gaps);
  const delta = items.reduce((s, t) => s + t.w - t.w0, 0);
  // Ragged line: later words follow the edit; a line-end edit may grow into the column.
  if (!ctx.justified && delta <= (items[items.length - 1] === lastInk ? ctx.colRight - segEnd : 0)) return 'ok';
  if (delta <= 0) return expandSegment(gaps, med, fontSize, -delta);
  return compressSegment(gaps, items, delta, Number.isFinite(med) ? med : 0) ? 'ok' : 'overflow';
}

function splitSegments(tokens) {
  const segs = [[]];
  for (const t of tokens) {
    if (t.kind === 'gap' && Math.abs(t.units) > GAP_MAX_UNITS) segs.push(t, []);
    else segs[segs.length - 1].push(t);
  }
  return segs;
}

function itemTjText(it) {
  const track = it.track ? ` ${num(it.track / it.unit)} ` : '';
  const literal = (chunk) => (it.codeBytes === 2 ? encodePdfHex(chunk) : encodePdfBytes(chunk));
  const glyphs = (wd) => Array.from({length: wd.bytes.length / it.codeBytes}, (_, k) => wd.bytes.slice(k * it.codeBytes, (k + 1) * it.codeBytes));
  const word = wd => (track ? glyphs(wd).map(literal).join(track) : wd.pdfLiteral);
  return it.words.map(word).join(` ${num(-it.inner / it.unit)} `);
}

function tokenTjText(t) {
  if (t.kind === 'item') return t.pinned || !t.words.length ? num(-t.w / t.unit) : itemTjText(t);
  if (t.kind === 'gap' && (t.text === undefined || Math.abs(t.w - t.w0) > 1e-6)) return num(-t.w / t.unit);
  return t.text;
}

/* One rebuilt run of TJs: joins keep their raw operators, pinned items split
 * the run so their ops stay in reading order, and every drawn token's old and
 * new x span is recorded for link annotations. */
function renderChainTokens(chain, tokens, pinnedOps) {
  const y = chain.y;
  let x = chain.x;
  let out = '[';
  let split = false;
  const runs = [];
  const close = () => (out.endsWith('[') ? out.slice(0, -1) : out + ']TJ');
  for (const t of tokens) {
    if (t.kind === 'join') { out = close() + t.raw + '['; continue; }
    const startX = x;
    x = startX + t.w;
    if (t.kind === 'str' || t.pinned) runs.push({y, oldX0: t.x0, oldX1: t.x0 + t.w0, newX0: startX, newX1: x});
    out += tokenTjText(t) + ' ';
    const ops = t.pinned ? pinnedOps(t, startX - t.x0) : '';
    if (ops) {
      const [a, b, c, d] = t.show.textMatrix;
      out += `]TJ ET\n${ops}${restoreTextStateOps(t.show, [a, b, c, d, x, y])}[`;
      split = true;
    }
  }
  const last = chain.shows[chain.shows.length - 1];
  return {piece: close() + (split ? ` ${last.lineMatrix.map(num).join(' ')} Tm` : ''), runs};
}

/* Fits the edits of one chain; returns overflowing plans (strict) or pins them. */
function fitChainEdits(page, model, group, scan, strict) {
  const tokens = buildChainTokens(page, group.chain, group.holes, scan);
  const overflows = [];
  let carry = 0;
  for (const seg of splitSegments(tokens)) {
    if (!Array.isArray(seg)) { seg.w -= carry; carry = 0; continue; }
    const fit = fitSegment(seg, model, group.chain.y);
    if (fit === 'overflow' && strict) overflows.push(...seg.filter(t => t.kind === 'item' && t.w > t.w0).map(t => t.hole.plan));
    for (const t of seg) {
      if (t.kind === 'item' && fit !== 'ok') Object.assign(t, {pinned: true, w: t.w0, track: 0});
      if (t.kind === 'gap' && fit !== 'ok') t.w = t.w0;
      if (t.kind !== 'join') carry += t.w - t.w0;
    }
  }
  return {tokens, overflows};
}

function colorAtFn(model, y) {
  return (part) => {
    const ch = model.chars.find(c => c.c.trim() && Math.abs(c.pdfOrigin[1] - y) < 0.5 && c.pdfOrigin[0] >= part.x0 - 0.5 && c.pdfOrigin[0] < part.x1 - 0.01);
    return ch ? colorKey(ch.color) : null;
  };
}

/* After redaction: attach each captured edit to its chain's merged hole. */
function groupInlineEdits(chains, plans, model) {
  const groups = new Map();
  for (const plan of plans) {
    const chain = plan.src ? chainForEdit(chains, plan.src) : null;
    const hole = chain && findChainHole(chain, plan.src, colorAtFn(model, chain.y));
    if (!hole) continue;
    if (!groups.has(chain)) groups.set(chain, {chain, holes: []});
    groups.get(chain).holes.push({...hole, src: plan.src, plan});
  }
  for (const group of groups.values()) {
    group.holes.sort((x, y) => x.a - y.a);
    let lastB = -1;
    group.holes = group.holes.filter(h => (h.a >= lastB ? ((lastB = h.b), true) : false));
    for (const h of group.holes) h.plan.inline = true;
  }
  return groups;
}

function writeShowSplices(fitted) {
  const byEntry = new Map();
  for (const {group, piece} of fitted) {
    const {entry, shows} = group.chain;
    byEntry.set(entry, [...(byEntry.get(entry) || []), {start: shows[0].start, end: shows[shows.length - 1].end, piece}]);
  }
  for (const [entry, splices] of byEntry) {
    let next = entry.latin1;
    for (const sp of splices.sort((x, y) => y.start - x.start)) next = next.slice(0, sp.start) + sp.piece + next.slice(sp.end);
    writeStreamLatin1(entry.streamObj, next);
  }
}

function pdfQuadBox(toPdf, quad) {
  const pts = [0, 2, 4, 6].map(i => apply(toPdf, quad[i], quad[i + 1]));
  return [Math.min(...pts.map(p => p[0])), Math.min(...pts.map(p => p[1])), Math.max(...pts.map(p => p[0])), Math.max(...pts.map(p => p[1]))];
}

/* /Link annotations of the page with their normalized PDF-space /Rect. */
function pageLinks(page) {
  const annots = page.getObject().get('Annots');
  const arr = annots.isNull() ? null : annots.resolve();
  const out = [];
  for (let i = 0; arr && arr.isArray() && i < arr.length; i++) {
    const ref = arr.get(i);
    const obj = ref.resolve();
    const isLink = obj.isDictionary() && obj.get('Subtype').isName() && obj.get('Subtype').asName() === 'Link';
    const rectObj = isLink ? obj.get('Rect').resolve() : null;
    if (!rectObj || !rectObj.isArray() || rectObj.length !== 4) continue;
    const v = [0, 1, 2, 3].map(k => rectObj.get(k));
    if (v.some(o => !o.isNumber())) continue;
    const [ax, ay, bx, by] = v.map(o => o.asNumber());
    out.push({ref, obj, rectObj, rect: [Math.min(ax, bx), Math.min(ay, by), Math.max(ax, bx), Math.max(ay, by)]});
  }
  return out;
}

/* MuPDF's applyRedactions deletes a /Link whose rect touches redacted text;
 * links over a word that is being replaced (not deleted) are put back. */
function captureRedactedLinks(page, pagePlans, model) {
  const boxes = pagePlans.filter(p => rewriteLineText(p.newText).trim().length > 0)
    .flatMap(p => p.selectedChars.filter(ch => ch.c.trim()).map(ch => pdfQuadBox(model.toPdf, ch.quad)));
  if (!boxes.length) return [];
  return pageLinks(page).filter(l => l.ref.isIndirect() && boxes.some(b => intersects(b, l.rect, 0))).map(l => l.ref);
}

function restoreRedactedLinks(doc, page, saved) {
  if (!saved.length) return;
  const obj = page.getObject();
  let annots = obj.get('Annots');
  if (annots.isNull()) { annots = doc.newArray(); obj.put('Annots', annots); } else annots = annots.resolve();
  const present = new Set();
  for (let i = 0; i < annots.length; i++) if (annots.get(i).isIndirect()) present.add(annots.get(i).asIndirect());
  for (const ref of saved) if (!present.has(ref.asIndirect())) annots.push(ref);
}

function pageUserBox(page) {
  const obj = page.getObject();
  const box = [obj.getInheritable('CropBox'), obj.getInheritable('MediaBox')].map(b => (b.isNull() ? null : b.resolve())).find(b => b && b.isArray() && b.length === 4);
  const [ax, ay, bx, by] = [0, 1, 2, 3].map(k => box.get(k).asNumber());
  return [Math.min(ax, bx), Math.min(ay, by), Math.max(ax, bx), Math.max(ay, by)];
}

function linkShift(link, runs) {
  const [x0, y0, x1, y1] = link.rect;
  const dxs = runs.filter(r => r.y >= y0 - 2 && r.y <= y1 + 2 && r.oldX0 < x1 && r.oldX1 > x0).map(r => r.newX0 - r.oldX0);
  if (!dxs.length || Math.max(...dxs) - Math.min(...dxs) >= 0.5 || Math.abs(dxs[0]) <= 0.05) return 0;
  return dxs[0];
}

/* Moves each /Link over shifted inline text with it, when every run under
 * the link agrees, the rect stays on the page and it hits no other link anew. */
function shiftInlineLinkAnnots(page, runs) {
  if (!runs.some(r => Math.abs(r.newX0 - r.oldX0) > 0.05)) return;
  const [bx0, , bx1] = pageUserBox(page);
  const links = pageLinks(page);
  const shifts = links.map(l => linkShift(l, runs));
  const moved = (l, dx) => [l.rect[0] + dx, l.rect[1], l.rect[2] + dx, l.rect[3]];
  links.forEach((l, i) => {
    const dx = shifts[i];
    const next = moved(l, dx);
    if (!dx || next[0] < bx0 || next[2] > bx1) return;
    if (links.some((o, j) => j !== i && intersects(next, moved(o, shifts[j]), 0) && !intersects(l.rect, o.rect, 0))) return;
    for (const k of [0, 2]) l.rectObj.put(k, l.rectObj.get(k).asNumber() + dx);
    const quads = l.obj.get('QuadPoints');
    const qp = quads.isNull() ? null : quads.resolve();
    for (let k = 0; qp && qp.isArray() && k < qp.length; k += 2) qp.put(k, qp.get(k).asNumber() + dx);
  });
}

const LIGATURE_ASCII = {'ﬀ': 'ff', 'ﬁ': 'fi', 'ﬂ': 'fl', 'ﬃ': 'ffi', 'ﬄ': 'ffl'};

function plainText(text) {
  return text.replace(/[ﬀ-ﬄ]/g, ch => LIGATURE_ASCII[ch]).replace(/\s+/g, ' ');
}

function joinLineChars(chars) {
  let text = '';
  const at = chars.map((ch, i) => {
    if (i && ch.lineId !== chars[i - 1].lineId) text += ' ';
    text += ch.c;
    return text.length - ch.c.length;
  });
  return {text, at};
}

/* Before/target/after text of the edit within the lines of its column. */
function columnTextParts(model, plan) {
  const spans = new Map();
  for (const ch of model.chars) {
    const [x0, x1] = spans.get(ch.lineId) || [Infinity, -Infinity];
    spans.set(ch.lineId, [Math.min(x0, ch.pdfOrigin[0]), Math.max(x1, ch.pdfOrigin[0])]);
  }
  const editSpans = [...new Set(plan.selectedChars.map(ch => ch.lineId))].map(id => spans.get(id));
  const lo = Math.min(...editSpans.map(sp => sp[0]));
  const hi = Math.max(...editSpans.map(sp => sp[1]));
  const cols = model.chars.filter(ch => spans.get(ch.lineId)[0] <= hi && spans.get(ch.lineId)[1] >= lo);
  const {text, at} = joinLineChars(cols);
  const picked = cols.map((ch, i) => (plan.selectedChars.includes(ch) ? i : -1)).filter(i => i >= 0);
  const last = picked[picked.length - 1];
  const start = at[picked[0]];
  const end = at[last] + cols[last].c.length;
  return [text.slice(0, start), text.slice(start, end), text.slice(end)].map(plainText);
}

/* Grows the phrase one word per side until it occurs exactly once on the page. */
function uniquePhrases(model, plan) {
  const pageText = plainText(joinLineChars(model.chars).text);
  const [before, target, after] = columnTextParts(model, plan);
  const newText = plainText(rewriteLineText(plan.newText));
  const left = before.split(/(\s+)/);
  const right = after.split(/(\s+)/);
  for (let k = 0; ; k++) {
    const head = left.slice(Math.max(0, left.length - 2 * k - 1)).join('');
    const tail = right.slice(0, 2 * k + 1).join('');
    const phrase = (head + target + tail).trim();
    if (count(pageText, phrase) === 1) {
      return {uniqueBefore: phrase, uniqueAfter: (head + newText + tail).replace(/\s+/g, ' ').trim()};
    }
    if (2 * k + 1 >= left.length && 2 * k + 1 >= right.length) return {uniqueBefore: null, uniqueAfter: null};
  }
}

function emitPagePlans(doc, page, model, plans, cidState, run, links) {
  const allSelectedSet = new Set(plans.flatMap(p => p.selectedChars));
  const scan = scanPageShows(page);
  const overflow = new Set();
  /* Legacy-drawn edit at dx from its old slot; tryEmitSourceFontRewrite reads plan.slots. */
  const legacyOps = (plan, dx) => {
    const slots = plan.slots.map(s => ({...s, ox: s.ox + dx}));
    const right = findRightSibling(plan.selectedChars, model.chars, allSelectedSet, plan.slots[0]);
    const shiftedRight = right && {...right, origin: [right.origin[0] + dx, right.origin[1]]};
    const usedCids = plan.src ? scan.usedCids(plan.src.fontName) : undefined;
    const ops = emitRewriteEdit(doc, page, slots, plan.newText, cidState, shiftedRight, {...plan, slots, usedCids}, run.strict);
    if (ops === null) overflow.add(plan);
    return ops || '';
  };
  const fitted = [...groupInlineEdits(buildInlineChains(scan), plans, model).values()].map(group => {
    const res = fitChainEdits(page, model, group, scan, run.strict);
    res.overflows.forEach(p => overflow.add(p));
    return {group, ...renderChainTokens(group.chain, res.tokens, (t, dx) => legacyOps(t.hole.plan, dx))};
  });
  const appended = plans.filter(p => !p.inline).map(p => legacyOps(p, 0)).join('');
  for (const plan of plans.filter(p => overflow.has(p))) {
    run.overflows.push({editId: plan.edit.id ?? null, pageIndex: plan.edit.pageIndex, ...uniquePhrases(model, plan)});
  }
  if (run.overflows.length) return;
  restoreRedactedLinks(doc, page, links);
  writeShowSplices(fitted);
  shiftInlineLinkAnnots(page, fitted.flatMap(f => f.runs));
  if (appended) appendStream(doc, page, appended);
}

function dedupeRewritePlans(pagePlans, model) {
  const claimed = new Set();
  const kept = [];
  for (let i = pagePlans.length - 1; i >= 0; i--) {
    const plan = pagePlans[i];
    const hadDrawn = plan.selectedChars.some(ch => ch.c.trim());
    const remaining = plan.selectedChars.filter(ch => !claimed.has(ch));
    const hasDrawn = remaining.some(ch => ch.c.trim());
    if (hadDrawn && !hasDrawn) continue;
    for (const ch of remaining) claimed.add(ch);
    if (remaining.length !== plan.selectedChars.length) {
      const slotRects = plan.aligned ? alignedDisplayRects(remaining) : plan.displayRects;
      plan.selectedChars = remaining;
      plan.slots = buildRewriteSlots(remaining, slotRects.length ? slotRects : plan.displayRects, model);
    }
    kept.push(plan);
  }
  return kept.reverse();
}

function applyRewritePage(doc, pageIndex, pageEdits, cidState, run) {
  const page = doc.loadPage(pageIndex);
  try {
    const model = readRewritePage(page);
    const rawPlans = [];
    for (const edit of pageEdits) {
      const displayRects = rectsToDisplay(edit.rects, model.bounds);
      if (!displayRects.length) continue;
      const rectSelected = selectGlyphsByRects(model.chars, displayRects);
      const alignedRes = alignGlyphsToOriginalText(model.chars, rectSelected, displayRects, edit.originalText);
      const trimmed = alignedRes.aligned
        ? trimUnchangedSymbolEdges(alignedRes.chars, edit.newText)
        : {chars: alignedRes.chars, text: edit.newText};
      const slotRects = alignedRes.aligned ? alignedDisplayRects(trimmed.chars) : displayRects;
      const slots = buildRewriteSlots(trimmed.chars, slotRects.length ? slotRects : displayRects, model);
      rawPlans.push({edit, displayRects, selectedChars: trimmed.chars, newText: trimmed.text, slots, aligned: alignedRes.aligned});
    }
    const pagePlans = dedupeRewritePlans(rawPlans, model);
    if (!pagePlans.length) return;
    const before = scanPageShows(page);
    for (const plan of pagePlans) plan.src = captureEditSpan(before, plan);
    const links = captureRedactedLinks(page, pagePlans, model);
    redactRewritePage(page, pagePlans, model.chars);
    for (const plan of pagePlans) ensurePageFontResource(doc, page, plan.src?.fontName, plan.src?.fontRef);
    emitPagePlans(doc, page, model, pagePlans, cidState, run, links);
  } finally {
    try { page.destroy(); } catch { /* ignore */ }
  }
}

function saveRewriteDoc(doc) {
  const saved = doc.saveToBuffer('garbage=compact');
  try {
    return saved.asUint8Array().slice();
  } finally {
    try { saved.destroy(); } catch { /* ignore */ }
  }
}

async function rewriteExclusive(sourceBytes, edits, options) {
  let doc = null;
  try {
    const bytes = toUint8Array(sourceBytes);
    doc = openRewriteDoc(bytes);
    const byPage = groupRewriteEditsByPage(edits, doc.countPages());
    if (!byPage.size) return bytes.slice();
    const cidState = new Map();
    const run = {strict: options?.strictFit === true, overflows: []};
    for (const [pageIndex, pageEdits] of byPage) {
      applyRewritePage(doc, pageIndex, pageEdits, cidState, run);
    }
    if (run.overflows.length) {
      throw new BrowserPdfError('edit_overflow', `${run.overflows.length} edit(s) do not fit the source line`, {overflows: run.overflows});
    }
    finalizeCidFonts(doc, cidState);
    return saveRewriteDoc(doc);
  } catch (error) {
    if (error instanceof BrowserPdfError && ['engine_unavailable', 'edit_overflow'].includes(error.code)) throw error;
    throw unavailableError(error);
  } finally {
    try { doc?.destroy(); } catch { /* ignore */ }
  }
}

export async function rewrite(sourceBytes, edits, options = {}) {
  return exclusive(() => rewriteExclusive(sourceBytes, edits, options));
}

globalThis.FalsifyBrowserPdf = {prepare, rewrite, warm, ENGINE, LIMITS, COORDINATE_SPACE, COORDINATES, BrowserPdfError};
