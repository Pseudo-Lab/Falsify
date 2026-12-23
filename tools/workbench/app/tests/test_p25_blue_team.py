"""Offline team planning, settlement and verification on synthetic papers."""
import copy
import os
import sys
import threading
import unittest
from pathlib import Path
from unittest.mock import Mock, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'local'))
sys.path.insert(0, str(Path(__file__).resolve().parent))

import blue_service as blue
from hosted_runtime import blue_team as team
from hosted_runtime.grade_service import can_score_result
from test_hosted_runtime import BaseRuntimeTest, OWNER, wait_state
from test_hosted_single_call_blue import STRUCTURED, TABLE
from test_p7_blue_core import VISUAL, finding, paper, refuting, reply, request, with_methods

CLAUDE, GPT, AGY = MODELS = ('claude-sonnet-5-5', 'gpt-5', 'gemini-4-neon')
ENV = {'HOSTED_AI_MODELS': ','.join(MODELS)}
BASE = dict(has_cli_socket=True, base_model=CLAUDE, base_effort='max')
ITEM = finding(findingType='D1', verdictLabel='아님')
META = {'status': 'confirmed'}


def code_check(findings, segments, invoke, *, max_prompt, cancelled):
    invoke('CHECK', {'properties': {'findings': {}}}, 'code_verifying')
    findings[0]['codeVerification'] = META
    return findings, dict(attempted=True, applied=True, confirmed=1)


def role_of(prompt):
    return next((r for r in team.ROLES if f'Focus ({r})' in prompt), 'tail')


class TeamSelection(unittest.TestCase):
    def test_priority_and_effort(self):
        def pick(visual=False, efforts=('high',), socket=True):
            roles = team.select_team_models(MODELS, efforts, need_visual=visual,
                                            **dict(BASE, has_cli_socket=socket))
            return [(roles[r]['model'], roles[r]['effort']) for r in team.ROLES]
        self.assertEqual(pick(), [(GPT, 'high'), (CLAUDE, 'high'), (AGY, 'high')])
        self.assertEqual(pick(True)[2], (CLAUDE, 'high'))
        self.assertEqual(pick(efforts=('max', 'low', 'xhigh'))[2], (AGY, 'xhigh'))
        self.assertEqual(pick(efforts=('max',))[2], (CLAUDE, 'max'))
        self.assertEqual(pick(socket=False), [(CLAUDE, 'max')] * 3)
        only_agy = team.select_team_models([AGY], ('high',), need_visual=True,
                                           **dict(BASE, base_model=AGY, base_effort='high'))
        self.assertIsNone(only_agy['visual_citation']['model'])

    def test_cross_family_only_if_eligible(self):
        def choose(models, visual=False):
            return team.select_team_verifier(models, ('high',), majority_family='anthropic', need_visual=visual, **BASE)
        self.assertEqual(choose(MODELS), (GPT, 'high', True))
        self.assertEqual(choose([AGY]), (AGY, 'high', True))
        for models in ([AGY], [CLAUDE]):
            self.assertEqual(choose(models, True), (CLAUDE, 'max', False))

    def test_location_first_and_unique_same_role(self):
        a = dict(ITEM, span=[10, 18], verdictLabel='확인필요')
        b = dict(ITEM, span=[13, 22])
        distinct = [dict(b, span=[18, 26]), dict(b, rationale='Compare these numbers 42.'),
                    dict(b, findingType='MATH'), dict(b, evidence=[]), dict(b, segmentId='p2-b1')]
        by_role = dict(zip(team.ROLES, ([a, a], [b], distinct)))
        out = team._cluster_union_findings(by_role, paper(chars=1000))
        self.assertEqual(len(out), 7)
        self.assertEqual(out[0]['verdictLabel'], '확인필요')
        self.assertEqual(out[1]['verdictLabel'], '아님')
        self.assertEqual(out[-1]['segmentId'], 'p2-b1')
        self.assertEqual([f['id'] for f in out], [f't{i}' for i in range(1, 8)])
        self.assertTrue(team._same_location(ITEM, dict(ITEM, quote='Table 1 reports')))
        self.assertFalse(team._same_location(ITEM, dict(ITEM, quote='Table 1')))
        self.assertFalse(team._same_location(ITEM, dict(ITEM, occurrence=1)))
        self.assertTrue(team._same_location(dict(ITEM, quote='a b c d'), dict(ITEM, quote='a b c e')))


class SingleCode(unittest.TestCase):
    def test_code_priority_isolation_and_round_trip(self):
        for budget, two_pass, calls in [(1, True, 1), (2, True, 2), (3, False, 2), (3, True, 3)]:
            data = request(paper(chars=1500), max_calls=budget)
            factory, observed = Mock(), []
            opts = dict(two_pass=two_pass, code_verify=True)
            self.assertEqual(blue.validate_request(data, **opts)[1], calls)
            def response(*args):
                return reply(dict(ITEM), dict(ITEM, id='f2', findingType='D3'))
            engine = factory.return_value
            engine.infer.side_effect = engine.infer_visual.side_effect = response
            result = blue.run_review(data, Mock(), threading.Event(), hosted_factory=factory, **opts, **VISUAL,
                                     sensor_advisory='HINT', code_verifier=code_check, on_model_result=observed.append)
            cov = result['coverage']
            self.assertEqual((cov['calls'], cov['requiredCalls'], len(observed)), (calls,) * 3)
            self.assertEqual(factory.call_args.kwargs['max_calls'], calls)
            self.assertEqual('verifyPass' in cov, two_pass)
            self.assertEqual(result['findings'][0]['verdictLabel'], '아님')
            if budget == 1:
                self.assertEqual(cov['codeVerify']['skippedReason'], 'budget_exhausted')
                continue
            self.assertEqual(engine.infer.call_args.args[0], 'CHECK')
            self.assertEqual(engine.infer_visual.call_count, calls - 1)
            self.assertEqual(result['findings'][0]['codeVerification'], META)
            self.assertNotIn('codeVerification', result['findings'][1])

    @patch.dict(os.environ, {'HOSTED_AI_PROMPT_CHARS': '145000'})
    def test_after_hosted_batches_and_structured_reread(self):
        segments = paper(filler='"quoted" claim. ', chars=360000)
        scan = dict(status='ok', response=dict(status='ok', summary='check', evidence=[]))
        selection = dict(status='ok', response=dict(status='ok', targets=[
            dict(segmentId='p1-b1', anchor=TABLE, reason='check')]))
        for structured in (False, True):
            first = [scan] * 4 + [selection, reply(dict(ITEM))] if structured else [reply(dict(ITEM))] + [reply()] * 3
            calls = len(first) + 2
            data = request(segments, evidence=structured, max_calls=calls)
            factory = Mock()
            factory.return_value.infer.side_effect = first + [reply(), reply(dict(ITEM))]
            with patch('paper_evidence_blue.context_for_review', return_value=STRUCTURED):
                result = blue.run_review(data, Mock(), threading.Event(), hosted_factory=factory,
                                         two_pass=True, code_verify=True, code_verifier=code_check)
            self.assertEqual(result['coverage']['calls'], calls)
            self.assertEqual(result['findings'][0]['codeVerification'], META)
            self.assertTrue(result['coverage']['verifyPass']['applied'])
            self.assertEqual('reread' in result['coverage'], structured)

    def test_code_skipped_without_candidates(self):
        for status, reason in [('ok', 'pass1_empty'), ('refusal', 'pass1_non_ok')]:
            factory = Mock()
            factory.return_value.infer.return_value = reply(status=status)
            result = blue.run_review(request(paper(chars=1500)), Mock(), threading.Event(),
                                     hosted_factory=factory, code_verify=True)
            self.assertEqual(result['coverage']['codeVerify']['skippedReason'], reason)
            self.assertEqual(result['coverage']['requiredCalls'], 1)


@patch.dict(os.environ, ENV)
class TeamRun(unittest.TestCase):
    def setUp(self):
        self.data = request(paper(chars=1500), max_calls=5)
        self.progress, self.cancelled = [], threading.Event()
        self.factory = Mock()
        self.engine = self.factory.return_value

    def review(self, **options):
        return team.run_team_review(self.data, self.progress.append, self.cancelled, available_models=MODELS,
                                    efforts=('high',), **options)

    def test_parallel_then_code_then_adjudication(self):
        barrier = threading.Barrier(3, timeout=5)
        seen = {}
        def respond(prompt, schema, images=()):
            role = role_of(prompt)
            if role != 'tail':
                barrier.wait()
                self.assertIn(f'HINT-{role}', prompt)
                seen[role] = images
                result = reply(dict(ITEM))
            elif prompt == 'CHECK':
                self.assertFalse(images)
                result = reply()
            else:
                self.assertNotIn('codeVerification', prompt)
                self.assertNotIn('HINT-', prompt)
                self.assertIn('Adversarial verification', prompt)
                self.assertEqual(images, [b'fig'])
                result = reply(dict(ITEM, id='t1'))
            return dict(result, request_id=role, usage={'inputTokens' if images else 'input_tokens': 2})
        self.engine.infer.side_effect = self.engine.infer_visual.side_effect = respond
        original = copy.deepcopy(self.data)
        with patch('cli_broker.CliBrokerBackend', self.factory):
            result = self.review(cli_socket='mock', specialist_advisory=lambda cap, role: 'HINT-' + role,
                                 code_verify=True, code_verifier=code_check, **VISUAL)
        self.assertEqual(original, self.data)
        self.assertEqual(seen, dict(numeric_math=(), method_logic=(), visual_citation=VISUAL['visual_images']))
        cov = result['coverage']
        info = cov['teamUp']
        self.assertEqual((info['rawUnionCount'], info['clusteredCount'], info['finalCount']), (3, 1, 1))
        self.assertTrue(info['heterogeneous'] and can_score_result(result))
        self.assertEqual(result['findings'][0]['codeVerification'], META)
        self.assertEqual(result['usage'], {'inputTokens': 10})
        self.assertEqual(result['provider']['requestId'], 'tail')
        self.assertNotIn('reread', cov)
        self.assertEqual(cov['visual']['attached'], 2)
        self.assertTrue(cov['verifyPass']['crossFamily'])
        self.assertEqual(cov['verifyPass']['verifierModelRequested'], GPT)
        self.assertEqual([c.kwargs['model'] for c in self.factory.call_args_list[-2:]], [GPT, GPT])
        completed = [p['completedCalls'] for p in self.progress]
        self.assertEqual(completed, sorted(completed))
        self.assertEqual((completed[-1], cov['calls'], cov['requiredCalls']), (5, 5, 5))

    def test_refutation_is_a_preserved_proposal_only_when_applied(self):
        # The team verifier receives only the finding's neighbourhood: p2 is delivered, p3 is not.
        for index, second, applied, grounded in [(1, refuting(fid='t1'), True, True), (2, refuting(fid='t1'), True, False),
                                                 (1, refuting('1', fid='t1'), True, False),
                                                 (1, reply(status='refusal'), False, False)]:
            self.data = request(with_methods(paper(chars=1500), index=index), max_calls=5)
            self.engine.infer.side_effect = lambda prompt, schema: (
                copy.deepcopy(second) if role_of(prompt) == 'tail' else reply(copy.deepcopy(ITEM)))
            result = self.review(backend_factory=self.factory)
            verify, (active,) = result['coverage']['verifyPass'], result['findings']
            self.assertEqual((verify['applied'], verify['pass1Count'], verify['pass2Count'], verify['refutedCount']),
                             (applied, 1, int(applied), int(grounded)))
            self.assertEqual('refutation' in active, grounded)
            self.assertEqual('refutedCandidates' in result, grounded)
            if grounded:
                self.assertEqual(result['refutedCandidates'], [dict(active, verdictLabel='아님')])
                self.assertEqual((active['verdictLabel'], active['refutation']['refuteSegmentId']), ('확인필요', 'p2-b1'))

    def test_fallback_before_inference_and_strip_visual(self):
        self.data['harness']['adapter']['model'] = AGY
        self.engine.infer.side_effect = lambda *a: reply()
        for budget, length, reason in [(2, 50, 'budget_insufficient'), (5, 32000, 'plan_unavailable')]:
            self.factory.reset_mock()
            self.data['maxCalls'] = budget
            self.data['harness']['instructions'] = 'x' * length
            with patch('cli_broker.CliBrokerBackend', self.factory):
                result = self.review(cli_socket='mock', specialist_advisory=Mock(side_effect=AssertionError),
                                     sensor_advisory='REGULAR', **VISUAL)
            self.assertEqual(result['coverage']['teamUp']['skippedReason'], reason)
            self.assertEqual(result['coverage']['visual']['skippedReason'], 'provider_text_only')
            self.engine.infer.assert_called_once()
            self.engine.infer_visual.assert_not_called()
            self.assertIn('REGULAR', self.engine.infer.call_args.args[0])

    def test_unspent_code_call_available_for_adjudication(self):
        self.data['maxCalls'] = 4
        self.engine.infer.side_effect = lambda *a: reply(dict(ITEM))
        def skip(findings, *args, **kwargs):
            return findings, dict(attempted=False, applied=False, skippedReason='no_numeric_candidates')
        cov = self.review(backend_factory=self.factory, code_verify=True, code_verifier=skip)['coverage']
        self.assertEqual(cov['calls'], 4)
        self.assertTrue(cov['verifyPass']['applied'])
        self.assertFalse(cov['codeVerify']['attempted'])
        self.assertEqual(self.factory.call_count, 4)

    def test_socketless_all_providers_no_spare(self):
        self.data['maxCalls'] = 3
        self.engine.infer.side_effect = lambda *a: reply(dict(ITEM))
        for model in MODELS:
            self.data['harness']['adapter']['model'] = model
            cov = self.review(backend_factory=self.factory, code_verify=True)['coverage']
            self.assertFalse(cov['teamUp']['heterogeneous'])
            self.assertEqual(cov['calls'], 3)
            for key in ('codeVerify', 'verifyPass'):
                self.assertEqual(cov[key]['skippedReason'], 'budget_exhausted')

    def test_incomplete_role_blocks_scoring(self):
        for status in ('refusal', 'abstain', 'error'):
            def respond(prompt, schema):
                if role_of(prompt) != 'method_logic':
                    return reply()
                return dict(status='error') if status == 'error' else reply(status=status)
            self.engine.infer.side_effect = respond
            out = self.review(backend_factory=self.factory)
            self.assertFalse(can_score_result(out))
            cov = out['coverage']
            self.assertFalse(cov['complete'])
            self.assertTrue(cov['teamUp']['degraded'])
            self.assertEqual(cov['teamUp']['failedRoles'], ['method_logic'])
            self.assertEqual(cov['resultCoverage']['modelStatus'], 'refusal' if status == 'refusal' else 'abstain')

    def test_cancel_settles_late_usage(self):
        barrier = threading.Barrier(3, timeout=5)
        def respond(prompt, schema):
            role = role_of(prompt)
            barrier.wait()
            if role == 'numeric_math':
                self.cancelled.set()
                raise blue.ReviewCancelled('stop', dict(input_tokens=5), role, [role])
            self.assertTrue(self.cancelled.wait(5))
            return dict(reply(), request_id=role, provider_model=role, usage=dict(inputTokens=1))
        self.engine.infer.side_effect = respond
        with self.assertRaises(blue.ReviewCancelled) as ctx:
            self.review(backend_factory=self.factory)
        self.assertEqual(ctx.exception.usage, {'inputTokens': 7})
        self.assertEqual(set(ctx.exception.models), set(team.ROLES))
        self.assertEqual(ctx.exception.request_id, 'visual_citation')

    @patch.dict(os.environ, {'HOSTED_AI_PROMPT_CHARS': '145000'})
    def test_failed_second_batch_retains_first_usage_and_other_roles(self):
        self.data = request(paper(filler='"quoted" claim. ', chars=360000), max_calls=12)
        def respond(prompt, schema):
            if role_of(prompt) == 'numeric_math' and 'text batch 2' in prompt:
                raise team.AdapterFailure('timeout')
            return dict(reply(), usage=dict(output_tokens=1))
        self.engine.infer.side_effect = respond
        result = self.review(backend_factory=self.factory)
        self.assertEqual(result['usage'], {'outputTokens': 9})
        self.assertEqual(result['coverage']['calls'], 10)
        self.assertFalse(can_score_result(result))
        self.assertNotIn('_text_batches', self.data)


class TeamService(BaseRuntimeTest):
    def test_total_failure_billing_is_persisted(self):
        service = self.service(None)
        service.backend_factory = Mock()
        def fail(prompt, schema):
            return dict(status='error', error_code='timeout', usage=dict(input_tokens=7), request_id=role_of(prompt))
        service.backend_factory.return_value.infer.side_effect = fail
        body = self.body(self.upload(service), role='blue', useEvidence=False, teamUp=True)
        job, _ = service.submit_job(body)
        done = wait_state(service, OWNER, job['id'])
        self.assertEqual(done['state'], 'failed')
        self.assertEqual(done['usage'], {'inputTokens': 21})
        self.assertEqual(done['providerRequestId'], 'visual_citation')
