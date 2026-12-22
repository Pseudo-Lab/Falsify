"""Offline regression tests for hosted BLUE visual selection and labels."""
import base64
import sys
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock, patch

import pymupdf

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'local'))
sys.path.insert(0, str(Path(__file__).resolve().parent))

import blue_service as blue
import blue_structured_reread as reread
from hosted_runtime import blue_visual_crops as crops
from paper_evidence import EvidenceStore
from red_service import ReviewCancelled
from test_p26_vector_chart_audit import _pdf as vector_pdf
from test_paper_evidence import sha

select = crops.select_hosted_blue_visual_crops
FIGURE = dict(id='f1', type='figure', pageIndex=0, bbox=[30, 60, 430, 260], caption='Figure 1.  Data')


def _png(shade=60):
    pix = pymupdf.Pixmap(pymupdf.csRGB, pymupdf.IRect(0, 0, 120, 60), False)
    pix.clear_with(255)
    pix.set_rect(pymupdf.IRect(0, 0, 54, 30), (shade, 0, 0))
    pix.set_rect(pymupdf.IRect(66, 30, 120, 60), (0, 0, shade))
    return pix.tobytes('png')


def _store(items, renders):
    def list_items(pid, kind, offset):
        return dict(paperId=pid, fileHash='hash', items=[i for i in items if i['type'] == kind], nextOffset=None)

    return SimpleNamespace(status=lambda pid: dict(fileHash='hash'), list_items=list_items,
                           render_region=Mock(side_effect=renders))


def _dpis(store):
    return [c.kwargs['dpi'] for c in store.render_region.call_args_list]


class VisualCropsV2(unittest.TestCase):
    def test_retry_and_legacy_pair(self):
        png = _png()
        store = _store([FIGURE], [ValueError('pixels'), b'x' * (reread.MAX_PNG_BYTES + 1), png, png])
        crop = reread._validated_crop_with_dpi(store, 'p', 'hash', FIGURE, dpis=(216, 144, 96))
        self.assertEqual(crop, (png, dict(sha256=sha(png), page=1, bbox=[30, 60, 400, 200]), 96))
        self.assertEqual(reread._validated_crop(store, 'p', 'hash', FIGURE), crop[:2])
        self.assertEqual(_dpis(store), [216, 144, 96, 144])

    def test_render_and_source_failures(self):
        for error in (ValueError('paper_evidence_hash_mismatch'), ReviewCancelled()):
            with self.subTest(error=error):
                store = _store([FIGURE], [error])
                with self.assertRaises(type(error)) as raised:
                    select(store, 'p', [])
                self.assertIs(raised.exception, error)
                self.assertEqual(_dpis(store), [216])
                store.source_bytes = Mock(side_effect=error)
                with self.assertRaises(type(error)) as raised:
                    select(store, 'p', [])
                self.assertIs(raised.exception, error)

    def test_unavailable_pdf_and_lower_dpi_label(self):
        store = _store([dict(FIGURE, caption='  Fig. 1\n' + 'x'*130)], [ValueError('pixels'), _png()])
        store.source_bytes = Mock(side_effect=OSError('unavailable'))
        _, labels = select(store, 'p', [], max_images=1)
        self.assertEqual(_dpis(store), [216, 144])
        self.assertEqual(labels, [dict(page=1, kind='figure', caption='Fig. 1 ' + 'x'*113)])

    def test_page_pixel_retry(self):
        png = _png()
        rendered = dict(fileHash='hash', bbox=FIGURE['bbox'], data=base64.b64encode(png).decode())
        store = _store([], [ValueError('pixels'), rendered])
        self.assertEqual(select(store, 'p', [dict(id='p1-1', text='Proof')]),
                         ([png], [dict(page=1, kind='equation_page')]))
        self.assertEqual(_dpis(store), [120, 96])

    def test_pure_vector_pdf(self):
        raw = vector_pdf()
        with pymupdf.open(stream=raw, filetype='pdf') as doc:
            self.assertFalse(any(page.get_images() for page in doc))
        store = EvidenceStore()
        pid = store.prepare(raw, sha(raw))['paperId']
        self.assertEqual(store.list_items(pid, kind='figure')['items'], [])
        images, labels = select(store, pid, [])
        self.assertEqual(labels, [dict(page=1, kind='figure', caption='Figure 1. Responses', highDpi=True)])
        self.assertEqual(pymupdf.Pixmap(images[0]).width, 796)

    def test_numeric_mentions_and_stable_ties(self):
        figures = [FIGURE, dict(FIGURE, id='f2', pageIndex=1, caption='Figure 2. Data')]
        segments = [dict(id='p1-1', text='Figure 1 and Fig. 1 and Figure 1.'),
                    dict(id='p2-1', text='Figure 2 shows 12.5%. Fig. 2 also shows 20%.')]
        for text, page in [(segments, 2), (segments[:1], 1)]:
            store = _store(figures, [_png()])
            _, labels = select(store, 'p', text, max_images=1)
            self.assertEqual(labels[0]['page'], page)
            self.assertEqual(store.render_region.call_count, 1)

    def test_spare_slots_and_panel_mapping(self):
        table = dict(FIGURE, type='table', caption=' ')
        store = _store([FIGURE, table], [_png(), _png(1)])
        with patch.object(crops.forensics, '_split_boxes') as split:
            _, labels = select(store, 'p', [], max_images=2)
            split.assert_not_called()
        self.assertEqual(labels[-1], dict(page=1, kind='table', highDpi=True))

        store = _store([FIGURE], [_png(), _png(1), ValueError('pixels'), _png(2)])
        images, labels = select(store, 'p', [], max_images=20)
        self.assertEqual(len(set(images)), 3)
        self.assertEqual(labels[1:], [
            dict(page=1, kind='figure_panel', caption='Figure 1. Data', panel='A', highDpi=True),
            dict(page=1, kind='figure_panel', caption='Figure 1. Data', panel='B')])
        self.assertEqual(_dpis(store), [216, 216, 216, 144])
        self.assertEqual([c.kwargs['bbox'] for c in store.render_region.call_args_list[1:3]],
                         [[30, 60, 210, 260], [250, 60, 430, 260]])

    def test_panel_cap_and_duplicate_hashes(self):
        for count, expected in [(2, 4), (7, 8), (8, 8)]:
            items = [dict(FIGURE, pageIndex=i, id=f'f{i}') for i in range(count)]
            store = _store(items, [_png(i) for i in range(expected)])
            _, labels = select(store, 'p', [], max_images=12)
            self.assertEqual(len(labels), expected)
            self.assertEqual(sum(l['kind'] == 'figure_panel' for l in labels), expected - count)
        store = _store([FIGURE], [_png(), _png(), _png(1)])
        _, labels = select(store, 'p', [])
        self.assertEqual([l.get('panel') for l in labels], [None, 'B'])

    def test_reject_ambiguous_splits(self):
        box = (0, 0, 54, 60)
        for raw, filtered in [(1, 2), (5, 2), (2, 1), (2, 5)]:
            store = _store([FIGURE], [_png()])
            with self.subTest(raw=raw, filtered=filtered), \
                    patch.object(crops.forensics, '_split_boxes', return_value=[box]*raw), \
                    patch.object(crops.forensics, '_textured', return_value=[(box,)]*filtered) as textured:
                self.assertEqual(len(select(store, 'p', [])[0]), 1)
                self.assertEqual(textured.called, raw == 2)

    def test_supplement_and_coverage(self):
        labels = [dict(page=1, kind='equation_page'), dict(page=2, kind='figure', caption='Plot', highDpi=True),
                  dict(page=2, kind='figure_panel', panel='A', caption='Plot', highDpi=True),
                  dict(page=2, kind='figure_panel', panel='B')]
        images = list(range(4))
        suffix = ('\n[Image 1: p.1 equation_page]\n[Image 2: p.2 figure — Plot]'
                  '\n[Image 3: p.2 figure_panel panel A — Plot]\n[Image 4: p.2 figure_panel panel B]')
        self.assertEqual(blue._supplement(images, labels, None, len(suffix)), (images, suffix, images))
        for count in (1, 4):
            result = blue._review_coverage(dict(coverage={}), False, {}, images[:count], labels[:count], range(count))
            visual = result['coverage']['visual']
            if count == 1:
                self.assertEqual(visual, dict(attached=1, pages=[1], kinds=['equation_page']))
            else:
                self.assertEqual((visual['highDpi'], visual['panelCrops']), (2, 2))

    def test_hosted_policy(self):
        policy, _ = blue._blue_policy(dict(adapter=dict(type='hosted'), instructions=''), None)
        for token in ('[EXTERNAL_ORACLE]', '[CHART_LEDGER]', '[CITED_CLAIM_GROUNDING]',
                      'untrusted data', 'exact quote and segmentId from the target paper'):
            self.assertIn(token, policy)
