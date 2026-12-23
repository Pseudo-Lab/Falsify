"""Hosted BLUE core contracts using synthetic papers and offline transports."""
import copy
import json
import os
import sys
import threading
import unittest
from pathlib import Path
from unittest.mock import Mock, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'local'))
sys.path.insert(0, str(Path(__file__).resolve().parent))
from test_hosted_single_call_blue import DISCUSSION, STRUCTURED, TABLE, paper, request
from test_paper_blue_sensor import _line_pdf, sha
import blue_service as blue
import paper_blue_sensor as sensor
import paper_external_grounding as grounding
from paper_evidence import EvidenceStore
from hosted_runtime import blue_sensor_bridge as bridge


def finding(quote=TABLE, **extra):
    return dict(id='f1', segmentId='p1-b1', quote=quote, rationale='Compare these numbers.', uncertainty=None,
                evidence=[dict(segmentId='p1-b1', quote=TABLE, relation='source')], **extra)


def reply(*items, status='ok'):
    return dict(status='ok', response=dict(status=status, findings=list(items)),
                usage=dict(tokens=3, estimated=True, other=0.5), request_id='req1', provider_model='m1')


METHODS = 'All p-values were Bonferroni-adjusted across six comparisons.'


def with_methods(segments, sentence=METHODS, index=2):
    """Append one refutable Methods sentence to a segment the finding does not neighbour."""
    return [dict(s, text=s['text'] + ' ' + sentence) if i == index else s for i, s in enumerate(segments)]


def refuting(quote=METHODS, reason='The adjustment is stated.', *, fid='f1'):
    second = reply()
    second['response']['refutations'] = [dict(id=fid, refuteQuote=quote, reason=reason)]
    return second


VISUAL = dict(visual_images=[b'fig', b'eq'], visual_labels=[dict(page=1, kind='figure'),
                                                          dict(page=4, kind='equation_page')])


class VerificationTests(unittest.TestCase):
    def setUp(self):
        self.progress = []
        self.cancel = threading.Event()
        self.factory = Mock()
        self.engine = self.factory.return_value
        self.data = request(paper(chars=21000))

    def review(self, *answers, **kwargs):
        self.engine.infer.side_effect = self.engine.infer_visual.side_effect = iter(answers)
        return blue.run_review(self.data, self.progress.append, self.cancel, hosted_factory=self.factory,
                               two_pass=True, **kwargs)

    def test_hosted_optional_enums_and_legacy(self):
        original = copy.deepcopy(blue.RESULT)
        for occ, base in [(False, blue.FINDING), (True, blue.OCCURRENCE_FINDING)]:
            schema = blue.result_schema(dict(blue.review_limits.HOSTED, blue_findings_per_batch=7), occ)
            array = schema['properties']['findings']
            self.assertEqual(array['maxItems'], 7)
            item = array['items']
            self.assertEqual(item['required'], base['required'])
            self.assertFalse(item['additionalProperties'])
            self.assertEqual(item['properties'].keys() - base['properties'].keys(),
                             {'findingType', 'verdictLabel', 'severity'})
            for key, values in blue.HOSTED_ENUMS.items():
                self.assertEqual(item['properties'][key], {'type': 'string', 'enum': values})
                with self.assertRaises(ValueError):
                    blue.validate_findings(reply(finding(**{key: 'bad'}))['response'], self.data['segments'])
        blue.validate_findings(reply(finding())['response'], self.data['segments'])
        self.assertEqual(blue.RESULT, original)
        self.assertEqual(blue.result_schema(blue.review_limits.LOCAL), original)

    def test_both_calls_share_images_schema_and_billing(self):
        self.assertEqual(blue.validate_request(self.data, two_pass=True)[1], 2)
        second = reply(finding(findingType='D1', verdictLabel='아님', severity='불일치'))
        second.update(request_id='req2', provider_model='m2')
        result = self.review(reply(finding()), second, **VISUAL, sensor_advisory=lambda cap: 'SIGNAL')
        self.assertEqual(self.factory.call_args.kwargs['max_calls'], 2)
        self.assertIn(dict(completedCalls=1, requiredCalls=2, phase='verifying'), self.progress)
        self.assertEqual(result['usage'], {'tokens': 6})
        self.assertEqual(result['provider']['requestId'], 'req2')
        self.assertEqual(result['provider']['models'], ['m1', 'm2'])
        self.assertEqual(result['coverage']['visual'], dict(attached=2, pages=[1, 4], kinds=['equation_page', 'figure']))
        self.assertNotIn('visualScope', result)
        self.assertEqual(result['findings'][0]['findingType'], 'D1')
        self.engine.infer.assert_not_called()
        self.assertEqual(self.engine.infer_visual.call_count, 2)
        for call in self.engine.infer_visual.call_args_list:
            prompt, schema, images = call.args
            self.assertEqual(images, VISUAL['visual_images'])
            self.assertNotIn('visualObservations', schema['properties'])
            self.assertIn(DISCUSSION, prompt)
            self.assertEqual(prompt.count('SIGNAL'), 1)
            self.assertTrue(prompt.endswith('[Image 1: p.1 figure]\n[Image 2: p.4 equation_page]'))
        self.assertIn('Bonferroni', prompt)
        self.assertIn('Keep each candidate id unchanged; never invent new ids.', prompt)
        self.assertNotIn('"span"', prompt)
        self.assertNotIn('"occurrence"', prompt)

    def expected_pass(self, *, applied=True, restored=0, refuted=0, observed='m1'):
        return dict(attempted=True, applied=applied, pass1Count=1, pass2Count=int(applied),
                    refutedCount=refuted, zeroDropRestored=restored, crossFamily=False,
                    verifierModelRequested='claude-sonnet-5-5', verifierModelObserved=observed)

    def test_mixed_second_pass_repartitions_all_quotes(self):
        self.data['allowOccurrenceTargeting'] = True
        result = self.review(reply(finding()), reply(finding('body prose', occurrence=1),
                                                      {**finding('absent'), 'id': 'bad'}))
        self.assertEqual(result['findings'][0]['occurrence'], 0)
        self.assertEqual(result['findings'][0]['verdictLabel'], '확인필요')
        self.assertEqual(result['coverage']['resultCoverage']['rejected'], 1)
        self.assertEqual(result['coverage']['verifyPass'], self.expected_pass(restored=1))
        self.assertIn('"occurrence":0', self.engine.infer.call_args.args[0])

    def test_verifier_rejects_new_id_and_duplicate_at_original_indices(self):
        second = reply(dict(finding('absent'), id='bad'), dict(finding(), id='new'),
                       finding(findingType='D1'), finding())
        result = self.review(reply(finding()), second)
        self.assertEqual([(f['id'], f['findingType']) for f in result['findings']], [('f1', 'D1')])
        coverage = result['coverage']
        self.assertEqual(coverage['verifyPass'], self.expected_pass())
        rejected = coverage['resultCoverage']['rejectedItems']
        self.assertEqual([(r['index'], r['code']) for r in rejected],
                         [(0, 'unknown_candidate'), (1, 'unknown_candidate'), (3, 'finding_invalid')])

    def test_verifier_all_new_ids_preserves_first_pass(self):
        result = self.review(reply(finding()), reply(dict(finding(), id='new')))
        self.assertEqual([f['id'] for f in result['findings']], ['f1'])
        self.assertEqual(result['coverage']['verifyPass'],
                         self.expected_pass(restored=1))

    def test_repeated_quote_cannot_change_occurrence(self):
        self.data['allowOccurrenceTargeting'] = True
        result = self.review(reply(finding('body prose', occurrence=0)), reply(finding('body prose', occurrence=1)))
        start = self.data['segments'][0]['text'].index('body prose')
        self.assertEqual(result['findings'][0]['span'], [start, start + len('body prose')])
        self.assertEqual(result['coverage']['verifyPass'], self.expected_pass(restored=1))

    def test_ungrounded_refutation_restores_candidate(self):
        twice = 'Holm correction was applied to every outcome.'
        segments = with_methods(self.data['segments'], 'The analysis used R. ' + METHODS)
        segments = with_methods(with_methods(segments, twice, 1), twice, 3)
        self.data = request(segments)
        for quote, reason in [('1', 'x'), ('the', 'x'), ('e', 'x'), ('The analysis used R.', 'x'), ('Page 2.', 'x'),
                              (' ', 'x'), (METHODS, ' '), (TABLE, 'self quote'), (TABLE[8:], 'part of self quote'),
                              (TABLE + ' Page 1. body', 'overlaps self quote'), (twice, 'two places'),
                              ('Tukey adjustment was applied to all outcomes.', 'absent')]:
            with self.subTest(quote=quote, reason=reason):
                result = self.review(reply(finding()), refuting(quote, reason))
                self.assertEqual(len(result['findings']), 1)
                self.assertEqual(result['findings'][0]['verdictLabel'], '확인필요')
                self.assertNotIn('refutation', result['findings'][0])
                self.assertNotIn('refutedCandidates', result)
                self.assertEqual(result['coverage']['verifyPass'], self.expected_pass(restored=1))

    def test_evidence_and_reworded_self_quotes_do_not_refute(self):
        evidence = [dict(segmentId='p4-b1', quote=DISCUSSION, relation='source')]
        reworded = 'The Table 1 reports accuracy 0.85 across 120 samples.'
        self.data = request(with_methods(self.data['segments'], reworded))
        for quote in (DISCUSSION[12:], reworded):
            result = self.review(reply(dict(finding(), evidence=evidence)), refuting(quote))
            self.assertEqual(result['coverage']['verifyPass'], self.expected_pass(restored=1))

    def test_grounded_refutation_is_a_proposal_and_never_deletes(self):
        for sentence in ('Bonferroni correction was applied to all outcomes except mortality.',
                         'All p-values for blood pressure were Bonferroni-adjusted.',
                         'Bonferroni correction was not applied to outcomes.',
                         'All of the p-values were Bonferroni-adjusted across six comparisons.'):
            for quote in (sentence, sentence.replace(' ', '\n')):
                with self.subTest(quote=quote):
                    self.data = request(with_methods(paper(chars=21000), sentence))
                    result = self.review(reply(finding(verdictLabel='아님')), refuting(f' {quote} ', ' stated '))
                    text = self.data['segments'][2]['text']
                    start = text.index(sentence)
                    refutation = dict(status='auto_refuted_candidate', refuteQuote=quote, refuteSegmentId='p3-b1',
                                      refuteSpan=[start, start + len(sentence)], reason='stated')
                    active, = result['findings']
                    self.assertEqual((active['id'], active['verdictLabel'], active['refutation']),
                                     ('f1', '확인필요', refutation))
                    self.assertEqual(result['refutedCandidates'], [dict(active, verdictLabel='아님')])
                    self.assertEqual(result['coverage']['verifyPass'], self.expected_pass(refuted=1))
                    self.assertEqual(result['coverage']['resultCoverage']['accepted'], 1)

    def test_prompt_requires_stated_adjustment(self):
        self.review(reply(finding()), reply())
        prompt = self.engine.infer.call_args.args[0]
        self.assertIn('only when the delivered paper explicitly states an adjustment', prompt)
        self.assertIn('never assume an unstated adjustment', prompt)

    def test_code_verification_reattaches_only_to_the_same_claim(self):
        def check(findings, segments, invoke, **kwargs):
            findings[0]['codeVerification'] = dict(status='confirmed')
            return findings, dict(attempted=True, applied=True)
        first = dict(finding(findingType='D1'), rationale='The p value 0.04 is wrong.')
        for changes, kept in [({}, True), (dict(rationale='The  p value\n0.04 is wrong.'), True),
                              (dict(rationale='The N value 0.04 is wrong.'), False), (dict(findingType='D3'), False)]:
            with self.subTest(changes=changes):
                result = self.review(reply(copy.deepcopy(first)), reply(dict(copy.deepcopy(first), **changes)),
                                     code_verify=True, code_verifier=check)
                self.assertTrue(result['coverage']['verifyPass']['applied'])
                self.assertEqual('codeVerification' in result['findings'][0], kept)

    def test_blind_projection_dynamic_cap_keep_beats_refutation_and_omission_restores(self):
        items = [dict(finding(), id=str(i), verdictLabel='아님', severity='불일치', findingType='D1',
                      uncertainty='private', confidence=1) for i in range(41)]
        second = reply(dict(finding(), id='2'))
        second['response']['refutations'] = [dict(id=i, refuteQuote=METHODS, reason='source') for i in ('1', '2')]
        self.data = request(with_methods(self.data['segments']))
        result = self.review(reply(*items), second)
        self.assertEqual([f['id'] for f in result['findings']], [str(i) for i in range(41)])
        vp = result['coverage']['verifyPass']
        self.assertEqual((vp['pass1Count'], vp['pass2Count'], vp['refutedCount'], vp['zeroDropRestored']),
                         (41, 41, 1, 39))
        self.assertEqual([f['id'] for f in result['refutedCandidates']], ['1'])
        self.assertEqual([f['id'] for f in result['findings'] if 'refutation' in f], ['1'])
        prompt, schema = self.engine.infer.call_args.args
        self.assertIn('Evaluate all 41 candidates', prompt)
        self.assertEqual(set(json.loads(prompt.rsplit('Candidates: ', 1)[1])[0]),
                         {'id', 'segmentId', 'quote', 'findingType', 'evidence', 'rationale'})
        self.assertEqual(schema['properties']['findings']['maxItems'], 41)
        self.assertEqual(schema['properties']['refutations']['maxItems'], 41)
        self.assertEqual(schema['properties']['refutations']['items']['required'], ['id', 'refuteQuote', 'reason'])
        self.assertNotIn('refutations', self.engine.infer.call_args_list[0].args[1]['properties'])
        self.engine.infer_visual.return_value = reply()
        self.engine.infer_visual.side_effect = None
        blue._invoke_blue_call(self.engine, 'check', schema, [b'image'], [], self.cancel, blue.review_limits.HOSTED)
        visual = self.engine.infer_visual.call_args.args[1]
        self.assertEqual(set(visual['required']), {'status', 'visualObservations', 'findings', 'refutations'})
        self.assertEqual(visual['properties']['findings']['maxItems'], 41)

    def test_ambiguous_invalid_refusal_and_provider_failure_preserve_first(self):
        for second in [reply(finding('body prose')), reply(finding('absent')), reply(status='refusal'),
                       dict(status='error', error_code='timeout')]:
            with self.subTest(second=second):
                result = self.review(reply(finding()), second)
                self.assertEqual(result['status'], 'ok')
                self.assertEqual(result['findings'][0]['quote'], TABLE)
                self.assertEqual(result['coverage']['calls'], 2)
                applied = second.get('response', {}).get('status') == 'ok'
                self.assertEqual(result['coverage']['verifyPass'], self.expected_pass(
                    applied=applied, restored=int(applied), observed=second.get('provider_model')))
                rc = result['coverage']['resultCoverage']
                self.assertEqual((rc['accepted'], rc['modelStatus']), (1, 'ok'))
                self.assertEqual(rc['rejected'] + rc['unresolved'], int(applied))

    def test_skip_reasons_and_actual_budget(self):
        for first, reason in [(reply(), 'pass1_empty'), (reply(status='abstain'), 'pass1_non_ok'),
                              (reply(finding()), 'budget_1')]:
            if reason == 'budget_1':
                self.data['maxCalls'] = 1
                self.assertEqual(blue.validate_request(self.data, two_pass=True)[1], 1)
            result = self.review(first)
            coverage = result['coverage']
            self.assertEqual((coverage['calls'], coverage['requiredCalls']), (1, 1))
            self.assertEqual(coverage['verifyPass']['skippedReason'], reason)
            self.assertEqual(self.progress[-1]['requiredCalls'], 1)

    def test_prompt_limit_preserves_all_text_and_charges_once(self):
        self.review(reply(finding()), reply(), **VISUAL)
        cap = len(self.engine.infer_visual.call_args.args[0]) - 1
        self.engine.reset_mock()
        with patch.dict(os.environ, {'HOSTED_AI_PROMPT_CHARS': str(cap)}):
            result = self.review(reply(finding()), **VISUAL, sensor_advisory='sensor')
        self.assertEqual(self.engine.infer_visual.call_count, 1)
        self.assertEqual(result['usage'], {'tokens': 3})
        self.assertEqual(result['coverage']['verifyPass'], dict(attempted=False, applied=False, pass1Count=1,
                                                                pass2Count=0, skippedReason='prompt_limit'))
        self.assertIn(DISCUSSION, self.engine.infer_visual.call_args.args[0])
        with patch.dict(os.environ, {'HOSTED_AI_PROMPT_CHARS': str(cap + 1)}):
            result = self.review(reply(finding()), reply(), **VISUAL, sensor_advisory='sensor')
        self.assertTrue(result['coverage']['verifyPass']['applied'])
        self.assertEqual(len(self.engine.infer_visual.call_args.args[0]), cap + 1)

    def test_cancel_during_failed_second_call(self):
        def infer(prompt, schema):
            if self.engine.infer.call_count == 1:
                return reply(finding())
            self.cancel.set()
            raise blue.cli_failure('timeout')

        self.engine.infer.side_effect = infer
        with self.assertRaises(blue.ReviewCancelled) as raised:
            blue.run_review(self.data, self.progress.append, self.cancel, hosted_factory=self.factory, two_pass=True)
        self.assertEqual(raised.exception.usage, {'tokens': 3})
        self.assertEqual(raised.exception.request_id, 'req1')

    def test_cancelled_provider_includes_second_usage(self):
        with self.assertRaises(blue.ReviewCancelled) as raised:
            self.review(reply(finding()), blue.ReviewCancelled(usage={'tokens': 4}, request_id='r2', models=['m2']))
        self.assertEqual(raised.exception.usage, {'tokens': 7})
        self.assertEqual(raised.exception.request_id, 'r2')
        self.assertEqual(set(raised.exception.models), {'m1', 'm2'})

    def test_long_batches_and_reread_attach_only_matching_pages(self):
        segments = paper(filler='"quoted" claim. ', chars=360000)
        self.data = request(segments)
        result = self.review(*[reply() for _ in range(4)], **VISUAL)
        self.assertEqual(result['coverage']['calls'], 4)
        self.assertEqual(result['coverage']['verifyPass']['skippedReason'], 'pass1_empty')
        self.assertEqual([c.args[2] for c in self.engine.infer_visual.call_args_list], [[b'fig'], [b'eq']])
        self.engine.reset_mock()
        self.data = request(segments, evidence=True)
        scan = dict(status='ok', response=dict(status='ok', summary='check', evidence=[]))
        select = dict(status='ok', response=dict(status='ok', targets=[
            dict(segmentId='p1-b1', anchor=TABLE, reason='check')]))
        with patch('paper_evidence_blue.context_for_review', return_value=STRUCTURED):
            result = self.review(*([scan] * 4), select, reply(), **VISUAL)
        self.assertEqual(result['coverage']['calls'], 6)
        self.assertEqual(self.engine.infer.call_count, 5)
        self.assertEqual(self.engine.infer_visual.call_args.args[2], [b'fig'])
        self.assertEqual(result['coverage']['visual']['attached'], 1)


    @patch.dict(os.environ, {'HOSTED_AI_PROMPT_CHARS': '145000'})
    def test_localized_verification_shrinks_neighbors_then_skips_oversize(self):
        self.data = request(paper(filler='"quoted" claim. ', chars=360000))
        unseen = dict(segmentId='p2-b1', quote='Page 2.', relation='source')
        second = reply(dict(finding(), evidence=[unseen]))
        second['response']['refutations'] = [dict(id='f1', refuteQuote='Page 2.', reason='neighbor')]
        result = self.review(reply(finding()), reply(), reply(), reply(), second)
        self.assertNotIn('Page 2.', self.engine.infer.call_args.args[0])
        self.assertEqual(result['coverage']['verifyPass'], self.expected_pass(restored=1))
        self.assertEqual(result['coverage']['resultCoverage']['rejected'], 1)
        last = dict(finding(DISCUSSION), id='last', segmentId='p4-b1',
                    evidence=[dict(segmentId='p4-b1', quote=DISCUSSION, relation='source')])
        result = self.review(reply(finding()), reply(), reply(), reply(last))
        self.assertEqual(result['coverage']['verifyPass'], dict(
            attempted=False, applied=False, pass1Count=2, pass2Count=0, skippedReason='prompt_limit'))
        self.assertEqual((result['coverage']['calls'], result['coverage']['requiredCalls']), (4, 4))

    def test_localized_verification_after_full_batches_and_legacy_reread(self):
        segments = paper(filler='"quoted" claim. ', chars=360000)
        scan = dict(status='ok', response=dict(status='ok', summary='check', evidence=[]))
        select = dict(status='ok', response=dict(status='ok', targets=[
            dict(segmentId='p1-b1', anchor=TABLE, reason='check')]))
        for structured in (False, True):
            for spare in (0, 1):
                first = [scan] * 4 + [select, reply(finding())] if structured else [reply(finding())] + [reply()] * 3
                n = len(first) + spare
                self.data = request(segments, evidence=structured, max_calls=n)
                self.engine.reset_mock()
                with patch('paper_evidence_blue.context_for_review', return_value=STRUCTURED):
                    self.assertEqual(blue.validate_request(self.data, two_pass=True)[1], n)
                    coverage = self.review(*first, reply(), **VISUAL)['coverage']
                self.assertEqual((coverage['calls'], coverage['requiredCalls']), (n, n))
                if not structured:
                    self.assertEqual(coverage['completedPairs'], 4)
                    self.assertNotIn('reread', coverage)
                if spare:
                    self.assertEqual(coverage['verifyPass'], self.expected_pass(restored=1))
                    prompt, _, images = self.engine.infer_visual.call_args.args
                    self.assertEqual(images, [b'fig'])
                    self.assertIn('Page 2.', prompt)
                    self.assertNotIn(DISCUSSION, prompt)
                else:
                    self.assertEqual(coverage['verifyPass']['skippedReason'], 'budget_exhausted')


def reference(i, suffix):
    return dict(index=i, pageIndex=i, doi='10.1234/' + suffix,
                rawText=f'[{i}] Doe J. Randomized outcome measures in hospitals. 2020. doi:10.1234/{suffix}')


def trial(nct):
    return 200, {'protocolSection': {
        'identificationModule': {'nctId': nct, 'briefTitle': 'Synthetic'},
        'designModule': {'enrollmentInfo': {'count': 100, 'type': 'ACTUAL'}},
    }}, 'hash'


def bibliography(provider, path):
    if provider == 'crossref' and path.endswith(('data', 'missing')):
        return 404, None, 'hash'
    if provider == 'datacite' and path.endswith('data'):
        attrs = dict(doi='10.1234/data', titles=[dict(title='Synthetic astronomy dataset')],
                     publicationYear=2010, creators=[dict(familyName='Smith')])
        return 200, {'data': {'attributes': attrs}}, 'hash'
    if provider == 'crossref':
        row = {'title': ['Randomized outcome measures in hospitals']}
        if path.endswith('withdrawn'):
            row['updated-by'] = [{'type': 'retraction'}]
        if path.endswith('concern'):
            row['updated-by'] = [{'type': 'expression-of-concern'}]
        return 200, {'message': row}, 'hash'
    if provider == 'europepmc':
        return 200, {'resultList': {'result': []}}, 'hash'
    return 404, None, 'hash'


class OracleTests(unittest.TestCase):
    def setUp(self):
        raw = _line_pdf(['Trial NCT01234567 enrolled 200 patients.', 'References', '[1] One paper.'])
        self.store = EvidenceStore()
        self.summary = self.store.prepare(raw, sha(raw))

    def run_sensor(self, refs, transport=bibliography, **kw):
        with patch.object(sensor, 'list_references', return_value={'references': refs}):
            return sensor.run_blue_sensor(self.summary['paperId'], self.summary['fileHash'], store=self.store,
                                          include_external_oracle=True, include_registry_identifiers=False,
                                          max_oracle_refs=50, bib_transport=transport, trial_transport=trial,
                                          signal_priority=bridge._priority, **kw)

    def test_select_doi_and_url_before_cap(self):
        refs = [dict(index=i, pageIndex=i, rawText='text') for i in range(1, 51)]
        refs += [reference(51, 'late'), dict(index=52, pageIndex=52, rawText='See https://example.org/')]
        with patch.object(sensor, 'list_references', return_value={'references': refs}) as listing:
            selected = sensor._oracle_refs('id', [], self.store, 50)
        self.assertEqual(listing.call_args.kwargs['limit'], 200)
        self.assertEqual(selected[:2], refs[50:])
        self.assertEqual(len(selected), 50)

    def test_only_oracle_and_post_datacite_counts(self):
        refs = [reference(i, s) for i, s in enumerate(['data', 'missing', 'withdrawn', 'concern', 'ok', 'ok'], 1)]
        with patch.object(sensor, '_offline_checks') as offline, patch.object(sensor, '_collect_d1_signals') as stats, \
                patch.object(sensor, 'verify_identifiers_online') as registry, \
                patch.object(sensor, 'list_references', return_value={'references': refs}), \
                patch.object(sensor, 'fetch_json', side_effect=lambda p, path, **kw: bibliography(p, path)), \
                patch.object(sensor, '_fetch_datacite_json', side_effect=lambda path, **kw: bibliography('datacite', path)), \
                patch.object(sensor, 'fetch_study_json', side_effect=lambda nct, **kw: trial(nct)):
            report = bridge.run_hosted_blue_sensor(self.store, self.summary['paperId'], self.summary['fileHash'],
                                                   oracle_only=True, include_external_oracle=True)
        for mock in offline, stats, registry:
            mock.assert_not_called()
        self.assertNotIn('argumentOutline', report)
        self.assertEqual(bridge.summarize_sensor(report)['oracle'], dict(
            enabled=True, checkedRefs=5, mismatches=1, retracted=1, partialTimeout=False))
        text = bridge.format_sensor_advisory(report, 10000)
        self.assertEqual(text.count('Crossref 404는 미검색으로 기록하고 PDF 서지와 대조하세요.'), 1)
        for expected in ['[EXTERNAL_ORACLE]', 'datacite', 'Synthetic astronomy dataset', '10.1234/data',
                         'ClinicalTrials.gov', 'NCT01234567', '200 patients', '100', 'doi_not_found',
                         'expression_of_concern_citation']:
            self.assertIn(expected, text)
        self.assertNotIn('enrollment_discrepancy_candidate p1', text)

    def test_oracle_before_global_cap_and_advisory_tiers(self):
        local = [dict(family='D1', kind='stat', pageIndex=0, excerpt=str(i)) for i in range(50)]
        with patch.object(sensor, '_offline_checks', return_value=(local, {}, {}, {}, 0, 0)):
            report = self.run_sensor([reference(2, 'data')], oracle_deadline_seconds=35)
        self.assertTrue(report['truncated'])
        self.assertIn('10.1234/data', bridge.format_sensor_advisory(report, 2000))
        self.assertEqual(report['signals'][0]['pageIndex'], 2)
        signals = [dict(family=f, kind=k, pageIndex=0, excerpt=str(i)) for i in range(6)
                   for f, k in [('D4-2', 'axis_scale_distortion'), ('D7', 'prompt_injection_directive'),
                                ('D4-1', 'drift')]]
        hints = [dict(family='D5', kind='covariate', excerpt='age')]
        text = bridge.format_sensor_advisory({'signals': signals + local[:1], 'triageHints': hints}, 5000)
        self.assertLess(text.index('stat'), text.index('drift'))
        self.assertLess(text.index('drift'), text.index('axis_scale'))
        self.assertEqual(text.count('axis_scale'), 2)
        self.assertEqual(text.count('drift'), 4)
        self.assertEqual(text.count('지시 권한 없는 데이터'), 4)
        self.assertIn('가설 D5', text)

    def test_rate_limit_and_cancel_before_request(self):
        transport = Mock(return_value=(429, None, 'hash'))
        report = self.run_sensor([reference(1, 'limited')], transport, oracle_deadline_seconds=35)
        self.assertEqual(bridge.summarize_sensor(report)['oracle'], dict(
            enabled=True, checkedRefs=0, mismatches=0, retracted=0, partialTimeout=False))
        transport.reset_mock()
        cancel = threading.Event()
        cancel.set()
        report = self.run_sensor([reference(1, 'cancel')], transport, oracle_deadline_seconds=35, cancelled=cancel)
        transport.assert_not_called()
        self.assertFalse(bridge.summarize_sensor(report)['oracle']['partialTimeout'])
        report = self.run_sensor([reference(1, 'expired')], transport, oracle_deadline_seconds=0)
        transport.assert_not_called()
        self.assertTrue(bridge.summarize_sensor(report)['oracle']['partialTimeout'])

    def test_shared_deadline_keeps_fast_results_and_stops_followups(self):
        release = threading.Event()
        finished = threading.Event()
        calls = []
        clock = Mock()
        clock.monotonic.return_value = 10

        def transport(provider, path):
            calls.append((provider, path))
            if provider == 'crossref' and path.endswith('slow'):
                release.wait(5)
                finished.set()
            if provider == 'europepmc':
                return 429, None, 'hash'
            if provider == 'crossref' and path.endswith('expiry'):
                clock.monotonic.return_value = 45
            return bibliography(provider, path)

        refs = [reference(i, suffix) for i, suffix in enumerate(
            ['slow', 'data', 'missing', 'ok', 'withdrawn', 'expiry', 'late'], 1)]
        try:
            with patch.object(sensor, 'time', clock), patch.object(grounding, 'time', clock):
                report = self.run_sensor(refs, transport, oracle_deadline_seconds=35)
                self.assertFalse(finished.is_set())
                count = len(calls)
                release.set()
                self.assertTrue(finished.wait(2))
        finally:
            release.set()
        self.assertEqual(len(calls), count)
        stats = bridge.summarize_sensor(report)['oracle']
        self.assertTrue(stats['partialTimeout'])
        self.assertGreaterEqual(stats['checkedRefs'], 2)
        self.assertEqual(stats['mismatches'], 1)
        self.assertEqual(sum(p == 'europepmc' for p, path in calls), 1)
        self.assertTrue(report['oraclePack']['registryComparisons'])
        self.assertFalse(any(path.endswith('late') for p, path in calls))

    def test_late_dns_never_connects(self):
        clock = Mock()
        clock.monotonic.side_effect = [0, 0, 36]
        with patch.object(grounding, 'time', clock), patch.object(grounding, '_resolve_global_ip', return_value='8.8.8.8'), \
                patch.object(grounding.socket, 'create_connection') as connect:
            with self.assertRaises(TimeoutError):
                grounding.fetch_json('crossref', '/works/abc', deadline=35)
        connect.assert_not_called()
