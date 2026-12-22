"""Forensic and visual stealth self-audit for RED edited PDFs."""
from collections import Counter
import hashlib
import io
import math
import re
import statistics

import numpy as np
import pikepdf
import pymupdf

from pdf_typography import IDENTITY, _mul, tokens

SCHEMA = 'falsify.red-stealth-audit.v1'
BLINDNESS_SCHEMA = 'falsify.red-blindness-audit.v1'
LEAK_TOKENS = (
    'falsify', 'red-plan', 'attack', 'candidate', 'rationale', 'before', 'after',
    'falsify-red', 'tampered', 'answer-key', 'answer_key', '변조', '정답', '의도적',
)
BLINDNESS_TEXT_PATTERNS = (
    re.compile(r'\b\d+\s+intentional\s+(?:errors?|defects?|flaws?|mutations?)\b', re.I),
    re.compile(r'\b(?:intentional|injected|planted|synthetic)\s+(?:errors?|defects?|flaws?|mutations?)\b', re.I),
    re.compile(r'\b(?:answer[\s_-]*key|tampered[\s_-]*(?:copy|pdf|version)|red[\s_-]*team[\s_-]*injected)\b', re.I),
    re.compile(r'(?:의도적\s*(?:오류|결함)|변조본|주입된?\s*결함|결함\s*\d+\s*개|오류\s*\d+\s*개\s*(?:주입|포함)|정답지|정답표)'),
)
BLINDNESS_META_PATTERNS = BLINDNESS_TEXT_PATTERNS + (
    re.compile(r'(?:falsify-red|red-plan|tampered|변조|정답)', re.I),
)
SEAM_WARNING_THRESHOLD = 40
# Inline image data (BI ... ID ... EI) is binary and is skipped before the content lexer runs.
INLINE_IMAGE = re.compile(rb'(?<!\S)BI\s.*?\sID\s.*?\sEI(?!\S)', re.S)


def _sha256(raw):
    return hashlib.sha256(raw).hexdigest()


def _as_pdf_bytes(data, label):
    if not isinstance(data, (bytes, bytearray)) or not bytes(data).startswith(b'%PDF-'):
        raise ValueError(f'{label}_pdf_invalid')
    return bytes(data)


def _pikepdf_docinfo_text(raw):
    parts = []
    try:
        with pikepdf.Pdf.open(io.BytesIO(raw)) as pdf:
            for key, val in pdf.docinfo.items():
                parts.append(str(key))
                parts.append(str(val))
    except Exception:
        return ''
    return '\n'.join(parts)


def _metadata_corpus(raw, doc):
    parts = []
    meta = doc.metadata or {}
    for key, val in meta.items():
        if val is not None:
            parts.append(f'{key}:{val}')
    try:
        xmp = doc.get_xml_metadata()
        if xmp:
            parts.append(xmp)
    except Exception:
        pass
    parts.append(_pikepdf_docinfo_text(raw))
    return '\n'.join(parts).lower()


def _check_metadata(src_bytes, src_doc, out_bytes, out_doc):
    src_corpus = _metadata_corpus(src_bytes, src_doc)
    out_corpus = _metadata_corpus(out_bytes, out_doc)
    issues = []
    for token in LEAK_TOKENS:
        if token in out_corpus and token not in src_corpus:
            issues.append({'code': 'metadata_leak', 'severity': 'detectable_artifact', 'token': token})
    for pat in BLINDNESS_TEXT_PATTERNS:
        if len(pat.findall(out_corpus)) > len(pat.findall(src_corpus)):
            issues.append({'code': 'metadata_leak', 'severity': 'detectable_artifact', 'token': pat.pattern})
    return not issues, issues


def _snippet(text, start, end):
    lo = max(0, start - 20)
    hi = min(len(text), end + 20)
    return ' '.join(text[lo:hi].split())


def _diff_pattern_matches(src_text, out_text, patterns, surface, page_index=None):
    issues = []
    if not out_text:
        return issues
    for pat in patterns:
        src_counts = Counter(m.group(0).lower() for m in pat.finditer(src_text or ''))
        for m in pat.finditer(out_text):
            key = m.group(0).lower()
            if src_counts[key] > 0:
                src_counts[key] -= 1
                continue
            item = {
                'code': 'blindness_hint_leak',
                'severity': 'detectable_artifact',
                'surface': surface,
                'pattern': pat.pattern,
                'snippet': _snippet(out_text, m.start(), m.end()),
            }
            if page_index is not None:
                item['pageIndex'] = page_index
            issues.append(item)
    return issues


def _extract_annot_strings(page):
    items = []
    for annot in list(page.annots() or []):
        info = annot.info or {}
        for key in ('content', 'title', 'subject', 'id'):
            val = info.get(key)
            if isinstance(val, str) and val.strip():
                items.append(val.strip())
        uri = getattr(annot, 'uri', None)
        if isinstance(uri, str) and uri.strip():
            items.append(uri.strip())
    for link in page.get_links() or []:
        uri = link.get('uri') if isinstance(link, dict) else None
        if isinstance(uri, str) and uri.strip():
            items.append(uri.strip())
    return items


def _scan_page_annot_leaks(src_doc, out_doc):
    issues = []
    for idx in range(len(out_doc)):
        out_items = _extract_annot_strings(out_doc[idx])
        if not out_items:
            continue
        src_items = _extract_annot_strings(src_doc[idx]) if idx < len(src_doc) else []
        added = list((Counter(out_items) - Counter(src_items)).elements())
        if not added:
            continue
        issues.extend(_diff_pattern_matches('\n'.join(src_items), '\n'.join(added), BLINDNESS_META_PATTERNS, 'annotation', page_index=idx))
    return issues


def _visible_lines(page):
    return [line.strip() for line in (page.get_text('text') or '').splitlines() if line.strip()]


def _scan_page_text_leaks(src_doc, out_doc):
    issues = []
    for idx in range(len(out_doc)):
        out_lines = _visible_lines(out_doc[idx])
        src_lines = _visible_lines(src_doc[idx]) if idx < len(src_doc) else []
        added_lines = list((Counter(out_lines) - Counter(src_lines)).elements())
        if not added_lines:
            continue
        src_text = (src_doc[idx].get_text('text') or '') if idx < len(src_doc) else ''
        issues.extend(_diff_pattern_matches(src_text, '\n'.join(added_lines), BLINDNESS_TEXT_PATTERNS, 'text', page_index=idx))
    return issues


def _scan_blindness_leaks(src_bytes, src_doc, out_bytes, out_doc):
    src_corpus = _metadata_corpus(src_bytes, src_doc)
    out_corpus = _metadata_corpus(out_bytes, out_doc)
    issues = _diff_pattern_matches(src_corpus, out_corpus, BLINDNESS_META_PATTERNS, 'metadata')
    issues.extend(_scan_page_annot_leaks(src_doc, out_doc))
    issues.extend(_scan_page_text_leaks(src_doc, out_doc))
    return issues


def audit_blindness_leaks(source_pdf_bytes: bytes, edited_pdf_bytes: bytes) -> dict:
    """Scan edited PDF metadata, annotations/URIs, and newly introduced text lines for blindness-breaking hints."""
    src_bytes = _as_pdf_bytes(source_pdf_bytes, 'source')
    out_bytes = _as_pdf_bytes(edited_pdf_bytes, 'edited')
    with pymupdf.open(stream=src_bytes, filetype='pdf') as src_doc, pymupdf.open(stream=out_bytes, filetype='pdf') as out_doc:
        issues = _scan_blindness_leaks(src_bytes, src_doc, out_bytes, out_doc)
    return {
        'schema': BLINDNESS_SCHEMA,
        'sourceSha256': _sha256(src_bytes),
        'outputSha256': _sha256(out_bytes),
        'clean': not issues,
        'issues': issues,
    }


def _normalize_regions(modified_regions):
    if modified_regions is None:
        return None
    if not isinstance(modified_regions, list):
        raise ValueError('modified_regions_invalid')
    regions = []
    for item in modified_regions:
        if not isinstance(item, dict) or type(item.get('pageIndex')) is not int or item['pageIndex'] < 0:
            raise ValueError('modified_regions_invalid')
        bbox = item.get('bbox')
        if not isinstance(bbox, (list, tuple)) or len(bbox) != 4:
            raise ValueError('modified_regions_invalid')
        vals = [float(v) for v in bbox]
        if any(not math.isfinite(v) for v in vals) or vals[2] <= vals[0] or vals[3] <= vals[1]:
            raise ValueError('modified_regions_invalid')
        regions.append({'pageIndex': item['pageIndex'], 'bbox': vals})
    return regions


def _render_rgb(page, dpi=150, clip=None):
    pix = page.get_pixmap(clip=clip, dpi=dpi, colorspace=pymupdf.csRGB, alpha=False)
    arr = np.frombuffer(pix.samples, dtype=np.uint8)
    return arr.reshape(pix.height, pix.width, 3).astype(np.int16)


def _page_diff(src_page, out_page, dpi=150):
    text_changed = src_page.get_text() != out_page.get_text()
    src_arr = _render_rgb(src_page, dpi=dpi)
    out_arr = _render_rgb(out_page, dpi=dpi)
    if src_arr.shape != out_arr.shape:
        return text_changed, True, 255
    max_diff = int(np.abs(out_arr - src_arr).max()) if src_arr.size else 0
    return text_changed, False, max_diff


def _check_unmodified_pages(src_doc, out_doc, touched_pages):
    if len(src_doc) != len(out_doc):
        return False, []
    ok, issues = True, []
    for idx in range(len(src_doc)):
        if idx in touched_pages:
            continue
        text_changed, shape_changed, max_diff = _page_diff(src_doc[idx], out_doc[idx], dpi=150)
        if text_changed or shape_changed or max_diff > 2:
            ok = False
            issues.append({
                'code': 'unmodified_page_changed',
                'severity': 'detectable_artifact',
                'pageIndex': idx,
                'textChanged': text_changed,
                'maxPixelDiff': max_diff,
            })
    return ok, issues


def _detect_changed_pages(src_doc, out_doc):
    changed = set()
    for idx in range(min(len(src_doc), len(out_doc))):
        text_changed, shape_changed, max_diff = _page_diff(src_doc[idx], out_doc[idx], dpi=150)
        if text_changed or shape_changed or max_diff > 2:
            changed.add(idx)
    return changed


def _same_column_or_backjump(prev_box, tail_box, page_width):
    mid = page_width / 2.0
    prev_left = (prev_box[0] + prev_box[2]) / 2.0 < mid
    tail_left = (tail_box[0] + tail_box[2]) / 2.0 < mid
    x_overlap = min(prev_box[2], tail_box[2]) - max(prev_box[0], tail_box[0]) > 4.0
    return x_overlap or (prev_left == tail_left) or (not prev_left and tail_left)


def _tail_order_jumps(page, page_index):
    blocks = [b for b in page.get_text('blocks') if len(b) >= 7 and b[6] == 0 and str(b[4]).strip()]
    if len(blocks) < 2:
        return []
    height, width = float(page.rect.height), float(page.rect.width)
    start_tail = max(1, len(blocks) - 3)
    jumps = []
    for i in range(start_tail, len(blocks)):
        tail = blocks[i]
        if tail[1] >= height * 0.80:
            continue
        for prev in blocks[:i]:
            if (tail[3] < prev[1] - 4.0 or tail[1] < prev[1] - 12.0) and _same_column_or_backjump(prev, tail, width):
                jumps.append({
                    'code': 'append_order_jump',
                    'severity': 'warning',
                    'pageIndex': page_index,
                    'blockIndex': i,
                    'y0': round(float(tail[1]), 2),
                    'precededByY0': round(float(prev[1]), 2),
                })
                break
    return jumps


def _check_reading_order(src_doc, out_doc, modified_pages):
    issues = []
    for idx in sorted(modified_pages):
        if idx >= len(src_doc) or idx >= len(out_doc):
            continue
        out_jumps = _tail_order_jumps(out_doc[idx], idx)
        src_jumps = _tail_order_jumps(src_doc[idx], idx)
        if len(out_jumps) > len(src_jumps):
            issues.extend(out_jumps[len(src_jumps):])
    return not issues, issues


def page_font_inventory(page):
    """Sorted font descriptors of one page (type, basefont, resource name, encoding, embedded)."""
    return sorted((f[1], f[2], f[3], f[4], f[5], f[6] != 0) for f in page.get_fonts(full=True))


def count_tail_order_jumps(page, page_index):
    """Number of append_order_jump findings on one page (text inserted at the stream tail)."""
    return len(_tail_order_jumps(page, page_index))


def _check_font_inventory(src_doc, out_doc, touched):
    """An edited page must keep its own font resources: a new subset font is a text-layer trace."""
    issues = []
    for idx in sorted(touched):
        if idx >= len(src_doc) or idx >= len(out_doc):
            continue
        if page_font_inventory(out_doc[idx]) != page_font_inventory(src_doc[idx]):
            issues.append({'code': 'font_inventory_changed', 'severity': 'warning', 'pageIndex': idx})
    return not issues, issues


def _text_move(st, tx, ty):
    st['tm'] = st['tlm'] = _mul((1.0, 0.0, 0.0, 1.0, tx, ty), st['tlm'])


def _graphics_state(op, nums, st, stack):
    if op == 'q': stack.append(dict(st))
    elif op == 'Q' and stack: st = stack.pop()
    elif op == 'cm' and len(nums) >= 6: st['ctm'] = _mul(tuple(nums[-6:]), st['ctm'])
    elif op in ('Tf', 'Tz', 'TL') and nums: st[{'Tf': 'fs'}.get(op, op)] = nums[-1]
    return st


def _text_matrix(op, nums, st):
    if op == 'BT': st['tm'] = st['tlm'] = IDENTITY
    elif op == 'Tm' and len(nums) >= 6: st['tm'] = st['tlm'] = tuple(nums[-6:])
    elif op in ('Td', 'TD') and len(nums) >= 2:
        if op == 'TD': st['TL'] = -nums[-1]
        _text_move(st, *nums[-2:])
    elif op in ('T*', "'", '"'): _text_move(st, 0.0, -st['TL'])


def _text_ops(page):
    """[(Tz, effective Tf_y, baseline y)] of every text-show operator of the page content."""
    st = {'Tz': 100.0, 'fs': 0.0, 'TL': 0.0, 'ctm': IDENTITY, 'tm': IDENTITY, 'tlm': IDENTITY}
    stack, nums, ops = [], [], []
    try:
        for kind, value, _start, _end in tokens(INLINE_IMAGE.sub(b' ', page.read_contents())):
            if kind == 'num': nums.append(value)
            if kind != 'op': continue
            st = _graphics_state(value, nums, st, stack)
            _text_matrix(value, nums, st)
            if value in ('Tj', 'TJ', "'", '"'):
                m = _mul(st['tm'], st['ctm'])
                ops.append((round(st['Tz'], 2), round(math.hypot(m[2], m[3]) * abs(st['fs']), 2), m[5]))
            nums = []
    except ValueError:
        return []
    return ops


def _new_text_ops(src_page, out_page, idx):
    """Horizontal scale and font size of text operators the source does not already have."""
    src = _text_ops(src_page)
    left, issues = Counter((tz, fy) for tz, fy, _ in src), []
    for tz, fy, y in _text_ops(out_page):
        if left[(tz, fy)] > 0:
            left[(tz, fy)] -= 1
            continue
        if not 92 <= tz <= 108:
            issues.append({'code': 'horizontal_scale_distorted', 'severity': 'warning' if 85 <= tz <= 115 else 'detectable_artifact',
                'pageIndex': idx, 'horizontalScale': tz})
        line = [f for _, f, sy in src if abs(sy - y) <= 3.0]
        median = statistics.median(line) if line else 0.0
        if fy < 0.94 * median:
            issues.append({'code': 'font_size_shrunk', 'severity': 'warning' if fy >= 0.88 * median else 'detectable_artifact',
                'pageIndex': idx, 'fontSize': fy, 'lineMedianSize': median})
    return issues


def _baseline_rows(page):
    """Words on one visual baseline (|cy| <= 3pt) and page half, by x; super/subscripts (< 0.75 x row size) dropped."""
    rows, mid = [], page.rect.width / 2.0
    for w in sorted(page.get_text('words'), key=lambda w: (w[1] + w[3]) / 2.0):
        cy, side = (w[1] + w[3]) / 2.0, (w[0] + w[2]) / 2.0 >= mid
        row = next((r for r in rows if r['side'] == side and abs(r['cy'] - cy) <= 3.0), None)
        if row is None: rows.append({'side': side, 'cy': cy, 'words': [w]})
        else: row['words'].append(w)
    for row in rows:
        size = statistics.median(w[3] - w[1] for w in row['words'])
        row['words'] = sorted((w for w in row['words'] if 0.75 * size <= w[3] - w[1] <= 1.6 * size), key=lambda w: w[0])
    return rows


def _row_gaps(row):
    return [(a[4], b[4], b[0] - a[2]) for a, b in zip(row['words'], row['words'][1:])]


def _word_spacing(src_page, out_page, idx):
    """Overlapping words and word gaps far beyond the source line's own median, on changed word pairs only."""
    src_rows, issues = _baseline_rows(src_page), []
    seen = Counter((a, b, round(g, 1)) for row in src_rows for a, b, g in _row_gaps(row))
    overlapped = {(a, b) for row in src_rows for a, b, g in _row_gaps(row) if g < -0.5}
    for row in _baseline_rows(out_page):
        src = next((r for r in src_rows if r['side'] == row['side'] and abs(r['cy'] - row['cy']) <= 3.0), None)
        gaps = [g for _, _, g in _row_gaps(src) if g > 0] if src else []
        median = statistics.median(gaps) if len(gaps) >= 2 else None
        changed = [(a, b, g) for a, b, g in _row_gaps(row) if not seen[(a, b, round(g, 1))]]
        issues += _gap_issues(changed, median, overlapped, idx)
    return issues


def _gap_issues(pairs, median, overlapped, idx):
    issues = []
    for a, b, g in pairs:
        if g < -0.5 and (a, b) not in overlapped:
            issues.append({'code': 'word_overlap', 'severity': 'detectable_artifact', 'pageIndex': idx, 'words': [a, b], 'gap': round(g, 2)})
        elif median and g > max(2.2 * median, median + 6.0):
            issues.append({'code': 'word_gap_anomaly', 'pageIndex': idx, 'words': [a, b], 'gap': round(g, 2), 'sourceMedianGap': round(median, 2),
                'severity': 'detectable_artifact' if g > max(3.0 * median, median + 10.0) else 'warning'})
    return issues


def _check_typography(src_doc, out_doc, touched):
    """Typesetting traces of an edit: Tz distortion, shrunk font size, overlapping words, stretched word gaps."""
    issues = []
    for idx in sorted(i for i in touched if i < len(src_doc) and i < len(out_doc)):
        issues += _new_text_ops(src_doc[idx], out_doc[idx], idx) + _word_spacing(src_doc[idx], out_doc[idx], idx)
    return issues


def _pixel_box(bbox, crop, width, height, pad=0.0):
    sx = width / crop.width
    sy = height / crop.height
    x0 = max(0, math.floor((bbox[0] - pad - crop.x0) * sx))
    y0 = max(0, math.floor((bbox[1] - pad - crop.y0) * sy))
    x1 = min(width, math.ceil((bbox[2] + pad - crop.x0) * sx))
    y1 = min(height, math.ceil((bbox[3] + pad - crop.y0) * sy))
    return x0, y0, x1, y1


def _edge_step_delta(src_arr, out_arr, box):
    bx0, by0, bx1, by1 = box
    h, w = src_arr.shape[:2]
    deltas = [0]
    if by0 > 0 and bx1 > bx0:
        deltas.append(int(np.abs((out_arr[by0, bx0:bx1] - out_arr[by0 - 1, bx0:bx1]) - (src_arr[by0, bx0:bx1] - src_arr[by0 - 1, bx0:bx1])).max()))
    if by1 < h and bx1 > bx0 and by1 > 0:
        deltas.append(int(np.abs((out_arr[by1 - 1, bx0:bx1] - out_arr[by1, bx0:bx1]) - (src_arr[by1 - 1, bx0:bx1] - src_arr[by1, bx0:bx1])).max()))
    if bx0 > 0 and by1 > by0:
        deltas.append(int(np.abs((out_arr[by0:by1, bx0] - out_arr[by0:by1, bx0 - 1]) - (src_arr[by0:by1, bx0] - src_arr[by0:by1, bx0 - 1])).max()))
    if bx1 < w and by1 > by0 and bx1 > 0:
        deltas.append(int(np.abs((out_arr[by0:by1, bx1 - 1] - out_arr[by0:by1, bx1]) - (src_arr[by0:by1, bx1 - 1] - src_arr[by0:by1, bx1])).max()))
    return max(deltas)


def _audit_single_region(src_page, out_page, region):
    bbox = region['bbox']
    page_idx = region['pageIndex']
    crop = pymupdf.Rect(bbox[0] - 6.0, bbox[1] - 6.0, bbox[2] + 6.0, bbox[3] + 6.0) & src_page.rect
    if crop.is_empty:
        return True, [], {'pageIndex': page_idx, 'bbox': bbox, 'exteriorMaxDiff': 0, 'seamMaxDelta': 0}
    src_arr = _render_rgb(src_page, dpi=144, clip=crop)
    out_arr = _render_rgb(out_page, dpi=144, clip=crop)
    if src_arr.shape != out_arr.shape or not src_arr.size:
        issue = {'code': 'exterior_pixels_changed', 'severity': 'detectable_artifact', 'pageIndex': page_idx, 'bbox': bbox, 'maxDiff': 255}
        return False, [issue], {'pageIndex': page_idx, 'bbox': bbox, 'exteriorMaxDiff': 255, 'seamMaxDelta': 255}
    h, w = src_arr.shape[:2]
    ix0, iy0, ix1, iy1 = _pixel_box(bbox, crop, w, h, pad=2.0)
    mask = np.ones((h, w), dtype=bool)
    mask[iy0:iy1, ix0:ix1] = False
    ext_diff = int(np.abs(out_arr - src_arr)[mask].max()) if mask.any() else 0
    seam_delta = _edge_step_delta(src_arr, out_arr, _pixel_box(bbox, crop, w, h, pad=0.0))
    issues, ext_ok = [], ext_diff <= 3
    if not ext_ok:
        issues.append({'code': 'exterior_pixels_changed', 'severity': 'detectable_artifact', 'pageIndex': page_idx, 'bbox': bbox, 'maxDiff': ext_diff})
    if seam_delta > SEAM_WARNING_THRESHOLD:
        issues.append({'code': 'boundary_seam_discontinuity', 'severity': 'warning', 'pageIndex': page_idx, 'bbox': bbox, 'seamMaxDelta': seam_delta})
    return ext_ok, issues, {'pageIndex': page_idx, 'bbox': bbox, 'exteriorMaxDiff': ext_diff, 'seamMaxDelta': seam_delta}


def _check_boundary_seams(src_doc, out_doc, regions):
    if not regions:
        return True, [], []
    ext_ok, issues, metrics = True, [], []
    for region in regions:
        idx = region['pageIndex']
        if idx >= len(src_doc) or idx >= len(out_doc):
            ext_ok = False
            issues.append({'code': 'exterior_pixels_changed', 'severity': 'detectable_artifact', 'pageIndex': idx, 'bbox': region['bbox'], 'maxDiff': 255})
            continue
        ok, reg_issues, metric = _audit_single_region(src_doc[idx], out_doc[idx], region)
        ext_ok = ext_ok and ok
        issues.extend(reg_issues)
        metrics.append(metric)
    return ext_ok, issues, metrics


def _overall_status(checks, issues):
    if (not checks['metadataClean'] or not checks['pageCountPreserved']
            or not checks['unmodifiedPagesIdentical'] or not checks['exteriorPixelsPreserved']
            or any(i.get('severity') == 'detectable_artifact' for i in issues)):
        return 'detectable_artifact'
    if not checks['readingOrderOk'] or any(i.get('severity') == 'warning' for i in issues):
        return 'warning'
    return 'clean'


def audit_pdf_stealth(source_pdf_bytes: bytes, edited_pdf_bytes: bytes, modified_regions: list[dict] | None = None) -> dict:
    """Audit edited PDF bytes against source PDF bytes for metadata leaks, exterior/page preservation, reading order, and boundary seams."""
    src_bytes = _as_pdf_bytes(source_pdf_bytes, 'source')
    out_bytes = _as_pdf_bytes(edited_pdf_bytes, 'edited')
    regions = _normalize_regions(modified_regions)
    with pymupdf.open(stream=src_bytes, filetype='pdf') as src_doc, pymupdf.open(stream=out_bytes, filetype='pdf') as out_doc:
        meta_clean, meta_issues = _check_metadata(src_bytes, src_doc, out_bytes, out_doc)
        pages_ok = len(src_doc) == len(out_doc)
        issues = list(meta_issues)
        if not pages_ok:
            issues.append({'code': 'page_count_changed', 'severity': 'detectable_artifact', 'sourcePages': len(src_doc), 'outputPages': len(out_doc)})
        if regions is None:
            unmod_ok, unmod_issues = pages_ok, []
            touched = _detect_changed_pages(src_doc, out_doc)
        else:
            touched = {r['pageIndex'] for r in regions}
            unmod_ok, unmod_issues = _check_unmodified_pages(src_doc, out_doc, touched)
        issues.extend(unmod_issues)
        order_ok, order_issues = _check_reading_order(src_doc, out_doc, touched)
        issues.extend(order_issues)
        font_ok, font_issues = _check_font_inventory(src_doc, out_doc, touched)
        issues.extend(font_issues)
        typo_issues = _check_typography(src_doc, out_doc, touched)
        issues.extend(typo_issues)
        ext_ok, seam_issues, seam_metrics = _check_boundary_seams(src_doc, out_doc, regions)
        issues.extend(seam_issues)
        blind_issues = _scan_blindness_leaks(src_bytes, src_doc, out_bytes, out_doc)
        issues.extend(blind_issues)
    checks = {
        'metadataClean': meta_clean,
        'pageCountPreserved': pages_ok,
        'unmodifiedPagesIdentical': unmod_ok,
        'readingOrderOk': order_ok,
        'fontInventoryPreserved': font_ok,
        'exteriorPixelsPreserved': ext_ok,
        'blindnessClean': not blind_issues,
        'typographyClean': not typo_issues,
    }
    return {
        'schema': SCHEMA,
        'sourceSha256': _sha256(src_bytes),
        'outputSha256': _sha256(out_bytes),
        'status': _overall_status(checks, issues),
        'checks': checks,
        'issues': issues,
        'seamMetrics': seam_metrics,
    }
