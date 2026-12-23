// Batch DOE view (app/dist/w8-doe-ui.js) on a synthetic DOM.
// FalsifyW8DoeCore is mocked here: the real engine lands with Track A on its own branch.
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { mount } = require('../dist/w8-doe-ui.js');
const PaperSync = require('../dist/w8-paper-sync.js');
const read = rel => readFileSync(new URL(rel, import.meta.url), 'utf8');
const SRC = read('../dist/w8-doe-ui.js');
const CSS = read('../dist/w8-doe.css');
const SHELL = read('../../scripts/workbench-shell.html');
const BUILD = read('../../scripts/build-workbench-page.mjs');
const WORKBENCH = read('../dist/w8-workbench.js');

const AI = 'https://ai.test';
const enc = s => new TextEncoder().encode(s);
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const PDF_TEAM = enc('%PDF-1.7\n% team attachment\n%%EOF\n');
const PDF_A = enc('%PDF-1.7\n% local A\n%%EOF\n');
const PDF_B = enc('%PDF-1.7\n% local B\n%%EOF\n');
const CAPS = {
  enabled: true,
  models: ['claude-fable-5-2', 'gemini-4-neon', 'gpt-6.3-astra'],
  efforts: ['low', 'medium', 'high', 'xhigh', 'max'],
  blueDefaultEffort: 'medium',
  limits: { activeJobsPerOwner: 3, jobsPerOwnerHour: 120, maxPromptChars: 32000 },
};
const PROMPTS = { PRESETS: {
  blue: [{ tier: 'P0', prompt: 'BLUE P0 BODY' }, { tier: 'P2', prompt: 'BLUE P2 BODY' }],
  red: [{ tier: 'P0', prompt: 'RED_SECRET_PROMPT' }],
} };

class El extends EventTarget {
  constructor(tag) {
    super();
    Object.assign(this, { tagName: tag.toUpperCase(), children: [], attrs: {}, _text: '', id: '', className: '', hidden: false, disabled: false, value: '', checked: false });
  }
  get textContent() { return this._text + this.children.map(c => (typeof c === 'string' ? c : c.textContent)).join(''); }
  set textContent(v) { this.children = []; this._text = String(v); }
  append(...kids) { this.children.push(...kids); }
  replaceChildren(...kids) { this.children = []; this._text = ''; this.append(...kids); }
  setAttribute(k, v) { this.attrs[k] = String(v); }
  getAttribute(k) { return this.attrs[k] ?? null; }
  click() { if (!this.disabled) this.dispatchEvent(new Event('click')); }
  focus() { El.focused = this; }
  all() { return [this, ...this.children.filter(c => typeof c !== 'string').flatMap(c => c.all())]; }
}

function makeDoc(search = null) {
  const doc = new EventTarget();
  Object.assign(doc, { created: [], blobs: [], dispatched: [] });
  doc.getElementById = id => (id === 'w8-search' ? search : null);
  doc.createElement = tag => { const node = new El(tag); doc.created.push(node); return node; };
  doc.dispatchEvent = event => { doc.dispatched.push(event.type); return EventTarget.prototype.dispatchEvent.call(doc, event); };
  doc.defaultView = { URL: { createObjectURL: blob => { doc.blobs.push(blob); return 'blob:doe'; }, revokeObjectURL() {} }, Blob, setTimeout: () => 0 };
  return doc;
}

function makeTeam({ connected = true, attachments = [], keys = {} } = {}) {
  const calls = { aiRequest: [], getPaperAttachment: [], getAnswerKeyMeta: [], listAnswerKeyMetas: 0, connect: [] };
  const team = {
    connected, gen: 3,
    isConnected: () => team.connected,
    connectionGeneration: () => team.gen,
    async connect(opts) { calls.connect.push(opts); team.connected = true; team.gen++; },
    async aiRequest(base, path, opts = {}) { calls.aiRequest.push({ base, path, opts }); return path === '/v1/ai/capabilities' ? CAPS : {}; },
    listPaperAttachments: async () => ({ items: attachments, nextCursor: '' }),
    async getPaperAttachment(id) { calls.getPaperAttachment.push(id); return new Blob([PDF_TEAM]); },
    async getAnswerKeyMeta(hash) { calls.getAnswerKeyMeta.push(hash); return keys[hash] || { available: false }; },
    listAnswerKeyMetas() { calls.listAnswerKeyMetas++; return team.answerKeyIndex(); },
    answerKeyIndex: async () => ({ items: keys }),
    listBluePrompts: async () => ({ items: [], nextCursor: '' }),
    getBluePrompt: async id => ({ text: 'TEAM ' + id }),
    gradeWithPublishedKey: async () => ({}),
  };
  return { team, calls };
}

function makeCore() {
  const rec = { specs: [], runners: [] };
  const core = {
    STORAGE_KEY: 'falsify.w8.doe.v1',
    expandMatrix(spec) {
      rec.specs.push(spec);
      const cellCount = spec.models.length * spec.prompts.length * spec.twoPassLevels.length * spec.useVisualLevels.length * spec.externalOracleLevels.length
        * spec.teamUpLevels.length * spec.codeVerifyLevels.length;
      const runs = [];
      spec.papers.forEach((paper, paperIndex) => {
        for (let cell = 0; cell < cellCount; cell++) for (let repeatIndex = 1; repeatIndex <= spec.repeats; repeatIndex++) {
          runs.push({ runKey: paperIndex + ':' + cell + ':' + repeatIndex, seq: runs.length + 1, paperHash: paper.paperHash, paperLabel: paper.paperLabel, model: spec.models[cell % spec.models.length],
            promptLabel: spec.prompts[0].promptLabel, twoPass: false, useVisual: false, externalOracle: false,
            teamUp: spec.teamUpLevels[cell % spec.teamUpLevels.length], codeVerify: spec.codeVerifyLevels[0], repeatIndex, state: 'pending', gradeState: 'none', metrics: null, durationSec: null, startedAt: 0, completedAt: 0 });
        }
      });
      return { runs, skippedNotes: ['gemini-4-neon: 시각 첨부 미지원'], cellCount, paperCount: spec.papers.length, totalCount: runs.length };
    },
    summarizeBatch(runs) {
      const counts = { total: runs.length, pending: 0, running: 0, completed: 0, failed: 0, cancelled: 0, interrupted: 0 };
      for (const run of runs) counts[run.state] = (counts[run.state] || 0) + 1;
      return { counts, cells: [], mainEffects: [], byType: [], byDifficulty: [], byExternal: [], byPaper: [] };
    },
    exportRunsCsv: runs => 'RUNS_CSV:' + runs.length,
    exportSummaryCsv: () => 'SUMMARY_CSV',
    exportBatchJson: (runs, summary, meta) => JSON.stringify({ runs: runs.length, authMode: meta.authMode }),
    createBatchRunner(deps) {
      const listeners = new Set();
      const runner = {
        deps, calls: [], state: { runs: [], paused: false, authPaused: false, cooldown: null },
        getState: () => runner.state,
        getRunFindings: () => null,
        getTeamBatchGen: () => null,
        subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn); },
        emit(patch) { Object.assign(runner.state, patch); for (const fn of listeners) fn(runner.state); },
        start(runs, opts) { runner.calls.push(['start', opts]); runner.emit({ runs: runs.map(r => ({ ...r, state: 'running', startedAt: Date.now() })) }); return Promise.resolve(); },
        pause() { runner.calls.push(['pause']); },
        resume() { runner.calls.push(['resume']); runner.emit({ paused: false, authPaused: false }); },
        cancelAll() { runner.calls.push(['cancelAll']); },
        retryFailed() { runner.calls.push(['retryFailed']); },
        retryGrade(key) { runner.calls.push(['retryGrade', key]); },
        resumePersisted(storage, scope) { runner.calls.push(['resumePersisted', scope]); return Promise.resolve(); },
        destroy() { runner.calls.push(['destroy']); listeners.clear(); },
      };
      rec.runners.push(runner);
      return runner;
    },
  };
  return { core, rec };
}

function makeStorage(map = new Map()) {
  return { map, getItem: k => map.get(k) ?? null, setItem: (k, v) => map.set(k, String(v)), removeItem: k => map.delete(k) };
}

const mounted = [];
after(() => { for (const view of mounted) view.destroy(); });

async function mountView({ team: teamOpts, storage = makeStorage(), reconnect, search = null, apiBase, openAccess } = {}) {
  const doc = makeDoc(search);
  const host = doc.createElement('section');
  const { team, calls } = makeTeam(teamOpts);
  const { core, rec } = makeCore();
  const downloads = [];
  const view = mount(host, {
    doc, team, core, storage, reconnect, prompts: PROMPTS, crypto: globalThis.crypto, paperSync: PaperSync,
    csv: { triggerDownload: (d, text, name) => downloads.push({ text, name }) },
    blue: { normalizeHostedFindings: f => f, projectGradeFindings: f => f },
    grading: { canScore: () => true },
    config: { apiBase, hostedAi: { apiBase: AI }, ...(openAccess !== undefined ? { openAccess } : {}) },
  });
  mounted.push(view);
  await view.ready;
  const byId = id => host.all().find(node => node.id === id);
  const inputIn = id => byId(id).all().filter(node => node.tagName === 'INPUT');
  const button = text => host.all().find(node => node.tagName === 'BUTTON' && node.textContent === text);
  return { doc, host, view, team, calls, core, rec, storage, downloads, byId, inputIn, button };
}

const until = async (fn, label) => {
  for (let i = 0; i < 300 && !fn(); i++) await new Promise(r => setTimeout(r, 5));
  assert.ok(fn(), label);
};
const toggle = (input, checked = true) => { input.checked = checked; input.dispatchEvent(new Event('change')); };
async function addLocal(t, files) {
  const picker = t.byId('w8-doe-files');
  picker.files = files;
  picker.dispatchEvent(new Event('change'));
  await until(() => t.byId('w8-doe-local-list').children.length === files.length && !t.byId('w8-doe-local-list').textContent.includes('확인 중'), 'local PDFs hashed');
}

test('static hygiene: safe DOM only, no inline style, dialogs, run events, bearer or stored consent', () => {
  assert.doesNotMatch(SRC, /\binnerHTML\b|\bouterHTML\b|insertAdjacentHTML|document\.write/);
  assert.doesNotMatch(SRC, /\b(?:alert|confirm|prompt)\s*\(/);
  assert.doesNotMatch(SRC, /<style\b|\.style\b|style=/);
  assert.doesNotMatch(SRC, /dispatchEvent|falsify:w8-runs-change/, 'DOE runs never enter the single-paper run events');
  assert.doesNotMatch(SRC, /hostedBearer|authorization|Bearer/i);
  assert.doesNotMatch(SRC, /setItem\(/, 'the view itself persists nothing, so oracle consent cannot survive a reload');
  assert.doesNotMatch(SRC, /120회/);
  assert.doesNotMatch(CSS, /@import|url\(/);
  assert.match(SHELL, /<section id="w8-doe" class="w8-doe" aria-label="배치 DOE 실험" hidden><\/section>\s*<\/main>/);
  assert.match(SHELL, /id="w8-doe-desk"[^>]*>배치 DOE 실험</);
  assert.match(SHELL, /id="w8-doe-open"[\s\S]*?배치 DOE 실험/);
  assert.doesNotMatch(SHELL, /\sstyle=/);
  assert.match(BUILD, /'w8-workbench\.css', 'w8-doe\.css'\]/);
  assert.match(BUILD, /'blue-paper-reader', 'w8-doe-core', 'w8-doe-analytics', 'w8-doe-analytics-ui', 'w8-doe-ui', 'w8-workbench'/);
  assert.match(WORKBENCH, /session\.hidden = step !== 'edit' && step !== 'review';/);
  assert.match(WORKBENCH, /byId\('w8-doe'\)\.hidden = step !== 'doe';/);
  assert.match(WORKBENCH, /doeView \|\|= Promise\.resolve\(paperSync\?\.ready\)/);
});

test('BLUE P0 and P2 keep the field order and require Korean explanations and verbatim quotes', () => {
  const { PRESETS } = require('../dist/prompt-instructions.js');
  for (const tier of ['P0', 'P2']) {
    const { prompt } = PRESETS.blue.find(p => p.tier === tier);
    assert.match(prompt, /D3 .*\nOMISSION · .*분모.*일차평가변수/);
    assert.equal(sha(prompt.replace(/\r\n/g, '\n').trim()), tier === 'P0'
      ? '7aa78b8c9a2722212c81a2e57306884a6a5edc04ac38b08b3f2e64cd0b55c45f'
      : 'e85b3e3a2ce76890cf284e4fe4c675acda87c195a58e76035fc9d640639949f6');
    assert.match(prompt, /findingType.*\nverdictLabel은 원문 대조나 재계산만으로 오류가 확정되면 "아님", 추가 자료나 해석이 필요하면 "확인필요"로 쓰세요\.\nseverity.*\nrationale, evidence\.relation, uncertainty는 한국어로 작성하되, quote와 evidence\.quote는 해당 segment의 원문을 변형 없이 그대로 복사하고 evidence\.quote는 2,000자를 넘기지 마세요\./);
  }
});

test('team PDFs are downloaded and hashed only when selected, then show the answer-key badge from one index read', async () => {
  const hash = sha(PDF_TEAM);
  const t = await mountView({ team: {
    attachments: [{ attachmentId: 'a1', title: '[W3] one.pdf' }, { attachmentId: 'a2', title: '[W5] two.pdf' }],
    keys: { [hash]: { available: true, week: 'W3', defectCount: 5 } },
  } });
  assert.deepEqual(t.rec.runners[0].calls[0], ['resumePersisted', { apiBase: AI, authMode: 'atl', connectionGen: 3 }]);
  t.view.show();
  await until(() => t.byId('w8-doe-att-list').children.length === 2, 'attachments listed');
  assert.deepEqual(t.calls.getPaperAttachment, [], 'listing never downloads PDFs');
  toggle(t.inputIn('w8-doe-att-list')[0]);
  toggle(t.inputIn('w8-doe-att-list')[1]);
  await until(() => t.byId('w8-doe-att-list').textContent.split('공개 정답지 ✓ (W3 · 5결함)').length - 1 === 2, 'badges shown');
  assert.deepEqual(t.calls.getPaperAttachment, ['a1', 'a2']);
  assert.equal(t.calls.listAnswerKeyMetas, 1);
  assert.deepEqual(t.calls.getAnswerKeyMeta, [], 'the index answers every selected PDF');
  assert.match(t.host.textContent, /Confluence 인증으로만 실행해요/);
  assert.equal(t.byId('w8-doe-preview').textContent, '총 8건 (= 논문 2 × 조건 2 × 반복 2) · 업로드 1회(중복 제거)');
  assert.equal(t.rec.specs.at(-1).papers[0].hasAnswerKey, true);
  t.view.destroy();
});

test('local PDFs run publicly with server limits, BLUE presets only and no RED text', async () => {
  const t = await mountView({ team: { connected: false } });
  await addLocal(t, [new File([PDF_A], 'a.pdf'), new File([PDF_A], 'a copy.pdf'), new File([PDF_B], 'b.pdf')]);
  assert.equal(t.byId('w8-doe-local-list').textContent.split('미채점 (Confluence 미연결)').length - 1, 3);
  assert.match(t.byId('w8-doe-preview').textContent, /업로드 2회\(중복 제거\)/);
  assert.equal(t.byId('w8-doe-limits').textContent, '서버 한도: 시간당 120건 · 동시 3건');
  assert.equal(t.byId('w8-doe-concurrency').max, 3);
  assert.equal(t.byId('w8-doe-concurrency').value, '3');
  const fableEffort = t.host.all().find(node => node.getAttribute('aria-label') === 'claude-fable-5-2 추론 강도');
  const geminiEffort = t.host.all().find(node => node.getAttribute('aria-label') === 'gemini-4-neon 추론 강도');
  const gptEffort = t.host.all().find(node => node.getAttribute('aria-label') === 'gpt-6.3-astra 추론 강도');
  assert.equal(fableEffort.value, 'medium');
  assert.equal(fableEffort.disabled, false);
  assert.equal(geminiEffort.disabled, false);
  assert.equal(geminiEffort.value, 'high');
  assert.deepEqual(geminiEffort.children.map(o => o.value), ['low', 'medium', 'high', 'xhigh']);
  assert.equal(gptEffort.disabled, true);
  fableEffort.value = 'xhigh';
  fableEffort.dispatchEvent(new Event('change'));
  geminiEffort.value = 'low';
  geminiEffort.dispatchEvent(new Event('change'));
  t.byId('w8-doe-start').click();
  const runner = t.rec.runners.at(-1);
  const spec = t.rec.specs.at(-1);
  assert.equal(t.rec.runners[0].calls.at(-1)[0], 'destroy', 'the idle mount runner is replaced');
  assert.equal(runner.deps.authMode, 'public');
  assert.deepEqual(runner.calls[0], ['start', { concurrency: 3, autoGrade: true }]);
  assert.deepEqual(spec.models, ['claude-fable-5-2', 'gemini-4-neon']);
  assert.deepEqual(spec.effortByModel, { 'claude-fable-5-2': 'xhigh', 'gemini-4-neon': 'low' });
  assert.deepEqual(spec.prompts, [{ id: 'p0', label: '기본 BLUE (P0 v8.2)', text: 'BLUE P0 BODY', privatePrompt: false }]);
  assert.deepEqual([spec.twoPassLevels, spec.useVisualLevels, spec.externalOracleLevels, spec.teamUpLevels, spec.codeVerifyLevels, spec.repeats],
    [[false], [false], [false], [false], [false], 2]);
  assert.doesNotMatch(JSON.stringify(t.rec.specs), /RED_SECRET_PROMPT/);
  await runner.deps.aiRequest('/v1/ai/jobs', { method: 'POST', body: JSON.stringify({ role: 'blue' }) });
  assert.equal(t.calls.aiRequest.at(-1).opts.auth, false, 'a public batch never sends the Confluence bearer');
  assert.deepEqual(t.calls.aiRequest.at(-1).opts.body, { role: 'blue' }, 'JSON body is not double-stringified');
  assert.deepEqual(runner.deps.getPdfBytes(sha(PDF_B)), PDF_B);
  assert.match(t.byId('w8-doe-progress-text').textContent, /실행 중 12 · 대기 0/, 'duplicate PDFs are left to expandMatrix to collapse');
  assert.equal(t.byId('w8-doe-start').disabled, true);
  assert.deepEqual(t.doc.dispatched, [], 'the view emits no document events');
  t.view.destroy();
});

test('custom prompts have no count cap and show the server prompt limit', async () => {
  const t = await mountView({ team: { connected: false } });
  for (let i = 0; i < 3; i++) t.byId('w8-doe-add-prompt').click();
  const areas = t.host.all().filter(node => node.tagName === 'TEXTAREA');
  assert.equal(areas.length, 3);
  assert.ok(areas.every(area => area.maxLength === 32000));
  areas[2].value = '  MY PROMPT  ';
  areas[2].dispatchEvent(new Event('input'));
  await addLocal(t, [new File([PDF_A], 'a.pdf')]);
  assert.deepEqual(t.rec.specs.at(-1).prompts.map(p => [p.id, p.text, p.privatePrompt]), [['p0', 'BLUE P0 BODY', false], ['user:3', 'MY PROMPT', true]]);
  assert.match(t.host.textContent, /서버 한도 32,000자/);
  t.view.destroy();
});

test('team and verification controls expand the batch and label the queue', async () => {
  const t = await mountView({ team: { connected: false } });
  await addLocal(t, [new File([PDF_A], 'a.pdf')]);
  for (const [label, value] of [['팀업 분업', 'both'], ['수치 검증', 'on']]) {
    const select = t.host.all().find(node => node.getAttribute('aria-label') === label);
    select.value = value;
    select.dispatchEvent(new Event('change'));
  }
  t.byId('w8-doe-start').click();
  const spec = t.rec.specs.at(-1);
  assert.deepEqual([spec.teamUpLevels, spec.codeVerifyLevels], [[false, true], [true]]);
  assert.match(t.host.textContent, /T·C/);
  t.view.destroy();
});

test('external oracle needs consent in this session and consent is not restored after reload', async () => {
  const storage = makeStorage();
  const t = await mountView({ team: { connected: false }, storage });
  await addLocal(t, [new File([PDF_A], 'a.pdf')]);
  const oracle = t.host.all().find(node => node.getAttribute('aria-label') === '외부 오라클');
  oracle.value = 'both';
  oracle.dispatchEvent(new Event('change'));
  assert.equal(t.byId('w8-doe-oracle').hidden, false);
  assert.match(t.byId('w8-doe-oracle').textContent, /Crossref\/Europe PMC\/OpenAlex\/DataCite\/ClinicalTrials\.gov/);
  t.byId('w8-doe-start').click();
  assert.equal(t.byId('w8-doe-queue-status').textContent, '외부 오라클 전송 범위에 동의해야 실행할 수 있어요.');
  assert.equal(t.rec.runners.length, 1, 'nothing starts without consent');
  toggle(t.inputIn('w8-doe-oracle')[0]);
  t.byId('w8-doe-start').click();
  assert.deepEqual(t.rec.specs.at(-1).externalOracleLevels, [false, true]);
  assert.equal(t.rec.runners.at(-1).calls[0][0], 'start');
  assert.equal(t.view.state().consent, true);
  t.view.destroy();

  const again = await mountView({ team: { connected: false }, storage });
  assert.equal(again.view.state().consent, false);
  assert.equal(again.byId('w8-doe-oracle').hidden, true);
  assert.equal(again.inputIn('w8-doe-oracle')[0].checked, false);
  assert.equal(storage.map.size, 0);
  again.view.destroy();
});

test('default Confluence 연결 signs in on the page auth base (data-sync-base) and refreshes the team view', async () => {
  const search = { dataset: { syncBase: 'https://staging.example.test' }, getAttribute: () => null };
  const t = await mountView({ team: { connected: false }, search, apiBase: 'https://prod.example.test' });
  t.button('Confluence 연결').click();
  await until(() => t.calls.aiRequest.some(c => c.opts.auth), 'refreshTeam reloads capabilities with auth after connect');
  assert.deepEqual(t.calls.connect, [{ base: 'https://staging.example.test', paperLibrary: true }]);
});

test('a lost Confluence connection pauses the batch and reconnecting resumes it on the same auth', async () => {
  let reconnects = 0;
  const holder = {};
  const t = await mountView({ reconnect: async () => { reconnects++; holder.team.connected = true; holder.team.gen++; } });
  holder.team = t.team;
  await addLocal(t, [new File([PDF_A], 'a.pdf')]);
  t.byId('w8-doe-start').click();
  const runner = t.rec.runners.at(-1);
  assert.equal(runner.deps.authMode, 'atl');
  t.team.connected = false;
  t.team.gen++;
  await runner.deps.aiRequest('/v1/ai/jobs/x', {});
  assert.equal(t.calls.aiRequest.at(-1).opts.auth, true, 'never downgraded to a public request');
  assert.equal(runner.deps.getConnectionGen(), 4);
  runner.emit({ authPaused: true });
  assert.equal(t.byId('w8-doe-reconnect').hidden, false);
  assert.match(t.byId('w8-doe-alert').textContent, /새 실행을 멈췄어요/);
  t.byId('w8-doe-reconnect').click();
  await until(() => runner.calls.some(c => c[0] === 'resume'), 'resumed after reconnect');
  assert.equal(reconnects, 1);
  assert.equal(t.byId('w8-doe-reconnect').hidden, true);
  assert.equal(t.byId('w8-doe-alert').textContent, '');
  t.view.destroy();
});

test('queue shows cooldowns and regrade, dashboard renders effects, and CSV/JSON exports download', async () => {
  const t = await mountView({ team: { connected: false } });
  await addLocal(t, [new File([PDF_A], 'a.pdf')]);
  t.byId('w8-doe-start').click();
  const runner = t.rec.runners.at(-1);
  const done = { ...runner.state.runs[0], state: 'completed', gradeState: 'error', metrics: { weightedRecall: 0.5, effectivePrecision: 0.25, U_count: 2 }, durationSec: 42 };
  t.core.summarizeBatch = runs => ({
    counts: { total: 1, pending: 0, running: 0, completed: 1, failed: 0, cancelled: 0, interrupted: 0 },
    cells: [{ model: 'claude-sonnet-5-5', promptLabel: 'P0', twoPass: true, useVisual: false, externalOracle: false, plannedN: 2, scoredN: 1,
      weightedRecall: { mean: 0.5, sd: null, n: 1 }, strictRecall: { mean: 0.4, sd: null, n: 1 }, effectivePrecision: { mean: 0.25, sd: null, n: 1 },
      unmatched: { mean: 2, sd: null, n: 1 }, durationSec: { mean: 42, sd: null, n: 1 }, perPaper: [{ paperIndex: 0, weightedRecall: { mean: 0.5, sd: null, n: 1 } }] }],
    mainEffects: [{ factor: 'twoPass', factorLabel: '2단계 자체 검증', baselineLabel: 'OFF', comparisons: [{ levelLabel: 'ON', deltaWeightedRecall: null, deltaPrecision: null, strataCount: 0, validRunsCount: 0 }] }],
    byType: [{ findingType: 'numerical', total: 3, weightedRecall: 0.5 }], byDifficulty: [], byExternal: [], byPaper: [],
  });
  runner.emit({ runs: [done], cooldown: { retryAfterSec: 30 } });
  assert.match(t.byId('w8-doe-alert').textContent, /30초 뒤 자동으로/);
  runner.emit({ cooldown: { retryAfterSec: 0 } });
  assert.match(t.byId('w8-doe-alert').textContent, /\[실패만 재시도\]/);
  assert.equal(t.byId('w8-doe-retry').disabled, false);
  const row = t.byId('w8-doe-rows').textContent;
  for (const part of ['완료 · 채점 실패', '50.0%', '25.0%', '42초', '—']) assert.ok(row.includes(part), part);
  t.button('재채점').click();
  assert.deepEqual(runner.calls.at(-1), ['retryGrade', done.runKey]);
  runner.emit({ runs: [{ ...done, gradeState: 'graded', metrics: { cleanControl: true, cleanFlagCount: 3 } }] });
  assert.match(t.byId('w8-doe-rows').textContent, /대조—3/);

  const effects = t.byId('w8-doe-effects').textContent;
  assert.match(effects, /옵션 요청 효과 · 기준 수준 OFF/);
  assert.match(effects, /ON——00/, 'k=0 shows dashes instead of numbers');
  assert.match(t.byId('w8-doe-cells').textContent, /claude-sonnet-5-5 · P0 · 2P1\/250\.0%/);
  assert.match(t.byId('w8-doe-types').textContent, /결함 유형/);
  assert.doesNotMatch(t.byId('w8-doe-types').textContent, /난이도별|외부 조회 여부별/, 'empty breakdowns stay hidden');

  t.byId('w8-doe-export-runs').click();
  t.byId('w8-doe-export-summary').click();
  assert.deepEqual(t.downloads, [{ text: 'RUNS_CSV:1', name: 'falsify-doe-runs.csv' }, { text: 'SUMMARY_CSV', name: 'falsify-doe-summary.csv' }]);
  t.byId('w8-doe-export-json').click();
  assert.equal(t.doc.blobs[0].type, 'application/json');
  assert.deepEqual(JSON.parse(await t.doc.blobs[0].text()), { runs: 1, authMode: 'public' });
  assert.equal(t.doc.created.filter(node => node.tagName === 'A').at(-1).download, 'falsify-doe-batch.json');
  t.view.destroy();
});

test('zero findings distinguish abstention, refusal, partial coverage and a complete review', async () => {
  const t = await mountView();
  const runner = t.rec.runners[0];
  const cases = [{ status: 'abstain' }, { status: 'refusal' }, { partial: true, rejectedCount: 2 }, { status: 'ok' }];
  runner.getRunFindings = key => ({ findings: [], ...cases[key] });
  runner.emit({ runs: cases.map((_, runKey) => ({ runKey, state: 'completed' })) });
  const rows = t.byId('w8-doe-rows');
  for (const [i, expected] of [/유보\(abstain\)/, /거절\(refusal\)/, /부분 검토.*제외 2건/, /^탐지 0건/].entries()) {
    rows.all().filter(n => n.tagName === 'BUTTON')[i].click();
    const detail = rows.children[2 * i + 1];
    assert.match(detail.textContent, expected);
    assert.match(detail.textContent, /탐지된 결함이 없어요\./);
  }
  t.view.destroy();
});

test('real core + ui integration: single dedup upload, unstringified job body, auto-grade, paired delta, clean cooldown', async () => {
  const vm = require('node:vm');
  const nodeFs = require('node:fs');
  const realCore = require('../dist/w8-doe-core.js');
  const realCsv = require('../dist/w8-csv.js');
  const realBlue = require('../dist/w8-blue.js');
  const gCtx = { window: {}, localStorage: makeStorage(), document: { dispatchEvent() {}, createElement() {} }, CustomEvent: class {} };
  gCtx.globalThis = gCtx;
  vm.runInNewContext(nodeFs.readFileSync(require.resolve('../dist/w8-grading.js'), 'utf8'), gCtx);
  const realGrading = gCtx.window.FalsifyW8Grading;
  const hash = sha(PDF_A);
  let uploads = 0;
  let jobSeq = 0;
  const submitted = [];
  const doc = makeDoc();
  const host = doc.createElement('section');
  const storage = makeStorage();
  const downloads = [];
  const realUi = require('../dist/w8-doe-ui.js');
  const view = realUi.mount(host, {
    doc, storage, crypto: crypto.webcrypto,
    core: realCore, csv: { ...realCsv, triggerDownload: (d, text, name) => downloads.push({ text, name }) },
    grading: realGrading, blue: realBlue,
    prompts: { PRESETS: { blue: [{ tier: 'P0', prompt: 'REAL P0 BODY' }] } },
    config: { hostedAi: { apiBase: AI } },
    team: {
      isConnected: () => true,
      connectionGeneration: () => 1,
      listPaperAttachments: async () => ({ items: [] }),
      listBluePrompts: async () => ({ items: [] }),
      getAnswerKeyMeta: async () => ({ available: true, week: 'W9', defectCount: 2 }),
      listAnswerKeyMetas: async () => ({ items: { [hash]: { week: 'W9', defectCount: 2 } } }),
      aiRequest: async (base, path, opts) => {
        if (path === '/v1/ai/capabilities') {
          return { enabled: true, models: ['claude-fable-5-2'], efforts: ['low', 'high', 'max'], modelProviders: { 'claude-fable-5-2': 'anthropic' }, limits: { maxUploadBytes: 33554432, maxPromptChars: 32000, maxCallsPerJob: 24, activeJobsPerOwner: 15, jobsPerOwnerHour: 120 } };
        }
        if (path === '/v1/ai/uploads') {
          uploads++;
          return { upload: { id: 'up-real-1', sha256: hash, name: opts.fileName } };
        }
        if (path === '/v1/ai/jobs' && opts.method === 'POST') {
          assert.equal(typeof opts.body, 'object');
          submitted.push(opts.body);
          const id = '00000000-0000-4000-8000-00000000000' + (++jobSeq);
          const findings = opts.body.twoPass
            ? [{ id: 'F1', segmentId: 'p1-b1', verdictLabel: '아님', findingType: 'D1', quote: '  q1  ', rationale: 'r1',
              locationLabel: '표 1', severity: '불일치', uncertainty: '추가 자료',
              evidence: [{ segmentId: 'p3-b7', relation: '수치 대조', quote: '  <근거>\n ' }] }]
            : [{ id: 'F1', segmentId: 'p1-b1', verdictLabel: '아님', findingType: 'D1', quote: 'q1', rationale: 'r1' }, { id: 'F2', segmentId: 'p1-b2', verdictLabel: '아님', findingType: 'D2', quote: 'q2', rationale: 'r2' }];
          return { job: { id, state: 'completed', createdAt: '2026-12-15T00:00:00Z', completedAt: '2026-12-15T00:00:10Z', result: { status: 'ok', findings, coverage: { complete: true } } } };
        }
        throw new Error('unexpected path ' + path);
      },
      gradeWithPublishedKey: async (fh, findings) => ({
        answerKey: { week: 'W9', defects: [{ defectId: 'D-1', findingType: 'D1' }, { defectId: 'D-2', findingType: 'D2' }] },
        grading: {
          model: 'claude-haiku-5-5',
          items: [
            { defectId: 'D-1', verdict: 'detected', matchedFindingIds: ['F1'], reason: 'ok' },
            { defectId: 'D-2', verdict: findings.some(f => f.id === 'F2') ? 'detected' : 'missed', matchedFindingIds: findings.some(f => f.id === 'F2') ? ['F2'] : [], reason: 'ok' },
          ],
          excludedMatches: [],
        },
      }),
    },
  });
  mounted.push(view);
  await view.ready;
  const byId = id => host.all().find(node => node.id === id);
  assert.equal(byId('w8-doe-alert').textContent, '', 'idle cooldown object must not show 429 banner');
  assert.equal(byId('w8-doe-concurrency').value, '8');
  const picker = byId('w8-doe-files');
  picker.files = [new File([PDF_A], 'SECRET_LOCAL_NAME.pdf')];
  picker.dispatchEvent(new Event('change'));
  await until(() => byId('w8-doe-local-list').textContent.includes('공개 정답지 ✓'), 'local pdf hashed and keyed');
  byId('w8-doe-repeats').value = '1';
  byId('w8-doe-repeats').dispatchEvent(new Event('input'));
  const tpSel = host.all().find(node => node.getAttribute('aria-label') === '2단계 자체 검증');
  tpSel.value = 'both';
  tpSel.dispatchEvent(new Event('change'));
  const effSel = host.all().find(node => node.getAttribute('aria-label') === 'claude-fable-5-2 추론 강도');
  effSel.value = 'max';
  effSel.dispatchEvent(new Event('change'));
  byId('w8-doe-start').click();
  await until(() => byId('w8-doe-rows').textContent.split('완료 · 채점됨').length - 1 === 2, 'both runs completed and graded');
  assert.equal(uploads, 1, 'single deduplicated upload across both cells');
  assert.equal(submitted.length, 2);
  assert.deepEqual(submitted.map(b => b.effort), ['max', 'max']);
  assert.match(byId('w8-doe-rows').textContent, /claude-fable-5-2 \(max\)/);
  assert.deepEqual(submitted.map(b => b.twoPass).sort(), [false, true]);
  assert.match(byId('w8-doe-effects').textContent, /-50\.0%p/, 'paired twoPass delta rendered');
  const rows = byId('w8-doe-rows');
  const toggleResult = count => rows.all().find(n => n.tagName === 'BUTTON' && n.textContent === '결과 (' + count + ')');
  assert.equal(toggleResult(1).getAttribute('aria-expanded'), 'false');
  toggleResult(1).click();
  toggleResult(2).click();
  const details = rows.children.filter(n => n.className === 'w8-doe-detail-row');
  assert.equal(details.length, 2);
  assert.ok(details.every(row => row.children[0].colSpan === 12));
  assert.match(details[0].textContent, /p1-b2.*q2.*r2/);
  for (const part of ['F1', 'D1', '아님', '불일치', 'p1-b1', '표 1', '  q1  ', 'r1', '추가 자료', 'p3-b7', '수치 대조', '  <근거>\n '])
    assert.ok(details[1].textContent.includes(part), part);
  toggleResult(1).click();
  assert.equal(toggleResult(2).getAttribute('aria-expanded'), 'true');
  assert.doesNotMatch(rows.textContent, /p3-b7/);
  byId('w8-doe-export-runs').click();
  byId('w8-doe-export-json').click();
  assert.doesNotMatch(downloads[0].text, /up-real-1|00000000-0000-4000|SECRET_LOCAL_NAME|REAL P0 BODY|q1|r1/);
  const jsonText = await doc.blobs[0].text();
  assert.doesNotMatch(jsonText, /up-real-1|00000000-0000-4000|SECRET_LOCAL_NAME|REAL P0 BODY|q1|r1/);
  assert.equal(byId('w8-doe-alert').textContent, '');
  view.destroy();
});

test('disconnected views share one public capabilities request per AI base; connected views always ask with auth', async () => {
  globalThis.__falsifyPublicCaps?.clear();
  const capCalls = t => t.calls.aiRequest.filter(c => c.path === '/v1/ai/capabilities');
  const a = await mountView({ team: { connected: false } });
  const b = await mountView({ team: { connected: false } });
  assert.deepEqual([...capCalls(a), ...capCalls(b)].map(c => c.opts), [{ auth: false }], 'the second public view reuses the first response');
  assert.equal(b.byId('w8-doe-concurrency').max, 3, 'the shared response still sets the server limits');
  const c = await mountView({ team: { connected: true } });
  assert.deepEqual(capCalls(c).map(x => x.opts), [{ auth: true }], 'a connected view never reads the public cache');
  for (const t of [a, b, c]) t.view.destroy();
});

const settle = () => new Promise(r => setTimeout(r, 20));
const gate = () => { let open; const promise = new Promise(r => { open = r; }); return { promise, open }; };
const sync = (t, status) => t.doc.dispatchEvent(new CustomEvent('falsify:w8-paper-sync', { detail: { status } }));
const ONE_ATT = [{ attachmentId: 'a1', title: 'one.pdf' }];

test('team details close synchronously across connection changes, including resumed and legacy batches', async () => {
  const doe = require('../dist/w8-doe-core.js');
  const blue = require('../dist/w8-blue.js');
  let accepted;
  for (const mode of ['new', 'restored', 'disconnect', 'legacy']) {
    const doc = makeDoc(), host = doc.createElement('section'), storage = makeStorage();
    if (mode !== 'new') {
      const saved = JSON.parse(accepted);
      if (mode === 'legacy') delete saved.teamBatchGen;
      storage.setItem(doe.STORAGE_KEY, JSON.stringify(saved));
    }
    const { team } = makeTeam({ attachments: ONE_ATT });
    team.aiRequest = async (_, path) => {
      if (path === '/v1/ai/capabilities') return { ...CAPS, models: [CAPS.models[0]] };
      if (path === '/v1/ai/uploads') return { upload: { id: 'up', sha256: sha(PDF_TEAM) } };
      if (path === '/v1/ai/jobs') return { job: { id: 'job', state: 'queued' } };
      assert.equal(path, '/v1/ai/jobs/job');
      return { job: { id: 'job', state: 'completed', result: { findings: [{ quote: 'TEAM_QUOTE' }] } } };
    };
    let poll;
    const core = { ...doe, createBatchRunner: deps => doe.createBatchRunner({ ...deps, setTimeoutFn: fn => { poll = fn; } }) };
    const view = mount(host, { doc, storage, core, team, blue, prompts: PROMPTS, config: { hostedAi: { apiBase: AI } } });
    mounted.push(view);
    await view.ready;
    const byId = id => host.all().find(n => n.id === id);
    if (mode === 'new') {
      view.show();
      await until(() => byId('w8-doe-att-list').children.length, 'attachment listed');
      toggle(byId('w8-doe-att-list').all().find(n => n.tagName === 'INPUT'));
      await until(() => byId('w8-doe-att-list').textContent.includes('정답지 없음'), 'team PDF ready');
      byId('w8-doe-repeats').value = '1';
      byId('w8-doe-start').click();
      await until(() => poll, 'team job accepted');
      accepted = storage.getItem(doe.STORAGE_KEY);
      assert.equal(JSON.parse(accepted).teamBatchGen, team.gen);
    }
    poll();
    const rows = byId('w8-doe-rows');
    await until(() => rows.textContent.includes('완료'), 'accepted job completed');
    if (mode !== 'legacy') {
      rows.all().find(n => n.textContent === '결과 (1)' && n.tagName === 'BUTTON').click();
      assert.match(rows.textContent, /TEAM_QUOTE/);
      if (mode === 'disconnect') team.connected = false;
      else team.gen++;
      sync({ doc }, team.connected ? 'connected' : 'disconnected');
    }
    assert.doesNotMatch(rows.textContent, /결과 \(|TEAM_QUOTE/);
    assert.equal(rows.children.length, 1);
    view.destroy();
  }
});

function pickLocal(t, files) {
  const picker = t.byId('w8-doe-files');
  picker.files = files;
  picker.dispatchEvent(new Event('change'));
}

test('within one session a team PDF is downloaded once across uncheck, recheck and mid-download toggles', async () => {
  const t = await mountView({ team: { attachments: ONE_ATT } });
  const pdf = gate();
  const download = t.team.getPaperAttachment;
  t.team.getPaperAttachment = async id => { const blob = await download.call(t.team, id); await pdf.promise; return blob; };
  t.view.show();
  await until(() => t.byId('w8-doe-att-list').children.length === 1, 'attachments listed');
  toggle(t.inputIn('w8-doe-att-list')[0]);
  toggle(t.inputIn('w8-doe-att-list')[0], false);
  toggle(t.inputIn('w8-doe-att-list')[0]);
  pdf.open();
  await until(() => t.byId('w8-doe-att-list').textContent.includes('정답지 없음'), 'badge shown');
  toggle(t.inputIn('w8-doe-att-list')[0], false);
  toggle(t.inputIn('w8-doe-att-list')[0]);
  await until(() => t.byId('w8-doe-att-list').textContent.includes('정답지 없음'), 'badge shown again');
  assert.deepEqual(t.calls.getPaperAttachment, ['a1']);
  assert.equal(t.view.state().papers, 1);
  t.view.destroy();
});

test('session generation: same-gen connect keeps caches; disconnect or a new gen drops team PDFs and refetches', async () => {
  const hash = sha(PDF_TEAM);
  const t = await mountView({ team: { attachments: ONE_ATT, keys: { [hash]: { available: true, week: 'W3', defectCount: 5 } } } });
  t.view.show();
  await until(() => t.byId('w8-doe-att-list').children.length === 1, 'attachments listed');
  toggle(t.inputIn('w8-doe-att-list')[0]);
  await until(() => t.byId('w8-doe-att-list').textContent.includes('공개 정답지 ✓'), 'badge shown');
  sync(t, 'connected');
  await settle();
  assert.equal(t.calls.listAnswerKeyMetas, 1, 'same generation reuses the index');
  assert.deepEqual(t.calls.getPaperAttachment, ['a1']);
  assert.equal(t.view.state().papers, 1);

  t.team.connected = false;
  t.team.gen++;
  sync(t, 'disconnected');
  assert.equal(t.view.state().papers, 0, 'team PDFs of the old session leave at once');
  t.team.connected = true;
  t.team.gen++;
  sync(t, 'connected');
  await settle();
  assert.equal(t.calls.listAnswerKeyMetas, 2, 'a new generation reads the index again');
  toggle(t.inputIn('w8-doe-att-list')[0]);
  await until(() => t.byId('w8-doe-att-list').textContent.includes('공개 정답지 ✓'), 'badge shown in the new session');
  assert.deepEqual(t.calls.getPaperAttachment, ['a1', 'a1'], 'a new generation downloads again');

  const index = gate();
  t.team.answerKeyIndex = async () => { await index.promise; return { items: { [sha(PDF_A)]: { week: 'OLD', defectCount: 9 } } }; };
  t.team.gen++;
  pickLocal(t, [new File([PDF_A], 'a.pdf')]);
  await until(() => t.byId('w8-doe-local-list').textContent.includes('정답지 확인 중…'), 'local waits for the index');
  t.team.gen++;
  index.open();
  await settle();
  assert.match(t.byId('w8-doe-local-list').textContent, /정답지 확인 중…/, 'a stale index never fills the badge');
  t.byId('w8-doe-start').click();
  assert.equal(t.view.state().papers, 1, 'start drops the team PDF whose generation changed without an event');
  assert.equal(t.byId('w8-doe-att-list').textContent.includes('공개 정답지'), false);

  const expired = gate();
  t.team.answerKeyIndex = async () => { await expired.promise; t.team.connected = false; t.team.gen++; throw Object.assign(new Error('expired'), { status: 401 }); };
  pickLocal(t, [new File([PDF_B], 'b.pdf')]);
  await until(() => t.byId('w8-doe-local-list').textContent.includes('b.pdf'), 'second local added');
  expired.open();
  await until(() => t.byId('w8-doe-local-list').textContent.includes('미채점 (Confluence 미연결)'), 'disconnect mid-lookup clears local gate without sync event');
  t.view.destroy();
});

test('while a reconnect is loading capabilities, local PDFs show the answer-key check and cannot start', async () => {
  const t = await mountView({ team: { connected: false } });
  await addLocal(t, [new File([PDF_A], 'a.pdf')]);
  assert.match(t.byId('w8-doe-local-list').textContent, /미채점/);
  const caps = gate();
  const ai = t.team.aiRequest;
  t.team.aiRequest = async (base, path, opts) => { if (path === '/v1/ai/capabilities') await caps.promise; return ai.call(t.team, base, path, opts); };
  t.team.connected = true;
  t.team.gen++;
  sync(t, 'connected');
  assert.match(t.byId('w8-doe-local-list').textContent, /정답지 확인 중…/);
  t.byId('w8-doe-start').click();
  assert.equal(t.byId('w8-doe-queue-status').textContent, 'PDF와 정답지 여부를 확인하는 중이에요. 잠시 후 다시 눌러 주세요.');
  assert.equal(t.rec.runners.length, 1);
  caps.open();
  await until(() => t.byId('w8-doe-local-list').textContent.includes('정답지 없음'), 'answer key resolved');
  t.byId('w8-doe-start').click();
  assert.equal(t.rec.runners.length, 2);
  t.view.destroy();
});

test('a failed index read falls back to the single lookup and is retried on the next selection', async () => {
  const hashA = sha(PDF_A);
  const t = await mountView({ team: { keys: { [hashA]: { available: true, week: 'W4', defectCount: 3 } } } });
  t.team.answerKeyIndex = async () => { throw Object.assign(new Error('rate limited'), { status: 429 }); };
  await addLocal(t, [new File([PDF_A], 'a.pdf')]);
  assert.match(t.byId('w8-doe-local-list').textContent, /공개 정답지 ✓ \(W4 · 3결함\)/);
  assert.deepEqual(t.calls.getAnswerKeyMeta, [hashA]);
  t.team.answerKeyIndex = async () => ({ items: { [sha(PDF_B)]: { week: 'W5', defectCount: 1 } } });
  pickLocal(t, [new File([PDF_B], 'b.pdf')]);
  await until(() => t.byId('w8-doe-local-list').textContent.includes('W5 · 1결함'), 'second badge from the index');
  assert.equal(t.calls.listAnswerKeyMetas, 2);
  assert.deepEqual(t.calls.getAnswerKeyMeta, [hashA]);
  t.view.destroy();
});

test('an index miss means no answer key without a single lookup', async () => {
  const t = await mountView();
  await addLocal(t, [new File([PDF_A], 'a.pdf')]);
  assert.match(t.byId('w8-doe-local-list').textContent, /정답지 없음/);
  assert.equal(t.calls.listAnswerKeyMetas, 1);
  assert.deepEqual(t.calls.getAnswerKeyMeta, []);
  t.view.destroy();
});

test('team PDF badge steps from download to answer-key check, and start waits for both', async () => {
  const t = await mountView({ team: { attachments: ONE_ATT } });
  const pdf = gate();
  const index = gate();
  const download = t.team.getPaperAttachment;
  t.team.getPaperAttachment = async id => { const blob = await download.call(t.team, id); await pdf.promise; return blob; };
  t.team.answerKeyIndex = async () => { await index.promise; return { items: {} }; };
  t.view.show();
  await until(() => t.byId('w8-doe-att-list').children.length === 1, 'attachments listed');
  assert.equal(t.calls.listAnswerKeyMetas, 1, 'opening the view reads the index ahead');
  toggle(t.inputIn('w8-doe-att-list')[0]);
  assert.match(t.byId('w8-doe-att-list').textContent, /PDF 불러오는 중…/);
  const blocked = 'PDF와 정답지 여부를 확인하는 중이에요. 잠시 후 다시 눌러 주세요.';
  t.byId('w8-doe-start').click();
  assert.equal(t.byId('w8-doe-queue-status').textContent, blocked);
  pdf.open();
  await until(() => t.byId('w8-doe-att-list').textContent.includes('정답지 확인 중…'), 'answer-key step');
  t.byId('w8-doe-start').click();
  assert.equal(t.byId('w8-doe-queue-status').textContent, blocked);
  index.open();
  await until(() => t.byId('w8-doe-att-list').textContent.includes('정답지 없음'), 'answer key resolved');
  assert.equal(t.calls.listAnswerKeyMetas, 1);
  assert.deepEqual(t.calls.getAnswerKeyMeta, []);
  assert.equal(t.rec.runners.length, 1);
  t.view.destroy();
});

test('local PDFs appear one by one and an unreadable file shows its own badge', async () => {
  const t = await mountView({ team: { connected: false } });
  const read = gate();
  const bad = { name: 'bad.pdf', arrayBuffer: async () => { await read.promise; throw new Error('read failed'); } };
  pickLocal(t, [bad, new File([PDF_A], 'a.pdf')]);
  await until(() => t.byId('w8-doe-local-list').textContent.includes('미채점 (Confluence 미연결)'), 'readable file shown first');
  assert.match(t.byId('w8-doe-local-list').textContent, /파일 확인 중…/);
  read.open();
  await until(() => t.byId('w8-doe-local-list').textContent.includes('PDF를 읽지 못했어요.'), 'failed file badge');
  t.view.destroy();
});

test('open-access AI runs unsigned even when Confluence is connected, still auto-grades, and ignores mid-batch Confluence changes', async () => {
  globalThis.__falsifyPublicCaps?.clear();
  const vm = require('node:vm');
  const nodeFs = require('node:fs');
  const realCore = require('../dist/w8-doe-core.js');
  const realCsv = require('../dist/w8-csv.js');
  const realBlue = require('../dist/w8-blue.js');
  const gCtx = { window: {}, localStorage: makeStorage(), document: { dispatchEvent() {}, createElement() {} }, CustomEvent: class {} };
  gCtx.globalThis = gCtx;
  vm.runInNewContext(nodeFs.readFileSync(require.resolve('../dist/w8-grading.js'), 'utf8'), gCtx);
  const realGrading = gCtx.window.FalsifyW8Grading;
  const hash = sha(PDF_A);
  const aiCalls = [];
  const doc = makeDoc({ dataset: { syncBase: 'https://staging.example.test' }, getAttribute: () => null });
  const host = doc.createElement('section');
  let connected = true;
  let gen = 5;
  let jobSeq = 0;
  const view = mount(host, {
    doc, storage: makeStorage(), crypto: crypto.webcrypto, paperSync: PaperSync,
    core: realCore, csv: realCsv, grading: realGrading, blue: realBlue,
    prompts: { PRESETS: { blue: [{ tier: 'P0', prompt: 'REAL P0 BODY' }] } },
    config: { apiBase: 'https://prod.example.test', hostedAi: { enabled: true, apiBase: 'https://prod.example.test' }, openAccess: { enabled: true } },
    team: {
      isConnected: () => connected,
      connectionGeneration: () => gen,
      listPaperAttachments: async () => ({ items: [] }),
      listBluePrompts: async () => ({ items: [] }),
      getAnswerKeyMeta: async () => ({ available: true, week: 'W9', defectCount: 1 }),
      listAnswerKeyMetas: async () => ({ items: { [hash]: { week: 'W9', defectCount: 1 } } }),
      aiRequest: async (base, path, opts = {}) => {
        aiCalls.push({ base, path, auth: opts.auth });
        if (opts.auth) throw Object.assign(new Error('cross-origin staging token'), { status: 401, code: 'unauthorized' });
        if (path === '/v1/ai/capabilities') {
          return { enabled: true, openAccess: { enabled: true }, models: ['claude-fable-5-2'], efforts: ['high'], limits: { maxUploadBytes: 33554432, maxPromptChars: 32000, activeJobsPerOwner: 15, jobsPerOwnerHour: 10000 } };
        }
        if (path === '/v1/ai/uploads') return { upload: { id: 'up-open-1', sha256: hash } };
        if (path === '/v1/ai/jobs' && opts.method === 'POST') {
          if (++jobSeq === 1) { connected = false; gen++; }
          return { job: { id: '00000000-0000-4000-8000-00000000000' + jobSeq, state: 'completed', createdAt: '2026-12-21T00:00:00Z', completedAt: '2026-12-21T00:00:05Z',
            result: { status: 'ok', findings: [{ id: 'F1', segmentId: 'p1-b1', verdictLabel: '아님', findingType: 'D1', quote: 'q', rationale: 'r' }], coverage: { complete: true } } } };
        }
        throw new Error('unexpected path ' + path);
      },
      gradeWithPublishedKey: async () => ({
        answerKey: { week: 'W9', defects: [{ defectId: 'D-1', findingType: 'D1' }] },
        grading: { model: 'claude-haiku-5-5', items: [{ defectId: 'D-1', verdict: 'detected', matchedFindingIds: ['F1'], reason: 'ok' }], excludedMatches: [] },
      }),
    },
  });
  mounted.push(view);
  await view.ready;
  const byId = id => host.all().find(node => node.id === id);
  assert.match(host.textContent, /공개 AI 서버로 실행하고/);
  assert.doesNotMatch(host.textContent, /연결이 끊기면 새 실행을 멈추고/);
  const picker = byId('w8-doe-files');
  picker.files = [new File([PDF_A], 'a.pdf')];
  picker.dispatchEvent(new Event('change'));
  await until(() => byId('w8-doe-local-list').textContent.includes('공개 정답지 ✓'), 'answer key badge shown');
  byId('w8-doe-repeats').value = '2';
  byId('w8-doe-repeats').dispatchEvent(new Event('input'));
  byId('w8-doe-start').click();
  await until(() => byId('w8-doe-rows').textContent.split('완료 · 채점됨').length - 1 === 2, 'both open-access runs finish and grade');
  assert.ok(aiCalls.length >= 4 && aiCalls.every(c => c.auth === false), 'every AI call stays unsigned');
  assert.equal(byId('w8-doe-alert').textContent, '', 'mid-batch Confluence change never triggers authPaused');
  assert.equal(byId('w8-doe-reconnect').hidden, true);
  view.destroy();
});

test('server-advertised openAccess capabilities also run batches unsigned', async () => {
  globalThis.__falsifyPublicCaps?.clear();
  const t = await mountView({ team: { connected: true } });
  const prev = t.team.aiRequest;
  t.team.aiRequest = async (base, path, opts = {}) => {
    const res = await prev(base, path, opts);
    return path === '/v1/ai/capabilities' ? { ...res, openAccess: { enabled: true } } : res;
  };
  sync(t, 'connected');
  await until(() => t.host.textContent.includes('공개 AI 서버로 실행하고'), 'server openAccess updates mode');
  await addLocal(t, [new File([PDF_A], 'a.pdf')]);
  t.byId('w8-doe-start').click();
  const runner = t.rec.runners.at(-1);
  assert.equal(runner.deps.authMode, 'atl');
  assert.equal(runner.deps.aiAuth, false);
  await runner.deps.aiRequest('/v1/ai/jobs', { method: 'POST', body: JSON.stringify({ role: 'blue' }) });
  assert.equal(t.calls.aiRequest.at(-1).opts.auth, false);
  t.view.destroy();
});

test('queue ticks the longest 429 countdown and prioritizes manual blocks and authentication', async ctx => {
  const t = await mountView();
  const runner = t.rec.runners.at(-1);
  const banner = t.byId('w8-doe-alert'), retry = t.byId('w8-doe-retry');
  let now = 10000, tick;
  ctx.mock.method(Date, 'now', () => now);
  ctx.mock.method(globalThis, 'setInterval', (fn, ms) => { assert.equal(ms, 1000); tick = fn; return 1; });
  ctx.mock.method(globalThis, 'clearInterval', () => {});
  const submit = { until: now + 4500 };
  runner.emit({ runs: [{ state: 'pending' }], cooldown: { submit, upload: { until: now + 1500 } } });
  assert.match(banner.textContent, /5초 뒤 자동으로/);
  assert.equal(retry.disabled, true);
  now += 1000;
  tick();
  assert.match(banner.textContent, /4초 뒤 자동으로/);
  for (const [reason, message] of [
    ['rate_limited', '서버 요청 한도에 도달했어요. 잠시 뒤 [실패만 재시도]로 다시 보내 주세요.'],
    ['server', '서버 오류로 접수 여부를 확인할 수 없어요. 잠시 뒤 [실패만 재시도]를 눌러 주세요.'],
    ['network', '서버 응답을 받지 못했어요. 잠시 뒤 [실패만 재시도]를 눌러 주세요.'],
  ]) {
    runner.emit({ cooldown: { submit, upload: { blocked: true, reason } } });
    assert.equal(banner.textContent, message);
    assert.equal(retry.disabled, false);
  }
  const before = runner.calls.length;
  retry.click();
  runner.emit({ paused: true });
  assert.equal(retry.disabled, true);
  retry.click();
  assert.equal(runner.state.paused, true);
  runner.emit({ paused: false, authPaused: true });
  assert.match(banner.textContent, /Confluence/);
  assert.equal(retry.disabled, true);
  retry.click();
  assert.equal(runner.state.authPaused, true);
  assert.deepEqual(runner.calls.slice(before), [['retryFailed']]);
  t.view.destroy();
});

test('the last failed run keeps Resume available and a restored poll failure can retry without a prompt', async () => {
  const t = await mountView();
  const runner = t.rec.runners.at(-1);
  const pause = t.byId('w8-doe-pause'), retry = t.byId('w8-doe-retry'), rows = t.byId('w8-doe-rows');
  runner.emit({ paused: true, runs: [{ state: 'running' }] });
  runner.emit({ runs: [{ state: 'failed', error: 'upload_expired', promptText: 'blue' }] });
  assert.match(rows.textContent, /실패 · PDF 재선택 필요/);
  assert.equal(retry.disabled, true);
  assert.equal(pause.textContent, '재개');
  assert.equal(pause.disabled, false);
  pause.click();
  assert.equal(retry.disabled, false);
  runner.emit({ runs: [{ state: 'failed', error: 'provider_error', promptText: '', jobId: 'job' }] });
  assert.equal(retry.disabled, true);
  runner.emit({ runs: [{ state: 'failed', error: 'poll_failed', promptText: '', jobId: 'job' }] });
  assert.match(rows.textContent, /실패 · 상태 조회 재시도/);
  assert.equal(retry.disabled, false);
  retry.click();
  assert.deepEqual(runner.calls.at(-1), ['retryFailed']);
  t.view.destroy();
});

const detailJob = (findings = [{ id: 'F1', quote: 'TEAM_QUOTE' }]) => ({ job: { state: 'completed', result: { findings } } });
const expiredJob = { job: { state: 'completed' } };

async function restoredView(readJob, count = 1) {
  const core = require('../dist/w8-doe-core.js'), csv = require('../dist/w8-csv.js');
  const doc = makeDoc(), host = doc.createElement('section'), storage = makeStorage();
  const { team } = makeTeam(), reads = [], grades = [], downloads = [];
  const runs = Array.from({ length: count }, (_, i) => ({ seq: i + 1, runKey: 'r' + i, jobId: 'job' + i, state: 'completed',
    gradeState: 'error', paperIndex: 0, paperHash: sha(PDF_TEAM), model: CAPS.models[0], promptLabel: 'P0', repeatIndex: i + 1,
    observed: i ? null : { findingCount: 1 } }));
  storage.setItem(core.STORAGE_KEY, JSON.stringify({ version: 1, apiBase: AI, authMode: 'atl', connectionGen: team.gen,
    teamBatchGen: team.gen, batchId: 'previous', runs }));
  storage.setItem(csv.STORAGE_KEY, JSON.stringify({ participant: 'Kim', condition: 'W12-A' }));
  team.aiRequest = async (_, path) => {
    if (path.endsWith('/capabilities')) return { ...CAPS, models: [CAPS.models[0]] };
    if (path.endsWith('/uploads')) return { upload: { id: 'up', sha256: sha(PDF_A) } };
    if (path.endsWith('/jobs')) return { job: { id: 'new', state: 'completed', result: { findings: [] } } };
    reads.push(path);
    return readJob(path);
  };
  team.gradeWithPublishedKey = async (...args) => { grades.push(args); return {}; };
  const events = new EventTarget();
  const context = { addEventListener: events.addEventListener.bind(events), removeEventListener: events.removeEventListener.bind(events),
    setInterval, clearInterval, setTimeout, clearTimeout, TextEncoder, Uint8Array };
  require('node:vm').runInNewContext(SRC, context);
  const view = context.FalsifyW8DoeUi.mount(host, { doc, storage, core, team, prompts: PROMPTS, crypto: globalThis.crypto,
    blue: require('../dist/w8-blue.js'), grading: { canScore: () => true }, config: { hostedAi: { apiBase: AI } },
    csv: { ...csv, triggerDownload: (_, text, name) => downloads.push({ text, name }) } });
  mounted.push(view);
  await view.ready;
  const byId = id => host.all().find(n => n.id === id);
  const button = text => host.all().find(n => n.tagName === 'BUTTON' && n.textContent === text);
  assert.equal(reads.length, 0);
  return { view, byId, button, team, reads, grades, downloads, events, storage, rows: byId('w8-doe-rows'),
    status: byId('w8-doe-queue-status'), download: byId('w8-doe-export-findings') };
}

test('restored count and unknown count both load on demand, expand, then toggle synchronously', async () => {
  const pending = gate();
  const t = await restoredView(() => pending.promise, 2);
  for (const label of ['결과 (1)', '결과 불러오기']) {
    const button = t.button(label);
    button.click();
    assert.equal(t.button('불러오는 중…').disabled, true);
    pending.open(detailJob());
    await until(() => t.rows.textContent.includes('TEAM_QUOTE'), 'opened');
    t.rows.all().find(n => n.getAttribute('aria-expanded') === 'true').click();
    assert.doesNotMatch(t.rows.textContent, /TEAM_QUOTE/);
  }
  assert.equal(t.reads.length, 2);
  assert.equal(t.grades.length, 0);
});

test('restored regrade passes the hosted job ID and reports expired grading results', async () => {
  const t = await restoredView(() => detailJob());
  t.team.gradeWithPublishedKey = async (...args) => {
    t.grades.push(args);
    throw { status: 404, code: 'job_not_found' };
  };
  t.button('재채점').click();
  await until(() => t.rows.textContent.includes('완료 · 보관 만료'), 'expired grade');
  assert.deepEqual(t.grades[0][2], { jobId: 'job0' });
  assert.equal(t.button('재채점'), undefined);
});

test('expired detail and all-expired CSV immediately remove retry and show the expiry label', async () => {
  for (const label of ['결과 (1)', '지적 CSV (15열)']) {
    const t = await restoredView(() => expiredJob);
    assert.ok(t.button('재채점'));
    t.button(label).click();
    await until(() => t.status.textContent.includes('만료'), 'expiry reason');
    assert.match(t.rows.textContent, /완료 · 보관 만료/);
    assert.equal(t.button('재채점'), undefined);
    assert.equal(t.downloads.length, 0);
  }
});

test('findings CSV reads sequentially, uses profile name, omits expired jobs and keeps zero-finding reviews', async () => {
  const pending = gate();
  const t = await restoredView(path => path.endsWith('job0') ? pending.promise : expiredJob, 2);
  t.download.click();
  assert.equal(t.download.disabled, true);
  assert.equal(t.download.textContent, '지적 불러오는 중…');
  assert.deepEqual(t.reads, ['/v1/ai/jobs/job0']);
  pending.open(detailJob());
  await until(() => t.downloads.length, 'partial download');
  assert.equal(t.downloads[0].name, 'falsify-doe-findings.csv');
  assert.match(t.downloads[0].text, /\r\nKim,P1 · P0,.*TEAM_QUOTE/);
  assert.match(t.status.textContent, /1건 제외/);
  assert.match(t.rows.textContent, /완료 · 보관 만료/);
  assert.equal(t.grades.length, 0);
  const empty = await restoredView(() => detailJob([]));
  empty.download.click();
  await until(() => empty.downloads.length, 'header only');
  assert.equal(empty.downloads[0].text.split('\r\n').length, 2);
});

test('account switch while retry GET is pending blocks actual grading and stale buttons', async () => {
  const pending = gate();
  const t = await restoredView(() => pending.promise);
  const retry = t.button('재채점'), detail = t.button('결과 (1)');
  retry.click();
  assert.equal(t.reads.length, 1);
  t.team.gen++;
  pending.open(detailJob());
  await settle();
  assert.equal(t.grades.length, 0);
  assert.doesNotMatch(t.rows.textContent, /재채점|결과 \(|TEAM_QUOTE/);
  assert.equal(t.download.disabled, true);
  retry.click(); detail.click();
  assert.equal(t.reads.length, 1);
});

test('cross-tab storage event hides open details and drops pending export without loading the next job', async () => {
  const pending = gate();
  const t = await restoredView(path => path.endsWith('job0') ? detailJob() : pending.promise, 3);
  t.button('결과 (1)').click();
  await until(() => t.rows.textContent.includes('TEAM_QUOTE'), 'first job opened');
  t.button('결과 불러오기').click();
  t.download.click();
  assert.equal(t.reads.length, 2);
  t.team.connected = false;
  t.events.dispatchEvent(new Event('storage'));
  assert.doesNotMatch(t.rows.textContent, /재채점|결과|TEAM_QUOTE/);
  assert.equal(t.download.disabled, true);
  assert.doesNotMatch(t.rows.textContent, /불러오는 중/);
  pending.open(detailJob());
  await settle();
  assert.equal(t.reads.length, 2);
  assert.equal(t.downloads.length, 0);
  assert.doesNotMatch(t.rows.textContent, /TEAM_QUOTE/);
});

test('starting another batch discards late detail and CSV responses', async () => {
  const pending = gate();
  const t = await restoredView(() => pending.promise);
  await addLocal(t, [new File([PDF_A], 'local.pdf')]);
  t.button('결과 (1)').click();
  t.download.click();
  assert.equal(t.reads.length, 1);
  t.byId('w8-doe-start').click();
  await until(() => t.rows.textContent.includes('결과 (0)'), 'new job completed');
  pending.open(detailJob());
  await settle();
  assert.equal(t.downloads.length, 0);
  assert.equal(t.status.textContent, '');
  assert.doesNotMatch(t.rows.textContent, /TEAM_QUOTE|재채점/);
  t.view.destroy();
});

test('a reconnected team batch permits a fresh start only', async () => {
  const t = await mountView({ team: { attachments: ONE_ATT }, reconnect: () => t.team.connect() });
  t.view.show();
  await until(() => t.inputIn('w8-doe-att-list').length, 'team paper listed');
  toggle(t.inputIn('w8-doe-att-list')[0]);
  await until(() => t.byId('w8-doe-att-list').textContent.includes('정답지 없음'), 'paper ready');
  const control = id => t.byId('w8-doe-' + id);
  control('start').click();
  const runner = t.rec.runners.at(-1);
  const gen = runner.calls.find(([action]) => action === 'start')[1].teamBatchGen;
  assert.equal(gen, t.team.gen);
  runner.getTeamBatchGen = () => gen;
  t.team.connected = false;
  runner.emit({ authPaused: true, paused: true });
  assert.equal(control('reconnect').hidden, false);
  control('reconnect').click();
  await until(() => control('reconnect').hidden, 'reconnected');
  assert.equal(runner.calls.some(([action]) => action === 'resume'), false);
  assert.equal(control('start').disabled, false);
  for (const id of ['pause', 'cancel', 'retry']) assert.equal(control(id).disabled, true);
  assert.equal(control('alert').textContent, 'Confluence 연결이 바뀌어 이전 팀 배치는 이어서 실행할 수 없어요. 현재 연결로 새 실험을 시작해 주세요.');
});

async function chooseTeamPrompt(t) {
  t.team.listBluePrompts = async () => ({ items: [{ attachmentId: 'p', label: 'team prompt' }] });
  t.view.show();
  const check = () => t.byId('w8-doe-team-prompts').all().find(n => n.tagName === 'INPUT');
  await until(check, 'prompt listed');
  toggle(check());
  return check;
}

for (const event of ['disconnected', 'connected', 'storage']) {
  test('selected team prompt leaves the matrix on ' + event, async () => {
    const t = event === 'storage' ? await restoredView(() => detailJob()) : await mountView();
    const check = await chooseTeamPrompt(t);
    await until(() => !t.byId('w8-doe-team-prompts').textContent.includes('불러오는 중'), 'prompt loaded');
    assert.ok(check().checked);
    const hasPrompt = () => t.rec.specs.at(-1).prompts.some(p => p.id.startsWith('team:'));
    if (t.rec) assert.ok(hasPrompt());
    if (event === 'disconnected') t.team.connected = false;
    else t.team.gen++;
    if (event === 'storage') t.events.dispatchEvent(new Event('storage'));
    else sync(t, event);
    assert.equal(check().checked, false);
    if (t.rec) assert.equal(hasPrompt(), false);
  });
}

test('late success and failure from the prior account cannot select a prompt or show its error', async () => {
  for (const fail of [false, true]) {
    const t = await mountView(), pending = Promise.withResolvers();
    t.team.getBluePrompt = () => pending.promise;
    const check = await chooseTeamPrompt(t);
    t.team.gen++;
    if (fail) pending.reject(new Error('OLD_ACCOUNT'));
    else pending.resolve({ text: 'OLD_ACCOUNT' });
    await settle();
    assert.equal(check().checked, false);
    assert.doesNotMatch(t.host.textContent, /OLD_ACCOUNT/);
    assert.ok(t.rec.specs.at(-1).prompts.every(p => !p.id.startsWith('team:')));
  }
});

test('a non-PDF file shows its own error and adds no runs', async () => {
  const t = await mountView();
  await addLocal(t, [new File(['plain text'], 'not-a-pdf.txt')]);
  assert.match(t.byId('w8-doe-local-list').textContent, /PDF 파일만 추가할 수 있어요\./);
  assert.match(t.byId('w8-doe-preview').textContent, /^총 0건/);
  t.byId('w8-doe-start').click();
  assert.equal(t.view.state().runs, 0);
});

test('DOE scroll regions and queue controls have accessible names', async () => {
  const { host } = await mountView();
  const regions = host.all().filter(n => n.className === 'w8-doe-scroll');
  assert.deepEqual(regions.map(n => n.getAttribute('aria-label')), ['실시간 실행 큐 표', '조건별 요약 표', '논문별 반복 SD 표']);
  for (const region of regions) {
    assert.equal(region.tabIndex, 0);
    assert.equal(region.getAttribute('role'), 'region');
  }
  assert.equal(regions[0].all().filter(n => n.tagName === 'TH')[11].textContent, '동작');
  assert.equal(host.all().find(n => n.tagName === 'PROGRESS').getAttribute('aria-labelledby'), 'w8-doe-progress-text');
});

test('DOE view displays anonymous server queue load on open and stays hidden when unavailable', async () => {
  const t = await mountView();
  const baseAi = t.team.aiRequest.bind(t.team);
  t.team.aiRequest = async (base, path, opts) => path === '/v1/ai/queue'
    ? { running: 3, queued: 0, capacity: 15, byModel: { 'claude-opus-5': 2, 'gemini-4-neon': 1 } }
    : baseAi(base, path, opts);
  assert.equal(t.byId('w8-doe-server-queue').hidden, true);
  t.view.show();
  await until(() => !t.byId('w8-doe-server-queue').hidden, 'DOE server queue shown');
  assert.equal(t.byId('w8-doe-server-queue').textContent,
    '서버 현황 · 실행 중 3 / 15 · 대기 0 (여유) · claude-opus-5 2, gemini-4-neon 1');
  t.view.destroy();
});

test('multiple Claude models group into one dropdown box with live selection summary and Escape close', async () => {
  const multiCaps = { ...CAPS, models: ['claude-fable-5-2', 'claude-opus-5-6', 'claude-opus-5-5', 'claude-opus-5', 'gpt-6.3-astra', 'gemini-4-neon'] };
  const doc = makeDoc();
  const host = doc.createElement('section');
  const { team } = makeTeam();
  team.aiRequest = async (_base, path) => (path === '/v1/ai/capabilities' ? multiCaps : {});
  const { core, rec } = makeCore();
  const view = mount(host, {
    doc, team, core, storage: makeStorage(), prompts: PROMPTS, crypto: globalThis.crypto, paperSync: PaperSync,
    csv: { triggerDownload() {} }, blue: { normalizeHostedFindings: f => f, projectGradeFindings: f => f },
    grading: { canScore: () => true }, config: { hostedAi: { apiBase: AI } },
  });
  mounted.push(view);
  await view.ready;
  const group = host.all().find(n => n.id === 'w8-doe-claude-group');
  assert.ok(group, 'Claude models are grouped in #w8-doe-claude-group');
  const summary = group.children[0];
  assert.equal(summary.textContent, 'Claude · claude-fable-5-2');
  assert.equal(group.getAttribute('data-selected'), 'true');
  const checks = group.all().filter(n => n.tagName === 'INPUT' && n.type === 'checkbox');
  assert.equal(checks.length, 4);
  checks[1].checked = true;
  checks[1].dispatchEvent(new Event('change'));
  assert.equal(summary.textContent, 'Claude · 2개 선택');
  assert.deepEqual(rec.specs.at(-1).models, ['claude-fable-5-2', 'gemini-4-neon', 'claude-opus-5-6']);
  group.open = true;
  const esc = new Event('keydown'); esc.key = 'Escape';
  group.dispatchEvent(esc);
  assert.equal(group.open, false);
  view.destroy();
});

async function analyticsView(items) {
  require('../dist/w8-doe-analytics.js');
  require('../dist/w8-doe-analytics-ui.js');
  const t = await mountView();
  t.doc.createElementNS = (_, tag) => new El(tag);
  const requests = [];
  t.team.aiRequest = async (...args) => { requests.push(args); return { items, nextBefore: null }; };
  return { ...t, requests };
}

test('DOE opens on the run tab, loads the archive on demand and downloads valid JSON', async () => {
  const items = [{ archiveId: 'a', model: 'm', paperSlot: 'p', grade: null, findingCount: 2 }];
  const { byId, doc, requests, view, host } = await analyticsView(items);
  const run = byId('w8-doe-tab-run'), analytics = byId('w8-doe-tab-analytics');
  const panel = tab => byId(tab.getAttribute('aria-controls'));
  assert.equal(run.getAttribute('role'), 'tab');
  assert.equal(run.getAttribute('aria-selected'), 'true');
  assert.equal(panel(run).getAttribute('role'), 'tabpanel');
  assert.ok(panel(run).all().includes(byId('w8-doe-preview')));
  assert.equal(panel(analytics).hidden, true);
  assert.equal(requests.length, 0);
  analytics.click();
  assert.equal(panel(run).hidden, true);
  assert.equal(panel(analytics).hidden, false);
  assert.equal(analytics.getAttribute('aria-selected'), 'true');
  await until(() => byId('w8-an-kpis'), 'archive loaded');
  byId('w8-an-download-json').click();
  assert.deepEqual(JSON.parse(await doc.blobs[0].text()).items, items);
  run.click();
  assert.equal(panel(run).hidden, false);
  assert.equal(analytics.getAttribute('aria-selected'), 'false');
  analytics.click();
  assert.deepEqual(requests, [[AI, '/v1/ai/archive?limit=100', { auth: false }]]);
  view.destroy();
  assert.equal(host.children.length, 0);
});

test('recommended A/B selects only P2, keeps two actual matrix cells and clears prior oracle consent', async () => {
  const t = await analyticsView([{ archiveId: 'a', model: CAPS.models[0], effort: 'low', promptLabel: 'P2',
    paperSlot: 'p', externalOracleReq: true, grade: { weightedRecall: 0.7, effectivePrecision: 0.8, unmatched: 5 } }]);
  t.team.listBluePrompts = async () => ({ items: [{ attachmentId: '42', label: 'Team prompt' }] });
  t.view.show();
  await until(() => t.inputIn('w8-doe-team-prompts').length, 'team prompt available');
  toggle(t.inputIn('w8-doe-team-prompts')[0]);
  await until(() => t.rec.specs.at(-1).prompts.some(p => p.id === 'team:42'), 'team prompt loaded');
  await addLocal(t, [new File([PDF_A], 'a.pdf')]);
  t.byId('w8-doe-add-prompt').click();
  const area = t.host.all().find(n => n.tagName === 'TEXTAREA');
  area.value = 'saved prompt';
  area.dispatchEvent(new Event('input'));
  const select = label => t.host.all().find(n => n.getAttribute('aria-label') === label);
  select('외부 오라클').value = 'both';
  select('외부 오라클').dispatchEvent(new Event('change'));
  toggle(t.inputIn('w8-doe-oracle')[0]);
  assert.equal(t.view.state().consent, true);
  t.byId('w8-doe-tab-analytics').click();
  await until(() => t.byId('w8-an-apply-ab'), 'recommendation ready');
  t.byId('w8-an-apply-ab').click();
  assert.equal(t.byId('w8-doe-panel-run').hidden, false);
  const spec = t.rec.specs.at(-1);
  assert.deepEqual(spec.models, [CAPS.models[0]]);
  assert.equal(spec.effortByModel[CAPS.models[0]], 'low');
  assert.deepEqual(spec.prompts.map(p => p.id), ['p2']);
  assert.equal(t.inputIn('w8-doe-team-prompts')[0].checked, false);
  assert.equal(t.host.all().find(n => n.tagName === 'TEXTAREA').value, 'saved prompt');
  assert.equal(select('2단계 자체 검증').value, 'both');
  assert.equal(select('외부 오라클').value, 'on');
  assert.equal(t.byId('w8-doe-oracle').hidden, false);
  assert.equal(t.inputIn('w8-doe-oracle')[0].checked, false);
  assert.equal(t.view.state().consent, false);
  assert.match(t.host.textContent, /동의 체크박스를 직접 확인/);
  assert.equal(require('../dist/w8-doe-core.js').expandMatrix(spec, CAPS).cellCount, 2);
});

test('a manual recommendation asks for a prompt and drops unavailable models', async () => {
  const t = await analyticsView([{ archiveId: 'b', model: 'retired', effort: 'high', promptLabel: 'custom',
    paperSlot: 'p', grade: { weightedRecall: 0.7, effectivePrecision: 0.8 } }]);
  t.byId('w8-doe-tab-analytics').click();
  await until(() => t.byId('w8-an-apply-ab'), 'manual recommendation ready');
  t.byId('w8-an-apply-ab').click();
  assert.match(t.host.textContent, /프롬프트를 직접 선택하거나 입력/);
  assert.match(t.host.textContent, /사용할 수 없는 모델/);
  assert.deepEqual(t.rec.specs.at(-1).prompts, []);
  assert.deepEqual(t.rec.specs.at(-1).models, [CAPS.models[0]]);
  assert.equal(t.byId('w8-doe-oracle').hidden, true);
  assert.equal(t.view.state().consent, false);
});

test('reloaded team PDF batch keeps retry-failed active, rehydrates PDF and team prompt, and reruns failed jobs only', async () => {
  const core = require('../dist/w8-doe-core.js');
  const blue = { normalizeHostedFindings: x => x, projectGradeFindings: x => x }, grading = { canScore: () => true };
  const storage = makeStorage();
  const teamHash = sha(PDF_TEAM);
  storage.setItem(core.STORAGE_KEY, JSON.stringify({
    version: 1, apiBase: AI, authMode: 'atl', autoGrade: false, teamBatchGen: 3, connectionGen: 3,
    batchId: 'b-p20', createdAt: '2026-12-23T00:00:00.000Z',
    runs: [
      { runKey: 'ok1', batchId: 'b-p20', seq: 1, paperIndex: 0, paperHash: teamHash, paperAttachmentId: 'att-p20',
        cellKey: 'c1', model: CAPS.models[0], effort: 'high', promptId: 'team:77', promptLabel: 'W8 팀 · P20',
        twoPass: false, useVisual: false, externalOracle: false, teamUp: false, codeVerify: false, repeatIndex: 1,
        state: 'completed', jobId: 'job-ok', gradeState: 'none', gradeError: '', observed: { findingCount: 0 },
        error: '', startedAt: 1, completedAt: 2, durationSec: 1, usage: null, metrics: null },
      { runKey: 'fail1', batchId: 'b-p20', seq: 2, paperIndex: 0, paperHash: teamHash, paperAttachmentId: 'att-p20',
        cellKey: 'c1', model: CAPS.models[0], effort: 'high', promptId: 'team:77', promptLabel: 'W8 팀 · P20',
        twoPass: false, useVisual: false, externalOracle: false, teamUp: false, codeVerify: false, repeatIndex: 2,
        state: 'failed', jobId: 'job-fail', gradeState: 'none', gradeError: '', observed: null,
        error: 'provider_unavailable', startedAt: 1, completedAt: 2, durationSec: 1, usage: null, metrics: null },
    ],
  }));
  const doc = makeDoc(), host = doc.createElement('section');
  const { team, calls } = makeTeam({ gen: 3, attachments: [{ attachmentId: 'att-p20', title: 'P20.pdf' }] });
  team.getBluePrompt = async id => ({ text: 'TEAM_PROMPT_BODY_' + id });
  const submitted = [];
  team.aiRequest = async (_, path, opts) => {
    if (path === '/v1/ai/capabilities') return { ...CAPS, models: [CAPS.models[0]] };
    if (path === '/v1/ai/uploads') return { upload: { id: 'up-p20', sha256: teamHash } };
    if (path === '/v1/ai/jobs') { submitted.push(opts.body); return { job: { id: 'job-retried', state: 'completed', result: { status: 'ok', findings: [] } } }; }
    return {};
  };
  const view = mount(host, { doc, team, core, blue, grading, storage, crypto: globalThis.crypto,
    config: { hostedAi: { apiBase: AI } }, prompts: PROMPTS });
  await view.ready;
  const byId = id => host.all().find(node => node.id === id);
  assert.match(byId('w8-doe-rows').textContent, /실패 · 모델 일시 오류/);
  assert.equal(byId('w8-doe-retry').disabled, false, 'recoverable team batch keeps retry-failed active after reload');
  byId('w8-doe-retry').click();
  await until(() => submitted.length === 1 && byId('w8-doe-rows').textContent.includes('완료') && !byId('w8-doe-rows').textContent.includes('실패'), 'failed run retried and completed');
  assert.equal(submitted[0].prompt, 'TEAM_PROMPT_BODY_77');
  assert.deepEqual(calls.getPaperAttachment, ['att-p20']);
  view.destroy();
});

test('reloaded local PDF shows retry guidance and re-enables retry once the matching PDF is selected again', async () => {
  const core = require('../dist/w8-doe-core.js');
  const blue = { normalizeHostedFindings: x => x, projectGradeFindings: x => x }, grading = { canScore: () => true };
  const storage = makeStorage();
  const localHash = sha(PDF_A);
  const doc = makeDoc(), host = doc.createElement('section');
  const { team } = makeTeam({ connected: false });
  storage.setItem(core.STORAGE_KEY, JSON.stringify({
    version: 1, apiBase: AI, authMode: 'public', autoGrade: false, teamBatchGen: null, connectionGen: team.gen,
    batchId: 'b-loc', createdAt: '2026-12-23T00:00:00.000Z',
    runs: [{ runKey: 'f1', batchId: 'b-loc', seq: 1, paperIndex: 0, paperHash: localHash, cellKey: 'c1',
      model: CAPS.models[0], effort: 'high', promptId: 'p0', promptLabel: 'P0', twoPass: false, useVisual: false,
      externalOracle: false, teamUp: false, codeVerify: false, repeatIndex: 1, state: 'failed', jobId: 'job-f1',
      gradeState: 'none', gradeError: '', observed: null, error: 'timeout', startedAt: 1, completedAt: 2,
      durationSec: 1, usage: null, metrics: null }],
  }));
  const submitted = [];
  team.aiRequest = async (_, path, opts) => {
    if (path === '/v1/ai/capabilities') return { ...CAPS, models: [CAPS.models[0]] };
    if (path === '/v1/ai/uploads') return { upload: { id: 'up-loc', sha256: localHash } };
    if (path === '/v1/ai/jobs') { submitted.push(opts.body); return { job: { id: 'job-ok2', state: 'completed', result: { status: 'ok', findings: [] } } }; }
    return {};
  };
  const view = mount(host, { doc, team, core, blue, grading, storage, crypto: globalThis.crypto,
    config: { hostedAi: { apiBase: AI } }, prompts: PROMPTS });
  await view.ready;
  const byId = id => host.all().find(node => node.id === id);
  assert.equal(byId('w8-doe-retry').disabled, true);
  assert.match(byId('w8-doe-queue-status').textContent, /같은 PDF를 다시 선택하면/);
  const picker = byId('w8-doe-files');
  picker.files = [new File([PDF_A], 'local.pdf')];
  picker.dispatchEvent(new Event('change'));
  await until(() => byId('w8-doe-retry').disabled === false, 'matching local PDF re-enables retry-failed');
  assert.equal(byId('w8-doe-queue-status').textContent, '');
  byId('w8-doe-retry').click();
  await until(() => submitted.length === 1 && !byId('w8-doe-rows').textContent.includes('실패'), 'local PDF failed run retried');
  assert.equal(submitted[0].prompt, 'BLUE P0 BODY');
  view.destroy();
});

const TEAM_STALE = 'Confluence 연결이 바뀌어 이전 팀 배치는 이어서 실행할 수 없어요.';
const savedRun = (seq, over) => ({ runKey: 'r' + seq, batchId: 'b', seq, paperIndex: 0, paperHash: sha(PDF_A), cellKey: 'c1', model: CAPS.models[0],
  effort: 'high', promptId: 'p0', promptLabel: 'P0', repeatIndex: seq, state: 'failed', jobId: 'job-' + seq, gradeState: 'none', error: 'timeout', metrics: null, ...over });

// The real engine restoring a saved batch into a freshly loaded page.
async function reloadedView(runs, { connected = false, saved = {}, attachments = [] } = {}) {
  const core = require('../dist/w8-doe-core.js');
  const doc = makeDoc(), host = doc.createElement('section'), storage = makeStorage();
  const { team, calls } = makeTeam({ connected, attachments });
  storage.setItem(core.STORAGE_KEY, JSON.stringify({ version: 1, apiBase: AI, authMode: connected ? 'atl' : 'public', autoGrade: false,
    teamBatchGen: null, connectionGen: team.gen, batchId: 'b', createdAt: '2026-12-23T00:00:00.000Z', runs, ...saved }));
  const submitted = [];
  team.aiRequest = async (_, path, opts) => {
    if (path === '/v1/ai/capabilities') return { ...CAPS, models: [CAPS.models[0]] };
    if (path === '/v1/ai/uploads') return { upload: { id: 'up', sha256: sha(opts.body) } };
    if (path === '/v1/ai/jobs') { submitted.push(opts.body); return { job: { id: 'new' + submitted.length, state: 'completed', result: { findings: [] } } }; }
    return { job: { state: 'completed' } };
  };
  const view = mount(host, { doc, team, core, storage, prompts: PROMPTS, crypto: globalThis.crypto, paperSync: PaperSync,
    blue: { normalizeHostedFindings: x => x, projectGradeFindings: x => x }, grading: { canScore: () => true }, config: { hostedAi: { apiBase: AI } } });
  mounted.push(view);
  await view.ready;
  const byId = id => host.all().find(node => node.id === id);
  const button = text => host.all().find(node => node.tagName === 'BUTTON' && node.textContent === text);
  return { view, host, doc, team, calls, core, storage, submitted, byId, button, retry: byId('w8-doe-retry'), rows: byId('w8-doe-rows'),
    status: byId('w8-doe-queue-status'), alert: byId('w8-doe-alert') };
}
const repick = (t, bytes, name) => {
  t.byId('w8-doe-files').files = [new File([bytes], name)];
  t.byId('w8-doe-files').dispatchEvent(new Event('change'));
};

test('a new user:1 prompt never stands in for the lost prompt of a reloaded user:1 run', async () => {
  const t = await reloadedView([savedRun(1, { promptId: 'user:1' })]);
  t.byId('w8-doe-add-prompt').click();
  const area = t.host.all().find(node => node.tagName === 'TEXTAREA');
  area.value = 'DIFFERENT PROMPT';
  area.dispatchEvent(new Event('input'));
  await addLocal(t, [new File([PDF_A], 'a.pdf')]);
  assert.equal(t.retry.disabled, true);
  assert.match(t.status.textContent, /사용자 프롬프트 원문이 비워져/);
  t.retry.click();
  await settle();
  assert.equal(t.submitted.length, 0);
});

test('typing a prompt repaints the queue without replacing the textarea', async () => {
  const t = await mountView();
  t.byId('w8-doe-add-prompt').click();
  const area = () => t.host.all().find(node => node.tagName === 'TEXTAREA');
  const before = area(), summarize = t.core.summarizeBatch;
  let paints = 0;
  t.core.summarizeBatch = runs => { paints++; return summarize(runs); };
  before.value = 'x';
  before.dispatchEvent(new Event('input'));
  assert.equal(paints, 1);
  assert.equal(area(), before);
});

test('reloaded unsent runs name the missing PDF, reject a different one and retry with the original', async () => {
  const t = await reloadedView([savedRun(1, { state: 'pending', jobId: '', error: '' })]);
  const tag = 'P1 (' + sha(PDF_A).slice(0, 8) + ')';
  assert.ok(t.rows.textContent.includes(tag));
  assert.match(t.rows.textContent, /중단 · 새로고침으로 중단됨/);
  assert.ok(t.status.textContent.includes(tag));
  assert.match(t.status.textContent, /같은 PDF를 다시 선택하면/);
  repick(t, PDF_B, 'wrong.pdf');
  await until(() => t.status.textContent.includes('해시가 달라요'), 'mismatch reported');
  assert.equal(t.retry.disabled, true);
  repick(t, PDF_A, 'original.pdf');
  await until(() => t.status.textContent === '', 'match clears the message');
  assert.equal(t.retry.disabled, false);
  assert.match(t.rows.textContent, /original\.pdf/);
  assert.doesNotMatch(t.storage.getItem(t.core.STORAGE_KEY), /original\.pdf|BLUE P0 BODY/);
  t.retry.click();
  await until(() => t.submitted.length === 1, 'unsent run submitted');
  assert.equal(t.submitted[0].prompt, 'BLUE P0 BODY');
});

test('a reloaded team paper shows its attachment title once the list loads', async () => {
  const t = await reloadedView([savedRun(1, { paperAttachmentId: 'a1' })], { connected: true, attachments: ONE_ATT });
  assert.doesNotMatch(t.rows.textContent, /one\.pdf/);
  t.view.show();
  await until(() => t.rows.textContent.includes('one.pdf'), 'title resolved');
});

test('a batch saved on another connection is announced until a new batch replaces it', async () => {
  const t = await reloadedView([savedRun(1), savedRun(2)], { saved: { authMode: 'atl' } });
  assert.equal(t.view.state().runs, 0);
  assert.equal(t.alert.textContent, '이전 Confluence 연결에서 실행한 배치(2건)는 연결 변경으로 복원하지 않았어요. 새 실험을 시작하면 이전 기록이 교체됩니다.');
  await addLocal(t, [new File([PDF_A], 'a.pdf')]);
  assert.match(t.alert.textContent, /복원하지 않았어요/);
  t.byId('w8-doe-start').click();
  assert.equal(t.alert.textContent, '');
});

test('an unrelated storage write keeps the draft and open detail; a cross-tab disconnect shows the stale alert', async () => {
  const t = await restoredView(() => detailJob());
  t.button('결과 (1)').click();
  await until(() => t.rows.textContent.includes('TEAM_QUOTE'), 'detail opened');
  t.byId('w8-doe-add-prompt').click();
  const area = () => t.byId('w8-doe-panel-run').all().find(node => node.tagName === 'TEXTAREA');
  const draft = area();
  t.events.dispatchEvent(new Event('storage'));
  assert.equal(area(), draft);
  assert.match(t.rows.textContent, /TEAM_QUOTE/);
  assert.equal(t.byId('w8-doe-alert').textContent, '');
  t.team.connected = false;
  t.events.dispatchEvent(new Event('storage'));
  assert.equal(t.byId('w8-doe-alert').textContent, TEAM_STALE + ' 현재 연결로 새 실험을 시작해 주세요.');
  assert.equal(t.byId('w8-doe-reconnect').hidden, false);
  assert.doesNotMatch(t.rows.textContent, /TEAM_QUOTE/);
});

test('the team auth event refreshes the queue until the view is destroyed', async () => {
  const t = await mountView();
  const auth = status => t.doc.dispatchEvent(new CustomEvent('falsify:w8-team-auth', { detail: { status } }));
  t.rec.runners[0].getTeamBatchGen = () => 3;
  t.team.connected = false;
  auth('disconnected');
  assert.ok(t.byId('w8-doe-alert').textContent.startsWith(TEAM_STALE));
  assert.equal(t.byId('w8-doe-reconnect').hidden, false);
  await settle();
  t.view.destroy();
  const calls = t.calls.aiRequest.length;
  t.team.gen++;
  auth('connected');
  await settle();
  assert.equal(t.calls.aiRequest.length, calls);
});

test('a connection change while retry reloads its data explains the stale team batch', async () => {
  for (const fail of [false, true]) {
    const t = await reloadedView([savedRun(1, { paperHash: sha(PDF_TEAM), paperAttachmentId: 'a1' })], { connected: true, saved: { teamBatchGen: 3 } });
    const pending = Promise.withResolvers();
    t.team.getPaperAttachment = () => pending.promise;
    t.retry.click();
    assert.match(t.status.textContent, /다시 불러오는 중/);
    t.team.gen++;
    if (fail) pending.reject(new Error('Atlassian 연결을 취소했습니다.'));
    else pending.resolve(new Blob([PDF_TEAM]));
    await until(() => t.status.textContent === TEAM_STALE, 'stale batch explained');
    assert.equal(t.submitted.length, 0);
  }
});

test('the automatic retry hint does not overwrite an expired result message', async () => {
  const t = await reloadedView([savedRun(1), savedRun(2, { state: 'completed', error: '' })]);
  assert.match(t.status.textContent, /같은 PDF를 다시 선택하면/);
  for (const label of ['결과 불러오기', '지적 CSV (15열)']) {
    t.button(label).click();
    await until(() => t.status.textContent.includes('만료'), label);
    repick(t, enc('not a pdf'), 'note.txt');
    await settle();
    assert.equal(t.status.textContent, '결과 보관 기간이 만료됐어요.', 'later repaints keep it');
  }
});

for (const [name, list, id, moreText] of [['PDF', 'listPaperAttachments', 'w8-doe-att-list', '더 보기'], ['prompt', 'listBluePrompts', 'w8-doe-team-prompts', '팀 프롬프트 더 보기']]) {
  test('a double click on more team ' + name + 's loads one page, drops duplicates and never blocks a reset', async () => {
    const t = await mountView(), cursors = [];
    const item = attachmentId => ({ attachmentId, title: attachmentId, label: attachmentId });
    let pending = Promise.withResolvers();
    t.team[list] = ({ cursor } = {}) => { cursors.push(cursor); return cursor ? pending.promise : Promise.resolve({ items: [item('a1')], nextCursor: 'c1' }); };
    const more = t.button(moreText);
    t.view.show();
    await until(() => t.inputIn(id).length === 1 && !more.disabled, 'first page');
    more.dispatchEvent(new Event('click'));
    more.dispatchEvent(new Event('click'));
    assert.deepEqual(cursors, [undefined, 'c1']);
    assert.equal(more.disabled, true);
    pending.resolve({ items: [item('a1'), item('a2')], nextCursor: 'c2' });
    await until(() => !more.disabled, 'second page');
    assert.equal(t.inputIn(id).length, 2);

    pending = Promise.withResolvers();
    more.click();
    sync(t, 'connected');
    await until(() => cursors.length === 4 && !more.disabled, 'reset during a pending page');
    pending.resolve({ items: [item('late')], nextCursor: 'c9' });
    await settle();
    assert.doesNotMatch(t.byId(id).textContent, /late/);
    assert.equal(t.inputIn(id).length, 1);
  });
}

test('an empty selected prompt gets its own start message', async () => {
  const t = await mountView({ team: { connected: false } });
  await addLocal(t, [new File([PDF_A], 'a.pdf')]);
  toggle(t.host.all().find(node => node.tagName === 'LABEL' && node.textContent.startsWith('기본 BLUE')).children[0], false);
  t.byId('w8-doe-start').click();
  assert.equal(t.byId('w8-doe-queue-status').textContent, '논문, 모델, 프롬프트를 하나 이상 골라 주세요.');
  t.byId('w8-doe-add-prompt').click();
  t.byId('w8-doe-start').click();
  assert.equal(t.byId('w8-doe-queue-status').textContent, '선택한 프롬프트 내용이 비어 있어요. 내용을 입력하거나 기본 프롬프트를 골라 주세요.');
  assert.equal(t.rec.runners.length, 1);
});

test('analytics reload once after new completions, also for equal one-run batches and on reopening the view', async () => {
  const t = await analyticsView([]);
  const analytics = t.byId('w8-doe-tab-analytics'), run = t.byId('w8-doe-tab-run');
  const archive = () => t.requests.filter(([, path]) => path.startsWith('/v1/ai/archive')).length;
  const complete = gradeState => t.rec.runners.at(-1).emit({ runs: [{ runKey: 'k', state: 'completed', gradeState }] });
  const reopen = () => { run.click(); analytics.click(); };
  analytics.click();
  reopen();
  analytics.click();
  await settle();
  assert.equal(archive(), 1, 'idle switches use the cache');
  await addLocal(t, [new File([PDF_A], 'a.pdf')]);
  for (const expected of [2, 3]) {
    t.byId('w8-doe-start').click();
    complete('none');
    reopen();
    reopen();
    await settle();
    assert.equal(archive(), expected);
  }
  complete('graded');
  t.view.show();
  t.view.show();
  await settle();
  assert.equal(archive(), 4, 'grading refreshes the open tab when the view is shown again');
});

test('the JSON export carries the batch start time, skipped notes and auth mode', async () => {
  const t = await mountView({ team: { connected: false } });
  await addLocal(t, [new File([PDF_A], 'a.pdf')]);
  t.byId('w8-doe-start').click();
  const started = Date.now();
  await settle();
  let meta;
  t.core.exportBatchJson = (runs, summary, value) => { meta = value; return '{}'; };
  t.byId('w8-doe-export-json').click();
  assert.ok(Date.parse(meta.createdAt) <= started && Date.parse(meta.exportedAt) > started);
  assert.deepEqual([meta.skippedNotes, meta.authMode], [['gemini-4-neon: 시각 첨부 미지원'], 'public']);
  assert.match(t.host.textContent, /옵션\(2P\/V\/O\/T\/C\)/);
  assert.match(t.host.textContent, /T=팀업 분업 · C=수치 검증/);
});

async function capturedAnalytics(opts) {
  require('../dist/w8-doe-analytics.js');
  require('../dist/w8-doe-analytics-ui.js');
  const real = globalThis.FalsifyW8DoeAnalyticsUi;
  let deps;
  globalThis.FalsifyW8DoeAnalyticsUi = { mount: (_, d) => { deps = d; return { load() {}, destroy() {} }; } };
  try { return { ...await mountView(opts), deps }; } finally { globalThis.FalsifyW8DoeAnalyticsUi = real; }
}
const AB = { models: [CAPS.models[0]], prompts: [{ id: 'p2' }], effortByModel: {}, needsManualPrompt: false,
  ...Object.fromEntries(['twoPass', 'useVisual', 'externalOracle', 'teamUp', 'codeVerify'].map(key => [key + 'Levels', [false]])) };
const type = (input, value) => { input.value = value; input.dispatchEvent(new Event('input')); };

test('DOE tabs rove one tab stop, follow arrow, Home and End keys, and open the run tab for analytics', async () => {
  const t = await capturedAnalytics();
  const run = t.byId('w8-doe-tab-run'), analytics = t.byId('w8-doe-tab-analytics');
  const list = t.host.all().find(node => node.getAttribute('role') === 'tablist');
  const press = (key, extra) => {
    const event = Object.assign(new Event('keydown', { cancelable: true }), { key, ...extra });
    list.dispatchEvent(event);
    return event.defaultPrevented;
  };
  const onTab = (tab, label) => {
    assert.deepEqual([run.tabIndex, analytics.tabIndex], tab === run ? [0, -1] : [-1, 0], label);
    assert.equal(tab.getAttribute('aria-selected'), 'true', label);
    assert.equal(t.byId(tab.getAttribute('aria-controls')).hidden, false, label);
  };
  onTab(run, 'initial');
  for (const [key, tab] of [['ArrowRight', analytics], ['ArrowRight', run], ['ArrowLeft', analytics], ['ArrowLeft', run],
    ['End', analytics], ['End', analytics], ['Home', run], ['Home', run]]) {
    assert.equal(press(key), true, key);
    onTab(tab, key);
    assert.equal(El.focused, tab, key);
  }
  assert.equal(press('ArrowLeft', { altKey: true }), false, 'Alt+Left stays browser Back');
  assert.equal(press('Tab'), false);
  onTab(run, 'ignored keys');
  analytics.click();
  onTab(analytics, 'click');
  t.deps.onOpenRun();
  onTab(run, 'onOpenRun');
  assert.equal(El.focused, run);
});

test('a recommendation without its models falls back to one that fits, says so and never blames missing papers', async () => {
  require('../dist/w8-blue.js');
  const t = await capturedAnalytics();
  t.core.expandMatrix = (spec, caps) => { t.rec.specs.push(spec); return require('../dist/w8-doe-core.js').expandMatrix(spec, caps); };
  const aiRequest = t.team.aiRequest;
  t.team.aiRequest = async (base, path, opts) => path === '/v1/ai/capabilities'
    ? { ...CAPS, models: ['gemini-4-neon', 'claude-fable-5-2'] } : aiRequest(base, path, opts);
  sync(t, 'connected');
  await settle();
  const apply = patch => { t.deps.onApplyAb({ ...AB, ...patch }); return t.rec.specs.at(-1); };
  const says = pattern => assert.match(t.host.textContent, pattern);
  const retired = { models: ['retired'] }, visual = { useVisualLevels: [true] };

  assert.deepEqual(apply({ ...retired, ...visual }).models, ['claude-fable-5-2']);
  says(/사용할 수 없는 모델을 제외했어요\. 대신 claude-fable-5-2을 선택했어요/);
  assert.deepEqual(apply(retired).models, ['gemini-4-neon']);
  assert.equal(El.focused, t.byId('w8-doe-tab-run'));
  assert.deepEqual(apply({ models: ['retired', 'claude-fable-5-2'] }).models, ['claude-fable-5-2']);
  says(/제외했어요\. 모델을 직접 선택해 주세요/);

  const gemini = { models: ['gemini-4-neon'], ...visual };
  apply(gemini);
  says(/추천 단일 요인 A\/B 조건을 채웠어요/);
  await addLocal(t, [new File([PDF_A], 'a.pdf')]);
  apply(gemini);
  says(/추천 조건으로 실행할 수 있는 조합이 없어요/);
  apply({ externalOracleLevels: [true] });
  says(/채웠어요\. 외부 오라클 동의 체크박스를 직접 확인해 주세요/);
});

test('a manual recommendation focuses one empty custom prompt and reuses a written one', async () => {
  const t = await capturedAnalytics();
  const customs = t.host.all().find(node => node.className === 'w8-doe-customs');
  const areas = () => customs.all().filter(node => node.tagName === 'TEXTAREA');
  customs.querySelector = () => areas()[0] || null;
  const manual = { ...AB, prompts: [{ id: 'custom' }], needsManualPrompt: true };
  for (let i = 0; i < 2; i++) {
    t.deps.onApplyAb(manual);
    assert.equal(areas().length, 1, 'an empty prompt is reused');
    assert.equal(El.focused, areas()[0], 'the textarea on screen after the last paint has focus');
    assert.deepEqual(t.rec.specs.at(-1).prompts, []);
  }
  type(areas()[0], 'MY PROMPT');
  t.deps.onApplyAb(AB);
  assert.deepEqual(t.rec.specs.at(-1).prompts.map(p => p.id), ['p2']);
  t.deps.onApplyAb(manual);
  assert.deepEqual(t.rec.specs.at(-1).prompts.map(p => p.text), ['MY PROMPT']);
  assert.equal(El.focused, t.byId('w8-doe-tab-run'));
});

test('repeats and concurrency are checked as typed, without a repeat cap', async () => {
  const t = await mountView({ team: { connected: false } });
  await addLocal(t, [new File([PDF_A], 'a.pdf')]);
  const preview = t.byId('w8-doe-preview'), status = t.byId('w8-doe-queue-status'), start = t.byId('w8-doe-start');
  const repeats = t.byId('w8-doe-repeats'), concurrency = t.byId('w8-doe-concurrency');
  for (const [input, good, values, message] of [
    [repeats, '2', ['', '0', '-1', '1.5', '1e2'], '반복 횟수는 1 이상의 정수로 입력해 주세요.'],
    [concurrency, '3', ['', '0', '2.5', '4'], '동시 실행 수는 1~3 사이의 정수로 입력해 주세요.'],
  ]) {
    for (const value of values) {
      type(input, value);
      assert.equal(preview.textContent, message, value);
      start.click();
      assert.equal(status.textContent, message, value);
    }
    type(input, good);
    assert.match(preview.textContent, /^총 4건/);
  }
  assert.equal(t.rec.runners.length, 1, 'nothing started');
  type(repeats, ' 61 ');
  assert.match(preview.textContent, /^총 122건/);
  assert.match(t.byId('w8-doe-limits').textContent, /이번 실험 122건은 시간당 한도를 넘어/);
  start.click();
  assert.equal(t.rec.runners.at(-1).calls[0][0], 'start', 'the hourly note never blocks');
});

test('missing server limits are not reported as a concurrency mistake', async () => {
  const t = await mountView();
  t.team.aiRequest = async () => { throw new Error('offline'); };
  sync(t, 'connected');
  await settle();
  assert.match(t.host.textContent, /AI 서버 정보를 불러오지 못했어요/);
  assert.doesNotMatch(t.byId('w8-doe-preview').textContent, /동시 실행 수/);
});

test('start stays disabled with inline guidance until a paper is picked', async () => {
  const t = await mountView({ team: { connected: false } });
  const start = t.byId('w8-doe-start'), preview = t.byId('w8-doe-preview');
  const guide = /위에서 로컬 PDF를 추가하거나 Confluence 팀 PDF를 골라 주세요\./;
  assert.equal(start.disabled, true);
  assert.match(preview.textContent, guide);
  await addLocal(t, [new File([PDF_A], 'a.pdf')]);
  assert.equal(start.disabled, false);
  assert.doesNotMatch(preview.textContent, guide);
  t.button('빼기').click();
  assert.equal(start.disabled, true);
  assert.match(preview.textContent, guide);
});

test('the live progress text changes only with the counts while elapsed time ticks outside it', async () => {
  const t = await mountView();
  const text = t.byId('w8-doe-progress-text'), elapsed = t.byId('w8-doe-elapsed');
  assert.deepEqual([text.getAttribute('role'), text.getAttribute('aria-live')], ['status', 'polite']);
  assert.deepEqual([elapsed.getAttribute('role'), elapsed.getAttribute('aria-live'), elapsed.textContent], [null, null, '']);
  const writes = [];
  const { get, set } = Object.getOwnPropertyDescriptor(El.prototype, 'textContent');
  Object.defineProperty(text, 'textContent', { get, set(value) { writes.push(value); set.call(this, value); } });
  const emit = (state, ago) => t.rec.runners.at(-1).emit({ runs: [{ runKey: 'k', state, startedAt: Date.now() - ago, completedAt: Date.now() }] });
  emit('running', 5000);
  assert.match(elapsed.textContent, /경과 0분 5초/);
  emit('running', 65000);
  assert.match(elapsed.textContent, /경과 1분 5초/);
  emit('completed', 65000);
  assert.deepEqual(writes, ['완료 0 · 실행 중 1 · 대기 0 · 실패 0 · 취소 0', '완료 1 · 실행 중 0 · 대기 0 · 실패 0 · 취소 0']);
});

test('DOE headings step down one level at a time', async () => {
  const t = await mountView();
  t.core.summarizeBatch = () => ({ counts: { total: 1 }, cells: [], byDifficulty: [], byExternal: [], byType: [{ findingType: 'D1' }],
    mainEffects: [{ factorLabel: '2단계', baselineLabel: 'OFF', comparisons: [] }] });
  t.rec.runners.at(-1).emit({ runs: [{ runKey: 'k', state: 'completed' }] });
  assert.equal(t.byId('w8-doe-title').tagName, 'H1');
  const levels = t.host.all().filter(node => /^H\d$/.test(node.tagName)).map(node => Number(node.tagName[1]));
  assert.deepEqual(levels, [1, 2, 2, 2, 2, 3, 4, 3, 4]);
});
