'use strict';
// Focused browser-module regression tests for app/dist/w8-team.js.
// Synthetic DOM, mocked OAuth popup and gateway. No live network, real Atlassian account, or D1.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const src = fs.readFileSync(path.resolve(__dirname, '../dist/w8-team.js'), 'utf8');
const BASE = 'https://api.test';
const GATEWAY_ORIGIN = 'https://api.test';
const PAGE_ORIGIN = 'https://shinick-han.github.io';
const SITE = 'https://falsify.atlassian.net';
const LEDGER_KEY = 'falsify.experiment-ledger.v1';
const SESSION_KEY = 'falsify.w8-session.v1';
const RECEIPTS_KEY = 'falsify.w8-receipts.v1';
const FUTURE = new Date(Date.now() + 12 * 3600 * 1000).toISOString();
const SEALED_TOKEN = 'sealed-w8-session-token-synthetic-0123456789';

const BOM_CSV = '\uFEFF참가자,조건,탐지기,모델,실행번호,ID,물리 페이지,위치(절·그림·표),유형,판정(아님/확인필요),심각도,정확한 원문 인용,대응 근거·이유·검산,확신,추가로 필요한 정보\r\n홍길동,A,내장 BLUE,claude-sonnet-5-5,1,F1,2,Section 2,numerical,확인필요,major,Sample quote,Reason here,high,\r\n';
const FILENAME = 'Blue_W8_홍길동_A.csv';

const tests = [];
const test = (name, fn) => tests.push([name, fn]);
const liveIntervals = new Set();
const until = async (fn, label) => {
  for (let i = 0; i < 300 && !fn(); i++) await new Promise(r => setTimeout(r, 5));
  assert.ok(fn(), label);
};

class El extends EventTarget {
  constructor(tag) {
    super();
    Object.assign(this, {
      tagName: tag.toUpperCase(),
      children: [],
      attrs: {},
      _text: '',
      className: '',
      disabled: false,
      hidden: false,
      href: '',
      target: '',
      rel: '',
      type: '',
    });
    const set = () => new Set(this.className.split(/\s+/).filter(Boolean));
    this.classList = {
      add: c => { const s = set(); s.add(c); this.className = [...s].join(' '); },
      remove: c => { const s = set(); s.delete(c); this.className = [...s].join(' '); },
      contains: c => set().has(c),
    };
  }
  get textContent() { return this._text + this.children.map(c => typeof c === 'string' ? c : c.textContent).join(''); }
  set textContent(v) { this.children = []; this._text = String(v); }
  append(...kids) { for (const c of kids) if (c !== null && c !== undefined) this.children.push(c); }
  replaceChildren(...kids) { this.children = []; this._text = ''; this.append(...kids); }
  setAttribute(k, v) { this.attrs[k] = String(v); }
  getAttribute(k) { return this.attrs[k] ?? null; }
  click() { if (!this.disabled) this.dispatchEvent(new Event('click')); }
}

const b64 = s => Buffer.from(s, 'binary').toString('base64');
const ub64 = s => Buffer.from(s, 'base64').toString('binary');

function sampleRuns() {
  return [
    {
      id: 'red-secret-run',
      role: 'red',
      finalState: { selected: [{ id: 'P1', before: 'a', after: 'b' }] },
      gold: [{ id: 'G1', answer: 'SECRET_RED_ANSWER' }],
      segments: [{ id: 's0', label: 'p.1', text: 'FULL_RAW_DOCUMENT_TEXT_DO_NOT_UPLOAD' }],
    },
    {
      id: 'blue-run-1',
      role: 'blue',
      createdAt: '2026-11-23T01:00:00.000Z',
      model: 'claude-sonnet-5-5',
      provenance: 'local-codex',
      fileHash: 'a'.repeat(64),
      sourceHash: 'b'.repeat(64),
      sourceRunId: 'red-secret-run',
      comparison: { sourceRunId: 'red-secret-run', selected: [{ id: 'P1' }] },
      segments: [{ id: 's0', label: 'p.2 Section 2', pageIndex: 1, text: 'FULL_RAW_DOCUMENT_TEXT_DO_NOT_UPLOAD' }],
      response: {
        status: 'ok',
        findings: [
          {
            id: 'F1',
            segmentId: 's0',
            quote: 'Sample quote',
            rationale: 'Reason here',
            uncertainty: 'Limited context',
            evidence: [{ segmentId: 's0', quote: 'Table 1', relation: 'contradicts' }],
          },
        ],
      },
    },
    {
      id: 'ext-blue-2',
      role: 'blue',
      createdAt: '2026-11-23T02:00:00.000Z',
      provenance: 'external-ai-import',
      fileHash: 'a'.repeat(64),
      sourceHash: 'b'.repeat(64),
      segments: [{ id: 's0', label: 'p.3', text: 'ANOTHER_RAW_DOC_TEXT' }],
      snapshot: {
        role: 'blue',
        batches: [{ model: 'gpt-5.5', prompt: 'w8-common-v6', raw: 'RAW_EXTERNAL_TEXT' }],
        items: [
          {
            id: 'EF1',
            kind: 'finding',
            enabled: true,
            pageIndex: 2,
            locationLabel: 'Section 3',
            findingType: 'citation',
            severity: 'minor',
            verdictLabel: '확인필요',
            confidence: 'medium',
            quote: 'External quote',
            rationale: 'External rationale',
            evidence: [],
          },
        ],
      },
    },
  ];
}

function setup({ routes, config, autoPopup = true, blockPopup = false, store = new Map() } = {}) {
  const initialLedger = '{"schema":"falsify.experiment-ledger.v1","runs":[{"id":"local-keep"}]}';
  store.set(LEDGER_KEY, initialLedger);

  const opened = [];
  const calls = [];
  const win = new EventTarget();
  let confirmCalled = false;
  let alertCalled = false;
  win.confirm = () => { confirmCalled = true; return true; };
  win.alert = () => { alertCalled = true; };
  win.open = (url, name, features) => {
    if (blockPopup) return null;
    const popup = {
      closed: false,
      url: String(url),
      name,
      features,
      opener: win,
      close() { this.closed = true; },
    };
    popup.location = {
      set href(v) {
        popup.url = String(v);
        if (autoPopup && /^https:\/\/auth\.atlassian\.com\//.test(popup.url)) {
          const nonce = calls.filter(c => c.path === '/v1/w8/auth/start').at(-1)?.body?.nonce;
          setTimeout(() => {
            const ev = new Event('message');
            ev.origin = GATEWAY_ORIGIN;
            ev.source = popup;
            ev.data = {
              type: 'falsify.confluence.session.v1',
              nonce,
              session: typeof autoPopup === 'function' ? autoPopup(popup) : SEALED_TOKEN,
              expiresAt: FUTURE,
              scopeProfile: 'w8-team',
            };
            win.dispatchEvent(ev);
          }, 5);
        }
      },
      get href() { return popup.url; },
    };
    opened.push(popup);
    return popup;
  };

  const defaultRoutes = (method, reqPath, init) => {
    const body = init.body ? JSON.parse(init.body) : null;
    const auth = init.headers?.authorization || '';
    if (method === 'GET' && reqPath === '/v1/w8/capabilities') {
      return {
        status: 200,
        body: {
          provider: 'atlassian-w8',
          configured: true,
          siteUrl: SITE,
          spaceKey: 'Falsify',
          spaceId: '65737',
          parentPageId: '8355842',
          issueKey: 'FLS-18',
          allowedIssues: ['FLS-18'],
          maxArchiveBytes: 6 * 1024 * 1024,
          maxCsvBytes: 2 * 1024 * 1024,
        },
      };
    }
    if (method === 'POST' && reqPath === '/v1/w8/auth/start') {
      return { status: 200, body: { authorizeUrl: `https://auth.atlassian.com/authorize?state=${encodeURIComponent(body.nonce)}` } };
    }
    if (method === 'POST' && reqPath === '/v1/w8/auth/refresh') {
      if (!auth) return { status: 401, body: { error: { code: 'unauthorized' } } };
      return { status: 200, body: { session: auth.replace(/^Bearer /, ''), expiresAt: FUTURE, hasJiraScope: true } };
    }
    if (method === 'POST' && reqPath === '/v1/w8/submit') {
      if (!auth) return { status: 401, body: { error: { code: 'unauthorized' } } };
      return {
        status: 201,
        body: {
          submitted: true,
          pageId: '9101',
          pageUrl: `${SITE}/wiki/spaces/Falsify/pages/9101/W8`,
          issueKey: body.issueKey || 'FLS-18',
          issueUrl: `${SITE}/browse/${body.issueKey || 'FLS-18'}?focusedCommentId=1001`,
          attachmentId: '501',
          attachmentFilename: body.filename,
          attachmentUrl: `${SITE}/rest/api/3/attachment/content/501`,
          commentId: '1001',
          csvSha256: body.archive.csvSha256,
          archiveSha256: 'c'.repeat(64),
          reused: { page: false, attachment: false, comment: false },
          alreadyExisted: false,
          commentUpdated: false,
        },
      };
    }
    return { status: 404, body: { error: { code: 'not_found' } } };
  };

  const fetch = async (url, init) => {
    const u = new URL(url);
    const reqPath = u.pathname + u.search;
    calls.push({ url, method: init.method, path: reqPath, headers: { ...init.headers }, body: typeof init.body === 'string' ? JSON.parse(init.body) : init.body });
    const answer = await (routes ? routes(init.method, reqPath, init, defaultRoutes) : defaultRoutes(init.method, reqPath, init));
    return {
      ok: answer.status >= 200 && answer.status < 300,
      status: answer.status,
      headers: { get: name => answer.headers?.[name.toLowerCase()] ?? null },
      blob: async () => answer.blob,
      text: async () => (answer.body === undefined ? '' : typeof answer.body === 'string' ? answer.body : JSON.stringify(answer.body)),
    };
  };

  const localStorage = {
    getItem: k => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => {
      if (k === LEDGER_KEY) throw new Error('must never touch experiment ledger');
      store.set(k, String(v));
    },
    removeItem: k => store.delete(k),
  };

  const document = {
    createElement: tag => new El(tag),
  };

  const ctx = vm.createContext({
    window: win,
    document,
    location: { origin: PAGE_ORIGIN, href: PAGE_ORIGIN + '/falsify-workbench/' },
    localStorage,
    fetch,
    crypto: globalThis.crypto,
    FalsifyCloudConfig: config || { apiBase: BASE, provider: 'confluence' },
    URL,
    URLSearchParams,
    TextEncoder,
    TextDecoder,
    AbortController,
    Event,
    Uint8Array,
    btoa: b64,
    atob: ub64,
    setTimeout,
    clearTimeout,
    setInterval: (fn, ms) => { const id = setInterval(fn, ms); liveIntervals.add(id); return id; },
    clearInterval: id => { liveIntervals.delete(id); return clearInterval(id); },
    console,
  });

  vm.runInContext(src, ctx, { filename: 'w8-team.js' });
  return {
    api: ctx.FalsifyW8Team,
    calls,
    opened,
    store,
    document,
    win,
    initialLedger,
    confirmCalled: () => confirmCalled,
    alertCalled: () => alertCalled,
  };
}

test('buildArchive sanitizes BLUE-only runs and strips raw documents, RED runs, and answers', async () => {
  const t = setup();
  const built = await t.api.buildArchive({
    csv: BOM_CSV,
    filename: FILENAME,
    participant: '홍길동',
    runs: sampleRuns(),
    condition: 'A',
  });
  assert.equal(built.archive.schema, 'falsify.w8-blue-archive.v1');
  assert.equal(built.archive.runCount, 2, 'RED run must be excluded');
  assert.equal(built.archive.findingCount, 2);
  assert.equal(built.archive.runs[0].findings[0].page, 2, 'page resolved before stripping segments');
  assert.equal(built.archive.runs[1].model, 'gpt-5.5');
  assert.equal(built.archive.runs[1].sourceKind, 'external');
  const serialized = JSON.stringify(built.archive);
  assert.equal(serialized.includes('FULL_RAW_DOCUMENT_TEXT_DO_NOT_UPLOAD'), false);
  assert.equal(serialized.includes('ANOTHER_RAW_DOC_TEXT'), false);
  assert.equal(serialized.includes('SECRET_RED_ANSWER'), false);
  assert.equal(serialized.includes('red-secret-run'), false);
  assert.equal(serialized.includes('RAW_EXTERNAL_TEXT'), false);
  assert.equal(serialized.includes('"segments"'), false);
  assert.equal(serialized.includes('"gold"'), false);

  await assert.rejects(
    t.api.buildArchive({ csv: BOM_CSV, filename: FILENAME, participant: '홍길동', runs: [sampleRuns()[0]], condition: 'A' }),
    /RED 기록은 팀에 제출할 수 없습니다/,
  );
});

test('FalsifyW8Team.submit connects inline when unauthenticated, returns {pageUrl, issueUrl}, and stores a plain JSON session', async () => {
  const t = setup();
  const result = await t.api.submit({
    csv: BOM_CSV,
    filename: FILENAME,
    participant: '홍길동',
    runs: sampleRuns(),
    condition: 'A',
  });

  assert.equal(result.pageUrl, `${SITE}/wiki/spaces/Falsify/pages/9101/W8`);
  assert.equal(result.issueUrl, `${SITE}/browse/FLS-18?focusedCommentId=1001`);
  assert.equal(t.opened.length, 1);
  assert.equal(t.store.has(SESSION_KEY), true);
  const saved = JSON.parse(t.store.get(SESSION_KEY));
  assert.equal(saved.session, SEALED_TOKEN, 'session stored as plain JSON');
  assert.ok(Date.parse(saved.expiresAt) > Date.now());
  assert.equal(t.store.has('falsify.w8-cache-key.v1'), false, 'no cache key written');
  assert.equal(t.store.get(LEDGER_KEY), t.initialLedger, 'local experiment ledger untouched');

  const submitCall = t.calls.find(c => c.path === '/v1/w8/submit');
  assert.ok(submitCall);
  assert.equal(submitCall.body.csv, BOM_CSV, 'exact BOM CSV preserved');
  assert.equal(submitCall.body.filename, FILENAME);
  assert.equal(submitCall.body.archive.runCount, 2);
  assert.equal(JSON.stringify(submitCall.body).includes('SECRET_RED_ANSWER'), false);

  const savedReceipt = t.api.receipt({ participant: '홍길동', issueKey: 'FLS-18' });
  assert.equal(savedReceipt.pageUrl, result.pageUrl);
  assert.equal(savedReceipt.issueUrl, result.issueUrl);
  assert.equal(savedReceipt.state, 'complete');
});

test('restoreSession restores a live plain JSON session and clears expired or legacy encrypted caches', async () => {
  const live = setup();
  live.store.set(SESSION_KEY, JSON.stringify({ session: SEALED_TOKEN, expiresAt: FUTURE }));
  assert.equal((await live.api.restoreSession()).token, SEALED_TOKEN);
  assert.equal(live.api.isConnected(), true);

  const expired = setup();
  expired.store.set(SESSION_KEY, JSON.stringify({ session: SEALED_TOKEN, expiresAt: new Date(Date.now() - 1000).toISOString() }));
  assert.equal(await expired.api.restoreSession(), null);
  assert.equal(expired.api.isConnected(), false);
  assert.equal(expired.store.has(SESSION_KEY), false);

  const legacy = setup();
  legacy.store.set(SESSION_KEY, JSON.stringify({ v: 1, iv: 'AAAAAAAAAAAAAAAA', ct: 'AAAA' }));
  legacy.store.set('falsify.w8-cache-key.v1', 'AAAA');
  assert.equal(await legacy.api.restoreSession(), null);
  assert.equal(legacy.api.isConnected(), false);
  assert.equal(legacy.store.has(SESSION_KEY), false);
  assert.equal(legacy.store.has('falsify.w8-cache-key.v1'), false, 'orphan cache key removed');
});

test('partial write saves progress receipt and subsequent submit resumes cleanly without duplicates', async () => {
  let attempt = 0;
  const t = setup({
    routes(method, reqPath, init, fallback) {
      if (method === 'POST' && reqPath === '/v1/w8/submit') {
        attempt++;
        const body = JSON.parse(init.body);
        if (attempt === 1) {
          return {
            status: 409,
            body: {
              error: { code: 'write_partial', message: 'stopped' },
              readBack: true,
              progress: {
                pageId: '9101',
                pageUrl: `${SITE}/wiki/spaces/Falsify/pages/9101/W8`,
                attachmentId: '501',
                attachmentUrl: `${SITE}/rest/api/3/attachment/content/501`,
                commentId: null,
              },
            },
          };
        }
        assert.equal(body.resume?.pageId, '9101', 'resume hint carries prior pageId');
        assert.equal(body.resume?.attachmentId, '501', 'resume hint carries prior attachmentId');
        return {
          status: 201,
          body: {
            submitted: true,
            pageId: '9101',
            pageUrl: `${SITE}/wiki/spaces/Falsify/pages/9101/W8`,
            issueKey: 'FLS-18',
            issueUrl: `${SITE}/browse/FLS-18?focusedCommentId=1001`,
            attachmentId: '501',
            attachmentFilename: body.filename,
            attachmentUrl: `${SITE}/rest/api/3/attachment/content/501`,
            commentId: '1001',
            csvSha256: body.archive.csvSha256,
            archiveSha256: 'd'.repeat(64),
            reused: { page: true, attachment: true, comment: false },
            alreadyExisted: false,
            commentUpdated: false,
          },
        };
      }
      return fallback(method, reqPath, init);
    },
  });

  await assert.rejects(
    t.api.submit({ csv: BOM_CSV, filename: FILENAME, participant: '홍길동', runs: sampleRuns(), condition: 'A' }),
    /완료된 단계를 재사용/,
  );
  const partial = t.api.receipt({ participant: '홍길동', issueKey: 'FLS-18' });
  assert.equal(partial.state, 'partial');
  assert.equal(partial.pageId, '9101');
  assert.equal(partial.attachmentId, '501');

  const resumed = await t.api.submit({ csv: BOM_CSV, filename: FILENAME, participant: '홍길동', runs: sampleRuns(), condition: 'A' });
  assert.equal(resumed.reused.page, true);
  assert.equal(resumed.reused.attachment, true);
  assert.equal(t.api.receipt({ participant: '홍길동', issueKey: 'FLS-18' }).state, 'complete');
  assert.equal(t.store.get(LEDGER_KEY), t.initialLedger);
});

test('jira_scope_required triggers inline scope upgrade reconnect and completes submission', async () => {
  let submits = 0;
  const t = setup({
    autoPopup: () => (submits === 0 ? 'sealed-confluence-only-token-0000' : 'sealed-w8-upgraded-token-9999'),
    routes(method, reqPath, init, fallback) {
      if (method === 'POST' && reqPath === '/v1/w8/submit') {
        submits++;
        if (submits === 1) {
          return { status: 403, body: { error: { code: 'jira_scope_required' } } };
        }
      }
      return fallback(method, reqPath, init);
    },
  });

  const res = await t.api.submit({ csv: BOM_CSV, filename: FILENAME, participant: '홍길동', runs: sampleRuns(), condition: 'A' });
  assert.equal(submits, 2);
  assert.equal(t.opened.length, 2, 'reconnected inline to expand scopes');
  assert.equal(res.pageUrl, `${SITE}/wiki/spaces/Falsify/pages/9101/W8`);
  assert.equal(res.issueUrl, `${SITE}/browse/FLS-18?focusedCommentId=1001`);
});

test('unauthenticated/unconfigured/blocked popup preserves local ledger and throws clean Korean error', async () => {
  const unauth = setup({ autoPopup: false });
  await assert.rejects(
    unauth.api.submit({ csv: BOM_CSV, filename: FILENAME, participant: '홍길동', runs: sampleRuns(), condition: 'A', autoConnect: false }),
    /Atlassian 팀 연결이 필요합니다/,
  );
  assert.equal(unauth.store.get(LEDGER_KEY), unauth.initialLedger);

  const blocked = setup({ blockPopup: true });
  await assert.rejects(
    blocked.api.submit({ csv: BOM_CSV, filename: FILENAME, participant: '홍길동', runs: sampleRuns(), condition: 'A' }),
    /팝업이 차단/,
  );
  assert.equal(blocked.store.get(LEDGER_KEY), blocked.initialLedger);

  const off = setup({
    routes(method, reqPath, init, fallback) {
      if (method === 'GET' && reqPath === '/v1/w8/capabilities') {
        return { status: 200, body: { provider: 'atlassian-w8', configured: false, siteUrl: SITE, spaceKey: 'Falsify', spaceId: '65737', issueKey: 'FLS-18' } };
      }
      return fallback(method, reqPath, init);
    },
  });
  await assert.rejects(
    off.api.submit({ csv: BOM_CSV, filename: FILENAME, participant: '홍길동', runs: sampleRuns(), condition: 'A' }),
    /로컬 CSV 다운로드와 작업은 계속/,
  );
  assert.equal(off.store.get(LEDGER_KEY), off.initialLedger);
  assert.equal(off.opened[0]?.closed, true, 'pre-opened popup closed when unconfigured');
});

test('mounted Korean UI submits directly with no extra approvals or precautionary modals', async () => {
  const t = setup();
  const host = new El('div');
  const panel = t.api.mount(host, {
    getPayload: () => ({
      csv: BOM_CSV,
      filename: FILENAME,
      participant: '홍길동',
      runs: sampleRuns(),
      condition: 'A',
    }),
  });
  assert.match(panel.section.textContent, /팀에 제출/);
  assert.match(panel.section.textContent, /FLS-18/);
  assert.match(panel.section.textContent, /원본 PDF·RED 정답 제외/);

  panel.submitBtn.click();
  await until(() => /제출했습니다/.test(panel.statusEl.textContent), 'submitted via button');
  assert.equal(t.confirmCalled(), false, 'no confirm modal');
  assert.equal(t.alertCalled(), false, 'no alert modal');
  assert.equal(panel.linksEl.children.length, 2);
  assert.equal(panel.linksEl.children[0].href, `${SITE}/wiki/spaces/Falsify/pages/9101/W8`);
  assert.equal(panel.linksEl.children[1].href, `${SITE}/browse/FLS-18?focusedCommentId=1001`);
  assert.equal(panel.disconnectBtn.hidden, false);

  panel.disconnectBtn.click();
  assert.match(panel.statusEl.textContent, /로컬 작업과 CSV는 그대로/);
  assert.equal(t.store.has(SESSION_KEY), false);
  assert.equal(t.store.get(LEDGER_KEY), t.initialLedger);
});

test('comment timeout alternate paths in browser: reconciles via read-only status if committed, or resumes cleanly on retry if uncommitted', async () => {
  const built = await setup().api.buildArchive({ csv: BOM_CSV, filename: FILENAME, participant: '홍길동', runs: sampleRuns(), condition: 'A' });

  // Path 1: POST /v1/w8/submit returns 409 write_unknown after Jira comment actually landed -> GET /v1/w8/status reconciles immediately.
  let submitCalls1 = 0;
  const committed = setup({
    routes(method, reqPath, init, fallback) {
      if (method === 'POST' && reqPath === '/v1/w8/submit') {
        submitCalls1++;
        return {
          status: 409,
          body: {
            error: { code: 'write_unknown', message: 'timeout' },
            readBack: true,
            progress: { pageId: '9101', pageUrl: `${SITE}/wiki/spaces/Falsify/pages/9101/W8`, attachmentId: '501' },
          },
        };
      }
      if (method === 'GET' && reqPath.startsWith('/v1/w8/status?')) {
        return {
          status: 200,
          body: {
            found: true,
            issueKey: 'FLS-18',
            issueUrl: `${SITE}/browse/FLS-18?focusedCommentId=1001`,
            commentId: '1001',
            pageId: '9101',
            pageUrl: `${SITE}/wiki/spaces/Falsify/pages/9101/W8`,
            attachmentId: '501',
            attachmentFilename: FILENAME,
            attachmentUrl: `${SITE}/rest/api/3/attachment/content/501`,
            csvSha256: built.csvSha256,
            archiveSha256: built.archiveSha256,
          },
        };
      }
      return fallback(method, reqPath, init);
    },
  });

  const rec = await committed.api.submit({ csv: BOM_CSV, filename: FILENAME, participant: '홍길동', runs: sampleRuns(), condition: 'A' });
  assert.equal(submitCalls1, 1, 'no blind POST replay when status readback proves commit landed');
  assert.equal(rec.reconciled, true);
  assert.equal(rec.alreadyExisted, true);
  assert.equal(rec.pageUrl, `${SITE}/wiki/spaces/Falsify/pages/9101/W8`);
  assert.equal(rec.issueUrl, `${SITE}/browse/FLS-18?focusedCommentId=1001`);
  assert.equal(committed.api.receipt({ participant: '홍길동', issueKey: 'FLS-18' }).state, 'complete');

  // Path 2: POST /v1/w8/submit times out BEFORE comment landed -> GET /v1/w8/status returns found=false -> throws resumable error (no blind replay) -> repeated identical submit completes cleanly!
  let submitCalls2 = 0;
  const uncommitted = setup({
    routes(method, reqPath, init, fallback) {
      if (method === 'POST' && reqPath === '/v1/w8/submit') {
        submitCalls2++;
        if (submitCalls2 === 1) {
          return {
            status: 409,
            body: {
              error: { code: 'write_unknown', message: 'timeout' },
              readBack: true,
              progress: { pageId: '9101', pageUrl: `${SITE}/wiki/spaces/Falsify/pages/9101/W8`, attachmentId: '501' },
            },
          };
        }
        const body = JSON.parse(init.body);
        assert.equal(body.resume?.pageId, '9101');
        assert.equal(body.resume?.attachmentId, '501');
        return {
          status: 201,
          body: {
            submitted: true,
            pageId: '9101',
            pageUrl: `${SITE}/wiki/spaces/Falsify/pages/9101/W8`,
            issueKey: 'FLS-18',
            issueUrl: `${SITE}/browse/FLS-18?focusedCommentId=1001`,
            attachmentId: '501',
            attachmentFilename: FILENAME,
            attachmentUrl: `${SITE}/rest/api/3/attachment/content/501`,
            commentId: '1001',
            csvSha256: built.csvSha256,
            archiveSha256: built.archiveSha256,
            reused: { page: true, attachment: true, comment: false },
            alreadyExisted: false,
            commentUpdated: false,
          },
        };
      }
      if (method === 'GET' && reqPath.startsWith('/v1/w8/status?')) {
        return { status: 200, body: { found: false, issueKey: 'FLS-18', issueUrl: `${SITE}/browse/FLS-18` } };
      }
      return fallback(method, reqPath, init);
    },
  });

  await assert.rejects(
    uncommitted.api.submit({ csv: BOM_CSV, filename: FILENAME, participant: '홍길동', runs: sampleRuns(), condition: 'A' }),
    /원격 상태를 대조해 남은 단계만/,
  );
  assert.equal(submitCalls2, 1, 'no blind automatic replay when comment did not land');
  assert.equal(uncommitted.api.receipt({ participant: '홍길동', issueKey: 'FLS-18' }).state, 'partial');

  const done = await uncommitted.api.submit({ csv: BOM_CSV, filename: FILENAME, participant: '홍길동', runs: sampleRuns(), condition: 'A' });
  assert.equal(submitCalls2, 2);
  assert.deepEqual({ ...done.reused }, { page: true, attachment: true, comment: false });
  assert.equal(uncommitted.api.receipt({ participant: '홍길동', issueKey: 'FLS-18' }).state, 'complete');
});

test('buildArchive preserves long verbatim quotes and large finding/evidence counts without silent truncation', async () => {
  const t = setup();
  const longText = 'Long verbatim sentence. '.repeat(250).trim(); // 6000 chars
  const runs = [{
    id: 'blue-large',
    role: 'blue',
    model: 'claude-sonnet-5-5',
    findings: Array.from({ length: 220 }, (_, i) => ({
      id: `F${i + 1}`,
      page: i + 1,
      quote: i === 0 ? longText : `Q${i}`,
      rationale: i === 0 ? longText : `R${i}`,
      evidence: Array.from({ length: 15 }, (_, j) => ({ quote: `E${j}`, relation: 'supports', label: 'p.1' })),
    })),
  }];
  const built = await t.api.buildArchive({ csv: BOM_CSV, filename: FILENAME, participant: '홍길동', runs, condition: 'A' });
  assert.equal(built.archive.findingCount, 220);
  assert.equal(built.archive.runs[0].findings[0].quote, longText);
  assert.equal(built.archive.runs[0].findings[0].evidence.length, 15);
});

(async () => {
  let failed = 0;
  for (const [name, fn] of tests) {
    try {
      await fn();
      console.log('ok - ' + name);
    } catch (e) {
      failed++;
      console.error('not ok - ' + name + '\n' + (e.stack || e));
    }
  }
  for (const id of liveIntervals) clearInterval(id);
  liveIntervals.clear();
  console.log(JSON.stringify({ passed: tests.length - failed, failed }));
  process.exit(failed ? 1 : 0);
})();

test('team library reads use the current session for lists, details, and PDF bytes', async () => {
  const pdf = new Blob(['%PDF-1.4 hello'], { type: 'application/pdf' });
  let attempts = 0;
  const t = setup({ routes(method, path, init, defaults) {
    if (method === 'GET' && path.startsWith('/v1/w8/paper')) {
      assert.match(init.headers.authorization, /^Bearer /);
      if (path.includes('attachmentId=')) {
        assert.equal(init.headers.accept, 'application/pdf');
        if (++attempts === 1) return { status: 401, body: { error: { code: 'unauthorized' } } };
        return { status: 200, blob: pdf };
      }
      return { status: 200, body: { path } };
    }
    if (method === 'GET' && path.startsWith('/v1/w8/blue-prompts')) {
      assert.match(init.headers.authorization, /^Bearer /);
      return { status: 200, body: { path, text: 'SYNTHETIC_PROMPT' } };
    }
    return defaults(method, path, init);
  } });
  await assert.rejects(t.api.listPapers(), e => e.code === 'auth_required');
  await assert.rejects(t.api.listBluePrompts(), e => e.code === 'auth_required');
  await t.api.connect();
  assert.equal((await t.api.listPapers({ cursor: 'p+1' })).path, '/v1/w8/papers?cursor=p%2B1');
  assert.equal((await t.api.getPaper('62')).path, '/v1/w8/papers?pageId=62');
  assert.equal((await t.api.listPaperAttachments()).path, '/v1/w8/paper-attachments');
  assert.equal((await t.api.listBluePrompts()).path, '/v1/w8/blue-prompts');
  assert.equal((await t.api.getBluePrompt('att999')).path, '/v1/w8/blue-prompts?attachmentId=att999');
  assert.equal(await (await t.api.getPaperAttachment('att123')).text(), await pdf.text());
  assert.equal(attempts, 2);
  t.api.disconnect();
  await assert.rejects(t.api.getPaperAttachment('att123'), e => e.code === 'auth_required');
  await assert.rejects(t.api.getBluePrompt('att999'), e => e.code === 'auth_required');
});

test('listAnswerKeyMetas reads the answer-key index with the session bearer', async () => {
  const items = { ['a'.repeat(64)]: { week: 'W3', defectCount: 5 } };
  const t = setup({ routes(method, path, init, defaults) {
    if (method === 'GET' && path === '/v1/w8/answer-keys?list=1') {
      assert.match(init.headers.authorization, /^Bearer /);
      return { status: 200, body: { items } };
    }
    return defaults(method, path, init);
  } });
  await assert.rejects(t.api.listAnswerKeyMetas(), e => e.code === 'auth_required');
  await t.api.connect();
  assert.equal(JSON.stringify((await t.api.listAnswerKeyMetas()).items), JSON.stringify(items));
  assert.equal(t.calls.at(-1).path, '/v1/w8/answer-keys?list=1');
  assert.equal(t.calls.at(-1).method, 'GET');
});

const AI_BASE = 'https://ai.test';
const JOB_ID = '0123abcd-4567-89ab-cdef-0123456789ab';
function aiSetup(handler, config = { apiBase: BASE, provider: 'confluence', hostedAi: { apiBase: AI_BASE } }) {
  return setup({
    config,
    routes(method, reqPath, init, defaults) {
      return reqPath.startsWith('/v1/ai/') ? handler(method, reqPath, init) : defaults(method, reqPath, init);
    },
  });
}

test('aiRequest reaches only the configured AI origin and allowed DOE and archive routes', async () => {
  const t = aiSetup(() => ({ status: 200, body: { enabled: true } }));
  const refused = [
    ['https://evil.test', '/v1/ai/capabilities', {}],
    [AI_BASE, '/v1/ai/jobs/not-a-uuid', {}],
    [AI_BASE, '/v1/ai/jobs/' + JOB_ID + '/cancel?x=1', { method: 'POST' }],
    [AI_BASE, '/v1/w8/submit', { method: 'POST' }],
    [AI_BASE, '/v1/ai/uploads', {}],
    [AI_BASE, '/v1/ai/capabilities', { method: 'POST' }],
    [AI_BASE, '/v1/ai/queue', { method: 'POST' }],
    [AI_BASE, '/v1/ai/archive', { method: 'POST' }],
    [AI_BASE, '/v1/ai/archive?limit=0', {}],
    [AI_BASE, '/v1/ai/archive?limit=1000', {}],
    [AI_BASE, '/v1/ai/archive?before=x&before=y', {}],
    [AI_BASE, '/v1/ai/archive?before=' + 'x'.repeat(129), {}],
    [AI_BASE, '/v1/ai/jobs/' + JOB_ID, { method: 'DELETE' }],
  ];
  for (const [aiBase, path, opts] of refused) {
    await assert.rejects(t.api.aiRequest(aiBase, path, { ...opts, auth: false }), e => e.code === 'invalid_ai_route', path);
  }
  assert.equal(t.calls.filter(c => c.path.startsWith('/v1/ai/')).length, 0, 'refused routes never reach the network');

  assert.equal((await t.api.aiRequest(AI_BASE, '/v1/ai/capabilities', { auth: false })).enabled, true);
  assert.equal((await t.api.aiRequest(AI_BASE, '/v1/ai/queue', { auth: false })).enabled, true);
  assert.equal(new URL(t.calls.at(-1).url).origin, AI_BASE);
  assert.equal(t.calls.at(-1).headers.authorization, undefined, 'public reads carry no bearer');
  for (const query of ['', '?limit=1', '?before=cursor', '?limit=999&before=abc%3D', '?before=abc&limit=10']) {
    const path = '/v1/ai/archive' + query;
    await t.api.aiRequest(AI_BASE, path, { auth: false });
    assert.equal(t.calls.at(-1).url, AI_BASE + path);
  }
  await assert.rejects(t.api.aiRequest(AI_BASE, '/v1/ai/capabilities'), e => e.code === 'auth_required');

  const unconfigured = aiSetup(() => ({ status: 200, body: {} }), { apiBase: BASE, provider: 'confluence' });
  await assert.rejects(unconfigured.api.aiRequest(AI_BASE, '/v1/ai/capabilities', { auth: false }), e => e.code === 'invalid_ai_route');
});

test('published grading sends only a valid job ID or findings and honors the requested base', async () => {
  const { api, calls } = setup({ routes: (method, path, init, defaults) =>
    path === '/v1/w8/grade' ? { status: 200, body: {} } : defaults(method, path, init) });
  await api.connect();
  const fileHash = 'a'.repeat(64), findings = [{ id: 'private' }], jobId = JOB_ID.toUpperCase();
  await api.gradeWithPublishedKey(fileHash, findings, { base: BASE, jobId });
  assert.equal(calls.at(-1).url, BASE + '/v1/w8/grade');
  assert.equal(calls.at(-1).method, 'POST');
  assert.deepEqual(calls.at(-1).body, { fileHash, jobId });
  await assert.rejects(api.gradeWithPublishedKey(fileHash, findings, { base: AI_BASE, jobId }), { code: 'auth_required' });
  for (const opts of [undefined, { jobId: 'invalid' }]) {
    await api.gradeWithPublishedKey(fileHash, findings, opts);
    assert.deepEqual(calls.at(-1).body, { fileHash, findings });
  }
});

test('aiRequest sends raw PDF bytes and JSON job bodies with the current bearer', async () => {
  const seen = [];
  const t = aiSetup((method, path, init) => {
    seen.push({ method, path, init });
    if (path === '/v1/ai/uploads') return { status: 201, body: { uploadId: 'u1' } };
    if (path === '/v1/ai/jobs') return { status: 202, body: { jobId: JOB_ID } };
    return { status: 200, body: { state: 'running' } };
  });
  await t.api.connect();
  const bytes = new Uint8Array([37, 80, 68, 70, 45, 49]);
  assert.equal((await t.api.aiRequest(AI_BASE, '/v1/ai/uploads', { method: 'POST', body: bytes, fileName: '논문 A.pdf' })).uploadId, 'u1');
  const upload = seen[0].init;
  assert.equal(upload.body, bytes, 'PDF bytes are sent as-is, not re-encoded');
  assert.equal(upload.headers['content-type'], 'application/pdf');
  assert.equal(upload.headers['x-falsify-file-name'], encodeURIComponent('논문 A.pdf'));
  assert.equal(upload.headers.authorization, 'Bearer ' + SEALED_TOKEN);
  assert.equal(upload.credentials, 'omit');

  const job = { role: 'blue', uploadId: 'u1', prompt: 'P', model: 'claude-sonnet-5-5', idempotencyKey: 'k1' };
  assert.equal((await t.api.aiRequest(AI_BASE, '/v1/ai/jobs', { method: 'POST', body: job })).jobId, JOB_ID);
  assert.deepEqual(JSON.parse(seen[1].init.body), job);
  assert.equal(seen[1].init.headers['content-type'], 'application/json');
  await t.api.aiRequest(AI_BASE, '/v1/ai/jobs/' + JOB_ID);
  await t.api.aiRequest(AI_BASE, '/v1/ai/jobs/' + JOB_ID + '/cancel', { method: 'POST' });
  await t.api.aiRequest(AI_BASE, '/v1/ai/capabilities');
  assert.deepEqual(seen.map(s => s.method + ' ' + s.path), [
    'POST /v1/ai/uploads', 'POST /v1/ai/jobs', 'GET /v1/ai/jobs/' + JOB_ID, 'POST /v1/ai/jobs/' + JOB_ID + '/cancel', 'GET /v1/ai/capabilities',
  ]);
  assert.ok(seen.every(s => s.init.headers.authorization === 'Bearer ' + SEALED_TOKEN));
});

test('aiRequest keeps a rotated session from success and error replies only on the connection that sent it', async () => {
  let reply = () => ({ status: 200, body: {} });
  const t = aiSetup(() => reply());
  const session = () => JSON.parse(t.store.get(SESSION_KEY)).session;
  const gen0 = t.api.connectionGeneration();
  await t.api.connect();
  const gen = t.api.connectionGeneration();
  assert.equal(gen, gen0 + 1, 'a new login starts a new connection');

  reply = () => ({ status: 200, body: { state: 'running' }, headers: { 'x-falsify-confluence-session': 'rotated-1' } });
  await t.api.aiRequest(AI_BASE, '/v1/ai/jobs/' + JOB_ID);
  assert.equal(session(), 'rotated-1');
  assert.equal(t.api.connectionGeneration(), gen, 'token rotation keeps the connection');

  reply = () => ({ status: 429, body: { error: { code: 'rate_limited' } }, headers: { 'x-falsify-confluence-session': 'rotated-2', 'retry-after': '7' } });
  await assert.rejects(t.api.aiRequest(AI_BASE, '/v1/ai/jobs', { method: 'POST', body: {} }), e => e.status === 429 && e.retryAfterSec === 7);
  assert.equal(session(), 'rotated-2', 'error replies still deliver the rotated session');
  reply = () => ({ status: 429, body: {}, headers: { 'retry-after': new Date(Date.now() + 30000).toUTCString() } });
  await assert.rejects(t.api.aiRequest(AI_BASE, '/v1/ai/jobs/' + JOB_ID), e => e.retryAfterSec >= 28 && e.retryAfterSec <= 31);
  reply = () => ({ status: 200, body: {} });
  assert.equal((await t.api.aiRequest(AI_BASE, '/v1/ai/jobs/' + JOB_ID)).retryAfterSec, 0);
  assert.equal(t.calls.at(-1).headers.authorization, 'Bearer rotated-2');

  reply = () => { t.api.disconnect(); return { status: 200, body: {}, headers: { 'x-falsify-confluence-session': 'stale-1' } }; };
  await t.api.aiRequest(AI_BASE, '/v1/ai/jobs/' + JOB_ID);
  assert.equal(t.store.has(SESSION_KEY), false, 'a reply after disconnect cannot restore the session');
  assert.equal(t.api.isConnected(), false);
  assert.equal(t.api.connectionGeneration(), gen + 1);

  await t.api.connect();
  const gen2 = t.api.connectionGeneration();
  reply = async () => {
    t.api.disconnect();
    await t.api.connect();
    return { status: 401, body: {}, headers: { 'x-falsify-confluence-session': 'stale-2' } };
  };
  await assert.rejects(t.api.aiRequest(AI_BASE, '/v1/ai/jobs/' + JOB_ID), e => e.status === 401);
  assert.equal(session(), SEALED_TOKEN, 'a reply from the previous connection is ignored after re-login');
  assert.equal(t.api.connectionGeneration(), gen2 + 2);
  assert.equal(t.api.isConnected(), true, 'an AI 401 does not sign the workbench out');
});

async function sharedTabs(routes, otherRoutes) {
  const first = setup({ routes, config: { apiBase: BASE, provider: 'confluence', hostedAi: { apiBase: AI_BASE } } });
  const other = setup({ store: first.store, routes: otherRoutes, autoPopup: () => 'second-account-synthetic-session' });
  await first.api.connect();
  await other.api.restoreSession();
  return { ...first, other: other.api, token: () => JSON.parse(first.store.get(SESSION_KEY)).session };
}

test('disconnect and login in another tab invalidate the previous connection and advance its generation', async () => {
  const { api, other, store } = await sharedTabs();
  const initial = api.connectionGeneration();
  other.disconnect();
  assert.equal(api.isConnected(), false);
  assert.equal(api.connectionGeneration(), initial + 1);
  await other.connect();
  assert.equal(api.connectionGeneration(), initial + 2);
  assert.equal(api.isConnected(), false);
  assert.equal((await api.restoreSession()).token, 'second-account-synthetic-session');
  store.delete(SESSION_KEY);
  assert.equal(api.isConnected(), false);
});

test('a late AI token rotation cannot replace a different tab’s new session', async () => {
  const pending = Promise.withResolvers();
  const { api, other, token, calls } = await sharedTabs((m, p, init, defaults) =>
    p.startsWith('/v1/ai/') ? pending.promise : defaults(m, p, init));
  const read = api.aiRequest(AI_BASE, '/v1/ai/jobs/' + JOB_ID);
  await until(() => calls.at(-1).path.endsWith(JOB_ID), 'old GET sent');
  other.disconnect();
  await other.connect();
  pending.resolve({ status: 200, body: {}, headers: { 'x-falsify-confluence-session': 'stale' } });
  await read;
  assert.equal(token(), 'second-account-synthetic-session');
  assert.equal(api.isConnected(), false);
});

for (const waitForRefresh of [false, true]) {
  test('cross-tab login prevents grade replay and session deletion during ' + (waitForRefresh ? 'refresh' : '401'), async () => {
    const pending = Promise.withResolvers();
    const unauthorized = { status: 401, body: { error: { code: 'unauthorized' } } };
    const { api, calls, other, token } = await sharedTabs((m, p, init, defaults) => {
      if (p === '/v1/w8/grade') return waitForRefresh ? unauthorized : pending.promise;
      if (p === '/v1/w8/auth/refresh') return pending.promise;
      return defaults(m, p, init);
    });
    const grade = api.gradeWithPublishedKey('a'.repeat(64), [{ id: 'private' }]);
    const path = waitForRefresh ? '/v1/w8/auth/refresh' : '/v1/w8/grade';
    await until(() => calls.at(-1).path === path, 'old request pending');
    other.disconnect();
    await other.connect();
    if (waitForRefresh) await api.restoreSession();
    pending.resolve(waitForRefresh ? { status: 200, body: { session: 'old-refresh', expiresAt: FUTURE } } : unauthorized);
    await assert.rejects(grade, e => e.status === 401);
    assert.deepEqual(calls.filter(c => c.path === '/v1/w8/grade').map(c => c.headers.authorization), ['Bearer ' + SEALED_TOKEN]);
    assert.equal(calls.filter(c => c.path === '/v1/w8/auth/refresh').length, Number(waitForRefresh));
    assert.equal(token(), 'second-account-synthetic-session');
  });
}

for (const phase of ['first 401', 'refresh 401', 'refresh 200', 'retry 401']) {
  test('same-generation rotation in a second tab survives a delayed ' + phase, async () => {
    const pending = Promise.withResolvers();
    const denied = { status: 401, body: { error: { code: 'unauthorized' } } };
    let waiting = false;
    const delayed = () => { waiting = true; return pending.promise; };
    const grades = [];
    let refreshes = 0;
    const { api, other, token } = await sharedTabs((m, path, init, defaults) => {
      if (path === '/v1/w8/grade') {
        grades.push(init.headers.authorization);
        if (grades.length === 1) return phase === 'first 401' ? delayed() : denied;
        return phase === 'retry 401' ? delayed() : { status: 200, body: { graded: true } };
      }
      if (path === '/v1/w8/auth/refresh') {
        refreshes++;
        if (phase.startsWith('refresh')) return delayed();
      }
      return defaults(m, path, init);
    }, (m, path, init, defaults) => path === '/v1/w8/auth/refresh'
      ? { status: 200, body: { session: 'T2', expiresAt: FUTURE } } : defaults(m, path, init));
    const gen = api.connectionGeneration();
    const grade = api.gradeWithPublishedKey('a'.repeat(64), []);
    await until(() => waiting, phase + ' in flight');
    await other.refreshSession();
    assert.equal(token(), 'T2');
    pending.resolve(phase === 'refresh 200'
      ? { status: 200, body: { session: 'stale-refresh', expiresAt: FUTURE } }
      : { ...denied, headers: { 'x-falsify-confluence-session': 'stale-header' } });
    if (phase === 'first 401' || phase === 'refresh 200') {
      assert.equal((await grade).graded, true);
      assert.deepEqual(grades, ['Bearer ' + SEALED_TOKEN, 'Bearer T2']);
    } else {
      await assert.rejects(grade, err => err.status === 401);
      assert.equal(grades.length, phase === 'retry 401' ? 2 : 1);
    }
    assert.equal(refreshes, phase === 'first 401' ? 0 : 1);
    assert.equal(token(), 'T2');
    assert.equal(api.connectionGeneration(), gen);
    assert.equal((await api.restoreSession()).token, 'T2');
  });
}

// The synthetic page has no CustomEvent; these tests add one to watch the sign-in events.
function watchAuth(t) {
  const seen = [];
  t.win.CustomEvent = CustomEvent;
  t.document.dispatchEvent = event => { seen.push([event.type, event.detail.status, event.detail.connectionGen]); return true; };
  return seen;
}
const authEvent = (t, status) => ['falsify:w8-team-auth', status, t.api.connectionGeneration()];

test('sign-in events report a login, a 401 and a disconnect, but not token rotation', async () => {
  let reply = null;
  const t = setup({ routes: (m, p, init, defaults) => (reply && p.startsWith('/v1/w8/papers') ? reply() : defaults(m, p, init)) });
  const seen = watchAuth(t);
  await t.api.connect();
  assert.deepEqual(seen.splice(0), [authEvent(t, 'connected')]);

  reply = () => ({ status: 200, body: { items: [] }, headers: { 'x-falsify-confluence-session': 'rotated-session-synthetic' } });
  await t.api.listPapers();
  await t.api.refreshSession();
  assert.equal(JSON.parse(t.store.get(SESSION_KEY)).session, 'rotated-session-synthetic');
  assert.deepEqual(seen, [], 'rotation keeps the same connection');

  reply = () => ({ status: 401, body: { error: { code: 'unauthorized' } } });
  await assert.rejects(t.api.listPapers(), e => e.status === 401);
  assert.equal(t.api.isConnected(), false);
  assert.deepEqual(seen.splice(0), [authEvent(t, 'expired')]);

  await t.api.connect();
  seen.length = 0;
  t.api.disconnect();
  assert.deepEqual(seen.splice(0), [authEvent(t, 'disconnected')]);

  t.store.set(SESSION_KEY, JSON.stringify({ session: SEALED_TOKEN, expiresAt: '2020-01-01T00:00:00Z' }));
  assert.equal(await t.api.restoreSession(), null);
  assert.deepEqual(seen, [authEvent(t, 'expired')], 'a saved session past its expiry is reported');
});

test('a storage event reports another tab signing out or switching account once', async () => {
  const t = await sharedTabs();
  const seen = watchAuth(t);
  const storage = key => t.win.dispatchEvent(Object.assign(new Event('storage'), { key }));

  await t.other.refreshSession();
  storage(SESSION_KEY);
  assert.deepEqual(seen, [], 'rotation in the other tab is not a sign-in change');

  t.other.disconnect();
  storage(LEDGER_KEY);
  assert.deepEqual(seen, [], 'unrelated keys are ignored');
  storage(SESSION_KEY);
  storage('falsify.w8-connection-gen.v1');
  assert.deepEqual(seen.splice(0), [authEvent(t, 'disconnected')]);

  await t.other.connect();
  storage(null);
  assert.deepEqual(seen, [authEvent(t, 'disconnected')], 'this tab does not hold the new account session');
});
