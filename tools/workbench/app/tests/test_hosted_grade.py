"""Offline tests for POST /internal/v1/grade (answer-key grading of BLUE findings)."""

import hashlib
import http.client
import io
import itertools
import random
import subprocess
import uuid
from unittest.mock import patch
import json
import sys
import tempfile
import threading
import time
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
LOCAL = ROOT / 'app' / 'local'
if str(LOCAL) not in sys.path:
    sys.path.insert(0, str(LOCAL))

from hosted_runtime import RuntimeConfig, RuntimeService, ServiceError, create_server
from hosted_runtime import backfill_grade
from hosted_runtime.grade_service import (GRADE_MODEL, RULES, can_score_result, compute_run_metrics,
                                           grade_findings, project_hosted_findings)

TOKEN = 'test-service-token-0123456789'
KEY = {
    'defects': [
        {'defectId': 'D1', 'page': 2, 'before': 'n = 40', 'after': 'n = 400',
         'hitCriteria': '표본 수 불일치를 지적', 'partialCriteria': '표 2만 지적', 'secret': 'x'},
        {'id': 'D2', 'page': 5, 'locationLabel': '표 3', 'quote': 'p < 0.05', 'hitCriteria': '',
         'partialCriteria': '', 'detectionCue': '본문과 표의 p값 비교', 'rationale': 'p값 모순',
         'internalNote': 'x'},
    ],
    'excludedOriginalIssues': [{'id': 'X1', 'page': 7, 'quote': 'teh', 'detail': '원문 오타',
                                'owner': 'x'}],
}
FINDINGS = [
    {'id': 'F1', 'page': 2, 'quote': 'n = 400', 'rationale': '표본 수가 다름', 'extra': 'x'},
    {'id': 'F2', 'page': 2, 'verdictLabel': '확인필요', 'rationale': '표본 수 확인 필요'},
    {'id': 'F3', 'page': 7, 'quote': 'teh', 'rationale': '오타'},
]


def item(defect_id, verdict='missed', matched=(), reason='사유'):
    return {'defectId': defect_id, 'verdict': verdict, 'matchedFindingIds': list(matched),
            'reason': reason}


class FakeBackend:
    def __init__(self, response=None, **result):
        self.result = {'status': 'ok', 'response': response, **result}
        self.calls = []

    def infer(self, prompt, schema):
        self.calls.append((prompt, schema))
        return self.result


def claims_key(rows):
    """Answer key and judge items from (defect id, group or None, verdict, finding ids) rows."""
    defects = [dict(defectId=d_id, findingType='수치' if index % 2 else '인용', **(dict(sharedRootGroup=group) if group else {}))
               for index, (d_id, group, _, _) in enumerate(rows)]
    return dict(defects=defects), dict(items=[item(d_id, verdict, ids) for d_id, _, verdict, ids in rows], excludedMatches=[])


def best_score(rows):
    """Brute force: the best weighted score when every finding goes to one group."""
    links = {}
    for d_id, group, _, ids in rows:
        for f_id in ids:
            links.setdefault(f_id, set()).add(group or d_id)
    owners = (dict(zip(links, choice)) for choice in itertools.product(*links.values()))
    return max(sum((1 if verdict == 'detected' else 0.5) for d_id, group, verdict, ids in rows
                   if any(owner[f_id] == (group or d_id) for f_id in ids)) for owner in owners)


# 13 contested findings between two groups: assigning them one by one reaches weight 27, the optimum is 28.
CONTESTED_13 = [
    ('D1', 'G', 'detected', ['F8']), ('D2', 'H', 'detected', ['F4', 'F10', 'F11']),
    ('D3', 'G', 'detected', ['F5', 'F9', 'F10']), ('D4', 'H', 'detected', ['F13']), ('D5', 'G', 'detected', ['F1']),
    ('D6', 'H', 'detected', ['F3', 'F5']), ('D7', 'G', 'detected', ['F4', 'F6', 'F12', 'F13']),
    ('D8', 'H', 'detected', ['F6', 'F12']), ('D9', 'G', 'detected', ['F2']), ('D11', 'G', 'detected', ['F10']),
    ('D12', 'H', 'detected', ['F8', 'F9']), ('D13', 'G', 'detected', ['F7', 'F11']),
    ('D14', 'H', 'detected', ['F1', 'F4', 'F7']), ('D15', 'G', 'partial', ['F3', 'F12']),
    ('D16', 'H', 'partial', ['F2', 'F11', 'F13'])]


class GradeTests(unittest.TestCase):
    def grade(self, backend, key=KEY, findings=FINDINGS):
        return grade_findings(key, findings, backend_factory=lambda: backend)

    def test_grades_sorts_and_filters_hallucinated_ids(self):
        backend = FakeBackend({
            'items': [item('D2'), item('D1', 'detected', ['F1', 'F2', 'F1', 'F9'])],
            'excludedMatches': [
                {'findingId': 'F3', 'issueId': 'X1', 'reason': '원문 오타와 일치'},
                {'findingId': 'F1', 'issueId': 'X1', 'reason': '이미 결함에 매칭'},
                {'findingId': 'F9', 'issueId': 'X1', 'reason': '없는 지적'},
                {'findingId': 'F3', 'issueId': 'X9', 'reason': '없는 이슈'}]})
        self.assertEqual(self.grade(backend), {
            'model': GRADE_MODEL,
            'items': [item('D1', 'detected', ['F1', 'F2']), item('D2')],
            'excludedMatches': [{'findingId': 'F3', 'issueId': 'X1', 'reason': '원문 오타와 일치'}]})
        prompt, schema = backend.calls[0]
        self.assertEqual(schema['properties']['items']['items']['properties']['defectId']['enum'],
                         ['D1', 'D2'])
        self.assertEqual(schema['required'], ['items', 'excludedMatches'])
        self.assertFalse(schema['additionalProperties'])

    def test_prompt_selects_fields_and_handles_empty_criteria(self):
        backend = FakeBackend({'items': [item('D1'), item('D2')], 'excludedMatches': []})
        self.grade(backend)
        prompt = backend.calls[0][0]
        self.assertIn('비어 있으면 before/after/quote, detectionCue, rationale', prompt)
        data = json.loads(prompt[prompt.index('{'):])
        self.assertEqual(prompt[prompt.index('{'):], json.dumps(data, ensure_ascii=False, separators=(',', ':')))
        self.assertEqual(data['defects'][1], {
            'defectId': 'D2', 'page': 5, 'locationLabel': '표 3', 'quote': 'p < 0.05',
            'detectionCue': '본문과 표의 p값 비교', 'rationale': 'p값 모순'})
        self.assertEqual(set(data['defects'][0]),
                         {'defectId', 'page', 'before', 'after', 'hitCriteria', 'partialCriteria'})
        self.assertEqual(data['excludedOriginalIssues'],
                         [{'id': 'X1', 'page': 7, 'quote': 'teh', 'detail': '원문 오타'}])
        self.assertEqual(data['findings'][0],
                         {'id': 'F1', 'page': 2, 'quote': 'n = 400', 'rationale': '표본 수가 다름'})

    def test_missing_or_duplicate_defect_is_unavailable(self):
        for items in ([item('D1')], [item('D1'), item('D1')]):
            with self.assertRaises(ServiceError) as caught:
                self.grade(FakeBackend({'items': items, 'excludedMatches': []}))
            self.assertEqual((caught.exception.code, caught.exception.status),
                             ('ai_unavailable', 503))

    def test_duplicate_defect_ids_are_an_invalid_request(self):
        with self.assertRaises(ServiceError) as caught:
            self.grade(FakeBackend(), dict(defects=[dict(defectId='D1'), dict(id='D1')]), [])
        self.assertEqual((caught.exception.code, caught.exception.status), ('invalid_request', 400))

    def test_prompt_hides_trailing_legacy_verifier_tags_only(self):
        tagged = '[CODE_VERIFIED: x] 표본 수가 다름'
        findings = [dict(FINDINGS[0], rationale=tagged + ' [CODE_CONSISTENT: 1=1]\n[CODE_VERIFIED: 2 != 3] '), FINDINGS[1]]
        backend = FakeBackend({'items': [item('D1'), item('D2')], 'excludedMatches': []})
        self.grade(backend, findings=findings)
        prompt = backend.calls[0][0]
        self.assertEqual([f['rationale'] for f in json.loads(prompt[prompt.index('{'):])['findings']],
                         [tagged, FINDINGS[1]['rationale']])
        self.assertTrue(findings[0]['rationale'].endswith('[CODE_VERIFIED: 2 != 3] '))

    def test_one_finding_is_credited_to_one_defect_or_one_shared_group(self):
        shotgun = {'items': [item('D1', 'detected', ['F1']), item('D2', 'detected', ['F1'])], 'excludedMatches': []}
        self.assertEqual(self.grade(FakeBackend(shotgun))['items'],
                         [item('D1', 'detected', ['F1']), item('D2')])
        grouped = dict(KEY, defects=[dict(d, sharedRootGroup='G') for d in KEY['defects']])
        self.assertEqual(self.grade(FakeBackend(shotgun), grouped)['items'], shotgun['items'])

    def test_no_findings_skips_backend(self):
        backend = FakeBackend()
        result = self.grade(backend, findings=[])
        self.assertEqual(backend.calls, [])
        self.assertEqual(result, {'model': GRADE_MODEL, 'excludedMatches': [], 'items': [
            item('D1', reason='BLUE 지적이 없습니다.'), item('D2', reason='BLUE 지적이 없습니다.')]})

    def test_clean_control_skips_backend_only_for_explicit_empty_keys(self):
        key = dict(KEY, defects=[], cleanControl=True)
        for findings in [[], FINDINGS]:
            self.assertEqual(grade_findings(key, findings, backend_factory=self.fail),
                             dict(model=GRADE_MODEL, items=[], excludedMatches=[], cleanControl=True))
        with self.assertRaises(ServiceError) as caught:
            self.grade(FakeBackend(), dict(key, cleanControl=1))
        self.assertEqual((caught.exception.code, caught.exception.status), ('invalid_request', 400))
        self.assertEqual(len(self.grade(FakeBackend(), dict(KEY, cleanControl=True), [])['items']), 2)

    def test_seed_permutation_only_changes_prompt_order(self):
        backend = FakeBackend(dict(items=[item('D1'), item('D2')], excludedMatches=[]))
        original = json.dumps(FINDINGS)
        for seed, expected in [('abc', ['F2', 'F1', 'F3']), ('test', ['F3', 'F2', 'F1']), ('abc', ['F2', 'F1', 'F3'])]:
            grade_findings(KEY, FINDINGS, seed=seed, backend_factory=lambda: backend)
            prompt = backend.calls[-1][0]
            self.assertEqual([f['id'] for f in json.loads(prompt[prompt.index('{'):])['findings']], expected)
            self.assertEqual(json.dumps(FINDINGS), original)

    def test_backend_errors_map_to_429_and_503(self):
        for code, expected in (('rate_limited', ('rate_limited', 429)),
                               ('timeout', ('ai_unavailable', 503)),
                               ('provider_error', ('ai_unavailable', 503)),
                               ('config_error', ('ai_unavailable', 503))):
            status = 'timeout' if code == 'timeout' else 'error'
            with self.assertRaises(ServiceError) as caught:
                self.grade(FakeBackend(status=status, error_code=code))
            self.assertEqual((caught.exception.code, caught.exception.status), expected)
            self.assertTrue(caught.exception.retryable)

    def test_non_retryable_backend_errors(self):
        for code, public, status in (
            ('subscription_login_required', 'auth_required', 503),
            ('chatgpt_login_required', 'auth_required', 503),
            ('auth_required', 'auth_required', 503),
            ('permission_denied', 'permission_denied', 503),
            ('prompt_limit', 'payload_too_large', 413),
            ('schema_limit', 'invalid_request', 400),
            ('invalid_request', 'invalid_request', 400),
        ):
            with self.subTest(code=code):
                with self.assertRaises(ServiceError) as caught:
                    self.grade(FakeBackend(status='error', error_code=code))
                self.assertEqual((caught.exception.code, caught.exception.status), (public, status))
                self.assertIs(caught.exception.retryable, False)

    def test_invalid_input(self):
        for key, findings in ((None, []), ({'defects': []}, []), ({'defects': [{'id': ''}]}, []),
                              (KEY, None), (KEY, ['F1'])):
            with self.assertRaises(ServiceError) as caught:
                grade_findings(key, findings, backend_factory=FakeBackend)
            self.assertEqual((caught.exception.code, caught.exception.status),
                             ('invalid_request', 400))


class MetricParityTests(unittest.TestCase):
    def compare_js(self, raw, key, grading):
        script = """
        const blue = require('./app/dist/w8-blue.js'), doe = require('./app/dist/w8-doe-core.js');
        const [raw,key,grading] = JSON.parse(require('fs').readFileSync(0,'utf8'));
        const projected = blue.projectGradeFindings(raw.map((r,i)=>blue.normalizeHostedFinding(r,i,[])));
        const {byDefect,U_count,...metrics} = doe.computeRunMetrics(projected,key,grading);
        const byType = {};
        for (const kind of new Set(byDefect.map(d => d.findingType).filter(Boolean))) {
          const rows = byDefect.filter(d => d.findingType === kind), count = v => rows.filter(d => d.verdict === v).length;
          byType[kind] = {n:rows.length,detected:count('detected'),partial:count('partial'),
            weightedScore:rows.reduce((sum,d) => sum+d.score,0)};
        }
        console.log(JSON.stringify([projected,{...metrics,unmatched:U_count,byType}]));
        """
        out = subprocess.check_output(['node', '-e', script], cwd=ROOT, input=json.dumps([raw, key, grading]).encode())
        js_findings, js_metrics = json.loads(out)
        findings = project_hosted_findings(raw)
        self.assertEqual([{k: v for k, v in f.items() if k != 'page'} for f in findings], js_findings)
        metrics = compute_run_metrics(findings, key, grading)
        self.assertEqual(metrics, js_metrics)
        return metrics

    def compare_rows(self, rows):
        key, grading = claims_key(rows)
        ids = dict.fromkeys(f_id for row in rows for f_id in row[3])
        return self.compare_js([dict(id=f_id) for f_id in ids], key, grading)

    def test_group_assignment_is_globally_optimal(self):
        cases = {
            'thirteen contested findings': (CONTESTED_13, 14, 13),
            'group split': ([('D1', 'G', 'detected', ['F1']), ('D2', 'G', 'detected', ['F2']),
                             ('D3', 'H', 'partial', ['F2'])], 2, 2),
            'shotgun': ([(d, None, 'detected', ['F1']) for d in ('D1', 'D2', 'D3')], 1, 1),
            'duplicates of one defect': ([('D1', None, 'detected', ['F1', 'F2'])], 1, 2),
            'equal findings serve several groups': (
                [(d, g, 'detected', ['F1', 'F2']) for d, g in (('D1', 'G'), ('D2', 'G'), ('D3', 'H'), ('D4', 'I'))], 3, 2),
            'augmenting path': ([('D1', None, 'detected', ['F1', 'F2']), ('D2', None, 'detected', ['F1'])], 2, 2),
            'heavier verdict first': ([('D1', None, 'partial', ['F1']), ('D2', None, 'detected', ['F1'])], 1, 1),
        }
        for name, (rows, score, matched) in cases.items():
            with self.subTest(name):
                metrics = self.compare_rows(rows)
                self.assertEqual((metrics['weightedScore'], metrics['matchedCount']), (score, matched))
                self.assertEqual(best_score(rows), score)
                self.assertFalse(metrics['contradiction'])
        self.assertLessEqual(self.compare_rows(cases['shotgun'][0])['strictRecall'], 1 / 3)

    def test_random_assignments_match_brute_force_and_js(self):
        rng, cases = random.Random(30), []
        for _ in range(300):
            ids = [f'F{n}' for n in range(rng.randint(1, 6))]
            cases.append([(f'D{n}', rng.choice([None, 'G', 'H']), rng.choice(['detected', 'partial']),
                           rng.sample(ids, rng.randint(1, len(ids)))) for n in range(rng.randint(1, 7))])
        script = """
        const doe = require('./app/dist/w8-doe-core.js');
        console.log(JSON.stringify(JSON.parse(require('fs').readFileSync(0,'utf8')).map(([findings,key,grading]) => {
          const m = doe.computeRunMetrics(findings,key,grading);
          return [m.weightedScore, m.detected, m.matchedCount, m.contradiction];
        })));
        """
        inputs = [([dict(id=f'F{n}') for n in range(6)], *claims_key(rows)) for rows in cases]
        js = json.loads(subprocess.check_output(['node', '-e', script], cwd=ROOT, input=json.dumps(inputs).encode()))
        for rows, args, expected in zip(cases, inputs, js):
            m = compute_run_metrics(*args)
            self.assertEqual([m['weightedScore'], m['detected'], m['matchedCount'], m['contradiction']], expected, rows)
            self.assertEqual(m['weightedScore'], best_score(rows), rows)

    def test_ghost_match_stays_a_contradiction_after_formatting(self):
        response = dict(items=[item('D1', 'detected', ['ghost']), item('D2', 'partial', ['F1'])], excludedMatches=[])
        grading = grade_findings(KEY, FINDINGS, backend_factory=lambda: FakeBackend(response))
        self.assertEqual(grading['items'], [dict(item('D1'), invalidMatch=True), item('D2', 'partial', ['F1'])])
        for judged in (grading, response):
            metrics = self.compare_js(FINDINGS, KEY, judged)
            self.assertEqual((metrics['contradiction'], metrics['detected'], metrics['partial'], metrics['effectivePrecision']),
                             (True, 0, 1, None))
        lost = dict(items=[item('D1', 'detected', ['F1']), item('D2', 'partial', ['F1'])],
                    excludedMatches=[dict(findingId='F1', issueId='X1', reason='')])
        grading = grade_findings(KEY, FINDINGS, backend_factory=lambda: FakeBackend(lost))
        self.assertEqual(grading['items'][1], item('D2'))
        for judged in (grading, lost):
            metrics = self.compare_js(FINDINGS, KEY, judged)
            self.assertEqual((metrics['contradiction'], metrics['matchedCount'], metrics['excludedCount'], metrics['unmatched']),
                             (False, 1, 0, 2))

    def test_doe_unique_matches_exclusions_contradiction_and_incomplete(self):
        key = {'defects': [
            dict(defectId='D1', findingType='수치', difficulty='easy', externalLookupRequired=False),
            dict(defectId='D2', findingType='수치', difficulty='hard', externalLookupRequired=True),
            dict(id='D3', findingType='인용'), dict(defectId='D4', findingType='인용')]}
        raw = [dict(id=f) for f in ['F1', 'F1', 'F2', 'F3', 'F4', 'F5']]
        items = [dict(defectId='D1', verdict='detected', matchedFindingIds=['F1', 'GHOST']),
                 dict(defectId='D2', verdict='partial', matchedFindingIds=['F2']),
                 dict(defectId='D3', verdict='missed', matchedFindingIds=[]), dict(defectId='D4', verdict='missed')]
        grading = dict(items=items, excludedMatches=[dict(findingId=f) for f in ['F2', 'F3', 'NOT_GRADED']])
        self.compare_js(raw, key, grading)
        self.compare_js(raw, key, dict(grading, items=items[:3] + [dict(items[3], matchedFindingIds=['F4'])]))
        self.compare_js([], key, dict(items=items[:2]))
        self.compare_js([], key, grading)

    def test_synthetic_collisions_and_clean_controls(self):
        key = dict(defects=[], cleanControl=True)
        grading = dict(items=[], excludedMatches=[dict(findingId='F-1')])
        for ids, expected in [([], []), (['p1', 'F-1'], ['F-2', 'F-1']), (['F-1', 'F-1'], ['F-1', 'F-1']),
                              (['p1', 'p2', 'F-1'], ['F-2', 'F-3', 'F-1'])]:
            raw = [dict(id=i) for i in ids]
            findings = project_hosted_findings(raw)
            self.assertEqual([f['id'] for f in findings], expected)
            self.compare_js(raw, key, grading)
            metrics = compute_run_metrics(findings, key, grading)
            self.assertEqual(metrics['cleanFlagCount'], len(set(expected)))
            self.assertEqual(metrics['unmatched'], len(set(expected)))
            self.assertEqual(metrics['excludedCount'], 0)
            self.assertFalse(metrics['incomplete'])
            for field in ['strictRecall', 'weightedRecall', 'effectivePrecision']:
                self.assertIsNone(metrics[field])
        self.compare_js([dict(id='p1'), dict(id='p2', reportNumber='F-1')], KEY,
                        dict(items=[item('D1', 'detected', ['F-2']), item('D2')]))

    def test_raw_ids_and_scoreability(self):
        raw = [dict(id='p1', segmentId='p3-a', evidence=[dict(text=' q ', page=5, reason=' ok ')]),
               dict(id=str(uuid.uuid4()), summary='  trimmed  '), dict(id='external-1', status='unresolved'),
               dict(id='p4', reportNumber=' R4 '), dict(verdictLabel='맞음'), dict(status='REJECTED'), {}]
        self.assertEqual([f['id'] for f in project_hosted_findings(raw)], ['F-1', 'F-2', 'F-3', 'R4', 'F-7'])
        self.compare_js(raw, KEY, dict(items=[item('D1', 'partial', ['F-1']), item('D2', 'detected', ['R4'])]))
        self.assertTrue(can_score_result(dict(findings=raw, status='ok')))
        self.assertFalse(can_score_result(dict(findings=raw, status='abstain', coverage=dict(complete=True))))
        for cov in [dict(complete=False), dict(batchStatuses=['ok', 'abstain']),
                    dict(resultCoverage=dict(rejectedItems=[dict(code='model_refusal')]))]:
            self.assertFalse(can_score_result(dict(findings=raw, coverage=cov)))

    def test_key_kind_js_parity(self):
        grading = dict(items=[item('D1', 'detected', ['F1']), item('D2')], excludedMatches=[])
        for kind in ('natural-partial', 'synthetic-complete'):
            self.compare_js(FINDINGS, dict(KEY, keyKind=kind), grading)
        natural = compute_run_metrics(project_hosted_findings(FINDINGS), dict(KEY, keyKind='natural-partial'), grading)
        self.assertEqual((natural['keyKind'], natural['effectivePrecision'], natural['unmatched']),
                         ('natural-partial', None, None))


class KeyKindTests(unittest.TestCase):
    grading = dict(items=[item('D1', 'detected', ['F1']), item('D2')], excludedMatches=[])

    def test_key_kind_controls_precision_and_unmatched(self):
        base = compute_run_metrics(FINDINGS, KEY, self.grading)
        self.assertEqual((base['effectivePrecision'], base['unmatched']), (1 / 3, 2))
        self.assertNotIn('keyKind', base)
        self.assertEqual(compute_run_metrics(FINDINGS, dict(KEY, keyKind=None), self.grading), base)
        self.assertEqual(compute_run_metrics(FINDINGS, dict(KEY, keyKind='synthetic-complete'), self.grading),
                         dict(base, keyKind='synthetic-complete'))
        self.assertEqual(compute_run_metrics(FINDINGS, dict(KEY, keyKind='natural-partial'), self.grading),
                         dict(base, keyKind='natural-partial', effectivePrecision=None, unmatched=None))
        clean = dict(defects=[], cleanControl=True)
        self.assertEqual(compute_run_metrics(FINDINGS, dict(clean, keyKind='natural-partial'), {}),
                         compute_run_metrics(FINDINGS, clean, {}))

    def test_unknown_key_kind_is_an_invalid_request(self):
        for kind in ('natural', '', 1, ['natural-partial']):
            with self.subTest(kind=kind), self.assertRaises(ServiceError) as caught:
                grade_findings(dict(KEY, keyKind=kind), [], backend_factory=self.fail)
            self.assertEqual((caught.exception.code, caught.exception.status), ('invalid_request', 400))
        for kind in (None, 'synthetic-complete', 'natural-partial'):
            self.assertEqual(len(grade_findings(dict(KEY, keyKind=kind), [])['items']), 2)

    def test_verification_fields_are_opt_in(self):
        raw = [dict(FINDINGS[0], quoteStatus=' ' + 's' * 40, codeVerification=dict(status='error', reason='r', note='', x=1)),
               dict(FINDINGS[1], quoteStatus=' ', codeVerification='bad')]
        plain = project_hosted_findings(raw)
        self.assertFalse({'quoteStatus', 'codeVerification'} & set().union(*plain))
        self.assertEqual(project_hosted_findings(raw, include_verify=True), [
            dict(plain[0], quoteStatus='s' * 40, codeVerification=dict(status='error', reason='r')), plain[1]])


class GradeHttpTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        service = RuntimeService(RuntimeConfig(state_dir=Path(tmp.name), service_token=TOKEN))
        self.addCleanup(service.close)
        self.server = create_server(service, '127.0.0.1', 0)
        self.server.grade_backend_factory = lambda: FakeBackend(
            {'items': [item('D1', 'detected', ['F1']), item('D2')], 'excludedMatches': []})
        thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        thread.start()
        self.addCleanup(thread.join, 5)
        self.addCleanup(self.server.server_close)
        self.addCleanup(self.server.shutdown)

    def post(self, body, token=TOKEN):
        connection = http.client.HTTPConnection('127.0.0.1', self.server.server_address[1],
                                                timeout=8)
        try:
            connection.request('POST', '/internal/v1/grade', body=body, headers={
                'X-Falsify-Service-Token': token, 'X-Falsify-Owner-Id': 'w8:grade',
                'Content-Type': 'application/json'})
            response = connection.getresponse()
            return response.status, json.loads(response.read())
        finally:
            connection.close()

    def completed(self, owner='atl:owner', status='ok', paper=b'paper', findings=FINDINGS):
        store = self.server.service.store
        upload, _ = store.put_upload(owner, 'private.pdf', 'application/pdf', paper)
        job = str(uuid.uuid4())
        store.create_job(owner_id=owner, job_id=job, idempotency_key=job, request_hash=job,
                         role='blue', model='m', effort='high', provider='cli', progress={}, upload_id=upload['id'])
        store.transition(owner, job, ['queued'], 'running')
        result = dict(findings=findings, status=status, coverage=dict(complete=True))
        store.complete_job(owner, job, result=result, result_bytes=json.dumps(result).encode(), usage=None,
                           archive_meta=dict(prompt='private'))
        return dict(answerKey=KEY, jobId=job, fileHash=upload['sha256'], callerOwnerId='atl:owner')

    def test_archived_control_skips_backend_and_records_all_flags(self):
        self.server.grade_backend_factory = self.fail
        payload = dict(self.completed(), answerKey=dict(KEY, defects=[], cleanControl=True))
        status, body = self.post(json.dumps(payload))
        self.assertEqual(status, 200)
        self.assertTrue(body['cleanControl'])
        grade = self.server.service.store.list_archive_runs()['items'][0]['grade']
        self.assertEqual((grade['cleanFlagCount'], grade['unmatched'], grade['excludedCount']), (3, 3, 0))

    def test_verified_grade_ownership_and_first_grade_wins(self):
        payload = self.completed()
        store = self.server.service.store
        for bad in [dict(payload, findings=[]), dict(answerKey=KEY), dict(payload, jobId='invalid'),
                    dict(payload, fileHash='A' * 64), dict(payload, callerOwnerId='atl:'),
                    dict(payload, callerOwnerId='atl:a b'), dict(payload, callerOwnerId='pub:open')]:
            self.assertEqual(self.post(json.dumps(bad))[0], 400)
        for bad in [dict(payload, callerOwnerId='atl:other'), dict(payload, fileHash='0' * 64)]:
            status, body = self.post(json.dumps(bad))
            self.assertEqual((status, body['error']['code']), (404, 'job_not_found'))
        self.assertEqual(self.post(json.dumps(dict(answerKey=KEY, findings=FINDINGS)))[0], 200)
        self.assertIsNone(store.list_archive_runs()['items'][0]['grade'])
        self.assertEqual(self.post(json.dumps(payload))[0], 200)
        first = store.list_archive_runs()
        self.assertEqual(first['items'][0]['grade']['detected'], 1)
        self.assertEqual(first['items'][0]['grade']['judgeModel'], GRADE_MODEL)
        self.assertEqual(first['items'][0]['grade']['rubricHash'], hashlib.sha256(RULES.encode()).hexdigest()[:12])
        for field in ('byDefect', 'defectId', 'week', 'private', 'ownerId', 'jobId', payload['fileHash']):
            self.assertNotIn(field, json.dumps(first))
        self.server.grade_backend_factory = lambda: FakeBackend(
            dict(items=[item('D1'), item('D2')], excludedMatches=[]))
        status, body = self.post(json.dumps(payload))
        self.assertEqual((status, body['items'][0]['verdict']), (200, 'missed'))
        self.assertEqual(store.list_archive_runs(), first)
        self.assertEqual(self.post(json.dumps(self.completed('pub:open')))[0], 200)
        status, body = self.post(json.dumps(self.completed(status='abstain')))
        self.assertEqual((status, body['error']['code']), (422, 'not_scoreable'))

    def test_backfill_cli_map_directory_and_dry_run(self):
        payload = self.completed()
        self.completed(status='abstain')
        self.completed(paper=b'unmatched')
        store = self.server.service.store
        keys = store.state_dir / 'keys'
        keys.mkdir()
        (keys / 'paper.json').write_text(json.dumps(dict(KEY, paper=dict(fileHash=payload['fileHash']))))
        mapping = store.state_dir / 'map.json'
        mapping.write_text(json.dumps({payload['fileHash']: KEY}))
        backend = self.server.grade_backend_factory()
        counts = dict(total_ungraded=3, matched=2, graded=0, skipped_not_scoreable=0, errors=0)
        with patch('hosted_runtime.grade_service._default_backend', return_value=backend) as factory:
            for path, flags, expected in [(mapping, ['--dry-run'], counts),
                                          (keys, [], dict(counts, graded=1, skipped_not_scoreable=1))]:
                with patch('sys.stdout', new_callable=io.StringIO) as output:
                    backfill_grade.main(['--state-dir', str(store.state_dir), '--answer-keys', str(path),
                                         '--cli-socket', 'stub', *flags])
                    self.assertEqual(json.loads(output.getvalue()), expected)
        factory.assert_called_once_with('stub')
        self.assertEqual(len(store.list_ungraded_live_blue_jobs()), 2)

    def backfill(self, *flags, key=KEY, items=None):
        store = self.server.service.store
        digest = hashlib.sha256(b'paper').hexdigest()
        path = store.state_dir / 'map.json'
        path.write_text(json.dumps({digest: key}))
        backend = FakeBackend(dict(items=items or [item('D1', 'detected', ['F1']), item('D2')], excludedMatches=[]))
        with patch('hosted_runtime.grade_service._default_backend', return_value=backend), \
                patch('sys.stdout', new_callable=io.StringIO) as output:
            backfill_grade.main(['--state-dir', str(store.state_dir), '--answer-keys', str(path), *flags])
        return json.loads(output.getvalue())

    def private_row(self, job):
        with self.server.service.store._read() as conn:
            return dict(conn.execute('SELECT * FROM archive_runs WHERE job_id=?', (job,)).fetchone())

    def test_pruned_runs_stay_gradeable_for_owner_and_operator_only(self):
        store = self.server.service.store
        owned, public, operator = self.completed(), self.completed('pub:open'), self.completed('atl:third')
        unscoreable = self.completed(status='abstain')
        self.assertEqual(store.prune_jobs(retention_seconds=1, now=time.time() + 60), 4)
        self.assertEqual(store.list_ungraded_live_blue_jobs(), [])
        for payload, expected in [(dict(owned, callerOwnerId='atl:other'), (404, 'job_not_found')),
                                  (operator, (404, 'job_not_found')), (unscoreable, (422, 'not_scoreable'))]:
            status, body = self.post(json.dumps(payload))
            self.assertEqual((status, body['error']['code']), expected)
        for payload in (owned, public):
            status, body = self.post(json.dumps(payload))
            self.assertEqual((status, body['archiveRun']['grade']['detected']), (200, 1))
        self.assertEqual(self.backfill(), dict(total_ungraded=2, matched=2, graded=1, skipped_not_scoreable=1, errors=0))
        self.assertEqual(json.loads(self.private_row(operator['jobId'])['grade_json'])['detected'], 1)

    def test_archive_responses_never_include_private_grading_data(self):
        store = self.server.service.store
        payload = self.completed('atl:secret-owner', findings=[
            dict(FINDINGS[0], quote='SECRET QUOTE', rationale='SECRET WHY', quoteStatus='SECRET STATUS',
                 codeVerification=dict(status='confirmed', note='SECRET NOTE'))])
        self.backfill()
        self.backfill('--regrade', items=[item('D1'), item('D2')])
        row = self.private_row(payload['jobId'])
        self.assertEqual(row['owner_id'], 'atl:secret-owner')
        for secret in ('SECRET QUOTE', 'SECRET WHY', 'SECRET STATUS', 'SECRET NOTE'):
            self.assertIn(secret, row['findings_json'])
        self.assertIsNotNone(row['grade_history_json'])
        for public in (store.list_archive_runs(), store.get_public_archive_run(payload['jobId'], payload['fileHash'])):
            text = json.dumps(public).lower()
            for private in ('secret', 'owner', 'scoreable', 'findings_json', 'codeverification', 'quotestatus', 'history'):
                self.assertNotIn(private, text)

    def test_regrade_keeps_history_and_http_keeps_first_grade(self):
        payload = self.completed()
        job = payload['jobId']
        self.assertEqual(self.post(json.dumps(payload))[0], 200)
        first = self.private_row(job)
        self.server.service.store.prune_jobs(retention_seconds=1, now=time.time() + 60)
        self.assertEqual(self.backfill()['total_ungraded'], 0)
        key = dict(KEY, keyKind='natural-partial', keyVersion='v2.1')
        self.assertEqual(self.backfill('--regrade', key=key, items=[item('D1'), item('D2')]),
                         dict(total_ungraded=1, matched=1, graded=1, skipped_not_scoreable=0, errors=0))
        second = self.private_row(job)
        grade = json.loads(second['grade_json'])
        self.assertEqual((grade['detected'], grade['keyKind'], grade['keyVersion'], grade['unmatched']),
                         (0, 'natural-partial', 'v2.1', None))
        previous = [dict(grade=json.loads(first['grade_json']), gradedAt=first['graded_at'])]
        self.assertEqual(json.loads(second['grade_history_json']), previous)
        self.assertEqual(self.post(json.dumps(payload))[0], 200)
        self.assertEqual(self.private_row(job), second)
        self.backfill('--regrade', key=dict(KEY, keyVersion='bad version'))
        third = self.private_row(job)
        self.assertNotIn('keyVersion', json.loads(third['grade_json']))
        self.assertEqual(json.loads(third['grade_history_json']),
                         previous + [dict(grade=grade, gradedAt=second['graded_at'])])

    def test_grade_route(self):
        status, body = self.post(json.dumps({'answerKey': KEY, 'findings': FINDINGS}))
        self.assertEqual(status, 200)
        self.assertEqual(body, {'model': GRADE_MODEL, 'excludedMatches': [],
                                'items': [item('D1', 'detected', ['F1']), item('D2')]})
        status, body = self.post(json.dumps({'answerKey': KEY, 'findings': FINDINGS}), 'wrong')
        self.assertEqual((status, body['error']['code']), (401, 'unauthorized'))
        for bad in ('not json', json.dumps({'answerKey': {}, 'findings': []})):
            status, body = self.post(bad)
            self.assertEqual((status, body['error']['code']), (400, 'invalid_request'))


if __name__ == '__main__':
    unittest.main()
