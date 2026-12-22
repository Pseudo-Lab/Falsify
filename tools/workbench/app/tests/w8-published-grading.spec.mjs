'use strict';
// Published answer key: team client calls, server-graded cards, and the BLUE screen wiring.
// Synthetic DOM, storage, answer key and mocked gateway only.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import vm from 'node:vm';

const require = createRequire(import.meta.url);
const source = name => readFileSync(new URL('../dist/' + name, import.meta.url), 'utf8');
const PDF = Buffer.from('%PDF-1.7\n% synthetic published-grading fixture\n%%EOF\n');
const HASH = createHash('sha256').update(PDF).digest('hex');
const HASH_2 = 'cd'.repeat(32);
const BASE = 'https://team.falsify.test';
const tick = (ms = 20) => new Promise(r => setTimeout(r, ms));

class El extends EventTarget {
  constructor(tag){
    super();
    Object.assign(this, { tagName: String(tag).toUpperCase(), children: [], parent: null, attrs: {}, dataset: {}, _text: '', id: '', className: '', value: '', hidden: false, disabled: false });
  }
  get textContent(){ return this._text + this.children.map(c => typeof c === 'string' ? c : c.textContent).join(''); }
  set textContent(val){ this.children = []; this._text = String(val ?? ''); }
  append(...kids){ for(const kid of kids){ if(kid && typeof kid === 'object') kid.parent = this; this.children.push(kid); } }
  add(option){ this.append(option); }
  replaceChildren(...kids){ this.textContent = ''; this.append(...kids); }
  setAttribute(k, v){ this.attrs[k] = String(v); if(k === 'id') this.id = String(v); }
  removeAttribute(k){ delete this.attrs[k]; }
  getAttribute(k){ return Object.hasOwn(this.attrs, k) ? this.attrs[k] : null; }
  click(){ if(!this.disabled) this.dispatchEvent(new Event('click')); }
  get classList(){ return { toggle: () => {} }; }
  closest(){ return null; }
  scrollIntoView(){} focus(){} select(){}
  *walk(){ yield this; for(const c of this.children) if(c?.walk) yield* c.walk(); }
  find(pred){ for(const n of this.walk()) if(pred(n)) return n; return null; }
  findAll(pred){ return [...this.walk()].filter(pred); }
  querySelector(sel){ return sel.startsWith('#') ? this.find(n => n.id === sel.slice(1)) : null; }
}
class OptionEl extends El {
  constructor(text, value){ super('option'); this.textContent = text; this.value = value; }
}
function makeDoc(){
  const doc = new EventTarget();
  doc.body = new El('body');
  doc.readyState = 'complete';
  doc.createElement = tag => new El(tag);
  doc.getElementById = id => doc.body.find(n => n.id === id);
  return doc;
}
function makeStorage(seed = {}){
  const map = new Map(Object.entries(seed));
  return { map, getItem: k => map.has(k) ? map.get(k) : null, setItem: (k, v) => { map.set(k, String(v)); }, removeItem: k => { map.delete(k); } };
}
const byClass = (root, name) => root.findAll(n => n.className.split(/\s+/).includes(name));

const DEFECTS = [
  { defectId: 'W8-D1-1', id: 'W8-D1-1', findingType: 'D1', kind: 'text-edit', page: 10, pages: [10], pageIndex: 9, before: 'KEY_BEFORE 25.0%', after: 'KEY_AFTER 35.0%', quote: 'KEY_AFTER 35.0%', detectionCue: '10/40 검산', hitCriteria: '', partialCriteria: '표만 지적' },
  { defectId: 'W8-D5-1', id: 'W8-D5-1', findingType: 'D5', kind: 'text-edit', page: 3, pages: [3, 4], pageIndex: 2, before: '', after: 'KEY_INSERTED sentence.', quote: '', detectionCue: '', hitCriteria: '삽입 문장 지적', partialCriteria: '' },
  { defectId: 'W8-D6-1', id: 'W8-D6-1', findingType: 'D6', kind: 'uri-link', page: 5, pages: [5], pageIndex: null, before: 'KEY_URL_OLD', after: 'KEY_URL_NEW', quote: '', detectionCue: '', hitCriteria: '', partialCriteria: '' }
];
const published = () => ({
  ok: true,
  answerKey: { schema: 'falsify.red-gold-ledger.v1', week: 'W8', roundLabel: 'W8 · 공동 Blue 1차', sourceMode: 'planted', paper: { fileHash: HASH }, defects: DEFECTS,
    excludedOriginalIssues: [{ id: 'W5-ORIG-1', page: 7, quote: 'orig', detail: 'orig detail' }] },
  grading: { model: 'claude-haiku-5-5',
    items: [
      { defectId: 'W8-D1-1', verdict: 'detected', matchedFindingIds: ['F-1'], reason: '검산 불일치를 정확히 짚음' },
      { defectId: 'W8-D5-1', verdict: 'partial', matchedFindingIds: ['F-2'], reason: '근처 문단만 지적' },
      { defectId: 'W8-D6-1', verdict: 'missed', matchedFindingIds: [], reason: '' }
    ],
    excludedMatches: [{ findingId: 'F-2', issueId: 'W5-ORIG-1', reason: '원본에 이미 있던 오류' }] }
});
const FINDINGS = [
  { id: 'F-1', page: 10, pageIndex: 9, locationLabel: 'Results', findingType: 'D1', verdictLabel: '아님', quote: '35.0%', rationale: '10/40 is 25%', evidence: [], status: 'matched', severity: 'LOCAL_ONLY' },
  { id: 'F-2', page: 3, pageIndex: 2, locationLabel: 'Methods', findingType: 'D5', verdictLabel: '확인필요', quote: 'q2', rationale: 'r2', evidence: [], status: 'unresolved' },
  { id: 'F-3', page: 4, pageIndex: 3, verdictLabel: '맞음', quote: 'q3', rationale: 'r3', evidence: [] },
  { id: 'F-4', page: 5, pageIndex: 4, verdictLabel: '아님', quote: 'q4', rationale: 'r4', evidence: [], status: 'rejected' }
];

test('w8-team: answer key meta and grading use the team session, lower-case the hash, and give grading 90 seconds', async () => {
  const calls = [];
  const timers = [];
  const ctx = vm.createContext({
    window: new EventTarget(), document: { createElement: tag => new El(tag) }, location: { origin: 'https://page.test', href: 'https://page.test/' },
    localStorage: makeStorage({ 'falsify.w8-session.v1': JSON.stringify({ session: 'sealed-token', expiresAt: new Date(Date.now() + 3600e3).toISOString(), authBase: BASE }) }),
    fetch: async (url, init) => {
      const u = new URL(url);
      calls.push({ method: init.method, path: u.pathname + u.search, auth: init.headers.authorization, body: init.body && JSON.parse(init.body) });
      return { ok: true, status: 200, headers: { get: () => null }, text: async () => JSON.stringify({ ok: true, available: true, week: 'W8', defectCount: 10 }) };
    },
    FalsifyCloudConfig: { apiBase: BASE }, crypto: globalThis.crypto,
    URL, URLSearchParams, TextEncoder, TextDecoder, AbortController, Event, Uint8Array, console, clearTimeout, setInterval, clearInterval,
    setTimeout: (fn, ms) => { timers.push(ms); return setTimeout(fn, ms); }
  });
  vm.runInContext(source('w8-team.js'), ctx, { filename: 'w8-team.js' });
  const team = ctx.FalsifyW8Team;
  assert.equal((await team.getAnswerKeyMeta(HASH.toUpperCase())).defectCount, 10);
  assert.deepEqual(calls[0], { method: 'GET', path: '/v1/w8/answer-keys?fileHash=' + HASH, auth: 'Bearer sealed-token', body: undefined });
  assert.deepEqual(timers, [30000]);
  await team.gradeWithPublishedKey(HASH.toUpperCase(), [{ id: 'F-1' }]);
  assert.deepEqual(calls[1], { method: 'POST', path: '/v1/w8/grade', auth: 'Bearer sealed-token', body: { fileHash: HASH, findings: [{ id: 'F-1' }] } });
  assert.deepEqual(timers, [30000, 90000]);
  assert.throws(() => team.getAnswerKeyMeta('abc'), e => e.code === 'invalid_request');
  assert.throws(() => team.gradeWithPublishedKey(HASH + '0', []), e => e.code === 'invalid_request');
  assert.equal(calls.length, 2);
  assert.equal(typeof team.create().getAnswerKeyMeta, 'function');
  assert.equal(typeof team.create().gradeWithPublishedKey, 'function');
});

function gradingSandbox(){
  const doc = makeDoc();
  const ls = makeStorage();
  const sandbox = { CustomEvent, Event, document: doc, localStorage: ls, Option: OptionEl };
  sandbox.window = sandbox;
  vm.runInNewContext(source('w8-grading.js'), sandbox, { filename: 'w8-grading.js' });
  return { doc, ls, grading: sandbox.FalsifyW8Grading };
}

test('w8-grading: published cards show reasons, insertions, non-empty criteria and excluded matches; overrides save decisions only', () => {
  const { doc, ls, grading } = gradingSandbox();
  const run = { id: 'run-1', fileHash: HASH, status: 'ok', findings: FINDINGS };
  const storeKey = 'falsify.w8.grading.' + HASH;
  grading.capture(HASH, [{ id: 'e1', pageIndex: 2, originalText: 'LOCAL_BEFORE', newText: 'LOCAL_AFTER' }]);
  const localEdits = JSON.parse(ls.getItem(storeKey)).edits;

  const s = grading.summaryPublished(run, published(), ls);
  assert.deepEqual({ ...s }, { total: 3, detected: 1, partial: 1, missed: 1, pending: 0, strictRecall: 33, weightedScore: 1.5, weightedRecall: 50,
    model: 'claude-haiku-5-5', week: 'W8', roundLabel: 'W8 · 공동 Blue 1차', sourceMode: 'planted', excludedCount: 1 });
  assert.equal(grading.summaryPublished(run, { answerKey: { defects: [] }, grading: { items: [] } }, ls), null);

  const host = new El('div');
  grading.renderPublishedCards(host, run, published(), ls);
  assert.equal(host.children[0].textContent, '공개 정답지 AI 채점 · W8 · 공동 Blue 1차');
  assert.equal(host.children[1].textContent, '적중 1/3 (회수율 33% · 부분0.5 환산 50%) · 부분 1 · 놓침 1 · 모델 claude-haiku-5-5');
  const cards = byClass(host, 'w8-grading-item');
  assert.equal(cards.length, 3);
  assert.deepEqual(cards.map(c => byClass(c, 'booth-declared-head')[0].children.map(n => n.textContent)), [
    ['W8-D1-1 · 10쪽', 'D1', 'AI가 찾음'], ['W8-D5-1 · 3, 4쪽', 'D5', '근처를 짚음'], ['W8-D6-1 · 5쪽', 'D6', 'AI가 놓침']]);
  assert.equal(byClass(cards[0], 'booth-diff')[0].textContent, 'KEY_BEFORE 25.0% → KEY_AFTER 35.0%');
  assert.equal(byClass(cards[1], 'booth-diff')[0].textContent, '(문장 삽입) → KEY_INSERTED sentence.');
  assert.equal(cards[1].find(n => n.tagName === 'DEL'), null);
  assert.equal(byClass(cards[0], 'w8-grade-reason')[0].textContent, '검산 불일치를 정확히 짚음');
  assert.equal(byClass(cards[2], 'w8-grade-reason').length, 0);
  assert.match(byClass(cards[0], 'booth-edit-evidence')[0].textContent, /BLUE 근거 · F-1/);

  const criteria = cards.map(c => byClass(c, 'w8-grading-criteria')[0]);
  assert.deepEqual(criteria[0].children.map(n => n.textContent), ['정답 기준 · 탐지 단서', '탐지 단서 · 10/40 검산', '부분 적중 기준 · 표만 지적', '원문에서 보기']);
  assert.deepEqual(criteria[1].children.map(n => n.textContent), ['정답 기준 · 탐지 단서', '적중 기준 · 삽입 문장 지적', '원문에서 보기']);
  assert.deepEqual(criteria[2].children.map(n => n.textContent), ['정답 기준 · 탐지 단서']);
  const located = [];
  doc.addEventListener('falsify:blue-locate', e => located.push({ ...e.detail }));
  criteria[0].find(n => n.tagName === 'BUTTON').click();
  assert.deepEqual(located, [{ quote: 'KEY_AFTER 35.0%', pageIndex: 9, page: 10, label: '' }]);

  const excluded = byClass(host, 'w8-grade-excluded')[0];
  assert.deepEqual(excluded.children.map(n => n.textContent), ['원본 기존 오류·공지 외 관찰 (순수 오탐 제외) · 1건', 'F-2 · W5-ORIG-1 — 원본에 이미 있던 오류']);
  const none = published();
  none.grading.excludedMatches = [];
  const bare = new El('div');
  grading.renderPublishedCards(bare, run, none, ls);
  assert.equal(byClass(bare, 'w8-grade-excluded').length, 0);

  // A person overrides the missed defect: only the decision is stored, and recall follows it.
  const select = cards[2].find(n => n.tagName === 'SELECT');
  assert.deepEqual(select.children.map(o => o.value), ['auto', 'detected', 'partial', 'missed']);
  let changes = 0;
  doc.addEventListener('falsify:w8-grading-change', () => changes++);
  select.value = 'detected';
  select.dispatchEvent(new Event('change'));
  assert.equal(changes, 1);
  const stored = JSON.parse(ls.getItem(storeKey));
  assert.deepEqual(stored, { edits: localEdits, decisions: { [JSON.stringify(['run-1', 'W8-D6-1'])]: { verdict: 'detected' } } });
  assert.doesNotMatch(JSON.stringify([...ls.map.entries()]), /KEY_|10\/40 검산|삽입 문장 지적|검산 불일치/);
  const after = grading.summaryPublished(run, published(), ls);
  assert.deepEqual([after.detected, after.missed, after.strictRecall, after.weightedRecall], [2, 0, 67, 83]);

  // The local RED answer key keeps its own cards, including 판정 보류.
  const local = new El('div');
  grading.renderCards(local, run, ls);
  assert.equal(local.children[0].textContent, '내가 심은 결함');
  assert.equal(byClass(local, 'w8-grading-item').length, 1);
  assert.equal(byClass(local, 'booth-diff')[0].textContent, 'LOCAL_BEFORE → LOCAL_AFTER');
  assert.deepEqual(local.find(n => n.tagName === 'SELECT').children.map(o => o.value), ['auto', 'pending', 'detected', 'partial', 'missed']);
  assert.deepEqual({ ...grading.summary(run, ls) }, { total: 1, pending: 1, detected: 0, partial: 0, missed: 0 });
  assert.equal(grading.canScore(run), true);
  assert.equal(grading.canScore({ ...run, partial: true }), false);
});

test('w8-grading: a real-retraction key shows the quoted passage and defect description instead of a diff', () => {
  const { ls, grading } = gradingSandbox();
  const key = published();
  key.answerKey = { ...key.answerKey, week: 'W9', roundLabel: '', sourceMode: 'real-retraction', defects: [
    { defectId: 'W9-R-1', findingType: 'D3', kind: 'real-defect', page: 2, pages: [2], pageIndex: 1, quote: 'REAL_QUOTE', rationale: 'REAL_RATIONALE', detectionCue: '', hitCriteria: '', partialCriteria: '' }] };
  key.grading.items = [{ defectId: 'W9-R-1', verdict: 'missed', matchedFindingIds: [], reason: '언급 없음' }];
  const host = new El('div');
  grading.renderPublishedCards(host, { id: 'run-1', fileHash: HASH, findings: FINDINGS }, key, ls);
  assert.equal(host.children[0].textContent, '공개 정답지 AI 채점 · W9');
  const card = byClass(host, 'w8-grading-item')[0];
  assert.equal(card.find(n => n.tagName === 'BLOCKQUOTE' && n.className === 'booth-quote').textContent, 'REAL_QUOTE');
  assert.ok(card.find(n => n.tagName === 'P' && n.textContent === 'REAL_RATIONALE'));
  assert.equal(byClass(card, 'booth-diff').length, 0);
});

function blueHarness({ runs = [], routes, hosted = false } = {}){
  const doc = makeDoc();
  const host = new El('div');
  doc.body.append(host);
  const ls = makeStorage();
  const fetched = [];
  let clipboard = '';
  const sandbox = {
    console, URL, Event, CustomEvent, EventTarget, TextEncoder, TextDecoder, Blob, crypto, setTimeout, clearTimeout,
    localStorage: ls, sessionStorage: makeStorage(), document: doc, Option: OptionEl,
    navigator: { clipboard: { writeText: async text => { clipboard = text; } } },
    FalsifyExternalExchange: require('../dist/external-exchange.js'),
    FalsifyExternalProposals: require('../dist/external-proposals.js'),
    FalsifyBlueDefectSensor: require('../dist/blue-defect-sensor-core.js'),
    FalsifyImport: { extract: async () => ({ text: 'Synthetic text.', format: 'PDF', segments: [{ id: 's0', pageIndex: 0, label: 'PDF p. 1', text: 'Synthetic text.' }] }) }
  };
  sandbox.globalThis = sandbox;
  sandbox.window = sandbox;
  for(const name of ['prompt-instructions.js', 'w8-grading.js', 'w8-blue.js']) vm.runInNewContext(source(name), sandbox, { filename: name });
  const schema = sandbox.FalsifyW8Blue.RUNS_STORE_KEY;
  if(runs.length) ls.setItem(schema, JSON.stringify({ schema, runs }));
  const team = {
    connected: false, metaCalls: [], gradeCalls: [],
    meta: async () => ({ ok: true, available: true, week: 'W8', defectCount: 3 }),
    grade: async () => published(),
    isConnected: () => team.connected,
    restoreSession: async () => null,
    status: () => ({ connected: team.connected, authBase: BASE }),
    getAnswerKeyMeta: (fileHash, opts) => { team.metaCalls.push({ fileHash, opts }); return team.meta(fileHash); },
    gradeWithPublishedKey: (fileHash, findings, opts) => { team.gradeCalls.push({ fileHash, findings, opts }); return team.grade(); }
  };
  const file = { name: 'synthetic.pdf', size: PDF.byteLength, type: 'application/pdf', arrayBuffer: async () => Uint8Array.from(PDF).buffer };
  let artifact = { file, sha256: HASH, revision: 'rev-1' };
  const handle = sandbox.FalsifyW8Blue.mount(host, {
    document: doc, localStorage: ls, sessionStorage: sandbox.sessionStorage, team,
    fetch: async (url, init = {}) => {
      const rec = { path: new URL(url).pathname, method: String(init.method || 'GET').toUpperCase(), body: init.body };
      fetched.push(rec);
      const res = routes ? routes(rec) : { status: 404, body: {} };
      return { ok: res.status < 300, status: res.status, headers: { get: () => '' }, text: async () => JSON.stringify(res.body) };
    },
    config: () => hosted ? { apiBase: 'https://api.falsify.test', hostedAi: { enabled: true, apiBase: 'https://api.falsify.test' }, openAccess: { enabled: true } } : { hostedAi: { enabled: false } },
    sessionProvider: () => ({ token: async () => 'fsg_' + 'G'.repeat(43), invalidate: () => {} }),
    artifact: async () => artifact,
    setTimeout: (fn, ms) => setTimeout(fn, Math.min(ms, 20)), clearTimeout
  });
  const sync = status => doc.dispatchEvent(new CustomEvent('falsify:w8-paper-sync', { detail: { status } }));
  return { doc, host, ls, team, handle, fetched, sync, getClipboard: () => clipboard, setArtifact: next => { artifact = next; },
    btn: () => host.querySelector('#w8-blue-grade-btn'), badge: () => byClass(host, 'w8-answer-key-badge')[0], status: () => host.querySelector('#w8-blue-grade-status') };
}

test('w8-blue: the answer key badge follows the open PDF and team connection, and ignores a stale hash', async t => {
  const h = blueHarness();
  t.after(() => h.handle.destroy());
  await h.handle.ready;
  assert.equal(h.team.metaCalls.length, 0, 'not signed in: no lookup');
  assert.equal(h.badge().hidden, true);
  assert.equal(h.btn().hidden, true);

  h.team.connected = true;
  h.sync('connected');
  await tick();
  assert.deepEqual(h.team.metaCalls.map(c => [c.fileHash, c.opts.base]), [[HASH, BASE]]);
  assert.equal(h.badge().hidden, false);
  assert.equal(h.badge().textContent, '공개 정답지 있음 · W8 (3건)');
  assert.equal(h.btn().hidden, true, 'no finished run yet');

  // The first paper's answer arrives after the second paper opened.
  let releaseOld;
  h.team.meta = hash => hash === HASH ? new Promise(r => { releaseOld = r; }) : Promise.resolve({ ok: true, available: false });
  h.sync('synced');
  h.setArtifact({ file: { name: 'other.pdf', size: 8, type: 'application/pdf', arrayBuffer: async () => new Uint8Array(8).buffer }, sha256: HASH_2, revision: 'rev-2' });
  await h.handle.refresh();
  await tick();
  assert.equal(h.team.metaCalls.at(-1).fileHash, HASH_2);
  releaseOld({ ok: true, available: true, week: 'W8', defectCount: 3 });
  await tick();
  assert.equal(h.badge().hidden, true, 'the old paper answer key is not shown for the new paper');

  h.team.meta = async () => ({ ok: true, available: true, week: 'W9', defectCount: 5 });
  h.sync('synced');
  await tick();
  assert.equal(h.badge().textContent, '공개 정답지 있음 · W9 (5건)');
  h.team.connected = false;
  h.sync('disconnected');
  assert.equal(h.badge().hidden, true);
});

test('clean control cards, ticket and status count unique projected IDs and never show recall', async t => {
  for (const [findings, n] of [[[], 0], [[FINDINGS[0], FINDINGS[0], ...FINDINGS.slice(2)], 1]]) {
    const h = blueHarness({ runs: [{ id: 'clean', fileHash: HASH, status: 'ok', findings }] });
    t.after(() => h.handle.destroy());
    h.team.connected = true;
    h.team.meta = async () => ({ available: true, week: 'W8', defectCount: 0 });
    h.team.grade = async () => ({ ok: true, answerKey: { week: 'W8', defects: [], cleanControl: true },
      grading: { model: 'grader', items: [], excludedMatches: [], cleanControl: true } });
    await h.handle.ready;
    h.btn().click();
    await tick();
    const q = id => h.host.querySelector('#w8-blue-' + id);
    assert.equal(q('edit-results').hidden, false);
    assert.equal(q('edit-results').textContent, '공개 정답지 AI 채점 · 무결함 대조 · BLUE 지적 ' + n + '건 · 모델 grader');
    assert.equal(q('ticket').getAttribute('data-state'), n ? 'review' : 'caught');
    assert.equal(q('stamp-word').textContent, n ? 'BLUE 지적 1건' : '오탐 지적 없음');
    assert.equal(q('ticket-metric').textContent, '무결함 대조 · 지적 ' + n + '건');
    assert.equal(h.status().textContent, '채점 완료 · 무결함 대조 · 지적 ' + n + '건');
    assert.doesNotMatch(q('ticket-section').textContent, /전부 적중|100%|회수율/);
  }
});

test('hosted synthetic IDs leave explicit F-1 evidence attached to the right card', () => {
  const blue = require('../dist/w8-blue.js');
  const findings = blue.normalizeHostedFindings([{ ...FINDINGS[1], id: 'p1' }, FINDINGS[0]], []);
  assert.deepEqual(findings.map(f => f.id), ['F-2', 'F-1']);
  const projected = blue.projectGradeFindings(findings);
  assert.deepEqual(projected.map(f => f.id), ['F-2', 'F-1']);
  assert.deepEqual(blue.projectGradeFindings(projected), projected);
  const { ls, grading } = gradingSandbox();
  const host = new El('div');
  grading.renderPublishedCards(host, { id: 'run', fileHash: HASH, findings }, published(), ls);
  assert.deepEqual(byClass(host, 'booth-edit-evidence').map(e => byClass(e, 'booth-quote')[0].textContent), ['35.0%', 'q2']);
});

test('published grades stay with the requested paper and run, including late responses and failed retries', async t => {
  const runs = ['run-1', 'run-2'].map(id => ({ id, fileHash: HASH, status: 'ok', detector: '내 AI', findings: FINDINGS }));
  const h = blueHarness({ runs });
  t.after(() => h.handle.destroy());
  h.team.connected = true;
  await h.handle.ready;
  const q = id => h.host.querySelector('#w8-blue-' + id);
  const select = n => q('run-filters').find(node => node.tagName === 'BUTTON' && node.textContent.startsWith('#' + n + ' ')).click();
  const cards = q('edit-results'), scrolls = [];
  cards.scrollIntoView = options => scrolls.push({ ...options });
  h.btn().click();
  await tick();
  assert.deepEqual(scrolls, [{ behavior: 'smooth', block: 'start' }]);
  assert.equal(cards.getAttribute('aria-label'), '공개 정답지 채점 결과');
  const summary = '채점 완료 · 적중 1 · 부분 1 · 놓침 1 (회수율 33%)';
  assert.equal(h.status().textContent, summary);
  assert.equal(h.status().children[0].className, 'w8-grade-summary');
  let resolve, reject;
  h.team.grade = () => new Promise((ok, fail) => { resolve = ok; reject = fail; });
  select(1);
  assert.equal(cards.getAttribute('aria-label'), '내가 심은 결함');
  assert.equal(h.status().textContent, '');
  h.btn().click();
  select(2);
  assert.equal(h.btn().textContent, '다시 채점');
  assert.equal(h.status().textContent, summary);
  reject(new Error('network'));
  await tick();
  assert.equal(h.status().textContent, summary);
  select(1);
  assert.match(h.status().textContent, /실패/);
  h.btn().click();
  select(2);
  resolve(published());
  await tick();
  assert.equal(scrolls.length, 1);
  h.btn().click();
  assert.equal(h.status().textContent, '');
  reject(new Error('network'));
  await tick();
  assert.match(h.status().textContent, /실패/);
  assert.equal(h.status().children.length, 0);
  assert.equal(cards.hidden, false);
  assert.equal(scrolls.length, 1);
  h.btn().click();
  h.setArtifact({ file: { name: 'other.pdf', size: 8, type: 'application/pdf' }, sha256: HASH_2, revision: 'rev-2' });
  await h.handle.refresh();
  resolve(published());
  await tick();
  assert.equal(h.status().textContent, '');
  assert.equal(cards.hidden, true);
  assert.equal(scrolls.length, 1);
});

test('w8-blue: AI 채점 sends reviewable findings, shows published cards and ticket, reports failures, and keeps the key out of BLUE requests', async t => {
  let postedJob = null;
  const h = blueHarness({
    hosted: true,
    runs: [{ id: 'run-1', fileHash: HASH, status: 'ok', detector: '내 AI', findings: FINDINGS }],
    routes: rec => {
      if(rec.path === '/v1/ai/capabilities') return { status: 200, body: { enabled: true, provider: 'anthropic', execution: 'server', models: ['claude-opus-5-5'], modelProviders: { 'claude-opus-5-5': 'anthropic' }, efforts: ['high'], limits: { maxUploadBytes: 33554432, maxPromptChars: 32000 }, blueJobs: true, modelJobs: true } };
      if(rec.path === '/v1/ai/uploads') return { status: 200, body: { upload: { id: '11111111-2222-4333-8444-555555555555', sha256: HASH, bytes: PDF.byteLength, name: 'synthetic.pdf' } } };
      if(rec.path === '/v1/ai/jobs' && rec.method === 'POST'){
        postedJob = rec.body;
        return { status: 200, body: { job: { id: 'job-1', role: 'blue', state: 'completed', model: 'claude-opus-5-5', effort: 'high', result: { status: 'ok', findings: [] } } } };
      }
      return { status: 404, body: {} };
    }
  });
  t.after(() => h.handle.destroy());
  h.team.connected = true;
  await h.handle.ready;
  await tick();
  assert.equal(h.btn().hidden, false);
  assert.equal(h.btn().textContent, 'AI 채점 · W8 (3건)');
  assert.equal(h.badge().hidden, true);
  let scrolls = 0;
  h.host.querySelector('#w8-blue-edit-results').scrollIntoView = () => scrolls++;

  const failures = [
    [Object.assign(new Error('x'), { status: 401 }), '팀 로그인 후 AI 채점을 사용할 수 있어요.'],
    [Object.assign(new Error('x'), { status: 403 }), '팀 로그인 후 AI 채점을 사용할 수 있어요.'],
    [Object.assign(new Error('x'), { code: 'auth_required' }), '팀 로그인 후 AI 채점을 사용할 수 있어요.'],
    [Object.assign(new Error('x'), { status: 404, code: 'not_found' }), '이 논문에 공개된 정답지가 없습니다.'],
    [Object.assign(new Error('x'), { status: 502, code: 'http' }), 'AI 채점 요청이 실패했습니다. 잠시 후 다시 눌러 주세요.'],
    [new Error('network'), 'AI 채점 요청이 실패했습니다. 잠시 후 다시 눌러 주세요.']
  ];
  for(const [error, message] of failures){
    h.team.grade = async () => { throw error; };
    h.btn().click();
    await tick();
    assert.equal(h.status().textContent, message);
    assert.equal(h.btn().textContent, 'AI 채점 · W8 (3건)');
  }

  let release;
  h.team.grade = () => new Promise(r => { release = r; });
  h.btn().click();
  await tick();
  assert.equal(h.btn().textContent, 'AI 채점 중…');
  assert.equal(h.btn().disabled, true);
  assert.equal(h.status().textContent, '');
  release(published());
  await tick();
  const sent = h.team.gradeCalls.at(-1);
  assert.equal(sent.fileHash, HASH);
  assert.equal(sent.opts.base, BASE);
  assert.deepEqual(Array.from(sent.findings, f => f.id), ['F-1', 'F-2'], '맞음 and rejected stay out; 확인필요/unresolved goes');
  assert.deepEqual(Object.keys(sent.findings[0]), ['id', 'page', 'pageIndex', 'locationLabel', 'findingType', 'verdictLabel', 'quote', 'rationale', 'evidence']);
  assert.equal(h.btn().textContent, '다시 채점');
  assert.equal(h.btn().disabled, false);
  const cards = h.host.querySelector('#w8-blue-edit-results');
  assert.equal(cards.hidden, false);
  assert.equal(cards.children[0].textContent, '공개 정답지 AI 채점 · W8 · 공동 Blue 1차');
  assert.equal(byClass(cards, 'w8-grading-item').length, 3);
  assert.equal(h.host.querySelector('#w8-blue-ticket-metric').parent.textContent, '공개 정답지 · W8적중 1 · 부분 1 · 놓침 1');
  assert.match(h.host.querySelector('#w8-blue-ticket-section').textContent, /회수율 33% \(부분 환산 50%\) · 채점 claude-haiku-5-5/);
  assert.doesNotMatch(JSON.stringify([...h.ls.map.entries()]), /KEY_|W8-D1-1/);

  // A manual override re-renders the ticket from the saved decision.
  cards.findAll(n => n.tagName === 'SELECT')[2].value = 'detected';
  cards.findAll(n => n.tagName === 'SELECT')[2].dispatchEvent(new Event('change'));
  assert.match(h.host.querySelector('#w8-blue-ticket-metric').textContent, /적중 2 · 부분 1 · 놓침 0/);
  assert.equal(h.status().textContent, '채점 완료 · 적중 2 · 부분 1 · 놓침 0 (회수율 67%)');
  function checkTicket(state, kind, word, latin, headline){
    const q = id => h.host.querySelector('#w8-blue-' + id);
    assert.equal(q('ticket').getAttribute('data-state'), state);
    assert.equal(q('live').getAttribute('data-state'), state);
    assert.equal(q('stamp').className, 'booth-stamp ' + kind);
    assert.equal(q('stamp-word').textContent, word);
    assert.equal(q('stamp-latin').textContent, latin);
    assert.equal(q('verdict-title').textContent, headline);
  }
  function decide(index, verdict){
    const select = cards.findAll(n => n.tagName === 'SELECT')[index];
    select.value = verdict;
    select.dispatchEvent(new Event('change'));
  }
  checkTicket('partial', 'pass wide', '환산 83%', 'RECALL', '정답 3건 중 2건 적중 · 부분 1건');
  decide(1, 'detected');
  checkTicket('caught', 'pass wide', '전부 적중', '100%', '정답 3개를 모두 찾아냈어요');
  decide(0, 'missed');
  checkTicket('partial', 'pass wide', '환산 67%', 'RECALL', '정답 3건 중 2건 적중');
  decide(1, 'missed');
  decide(2, 'partial');
  checkTicket('partial', 'pass wide', '환산 17%', 'RECALL', '정답 3건 중 0건 적중 · 부분 1건');
  decide(2, 'missed');
  checkTicket('missed', 'void', '미적중', '0%', '정답 3건을 찾지 못했어요');
  assert.equal(scrolls, 1);

  // Neither the hosted BLUE job nor the copied prompt carries the answer key or its grading.
  const leak = /KEY_|W8-D1-1|answerKey|excludedMatches|검산 불일치|defectCount/;
  h.host.querySelector('#w8-blue-hosted-run').click();
  await tick(60);
  assert.ok(postedJob);
  for(const rec of h.fetched) assert.doesNotMatch(String(rec.body || ''), leak);
  h.host.querySelector('#w8-blue-tab-external').click();
  h.host.querySelector('#w8-blue-copy-prompt').click();
  await tick(40);
  assert.ok(h.getClipboard());
  assert.doesNotMatch(h.getClipboard(), leak);
});
