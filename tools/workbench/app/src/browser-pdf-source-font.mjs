/* Bounded source-font lookup and encoding for replacement text: single-byte
 * simple fonts and 2-byte Type0 /Identity-H CID fonts. Keeps the source page's
 * embedded font resource when every target character (or fi/fl/ff/ffi/ffl
 * ligature) maps unambiguously through ToUnicode/Encoding, has a positive width,
 * and exists in the embedded font program. Otherwise returns null so callers
 * fall back to the existing replacement font path.
 */

const NUMERIC_TOKEN_RE = /^[+-]?(?:\d+(?:[.,]\d+)*|\.\d+)%?$/;

const DIGIT_NAMES = ['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine'];
const ASCII_PUNCT_NAMES = Object.fromEntries([
  [0x20, 'space exclam quotedbl numbersign dollar percent ampersand quotesingle parenleft parenright asterisk plus comma hyphen period slash'],
  [0x3a, 'colon semicolon less equal greater question at'], [0x5b, 'bracketleft backslash bracketright asciicircum underscore grave'],
  [0x7b, 'braceleft bar braceright asciitilde'],
].flatMap(([start, names]) => names.split(' ').map((name, i) => [start + i, name])));
/* Glyph names (AGL subset) to Unicode, for /Differences and seeded encodings only. */
const GLYPH_UNICODE = Object.freeze({
  quoteright: 0x2019, quoteleft: 0x2018, quotedblleft: 0x201c, quotedblright: 0x201d,
  endash: 0x2013, emdash: 0x2014, minus: 0x2212, Lslash: 0x141, lslash: 0x142,
  ff: 0xfb00, fi: 0xfb01, fl: 0xfb02, ffi: 0xfb03, ffl: 0xfb04,
  ...Object.fromEntries(Object.entries(ASCII_PUNCT_NAMES).map(([cp, name]) => [name, Number(cp)])),
  ...Object.fromEntries(DIGIT_NAMES.map((name, i) => [name, 0x30 + i])),
});
const CP_GLYPH = new Map(Object.entries(GLYPH_UNICODE).map(([name, cp]) => [cp, name]));
const LIGATURES = [['ffi', 0xfb03], ['ffl', 0xfb04], ['ff', 0xfb00], ['fi', 0xfb01], ['fl', 0xfb02]];
const LIGATURE_TEXT = Object.fromEntries(LIGATURES.map(([text, cp]) => [String.fromCodePoint(cp), text]));
/* Typed ASCII forms a TeX text font usually draws with another glyph. */
const ALT_CODEPOINT = {0x27: 0x2019, 0x60: 0x2018, 0x2d: 0x2212};

const STANDARD_ASCII_ENCODINGS = new Set([
  'WinAnsiEncoding',
  'StandardEncoding',
  'MacRomanEncoding',
]);

export function isSameLengthNumericReplacement(originalText, newText) {
  const orig = String(originalText == null ? '' : originalText).replace(/\s+/g, '').trim();
  const next = String(newText == null ? '' : newText).replace(/\s+/g, '').trim();
  if (!orig || orig.length !== next.length) return false;
  return NUMERIC_TOKEN_RE.test(orig) && NUMERIC_TOKEN_RE.test(next);
}

function readStreamBytes(streamObj) {
  const buf = streamObj.readStream();
  try {
    return buf.asUint8Array().slice();
  } finally {
    buf.destroy();
  }
}

function recordCmapPair(byteToUnicode, unicodeToByte, conflicts, byte, cp) {
  if (byteToUnicode.has(byte) && byteToUnicode.get(byte) !== cp) {
    conflicts.add(byte);
    return;
  }
  byteToUnicode.set(byte, cp);
  if (unicodeToByte.has(cp) && unicodeToByte.get(cp) !== byte) {
    unicodeToByte.set(cp, -1);
    return;
  }
  unicodeToByte.set(cp, byte);
}

function parseSimpleToUnicode(cmapText) {
  if (!cmapText || /\busecmap\b/.test(cmapText)) return null;
  const byteToUnicode = new Map();
  const unicodeToByte = new Map();
  const conflicts = new Set();

  for (const section of cmapText.matchAll(/\d+\s+beginbfchar\b([\s\S]*?)endbfchar/g)) {
    for (const m of section[1].matchAll(/<([\da-fA-F]{2})>\s*<([\da-fA-F]{4})>/g)) {
      recordCmapPair(byteToUnicode, unicodeToByte, conflicts, parseInt(m[1], 16), parseInt(m[2], 16));
    }
  }
  for (const section of cmapText.matchAll(/\d+\s+beginbfrange\b([\s\S]*?)endbfrange/g)) {
    const body = section[1];
    for (const m of body.matchAll(/<([\da-fA-F]{2})>\s*<([\da-fA-F]{2})>\s*<([\da-fA-F]{4})>/g)) {
      const lo = parseInt(m[1], 16);
      const hi = parseInt(m[2], 16);
      const start = parseInt(m[3], 16);
      if (hi < lo) continue;
      for (let b = lo; b <= hi; b++) {
        recordCmapPair(byteToUnicode, unicodeToByte, conflicts, b, start + (b - lo));
      }
    }
    for (const m of body.matchAll(/<([\da-fA-F]{2})>\s*<([\da-fA-F]{2})>\s*\[([\s\S]*?)\]/g)) {
      const lo = parseInt(m[1], 16);
      const hi = parseInt(m[2], 16);
      const targets = [...m[3].matchAll(/<([\da-fA-F]{4})>/g)];
      for (let i = 0; i < targets.length && lo + i <= hi; i++) {
        recordCmapPair(byteToUnicode, unicodeToByte, conflicts, lo + i, parseInt(targets[i][1], 16));
      }
    }
  }
  for (const b of conflicts) byteToUnicode.delete(b);
  return {byteToUnicode, unicodeToByte};
}

/* A valid UTF-16BE target that is neither one BMP code point nor a ligature. */
const UNSUPPORTED = -2;

/* A target that is not whole UTF-16 units (MuPDF writes astral targets as
 * 5 hex digits) is unusable for that code only, not for the whole map. */
function decodeUtf16Target(hex) {
  if (hex.length < 4 || hex.length % 4) return UNSUPPORTED;
  const units = hex.match(/.{4}/g).map(h => parseInt(h, 16));
  let text = '';
  for (let i = 0; i < units.length; i++) {
    const pair = units[i] >= 0xd800 && units[i] <= 0xdbff && units[i + 1] >= 0xdc00 && units[i + 1] <= 0xdfff;
    if (!pair && units[i] >= 0xd800 && units[i] <= 0xdfff) return null;
    text += pair ? String.fromCharCode(units[i], units[++i]) : String.fromCharCode(units[i]);
  }
  if (units.length === 1) return units[0];
  return LIGATURES.find(([seq]) => seq === text)?.[1] ?? UNSUPPORTED;
}

/* ISO 32000-1 9.10.3: a scalar bfrange increments only the last two bytes of dst. */
function offsetTarget(hex, k) {
  if (hex.length < 4 || hex.length % 4) return UNSUPPORTED;
  const last = parseInt(hex.slice(-4), 16) + k;
  return last > 0xffff ? null : decodeUtf16Target(hex.slice(0, -4) + last.toString(16).padStart(4, '0'));
}

const code4 = (tok) => (/^<[\da-fA-F]{4}>$/.test(tok || '') ? parseInt(tok.slice(1, -1), 16) : null);

function parseBfRanges(tokens, put) {
  for (let i = 0; i < tokens.length;) {
    const lo = code4(tokens[i]);
    const hi = code4(tokens[i + 1]);
    if (lo === null || hi === null || lo > hi) return false;
    if (tokens[i + 2] === '[') {
      const end = tokens.indexOf(']', i + 3);
      const targets = end < 0 ? [] : tokens.slice(i + 3, end);
      if (targets.length !== hi - lo + 1) return false;
      for (let k = 0; k < targets.length; k++) if (!put(lo + k, decodeUtf16Target(targets[k].slice(1, -1)))) return false;
      i = end + 1;
      continue;
    }
    const dst = tokens[i + 2];
    if ((lo >> 8) !== (hi >> 8) || !dst || dst[0] !== '<') return false;
    for (let k = 0; k <= hi - lo; k++) if (!put(lo + k, offsetTarget(dst.slice(1, -1), k))) return false;
    i += 3;
  }
  return true;
}

function parseBfChars(tokens, put) {
  if (tokens.length % 2) return false;
  for (let i = 0; i < tokens.length; i += 2) {
    const code = code4(tokens[i]);
    if (code === null || tokens[i + 1][0] !== '<' || !put(code, decodeUtf16Target(tokens[i + 1].slice(1, -1)))) return false;
  }
  return true;
}

function parseCodespace2Byte(cmapText) {
  const ranges = [];
  for (const section of cmapText.matchAll(/begincodespacerange([\s\S]*?)endcodespacerange/g)) {
    for (const m of section[1].matchAll(/<([\da-fA-F]*)>\s*<([\da-fA-F]*)>/g)) {
      if (m[1].length !== 4 || m[2].length !== 4 || parseInt(m[1], 16) > parseInt(m[2], 16)) return null;
      ranges.push([parseInt(m[1], 16), parseInt(m[2], 16)]);
    }
  }
  return ranges.length ? ranges : null;
}

/* 2-byte ToUnicode for Identity-H fonts: code -> code point (or UNSUPPORTED),
 * and code point -> code (-1 when two codes draw the same code point). */
export function parseToUnicode2Byte(cmapText) {
  if (!cmapText || /\b(?:usecmap|begincidchar|begincidrange|beginnotdefchar|beginnotdefrange)\b/.test(cmapText)) return null;
  const space = parseCodespace2Byte(cmapText);
  if (!space) return null;
  const codeToCp = new Map();
  const conflicts = new Set();
  const put = (code, cp) => {
    if (cp === null) return false;
    if (code === 0 || !space.some(([lo, hi]) => code >= lo && code <= hi)) return true;
    if (codeToCp.has(code) && codeToCp.get(code) !== cp) conflicts.add(code);
    codeToCp.set(code, cp);
    return true;
  };
  const tokensOf = (body) => body.match(/<[\da-fA-F]*>|\[|\]/g) || [];
  for (const m of cmapText.matchAll(/beginbfchar\b([\s\S]*?)endbfchar/g)) if (!parseBfChars(tokensOf(m[1]), put)) return null;
  for (const m of cmapText.matchAll(/beginbfrange\b([\s\S]*?)endbfrange/g)) if (!parseBfRanges(tokensOf(m[1]), put)) return null;
  for (const code of conflicts) codeToCp.delete(code);
  const cpToCode = new Map();
  for (const [code, cp] of codeToCp) if (cp !== UNSUPPORTED) cpToCode.set(cp, cpToCode.has(cp) ? -1 : code);
  return {codeToCp, cpToCode};
}

function seedAsciiGlyphs(byteToGlyph, encodingName) {
  for (let b = 0x21; b <= 0x7e; b++) byteToGlyph.set(b, DIGIT_NAMES[b - 0x30] || ASCII_PUNCT_NAMES[b] || String.fromCharCode(b));
  if (encodingName === 'StandardEncoding') byteToGlyph.set(0x27, 'quoteright').set(0x60, 'quoteleft');
}

function glyphUnicode(name) {
  if (!name) return undefined;
  if (/^[A-Za-z]$/.test(name)) return name.charCodeAt(0);
  if (GLYPH_UNICODE[name] !== undefined) return GLYPH_UNICODE[name];
  const m = /^uni([0-9A-F]{4})$/.exec(name);
  return m ? parseInt(m[1], 16) : undefined;
}

function safeResolve(ref) {
  if (!ref || ref.isNull()) return null;
  const resolved = ref.resolve();
  return resolved && !resolved.isNull() ? resolved : null;
}

function applyEncodingDifferences(diffs, byteToGlyph) {
  if (!diffs || !diffs.isArray()) return;
  let code = 0;
  for (let i = 0; i < diffs.length; i++) {
    const item = diffs.get(i);
    if (item.isNumber()) {
      code = item.asNumber();
    } else if (item.isName()) {
      byteToGlyph.set(code, String(item.asName() || ''));
      code += 1;
    }
  }
}

function parseSimpleEncoding(fontObj) {
  const byteToGlyph = new Map();
  const enc = safeResolve(fontObj.get('Encoding'));
  if (!enc) return {byteToGlyph, explicit: false};
  if (enc.isName()) {
    const name = String(enc.asName() || '');
    if (STANDARD_ASCII_ENCODINGS.has(name)) seedAsciiGlyphs(byteToGlyph, name);
    return {byteToGlyph, explicit: true};
  }
  if (!enc.isDictionary()) return {byteToGlyph, explicit: false};
  const base = enc.get('BaseEncoding');
  const baseName = base && !base.isNull() ? String(base.asName() || '') : '';
  if (STANDARD_ASCII_ENCODINGS.has(baseName)) seedAsciiGlyphs(byteToGlyph, baseName);
  applyEncodingDifferences(safeResolve(enc.get('Differences')), byteToGlyph);
  return {byteToGlyph, explicit: true};
}

function parseCharSet(fontDescriptor) {
  if (!fontDescriptor || fontDescriptor.isNull()) return null;
  const raw = fontDescriptor.get('CharSet');
  if (!raw || raw.isNull()) return null;
  const text = String(raw.asString() || '');
  if (!text) return null;
  const names = new Set();
  for (const m of text.matchAll(/\/([^\s/()<>[\]{}%]+)/g)) names.add(m[1]);
  return names.size ? names : null;
}

function readWidths(fontObj) {
  const widthsObj = safeResolve(fontObj.get('Widths'));
  const firstObj = fontObj.get('FirstChar');
  if (!widthsObj || !widthsObj.isArray() || !firstObj || firstObj.isNull() || !firstObj.isNumber()) return null;
  const widths = [];
  for (let i = 0; i < widthsObj.length; i++) {
    const item = widthsObj.get(i);
    widths.push(item && item.isNumber() ? item.asNumber() : NaN);
  }
  return {firstChar: firstObj.asNumber(), widths};
}

function nameOf(obj, key) {
  const value = safeResolve(obj.get(key));
  return value && value.isName() ? String(value.asName() || '') : '';
}

function descendantFont(fontObj) {
  const desc = safeResolve(fontObj.get('DescendantFonts'));
  return desc && desc.isArray() && desc.length === 1 ? safeResolve(desc.get(0)) : null;
}

function fontNameMatches(item, sourceFontName) {
  if (nameOf(item, 'BaseFont') === sourceFontName) return true;
  const desc = nameOf(item, 'Subtype') === 'Type0' ? descendantFont(item) : null;
  return !!desc && nameOf(desc, 'BaseFont') === sourceFontName;
}

/* Identity-H with one CIDFontType0/2 descendant; null for anything else. */
function matchType0Font(fontObj) {
  const descFont = nameOf(fontObj, 'Encoding') === 'Identity-H' ? descendantFont(fontObj) : null;
  const descSubtype = descFont ? nameOf(descFont, 'Subtype') : '';
  return descSubtype === 'CIDFontType2' || descSubtype === 'CIDFontType0' ? {descFont, descSubtype} : null;
}

/* Every same-name font counts before the subtype check, so an unsupported
 * duplicate still makes the name ambiguous. */
function findUniquePageFont(page, sourceFontName, expectedResName = null) {
  const resources = safeResolve(page.getObject().getInheritable('Resources'));
  const resolved = resources ? safeResolve(resources.get('Font')) : null;
  if (!resolved) return null;
  const matches = [];
  resolved.forEach((value, key) => {
    const item = safeResolve(value);
    if (!item || !item.isDictionary() || !fontNameMatches(item, sourceFontName)) return;
    matches.push({resName: String(key), fontObj: item, fontRef: value, indirect: value.isIndirect() ? value.asIndirect() : null});
  });
  if (!matches.length) return null;
  if (matches.length > 1 && (matches[0].indirect === null || matches.some(m => m.indirect !== matches[0].indirect))) return null;
  const match = matches.find(m => m.resName === expectedResName) || matches[0];
  const subtype = nameOf(match.fontObj, 'Subtype');
  if (subtype === 'Type1' || subtype === 'TrueType') return match;
  const type0 = subtype === 'Type0' ? matchType0Font(match.fontObj) : null;
  return type0 ? {...match, ...type0} : null;
}

const numberOf = (obj) => {
  const value = safeResolve(obj);
  return value && value.isNumber() ? value.asNumber() : null;
};

/* One /W entry at i, `c [w ...]` into map or `c1 c2 w` into ranges; the next index, or -1. */
function readWEntry(w, i, map, ranges) {
  const c = numberOf(w.get(i));
  const next = i + 1 < w.length ? safeResolve(w.get(i + 1)) : null;
  if (c === null || !next) return -1;
  if (!next.isArray()) {
    const c2 = numberOf(next);
    const width = i + 2 < w.length ? numberOf(w.get(i + 2)) : null;
    if (c2 === null || width === null || c2 < c) return -1;
    ranges.push([c, c2, width]);
    return i + 3;
  }
  for (let k = 0; k < next.length; k++) {
    const width = numberOf(next.get(k));
    if (width === null) return -1;
    map.set(c + k, width);
  }
  return i + 2;
}

/* /DW (default 1000) and /W of a CIDFont. */
export function readCidWidths(descFont) {
  const dw = descFont.get('DW');
  const defaultWidth = dw.isNull() ? 1000 : numberOf(dw);
  const w = safeResolve(descFont.get('W'));
  if (defaultWidth === null || (w && !w.isArray())) return null;
  const map = new Map();
  const ranges = [];
  for (let i = 0; w && i < w.length;) {
    i = readWEntry(w, i, map, ranges);
    if (i < 0) return null;
  }
  return {map, ranges, defaultWidth};
}

export function widthForCid(widthsInfo, cid, fontSize) {
  const rawW = widthsInfo.map.get(cid) ?? widthsInfo.ranges.find(([lo, hi]) => cid >= lo && cid <= hi)?.[2] ?? widthsInfo.defaultWidth;
  return rawW > 0 ? (rawW / 1000) * fontSize : NaN;
}

/* CIDFontType2 CIDToGIDMap: absent or /Identity, or a big-endian uint16 stream. */
function cidToGid(descFont, descSubtype) {
  if (descSubtype === 'CIDFontType0') return (cid) => cid;
  const raw = descFont.get('CIDToGIDMap');
  if (raw.isNull() || (raw.isName() && raw.asName() === 'Identity')) return (cid) => cid;
  if (!raw.isStream()) return null;
  const bytes = readStreamBytes(raw);
  return (cid) => (cid * 2 + 1 < bytes.length ? (bytes[cid * 2] << 8) | bytes[cid * 2 + 1] : 0);
}

/* Draws one CID with the grafted font on a 32x32 white page; true if any pixel inks. */
function inkProbe(mupdf, scratch, cid) {
  const hex = cid.toString(16).padStart(4, '0');
  const pageObj = scratch.doc.addPage([0, 0, 32, 32], 0, scratch.resources, `1 g 0 0 32 32 re f 0 g BT /F 16 Tf 4 8 Td <${hex}> Tj ET`);
  scratch.doc.insertPage(-1, pageObj);
  let page = null;
  let pix = null;
  try {
    page = scratch.doc.loadPage(scratch.doc.countPages() - 1);
    pix = page.toPixmap(mupdf.Matrix.identity, mupdf.ColorSpace.DeviceGray, false);
    return pix.getPixels().some(v => v < 250);
  } finally {
    try { pix?.destroy(); } catch { /* ignore */ }
    try { page?.destroy(); } catch { /* ignore */ }
  }
}

/* (cid, cp) => the embedded program draws cid. CIDs already drawn with this
 * resource pass at once; others are drawn once on a scratch page. */
function type0GlyphChecker(mupdf, fontRef, descFont, descSubtype, usedCids) {
  const fd = safeResolve(descFont.get('FontDescriptor'));
  const embedded = fd && (fd.get('FontFile2').isStream() || fd.get('FontFile3').isStream());
  const gidOf = embedded ? cidToGid(descFont, descSubtype) : null;
  if (!gidOf) return null;
  let scratch = null;
  const seen = new Map();
  const probe = (cid) => {
    if (!scratch) {
      const doc = new mupdf.PDFDocument();
      scratch = {doc, resources: {Font: {F: doc.graftObject(fontRef)}}};
    }
    return inkProbe(mupdf, scratch, cid);
  };
  return {
    has(cid, cp) {
      if (cid <= 0 || gidOf(cid) === 0) return false;
      if (cp === 0x20 || usedCids?.has(cid)) return true;
      if (!seen.has(cid)) seen.set(cid, probe(cid));
      return seen.get(cid);
    },
    destroy() { try { scratch?.doc.destroy(); } catch { /* ignore */ } },
  };
}

function findEmbeddedStream(fontDescriptor) {
  if (!fontDescriptor || fontDescriptor.isNull()) return null;
  for (const key of ['FontFile', 'FontFile2', 'FontFile3']) {
    const ref = fontDescriptor.get(key);
    if (!ref.isNull() && ref.isStream()) return ref;
  }
  return null;
}

/* Returns cp => embedded program has the glyph, plus a destroy hook. A font
 * that is neither embedded nor subset-named is drawn by the viewer's own copy. */
function embeddedGlyphChecker(mupdf, fontDescriptor, baseFont) {
  const streamRef = findEmbeddedStream(fontDescriptor);
  if (!streamRef) {
    const ok = !/^[A-Z]{6}\+/.test(baseFont);
    return {has: () => ok, destroy() {}};
  }
  let font = null;
  try {
    font = new mupdf.Font(baseFont, readStreamBytes(streamRef));
  } catch {
    return {has: () => false, destroy() {}};
  }
  return {
    has: (cp) => { try { return font.encodeCharacter(cp) > 0; } catch { return false; } },
    destroy() { try { font.destroy(); } catch { /* ignore */ } },
  };
}

/* Unicode -> single byte, through ToUnicode (checked against Encoding glyph
 * names when both exist) or through Encoding glyph names alone. A code point
 * reachable from two bytes maps to -1 (ambiguous). */
function buildCodePointMap(toUnicode, encoding) {
  const byteToCp = new Map();
  if (toUnicode) {
    for (const [b, cp] of toUnicode.byteToUnicode) {
      if (!encoding.byteToGlyph.size || glyphUnicode(encoding.byteToGlyph.get(b)) === cp) byteToCp.set(b, cp);
    }
  } else {
    for (const [b, name] of encoding.byteToGlyph) {
      const cp = glyphUnicode(name);
      if (cp !== undefined) byteToCp.set(b, cp);
    }
  }
  const cpToByte = new Map();
  for (const [b, cp] of byteToCp) cpToByte.set(cp, cpToByte.has(cp) ? -1 : b);
  return cpToByte;
}

export function encodePdfHex(bytes) {
  return '<' + bytes.map(b => b.toString(16).padStart(2, '0')).join('') + '>';
}

export function encodePdfBytes(bytes) {
  const asciiSafe = bytes.every(b => b >= 32 && b <= 126);
  if (asciiSafe) {
    let out = '(';
    for (const b of bytes) {
      if (b === 0x28 || b === 0x29 || b === 0x5c) out += '\\' + String.fromCharCode(b);
      else out += String.fromCharCode(b);
    }
    return out + ')';
  }
  return encodePdfHex(bytes);
}

function loadFontToUnicode(fontObj) {
  const tuRef = fontObj.get('ToUnicode');
  if (!tuRef || tuRef.isNull()) return {ok: true, map: null};
  if (!tuRef.isStream()) return {ok: false, map: null};
  const cmapText = new TextDecoder('latin1').decode(readStreamBytes(tuRef));
  const map = parseSimpleToUnicode(cmapText);
  return {ok: Boolean(map), map};
}

function widthForByte(widthsInfo, byte, fontSize) {
  if (!widthsInfo) return 0;
  const idx = byte - widthsInfo.firstChar;
  const rawW = idx >= 0 && idx < widthsInfo.widths.length ? widthsInfo.widths[idx] : NaN;
  return Number.isFinite(rawW) && rawW > 0 ? (rawW / 1000) * fontSize : NaN;
}

/* A byte is usable for cp only when the encoding maps it, CharSet (if any)
 * lists its glyph, /Widths (if any) is positive and the program has it. */
function makeByteResolver(cpToByte, encoding, charSet, widthsInfo, glyphs) {
  return (cp) => {
    const b = cpToByte.get(cp);
    if (b === undefined || b < 0 || b > 255) return null;
    if (charSet && !charSet.has(encoding.byteToGlyph.get(b) || CP_GLYPH.get(cp))) return null;
    if (widthsInfo ? !Number.isFinite(widthForByte(widthsInfo, b, 1)) : cp >= 0xfb00) return null;
    return glyphs.has(cp) ? b : null;
  };
}

function encodeRun(run, codeFor) {
  const bytes = [];
  for (let i = 0; i < run.length;) {
    const lig = LIGATURES.find(([seq, cp]) => run.startsWith(seq, i) && codeFor(cp) !== null);
    const cp = lig ? lig[1] : run.codePointAt(i);
    const b = lig ? codeFor(cp) : (codeFor(cp) ?? codeFor(ALT_CODEPOINT[cp]));
    if (b === null) return null;
    bytes.push(b);
    i += lig ? lig[0].length : String.fromCodePoint(cp).length;
  }
  return bytes;
}

/* One run when the font has a usable space glyph, else one run per word so
 * callers can space words with TJ adjustments (TeX subsets lack /space). */
function encodeText(text, codec) {
  const plain = text.replace(/[\ufb00-\ufb04]/g, ch => LIGATURE_TEXT[ch]).replace(/\s+/g, ' ').trim();
  const runs = codec.codeFor(0x20) !== null ? [plain] : plain.split(' ');
  const words = [];
  for (const run of runs) {
    const codes = run ? encodeRun(run, codec.codeFor) : null;
    if (!codes) return null;
    const bytes = codec.codeBytes === 2 ? codes.flatMap(c => [c >> 8, c & 0xff]) : codes;
    const width = codec.width ? codes.reduce((sum, c) => sum + codec.width(c), 0) : null;
    words.push({bytes, pdfLiteral: codec.codeBytes === 2 ? encodePdfHex(bytes) : encodePdfBytes(bytes), width});
  }
  return words;
}

function sourceResult(match, sourceFontName, words, codeBytes) {
  if (!words) return null;
  const width = words.every(w => w.width !== null) ? words.reduce((sum, w) => sum + w.width, 0) : null;
  const single = words.length === 1 ? words[0] : {bytes: null, pdfLiteral: null};
  return {resName: match.resName, baseFont: sourceFontName, words, ...single, width, codeBytes, fontRef: match.fontRef};
}

function resolveType0Encoding(match, sourceFontName, text, fontSize, mupdf, usedCids) {
  const tuRef = match.fontObj.get('ToUnicode');
  const map = tuRef.isStream() ? parseToUnicode2Byte(new TextDecoder('latin1').decode(readStreamBytes(tuRef))) : null;
  const widthsInfo = map ? readCidWidths(match.descFont) : null;
  const glyphs = widthsInfo ? type0GlyphChecker(mupdf, match.fontRef, match.descFont, match.descSubtype, usedCids) : null;
  if (!glyphs) return null;
  try {
    const codeFor = (cp) => {
      const cid = map.cpToCode.get(cp);
      return cid > 0 && Number.isFinite(widthForCid(widthsInfo, cid, 1)) && glyphs.has(cid, cp) ? cid : null;
    };
    const words = encodeText(text, {codeFor, codeBytes: 2, width: cid => widthForCid(widthsInfo, cid, fontSize)});
    return sourceResult(match, sourceFontName, words, 2);
  } finally {
    glyphs.destroy();
  }
}

export function resolveSourceFontEncoding(page, sourceFontName, text, fontSize, mupdf, opts = {}) {
  if (!page || !sourceFontName || !text || !(fontSize > 0) || !mupdf) return null;
  const match = findUniquePageFont(page, sourceFontName, opts.expectedResName);
  if (!match || !/^[A-Za-z0-9_.-]+$/.test(match.resName)) return null;
  if (match.descFont) return resolveType0Encoding(match, sourceFontName, text, fontSize, mupdf, opts.usedCids);
  const {fontObj} = match;

  const tu = loadFontToUnicode(fontObj);
  if (!tu.ok) return null;

  const encoding = parseSimpleEncoding(fontObj);
  const fontDescriptor = safeResolve(fontObj.get('FontDescriptor'));
  const widthsInfo = readWidths(fontObj);
  const glyphs = embeddedGlyphChecker(mupdf, fontDescriptor, sourceFontName);
  try {
    const cpToByte = buildCodePointMap(tu.map, encoding);
    const byteFor = makeByteResolver(cpToByte, encoding, parseCharSet(fontDescriptor), widthsInfo, glyphs);
    const width = widthsInfo ? (b) => widthForByte(widthsInfo, b, fontSize) : null;
    return sourceResult(match, sourceFontName, encodeText(text, {codeFor: byteFor, codeBytes: 1, width}), 1);
  } finally {
    glyphs.destroy();
  }
}
