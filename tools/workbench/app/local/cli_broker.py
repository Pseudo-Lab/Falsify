"""Local Unix domain socket broker for isolated Claude / Codex / AGY CLI inference.

Pinned contract ``falsify.cli-broker.v1`` consumed by the hosted runtime:
- one operator-side broker serves ``claude-cli``, ``codex-cli`` and ``agy-cli`` with a single
  shared worker pool (``1..32``, default ``15``); there are no per-provider concurrency caps
- every call runs the tool-disabled local backend with ``isolate_home=True`` (fresh tmpfs
  HOME holding only the provider's OAuth file; see ``cli_hygiene``)
- a strict server-side model/effort allowlist; client-supplied executable, argv, cwd, env
  or settings are rejected
- bounded length-prefixed JSON framing and socket permissions from ``broker_io``
- cancellation on client disconnect and periodic sweeping of orphaned call directories

Launch from ``app/local`` (or with ``PYTHONPATH=app/local``)::

    python3 -m cli_broker --socket /run/falsify-cli/cli-broker.sock \\
        --socket-mode 0660 --socket-group falsify-production --max-concurrency 15
"""

from __future__ import annotations

import argparse
import base64
import binascii
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass
import os
import re
import signal
import socket
import sys
import threading
import time

from agy_backend import (
    AgyBackend,
    _FIXED_ERRORS,
    _RETRYABLE_ERRORS,
    _apply_broker_metadata,
    _prepare_schema,
    _validate_json_object,
    resolve_cli_model,
)
from broker_io import (
    BrokerConfigError,
    CONNECT_TIMEOUT_SECONDS,
    IO_TIMEOUT_SECONDS,
    _bind_unix_socket,
    _check_client_socket_permissions,
    _check_int_range,
    _check_timeout_range,
    _close_quietly,
    _connect_client_socket,
    _encode_frame,
    _env_float,
    _env_int,
    _monitor_disconnect,
    _parse_socket_mode,
    _read_frame,
    _resolve_group_gid,
    _send_all,
    validate_socket_path,
)
import cli_hygiene
from experiments.selfplay_codex import EXTENDED_EFFORTS, MODEL_PATTERN, PNG_MAGIC

PROTOCOL = 'falsify.cli-broker.v1'
CLI_SOCKET_ENV = 'HOSTED_AI_CLI_SOCKET'
SUPPORTED_PROVIDERS = frozenset({'claude-cli', 'codex-cli', 'agy-cli'})
MAX_CONCURRENCY_CAP = 32
DEFAULT_MAX_CONCURRENCY = 15
DEFAULT_MAX_PROMPT_CHARS = 400000
DEFAULT_MAX_TIMEOUT_SECONDS = 600.0
DEFAULT_MAX_TOKENS = 32000
MAX_REQUEST_BYTES = 32 * 1024 * 1024
MAX_RESPONSE_BYTES = 8 * 1024 * 1024
MAX_VISUAL_IMAGES = 8

BROKER_SOCKET_ENV = 'CLI_BROKER_SOCKET'
BROKER_SOCKET_MODE_ENV = 'CLI_BROKER_SOCKET_MODE'
BROKER_SOCKET_GROUP_ENV = 'CLI_BROKER_SOCKET_GROUP'
BROKER_MAX_CONCURRENCY_ENV = 'CLI_BROKER_MAX_CONCURRENCY'
BROKER_MAX_PROMPT_CHARS_ENV = 'CLI_BROKER_MAX_PROMPT_CHARS'
BROKER_MAX_TIMEOUT_ENV = 'CLI_BROKER_MAX_TIMEOUT_SECONDS'
BROKER_MAX_REQUEST_BYTES_ENV = 'CLI_BROKER_MAX_REQUEST_BYTES'

_INFER_KEYS = frozenset({'protocol', 'op', 'provider', 'model', 'effort', 'prompt', 'schema',
                         'timeout_seconds', 'max_tokens', 'images'})
_PING_KEYS = frozenset({'protocol', 'op'})
_LOGIN_ERRORS = frozenset({'subscription_login_required', 'chatgpt_login_required'})
CLI_ERRORS = _FIXED_ERRORS | _LOGIN_ERRORS
# Backend-specific fixed labels folded into the shared broker vocabulary.
_ERROR_ALIASES = {
    'call_budget': 'budget_exhausted',
    'refusal': 'invalid_request',
    'visual_images_invalid': 'invalid_request',
    'tool_event': 'protocol_violation',
    'api_auth_observed': 'protocol_violation',
    'mcp_observed': 'protocol_violation',
    'duplicate_json_key': 'protocol_violation',
    'nonfinite_response': 'protocol_violation',
    'non_json_response': 'protocol_violation',
    'incomplete_response': 'protocol_violation',
}
_USAGE_KEY_RE = re.compile(r'[a-z][a-z0-9_]{0,63}', re.ASCII)


def allowed_model_effort(provider, model, effort):
    """Server/client allowlist: fixed AGY pair; Claude/Codex model families with hosted efforts."""
    if provider == 'agy-cli':
        try:
            resolve_cli_model(model, effort)
            return True
        except ValueError:
            return False
    if type(model) is not str or not MODEL_PATTERN.fullmatch(model) or effort not in EXTENDED_EFFORTS:
        return False
    if provider == 'claude-cli':
        return model.startswith('claude-')
    if provider == 'codex-cli':
        return model.startswith('gpt-') or (len(model) > 1 and model[0] == 'o' and model[1].isdigit())
    return False


def normalize_error_code(code):
    code = _ERROR_ALIASES.get(code, code)
    return code if code in CLI_ERRORS else 'provider_error'


def _status_for(code):
    return code if code in ('timeout', 'budget_exhausted', 'cancelled') else 'error'


def _error_payload(code, *, provider=None, model=None, effort=None):
    fixed = normalize_error_code(code)
    return {
        'protocol': PROTOCOL, 'status': _status_for(fixed), 'response': None, 'usage': {},
        'provider': provider, 'model': model, 'effort': effort, 'error_code': fixed,
        'retryable': fixed in _RETRYABLE_ERRORS, 'provider_model': None, 'request_id': None,
        'observed_tool_calls': 0, 'observed_models': [],
    }


def _token_usage(raw):
    if not isinstance(raw, dict):
        return {}
    usage = {}
    for key, value in list(raw.items())[:32]:
        if type(key) is str and _USAGE_KEY_RE.fullmatch(key) and 'token' in key and type(value) is int and value >= 0:
            usage[key] = value
    return usage


def decode_images(images):
    """Decode 1..8 strict base64 PNG strings; raises ValueError('invalid_request')."""
    if type(images) is not list or not 1 <= len(images) <= MAX_VISUAL_IMAGES:
        raise ValueError('invalid_request')
    decoded = []
    for item in images:
        if type(item) is not str:
            raise ValueError('invalid_request')
        try:
            raw = base64.b64decode(item, validate=True)
        except (binascii.Error, ValueError):
            raise ValueError('invalid_request') from None
        if not raw.startswith(PNG_MAGIC):
            raise ValueError('invalid_request')
        decoded.append(raw)
    return decoded


@dataclass(frozen=True)
class CliBrokerConfig:
    """Validated settings for the operator-side multi-provider CLI broker."""

    socket_path: str
    socket_mode: int = 0o600
    socket_group: str | int | None = None
    max_concurrency: int = DEFAULT_MAX_CONCURRENCY
    max_prompt_chars: int = DEFAULT_MAX_PROMPT_CHARS
    max_timeout_seconds: float = DEFAULT_MAX_TIMEOUT_SECONDS
    max_tokens: int = DEFAULT_MAX_TOKENS
    max_request_bytes: int = MAX_REQUEST_BYTES
    io_timeout_seconds: float = IO_TIMEOUT_SECONDS
    tmp_root: str | None = None
    source_home: str | None = None
    orphan_sweep_interval: float = 300.0

    def __post_init__(self):
        try:
            normalized = validate_socket_path(self.socket_path)
        except ValueError:
            raise BrokerConfigError('socket_path_invalid') from None
        if normalized is None:
            raise BrokerConfigError('socket_path_required')
        gid = _resolve_group_gid(self.socket_group)
        values = {
            'socket_path': normalized,
            'socket_mode': _parse_socket_mode(self.socket_mode, has_group=gid is not None),
            'max_concurrency': _check_int_range(self.max_concurrency, 1, MAX_CONCURRENCY_CAP,
                                                'max_concurrency_invalid'),
            'max_prompt_chars': _check_int_range(self.max_prompt_chars, 1, 2000000, 'max_prompt_chars_invalid'),
            'max_timeout_seconds': _check_timeout_range(self.max_timeout_seconds, 0.1, 3600.0, 'max_timeout_invalid'),
            'max_tokens': _check_int_range(self.max_tokens, 1, 128000, 'max_tokens_invalid'),
            'max_request_bytes': _check_int_range(self.max_request_bytes, 4096, MAX_REQUEST_BYTES,
                                                  'max_request_bytes_invalid'),
            'io_timeout_seconds': _check_timeout_range(self.io_timeout_seconds, 0.1, 120.0, 'io_timeout_invalid'),
            'orphan_sweep_interval': _check_timeout_range(self.orphan_sweep_interval, 1.0, 86400.0,
                                                          'orphan_sweep_interval_invalid'),
        }
        for key, value in values.items():
            object.__setattr__(self, key, value)

    @classmethod
    def from_env(cls, env=None):
        values = os.environ if env is None else env
        sock = (values.get(BROKER_SOCKET_ENV) or values.get(CLI_SOCKET_ENV) or '').strip()
        if not sock:
            raise BrokerConfigError('socket_path_required')
        group = (values.get(BROKER_SOCKET_GROUP_ENV) or '').strip() or None
        mode = _parse_socket_mode((values.get(BROKER_SOCKET_MODE_ENV) or '').strip(), has_group=group is not None)
        return cls(
            socket_path=sock,
            socket_mode=mode,
            socket_group=group,
            max_concurrency=_env_int(values, BROKER_MAX_CONCURRENCY_ENV, DEFAULT_MAX_CONCURRENCY,
                                     1, MAX_CONCURRENCY_CAP, 'max_concurrency_invalid'),
            max_prompt_chars=_env_int(values, BROKER_MAX_PROMPT_CHARS_ENV, DEFAULT_MAX_PROMPT_CHARS,
                                      1, 2000000, 'max_prompt_chars_invalid'),
            max_timeout_seconds=_env_float(values, BROKER_MAX_TIMEOUT_ENV, DEFAULT_MAX_TIMEOUT_SECONDS,
                                           0.1, 3600.0, 'max_timeout_invalid'),
            max_request_bytes=_env_int(values, BROKER_MAX_REQUEST_BYTES_ENV, MAX_REQUEST_BYTES,
                                       4096, MAX_REQUEST_BYTES, 'max_request_bytes_invalid'),
            tmp_root=(values.get(cli_hygiene.TMP_ROOT_ENV) or '').strip() or None,
        )


def default_backend_factory(*, provider, model, effort, timeout_seconds, max_prompt_chars, max_tokens,
                            cancelled, tmp_root, source_home):
    """Isolated single-call backend for one broker request."""
    common = {
        'max_calls': 1, 'timeout_seconds': timeout_seconds, 'max_prompt_chars': max_prompt_chars,
        'model': model, 'effort': effort, 'max_tokens': max_tokens, 'cancelled': cancelled,
        'isolate_home': True, 'allow_extended_effort': True, 'tmp_root': tmp_root, 'source_home': source_home,
    }
    if provider == 'claude-cli':
        from cli_backend import ClaudeBackend
        return ClaudeBackend(**common)
    if provider == 'codex-cli':
        from experiments.selfplay_codex import CodexBackend
        return CodexBackend(**common)
    return AgyBackend(**common)


def _check_number(value, low, high):
    if isinstance(value, bool) or not isinstance(value, (int, float)) or value != value:
        return False
    return low < value <= high


def _validate_provider_fields(req):
    provider, model, effort = req.get('provider'), req.get('model'), req.get('effort')
    if provider not in SUPPORTED_PROVIDERS or not allowed_model_effort(provider, model, effort):
        raise ValueError('invalid_request')
    if 'images' not in req:
        return None
    if provider == 'agy-cli':
        raise ValueError('invalid_request')
    return decode_images(req['images'])


def _reply_from_result(result, provider, model, effort):
    if not isinstance(result, dict):
        return _error_payload('provider_error', provider=provider, model=model, effort=effort)
    observed = [m for m in result.get('observed_models') or [] if type(m) is str and MODEL_PATTERN.fullmatch(m)][:8]
    tool_calls = result.get('observed_tool_calls')
    reply = {
        'protocol': PROTOCOL, 'status': 'ok', 'response': None, 'usage': _token_usage(result.get('usage')),
        'provider': provider, 'model': model, 'effort': effort, 'error_code': None, 'retryable': False,
        'provider_model': observed[0] if len(observed) == 1 else None, 'request_id': None,
        'observed_tool_calls': tool_calls if type(tool_calls) is int and tool_calls >= 0 else 0,
        'observed_models': observed,
    }
    if result.get('status') == 'ok' and isinstance(result.get('response'), dict):
        reply['response'] = result['response']
        return reply
    code = normalize_error_code(result.get('error_code') or result.get('status'))
    reply.update(status=_status_for(code), error_code=code, retryable=code in _RETRYABLE_ERRORS)
    return reply


class CliBrokerServer:
    """Operator-side Unix socket broker running isolated Claude / Codex / AGY CLI backends."""

    def __init__(self, config, *, backend_factory=None):
        if not isinstance(config, CliBrokerConfig):
            raise TypeError('CliBrokerConfig required')
        self.config = config
        self._backend_factory = backend_factory or default_backend_factory
        self._shutdown = threading.Event()
        self._closed = False
        self._state_lock = threading.Lock()
        self._active = 0
        self._infer_slots = threading.BoundedSemaphore(config.max_concurrency)
        self._conn_slots = threading.BoundedSemaphore(config.max_concurrency + 16)
        self._conn_threads = set()
        self._executor = ThreadPoolExecutor(max_workers=config.max_concurrency, thread_name_prefix='falsify-cli-broker')
        try:
            self._sock, self._sock_identity = _bind_unix_socket(
                config.socket_path, config.socket_mode, _resolve_group_gid(config.socket_group))
            self._sock.settimeout(0.25)
        except BaseException:
            self._executor.shutdown(wait=False, cancel_futures=True)
            raise
        self._sweep_stop = threading.Event()
        self._sweep_orphans()
        self._sweeper = threading.Thread(target=self._sweep_loop, name='falsify-cli-broker-sweep', daemon=True)
        self._sweeper.start()

    @property
    def active_inferences(self):
        with self._state_lock:
            return self._active

    def _sweep_orphans(self):
        try:
            return cli_hygiene.sweep_orphans(self.config.tmp_root,
                                             max_age_seconds=self.config.max_timeout_seconds + 60.0)
        except OSError:
            return 0

    def _sweep_loop(self):
        while not self._sweep_stop.wait(self.config.orphan_sweep_interval):
            self._sweep_orphans()

    def _validate_request(self, req):
        if req.get('protocol') != PROTOCOL:
            raise ValueError('protocol_violation')
        op = req.get('op', 'infer')
        if op == 'ping':
            if set(req) - _PING_KEYS:
                raise ValueError('invalid_request')
            return {'op': 'ping'}
        if op != 'infer' or set(req) - _INFER_KEYS:
            raise ValueError('invalid_request')
        images = _validate_provider_fields(req)
        prompt = req.get('prompt')
        if type(prompt) is not str or not 1 <= len(prompt) <= self.config.max_prompt_chars:
            raise ValueError('prompt_limit')
        if _prepare_schema(req.get('schema'))[2] is not None:
            raise ValueError('schema_limit')
        timeout = req.get('timeout_seconds', self.config.max_timeout_seconds)
        tokens = req.get('max_tokens', self.config.max_tokens)
        if not _check_number(timeout, 0, 3600.0) or type(tokens) is not int or not 1 <= tokens <= 128000:
            raise ValueError('invalid_request')
        return {'op': 'infer', 'provider': req['provider'], 'model': req['model'], 'effort': req['effort'],
                'prompt': prompt, 'schema': req['schema'], 'images': images,
                'timeout_seconds': min(float(timeout), self.config.max_timeout_seconds),
                'max_tokens': min(tokens, self.config.max_tokens)}

    def _run_infer(self, parsed, is_cancelled):
        backend = self._backend_factory(
            provider=parsed['provider'], model=parsed['model'], effort=parsed['effort'],
            timeout_seconds=parsed['timeout_seconds'], max_prompt_chars=self.config.max_prompt_chars,
            max_tokens=parsed['max_tokens'], cancelled=is_cancelled,
            tmp_root=self.config.tmp_root, source_home=self.config.source_home)
        if parsed['images'] is not None:
            result = backend.infer_visual(parsed['prompt'], parsed['schema'], parsed['images'])
        else:
            result = backend.infer(parsed['prompt'], parsed['schema'])
        return _reply_from_result(result, parsed['provider'], parsed['model'], parsed['effort'])

    def _send_reply(self, conn, payload):
        try:
            frame = _encode_frame(payload, MAX_RESPONSE_BYTES)
        except ValueError:
            frame = _encode_frame(_error_payload('output_limit'), MAX_RESPONSE_BYTES)
        deadline = time.monotonic() + self.config.io_timeout_seconds
        try:
            _send_all(conn, frame, deadline=deadline, cancelled=self._shutdown.is_set)
        except (OSError, EOFError, TimeoutError, ValueError):
            pass

    def _receive(self, conn):
        """Read and validate one request; replies with a fixed error and returns None on failure."""
        deadline = time.monotonic() + self.config.io_timeout_seconds
        try:
            req = _read_frame(conn, self.config.max_request_bytes, deadline=deadline, cancelled=self._shutdown.is_set)
            return self._validate_request(req)
        except ValueError as error:
            code = {'frame_too_large': 'request_too_large'}.get(str(error), str(error))
            if code != 'cancelled':
                self._send_reply(conn, _error_payload(code if code in CLI_ERRORS else 'invalid_request'))
        except (TimeoutError, socket.timeout):
            self._send_reply(conn, _error_payload('timeout'))
        except (EOFError, OSError):
            pass
        return None

    def _serve_infer(self, conn, parsed):
        if not self._infer_slots.acquire(blocking=False):
            self._send_reply(conn, _error_payload('overloaded'))
            return
        cancel_event = threading.Event()
        is_cancelled = lambda: cancel_event.is_set() or self._shutdown.is_set()
        with self._state_lock:
            self._active += 1
        try:
            try:
                future = self._executor.submit(self._run_infer, parsed, is_cancelled)
            except RuntimeError:
                self._send_reply(conn, _error_payload('overloaded'))
                return
            disconnected = _monitor_disconnect(conn, future, cancel_event, self._shutdown)
            try:
                reply = future.result()
            except Exception:
                reply = _error_payload('provider_error', provider=parsed['provider'],
                                       model=parsed['model'], effort=parsed['effort'])
            if not disconnected and not self._shutdown.is_set():
                self._send_reply(conn, reply)
        finally:
            with self._state_lock:
                self._active -= 1
            self._infer_slots.release()

    def _handle_connection(self, conn):
        try:
            parsed = self._receive(conn)
            if parsed is None:
                return
            if parsed['op'] == 'ping':
                self._send_reply(conn, {'protocol': PROTOCOL, 'status': 'ok',
                                        'max_concurrency': self.config.max_concurrency,
                                        'active': self.active_inferences,
                                        'providers': sorted(SUPPORTED_PROVIDERS)})
                return
            self._serve_infer(conn, parsed)
        finally:
            _close_quietly(conn)
            self._conn_slots.release()
            with self._state_lock:
                self._conn_threads.discard(threading.current_thread())

    def serve_forever(self):
        while not self._shutdown.is_set():
            try:
                conn, _ = self._sock.accept()
            except socket.timeout:
                continue
            except OSError:
                if self._shutdown.is_set():
                    break
                continue
            if not self._conn_slots.acquire(blocking=False):
                _close_quietly(conn)
                continue
            thread = threading.Thread(target=self._handle_connection, args=(conn,), daemon=True)
            with self._state_lock:
                self._conn_threads.add(thread)
                thread.start()

    def close(self):
        with self._state_lock:
            if self._closed:
                return
            self._closed = True
        self._shutdown.set()
        self._sweep_stop.set()
        _close_quietly(self._sock)
        self._executor.shutdown(wait=True, cancel_futures=True)
        with self._state_lock:
            threads = list(self._conn_threads)
        for thread in threads + [self._sweeper]:
            if thread is not threading.current_thread():
                thread.join(timeout=2.0)
        try:
            st = os.lstat(self.config.socket_path)
            if (st.st_dev, st.st_ino) == self._sock_identity:
                os.unlink(self.config.socket_path)
        except OSError:
            pass

    def __enter__(self):
        return self

    def __exit__(self, exc_type, exc, tb):
        self.close()
        return False


def _round_trip(socket_path, payload, *, timeout_seconds, cancelled=None):
    if not hasattr(socket, 'AF_UNIX'):
        return _error_payload('config_error')
    try:
        normalized = validate_socket_path(socket_path)
    except ValueError:
        normalized = None
    if normalized is None:
        return _error_payload('config_error')
    perm_err = _check_client_socket_permissions(normalized)
    if perm_err is not None:
        return _error_payload(perm_err)
    try:
        frame = _encode_frame(payload, MAX_REQUEST_BYTES)
    except ValueError:
        return _error_payload('request_too_large')
    # The broker enforces the model timeout; the client allows extra connect/IO slack.
    deadline = time.monotonic() + float(timeout_seconds) + CONNECT_TIMEOUT_SECONDS
    sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    try:
        return _exchange(sock, normalized, frame, deadline, cancelled)
    finally:
        _close_quietly(sock)


def _exchange(sock, normalized, frame, deadline, cancelled):
    try:
        if cancelled and cancelled():
            return _error_payload('cancelled')
        sock.settimeout(min(CONNECT_TIMEOUT_SECONDS, max(0.05, deadline - time.monotonic())))
        connect_err = _connect_client_socket(sock, normalized)
        if connect_err is not None:
            return _error_payload(connect_err)
        _send_all(sock, frame, deadline=deadline, cancelled=cancelled)
        reply = _read_frame(sock, MAX_RESPONSE_BYTES, deadline=deadline, cancelled=cancelled)
        return reply if reply.get('protocol') == PROTOCOL else _error_payload('protocol_violation')
    except ValueError as error:
        return _error_payload({'cancelled': 'cancelled', 'frame_too_large': 'output_limit'}.get(
            str(error), 'protocol_violation'))
    except (TimeoutError, socket.timeout):
        return _error_payload('timeout')
    except (EOFError, OSError):
        return _error_payload('cancelled' if (cancelled and cancelled()) else 'transport_error')


def infer_over_cli_socket(socket_path, *, provider, model, effort, prompt, schema, timeout_seconds,
                          max_tokens=DEFAULT_MAX_TOKENS, images=None, cancelled=None):
    """Send one inference request; ``images`` are base64 PNG strings (claude-cli / codex-cli only)."""
    payload = {
        'protocol': PROTOCOL, 'op': 'infer', 'provider': provider, 'model': model, 'effort': effort,
        'prompt': prompt, 'schema': schema, 'timeout_seconds': float(timeout_seconds), 'max_tokens': int(max_tokens),
    }
    if images is not None:
        payload['images'] = list(images)
    return _round_trip(socket_path, payload, timeout_seconds=timeout_seconds, cancelled=cancelled)


def ping_cli_socket(socket_path, *, timeout_seconds=5.0):
    return _round_trip(socket_path, {'protocol': PROTOCOL, 'op': 'ping'}, timeout_seconds=timeout_seconds)


def _check_client_bounds(max_calls, timeout_seconds, max_prompt_chars, max_tokens, max_images):
    if type(max_calls) is not int or not 1 <= max_calls <= 512:
        raise ValueError('config_error')
    if not _check_number(timeout_seconds, 0, 3600):
        raise ValueError('config_error')
    for value, high in ((max_prompt_chars, 2000000), (max_tokens, 128000), (max_images, 100)):
        if type(value) is not int or not 1 <= value <= high:
            raise ValueError('config_error')


class CliBrokerBackend:
    """Hosted-side ``infer``/``infer_visual`` backend that reaches the CLI broker over a Unix socket."""

    def __init__(self, *, provider, socket_path, model, effort='high',
                 max_calls=3, timeout_seconds=180, max_prompt_chars=400000,
                 max_tokens=32000, max_images=64, cancelled=None):
        if provider not in SUPPORTED_PROVIDERS:
            raise ValueError('config_error')
        self.socket_path = validate_socket_path(socket_path)
        if self.socket_path is None:
            raise ValueError('config_error')
        _check_client_bounds(max_calls, timeout_seconds, max_prompt_chars, max_tokens, max_images)
        if not allowed_model_effort(provider, model, effort):
            raise ValueError('config_error')
        self.provider, self.model, self.effort = provider, model, effort
        self.max_calls, self.timeout_seconds = max_calls, float(timeout_seconds)
        self.max_prompt_chars, self.max_tokens, self.max_images = max_prompt_chars, max_tokens, max_images
        self.cancelled = cancelled
        self.calls = 0
        self._lock = threading.Lock()
        self.capability_config = {'provider': provider, 'model': model, 'effort': effort,
                                  'transport': 'unix_socket', 'protocol': PROTOCOL, 'retries': 0,
                                  'auth': 'operator CLI subscription via isolated broker; no credentials in runtime',
                                  'multimodal_input': provider != 'agy-cli'}

    def __repr__(self):
        return 'CliBrokerBackend(provider=%r, model=%r, effort=%r, calls=%s)' % (
            self.provider, self.model, self.effort, self.calls)

    def _cancelled(self):
        return callable(self.cancelled) and bool(self.cancelled())

    def _empty(self):
        return {'status': 'error', 'response': None, 'usage': {}, 'elapsed_seconds': 0.0,
                'provider': self.provider, 'model': self.model, 'effort': self.effort, 'error_code': None,
                'retryable': False, 'provider_model': None, 'request_id': None,
                'observed_tool_calls': 0, 'observed_models': []}

    @staticmethod
    def _set_error(result, code):
        fixed = normalize_error_code(code)
        result.update(status=_status_for(fixed), error_code=fixed, retryable=fixed in _RETRYABLE_ERRORS,
                      response=None)

    def _reserve_call(self):
        with self._lock:
            if self.calls >= self.max_calls:
                return False
            self.calls += 1
        return True

    def _apply_reply(self, reply, schema, validator_cls, result):
        if not isinstance(reply, dict):
            self._set_error(result, 'protocol_violation')
            return
        _apply_broker_metadata(reply, result)
        result['usage'] = _token_usage(reply.get('usage'))
        if reply.get('status') != 'ok':
            self._set_error(result, reply.get('error_code') or reply.get('status'))
            return
        if ((reply.get('provider'), reply.get('model'), reply.get('effort')) != (self.provider, self.model, self.effort)
                or result['observed_tool_calls'] > 0):
            self._set_error(result, 'protocol_violation')
            return
        parsed, err = _validate_json_object(reply.get('response'), schema, validator_cls)
        if err is not None:
            self._set_error(result, err)
            return
        result.update(status='ok', response=parsed, error_code=None, retryable=False)

    def _call(self, prompt, schema, images_b64):
        start = time.monotonic()
        result = self._empty()
        try:
            self._execute(prompt, schema, images_b64, result)
        except Exception as error:
            self._set_error(result, str(error) if isinstance(error, ValueError) else 'provider_error')
        finally:
            result['elapsed_seconds'] = round(time.monotonic() - start, 4)
        if self._cancelled():
            result.update(status='cancelled', error_code='cancelled', retryable=False, response=None)
        return result

    def _execute(self, prompt, schema, images_b64, result):
        if self._cancelled():
            raise ValueError('cancelled')
        if type(prompt) is not str or not 1 <= len(prompt) <= self.max_prompt_chars:
            raise ValueError('prompt_limit')
        _, validator_cls, schema_err = _prepare_schema(schema)
        if schema_err is not None:
            raise ValueError(schema_err)
        if not self._reserve_call():
            raise ValueError('budget_exhausted')
        reply = infer_over_cli_socket(self.socket_path, provider=self.provider, model=self.model,
                                      effort=self.effort, prompt=prompt, schema=schema,
                                      timeout_seconds=self.timeout_seconds, max_tokens=self.max_tokens,
                                      images=images_b64, cancelled=self.cancelled)
        self._apply_reply(reply, schema, validator_cls, result)

    def infer(self, prompt, schema):
        return self._call(prompt, schema, None)

    def infer_visual(self, prompt, schema, images):
        """claude-cli / codex-cli: 1..8 PNG images; agy-cli fails closed without contacting the socket."""
        if self.provider == 'agy-cli' or type(images) is not list or not 1 <= len(images) <= MAX_VISUAL_IMAGES \
                or any(type(raw) is not bytes or not raw.startswith(PNG_MAGIC) for raw in images):
            result = self._empty()
            self._set_error(result, 'cancelled' if self._cancelled() else 'invalid_request')
            return result
        return self._call(prompt, schema, [base64.b64encode(raw).decode('ascii') for raw in images])


def serve(config, *, backend_factory=None):
    server = CliBrokerServer(config, backend_factory=backend_factory)
    previous = {}

    def _stop(_signum, _frame):
        server._shutdown.set()

    if threading.current_thread() is threading.main_thread():
        for sig in (signal.SIGINT, signal.SIGTERM):
            try:
                previous[sig] = signal.signal(sig, _stop)
            except (ValueError, OSError):
                pass
    try:
        server.serve_forever()
    finally:
        for sig, handler in previous.items():
            try:
                signal.signal(sig, handler)
            except (ValueError, OSError):
                pass
        server.close()


def _parse_args(argv):
    parser = argparse.ArgumentParser(prog='python3 -m cli_broker',
                                     description='Local Unix socket broker for isolated Claude/Codex/AGY CLI inference.')
    parser.add_argument('--socket', default=None, help=f'Absolute socket path (env {BROKER_SOCKET_ENV} or {CLI_SOCKET_ENV})')
    parser.add_argument('--socket-mode', default=None, help=f'Octal mode without world bits (env {BROKER_SOCKET_MODE_ENV})')
    parser.add_argument('--socket-group', default=None, help=f'Group name or gid (env {BROKER_SOCKET_GROUP_ENV})')
    parser.add_argument('--max-concurrency', type=int, default=None,
                        help=f'1..{MAX_CONCURRENCY_CAP} (env {BROKER_MAX_CONCURRENCY_ENV})')
    parser.add_argument('--max-prompt-chars', type=int, default=None, help=f'env {BROKER_MAX_PROMPT_CHARS_ENV}')
    parser.add_argument('--max-timeout-seconds', type=float, default=None, help=f'env {BROKER_MAX_TIMEOUT_ENV}')
    parser.add_argument('--tmp-root', default=None, help=f'Ephemeral HOME root (env {cli_hygiene.TMP_ROOT_ENV})')
    return parser.parse_args(argv)


def main(argv=None):
    args = _parse_args(argv)
    env = dict(os.environ)
    for name, value in ((BROKER_SOCKET_ENV, args.socket), (BROKER_SOCKET_MODE_ENV, args.socket_mode),
                        (BROKER_SOCKET_GROUP_ENV, args.socket_group),
                        (BROKER_MAX_CONCURRENCY_ENV, args.max_concurrency),
                        (BROKER_MAX_PROMPT_CHARS_ENV, args.max_prompt_chars),
                        (BROKER_MAX_TIMEOUT_ENV, args.max_timeout_seconds),
                        (cli_hygiene.TMP_ROOT_ENV, args.tmp_root)):
        if value is not None:
            env[name] = str(value)
    try:
        config = CliBrokerConfig.from_env(env)
    except BrokerConfigError as error:
        print('broker configuration error: %s' % error, file=sys.stderr)
        return 2
    print('cli broker listening on %s (mode=%04o, max_concurrency=%d, providers=%s)'
          % (config.socket_path, config.socket_mode, config.max_concurrency, ','.join(sorted(SUPPORTED_PROVIDERS))),
          flush=True)
    try:
        serve(config)
    except BrokerConfigError as error:
        print('broker startup error: %s' % error, file=sys.stderr)
        return 2
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
