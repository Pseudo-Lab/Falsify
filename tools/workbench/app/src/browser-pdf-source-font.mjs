/* Bounded source-font lookup and single-byte encoding for replacement text.
 * Keeps the source page's embedded font resource when every target character
 * (or fi/fl/ff/ffi/ffl ligature) maps unambiguously through ToUnicode/Encoding,
 * has a positive width, and exists in the embedded font program. Otherwise returns
 * null so callers fall back to the existing replacement font path.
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

function findUniquePageFont(page, sourceFontName) {
  const resources = safeResolve(page.getObject().getInheritable('Resources'));
  if (!resources) return null;
  const resolved = safeResolve(resources.get('Font'));
  if (!resolved) return null;
  const matches = [];
  resolved.forEach((value, key) => {
    const item = safeResolve(value);
    if (!item || !item.isDictionary()) return;
    const subRef = item.get('Subtype');
    const subtype = subRef && !subRef.isNull() ? String(subRef.asName() || '') : '';
    if (subtype !== 'Type1' && subtype !== 'TrueType') return;
    const baseRef = item.get('BaseFont');
    const base = baseRef && !baseRef.isNull() ? String(baseRef.asName() || '') : '';
    if (base !== sourceFontName) return;
    const indirect = value.isIndirect() ? value.asIndirect() : null;
    matches.push({resName: String(key), fontObj: item, indirect});
  });
  if (!matches.length) return null;
  if (matches.length > 1) {
    const firstIndirect = matches[0].indirect;
    if (firstIndirect === null || matches.some(m => m.indirect !== firstIndirect)) return null;
  }
  return matches[0];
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
  return '<' + bytes.map(b => b.toString(16).padStart(2, '0')).join('') + '>';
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

function encodeRun(run, byteFor) {
  const bytes = [];
  for (let i = 0; i < run.length;) {
    const lig = LIGATURES.find(([seq, cp]) => run.startsWith(seq, i) && byteFor(cp) !== null);
    const cp = lig ? lig[1] : run.codePointAt(i);
    const b = lig ? byteFor(cp) : (byteFor(cp) ?? byteFor(ALT_CODEPOINT[cp]));
    if (b === null) return null;
    bytes.push(b);
    i += lig ? lig[0].length : String.fromCodePoint(cp).length;
  }
  return bytes;
}

/* One run when the font has a usable space glyph, else one run per word so
 * callers can space words with TJ adjustments (TeX subsets lack /space). */
function encodeText(text, byteFor, widthsInfo, fontSize) {
  const plain = text.replace(/[\ufb00-\ufb04]/g, ch => LIGATURE_TEXT[ch]).replace(/\s+/g, ' ').trim();
  const runs = byteFor(0x20) !== null ? [plain] : plain.split(' ');
  const words = [];
  for (const run of runs) {
    const bytes = run ? encodeRun(run, byteFor) : null;
    if (!bytes) return null;
    const width = widthsInfo ? bytes.reduce((sum, b) => sum + widthForByte(widthsInfo, b, fontSize), 0) : null;
    words.push({bytes, pdfLiteral: encodePdfBytes(bytes), width});
  }
  return words;
}

export function resolveSourceFontEncoding(page, sourceFontName, text, fontSize, mupdf) {
  if (!page || !sourceFontName || !text || !(fontSize > 0) || !mupdf) return null;
  const match = findUniquePageFont(page, sourceFontName);
  if (!match || !/^[A-Za-z0-9_.-]+$/.test(match.resName)) return null;
  const {resName, fontObj} = match;

  const tu = loadFontToUnicode(fontObj);
  if (!tu.ok) return null;

  const encoding = parseSimpleEncoding(fontObj);
  const fontDescriptor = safeResolve(fontObj.get('FontDescriptor'));
  const widthsInfo = readWidths(fontObj);
  const glyphs = embeddedGlyphChecker(mupdf, fontDescriptor, sourceFontName);
  try {
    const cpToByte = buildCodePointMap(tu.map, encoding);
    const byteFor = makeByteResolver(cpToByte, encoding, parseCharSet(fontDescriptor), widthsInfo, glyphs);
    const words = encodeText(text, byteFor, widthsInfo, fontSize);
    if (!words) return null;
    const width = widthsInfo ? words.reduce((sum, w) => sum + w.width, 0) : null;
    return {resName, baseFont: sourceFontName, words, ...(words.length === 1 ? words[0] : {bytes: null, pdfLiteral: null}), width};
  } finally {
    glyphs.destroy();
  }
}
