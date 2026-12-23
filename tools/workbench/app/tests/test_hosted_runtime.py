"""Offline tests for the hosted runtime (durable jobs, PDF intake, HTTP seam)."""

import hashlib
import hmac
import http.client
import json
import os
import socket
import sqlite3
import sys
import tempfile
import threading
import time
import unittest
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
from pathlib import Path
from unittest.mock import Mock, patch
from urllib.parse import quote

ROOT = Path(__file__).resolve().parents[2]
LOCAL = ROOT / 'app' / 'local'
if str(LOCAL) not in sys.path:
    sys.path.insert(0, str(LOCAL))

import pymupdf

from hosted_runtime import (ConfigError, PdfInputError, RuntimeConfig, RuntimeService,
                            ServiceError, Store, StoreBusy, StoreError, StoreNotFound, build_review_envelope,
                            create_server, extract_pdf)
from hosted_runtime.config import DEFAULT_MODELS, provider_for_model
from hosted_runtime.http_api import _Handler
from hosted_runtime.service import build_harness

OWNER = 'usr:11111111-1111-1111-1111-111111111111'
OTHER = 'usr:22222222-2222-2222-2222-222222222222'
TOKEN = 'test-service-token-0123456789'
MODEL = 'claude-opus-5-5'
TERMINAL = {'cancelled', 'completed', 'failed', 'interrupted'}


def synthetic_pdf(pages):
    document = pymupdf.open()
    try:
        for blocks in pages:
            page = document.new_page()
            y = 72
            for text in blocks:
                page.insert_text((72, y), text, fontsize=11)
                y += 280
        return document.tobytes()
    finally:
        document.close()


def wait_for(predicate, timeout=8.0):
    deadline = time.time() + timeout
    while time.time() < deadline:
        value = predicate()
        if value:
            return value
        time.sleep(0.01)
    raise AssertionError('condition was not reached before the timeout')


def wait_state(service, owner, job_id, states=TERMINAL, timeout=8.0):
    def current():
        snapshot = service.get_job(owner, job_id)
        return snapshot if snapshot['state'] in states else None
    return wait_for(current, timeout=timeout)


class FakeRunner:
    """Deterministic offline engine.  Records envelopes and can block one worker."""

    def __init__(self, result_factory=None, block=False):
        self.calls = []
        self.started = threading.Event()
        self.release = threading.Event()
        if not block:
            self.release.set()
        self.result_factory = result_factory

    def __call__(self, data, progress, cancelled):
        self.calls.append(data)
        progress({'completedCalls': 0, 'requiredCalls': data['maxCalls'],
                  'phase': 'analyzing'})
        self.started.set()
        self.release.wait(10)
        if cancelled.is_set():
            raise RuntimeError('cancelled')
        progress({'completedCalls': 1, 'requiredCalls': data['maxCalls'],
                  'phase': 'analyzing'})
        if self.result_factory is not None:
            return self.result_factory(data)
        result = {
            'schema': data['schema'],
            'revision': data['revision'],
            'sourceHash': data['sourceHash'],
            'status': 'ok',
            'usage': {'input_tokens': 11, 'output_tokens': 7,
                      'cache_read_input_tokens': 0, 'cache_creation_input_tokens': 2},
            'provider': {'id': 'anthropic-api', 'models': [MODEL],
                         'requestId': 'req_provider_123'},
        }
        if data['schema'].endswith('red.v1'):
            result['candidates'] = []
        else:
            result['findings'] = []
        return result


class RuntimeConfigTests(unittest.TestCase):
    def test_snapshot_path_is_optional_and_private(self):
        env = dict(HOSTED_AI_STATE_DIR=str(ROOT), HOSTED_AI_SERVICE_TOKEN=TOKEN)
        for value in ('', '   '):
            self.assertIsNone(RuntimeConfig.from_env(dict(env, HOSTED_AI_RETRACTION_WATCH_DB=value)).retraction_watch_db)
        config = RuntimeConfig.from_env(dict(env, HOSTED_AI_RETRACTION_WATCH_DB='  private_snapshot.db  '))
        self.assertEqual(config.retraction_watch_db, Path('private_snapshot.db'))
        self.assertNotIn('private_snapshot', repr(config))
        self.assertNotIn('private_snapshot', json.dumps(config.public_health(True)))

    def test_prompt_cap_default_and_env(self):
        with tempfile.TemporaryDirectory() as directory:
            config = RuntimeConfig(state_dir=Path(directory), service_token=TOKEN)
            self.assertEqual(config.max_prompt_chars, 32000)
            configured = RuntimeConfig.from_env({
                'HOSTED_AI_STATE_DIR': directory,
                'HOSTED_AI_SERVICE_TOKEN': TOKEN,
                'HOSTED_AI_MAX_PROMPT_CHARS': '45000',
            })
            self.assertEqual(configured.max_prompt_chars, 45000)
            self.assertEqual(configured.models, DEFAULT_MODELS)
            self.assertEqual(configured.provider, 'anthropic')
            self.assertEqual(configured.public_health(True)['providers'], ['anthropic'])

    def test_mixed_allowlist_rejects_unknown_ids(self):
        self.assertEqual(DEFAULT_MODELS, ('claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-5-5'))
        self.assertEqual(provider_for_model('claude-haiku-5-5'), 'anthropic')
        self.assertEqual(provider_for_model('gpt-5'), 'openai')
        self.assertEqual(provider_for_model('o3-mini'), 'openai')
        for model in ('opus', 'o', 'gpt', 'GPT-5', 'claude', ''):
            self.assertIsNone(provider_for_model(model))
        with tempfile.TemporaryDirectory() as directory:
            mixed = RuntimeConfig(
                state_dir=Path(directory), service_token=TOKEN,
                models=('claude-opus-5-5', 'gpt-5', 'o3'), default_model='claude-opus-5-5')
            self.assertEqual(mixed.provider, 'anthropic')
            self.assertEqual(mixed.public_health(True)['providers'], ['anthropic', 'openai'])
            openai_first = RuntimeConfig.from_env({
                'HOSTED_AI_STATE_DIR': directory,
                'HOSTED_AI_SERVICE_TOKEN': TOKEN,
                'HOSTED_AI_MODELS': 'gpt-5,claude-opus-5-5',
            })
            self.assertEqual(openai_first.models, ('gpt-5', 'claude-opus-5-5'))
            self.assertEqual(openai_first.provider, 'openai')
            self.assertEqual(openai_first.public_health(False)['provider'], 'openai')
            for models in (('claude-opus-5-5', 'llama-3'), ('gpt',), ('o',)):
                with self.assertRaises(ConfigError):
                    RuntimeConfig(state_dir=Path(directory), service_token=TOKEN,
                                  models=models, default_model=models[0])

    def test_prompt_cap_range(self):
        with tempfile.TemporaryDirectory() as directory:
            for value in (999, 200001):
                with self.assertRaises(ConfigError):
                    RuntimeConfig(state_dir=Path(directory), service_token=TOKEN,
                                  max_prompt_chars=value)

    def test_cli_socket_config_and_gemini_allowlist(self):
        with tempfile.TemporaryDirectory() as directory:
            default_cfg = RuntimeConfig.from_env({
                'HOSTED_AI_STATE_DIR': directory,
                'HOSTED_AI_SERVICE_TOKEN': TOKEN,
            })
            self.assertEqual(default_cfg.models, DEFAULT_MODELS)
            self.assertEqual(default_cfg.default_model, 'claude-opus-5-5')
            self.assertEqual(default_cfg.provider, 'anthropic')
            self.assertIsNone(default_cfg.cli_socket)
            self.assertEqual(default_cfg.public_health(True)['providers'], ['anthropic'])

            sock_path = os.path.join(directory, 'broker.sock')
            configured = RuntimeConfig.from_env({
                'HOSTED_AI_STATE_DIR': directory,
                'HOSTED_AI_SERVICE_TOKEN': TOKEN,
                'HOSTED_AI_MODELS': 'claude-opus-5-5,gemini-4-neon',
                'HOSTED_AI_CLI_SOCKET': sock_path,
            })
            self.assertEqual(configured.cli_socket, sock_path)
            self.assertEqual(configured.default_model, 'claude-opus-5-5')
            self.assertEqual(configured.provider, 'anthropic')
            self.assertEqual(configured.public_health(True)['providers'], ['agy-cli', 'anthropic'])

            with self.assertRaises(ConfigError):
                RuntimeConfig(state_dir=Path(directory), service_token=TOKEN,
                              models=('gemini-4-neon-high',), default_model='gemini-4-neon-high')
            for bad_socket in ('relative.sock', '/tmp/bad\npath.sock', '/' + 'a' * 120):
                with self.subTest(bad_socket=bad_socket), self.assertRaises(ConfigError):
                    RuntimeConfig(state_dir=Path(directory), service_token=TOKEN,
                                  cli_socket=bad_socket)


class BaseRuntimeTest(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self._tmp.cleanup)
        self.state_dir = Path(self._tmp.name)

    def config(self, **overrides):
        values = {
            'state_dir': self.state_dir,
            'service_token': TOKEN,
            'models': (MODEL,),
            'default_model': MODEL,
            'max_concurrency': 2,
            'max_calls': 12,
            'max_upload_bytes': 20000,
            'job_retention_seconds': 0,
            'bind_host': '127.0.0.1',
            'bind_port': 0,
        }
        values.update(overrides)
        return RuntimeConfig(**values)

    def service(self, runner, **overrides):
        service = RuntimeService(self.config(**overrides), review_runner=runner)
        self.addCleanup(service.close)
        return service

    def upload(self, service, data=None, owner=OWNER, mime='application/pdf',
               name='paper.pdf'):
        payload = synthetic_pdf([['The trial reported 12 events in total.']]) \
            if data is None else data
        upload, _ = service.create_upload(owner, name, mime, payload)
        return upload

    @staticmethod
    def body(upload, *, job_id='job-00000001', owner=OWNER, role='red',
             prompt='Review this paper for internal contradictions.',
             model=MODEL, effort='high', key='idem-key-0001', request_hash='hash-0001',
             budget=None, edits=None, **extra):
        value = {
            'jobId': job_id,
            'ownerId': owner,
            'idempotencyKey': key,
            'requestHash': request_hash,
            'role': role,
            'prompt': prompt,
            'uploadId': upload['id'],
            'model': model,
            'effort': effort,
        }
        if budget is not None:
            value['budget'] = budget
        if edits is not None:
            value['edits'] = edits
        value.update(extra)
        return value


def sqlite_timeout():
    error = sqlite3.OperationalError('private')
    error.sqlite_errorcode, error.sqlite_errorname = 773, 'SQLITE_BUSY_TIMEOUT'
    return error


class StoreContentionTests(BaseRuntimeTest):
    def test_blob_writes_and_post_commit_collection_share_writer_lock(self):
        store = Store(self.state_dir)
        write, collect = store._write_blob, store._collect_blobs

        def write_locked(raw):
            self.assertTrue(store._write_lock.locked())
            return write(raw)

        def collect_committed(conn):
            self.assertTrue(store._write_lock.locked())
            self.assertFalse(conn.in_transaction)
            with self.assertRaises(StoreNotFound):
                store.get_job(OWNER, 'job')
            collect(conn)

        with patch.object(store, '_write_blob', side_effect=write_locked) as writes:
            upload, _ = store.put_upload(OWNER, 'paper', 'text/plain', b'paper')
            store.create_job(owner_id=OWNER, job_id='job', idempotency_key='key', request_hash='hash',
                             role='blue', model=MODEL, effort='high', provider='test', progress={},
                             upload_id=upload['id'])
            store.transition(OWNER, 'job', ('queued',), 'running')
            store.add_artifact(OWNER, 'job', 'notes', 'text/plain', b'notes')
            self.assertTrue(store.complete_job(OWNER, 'job', result={}, result_bytes=b'{}', usage=None))
            self.assertEqual(writes.call_count, 3)
        with patch.object(store, '_collect_blobs', side_effect=collect_committed) as gc:
            self.assertEqual(store.prune_jobs(retention_seconds=1, now=time.time() + 60), 1)
            gc.assert_called_once()
        self.assertEqual(list(store.blob_dir.glob('*/*')), [])

    def test_commit_failure_preserves_upload_and_skips_collection(self):
        store = Store(self.state_dir)
        upload, _ = store.put_upload(OWNER, 'paper', 'text/plain', b'paper')
        with store._write() as db:
            db.execute('CREATE TABLE pinned (id TEXT REFERENCES uploads(id) DEFERRABLE INITIALLY DEFERRED)')
            db.execute('INSERT INTO pinned VALUES (?)', (upload['id'],))
        with patch.object(store, '_collect_blobs', wraps=store._collect_blobs) as gc:
            with self.assertRaises(sqlite3.IntegrityError):
                store.prune_jobs(retention_seconds=1, now=time.time() + 60)
            gc.assert_not_called()
        self.assertEqual(store.read_upload_bytes(OWNER, upload['id']), (upload, b'paper'))

    def test_create_job_checks_upload_owner_only_for_new_jobs(self):
        store = Store(self.state_dir)
        other, _ = store.put_upload(OTHER, 'paper', 'text/plain', b'paper')
        args = dict(owner_id=OWNER, job_id='job', idempotency_key='key', request_hash='hash',
                    role='blue', model=MODEL, effort='high', provider='test', progress={})
        for upload_id in ('expired', other['id']):
            with self.assertRaises(StoreNotFound):
                store.create_job(**args, upload_id=upload_id)
        job, created = store.create_job(**args, upload_id=None)
        self.assertTrue(created)
        self.assertEqual(store.create_job(**args, upload_id='expired'), (job, False))

    def test_parallel_writers_serialize_before_connect_and_readers_see_commits(self):
        store = Store(self.state_dir)
        with store._write() as db:
            db.execute('CREATE TABLE counter (value INTEGER)')
            db.execute('INSERT INTO counter VALUES (0)')
        connect = store._raw_connection
        start = threading.Barrier(6)

        def increment(_):
            start.wait(timeout=5)
            with store._write() as db:
                db.execute('UPDATE counter SET value = value + 1')

        def writer_connection():
            self.assertTrue(store._write_lock.locked())
            return connect()

        with ThreadPoolExecutor(6) as pool, patch.object(store, '_raw_connection', writer_connection):
            list(pool.map(increment, range(6)))
        with self.assertRaises(StoreBusy), store._write() as db:
            db.execute('UPDATE counter SET value = 99')
            with store._read() as reader:
                self.assertEqual(reader.execute('SELECT value FROM counter').fetchone()[0], 6)
            raise sqlite_timeout()
        with store._read() as db:
            self.assertEqual(db.execute('SELECT value FROM counter').fetchone()[0], 6)

    def test_extended_busy_on_connect_pragma_read_and_write(self):
        store = Store(self.state_dir)
        error = sqlite_timeout()
        with patch('hosted_runtime.store.sqlite3.connect', side_effect=error), self.assertRaises(StoreBusy) as caught:
            store._raw_connection()
        self.assertEqual(caught.exception.code, 'store_busy')
        self.assertEqual(caught.exception.sqlite_errorname, 'SQLITE_BUSY_TIMEOUT')
        with patch('hosted_runtime.store.sqlite3.connect') as connect:
            connect.return_value.execute.side_effect = error
            with self.assertRaises(StoreBusy):
                store._raw_connection()
            connect.return_value.close.assert_called_once()
        for context in (store._read, store._write):
            for code in (261, 517, 773, sqlite3.SQLITE_LOCKED, None):
                err = sqlite3.OperationalError('locked' if code is None else 'private')
                err.sqlite_errorcode = code
                with self.assertRaises(StoreBusy), context():
                    raise err
            other = sqlite3.OperationalError('busy')
            other.sqlite_errorcode = sqlite3.SQLITE_IOERR
            with self.assertRaises(sqlite3.OperationalError), context():
                raise other


class TerminalWriteTests(BaseRuntimeTest):
    def setUp(self):
        super().setUp()
        self.runner = FakeRunner(lambda data: dict(schema=data['schema'], coverage=dict(calls=1),
                                                   usage=dict(input_tokens=11), provider=dict(requestId='req_1')))
        self.runtime = self.service(self.runner, max_concurrency=1)
        self.store = self.runtime.store
        self.paper = self.upload(self.runtime)

    def submit(self, name, role='blue', edits=None):
        body = self.body(self.paper, role=role, edits=edits, job_id=name, key='idem-key-' + name, useEvidence=False)
        self.runtime.submit_job(body, require_slot=True)
        wait_for(lambda: name not in self.runtime._events)

    def check_billing(self, job, state):
        self.assertEqual(job['state'], state)
        self.assertEqual(job['progress']['phase'], state)
        self.assertEqual(job['progress']['completedCalls'], 1)
        self.assertEqual(job['usage'], {'inputTokens': 11})
        self.assertEqual(job['providerRequestId'], 'req_1')
        if state != 'completed':
            self.assertNotIn('result', job)

    def test_blue_completion_retries_only_store_and_preserves_usage_on_failure(self):
        complete = self.store.complete_job
        for name, errors, state in [('once', [StoreBusy(sqlite_timeout())], 'completed'),
                                    ('twice', [StoreBusy(sqlite_timeout()) for _ in range(2)], 'failed'),
                                    ('other', [StoreError('missing')], 'failed')]:
            with self.subTest(name=name):
                attempts = len(errors) + (state == 'completed')

                def save(*args, **kwargs):
                    if errors:
                        raise errors.pop()
                    return complete(*args, **kwargs)

                with patch.object(self.store, 'complete_job', side_effect=save) as write:
                    self.submit(name)
                self.assertEqual(write.call_count, attempts)
                job = self.runtime.get_job(OWNER, name)
                self.check_billing(job, state)
                if state == 'failed':
                    self.assertEqual(job['failure']['code'], 'store_busy' if name == 'twice' else 'input_unavailable')
                    self.assertEqual(job['failure']['retryable'], name == 'twice')
        self.assertEqual(len(self.runner.calls), 3)

    def test_red_retries_each_write_without_repeating_edit_or_review(self):
        add, transition = self.store.add_artifact, self.store.transition
        seen = []

        def retry_once(fn, key, *args, **kwargs):
            seen.append(key)
            if key in ('review.json', 'edited.pdf', 'completed') and seen.count(key) == 1:
                raise StoreBusy(sqlite_timeout())
            return fn(*args, **kwargs)

        with patch.object(self.store, 'add_artifact', lambda *a: retry_once(add, a[2], *a)), \
             patch.object(self.store, 'transition', lambda *a, **kw: retry_once(transition, a[3], *a, **kw)), \
             patch('hosted_runtime.service._apply_pdf_edits', return_value=b'edited') as edit:
            self.submit('red', 'red', [{}])
        self.check_billing(self.runtime.get_job(OWNER, 'red'), 'completed')
        self.assertEqual(seen, ['running', 'extracted.json', 'review.json', 'review.json',
                                'edited.pdf', 'edited.pdf', 'completed', 'completed'])
        edit.assert_called_once()
        self.assertEqual(len(self.runner.calls), 1)

    def test_red_review_artifact_busy_twice_preserves_usage(self):
        add = self.store.add_artifact

        def save(*args):
            if args[2] == 'review.json':
                raise StoreBusy(sqlite_timeout())
            return add(*args)

        with patch.object(self.store, 'add_artifact', side_effect=save) as write:
            self.submit('red', 'red', [{}])
        self.assertEqual(write.call_count, 3)
        job = self.runtime.get_job(OWNER, 'red')
        self.check_billing(job, 'failed')
        self.assertEqual(job['failure']['code'], 'store_busy')
        self.assertEqual(len(self.runner.calls), 1)

    def test_cancellation_wins_completion_or_failure_mismatch(self):
        complete = self.store.complete_job

        def cancel(owner, job_id, **kwargs):
            self.store.request_cancel(owner, job_id)
            if job_id == 'busy':
                raise StoreBusy(sqlite_timeout())
            return complete(owner, job_id, **kwargs)

        with patch.object(self.store, 'complete_job', side_effect=cancel) as write:
            for name in ('mismatch', 'busy'):
                self.submit(name)
                self.check_billing(self.runtime.get_job(OWNER, name), 'cancelled')
        self.assertEqual(write.call_count, 3)
        self.assertEqual(len(self.runner.calls), 2)

    def defer_failure(self, name, *, schedule=False):
        transition = self.store.transition
        attempts = []

        def busy_failure(*args, **kwargs):
            if args[3] == 'failed':
                attempts.append(args[3])
                raise StoreBusy(sqlite_timeout())
            return transition(*args, **kwargs)

        with patch.object(self.store, 'transition', busy_failure), self.assertLogs('hosted_runtime.service'):
            if schedule:
                with patch.object(self.runtime._executor, 'submit', side_effect=RuntimeError), \
                     self.assertRaises(ServiceError) as caught:
                    self.submit(name)
                self.assertEqual(caught.exception.status, 503)
            else:
                with patch('hosted_runtime.service._apply_pdf_edits', side_effect=ValueError):
                    self.submit(name, 'red', [{}])
        self.assertEqual(attempts, ['failed', 'failed'])
        self.assertEqual(self.store.get_job(OWNER, name)['state'], 'queued' if schedule else 'running')
        self.assertEqual(len(self.runner.calls), 0 if schedule else 1)
        self.assertIn((OWNER, name), self.runtime._pending_terminals)

    def test_deferred_edit_failure_keeps_result_and_frees_slot_on_next_submit(self):
        self.defer_failure('edit')
        self.runtime._flush_pending_terminals((OTHER, 'edit'))
        self.assertIn((OWNER, 'edit'), self.runtime._pending_terminals)
        self.submit('next')
        job = self.runtime.get_job(OWNER, 'edit')
        self.assertEqual(job['state'], 'failed')
        self.assertEqual(job['failure']['code'], 'edit_invalid')
        self.assertEqual(job['result']['coverage']['calls'], 1)
        self.assertIn('review.json', [a['name'] for a in job['artifacts']])
        self.assertFalse(self.runtime._pending_terminals)
        self.assertEqual(len(self.runner.calls), 2)

    def test_deferred_schedule_failure_frees_slot_without_replay(self):
        self.defer_failure('schedule', schedule=True)
        self.runtime.prune_jobs()
        job = self.store.get_job(OWNER, 'schedule')
        self.assertEqual(job['state'], 'failed')
        self.assertEqual(job['failure']['code'], 'runtime_unavailable')
        self.assertFalse(self.runtime._pending_terminals)
        self.submit('next')
        self.assertEqual(len(self.runner.calls), 1)

    def test_deferred_failure_racing_cancel_retries_only_cancellation(self):
        self.defer_failure('race')
        self.store.request_cancel(OWNER, 'race')
        transition = self.store.transition

        def busy_cancel(*args, **kwargs):
            if args[3] == 'cancelled':
                raise StoreBusy(sqlite_timeout())
            return transition(*args, **kwargs)

        with patch.object(self.store, 'transition', busy_cancel):
            self.assertEqual(self.runtime.get_job(OWNER, 'race')['state'], 'cancelling')
        expected, state, kwargs = self.runtime._pending_terminals[OWNER, 'race']
        self.assertEqual((expected, state), (('cancelling',), 'cancelled'))
        self.assertNotIn('result', kwargs)
        self.check_billing(self.runtime.cancel_job(OWNER, 'race'), 'cancelled')
        self.assertFalse(self.runtime._pending_terminals)
        self.assertEqual(len(self.runner.calls), 1)
        with self.store._read() as db:
            self.assertEqual(db.execute("SELECT COUNT(*) FROM jobs WHERE state='cancelling'").fetchone()[0], 0)

    def test_red_completion_loses_transition_to_cancel(self):
        transition = self.store.transition

        def race(owner, job_id, expected, state, **kwargs):
            if state == 'completed':
                self.store.request_cancel(owner, job_id)
            return transition(owner, job_id, expected, state, **kwargs)

        with patch.object(self.store, 'transition', race), \
             patch('hosted_runtime.service._apply_pdf_edits', return_value=b'edited'):
            self.submit('red', 'red', [{}])
        self.check_billing(self.runtime.get_job(OWNER, 'red'), 'cancelled')
        self.assertEqual(len(self.runner.calls), 1)


class DurableJobTests(BaseRuntimeTest):
    def test_snapshot_is_only_forwarded_for_external_blue_requests(self):
        path = self.state_dir / 'snapshot.db'
        service = self.service(FakeRunner(), retraction_watch_db=path)
        request = Mock(use_evidence=True, use_visual=False, team_up=False, external_oracle=False)
        evidence = dict(paperId='paper', fileHash='hash')
        with patch('hosted_runtime.service.run_hosted_blue_sensor', return_value={}) as run, \
                patch.object(service.store, 'add_artifact'):
            service._blue_inputs(request, evidence, [])
            self.assertNotIn('retraction_watch_db', run.call_args.kwargs)
            request.external_oracle = True
            service._blue_inputs(request, evidence, [])
            self.assertEqual(run.call_args.kwargs['retraction_watch_db'], path)

    def test_completed_job_snapshot_and_artifacts(self):
        runner = FakeRunner()
        service = self.service(runner)
        upload = self.upload(service)
        snapshot, replayed = service.submit_job(self.body(upload))
        self.assertFalse(replayed)
        self.assertIn(snapshot['state'], {'queued', 'running', 'completed'})
        done = wait_state(service, OWNER, snapshot['id'])
        self.assertEqual(done['state'], 'completed')
        self.assertEqual(done['model'], MODEL)
        self.assertEqual(done['effort'], 'high')
        self.assertEqual(done['provider'], 'anthropic')
        self.assertEqual(done['usage'], {'inputTokens': 11, 'outputTokens': 7,
                                         'cacheReadInputTokens': 0,
                                         'cacheCreationInputTokens': 2})
        self.assertEqual(done['result']['usage'],
                         {'input_tokens': 11, 'output_tokens': 7,
                          'cache_read_input_tokens': 0,
                          'cache_creation_input_tokens': 2})
        stored = service.store.get_job(OWNER, done['id'])
        self.assertEqual(stored['providerRequestId'], 'req_provider_123')
        self.assertEqual(done['providerRequestId'], 'req_provider_123')
        self.assertNotIn('failure', done)
        self.assertIn('completedAt', done)
        names = [artifact['name'] for artifact in done['artifacts']]
        self.assertEqual(names, ['extracted.json', 'evidence.json', 'review.json'])
        review = next(a for a in done['artifacts'] if a['name'] == 'review.json')
        meta, data = service.get_artifact(OWNER, done['id'], review['id'])
        self.assertEqual(meta, review)
        self.assertEqual(hashlib.sha256(data).hexdigest(), review['sha256'])
        self.assertEqual(json.loads(data), done['result'])
        self.assertEqual(done['result']['sourceHash'], runner.calls[0]['sourceHash'])
        self.assertEqual(len(runner.calls), 1)

        extracted = next(a for a in done['artifacts'] if a['name'] == 'extracted.json')
        _, extracted_bytes = service.get_artifact(OWNER, done['id'], extracted['id'])
        document = json.loads(extracted_bytes)
        self.assertEqual(document['revision'], upload['sha256'])
        self.assertTrue(document['segments'])
        self.assertTrue(document['coverage']['complete'])

        cancelled = service.cancel_job(OWNER, done['id'])
        self.assertEqual(cancelled['state'], 'completed')

    def test_long_prompt_uses_runtime_cap_not_legacy_8000(self):
        runner = FakeRunner()
        service = self.service(runner)
        upload = self.upload(service)
        snapshot, _ = service.submit_job(self.body(
            upload, job_id='job-long-prompt', key='idem-long-prompt',
            request_hash='hash-long-prompt', prompt='x' * 9000))
        done = wait_state(service, OWNER, snapshot['id'], {'completed'})
        self.assertEqual(done['state'], 'completed')
        self.assertEqual(len(runner.calls[0]['harness']['instructions']), 9000)

    def test_duplicate_submit_runs_runner_once(self):
        runner = FakeRunner()
        service = self.service(runner)
        upload = self.upload(service)
        first, replayed = service.submit_job(self.body(upload))
        self.assertFalse(replayed)
        second, replayed = service.submit_job(
            self.body(upload, job_id='job-00000002', key='idem-key-0001',
                      request_hash='hash-0001'))
        self.assertTrue(replayed)
        self.assertEqual(second['id'], first['id'])
        wait_state(service, OWNER, first['id'])
        self.assertEqual(len(runner.calls), 1)
        with self.assertRaises(ServiceError) as conflict:
            service.submit_job(self.body(upload, job_id='job-00000003',
                                         key='idem-key-0001',
                                         request_hash='hash-different'))
        self.assertEqual(conflict.exception.code, 'idempotency_conflict')
        self.assertEqual(conflict.exception.status, 409)

    def test_completed_job_persists_across_restart(self):
        runner = FakeRunner()
        service = self.service(runner)
        upload = self.upload(service)
        snapshot, _ = service.submit_job(self.body(upload))
        done = wait_state(service, OWNER, snapshot['id'], {'completed'})
        service.close()
        second_runner = FakeRunner()
        restarted = RuntimeService(self.config(), review_runner=second_runner)
        self.addCleanup(restarted.close)
        self.assertEqual(restarted.recovered, 0)
        persisted = restarted.get_job(OWNER, snapshot['id'])
        self.assertEqual(persisted['state'], 'completed')
        self.assertEqual(persisted['result'], done['result'])
        self.assertEqual(persisted['usage'], done['usage'])
        self.assertEqual(persisted['artifacts'], done['artifacts'])
        self.assertEqual(second_runner.calls, [])

    def test_cancel_before_worker_start_does_not_call_engine(self):
        runner = FakeRunner(block=True)
        service = self.service(runner, max_concurrency=1)
        upload = self.upload(service)
        first, _ = service.submit_job(self.body(upload, job_id='job-00000011',
                                                prompt='FIRST job prompt.',
                                                key='idem-first-01'))
        self.assertTrue(runner.started.wait(5))
        second, _ = service.submit_job(self.body(upload, job_id='job-00000012',
                                                 prompt='SECOND job prompt.',
                                                 key='idem-second-1'))
        wait_for(lambda: service.get_job(OWNER, second['id'])['state'] == 'queued')
        cancelled = service.cancel_job(OWNER, second['id'])
        self.assertEqual(cancelled['state'], 'cancelling')
        runner.release.set()
        wait_state(service, OWNER, first['id'], {'completed'})
        wait_state(service, OWNER, second['id'], {'cancelled'})
        self.assertEqual([call['harness']['instructions'] for call in runner.calls],
                         ['FIRST job prompt.'])

    def test_cancel_during_blocked_run_discards_result(self):
        runner = FakeRunner(block=True)
        service = self.service(runner)
        upload = self.upload(service)
        snapshot, _ = service.submit_job(self.body(upload))
        self.assertTrue(runner.started.wait(5))
        running = service.get_job(OWNER, snapshot['id'])
        self.assertEqual(running['state'], 'running')
        self.assertEqual(running['progress']['phase'], 'analyzing')
        cancel = service.cancel_job(OWNER, snapshot['id'])
        self.assertEqual(cancel['state'], 'cancelling')
        runner.release.set()
        done = wait_state(service, OWNER, snapshot['id'], {'cancelled'})
        self.assertNotIn('result', done)
        self.assertNotIn('review.json', [a['name'] for a in done['artifacts']])
        self.assertEqual(len(runner.calls), 1)
        self.assertEqual(done['progress']['phase'], 'cancelled')

    def test_restart_recovery_marks_interrupted_without_replay(self):
        store = Store(self.state_dir)
        for number, state in enumerate(('queued', 'running', 'cancelling') * 2, start=1):
            job_id = 'job-recover-%04d' % number
            store.create_job(
                owner_id=OWNER,
                job_id=job_id,
                idempotency_key='idem-recover-%04d' % number,
                request_hash='hash-recover-%04d' % number,
                role='blue', model=MODEL if number <= 3 else 'gemini-4-neon-high',
                effort='high', provider='anthropic' if number <= 3 else 'agy-cli',
                progress={'completedCalls': 0, 'requiredCalls': 12, 'phase': 'queued'})
            if state != 'queued':
                store.transition(OWNER, job_id, ('queued',), state)
        runner = FakeRunner()
        service = RuntimeService(self.config(), store=store, review_runner=runner)
        self.addCleanup(service.close)
        self.assertEqual(service.recovered, 6)
        for number in range(1, 7):
            job = service.get_job(OWNER, 'job-recover-%04d' % number)
            self.assertEqual(job['state'], 'interrupted')
            self.assertEqual(job['failure']['code'], 'runtime_restarted')
            self.assertEqual(job['failure']['retryable'], number in (4, 5))
        self.assertEqual(runner.calls, [])
        self.assertEqual(service.submit_job(self.body(
            self.upload(service), job_id='job-after-restart', key='idem-after-01'))[1],
            False)

    def test_reopening_store_preserves_existing_artifact_and_accepts_gemini_jobs(self):
        original = Store(self.state_dir)
        def create(store, key, model, provider):
            return store.create_job(
                owner_id=OWNER, job_id=key, idempotency_key=key, request_hash=key,
                role='blue', model=model, effort='high', provider=provider,
                progress={'completedCalls': 0, 'requiredCalls': 1, 'phase': 'queued'},
            )[0]
        existing = create(original, 'old-review', MODEL, 'anthropic')
        data = b'{"findings":[]}'
        artifact = original.add_artifact(OWNER, existing['id'], 'review.json', 'application/json', data)
        reopened = Store(self.state_dir)
        new = create(reopened, 'local-review', 'gemini-4-neon', 'agy-cli')
        self.assertEqual(new['provider'], 'agy-cli')
        self.assertEqual(reopened.get_job(OWNER, existing['id'])['provider'], 'anthropic')
        self.assertEqual(reopened.get_artifact(OWNER, existing['id'], artifact['id'])[1], data)

    def test_owner_isolation_for_upload_job_cancel_and_artifact(self):
        runner = FakeRunner()
        service = self.service(runner)
        upload = self.upload(service)
        with self.assertRaises(ServiceError) as foreign_upload:
            service.submit_job(self.body(upload, owner=OTHER, job_id='job-foreign-01',
                                         key='idem-foreign-1'))
        self.assertEqual(foreign_upload.exception.code, 'not_found')
        with self.assertRaises(StoreNotFound):
            service.store.get_upload(OTHER, upload['id'])

        snapshot, _ = service.submit_job(self.body(upload))
        done = wait_state(service, OWNER, snapshot['id'])
        artifact = done['artifacts'][0]
        for call in (
            lambda: service.get_job(OTHER, snapshot['id']),
            lambda: service.cancel_job(OTHER, snapshot['id']),
            lambda: service.get_artifact(OTHER, snapshot['id'], artifact['id']),
        ):
            with self.assertRaises(ServiceError) as error:
                call()
            self.assertEqual(error.exception.code, 'not_found')
            self.assertEqual(error.exception.status, 404)

    def test_engine_failure_is_reported_without_completion(self):
        runner = FakeRunner(result_factory=lambda data: None)
        service = self.service(runner)
        snapshot, _ = service.submit_job(self.body(self.upload(service)))
        done = wait_state(service, OWNER, snapshot['id'], {'failed', 'completed'})
        self.assertEqual(done['state'], 'failed')
        self.assertEqual(done['failure']['code'], 'invalid_output')
        self.assertNotIn('result', done)
        self.assertFalse(any(a['name'] == 'review.json' for a in done['artifacts']))
        self.assertEqual(done['progress']['phase'], 'failed')

    def test_usage_and_request_id_only_copy_returned_values(self):
        def factory(data):
            return {
                'schema': data['schema'],
                'revision': data['revision'],
                'sourceHash': data['sourceHash'],
                'status': 'ok',
                'candidates': [],
                'usage': {'input_tokens': 5},
            }
        runner = FakeRunner(result_factory=factory)
        service = self.service(runner)
        snapshot, _ = service.submit_job(self.body(self.upload(service)))
        done = wait_state(service, OWNER, snapshot['id'], {'completed'})
        self.assertEqual(done['usage'], {'inputTokens': 5})
        stored = service.store.get_job(OWNER, done['id'])
        self.assertIsNone(stored['providerRequestId'])
        self.assertNotIn('failure', done)

    def test_missing_provider_usage_omits_usage_instead_of_zeros(self):
        def factory(data):
            return {
                'schema': data['schema'],
                'revision': data['revision'],
                'sourceHash': data['sourceHash'],
                'status': 'ok',
                'candidates': [],
            }
        runner = FakeRunner(result_factory=factory)
        service = self.service(runner)
        snapshot, _ = service.submit_job(self.body(self.upload(service)))
        done = wait_state(service, OWNER, snapshot['id'], {'completed'})
        self.assertNotIn('usage', done)
        self.assertNotIn('providerRequestId', done)
        stored = service.store.get_job(OWNER, done['id'])
        self.assertIsNone(stored['usage'])
        self.assertIsNone(stored['providerRequestId'])

    def test_progress_is_persisted_while_engine_runs(self):
        runner = FakeRunner(block=True)
        service = self.service(runner)
        snapshot, _ = service.submit_job(self.body(self.upload(service)))
        self.assertTrue(runner.started.wait(5))
        progress = service.get_job(OWNER, snapshot['id'])['progress']
        self.assertEqual(progress, {'completedCalls': 0, 'requiredCalls': 12,
                                    'phase': 'analyzing'})
        runner.release.set()
        wait_state(service, OWNER, snapshot['id'], {'completed'})


class PdfIntakeTests(BaseRuntimeTest):
    def test_extraction_segments_hash_and_reading_order(self):
        data = synthetic_pdf([['First block alpha.', 'Second block beta.'],
                              ['Third block gamma.']])
        extraction = extract_pdf(data)
        self.assertEqual([s['id'] for s in extraction['segments']],
                         ['p1-b1', 'p1-b2', 'p2-b1'])
        self.assertEqual([s['label'] for s in extraction['segments']],
                         ['page 1', 'page 1', 'page 2'])
        self.assertEqual(extraction['segments'][0]['text'], 'First block alpha.')
        joined = '\n\n'.join(s['text'] for s in extraction['segments'])
        self.assertEqual(extraction['sourceHash'],
                         hashlib.sha256(joined.encode('utf-8')).hexdigest())
        self.assertEqual(extraction['pageCount'], 2)
        self.assertEqual(extraction['blockCount'], 3)

    def test_unmapped_glyph_preserves_offsets_and_segment_hash(self):
        blocks = [(0, 0, 1, 1, text, i, 0) for i, text in enumerate(['x\0y', '\0', 'tail'])]
        with patch.object(pymupdf.Page, 'get_text', return_value=blocks):
            result = extract_pdf(synthetic_pdf([['placeholder']]))
        self.assertEqual([(s['id'], s['text']) for s in result['segments']],
                         [('p1-b1', 'x\ufffdy'), ('p1-b2', '\ufffd'), ('p1-b3', 'tail')])
        expected = 'x\ufffdy\n\n\ufffd\n\ntail'
        self.assertEqual(result['sourceHash'], hashlib.sha256(expected.encode()).hexdigest())
        self.assertEqual(result['characters'], len(expected))

    def test_empty_pdf_is_rejected(self):
        document = pymupdf.open()
        document.new_page()
        data = document.tobytes()
        document.close()
        with self.assertRaises(PdfInputError) as error:
            extract_pdf(data)
        self.assertEqual(error.exception.code, 'pdf_empty_text')

    def test_encrypted_pdf_is_rejected(self):
        document = pymupdf.open()
        page = document.new_page()
        page.insert_text((72, 72), 'secret text', fontsize=11)
        data = document.tobytes(encryption=pymupdf.PDF_ENCRYPT_AES_256,
                                owner_pw='owner', user_pw='user')
        document.close()
        with self.assertRaises(PdfInputError) as error:
            extract_pdf(data)
        self.assertEqual(error.exception.code, 'pdf_encrypted')

    def test_corrupt_and_oversized_extraction_are_rejected(self):
        with self.assertRaises(PdfInputError) as corrupt:
            extract_pdf(b'not a pdf')
        self.assertEqual(corrupt.exception.code, 'pdf_corrupt')
        data = synthetic_pdf([['A reasonably long line of text.']])
        with self.assertRaises(PdfInputError) as oversized:
            extract_pdf(data, max_chars=10)
        self.assertEqual(oversized.exception.code, 'pdf_too_large')

    def test_non_pdf_job_fails_with_fixed_code(self):
        runner = FakeRunner()
        service = self.service(runner)
        upload, _ = service.create_upload(OWNER, 'notes.txt', 'text/plain',
                                          b'plain text is not a PDF')
        snapshot, _ = service.submit_job(self.body(upload, role='blue',
                                                   job_id='job-text-0001',
                                                   key='idem-text-01'))
        done = wait_state(service, OWNER, snapshot['id'], {'failed'})
        self.assertEqual(done['failure']['code'], 'unsupported_media_type')
        self.assertEqual(runner.calls, [])


class UploadTests(BaseRuntimeTest):
    def test_empty_oversized_and_unsupported_uploads_are_rejected(self):
        service = self.service(FakeRunner(), max_upload_bytes=64)
        with self.assertRaises(ServiceError) as empty:
            service.create_upload(OWNER, 'a.pdf', 'application/pdf', b'')
        self.assertEqual((empty.exception.code, empty.exception.status),
                         ('upload_empty', 400))
        with self.assertRaises(ServiceError) as large:
            service.create_upload(OWNER, 'a.pdf', 'application/pdf', b'x' * 65)
        self.assertEqual((large.exception.code, large.exception.status),
                         ('payload_too_large', 413))
        with self.assertRaises(ServiceError) as mime:
            service.create_upload(OWNER, 'a.exe', 'application/x-msdownload', b'x')
        self.assertEqual((mime.exception.code, mime.exception.status),
                         ('unsupported_media_type', 415))

    def test_content_addressed_dedup_is_per_owner(self):
        service = self.service(FakeRunner())
        data = synthetic_pdf([['Deduplicated content.']])
        first, created = service.create_upload(OWNER, 'one.pdf', 'application/pdf', data)
        self.assertTrue(created)
        self.assertFalse(first['deduplicated'])
        second, created = service.create_upload(OWNER, 'two.pdf', 'application/pdf', data)
        self.assertFalse(created)
        self.assertTrue(second['deduplicated'])
        self.assertEqual(first['id'], second['id'])
        third, created = service.create_upload(OTHER, 'one.pdf', 'application/pdf', data)
        self.assertTrue(created)
        self.assertNotEqual(first['id'], third['id'])
        self.assertEqual(first['sha256'], third['sha256'])


class EnvelopeTests(unittest.TestCase):
    def test_hosted_red_and_blue_envelopes(self):
        segments = [{'id': 'p1-b1', 'label': 'page 1', 'text': 'Exact text.'}]
        red = build_review_envelope(
            'red', revision='a' * 64, request_id='job-00000001',
            source_hash='b' * 64, segments=segments, prompt='Review.', model=MODEL,
            effort='high', max_calls=12)
        self.assertEqual(red['schema'], 'falsify.document-red.v1')
        self.assertTrue(red['consent'])
        self.assertEqual(red['level'], 4)
        self.assertEqual(red['maxCalls'], 12)
        self.assertEqual(red['requestId'], 'job-00000001')
        self.assertEqual(red['sourceHash'], 'b' * 64)
        self.assertEqual(red['segments'], segments)
        self.assertEqual(red['harness'], build_harness('red', 'Review.', 12, MODEL, 'high'))
        self.assertEqual((red['harness']['id'], red['harness']['name']),
                         ('hosted-anthropic', 'Hosted Anthropic'))
        openai = build_harness('red', 'Review.', 4, 'gpt-5', 'medium')
        self.assertEqual((openai['id'], openai['name'], openai['adapter']['model']),
                         ('hosted-openai', 'Hosted OpenAI', 'gpt-5'))
        self.assertEqual(red['harness']['adapter'],
                         {'type': 'hosted', 'model': MODEL, 'effort': 'high'})
        self.assertEqual(set(red['harness']),
                         {'schema', 'id', 'name', 'version', 'role', 'instructions',
                          'maxCalls', 'adapter'})

        attack = build_review_envelope(
            'red', revision='a' * 64, request_id='job-00000002',
            source_hash='b' * 64, segments=segments, prompt='Review.', model=MODEL,
            effort='high', max_calls=12, attack_types=['contradiction'])
        self.assertEqual(attack['attackTypes'], ['contradiction'])
        self.assertNotIn('level', attack)

        blue = build_review_envelope(
            'blue', revision='a' * 64, request_id='job-00000003',
            source_hash='b' * 64, segments=segments, prompt='Review.', model=MODEL,
            effort='high', max_calls=6)
        self.assertEqual(blue['schema'], 'falsify.document-blue.v1')
        self.assertTrue(blue['consent'])
        self.assertEqual(blue['maxCalls'], 6)
        self.assertEqual(blue['harness']['role'], 'blue')
        for envelope in (red, blue):
            self.assertNotIn('url', json.dumps(envelope))
            self.assertNotIn('executable', json.dumps(envelope))
            self.assertNotIn('apiKey', json.dumps(envelope))


class EditTests(BaseRuntimeTest):
    def test_valid_edit_adds_edited_pdf_only_when_requested(self):
        runner = FakeRunner()
        service = self.service(runner)
        upload = self.upload(service, data=synthetic_pdf(
            [['The trial was positive.']]))
        snapshot, _ = service.submit_job(self.body(
            upload, job_id='job-edit-0001', key='idem-edit-01',
            edits=[{'pageIndex': 0, 'before': 'was',
                    'after': 'is'}]))
        done = wait_state(service, OWNER, snapshot['id'], {'completed', 'failed'})
        self.assertEqual(done['state'], 'completed')
        names = [artifact['name'] for artifact in done['artifacts']]
        self.assertIn('review.json', names)
        self.assertIn('edited.pdf', names)
        edited = next(a for a in done['artifacts'] if a['name'] == 'edited.pdf')
        _, data = service.get_artifact(OWNER, done['id'], edited['id'])
        self.assertTrue(data.startswith(b'%PDF-'))
        self.assertEqual(hashlib.sha256(data).hexdigest(), edited['sha256'])

    def test_invalid_edit_preserves_review_json_and_fails(self):
        runner = FakeRunner()
        service = self.service(runner)
        upload = self.upload(service, data=synthetic_pdf(
            [['The trial reported 12 events in total.']]))
        snapshot, _ = service.submit_job(self.body(
            upload, edits=[{'pageIndex': 0, 'before': 'text that is absent',
                            'after': 'replacement'}]))
        done = wait_state(service, OWNER, snapshot['id'], {'failed'})
        self.assertEqual(done['failure']['code'], 'edit_invalid')
        self.assertEqual(done['failure']['requestId'], 'req_provider_123')
        self.assertFalse(done['failure']['retryable'])
        names = [artifact['name'] for artifact in done['artifacts']]
        self.assertIn('review.json', names)
        self.assertIn('extracted.json', names)
        self.assertNotIn('edited.pdf', names)
        review = next(a for a in done['artifacts'] if a['name'] == 'review.json')
        _, data = service.get_artifact(OWNER, done['id'], review['id'])
        self.assertEqual(json.loads(data), done['result'])


class HttpTests(BaseRuntimeTest):
    def test_v5_archive_optional_sensor_and_visual_counts(self):
        base = Store._observed({}, {}, {})
        self.assertEqual(len(base), 14)
        for v in (0, -1, 1.5, '1', True):
            self.assertEqual(Store._observed({}, dict(highDpi=v, panelCrops=v),
                dict(rwSnapshotHits=v, claimGroundings=v, fullTextGrounded=v), dict(vectorCharts=v)), base)
        store = Store(self.state_dir)
        result = dict(coverage=dict(visual=dict(highDpi=1, panelCrops=2)), sensorSummary=dict(
            vectorCharts=3, oracle=dict(rwSnapshotHits=4, claimGroundings=5, fullTextGrounded=6)))
        job = dict(id='metrics', created_at='2026-01-01', completed_at='2026-01-02', upload_sha256='hash',
                   model='model', effort='high', use_evidence=1, usage=None, result=json.dumps(result))
        with store._write() as conn:
            self.assertEqual(conn.execute('PRAGMA user_version').fetchone()[0], 7)
            Store._archive(conn, job, {})
        observed = store.get_public_archive_run('metrics', 'hash')['observed']
        self.assertEqual(observed, dict(base, visualHighDpi=1, visualPanels=2, vectorCharts=3,
                                        oracleRwHits=4, oracleClaimGroundings=5, oracleFullText=6))

    def test_archive_migrates_v3_and_survives_retention(self):
        store = Store(self.state_dir)
        upload, _ = store.put_upload(OWNER, 'private.pdf', 'application/pdf', b'pdf')
        result = dict(harness=dict(id='blue', maxCalls=7, instructions=' a\r\nb '), harnessHash='private',
                      coverage=dict(complete=True, calls=4, chunks=['x'], textBatches=3,
                                    verifyPass=dict(applied=True, crossFamily=True, zeroDropRestored=2),
                                    visual=dict(requested=True, attached=2)), findings=[{}],
                      sensorSummary=dict(oracle=dict(enabled=False, mismatches=0)), zeroDropSummary=dict(private=1))
        with store._write() as conn:
            conn.execute('DROP TABLE archive_runs')
            conn.execute('PRAGMA user_version=3')
            conn.execute("UPDATE schema_meta SET value='3' WHERE key='version'")
            conn.executemany("""INSERT INTO jobs(id, owner_id, idempotency_key, request_hash, role, state,
                progress, model, effort, provider, upload_id, created_at, updated_at, completed_at, result)
                VALUES (?, ?, ?, 'hash', ?, 'completed', '{}', 'model', 'high', 'cli', ?,
                '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:01.250Z', '2026-01-01T00:00:01.250Z', ?)""",
                [(str(i), OTHER if i == 48 else OWNER, str(i), 'red' if i == 47 else 'blue',
                  upload['id'], json.dumps(result)) for i in range(49)])
        migrated = Store(self.state_dir)
        with migrated._read() as conn:
            self.assertEqual(conn.execute('PRAGMA user_version').fetchone()[0], 7)
            self.assertEqual(conn.execute("SELECT value FROM schema_meta WHERE key='version'").fetchone()[0], '7')
            self.assertEqual(conn.execute('PRAGMA foreign_key_list(archive_runs)').fetchall(), [])
        runs = migrated.list_archive_runs()
        self.assertEqual(len(runs['items']), 47)
        first = runs['items'][0]
        self.assertEqual((first['durationSec'], first['engineVersion'], first['maxCalls']), (1.25, '', 7))
        self.assertEqual((first['twoPassReq'], first['useVisualReq'], first['externalOracleReq']), (True, True, False))
        self.assertEqual((first['teamUpReq'], first['codeVerifyReq']), (False, False))
        self.assertEqual(first['observed'], dict(teamUpApplied=None, teamUpHeterogeneous=None,
                                                codeVerifyApplied=None, codeVerifyConfirmed=None,
                                                codeVerifyConsistent=None, complete=True, calls=4, chunks=3, verifyPassApplied=True,
                                                verifyPassCrossFamily=True, zeroDropRestored=2,
                                                visualAttached=2, oracleEnabled=False, oracleMismatches=0))
        salt = (self.state_dir / '.archive_salt').read_bytes()
        self.assertEqual(len(salt), 32)
        for field, digest, prefix, length in [('paperSlot', upload['sha256'], 'p_', 16),
                                               ('promptSlot', hashlib.sha256(b'a\nb').hexdigest(), 'pr_', 12)]:
            self.assertEqual(first[field], prefix + hmac.new(salt, digest.encode(), 'sha256').hexdigest()[:length])
        self.assertEqual(migrated.prune_jobs(retention_seconds=1, now=2000000000), 49)
        self.assertEqual(Store(self.state_dir).list_archive_runs(), runs)
        self.assertEqual(migrated.list_ungraded_live_blue_jobs(), [])

    def test_v4_archive_preserves_graded_rows_and_salt_on_upgrade_and_reopen(self):
        store = Store(self.state_dir)
        salt = (self.state_dir / '.archive_salt').read_bytes()
        with store._write() as conn:
            for column in ('team_up_req', 'code_verify_req', 'owner_id', 'scoreable', 'findings_json', 'grade_history_json',
                           'refuted_json'):
                conn.execute(f'ALTER TABLE archive_runs DROP COLUMN {column}')
            conn.execute('PRAGMA user_version=4')
            conn.execute("UPDATE schema_meta SET value='4' WHERE key='version'")
            conn.executemany("""INSERT INTO archive_runs(archive_id, job_id, created_at, completed_at,
                paper_hash, model, effort, grade_json, observed_json)
                VALUES (?, ?, '2026-01-01', '2026-01-02', ?, 'model', 'high', ?, '{}')""",
                [(f'archive-{i}', f'job-{i}', f'paper-{i}', json.dumps(dict(T=i))) for i in range(47)])
            rows = [tuple(row) for row in conn.execute('SELECT * FROM archive_runs ORDER BY archive_id')]
        with patch.object(Store, '_backfill_archive_runs') as backfill:
            for _ in range(2):
                migrated = Store(self.state_dir)
                with migrated._read() as conn:
                    self.assertEqual(conn.execute('PRAGMA user_version').fetchone()[0], 7)
                    self.assertEqual(conn.execute("SELECT value FROM schema_meta WHERE key='version'").fetchone()[0], '7')
                    actual = [tuple(row) for row in conn.execute('SELECT * FROM archive_runs ORDER BY archive_id')]
                    self.assertEqual(actual, [row + (None, None, '', None, None, None, None) for row in rows])
                self.assertEqual((self.state_dir / '.archive_salt').read_bytes(), salt)
                items = migrated.list_archive_runs()['items']
                self.assertEqual(len(items), 47)
                self.assertTrue(all(r['teamUpReq'] is None and r['codeVerifyReq'] is None for r in items))
            backfill.assert_not_called()

    def test_v5_migration_rescues_live_findings_and_leaves_other_rows_alone(self):
        store = Store(self.state_dir)
        salt = (self.state_dir / '.archive_salt').read_bytes()
        upload, _ = store.put_upload(OWNER, 'private.pdf', 'application/pdf', b'pdf')
        finding = dict(id='F1', quote='q' * 5000, rationale='why', quoteStatus='s' * 40,
                       codeVerification=dict(status='confirmed', computed=0, reported=None, extra='x'))
        for job, status in [('live', 'ok'), ('abstained', 'abstain')]:
            store.create_job(owner_id=OWNER, job_id=job, idempotency_key=job, request_hash=job, role='blue', model='m',
                             effort='high', provider='cli', progress={}, upload_id=upload['id'])
            store.transition(OWNER, job, ['queued'], 'running')
            store.complete_job(OWNER, job, result=dict(findings=[finding], refutedCandidates=[finding], status=status),
                               result_bytes=b'{}', usage=None, archive_meta={})
        with store._write() as conn:
            conn.execute("""INSERT INTO archive_runs(archive_id, job_id, created_at, completed_at, paper_hash, model,
                effort, grade_json, graded_at) VALUES ('a', 'pruned', '2026-01-01', '2026-01-02', 'paper', 'm', 'high',
                '{"T":1}', '2026-01-03')""")
            for column in ('owner_id', 'scoreable', 'findings_json', 'grade_history_json',
                           'refuted_json'):
                conn.execute(f'ALTER TABLE archive_runs DROP COLUMN {column}')
            conn.execute('PRAGMA user_version=5')
            conn.execute("UPDATE schema_meta SET value='5' WHERE key='version'")
            before = {row['job_id']: tuple(row) for row in conn.execute('SELECT * FROM archive_runs')}
        for _ in range(2):
            store = Store(self.state_dir)
            with store._read() as conn:
                self.assertEqual(conn.execute('PRAGMA user_version').fetchone()[0], 7)
                rows = {row['job_id']: tuple(row) for row in conn.execute('SELECT * FROM archive_runs')}
            self.assertEqual({job: row[:-5] for job, row in rows.items()}, before)
            self.assertEqual(rows['pruned'][-5:], ('', None, None, None, None))
            self.assertEqual([rows[job][-5:-3] for job in ('live', 'abstained')], [(OWNER, 1), (OWNER, 0)])
        self.assertEqual((self.state_dir / '.archive_salt').read_bytes(), salt)
        self.assertEqual(store.prune_jobs(retention_seconds=1, now=time.time() + 60), 2)
        source = store.get_grade_source('live', upload['sha256'], allowed_owners={OWNER})
        self.assertEqual((source['kind'], source['scoreable']), ('archived', True))
        kept = source['findings'][0]
        self.assertEqual((kept['quote'], kept['quoteStatus']), (finding['quote'], finding['quoteStatus']))
        self.assertEqual(kept['codeVerification'], dict(status='confirmed', computed=0))
        self.assertIsNone(store.get_grade_source('live', upload['sha256'], allowed_owners={OTHER}))
        self.assertIsNone(store.get_grade_source('pruned', 'paper'))
        self.assertEqual(store.get_archived_refuted_candidates('live', upload['sha256'], {OWNER}), [finding])

    def test_v6_migration_only_adds_refuted_candidates_of_live_jobs(self):
        store = Store(self.state_dir)
        upload, _ = store.put_upload(OWNER, 'private.pdf', 'application/pdf', b'pdf')
        refuted = [dict(id='F1', quote='q', refutation=dict(status='auto_refuted_candidate', reason='반박'))]
        for job, extra in [('live', dict(refutedCandidates=refuted)), ('plain', {}), ('pruned', {})]:
            store.create_job(owner_id=OWNER, job_id=job, idempotency_key=job, request_hash=job, role='blue', model='m',
                             effort='high', provider='cli', progress={}, upload_id=upload['id'])
            store.transition(OWNER, job, ['queued'], 'running')
            store.complete_job(OWNER, job, result=dict(findings=[dict(id='F1', quote='q')], status='ok', **extra),
                               result_bytes=b'{}', usage=None, archive_meta={})
        with store._write() as conn:
            conn.execute("DELETE FROM jobs WHERE id='pruned'")
            conn.execute("""UPDATE archive_runs SET owner_id='kept-owner', scoreable=0, findings_json='["kept"]',
                grade_json='{"T":1}', grade_history_json='["old"]'""")
            conn.execute('ALTER TABLE archive_runs DROP COLUMN refuted_json')
            conn.execute('PRAGMA user_version=6')
            conn.execute("UPDATE schema_meta SET value='6' WHERE key='version'")
            before = {row['job_id']: tuple(row) for row in conn.execute('SELECT * FROM archive_runs')}
        for _ in range(2):
            store = Store(self.state_dir)
            with store._read() as conn:
                self.assertEqual(conn.execute('PRAGMA user_version').fetchone()[0], 7)
                rows = {row['job_id']: tuple(row) for row in conn.execute('SELECT * FROM archive_runs')}
            self.assertEqual({job: row[:-1] for job, row in rows.items()}, before)
            self.assertEqual({job: row[-1] and json.loads(row[-1]) for job, row in rows.items()},
                             dict(live=refuted, plain=None, pruned=None))

    def test_refuted_candidates_are_private_and_bound_to_paper_and_owner(self):
        store = Store(self.state_dir)
        upload, _ = store.put_upload(OWNER, 'private.pdf', 'application/pdf', b'pdf')
        refuted = [dict(id='F1', refutation=dict(refuteQuote='private quote'))]
        for job in ('job', 'unowned'):
            store.create_job(owner_id=OWNER, job_id=job, idempotency_key=job, request_hash=job, role='blue', model='m',
                             effort='high', provider='cli', progress={}, upload_id=upload['id'])
            store.transition(OWNER, job, ['queued'], 'running')
            store.complete_job(OWNER, job, result=dict(findings=[], refutedCandidates=refuted, status='ok'),
                               result_bytes=b'{}', usage=None, archive_meta={})
        get, paper = store.get_archived_refuted_candidates, upload['sha256']
        for pruned in (False, True):
            if pruned:
                self.assertEqual(store.prune_jobs(retention_seconds=1, now=time.time() + 60), 2)
            self.assertEqual(get('job', paper), refuted)
            self.assertEqual(get('job', paper, {OWNER}), refuted)
            self.assertIsNone(get('job', paper, {OTHER}))
            self.assertIsNone(get('job', paper, set()))
            self.assertIsNone(get('job', '0' * 64, {OWNER}))
            self.assertIsNone(get('missing', paper))
            public = json.dumps([store.list_archive_runs(), store.get_public_archive_run('job', paper)])
            self.assertNotIn('efuted', public)
            self.assertNotIn('private quote', public)
        with store._write() as conn:
            conn.execute("UPDATE archive_runs SET owner_id='' WHERE job_id='unowned'")
        self.assertIsNone(get('unowned', paper, {'', OWNER}))
        self.assertEqual(get('unowned', paper), refuted)

    def test_archive_team_and_verification_requests_and_observations(self):
        store = Store(self.state_dir)
        coverage = dict(teamUp=dict(applied=True, heterogeneous=False),
                        codeVerify=dict(applied=True, confirmed=0, consistent=3))
        job = dict(created_at='2026-01-01', completed_at='2026-01-02', upload_sha256='hash',
                   model='model', effort='high', use_evidence=1, usage=None, result=json.dumps(dict(coverage=coverage)))
        with store._write() as conn:
            Store._archive(conn, dict(job, id='fallback'), {})
            Store._archive(conn, dict(job, id='explicit'), dict(team_up_req=False, code_verify_req=False))
        for key, requested in [('fallback', True), ('explicit', False)]:
            run = store.get_public_archive_run(key, 'hash')
            self.assertEqual((run['teamUpReq'], run['codeVerifyReq']), (requested, requested))
            observed = run['observed']
            self.assertEqual([observed[k] for k in ('teamUpApplied', 'teamUpHeterogeneous', 'codeVerifyApplied',
                                                     'codeVerifyConfirmed', 'codeVerifyConsistent')], [True, False, True, 0, 3])

    def test_grade_attaches_public_run_after_persisting_metrics(self):
        service = self.service(FakeRunner())
        owner, job = 'atl:owner', '11111111-1111-4111-8111-111111111111'
        upload = self.upload(service, owner=owner)
        service.submit_job(self.body(upload, owner=owner, job_id=job, role='blue', useEvidence=False))
        self.assertEqual(wait_state(service, owner, job)['state'], 'completed')
        _, port = self._serve(service)
        payload = dict(jobId=job, fileHash=upload['sha256'], callerOwnerId=owner,
                       answerKey={'cleanControl': True, 'defects': []})
        with patch('hosted_runtime.grade_service.grade_findings',
                   return_value={'model': 'test-judge', 'items': [], 'excludedMatches': [], 'cleanControl': True}):
            status, _, data = self._request(port, 'POST', '/internal/v1/grade', body=json.dumps(payload),
                                            content_type='application/json')
        self.assertEqual(status, 200, data)
        run = json.loads(data)['archiveRun']
        self.assertEqual(run, service.store.list_archive_runs()['items'][0])
        self.assertEqual(run['grade']['findingCount'], 0)
        self.assertIsNone(service.store.get_public_archive_run(job, '0' * 64))
        self.assertNotIn(upload['sha256'], json.dumps(run))

    def test_archive_public_cursor_and_live_blue_metadata(self):
        with patch.dict(os.environ, {'HOSTED_AI_RELEASE_ID': 'release-a'}):
            service = self.service(FakeRunner())
        upload = self.upload(service)
        for i, role in enumerate(['blue', 'blue', 'blue', 'red']):
            job = self.body(upload, role=role, job_id=f'archive-{i}', key=f'archive-key-{i}', useEvidence=False)
            service.submit_job(job)
            self.assertEqual(wait_state(service, OWNER, job['jobId'])['state'], 'completed')
        with service.store._write() as conn:
            conn.execute("UPDATE archive_runs SET completed_at='2026-01-02T03:04:05.678Z'")
        _, port = self._serve(service)
        path = '/internal/v1/archive'
        status, _, data = self._request(port, 'GET', path + '?limit=2')
        self.assertEqual(status, 200)
        page = json.loads(data)
        self.assertEqual(len(page['items']), 2)
        cursor = page['nextBefore']
        self.assertEqual(cursor, '2026-01-02T03:04:05.678Z|' + page['items'][-1]['archiveId'])
        status, _, data = self._request(port, 'GET', path + '?before=' + quote(cursor))
        self.assertEqual(status, 200)
        last = json.loads(data)
        self.assertIsNone(last['nextBefore'])
        items = page['items'] + last['items']
        ids = [row['archiveId'] for row in items]
        self.assertEqual(len(ids), 3)
        self.assertEqual(ids, sorted(set(ids), reverse=True))
        self.assertTrue(items[0]['engineVersion'].endswith('+release-a'))
        self.assertIs(items[0]['useEvidence'], False)
        self.assertIs(items[0]['twoPassReq'], False)
        self.assertEqual(items[0]['usage']['inputTokens'], 11)
        for secret in ('job_id', 'paper_hash', 'prompt_hash', 'harness_hash', 'byDefect', 'week', 'owner_id',
                       'filename', OWNER, upload['sha256'], 'paper.pdf', job['prompt']):
            self.assertNotIn(secret, json.dumps(items))
        for query in ['limit=0', 'limit=101', 'limit=x', 'before=', 'before=bad', 'before=' + cursor[:-1]]:
            self.assertEqual(self._request(port, 'GET', path + '?' + query)[0], 400)

    def test_disconnect_during_reply_does_not_send_a_second_response(self):
        for error in (BrokenPipeError, ConnectionResetError):
            for stage in ('headers', 'body'):
                with self.subTest(error=error, stage=stage):
                    handler = object.__new__(_Handler)
                    handler.close_connection = False
                    handler.command, handler.path = 'GET', '/internal/v1/health'
                    handler._authenticate, handler._owner = Mock(return_value=True), Mock(return_value=OWNER)
                    handler.server = Mock()
                    handler.server.service.health.return_value = {}
                    handler.send_response, handler.send_header = Mock(), Mock()
                    handler.end_headers, handler.wfile = Mock(), Mock()
                    failed = handler.end_headers if stage == 'headers' else handler.wfile.write
                    failed.side_effect = error
                    handler.do_GET()
                    handler.send_response.assert_called_once_with(200)
                    self.assertTrue(handler.close_connection)
                    failed.side_effect = OSError
                    with self.assertRaises(OSError):
                        handler._reply(200, {})

    def _serve(self, service):
        server = create_server(service, '127.0.0.1', 0)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        self.addCleanup(thread.join, 5)
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)
        return server, server.server_address[1]

    def _request(self, port, method, path, *, token=TOKEN, owner=OWNER, body=None,
                 headers=None, content_type=None):
        connection = http.client.HTTPConnection('127.0.0.1', port, timeout=8)
        request_headers = dict(headers or {})
        if token is not None:
            request_headers['X-Falsify-Service-Token'] = token
        if owner is not None:
            request_headers['X-Falsify-Owner-Id'] = owner
        if content_type is not None:
            request_headers['Content-Type'] = content_type
        try:
            connection.request(method, path, body=body, headers=request_headers)
            response = connection.getresponse()
            data = response.read()
            return response.status, dict(response.getheaders()), data
        finally:
            connection.close()

    def test_upload_pruned_between_lookup_and_job_insert_returns_missing_signal(self):
        service = self.service(FakeRunner())
        _, port = self._serve(service)
        body = self.body(self.upload(service))
        create = service.store.create_job

        def prune_then_create(**kwargs):
            service.store.prune_jobs(retention_seconds=1, now=time.time() + 60)
            return create(**kwargs)

        with patch.object(service.store, 'create_job', prune_then_create):
            status, headers, data = self._request(port, 'POST', '/internal/v1/jobs',
                                                  body=json.dumps(body), content_type='application/json')
        self.assertEqual((status, json.loads(data)['error']['code']), (404, 'not_found'))
        self.assertEqual(headers['X-Falsify-Upload-Missing'], '1')

    def test_keep_alive_ends_after_missing_upload(self):
        _, port = self._serve(self.service(FakeRunner()))
        headers = {'X-Falsify-Service-Token': TOKEN, 'X-Falsify-Owner-Id': OWNER,
                   'Content-Type': 'application/json'}
        with closing(http.client.HTTPConnection('127.0.0.1', port, timeout=5)) as conn:
            conn.request('GET', '/internal/v1/health', headers=headers)
            health = conn.getresponse()
            self.assertEqual(health.status, 200)
            self.assertNotEqual(health.getheader('Connection'), 'close')
            health.read()
            sock = conn.sock
            with sock.dup() as peer:
                conn.request('POST', '/internal/v1/jobs', json.dumps(self.body({'id': 'expired'})), headers)
                self.assertIs(conn.sock, sock)
                response = conn.getresponse()
                self.assertEqual(response.status, 404)
                self.assertEqual(response.getheader('Connection'), 'close')
                self.assertEqual(response.getheader('X-Falsify-Upload-Missing'), '1')
                self.assertEqual(json.loads(response.read())['error']['code'], 'not_found')
                self.assertEqual(peer.recv(1), b'')

    def test_other_errors_close_without_missing_upload_signal(self):
        _, port = self._serve(self.service(FakeRunner(), paper_tools=False))
        for method, path, expected, options in (
            ('POST', 'jobs', 401, {'token': None}),
            ('PUT', 'jobs', 405, {}),
            ('POST', 'jobs', 413, {'headers': {'Content-Length': '1048577'}, 'content_type': 'application/json'}),
            ('POST', 'paper', 404, {}),
            ('POST', 'jobz', 404, {}),
            ('GET', 'jobs/missing', 404, {}),
            ('POST', 'jobs/missing/cancel', 404, {}),
        ):
            with self.subTest(method=method, path=path, expected=expected):
                status, headers, _ = self._request(port, method, '/internal/v1/' + path, **options)
                self.assertEqual(status, expected)
                self.assertEqual(headers.get('Connection'), 'close')
                self.assertNotIn('X-Falsify-Upload-Missing', headers)

    def test_service_token_owner_and_fixed_errors(self):
        service = self.service(FakeRunner())
        server, port = self._serve(service)
        status, _, data = self._request(port, 'GET', '/internal/v1/health', token=None)
        self.assertEqual(status, 401)
        self.assertEqual(json.loads(data)['error']['code'], 'unauthorized')
        status, _, _ = self._request(port, 'GET', '/internal/v1/health', token='wrong')
        self.assertEqual(status, 401)
        status, _, _ = self._request(port, 'GET', '/internal/v1/health', owner=None)
        self.assertEqual(status, 401)
        status, _, data = self._request(port, 'GET', '/internal/v1/health')
        self.assertEqual(status, 200)
        health = json.loads(data)
        self.assertEqual(health, {'ok': True, 'provider': 'anthropic',
                                  'providers': ['anthropic'],
                                  'models': [MODEL], 'version': health['version'],
                                  'queue': {'running': 0, 'queued': 0, 'capacity': 2, 'byModel': {}},
                                  'ready': True})
        status, _, _ = self._request(port, 'HEAD', '/internal/v1/health')
        self.assertEqual(status, 405)
        status, _, _ = self._request(port, 'PUT', '/internal/v1/health', body=b'')
        self.assertEqual(status, 405)
        status, _, data = self._request(port, 'GET', '/internal/v1/unknown')
        self.assertEqual(status, 404)
        self.assertEqual(json.loads(data)['error']['code'], 'not_found')

    def test_upload_job_artifact_and_owner_isolation(self):
        runner = FakeRunner()
        service = self.service(runner)
        server, port = self._serve(service)
        pdf = synthetic_pdf([['The hosted report states 4 outcomes.']])
        path = '/internal/v1/uploads?name=%s&mime=application/pdf' % quote('paper.pdf')
        status, _, data = self._request(port, 'POST', path, body=pdf)
        self.assertEqual(status, 201)
        upload = json.loads(data)['upload']
        self.assertFalse(upload['deduplicated'])
        status, _, data = self._request(port, 'POST', path, body=pdf)
        self.assertEqual(status, 200)
        self.assertTrue(json.loads(data)['upload']['deduplicated'])
        self.assertEqual(json.loads(data)['upload']['id'], upload['id'])

        status, _, data = self._request(
            port, 'POST', '/internal/v1/uploads?name=x.pdf&mime=application/pdf',
            body=b'')
        self.assertEqual(status, 400)
        self.assertEqual(json.loads(data)['error']['code'], 'upload_empty')

        body = self.body(upload)
        status, _, data = self._request(
            port, 'POST', '/internal/v1/jobs', body=json.dumps(body).encode(),
            content_type='application/json')
        self.assertEqual(status, 202)
        snapshot = json.loads(data)
        done = wait_state(service, OWNER, snapshot['id'])
        self.assertEqual(done['state'], 'completed')

        status, _, data = self._request(
            port, 'GET', '/internal/v1/jobs/%s' % snapshot['id'])
        self.assertEqual(status, 200)
        self.assertEqual(json.loads(data)['state'], 'completed')
        self.assertEqual(json.loads(data)['usage']['inputTokens'], 11)
        self.assertEqual(json.loads(data)['providerRequestId'], 'req_provider_123')
        status, _, _ = self._request(port, 'GET', '/internal/v1/jobs/%s' % snapshot['id'],
                                     owner=OTHER)
        self.assertEqual(status, 404)
        status, _, data = self._request(
            port, 'GET', '/internal/v1/jobs/does-not-exist')
        self.assertEqual(status, 404)

        artifact = done['artifacts'][0]
        status, headers, raw = self._request(
            port, 'GET', '/internal/v1/jobs/%s/artifacts/%s'
            % (snapshot['id'], artifact['id']))
        self.assertEqual(status, 200)
        self.assertEqual(headers['Content-Type'], artifact['mime'])
        self.assertIn('attachment; filename=', headers['Content-Disposition'])
        self.assertEqual(headers['Cache-Control'], 'no-store')
        self.assertEqual(hashlib.sha256(raw).hexdigest(), artifact['sha256'])

        status, _, data = self._request(
            port, 'POST', '/internal/v1/jobs/%s/cancel' % snapshot['id'], body=b'')
        self.assertEqual(status, 200)
        self.assertEqual(json.loads(data)['state'], 'completed')

        marker = 'PRIVATE-PROMPT-MARKER'
        status, _, data = self._request(
            port, 'POST', '/internal/v1/jobs',
            body=json.dumps(self.body(upload, job_id='job-bad-prompt',
                                      key='idem-bad-0001',
                                      prompt=marker + 'x' * 33000)).encode(),
            content_type='application/json')
        self.assertEqual(status, 400)
        self.assertEqual(json.loads(data)['error']['code'], 'invalid_request')
        self.assertNotIn(marker.encode(), data)
        self.assertNotIn(TOKEN.encode(), data)

    def test_cancel_without_content_length_is_accepted(self):
        runner = FakeRunner()
        service = self.service(runner)
        server, port = self._serve(service)
        pdf = synthetic_pdf([['A short synthetic document.']])
        upload_path = '/internal/v1/uploads?name=%s&mime=application/pdf' % quote('a.pdf')
        _, _, data = self._request(port, 'POST', upload_path, body=pdf)
        upload = json.loads(data)['upload']
        _, _, data = self._request(
            port, 'POST', '/internal/v1/jobs',
            body=json.dumps(self.body(upload)).encode(),
            content_type='application/json')
        snapshot = json.loads(data)
        wait_state(service, OWNER, snapshot['id'], {'completed'})
        payload = (
            'POST /internal/v1/jobs/%s/cancel HTTP/1.1\r\n'
            'Host: 127.0.0.1:%d\r\n'
            'X-Falsify-Service-Token: %s\r\n'
            'X-Falsify-Owner-Id: %s\r\n'
            'Content-Type: application/json\r\n'
            'Connection: close\r\n\r\n' % (snapshot['id'], port, TOKEN, OWNER)
        ).encode()
        with socket.create_connection(('127.0.0.1', port), timeout=8) as connection:
            connection.sendall(payload)
            chunks = []
            while True:
                chunk = connection.recv(65536)
                if not chunk:
                    break
                chunks.append(chunk)
        response = b''.join(chunks)
        head, _, body = response.partition(b'\r\n\r\n')
        self.assertIn(b' 200 ', head.split(b'\r\n')[0])
        self.assertEqual(json.loads(body)['state'], 'completed')

    def test_completed_progress_matches_result_coverage(self):
        def factory(data):
            return {'schema': data['schema'], 'revision': data['revision'],
                    'sourceHash': data['sourceHash'], 'status': 'ok',
                    'candidates': [], 'usage': {'input_tokens': 9, 'output_tokens': 4},
                    'coverage': {'complete': True, 'calls': 5, 'batches': 5,
                                 'completedBatches': 5}}
        service = self.service(FakeRunner(result_factory=factory))
        _, port = self._serve(service)
        upload = self.upload(service)
        status, _, data = self._request(
            port, 'POST', '/internal/v1/jobs',
            body=json.dumps(self.body(upload, job_id='job-final-progress',
                                      key='idem-final-progress',
                                      request_hash='hash-final-progress')).encode(),
            content_type='application/json')
        self.assertEqual(status, 202)
        job_id = json.loads(data)['id']
        wait_state(service, OWNER, job_id, {'completed'})
        status, _, raw = self._request(port, 'GET', '/internal/v1/jobs/' + job_id)
        self.assertEqual(status, 200)
        snapshot = json.loads(raw)
        self.assertEqual(snapshot['state'], 'completed')
        self.assertEqual(snapshot['progress'], {'completedCalls': 5, 'requiredCalls': 5,
                                                'phase': 'completed'})
        self.assertEqual(json.loads(json.dumps(snapshot)), snapshot)

    def test_partial_progress_is_final_and_truthful(self):
        def factory(data):
            return {'schema': data['schema'], 'revision': data['revision'],
                    'sourceHash': data['sourceHash'], 'status': 'ok',
                    'candidates': [], 'usage': {'input_tokens': 2},
                    'coverage': {'complete': False, 'calls': 2, 'batches': 5,
                                 'completedBatches': 2}}
        service = self.service(FakeRunner(result_factory=factory))
        _, port = self._serve(service)
        upload = self.upload(service)
        status, _, data = self._request(
            port, 'POST', '/internal/v1/jobs',
            body=json.dumps(self.body(upload, job_id='job-partial-progress',
                                      key='idem-partial-progress',
                                      request_hash='hash-partial-progress')).encode(),
            content_type='application/json')
        self.assertEqual(status, 202)
        job_id = json.loads(data)['id']
        wait_state(service, OWNER, job_id, {'completed'})
        status, _, raw = self._request(port, 'GET', '/internal/v1/jobs/' + job_id)
        snapshot = json.loads(raw)
        self.assertEqual(snapshot['state'], 'completed')
        self.assertEqual(snapshot['progress'], {'completedCalls': 2, 'requiredCalls': 5,
                                                'phase': 'partial'})

    def test_oversized_upload_is_rejected_before_read(self):
        service = self.service(FakeRunner(), max_upload_bytes=1024)
        server, port = self._serve(service)
        status, _, data = self._request(
            port, 'POST',
            '/internal/v1/uploads?name=big.pdf&mime=application/pdf',
            body=b'x' * 2048)
        self.assertEqual(status, 413)
        self.assertEqual(json.loads(data)['error']['code'], 'payload_too_large')


class ProviderRoutingTests(BaseRuntimeTest):
    def test_local_gemini_blue_uses_cli_broker_without_provider_keys(self):
        model = 'gemini-4-neon'
        reply = {'status': 'ok', 'response': {'status': 'ok', 'findings': []},
                 'provider_model': model, 'usage': {'input_tokens': 11, 'output_tokens': 4}}
        with patch.dict(os.environ, {'HOSTED_AI_MODELS': model}, clear=True), \
                patch('cli_broker.CliBrokerBackend') as adapter:
            adapter.return_value.infer.return_value = reply
            sock = str(self.state_dir / 'broker.sock')
            service = RuntimeService(self.config(models=(model,), default_model=model, cli_socket=sock))
            self.addCleanup(service.close)
            upload = self.upload(service)
            body = self.body(upload, role='blue', model=model, useEvidence=False)
            for changes in ({'role': 'red'}, {'effort': 'max'}):
                with self.assertRaises(ServiceError):
                    service.submit_job({**body, **changes})
            snapshot, _ = service.submit_job(body)
            done = wait_state(service, OWNER, snapshot['id'])
            self.assertEqual(done['state'], 'completed', done)
            self.assertEqual(done['provider'], 'agy-cli')
            self.assertEqual(done['result']['provider']['models'], [model])
            self.assertEqual(done['result']['provider']['id'], 'agy-cli')
            self.assertEqual(done['result']['hostedSelection'],
                             {'provider': 'agy-cli', 'model': model, 'effort': 'high'})
            adapter.return_value.infer.assert_called_once()
            self.assertEqual(adapter.call_args.kwargs['provider'], 'agy-cli')
            self.assertEqual(adapter.call_args.kwargs['socket_path'], sock)

    def test_mixed_allowlist_preserves_red_defaults_and_explicit_other_models(self):
        runner = FakeRunner()
        service = RuntimeService(self.config(
            models=('claude-opus-5-5', 'claude-sonnet-5-5', 'gpt-5', 'gemini-4-neon'),
            default_model='claude-opus-5-5', blue_default_model='gemini-4-neon',
        ), review_runner=runner)
        self.addCleanup(service.close)
        upload = self.upload(service)

        # Omitted model on RED preserves default claude-opus-5-5 / anthropic.
        red_body = self.body(upload, role='red', job_id='job-red-default',
                             key='idem-red-default', request_hash='hash-red-default')
        red_body.pop('model')
        red_snap, _ = service.submit_job(red_body)
        red_done = wait_state(service, OWNER, red_snap['id'])
        self.assertEqual((red_done['state'], red_done['model'], red_done['provider']),
                         ('completed', 'claude-opus-5-5', 'anthropic'))

        blue_body = self.body(upload, role='blue', job_id='job-blue-default',
                              key='idem-blue-default', request_hash='hash-blue-default')
        blue_body.pop('model')
        blue_snap, _ = service.submit_job(blue_body)
        blue_done = wait_state(service, OWNER, blue_snap['id'])
        self.assertEqual((blue_done['state'], blue_done['model'], blue_done['provider']),
                         ('completed', 'gemini-4-neon', 'agy-cli'))

        # Explicitly selected other model on BLUE (e.g. gpt-5) still routes to openai.
        blue_openai, _ = service.submit_job(self.body(
            upload, role='blue', model='gpt-5', effort='medium',
            job_id='job-blue-openai', key='idem-blue-openai', request_hash='hash-blue-openai'))
        blue_done = wait_state(service, OWNER, blue_openai['id'])
        self.assertEqual((blue_done['state'], blue_done['model'], blue_done['provider']),
                         ('completed', 'gpt-5', 'openai'))

    def test_claude_job_keeps_anthropic_when_allowlist_starts_with_openai(self):
        runner = FakeRunner()
        service = RuntimeService(self.config(
            models=('gpt-5', MODEL), default_model='gpt-5'), review_runner=runner)
        self.addCleanup(service.close)
        self.assertEqual(service.health()['provider'], 'openai')
        self.assertEqual(service.health()['providers'], ['anthropic', 'openai'])
        upload = self.upload(service)
        snapshot, replayed = service.submit_job(self.body(
            upload, model=MODEL, job_id='job-claude-route', key='idem-claude-route',
            request_hash='hash-claude-route'))
        self.assertFalse(replayed)
        done = wait_state(service, OWNER, snapshot['id'])
        self.assertEqual(done['state'], 'completed', done)
        self.assertEqual(done['provider'], 'anthropic')
        self.assertEqual(runner.calls[0]['harness']['id'], 'hosted-anthropic')
        self.assertEqual(runner.calls[0]['harness']['name'], 'Hosted Anthropic')

    def test_openai_job_records_provider_and_usage_from_fake_factory(self):
        import red_service
        created = []

        class FakeOpenAI:
            def __init__(self, *args, **kwargs):
                created.append(kwargs)

            def infer(self, prompt, schema):
                return {
                    'status': 'ok',
                    'response': {'status': 'abstain', 'candidates': []},
                    'usage': {'input_tokens': 5, 'output_tokens': 2,
                              'cache_read_input_tokens': 1, 'cache_creation_input_tokens': 0},
                    'request_id': 'req_openai_fake',
                }

        real_backend = red_service.backend

        def routed(*args, **kwargs):
            kwargs['openai_factory'] = FakeOpenAI
            return real_backend(*args, **kwargs)

        env = {'HOSTED_AI_MODELS': 'claude-opus-5-5,gpt-5,o3'}
        with patch.dict(os.environ, env), patch('red_service.backend', routed):
            service = RuntimeService(self.config(
                models=('claude-opus-5-5', 'gpt-5', 'o3'), default_model='claude-opus-5-5',
                max_calls=4))
            self.addCleanup(service.close)
            upload = self.upload(service)
            snapshot, _ = service.submit_job(self.body(
                upload, model='gpt-5', effort='high', useEvidence=False,
                job_id='job-openai-0001', key='idem-openai-0001', request_hash='hash-openai-0001'))
            done = wait_state(service, OWNER, snapshot['id'], timeout=20)
        self.assertEqual(done['state'], 'completed', done)
        self.assertEqual(done['provider'], 'openai')
        self.assertEqual(done['usage'], {'inputTokens': 5, 'outputTokens': 2,
                                         'cacheReadInputTokens': 1, 'cacheCreationInputTokens': 0})
        self.assertEqual(done['result']['harness']['id'], 'hosted-openai')
        self.assertEqual(done['result']['harness']['name'], 'Hosted OpenAI')
        self.assertEqual(done['result']['hostedSelection']['provider'], 'openai-api')
        self.assertEqual(created[0]['model'], 'gpt-5')
        self.assertEqual(created[0]['effort'], 'high')
        self.assertEqual(len(created), 1)

    def test_hosted_job_without_cli_socket_fails_without_a_backend(self):
        env = {'HOSTED_AI_MODELS': 'claude-opus-5-5,gpt-5', 'OPENAI_API_KEY': 'test-only-key',
               'ANTHROPIC_API_KEY': 'test-only-key'}
        with patch.dict(os.environ, env), patch('cli_broker.CliBrokerBackend') as broker:
            service = RuntimeService(self.config(
                models=(MODEL, 'gpt-5'), default_model=MODEL, max_calls=2))
            self.addCleanup(service.close)
            upload = self.upload(service)
            snapshot, _ = service.submit_job(self.body(
                upload, model='gpt-5', useEvidence=False, job_id='job-openai-nosock',
                key='idem-openai-nosock', request_hash='hash-openai-nosock'))
            done = wait_state(service, OWNER, snapshot['id'], timeout=20)
        self.assertEqual(done['state'], 'failed', done)
        self.assertEqual(done['provider'], 'openai')
        self.assertNotIn('test-only-key', json.dumps(done))
        broker.assert_not_called()

    def test_health_reports_anonymous_queue_counts_only(self):
        service = RuntimeService(self.config(
            models=(MODEL, 'gpt-5'), default_model=MODEL, max_concurrency=4))
        self.addCleanup(service.close)
        store = service.store
        up, _ = store.put_upload('owner-secret-1', 'private-paper.pdf', 'application/pdf', b'%PDF-1.7 a')
        store.create_job(owner_id='owner-secret-1', job_id='job-q-1', idempotency_key='k-q-1',
                         request_hash='h-q-1', role='blue', provider='anthropic', model=MODEL,
                         effort='high', upload_id=up['id'], progress={})
        store.create_job(owner_id='owner-secret-2', job_id='job-q-2', idempotency_key='k-q-2',
                         request_hash='h-q-2', role='blue', provider='openai', model='gpt-5',
                         effort='high', upload_id=None, progress={})
        store.transition('owner-secret-2', 'job-q-2', ('queued',), 'running')
        store.create_job(owner_id='owner-secret-2', job_id='job-q-3', idempotency_key='k-q-3',
                         request_hash='h-q-3', role='blue', provider='openai', model='gpt-5',
                         effort='high', upload_id=None, progress={})
        store.transition('owner-secret-2', 'job-q-3', ('queued',), 'completed', completed=True)
        health = service.health()
        self.assertEqual(health['queue'], {
            'running': 1, 'queued': 1, 'capacity': 4, 'byModel': {MODEL: 1, 'gpt-5': 1},
        })
        raw = json.dumps(health)
        for secret in ('owner-secret-1', 'owner-secret-2', 'private-paper.pdf', 'job-q-1', 'job-q-2'):
            self.assertNotIn(secret, raw)


if __name__ == '__main__':
    unittest.main()
