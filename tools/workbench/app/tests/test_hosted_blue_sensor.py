"""Hosted BLUE Layer-0 integration with synthetic PDFs and offline providers."""

import json
import os
import sys
import unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'local'))
sys.path.insert(0, str(Path(__file__).resolve().parent))

from test_hosted_runtime import BaseRuntimeTest, MODEL, OWNER, synthetic_pdf, wait_state
from test_hosted_evidence_flow import FakeProvider, broker_reply

import blue_report_validate
import blue_service
from hosted_runtime.blue_sensor_bridge import annotate_quote_status, format_sensor_advisory

MARKER = 'UNVERIFIED_LAYER0_FORENSIC_SIGNALS_V1'
QUOTE = 't(38) = 1.10, p = 0.004'
ERROR_BLOCKS = ['The outcome was ' + QUOTE + '.', 'Responders accounted for 15/50 (42.0%).']
PROMPT = 'Independently check the results.'
GEMINI = 'gemini-4-neon'


class HostedBlueSensorTests(BaseRuntimeTest):
    def setUp(self):
        super().setUp()
        self.runtime = self.service(None, models=(MODEL, GEMINI), cli_socket=str(self.state_dir / 'cli.sock'))
        self.uploaded = self.upload(self.runtime, synthetic_pdf([ERROR_BLOCKS]))
        self.sequence = 0

    def review(self, *, evidence=True, upload=None, prompt=PROMPT, model=MODEL):
        self.sequence += 1
        key = f'sensor-case-{self.sequence}'
        body = self.body(upload or self.uploaded, role='blue', job_id=key, key=key,
                         request_hash=key, useEvidence=evidence, prompt=prompt, model=model)
        job, _ = self.runtime.submit_job(body)
        return wait_state(self.runtime, OWNER, job['id'])

    def artifact(self, job, name):
        item = next(item for item in job['artifacts'] if item['name'] == name)
        _, raw = self.runtime.get_artifact(OWNER, job['id'], item['id'])
        return json.loads(raw)

    def broker(self, findings=()):
        provider = FakeProvider(findings)
        self.enterContext(patch('cli_broker.infer_over_cli_socket', provider))
        return provider

    def test_paper_with_two_signals_and_control(self):
        finding = {'id': 'f1', 'segmentId': 'p1-b1', 'quote': QUOTE, 'rationale': 'Check the p-value.',
                   'uncertainty': None,
                   'evidence': [{'segmentId': 'p1-b1', 'quote': QUOTE, 'relation': 'source'}]}
        provider = self.broker([finding])
        job = self.review()
        self.assertEqual(job['state'], 'completed', job)
        counts = self.artifact(job, 'evidence.json')['summary']['counts']
        self.assertEqual((counts['tables'], counts['figures']), (0, 0))
        sensor = self.artifact(job, 'sensor.json')
        result = self.artifact(job, 'review.json')
        self.assertEqual(result, job['result'])
        summary = result['sensorSummary']
        self.assertEqual(set(summary), {'schema', 'tier', 'signalCount', 'byFamily', 'truncated'})
        self.assertEqual(summary['signalCount'], sensor['signalCount'])
        self.assertGreaterEqual(summary['byFamily']['D1'], 2)
        self.assertGreaterEqual(summary['signalCount'], 2)
        self.assertIn(result['findings'][0]['quoteStatus'], ('exact', 'normalized'))
        advisory = format_sensor_advisory(sensor, len(provider.prompts[0]))
        self.assertIn(MARKER, advisory)
        for signal in sensor['signals']:
            self.assertIn(signal['excerpt'], advisory)
        with patch('hosted_runtime.service.run_hosted_blue_sensor') as run_sensor:
            control = self.review(evidence=False)
            run_sensor.assert_not_called()
        self.assertEqual(control['state'], 'completed', control)
        self.assertNotIn('sensor.json', [item['name'] for item in control['artifacts']])
        self.assertNotIn('sensorSummary', control['result'])
        self.assertNotIn('quoteStatus', control['result']['findings'][0])
        self.assertNotIn(MARKER, provider.prompts[1])
        self.assertIn(PROMPT, provider.prompts[1])
        self.assertEqual(provider.prompts[0], advisory + '\n' + provider.prompts[1])

    def test_section_ledger_reaches_prompt_and_fits_after_oracles(self):
        provider = self.broker()
        upload = self.upload(self.runtime, synthetic_pdf([[
            'Abstract\nN=200.\nMethods\nN=200.', 'Results\nN=200. AUC=0.81.\nReferences\nN=32.',
        ]]))
        job = self.review(upload=upload)
        self.assertEqual(job['state'], 'completed', job)
        sensor = self.artifact(job, 'sensor.json')
        ledger = 'Abstract: N=200 | Methods: N=200 | Results: N=200, AUC=0.81'
        self.assertEqual(sensor['internalConsistency']['sectionLedger'], ledger)
        self.assertIn('[SECTION_LEDGER] ' + ledger, provider.prompts[0])
        oracles = [{'family': 'D2', 'kind': kind, 'excerpt': 'sample'}
                   for kind in ('doi_metadata_mismatch', 'doi_not_found')]
        sensor['signals'] = [{'family': 'D1', 'kind': 'stat'}] + oracles
        prefix = format_sensor_advisory({**sensor, 'signals': oracles, 'internalConsistency': {}}, 2000)
        self.assertEqual(prefix.count('[EXTERNAL_ORACLE]'), 2)
        first = prefix + '\n[SECTION_LEDGER] Abstract: N=200'
        self.assertEqual(format_sensor_advisory(sensor, len(first)), first)
        shortest = prefix + '\n[SECTION_LEDGER] Methods: N=200'
        self.assertEqual(format_sensor_advisory(sensor, len(first) - 1), shortest)
        self.assertNotIn('[SECTION_LEDGER]', format_sensor_advisory(sensor, len(shortest) - 1))
        full = prefix + '\n[SECTION_LEDGER] ' + ledger
        self.assertEqual(format_sensor_advisory(sensor, len(full)), full)

    def test_benign_paper(self):
        provider = self.broker()
        upload = self.upload(self.runtime, synthetic_pdf([['The sample was kept in a glass jar.']]))
        job = self.review(upload=upload)
        self.assertEqual(job['state'], 'completed', job)
        self.assertEqual(job['result']['sensorSummary']['signalCount'], 0)
        self.assertEqual(job['result']['sensorSummary']['byFamily'], {})
        self.assertIn(MARKER, provider.prompts[0])

    def test_full_user_instructions_and_exact_prompt_limit(self):
        provider = self.broker()
        prompt = 'x' * 32000
        control = self.review(evidence=False, prompt=prompt)
        self.assertEqual(control['state'], 'completed', control)
        job = self.review(prompt=prompt)
        self.assertEqual(job['state'], 'completed', job)
        self.assertIn(MARKER, provider.prompts[-1])
        self.assertEqual(job['result']['harnessHash'], control['result']['harnessHash'])
        self.assertEqual(job['result']['harness']['instructions'], prompt)
        with patch.dict(os.environ, {'HOSTED_AI_PROMPT_CHARS': str(len(provider.prompts[0]))}):
            tight = self.review(prompt=prompt)
        self.assertEqual(tight['state'], 'completed', tight)
        self.assertEqual(provider.prompts[-1], provider.prompts[0])
        self.assertGreaterEqual(tight['result']['sensorSummary']['signalCount'], 2)

    def test_gemini_uses_text_transport_with_sensor(self):
        reply = broker_reply('agy-cli', GEMINI, 'high', {'status': 'ok', 'findings': []})
        with patch.dict(os.environ, {'HOSTED_AI_MODELS': GEMINI}), \
                patch('cli_broker.infer_over_cli_socket', return_value=reply) as transport, \
                patch('blue_service.infer_visual') as visual:
            job = self.review(model=GEMINI)
        self.assertEqual(job['state'], 'completed', job)
        self.assertEqual(job['result']['provider']['id'], 'agy-cli')
        self.assertIn(MARKER, transport.call_args.kwargs['prompt'])
        visual.assert_not_called()

    def test_sensor_crash_fails_before_provider(self):
        provider = self.broker()
        with patch('paper_blue_sensor.run_blue_sensor', side_effect=RuntimeError('sensor failed')):
            job = self.review()
        self.assertEqual(job['state'], 'failed')
        self.assertEqual(job['failure']['code'], 'evidence_extraction_failed')
        self.assertEqual(provider.prompts, [])

    def test_cancel_during_sensor_skips_provider(self):
        provider = self.broker()

        def cancel_sensor(*args, **kwargs):
            self.runtime.cancel_job(OWNER, 'sensor-case-1')
            return {'signals': []}

        with patch('paper_blue_sensor.run_blue_sensor', side_effect=cancel_sensor):
            job = self.review()
        self.assertEqual(job['state'], 'cancelled', job)
        self.assertEqual(provider.prompts, [])


class SensorBridgeTests(unittest.TestCase):
    def test_omission_hints_share_d3_cap(self):
        existing = [{'family': 'D3', 'kind': f'prior_{i}'} for i in range(4)]
        omissions = [{'family': 'D3', 'kind': f'omitted_{i}'} for i in range(3)]
        advisory = format_sensor_advisory({'signals': [], 'triageHints': existing,
                                           'internalConsistency': {'triageHints': omissions}}, 2000)
        self.assertEqual(advisory.count('D3 omitted_'), 2)
        self.assertEqual(advisory.count('D3 prior_'), 2)

    def test_quote_scope_and_uncheckable_findings(self):
        pdf = synthetic_pdf([['First page.'], ['Second page.']])
        findings = [{'id': str(i), 'segmentId': f'p{page}-b1', 'quote': quote}
                    for i, (page, quote) in enumerate([(2, 'Second page.'), (1, 'Second page.'),
                                                       (401, 'Other page.'), (1, 'Fi')])]
        with patch.object(blue_report_validate, 'validate_blue_report',
                          wraps=blue_report_validate.validate_blue_report) as validate:
            annotate_quote_status({'findings': []}, b'')
            validate.assert_not_called()
            annotate_quote_status({'findings': findings}, pdf)
            validate.assert_called_once()
        self.assertEqual([f.get('quoteStatus') for f in findings], ['exact', 'unverified', None, None])
        self.assertTrue(all('quoteStatus' not in f for f in findings[2:]))

    def test_advisory_fits_complete_lines_and_visual_suffix(self):
        signal = {'family': 'D1', 'subtype': 'stat', 'pageIndex': 0, 'excerpt': 'text fragment'}
        header = format_sensor_advisory({'signals': []}, 1000)
        data = {'signals': [signal]}
        self.assertEqual(format_sensor_advisory(data, len(header) - 1), '')
        full = format_sensor_advisory(data, 1000)
        self.assertEqual(format_sensor_advisory(data, len(full) - 1), header)
        refs = [{'page': 1}]
        cap = len('text\n' + blue_service._visual_prompt_suffix(refs) + header)
        self.assertEqual(blue_service._with_sensor_advisory('text', full, cap, refs), header + '\ntext')
