"""Single-call ephemeral HOME isolation for subscription CLIs (claude, codex, agy).

Each call gets a fresh ``call-<uuid>`` directory under a tmpfs root containing an
empty HOME with exactly one copied OAuth credential file (plus the AGY ``bin``
symlink), a minimal ``env -i`` style environment, and a private TMPDIR. Nothing else
from the real home (history, sessions, projects, memories, skills, plugins,
settings) is visible to the CLI.

Single-use OAuth refresh tokens are protected by a per-provider lock and a
two-phase compare-and-swap: tokens about to expire are refreshed under the lock
before the call, and a token rotated during the call is written back only when it
is valid and not older than what is already on disk.
"""

from __future__ import annotations

import contextlib
from dataclasses import dataclass
from datetime import datetime, timezone
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import stat
import sys
import tempfile
import threading
import time
import uuid

try:
    import fcntl
except ImportError:  # Windows: per-process thread lock only.
    fcntl = None

PROVIDERS = ('claude', 'codex', 'agy')
TMP_ROOT_ENV = 'FALSIFY_CLI_TMP_ROOT'
DEFAULT_TMPFS_ROOT = '/run/falsify-cli-tmp'
REFRESH_MARGIN_SECONDS = 180.0
DEFAULT_ORPHAN_AGE_SECONDS = 660.0
CALL_PREFIX = 'call-'
_FRACTION_RE = re.compile(r'(\.\d{6})\d+')


class AuthRequiredError(ValueError):
    """The real CLI login is missing or holds no usable token; fixed message only."""

    def __init__(self):
        super().__init__('auth_required')


@dataclass
class IsolatedCliEnv:
    root: Path
    home: Path
    cwd: Path
    tmp_dir: Path
    env: dict
    auth_file: Path | None
    base_sha256: str | None
    base_expiry: float | None


def _nonempty(value):
    return isinstance(value, str) and bool(value.strip())


def _number(value):
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return None
    return float(value)


def _iso_epoch(value):
    if not isinstance(value, str) or not value.strip():
        return None
    try:
        parsed = datetime.fromisoformat(_FRACTION_RE.sub(r'\1', value.strip()).replace('Z', '+00:00'))
    except ValueError:
        return None
    if parsed.tzinfo is None:
        parsed = parsed.replace(tzinfo=timezone.utc)
    return parsed.timestamp()


def _claude_valid(data):
    oauth = data.get('claudeAiOauth')
    return (isinstance(oauth, dict) and _nonempty(oauth.get('accessToken'))
            and _nonempty(oauth.get('refreshToken')))


def _claude_expiry(data):
    millis = _number(data['claudeAiOauth'].get('expiresAt'))
    return None if millis is None else millis / 1000.0


def _codex_valid(data):
    tokens = data.get('tokens')
    return (data.get('auth_mode') == 'chatgpt' and isinstance(tokens, dict)
            and _nonempty(tokens.get('access_token')) and _nonempty(tokens.get('refresh_token')))


def _codex_expiry(data):
    # last_refresh is a monotonic tie-breaker only, never a deadline.
    return _iso_epoch(data.get('last_refresh'))


def _agy_valid(data):
    token = data.get('token')
    return (isinstance(token, dict) and _nonempty(token.get('access_token'))
            and _nonempty(token.get('refresh_token')))


def _agy_expiry(data):
    return _iso_epoch(data['token'].get('expiry'))


@dataclass(frozen=True)
class _ProviderSpec:
    relpath: tuple
    valid: object
    expiry: object
    expiry_is_deadline: bool
    home_env: tuple | None


_SPECS = {
    'claude': _ProviderSpec(('.claude', '.credentials.json'), _claude_valid, _claude_expiry, True,
                            ('CLAUDE_CONFIG_DIR', '.claude')),
    'codex': _ProviderSpec(('.codex', 'auth.json'), _codex_valid, _codex_expiry, False,
                           ('CODEX_HOME', '.codex')),
    'agy': _ProviderSpec(('.gemini', 'antigravity-cli', 'antigravity-oauth-token'), _agy_valid, _agy_expiry,
                         True, None),
}


def _parse_valid(raw, spec):
    """Parsed credential dict when it passes the provider's non-empty token check, else None."""
    try:
        data = json.loads(raw.decode('utf-8'))
    except (UnicodeDecodeError, ValueError, AttributeError):
        return None
    if not isinstance(data, dict) or not spec.valid(data):
        return None
    return data


def _sha256(raw):
    return hashlib.sha256(raw).hexdigest()


def resolve_tmp_root(explicit=None):
    raw = explicit or os.environ.get(TMP_ROOT_ENV)
    if raw:
        return Path(raw)
    if os.name != 'nt':
        tmpfs = Path(DEFAULT_TMPFS_ROOT)
        try:
            tmpfs.mkdir(mode=0o700, exist_ok=True)
            if os.access(tmpfs, os.W_OK):
                return tmpfs
        except OSError:
            pass
    # A dedicated subdirectory so sweeps never touch other users' temp entries.
    return Path(tempfile.gettempdir()) / 'falsify-cli-tmp'


_THREAD_LOCKS = {}
_THREAD_LOCKS_GUARD = threading.Lock()


@contextlib.contextmanager
def _provider_lock(tmp_root, provider):
    key = (str(tmp_root), provider)
    with _THREAD_LOCKS_GUARD:
        thread_lock = _THREAD_LOCKS.setdefault(key, threading.Lock())
    with thread_lock:
        if fcntl is None:
            yield
            return
        fd = os.open(str(tmp_root / f'.lock-{provider}'), os.O_RDWR | os.O_CREAT, 0o600)
        try:
            fcntl.flock(fd, fcntl.LOCK_EX)
            yield
        finally:
            os.close(fd)  # Closing the descriptor releases the flock.


def _remove_readonly(func, path, _exc):
    try:
        os.chmod(path, stat.S_IWRITE | stat.S_IREAD | stat.S_IEXEC)
    except OSError:
        pass
    if os.path.islink(path) and os.path.isdir(path):
        os.rmdir(path)  # Windows directory symlinks need rmdir, never a recursive walk.
    else:
        func(path)


def _rmtree(path):
    handler = {'onexc': _remove_readonly} if sys.version_info >= (3, 12) else {'onerror': _remove_readonly}
    shutil.rmtree(path, ignore_errors=False, **handler)


def _write_private(path, raw):
    fd = os.open(str(path), os.O_WRONLY | os.O_CREAT | os.O_EXCL | getattr(os, 'O_BINARY', 0), 0o600)
    with os.fdopen(fd, 'wb') as handle:
        handle.write(raw)


def _atomic_write(target, raw):
    fd, tmp = tempfile.mkstemp(dir=str(target.parent), prefix='.' + target.name + '.')
    try:
        with os.fdopen(fd, 'wb') as handle:
            handle.write(raw)
        os.chmod(tmp, 0o600)
        os.replace(tmp, target)
    except BaseException:
        with contextlib.suppress(OSError):
            os.unlink(tmp)
        raise


def _isolated_path(source_env):
    entries = [entry for entry in source_env.get('PATH', os.defpath).split(os.pathsep)
               if entry and os.path.isabs(entry)]
    real_home = Path.home()
    for extra in (real_home / '.local' / 'bin', real_home / '.npm-global' / 'bin'):
        if extra.is_dir() and str(extra) not in entries:
            entries.append(str(extra))
    return os.pathsep.join(dict.fromkeys(entries))


def _minimal_env(spec, root, home, tmp_dir, source_env):
    """Explicit whitelist; nothing else is inherited from the caller's environment."""
    env = {
        'PATH': _isolated_path(source_env),
        'LANG': 'C.UTF-8',
        'LC_ALL': 'C.UTF-8',
        'HOME': str(home),
        'XDG_CONFIG_HOME': str(root / 'xdg' / 'config'),
        'XDG_DATA_HOME': str(root / 'xdg' / 'data'),
        'XDG_STATE_HOME': str(root / 'xdg' / 'state'),
        'XDG_CACHE_HOME': str(root / 'xdg' / 'cache'),
        'TMPDIR': str(tmp_dir),
        'TEMP': str(tmp_dir),
        'TMP': str(tmp_dir),
    }
    keep = ('SSL_CERT_FILE', 'USER', 'LOGNAME') + (('SYSTEMROOT',) if os.name == 'nt' else ())
    for key in keep:
        if source_env.get(key):
            env[key] = source_env[key]
    if spec.home_env is not None:
        env[spec.home_env[0]] = str(home / spec.home_env[1])
    return env


def _make_layout(root, provider, raw, source_home, source_env):
    spec = _SPECS[provider]
    home, cwd, tmp_dir = root / 'home', root / 'cwd', root / 'tmp'
    root.mkdir(mode=0o700)
    for directory in (home, cwd, tmp_dir, *(root / 'xdg' / name for name in ('config', 'data', 'state', 'cache'))):
        directory.mkdir(parents=True, mode=0o700, exist_ok=True)
    auth_file = home.joinpath(*spec.relpath)
    auth_file.parent.mkdir(parents=True, mode=0o700, exist_ok=True)
    _write_private(auth_file, raw)
    if provider == 'agy':
        _link_agy_bin(source_home, auth_file.parent)
    data = _parse_valid(raw, spec)
    return IsolatedCliEnv(root=root, home=home, cwd=cwd, tmp_dir=tmp_dir,
                          env=_minimal_env(spec, root, home, tmp_dir, source_env),
                          auth_file=auth_file, base_sha256=_sha256(raw),
                          base_expiry=spec.expiry(data) if data is not None else None)


def _link_agy_bin(source_home, target_parent):
    source_bin = source_home / '.gemini' / 'antigravity-cli' / 'bin'
    if not source_bin.is_dir():
        return
    try:
        os.symlink(str(source_bin), str(target_parent / 'bin'), target_is_directory=True)
    except OSError:
        if os.name != 'nt':
            raise  # Windows without symlink privilege: the binary is still reachable via PATH.


def _read_valid_source(src, spec):
    try:
        raw = src.read_bytes()
    except OSError:
        raise AuthRequiredError() from None
    data = _parse_valid(raw, spec)
    if data is None:
        raise AuthRequiredError()
    return raw, data


def _sync_back(spec, src, ctx):
    """Phase-2 CAS: write a rotated, valid, not-older credential back to the real file."""
    if ctx.auth_file is None or not ctx.auth_file.is_file():
        return False
    raw = ctx.auth_file.read_bytes()
    if _sha256(raw) == ctx.base_sha256:
        return False
    data = _parse_valid(raw, spec)
    if data is None:
        return False
    new_expiry = spec.expiry(data)
    if new_expiry is not None and ctx.base_expiry is not None and new_expiry < ctx.base_expiry:
        return False
    try:
        cur_raw = src.read_bytes()
    except OSError:
        cur_raw = b''
    cur_data = _parse_valid(cur_raw, spec)
    cur_expiry = spec.expiry(cur_data) if cur_data is not None else None
    if _sha256(cur_raw) == ctx.base_sha256 or (
            new_expiry is not None and (cur_expiry is None or new_expiry > cur_expiry)):
        _atomic_write(src, raw)
        return True
    return False


def _refresh_if_expiring(provider, src, tmp_root, source_home, source_env, refresh_fn, margin):
    """Phase 1 (caller holds the provider lock): returns the current valid credential bytes."""
    spec = _SPECS[provider]
    raw, data = _read_valid_source(src, spec)
    expiry = spec.expiry(data)
    if (refresh_fn is None or not spec.expiry_is_deadline or expiry is None
            or expiry - time.time() > margin):
        return raw
    refresh_root = tmp_root / f'{CALL_PREFIX}refresh-{uuid.uuid4().hex}'
    try:
        ctx = _make_layout(refresh_root, provider, raw, source_home, source_env)
        try:
            refresh_fn(ctx.home, ctx.env)
        except Exception:
            pass  # A failed refresh leaves the existing token; the call reports auth itself.
        _sync_back(spec, src, ctx)
    finally:
        if refresh_root.exists():
            _rmtree(refresh_root)
    return _read_valid_source(src, spec)[0]


@contextlib.contextmanager
def isolated_cli_env(provider, *, tmp_root=None, source_home=None, source_env=None, refresh_fn=None,
                     refresh_margin_seconds=REFRESH_MARGIN_SECONDS):
    """Yield an ``IsolatedCliEnv`` for exactly one CLI call; always removes the call directory."""
    if provider not in _SPECS:
        raise ValueError('config_error')
    spec = _SPECS[provider]
    root = resolve_tmp_root(tmp_root)
    root.mkdir(parents=True, mode=0o700, exist_ok=True)
    home_src = Path(source_home) if source_home else Path.home()
    src = home_src.joinpath(*spec.relpath)
    env_src = dict(os.environ if source_env is None else source_env)
    call_root = root / f'{CALL_PREFIX}{uuid.uuid4().hex}'
    with _provider_lock(root, provider):
        raw = _refresh_if_expiring(provider, src, root, home_src, env_src, refresh_fn, refresh_margin_seconds)
        try:
            ctx = _make_layout(call_root, provider, raw, home_src, env_src)
        except BaseException:
            if call_root.exists():
                _rmtree(call_root)
            raise
    try:
        yield ctx
    finally:
        try:
            with _provider_lock(root, provider):
                _sync_back(spec, src, ctx)
        except Exception:
            pass  # Write-back is best effort; never skip removing the call directory.
        finally:
            _rmtree(call_root)


def sweep_orphans(tmp_root=None, max_age_seconds=DEFAULT_ORPHAN_AGE_SECONDS):
    """Remove stale ``call-*`` directories left by crashed workers; returns the count removed."""
    root = resolve_tmp_root(tmp_root)
    if not root.is_dir():
        return 0
    cutoff = time.time() - float(max_age_seconds)
    removed = 0
    for entry in root.iterdir():
        try:
            info = entry.lstat()
            if (not entry.name.startswith(CALL_PREFIX) or not stat.S_ISDIR(info.st_mode)
                    or info.st_mtime >= cutoff):
                continue
            _rmtree(entry)
            removed += 1
        except OSError:
            continue
    return removed
