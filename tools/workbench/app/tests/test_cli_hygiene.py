"""Ephemeral HOME isolation and single-use OAuth CAS write-back; no real CLI calls."""

import json
import os
from pathlib import Path
import sys
import tempfile
import threading
import time
import unittest
from unittest.mock import patch

LOCAL = Path(__file__).resolve().parents[1] / 'local'
if str(LOCAL) not in sys.path:
    sys.path.insert(0, str(LOCAL))

import cli_hygiene
from cli_hygiene import AuthRequiredError, isolated_cli_env, sweep_orphans

NOISE = ('history.jsonl', 'memories_1.sqlite', 'config.toml', 'settings.json')
NOISE_DIRS = ('projects', 'brain', 'skills', 'sessions', 'plugins')
SECRET_ENV = {
    'ANTHROPIC_API_KEY': 'sk-ant', 'OPENAI_API_KEY': 'sk-oai', 'FALSIFY_TOKEN': 'f', 'HOSTED_AI_KEY': 'h',
    'CLAUDECODE': '1', 'CLAUDE_CODE_ENTRYPOINT': 'cli', 'GEMINI_API_KEY': 'g', 'GOOGLE_API_KEY': 'g',
    'STACKBITE_TOKEN': 's', 'CLOUDFLARE_API_TOKEN': 'c', 'CONFLUENCE_TOKEN': 'c', 'CODEX_THREAD_ID': 't',
    'CODEX_SESSION_ID': 's', 'MY_SECRET_VALUE': 'x', 'GH_AUTH_TOKEN': 'x', 'KEEP_ME': 'no',
}


def claude_cred(expires_in=3600.0, access='acc-1', refresh='ref-1'):
    return {'claudeAiOauth': {'accessToken': access, 'refreshToken': refresh,
                              'expiresAt': int((time.time() + expires_in) * 1000)}}


def codex_cred(access='acc-1', refresh='ref-1', last_refresh='2026-12-01T00:00:00Z'):
    return {'auth_mode': 'chatgpt', 'tokens': {'access_token': access, 'refresh_token': refresh},
            'last_refresh': last_refresh}


def agy_cred(expiry='2099-01-01T00:00:00.123456789+00:00', access='acc-1', refresh='ref-1'):
    return {'token': {'access_token': access, 'refresh_token': refresh, 'expiry': expiry}}


AUTH_REL = {
    'claude': ('.claude', '.credentials.json'),
    'codex': ('.codex', 'auth.json'),
    'agy': ('.gemini', 'antigravity-cli', 'antigravity-oauth-token'),
}


def snapshot(root):
    return {str(p.relative_to(root)): (p.read_bytes() if p.is_file() else None)
            for p in sorted(Path(root).rglob('*'))}


class HygieneCase(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory(prefix='cli-hyg-')
        self.addCleanup(self._tmp.cleanup)
        base = Path(self._tmp.name)
        self.home, self.tmp_root = base / 'home', base / 'tmpfs'
        self.home.mkdir()
        for provider_dir in ('.claude', '.codex', '.gemini/antigravity-cli'):
            folder = self.home / provider_dir
            folder.mkdir(parents=True)
            for name in NOISE:
                (folder / name).write_text('private', encoding='utf-8')
            for name in NOISE_DIRS:
                (folder / name).mkdir()
                (folder / name / 'item.txt').write_text('private', encoding='utf-8')
        (self.home / '.gemini' / 'antigravity-cli' / 'bin').mkdir()
        (self.home / '.gemini' / 'antigravity-cli' / 'bin' / 'agy').write_text('bin', encoding='utf-8')

    def put(self, provider, data):
        path = self.home.joinpath(*AUTH_REL[provider])
        path.write_bytes(data if isinstance(data, bytes) else json.dumps(data).encode())
        return path

    def env(self, provider, **kwargs):
        return isolated_cli_env(provider, tmp_root=self.tmp_root, source_home=self.home,
                                source_env={'PATH': os.environ.get('PATH', ''), 'USER': 'op', **SECRET_ENV}, **kwargs)

    def call_dirs(self):
        return [p for p in self.tmp_root.iterdir() if p.name.startswith('call-')] if self.tmp_root.exists() else []


class EnvironmentAndCopyTests(HygieneCase):
    def test_minimal_env_whitelist(self):
        for provider, cred in (('claude', claude_cred()), ('codex', codex_cred()), ('agy', agy_cred())):
            self.put(provider, cred)
            with self.env(provider) as ctx:
                for key in SECRET_ENV:
                    self.assertNotIn(key, ctx.env)
                self.assertEqual(ctx.env['HOME'], str(ctx.home))
                self.assertEqual(ctx.env['LANG'], 'C.UTF-8')
                self.assertEqual(ctx.env['LC_ALL'], 'C.UTF-8')
                self.assertEqual(ctx.env['USER'], 'op')
                for key in ('TMPDIR', 'TEMP', 'TMP'):
                    self.assertEqual(ctx.env[key], str(ctx.tmp_dir))
                self.assertEqual(ctx.env['XDG_CONFIG_HOME'], str(ctx.root / 'xdg' / 'config'))
                self.assertTrue(ctx.cwd.is_dir() and not any(ctx.cwd.iterdir()))
                if provider == 'claude':
                    self.assertEqual(ctx.env['CLAUDE_CONFIG_DIR'], str(ctx.home / '.claude'))
                if provider == 'codex':
                    self.assertEqual(ctx.env['CODEX_HOME'], str(ctx.home / '.codex'))
                self.assertNotIn('CODEX_HOME' if provider != 'codex' else 'CLAUDE_CONFIG_DIR', ctx.env)

    def test_only_auth_file_copied_and_source_untouched(self):
        for provider, cred in (('claude', claude_cred()), ('codex', codex_cred()), ('agy', agy_cred())):
            self.put(provider, cred)
            before = snapshot(self.home)
            with self.env(provider) as ctx:
                files = sorted(str(p.relative_to(ctx.home)) for p in ctx.home.rglob('*')
                               if p.is_file() and not p.is_symlink() and 'bin' not in p.relative_to(ctx.home).parts)
                self.assertEqual(files, [str(Path(*AUTH_REL[provider]))])
                for name in NOISE + NOISE_DIRS:
                    self.assertEqual(list(ctx.home.rglob(name)), [])
                self.assertEqual(ctx.auth_file.read_bytes(), self.home.joinpath(*AUTH_REL[provider]).read_bytes())
                link = ctx.home / '.gemini' / 'antigravity-cli' / 'bin'
                if provider == 'agy' and link.exists():
                    self.assertTrue(link.is_symlink())
                    self.assertEqual(Path(os.readlink(link)), self.home / '.gemini' / 'antigravity-cli' / 'bin')
                root = ctx.root
            self.assertFalse(root.exists())
            self.assertEqual(snapshot(self.home), before)
            self.assertEqual(self.call_dirs(), [])

    def test_call_root_deleted_on_exception(self):
        self.put('claude', claude_cred())
        with self.assertRaises(RuntimeError):
            with self.env('claude') as ctx:
                root = ctx.root
                (ctx.tmp_dir / 'scratch.txt').write_text('x', encoding='utf-8')
                raise RuntimeError('boom')
        self.assertFalse(root.exists())
        self.assertEqual(self.call_dirs(), [])

    def test_missing_or_invalid_auth_raises_before_env(self):
        cases = [('claude', None), ('claude', {'claudeAiOauth': {'accessToken': '', 'refreshToken': 'r'}}),
                 ('codex', {'auth_mode': 'apikey', 'OPENAI_API_KEY': 'x'}),
                 ('codex', {'auth_mode': 'chatgpt', 'tokens': {'access_token': 'a', 'refresh_token': ' '}}),
                 ('agy', {'token': {}}), ('agy', b'not json')]
        for provider, cred in cases:
            with self.subTest(provider=provider, cred=cred):
                path = self.home.joinpath(*AUTH_REL[provider])
                if path.exists():
                    path.unlink()
                if cred is not None:
                    self.put(provider, cred)
                with self.assertRaises(AuthRequiredError) as caught:
                    with self.env(provider):
                        self.fail('env must not be yielded')
                self.assertIsInstance(caught.exception, ValueError)
                self.assertEqual(str(caught.exception), 'auth_required')
                self.assertEqual(self.call_dirs(), [])

    def test_unknown_provider_rejected(self):
        with self.assertRaises(ValueError):
            with isolated_cli_env('gemini', tmp_root=self.tmp_root, source_home=self.home):
                pass


class CasWriteBackTests(HygieneCase):
    def test_rotated_newer_token_written_back(self):
        src = self.put('claude', claude_cred(600))
        rotated = claude_cred(7200, access='acc-2', refresh='ref-2')
        with self.env('claude') as ctx:
            ctx.auth_file.write_text(json.dumps(rotated), encoding='utf-8')
        self.assertEqual(json.loads(src.read_text(encoding='utf-8')), rotated)
        self.assertEqual(sorted(p.name for p in src.parent.iterdir() if p.name.startswith('.credentials')),
                         ['.credentials.json'])

    def test_cleared_or_invalid_token_rejected(self):
        original = claude_cred(3600)
        cleared = [b'{}', json.dumps({'claudeAiOauth': {'accessToken': '', 'refreshToken': ''}}).encode(),
                   json.dumps({'claudeAiOauth': {'accessToken': 'a', 'refreshToken': 'r', 'expiresAt': 0}}).encode(),
                   b'{not json', b'']
        for raw in cleared:
            with self.subTest(raw=raw):
                src = self.put('claude', original)
                before = src.read_bytes()
                with self.env('claude') as ctx:
                    ctx.auth_file.write_bytes(raw)
                self.assertEqual(src.read_bytes(), before)

    def test_deleted_auth_file_is_not_written_back(self):
        src = self.put('agy', agy_cred())
        before = src.read_bytes()
        with self.env('agy') as ctx:
            ctx.auth_file.unlink()
        self.assertEqual(src.read_bytes(), before)

    def test_stale_token_rejected_when_other_worker_wrote_newer(self):
        src = self.put('claude', claude_cred(600))
        newer_by_other = claude_cred(9000, access='acc-other', refresh='ref-other')
        stale = claude_cred(3600, access='acc-mine', refresh='ref-mine')
        with self.env('claude') as ctx:
            src.write_text(json.dumps(newer_by_other), encoding='utf-8')
            ctx.auth_file.write_text(json.dumps(stale), encoding='utf-8')
        self.assertEqual(json.loads(src.read_text(encoding='utf-8')), newer_by_other)

    def test_newer_token_wins_over_concurrent_older_write(self):
        src = self.put('agy', agy_cred('2026-12-15T00:00:00Z'))
        other = agy_cred('2026-12-16T00:00:00Z', access='acc-other', refresh='ref-other')
        mine = agy_cred('2026-12-17T00:00:00Z', access='acc-mine', refresh='ref-mine')
        with self.env('agy') as ctx:
            src.write_text(json.dumps(other), encoding='utf-8')
            ctx.auth_file.write_text(json.dumps(mine), encoding='utf-8')
        self.assertEqual(json.loads(src.read_text(encoding='utf-8')), mine)

    def test_codex_rotation_written_back_and_invalid_rejected(self):
        src = self.put('codex', codex_cred())
        rotated = codex_cred('acc-2', 'ref-2', '2026-12-15T00:00:00Z')
        with self.env('codex') as ctx:
            ctx.auth_file.write_text(json.dumps(rotated), encoding='utf-8')
        self.assertEqual(json.loads(src.read_text(encoding='utf-8')), rotated)
        with self.env('codex') as ctx:
            ctx.auth_file.write_text(json.dumps({'auth_mode': 'chatgpt', 'tokens': {}}), encoding='utf-8')
        self.assertEqual(json.loads(src.read_text(encoding='utf-8')), rotated)

    def test_write_back_failure_still_removes_call_root(self):
        self.put('claude', claude_cred(600))
        with patch.object(cli_hygiene, '_atomic_write', side_effect=OSError('disk')):
            with self.env('claude') as ctx:
                ctx.auth_file.write_text(json.dumps(claude_cred(7200, access='a2', refresh='r2')), encoding='utf-8')
                root = ctx.root
        self.assertFalse(root.exists())


class PreCallRefreshTests(HygieneCase):
    def test_refresh_runs_once_when_expiring(self):
        src = self.put('claude', claude_cred(60))
        refreshed = claude_cred(7200, access='acc-new', refresh='ref-new')
        calls = []

        def refresh_fn(home, env):
            calls.append((home, env['HOME']))
            self.assertEqual(env['HOME'], str(home))
            (home / '.claude' / '.credentials.json').write_text(json.dumps(refreshed), encoding='utf-8')

        with self.env('claude', refresh_fn=refresh_fn) as ctx:
            self.assertEqual(json.loads(ctx.auth_file.read_text(encoding='utf-8')), refreshed)
            self.assertNotEqual(ctx.home, calls[0][0])
        self.assertEqual(len(calls), 1)
        self.assertFalse(calls[0][0].exists())
        self.assertEqual(json.loads(src.read_text(encoding='utf-8')), refreshed)
        self.assertEqual(self.call_dirs(), [])

    def test_refresh_skipped_when_fresh(self):
        self.put('claude', claude_cred(3600))
        calls = []
        with self.env('claude', refresh_fn=lambda home, env: calls.append(home)):
            pass
        self.assertEqual(calls, [])

    def test_failed_refresh_keeps_existing_token(self):
        src = self.put('claude', claude_cred(60))
        before = src.read_bytes()

        def refresh_fn(home, env):
            (home / '.claude' / '.credentials.json').write_bytes(b'{}')
            raise TimeoutError('timeout')

        with self.env('claude', refresh_fn=refresh_fn) as ctx:
            self.assertEqual(ctx.auth_file.read_bytes(), before)
        self.assertEqual(src.read_bytes(), before)

    def test_concurrent_workers_refresh_single_use_token_once(self):
        self.put('claude', claude_cred(60))
        calls = []

        def refresh_fn(home, env):
            calls.append(1)
            time.sleep(0.05)
            (home / '.claude' / '.credentials.json').write_text(
                json.dumps(claude_cred(7200, access='acc-n', refresh='ref-n')), encoding='utf-8')

        errors = []

        def worker():
            try:
                with self.env('claude', refresh_fn=refresh_fn):
                    time.sleep(0.01)
            except Exception as error:  # pragma: no cover - surfaced below
                errors.append(error)

        threads = [threading.Thread(target=worker) for _ in range(8)]
        for thread in threads:
            thread.start()
        for thread in threads:
            thread.join()
        self.assertEqual(errors, [])
        self.assertEqual(len(calls), 1)


class SweepAndRootTests(HygieneCase):
    def test_sweep_removes_only_old_call_dirs(self):
        self.tmp_root.mkdir()
        old, fresh = self.tmp_root / 'call-old', self.tmp_root / 'call-fresh'
        other = self.tmp_root / 'keep-dir'
        for folder in (old, fresh, other):
            (folder / 'home').mkdir(parents=True)
        lock = self.tmp_root / '.lock-claude'
        lock.write_text('', encoding='utf-8')
        past = time.time() - 3600
        for path in (old, other, lock):
            os.utime(path, (past, past))
        self.assertEqual(sweep_orphans(self.tmp_root, max_age_seconds=660.0), 1)
        self.assertFalse(old.exists())
        self.assertTrue(fresh.exists() and other.exists() and lock.exists())
        self.assertEqual(sweep_orphans(self.tmp_root / 'missing'), 0)

    def test_resolve_tmp_root(self):
        self.assertEqual(cli_hygiene.resolve_tmp_root(self.tmp_root), self.tmp_root)
        with patch.dict(os.environ, {cli_hygiene.TMP_ROOT_ENV: str(self.tmp_root)}):
            self.assertEqual(cli_hygiene.resolve_tmp_root(), self.tmp_root)
        with patch.dict(os.environ, {cli_hygiene.TMP_ROOT_ENV: ''}), \
                patch.object(cli_hygiene, 'DEFAULT_TMPFS_ROOT', str(self.tmp_root / 'run')), \
                patch.object(cli_hygiene.os, 'access', return_value=False):
            self.assertEqual(cli_hygiene.resolve_tmp_root(), Path(tempfile.gettempdir()) / 'falsify-cli-tmp')


if __name__ == '__main__':
    unittest.main()
