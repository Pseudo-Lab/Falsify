"""Durable, owner-bound SQLite state and content-addressed blobs.

No job state lives only in memory: every accepted job, progress mark, result, failure and
artifact is committed here before it is reported.  Blobs are written with a temp file,
fsync and atomic rename, then referenced by SHA-256.
"""

from __future__ import annotations

import contextlib
import hashlib
import hmac
import json
import os
import sqlite3
import tempfile
import threading
import time
import uuid
from datetime import datetime, timezone
from pathlib import Path

SCHEMA_VERSION = 7
KNOWN_PRESET_HASHES = {
    '7aa78b8c9a2722212c81a2e57306884a6a5edc04ac38b08b3f2e64cd0b55c45f': 'P0',
    'e85b3e3a2ce76890cf284e4fe4c675acda87c195a58e76035fc9d640639949f6': 'P2',
    '30a8e28391b21d42bfd632f3496793f5f613a7bd281de69bc9482dbb4bb535a4': 'P0',
    '6ed64c77d672caa5c075212f584dd6a35c6cb2d1adf0435e56e9b53b6bee6ba9': 'P0',
    '802e8bf5574c4776929cefe10762824411bfeda0bff733ac4c307bf363977226': 'P0',
    '82d8c444b16ad9bd964248aeeeedff0f38f6897abe1c5683426ef21324c2e5a5': 'P2',
    'c6ae1a02de342363613b0763372e10e9ddab7fc7d00e8f6998dbe5dfd00d79a7': 'P2',
    '8a80bea02987d5949ed2973180bd434bb07fdc3df43c5e474ad334a8305cef7e': 'P2',
}
_BLUE_JOBS = """ FROM jobs j INNER JOIN uploads u ON j.upload_id=u.id AND j.owner_id=u.owner_id
                 WHERE j.state='completed' AND j.role='blue'"""
TERMINAL_STATES = frozenset({'cancelled', 'completed', 'failed', 'interrupted'})
ACTIVE_STATES = ('queued', 'running', 'cancelling')
_UNSET = object()


def utc_now():
    return datetime.now(timezone.utc).isoformat(timespec='milliseconds').replace('+00:00', 'Z')


def _dump(value):
    return json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(',', ':'))


def _load(value):
    return None if value is None else json.loads(value)


class StoreError(RuntimeError):
    def __init__(self, code):
        self.code = code
        super().__init__(code)


class StoreBusy(StoreError):
    def __init__(self, err):
        super().__init__('store_busy')
        self.sqlite_errorname = getattr(err, 'sqlite_errorname', '')


def _is_sqlite_busy(error):
    code = getattr(error, 'sqlite_errorcode', None)
    if code is not None:
        return (code & 0xFF) in (sqlite3.SQLITE_BUSY, sqlite3.SQLITE_LOCKED)
    return 'locked' in str(error).lower() or 'busy' in str(error).lower()


class StoreNotFound(StoreError):
    def __init__(self):
        super().__init__('not_found')


class IdempotencyConflict(StoreError):
    def __init__(self):
        super().__init__('idempotency_conflict')


class JobIdConflict(StoreError):
    def __init__(self):
        super().__init__('job_id_conflict')


class RuntimeBusy(StoreError):
    def __init__(self):
        super().__init__('runtime_busy')


class Store:
    """Durable state for one state directory; RuntimeService enforces a single writer."""

    def __init__(self, state_dir):
        self.state_dir = Path(state_dir)
        self.state_dir.mkdir(parents=True, exist_ok=True)
        if os.name != 'nt':
            try:
                os.chmod(self.state_dir, 0o700)
            except OSError:
                pass
        self.blob_dir = self.state_dir / 'blobs'
        self.blob_dir.mkdir(parents=True, exist_ok=True)
        self.db_path = self.state_dir / 'state.sqlite3'
        self._write_lock = threading.Lock()
        self._initialise()

    # ---------------------------------------------------------------- connection
    def _raw_connection(self, *, init=False):
        conn = None
        try:
            conn = sqlite3.connect(str(self.db_path), timeout=10.0, isolation_level=None)
            conn.row_factory = sqlite3.Row
            conn.execute('PRAGMA busy_timeout=10000')
            conn.execute('PRAGMA foreign_keys=ON')
            if init:
                conn.execute('PRAGMA journal_mode=WAL')
            conn.execute('PRAGMA synchronous=FULL')
        except Exception as err:
            if conn is not None:
                conn.close()
            if isinstance(err, sqlite3.OperationalError) and _is_sqlite_busy(err):
                raise StoreBusy(err) from err
            raise
        return conn

    @contextlib.contextmanager
    def _read(self):
        try:
            with contextlib.closing(self._raw_connection()) as conn:
                yield conn
        except sqlite3.OperationalError as err:
            if _is_sqlite_busy(err):
                raise StoreBusy(err) from err
            raise

    @contextlib.contextmanager
    def _write(self):
        with self._write_lock, self._read() as conn:
            conn.execute('BEGIN IMMEDIATE')
            with conn:
                yield conn

    def _initialise(self):
        with contextlib.closing(self._raw_connection(init=True)) as conn, conn:
            conn.execute('BEGIN IMMEDIATE')
            version = conn.execute('PRAGMA user_version').fetchone()[0]
            if version not in (0, 1, 2, 3, 4, 5, 6, SCHEMA_VERSION):
                raise StoreError('state_schema_unsupported')
            conn.execute("CREATE TABLE IF NOT EXISTS schema_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)")
            meta = conn.execute("SELECT value FROM schema_meta WHERE key='version'").fetchone()
            if meta and meta['value'] not in (str(version), str(SCHEMA_VERSION)):
                raise StoreError('state_schema_unsupported')
            self._migrate_schema(conn, version)
            conn.execute('PRAGMA user_version=%d' % SCHEMA_VERSION)
            conn.execute("INSERT INTO schema_meta(key, value) VALUES('version', ?) "
                         "ON CONFLICT(key) DO UPDATE SET value=excluded.value", (str(SCHEMA_VERSION),))
            salt = self.state_dir / '.archive_salt'
            if not salt.exists():
                with tempfile.NamedTemporaryFile(dir=self.state_dir, delete=False) as tmp:
                    tmp.write(os.urandom(32))
                os.replace(tmp.name, salt)
            self._salt = salt.read_bytes()

    def _migrate_schema(self, conn, version):
        conn.execute("""CREATE TABLE IF NOT EXISTS uploads (
            id TEXT PRIMARY KEY, owner_id TEXT NOT NULL, sha256 TEXT NOT NULL, name TEXT NOT NULL,
            mime TEXT NOT NULL, bytes INTEGER NOT NULL, created_at TEXT NOT NULL, UNIQUE(owner_id, sha256))""")
        conn.execute("""CREATE TABLE IF NOT EXISTS jobs (
            id TEXT PRIMARY KEY, owner_id TEXT NOT NULL, idempotency_key TEXT NOT NULL, request_hash TEXT NOT NULL,
            role TEXT NOT NULL, state TEXT NOT NULL, progress TEXT NOT NULL, model TEXT NOT NULL,
            effort TEXT NOT NULL, provider TEXT NOT NULL, usage TEXT, result TEXT, failure TEXT, provider_request_id TEXT,
            apply_only INTEGER NOT NULL DEFAULT 0, use_evidence INTEGER NOT NULL DEFAULT 1, upload_id TEXT,
            created_at TEXT NOT NULL, updated_at TEXT NOT NULL, completed_at TEXT, UNIQUE(owner_id, idempotency_key))""")
        conn.execute("""CREATE TABLE IF NOT EXISTS artifacts (
            id TEXT PRIMARY KEY, job_id TEXT NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
            owner_id TEXT NOT NULL, name TEXT NOT NULL, mime TEXT NOT NULL, bytes INTEGER NOT NULL,
            sha256 TEXT NOT NULL, created_at TEXT NOT NULL, UNIQUE(job_id, name))""")
        conn.execute('CREATE INDEX IF NOT EXISTS jobs_owner_state ON jobs(owner_id, state)')
        conn.execute('CREATE INDEX IF NOT EXISTS artifacts_job ON artifacts(job_id)')
        if version in (1, 2):
            columns = {row['name'] for row in conn.execute('PRAGMA table_info(jobs)')}
            for name, kind in [('apply_only', 'INTEGER NOT NULL DEFAULT 0'),
                               ('use_evidence', 'INTEGER NOT NULL DEFAULT 1'), ('upload_id', 'TEXT')]:
                if name not in columns:
                    conn.execute(f'ALTER TABLE jobs ADD COLUMN {name} {kind}')
        conn.execute("""CREATE TABLE IF NOT EXISTS archive_runs (
            archive_id TEXT PRIMARY KEY, job_id TEXT NOT NULL UNIQUE, created_at TEXT NOT NULL,
            completed_at TEXT NOT NULL, duration_sec REAL, paper_hash TEXT NOT NULL, model TEXT NOT NULL,
            effort TEXT NOT NULL, prompt_hash TEXT NOT NULL DEFAULT '', prompt_label TEXT NOT NULL DEFAULT 'custom',
            two_pass_req INTEGER, use_visual_req INTEGER, external_oracle_req INTEGER, team_up_req INTEGER, code_verify_req INTEGER,
            use_evidence INTEGER NOT NULL DEFAULT 1, max_calls INTEGER, harness_id TEXT NOT NULL DEFAULT '',
            harness_hash TEXT NOT NULL DEFAULT '', engine_version TEXT NOT NULL DEFAULT '',
            finding_count INTEGER NOT NULL DEFAULT 0, usage_json TEXT, observed_json TEXT, grade_json TEXT, graded_at TEXT,
            owner_id TEXT NOT NULL DEFAULT '', scoreable INTEGER, findings_json TEXT, grade_history_json TEXT,
            refuted_json TEXT)""")
        conn.execute('CREATE INDEX IF NOT EXISTS archive_runs_cursor ON archive_runs(completed_at DESC, archive_id DESC)')
        conn.execute('CREATE INDEX IF NOT EXISTS archive_runs_paper ON archive_runs(paper_hash)')
        columns = {row['name'] for row in conn.execute('PRAGMA table_info(archive_runs)')}
        for name, kind in [('team_up_req', 'INTEGER'), ('code_verify_req', 'INTEGER'),
                           ('owner_id', "TEXT NOT NULL DEFAULT ''"), ('scoreable', 'INTEGER'),
                           ('findings_json', 'TEXT'), ('grade_history_json', 'TEXT'), ('refuted_json', 'TEXT')]:
            if name not in columns:
                conn.execute(f'ALTER TABLE archive_runs ADD COLUMN {name} {kind}')
        if version < 4:
            self._backfill_archive_runs(conn)
        elif version in (4, 5):
            self._backfill_live_archive_findings(conn)
        elif version == 6:
            self._backfill_live_archive_refutations(conn)

    def _backfill_archive_runs(self, conn):
        for job in conn.execute('SELECT j.*, u.sha256 AS upload_sha256' + _BLUE_JOBS):
            self._archive(conn, job, {})

    def _backfill_live_archive_findings(self, conn):
        for job in conn.execute('SELECT j.*' + _BLUE_JOBS + """ AND (j.id, u.sha256) IN
                (SELECT job_id, paper_hash FROM archive_runs WHERE findings_json IS NULL)""").fetchall():
            conn.execute('UPDATE archive_runs SET owner_id=?, scoreable=?, findings_json=?, refuted_json=? WHERE job_id=?',
                         (*self._grade_source_columns(job, _load(job['result']) or {}), job['id']))

    def _backfill_live_archive_refutations(self, conn):
        for job in conn.execute('SELECT j.*' + _BLUE_JOBS + """ AND (j.id, u.sha256) IN
                (SELECT job_id, paper_hash FROM archive_runs WHERE refuted_json IS NULL)""").fetchall():
            refuted = self._grade_source_columns(job, _load(job['result']) or {})[3]
            conn.execute('UPDATE archive_runs SET refuted_json=? WHERE job_id=?', (refuted, job['id']))

    @staticmethod
    def _grade_source_columns(job, result):
        """Private owner_id, scoreable, findings_json and refuted_json values that outlive the job row."""
        from .grade_service import can_score_result, project_hosted_findings  # grade_service imports this module
        raw, refuted = result.get('findings'), result.get('refutedCandidates')
        return (job['owner_id'] if 'owner_id' in job.keys() else '', 1 if can_score_result(result) else 0,
                _dump(project_hosted_findings(raw, include_verify=True)) if isinstance(raw, list) else None,
                _dump(refuted) if refuted else None)

    @staticmethod
    def _archive(conn, job, meta):
        result = _load(job['result']) or {}
        harness, cov, sensor = (result.get(k) or {} for k in ('harness', 'coverage', 'sensorSummary'))
        visual, oracle = cov.get('visual') or {}, sensor.get('oracle') or {}
        prompt = meta.get('prompt', harness.get('instructions', '')).replace('\r\n', '\n').replace('\r', '\n').strip()
        digest = hashlib.sha256(prompt.encode()).hexdigest() if prompt else ''
        duration = datetime.fromisoformat(job['completed_at']) - datetime.fromisoformat(job['created_at'])
        conn.execute("""INSERT INTO archive_runs (archive_id, job_id, created_at, completed_at, duration_sec,
            paper_hash, model, effort, prompt_hash, prompt_label, two_pass_req, use_visual_req, external_oracle_req,
            team_up_req, code_verify_req, use_evidence, max_calls, harness_id, harness_hash, engine_version, finding_count, usage_json, observed_json,
            owner_id, scoreable, findings_json, refuted_json)
            VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(job_id) DO NOTHING""",
            (str(uuid.uuid4()), job['id'], job['created_at'], job['completed_at'], duration.total_seconds(),
             job['upload_sha256'], job['model'], job['effort'], digest, KNOWN_PRESET_HASHES.get(digest, 'custom'),
             meta.get('two_pass_req', 'verifyPass' in cov),
             meta.get('use_visual_req', visual.get('requested') is True if 'visual' in cov else None),
             meta.get('external_oracle_req', oracle.get('enabled') is True if 'oracle' in sensor else None),
             meta.get('team_up_req', 'teamUp' in cov), meta.get('code_verify_req', 'codeVerify' in cov),
             meta.get('use_evidence', job['use_evidence']), meta.get('max_calls', harness.get('maxCalls')),
             harness.get('id', ''), result.get('harnessHash', ''), meta.get('engine_version', ''),
             len(result.get('findings') or []), job['usage'], _dump(Store._observed(cov, visual, oracle, sensor)),
             *Store._grade_source_columns(job, result)))

    @staticmethod
    def _observed(cov, visual, oracle, sensor=None):
        counts = dict(visualHighDpi=visual.get('highDpi'), visualPanels=visual.get('panelCrops'),
                      vectorCharts=(sensor or {}).get('vectorCharts'), oracleRwHits=oracle.get('rwSnapshotHits'),
                      oracleClaimGroundings=oracle.get('claimGroundings'), oracleFullText=oracle.get('fullTextGrounded'))
        chunks = next((cov[k] for k in ('chunks', 'textBatches') if type(cov.get(k)) is int), None)
        vp = cov.get('verifyPass') or {}
        tu, cv = cov.get('teamUp') or {}, cov.get('codeVerify') or {}
        return dict(teamUpApplied=tu.get('applied'), teamUpHeterogeneous=tu.get('heterogeneous'),
                    codeVerifyApplied=cv.get('applied'), codeVerifyConfirmed=cv.get('confirmed'),
                    codeVerifyConsistent=cv.get('consistent'),
                    complete=cov.get('complete'), calls=cov.get('calls'), chunks=chunks,
                    verifyPassApplied=vp.get('applied'), verifyPassCrossFamily=vp.get('crossFamily'),
                    zeroDropRestored=vp.get('zeroDropRestored'), visualAttached=visual.get('attached'),
                    oracleEnabled=oracle.get('enabled'), oracleMismatches=oracle.get('mismatches'),
                    **{k: v for k, v in counts.items() if type(v) is int and v > 0})

    def _public_run(self, r):
        def slot(key, size):
            return hmac.new(self._salt, r[key].encode(), 'sha256').hexdigest()[:size]

        def flag(key):
            return None if r[key] is None else bool(r[key])

        return dict(archiveId=r['archive_id'], createdAt=r['created_at'], completedAt=r['completed_at'],
                    durationSec=r['duration_sec'], paperSlot='p_' + slot('paper_hash', 16), model=r['model'],
                    effort=r['effort'], promptLabel=r['prompt_label'], promptSlot='pr_' + slot('prompt_hash', 12),
                    twoPassReq=flag('two_pass_req'), useVisualReq=flag('use_visual_req'),
                    teamUpReq=flag('team_up_req'), codeVerifyReq=flag('code_verify_req'),
                    externalOracleReq=flag('external_oracle_req'), useEvidence=flag('use_evidence'),
                    maxCalls=r['max_calls'], harnessId=r['harness_id'], engineVersion=r['engine_version'],
                    findingCount=r['finding_count'], usage=_load(r['usage_json']), observed=_load(r['observed_json']),
                    grade=_load(r['grade_json']), gradedAt=r['graded_at'])

    def list_archive_runs(self, limit=100, before=None):
        if type(limit) is not int or not 1 <= limit <= 100:
            raise ValueError('invalid_request')
        query, args = 'SELECT * FROM archive_runs', ()
        if before is not None:
            try:
                stamp, aid = before.split('|')
                dt = datetime.fromisoformat(stamp)
                if dt.strftime('%Y-%m-%dT%H:%M:%S.%f')[:-3] + 'Z' != stamp or str(uuid.UUID(aid, version=4)) != aid:
                    raise ValueError
            except (AttributeError, ValueError):
                raise ValueError('invalid_request') from None
            query, args = query + ' WHERE (completed_at, archive_id) < (?, ?)', (stamp, aid)
        with self._read() as conn:
            rows = conn.execute(query + ' ORDER BY completed_at DESC, archive_id DESC LIMIT ?', (*args, limit + 1)).fetchall()
        items = [self._public_run(row) for row in rows[:limit]]
        cursor = items[-1]['completedAt'] + '|' + items[-1]['archiveId'] if len(rows) > limit else None
        return dict(items=items, nextBefore=cursor)

    def get_public_archive_run(self, job_id, paper_hash):
        with self._read() as conn:
            row = conn.execute('SELECT * FROM archive_runs WHERE job_id=? AND paper_hash=?',
                               (job_id, paper_hash)).fetchone()
        return self._public_run(row) if row else None

    def get_blue_job_for_grade(self, job_id, paper_hash, allowed_owners=None):
        with self._read() as conn:
            row = conn.execute('SELECT j.id, j.owner_id, j.result, u.sha256' + _BLUE_JOBS +
                               ' AND j.id=? AND u.sha256=?', (job_id, paper_hash)).fetchone()
        if row and (allowed_owners is None or row['owner_id'] in allowed_owners):
            return _load(row['result'])

    def get_grade_source(self, job_id, paper_hash, allowed_owners=None):
        """Return the live job result, or the archived findings once the job has been pruned."""
        live = self.get_blue_job_for_grade(job_id, paper_hash, allowed_owners=allowed_owners)
        if live is not None:
            return {'kind': 'live', 'result': live}
        with self._read() as conn:
            row = conn.execute("""SELECT owner_id, scoreable, findings_json FROM archive_runs
                WHERE job_id=? AND paper_hash=? AND findings_json IS NOT NULL""", (job_id, paper_hash)).fetchone()
        if row and (allowed_owners is None or (row['owner_id'] and row['owner_id'] in allowed_owners)):
            return {'kind': 'archived', 'findings': _load(row['findings_json']), 'scoreable': bool(row['scoreable'])}
        return None

    def get_archived_refuted_candidates(self, job_id, paper_hash, allowed_owners=None):
        """Grounded refutation proposals from the live job, or from its archive row once the job has been pruned."""
        with self._read() as conn:
            live = conn.execute('SELECT j.owner_id, j.result' + _BLUE_JOBS + ' AND j.id=? AND u.sha256=?',
                                (job_id, paper_hash)).fetchone()
            row = live or conn.execute("""SELECT owner_id, refuted_json FROM archive_runs
                WHERE job_id=? AND paper_hash=?""", (job_id, paper_hash)).fetchone()
        if not row or (allowed_owners is not None and not (row['owner_id'] and row['owner_id'] in allowed_owners)):
            return None
        return (_load(live['result']) or {}).get('refutedCandidates') if live else _load(row['refuted_json'])

    def record_archive_grade(self, job_id, paper_hash, grade_metrics, *, allow_regrade=False):
        with self._write() as conn:
            if allow_regrade:
                return self._replace_grade(conn, job_id, paper_hash, grade_metrics)
            return conn.execute("""UPDATE archive_runs SET grade_json=?, graded_at=?
                WHERE job_id=? AND paper_hash=? AND grade_json IS NULL""",
                (_dump(grade_metrics), utc_now(), job_id, paper_hash)).rowcount == 1

    @staticmethod
    def _replace_grade(conn, job_id, paper_hash, grade_metrics):
        row = conn.execute("""SELECT grade_json, graded_at, grade_history_json FROM archive_runs
            WHERE job_id=? AND paper_hash=?""", (job_id, paper_hash)).fetchone()
        if row is None:
            return False
        history = row['grade_history_json']
        if row['grade_json'] is not None:
            history = _dump([*(_load(history) or []),
                             {'grade': _load(row['grade_json']), 'gradedAt': row['graded_at']}])
        conn.execute("""UPDATE archive_runs SET grade_json=?, graded_at=?, grade_history_json=?
            WHERE job_id=? AND paper_hash=?""", (_dump(grade_metrics), utc_now(), history, job_id, paper_hash))
        return True

    def list_gradeable_archive_runs(self, *, regrade=False):
        with self._read() as conn:
            return [tuple(row) for row in conn.execute("""SELECT a.job_id, a.paper_hash FROM archive_runs a
                LEFT JOIN jobs j ON a.job_id=j.id WHERE (a.findings_json IS NOT NULL
                OR (j.id IS NOT NULL AND j.state='completed' AND j.role='blue'))"""
                + ('' if regrade else ' AND a.grade_json IS NULL'))]

    def list_ungraded_live_blue_jobs(self):
        with self._read() as conn:
            return [tuple(row) for row in conn.execute("""SELECT a.job_id, a.paper_hash FROM archive_runs a
                INNER JOIN jobs j ON a.job_id=j.id WHERE a.grade_json IS NULL AND j.state='completed' AND j.role='blue'""")]

    # ---------------------------------------------------------------------- blobs
    def _blob_path(self, sha):
        return self.blob_dir / sha[:2] / sha

    def _fsync_dir(self, path):
        try:
            fd = os.open(str(path), os.O_RDONLY)
        except OSError:
            return
        try:
            os.fsync(fd)
        except OSError:
            pass
        finally:
            os.close(fd)

    def _write_blob(self, data):
        sha = hashlib.sha256(data).hexdigest()
        path = self._blob_path(sha)
        if path.is_file():
            return sha
        path.parent.mkdir(parents=True, exist_ok=True)
        tmp = path.parent / ('.tmp-' + uuid.uuid4().hex)
        try:
            with open(tmp, 'xb') as handle:
                handle.write(data)
                handle.flush()
                os.fsync(handle.fileno())
            os.replace(tmp, path)
            self._fsync_dir(path.parent)
        finally:
            try:
                if tmp.exists():
                    tmp.unlink()
            except OSError:
                pass
        return sha

    def _read_blob(self, sha, expected_bytes=None):
        if not isinstance(sha, str) or len(sha) != 64 or any(c not in '0123456789abcdef' for c in sha):
            raise StoreError('state_corrupt')
        path = self._blob_path(sha)
        try:
            data = path.read_bytes()
        except OSError:
            raise StoreError('state_corrupt') from None
        if hashlib.sha256(data).hexdigest() != sha:
            raise StoreError('state_corrupt')
        if expected_bytes is not None and len(data) != expected_bytes:
            raise StoreError('state_corrupt')
        return data

    # -------------------------------------------------------------------- uploads
    @staticmethod
    def _upload(row):
        return {
            'id': row['id'],
            'ownerId': row['owner_id'],
            'sha256': row['sha256'],
            'name': row['name'],
            'mime': row['mime'],
            'bytes': row['bytes'],
            'createdAt': row['created_at'],
        }

    def put_upload(self, owner_id, name, mime, data):
        """Content-addressed per owner.  Returns ``(upload, created)``."""
        raw = bytes(data)
        sha = hashlib.sha256(raw).hexdigest()
        with self._read() as conn:
            row = conn.execute('SELECT * FROM uploads WHERE owner_id=? AND sha256=?',
                               (owner_id, sha)).fetchone()
        if row is not None:
            return self._upload(row), False
        upload_id = str(uuid.uuid4())
        created_at = utc_now()
        with self._write() as conn:
            row = conn.execute('SELECT * FROM uploads WHERE owner_id=? AND sha256=?',
                               (owner_id, sha)).fetchone()
            if row is not None:
                return self._upload(row), False
            self._write_blob(raw)
            try:
                conn.execute('INSERT INTO uploads(id, owner_id, sha256, name, mime, bytes, created_at) '
                             'VALUES(?, ?, ?, ?, ?, ?, ?)',
                             (upload_id, owner_id, sha, name, mime, len(raw), created_at))
            except sqlite3.IntegrityError:
                row = conn.execute('SELECT * FROM uploads WHERE owner_id=? AND sha256=?',
                                   (owner_id, sha)).fetchone()
                if row is not None:
                    return self._upload(row), False
                raise
            row = conn.execute('SELECT * FROM uploads WHERE id=?', (upload_id,)).fetchone()
            return self._upload(row), True

    def get_upload(self, owner_id, upload_id):
        with self._read() as conn:
            row = conn.execute('SELECT * FROM uploads WHERE owner_id=? AND id=?',
                               (owner_id, upload_id)).fetchone()
        if row is None:
            raise StoreNotFound()
        return self._upload(row)

    def read_upload_bytes(self, owner_id, upload_id):
        upload = self.get_upload(owner_id, upload_id)
        return upload, self._read_blob(upload['sha256'], upload['bytes'])

    # ----------------------------------------------------------------------- jobs
    @staticmethod
    def _job(row):
        return {
            'id': row['id'],
            'ownerId': row['owner_id'],
            'idempotencyKey': row['idempotency_key'],
            'requestHash': row['request_hash'],
            'role': row['role'],
            'state': row['state'],
            'progress': _load(row['progress']),
            'model': row['model'],
            'effort': row['effort'],
            'provider': row['provider'],
            'usage': _load(row['usage']),
            'result': _load(row['result']),
            'failure': _load(row['failure']),
            'providerRequestId': row['provider_request_id'],
            'applyOnly': bool(row['apply_only']),
            'useEvidence': bool(row['use_evidence']),
            'uploadId': row['upload_id'],
            'createdAt': row['created_at'],
            'updatedAt': row['updated_at'],
            'completedAt': row['completed_at'],
        }

    def create_job(self, *, owner_id, job_id, idempotency_key, request_hash, role,
                   model, effort, provider, progress, apply_only=False, use_evidence=True,
                   upload_id=None, max_active_jobs=None):
        """Insert a queued job or return the existing idempotent job."""
        now = utc_now()
        with self._write() as conn:
            row = conn.execute('SELECT * FROM jobs WHERE owner_id=? AND idempotency_key=?',
                               (owner_id, idempotency_key)).fetchone()
            if row is not None:
                if row['request_hash'] != request_hash:
                    raise IdempotencyConflict()
                return self._job(row), False
            if upload_id is not None and conn.execute(
                'SELECT 1 FROM uploads WHERE id=? AND owner_id=?', (upload_id, owner_id)
            ).fetchone() is None:
                raise StoreNotFound()
            if conn.execute('SELECT 1 FROM jobs WHERE id=?', (job_id,)).fetchone() is not None:
                raise JobIdConflict()
            if max_active_jobs is not None:
                active = conn.execute(
                    "SELECT COUNT(*) FROM jobs WHERE state IN ('queued', 'running')"
                ).fetchone()[0]
                if active >= max_active_jobs:
                    raise RuntimeBusy()
            try:
                conn.execute(
                    'INSERT INTO jobs(id, owner_id, idempotency_key, request_hash, role, state, '
                    'progress, model, effort, provider, apply_only, use_evidence, upload_id, '
                    'created_at, updated_at) '
                    'VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
                    (job_id, owner_id, idempotency_key, request_hash, role, 'queued',
                     _dump(progress), model, effort, provider, 1 if apply_only else 0,
                     1 if use_evidence else 0, upload_id, now, now))
            except sqlite3.IntegrityError:
                row = conn.execute('SELECT * FROM jobs WHERE owner_id=? AND idempotency_key=?',
                                   (owner_id, idempotency_key)).fetchone()
                if row is not None and row['request_hash'] == request_hash:
                    return self._job(row), False
                if row is not None:
                    raise IdempotencyConflict() from None
                raise JobIdConflict() from None
            row = conn.execute('SELECT * FROM jobs WHERE id=?', (job_id,)).fetchone()
            return self._job(row), True

    def get_job(self, owner_id, job_id):
        with self._read() as conn:
            row = conn.execute('SELECT * FROM jobs WHERE owner_id=? AND id=?',
                               (owner_id, job_id)).fetchone()
        if row is None:
            raise StoreNotFound()
        return self._job(row)

    def transition(self, owner_id, job_id, from_states, to_state, *, progress=_UNSET,
                   result=_UNSET, usage=_UNSET, failure=_UNSET,
                   provider_request_id=_UNSET, completed=False):
        if not isinstance(from_states, (tuple, list, set, frozenset)) or not from_states:
            raise ValueError('from_states required')
        now = utc_now()
        fields = ['state=?', 'updated_at=?']
        params = [to_state, now]
        if progress is not _UNSET:
            fields.append('progress=?')
            params.append(_dump(progress))
        if result is not _UNSET:
            fields.append('result=?')
            params.append(_dump(result))
        if usage is not _UNSET:
            fields.append('usage=?')
            params.append(None if usage is None else _dump(usage))
        if failure is not _UNSET:
            fields.append('failure=?')
            params.append(None if failure is None else _dump(failure))
        if provider_request_id is not _UNSET:
            fields.append('provider_request_id=?')
            params.append(provider_request_id)
        if completed:
            fields.append('completed_at=?')
            params.append(now)
        placeholders = ', '.join('?' for _ in from_states)
        params.extend([job_id, owner_id, *from_states])
        with self._write() as conn:
            cursor = conn.execute(
                'UPDATE jobs SET ' + ', '.join(fields) +
                ' WHERE id=? AND owner_id=? AND state IN (' + placeholders + ')', params)
            return cursor.rowcount == 1

    def update_progress(self, owner_id, job_id, progress):
        with self._write() as conn:
            cursor = conn.execute(
                "UPDATE jobs SET progress=?, updated_at=? "
                "WHERE id=? AND owner_id=? AND state='running'",
                (_dump(progress), utc_now(), job_id, owner_id))
            return cursor.rowcount == 1

    def request_cancel(self, owner_id, job_id):
        with self._read() as conn:
            row = conn.execute('SELECT * FROM jobs WHERE owner_id=? AND id=?',
                               (owner_id, job_id)).fetchone()
        if row is None:
            raise StoreNotFound()
        if row['state'] in TERMINAL_STATES:
            return self._job(row)
        with self._write() as conn:
            conn.execute(
                "UPDATE jobs SET state='cancelling', updated_at=? "
                "WHERE id=? AND owner_id=? AND state IN ('queued', 'running', 'cancelling')",
                (utc_now(), job_id, owner_id))
            row = conn.execute('SELECT * FROM jobs WHERE owner_id=? AND id=?',
                               (owner_id, job_id)).fetchone()
            return self._job(row)

    def mark_recovered(self, failure):
        """Mark queued/running/cancelling jobs interrupted; never schedules a replay."""
        now = utc_now()
        # Mark interrupted local inference as retryable for the owning client.
        with self._write() as conn:
            cursor = conn.execute(
                "UPDATE jobs SET state='interrupted', failure=CASE "
                "WHEN provider='agy-cli' AND state IN ('queued', 'running') THEN ? ELSE ? END, "
                "updated_at=?, completed_at=COALESCE(completed_at, ?) "
                "WHERE state IN ('queued', 'running', 'cancelling')",
                (_dump({**failure, 'retryable': True}), _dump(failure), now, now))
            return cursor.rowcount

    # ------------------------------------------------------------------ artifacts
    @staticmethod
    def _artifact(row):
        return {
            'id': row['id'],
            'name': row['name'],
            'mime': row['mime'],
            'bytes': row['bytes'],
            'sha256': row['sha256'],
        }

    def _insert_artifact(self, conn, owner_id, job_id, name, mime, sha, size, created_at):
        row = conn.execute('SELECT * FROM artifacts WHERE job_id=? AND name=?',
                           (job_id, name)).fetchone()
        if row is not None:
            if row['sha256'] == sha:
                return self._artifact(row)
            raise StoreError('artifact_conflict')
        artifact_id = str(uuid.uuid4())
        conn.execute('INSERT INTO artifacts(id, job_id, owner_id, name, mime, bytes, sha256, created_at) '
                     'VALUES(?, ?, ?, ?, ?, ?, ?, ?)',
                     (artifact_id, job_id, owner_id, name, mime, size, sha, created_at))
        row = conn.execute('SELECT * FROM artifacts WHERE id=?', (artifact_id,)).fetchone()
        return self._artifact(row)

    def add_artifact(self, owner_id, job_id, name, mime, data):
        raw = bytes(data)
        with self._write() as conn:
            job = conn.execute('SELECT 1 FROM jobs WHERE id=? AND owner_id=?',
                               (job_id, owner_id)).fetchone()
            if job is None:
                raise StoreNotFound()
            sha = self._write_blob(raw)
            return self._insert_artifact(conn, owner_id, job_id, name, mime, sha,
                                         len(raw), utc_now())

    def complete_job(self, owner_id, job_id, *, result, result_bytes, usage,
                     provider_request_id=None, artifact_name='review.json',
                     artifact_mime='application/json', progress=None, archive_meta=None):
        """Atomically persist the final progress, result and review artifact, then mark completed."""
        raw = bytes(result_bytes)
        now = utc_now()
        with self._write() as conn:
            row = conn.execute('SELECT state FROM jobs WHERE id=? AND owner_id=?',
                               (job_id, owner_id)).fetchone()
            if row is None:
                raise StoreNotFound()
            if row['state'] != 'running':
                return False
            sha = self._write_blob(raw)
            conn.execute("""UPDATE jobs SET state='completed', progress=COALESCE(?, progress), result=?, usage=?,
                         provider_request_id=?, completed_at=?, updated_at=? WHERE id=? AND owner_id=? AND state='running'""",
                         (_dump(progress) if progress is not None else None, _dump(result),
                          _dump(usage) if usage is not None else None, provider_request_id, now, now, job_id, owner_id))
            if archive_meta is not None:
                for job in conn.execute('SELECT j.*, u.sha256 AS upload_sha256' + _BLUE_JOBS + ' AND j.id=?', (job_id,)):
                    self._archive(conn, job, archive_meta)
            self._insert_artifact(conn, owner_id, job_id, artifact_name, artifact_mime,
                                  sha, len(raw), now)
            return True

    def list_artifacts(self, owner_id, job_id):
        with self._read() as conn:
            job = conn.execute('SELECT 1 FROM jobs WHERE id=? AND owner_id=?',
                               (job_id, owner_id)).fetchone()
            if job is None:
                raise StoreNotFound()
            rows = conn.execute('SELECT * FROM artifacts WHERE job_id=? ORDER BY created_at, rowid',
                                (job_id,)).fetchall()
            return [self._artifact(row) for row in rows]

    def get_artifact(self, owner_id, job_id, artifact_id):
        with self._read() as conn:
            row = conn.execute(
                'SELECT a.* FROM artifacts a JOIN jobs j ON j.id=a.job_id '
                'WHERE j.owner_id=? AND a.job_id=? AND a.id=?',
                (owner_id, job_id, artifact_id)).fetchone()
        if row is None:
            raise StoreNotFound()
        data = self._read_blob(row['sha256'], row['bytes'])
        return self._artifact(row), data

    # ------------------------------------------------------------------ retention
    def prune_jobs(self, *, retention_seconds, now=None):
        """Delete terminal jobs and unreferenced uploads outside the retention window."""
        if not retention_seconds or retention_seconds <= 0:
            return 0
        current = time.time() if now is None else float(now)
        cutoff_iso = datetime.fromtimestamp(current - retention_seconds, timezone.utc).isoformat(
            timespec='milliseconds').replace('+00:00', 'Z')
        with self._write_lock, self._read() as conn:
            conn.execute('BEGIN IMMEDIATE')
            with conn:
                rows = conn.execute(
                    "SELECT id FROM jobs WHERE state IN ('cancelled', 'completed', 'failed', 'interrupted') "
                    "AND COALESCE(completed_at, updated_at) < ?", (cutoff_iso,)).fetchall()
                job_ids = [row['id'] for row in rows]
                for job_id in job_ids:
                    conn.execute('DELETE FROM jobs WHERE id=?', (job_id,))
                uploads = conn.execute(
                    "DELETE FROM uploads WHERE created_at < ? "
                    "AND id NOT IN (SELECT upload_id FROM jobs WHERE upload_id IS NOT NULL)",
                    (cutoff_iso,)).rowcount
            if job_ids or uploads:
                self._collect_blobs(conn)
        return len(job_ids)

    def _collect_blobs(self, conn=None):
        with self._read() if conn is None else contextlib.nullcontext(conn) as conn:
            referenced = {row['sha256'] for row in
                          conn.execute('SELECT sha256 FROM uploads UNION SELECT sha256 FROM artifacts')}
        try:
            candidates = list(self.blob_dir.glob('*/*'))
        except OSError:
            return
        for path in candidates:
            if path.name.startswith('.tmp-'):
                continue
            if path.name not in referenced:
                try:
                    path.unlink()
                except OSError:
                    pass

    def queue_counts(self):
        with self._read() as conn:
            rows = conn.execute(
                "SELECT state, model, count(*) AS cnt FROM jobs "
                "WHERE state IN ('queued', 'running', 'cancelling') GROUP BY state, model"
            ).fetchall()
        running = queued = 0
        by_model = {}
        for row in rows:
            cnt = int(row['cnt'])
            if row['state'] == 'queued':
                queued += cnt
            else:
                running += cnt
            if row['model']:
                by_model[row['model']] = by_model.get(row['model'], 0) + cnt
        return {'running': running, 'queued': queued, 'byModel': by_model}

    def ping(self):
        try:
            with self._read() as conn:
                conn.execute('SELECT 1').fetchone()
            return True
        except Exception:
            return False
