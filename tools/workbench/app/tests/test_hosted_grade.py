"""Offline tests for POST /internal/v1/grade (answer-key grading of BLUE findings)."""

import http.client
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
from hosted_runtime.grade_service import GRADE_MODEL, grade_findings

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
