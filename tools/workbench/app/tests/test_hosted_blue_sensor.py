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
from hosted_runtime.blue_sensor_bridge import annotate_quote_status, format_sensor_advisory, format_specialist_advisory
from hosted_runtime.blue_sensor_bridge import run_hosted_blue_sensor, summarize_sensor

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
    def test_chart_summary_and_offline_advisory(self):
        report = dict(schema='v1', tier='P1', signalCount=0, signals=[], oraclePack=None, figureForensics=None)
        self.assertNotIn('[CITED_CLAIM_GROUNDING]', format_sensor_advisory(report, 2000))
        report['figureForensics'] = dict(vectorChartCount=0)
        self.assertEqual(set(summarize_sensor(report)), {'schema', 'tier', 'signalCount', 'byFamily', 'truncated'})
        report['figureForensics'].update(vectorChartCount=2, chartLedger='p2 chart')
        self.assertEqual(summarize_sensor(report)['vectorCharts'], 2)
        self.assertIn('[CHART_LEDGER] p2 chart', format_sensor_advisory(report, 2000))

    def test_chart_and_citation_advisories_use_remaining_budget_by_role(self):
        report = self.paper_report()
        prefix = format_sensor_advisory(report, 4000)
        report['figureForensics'] = dict(chartLedger='p1 bars')
        report['oraclePack']['claimGroundings'] = [dict(refIndex=1, evidenceExcerpt='trial')]
        full = format_sensor_advisory(report, 4000)
        self.assertTrue(full.startswith(prefix + '\n[CHART_LEDGER] p1 bars\n[CITED_CLAIM_GROUNDING]'))
        self.assertEqual(format_sensor_advisory(report, len(full)), full)
        self.assertEqual(format_sensor_advisory(report, len(full) - 1), prefix + '\n[CHART_LEDGER] p1 bars')
        for role, chart, grounding in [('numeric_math', True, False), ('visual_citation', True, True),
                                        ('method_logic', False, False)]:
            text = format_specialist_advisory(report, 4000, role)
            self.assertEqual('[CHART_LEDGER]' in text, chart)
            self.assertEqual('[CITED_CLAIM_GROUNDING]' in text, grounding)

    def test_optional_snapshot_forwarding(self):
        with patch('paper_blue_sensor.run_blue_sensor') as run:
            run_hosted_blue_sensor(None, 'paper', 'hash', include_external_oracle=True)
            self.assertNotIn('retraction_watch_db', run.call_args.kwargs)
            run_hosted_blue_sensor(None, 'paper', 'hash', include_external_oracle=True,
                                   retraction_watch_db=Path('snapshot.db'))
            self.assertEqual(run.call_args.kwargs['retraction_watch_db'], Path('snapshot.db'))

    def paper_report(self):
        signals = [('D4-2', 'axis'), ('D4-1', 'drift'), ('D7', 'prompt_injection_directive'),
                   ('D2', 'malformed_doi'), ('D1', 'stat'), ('D2', 'doi_not_found'), ('D2', 'doi_metadata_mismatch')]
        return {
            'signals': [dict(family=f, kind=k) for f, k in signals],
            'oraclePack': {'enabled': True},
            'internalConsistency': {'sectionLedger': 'Results: N=200'},
            'triageHints': [dict(family='D3', kind='extraction_uncertainty', pageIndex=0,
                                 excerpt='5 tokens', detail='Check image'),
                            dict(family='D3', kind='omitted_result'), dict(family='D5', kind='covariate')]
                           + [dict(family='D3', kind=f'prior_{i}') for i in range(4)],
            'argumentOutline': {'claimLedger': 'first claim | next claim'},
        }

    def test_claims_only_take_remaining_budget_after_all_tiers(self):
        report = self.paper_report()
        prefix = format_sensor_advisory({**report, 'argumentOutline': {}}, 2000)
        self.assertEqual(prefix.count('[EXTRACTION_UNCERTAINTY]'), 1)
        self.assertEqual(prefix.count('Check image'), 1)
        self.assertEqual(prefix.count('가설 D3'), 4)
        self.assertEqual(prefix.count('D3 prior_'), 3)
        markers = ['Crossref 404', '[EXTERNAL_ORACLE]', 'doi_not_found', '[SECTION_LEDGER]',
                   '[EXTRACTION_UNCERTAINTY] p1: 5 tokens', 'D1 stat', 'D3 omitted_', 'D4-1', 'D7', 'D4-2']
        positions = [prefix.index(marker) for marker in markers]
        self.assertEqual(positions, sorted(positions))
        self.assertEqual(format_sensor_advisory(report, len(prefix)), prefix)
        first = prefix + '\n[CLAIM_LEDGER] first claim'
        full = first + ' | next claim'
        self.assertEqual(format_sensor_advisory(report, len(full) - 1), first)
        self.assertEqual(format_sensor_advisory(report, len(full)), full)
        self.assertEqual(format_sensor_advisory(report, len(first) - 1), prefix + '\n[CLAIM_LEDGER] next claim')

    def test_extraction_entries_fit_whole_and_oracles_remain_uncapped(self):
        report = self.paper_report()
        report['signals'] = [dict(family='D2', kind='doi_not_found', excerpt=str(i)) for i in range(6)]
        report['triageHints'] = report['triageHints'][:1]
        del report['argumentOutline']
        first = format_sensor_advisory(report, 2000)
        self.assertEqual(first.count('[EXTERNAL_ORACLE]'), 6)
        report['triageHints'].append({**report['triageHints'][0], 'pageIndex': 1})
        second = first + ' | p2: 5 tokens Check image'
        self.assertEqual(format_sensor_advisory(report, len(second) - 1), first)
        self.assertEqual(format_sensor_advisory(report, len(second)), second)

    def test_specialists_share_only_relevant_evidence(self):
        report = self.paper_report()
        report['signals'].extend([dict(family='D7', kind='hidden_pdf_text_layer'),
                                  dict(family='D2', kind='placeholder_geo_accession')])
        general = format_sensor_advisory(report, 2000)
        self.assertNotIn('hidden_pdf_text_layer', general)
        self.assertNotIn('placeholder_geo_accession', general)
        self.assertEqual(format_specialist_advisory(report, 2000, 'unknown'), general)
        common = [MARKER, '[SECTION_LEDGER]']
        warning = ['[EXTRACTION_UNCERTAINTY]']
        numeric = ['D1 stat']
        method = ['D3 omitted_', 'D3 prior_', 'D5 covariate', 'D7 prompt_injection_directive',
                  'D7 hidden_pdf_text_layer', '[CLAIM_LEDGER]']
        visual = ['Crossref 404', '[EXTERNAL_ORACLE]', 'doi_not_found', 'D2 malformed_doi',
                  'D2 placeholder_geo_accession', 'D4-1', 'D4-2']
        for role, expected in [('numeric_math', warning + numeric), ('method_logic', warning + method),
                               ('visual_citation', visual)]:
            text = format_specialist_advisory(report, 2000, role)
            for marker in common + warning + numeric + method + visual:
                self.assertEqual(marker in text, marker in common + expected, (role, marker))
            self.assertEqual(format_specialist_advisory(report, len(text), role), text)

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
