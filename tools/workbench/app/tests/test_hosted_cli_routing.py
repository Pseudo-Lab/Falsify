"""Hosted CLI-broker routing: config, required socket, backend mapping, grading and prune."""

import os
import sys
import tempfile
import threading
import types
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import MagicMock, patch

ROOT = Path(__file__).resolve().parents[2]
LOCAL = ROOT / 'app' / 'local'
if str(LOCAL) not in sys.path:
    sys.path.insert(0, str(LOCAL))

import blue_service
import harness
import red_service
from hosted_runtime import http_api
from hosted_runtime import ConfigError, RuntimeConfig, RuntimeService, ServiceError
from hosted_runtime.grade_service import grade_findings

TOKEN = 'test-service-token-0123456789'
MODELS = ('claude-sonnet-5-5', 'gpt-6.3-astra', 'gemini-4-neon', 'claude-haiku-5-5')
HOSTED_ENV = {'HOSTED_AI_MODELS': ','.join(MODELS)}
SEGMENTS = [{'id': 's0', 'label': 'page 1', 'text': 'The trial reported 12 events.'}]


class Stop(Exception):
    pass


def broker_module(result=None):
    """A stand-in for Track A's cli_broker; records constructor kwargs."""
    created = []

    class CliBrokerBackend:
        def __init__(self, **kwargs):
            created.append(kwargs)
            if result is None:
                raise Stop()

        def infer(self, prompt, schema):
            return result

    module = types.ModuleType('cli_broker')
    module.CliBrokerBackend = CliBrokerBackend
    return module, created


def hosted_harness(role, model, effort='high'):
    return {'schema': 'falsify.harness.v1', 'id': 'hosted-cli', 'name': 'Hosted CLI', 'version': '1',
            'role': role, 'instructions': 'Review the supplied document.', 'maxCalls': 8,
            'adapter': {'type': 'hosted', 'model': model, 'effort': effort}}


def review_data(role, model=None):
    import hashlib
    data = {'schema': f'falsify.document-{role}.v1', 'consent': True, 'revision': 'r1', 'requestId': 'req1',
            'segments': SEGMENTS, 'maxCalls': 4,
            'sourceHash': hashlib.sha256(SEGMENTS[0]['text'].encode('utf-8')).hexdigest()}
    if role == 'red':
        data['level'] = 1
    if model is not None:
        data['harness'] = hosted_harness(role, model)
    return data


class TempDirTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.dir = Path(tmp.name)
        self.sock = str(self.dir / 'broker.sock')

    def config(self, **overrides):
        values = {'state_dir': self.dir / 'state', 'service_token': TOKEN, 'models': MODELS,
                  'default_model': MODELS[0], 'job_retention_seconds': 0, 'bind_port': 0}
        values.update(overrides)
        return RuntimeConfig(**values)


class ConfigTests(TempDirTest):
    def test_env_socket_loaded(self):
        config = RuntimeConfig.from_env({'HOSTED_AI_STATE_DIR': str(self.dir), 'HOSTED_AI_SERVICE_TOKEN': TOKEN,
                                         'HOSTED_AI_CLI_SOCKET': self.sock})
        self.assertEqual(config.cli_socket, self.sock)
        self.assertIsNone(RuntimeConfig(state_dir=self.dir, service_token=TOKEN).cli_socket)

    def test_rejects_bad_socket_paths(self):
        for bad in ('relative/broker.sock', str(self.dir / 'bro\x01ker.sock'), self.sock + 'x' * 120):
            with self.subTest(bad=bad[-12:]):
                with self.assertRaisesRegex(ConfigError, 'HOSTED_AI_CLI_SOCKET'):
                    self.config(cli_socket=bad)


class SocketRequiredTests(TempDirTest):
    def test_verifier_priorities_visual_support_and_efforts(self):
        def pick(model, models=MODELS, efforts=('high', 'max'), visual=False, socket=self.sock):
            service = SimpleNamespace(config=SimpleNamespace(models=models, efforts=efforts, cli_socket=socket))
            return RuntimeService._select_verifier(service, model, 'max', need_visual=visual)
        claude, gpt, agy, haiku = MODELS
        self.assertIsNone(pick(claude, socket=None))
        self.assertEqual(pick(claude, (agy, gpt)), dict(model=gpt, effort='high'))
        self.assertEqual(pick(gpt, (agy, haiku, claude)), dict(model=haiku, effort='high'))
        self.assertEqual(pick(agy, (gpt, claude), ('max',)), dict(model=claude, effort='max'))
        self.assertEqual(pick(claude, (agy,), ('low', 'xhigh')), dict(model=agy, effort='xhigh'))
        self.assertIsNone(pick(gpt, (agy,), visual=True))
        self.assertIsNone(pick(claude, (agy,), ('max',)))

    @patch.dict(os.environ, HOSTED_ENV)
    def test_two_pass_uses_distinct_cli_brokers_and_shared_billing(self):
        service = RuntimeService(self.config(cli_socket=self.sock))
        self.addCleanup(service.close)
        request = SimpleNamespace(role='blue', two_pass=True, team_up=False, code_verify=False, model=MODELS[0], effort='high',
                                  cancelled=threading.Event())
        data = review_data('blue', MODELS[0])
        evidence = [dict(segmentId='s0', quote='12 events', relation='source')]
        item = dict(id='f', quote='12 events', segmentId='s0', evidence=evidence, rationale='Check', uncertainty=None)
        responses = [dict(status='ok', provider_model=m, usage=dict(tokens=3),
                          response=dict(status='ok', findings=[dict(item)])) for m in ('first', 'resolved')]
        with patch.object(service, '_progress_callback', return_value=MagicMock()), patch('cli_broker.CliBrokerBackend') as broker:
            broker.return_value.infer.side_effect = responses
            result = service._run_engine(data, request)
        self.assertEqual([c.kwargs['provider'] for c in broker.call_args_list], ['claude-cli', 'codex-cli'])
        self.assertEqual(broker.call_args.kwargs['cancelled'], request.cancelled.is_set)
        self.assertEqual(result['usage'], {'tokens': 6})
        self.assertEqual(result['provider']['models'], ['first', 'resolved'])
        self.assertEqual(data['harness']['adapter']['model'], MODELS[0])
        vp = result['coverage']['verifyPass']
        self.assertTrue(vp['crossFamily'])
        self.assertEqual((vp['verifierModelRequested'], vp['verifierModelObserved']), (MODELS[1], 'resolved'))

    def test_engine_kwargs_use_cli_socket(self):
        service = RuntimeService(self.config(cli_socket=self.sock))
        self.addCleanup(service.close)
        for role in ('blue', 'red'):
            request = SimpleNamespace(role=role, model='gemini-4-neon')
            self.assertEqual(service._socket_kwargs(request), {'cli_socket': self.sock})
        service.backend_factory = object()
        self.assertEqual(service._socket_kwargs(SimpleNamespace(role='blue', model='gemini-4-neon')), {})

    @patch.dict(os.environ, HOSTED_ENV)
    def test_hosted_backend_without_socket_or_factory_is_refused(self):
        for model in MODELS[:3]:
            with self.subTest(model=model):
                with self.assertRaisesRegex(ValueError, '^HOSTED_AI_CLI_SOCKET is required$'):
                    harness.backend({'harness': hosted_harness('blue', model)}, 'blue', 3, MagicMock())
        claude = MagicMock(return_value='claude-backend')
        local = dict(hosted_harness('blue', 'claude-opus-5-5'), adapter={'type': 'claude', 'model': 'claude-opus-5-5'})
        self.assertEqual(harness.backend({'harness': local}, 'blue', 3, MagicMock(), claude), 'claude-backend')

    def test_http_main_requires_cli_socket(self):
        env = {'HOSTED_AI_STATE_DIR': str(self.dir / 'state'), 'HOSTED_AI_SERVICE_TOKEN': TOKEN}
        with patch.dict(os.environ, env), patch.object(http_api, 'serve') as serve, \
                patch('builtins.print') as printed:
            self.assertEqual(http_api.main([]), 2)
            serve.assert_not_called()
            printed.assert_called_once_with('configuration error: HOSTED_AI_CLI_SOCKET is required')
            self.assertEqual(http_api.main(['--cli-socket', self.sock]), 0)
        self.assertEqual(serve.call_args.args[0].cli_socket, self.sock)


@patch.dict(os.environ, HOSTED_ENV)
class HarnessRoutingTests(TempDirTest):
    LIMITS = {'max_prompt_chars': 1234, 'max_tokens': 99, 'max_images': 7}

    def route(self, model, role='blue', effort='high'):
        module, created = broker_module()
        cancelled = threading.Event().is_set
        data = {'harness': hosted_harness(role, model, effort)}
        default_factory = MagicMock()
        with patch.dict(sys.modules, {'cli_broker': module}):
            with self.assertRaises(Stop):
                harness.backend(data, role, 3, default_factory, limits={**self.LIMITS, 'cancelled': cancelled},
                                cli_socket=self.sock)
        default_factory.assert_not_called()
        self.assertEqual(created[0]['cancelled'], cancelled)
        return created[0]

    def test_maps_hosted_providers_to_cli(self):
        for model, provider in (('claude-sonnet-5-5', 'claude-cli'), ('gpt-6.3-astra', 'codex-cli'),
                                ('gemini-4-neon', 'agy-cli')):
            with self.subTest(model=model):
                kwargs = self.route(model)
                self.assertEqual(kwargs['provider'], provider)
                self.assertEqual(kwargs['socket_path'], self.sock)
                self.assertEqual((kwargs['model'], kwargs['effort']), (model, 'high'))
                for key, value in self.LIMITS.items():
                    self.assertEqual(kwargs[key], value)
                self.assertEqual(kwargs['max_calls'], 3)

    def test_agy_guard_still_applies(self):
        for role, effort in (('red', 'high'), ('blue', 'max')):
            with self.subTest(role=role, effort=effort):
                with self.assertRaisesRegex(ValueError, 'low..xhigh effort'):
                    harness.backend({'harness': hosted_harness(role, 'gemini-4-neon', effort)}, role, 3,
                                    MagicMock(), cli_socket=self.sock)


@patch.dict(os.environ, HOSTED_ENV)
class ServiceForwardingTests(TempDirTest):
    def run_hosted(self, service, role, model):
        module, created = broker_module()
        cancelled = threading.Event()
        with patch.dict(sys.modules, {'cli_broker': module}):
            with self.assertRaises(Stop):
                service.run_review(review_data(role, model), lambda _: None, cancelled, cli_socket=self.sock)
        self.assertEqual(created[0]['socket_path'], self.sock)
        self.assertEqual(created[0]['cancelled'], cancelled.is_set)
        return created[0]

    def test_blue_forwards_socket_and_cancel(self):
        kwargs = self.run_hosted(blue_service, 'blue', 'gemini-4-neon')
        self.assertEqual(kwargs['provider'], 'agy-cli')

    def test_red_forwards_socket_and_cancel(self):
        kwargs = self.run_hosted(red_service, 'red', 'gpt-6.3-astra')
        self.assertEqual(kwargs['provider'], 'codex-cli')

    def test_local_reviews_untouched(self):
        for module, role in ((blue_service, 'blue'), (red_service, 'red')):
            with self.subTest(role=role):
                broker, created = broker_module()
                factory = MagicMock(side_effect=Stop())
                with patch.dict(sys.modules, {'cli_broker': broker}):
                    with self.assertRaises(Stop):
                        module.run_review(review_data(role), lambda _: None, threading.Event(), factory,
                                          cli_socket=self.sock)
                self.assertEqual(created, [])
                self.assertNotIn('cancelled', factory.call_args.kwargs)
                self.assertNotIn('socket_path', factory.call_args.kwargs)


class GradeRoutingTests(TempDirTest):
    KEY = {'defects': [{'defectId': 'D1', 'before': 'n = 40', 'after': 'n = 400'}]}
    FINDINGS = [{'id': 'F1', 'quote': 'n = 400', 'rationale': 'sample size differs'}]

    def grade(self, cli_socket=None, env=None):
        module, created = broker_module({'status': 'error', 'error_code': 'provider_error'})
        with patch.dict(sys.modules, {'cli_broker': module}), patch.dict(os.environ, env or {}):
            with self.assertRaises(ServiceError) as caught:
                grade_findings(self.KEY, self.FINDINGS, cli_socket=cli_socket)
        self.assertEqual(caught.exception.code, 'ai_unavailable')
        self.assertEqual(len(created), 1)
        kwargs = created[0]
        self.assertEqual((kwargs['provider'], kwargs['model'], kwargs['effort']),
                         ('claude-cli', 'claude-haiku-5-5', 'low'))
        return kwargs

    def test_argument_socket_without_api_fallback(self):
        self.assertEqual(self.grade(cli_socket=self.sock)['socket_path'], self.sock)

    def test_env_socket_without_api_fallback(self):
        kwargs = self.grade(env={'HOSTED_AI_CLI_SOCKET': self.sock})
        self.assertEqual(kwargs['socket_path'], self.sock)

    def test_without_socket_is_unavailable_and_empty_findings_still_short_circuit(self):
        module, created = broker_module({'status': 'ok'})
        with patch.dict(sys.modules, {'cli_broker': module}), patch.dict(os.environ):
            os.environ.pop('HOSTED_AI_CLI_SOCKET', None)
            with self.assertRaises(ServiceError) as caught:
                grade_findings(self.KEY, self.FINDINGS)
            empty = grade_findings(self.KEY, [])
        self.assertEqual((caught.exception.code, caught.exception.status), ('ai_unavailable', 503))
        self.assertEqual(created, [])
        self.assertEqual(empty['items'][0]['verdict'], 'missed')


class PruneTests(TempDirTest):
    def test_periodic_prune_and_clean_stop(self):
        pruned = threading.Event()
        with patch.object(RuntimeService, 'PRUNE_INTERVAL_SECONDS', 0.01):
            service = RuntimeService(self.config(job_retention_seconds=3600))
            with patch.object(service.store, 'prune_jobs', side_effect=lambda **_: pruned.set()) as prune:
                self.assertTrue(pruned.wait(5))
                service.close()
        prune.assert_called_with(retention_seconds=3600)
        self.assertFalse(service._prune_thread.is_alive())

    def test_no_thread_without_retention(self):
        service = RuntimeService(self.config())
        service.close()
        self.assertIsNone(service._prune_thread)


class RealBrokerSeamTests(TempDirTest):
    def test_real_cli_broker_backend_matches_harness_and_grade(self):
        from cli_broker import CliBrokerBackend
        from hosted_runtime.grade_service import _default_backend
        cancelled = threading.Event()
        for model, effort, role, expected in (
            ('claude-sonnet-5-5', 'xhigh', 'blue', 'claude-cli'),
            ('gpt-6.3-astra', 'max', 'red', 'codex-cli'),
            ('gemini-4-neon', 'xhigh', 'blue', 'agy-cli'),
        ):
            with self.subTest(model=model), patch.dict(os.environ, {'HOSTED_AI_MODELS': model}):
                data = review_data(role, model, effort=effort) if 'effort' in review_data.__code__.co_varnames else review_data(role, model)
                data['harness']['adapter']['effort'] = effort
                inst = harness.backend(
                    data, role, 4, MagicMock(), cli_socket=self.sock,
                    limits={'max_prompt_chars': 400000, 'timeout_seconds': 600,
                            'max_tokens': 32000, 'max_images': 64, 'cancelled': cancelled.is_set})
                self.assertIsInstance(inst, CliBrokerBackend)
                self.assertEqual((inst.provider, inst.model, inst.effort, inst.socket_path),
                                 (expected, model, effort, self.sock))
                if expected == 'agy-cli':
                    res = inst.infer_visual('p', {'type': 'object'}, [b'\x89PNG\r\n\x1a\n'])
                    self.assertEqual(res['error_code'], 'invalid_request')
        grader = _default_backend(self.sock)
        self.assertIsInstance(grader, CliBrokerBackend)
        self.assertEqual((grader.provider, grader.model, grader.effort, grader.socket_path),
                         ('claude-cli', 'claude-haiku-5-5', 'low', self.sock))


if __name__ == '__main__':
    unittest.main()
