"""CLI broker contract, allowlist, client backend and isolated CLI backends; fake transports only."""

import base64
import json
import os
from pathlib import Path
import socket
import sys
import tempfile
import threading
import time
import types
import unittest
from unittest.mock import patch

LOCAL = Path(__file__).resolve().parents[1] / 'local'
if str(LOCAL) not in sys.path:
    sys.path.insert(0, str(LOCAL))

import cli_broker
import cli_backend
from agy_backend import AgyBackend
from cli_broker import (CliBrokerBackend, CliBrokerConfig, CliBrokerServer, PROTOCOL, SUPPORTED_PROVIDERS,
                        infer_over_cli_socket, ping_cli_socket)
from experiments.selfplay_codex import CodexBackend

SCHEMA = {'type': 'object', 'properties': {'status': {'type': 'string', 'enum': ['ok', 'abstain']}},
          'required': ['status'], 'additionalProperties': False}
PNG = b'\x89PNG\r\n\x1a\n' + b'\x00' * 16
RESPONSE = {'status': 'ok'}


def ok_reply(provider='claude-cli', model='claude-opus-5-5', effort='high', **extra):
    reply = {'protocol': PROTOCOL, 'status': 'ok', 'response': RESPONSE, 'usage': {'input_tokens': 5, 'output_tokens': 2},
             'provider': provider, 'model': model, 'effort': effort, 'error_code': None, 'retryable': False,
             'provider_model': model, 'request_id': None, 'observed_tool_calls': 0, 'observed_models': [model]}
    reply.update(extra)
    return reply


def broker_backend(**kwargs):
    options = {'provider': 'claude-cli', 'socket_path': str(Path(tempfile.gettempdir()) / 'cli.sock'),
               'model': 'claude-opus-5-5'}
    options.update(kwargs)
    return CliBrokerBackend(**options)


class CliBrokerBackendTests(unittest.TestCase):
    def test_validation(self):
        good = broker_backend()
        self.assertEqual((good.provider, good.effort, good.max_calls), ('claude-cli', 'high', 3))
        for kwargs in ({'provider': 'openai'}, {'socket_path': 'relative.sock'}, {'socket_path': ''},
                       {'max_calls': 0}, {'max_calls': 513}, {'timeout_seconds': 0}, {'timeout_seconds': 3601},
                       {'max_prompt_chars': 0}, {'max_prompt_chars': 2000001}, {'max_tokens': 128001},
                       {'max_images': 101}, {'model': 'gpt-6.1-sol'}, {'model': '-x'}, {'effort': 'ultra'},
                       {'provider': 'codex-cli', 'model': 'claude-opus-5-5'},
                       {'provider': 'agy-cli', 'model': 'gemini-4-neon', 'effort': 'max'},
                       {'provider': 'agy-cli', 'model': 'gemini-4-neon-high', 'effort': 'high'},
                       {'provider': 'agy-cli', 'model': 'claude-opus-5-5'}):
            with self.subTest(kwargs=kwargs):
                with self.assertRaises(ValueError):
                    broker_backend(**kwargs)
        for provider, model, effort in (('codex-cli', 'gpt-6.1-sol', 'xhigh'), ('codex-cli', 'o4-mini', 'max'),
                                        ('agy-cli', 'gemini-4-neon', 'high'), ('claude-cli', 'claude-x', 'low')):
            broker_backend(provider=provider, model=model, effort=effort)
        self.assertEqual(SUPPORTED_PROVIDERS, frozenset({'claude-cli', 'codex-cli', 'agy-cli'}))

    def test_agy_infer_visual_fails_closed_without_socket(self):
        backend = broker_backend(provider='agy-cli', model='gemini-4-neon')
        with patch.object(cli_broker, 'infer_over_cli_socket') as sender:
            result = backend.infer_visual('p', SCHEMA, [PNG])
        sender.assert_not_called()
        self.assertEqual((result['status'], result['error_code']), ('error', 'invalid_request'))
        self.assertEqual(backend.calls, 0)

    def test_visual_validation_and_base64_round_trip(self):
        backend = broker_backend()
        sent = {}

        def fake(socket_path, **kwargs):
            sent.update(kwargs)
            return ok_reply()

        with patch.object(cli_broker, 'infer_over_cli_socket', side_effect=fake) as sender:
            for bad in ([], [PNG] * 9, [b'GIF89a'], ['not-bytes']):
                self.assertEqual(backend.infer_visual('p', SCHEMA, bad)['error_code'], 'invalid_request')
            sender.assert_not_called()
            result = backend.infer_visual('p', SCHEMA, [PNG, PNG])
        self.assertEqual(result['status'], 'ok')
        self.assertEqual([base64.b64decode(item) for item in sent['images']], [PNG, PNG])
        self.assertEqual((sent['provider'], sent['model'], sent['effort']), ('claude-cli', 'claude-opus-5-5', 'high'))

    def test_round_trip_contract_and_budget(self):
        backend = broker_backend(max_calls=2)
        with patch.object(cli_broker, 'infer_over_cli_socket', return_value=ok_reply()) as sender:
            first = backend.infer('prompt', SCHEMA)
            backend.infer('prompt', SCHEMA)
            third = backend.infer('prompt', SCHEMA)
        self.assertEqual(sender.call_count, 2)
        for key in ('status', 'response', 'usage', 'elapsed_seconds', 'provider', 'model', 'effort', 'error_code',
                    'retryable', 'provider_model', 'request_id', 'observed_tool_calls', 'observed_models'):
            self.assertIn(key, first)
        self.assertEqual((first['status'], first['response'], first['provider_model']), ('ok', RESPONSE, 'claude-opus-5-5'))
        self.assertEqual(first['usage'], {'input_tokens': 5, 'output_tokens': 2})
        self.assertEqual((third['status'], third['error_code']), ('budget_exhausted', 'budget_exhausted'))

    def test_error_mapping(self):
        cases = [
            (cli_broker._error_payload('rate_limited'), 'error', 'rate_limited', True),
            (cli_broker._error_payload('subscription_login_required'), 'error', 'subscription_login_required', False),
            (cli_broker._error_payload('chatgpt_login_required'), 'error', 'chatgpt_login_required', False),
            (cli_broker._error_payload('auth_required'), 'error', 'auth_required', False),
            (cli_broker._error_payload('timeout'), 'timeout', 'timeout', True),
            (cli_broker._error_payload('cancelled'), 'cancelled', 'cancelled', False),
            (cli_broker._error_payload('transport_error'), 'error', 'transport_error', True),
            (cli_broker._error_payload('leaked secret text'), 'error', 'provider_error', True),
            (ok_reply(model='claude-other'), 'error', 'protocol_violation', False),
            (ok_reply(observed_tool_calls=1), 'error', 'protocol_violation', False),
            (ok_reply(response={'status': 'bad'}), 'error', 'protocol_violation', False),
            ('not a dict', 'error', 'protocol_violation', False),
        ]
        for reply, status, code, retryable in cases:
            with self.subTest(code=code, reply=reply):
                with patch.object(cli_broker, 'infer_over_cli_socket', return_value=reply):
                    result = broker_backend().infer('p', SCHEMA)
                self.assertEqual((result['status'], result['error_code'], result['retryable']), (status, code, retryable))
                self.assertIsNone(result['response'])

    def test_cancelled_before_call(self):
        backend = broker_backend(cancelled=lambda: True)
        with patch.object(cli_broker, 'infer_over_cli_socket') as sender:
            result = backend.infer('p', SCHEMA)
        sender.assert_not_called()
        self.assertEqual((result['status'], result['error_code']), ('cancelled', 'cancelled'))

    def test_client_helpers_fail_closed_without_socket(self):
        missing = str(Path(tempfile.gettempdir()) / 'no-such-cli-broker.sock')
        for reply in (infer_over_cli_socket(missing, provider='claude-cli', model='claude-x', effort='high',
                                            prompt='p', schema=SCHEMA, timeout_seconds=1),
                      ping_cli_socket(missing), ping_cli_socket('relative.sock')):
            self.assertEqual(reply['protocol'], PROTOCOL)
            self.assertIn(reply['error_code'], ('transport_error', 'config_error'))


class ServerValidationTests(unittest.TestCase):
    def setUp(self):
        config = CliBrokerConfig(socket_path=str(Path(tempfile.gettempdir()) / 'cli-broker-validate.sock'),
                                 max_timeout_seconds=300.0)
        self.server = types.SimpleNamespace(config=config)

    def validate(self, **overrides):
        req = {'protocol': PROTOCOL, 'op': 'infer', 'provider': 'claude-cli', 'model': 'claude-opus-5-5',
               'effort': 'high', 'prompt': 'p', 'schema': SCHEMA, 'timeout_seconds': 900.0, 'max_tokens': 64000}
        req.update(overrides)
        return CliBrokerServer._validate_request(self.server, req)

    def test_accepts_allowlisted_requests_and_clamps(self):
        parsed = self.validate()
        self.assertEqual((parsed['timeout_seconds'], parsed['max_tokens'], parsed['images']), (300.0, 32000, None))
        self.assertEqual(self.validate(provider='codex-cli', model='gpt-6.1-sol', effort='xhigh')['provider'], 'codex-cli')
        self.assertEqual(self.validate(provider='agy-cli', model='gemini-4-neon')['provider'], 'agy-cli')
        image = base64.b64encode(PNG).decode('ascii')
        self.assertEqual(self.validate(images=[image] * 8)['images'], [PNG] * 8)
        self.assertEqual(CliBrokerServer._validate_request(self.server, {'protocol': PROTOCOL, 'op': 'ping'}), {'op': 'ping'})

    def test_rejects_disallowed_requests(self):
        image = base64.b64encode(PNG).decode('ascii')
        bad = [{'provider': 'openai'}, {'provider': 'codex-cli'}, {'model': 'gpt-6.1-sol'},
               {'provider': 'agy-cli', 'model': 'gemini-4-neon', 'images': [image]},
               {'provider': 'agy-cli', 'model': 'gemini-4-neon', 'effort': 'max'},
               {'provider': 'agy-cli', 'model': 'gemini-4-neon-high'},
               {'effort': 'ultra'}, {'executable': '/bin/sh'}, {'env': {'HOME': '/'}}, {'cwd': '/'},
               {'argv': ['--tools', 'Bash']}, {'settings': {}}, {'images': []}, {'images': [image] * 9},
               {'images': ['@@@']}, {'images': [base64.b64encode(b'GIF89a').decode()]},
               {'timeout_seconds': 0}, {'timeout_seconds': True}, {'max_tokens': 0}, {'op': 'shell'},
               {'protocol': 'falsify.agy-broker.v1'}, {'prompt': ''}, {'schema': {'type': 'nope'}}]
        for overrides in bad:
            with self.subTest(overrides=overrides):
                with self.assertRaises(ValueError):
                    self.validate(**overrides)
        with self.assertRaises(ValueError):
            CliBrokerServer._validate_request(self.server, {'protocol': PROTOCOL, 'op': 'ping', 'env': {}})

    def test_reply_normalization(self):
        reply = cli_broker._reply_from_result({'status': 'tool_violation', 'error_code': 'tool_event', 'response': None},
                                              'codex-cli', 'gpt-6.1-sol', 'high')
        self.assertEqual((reply['status'], reply['error_code']), ('error', 'protocol_violation'))
        reply = cli_broker._reply_from_result({'status': 'error', 'error_code': 'rate_limited',
                                               'usage': {'input_tokens': 3, 'secret': 'x'}}, 'claude-cli', 'claude-x', 'low')
        self.assertEqual((reply['error_code'], reply['retryable'], reply['usage']), ('rate_limited', True, {'input_tokens': 3}))
        self.assertEqual(cli_broker._reply_from_result(None, 'agy-cli', 'm', 'high')['error_code'], 'provider_error')

    def test_config_bounds(self):
        path = str(Path(tempfile.gettempdir()) / 'cli.sock')
        self.assertEqual(CliBrokerConfig(socket_path=path).max_request_bytes, 32 * 1024 * 1024)
        for bad in ({'max_concurrency': 33}, {'max_concurrency': 0}, {'socket_mode': 0o666},
                    {'max_request_bytes': 33 * 1024 * 1024}, {'socket_path': 'rel.sock'}):
            with self.subTest(bad=bad):
                with self.assertRaises(ValueError):
                    CliBrokerConfig(**{'socket_path': path, **bad})
        env = {'HOSTED_AI_CLI_SOCKET': path, 'CLI_BROKER_MAX_CONCURRENCY': '4', 'FALSIFY_CLI_TMP_ROOT': '/run/x'}
        config = CliBrokerConfig.from_env(env)
        self.assertEqual((config.max_concurrency, config.tmp_root), (4, '/run/x'))


class FakeBackend:
    def __init__(self, log, **kwargs):
        self.kwargs = kwargs
        log.append(self)

    def infer(self, prompt, schema):
        self.mode = 'text'
        model = self.kwargs['model']
        return {'status': 'ok', 'response': {'status': 'ok'}, 'usage': {'input_tokens': 1},
                'observed_tool_calls': 0, 'observed_models': [model]}

    def infer_visual(self, prompt, schema, images):
        result = self.infer(prompt, schema)
        self.mode = ('visual', len(images))
        return result


@unittest.skipUnless(hasattr(socket, 'AF_UNIX') and os.name != 'nt', 'POSIX Unix sockets required')
class LiveSocketTests(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory(prefix='cli-brk-')
        self.addCleanup(self._tmp.cleanup)
        self.sock_path = os.path.join(self._tmp.name, 'cli-broker.sock')
        self.log = []
        config = CliBrokerConfig(socket_path=self.sock_path, tmp_root=os.path.join(self._tmp.name, 'tmpfs'))
        self.server = CliBrokerServer(config, backend_factory=lambda **kw: FakeBackend(self.log, **kw))
        thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        thread.start()
        self.addCleanup(thread.join, 5)
        self.addCleanup(self.server.close)

    def test_ping(self):
        reply = ping_cli_socket(self.sock_path)
        self.assertEqual(reply['status'], 'ok')
        self.assertEqual(reply['providers'], ['agy-cli', 'claude-cli', 'codex-cli'])
        self.assertEqual(reply['max_concurrency'], 15)
        self.assertEqual(os.stat(self.sock_path).st_mode & 0o777, 0o600)

    def test_round_trip_all_providers(self):
        cases = [('claude-cli', 'claude-opus-5-5', 'max', None), ('claude-cli', 'claude-opus-5-5', 'high', [PNG] * 8),
                 ('codex-cli', 'gpt-6.1-sol', 'xhigh', None), ('codex-cli', 'gpt-6.1-sol', 'high', [PNG]),
                 ('agy-cli', 'gemini-4-neon', 'high', None)]
        for provider, model, effort, images in cases:
            with self.subTest(provider=provider, images=bool(images)):
                backend = CliBrokerBackend(provider=provider, socket_path=self.sock_path, model=model, effort=effort)
                result = backend.infer_visual('p', SCHEMA, images) if images else backend.infer('p', SCHEMA)
                self.assertEqual(result['status'], 'ok', result)
                self.assertEqual(result['response'], {'status': 'ok'})
                fake = self.log[-1]
                self.assertEqual(fake.mode, ('visual', len(images)) if images else 'text')
                self.assertEqual((fake.kwargs['provider'], fake.kwargs['model'], fake.kwargs['effort']),
                                 (provider, model, effort))
                self.assertEqual(fake.kwargs['tmp_root'], os.path.join(self._tmp.name, 'tmpfs'))

    def test_live_rejects_client_supplied_execution_fields(self):
        payload = {'protocol': PROTOCOL, 'op': 'infer', 'provider': 'claude-cli', 'model': 'claude-opus-5-5',
                   'effort': 'high', 'prompt': 'p', 'schema': SCHEMA, 'timeout_seconds': 5.0, 'max_tokens': 10,
                   'executable': '/bin/sh'}
        reply = cli_broker._round_trip(self.sock_path, payload, timeout_seconds=5)
        self.assertEqual(reply['error_code'], 'invalid_request')
        self.assertEqual(self.log, [])


def write_json(path, data):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(data), encoding='utf-8')


class IsolatedBackendTests(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory(prefix='cli-iso-')
        self.addCleanup(self._tmp.cleanup)
        base = Path(self._tmp.name)
        self.home, self.tmp_root = base / 'home', base / 'tmpfs'
        write_json(self.home / '.claude' / '.credentials.json', {'claudeAiOauth': {
            'accessToken': 'a', 'refreshToken': 'r', 'expiresAt': int((time.time() + 3600) * 1000)}})
        write_json(self.home / '.codex' / 'auth.json', {'auth_mode': 'chatgpt',
                                                        'tokens': {'access_token': 'a', 'refresh_token': 'r'}})
        write_json(self.home / '.gemini' / 'antigravity-cli' / 'antigravity-oauth-token',
                   {'token': {'access_token': 'a', 'refresh_token': 'r', 'expiry': '2099-01-01T00:00:00Z'}})
        (self.home / '.claude' / 'history.jsonl').write_text('private', encoding='utf-8')
        self.iso = {'isolate_home': True, 'tmp_root': self.tmp_root, 'source_home': self.home}

    def assert_cleaned(self, seen):
        self.assertFalse(Path(seen['env']['HOME']).exists())
        self.assertEqual([p for p in self.tmp_root.iterdir() if p.name.startswith('call-')], [])

    def claude_transport(self, seen, *, final=None, stderr=''):
        def transport(command, **options):
            seen.setdefault('commands', []).append(command)
            seen.update(env=options['env'], cwd=options['cwd'], home_listing=sorted(
                str(p.relative_to(options['env']['HOME'])) for p in Path(options['env']['HOME']).rglob('*') if p.is_file()))
            result = final or {'type': 'result', 'subtype': 'success', 'is_error': False,
                               'structured_output': {'status': 'ok'}, 'usage': {'input_tokens': 4},
                               'modelUsage': {'claude-opus-5-5': {}}}
            events = [{'type': 'system', 'subtype': 'init', 'apiKeySource': 'none', 'mcp_servers': []}, result]
            return {'returncode': 0, 'stdout': '\n'.join(json.dumps(e) for e in events), 'stderr': stderr}
        return transport

    def test_claude_isolated_home_flags_and_extended_limits(self):
        seen = {}
        backend = cli_backend.ClaudeBackend(max_calls=512, timeout_seconds=3600, max_prompt_chars=2000000,
                                            effort='xhigh', transport=self.claude_transport(seen),
                                            executable=['claude'], **self.iso)
        big_schema = {**SCHEMA, 'description': 'x' * 60000}
        result = backend.infer('prompt', big_schema)
        self.assertEqual(result['status'], 'ok', result)
        self.assertEqual(len(seen['commands']), 1)  # no auth-status preflight
        command = seen['commands'][0]
        for flag in ('--disable-slash-commands', '--no-chrome', '--exclude-dynamic-system-prompt-sections'):
            self.assertIn(flag, command)
        self.assertEqual(command[command.index('--effort') + 1], 'xhigh')
        env = seen['env']
        self.assertEqual(env['CLAUDE_CONFIG_DIR'], str(Path(env['HOME']) / '.claude'))
        self.assertTrue(env['HOME'].startswith(str(self.tmp_root)))
        self.assertTrue(seen['cwd'].startswith(str(self.tmp_root)))
        self.assertEqual(seen['home_listing'], [str(Path('.claude') / '.credentials.json')])
        self.assert_cleaned(seen)
        self.assertEqual(cli_backend.ClaudeBackend(effort='max', allow_extended_effort=True).effort, 'max')
        with self.assertRaises(ValueError):
            cli_backend.ClaudeBackend(effort='max')
        self.assertEqual(cli_backend.ClaudeBackend(transport=self.claude_transport({}), executable=['claude'])
                         .infer('p', big_schema)['error_code'], 'schema_limit')

    def test_claude_rate_limit_auth_and_cancel_mapping(self):
        failed = {'type': 'result', 'subtype': 'error_during_execution', 'is_error': True,
                  'result': "You've hit your limit - resets at 5pm"}
        backend = cli_backend.ClaudeBackend(transport=self.claude_transport({}, final=failed),
                                            executable=['claude'], **self.iso)
        self.assertEqual(backend.infer('p', SCHEMA)['error_code'], 'rate_limited')
        backend = cli_backend.ClaudeBackend(transport=self.claude_transport({}, final={**failed, 'result': 'x'},
                                                                            stderr='HTTP 429 Too Many Requests'),
                                            executable=['claude'], **self.iso)
        self.assertEqual(backend.infer('p', SCHEMA)['error_code'], 'rate_limited')
        backend = cli_backend.ClaudeBackend(transport=self.claude_transport({}, final={**failed, 'result': 'Not logged in'}),
                                            executable=['claude'], **self.iso)
        self.assertEqual(backend.infer('p', SCHEMA)['error_code'], 'subscription_login_required')
        backend = cli_backend.ClaudeBackend(transport=self.claude_transport({}), executable=['claude'],
                                            cancelled=lambda: True, **self.iso)
        self.assertEqual(backend.infer('p', SCHEMA)['status'], 'cancelled')
        (self.home / '.claude' / '.credentials.json').unlink()
        backend = cli_backend.ClaudeBackend(transport=self.claude_transport({}), executable=['claude'], **self.iso)
        self.assertEqual(backend.infer('p', SCHEMA)['error_code'], 'subscription_login_required')

    def test_claude_isolated_visual_allows_eight_images(self):
        seen = {}
        backend = cli_backend.ClaudeBackend(transport=self.claude_transport(seen), executable=['claude'], **self.iso)
        self.assertEqual(backend.infer_visual('p', SCHEMA, [PNG] * 8)['status'], 'ok')
        self.assertIn('--input-format', seen['commands'][0])
        legacy = cli_backend.ClaudeBackend(transport=self.claude_transport({}), executable=['claude'])
        self.assertEqual(legacy.infer_visual('p', SCHEMA, [PNG] * 7)['error_code'], 'visual_images_invalid')

    def codex_transport(self, seen, events=None):
        def transport(command, **options):
            seen.setdefault('commands', []).append(command)
            seen.update(env=options['env'], cwd=options['cwd'])
            seen['images_present'] = [Path(p).is_file() for i, p in enumerate(command)
                                      if i and command[i - 1] == '--image']
            body = events or [{'type': 'item.completed', 'item': {'type': 'agent_message', 'text': json.dumps(RESPONSE)}},
                              {'type': 'turn.completed', 'usage': {'input_tokens': 1}}]
            return {'returncode': 0, 'stdout': '\n'.join(json.dumps(e) for e in body)}
        return transport

    def test_codex_isolated_home_and_visual_injection(self):
        seen = {}
        backend = CodexBackend(transport=self.codex_transport(seen), executable=['codex'], effort='max', **self.iso)
        self.assertEqual(backend.skill_folders, [])
        result = backend.infer_visual('p', {**SCHEMA, 'description': 'x' * 60000}, [PNG] * 8)
        self.assertEqual(result['status'], 'ok', result)
        command = seen['commands'][0]
        self.assertEqual(len(seen['commands']), 1)  # no login-status preflight
        self.assertEqual(command[:3], ['codex', 'exec', '--image'])
        image_paths = [command[i + 1] for i, part in enumerate(command) if part == '--image']
        self.assertEqual([Path(p).name for p in image_paths], ['image-%d.png' % i for i in range(1, 9)])
        self.assertEqual(seen['images_present'], [True] * 8)
        self.assertIn('--ignore-rules', command)
        self.assertIn('model_reasoning_effort="max"', command)
        schema_path = Path(command[command.index('--output-schema') + 1])
        self.assertEqual(schema_path.parent, Path(seen['env']['TMPDIR']))
        self.assertEqual(seen['env']['CODEX_HOME'], str(Path(seen['env']['HOME']) / '.codex'))
        self.assertTrue(all(not Path(p).exists() for p in image_paths))
        self.assert_cleaned(seen)

    def test_codex_error_mapping_and_legacy_visual(self):
        quota = [{'type': 'error', 'message': 'You have hit your usage limit'}]
        auth = [{'type': 'error', 'message': '401 Unauthorized'}]
        for events, code in ((quota, 'rate_limited'), (auth, 'chatgpt_login_required')):
            backend = CodexBackend(transport=self.codex_transport({}, events), executable=['codex'], **self.iso)
            self.assertEqual(backend.infer('p', SCHEMA)['error_code'], code)
        backend = CodexBackend(transport=self.codex_transport({}), executable=['codex'], cancelled=lambda: True, **self.iso)
        self.assertEqual(backend.infer('p', SCHEMA)['status'], 'cancelled')

        calls = []

        def legacy_transport(command, **options):
            calls.append(command)
            if command[-2:] == ['login', 'status']:
                return {'returncode': 0, 'stdout': 'Logged in using ChatGPT'}
            return self.codex_transport({})(command, **options)

        legacy = CodexBackend(transport=legacy_transport, executable=['codex'], skill_folders=[])
        self.assertEqual(legacy.infer_visual('p', SCHEMA, [PNG])['status'], 'ok')
        self.assertEqual([c[1] for c in calls], ['login', 'exec'])
        self.assertNotIn('--ignore-rules', calls[1])
        self.assertEqual(legacy.infer_visual('p', SCHEMA, [PNG] * 7)['error_code'], 'visual_images_invalid')

        def legacy_quota(command, **options):
            if command[-2:] == ['login', 'status']:
                return {'returncode': 0, 'stdout': 'Logged in using ChatGPT'}
            return self.codex_transport({}, quota)(command, **options)

        legacy = CodexBackend(transport=legacy_quota, executable=['codex'], skill_folders=[])
        self.assertEqual(legacy.infer('p', SCHEMA)['error_code'], 'cli_error_item')  # legacy label unchanged

    def test_codex_isolated_uses_strict_wire_schema_and_drops_optional_nulls(self):
        schema = {'type': 'object', 'additionalProperties': False, 'required': ['status'],
                  'properties': {'status': {'type': 'string'}, 'findingType': {'type': 'string'}}}
        sent = {}

        def transport(command, **options):
            sent['schema'] = json.loads(Path(command[command.index('--output-schema') + 1]).read_text())
            sent['cwd_files'] = list(Path(options['cwd']).iterdir())
            events = [{'type': 'item.completed', 'item': {'type': 'agent_message',
                       'text': json.dumps({'status': 'ok', 'findingType': None})}},
                      {'type': 'turn.completed', 'usage': {'input_tokens': 2}}]
            return {'returncode': 0, 'stdout': '\n'.join(json.dumps(e) for e in events)}

        backend = CodexBackend(transport=transport, executable=['codex'], model='gpt-6.2-astra',
                               effort='xhigh', **self.iso)
        result = backend.infer('p', schema)
        self.assertEqual(result['status'], 'ok', result)
        self.assertEqual(result['response'], {'status': 'ok'})
        self.assertEqual(set(sent['schema']['required']), {'status', 'findingType'})
        self.assertEqual(sent['schema']['properties']['findingType']['type'], ['string', 'null'])
        self.assertEqual(sent['cwd_files'], [])

    def test_agy_isolated_home(self):
        seen = {}
        model = 'gemini-4-neon-high'
        text = json.dumps(RESPONSE)

        def transport(command, **options):
            seen.update(command=command, env=options['env'], cwd=options['cwd'])
            events = [{'event': 'init', 'conversation_id': 'c1', 'init': {'permission_mode': 'strict', 'model': model}},
                      {'event': 'result', 'result': {'conversation_id': 'c1', 'status': 'SUCCESS', 'response': text,
                                                     'structured_output': RESPONSE, 'model': model}}]
            return {'returncode': 0, 'stdout': '\n'.join(json.dumps(e) for e in events), 'stderr': ''}

        backend = AgyBackend(transport=transport, executable=['agy'], allow_extended_effort=True, **self.iso)
        result = backend.infer('p', {**SCHEMA, 'description': 'x' * 40000})
        self.assertEqual(result['status'], 'ok', result)
        command = seen['command']
        self.assertIn('--new-project', command)
        log_file = Path(command[command.index('--log-file') + 1])
        self.assertEqual(log_file.parent, Path(seen['env']['TMPDIR']))
        schema_arg = Path(command[command.index('--json-schema') + 1])
        self.assertEqual(schema_arg.parent, Path(seen['env']['TMPDIR']))
        self.assertTrue(seen['env']['HOME'].startswith(str(self.tmp_root)))
        self.assert_cleaned(seen)
        (self.home / '.gemini' / 'antigravity-cli' / 'antigravity-oauth-token').unlink()
        backend = AgyBackend(transport=transport, executable=['agy'], **self.iso)
        self.assertEqual(backend.infer('p', SCHEMA)['error_code'], 'auth_required')


    def test_agy_flex_neon_maps_effort_to_cli_model(self):
        seen = {}
        text = json.dumps(RESPONSE)

        def transport(command, **options):
            seen['command'] = command
            events = [{'event': 'init', 'conversation_id': 'c2', 'init': {'permission_mode': 'strict', 'model': 'gemini-4-neon-xhigh'}},
                      {'event': 'result', 'result': {'conversation_id': 'c2', 'status': 'SUCCESS', 'response': text,
                                                     'structured_output': RESPONSE}}]
            return {'returncode': 0, 'stdout': '\n'.join(json.dumps(e) for e in events), 'stderr': ''}

        backend = AgyBackend(model='gemini-4-neon', effort='xhigh', transport=transport, executable=['agy'], **self.iso)
        result = backend.infer('p', SCHEMA)
        self.assertEqual(result['status'], 'ok', result)
        self.assertEqual(result['model'], 'gemini-4-neon')
        self.assertEqual(seen['command'][seen['command'].index('--model') + 1], 'gemini-4-neon-xhigh')
        self.assertEqual(seen['command'][seen['command'].index('--effort') + 1], 'xhigh')
        with self.assertRaises(ValueError):
            AgyBackend(model='gemini-4-neon', effort='max', transport=transport, executable=['agy'], **self.iso)
        self.assertTrue(cli_broker.allowed_model_effort('agy-cli', 'gemini-4-neon', 'low'))
        self.assertFalse(cli_broker.allowed_model_effort('agy-cli', 'gemini-4-neon', 'max'))

    def test_default_factory_builds_isolated_agy_backend(self):
        backend = cli_broker.default_backend_factory(
            provider='agy-cli', model='gemini-4-neon', effort='xhigh', timeout_seconds=30, max_prompt_chars=1000,
            max_tokens=2048, cancelled=None, tmp_root=self.tmp_root, source_home=self.home)
        self.assertIsInstance(backend, AgyBackend)
        self.assertEqual((backend.model, backend.effort, backend.isolate_home, backend.max_calls),
                         ('gemini-4-neon', 'xhigh', True, 1))


if __name__ == '__main__':
    unittest.main()
