"""Offline hosted BLUE option, crop selection and engine handoff tests."""

import os
import sys
import threading
import unittest
from pathlib import Path
from unittest.mock import patch

import pymupdf

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'local'))
sys.path.insert(0, str(Path(__file__).resolve().parent))

from hosted_runtime import ServiceError, extract_pdf
from hosted_runtime.blue_visual_crops import select_hosted_blue_visual_crops as select
from paper_evidence import EvidenceStore
from red_service import ReviewCancelled
from test_hosted_runtime import BaseRuntimeTest, MODEL, OWNER, synthetic_pdf, wait_state
from test_paper_evidence import draw_table, sample_pdf, sha

GEMINI = 'gemini-4-neon'
FLAGS = ('externalOracle', 'useVisual', 'twoPass', 'teamUp', 'codeVerify')


def mixed_pdf():
    with pymupdf.open() as doc:
        for n in range(5):
            page = doc.new_page()
            page.insert_text((72, 320), f'Figure {n + 1}. Results')
            pix = pymupdf.Pixmap(pymupdf.csRGB, pymupdf.IRect(0, 0, 16, 16), False)
            pix.clear_with(30 + 30 * n)
            page.insert_image(pymupdf.Rect(72, 330, 220, 478), pixmap=pix)
            if not n:
                page.insert_image(pymupdf.Rect(260, 330, 408, 478), pixmap=pix)
        for text in ('Proof', 'Theorem Lemma', 'Algorithm Eq. Proof', 'Equation Eq. Proof Lemma'):
            doc.new_page().insert_text((72, 80), text)
        draw_table(doc.new_page())
        return doc.tobytes()


class HostedVisualCrops(unittest.TestCase):
    def prepare(self, pdf):
        store = EvidenceStore()
        return store, store.prepare(pdf, sha(pdf))['paperId'], extract_pdf(pdf)['segments']

    def test_priority_cap_and_spare_figures(self):
        store, paper, segments = self.prepare(mixed_pdf())
        event = threading.Event()
        with patch.object(store, 'render_region', wraps=store.render_region) as render:
            images, labels = select(store, paper, segments, max_images=20, cancelled=event)
        self.assertEqual([(l['page'], l['kind']) for l in labels],
                         [(i, 'figure') for i in range(1, 5)] +
                         [(i, 'equation_page') for i in (9, 8, 7)] + [(10, 'table')])
        self.assertEqual(len(set(images)), 8)
        self.assertTrue(all(p.startswith(b'\x89PNG') and len(p) <= 524288 for p in images))
        self.assertEqual([c.kwargs['dpi'] for c in render.call_args_list], [216]*4 + [120]*3 + [216])
        self.assertTrue(all(c.kwargs['cancelled'] is event for c in render.call_args_list))
        _, labels = select(store, paper, [])
        self.assertEqual([l['page'] for l in labels], [1, 2, 3, 4, 10, 5])

    def test_equation_only_backfills_and_deduplicates(self):
        args = self.prepare(synthetic_pdf([['Proof'], ['Proof'], ['Lemma'], ['Eq.'], ['Algorithm'], ['x']]))
        args[2][-1]['text'] = '∑λ∫'
        images, labels = select(*args)
        self.assertEqual(len(images), 5)
        self.assertEqual(labels, [{'page': i, 'kind': 'equation_page'} for i in (6, 1, 3, 4, 5)])
        self.assertEqual(select(None, None, [], max_images=0), ([], []))

    def test_page_retry_and_size_limit(self):
        store, paper, segments = self.prepare(synthetic_pdf([['Equation'], ['Algorithm'], ['Proof']]))
        real = store.render_region

        def render(pid, index, *, bbox, dpi, cancelled):
            self.assertIsNone(bbox)
            if index == 0 and dpi == 120:
                raise ValueError('pixels')
            if index == 1 or dpi == 120:
                return b'x' * 524289
            return real(pid, index, bbox=bbox, dpi=dpi, cancelled=cancelled)

        with patch.object(store, 'render_region', side_effect=render) as calls:
            images, labels = select(store, paper, segments)
        self.assertEqual([c.kwargs['dpi'] for c in calls.call_args_list], [120, 96]*3)
        self.assertEqual([l['page'] for l in labels], [1, 3])
        self.assertEqual(len(images), 2)

    def test_region_failure_binding_and_cancellation(self):
        store, paper, segments = self.prepare(sample_pdf())
        table = store.list_items(paper, kind='table')['items'][0]
        png = store.render_region(paper, 0, bbox=table['bbox'], dpi=216)
        with patch.object(store, 'render_region', side_effect=[RuntimeError('render'), png]):
            self.assertEqual(select(store, paper, segments)[1], [
                {'page': 1, 'kind': 'table', 'caption': 'Table 1. Merged', 'highDpi': True}])
        with patch.object(store, 'render_region', return_value={**png, 'fileHash': 'wrong'}):
            with self.assertRaisesRegex(ValueError, 'paper_evidence_hash_mismatch'):
                select(store, paper, segments)
        event = threading.Event()

        def cancel(*args, **kwargs):
            kwargs['cancelled'].set()
            raise ValueError('native_cancelled')

        with patch.object(store, 'render_region', side_effect=cancel) as render:
            with self.assertRaises(ReviewCancelled):
                select(store, paper, segments, cancelled=event)
            render.assert_called_once()


class HostedVisionJobs(BaseRuntimeTest):
    def setUp(self):
        super().setUp()
        self.runtime = self.service(None, models=(MODEL, 'gpt-5', GEMINI))
        self.uploaded = self.upload(self.runtime, sample_pdf())
        self.blue = self.enterContext(patch('blue_service.run_review', return_value={
            'schema': 'falsify.document-blue.v1', 'findings': [], 'coverage': {'calls': 1}}))
        self.sensor = self.enterContext(patch('hosted_runtime.service.run_hosted_blue_sensor', return_value={
            'schema': 'sensor', 'tier': 'test', 'signalCount': 0, 'signals': []}))

    def review(self, role='blue', **options):
        job, _ = self.runtime.submit_job(self.body(self.uploaded, role=role, **options))
        job = wait_state(self.runtime, OWNER, job['id'], timeout=20)
        self.assertEqual(job['state'], 'completed', job)
        self.artifacts = {a['name'] for a in job['artifacts']}
        return job['result']

    def test_strict_blue_booleans(self):
        for flag in FLAGS:
            for role, values in [('blue', (0, 1, 'true', None)), ('red', (False, True))]:
                for value in values:
                    with self.subTest(flag=flag, role=role, value=value), self.assertRaises(ServiceError) as err:
                        self.runtime.submit_job(self.body(self.uploaded, role=role, **{flag: value}))
                    self.assertEqual((err.exception.status, err.exception.code), (400, 'invalid_request'))
        with patch.object(self.runtime, '_schedule') as schedule:
            for i, value in enumerate((None, False, True)):
                options = {} if value is None else dict.fromkeys(FLAGS, value)
                body = self.body(self.uploaded, role='blue', job_id=f'job-{i}', key=f'option-key-{i}', **options)
                self.runtime.submit_job(body)
                req = schedule.call_args.args[0]
                self.assertEqual((req.external_oracle, req.use_visual, req.two_pass,
                                  req.team_up, req.code_verify), (bool(value),)*5)

    def test_visual_only_real_crops_and_actual_coverage(self):
        sent = {'attached': 1, 'pages': [1], 'kinds': ['figure']}
        self.blue.return_value['coverage']['visual'] = sent
        result = self.review(useEvidence=False, useVisual=True, twoPass=True)
        self.sensor.assert_not_called()
        self.assertFalse({'evidence.json', 'sensor.json'} & self.artifacts)
        data = self.blue.call_args.args[0]
        self.assertFalse(set(data) & {*FLAGS, 'paperEvidence', 'fileHash', 'visualEvidence'})
        kwargs = self.blue.call_args.kwargs
        self.assertEqual(set(kwargs), {'two_pass', 'visual_images', 'visual_labels'})
        self.assertIs(kwargs['two_pass'], True)
        self.assertEqual(kwargs['visual_labels'], [
            {'page': 1, 'kind': 'figure', 'caption': 'Figure 1. Mark', 'highDpi': True},
            {'page': 1, 'kind': 'table', 'caption': 'Table 1. Merged', 'highDpi': True}])
        self.assertEqual(len(kwargs['visual_images']), 2)
        self.assertEqual(result['coverage'], {'calls': 1, 'visual': {'requested': True, **sent}})

    def test_oracle_only(self):
        result = self.review(useEvidence=False, externalOracle=True)
        data, _, event = self.blue.call_args.args
        self.assertNotIn('paperEvidence', data)
        self.assertNotIn('evidence.json', self.artifacts)
        self.assertIn('sensor.json', self.artifacts)
        self.assertNotIn('visual', result['coverage'])
        self.assertEqual(set(self.blue.call_args.kwargs), {'sensor_advisory'})
        self.sensor.assert_called_once_with(self.runtime.evidence_store, self.sensor.call_args.args[1],
                                            self.uploaded['sha256'], include_external_oracle=True,
                                            oracle_only=True, cancelled=event)

    def test_openai_empty_selection_and_full_oracle(self):
        with patch.dict(os.environ, {'HOSTED_AI_IMAGES_PER_BATCH': '2'}), \
                patch('hosted_runtime.service.select_hosted_blue_visual_crops', return_value=([], [])) as crops:
            result = self.review(model='gpt-5', useVisual=True, externalOracle=True)
        data, _, event = self.blue.call_args.args
        paper = data['paperEvidence']['paperId']
        self.sensor.assert_called_once_with(self.runtime.evidence_store, paper, self.uploaded['sha256'],
                                            include_external_oracle=True, oracle_only=False, cancelled=event)
        crops.assert_called_once_with(self.runtime.evidence_store, paper, data['segments'],
                                      max_images=2, cancelled=event)
        self.assertEqual(set(self.blue.call_args.kwargs), {'sensor_advisory'})
        self.assertIn('evidence.json', self.artifacts)
        self.assertEqual(result['coverage']['visual'],
                         {'requested': True, 'attached': 0, 'skippedReason': 'no_visual_candidates'})

    def test_gemini_skips_render_and_keeps_offline_sensor(self):
        with patch('hosted_runtime.service.select_hosted_blue_visual_crops') as crops:
            result = self.review(model=GEMINI, useVisual=True)
        crops.assert_not_called()
        paper = self.blue.call_args.args[0]['paperEvidence']['paperId']
        self.sensor.assert_called_once_with(self.runtime.evidence_store, paper, self.uploaded['sha256'])
        self.assertEqual(set(self.blue.call_args.kwargs), {'sensor_advisory'})
        self.assertEqual(result['coverage']['visual'],
                         {'requested': True, 'attached': 0, 'skippedReason': 'provider_text_only'})

    def test_gemini_team_prepares_real_crops_and_scoped_advisory(self):
        config = self.runtime.config
        with patch.object(self.runtime, '_socket_kwargs', return_value={'cli_socket': 'test'}), \
                patch('hosted_runtime.service._specialist_advisory', return_value='ROLE') as scoped, \
                patch('hosted_runtime.blue_team.run_team_review', return_value=self.blue.return_value) as run, \
                patch.object(self.runtime.store, 'complete_job', wraps=self.runtime.store.complete_job) as save:
            self.review(model=GEMINI, useVisual=True, teamUp=True, codeVerify=True)
            kwargs = run.call_args.kwargs
            self.assertEqual(kwargs['available_models'], config.models)
            self.assertEqual(len(kwargs['visual_images']), 2)
            self.assertEqual(kwargs['specialist_advisory'](90, 'method_logic'), 'ROLE')
            scoped.assert_called_once_with(self.sensor.return_value, 90, 'method_logic')
            self.assertTrue(kwargs['code_verify'])
            meta = save.call_args.kwargs['archive_meta']
            self.assertTrue(meta['code_verify_req'] and meta['team_up_req'])
        self.blue.assert_not_called()

    def test_code_only_handoff(self):
        self.review(useEvidence=False, codeVerify=True)
        self.assertEqual(self.blue.call_args.kwargs, dict(code_verify=True))

    def test_no_evidence_no_supplements(self):
        with patch('hosted_runtime.service.prepare_evidence') as prepare:
            result = self.review(useEvidence=False)
        prepare.assert_not_called()
        self.sensor.assert_not_called()
        self.assertEqual(self.blue.call_args.kwargs, {})
        self.assertNotIn('visual', result['coverage'])

    def test_red_isolated(self):
        with patch('red_service.run_review', return_value={'schema': 'falsify.document-red.v1'}) as red:
            self.review(role='red')
        self.sensor.assert_not_called()
        self.blue.assert_not_called()
        self.assertEqual(red.call_args.kwargs, {})
