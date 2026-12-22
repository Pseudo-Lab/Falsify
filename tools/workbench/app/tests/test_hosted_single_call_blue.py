"""Hosted BLUE reviews a paper that fits one prompt in a single full-context call."""
import hashlib
import sys
import threading
import unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'local'))

import blue_service as blue

TABLE = 'Table 1 reports accuracy 0.85 across 120 samples.'
DISCUSSION = 'Discussion: accuracy reached 0.91 across 120 samples.'
FILE_HASH = 'ab' * 32
STRUCTURED = {
    'text': 'Table 1: synthetic structured evidence',
    'coverage': {'paperId': 'paper-test-1', 'fileHash': FILE_HASH, 'omittedIds': [], 'truncated': False},
}


def paper(filler='body prose sentence. ', chars=150000, pages=4):
    """A paper of about `chars` characters with a table on the first page and a discussion on the last."""
    body = (filler * (chars // pages // len(filler) + 1))[:chars // pages - 60]
    texts = [(TABLE + ' ' if i == 0 else '') + f'Page {i + 1}. ' + body + (' ' + DISCUSSION if i == pages - 1 else '')
             for i in range(pages)]
    return [{'id': f'p{i + 1}-b1', 'label': f'page {i + 1}', 'text': text} for i, text in enumerate(texts)]


def source_hash(segments):
    return hashlib.sha256('\n\n'.join(s['text'] for s in segments).encode('utf-8')).hexdigest()


def request(segments, *, evidence=False, max_calls=8, shash=None):
    data = {
        'schema': blue.VERSION, 'consent': True, 'revision': 'r1', 'requestId': 'req1', 'segments': segments,
        'sourceHash': source_hash(segments) if shash is None else shash, 'maxCalls': max_calls,
        'harness': {'schema': 'falsify.harness.v1', 'id': 'hosted-anthropic', 'name': 'Hosted Anthropic',
                    'version': '1', 'role': 'blue', 'instructions': 'Review the supplied document.',
                    'maxCalls': max_calls, 'adapter': {'type': 'hosted', 'model': 'claude-sonnet-5-5',
                                                       'effort': 'high'}},
    }
    if evidence:
        data.update(fileHash=FILE_HASH, paperEvidence={'paperId': 'paper-test-1', 'fileHash': FILE_HASH},
                    paperEvidenceConsent=True)
    return data


def run(data, **kwargs):
    prompts = []

    class FakeHosted:
        def __init__(self, *args, **kw):
            pass

        def infer(self, prompt, schema):
            prompts.append(prompt)
            return {'status': 'ok', 'response': {'status': 'ok', 'findings': []}}

    with patch('paper_evidence_blue.context_for_review', return_value=STRUCTURED):
        required = blue.validate_request(data)[1]
        result = blue.run_review(data, lambda _: None, threading.Event(), hosted_factory=FakeHosted, **kwargs)
    return required, result, prompts


class HostedSingleCallBlueTests(unittest.TestCase):
    def assert_single_call(self, required, result, prompts):
        coverage = result['coverage']
        self.assertEqual(required, 1)
        self.assertEqual((coverage['calls'], coverage['chunks']), (1, 1))
        self.assertEqual(coverage['reread']['status'], 'not-needed')
        self.assertTrue(coverage['complete'])
        self.assertEqual(len(prompts), 1)
        self.assertIn(TABLE, prompts[0])
        self.assertIn(DISCUSSION, prompts[0])

    def test_paper_with_evidence_is_one_full_context_call(self):
        segments = paper()
        self.assertGreaterEqual(sum(len(s['text']) for s in segments), 149000)
        required, result, prompts = run(request(segments, evidence=True))
        self.assert_single_call(required, result, prompts)
        self.assertIn(STRUCTURED['text'], prompts[0])
        self.assertIn('paperEvidence', result['coverage'])

    def test_paper_without_evidence_is_one_full_context_call(self):
        self.assert_single_call(*run(request(paper())))

    def test_sensor_advisory_rides_in_the_single_call(self):
        required, result, prompts = run(request(paper(), evidence=True), sensor_advisory='SENSOR-SIGNAL p=0.004')
        self.assert_single_call(required, result, prompts)
        self.assertTrue(prompts[0].startswith('SENSOR-SIGNAL p=0.004\n'))

    def test_prompt_over_limit_falls_back_to_batches_and_chunks(self):
        segments = paper(filler='"quoted" claim. ', chars=360000)
        self.assertLessEqual(sum(len(s['text']) for s in segments), 360000)
        required, result, prompts = run(request(segments))
        self.assertEqual(required, 4)
        self.assertEqual(result['coverage']['batchStatuses'], ['ok'] * 4)
        self.assertTrue(result['coverage']['complete'])
        self.assertTrue(all(len(p) <= 400000 for p in prompts))
        with patch('paper_evidence_blue.context_for_review', return_value=STRUCTURED):
            chunks, required = blue.validate_request(request(segments, evidence=True))
        self.assertEqual((len(chunks), required), (4, 6))

    def test_invalid_source_is_rejected_before_any_model_call(self):
        nul = paper(chars=2000)
        nul[0]['text'] += '\0'
        for evidence in (False, True):
            for data in (request(paper(), evidence=evidence, shash='0' * 64),
                         request([], evidence=evidence, shash=source_hash([])),
                         request(nul, evidence=evidence)):
                with self.subTest(evidence=evidence, segments=len(data['segments'])):
                    prompts = []
                    with self.assertRaises(ValueError):
                        prompts = run(data)[2]
                    self.assertEqual(prompts, [])


if __name__ == '__main__':
    unittest.main()
