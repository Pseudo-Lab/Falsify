"""Hosted coverage batching: more than 60 items, more than 20 images, and explicit partial coverage."""
import hashlib
import re
import sys
import tempfile
import threading
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'local'))

import blue_service
import cli_broker
import red_service
from unittest.mock import patch

# Control characters JSON-escape to six characters each, so these two provider-sized segments exceed the
# 400,000-char single-call prompt and keep exercising the multi-batch path.
A = 'UNIQUE-A claim. ' + ('alpha\x1f\x1f ' * 12000)
B = 'UNIQUE-B claim. ' + ('beta\x1f\x1f ' * 13500)
SEGMENTS = [{'id': 's0', 'label': 'page 1', 'text': A}, {'id': 's1', 'label': 'page 2', 'text': B}]
SOURCE_HASH = hashlib.sha256('\n\n'.join([A, B]).encode('utf-8')).hexdigest()


def harness(role):
    return {'schema': 'falsify.harness.v1', 'id': 'hosted-anthropic', 'name': 'Hosted Anthropic',
            'version': '1', 'role': role, 'instructions': 'Review the supplied document.',
            'maxCalls': 64, 'adapter': {'type': 'hosted', 'model': 'claude-opus-5-5', 'effort': 'high'}}


def red_data(max_calls):
    return {'schema': 'falsify.document-red.v1', 'consent': True, 'revision': 'r1', 'requestId': 'req1',
            'segments': SEGMENTS, 'sourceHash': SOURCE_HASH, 'level': 4, 'maxCalls': max_calls,
            'harness': harness('red')}


def blue_data(max_calls):
    return {'schema': 'falsify.document-blue.v1', 'consent': True, 'revision': 'r1', 'requestId': 'req1',
            'segments': SEGMENTS, 'sourceHash': SOURCE_HASH, 'maxCalls': max_calls, 'harness': harness('blue')}


class BatchBackend:
    role = 'red'
    kwargs = None

    def __init__(self, *args, **kwargs):
        type(self).kwargs = kwargs

    def infer(self, prompt, schema):
        batch = int(re.search(r'"batch":\s*(\d+)', prompt).group(1))
        segment, token = (('s0', 'UNIQUE-A claim.') if batch == 1 else ('s1', 'UNIQUE-B claim.'))
        if self.role == 'red':
            items = [{'id': 'c%d-%d' % (batch, i), 'segmentId': segment, 'attackTypes': ['contradiction'],
                      'before': token, 'after': token + ' revised', 'rationale': 'Numeric claim changed.',
                      'uncertainty': None,
                      'evidence': [{'segmentId': segment, 'quote': token, 'relation': 'source'}]}
                     for i in range(35)]
            return {'status': 'ok', 'response': {'status': 'ok', 'candidates': items}}
        items = [{'id': 'f%d-%d' % (batch, i), 'segmentId': segment, 'quote': token,
                  'rationale': 'Finding %d is a distinct defect.' % i, 'uncertainty': None,
                  'evidence': [{'segmentId': segment, 'quote': token, 'relation': 'source'}]}
                 for i in range(35)]
        return {'status': 'ok', 'response': {'status': 'ok', 'findings': items}}


class BlueBatchBackend(BatchBackend):
    role = 'blue'


class HostedBatchTests(unittest.TestCase):
    def test_red_accumulates_more_than_sixty_candidates(self):
        result = red_service.run_review(red_data(2), lambda _: None, threading.Event(), hosted_factory=BatchBackend)
        self.assertEqual(len(result['candidates']), 70)
        self.assertTrue(result['coverage']['complete'])
        self.assertEqual(result['coverage']['completedBatches'], 2)
        self.assertEqual(result['coverage']['resultCoverage']['accepted'], 70)
        self.assertEqual(BatchBackend.kwargs['max_tokens'], 32000)

    def test_red_budget_reports_remaining_batches_instead_of_truncating_silently(self):
        result = red_service.run_review(red_data(1), lambda _: None, threading.Event(), hosted_factory=BatchBackend)
        self.assertEqual(len(result['candidates']), 35)
        self.assertFalse(result['coverage']['complete'])
        self.assertEqual(result['coverage']['completedBatches'], 1)
        self.assertEqual(result['coverage']['remainingBatches'][0]['index'], 2)

    def test_cross_batch_dedup_keeps_distinct_claims_and_stable_ids(self):
        accepted, keys, ids = [], {}, set()
        def add(batch, *items):
            blue_service._add_unique_findings(list(items), accepted, keys, ids, (0, batch))
        def item(fid, entity, verdict='확인필요', suffix=''):
            return dict(id=fid, segmentId='s', occurrence=0, quote='source', findingType='D1', evidence=[],
                        rationale=f'{entity} conflicts with the reported outcome{suffix}', verdictLabel=verdict)
        add(0, item('f1', 'Finding 1'), item('f1-b2', 'group A'), item('dup', 'group A'))
        self.assertEqual(len(accepted), 3)
        add(1, item('f1', 'Finding 2'), item('f2', 'group B'), item('f3', 'group A'),
            item('f4', 'Finding 1', '아님', ' here'))
        self.assertEqual([f['id'] for f in accepted], ['f1', 'f1-b2', 'dup', 'f1-b1', 'f2'])
        self.assertEqual(accepted[0], item('f1', 'Finding 1', '아님', ' here'))
        add(2, item('f5', 'Finding 1', suffix=' here'), item('f6', 'Finding 1', suffix=' here again'))
        self.assertEqual(len(accepted), 5)
        self.assertEqual(accepted[0]['verdictLabel'], '아님')

    def test_blue_accumulates_more_than_sixty_findings(self):
        result = blue_service.run_review(blue_data(2), lambda _: None, threading.Event(), hosted_factory=BlueBatchBackend)
        self.assertEqual(len(result['findings']), 70)
        self.assertTrue(result['coverage']['complete'])
        self.assertEqual(result['coverage']['resultCoverage']['accepted'], 70)
        self.assertEqual(BlueBatchBackend.kwargs['max_images'], 64)

    def test_blue_budget_reports_remaining_text_batches(self):
        result = blue_service.run_review(blue_data(1), lambda _: None, threading.Event(), hosted_factory=BlueBatchBackend)
        self.assertEqual(len(result['findings']), 35)
        self.assertFalse(result['coverage']['complete'])
        self.assertEqual(result['coverage']['completedPairs'], 1)
        self.assertEqual(result['coverage']['remainingBatches'][0]['textBatch'], 2)

    def test_image_batches_cover_more_than_twenty_images(self):
        images = [bytes([i]) for i in range(24)]
        groups = blue_service.image_batches(images, 8)
        self.assertEqual([len(group) for group in groups], [8, 8, 8])
        self.assertEqual(sum(len(group) for group in groups), 24)
        self.assertEqual(blue_service.image_batches([], 8), [[]])

    def test_hosted_blue_splits_twenty_four_images_into_provider_batches(self):
        calls = []

        def invoke(prompt, schema, phase, images=(), refs=()):
            calls.append(len(images))
            return {'status': 'ok', 'findings': [], 'visualObservations': []}

        limits = dict(__import__('review_limits').hosted_profile())
        data = blue_data(3)
        result = blue_service._run_hosted_blue(
            data, [SEGMENTS], list(range(24)), [{'id': 'r%d' % i} for i in range(24)],
            'policy', 'final', invoke, threading.Event(), limits, harness('blue'), 'hash',
            {}, {'request_id': None, 'models': set()}, [])
        self.assertEqual(calls, [8, 8, 8])
        self.assertTrue(result['coverage']['complete'])
        self.assertEqual(result['coverage']['imageBatches'], 3)

    def test_cli_broker_backend_sends_one_provider_batch_of_images_per_request(self):
        reply = {'status': 'ok', 'provider': 'claude-cli', 'model': 'claude-opus-5-5', 'effort': 'high',
                 'response': {'status': 'ok'}, 'usage': {'input_tokens': 1, 'output_tokens': 1}}
        schema = {'type': 'object', 'properties': {'status': {'type': 'string'}}, 'required': ['status'],
                  'additionalProperties': False}
        images = [b'\x89PNG\r\n\x1a\n' + bytes([i]) + b'x' * 30 for i in range(9)]
        engine = cli_broker.CliBrokerBackend(provider='claude-cli', model='claude-opus-5-5',
                                             socket_path=str(Path(tempfile.gettempdir()) / 'cli.sock'))
        with patch.object(cli_broker, 'infer_over_cli_socket', return_value=reply) as sender:
            result = engine.infer_visual('Review the supplied images.', schema, images[:8])
            refused = engine.infer_visual('Review the supplied images.', schema, images)
        self.assertEqual(result['status'], 'ok')
        self.assertEqual(len(sender.call_args.kwargs['images']), 8)
        self.assertEqual(refused['error_code'], 'invalid_request')
        sender.assert_called_once()


if __name__ == '__main__':
    unittest.main()
