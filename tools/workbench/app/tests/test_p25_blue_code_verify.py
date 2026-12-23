"""Offline BLUE numeric schema, prompt selection and zero-drop annotations."""
import json
import sys
import unittest
from copy import deepcopy
from pathlib import Path
from threading import Event
from unittest.mock import Mock

from jsonschema import Draft202012Validator, ValidationError

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'local'))
import agy_backend
import schema_wire
from harness_adapter import AdapterFailure
from red_service import ReviewCancelled
from hosted_runtime.blue_code_verify import NUMERIC_CHECK_SCHEMA, verify_findings_with_code


def finding(fid, **changes):
    base = dict(id=fid, segmentId='p1', findingType='D1', quote='sample', rationale='claim',
                verdictLabel='아님', evidence=[dict(segmentId='p2', quote='reference')])
    return dict(base, **changes)


def check(fid, **changes):
    base = dict(findingId=fid, op='expr', expr='1+2', reported=4, reportedDecimals=None,
                inputDecimals=None, absTol=None, varsJson=None, values=None, dims=None)
    return dict(base, **changes)


class SchemaTests(unittest.TestCase):
    def test_wire_and_agy(self):
        original = deepcopy(NUMERIC_CHECK_SCHEMA)
        Draft202012Validator.check_schema(original)
        self.assertEqual(schema_wire.wire_schema(NUMERIC_CHECK_SCHEMA), original)
        encoded, validator, error = agy_backend._prepare_schema(NUMERIC_CHECK_SCHEMA)
        self.assertIsNone(error)
        self.assertEqual(json.loads(encoded), original)
        self.assertIs(validator, Draft202012Validator)
        self.assertEqual(NUMERIC_CHECK_SCHEMA, original)
        self.assertNotIn('maxItems', encoded)
        self.assertEqual(list(original['properties']), ['checks'])
        self.assertEqual(original['required'], ['checks'])
        item = original['properties']['checks']['items']
        self.assertCountEqual(item['required'], check('one'))
        self.assertFalse(original['additionalProperties'])
        self.assertFalse(item['additionalProperties'])

    def test_checks_validate(self):
        validator = Draft202012Validator(NUMERIC_CHECK_SCHEMA)
        validator.validate(dict(checks=[check('a'), check('b', op='sum', expr=None, values=[1, 2.1]),
                                        check('c', op='matrix_dim', expr=None, reported=None, dims=[[1, 2], [2, 3]])]))
        missing = check('a')
        del missing['absTol']
        for item in (missing, check('a', op='unknown'), check('a', extra=1), check('a', dims=[[1.5]])):
            with self.assertRaises(ValidationError):
                validator.validate(dict(checks=[item]))


class VerificationTests(unittest.TestCase):
    def test_no_candidates(self):
        findings = [finding('a', findingType='OTHER', quote='1 2'), finding('b', findingType='', quote='2.5%')]
        invoke = Mock()
        result, stats = verify_findings_with_code(findings, [], invoke)
        invoke.assert_not_called()
        self.assertIs(result, findings)
        self.assertEqual(stats, dict(attempted=False, applied=False, skippedReason='no_numeric_candidates',
                                     candidates=0, executed=0, confirmed=0, consistent=0, skipped=0, errors=0))

    def test_prompt_scope_and_instructions(self):
        fallback = finding('fallback', quote='2.5%', rationale='3%')
        del fallback['findingType']
        findings = [fallback, finding('algo', findingType='ALGO'), finding('math', findingType='MATH'),
                    finding('empty', findingType='', quote='1 2'), finding('excluded', findingType='OTHER')]
        segments = [dict(id='p1', text='primary text'), dict(id='p2', text='source text'),
                    dict(id='p3', text='unrelated')]
        invoke = Mock(return_value={'checks': []})
        _, stats = verify_findings_with_code(findings, segments, invoke)
        self.assertEqual(stats['candidates'], 4)
        prompt, schema, phase = invoke.call_args.args
        self.assertIs(schema, NUMERIC_CHECK_SCHEMA)
        self.assertEqual(phase, 'code_verifying')
        for token in ('fallback', 'algo', 'math', 'empty', 'primary text', 'source text',
                      'max(abs((point - z*se) - ciLo), abs((point + z*se) - ciHi))', 'reported: 0.0',
                      '0.5*erfc(z/sqrt(2))', '0.5*erfc(-z/sqrt(2))'):
            self.assertIn(token, prompt)
        for token in ('absTol', 'excluded', 'unrelated', 'verdictLabel', 'findingType', '아님'):
            self.assertNotIn(token, prompt)

    def test_prompt_limit_and_empty_fit(self):
        invoke = Mock(return_value={'checks': []})
        findings = [finding('one'), finding('two')]
        verify_findings_with_code(findings[:1], [], invoke)
        limit = len(invoke.call_args.args[0])
        _, stats = verify_findings_with_code(findings, [], invoke, max_prompt=limit)
        self.assertEqual(stats['candidates'], 1)
        self.assertEqual(len(invoke.call_args.args[0]), limit)
        self.assertNotIn('"two"', invoke.call_args.args[0])
        invoke.reset_mock()
        _, stats = verify_findings_with_code(findings, [], invoke, max_prompt=limit-1)
        invoke.assert_not_called()
        self.assertFalse(stats['attempted'])
        self.assertEqual(stats['skippedReason'], 'prompt_limit')

    def test_oversized_segment_does_not_block_later_candidate(self):
        findings = [finding('large', segmentId='big'), finding('small')]
        segments = [dict(id='big', text='x'*32000), dict(id='p1', text='small source')]
        invoke = Mock(return_value=dict(checks=[check('large'), check('small')]))
        result, stats = verify_findings_with_code(findings, segments, invoke)
        prompt = invoke.call_args.args[0]
        self.assertLessEqual(len(prompt), 32000)
        self.assertNotIn('large', prompt)
        self.assertIn('small source', prompt)
        self.assertEqual(stats['candidates'], 1)
        self.assertNotIn('codeVerification', result[0])
        self.assertEqual(result[1]['codeVerification']['status'], 'confirmed')

    def test_first_known_id_wins_and_missing_is_skipped(self):
        findings = [finding('a', rationale='가'*3000), finding('b'), finding('missing')]
        invoke = Mock(return_value=dict(checks=[check('unknown'), check('a'), check('a', reported=3),
                                                check('b', reported=3)]))
        result, stats = verify_findings_with_code(findings, [], invoke)
        self.assertEqual(stats, dict(attempted=True, applied=True, candidates=3, executed=2,
                                     confirmed=1, consistent=1, skipped=1, errors=0))
        a, b, missing = result
        self.assertEqual(missing, finding('missing'))
        for item, status, reported in ((a, 'confirmed', 4), (b, 'consistent', 3)):
            annotation = item['codeVerification']
            self.assertEqual(annotation, dict(status=status, computed=3, reported=reported, note=annotation['note']))
            self.assertEqual(item['verdictLabel'], '아님')
        self.assertEqual((a['rationale'], b['rationale']), ('가'*3000, 'claim'))

    def test_local_caps_on_candidates_and_checks(self):
        findings = [finding(str(i)) for i in range(9)]
        invoke = Mock(return_value=dict(checks=[check('8')]*8 + [check('0')]))
        result, stats = verify_findings_with_code(findings, [], invoke)
        self.assertEqual(stats['skipped'], 8)
        self.assertEqual(stats['candidates'], 8)
        self.assertFalse(stats['applied'])
        self.assertTrue(all('codeVerification' not in item for item in result))

    def test_bad_expression_preserves_text(self):
        invoke = Mock(return_value=dict(checks=[check('a', expr='1/0')]))
        result, stats = verify_findings_with_code([finding('a')], [], invoke)
        annotation = result[0]['codeVerification']
        self.assertEqual(annotation['status'], 'error')
        self.assertTrue(annotation['reason'])
        self.assertEqual(result, [finding('a', codeVerification=annotation)])
        self.assertEqual(stats, dict(attempted=True, applied=False, candidates=1, executed=0,
                                     confirmed=0, consistent=0, skipped=0, errors=1))

    def test_absolute_tolerance_is_validated_but_never_widens(self):
        invoke = Mock(return_value=dict(checks=[check('a', absTol=-1), check('b', expr='30.8', reported=54, absTol=30)]))
        (a, b), _ = verify_findings_with_code([finding('a'), finding('b')], [], invoke)
        self.assertEqual((a['codeVerification']['status'], b['codeVerification']['status']), ('error', 'confirmed'))

    def test_adapter_failure(self):
        findings = [finding('a'), finding('b')]
        invoke = Mock(side_effect=AdapterFailure('timeout'))
        result, stats = verify_findings_with_code(findings, [], invoke)
        self.assertIs(result, findings)
        self.assertEqual(stats, dict(attempted=True, applied=False, candidates=2, executed=0,
                                     confirmed=0, consistent=0, skipped=2, errors=1))

    def test_cancellation_propagates(self):
        error = ReviewCancelled('cancelled', usage={'calls': 1})
        with self.assertRaises(ReviewCancelled) as raised:
            verify_findings_with_code([finding('a')], [], Mock(side_effect=error))
        self.assertIs(raised.exception, error)

    def test_cancellation_before_and_after_invoke(self):
        cancelled = Event()
        def invoke(*args):
            cancelled.set()
            return dict(checks=[check('a')])

        findings = [finding('a')]
        with self.assertRaises(ReviewCancelled):
            verify_findings_with_code(findings, [], invoke, cancelled=cancelled)
        self.assertEqual(findings, [finding('a')])
        with self.assertRaises(ReviewCancelled):
            verify_findings_with_code(findings, [], self.fail, cancelled=cancelled)
