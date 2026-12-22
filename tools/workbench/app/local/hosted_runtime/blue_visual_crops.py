"""Select supplemental hosted BLUE images from a bound evidence store."""

import re
from collections import Counter
from itertools import chain, islice
from types import SimpleNamespace

from blue_structured_reread import (MAX_PNG_BYTES, _crop_ref_metadata,
                                    _decode_rendered_crop, _validated_crop)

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
        rendered = store.render_region(paper_id, index, bbox=None, dpi=dpi)
        decoded = _decode_rendered_crop(rendered, paper_id, file_hash, index, None)
        if decoded and len(decoded[0]) <= MAX_PNG_BYTES:
            crop = _crop_ref_metadata(*decoded)
            if crop:
                return crop
    return None


def select_hosted_blue_visual_crops(store, paper_id, segments, *, max_images=8,
                                    cancelled=None) -> tuple[list[bytes], list[dict]]:
    limit = min(8, max_images)
    if limit <= 0:
        return [], []

    from red_service import ReviewCancelled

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
            if str(error) == 'paper_evidence_hash_mismatch':
                raise
            return None

    check_cancelled()
    file_hash = store.status(paper_id)['fileHash']
    # _validated_crop has no cancellation argument. Bind it to each native render.
    renderer = SimpleNamespace(render_region=render_region)
    seen_labels, seen_hashes = set(), set()

    def unique(items):
        for item in items:
            check_cancelled()
            kind = item['type']
            key = (item['pageIndex'] + 1, kind)
            if key in seen_labels:
                continue
            render = _page_crop if kind == 'equation_page' else _validated_crop
            try:
                crop = render(renderer, paper_id, file_hash, item)
            except ReviewCancelled:
                raise
            except ValueError as error:
                if str(error) == 'paper_evidence_hash_mismatch':
                    raise
                continue
            check_cancelled()
            if crop and crop[1]['sha256'] not in seen_hashes:
                seen_labels.add(key)
                seen_hashes.add(crop[1]['sha256'])
                yield crop[0], {'page': key[0], 'kind': kind}

    figures = unique(_regions(store, paper_id, file_hash, 'figure'))
    equations = unique(_equation_pages(segments))
    tables = unique(_regions(store, paper_id, file_hash, 'table'))
    ordered = chain(islice(figures, 4), islice(equations, 3), tables, figures, equations)
    images, labels = [], []
    for png, label in islice(ordered, limit):
        images.append(png)
        labels.append(label)
    return images, labels
