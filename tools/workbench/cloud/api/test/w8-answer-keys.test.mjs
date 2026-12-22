// Offline mocked tests for published answer keys (GET /v1/w8/answer-keys, POST /v1/w8/grade).
// No live network calls: Confluence and the hosted AI runtime are both stubbed.
import assert from 'node:assert/strict';
import { afterEach, describe, test } from 'node:test';
import { confluenceInternal } from '../src/confluence.mjs';
import { handleW8, matchW8, w8RequestBudgetMs } from '../src/w8-team.mjs';
import { W8_DEFAULT_LIBRARY_PARENT_ID as ROOT } from '../src/w8-paper-sync.mjs';
import { setAiFetchForTests } from '../src/ai-runtime-client.mjs';
import { atlassianOwner } from '../src/ai-identity.mjs';

const CLOUD = '33333333-3333-3333-3333-333333333333';
const T0 = 1_700_300_000_000;
const HASH = 'ab'.repeat(32);
const OTHER = 'cd'.repeat(32);
const env = {
  ATLASSIAN_CLIENT_ID: 'falsify-test-client',
  ATLASSIAN_CLIENT_SECRET: 'synthetic-answer-key-secret',
  ATLASSIAN_CALLBACK_URL: 'https://worker.example/v1/confluence/auth/callback',
  CONFLUENCE_PARENT_PAGE_ID: '8355842',
  CONFLUENCE_SESSION_KEY: Buffer.alloc(32, 9).toString('base64'),
  AI_RUNTIME_URL: 'https://runtime.example',
  HOSTED_AI_SERVICE_TOKEN: 'synthetic-service-token-0001',
};
const ledger = (fileHash = HASH) => ({
  schema: 'falsify.red-gold-ledger.v1',
  week: 'W8',
  paper: { fileHash },
  defects: [{ id: 'D1', claim: 'c1' }, { id: 'D2', claim: 'c2' }],
});
const keyAttachment = (id, comment, extra = {}) => ({
  id, pageId: ROOT, status: 'current', mediaType: 'application/json', title: 'answer-key-W8.json', comment, ...extra,
});
const jsonRes = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

// attachments: list entries, or cursor => list page; files: attachment id -> ledger object served by the download endpoint.
function mockConfluence(attachments, files = {}) {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    const u = new URL(url);
    calls.push(u.pathname + u.search);
    assert.equal(init.method || 'GET', 'GET');
    if (u.pathname === '/oauth/token/accessible-resources') return jsonRes(200, [{ id: CLOUD, url: 'https://falsify.atlassian.net', scopes: [] }]);
    const wiki = u.pathname.slice(u.pathname.indexOf('/wiki/'));
    if (wiki === '/wiki/rest/api/user/current') {
      assert.equal(new Headers(init.headers).get('Authorization'), 'Bearer access-0');
      return jsonRes(200, { accountId: 'acct-alpha' });
    }
    if (wiki === '/wiki/api/v2/spaces/65737') return jsonRes(200, { id: '65737', key: 'Falsify' });
    if (wiki === '/wiki/api/v2/pages/' + ROOT) return jsonRes(200, { id: ROOT, spaceId: '65737', status: 'current' });
    if (wiki.endsWith('/restriction-state')) return jsonRes(200, { state: 'OPEN' });
    if (wiki.endsWith('/ancestors')) return jsonRes(200, { results: [] });
    if (wiki.endsWith('/attachments')) {
      return jsonRes(200, typeof attachments === 'function' ? attachments(u.searchParams.get('cursor')) : { results: attachments });
    }
    const dl = /\/child\/attachment\/([^/]+)\/download$/.exec(wiki);
    if (dl && files[dl[1]]) return jsonRes(200, files[dl[1]]);
    return new Response('not found', { status: 404 });
  };
  return { calls, fetchImpl };
}

async function call(path, { method = 'GET', auth = true, body, fetchImpl } = {}) {
  const headers = {};
  if (auth) {
    const key = await confluenceInternal.aesKey(env);
    const session = {
      purpose: confluenceInternal.SESSION_PURPOSE, accessToken: 'access-0', refreshToken: 'refresh-0',
      accessExp: T0 + 3_600_000, envelopeExp: T0 + 86_400_000, rotations: 0, cloudId: CLOUD,
    };
    headers.Authorization = 'Bearer ' + await confluenceInternal.seal(key, confluenceInternal.SESSION_PURPOSE, session);
  }
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const request = new Request('https://worker.example' + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const url = new URL(request.url);
  return handleW8({ request, env, url, match: matchW8(url.pathname), settings: { origins: new Set() }, fetchImpl, now: () => T0 });
}

// Stubs the runtime; returns the recorded calls.
function stubRuntime(respond) {
  const calls = [];
  setAiFetchForTests(async (url, init) => { calls.push({ url, init }); return respond(); });
  return calls;
}
const GRADING = { model: 'grader-1', items: [{ defectId: 'D1', matched: true }], excludedMatches: [] };

afterEach(() => setAiFetchForTests(null));

describe('GET /v1/w8/answer-keys', () => {
  test('reports the published key for a paper hash', async () => {
    const mock = mockConfluence(
      [keyAttachment('att1', 'sha256:' + OTHER), keyAttachment('att2', ' SHA256:' + HASH.toUpperCase() + ' ')],
      { att2: ledger() },
    );
    const res = await call('/v1/w8/answer-keys?fileHash=' + HASH.toUpperCase(), { fetchImpl: mock.fetchImpl });
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { ok: true, available: true, week: 'W8', defectCount: 2 });
    assert.ok(mock.calls.some(c => c.includes('/attachments?limit=25&status=current&mediaType=application%2Fjson')));
    assert.equal(mock.calls.filter(c => c.endsWith('/download')).length, 1, 'only the matching key is downloaded');
  });

  test('follows the list cursor past the first page', async () => {
    const next = '/wiki/api/v2/pages/' + ROOT + '/attachments?cursor=page2';
    const mock = mockConfluence(cursor => (cursor === 'page2'
      ? { results: [keyAttachment('att9', 'sha256:' + HASH)] }
      : { results: [keyAttachment('att1', 'sha256:' + OTHER)], _links: { next } }), { att9: ledger() });
    const res = await call('/v1/w8/answer-keys?fileHash=' + HASH, { fetchImpl: mock.fetchImpl });
    assert.equal((await res.json()).available, true);
  });

  test('is unavailable when no attachment qualifies', async () => {
    const wrong = [
      keyAttachment('att1', 'sha256:' + OTHER),
      keyAttachment('att2', undefined),
      keyAttachment('att3', 'sha256:' + HASH, { title: 'state.json' }),
      keyAttachment('att4', 'sha256:' + HASH, { mediaType: 'application/pdf' }),
      keyAttachment('att5', 'sha256:' + HASH, { status: 'trashed' }),
      keyAttachment('att6', 'sha256:' + HASH, { pageId: '55667788' }),
    ];
    const files = Object.fromEntries(wrong.map(a => [a.id, ledger()]));
    const mock = mockConfluence(wrong, files);
    const res = await call('/v1/w8/answer-keys?fileHash=' + HASH, { fetchImpl: mock.fetchImpl });
    assert.deepEqual(await res.json(), { ok: true, available: false });
    assert.equal(mock.calls.filter(c => c.endsWith('/download')).length, 0);
  });

  test('is unavailable when the comment points at a key for another paper', async () => {
    const mock = mockConfluence([keyAttachment('att1', 'sha256:' + HASH)], { att1: ledger(OTHER) });
    const res = await call('/v1/w8/answer-keys?fileHash=' + HASH, { fetchImpl: mock.fetchImpl });
    assert.deepEqual(await res.json(), { ok: true, available: false });
  });

  test('rejects a missing or malformed fileHash and an unauthenticated caller', async () => {
    const mock = mockConfluence([]);
    for (const path of ['/v1/w8/answer-keys', '/v1/w8/answer-keys?fileHash=abc', '/v1/w8/answer-keys?fileHash=' + 'g'.repeat(64)]) {
      const res = await call(path, { fetchImpl: mock.fetchImpl });
      assert.equal(res.status, 400, path);
      assert.equal((await res.json()).error.code, 'invalid_request');
    }
    const noAuth = await call('/v1/w8/answer-keys?fileHash=' + HASH, { auth: false, fetchImpl: mock.fetchImpl });
    assert.equal(noAuth.status, 401);
    assert.equal(mock.calls.length, 0);
  });
});

describe('GET /v1/w8/answer-keys?list=1', () => {
  const hashN = n => n.toString(16).padStart(2, '0').repeat(32);

  test('lists published key metadata by lowercase hash without defects', async () => {
    const mock = mockConfluence([keyAttachment('att2', ' SHA256:' + HASH.toUpperCase() + ' ')], { att2: ledger() });
    const res = await call('/v1/w8/answer-keys?list=1', { fetchImpl: mock.fetchImpl });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('Cache-Control'), 'no-store');
    const body = await res.json();
    assert.deepEqual(body, { ok: true, items: { [HASH]: { week: 'W8', defectCount: 2 } } });
    assert.equal(JSON.stringify(body).includes('D1'), false);
  });

  test('follows the cursor and keeps the first key per hash', async () => {
    const next = '/wiki/api/v2/pages/' + ROOT + '/attachments?cursor=page2';
    const mock = mockConfluence(cursor => (cursor === 'page2'
      ? { results: [keyAttachment('att3', 'sha256:' + HASH), keyAttachment('att4', 'sha256:' + OTHER)] }
      : { results: [keyAttachment('att1', 'sha256:' + HASH)], _links: { next } }),
    { att1: ledger(), att3: { ...ledger(), week: 'W9' }, att4: ledger(OTHER) });
    const res = await call('/v1/w8/answer-keys?list=1', { fetchImpl: mock.fetchImpl });
    assert.deepEqual((await res.json()).items, {
      [HASH]: { week: 'W8', defectCount: 2 },
      [OTHER]: { week: 'W8', defectCount: 2 },
    });
    assert.equal(mock.calls.some(c => c.includes('/att3/download')), false);
  });

  test('skips non-keys, broken JSON, mismatched hashes, missing and oversized keys', async () => {
    const h = [1, 2, 3, 4, 5, 6, 7].map(hashN);
    const attachments = [
      keyAttachment('att1', 'sha256:' + h[0], { title: 'state.json' }),
      keyAttachment('att2', 'sha256:' + h[1], { status: undefined }),
      keyAttachment('att3', 'sha256:' + h[2]),
      keyAttachment('att4', 'sha256:' + h[3]),
      keyAttachment('att5', 'sha256:' + h[4]),
      keyAttachment('att6', 'sha256:' + h[5], { fileSize: 600 * 1024 }),
      keyAttachment('att7', 'sha256:' + h[6]),
      keyAttachment('att8', 'sha256:' + HASH),
      keyAttachment('att9', 'note: ' + OTHER),
    ];
    const files = {
      att1: ledger(h[0]), att2: ledger(h[1]), att3: ledger(h[2]), att4: ledger(OTHER),
      att6: ledger(h[5]), att7: { ...ledger(h[6]), pad: 'x'.repeat(600 * 1024) }, att8: ledger(), att9: ledger(OTHER),
    };
    const mock = mockConfluence(attachments, files);
    const fetchImpl = async (url, init) => (url.includes('/att3/download') ? new Response('{"schema":', { status: 200 }) : mock.fetchImpl(url, init));
    const res = await call('/v1/w8/answer-keys?list=1', { fetchImpl });
    assert.equal(res.status, 200);
    assert.deepEqual((await res.json()).items, { [HASH]: { week: 'W8', defectCount: 2 } });
    for (const id of ['att1', 'att2', 'att6', 'att9']) assert.equal(mock.calls.some(c => c.includes('/' + id + '/download')), false, id);
    for (const id of ['att4', 'att5', 'att7']) assert.equal(mock.calls.some(c => c.includes('/' + id + '/download')), true, id);
  });

  test('propagates an upstream rate limit from a key download', async () => {
    const mock = mockConfluence([keyAttachment('att1', 'sha256:' + HASH)]);
    const fetchImpl = async (url, init) => (url.includes('/download') ? new Response('slow down', { status: 429 }) : mock.fetchImpl(url, init));
    const res = await call('/v1/w8/answer-keys?list=1', { fetchImpl });
    assert.equal(res.status, 429);
    assert.equal((await res.json()).error.code, 'rate_limited');
  });

  test('downloads keys with bounded concurrency', async () => {
    const attachments = Array.from({ length: 7 }, (_, i) => keyAttachment('att' + (i + 1), 'sha256:' + hashN(i + 1)));
    const files = Object.fromEntries(attachments.map((a, i) => [a.id, ledger(hashN(i + 1))]));
    const mock = mockConfluence(attachments, files);
    let active = 0, peak = 0;
    const fetchImpl = async (url, init) => {
      if (!url.includes('/download')) return mock.fetchImpl(url, init);
      active++; peak = Math.max(peak, active);
      await new Promise(resolve => setTimeout(resolve, 20));
      active--;
      return mock.fetchImpl(url, init);
    };
    const res = await call('/v1/w8/answer-keys?list=1', { fetchImpl });
    assert.equal(Object.keys((await res.json()).items).length, 7);
    assert.ok(peak > 1 && peak <= 5, `peak ${peak}`);
  });

  test('rejects list with fileHash, list=0, and an unauthenticated caller', async () => {
    const mock = mockConfluence([]);
    for (const path of ['/v1/w8/answer-keys?list=1&fileHash=' + HASH, '/v1/w8/answer-keys?list=0']) {
      const res = await call(path, { fetchImpl: mock.fetchImpl });
      assert.equal(res.status, 400, path);
      assert.equal((await res.json()).error.code, 'invalid_request');
    }
    const noAuth = await call('/v1/w8/answer-keys?list=1', { auth: false, fetchImpl: mock.fetchImpl });
    assert.equal(noAuth.status, 401);
    assert.equal(mock.calls.length, 0);
  });
});

describe('POST /v1/w8/grade', () => {
  const published = () => mockConfluence([keyAttachment('att1', 'sha256:' + HASH)], { att1: ledger() });
  const findings = [{ id: 'F1', text: 'finding' }];
  const jobId = '11111111-1111-4111-8111-111111111111';
  const grade = (mock, body = { fileHash: HASH, findings }) => call('/v1/w8/grade', { method: 'POST', body, fetchImpl: mock.fetchImpl });

  test('empty keys require explicit clean control and the runtime archive stays private', async () => {
    const key = { ...ledger(), defects: [], cleanControl: true };
    const mock = () => mockConfluence([keyAttachment('att1', 'sha256:' + HASH)], { att1: key });
    const grading = { ...GRADING, items: [], cleanControl: true };
    const calls = stubRuntime(() => jsonRes(200, { ...grading, archiveRun: { jobId } }));
    assert.deepEqual(await (await grade(mock())).json(), { ok: true, answerKey: key, grading });
    key.cleanControl = 'true';
    assert.equal((await grade(mock())).status, 404);
    assert.equal(calls.length, 1);
  });

  test('grades findings against the published key through the runtime', async () => {
    const runtime = stubRuntime(() => jsonRes(200, { ...GRADING, cleanControl: 1, usage: { tokens: 9 } }));
    const mock = published();
    const res = await grade(mock);
    assert.ok(!mock.calls.some(path => path.endsWith('/user/current')));
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { ok: true, answerKey: ledger(), grading: GRADING });
    assert.equal(runtime.length, 1);
    assert.equal(runtime[0].url, 'https://runtime.example/internal/v1/grade');
    assert.equal(runtime[0].init.method, 'POST');
    assert.equal(runtime[0].init.headers['X-Falsify-Owner-Id'], 'w8:grade');
    assert.deepEqual(JSON.parse(runtime[0].init.body), { answerKey: ledger(), findings });
  });

  test('grades a job as the current Confluence user and ignores any supplied owner', async () => {
    const runtime = stubRuntime(() => jsonRes(200, GRADING));
    const mock = published();
    const res = await grade(mock, { fileHash: HASH.toUpperCase(), jobId, callerOwnerId: 'atl:fake' });
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { ok: true, answerKey: ledger(), grading: GRADING });
    assert.equal(mock.calls.filter(path => path.endsWith('/user/current')).length, 1);
    assert.equal(runtime.length, 1);
    assert.equal(runtime[0].init.headers['X-Falsify-Owner-Id'], 'w8:grade');
    assert.deepEqual(JSON.parse(runtime[0].init.body), {
      answerKey: ledger(), jobId, fileHash: HASH, callerOwnerId: await atlassianOwner(CLOUD, 'acct-alpha'),
    });
  });

  test('rejects missing identity before key lookup or grading', async () => {
    const runtime = stubRuntime(() => jsonRes(200, GRADING));
    const res = await grade({ fetchImpl: async () => jsonRes(200, {}) }, { fileHash: HASH, jobId });
    assert.equal(res.status, 401);
    assert.equal((await res.json()).error.code, 'unauthorized');
    assert.equal(runtime.length, 0);
  });

  test('requires exactly one valid findings array or job UUID before upstream calls', async () => {
    const mock = published();
    const runtime = stubRuntime(() => jsonRes(200, GRADING));
    for (const input of [{}, { jobId, findings: [] }, { jobId, findings: null }, { jobId: null, findings },
      { jobId: [jobId] }, { jobId: 'invalid' }, { jobId: 'invalid', findings }]) {
      const res = await grade(mock, { fileHash: HASH, ...input });
      assert.equal(res.status, 400);
      assert.equal((await res.json()).error.code, 'invalid_request');
    }
    assert.equal(mock.calls.length + runtime.length, 0);
  });

  test('only preserves matching job error codes and statuses', async () => {
    for (const [status, code, expectedStatus, expectedCode] of [
      [404, 'job_not_found', 404, 'job_not_found'], [422, 'not_scoreable', 422, 'not_scoreable'],
      [404, 'not_found', 503, 'upstream_unavailable'], [404, 'not_scoreable', 503, 'upstream_unavailable'],
      [422, 'job_not_found', 400, 'invalid_request'],
    ]) {
      stubRuntime(() => jsonRes(status, { error: { code, message: 'private details' } }));
      const res = await grade(published(), { fileHash: HASH, jobId });
      assert.equal(res.status, expectedStatus);
      const { error } = await res.json();
      assert.equal(error.code, expectedCode);
      assert.doesNotMatch(error.message, /private details/);
    }
  });

  test('answers 404 without calling the runtime when no key is published for the hash', async () => {
    const runtime = stubRuntime(() => jsonRes(200, GRADING));
    for (const mock of [mockConfluence([]), mockConfluence([keyAttachment('att1', 'sha256:' + HASH)], { att1: ledger(OTHER) })]) {
      const res = await grade(mock);
      assert.equal(res.status, 404);
      assert.equal((await res.json()).error.code, 'not_found');
    }
    assert.equal(runtime.length, 0);
  });

  test('only exposes allowlisted runtime auth failures as grade_auth_unavailable', async () => {
    for (const code of ['auth_required', 'permission_denied', 'subscription_login_required']) {
      stubRuntime(() => jsonRes(503, { error: { code, message: 'private runtime details' } }));
      const res = await grade(published());
      assert.equal(res.status, 503);
      const body = await res.json();
      assert.equal(body.error.code, code === 'subscription_login_required' ? 'upstream_unavailable' : 'grade_auth_unavailable');
      assert.doesNotMatch(JSON.stringify(body), /private runtime details/);
    }
  });

  test('maps runtime failures to public grade errors', async () => {
    const cases = [
      [() => jsonRes(400, {}), 400, 'invalid_request'],
      [() => jsonRes(413, {}), 413, 'payload_too_large'],
      [() => new Response('not JSON', { status: 503 }), 503, 'upstream_unavailable'],
      [() => jsonRes(404, {}), 503, 'upstream_unavailable'],
      [() => jsonRes(503, {}), 503, 'upstream_unavailable'],
      [() => { throw new Error('connection reset'); }, 503, 'upstream_unavailable'],
      [() => jsonRes(200, { model: 'grader-1', items: 'nope', excludedMatches: [] }), 503, 'upstream_unavailable'],
      [() => jsonRes(429, {}), 429, 'rate_limited'],
    ];
    for (const [respond, status, code] of cases) {
      stubRuntime(respond);
      const res = await grade(published());
      assert.equal(res.status, status);
      assert.equal((await res.json()).error.code, code);
    }
  });

  test('rejects a bad body or an unauthenticated caller before any upstream call', async () => {
    const runtime = stubRuntime(() => jsonRes(200, GRADING));
    const mock = published();
    for (const body of [{ findings }, { fileHash: 'abc', findings }, { fileHash: [HASH], findings }, { fileHash: HASH, findings: 'x' }]) {
      assert.equal((await grade(mock, body)).status, 400);
    }
    const noAuth = await call('/v1/w8/grade', { method: 'POST', auth: false, body: { fileHash: HASH, findings }, fetchImpl: mock.fetchImpl });
    assert.equal(noAuth.status, 401);
    assert.equal(mock.calls.length + runtime.length, 0);
  });

  test('gets a 55 s budget without becoming a write route', () => {
    const budget = (template, method) => w8RequestBudgetMs({ match: { template }, request: { method } });
    assert.equal(budget('/v1/w8/grade', 'POST'), 55000);
    assert.equal(budget('/v1/w8/submit', 'POST'), 80000);
    assert.equal(budget('/v1/w8/answer-keys', 'GET'), 25000);
  });
});

describe('answer keys stay out of the existing library lists', () => {
  test('paper-attachments and blue-prompts omit answer-key-*.json', async () => {
    const mock = mockConfluence([
      keyAttachment('att1', 'sha256:' + HASH),
      { id: 'att2', pageId: ROOT, status: 'current', mediaType: 'application/pdf', title: 'Paper.pdf' },
      { id: 'att3', pageId: ROOT, status: 'current', mediaType: 'text/plain', title: 'W8 harness.txt' },
    ]);
    const titles = async path => (await (await call(path, { fetchImpl: mock.fetchImpl })).json()).items.map(i => i.title);
    assert.deepEqual(await titles('/v1/w8/paper-attachments'), ['Paper.pdf']);
    assert.deepEqual(await titles('/v1/w8/blue-prompts'), ['W8 harness.txt']);
  });
});
