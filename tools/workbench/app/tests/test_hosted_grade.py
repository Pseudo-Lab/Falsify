"""Offline tests for POST /internal/v1/grade (answer-key grading of BLUE findings)."""

import hashlib
import http.client
import io
import subprocess
import uuid
from unittest.mock import patch
import json
import sys
import tempfile
import threading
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
          const defects = key.defects.filter(d=>d.findingType===kind);
          const {T,detected,partial,weightedScore} =
            doe.computeRunMetrics(projected,{defects},grading);
          byType[kind] = {n:T,detected,partial,weightedScore};
        }
        console.log(JSON.stringify([projected,{...metrics,unmatched:U_count,byType}]));
        """
        out = subprocess.check_output(['node', '-e', script], cwd=ROOT, input=json.dumps([raw, key, grading]).encode())
        js_findings, js_metrics = json.loads(out)
        findings = project_hosted_findings(raw)
        self.assertEqual([{k: v for k, v in f.items() if k != 'page'} for f in findings], js_findings)
        self.assertEqual(compute_run_metrics(findings, key, grading), js_metrics)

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

    def completed(self, owner='atl:owner', status='ok', paper=b'paper'):
        store = self.server.service.store
        upload, _ = store.put_upload(owner, 'private.pdf', 'application/pdf', paper)
        job = str(uuid.uuid4())
        store.create_job(owner_id=owner, job_id=job, idempotency_key=job, request_hash=job,
                         role='blue', model='m', effort='high', provider='cli', progress={}, upload_id=upload['id'])
        store.transition(owner, job, ['queued'], 'running')
        result = dict(findings=FINDINGS, status=status, coverage=dict(complete=True))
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
