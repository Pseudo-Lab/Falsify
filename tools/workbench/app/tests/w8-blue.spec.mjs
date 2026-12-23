'use strict';
// Synthetic Node test suite for app/dist/w8-blue.js (W8 Stage 1 BLUE adapter & results panel).
// Uses only synthetic PDF fixtures, synthetic DOM, synthetic storage and mocked fetch.
// No real network mutations, no paid calls, no private papers or private prompts.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const w8BlueSource = await readFile(fileURLToPath(new URL('../dist/w8-blue.js', import.meta.url)), 'utf8');
const w8PaperLinksSource = await readFile(fileURLToPath(new URL('../dist/w8-paper-links.js', import.meta.url)), 'utf8');
const promptInstSource = await readFile(fileURLToPath(new URL('../dist/prompt-instructions.js', import.meta.url)), 'utf8');
const ExternalExchange = require('../dist/external-exchange.js');
const ExternalProposals = require('../dist/external-proposals.js');
const DefectSensor = require('../dist/blue-defect-sensor-core.js');
const W8Blue = require('../dist/w8-blue.js');
const W8PaperLinks = require('../dist/w8-paper-links.js');

const PDF_V1_BYTES = Buffer.from('%PDF-1.7\n% synthetic w8-blue fixture v1\n%%EOF\n');
const PDF_V1_SHA = createHash('sha256').update(PDF_V1_BYTES).digest('hex');
const PDF_V2_BYTES = Buffer.from('%PDF-1.7\n% synthetic w8-blue fixture v2 edited\n%%EOF\n');
const PDF_V2_SHA = createHash('sha256').update(PDF_V2_BYTES).digest('hex');
const TOKEN = 'fss_' + 'A'.repeat(43);
const GUEST_TOKEN = 'fsg_' + 'G'.repeat(43);
const UPLOAD_UUID = '11111111-2222-4333-8444-555555555555';
const CAPS = {
  enabled: true,
  provider: 'anthropic',
  execution: 'server',
  models: ['claude-opus-5-5', 'gpt-5'],
  modelProviders: { 'claude-opus-5-5': 'anthropic', 'gpt-5': 'openai' },
  efforts: ['low', 'medium', 'high'],
  limits: { maxUploadBytes: 33554432, maxPromptChars: 32000 },
  blueJobs: true,
  modelJobs: true
};

const SEGMENTS_V1 = [
  { id: 's0', pageIndex: 0, label: 'PDF p. 1', text: 'In arm A, 10/40 (35.0%) patients responded. Primary endpoint p = 0.04.' },
  { id: 's1', pageIndex: 1, label: 'PDF p. 2', text: 'Table 1 reports mean age 62.4 years across 38 subjects.' },
  { id: 's2', pageIndex: 2, label: 'PDF p. 3', text: 'Subgroup benefit was extrapolated to all enrolled participants [12].' }
];

const FIVE_FINDINGS = [
  { id: 'F-1', page: 1, locationLabel: 'Results', findingType: 'D1', verdictLabel: '아님', severity: '불일치', quote: '10/40 (35.0%)', rationale: '10/40 is 25.0%, not 35.0%.', evidence: [{ quote: '10/40 (35.0%) patients responded.', relation: 'Arithmetic mismatch' }], confidence: '높음', uncertainty: '' },
  { id: 'F-2', page: 2, locationLabel: 'Table 1', findingType: 'D1', verdictLabel: '아님', severity: '불일치', quote: 'across 38 subjects.', rationale: 'Sample size 38 differs from N=40.', evidence: [{ quote: '10/40', relation: 'Denominator discrepancy' }], confidence: '높음', uncertainty: 'Confirm dropout table' },
  { id: 'F-3', page: 3, locationLabel: 'Discussion', findingType: 'D3', verdictLabel: '아님', severity: '결론이 바뀌는 불일치', quote: 'Subgroup benefit was extrapolated to all enrolled participants [12].', rationale: 'Subgroup overgeneralization.', evidence: [{ quote: 'Primary endpoint p = 0.04.', relation: 'Scope mismatch' }], confidence: '중간', uncertainty: '' },
  { id: 'F-4', page: 3, locationLabel: 'References', findingType: 'D2', verdictLabel: '확인필요', severity: '불일치', quote: '[12]', rationale: 'Reference 12 missing from bibliography.', evidence: [], confidence: '중간', uncertainty: 'Check full reference list' },
  { id: 'F-5', locationLabel: 'Appendix', findingType: 'D4-1', verdictLabel: '확인필요', severity: '불일치', quote: 'Unmatched synthetic quote not in text', rationale: 'Pre-specified status unclear.', evidence: ['Protocol registration needed'], confidence: '낮음', uncertainty: 'Registry ID needed' }
];

const liveHandles = [];
after(() => {
  for(const h of liveHandles){
    try{ h.destroy(); }catch{}
  }
});

class El extends EventTarget {
  constructor(tag, owner){
    super();
    Object.assign(this, {
      tagName: String(tag).toUpperCase(),
      ownerDocument: owner,
      children: [],
      parent: null,
      attrs: {},
      dataset: {},
      _text: '',
      id: '',
      className: '',
      value: '',
      checked: false,
      disabled: false,
      hidden: false,
      readOnly: false,
      type: '',
      files: [],
      download: '',
      href: '',
      rel: ''
    });
  }
  get textContent(){
    return this._text + this.children.map(c => typeof c === 'string' ? c : c.textContent).join('');
  }
  set textContent(val){
    this.children = [];
    this._text = String(val ?? '');
  }
  append(...kids){
    for(const kid of kids){
      if(kid && typeof kid === 'object') kid.parent = this;
      this.children.push(kid);
    }
  }
  replaceChildren(...kids){
    this.textContent = '';
    this.append(...kids);
  }
  setAttribute(k, v){
    this.attrs[k] = String(v);
    if(k === 'id') this.id = String(v);
  }
  removeAttribute(k){
    delete this.attrs[k];
  }
  getAttribute(k){
    return Object.prototype.hasOwnProperty.call(this.attrs, k) ? this.attrs[k] : null;
  }
  click(){
    if(!this.disabled) this.dispatchEvent(new Event('click'));
  }
  get classList(){
    return { toggle: (name, enabled) => {
      const names = new Set(this.className.split(/\s+/).filter(Boolean));
      if(enabled) names.add(name);
      else names.delete(name);
      this.className = [...names].join(' ');
    } };
  }
  closest(selector){
    const selectors = selector.split(',').map(s => s.trim());
    for(let n = this; n; n = n.parent){
      if(selectors.includes(n.tagName.toLowerCase())) return n;
      if(selectors.includes('[contenteditable]') && n.getAttribute('contenteditable') !== null) return n;
    }
    return null;
  }
  scrollIntoView(options){ this.scrollBlock = options.block; }
  focus(){}
  select(){}
  *walk(){
    yield this;
    for(const c of this.children) if(c && typeof c === 'object' && c.walk) yield* c.walk();
  }
  find(pred){
    for(const n of this.walk()) if(pred(n)) return n;
    return null;
  }
  findAll(pred){
    const out = [];
    for(const n of this.walk()) if(pred(n)) out.push(n);
    return out;
  }
  querySelector(sel){
    if(typeof sel === 'string' && sel.startsWith('#')) return this.find(n => n.id === sel.slice(1));
    return null;
  }
}

function makeDoc(){
  const doc = new EventTarget();
  const body = new El('body', doc);
  doc.body = body;
  doc.readyState = 'complete';
  doc.createElement = tag => new El(tag, doc);
  doc.getElementById = id => body.find(n => n.id === id);
  return doc;
}

function makeStorage(seed = {}){
  const map = new Map(Object.entries(seed));
  return {
    map,
    getItem: k => map.has(k) ? map.get(k) : null,
    setItem: (k, v) => { map.set(k, String(v)); },
    removeItem: k => { map.delete(k); }
  };
}

function makePdfFile(bytes = PDF_V1_BYTES, name = 'synthetic-paper.pdf'){
  const copy = Uint8Array.from(bytes);
  return {
    name,
    size: copy.byteLength,
    type: 'application/pdf',
    arrayBuffer: async () => copy.slice().buffer,
    text: async () => copy.toString('utf8')
  };
}

function makeTextFile(text, name = 'response.json'){
  const bytes = Buffer.from(text, 'utf8');
  return {
    name,
    size: bytes.byteLength,
    type: 'text/plain',
    text: async () => text,
    arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength)
  };
}

function createHarness(opts = {}){
  const doc = makeDoc();
  const host = new El('div', doc);
  host.id = 'w8-blue-host';
  doc.body.append(host);
  const ls = opts.ls || makeStorage();
  const ss = opts.ss || makeStorage();
  const calls = [];
  const events = [];
  doc.addEventListener('falsify:w8-runs-change', e => events.push(e.detail));

  const fetchImpl = async (url, init = {}) => {
    const u = new URL(url);
    const rec = { url: String(url), path: u.pathname, method: String(init.method || 'GET').toUpperCase(), headers: Object.assign({}, init.headers || {}), body: init.body };
    calls.push(rec);
    const res = opts.routes ? await opts.routes(rec) : { status: 404, body: { error: { code: 'not_found' } } };
    if(res === 'network-error') throw new Error('ECONNRESET');
    return {
      ok: res.status >= 200 && res.status < 300,
      status: res.status,
      headers: { get: () => '' },
      text: async () => res.body === undefined ? '' : (typeof res.body === 'string' ? res.body : JSON.stringify(res.body))
    };
  };

  let clipboardText = '';
  const sandbox = {
    console, URL, Event, CustomEvent, EventTarget, TextEncoder, TextDecoder, Blob, crypto,
    setTimeout, clearTimeout,
    localStorage: ls,
    sessionStorage: ss,
    document: doc,
    navigator: opts.clipboardFail
      ? { clipboard: { writeText: async () => { throw new Error('denied'); } } }
      : { clipboard: { writeText: async t => { clipboardText = t; } } },
    FalsifyExternalExchange: ExternalExchange,
    FalsifyExternalProposals: ExternalProposals,
    FalsifyBlueDefectSensor: DefectSensor,
    FalsifyImport: opts.importModule || { extract: async () => ({ text: SEGMENTS_V1.map(s => s.text).join('\n\n'), format: 'PDF', segments: SEGMENTS_V1 }) },
    FalsifyW8PaperLinks: opts.paperLinks,
    FalsifyW8Archive: opts.archive
  };
  sandbox.globalThis = sandbox;
  sandbox.window = sandbox;
  vm.runInNewContext(promptInstSource, sandbox, { filename: 'prompt-instructions.js' });
  vm.runInNewContext(w8BlueSource, sandbox, { filename: 'w8-blue.js' });

  const api = sandbox.FalsifyW8Blue;
  const config = opts.config !== undefined ? opts.config : {
    apiBase: 'https://api.falsify.test',
    hostedAi: { enabled: true, apiBase: 'https://api.falsify.test' },
    openAccess: { enabled: opts.openAccess !== false }
  };
  const sessionProvider = opts.openAccess === false ? null : {
    token: async () => GUEST_TOKEN,
    invalidate: () => {}
  };

  let currentArtifact = opts.artifact !== undefined
    ? opts.artifact
    : { file: makePdfFile(PDF_V1_BYTES, 'synthetic-v1.pdf'), sha256: PDF_V1_SHA, revision: 'rev-1' };

  const handle = api.mount(host, {
    document: doc,
    localStorage: ls,
    sessionStorage: ss,
    fetch: fetchImpl,
    config: () => config,
    sessionProvider: () => sessionProvider,
    artifact: async () => currentArtifact,
    team: opts.team,
    paperSync: opts.paperSync,
    onLocate: opts.onLocate,
    setTimeout: opts.setTimeout || ((fn, ms) => setTimeout(fn, Math.min(ms, 20))),
    clearTimeout
  });
  liveHandles.push(handle);

  return {
    api, handle, host, doc, ls, ss, calls, events, sandbox,
    getClipboard: () => clipboardText,
    setArtifact: next => { currentArtifact = next; }
  };
}

test('static hygiene: no innerHTML, no modal confirm/alert, no inline style tags, no private team prompt', () => {
  assert.doesNotMatch(w8BlueSource, /\b(?:innerHTML|outerHTML|insertAdjacentHTML)\b/);
  assert.doesNotMatch(w8BlueSource, /\b(?:confirm|alert)\s*\(/);
  assert.doesNotMatch(w8BlueSource, /createElement\s*\(\s*['"]style['"]/i);
});

test('projectRun and projectRuns produce exact standard CSV projection and keep unknown blank', () => {
  const projected = W8Blue.projectRuns([
    {
      id: 'run-b',
      fileHash: PDF_V1_SHA,
      detector: '내 AI',
      model: 'manual-model-unverified',
      condition: '',
      createdAt: '2026-11-23T02:00:00.000Z',
      findings: []
    },
    {
      id: 'run-a',
      fileHash: PDF_V1_SHA,
      detector: '내장 BLUE',
      model: 'claude-opus-5-5',
      condition: 'P0',
      createdAt: '2026-11-23T01:00:00.000Z',
      findings: [
        {
          id: 'F-1',
          pageIndex: 0,
          locationLabel: 'Table 1',
          findingType: 'D1',
          verdictLabel: '아님',
          severity: '불일치',
          quote: '10/40 (35.0%)',
          rationale: 'Percentage mismatch.',
          evidence: [{ quote: '10/40', relation: '25% not 35%' }, 'Extra text evidence'],
          confidence: '높음',
          uncertainty: ''
        },
        {
          id: 'F-2',
          pageIndex: null,
          quote: 'Unlocated phrase',
          rationale: 'Location unknown'
        }
      ]
    },
    {
      id: 'run-other-pdf',
      fileHash: PDF_V2_SHA,
      detector: '내 AI',
      model: 'gpt-5',
      condition: 'W8-v6',
      createdAt: '2026-11-23T00:30:00.000Z',
      findings: []
    }
  ], PDF_V1_SHA);

  assert.equal(projected.length, 2);
  assert.deepEqual(Object.keys(projected[0]).sort(), ['condition', 'detector', 'fileHash', 'findings', 'id', 'model', 'runNumber']);
  assert.equal(projected[0].id, 'run-a');
  assert.equal(projected[0].runNumber, 1);
  assert.equal(projected[0].model, 'claude-opus-5-5');
  assert.equal(projected[0].findings.length, 2);
  assert.deepEqual(Object.keys(projected[0].findings[0]).sort(), [
    'confidence', 'evidence', 'findingType', 'id', 'locationLabel', 'pageIndex', 'quote', 'rationale', 'severity', 'uncertainty', 'verdictLabel'
  ]);
  assert.deepEqual(projected[0].findings[0].evidence, [
    { quote: '10/40', relation: '25% not 35%' },
    { quote: 'Extra text evidence', relation: '' }
  ]);
  // Unknown fields stay blank / null
  assert.equal(projected[0].findings[1].pageIndex, null);
  assert.equal(projected[0].findings[1].locationLabel, '');
  assert.equal(projected[0].findings[1].findingType, '');
  assert.equal(projected[0].findings[1].verdictLabel, '');
  assert.equal(projected[0].findings[1].severity, '');
  assert.equal(projected[0].findings[1].confidence, '');
  assert.equal(projected[0].findings[1].uncertainty, '');
  assert.deepEqual(projected[0].findings[1].evidence, []);
  // Second run: 0 findings & unknown model stays blank
  assert.equal(projected[1].id, 'run-b');
  assert.equal(projected[1].runNumber, 2);
  assert.equal(projected[1].model, '');
  assert.equal(projected[1].condition, '');
  assert.deepEqual(projected[1].findings, []);
});

test('strict RED/BLUE separation: artifact RED metadata never enters hosted request or external prompt', async () => {
  let postedBody = null;
  const h = createHarness({
    artifact: {
      file: makePdfFile(PDF_V1_BYTES, 'clean.pdf'),
      sha256: PDF_V1_SHA,
      revision: 'rev-1',
      edits: [{ before: 'SECRET_BEFORE', after: 'SECRET_AFTER' }],
      gold: [{ id: 'GOLD_SECRET' }],
      plan: { secret: 'PLAN_SECRET' },
      sourceRunId: 'red-run-secret-123'
    },
    routes: rec => {
      if(rec.path === '/v1/ai/capabilities') return { status: 200, body: CAPS };
      if(rec.path === '/v1/ai/uploads') return { status: 200, body: { upload: { id: UPLOAD_UUID, sha256: PDF_V1_SHA, bytes: PDF_V1_BYTES.length, name: 'clean.pdf' } } };
      if(rec.path === '/v1/ai/jobs' && rec.method === 'POST'){
        postedBody = JSON.parse(rec.body);
        return {
          status: 200,
          body: { job: { id: 'job-clean', role: 'blue', state: 'completed', model: 'claude-opus-5-5', effort: 'high', result: { status: 'ok', findings: [] } } }
        };
      }
      return { status: 404, body: {} };
    }
  });
  await h.handle.ready;

  // Verify one-line send notice is next to built-in review button
  assert.match(h.host.querySelector('#w8-blue-hosted-send-note').textContent, /전송/);

  // Run hosted BLUE
  h.host.querySelector('#w8-blue-hosted-run').click();
  await new Promise(r => setTimeout(r, 40));

  assert.ok(postedBody);
  assert.equal(postedBody.role, 'blue');
  const serialized = JSON.stringify(postedBody);
  assert.doesNotMatch(serialized, /SECRET_BEFORE|SECRET_AFTER|GOLD_SECRET|PLAN_SECRET|red-run-secret-123/);
  for(const forbidden of ['edits', 'gold', 'plan', 'sourceRunId', 'before', 'after']){
    assert.equal(Object.hasOwn(postedBody, forbidden), false);
  }

  // Copy external instructions and verify zero RED leakage
  h.host.querySelector('#w8-blue-tab-external').click();
  h.host.querySelector('#w8-blue-copy-prompt').click();
  await new Promise(r => setTimeout(r, 20));
  const copied = h.getClipboard();
  assert.match(copied, /clean\.pdf/);
  assert.doesNotMatch(copied, /SECRET_BEFORE|SECRET_AFTER|GOLD_SECRET|PLAN_SECRET|red-run-secret-123/);
});

const waitFor = async (condition, label) => {
  for(let i = 0; i < 100 && !condition(); i++) await tick(5);
  assert.ok(condition(), label);
};

test('hosted BLUE login, upload, poll, auto-record (5+ findings & 0 findings), separate runs, and pending resume across reload', async () => {
  const ls = makeStorage();
  const ss = makeStorage();
  let pollCount = 0;
  let postJobs = 0;
  let uploadCount = 0;
  const submittedBodies = [];

  const routes = rec => {
    if(rec.path === '/v1/ai/capabilities') return { status: 200, body: CAPS };
    if(rec.path === '/v1/auth/login'){
      const body = JSON.parse(rec.body);
      assert.equal(body.username, 'tester');
      assert.equal(body.password, 'correct-horse-battery');
      return { status: 200, body: { token: TOKEN, author: { id: 'u1', username: 'tester', displayName: '테스터' } } };
    }
    if(rec.path === '/v1/ai/uploads'){
      uploadCount++;
      return { status: 200, body: { upload: { id: UPLOAD_UUID, sha256: PDF_V1_SHA, bytes: PDF_V1_BYTES.length, name: 'synthetic-v1.pdf' } } };
    }
    if(rec.path === '/v1/ai/jobs' && rec.method === 'POST'){
      postJobs++;
      const body = JSON.parse(rec.body);
      submittedBodies.push(body);
      if(postJobs === 1){
        return { status: 200, body: { job: { id: 'job-run-1', role: 'blue', state: 'queued', model: body.model || 'claude-opus-5-5', effort: body.effort || 'high', progress: { completedCalls: 0, requiredCalls: 2, phase: 'reviewing' } } } };
      }
      if(postJobs === 2){
        return { status: 200, body: { job: { id: 'job-run-2', role: 'blue', state: 'completed', model: 'gpt-5', effort: 'medium', result: { status: 'ok', findings: [] } } } };
      }
      // Run 3 stays running so we can test tab-close reload resume!
      return { status: 200, body: { job: { id: 'job-pending-3', role: 'blue', state: 'running', model: 'claude-opus-5-5', effort: 'high', progress: { completedCalls: 1, requiredCalls: 3, phase: 'reread' } } } };
    }
    if(rec.path === '/v1/ai/jobs/job-run-1' && rec.method === 'GET'){
      pollCount++;
      if(pollCount === 1){
        return { status: 200, body: { job: { id: 'job-run-1', role: 'blue', state: 'running', model: 'claude-opus-5-5', effort: 'high', progress: { completedCalls: 1, requiredCalls: 2, phase: 'reread' } } } };
      }
      return { status: 200, body: { job: { id: 'job-run-1', role: 'blue', state: 'completed', model: 'claude-opus-5-5', effort: 'high', result: { status: 'ok', findings: FIVE_FINDINGS } } } };
    }
    if(rec.path === '/v1/ai/jobs/job-pending-3' && rec.method === 'GET'){
      return {
        status: 200,
        body: {
          job: {
            id: 'job-pending-3',
            role: 'blue',
            state: 'completed',
            model: 'claude-opus-5-5',
            effort: 'high',
            result: {
              status: 'ok',
              findings: Array.from({ length: 14 }, (_, i) => ({
                id: 'BIG-' + (i + 1),
                segmentId: 'p1-b' + (i + 1),
                locationLabel: 'Section ' + (i + 1),
                quote: 'Quote ' + (i + 1),
                rationale: 'Rationale ' + (i + 1)
              }))
            }
          }
        }
      };
    }
    return { status: 404, body: {} };
  };

  // 1. Login required (openAccess: false)
  const h1 = createHarness({ ls, ss, openAccess: false, routes });
  await h1.handle.ready;
  assert.equal(h1.host.querySelector('#w8-blue-login-form').hidden, false);
  assert.equal(h1.host.querySelector('#w8-blue-hosted-run').disabled, true);

  h1.host.querySelector('#w8-blue-login-user').value = 'tester';
  h1.host.querySelector('#w8-blue-login-pass').value = 'correct-horse-battery';
  h1.host.querySelector('#w8-blue-login-btn').click();
  await new Promise(r => setTimeout(r, 40));

  assert.equal(h1.host.querySelector('#w8-blue-login-pass').value, '');
  assert.equal(h1.host.querySelector('#w8-blue-login-form').hidden, true);
  assert.equal(h1.host.querySelector('#w8-blue-hosted-run').disabled, false);
  // Password never enters storage
  assert.equal(JSON.stringify([...ls.map.entries(), ...ss.map.entries()]).includes('correct-horse-battery'), false);

  // 2. Run 1: queued -> running -> completed (5 findings)
  h1.host.querySelector('#w8-blue-hosted-run').click();
  await waitFor(() => h1.handle.runs().length === 1, 'first hosted run saved');

  let runs = h1.handle.runs();
  assert.equal(runs.length, 1);
  assert.equal(runs[0].detector, '내장 BLUE');
  assert.equal(runs[0].model, 'claude-opus-5-5');
  assert.equal(runs[0].condition, 'P0');
  assert.equal(runs[0].runNumber, 1);
  assert.equal(runs[0].findings.length, 5);
  assert.equal(runs[0].findings[4].pageIndex, null); // unmatched preserved!
  assert.equal(h1.events.at(-1).runs.length, 1);

  // 3. Run 2 on same PDF with custom budget: creates SEPARATE run with 0 findings & reuses upload!
  const budgetInput = h1.host.querySelector('#w8-blue-hosted-budget');
  budgetInput.value = '4';
  budgetInput.dispatchEvent(new Event('input'));
  h1.host.querySelector('#w8-blue-hosted-run').click();
  await waitFor(() => h1.handle.runs().length === 2, 'second hosted run saved');

  assert.equal(uploadCount, 1); // upload reused!
  assert.equal(submittedBodies[1].budget.maxCalls, 4);
  assert.notEqual(submittedBodies[0].idempotencyKey, submittedBodies[1].idempotencyKey);
  runs = h1.handle.runs();
  assert.equal(runs.length, 2);
  assert.equal(runs[1].runNumber, 2);
  assert.equal(runs[1].model, 'gpt-5');
  assert.equal(runs[1].findings.length, 0);

  // 4. Start Run 3 which stays 'running', then simulate tab close + reopen (remount)!
  const h1NoPoll = createHarness({
    ls, ss, openAccess: false,
    setTimeout: (fn) => setTimeout(fn, 60000), // freeze poll before tab closes
    routes
  });
  await h1NoPoll.handle.ready;
  h1NoPoll.host.querySelector('#w8-blue-hosted-run').click();
  await waitFor(() => postJobs === 3 && !h1NoPoll.handle.state().busy, 'third run pending');
  assert.equal(postJobs, 3);
  assert.equal(JSON.parse(ls.getItem(W8Blue.PENDING_STORE_KEY)).jobs[0].authSource, 'password');
  h1NoPoll.handle.destroy(); // tab closed!

  // Reopen in fresh instance: must GET job-pending-3 WITHOUT posting a 4th job, and persist all 14 findings!
  const postJobsBeforeReload = postJobs;
  const h2 = createHarness({ ls, ss, openAccess: false, routes });
  await h2.handle.ready;
  await waitFor(() => h2.handle.runs().length === 3, 'pending run restored');

  assert.equal(postJobs, postJobsBeforeReload); // ZERO duplicate POST!
  const restored = h2.handle.runs();
  assert.equal(restored.length, 3);
  assert.equal(JSON.parse(ls.getItem(W8Blue.RUNS_STORE_KEY)).runs[2].authSource, 'password');
  assert.equal(restored[2].id, 'hosted-job-pending-3');
  assert.equal(restored[2].runNumber, 3);
  assert.equal(restored[2].findings.length, 14); // >12 findings preserved losslessly!
  assert.equal(restored[2].findings[0].pageIndex, 0);
  // Pending list cleared after terminal completion
  const pendingStore = JSON.parse(ls.getItem(W8Blue.PENDING_STORE_KEY) || '{"jobs":[]}');
  assert.equal(pendingStore.jobs.length, 0);
});

test('external 내 AI works offline: copy, paste JSON (5 findings & 0 findings), file import Markdown & Zero-Drop, post-record edits, private W8 team prompt', async () => {
  const ls = makeStorage();
  const ss = makeStorage();
  const located = [];
  const h = createHarness({
    ls, ss,
    config: { hostedAi: { enabled: false } }, // completely offline / hosted disabled!
    onLocate: d => located.push(d)
  });
  await h.handle.ready;

  // Switch to 내 AI
  h.host.querySelector('#w8-blue-tab-external').click();

  // Load private W8 team prompt file (must never be written to localStorage)
  const SECRET_TEAM_TEXT = 'PRIVATE_W8_TEAM_PROMPT_V6_DO_NOT_PUBLISH: inspect numerical consistency.';
  const teamInput = h.host.querySelector('#w8-blue-team-prompt-file');
  teamInput.files = [makeTextFile(SECRET_TEAM_TEXT, 'W8_common_v6.md')];
  teamInput.dispatchEvent(new Event('change'));
  await new Promise(r => setTimeout(r, 30));

  assert.equal(h.host.querySelector('#w8-blue-condition').value, 'W8_common_v6');

  // Copy instructions -> includes private team prompt & PDF filename
  h.host.querySelector('#w8-blue-copy-prompt').click();
  await new Promise(r => setTimeout(r, 20));
  assert.match(h.getClipboard(), /PRIVATE_W8_TEAM_PROMPT_V6_DO_NOT_PUBLISH/);
  assert.match(h.getClipboard(), /synthetic-v1\.pdf/);

  // Paste 5-finding JSON with an unmatched finding
  h.host.querySelector('#w8-blue-external-model').value = 'ChatGPT-5';
  h.host.querySelector('#w8-blue-external-model').dispatchEvent(new Event('input'));
  h.host.querySelector('#w8-blue-external-answer').value = JSON.stringify({ findings: FIVE_FINDINGS });
  h.host.querySelector('#w8-blue-external-import').click();
  await new Promise(r => setTimeout(r, 30));

  // Verify private prompt text is NOT persisted in localStorage!
  assert.equal(JSON.stringify([...ls.map.entries()]).includes('PRIVATE_W8_TEAM_PROMPT_V6_DO_NOT_PUBLISH'), false);

  let runs = h.handle.runs();
  assert.equal(runs.length, 1);
  assert.equal(runs[0].detector, '내 AI');
  assert.equal(runs[0].model, 'ChatGPT-5');
  assert.equal(runs[0].condition, 'W8_common_v6');
  assert.equal(runs[0].findings.length, 5);
  assert.equal(runs[0].findings[4].pageIndex, null); // F-5 unmatched

  // Import file: Korean Markdown table with Zero-Drop 2-stage ledger
  const mdResponse = [
    '| 후보ID | 쪽 | 위치 | 유형 | 인용한 원문 | 의심 내용 |',
    '|---|---|---|---|---|---|',
    '| C-1 | 1 | Results | D1 | 10/40 (35.0%) | pct error |',
    '| C-2 | 2 | Table 1 | D1 | across 38 subjects. | dropped in stage 2 |',
    '',
    '| 번호 | 쪽 | 위치(절, 그림, 표) | 유형 | 판정 | 심각도 | 인용한 원문 | 왜 결함인가 | 확신 |',
    '|---|---|---|---|---|---|---|---|---|',
    '| M-1 | 1 | Results | D1 | 아님 | 불일치 | 10/40 (35.0%) | 25%가 맞음 | 높음 |'
  ].join('\n');
  const extFileInput = h.host.querySelector('#w8-blue-external-file');
  h.host.querySelector('#w8-blue-external-model').value = '';
  h.host.querySelector('#w8-blue-external-model').dispatchEvent(new Event('input'));
  extFileInput.files = [makeTextFile(mdResponse, 'claude-review.md')];
  extFileInput.dispatchEvent(new Event('change'));
  await new Promise(r => setTimeout(r, 30));

  runs = h.handle.runs();
  assert.equal(runs.length, 2);
  assert.equal(runs[1].model, ''); // unknown stays blank
  assert.equal(runs[1].findings.length, 2); // M-1 + Zero-Drop recovered C-2!
  assert.equal(runs[1].findings[1].verdictLabel, '확인필요');

  // Import 0-finding JSON
  h.host.querySelector('#w8-blue-external-answer').value = JSON.stringify({ findings: [] });
  h.host.querySelector('#w8-blue-external-import').click();
  await new Promise(r => setTimeout(r, 30));

  runs = h.handle.runs();
  assert.equal(runs.length, 3);
  assert.equal(runs[2].findings.length, 0);

  // Reject role-mismatch RED response without adding a run
  h.host.querySelector('#w8-blue-external-answer').value = JSON.stringify({ role: 'red', changes: [{ before: 'a', after: 'b' }] });
  h.host.querySelector('#w8-blue-external-import').click();
  await new Promise(r => setTimeout(r, 20));
  assert.equal(h.handle.runs().length, 3);
  assert.equal(h.host.querySelector('#w8-blue-external-error').hidden, false);

  // Post-record model supplementation on Run #2 (which had blank model)
  const runCards = h.host.querySelector('#w8-blue-runs-list').findAll(n => n.tagName === 'ARTICLE');
  const run2ModelInput = runCards[1].find(n => n.tagName === 'INPUT' && n.placeholder === '모델명');
  const run2SaveBtn = runCards[1].find(n => n.tagName === 'BUTTON' && n.textContent === '메타 저장');
  run2ModelInput.value = 'Claude Opus';
  run2SaveBtn.click();

  assert.equal(h.handle.runs()[1].model, 'Claude Opus');

  // File-hash mismatch imports cleanly inline without any confirm() modal
  h.host.querySelector('#w8-blue-external-answer').value = JSON.stringify({
    fileHash: PDF_V2_SHA,
    findings: [{ id: 'MM-1', quote: '10/40 (35.0%)', rationale: 'Imported despite hash mismatch note' }]
  });
  h.host.querySelector('#w8-blue-external-import').click();
  await new Promise(r => setTimeout(r, 30));
  assert.equal(h.handle.runs().length, 4);
  assert.match(h.host.querySelector('#w8-blue-external-status').textContent, /다릅니다/);

  // Post-record location binding on unmatched F-5 in Run #1
  const findingCards = h.host.querySelector('#w8-blue-findings-list').findAll(n => n.tagName === 'ARTICLE');
  const f5Card = findingCards.find(c => c.getAttribute('data-finding-id') === 'F-5');
  assert.ok(f5Card);
  const pageInput = f5Card.find(n => n.tagName === 'INPUT' && n.type === 'number');
  const locInput = f5Card.find(n => n.tagName === 'INPUT' && n.type === 'text');
  const saveLocBtn = f5Card.find(n => n.tagName === 'BUTTON' && n.textContent === '위치 저장');
  pageInput.value = '3';
  locInput.value = 'Appendix Table A1';
  saveLocBtn.click();

  assert.equal(h.handle.runs()[0].findings[4].pageIndex, 2); // 0-based!
  assert.equal(h.handle.runs()[0].findings[4].locationLabel, 'Appendix Table A1');

  // Click '원문에서 보기' dispatches locate callback
  const updatedF5 = h.host.querySelector('#w8-blue-findings-list').findAll(n => n.tagName === 'ARTICLE').find(c => c.getAttribute('data-finding-id') === 'F-5');
  updatedF5.find(n => n.tagName === 'BUTTON' && n.textContent === '원문에서 보기').click();
  assert.equal(located.length, 1);
  assert.equal(located[0].pageIndex, 2);

  // Comparison table is visible (>= 2 runs)
  assert.equal(h.host.querySelector('#w8-blue-compare-wrap').hidden, false);

  // Switch artifact to v2 (different sha256) -> v1 runs isolated, v2 starts empty
  h.setArtifact({ file: makePdfFile(PDF_V2_BYTES, 'synthetic-v2.pdf'), sha256: PDF_V2_SHA, revision: 'rev-2' });
  await h.handle.refresh();
  assert.equal(h.handle.runs().length, 0);
  assert.equal(h.events.at(-1).fileHash, PDF_V2_SHA);
  assert.equal(h.events.at(-1).runs.length, 0);

  // Remount back on v1 -> all 4 runs + post-record edits durably restored!
  h.handle.destroy();
  const hReloaded = createHarness({
    ls, ss,
    config: { hostedAi: { enabled: false } },
    artifact: { file: makePdfFile(PDF_V1_BYTES, 'synthetic-v1.pdf'), sha256: PDF_V1_SHA, revision: 'rev-1' }
  });
  await hReloaded.handle.ready;
  const restored = hReloaded.handle.runs();
  assert.equal(restored.length, 4);
  assert.equal(restored[1].model, 'Claude Opus');
  assert.equal(restored[0].findings[4].pageIndex, 2);
  assert.equal(restored[0].findings[4].locationLabel, 'Appendix Table A1');
});

test('W8 private team prompt JSON works with native 내장 BLUE without persisting prompt body', async () => {
  const ls = makeStorage();
  let sentPrompt = '';
  const h = createHarness({
    ls,
    routes: rec => {
      if(rec.path === '/v1/ai/capabilities') return { status: 200, body: CAPS };
      if(rec.path === '/v1/ai/uploads') return { status: 200, body: { upload: { id: UPLOAD_UUID, sha256: PDF_V1_SHA, bytes: PDF_V1_BYTES.length, name: 'synthetic-v1.pdf' } } };
      if(rec.path === '/v1/ai/jobs' && rec.method === 'POST'){
        const body = JSON.parse(rec.body);
        sentPrompt = body.prompt;
        return { status: 200, body: { job: { id: 'job-w8-team', role: 'blue', state: 'completed', model: 'claude-opus-5-5', result: { status: 'ok', findings: [FIVE_FINDINGS[0]] } } } };
      }
      return { status: 404, body: {} };
    }
  });
  await h.handle.ready;

  const teamInput = h.host.querySelector('#w8-blue-team-prompt-file');
  teamInput.files = [makeTextFile(JSON.stringify({ condition: 'W8-v6', prompt: 'SECRET_NATIVE_W8_V6_PROMPT' }), 'team-v6.json')];
  teamInput.dispatchEvent(new Event('change'));
  await new Promise(r => setTimeout(r, 30));

  h.host.querySelector('#w8-blue-hosted-run').click();
  await new Promise(r => setTimeout(r, 40));

  assert.equal(sentPrompt, 'SECRET_NATIVE_W8_V6_PROMPT');
  const runs = h.handle.runs();
  assert.equal(runs.length, 1);
  assert.equal(runs[0].condition, 'W8-v6');
  assert.equal(JSON.stringify([...ls.map.entries()]).includes('SECRET_NATIVE_W8_V6_PROMPT'), false);
});

test('ignores legacy experiment-ledger BLUE runs and deduplicates falsify:hosted-blue-result', async () => {
  const legacyLedger = {
    schema: 'falsify.experiment-ledger.v1',
    harnesses: [],
    reviews: [],
    runs: [
      {
        id: 'legacy-local-1',
        createdAt: '2026-11-23T00:10:00.000Z',
        role: 'blue',
        revision: 'r-old',
        fileHash: PDF_V1_SHA,
        sourceHash: 'a'.repeat(64),
        segments: SEGMENTS_V1,
        harness: { id: 'builtin-blue', name: '기본 BLUE', version: '1', role: 'blue' },
        model: 'gpt-6.1-sol',
        provenance: 'local-codex',
        response: {
          status: 'ok',
          findings: [{
            id: 'L-1',
            segmentId: 's1',
            quote: 'across 38 subjects.',
            rationale: 'Local broker finding',
            evidence: [{ segmentId: 's0', quote: '10/40 (35.0%)', relation: 'differs' }],
            uncertainty: 'Verify N'
          }]
        }
      }
    ],
    externalResponses: []
  };
  const ls = makeStorage({ 'falsify.experiment-ledger.v1': JSON.stringify(legacyLedger) });
  const h = createHarness({ ls, config: { hostedAi: { enabled: false } } });
  await h.handle.ready;

  // Legacy experiment-ledger runs are no longer bridged into W8 BLUE
  let runs = h.handle.runs();
  assert.equal(runs.length, 0);

  // Dispatch falsify:hosted-blue-result twice for same job -> records ONCE (deduped!)
  const jobEvent = new CustomEvent('falsify:hosted-blue-result', {
    detail: {
      fileHash: PDF_V1_SHA,
      fileName: 'synthetic-v1.pdf',
      job: {
        id: 'job-bridge-99',
        role: 'blue',
        state: 'completed',
        model: 'claude-opus-5-5',
        createdAt: '2026-11-23T01:00:00.000Z',
        result: { status: 'ok', findings: [FIVE_FINDINGS[0]] }
      }
    }
  });
  h.doc.dispatchEvent(jobEvent);
  h.doc.dispatchEvent(jobEvent);
  await new Promise(r => setTimeout(r, 30));

  runs = h.handle.runs();
  assert.equal(runs.length, 1);
  assert.equal(runs[0].detector, '내장 BLUE');
  assert.equal(runs[0].findings.length, 1);
  assert.equal(h.api.runs().length, 1); // window.FalsifyW8Blue.runs() matches!
});

test('network failure on hosted submit keeps the idempotencyKey for the next run click, with no guest token', async () => {
  const ls = makeStorage();
  const ss = makeStorage();
  let attempt = 0;
  const keys = [];
  const h = createHarness({
    ls, ss,
    routes: rec => {
      if(rec.path === '/v1/ai/capabilities') return { status: 200, body: CAPS };
      if(rec.path === '/v1/ai/uploads') return { status: 200, body: { upload: { id: UPLOAD_UUID, sha256: PDF_V1_SHA, bytes: PDF_V1_BYTES.length, name: 'synthetic-v1.pdf' } } };
      if(rec.path === '/v1/ai/jobs' && rec.method === 'POST'){
        attempt++;
        const body = JSON.parse(rec.body);
        keys.push(body.idempotencyKey);
        if(attempt === 1) return 'network-error';
        return {
          status: 200,
          body: { replayed: true, job: { id: 'job-recovered', role: 'blue', state: 'completed', model: 'claude-opus-5-5', result: { status: 'ok', findings: [FIVE_FINDINGS[0]] } } }
        };
      }
      return { status: 404, body: {} };
    }
  });
  await h.handle.ready;

  h.host.querySelector('#w8-blue-hosted-run').click();
  await waitFor(() => !h.host.querySelector('#w8-blue-hosted-error').hidden, 'submit error shown');

  assert.equal(h.host.querySelector('#w8-blue-hosted-resume'), null);
  assert.equal(h.host.querySelector('#w8-blue-hosted-discard-pending'), null);
  assert.match(h.host.querySelector('#w8-blue-hosted-error').textContent, /다시 누르면 같은 요청으로 이어집니다/);
  assert.equal(h.handle.runs().length, 0);

  // The ordinary run button reuses the EXACT same idempotencyKey: no separate manual button.
  assert.equal(h.host.querySelector('#w8-blue-hosted-run').disabled, false);
  h.host.querySelector('#w8-blue-hosted-run').click();
  await waitFor(() => h.handle.runs().length === 1, 'retry saved');

  assert.equal(keys.length, 2);
  assert.equal(keys[0], keys[1]);
  assert.equal(h.handle.runs().length, 1);

  // A finished run releases the key: the next click is a new request.
  h.host.querySelector('#w8-blue-hosted-run').click();
  await waitFor(() => keys.length === 3 && !h.handle.state().busy, 'new request completed');
  assert.equal(keys.length, 3);
  assert.notEqual(keys[2], keys[0]);

  // Open mode goes straight to the API: no guest token is issued and no Authorization header is sent.
  assert.equal(h.calls.some(c => c.path === '/v1/ai/guest'), false);
  assert.equal(h.calls.every(c => !(c.headers && c.headers.Authorization)), true);
});

const expiredUpload = { status: 404, body: { error: { code: 'upload_expired', retryable: false } } };
async function hostedAttempts(responses, recoveryUpload, opts = {}){
  const uploads = [], posts = [];
  const h = createHarness({ ...opts, routes: rec => {
    if(rec.path === '/v1/ai/capabilities') return { status: 200, body: CAPS };
    if(rec.path === '/v1/ai/uploads'){
      uploads.push(Buffer.from(rec.body));
      if(uploads.length === 2 && recoveryUpload) return recoveryUpload;
      return { status: 200, body: { upload: { id: UPLOAD_UUID, sha256: PDF_V1_SHA, deduplicated: true } } };
    }
    if(rec.path === '/v1/ai/jobs'){
      posts.push(rec.body);
      return responses.shift() || { status: 202, body: { job: {
        id: 'blue-recovered', role: 'blue', state: 'completed', result: { status: 'ok', findings: [] }
      } } };
    }
    return { status: 404 };
  } });
  await h.handle.ready;
  async function click(){
    const before = h.calls.length;
    h.host.querySelector('#w8-blue-hosted-run').click();
    for(let i = 0; i < 100 && (h.calls.length === before || h.handle.state().busy); i++) await tick(5);
    assert.ok(h.calls.length > before && !h.handle.state().busy);
    return h.host.querySelector('#w8-blue-hosted-error').textContent;
  }
  const pending = () => JSON.parse(h.ls.getItem('falsify.w8-blue.pending.v1')).jobs[0];
  return { h, click, pending, uploads, posts };
}
for(const [label, reply] of [['503', { status: 503 }], ['missing job id', { status: 202, body: { job: {} } }],
  ['truncated 202', { status: 202, body: '{"job":' }]]){
  test(`BLUE keeps one key through ${label}, 429 and expiry`, async () => {
    const { h, click, pending, posts, uploads } = await hostedAttempts([reply, { status: 429 }, expiredUpload]);
    assert.match(await click(), /같은 요청/);
    const first = pending();
    assert.ok(first.requestHash && first.idempotencyKey && !first.jobId);
    assert.match(await click(), /너무 많/);
    assert.equal(pending().requestHash, first.requestHash);
    assert.match(await click(), /확인.*만료.*새/);
    assert.deepEqual(posts, [posts[0], posts[0], posts[0]]);
    assert.equal(uploads.length, 1);
    assert.equal(pending().uploadId, '');
    assert.equal(pending().idempotencyKey, first.idempotencyKey);
    assert.equal(h.ss.getItem('falsify.hosted-ai.upload.v1'), null);
  });
}
test('BLUE drops a fresh 429 and recovers one fresh expiry with identical bytes and body', async () => {
  const { h, click, pending, posts, uploads } = await hostedAttempts([{ status: 429 }, expiredUpload]);
  await click();
  assert.equal(pending(), undefined);
  await click();
  assert.deepEqual(uploads, [PDF_V1_BYTES, PDF_V1_BYTES]);
  assert.equal(posts.length, 3);
  assert.notEqual(JSON.parse(posts[0]).idempotencyKey, JSON.parse(posts[1]).idempotencyKey);
  assert.equal(posts[1], posts[2]);
  assert.equal(h.handle.runs().length, 1);
});
for(const [reason, failure] of [['second expiry', null], ['upload failure', { status: 503 }],
  ['changed id', { status: 200, body: { upload: { id: 'other', sha256: PDF_V1_SHA } } }]]){
  test(`BLUE clears the upload shortcut after ${reason} and retries only on click`, async () => {
    const { h, click, pending, posts, uploads } = await hostedAttempts(failure ? [expiredUpload] : [expiredUpload, expiredUpload], failure);
    assert.ok(await click());
    assert.equal(uploads.length, 2);
    assert.equal(posts.length, failure ? 1 : 2);
    assert.equal(h.ss.getItem('falsify.hosted-ai.upload.v1'), null);
    assert.equal(pending().uploadId, '');
    assert.ok(pending().requestHash);
    assert.equal(pending().idempotencyKey, JSON.parse(posts[0]).idempotencyKey);
    await click();
    assert.equal(uploads.length, 3);
    assert.equal(new Set(posts).size, 1);
    assert.equal(h.handle.runs().length, 1);
  });
}

test('empty doc bootstrap catches thrown artifact error cleanly and recovers on refresh', async () => {
  const ls = makeStorage();
  const h = createHarness({
    ls,
    config: { hostedAi: { enabled: false } },
    artifact: null
  });
  await h.handle.ready;

  // Mount a fresh instance whose artifact() synchronously throws '열린 PDF가 없습니다'
  let openArt = null;
  const doc2 = makeDoc();
  const host2 = new El('div', doc2);
  doc2.body.append(host2);
  const ctl = h.api.mount(host2, {
    document: doc2,
    localStorage: ls,
    sessionStorage: makeStorage(),
    config: () => ({ hostedAi: { enabled: false } }),
    artifact: () => {
      if(!openArt) throw new Error('열린 PDF가 없습니다');
      return Promise.resolve(openArt);
    }
  });
  liveHandles.push(ctl);
  const initialRuns = await ctl.ready;
  assert.equal(initialRuns.length, 0);
  assert.match(host2.querySelector('#w8-blue-doc-meta').textContent, /먼저 열어/);

  // Once a PDF is opened, refresh() picks it up cleanly
  openArt = { file: makePdfFile(PDF_V1_BYTES, 'later.pdf'), sha256: PDF_V1_SHA, revision: 'rev-later' };
  await ctl.refresh();
  assert.match(host2.querySelector('#w8-blue-doc-meta').textContent, /later\.pdf/);
});

test('preserves every returned finding including rejected/unresolved/partial without inventing ledger mirror or 0 findings on malformed/failed', async () => {
  const ls = makeStorage();
  let labRecordCalls = 0;
  let jobSeq = 0;
  const h = createHarness({
    ls,
    routes: rec => {
      if(rec.path === '/v1/ai/capabilities') return { status: 200, body: CAPS };
      if(rec.path === '/v1/ai/uploads') return { status: 200, body: { upload: { id: UPLOAD_UUID, sha256: PDF_V1_SHA, bytes: PDF_V1_BYTES.length, name: 'synthetic-v1.pdf' } } };
      if(rec.path === '/v1/ai/jobs' && rec.method === 'POST'){
        jobSeq++;
        if(jobSeq === 1){
          // Completed with mixed statuses: accepted, rejected, unresolved, unlocated
          return {
            status: 200,
            body: {
              job: {
                id: 'job-statuses',
                role: 'blue',
                state: 'completed',
                model: 'claude-opus-5-5',
                result: {
                  status: 'ok',
                  findings: [
                    { id: 'A-1', page: 1, status: 'accepted', quote: '10/40 (35.0%)', rationale: 'Accepted finding' },
                    { id: 'R-2', status: 'rejected', quote: 'Rejected candidate quote', rationale: 'Server marked rejected' },
                    { id: 'U-3', status: 'unresolved', rationale: 'Unlocated unresolved finding' }
                  ]
                }
              }
            }
          };
        }
        if(jobSeq === 2){
          // Malformed completed result without findings array -> must NOT fabricate 0 findings!
          return { status: 200, body: { job: { id: 'job-malformed', role: 'blue', state: 'completed', model: 'claude-opus-5-5', result: { status: 'ok' } } } };
        }
        // Failed job -> must NOT fabricate 0 findings!
        return { status: 200, body: { job: { id: 'job-failed', role: 'blue', state: 'failed', failure: { code: 'provider_error' }, result: null } } };
      }
      return { status: 404, body: {} };
    }
  });
  h.sandbox.FalsifyLab = { record: async () => { labRecordCalls++; return 'fake-id'; } };
  await h.handle.ready;

  // Job 1: all 3 findings (including rejected & unresolved) preserved with original status, and ZERO fabricated ledger mirror calls!
  h.host.querySelector('#w8-blue-hosted-run').click();
  await waitFor(() => h.handle.runs().length === 1, 'hosted findings saved');
  assert.equal(labRecordCalls, 0);
  const runs1 = h.handle.runs();
  assert.equal(runs1.length, 1);
  assert.equal(runs1[0].findings.length, 3);
  assert.equal(runs1[0].findings[0].status, 'accepted');
  assert.equal(runs1[0].findings[1].status, 'rejected');
  assert.equal(runs1[0].findings[1].quote, 'Rejected candidate quote');
  assert.equal(runs1[0].findings[2].status, 'unresolved');
  assert.equal(runs1[0].findings[2].pageIndex, null);

  // Job 2: malformed completed result does NOT add a fabricated 0-finding run
  h.host.querySelector('#w8-blue-hosted-run').click();
  await waitFor(() => !h.host.querySelector('#w8-blue-hosted-error').hidden, 'malformed result shown');
  assert.equal(h.handle.runs().length, 1);
  assert.equal(h.host.querySelector('#w8-blue-hosted-error').hidden, false);

  // Job 3: failed job does NOT add a fabricated 0-finding run
  h.host.querySelector('#w8-blue-hosted-run').click();
  await waitFor(() => h.host.querySelector('#w8-blue-hosted-error').textContent.includes('실패'), 'job failure shown');
  assert.equal(h.handle.runs().length, 1);
  assert.match(h.host.querySelector('#w8-blue-hosted-error').textContent, /실패/);

  // Malformed/failed external JSON does NOT fabricate a 0-finding run
  h.host.querySelector('#w8-blue-tab-external').click();
  h.host.querySelector('#w8-blue-external-answer').value = JSON.stringify({ status: 'failed', error: 'timeout' });
  h.host.querySelector('#w8-blue-external-import').click();
  await new Promise(r => setTimeout(r, 30));
  assert.equal(h.handle.runs().length, 1);
  assert.equal(h.host.querySelector('#w8-blue-external-error').hidden, false);
});

test('external BLUE saves individual findings from a clipped JSON response and retains an unreadable draft', async () => {
  const h = createHarness({ config: { hostedAi: { enabled: false } } });
  await h.handle.ready;
  h.host.querySelector('#w8-blue-tab-external').click();
  const input = h.host.querySelector('#w8-blue-external-answer');
  const submit = h.host.querySelector('#w8-blue-external-import');
  const broken = '{"findings":[{"reportNumber":"F-06","rationale":';
  input.value = broken;
  submit.click();
  await new Promise(resolve => setTimeout(resolve, 30));
  assert.equal(input.value, broken);
  assert.equal(h.handle.runs().length, 0);
  assert.match(h.host.querySelector('#w8-blue-external-error').textContent, /JSON에서 지적 항목을 읽지 못했어요/);

  input.value = '{"reportNumber":"F-06","page":1,"rationale":"First"}, {"reportNumber":"F-07","page":3,"rationale":"Second"}]}';
  submit.click();
  await new Promise(resolve => setTimeout(resolve, 30));
  const [run] = h.handle.runs();
  const [stored] = JSON.parse(h.ls.getItem(W8Blue.RUNS_STORE_KEY)).runs;
  assert.equal(stored.partial, true);
  assert.deepEqual(Array.from(run.findings, finding => finding.id), ['F-06', 'F-07']);
  assert.deepEqual(Array.from(run.findings, finding => finding.pageIndex), [0, 2]);
  const cards = h.host.querySelector('#w8-blue-findings-list').children;
  assert.equal(cards.filter(card => card.className.includes('w8-finding-card')).length, 2);
  assert.match(h.host.querySelector('#w8-blue-external-status').textContent, /지적 2건/);
});

test('re-importing the same external response adds a new run at once, and a long history is never truncated', async () => {
  const ls = makeStorage();
  const payload = JSON.stringify({ findings: [{ id: 'D-1', page: 1, quote: '10/40 (35.0%)', rationale: 'Pct error' }] });

  const h1 = createHarness({ ls, config: { hostedAi: { enabled: false } } });
  await h1.handle.ready;
  h1.host.querySelector('#w8-blue-tab-external').click();
  h1.host.querySelector('#w8-blue-external-model').value = 'Gemini-2.5';
  h1.host.querySelector('#w8-blue-external-model').dispatchEvent(new Event('input'));
  h1.host.querySelector('#w8-blue-external-answer').value = payload;
  h1.host.querySelector('#w8-blue-external-import').click();
  await waitFor(() => h1.handle.runs().length === 1, 'first external import saved');
  assert.equal(h1.handle.runs().length, 1);
  h1.handle.destroy();

  // Reload in a brand-new instance and re-import the exact same response -> recorded as Run #2 with one click.
  const h2 = createHarness({ ls, config: { hostedAi: { enabled: false } } });
  await h2.handle.ready;
  h2.host.querySelector('#w8-blue-tab-external').click();
  h2.host.querySelector('#w8-blue-external-model').value = 'Gemini-2.5';
  h2.host.querySelector('#w8-blue-external-model').dispatchEvent(new Event('input'));
  h2.host.querySelector('#w8-blue-external-answer').value = payload;
  h2.host.querySelector('#w8-blue-external-import').click();
  await waitFor(() => h2.handle.runs().length === 2, 'second external import saved');

  assert.equal(h2.host.querySelector('#w8-blue-external-force-new'), null);
  assert.equal(h2.host.querySelector('#w8-blue-external-error').hidden, true);
  const runsAfterForce = h2.handle.runs();
  assert.equal(runsAfterForce.length, 2);
  assert.equal(runsAfterForce[0].runNumber, 1);
  assert.equal(runsAfterForce[1].runNumber, 2);
  assert.notEqual(runsAfterForce[0].id, runsAfterForce[1].id);
  h2.handle.destroy();

  // 200 stored runs are not a limit: run 201 is saved and no old run is dropped
  const seeded = Array.from({ length: 200 }, (_, i) => ({
    id: 'old-run-' + i,
    fileHash: PDF_V1_SHA,
    detector: '내 AI',
    model: 'M',
    condition: 'P0',
    createdAt: new Date(1700000000000 + i * 1000).toISOString(),
    findings: []
  }));
  const fullLs = makeStorage({
    [W8Blue.RUNS_STORE_KEY]: JSON.stringify({ schema: W8Blue.RUNS_STORE_KEY, runs: seeded })
  });
  const h3 = createHarness({ ls: fullLs, config: { hostedAi: { enabled: false } } });
  await h3.handle.ready;
  h3.host.querySelector('#w8-blue-tab-external').click();
  h3.host.querySelector('#w8-blue-external-answer').value = payload;
  h3.host.querySelector('#w8-blue-external-import').click();
  await waitFor(() => JSON.parse(fullLs.getItem(W8Blue.RUNS_STORE_KEY)).runs.length === 201, '201st external import saved');

  const storedAfter = JSON.parse(fullLs.getItem(W8Blue.RUNS_STORE_KEY)).runs;
  assert.equal(storedAfter.length, 201);
  assert.equal(storedAfter[0].id, 'old-run-0'); // oldest run was NOT silently truncated!
  assert.equal(h3.host.querySelector('#w8-blue-external-error').hidden, true);
});

test('FLS-18 local prompt file loader keeps the Blue_공통프롬프트_v6.txt condition label', async () => {
  const ls = makeStorage();
  const h = createHarness({ ls, config: { hostedAi: { enabled: false } } });
  await h.handle.ready;

  // The login-walled v6 attachment link is gone; the local file loader stays.
  assert.equal(h.host.querySelector('#w8-blue-team-prompt-link'), null);
  const teamLabel = h.host.find(n => n.tagName === 'LABEL' && n.getAttribute('for') === 'w8-blue-team-prompt-file');
  assert.match(teamLabel.textContent, /^프롬프트 파일 불러오기 \(\.txt · \.md · \.json, 로컬 전용\)/);

  // Loading Blue_공통프롬프트_v6.txt sets condition label to '공통 프롬프트 v6' (also with duplicate download suffix)
  const teamInput = h.host.querySelector('#w8-blue-team-prompt-file');
  teamInput.files = [makeTextFile('SYNTHETIC_FLS18_V6_PROMPT_BODY', 'Blue_공통프롬프트_v6.txt')];
  teamInput.dispatchEvent(new Event('change'));
  await new Promise(r => setTimeout(r, 30));
  assert.equal(h.host.querySelector('#w8-blue-condition').value, '공통 프롬프트 v6');

  teamInput.files = [makeTextFile('SYNTHETIC_FLS18_V6_PROMPT_BODY', 'Blue_공통프롬프트_v6 (1).txt')];
  teamInput.dispatchEvent(new Event('change'));
  await new Promise(r => setTimeout(r, 30));
  assert.equal(h.host.querySelector('#w8-blue-condition').value, '공통 프롬프트 v6');

  // Importing an external run under this team prompt records '공통 프롬프트 v6' without persisting prompt body
  h.host.querySelector('#w8-blue-tab-external').click();
  h.host.querySelector('#w8-blue-external-answer').value = JSON.stringify({ findings: [{ id: 'V6-1', page: 1, quote: '10/40 (35.0%)', rationale: 'Check v6' }] });
  h.host.querySelector('#w8-blue-external-import').click();
  await new Promise(r => setTimeout(r, 30));

  const runs = h.handle.runs();
  assert.equal(runs.length, 1);
  assert.equal(runs[0].condition, '공통 프롬프트 v6');
  assert.equal(JSON.stringify([...ls.map.entries()]).includes('SYNTHETIC_FLS18_V6_PROMPT_BODY'), false);
});

const PROMPT_DRAFT_KEY = 'falsify.w8-blue.prompt-draft.v1';
const PROMPT_VERSIONS_KEY = 'falsify.prompt-versions.v1.blue';
const tick = ms => new Promise(r => setTimeout(r, ms));
function typeInto(node, value){
  node.value = value;
  node.dispatchEvent(new Event('input'));
}

function change(node, value){
  if(node.type === 'checkbox') node.checked = value;
  else node.value = value;
  node.dispatchEvent(new Event('change'));
}

async function blueOptionsHarness(options = {}){
  const bodies = [];
  const caps = { ...CAPS, models: [...CAPS.models, 'gemini-test', 'local-model', 'gemini-4-neon'],
    modelProviders: { ...CAPS.modelProviders, 'local-model': 'agy' } };
  const h = createHarness({ ...options, routes: rec => {
    if(rec.path === '/v1/ai/capabilities') return { status: 200, body: caps };
    if(rec.path === '/v1/ai/uploads') return { status: 200, body: { upload: { id: UPLOAD_UUID, sha256: PDF_V1_SHA, bytes: PDF_V1_BYTES.length } } };
    if(rec.path === '/v1/ai/jobs') bodies.push(JSON.parse(rec.body));
    return 'network-error';
  } });
  await h.handle.ready;
  const q = id => h.host.querySelector('#w8-blue-' + id);
  async function submit(){
    const before = bodies.length;
    q('hosted-run').click();
    for(let i = 0; i < 50 && (bodies.length === before || h.handle.state().busy); i++) await tick(5);
    assert.equal(bodies.length, before + 1);
    return bodies.at(-1);
  }
  return { h, q, submit };
}

test('hosted launcher explains an empty prompt only when ready and restores the current status', async () => {
  const { q } = await blueOptionsHarness();
  assert.equal(q('launcher-summary').textContent, '다시 검수 · 내장 BLUE');
  q('tab-external').click();
  assert.equal(q('launcher-summary').textContent, '다시 검수 · 내 AI');
  q('tab-hosted').click();
  const ready = q('hosted-status').textContent;
  typeInto(q('prompt-text'), '  \n ');
  assert.equal(q('hosted-run').disabled, true);
  assert.equal(q('hosted-status').textContent, '검수 지시문이 비어 있습니다. 프롬프트를 입력하거나 프리셋을 선택하세요.');
  typeInto(q('prompt-text'), '검수');
  assert.equal(q('hosted-run').disabled, false);
  assert.equal(q('hosted-status').textContent, ready);
  const noPdf = await blueOptionsHarness({ artifact: null });
  typeInto(noPdf.q('prompt-text'), ' ');
  assert.doesNotMatch(noPdf.q('hosted-status').textContent, /검수 지시문/);
  assert.equal(noPdf.q('hosted-run').disabled, true);
});

test('v8 hosted options follow Claude, OpenAI and Gemini, and unanswered retries compare the effective payload', async () => {
  const { q, submit } = await blueOptionsHarness();
  const model = q('hosted-model'), visual = q('hosted-visual'), note = q('hosted-gemini-note');
  const first = await submit();
  assert.equal(first.model, CAPS.models[0]);
  assert.equal('teamUp' in first || 'codeVerify' in first, false);
  assert.deepEqual([first.twoPass, first.useVisual, first.externalOracle], [true, true, false]);
  assert.doesNotMatch(first.prompt, /candidateLedger|맞음/);
  assert.deepEqual(await submit(), first);
  change(q('hosted-two-pass'), false);
  const single = await submit();
  assert.equal(single.twoPass, false);
  assert.notEqual(single.idempotencyKey, first.idempotencyKey);
  change(q('hosted-two-pass'), true);
  for(const name of ['gemini-test', 'local-model']){
    change(model, name);
    assert.equal(q('hosted-advanced').children[0].textContent, '모델 · 예산 · 검토 옵션 · ' + name);
    assert.ok(note.textContent.endsWith('.'));
    assert.equal(visual.disabled, true);
    assert.equal(visual.checked, false);
    assert.equal(note.hidden, false);
    assert.match(note.textContent, /Gemini 모델은 텍스트\+구조화 근거로만 검토합니다/);
    assert.equal((await submit()).useVisual, false);
  }
  change(model, 'gpt-5');
  assert.equal(note.hidden, true);
  assert.equal(visual.disabled, false);
  assert.equal(visual.checked, true);
  const gpt = await submit();
  assert.deepEqual([gpt.twoPass, gpt.useVisual, gpt.externalOracle], [true, true, false]);
  change(visual, false);
  const textOnly = await submit();
  assert.equal(textOnly.useVisual, false);
  assert.notEqual(textOnly.idempotencyKey, gpt.idempotencyKey);
  change(model, 'gemini-test');
  change(model, 'gpt-5');
  assert.equal(visual.checked, false);
  assert.deepEqual(await submit(), textOnly);
});

test('unanswered BLUE reload retries restore all options, request digest, upload and key', async () => {
  for(const enabled of [false, true]){
    const { h, q, submit } = await blueOptionsHarness();
    change(q('hosted-model'), 'gpt-5');
    change(q('hosted-effort'), 'low');
    typeInto(q('hosted-budget'), '7');
    for(const name of ['evidence', 'two-pass', 'visual']) change(q('hosted-' + name), false);
    change(q('hosted-external-oracle'), true);
    change(q('hosted-team-up'), enabled);
    change(q('hosted-code-verify'), enabled);
    const first = await submit();
    const pending = () => JSON.parse(h.ls.getItem(W8Blue.PENDING_STORE_KEY)).jobs[0];
    const digest = pending().requestHash;
    assert.deepEqual([first.useEvidence, first.twoPass, first.useVisual, first.externalOracle], [false, false, false, true]);
    assert.deepEqual([first.teamUp, first.codeVerify], enabled ? [true, true] : [undefined, undefined]);
    h.handle.destroy();
    const reload = await blueOptionsHarness({ ls: h.ls });
    const input = name => reload.q('hosted-' + name);
    assert.deepEqual(['model', 'effort', 'budget'].map(k => input(k).value), ['gpt-5', 'low', '7']);
    assert.deepEqual(['evidence', 'two-pass', 'visual', 'external-oracle', 'team-up', 'code-verify'].map(k => input(k).checked),
      [false, false, false, true, enabled, enabled]);
    assert.deepEqual(await reload.submit(), first);
    assert.equal(pending().requestHash, digest);
    assert.equal(reload.h.calls.some(c => c.path === '/v1/ai/uploads'), false);
    reload.h.handle.destroy();
  }
});

test('Gemini can request images with a vision teammate', async () => {
  const { q, submit } = await blueOptionsHarness();
  change(q('hosted-model'), 'gemini-4-neon');
  assert.equal(q('hosted-visual').disabled, true);
  change(q('hosted-team-up'), true);
  assert.equal(q('hosted-visual').disabled, false);
  assert.equal(q('hosted-gemini-note').hidden, true);
  const body = await submit();
  assert.deepEqual([body.teamUp, body.useVisual, body.codeVerify], [true, true, undefined]);
  change(q('hosted-team-up'), false);
  assert.equal((await submit()).useVisual, false);
});

test('hosted code verification retains scalar results and error reasons only', () => {
  const normalize = codeVerification => W8Blue.normalizeHostedFinding({ codeVerification }, 0, []).codeVerification;
  assert.deepEqual(normalize({ status: 'confirmed', computed: 0, reported: ' 5% ', note: 'ok', private: 'x' }),
    { status: 'confirmed', computed: 0, reported: '5%', note: 'ok' });
  assert.deepEqual(normalize({ status: 'confirmed', computed: false, reported: true, note: 'Matrix chain valid: False' }),
    { status: 'confirmed', computed: false, reported: true, note: 'Matrix chain valid: False' });
  assert.deepEqual(normalize({ status: 'error', reason: 'timeout', computed: {} }), { status: 'error', reason: 'timeout' });
  assert.equal(normalize(null), undefined);
});

test('only direct P2 selection opts in, and only external copy adds the ledger and resolved verdict', async () => {
  const team = {
    isConnected: () => true,
    listBluePrompts: async () => ({ items: [{ attachmentId: 'att8', label: 'W8 BLUE', title: 'W8 BLUE.txt' }] }),
    getBluePrompt: async () => ({ title: 'W8 BLUE.txt', text: 'SYNTHETIC_TEAM_BODY' })
  };
  const { h, q, submit } = await blueOptionsHarness({ team });
  const preset = q('prompt-select'), oracle = q('hosted-external-oracle'), note = q('hosted-oracle-note');
  assert.equal(note.hidden, true);
  change(preset, 'preset:p2');
  assert.equal(oracle.checked, true);
  assert.equal(note.hidden, false);
  assert.match(note.textContent, /제목·저자·연도·인용문 일부, DOI, NCT.*Crossref\/Europe PMC\/OpenAlex\/DataCite\/ClinicalTrials.gov/);
  const p2 = await submit();
  assert.equal(p2.externalOracle, true);
  assert.match(p2.prompt, /\[EXTERNAL_ORACLE\].*일차평가변수/);
  assert.match(p2.prompt, /Crossref 404는 미검색/);
  assert.doesNotMatch(p2.prompt, /candidateLedger|맞음/);
  change(oracle, false);
  assert.equal(q('hosted-p2-oracle-warn').hidden, false);
  typeInto(q('condition'), 'P2');
  q('tab-external').click();
  q('copy-prompt').click();
  await tick(20);
  assert.ok(h.getClipboard().includes(p2.prompt));
  assert.match(h.getClipboard(), /candidateLedger.*모든 후보.*맞음/);
  q('tab-hosted').click();
  assert.equal(note.hidden, true);
  const off = await submit();
  assert.equal(off.externalOracle, false);
  assert.notEqual(off.idempotencyKey, p2.idempotencyKey);
  assert.deepEqual(await submit(), off);
  change(oracle, true);
  assert.equal(q('hosted-p2-oracle-warn').hidden, true);
  change(preset, 'preset:p0');
  assert.equal(oracle.checked, false);
  assert.equal(note.hidden, true);
  for(let i = 0; i < 2; i++){
    change(preset, 'preset:p2');
    change(preset, 'team-prompt:att8');
    assert.equal(q('hosted-run').textContent, i ? '내장 BLUE 실행' : '프롬프트 불러오는 중…');
    assert.equal(oracle.checked, false);
    await tick(5);
    assert.equal(q('hosted-run').textContent, '내장 BLUE 실행');
    const body = await submit();
    assert.equal(body.externalOracle, false);
    assert.equal(body.prompt, 'SYNTHETIC_TEAM_BODY');
    assert.ok(!JSON.stringify([...h.ls.map]).includes(body.prompt));
  }
});

test('restored presets use v8 without restoring consent, while custom and saved prompt drafts keep their text', async () => {
  for(const source of ['preset:p0', 'preset:p2', 'custom', 'saved:v1']){
    const text = 'USER_OR_LEGACY_TEXT';
    const ls = makeStorage({
      [PROMPT_DRAFT_KEY]: JSON.stringify({ source, text, condition: 'P2' }),
      'falsify.prompt-versions.v1.blue': JSON.stringify([{ id: 'v1', name: 'P2', text }])
    });
    const { q, submit } = await blueOptionsHarness({ ls });
    assert.equal(q('prompt-select').value, source);
    const warn = q('hosted-p2-oracle-warn');
    assert.equal(warn.hidden, source !== 'preset:p2');
    assert.equal(warn.textContent, 'P2 외부 조회가 꺼져 있습니다. 검토 옵션에서 오라클을 켜세요.');
    assert.equal(warn.parent.children[warn.parent.children.indexOf(warn) - 1], q('hosted-send-note'));
    assert.equal(q('hosted-external-oracle').checked, false);
    const body = await submit();
    assert.equal(body.externalOracle, false);
    if(source.startsWith('preset:')){
      assert.match(body.prompt, /BLUE v8\.2/);
      assert.equal(body.prompt.includes('[EXTERNAL_ORACLE]'), source === 'preset:p2');
      assert.match(body.prompt, /D1.*\nD2.*\nD3.*\nOMISSION.*\nD4.*\nMATH \/ ALGO.*\nTERM \/ D5 \/ D6/);
      assert.match(body.prompt, /Bonferroni.*q-value/);
      assert.match(body.prompt, /findingType.*\nverdictLabel.*\nseverity/);
      assert.doesNotMatch(body.prompt, /USER_OR_LEGACY_TEXT|candidateLedger|맞음/);
    }else assert.equal(body.prompt, text);
  }
});

test('custom prompt edits persist across reload and a private team prompt edit never reaches localStorage', async () => {
  const ls = makeStorage();
  const h1 = createHarness({ ls, config: { hostedAi: { enabled: false } } });
  await h1.handle.ready;
  const sel1 = h1.host.querySelector('#w8-blue-prompt-select');
  assert.equal(sel1.value, 'preset:p0');
  assert.equal(sel1.find(n => n.tagName === 'OPTION' && n.value === 'custom'), null);

  typeInto(h1.host.querySelector('#w8-blue-prompt-text'), 'MY_CUSTOM_BLUE_DRAFT');
  assert.equal(sel1.value, 'custom');
  assert.equal(sel1.find(n => n.tagName === 'OPTION' && n.value === 'custom').textContent, '직접 입력 (커스텀)');
  typeInto(h1.host.querySelector('#w8-blue-condition'), 'MY-COND');
  assert.deepEqual(JSON.parse(ls.getItem(PROMPT_DRAFT_KEY)), { source: 'custom', text: 'MY_CUSTOM_BLUE_DRAFT', condition: 'MY-COND' });
  h1.handle.destroy();

  const h2 = createHarness({ ls, config: { hostedAi: { enabled: false } } });
  await h2.handle.ready;
  assert.equal(h2.host.querySelector('#w8-blue-prompt-select').value, 'custom');
  assert.equal(h2.host.querySelector('#w8-blue-prompt-text').value, 'MY_CUSTOM_BLUE_DRAFT');
  assert.equal(h2.host.querySelector('#w8-blue-condition').value, 'MY-COND');
  h2.host.querySelector('#w8-blue-tab-external').click();
  h2.host.querySelector('#w8-blue-copy-prompt').click();
  await tick(20);
  assert.match(h2.getClipboard(), /MY_CUSTOM_BLUE_DRAFT/);

  // Private team prompt: editing keeps the team-file source and writes nothing.
  const teamInput = h2.host.querySelector('#w8-blue-team-prompt-file');
  teamInput.files = [makeTextFile('PRIVATE_TEAM_BODY_P3', 'team-private.md')];
  teamInput.dispatchEvent(new Event('change'));
  await tick(30);
  typeInto(h2.host.querySelector('#w8-blue-prompt-text'), 'PRIVATE_TEAM_BODY_P3 edited locally');
  typeInto(h2.host.querySelector('#w8-blue-condition'), 'PRIVATE_TEAM_COND');
  assert.equal(h2.host.querySelector('#w8-blue-prompt-select').value, 'team-file');
  assert.equal(h2.host.querySelector('#w8-blue-prompt-save').disabled, true);
  const stored = JSON.stringify([...ls.map.entries()]);
  assert.equal(stored.includes('PRIVATE_TEAM_BODY_P3'), false);
  assert.equal(stored.includes('PRIVATE_TEAM_COND'), false);
  assert.equal(JSON.parse(ls.getItem(PROMPT_DRAFT_KEY)).text, 'MY_CUSTOM_BLUE_DRAFT');
  h2.host.querySelector('#w8-blue-copy-prompt').click();
  await tick(20);
  assert.match(h2.getClipboard(), /PRIVATE_TEAM_BODY_P3 edited locally/);
  h2.handle.destroy();

  // A draft pointing at a saved prompt that no longer exists falls back to P0.
  const stale = makeStorage({ [PROMPT_DRAFT_KEY]: JSON.stringify({ source: 'saved:gone', text: 'STALE', condition: 'STALE' }) });
  const h3 = createHarness({ ls: stale, config: { hostedAi: { enabled: false } } });
  await h3.handle.ready;
  assert.equal(h3.host.querySelector('#w8-blue-prompt-select').value, 'preset:p0');
  assert.equal(h3.host.querySelector('#w8-blue-condition').value, 'P0');
  assert.notEqual(h3.host.querySelector('#w8-blue-prompt-text').value, 'STALE');
});

test('inline save and delete manage falsify.prompt-versions.v1.blue with inline feedback', async () => {
  const ls = makeStorage();
  const h = createHarness({ ls, config: { hostedAi: { enabled: false } } });
  await h.handle.ready;
  const q = id => h.host.querySelector(id);
  const bar = h.host.find(n => n.className === 'w8-blue-prompt-bar');
  assert.deepEqual(bar.children.map(n => n.id), ['w8-blue-prompt-name', 'w8-blue-prompt-save', 'w8-blue-prompt-delete']);
  assert.equal(q('#w8-blue-prompt-name').getAttribute('aria-label'), '저장할 프롬프트 이름');
  assert.equal(q('#w8-blue-prompt-delete').hidden, true);
  const p0Text = q('#w8-blue-prompt-text').value;

  // Empty name: inline feedback, nothing written.
  q('#w8-blue-prompt-save').click();
  assert.match(q('#w8-blue-prompt-feedback').textContent, /이름/);
  assert.equal(ls.getItem(PROMPT_VERSIONS_KEY), null);

  typeInto(q('#w8-blue-prompt-text'), 'SAVED_BODY_ONE');
  q('#w8-blue-prompt-name').value = 'My review v1';
  q('#w8-blue-prompt-save').click();
  const saved = JSON.parse(ls.getItem(PROMPT_VERSIONS_KEY));
  assert.equal(saved.length, 1);
  assert.deepEqual(Object.keys(saved[0]), ['id', 'name', 'text', 'format']);
  assert.equal(saved[0].name, 'My review v1');
  assert.equal(saved[0].text, 'SAVED_BODY_ONE');
  assert.equal(typeof saved[0].format, 'string');
  assert.equal(q('#w8-blue-prompt-select').value, 'saved:' + saved[0].id);
  assert.equal(q('#w8-blue-prompt-delete').hidden, false);
  assert.equal(q('#w8-blue-prompt-name').value, '');
  assert.match(q('#w8-blue-prompt-feedback').textContent, /저장했습니다/);
  assert.equal(JSON.parse(ls.getItem(PROMPT_DRAFT_KEY)).source, 'saved:' + saved[0].id);
  h.handle.destroy();

  // Reload keeps the saved selection; delete falls back to P0.
  const h2 = createHarness({ ls, config: { hostedAi: { enabled: false } } });
  await h2.handle.ready;
  const q2 = id => h2.host.querySelector(id);
  assert.equal(q2('#w8-blue-prompt-select').value, 'saved:' + saved[0].id);
  assert.equal(q2('#w8-blue-prompt-text').value, 'SAVED_BODY_ONE');
  assert.equal(q2('#w8-blue-prompt-delete').hidden, false);
  q2('#w8-blue-prompt-delete').click();
  assert.deepEqual(JSON.parse(ls.getItem(PROMPT_VERSIONS_KEY)), []);
  assert.equal(q2('#w8-blue-prompt-select').value, 'preset:p0');
  assert.equal(q2('#w8-blue-prompt-select').find(n => n.tagName === 'OPTION' && n.value === 'saved:' + saved[0].id), null);
  assert.equal(q2('#w8-blue-prompt-text').value, p0Text);
  assert.equal(q2('#w8-blue-prompt-delete').hidden, true);
  assert.match(q2('#w8-blue-prompt-feedback').textContent, /삭제했습니다/);
  assert.equal(JSON.parse(ls.getItem(PROMPT_DRAFT_KEY)).source, 'preset:p0');
});

test('capabilities retry recovers, the budget cap follows the server, and stale failure tickets clear on tab switch and import', async () => {
  let capsUp = false;
  const h = createHarness({
    routes: rec => {
      if(rec.path === '/v1/ai/capabilities') return capsUp ? { status: 200, body: Object.assign({}, CAPS, { limits: Object.assign({}, CAPS.limits, { maxCallsPerJob: 8 }) }) } : 'network-error';
      if(rec.path === '/v1/ai/uploads') return { status: 200, body: { upload: { id: UPLOAD_UUID, sha256: PDF_V1_SHA, bytes: PDF_V1_BYTES.length, name: 'synthetic-v1.pdf' } } };
      if(rec.path === '/v1/ai/jobs' && rec.method === 'POST') return { status: 200, body: { job: { id: 'job-fail', role: 'blue', state: 'failed', failure: { code: 'provider_error' }, result: null } } };
      return { status: 404, body: {} };
    }
  });
  await h.handle.ready;
  const q = id => h.host.querySelector(id);
  const retry = q('#w8-blue-hosted-retry-cap');
  assert.equal(h.handle.state().hostedGate, 'disabled');
  assert.equal(retry.hidden, false);
  assert.equal(retry.textContent, '다시 연결');

  capsUp = true;
  retry.click();
  await tick(30);
  assert.equal(h.handle.state().hostedGate, 'ready');
  assert.equal(retry.hidden, true);
  const budget = q('#w8-blue-hosted-budget');
  assert.equal(budget.max, 8);
  assert.match(budget.parent.textContent, /최대 호출 수 \(1–8\)/);

  typeInto(budget, '9');
  q('#w8-blue-hosted-run').click();
  await tick(40);
  assert.match(q('#w8-blue-hosted-error').textContent, /1–8/);
  typeInto(budget, '');

  // A failed hosted run shows the failure ticket; switching to 내 AI clears it.
  q('#w8-blue-hosted-run').click();
  await tick(40);
  assert.equal(q('#w8-blue-ticket-section').hidden, false);
  assert.equal(q('#w8-blue-ticket').getAttribute('data-state'), 'failed');
  q('#w8-blue-tab-external').click();
  assert.equal(q('#w8-blue-ticket-section').hidden, true);

  // Fail again, then import an external answer: the result ticket replaces the failure.
  q('#w8-blue-tab-hosted').click();
  q('#w8-blue-hosted-run').click();
  await tick(40);
  assert.equal(q('#w8-blue-ticket').getAttribute('data-state'), 'failed');
  q('#w8-blue-external-answer').value = JSON.stringify({ findings: [FIVE_FINDINGS[0]] });
  q('#w8-blue-external-import').click();
  await tick(40);
  assert.equal(h.handle.runs().length, 1);
  assert.notEqual(q('#w8-blue-ticket').getAttribute('data-state'), 'failed');
  assert.equal(q('#w8-blue-findings-details').open, true);

  // A later failure keeps earlier runs without the old boilerplate line.
  q('#w8-blue-hosted-run').click();
  await tick(40);
  assert.equal(q('#w8-blue-ticket').getAttribute('data-state'), 'failed');
  assert.equal(q('#w8-blue-verdict-meta').hidden, true);
  assert.doesNotMatch(q('#w8-blue-ticket-section').textContent, /이전 완료 실행/);
});

test('static hygiene for w8-paper-links.js: no innerHTML, no modal confirm/alert, no inline style tags', () => {
  assert.doesNotMatch(w8PaperLinksSource, /\b(?:innerHTML|outerHTML|insertAdjacentHTML)\b/);
  assert.doesNotMatch(w8PaperLinksSource, /\b(?:confirm|alert)\s*\(/);
  assert.doesNotMatch(w8PaperLinksSource, /createElement\s*\(\s*['"]style['"]/i);
});

test('FalsifyW8PaperLinks: #w8-search base, unsigned PUT raw PDF, dedup, base+sha sessionStorage expiry, 401 error without retry, revoke, and DOM events', async () => {
  const doc = makeDoc();
  const searchEl = new El('div', doc);
  searchEl.id = 'w8-search';
  searchEl.dataset.apiBase = 'https://event-a.falsify.test/';
  doc.body.append(searchEl);

  const ss = makeStorage();
  let clock = Date.now();
  const events = [];
  doc.addEventListener('falsify:w8-pdf-link', e => events.push(e.detail));

  const forBaseCalls = [];
  let tokenSeq = 0;
  let invalidated = 0;
  const sessionProvider = {
    forBase(base){
      forBaseCalls.push(base);
      let current = '';
      return {
        async token(){
          if(!current){
            tokenSeq++;
            current = 'fsg_' + String(tokenSeq).padStart(2, '0') + 'x'.repeat(41);
          }
          return current;
        },
        invalidate(){
          invalidated++;
          current = '';
        }
      };
    }
  };

  let releaseFirstPut = null;
  let putCalls = 0;
  let deleteCalls = 0;
  let failNextPutWith401 = false;
  let nextDeleteStatus = 204;
  let overridePutResp = null;
  const seenRequests = [];
  const LINK_TOKEN_1 = '0123456789abcdef0123456789abcdef';
  const LINK_TOKEN_2 = 'fedcba9876543210fedcba9876543210';
  const LINK_TOKEN_3 = 'aabbccddeeff00112233445566778899';

  const fetchImpl = async (url, init = {}) => {
    const u = new URL(url);
    const req = {
      url: String(url),
      origin: u.origin,
      path: u.pathname,
      method: String(init.method || 'GET').toUpperCase(),
      headers: Object.assign({}, init.headers || {}),
      body: init.body
    };
    seenRequests.push(req);
    if(req.method === 'PUT'){
      putCalls++;
      if(failNextPutWith401){
        failNextPutWith401 = false;
        return { ok: false, status: 401, text: async () => JSON.stringify({ error: { code: 'auth_required' } }) };
      }
      if(putCalls === 1 && releaseFirstPut === null){
        await new Promise(resolve => { releaseFirstPut = resolve; });
      }
      if(overridePutResp){
        const r = overridePutResp;
        overridePutResp = null;
        return { ok: r.status >= 200 && r.status < 300, status: r.status, text: async () => JSON.stringify(r.body) };
      }
      const tok = u.origin === 'https://event-b.falsify.test'
        ? LINK_TOKEN_3
        : (putCalls === 1 ? LINK_TOKEN_1 : LINK_TOKEN_2);
      const expiresAt = new Date(clock + 60_000).toISOString();
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ token: tok, sha256: req.path.split('/').pop(), expiresAt })
      };
    }
    if(req.method === 'DELETE'){
      deleteCalls++;
      const status = nextDeleteStatus;
      nextDeleteStatus = 204;
      return {
        ok: status >= 200 && status < 300,
        status,
        text: async () => status >= 400 ? JSON.stringify({ error: { code: 'internal_error' } }) : ''
      };
    }
    return { ok: false, status: 404, text: async () => '' };
  };

  const sandbox = {
    console, URL, Event, CustomEvent, EventTarget, TextEncoder, TextDecoder, Blob, crypto,
    AbortController, setTimeout, clearTimeout,
    document: doc,
    sessionStorage: ss,
    fetch: fetchImpl,
    FalsifyHostedSession: sessionProvider
  };
  sandbox.globalThis = sandbox;
  sandbox.window = sandbox;
  vm.runInNewContext(w8PaperLinksSource, sandbox, { filename: 'w8-paper-links.js' });

  const links = sandbox.FalsifyW8PaperLinks.create({
    document: doc,
    sessionStorage: ss,
    fetch: fetchImpl,
    crypto,
    sessionProvider: () => sessionProvider,
    now: () => clock
  });

  // Before upload: url() returns ''
  assert.equal(links.url(PDF_V1_SHA), '');
  assert.equal(links.url('not-a-sha'), '');

  // Concurrent ensure() calls deduplicate into a SINGLE PUT request and ONE DOM event
  const fileV1 = makePdfFile(PDF_V1_BYTES, 'secret-source-name.pdf');
  const p1 = links.ensure(fileV1, PDF_V1_SHA);
  const p2 = links.ensure(fileV1, PDF_V1_SHA);
  assert.strictEqual(p1, p2);
  for(let i = 0; i < 30 && !releaseFirstPut; i++) await new Promise(r => setTimeout(r, 5));
  assert.equal(putCalls, 1);
  releaseFirstPut();
  const [url1, url2] = await Promise.all([p1, p2]);

  const expectedUrl1 = 'https://event-a.falsify.test/v1/w8/paper-links/' + LINK_TOKEN_1 + '.pdf';
  assert.equal(url1, expectedUrl1);
  assert.equal(url2, expectedUrl1);
  assert.equal(putCalls, 1);
  assert.deepEqual(forBaseCalls, []);
  assert.equal(tokenSeq, 0);
  assert.equal(seenRequests[0].path, '/v1/w8/paper-links/' + PDF_V1_SHA);
  assert.equal(seenRequests[0].headers['Content-Type'], 'application/pdf');
  assert.equal(seenRequests[0].headers.Authorization, undefined);
  assert.ok(ArrayBuffer.isView(seenRequests[0].body));
  assert.equal(Buffer.from(seenRequests[0].body).equals(PDF_V1_BYTES), true);
  assert.equal(links.url(PDF_V1_SHA), expectedUrl1);
  assert.equal(events.length, 1);
  assert.equal(events[0].sha256, PDF_V1_SHA);

  // Cache persists in sessionStorage across a fresh client instance with same base
  const freshClient = sandbox.FalsifyW8PaperLinks.create({
    document: doc,
    sessionStorage: ss,
    fetch: fetchImpl,
    crypto,
    sessionProvider: () => sessionProvider,
    now: () => clock
  });
  assert.equal(freshClient.url(PDF_V1_SHA), expectedUrl1);
  assert.equal(await freshClient.ensure(fileV1, PDF_V1_SHA), expectedUrl1);
  assert.equal(putCalls, 1);

  // Cache key includes base: switching #w8-search.dataset.apiBase isolates entries
  searchEl.dataset.apiBase = 'https://event-b.falsify.test';
  assert.equal(links.url(PDF_V1_SHA), '');
  const urlBaseB = await links.ensure(fileV1, PDF_V1_SHA);
  assert.equal(urlBaseB, 'https://event-b.falsify.test/v1/w8/paper-links/' + LINK_TOKEN_3 + '.pdf');
  assert.deepEqual(forBaseCalls, []);
  assert.equal(seenRequests.at(-1).headers.Authorization, undefined);

  // Switch back to event-a -> original cached entry still valid until expiry
  searchEl.dataset.apiBase = 'https://event-a.falsify.test';
  assert.equal(links.url(PDF_V1_SHA), expectedUrl1);

  // Advance clock past expiresAt -> url() returns ''; 401 fails once without guest refresh, then next call refreshes
  clock += 61_000;
  assert.equal(links.url(PDF_V1_SHA), '');
  failNextPutWith401 = true;
  await assert.rejects(() => links.ensure(fileV1, PDF_V1_SHA));
  assert.equal(invalidated, 0);
  assert.equal(tokenSeq, 0);
  const refreshedUrl = await links.ensure(fileV1, PDF_V1_SHA);
  assert.equal(refreshedUrl, 'https://event-a.falsify.test/v1/w8/paper-links/' + LINK_TOKEN_2 + '.pdf');
  assert.equal(seenRequests.at(-1).headers.Authorization, undefined);

  // Protocol validation rejects uppercase/bad token or mismatched sha256
  overridePutResp = { status: 200, body: { token: 'UPPERCASE0123456789ABCDEF0123456', sha256: PDF_V2_SHA, expiresAt: new Date(clock + 60_000).toISOString() } };
  await assert.rejects(() => links.ensure(makePdfFile(PDF_V2_BYTES, 'v2.pdf'), PDF_V2_SHA), /유효하지 않습니다/);
  assert.equal(links.url(PDF_V2_SHA), '');

  // Revoke failure (500) rejects without falsely claiming revoked
  nextDeleteStatus = 500;
  await assert.rejects(() => links.revoke(PDF_V1_SHA));
  assert.equal(links.url(PDF_V1_SHA), refreshedUrl);

  // Successful revoke sends DELETE, clears cache, and emits falsify:w8-pdf-link with detail.sha256
  const eventsBeforeRevoke = events.length;
  await links.revoke(PDF_V1_SHA);
  assert.equal(deleteCalls, 2);
  assert.equal(seenRequests.at(-1).method, 'DELETE');
  assert.equal(seenRequests.at(-1).path, new URL(refreshedUrl).pathname);
  assert.equal(links.url(PDF_V1_SHA), '');
  assert.equal(events.length, eventsBeforeRevoke + 1);
  assert.equal(events.at(-1).sha256, PDF_V1_SHA);

  // Default singleton export works directly via window.FalsifyW8PaperLinks (including real ensure/url/revoke)
  assert.equal(typeof sandbox.FalsifyW8PaperLinks.ensure, 'function');
  assert.equal(typeof sandbox.FalsifyW8PaperLinks.url, 'function');
  assert.equal(typeof sandbox.FalsifyW8PaperLinks.revoke, 'function');
  const singletonUrl = await sandbox.FalsifyW8PaperLinks.ensure(makePdfFile(PDF_V2_BYTES, 'v2.pdf'), PDF_V2_SHA);
  assert.match(singletonUrl, /^https:\/\/event-a\.falsify\.test\/v1\/w8\/paper-links\/[0-9a-f]{32}\.pdf$/);
  assert.equal(sandbox.FalsifyW8PaperLinks.url(PDF_V2_SHA), singletonUrl);
  await sandbox.FalsifyW8PaperLinks.revoke(PDF_V2_SHA);
  assert.equal(sandbox.FalsifyW8PaperLinks.url(PDF_V2_SHA), '');
});

test('BLUE external copy uses artifact URL only (no RED/source clues), shows preview, preserves custom prompts & formats, refreshes expired links', async () => {
  const ls = makeStorage();
  const ss = makeStorage();
  ls.setItem('falsify.prompt-versions.v1.blue', JSON.stringify([
    { id: 'custom-1', name: 'My Custom Blue', text: 'CUSTOM_BLUE_BODY_ONLY', format: 'CUSTOM_OUTPUT_FORMAT_SCHEMA' }
  ]));

  let activeUrl = 'https://event.falsify.test/v1/w8/paper-links/0123456789abcdef0123456789abcdef.pdf';
  const freshUrl = 'https://event.falsify.test/v1/w8/paper-links/fedcba9876543210fedcba9876543210.pdf';
  let ensureCalls = 0;

  let harnessRef = null;
  const paperLinks = {
    url: sha => (sha === PDF_V1_SHA ? activeUrl : ''),
    ensure: async (_file, sha) => {
      ensureCalls++;
      assert.equal(sha, PDF_V1_SHA);
      activeUrl = freshUrl;
      harnessRef.doc.dispatchEvent(new CustomEvent('falsify:w8-pdf-link', { detail: { sha256: sha, url: activeUrl, action: 'saved' } }));
      return activeUrl;
    },
    revoke: async sha => {
      activeUrl = '';
      harnessRef.doc.dispatchEvent(new CustomEvent('falsify:w8-pdf-link', { detail: { sha256: sha, url: '', action: 'revoked' } }));
    }
  };

  const h = createHarness({
    ls, ss,
    config: { hostedAi: { enabled: false } },
    paperLinks,
    artifact: {
      file: makePdfFile(PDF_V1_BYTES, 'secret-source-edited.pdf'),
      sha256: PDF_V1_SHA,
      revision: 'rev-secret-77',
      edits: [{ before: 'RED_SECRET_BEFORE', after: 'RED_SECRET_AFTER' }],
      gold: [{ id: 'GOLD_SECRET_99' }],
      sourceSha256: 'b'.repeat(64),
      sourceRunId: 'red-run-secret-456'
    }
  });
  harnessRef = h;
  await h.handle.ready;

  h.host.querySelector('#w8-blue-tab-external').click();

  // External preview shows non-expired artifact URL
  const preview = h.host.querySelector('#w8-blue-pdf-link-preview');
  const anchor = h.host.querySelector('#w8-blue-pdf-link');
  assert.equal(preview.hidden, false);
  assert.equal(anchor.getAttribute('href'), activeUrl);
  assert.equal(anchor.textContent, activeUrl);

  // Select custom saved prompt + custom format
  const sel = h.host.querySelector('#w8-blue-prompt-select');
  sel.value = 'saved:custom-1';
  sel.dispatchEvent(new Event('change'));

  // Copy prompt -> uses artifact URL ONLY, preserves custom prompt & format, zero RED/source clues!
  h.host.querySelector('#w8-blue-copy-prompt').click();
  await new Promise(r => setTimeout(r, 20));

  const copied1 = h.getClipboard();
  assert.equal(ensureCalls, 0); // reused non-expired cached URL
  assert.ok(copied1.includes(activeUrl));
  assert.ok(copied1.includes('CUSTOM_BLUE_BODY_ONLY'));
  assert.ok(copied1.includes('CUSTOM_OUTPUT_FORMAT_SCHEMA'));
  assert.doesNotMatch(copied1, /secret-source-edited\.pdf|rev-secret-77|RED_SECRET|GOLD_SECRET|red-run-secret-456/);
  assert.equal(copied1.includes(PDF_V1_SHA), false);
  assert.equal(copied1.includes('b'.repeat(64)), false);
  const feedback1 = h.host.querySelector('#w8-blue-copy-status').textContent;
  assert.match(feedback1, /PDF 링크/);
  assert.doesNotMatch(feedback1, /secret-source-edited\.pdf|rev-secret-77|RED_SECRET/);

  // Private team prompt with empty format preserves prompt verbatim without appending default JSON format
  const teamInput = h.host.querySelector('#w8-blue-team-prompt-file');
  teamInput.files = [makeTextFile('CUSTOM_TEAM_PROMPT_NO_FORMAT', 'team-custom.md')];
  teamInput.dispatchEvent(new Event('change'));
  await new Promise(r => setTimeout(r, 20));
  h.host.querySelector('#w8-blue-copy-prompt').click();
  await new Promise(r => setTimeout(r, 20));
  const copiedTeam = h.getClipboard();
  assert.ok(copiedTeam.includes('CUSTOM_TEAM_PROMPT_NO_FORMAT'));
  assert.ok(copiedTeam.includes(activeUrl));
  assert.doesNotMatch(copiedTeam, /"verdictLabel": "아님"/);

  // Simulate link expiration (or revoke event) -> preview hides, next Copy refreshes expired link!
  await paperLinks.revoke(PDF_V1_SHA);
  assert.equal(preview.hidden, true);
  assert.equal(anchor.textContent, '');

  h.host.querySelector('#w8-blue-copy-prompt').click();
  await new Promise(r => setTimeout(r, 30));

  assert.equal(ensureCalls, 1);
  const copiedRefreshed = h.getClipboard();
  assert.ok(copiedRefreshed.includes(freshUrl));
  assert.equal(copiedRefreshed.includes('0123456789abcdef0123456789abcdef'), false);
  assert.equal(preview.hidden, false);
  assert.equal(anchor.getAttribute('href'), freshUrl);
});

test('BLUE external copy falls back to existing attachment on upload failure without blocking native flows, and respects archive opt-out', async () => {
  let releaseSlowEnsure = null;
  let ensureAttempts = 0;
  let archiveEnabled = true;

  const paperLinks = {
    url: () => '',
    ensure: async () => {
      ensureAttempts++;
      if(ensureAttempts === 1){
        await new Promise(resolve => { releaseSlowEnsure = resolve; });
      }
      throw new Error('upload failed 503');
    },
    revoke: async () => {}
  };

  const h = createHarness({
    paperLinks,
    archive: { enabled: () => archiveEnabled },
    routes: rec => {
      if(rec.path === '/v1/ai/capabilities') return { status: 200, body: CAPS };
      if(rec.path === '/v1/ai/uploads') return { status: 200, body: { upload: { id: UPLOAD_UUID, sha256: PDF_V1_SHA, bytes: PDF_V1_BYTES.length, name: 'synthetic-v1.pdf' } } };
      if(rec.path === '/v1/ai/jobs' && rec.method === 'POST'){
        return { status: 200, body: { job: { id: 'job-unblocked', role: 'blue', state: 'completed', model: 'claude-opus-5-5', result: { status: 'ok', findings: [FIVE_FINDINGS[0]] } } } };
      }
      return { status: 404, body: {} };
    }
  });
  await h.handle.ready;

  // Start external copy whose link upload is slow/hanging
  h.host.querySelector('#w8-blue-tab-external').click();
  h.host.querySelector('#w8-blue-copy-prompt').click();
  for(let i = 0; i < 30 && !releaseSlowEnsure; i++) await new Promise(r => setTimeout(r, 5));
  assert.equal(h.host.querySelector('#w8-blue-copy-prompt').disabled, true);

  // Native hosted BLUE flow MUST NOT be blocked while link upload is in flight!
  h.host.querySelector('#w8-blue-tab-hosted').click();
  assert.equal(h.host.querySelector('#w8-blue-hosted-run').disabled, false);
  h.host.querySelector('#w8-blue-hosted-run').click();
  await new Promise(r => setTimeout(r, 40));
  assert.equal(h.handle.runs().length, 1);

  // Now let link upload fail -> gracefully falls back to existing attachment copy!
  releaseSlowEnsure();
  await new Promise(r => setTimeout(r, 30));
  assert.equal(h.host.querySelector('#w8-blue-copy-prompt').disabled, false);
  const fallbackCopied = h.getClipboard();
  assert.match(fallbackCopied, /synthetic-v1\.pdf/);
  assert.match(fallbackCopied, /첨부/);
  assert.match(h.host.querySelector('#w8-blue-copy-status').textContent, /파일 첨부 안내/);

  // When archive sharing is turned off, Copy does NOT attempt upload and uses attachment fallback
  const attemptsBeforeOptOut = ensureAttempts;
  archiveEnabled = false;
  h.host.querySelector('#w8-blue-tab-external').click();
  h.host.querySelector('#w8-blue-copy-prompt').click();
  await new Promise(r => setTimeout(r, 20));
  assert.equal(ensureAttempts, attemptsBeforeOptOut);
  assert.match(h.getClipboard(), /synthetic-v1\.pdf/);
});

test('BLUE external copy never copies stale artifact after edits or paper switch (before or during async link upload)', async () => {
  const URL_V1 = 'https://event.falsify.test/v1/w8/paper-links/11111111111111111111111111111111.pdf';
  const URL_V2 = 'https://event.falsify.test/v1/w8/paper-links/22222222222222222222222222222222.pdf';
  let releaseV1Ensure = null;
  const cachedUrls = new Map();

  const paperLinks = {
    url: sha => cachedUrls.get(sha) || '',
    ensure: async (_file, sha) => {
      if(sha === PDF_V1_SHA){
        await new Promise(resolve => { releaseV1Ensure = resolve; });
        cachedUrls.set(sha, URL_V1);
        return URL_V1;
      }
      cachedUrls.set(sha, URL_V2);
      return URL_V2;
    },
    revoke: async () => {}
  };

  const h = createHarness({
    config: { hostedAi: { enabled: false } },
    paperLinks,
    artifact: { file: makePdfFile(PDF_V1_BYTES, 'paper-v1.pdf'), sha256: PDF_V1_SHA, revision: 'rev-1' }
  });
  await h.handle.ready;
  h.host.querySelector('#w8-blue-tab-external').click();

  // 1. Start Copy on v1, then switch/edit to v2 BEFORE ensure(v1) resolves -> stale v1 must NOT be copied!
  h.host.querySelector('#w8-blue-copy-prompt').click();
  for(let i = 0; i < 30 && !releaseV1Ensure; i++) await new Promise(r => setTimeout(r, 5));

  // Simulate user editing paper (falsify:w8-paper-change with artifact: null) and artifact updating to v2
  h.setArtifact({ file: makePdfFile(PDF_V2_BYTES, 'paper-v2-edited.pdf'), sha256: PDF_V2_SHA, revision: 'rev-2' });
  h.doc.dispatchEvent(new CustomEvent('falsify:w8-paper-change', { detail: { reason: 'edit', artifact: null } }));
  assert.equal(h.host.querySelector('#w8-blue-pdf-link-preview').hidden, true);

  // Old ensure(v1) finishes now -> MUST be dropped without writing URL_V1 to clipboard!
  releaseV1Ensure();
  await new Promise(r => setTimeout(r, 30));
  assert.equal(h.getClipboard(), '');
  assert.equal(h.host.querySelector('#w8-blue-pdf-link-preview').hidden, true);

  // 2. Clicking Copy now resolves fresh v2 artifact (even without explicit refresh()) and copies URL_V2 ONLY!
  h.host.querySelector('#w8-blue-copy-prompt').click();
  await new Promise(r => setTimeout(r, 30));
  const copiedV2 = h.getClipboard();
  assert.ok(copiedV2.includes(URL_V2));
  assert.equal(copiedV2.includes(URL_V1), false);
  assert.doesNotMatch(copiedV2, /paper-v2-edited\.pdf|paper-v1\.pdf/);
  assert.equal(h.host.querySelector('#w8-blue-pdf-link').getAttribute('href'), URL_V2);

  // 3. Even if setArtifact switches silently during in-flight ensure (no DOM event), post-ensure check blocks stale copy!
  cachedUrls.clear();
  releaseV1Ensure = null;
  h.setArtifact({ file: makePdfFile(PDF_V1_BYTES, 'paper-v1.pdf'), sha256: PDF_V1_SHA, revision: 'rev-1' });
  await h.handle.refresh();
  h.host.querySelector('#w8-blue-copy-prompt').click();
  for(let i = 0; i < 30 && !releaseV1Ensure; i++) await new Promise(r => setTimeout(r, 5));
  // Silent switch to v2 without refresh or event
  h.setArtifact({ file: makePdfFile(PDF_V2_BYTES, 'paper-v2.pdf'), sha256: PDF_V2_SHA, revision: 'rev-2' });
  releaseV1Ensure();
  await new Promise(r => setTimeout(r, 30));
  // Clipboard must STILL hold URL_V2 from earlier, NOT overwritten with stale URL_V1!
  assert.equal(h.getClipboard().includes(URL_V1), false);
});

test('W8 BLUE selector shows local Gemini default at high effort with low..xhigh choices and preserves explicit Claude/GPT selection', async () => {
  const GEMINI_CAPS = {
    enabled: true,
    provider: 'mixed',
    execution: 'server',
    models: ['claude-opus-5-5', 'gpt-6.2-astra', 'gemini-4-neon'],
    modelProviders: {
      'claude-opus-5-5': 'anthropic',
      'gpt-6.2-astra': 'openai',
      'gemini-4-neon': 'agy-cli'
    },
    blueDefaultModel: 'gemini-4-neon',
    blueDefaultEffort: 'high',
    efforts: ['low', 'medium', 'high', 'xhigh', 'max'],
    limits: { maxUploadBytes: 33554432, maxPromptChars: 32000 },
    blueJobs: true,
    modelJobs: true
  };
  const submitted = [];
  const h = createHarness({
    routes: rec => {
      if(rec.path === '/v1/ai/capabilities') return { status: 200, body: GEMINI_CAPS };
      if(rec.path === '/v1/ai/uploads'){
        return { status: 201, body: { upload: { id: UPLOAD_UUID, sha256: PDF_V1_SHA, bytes: PDF_V1_BYTES.length, name: 'synthetic-v1.pdf' } } };
      }
      if(rec.path === '/v1/ai/jobs' && rec.method === 'POST'){
        const body = JSON.parse(rec.body);
        submitted.push(body);
        return {
          status: 200,
          body: {
            job: {
              id: 'job-gem-' + submitted.length,
              role: 'blue',
              state: 'completed',
              model: body.model,
              effort: body.effort,
              provider: body.model === 'gemini-4-neon' ? 'agy-cli' : 'openai',
              result: { status: 'ok', findings: [] }
            }
          }
        };
      }
      return { status: 404, body: {} };
    }
  });
  await h.handle.ready;

  const modelSel = h.host.querySelector('#w8-blue-hosted-model');
  const effortSel = h.host.querySelector('#w8-blue-hosted-effort');
  const groups = modelSel.children.filter(c => c.tagName === 'OPTGROUP');
  assert.deepEqual(groups.map(g => g.getAttribute('label')), ['로컬 Gemini', 'Claude', 'OpenAI']);
  assert.equal(modelSel.value, 'gemini-4-neon');
  assert.match(groups[0].children[0].textContent, /gemini-4-neon \(기본\)/);
  assert.equal(effortSel.value, 'high');
  assert.equal(effortSel.disabled, false);
  assert.deepEqual(effortSel.children.map(o => o.value), ['low', 'medium', 'high', 'xhigh']);

  // Default native BLUE launch sends gemini-4-neon + high effort.
  h.host.querySelector('#w8-blue-hosted-run').click();
  for(let i = 0; i < 40 && submitted.length < 1; i++) await new Promise(r => setTimeout(r, 10));
  assert.equal(submitted.length, 1);
  assert.equal(submitted[0].model, 'gemini-4-neon');
  assert.equal(submitted[0].effort, 'high');

  // Switching to GPT unlocks effort choices and submits explicit model + effort.
  modelSel.value = 'gpt-6.2-astra';
  modelSel.dispatchEvent(new Event('change'));
  assert.equal(effortSel.disabled, false);
  assert.equal(effortSel.children.length, 5);
  effortSel.value = 'medium';
  effortSel.dispatchEvent(new Event('change'));

  h.host.querySelector('#w8-blue-hosted-run').click();
  for(let i = 0; i < 40 && submitted.length < 2; i++) await new Promise(r => setTimeout(r, 10));
  assert.equal(submitted.length, 2);
  assert.equal(submitted[1].model, 'gpt-6.2-astra');
  assert.equal(submitted[1].effort, 'medium');

  // Switching back to local Gemini keeps the chosen effort when Gemini supports it, never max.
  modelSel.value = 'gemini-4-neon';
  modelSel.dispatchEvent(new Event('change'));
  assert.equal(effortSel.value, 'medium');
  assert.equal(effortSel.disabled, false);
  assert.deepEqual(effortSel.children.map(o => o.value), ['low', 'medium', 'high', 'xhigh']);
});

test('BLUE results: 맞음 badge and counts, verdict chips, Korean labels, evidence locate, field names, title outside <summary>', async () => {
  const located = [];
  const h = createHarness({ config: { hostedAi: { enabled: false } }, onLocate: d => located.push(d) });
  await h.handle.ready;
  const bar = () => h.host.querySelector('#w8-blue-run-filters');
  const chipTexts = () => bar().findAll(n => n.tagName === 'BUTTON').map(b => b.textContent);
  const cards = () => h.host.querySelector('#w8-blue-findings-list').findAll(n => n.tagName === 'ARTICLE');
  const clickChip = text => bar().find(n => n.tagName === 'BUTTON' && n.textContent === text).click();
  const importFindings = async findings => {
    h.host.querySelector('#w8-blue-external-answer').value = JSON.stringify({ findings });
    h.host.querySelector('#w8-blue-external-import').click();
    await new Promise(r => setTimeout(r, 30));
  };

  // #w8-blue-title lives in the header bar outside <summary>; the summary is a plain-text toggle.
  const summary = h.host.querySelector('#w8-blue-launcher-summary');
  const title = h.host.querySelector('#w8-blue-title');
  assert.equal(summary.children.length, 0);
  assert.equal(summary.textContent, '다시 검수 · 내 AI');
  assert.equal(summary.parent.id, 'w8-blue-launcher-details');
  assert.equal(title.parent.parent.id, 'w8-blue-adapter');
  assert.equal(title.getAttribute('tabindex'), '-1');
  assert.equal(h.host.querySelector('#w8-blue-adapter').getAttribute('aria-labelledby'), 'w8-blue-title');

  h.host.querySelector('#w8-blue-tab-external').click();
  // Run #1: a single verdict kind and every finding located -> no filter bar at all.
  await importFindings([
    { id: 'S-1', page: 1, findingType: 'D1', verdictLabel: '아님', quote: '10/40 (35.0%)', rationale: 'r' },
    { id: 'S-2', page: 2, findingType: 'D1', verdictLabel: '아님', quote: 'across 38 subjects.', rationale: 'r' }
  ]);
  assert.equal(bar().hidden, true);
  assert.deepEqual(chipTexts(), []);

  // Run #2: mixed verdicts with raw English tokens.
  await importFindings([
    { id: 'K-1', page: 1, locationLabel: 'Results', findingType: 'numerical_mismatch', verdictLabel: '아님', severity: '불일치', quote: '10/40 (35.0%)', rationale: 'r',
      evidence: [{ quote: 'Table 1 reports mean age 62.4 years', relation: 'contradicts' }, { quote: 'Primary endpoint p = 0.04.', relation: 'custom_token' }] },
    { id: 'K-2', page: 2, findingType: 'table_inconsistency', verdictLabel: '확인필요', quote: 'across 38 subjects.', rationale: 'r' },
    { id: 'K-3', page: 3, findingType: 'citation_error', verdictLabel: '맞음', quote: '[12]', rationale: 'r' },
    { id: 'K-4', page: 3, findingType: 'method_concern', verdictLabel: '맞음', quote: 'Subgroup benefit', rationale: 'r' }
  ]);
  assert.equal(h.handle.runs().length, 2);
  // Ticket summary counts 맞음 separately, in order 아님 · 확인필요 · 맞음.
  assert.match(h.host.querySelector('#w8-blue-verdict-sub').textContent, /^아님 1건 · 확인필요 1건 · 맞음 2건 · #2/);

  // All runs: 3 verdict kinds -> chips appear after the run choices.
  assert.equal(bar().hidden, false);
  assert.deepEqual(chipTexts().slice(-4), ['전체', '아님 (3)', '확인필요 (1)', '맞음 (2)']);
  assert.equal(cards().length, 6);
  clickChip('맞음 (2)');
  assert.deepEqual(cards().map(c => c.getAttribute('data-finding-id')), ['K-3', 'K-4']);
  assert.deepEqual(chipTexts().slice(-4), ['전체', '아님 (3)', '확인필요 (1)', '맞음 (2)'], 'chips stay while a verdict filter is active');
  assert.equal(bar().find(n => n.textContent === '맞음 (2)').getAttribute('aria-pressed'), 'true');
  const badge = cards()[0].find(n => String(n.className).startsWith('booth-edit-verdict'));
  assert.equal(badge.className, 'booth-edit-verdict ok');
  assert.equal(badge.textContent, '맞음');
  // Run #1 has one verdict kind: chips vanish and the verdict filter resets so nothing is hidden.
  clickChip(chipTexts().find(t => t.startsWith('#1 ')));
  assert.equal(chipTexts().some(t => /^(전체|아님|확인필요|맞음)( \(|$)/.test(t)), false);
  assert.equal(cards().length, 2);
  clickChip(chipTexts().find(t => t.startsWith('#2 ')));
  assert.deepEqual(chipTexts().slice(-4), ['전체', '아님 (1)', '확인필요 (1)', '맞음 (2)']);
  clickChip('확인필요 (1)');
  assert.deepEqual(cards().map(c => c.getAttribute('data-finding-id')), ['K-2']);
  clickChip('전체');
  assert.equal(cards().length, 4);

  // Korean labels for the 7 known tokens; unknown tokens and stored data stay verbatim.
  const k1 = cards().find(c => c.getAttribute('data-finding-id') === 'K-1');
  const head = k1.find(n => String(n.className).includes('w8-finding-head')).textContent;
  assert.match(head, /수치 불일치/);
  assert.doesNotMatch(head, /numerical_mismatch|아님/, 'raw token and duplicate verdict stay out of the title');
  assert.doesNotMatch(cards().find(c => c.getAttribute('data-finding-id') === 'K-3').find(n => String(n.className).includes('w8-finding-head')).textContent, /맞음/);
  assert.ok(k1.find(n => n.tagName === 'P' && n.textContent === '모순'));
  assert.ok(k1.find(n => n.tagName === 'P' && n.textContent === 'custom_token'));
  const stored = h.handle.runs()[1].findings[0];
  assert.equal(stored.findingType, 'numerical_mismatch');
  assert.equal(stored.evidence[0].relation, 'contradicts');

  // Each evidence quote gets its own 원문에서 보기 that locates that quote.
  const locateButtons = k1.findAll(n => n.tagName === 'BUTTON' && n.textContent === '원문에서 보기');
  assert.equal(locateButtons.length, 3, 'two evidence buttons plus the finding button');
  const action = locateButtons[0].parent;
  assert.equal(action.parent, k1);
  assert.equal(k1.children[k1.children.indexOf(action) - 1].tagName, 'BLOCKQUOTE');
  assert.ok(hasClass(action, 'w8-finding-actions'));
  locateButtons[0].click();
  assert.deepEqual({ ...located.at(-1) }, { quote: '10/40 (35.0%)', page: 1, pageIndex: 0, label: 'Results' });
  locateButtons[1].click();
  assert.equal(located.at(-1).quote, 'Table 1 reports mean age 62.4 years');
  assert.ok(Number.isInteger(located.at(-1).pageIndex));
  assert.equal(located.at(-1).label, 'Results');
  assert.equal(located.at(-1).pageIndex, 0);
  locateButtons[2].click();
  assert.deepEqual({ ...located.at(-1) }, { quote: 'Primary endpoint p = 0.04.', page: 1, pageIndex: 0, label: 'Results' });

  // Dynamic fields carry deterministic names (no id) and the simplified page label.
  const runId = h.handle.runs()[1].id;
  const locFields = k1.findAll(n => n.tagName === 'INPUT' || n.tagName === 'SELECT');
  assert.deepEqual(locFields.map(n => n.name), ['loc-page-' + runId + '-0', 'loc-label-' + runId + '-0', 'loc-seg-' + runId + '-0'].slice(0, locFields.length));
  assert.ok(locFields.length >= 2);
  assert.ok(locFields.every(n => !n.id));
  assert.equal(locFields[0].placeholder, '쪽 번호 (1부터)');
  assert.ok(k1.find(n => n.tagName === 'LABEL' && n.textContent.startsWith('쪽 번호 (1부터)')));
  assert.equal(k1.textContent.includes('물리 페이지'), false);
  const runInputs = h.host.querySelector('#w8-blue-runs-list').findAll(n => n.tagName === 'INPUT').map(n => n.name);
  assert.deepEqual(runInputs, ['run-model-2', 'run-cond-2'], 'run #2 is the active run filter');
  assert.equal(h.host.querySelector('#w8-blue-prompt-text').rows, 7);
});

function savedBlueRuns(...runs){
  const schema = W8Blue.RUNS_STORE_KEY;
  return makeStorage({ [schema]: JSON.stringify({ schema,
    runs: runs.map((findings, i) => ({ id: 'run-' + i, fileHash: PDF_V1_SHA, findings }))
  }) });
}

const buttonNamed = (root, text) => root.find(n => n.tagName === 'BUTTON' && n.textContent === text);
const hasClass = (node, name) => node.className.split(/\s+/).includes(name);

test('without a quote, the main locate button stays after the rationale and outside evidence', async () => {
  const ls = savedBlueRuns([
    { id: 'page', pageIndex: 0, rationale: 'Check this page', evidence: [{ quote: 'Evidence' }] },
    { id: 'label', locationLabel: 'Appendix' }
  ]);
  const { handle, host } = createHarness({ ls, config: { hostedAi: { enabled: false } } });
  await handle.ready;
  const [page, label] = host.querySelector('#w8-blue-findings-list').children;
  const row = buttonNamed(page, '원문에서 보기').parent;
  const index = page.children.indexOf(row);
  assert.equal(page.children[index - 1].textContent, 'Check this page');
  assert.ok(hasClass(page.children[index + 1], 'booth-edit-evidence'));
  assert.equal(buttonNamed(label, '원문에서 보기').parent.parent, label);
});

test('hosted trust metadata survives reload, while older runs retain their original metadata', async () => {
  const ls = savedBlueRuns([{ id: 'legacy', pageIndex: 0, quote: 'old quote' }]);
  const config = { hostedAi: { enabled: false } };
  const h = createHarness({ ls, config });
  await h.handle.ready;
  const summary = { schema: 'falsify.blue-defect-sensor.v1', tier: 'P0', signalCount: 3,
    byFamily: { D1: 2, D2: 1 }, truncated: true };
  const before = new Promise(resolve => h.doc.addEventListener('falsify:w8-runs-change', resolve, { once: true }));
  h.doc.dispatchEvent(new CustomEvent('falsify:hosted-blue-result', { detail: { fileHash: PDF_V1_SHA,
    job: { id: 'trust', role: 'blue', state: 'completed', createdAt: '2026-01-01', result: {
      findings: ['exact', 'normalized', 'unverified', 'unexpected'].map((quoteStatus, i) => ({ ...FIVE_FINDINGS[i], quoteStatus })),
      sensorSummary: { ...summary, privatePrompt: 'PRIVATE_FIXTURE_PROMPT',
        byFamily: { ...summary.byFamily, D3: -1, D5: 1.5, misc: 99 } },
      prompt: 'PRIVATE_FIXTURE_PROMPT', coverage: { resultCoverage: { rejected: 4 } }
    } }
  } }));
  await before;
  const raw = ls.getItem(W8Blue.RUNS_STORE_KEY);
  const run = JSON.parse(raw).runs[1];
  assert.deepEqual(run.sensorSummary, summary);
  assert.deepEqual(run.findings.map(f => f.quoteStatus), ['exact', 'normalized', 'unverified', '']);
  assert.equal(run.raw, undefined);
  assert.ok(!raw.includes('PRIVATE_FIXTURE_PROMPT'));
  h.handle.destroy();

  const reload = createHarness({ ls, config });
  await reload.handle.ready;
  const { host } = reload;
  const panel = host.querySelector('#w8-blue-results');
  const list = host.querySelector('#w8-blue-findings-list');
  const sensor = panel.find(n => hasClass(n, 'w8-blue-sensor-box'));
  assert.equal(sensor.tagName, 'DETAILS');
  assert.equal(sensor.children[0].textContent, 'Layer-0 자동 점검 (신호 3건)');
  assert.equal(sensor.children[1].textContent, 'D1 2건 · D2 1건');
  assert.ok(!list.find(n => n === sensor));
  assert.deepEqual(list.findAll(n => hasClass(n, 'w8-blue-trust-tag')).map(n => n.textContent),
    ['원문 일치', '원문 일치', '인용 미검증']);
  assert.match(host.querySelector('#w8-blue-runs-list').textContent, /제외 4건/);
  panel.find(n => n.tagName === 'BUTTON' && n.textContent.startsWith('#1 ')).click();
  assert.ok(!panel.find(n => hasClass(n, 'w8-blue-sensor-box') || hasClass(n, 'w8-blue-trust-tag')));
  assert.equal(list.children.length, 1);

  const updated = JSON.parse(raw);
  updated.runs[1].sensorSummary = { ...summary, signalCount: 0, byFamily: {} };
  ls.setItem(W8Blue.RUNS_STORE_KEY, JSON.stringify(updated));
  buttonNamed(panel, '전체 실행 (2)').click();
  assert.ok(!panel.find(n => hasClass(n, 'w8-blue-sensor-box')));
});

test('hosted completion scrolls to the latest ticket and preserves all ten comparison cards or a single run', async () => {
  let jobs = 0;
  const h = createHarness({ ls: savedBlueRuns(FIVE_FINDINGS), routes: rec => {
    if(rec.path === '/v1/ai/capabilities') return { status: 200, body: CAPS };
    if(rec.path === '/v1/ai/uploads') return { status: 200, body: { upload: { id: UPLOAD_UUID, sha256: PDF_V1_SHA, bytes: PDF_V1_BYTES.length } } };
    if(rec.path === '/v1/ai/jobs') return { status: 200, body: { job: { id: 'job-' + ++jobs, state: 'completed', role: 'blue',
      result: { status: 'ok', findings: FIVE_FINDINGS } } } };
    return { status: 404 };
  } });
  await h.handle.ready;
  const q = id => h.host.querySelector('#w8-blue-' + id);
  const scrolls = [];
  q('ticket-section').scrollIntoView = opts => scrolls.push({ ...opts });
  for(const n of [2, 3]){
    const saved = new Promise(resolve => h.doc.addEventListener('falsify:w8-runs-change', resolve, { once: true }));
    q('hosted-run').click();
    await saved;
    await tick(0);
    assert.equal(q('ticket-code').textContent, '#' + n);
    assert.equal(q('findings-list').children.length, n === 2 ? 10 : 5);
    assert.equal(scrolls.length, n - 1);
    assert.deepEqual(scrolls.at(-1), { behavior: 'smooth', block: 'start' });
    q('run-filters').find(node => node.tagName === 'BUTTON' && node.textContent.startsWith('#1 ')).click();
  }
});

test('hosted progress omits generic phases, translates review and reread, and retains new phases', async () => {
  for(const [phase, suffix] of [['queued', ''], ['running', ''], ['reviewing', ' · 1차 원문 검토 중'], ['reread', ' · 심층 재독 중'], ['future', ' · future']]){
    const schema = W8Blue.PENDING_STORE_KEY;
    const jobs = [{ id: 'pending', jobId: 'checking', fileHash: PDF_V1_SHA, apiBase: 'https://api.falsify.test' }];
    const ls = makeStorage({ [schema]: JSON.stringify({ schema, jobs }) });
    const state = phase === 'queued' ? 'queued' : 'running';
    const h = createHarness({ ls, routes: rec => rec.path === '/v1/ai/capabilities' ? { status: 200, body: CAPS }
      : { status: 200, body: { job: { id: 'checking', role: 'blue', state, progress: { phase } } } } });
    await h.handle.ready;
    assert.equal(h.host.querySelector('#w8-blue-hosted-status').textContent, '내장 BLUE ' + (state === 'queued' ? '대기 중' : '검수 중') + suffix);
    h.handle.destroy();
  }
});

test('verifying progress appears on the hosted status and the active ticket', async () => {
  const schema = 'falsify.w8-blue.pending.v1';
  const pending = { id: 'pending', jobId: 'checking', fileHash: PDF_V1_SHA, apiBase: 'https://api.falsify.test' };
  const ls = makeStorage({ [schema]: JSON.stringify({ schema, jobs: [pending] }) });
  const h = createHarness({ ls, routes: rec => {
    if(rec.path === '/v1/ai/capabilities') return { status: 200, body: CAPS };
    if(rec.path === '/v1/ai/jobs/checking') return { status: 200, body: { job: { id: 'checking', role: 'blue',
      state: 'running', progress: { phase: 'verifying', completedCalls: 1, requiredCalls: 2 } } } };
    return { status: 404 };
  } });
  await h.handle.ready;
  assert.match(h.host.querySelector('#w8-blue-hosted-status').textContent, /호출 1\/2 · 2차 자체 검증 중/);
  assert.equal(h.host.querySelector('#w8-blue-ticket-state').textContent, '2차 자체 검증 중');
  h.handle.destroy();
});

test('oracle summary keeps only five fields and displays zero signals, timeout and pass metadata on reload', async () => {
  const config = { hostedAi: { enabled: false } };
  const { doc, ls, handle } = createHarness({ config });
  await handle.ready;
  const oracle = { enabled: true, checkedRefs: 7, mismatches: 0, retracted: 0, partialTimeout: true };
  async function record(id, sensorSummary, coverage, findings){
    const saved = new Promise(resolve => doc.addEventListener('falsify:w8-runs-change', resolve, { once: true }));
    doc.dispatchEvent(new CustomEvent('falsify:hosted-blue-result', { detail: { fileHash: PDF_V1_SHA,
      job: { id, role: 'blue', state: 'completed', createdAt: '2026-01-0' + id, result: { findings, sensorSummary, coverage } }
    } }));
    await saved;
  }
  await record('1', { signalCount: 1, byFamily: { 'D4-2': 1 }, oracle: { enabled: false } },
    { verifyPass: { applied: false, pass1Count: 1, pass2Count: 0 }, visual: { attached: 0, skippedReason: 'provider_text_only' } }, [FIVE_FINDINGS[0]]);
  await record('2', { signalCount: 0, byFamily: {}, oracle: { ...oracle, raw: 'PRIVATE_LOOKUP', retracted: -3 } },
    { verifyPass: { applied: true, pass1Count: 2, pass2Count: 0 }, visual: { attached: 3 },
      teamUp: { applied: true, heterogeneous: true, failedRoles: ['reviewer'] },
      codeVerify: { confirmed: 2, consistent: 3, errors: 0 } }, []);
  const [first, second] = JSON.parse(ls.getItem(W8Blue.RUNS_STORE_KEY)).runs;
  assert.deepEqual(first.sensorSummary.byFamily, { 'D4-2': 1 });
  assert.equal('oracle' in first.sensorSummary, false);
  assert.deepEqual(second.sensorSummary.oracle, oracle);
  handle.destroy();
  const reload = createHarness({ ls, config });
  await reload.handle.ready;
  const { host } = reload;
  const card = () => host.find(n => hasClass(n, 'w8-blue-sensor-box'));
  const meta = host.querySelector('#w8-blue-verdict-meta');
  assert.equal(card().open, true);
  assert.match(card().textContent, /신호 0건.*외부 조회 7편.*불일치 0건.*철회 0건.*일부 시간 초과/);
  assert.match(meta.textContent, /2차 검증 후 0건 · 이미지 3장 함께 검토/);
  assert.match(meta.textContent, /팀업 적용 .*이종 모델.*역할 실패 1건.*수치 검증.*확인 2.*일치 3.*오류 0/);
  assert.match(meta.textContent, /^1차 2건 → 2차 검증 후 0건/);
  host.find(n => n.tagName === 'BUTTON' && n.textContent.startsWith('#1 ')).click();
  assert.match(card().textContent, /D4-2 1건/);
  assert.match(meta.textContent, /1차 결과 1건 · 텍스트 전용 모델/);
});

test('vector charts alone open the sensor card and hosted counts survive only as positive integers', async () => {
  const { doc, host, ls, handle } = createHarness({ config: { hostedAi: { enabled: false } } });
  await handle.ready;
  const card = () => host.find(n => hasClass(n, 'w8-blue-sensor-box'));
  const meta = host.querySelector('#w8-blue-verdict-meta');
  async function record(id, summary, visual){
    const saved = new Promise(resolve => doc.addEventListener('falsify:w8-runs-change', resolve, { once: true }));
    doc.dispatchEvent(new CustomEvent('falsify:hosted-blue-result', { detail: { fileHash: PDF_V1_SHA,
      job: { id, role: 'blue', state: 'completed', createdAt: '2026-01-0' + id,
        result: { findings: [], sensorSummary: { signalCount: 0, ...summary }, coverage: { visual } } }
    } }));
    await saved;
    return JSON.parse(ls.getItem(W8Blue.RUNS_STORE_KEY)).runs.at(-1).sensorSummary;
  }
  const charts = await record('1', { vectorCharts: 4 }, { attached: 3, highDpi: 2, panelCrops: 1 });
  assert.equal(charts.vectorCharts, 4);
  assert.equal(card().open, true);
  assert.match(card().textContent, /신호 0건.*벡터 차트 4/);
  assert.match(meta.textContent, /이미지 3장 함께 검토 \(고해상도 2 · 패널 1\)/);
  const oracle = { enabled: true, rwSnapshotHits: 2, claimGroundings: 5, fullTextGrounded: 3 };
  const summary = await record('2', { oracle }, { attached: 1, highDpi: 0, panelCrops: 0 });
  assert.deepEqual(summary.oracle, { ...oracle, checkedRefs: 0, mismatches: 0, retracted: 0, partialTimeout: false });
  assert.match(card().textContent, /Retraction Watch 2.*인용 근거 5.*원문 근거 3/);
  assert.doesNotMatch(meta.textContent, /고해상도|패널/);
  const bad = await record('3', { vectorCharts: '2', oracle: {
    enabled: true, rwSnapshotHits: true, claimGroundings: -1, fullTextGrounded: 1.5 } }, {});
  assert.equal('vectorCharts' in bad, false);
  assert.equal(Object.keys(bad.oracle).length, 5);
  handle.destroy();
});

test('verification totals show changes including zero and fall back to the finding count', async () => {
  const schema = W8Blue.RUNS_STORE_KEY;
  const runs = [[0, 0], [0, 1], [2, undefined], [undefined, 1]].map(([pass1Count, pass2Count], i) => ({
    id: 'verify-' + i, fileHash: PDF_V1_SHA, findings: i ? [FIVE_FINDINGS[0]] : [],
    coverage: { verifyPass: { applied: true, pass1Count, pass2Count } }
  }));
  const ls = makeStorage({ [schema]: JSON.stringify({ schema, runs }) });
  const { host, handle } = createHarness({ ls, config: { hostedAi: { enabled: false } } });
  await handle.ready;
  const expected = ['2차 검증 후 0건', '1차 0건 → 2차 검증 후 1건', '1차 2건 → 2차 검증 후 1건', '2차 검증 후 1건'];
  expected.forEach((label, i) => {
    host.find(n => n.tagName === 'BUTTON' && n.textContent.startsWith('#' + (i + 1) + ' ')).click();
    assert.equal(host.querySelector('#w8-blue-verdict-meta').textContent.split(' · ')[0], label);
  });
});

test('type and severity chips use unfiltered counts, intersect with conditions and reset on run changes', async () => {
  const severity = '결론이 바뀌는 불일치';
  const one = { id: 'a', quote: 'shared', pageIndex: 0, findingType: 'D1', verdictLabel: '아님' };
  const ls = savedBlueRuns([one], [
    { ...one, id: 'b', severity },
    { ...one, id: 'c', quote: 'different', findingType: 'numerical_mismatch', severity, verdictLabel: '맞음' },
    { id: 'd', findingType: '수치 불일치', pageIndex: null, verdictLabel: '확인필요' },
    { id: 'e', findingType: '  ', pageIndex: 1, verdictLabel: '아님' }
  ], []);
  const { host, handle } = createHarness({ ls, config: { hostedAi: { enabled: false } } });
  await handle.ready;
  const bar = host.querySelector('#w8-blue-run-filters');
  const list = host.querySelector('#w8-blue-findings-list');
  const click = text => buttonNamed(bar, text).click();
  const labels = () => bar.findAll(n => n.tagName === 'BUTTON').map(n => n.textContent);
  assert.deepEqual(bar.children.map(n => n.getAttribute('aria-label')), ['실행', '유형', '필터']);
  assert.deepEqual(labels().slice(4), ['D1 (2)', '수치 불일치 (2)', '위치 미지정만 (1)', '합의만 (2)', severity + '만 (2)', '전체', '아님 (3)', '확인필요 (1)', '맞음 (1)']);
  click('수치 불일치 (2)');
  assert.equal(list.children.length, 2);
  click(severity + '만 (2)');
  assert.equal(list.children[0].getAttribute('data-finding-id'), 'c');
  assert.deepEqual(labels().slice(-3), ['아님 (0)', '확인필요 (0)', '맞음 (1)']);
  click('위치 미지정만 (1)');
  assert.equal(list.textContent, '선택한 필터 조건에 맞는 지적이 없습니다.');
  click('위치 미지정만 (1)');
  click('수치 불일치 (2)');
  click('합의만 (2)');
  assert.deepEqual(list.children.map(n => n.getAttribute('data-finding-id')), ['b']);
  click('합의만 (2)');
  click('수치 불일치 (2)');
  click(labels().find(t => t.startsWith('#1 ')));
  assert.equal(list.children[0].getAttribute('data-finding-id'), 'a');
  assert.deepEqual(bar.children.map(n => n.getAttribute('aria-label')), ['실행', '필터']);
  click('전체 실행 (3)');
  assert.equal(list.children.length, 6);
});

test('consensus requires a folded quote, page and verdict shared by distinct runs', async () => {
  const finding = (id, quote, pageIndex = 0, verdictLabel = '아님') => ({ id, quote, pageIndex, verdictLabel });
  const ls = savedBlueRuns([
    finding('a', '  Some  CAFÉ '), finding('dup1', 'single run'), finding('dup2', 'single run'),
    finding('opp1', 'opposite'), finding('blank1', ' '), finding('noPage1', 'same', null)
  ], [
    finding('b', 'some cafe\u0301'), finding('opp2', 'opposite', 0, '확인필요'), finding('otherPage', 'some café', 2),
    finding('blank2', ''), finding('noPage2', 'same', null)
  ]);
  const h = createHarness({ ls, config: { hostedAi: { enabled: false } } });
  await h.handle.ready;
  h.sandbox.FalsifyW8Matcher = require('../dist/w8-matcher.js');
  await h.handle.refresh();
  const bar = h.host.querySelector('#w8-blue-run-filters');
  assert.deepEqual(bar.children.map(n => n.getAttribute('aria-label')), ['실행', '필터']);
  const list = h.host.querySelector('#w8-blue-findings-list');
  assert.equal(list.findAll(n => hasClass(n, 'is-compact')).length, 0);
  const badges = list.findAll(n => hasClass(n, 'consensus'));
  assert.deepEqual(badges.map(n => n.textContent), ['합의 (2개 실행)', '합의 (2개 실행)']);
  buttonNamed(bar, '합의만 (2)').click();
  assert.deepEqual(list.children.map(n => n.getAttribute('data-finding-id')), ['a', 'b']);
  buttonNamed(bar, '위치 미지정만 (2)').click();
  assert.equal(list.textContent, '선택한 필터 조건에 맞는 지적이 없습니다.');
});

test('filtered findings drive the stepper, keyboard, compact mode and bidirectional page events', async () => {
  const ls = savedBlueRuns([], [
    { id: 'one', pageIndex: 0, verdictLabel: '아님' }, { id: 'two', pageIndex: 0, verdictLabel: '아님' },
    { id: 'five', pageIndex: 4, verdictLabel: '아님' }, { id: 'missing', pageIndex: null, verdictLabel: '확인필요' }
  ]);
  const h = createHarness({ ls, config: { hostedAi: { enabled: false } } });
  h.doc.body.id = 'w8-review';
  const counts = [], located = [];
  h.doc.addEventListener('falsify:blue-page-counts', e => counts.push({ ...e.detail.countsByPage }));
  h.doc.addEventListener('falsify:blue-locate', e => located.push(e.detail.page));
  await h.handle.ready;
  const list = h.host.querySelector('#w8-blue-findings-list');
  const details = h.host.querySelector('#w8-blue-findings-details');
  const bar = h.host.querySelector('#w8-blue-run-filters');
  const active = () => list.find(n => hasClass(n, 'is-active'));
  const stepper = () => details.find(n => hasClass(n, 'w8-blue-stepper'));
  const key = (letter, target = h.doc.body, props = {}) => {
    const event = Object.assign(new Event('keydown', { cancelable: true }), { key: letter, ...props });
    Object.defineProperty(event, 'target', { value: target });
    h.doc.dispatchEvent(event);
    return event.defaultPrevented;
  };
  assert.deepEqual(counts.at(-1), { 1: 2, 5: 1 });
  assert.equal(list.children.length, 5);
  bar.find(n => n.tagName === 'BUTTON' && n.textContent.startsWith('#1 ')).click();
  assert.deepEqual(counts.at(-1), {});
  assert.equal(stepper(), null);
  buttonNamed(bar, '전체 실행 (2)').click();
  assert.equal(stepper().children[1].textContent, '0 / 4');
  buttonNamed(stepper(), '다음 →').click();
  assert.equal(active().getAttribute('data-finding-key'), 'run-1:0');
  assert.equal(stepper().children[1].textContent, '1 / 4');
  buttonNamed(stepper(), '← 이전').click();
  assert.equal(active().getAttribute('data-finding-id'), 'missing');
  assert.equal(key('J'), true);
  assert.equal(key('j'), true);
  assert.equal(key('K'), true);
  assert.deepEqual(located, [1, undefined, 1, 1, 1]);
  for(const tag of ['input', 'textarea', 'select']) assert.equal(key('j', h.doc.createElement(tag)), false);
  const editable = h.doc.createElement('div'), child = h.doc.createElement('span');
  editable.setAttribute('contenteditable', 'true');
  editable.append(child);
  assert.equal(key('k', child), false);
  for(const modifier of ['ctrlKey', 'altKey', 'metaKey']) assert.equal(key('k', h.doc.body, { [modifier]: true }), false);
  h.doc.body.hidden = true;
  assert.equal(key('j'), false);
  h.doc.body.hidden = false;
  assert.equal(active().getAttribute('data-finding-id'), 'one');

  buttonNamed(stepper(), '간략히 보기').click();
  assert.equal(buttonNamed(stepper(), '자세히 보기').getAttribute('aria-pressed'), 'true');
  assert.ok(list.children.every(card => hasClass(card, 'is-compact')));
  buttonNamed(stepper(), '자세히 보기').click();
  assert.ok(list.children.every(card => !hasClass(card, 'is-compact')));
  details.open = false;
  h.doc.dispatchEvent(new CustomEvent('falsify:blue-page-select', { detail: { page: 5 } }));
  assert.equal(active().getAttribute('data-finding-id'), 'five');
  assert.equal(active().scrollBlock, 'nearest');
  assert.equal(details.open, true);
  assert.equal(stepper().children[1].textContent, '3 / 4');
  assert.equal(located.length, 5);

  buttonNamed(bar, '위치 미지정만 (1)').click();
  assert.equal(stepper(), null);
  assert.equal(key('j'), false);
  buttonNamed(bar, '아님 (0)').click();
  assert.equal(buttonNamed(bar, '아님 (0)').getAttribute('aria-pressed'), 'true');
  assert.equal(list.textContent, '선택한 필터 조건에 맞는 지적이 없습니다.');
  assert.deepEqual(counts.at(-1), {});
  h.setArtifact(null);
  const priorCount = counts.length;
  await h.handle.refresh();
  assert.ok(counts.length > priorCount);
  assert.deepEqual(counts.at(-1), {});
});

test('grading evidence offers 원문에서 보기 and grading controls carry deterministic names', async () => {
  const gradingSource = await readFile(fileURLToPath(new URL('../dist/w8-grading.js', import.meta.url)), 'utf8');
  const doc = makeDoc();
  const ls = makeStorage();
  class OptionEl extends El {
    constructor(text, value){ super('option', doc); this.textContent = text; this.value = value; }
  }
  El.prototype.add = function(option){ this.append(option); };
  const sandbox = { CustomEvent, Event, document: doc, localStorage: ls, Option: OptionEl };
  sandbox.window = sandbox;
  vm.runInNewContext(gradingSource, sandbox, { filename: 'w8-grading.js' });
  const run = { id: 'run-g', fileHash: PDF_V1_SHA, status: 'ok', findings: [
    { id: 'F1', pageIndex: 2, locationLabel: 'Table 1', quote: 'mean age 62.4 years', rationale: 'r' },
    { id: 'F2', pageIndex: null, quote: '', rationale: 'unlocated, no quote' }
  ] };
  sandbox.FalsifyW8Grading.capture(PDF_V1_SHA, [{ id: 'e1', pageIndex: 2, originalText: '62.4', newText: '64.2' }]);
  const saved = JSON.parse(ls.getItem('falsify.w8.grading.' + PDF_V1_SHA));
  saved.decisions[JSON.stringify(['run-g', 'e1'])] = { links: ['F1', 'F2'] };
  ls.setItem('falsify.w8.grading.' + PDF_V1_SHA, JSON.stringify(saved));
  const host = new El('div', doc);
  sandbox.FalsifyW8Grading.renderCards(host, run, ls);
  const boxes = host.findAll(n => n.className === 'booth-edit-evidence');
  assert.equal(boxes.length, 2);
  assert.equal(boxes[1].find(n => n.tagName === 'BUTTON'), null, 'no quote and no page -> no locate button');
  const seen = [];
  doc.addEventListener('falsify:blue-locate', e => seen.push(e.detail));
  boxes[0].find(n => n.tagName === 'BUTTON' && n.textContent === '원문에서 보기').click();
  assert.deepEqual(seen.map(d => ({ ...d })), [{ quote: 'mean age 62.4 years', pageIndex: 2, page: 3, label: 'Table 1' }]);
  assert.equal(host.find(n => n.tagName === 'SELECT').name, 'grade-verdict-0');
  assert.deepEqual(host.findAll(n => n.tagName === 'INPUT').map(n => n.name), ['grade-link-0-0', 'grade-link-0-1']);
  delete El.prototype.add;
});

test('Confluence weekly BLUE harnesses appear sorted in selector, stay memory-only, and clear on disconnect', async () => {
  const ls = makeStorage();
  let connected = false;
  const listCalls = [];
  const getCalls = [];
  const promptBodies = {
    att3: 'SYNTHETIC_W3_HARNESS_BODY',
    att8: 'SYNTHETIC_W8_HARNESS_BODY',
    att10: 'SYNTHETIC_W10_HARNESS_BODY'
  };
  const team = {
    isConnected: () => connected,
    restoreSession: async () => null,
    status: () => ({ connected, authBase: 'https://team.falsify.test' }),
    listBluePrompts: async opts => {
      listCalls.push(opts);
      return {
        items: [
          { attachmentId: 'att10', title: '10주차 BLUE 하네스 · 확장.txt', label: '10주차 BLUE 하네스 · 확장' },
          { attachmentId: 'att8', title: '8주차 BLUE 하네스 · 공통 v6.txt', label: '8주차 BLUE 하네스 · 공통 v6' },
          { attachmentId: 'att3', title: '3주차 BLUE 하네스 · 기본 판정.txt', label: '3주차 BLUE 하네스 · 기본 판정' }
        ],
        nextCursor: null
      };
    },
    getBluePrompt: async (id, opts) => {
      getCalls.push({ id, opts });
      return { attachmentId: id, title: id + '.txt', text: promptBodies[id] };
    }
  };
  const paperSync = {
    ready: Promise.resolve(),
    state: () => ({ connected, syncBase: 'https://team.falsify.test' })
  };

  const h = createHarness({ ls, config: { hostedAi: { enabled: false } }, team, paperSync });
  await h.handle.ready;

  // Disconnected initially -> hint shown, no weekly options yet, zero list calls
  assert.equal(listCalls.length, 0);
  assert.equal(h.host.querySelector('#w8-blue-team-prompt-hint').hidden, false);
  const sel = h.host.querySelector('#w8-blue-prompt-select');
  assert.equal(sel.find(n => n.tagName === 'OPTGROUP' && n.getAttribute('label') === '주차별 BLUE 하네스'), null);

  // Confluence connects -> weekly options load in natural week order (3, 8, 10)
  connected = true;
  h.doc.dispatchEvent(new CustomEvent('falsify:w8-paper-sync', { detail: { status: 'connected' } }));
  await tick(30);
  assert.equal(listCalls.length, 1);
  assert.equal(listCalls[0].base, 'https://team.falsify.test');
  assert.equal(h.host.querySelector('#w8-blue-team-prompt-hint').hidden, true);
  const group = sel.find(n => n.tagName === 'OPTGROUP' && n.getAttribute('label') === '주차별 BLUE 하네스');
  assert.ok(group);
  assert.deepEqual(group.children.map(o => o.textContent), [
    '3주차 BLUE 하네스 · 기본 판정',
    '8주차 BLUE 하네스 · 공통 v6',
    '10주차 BLUE 하네스 · 확장'
  ]);

  // Select 8주차 -> loads body + condition into memory only, never touches localStorage
  sel.value = 'team-prompt:att8';
  sel.dispatchEvent(new Event('change'));
  await tick(30);
  assert.equal(getCalls.length, 1);
  assert.equal(getCalls[0].id, 'att8');
  assert.equal(h.host.querySelector('#w8-blue-prompt-text').value, 'SYNTHETIC_W8_HARNESS_BODY');
  assert.equal(h.host.querySelector('#w8-blue-condition').value, '8주차 BLUE 하네스 · 공통 v6');
  assert.equal(h.host.querySelector('#w8-blue-prompt-save').disabled, true);
  assert.match(h.host.querySelector('#w8-blue-prompt-feedback').textContent, /8주차 BLUE 하네스 · 공통 v6/);

  // Editing loaded weekly prompt keeps team-prompt source & never writes to localStorage
  typeInto(h.host.querySelector('#w8-blue-prompt-text'), 'SYNTHETIC_W8_HARNESS_BODY tweaked');
  assert.equal(sel.value, 'team-prompt:att8');
  assert.equal(JSON.stringify([...ls.map.entries()]).includes('SYNTHETIC_W8_HARNESS_BODY'), false);

  // Copy for external AI includes weekly prompt verbatim without default JSON format appended
  h.host.querySelector('#w8-blue-tab-external').click();
  h.host.querySelector('#w8-blue-copy-prompt').click();
  await tick(30);
  assert.ok(h.getClipboard().includes('SYNTHETIC_W8_HARNESS_BODY tweaked'));
  assert.doesNotMatch(h.getClipboard(), /"verdictLabel": "아님"/);

  // Confluence disconnects -> clears options and wipes private prompt back to P0
  connected = false;
  h.doc.dispatchEvent(new CustomEvent('falsify:w8-paper-sync', { detail: { status: 'disconnected' } }));
  await tick(20);
  assert.equal(sel.find(n => n.tagName === 'OPTGROUP' && n.getAttribute('label') === '주차별 BLUE 하네스'), null);
  assert.equal(sel.value, 'preset:p0');
  assert.equal(h.host.querySelector('#w8-blue-prompt-text').value.includes('SYNTHETIC_W8_HARNESS_BODY'), false);
  assert.equal(h.host.querySelector('#w8-blue-team-prompt-hint').hidden, false);
});

test('W<N> and N주차 BLUE harness labels sort together by week number', async () => {
  let connected = false;
  const labels = ['W10 BLUE 하네스', 'W3 BLUE 하네스', 'W6 BLUE 하네스', '9주차 BLUE 하네스'];
  const team = {
    isConnected: () => connected,
    restoreSession: async () => null,
    status: () => ({ connected, authBase: 'https://team.falsify.test' }),
    listBluePrompts: async () => ({
      items: labels.map((label, i) => ({ attachmentId: 'att' + (i + 1), title: label + '.txt', label })),
      nextCursor: null
    }),
    getBluePrompt: async id => ({ attachmentId: id, title: id + '.txt', text: 'SYNTHETIC_BODY' })
  };
  const paperSync = { ready: Promise.resolve(), state: () => ({ connected, syncBase: 'https://team.falsify.test' }) };
  const h = createHarness({ ls: makeStorage(), config: { hostedAi: { enabled: false } }, team, paperSync });
  await h.handle.ready;

  connected = true;
  h.doc.dispatchEvent(new CustomEvent('falsify:w8-paper-sync', { detail: { status: 'connected' } }));
  await tick(30);
  const group = h.host.querySelector('#w8-blue-prompt-select').find(n => n.tagName === 'OPTGROUP' && n.getAttribute('label') === '주차별 BLUE 하네스');
  assert.ok(group);
  assert.deepEqual(group.children.map(o => o.textContent), ['W3 BLUE 하네스', 'W6 BLUE 하네스', '9주차 BLUE 하네스', 'W10 BLUE 하네스']);
});

for(const stage of ['submit', 'poll', 'refresh', 'cancel']){
  test('switching papers during ' + stage + ' preserves A completion and B submission ownership', async () => {
    const a = Promise.withResolvers(), b = Promise.withResolvers();
    const complete = id => ({ status: 200, body: { job: { id, state: 'completed', role: 'blue',
      result: { status: 'ok', findings: FIVE_FINDINGS } } } });
    let poll, posts = 0;
    const h = createHarness({
      setTimeout(fn, ms){
        const timer = setTimeout(fn, 60000);
        if(ms === 1200) poll = () => { clearTimeout(timer); fn(); };
        return timer;
      },
      routes(rec){
        if(rec.path === '/v1/ai/capabilities') return { status: 200, body: CAPS };
        if(rec.path === '/v1/ai/uploads'){
          const sha256 = createHash('sha256').update(rec.body).digest('hex');
          return { status: 200, body: { upload: { id: 'upload-' + sha256, sha256 } } };
        }
        if(rec.path === '/v1/ai/jobs'){
          if(++posts === 2) return b.promise;
          return stage === 'submit' ? a.promise : { status: 202, body: { job: { id: 'job-A', state: 'running' } } };
        }
        if(rec.path === '/v1/ai/jobs/job-A' + (stage === 'cancel' ? '/cancel' : '')) return a.promise;
        return { status: 404 };
      }
    });
    await h.handle.ready;
    const q = id => h.host.querySelector('#w8-blue-hosted-' + id);
    q('run').click();
    if(stage === 'submit') await waitFor(() => posts === 1, 'A submitted');
    else {
      await waitFor(() => poll && !h.handle.state().busy, 'A running');
      if(stage === 'poll') poll();
      else q(stage).click();
      await waitFor(() => h.calls.at(-1).path.includes('/job-A'), 'A request sent');
    }
    h.setArtifact({ file: makePdfFile(PDF_V2_BYTES, 'B.pdf'), sha256: PDF_V2_SHA, revision: 'rev-2' });
    await h.handle.refresh();
    assert.equal(q('run').disabled, false);
    assert.equal(h.handle.state().activeJobId, '');
    q('run').click();
    await waitFor(() => posts === 2, 'B submitted');
    const status = q('status').textContent;
    a.resolve(complete('job-A'));
    await waitFor(() => h.handle.runs(PDF_V1_SHA).length === 1, 'A completed');
    assert.equal(h.handle.state().busy, 'submit');
    assert.equal(h.handle.state().activeJobId, '');
    assert.equal(h.handle.state().runCount, 0);
    assert.equal(q('status').textContent, status);
    assert.equal(q('error').textContent, '');
    assert.deepEqual(JSON.parse(h.ls.getItem('falsify.w8-blue.pending.v1')).jobs.map(j => j.fileHash), [PDF_V2_SHA]);
    b.resolve(complete('job-B'));
    await waitFor(() => h.handle.state().runCount === 1, 'B completed');
    assert.equal(h.handle.state().activeJobId, 'job-B');
    h.handle.destroy();
  });
}

for(const source of ['open', 'hook', 'password', 'legacy', 'external']){
  test(`BLUE grades ${source} runs by execution auth source and preserves the sync base`, async () => {
    const base = 'https://sync.test', apiBase = 'https://api.falsify.test', jobId = '0123abcd-4567-89ab-cdef-0123456789ab';
    const calls = [], server = source === 'open' || source === 'hook';
    const team = {
      getAnswerKeyMeta: async () => ({ available: true }),
      gradeWithPublishedKey: async (...args) => {
        calls.push(args);
        throw server ? { status: 404, code: 'job_not_found' } : { status: 422, code: 'not_scoreable' };
      }
    };
    const opts = { team, paperSync: { state: () => ({ syncBase: base }) } };
    let h;
    if(source === 'legacy' || source === 'external'){
      const schema = W8Blue.RUNS_STORE_KEY;
      const run = { id: 'prior', fileHash: PDF_V1_SHA, findings: FIVE_FINDINGS };
      if(source === 'legacy') run.jobId = jobId;
      h = createHarness({ ...opts, ls: makeStorage({ [schema]: JSON.stringify({ schema, runs: [run] }) }) });
      await h.handle.ready;
    }else{
      if(source === 'hook') opts.config = { apiBase, hostedAi: { enabled: true, apiBase }, openAccess: { enabled: false } };
      if(source === 'password'){
        opts.openAccess = false;
        opts.ss = makeStorage({ 'falsify.hosted-ai.session.v1': JSON.stringify({ apiBase, token: TOKEN }) });
      }
      const job = { id: jobId, role: 'blue', state: 'completed', result: { status: 'ok', findings: FIVE_FINDINGS } };
      const attempt = await hostedAttempts([{ status: 200, body: { job } }], undefined, opts);
      h = attempt.h;
      await attempt.click();
      assert.equal(JSON.parse(h.ls.getItem(W8Blue.RUNS_STORE_KEY)).runs[0].authSource, source);
      if(source === 'password'){
        h.host.querySelector('#w8-blue-logout-btn').click();
        await tick(0);
        assert.equal(h.ss.getItem('falsify.hosted-ai.session.v1'), null);
      }
    }
    h.sandbox.FalsifyW8Grading = { canScore: () => true, summary: () => null };
    await h.handle.refresh();
    const grade = h.host.querySelector('#w8-blue-grade-btn');
    assert.equal(grade.hidden, false, source);
    grade.click();
    await tick(0);
    const [[hash, findings, options]] = structuredClone(calls);
    assert.equal(hash, PDF_V1_SHA);
    assert.deepEqual(options, server ? { base, jobId } : { base });
    const [saved] = JSON.parse(h.ls.getItem(W8Blue.RUNS_STORE_KEY)).runs;
    assert.deepEqual(findings, server ? undefined : W8Blue.projectGradeFindings(saved.findings));
    assert.equal(h.host.querySelector('#w8-blue-grade-status').textContent, server
      ? '서버 보관 기간이 만료되어 채점할 수 없어요.' : '불완전하거나 유보된 실행은 자동 채점할 수 없어요.');
    h.handle.destroy();
  });
}

test('grade errors distinguish unavailable server authentication and invalid request sizes', async () => {
  let failure;
  const team = {
    getAnswerKeyMeta: async () => ({ available: true, week: 'W3', defectCount: 5 }),
    gradeWithPublishedKey: async () => { throw failure; }
  };
  const h = createHarness({ team, ls: savedBlueRuns(FIVE_FINDINGS) });
  h.sandbox.FalsifyW8Grading = { canScore: () => true, summary: () => null };
  await h.handle.ready;
  const grade = h.host.querySelector('#w8-blue-grade-btn');
  assert.equal(grade.hidden, false);
  for(const status of [401, 400, 413]){
    failure = status === 401 ? { status, code: 'grade_auth_unavailable' } : { status };
    grade.click();
    await tick(0);
    assert.equal(h.host.querySelector('#w8-blue-grade-status').textContent, status === 401
      ? '서버 AI 채점 인증이 만료되어 지금은 채점할 수 없어요. 운영자에게 문의해 주세요.'
      : '채점 요청 크기가 한도를 넘거나 형식이 올바르지 않아요.');
  }
});

test('run deletion can be cancelled inline and requires a second click', async () => {
  const h = createHarness({ ls: savedBlueRuns(FIVE_FINDINGS) });
  await h.handle.ready;
  const del = buttonNamed(h.host, '이 실행 삭제');
  del.click();
  assert.equal(h.handle.runs().length, 1);
  assert.equal(del.textContent, '정말 삭제할까요?');
  const cancel = buttonNamed(del.parent, '취소');
  assert.equal(cancel.hidden, false);
  cancel.click();
  assert.equal(del.textContent, '이 실행 삭제');
  assert.equal(cancel.hidden, true);
  del.click();
  assert.equal(h.handle.runs().length, 1);
  del.click();
  assert.equal(h.handle.runs().length, 0);
});

test('the results header reopens the folded launcher and moves focus to it', async () => {
  const h = createHarness({ ls: savedBlueRuns(FIVE_FINDINGS) });
  await h.handle.ready;
  const q = id => h.host.querySelector('#w8-blue-' + id);
  const details = q('launcher-details');
  assert.equal(details.open, false);
  let focused = false;
  q('launcher-summary').focus = () => { focused = true; };
  const reopen = q('reopen-launcher');
  assert.equal(reopen.textContent, '새 검수 / 내 AI');
  assert.ok(hasClass(reopen.parent, 'w8-blue-grade-actions'));
  reopen.click();
  assert.equal(details.open, true);
  assert.equal(details.scrollBlock, 'nearest');
  assert.equal(focused, true);
});

test('restored P2 offers one-click external lookup next to the warning', async () => {
  const ls = makeStorage({ [PROMPT_DRAFT_KEY]: JSON.stringify({ source: 'preset:p2', text: 'P2', condition: 'P2' }) });
  const { q, submit } = await blueOptionsHarness({ ls });
  const warn = q('hosted-p2-oracle-warn'), enable = q('hosted-p2-oracle-enable');
  assert.equal(warn.parent.children[warn.parent.children.indexOf(warn) + 1], enable);
  assert.equal(enable.hidden, false);
  assert.equal(q('hosted-external-oracle').checked, false);
  enable.click();
  assert.ok(enable.hidden && warn.hidden && q('hosted-external-oracle').checked);
  assert.equal((await submit()).externalOracle, true);
});

test('a delayed external import cannot clear the next paper’s draft or update its results', async () => {
  const pending = Promise.withResolvers();
  let extracts = 0;
  const h = createHarness({ importModule: { extract(){ extracts++; return pending.promise; } } });
  await h.handle.ready;
  h.handle.setMode('external');
  const q = id => h.host.querySelector('#w8-blue-external-' + id);
  q('answer').value = JSON.stringify({ findings: FIVE_FINDINGS });
  q('import').click();
  for(let i = 0; i < 100 && extracts < 2; i++) await tick(5);
  assert.equal(extracts, 2);
  h.setArtifact({ file: makePdfFile(PDF_V2_BYTES), sha256: PDF_V2_SHA });
  await h.handle.refresh();
  q('answer').value = 'new draft';
  pending.resolve({ segments: [] });
  await tick(0);
  assert.equal(q('answer').value, 'new draft');
  assert.equal(q('status').textContent, '');
  assert.equal(q('error').textContent, '');
  assert.equal(h.handle.runs().length, 0);
  assert.equal(h.handle.runs(PDF_V1_SHA).length, 0);
});

test('single BLUE displays anonymous server queue load and hides silently when unavailable', async () => {
  const h = createHarness({
    routes: rec => {
      if(rec.path === '/v1/ai/capabilities') return { status: 200, body: CAPS };
      if(rec.path === '/v1/ai/queue') return { status: 200, body: { running: 4, queued: 1, capacity: 15, byModel: { 'gpt-6.3-astra': 3, 'claude-opus-5': 1 } } };
      return { status: 404, body: {} };
    }
  });
  await h.handle.ready;
  for(let i = 0; i < 50 && h.host.querySelector('#w8-blue-server-queue').hidden; i++) await tick(5);
  assert.equal(h.host.querySelector('#w8-blue-server-queue').hidden, false);
  assert.equal(h.host.querySelector('#w8-blue-server-queue').textContent,
    '서버 현황 · 실행 중 4 / 15 · 대기 1 (혼잡) · gpt-6.3-astra 3, claude-opus-5 1');
  h.handle.destroy();

  const hErr = createHarness({
    routes: rec => rec.path === '/v1/ai/capabilities' ? { status: 200, body: CAPS } : 'network-error'
  });
  await hErr.handle.ready;
  await tick(5);
  assert.equal(hErr.host.querySelector('#w8-blue-server-queue').hidden, true);
  hErr.handle.destroy();
});

const capsOr = respond => rec => rec.path === '/v1/ai/capabilities' ? { status: 200, body: CAPS } : respond(rec);
function pendingJobStorage(){
  const schema = W8Blue.PENDING_STORE_KEY;
  return makeStorage({ [schema]: JSON.stringify({ schema,
    jobs: [{ id: 'pending', jobId: 'checking', fileHash: PDF_V1_SHA, apiBase: 'https://api.falsify.test' }] }) });
}

test('hosted abstain and refusal show their own stamp, rejection reason and status line', async () => {
  const cases = [
    { status: 'abstain', findings: [], item: { code: 'model_abstain', message: '본문을 읽을 수 없음' },
      word: '판정 유보', latin: 'ABSTAIN', title: '검수 유보 · 판정 보류', reason: '본문을 읽을 수 없음', line: '내장 BLUE 유보(abstain) · 자동 기록됨' },
    { status: 'abstain', findings: FIVE_FINDINGS.slice(0, 1), item: { code: 'model_abstain' },
      word: '판정 유보', latin: 'ABSTAIN', title: '검수 유보 · 지적 1건', reason: 'model_abstain', line: '내장 BLUE 유보(abstain) · 자동 기록됨' },
    { status: 'refusal', findings: [], item: { code: 'model_refusal' },
      word: '검수 거절', latin: 'REFUSAL', title: '검수 거절 · 모델 응답 거절', reason: 'model_refusal', line: '내장 BLUE 거절(refusal) · 자동 기록됨' }
  ];
  for(const c of cases){
    const h = createHarness({ ls: pendingJobStorage(), routes: capsOr(() => ({ status: 200, body: { job: { id: 'checking', role: 'blue', state: 'completed',
      result: { status: c.status, findings: c.findings, coverage: { resultCoverage: { rejectedItems: [{ code: '' }, c.item] } } } } } })) });
    await h.handle.ready;
    const text = id => h.host.querySelector('#w8-blue-' + id).textContent;
    assert.equal(h.host.find(n => hasClass(n, 'booth-stamp')).textContent, c.word + c.latin);
    assert.equal(text('verdict-title'), c.title);
    assert.ok(text('verdict-sub').split(' · ').includes(c.reason), text('verdict-sub'));
    assert.equal(text('hosted-status'), c.line);
    h.handle.destroy();
  }
});

test('external abstain and refusal import with zero findings, and a later import error clears the old status', async () => {
  const h = createHarness({ config: { hostedAi: { enabled: false } } });
  await h.handle.ready;
  const q = id => h.host.querySelector('#w8-blue-external-' + id);
  const stored = () => JSON.parse(h.ls.getItem(W8Blue.RUNS_STORE_KEY) || '{"runs":[]}').runs;
  async function importText(raw){
    const before = stored().length;
    q('answer').value = raw;
    q('import').click();
    await waitFor(() => stored().length === before + 1, raw);
    await tick(0);
  }
  for(const [payload, status, line] of [
    [{ status: 'abstain', findings: [] }, 'abstain', '기록됨 · 판정 유보(abstain)'],
    [{ status: 'refusal', findings: [] }, 'refusal', '기록됨 · 검수 거절(refusal)'],
    [{ status: 'abstain' }, 'abstain', '기록됨 · 판정 유보(abstain)']
  ]){
    await importText(JSON.stringify(payload));
    assert.equal(stored().at(-1).status, status);
    assert.equal(stored().at(-1).findings.length, 0);
    assert.equal(q('status').textContent, line);
    assert.equal(q('error').hidden, true);
  }
  const failures = [
    () => { q('answer').value = ' '; q('import').click(); },
    () => { q('answer').value = JSON.stringify({ status: 'failed', findings: [] }); q('import').click(); },
    () => { q('file').files = [{ text: async () => { throw new Error('disk'); } }]; q('file').dispatchEvent(new Event('change')); }
  ];
  for(const fail of failures){
    await importText(JSON.stringify({ status: 'ok', findings: [] }));
    assert.equal(q('status').textContent, '기록됨 · 지적 0건');
    fail();
    await waitFor(() => !q('error').hidden, 'import error shown');
    assert.equal(q('status').textContent, '');
  }
});

test('importing one external response twice keeps both runs but only distinct responses form consensus', async () => {
  const h = createHarness({ config: { hostedAi: { enabled: false } } });
  await h.handle.ready;
  const q = id => h.host.querySelector('#w8-blue-external-' + id);
  const badges = () => h.host.querySelector('#w8-blue-findings-list').findAll(n => hasClass(n, 'consensus')).map(n => n.textContent);
  const response = rationale => JSON.stringify({ findings: [{ ...FIVE_FINDINGS[0], rationale }] }, null, 2);
  async function importText(raw, count){
    q('answer').value = raw;
    q('import').click();
    await waitFor(() => h.handle.runs().length === count, 'run ' + count + ' saved');
    await tick(0);
  }
  await importText(response('첫 응답'), 1);
  assert.equal(h.handle.runs()[0].findings[0].pageIndex, 0);
  await importText(response('첫 응답').replaceAll('\n', '\r\n') + '\n', 2);
  assert.deepEqual(badges(), []);
  await importText(response('다른 응답'), 3);
  assert.deepEqual(badges(), Array(3).fill('합의 (2개 실행)'));
});

test('editing a saved prompt pre-fills its name, overwrites in place and never carries that name to another prompt', async () => {
  const { h, q } = await blueOptionsHarness();
  const saved = () => JSON.parse(h.ls.getItem(PROMPT_VERSIONS_KEY));
  for(const name of ['A', 'B']){
    typeInto(q('prompt-text'), 'BODY_' + name);
    q('prompt-name').value = name;
    q('prompt-save').click();
  }
  const [a, b] = saved();
  change(q('prompt-select'), 'saved:' + a.id);
  assert.equal(q('prompt-name').value, '');
  typeInto(q('prompt-text'), 'BODY_A2');
  assert.equal(q('prompt-name').value, 'A');
  q('prompt-save').click();
  assert.deepEqual(saved(), [{ ...a, text: 'BODY_A2' }, b]);
  assert.equal(q('prompt-select').value, 'saved:' + a.id);
  assert.equal(q('prompt-name').value, '');
  assert.equal(q('prompt-feedback').textContent, '「A」 프롬프트를 덮어써 저장했습니다.');

  typeInto(q('prompt-text'), 'ABANDONED');
  change(q('prompt-select'), 'saved:' + b.id);
  assert.equal(q('prompt-name').value, '');
  typeInto(q('prompt-text'), 'BODY_B2');
  assert.equal(q('prompt-name').value, 'B');
  q('prompt-save').click();
  assert.deepEqual(saved().map(v => v.text), ['BODY_A2', 'BODY_B2']);
});

test('team-up and code verification phases read in Korean on the status line and ticket', async () => {
  for(const [phase, label, step] of [
    ['reread', '심층 재독 중', '원문을 다시 읽으며 놓친 부분을 찾는 중'],
    ['team_up', '팀업 분업 검수 중', '역할을 나눠 논문을 함께 검수하는 중'],
    ['code_verify', '수치 재계산 검증 중', '지적한 수치를 다시 계산해 확인하는 중']
  ]){
    const h = createHarness({ ls: pendingJobStorage(), routes: capsOr(() => ({ status: 200,
      body: { job: { id: 'checking', role: 'blue', state: 'running', progress: { phase } } } })) });
    await h.handle.ready;
    assert.equal(h.host.querySelector('#w8-blue-hosted-status').textContent, '내장 BLUE 검수 중 · ' + label);
    assert.equal(h.host.querySelector('#w8-blue-ticket-state').textContent, label);
    assert.ok(h.host.querySelector('#w8-blue-ticket-section').textContent.includes(step));
    h.handle.destroy();
  }
});

test('six failed polls stop the clock and ask for a refresh, which resumes the ticket', async () => {
  let online = true, clockTicks = 0;
  const h = createHarness({ ls: pendingJobStorage(),
    setTimeout: (fn, ms) => setTimeout(() => { if(ms === 1000) clockTicks++; fn(); }, Math.min(ms, 5)),
    routes: capsOr(() => online ? { status: 200, body: { job: { id: 'checking', role: 'blue', state: 'running', progress: {} } } } : 'network-error') });
  h.sandbox.requestAnimationFrame = () => {};
  await h.handle.ready;
  const q = id => h.host.querySelector('#w8-blue-' + id);
  await waitFor(() => clockTicks > 0, 'clock runs while polling');
  online = false;
  await waitFor(() => /6번 연속 실패/.test(q('hosted-error').textContent), 'polling gave up');
  assert.equal(q('ticket-state').textContent, '상태 확인 중단 · 새로고침 필요');
  assert.ok(q('ticket-section').textContent.includes('「상태 새로고침」을 눌러 작업 상태를 다시 확인하세요'));
  assert.equal(q('hosted-status').textContent, '');
  const stoppedAt = clockTicks;
  await tick(60);
  assert.equal(clockTicks, stoppedAt);
  online = true;
  q('hosted-refresh').click();
  await waitFor(() => q('ticket-state').textContent === 'AI가 논문을 읽는 중' && clockTicks > stoppedAt, 'refresh resumes the ticket and clock');
  h.handle.destroy();
});

test('opening a paper after capabilities arrive keeps the ready status', async () => {
  const h = createHarness({ artifact: null, routes: capsOr(() => ({ status: 404 })) });
  await h.handle.ready;
  const status = () => h.host.querySelector('#w8-blue-hosted-status').textContent;
  assert.equal(status(), '내장 BLUE 준비됨');
  h.setArtifact({ file: makePdfFile(), sha256: PDF_V1_SHA });
  await h.handle.refresh();
  assert.equal(status(), '내장 BLUE 준비됨');
});
