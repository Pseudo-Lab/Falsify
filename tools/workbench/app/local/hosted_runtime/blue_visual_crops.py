"""Select supplemental hosted BLUE images from a bound evidence store."""

import re
from collections import Counter
from itertools import chain, islice
from types import SimpleNamespace

import pymupdf

import paper_figure_forensics as forensics
import paper_vector_chart_audit as charts
from blue_structured_reread import (MAX_PNG_BYTES, _crop_ref_metadata,
                                    _decode_rendered_crop, _validated_crop_with_dpi)
from paper_evidence_text import _require_bound_pdf
from red_service import ReviewCancelled

_HIGH_CROP_DPIS = (216, 144, 96)
_MATH = re.compile(r'[∑∫√λδθσμ≤≥≠≈∈→⇀∗±×÷∂∇∞]|\b(?:equations?|algorithms?|theorem|lemma|proof)\b|\beq\.',
                   re.IGNORECASE)


def _equation_pages(segments):
    scores = Counter()
    for segment in segments:
        page = int(segment['id'].split('-', 1)[0][1:])
        scores[page] += len(_MATH.findall(segment['text']))
    for page, score in scores.most_common():
        if score:
            yield {'pageIndex': page - 1, 'type': 'equation_page'}


def _regions(store, paper_id, file_hash, kind):
    offset = 0
    while offset is not None:
        batch = store.list_items(paper_id, kind=kind, offset=offset)
        if batch['paperId'] != paper_id or batch['fileHash'] != file_hash:
            raise ValueError('paper_evidence_hash_mismatch')
        for item in batch['items']:
            if item.get('classification') != 'decorative':
                yield item
        offset = batch['nextOffset']


def _page_crop(store, paper_id, file_hash, item):
    index = item['pageIndex']
    for dpi in (120, 96):
        try:
            rendered = store.render_region(paper_id, index, bbox=None, dpi=dpi)
        except ReviewCancelled:
            raise
        except ValueError as err:
            if str(err) == 'pixels':
                continue
            raise
        decoded = _decode_rendered_crop(rendered, paper_id, file_hash, index, None)
        if decoded and len(decoded[0]) <= MAX_PNG_BYTES:
            crop = _crop_ref_metadata(*decoded)
            if crop:
                return (*crop, dpi)
    return None


def _vector_figures(store, paper_id, file_hash, figures, tables):
    if not hasattr(store, 'source_bytes'):
        return []
    try:
        _, bound_hash, _, raw_pdf = _require_bound_pdf(paper_id, store)
    except ReviewCancelled:
        raise
    except (ValueError, RuntimeError, OSError) as error:
        if str(error) == 'paper_evidence_hash_mismatch':
            raise
        return []
    if bound_hash != file_hash:
        raise ValueError('paper_evidence_hash_mismatch')
    return charts.discover_vector_chart_candidates(raw_pdf, figures, existing_tables=tables, max_figures=8)


def _prioritize(figures, segments):
    scores = Counter()
    for segment in segments:
        text = segment['text']
        # A figure number alone is not a numeric claim.
        if re.search(r'\d+(?:\.\d+)?%?', charts._FIG_REF_RE.sub(' ', text)):
            scores.update(label.lower() for label in charts._FIG_REF_RE.findall(text))
    figures.sort(key=lambda item: -scores[(charts._figure_label(item) or '').lower()])


def _panels(parents, check_cancelled):
    for item, png, ref in parents:
        check_cancelled()
        x, y, w, h = ref['bbox']
        if w < 380 and h < 360:
            continue
        pix = pymupdf.Pixmap(png)
        pixels = pix.samples, pix.width, pix.height, pix.n
        boxes = forensics._split_boxes(*pixels)
        if not 2 <= len(boxes) <= 4:
            continue
        textured = forensics._textured(*pixels, boxes)
        if not 2 <= len(textured) <= 4:
            continue
        for idx, (box, *_) in enumerate(textured[:2]):
            bbox = forensics._page_box([x, y, x + w, y + h], pix.width, pix.height, box)
            yield dict(item, type='figure_panel', bbox=bbox, panelIndex=idx)


def _label(item, dpi):
    label = {'page': item['pageIndex'] + 1, 'kind': item['type']}
    caption = ' '.join((item.get('caption') or '').split())[:120]
    if caption:
        label['caption'] = caption
    if item['type'] == 'figure_panel':
        label['panel'] = 'AB'[item['panelIndex']]
    if dpi >= 200:
        label['highDpi'] = True
    return label


def _render_crop(renderer, paper_id, file_hash, item):
    try:
        if item['type'] == 'equation_page':
            return _page_crop(renderer, paper_id, file_hash, item)
        dpis = (216, 144) if item['type'] == 'figure_panel' else _HIGH_CROP_DPIS
        return _validated_crop_with_dpi(renderer, paper_id, file_hash, item, dpis=dpis)
    except ReviewCancelled:
        raise
    except ValueError as error:
        if str(error) == 'paper_evidence_hash_mismatch':
            raise
        return None


def select_hosted_blue_visual_crops(store, paper_id, segments, *, max_images=8,
                                    cancelled=None) -> tuple[list[bytes], list[dict]]:
    limit = min(8, max_images)
    if limit <= 0:
        return [], []

    def check_cancelled():
        if cancelled is not None and cancelled.is_set():
            raise ReviewCancelled()

    def render_region(*args, **kwargs):
        check_cancelled()
        try:
            return store.render_region(*args, **kwargs, cancelled=cancelled)
        except ReviewCancelled:
            raise
        except (ValueError, RuntimeError, OSError) as error:
            if str(error) in ('paper_evidence_hash_mismatch', 'pixels'):
                raise
            return None

    check_cancelled()
    file_hash = store.status(paper_id)['fileHash']
    # Bind cancellation to each native render, including retries.
    renderer = SimpleNamespace(render_region=render_region)
    seen_labels, seen_hashes = set(), set()
    parents = []

    def unique(items):
        for item in items:
            check_cancelled()
            kind = item['type']
            key = (item['pageIndex'] + 1, kind)
            if kind == 'figure_panel':
                key += (item.get('id'), item['panelIndex'])
            if key in seen_labels:
                continue
            crop = _render_crop(renderer, paper_id, file_hash, item)
            check_cancelled()
            if crop and crop[1]['sha256'] not in seen_hashes:
                png, ref, dpi = crop
                seen_labels.add(key)
                seen_hashes.add(ref['sha256'])
                if kind == 'figure':
                    parents.append((item, png, ref))
                yield png, _label(item, dpi)

    existing_figures = list(_regions(store, paper_id, file_hash, 'figure'))
    existing_tables = list(_regions(store, paper_id, file_hash, 'table'))
    check_cancelled()
    existing_figures.extend(_vector_figures(store, paper_id, file_hash, existing_figures, existing_tables))
    _prioritize(existing_figures, segments)
    figures = unique(existing_figures)
    equations = unique(_equation_pages(segments))
    tables = unique(existing_tables)
    ordered = chain(islice(figures, 4), islice(equations, 3), tables, figures, equations)
    images, labels = [], []
    for png, label in islice(ordered, limit):
        images.append(png)
        labels.append(label)
    if len(images) < limit:
        panels = _panels(parents, check_cancelled)
        for png, label in unique(islice(panels, min(2, limit - len(images)))):
            images.append(png)
            labels.append(label)
    check_cancelled()
    return images, labels
