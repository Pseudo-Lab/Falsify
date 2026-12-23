// Synthetic Node tests for app/dist/w8-doe-core.js (W8 batch DOE engine).
// Synthetic PDFs, prompts, findings and answer keys only; the transport and timers are fakes.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import vm from 'node:vm';

const require = createRequire(import.meta.url);
const Doe = require('../dist/w8-doe-core.js');
const W8Blue = require('../dist/w8-blue.js');
const gradingWindow = {};
gradingWindow.window = gradingWindow;
vm.runInNewContext(await readFile(new URL('../dist/w8-grading.js', import.meta.url), 'utf8'), gradingWindow);
const { canScore } = gradingWindow.FalsifyW8Grading;

const sha = text => createHash('sha256').update(text).digest('hex');
const PAPER_A = { hash: sha('%PDF synthetic doe A'), label: 'SECRET_FILENAME_A.pdf' };
const PAPER_B = { hash: sha('%PDF synthetic doe B'), label: 'SECRET_FILENAME_B.pdf' };
const PROMPT_1 = { id: 'page-777001', label: '기본 지시', text: 'SECRET_PROMPT_BODY_ONE', privatePrompt: false };
const PROMPT_2 = { id: 'page-777002', label: '팀 지시', text: 'SECRET_PROMPT_BODY_TWO', privatePrompt: true };
const CAPS = {
  models: ['claude-opus-5-5', 'gemini-4-neon'],
  modelProviders: { 'claude-opus-5-5': 'anthropic', 'gemini-4-neon': 'agy-cli' },
  limits: { activeJobsPerOwner: 3 },
};
const baseSpec = over => ({
  batchId: 'batch-1', papers: [PAPER_A], models: ['claude-opus-5-5'], prompts: [PROMPT_1], twoPassLevels: [false],
  useVisualLevels: [false], externalOracleLevels: [false], repeats: 1, effortByModel: { 'claude-opus-5-5': 'high' }, maxCalls: 0, ...over,
});

test('w8-blue exposes the shared grading projection, normaliser and visual check unchanged', () => {
  const findings = [
    { id: 'F1', verdictLabel: '아님', status: '', quote: 'q', rationale: 'r', evidence: [], extra: 'drop', page: 2, pageIndex: 1 },
    { id: 'F2', verdictLabel: '맞음' },
    { id: 'F3', verdictLabel: '확인필요', status: 'REJECTED' },
    { id: 'F4', verdictLabel: '확인필요', status: 'unresolved' },
  ];
  const projected = W8Blue.projectGradeFindings(findings);
  assert.deepEqual(projected.map(f => f.id), ['F1', 'F4']);
  assert.deepEqual(Object.keys(projected[0]).sort(),
    ['evidence', 'findingType', 'id', 'locationLabel', 'page', 'pageIndex', 'quote', 'rationale', 'verdictLabel']);
  assert.equal(W8Blue.supportsVisual('gemini-4-neon', CAPS), false);
  assert.equal(W8Blue.supportsVisual('claude-opus-5-5', CAPS), true);
  assert.equal(W8Blue.normalizeHostedFinding({ id: 'X1', pageIndex: 0, verdict: '아님' }, 0).verdictLabel, '아님');
});

test('expandMatrix keeps repeats, drops accidental duplicates and limits visual input to models that take it', () => {
  const both = Doe.expandMatrix(baseSpec({ papers: [PAPER_A, PAPER_A], models: ['claude-opus-5-5', 'gemini-4-neon'],
    prompts: [PROMPT_1, PROMPT_1, PROMPT_2], useVisualLevels: [false, true], repeats: 7 }), CAPS);
  // Claude: 2 prompts x 2 visual levels; Gemini: 2 prompts x OFF only. One paper (the copy is a duplicate).
  assert.equal(both.cellCount, 6);
  assert.equal(both.paperCount, 1);
  assert.equal(both.totalCount, 42);
  assert.equal(both.runs.filter(r => r.model === 'gemini-4-neon' && r.useVisual).length, 0);
  assert.equal(both.skippedNotes.length, 1);
  assert.match(both.skippedNotes[0], /gemini-4-neon/);
  assert.deepEqual([...new Set(both.runs.map(r => r.repeatIndex))], [1, 2, 3, 4, 5, 6, 7]);
  assert.equal(new Set(both.runs.map(r => r.runKey)).size, 42);
  assert.deepEqual(both.runs.map(r => r.seq), both.runs.map((_, i) => i + 1));

  const onOnly = Doe.expandMatrix(baseSpec({ models: ['claude-opus-5-5', 'gemini-4-neon'], useVisualLevels: [true] }), CAPS);
  assert.deepEqual(onOnly.runs.map(r => r.model), ['claude-opus-5-5']);
  assert.match(onOnly.skippedNotes[0], /건너뜁니다/);

  const [run] = Doe.expandMatrix(baseSpec({ maxCalls: 8 }), CAPS).runs;
  assert.deepEqual({ ...run }, {
    runKey: run.runKey, batchId: 'batch-1', seq: 1, paperIndex: 0, paperHash: PAPER_A.hash, paperLabel: PAPER_A.label,
    cellKey: run.cellKey, model: 'claude-opus-5-5', effort: 'high', promptId: PROMPT_1.id, promptLabel: '기본 지시',
    promptText: PROMPT_1.text, privatePrompt: false, twoPass: false, useVisual: false, externalOracle: false, teamUp: false, codeVerify: false, repeatIndex: 1,
    maxCalls: 8, state: 'pending', idempotencyKey: '', requestHash: '', jobId: '', uploadId: '', gradeState: 'none',
    gradeResult: null, gradeError: '', metrics: null, observed: null, error: '', startedAt: 0, completedAt: 0,
    durationSec: null, usage: null,
  });
  assert.throws(() => Doe.expandMatrix(baseSpec({ repeats: 0 }), CAPS), RangeError);
  assert.equal(Doe.expandMatrix(baseSpec({ repeats: 250 }), CAPS).totalCount, 250, 'no arbitrary repeat cap');
});

const KEY = {
  defects: [
    { defectId: 'D1', findingType: '수치', difficulty: 'easy', externalLookupRequired: false },
    { defectId: 'D2', findingType: '수치', difficulty: 'hard', externalLookupRequired: true },
    { id: 'D3', findingType: '인용' },
    { defectId: 'D4', findingType: '인용' },
  ],
};

const GRADED = { answerKey: KEY, grading: { model: 'grader', excludedMatches: [], items: [
  { defectId: 'D1', verdict: 'detected', matchedFindingIds: ['F1'] }, { defectId: 'D2', verdict: 'missed' },
  { defectId: 'D3', verdict: 'missed' }, { defectId: 'D4', verdict: 'missed' }] } };

test('computeRunMetrics uses unique finding ids, lets a match win over an exclusion and flags contradictions', () => {
  const findings = ['F1', 'F1', 'F2', 'F3', 'F4', 'F5'].map(id => ({ id }));
  const grading = {
    items: [
      { defectId: 'D1', verdict: 'detected', matchedFindingIds: ['F1', 'GHOST'] },
      { defectId: 'D2', verdict: 'partial', matchedFindingIds: ['F2'] },
      { defectId: 'D3', verdict: 'missed', matchedFindingIds: [] },
      { defectId: 'D4', verdict: 'missed' },
    ],
    excludedMatches: [{ findingId: 'F2' }, { findingId: 'F3' }, { findingId: 'NOT_GRADED' }],
  };
  const m = Doe.computeRunMetrics(findings, KEY, grading);
  assert.equal(m.T, 4);
  assert.equal(m.detected, 1);
  assert.equal(m.partial, 1);
  assert.equal(m.missed, 2);
  assert.equal(m.strictRecall, 0.25);
  assert.equal(m.weightedScore, 1.5);
  assert.equal(m.weightedRecall, 0.375);
  // F = {F1..F5}, M = {F1, F2}, E = {F3} (F2 is matched, NOT_GRADED is outside F).
  assert.equal(m.effectivePrecision, 2 / 4);
  assert.equal(m.U_count, 2);
  assert.equal(m.contradiction, false);
  assert.equal(m.incomplete, false);
  assert.deepEqual(m.byDefect[2], { defectId: 'D3', findingType: '인용', difficulty: null, externalLookupRequired: null, verdict: 'missed', score: 0 });

  const bad = Doe.computeRunMetrics(findings, KEY, { ...grading, items: [...grading.items.slice(0, 3), { defectId: 'D4', verdict: 'missed', matchedFindingIds: ['F4'] }] });
  assert.equal(bad.contradiction, true);
  assert.equal(bad.effectivePrecision, null);
  assert.equal(bad.U_count, null);
  assert.equal(bad.weightedRecall, 0.375, 'recall still comes from the official verdicts');
  assert.equal(Doe.computeRunMetrics([], KEY, { items: grading.items.slice(0, 2) }).incomplete, true, 'an ungraded defect');
  assert.equal(Doe.computeRunMetrics([], KEY, grading).effectivePrecision, null, 'no findings: precision is missing, not 0');
});

test('a finding is credited to one defect group; only an empty raw match is a contradiction', () => {
  const run = (rows, extra = {}) => Doe.computeRunMetrics(['F1', 'F2'].map(id => ({ id })),
    { defects: rows.map(([defectId, sharedRootGroup]) => ({ defectId, ...(sharedRootGroup ? { sharedRootGroup } : {}) })) },
    { items: rows.map(([defectId, , verdict, matchedFindingIds]) => ({ defectId, verdict, matchedFindingIds, ...extra })) });
  const verdicts = m => m.byDefect.map(d => d.verdict);
  const split = run([['D1', 'G', 'detected', ['F1']], ['D2', 'G', 'detected', ['F2']], ['D3', 'H', 'partial', ['F2']]]);
  assert.deepEqual([verdicts(split), split.weightedScore, split.contradiction], [['detected', 'detected', 'missed'], 2, false]);
  const shotgun = run([['D1', '', 'detected', ['F1']], ['D2', '', 'detected', ['F1']], ['D3', ' ', 'detected', ['F1']]]);
  assert.deepEqual([verdicts(shotgun), shotgun.strictRecall, shotgun.matchedCount, shotgun.U_count], [['detected', 'missed', 'missed'], 1 / 3, 1, 1]);
  assert.deepEqual(verdicts(run([['D1', 'G', 'detected', ['F1']], ['D2', 'G', 'partial', ['F1']]])), ['detected', 'partial']);
  const ghost = run([['D1', '', 'detected', ['ghost']]]);
  assert.deepEqual([verdicts(ghost), ghost.contradiction, ghost.effectivePrecision, ghost.incomplete], [['missed'], true, null, false]);
  assert.equal(run([['D1', '', 'missed', []]], { invalidMatch: true }).contradiction, true);
  assert.equal(run([['D1', '', 'missed', []]]).contradiction, false);
});

test('key kind drops precision and unmatched counts for partial natural keys only', () => {
  const findings = [{ id: 'F1' }, { id: 'F2' }];
  const metrics = keyKind => Doe.computeRunMetrics(findings, { ...KEY, ...(keyKind === undefined ? {} : { keyKind }) }, GRADED.grading);
  const plain = metrics();
  assert.deepEqual([plain.effectivePrecision, plain.U_count, 'keyKind' in plain], [0.5, 1, false]);
  assert.deepEqual(metrics('natural-partial'), { ...plain, effectivePrecision: null, U_count: null, keyKind: 'natural-partial' });
  assert.deepEqual(metrics('synthetic-complete'), { ...plain, keyKind: 'synthetic-complete' });
  assert.deepEqual(metrics('other'), plain);
});

function scoredRun(fields, weightedRecall, extra = {}) {
  const byDefect = [{ defectId: 'D1', findingType: '수치', difficulty: null, externalLookupRequired: null, verdict: weightedRecall >= 1 ? 'detected' : 'missed', score: weightedRecall >= 1 ? 1 : 0 }];
  return {
    state: 'completed', gradeState: 'graded', paperIndex: 0, paperHash: PAPER_A.hash, paperLabel: PAPER_A.label,
    model: 'm-a', promptLabel: 'p', twoPass: false, useVisual: false, externalOracle: false, durationSec: 10, ...fields,
    cellKey: [fields.model || 'm-a', fields.twoPass ? 'tp' : '', fields.promptLabel || 'p'].join('|'),
    metrics: { weightedRecall, strictRecall: weightedRecall, effectivePrecision: 0.5, U_count: 1, contradiction: false, incomplete: false, byDefect, ...extra },
  };
}

test('clean controls count unique flags separately from defect scores and timing', () => {
  const control = findings => scoredRun({ durationSec: 99 }, null, Doe.computeRunMetrics(findings,
    { cleanControl: true, defects: [] }, { excludedMatches: [{ findingId: 'F-1' }] }));
  const flagged = control([{ id: 'F-1' }, { id: 'F-1' }, { id: 'F-2' }]);
  assert.equal(flagged.metrics.U_count, 2);
  assert.equal(flagged.metrics.excludedCount, 0);
  assert.equal(flagged.metrics.incomplete, false);
  const normal = [scoredRun({}, 1), scoredRun({ twoPass: true }, 0)];
  const base = Doe.summarizeBatch(normal);
  const s = Doe.summarizeBatch([...normal, control([]), flagged]);
  assert.equal(s.counts.cleanControl, 2);
  assert.equal(s.counts.scored, 2);
  assert.deepEqual(s.cells[0].cleanControl, { n: 2, flaggedRuns: 1, flagRate: 0.5, meanFlags: 1 });
  for (const k of ['weightedRecall', 'effectivePrecision', 'unmatched', 'durationSec']) assert.deepEqual(s.cells[0][k], base.cells[0][k]);
  assert.deepEqual(s.mainEffects, base.mainEffects);
  assert.deepEqual(s.byType, base.byType);
});

test('summarizeBatch reports sample SD, paired main effects over common strata only and empty optional breakdowns', () => {
  const B = { paperIndex: 1, paperHash: PAPER_B.hash, paperLabel: PAPER_B.label };
  const runs = [
    scoredRun({ twoPass: true }, 0.75), scoredRun({}, 0.25), scoredRun({}, 0.75),
    scoredRun({ ...B }, 0.5), scoredRun({ ...B, twoPass: true }, 1),
    // Model m-b only ran on paper B with twoPass ON: its only common stratum with m-a is (B, ON).
    scoredRun({ ...B, model: 'm-b', twoPass: true }, 0.5),
    scoredRun({ model: 'm-b' }, 0, { incomplete: true }),
    { ...scoredRun({}, 1), gradeState: 'error' },
    { ...scoredRun({}, 1), state: 'failed', gradeState: 'none', metrics: null },
  ];
  const s = Doe.summarizeBatch(runs);
  assert.equal(s.counts.total, 9);
  assert.equal(s.counts.scored, 6);
  assert.equal(s.counts.gradeError, 1);
  assert.equal(s.counts.failed, 1);
  const offCell = s.cells.find(c => c.model === 'm-a' && !c.twoPass);
  assert.equal(offCell.plannedN, 5);
  assert.equal(offCell.weightedRecall.n, 3);
  assert.equal(offCell.weightedRecall.mean, 0.5);
  assert.equal(offCell.weightedRecall.sd, Math.sqrt(((0.25 - 0.5) ** 2 + (0.75 - 0.5) ** 2 + 0) / 2));
  const paperA = offCell.perPaper.find(p => p.paperIndex === 0).weightedRecall;
  assert.deepEqual(paperA, { mean: 0.5, sd: Math.sqrt(0.125), n: 2 });
  assert.deepEqual(offCell.perPaper.find(p => p.paperIndex === 1).weightedRecall, { mean: 0.5, sd: null, n: 1 });

  const twoPass = s.mainEffects.find(e => e.factor === 'twoPass');
  assert.equal(twoPass.baselineLabel, 'OFF', 'the toggle baseline is OFF even when ON came first');
  assert.equal(twoPass.comparisons[0].levelLabel, 'ON');
  // Strata (A, m-a): 0.75 - mean(0.25, 0.75); (B, m-a): 1 - 0.5. m-b has no OFF partner.
  assert.equal(twoPass.comparisons[0].strataCount, 2);
  assert.equal(twoPass.comparisons[0].deltaWeightedRecall, (0.25 + 0.5) / 2);
  assert.equal(twoPass.comparisons[0].validRunsCount, 5);
  const model = s.mainEffects.find(e => e.factor === 'model');
  assert.equal(model.baselineLabel, 'm-a');
  assert.deepEqual({ ...model.comparisons[0], deltaPrecision: model.comparisons[0].deltaPrecision }, {
    levelLabel: 'm-b', deltaWeightedRecall: -0.5, deltaStrictRecall: -0.5, deltaPrecision: 0, deltaUnmatched: 0, strataCount: 1, validRunsCount: 2,
  });
  assert.equal(s.mainEffects.some(e => e.factor === 'useVisual'), false, 'a single-level factor has no effect card');
  assert.deepEqual(s.byType.map(g => [g.key, g.n]), [['수치', 6]]);
  assert.deepEqual(s.byDifficulty, []);
  assert.deepEqual(s.byExternal, []);
  assert.deepEqual(s.byPaper.map(p => [p.paperIndex, p.plannedN, p.scoredN]), [[0, 6, 3], [1, 3, 3]]);

  const lonely = Doe.summarizeBatch([scoredRun({}, 1), scoredRun({ model: 'm-b', paperHash: PAPER_B.hash }, 0)]);
  assert.deepEqual(lonely.mainEffects[0].comparisons[0].strataCount, 0);
  assert.equal(lonely.mainEffects[0].comparisons[0].deltaWeightedRecall, null);
});

test('exports carry sequence numbers, factor labels and numbers only, with formula-safe text and numeric cells', () => {
  const [run] = Doe.expandMatrix(baseSpec({ models: ['=HYPERLINK("x")'] }), CAPS).runs;
  Object.assign(run, {
    state: 'completed', gradeState: 'graded', jobId: 'job-SECRET', uploadId: 'upload-SECRET', idempotencyKey: 'w8doe-SECRETKEY',
    requestHash: 'f'.repeat(64), durationSec: 12.5, usage: { inputTokens: 100, outputTokens: 20 },
    observed: { partial: false, findingCount: 2, verifyPassApplied: true, verifyPassSkippedReason: '', visualAttached: false, visualSkippedReason: 'unsupported', oracleMismatches: 0 },
    metrics: Doe.computeRunMetrics([{ id: 'F1', quote: 'SECRET_QUOTE' }], KEY, { ...GRADED.grading,
      items: [{ defectId: 'D1', verdict: 'detected', matchedFindingIds: ['F1'], reason: 'SECRET_REASON' }, ...GRADED.grading.items.slice(1)] }),
  });
  const loser = { ...run, runKey: 'k2', seq: 2, model: 'm-low', cellKey: 'c2', metrics: { ...run.metrics, weightedRecall: 0.25 - 12.5, strictRecall: 0 } };
  const runs = [run, loser];
  const summary = Doe.summarizeBatch(runs);
  const runsCsv = Doe.exportRunsCsv(runs);
  const summaryCsv = Doe.exportSummaryCsv(summary);
  const json = Doe.exportBatchJson(runs, summary, { createdAt: '2026-12-15T00:00:00.000Z', skippedNotes: [] });
  for (const text of [runsCsv, summaryCsv, json]) {
    for (const secret of ['SECRET', 'job-', 'upload-', 'w8doe-', 'f'.repeat(64), PAPER_A.hash, PROMPT_1.id, 'D1', 'quote', 'reason', 'answerKey']) {
      assert.equal(text.includes(secret), false, secret + ' leaked');
    }
  }
  for (const csv of [runsCsv, summaryCsv]) {
    assert.ok(csv.startsWith('﻿'));
    assert.ok(csv.endsWith('\r\n'));
    assert.equal(csv.replace(/\r\n/g, '').includes('\n'), false);
  }
  assert.match(runsCsv, /^﻿seq,paper,model,/);
  assert.match(runsCsv, /\r\n1,P1,"'=HYPERLINK\(""x""\)",,기본 지시,OFF,OFF,OFF,OFF,OFF,1,completed,graded,4,1,0,3,0\.25,0\.25,1,0,1,false,true,,false,unsupported,0,,,,,,12\.5,100,20\r\n/);
  // A negative delta is a plain number cell: no quote marks, no apostrophe prefix.
  assert.match(summaryCsv, /\r\nmainEffect,모델,m-low,"'=HYPERLINK\(""x""\)",deltaWeightedRecall,-12\.5,,2,1\r\n/);
  assert.equal(summaryCsv.includes("'-12.5"), false);
  const parsed = JSON.parse(json);
  assert.equal(parsed.runs[0].paper, 'P1');
  assert.equal(parsed.summary.byPaper[0].paper, 'P1');
  assert.equal('cellKey' in parsed.summary.cells[0], false);
});

/* ---------- runner fakes ---------- */
function fakeClock(drain) {
  let now = 1_700_000_000_000, seq = 0;
  const timers = new Map();
  return {
    now: () => now,
    set: (fn, ms) => { timers.set(++seq, { fn, at: now + ms }); return seq; },
    clear: id => timers.delete(id),
    async advance(ms) {
      now += ms;
      for (const [id, t] of [...timers].sort((a, b) => a[1].at - b[1].at)) if (t.at <= now) { timers.delete(id); t.fn(); }
      await drain();
    },
  };
}
const FINDINGS = [
  { id: 'F1', pageIndex: 0, verdictLabel: '아님', quote: 'SECRET_QUOTE_1', rationale: 'r' },
  { id: 'F2', pageIndex: 1, verdictLabel: '맞음', quote: 'q2' },
  { id: 'F3', pageIndex: 2, verdictLabel: '확인필요', status: 'rejected' },
];
function completedJob(id) {
  return { id, state: 'completed', createdAt: '2026-12-15T00:00:00.000Z', completedAt: '2026-12-15T00:01:30.000Z',
    usage: { inputTokens: 10, outputTokens: 5 }, result: { status: 'ok', findings: FINDINGS,
      coverage: { complete: true, verifyPass: { applied: true }, visual: { attached: false, skippedReason: 'off' } },
      sensorSummary: { oracle: { mismatches: 2 } } } };
}
function harness({ runs, authMode = 'atl', aiAuth, handlers = {}, grade, gen = { value: 1 }, storage } = {}) {
  // Real SHA-256 digests settle off the event loop; drain waits for exactly those, never for parked submit/grade promises.
  const pendingDigests = new Set();
  const cryptoApi = {
    getRandomValues: a => globalThis.crypto.getRandomValues(a),
    subtle: {
      digest: (...args) => {
        const p = globalThis.crypto.subtle.digest(...args);
        pendingDigests.add(p);
        p.finally(() => pendingDigests.delete(p));
        return p;
      },
    },
  };
  const drain = async () => {
    do {
      await new Promise(resolve => setImmediate(resolve));
      if (pendingDigests.size) await Promise.allSettled([...pendingDigests]);
    } while (pendingDigests.size);
    await new Promise(resolve => setImmediate(resolve));
  };
  const clock = fakeClock(drain);
  const calls = [];
  const jobs = new Map();
  const route = path => (path === '/v1/ai/uploads' ? 'upload' : path === '/v1/ai/jobs' ? 'submit' : path.endsWith('/cancel') ? 'cancel' : 'poll');
  const defaults = {
    upload: () => ({ upload: { id: 'upload-1', sha256: PAPER_A.hash } }),
    submit: call => {
      const id = 'job-' + call.body.idempotencyKey.slice(-8);
      const replayed = jobs.has(id);
      jobs.set(id, (jobs.get(id) || 0) + 1);
      return { job: { id, state: 'queued' }, replayed };
    },
    poll: call => ({ job: completedJob(call.path.split('/')[4]) }),
    cancel: call => ({ job: { id: call.path.split('/')[4], state: 'cancelling' } }),
  };
  const aiRequest = async (path, opts = {}) => {
    const call = { path, opts, route: route(path), body: typeof opts.body === 'string' ? JSON.parse(opts.body) : opts.body };
    calls.push(call);
    return (handlers[call.route] || defaults[call.route])(call, calls, defaults);
  };
  const grades = [];
  const gradeWithPublishedKey = grade === null ? null : async (fileHash, findings, opts) => {
    grades.push({ fileHash, findings, opts });
    return (grade || (() => GRADED))(grades.length);
  };
  const store = storage || new Map();
  const runner = Doe.createBatchRunner({
    aiRequest, getPdfBytes: async () => new Uint8Array([37, 80, 68, 70]), gradeWithPublishedKey, caps: CAPS,
    apiBase: 'https://api.example.test', authMode, ...(aiAuth !== undefined ? { aiAuth } : {}), getConnectionGen: () => gen.value,
    storage: { getItem: k => store.get(k) ?? null, setItem: (k, v) => store.set(k, v) },
    normalizeFindings: W8Blue.normalizeHostedFindings, projectGradeFindings: W8Blue.projectGradeFindings, canScore,
    nowFn: clock.now, setTimeoutFn: clock.set, clearTimeoutFn: clock.clear, cryptoApi,
  });
  const of = name => calls.filter(c => c.route === name);
  return { runner, clock, calls, of, grades, gen, store, flush: drain, start: async list => { runner.start(list || runs); await drain(); } };
}
const plan = over => Doe.expandMatrix(baseSpec(over), CAPS).runs;

test('graded and ungraded findings keep verbatim excerpts only in the live runner', async () => {
  const raw = { ...FINDINGS[0], segmentId: 'p1-b1', quote: '  PRIVATE_QUOTE\n ', rationale: 'PRIVATE_REASON',
    evidence: [{ segmentId: 'p3-b2', relation: '대조', quote: ' PRIVATE_EVIDENCE  ' }] };
  const handlers = { poll: () => ({ job: { ...completedJob('job'), result: { findings: [raw] } } }) };
  for (const [authMode, hasAnswerKey] of [['public', false], ['atl', false], ['atl', true]]) {
    const runs = plan({ papers: [{ ...PAPER_A, hasAnswerKey }], repeats: 2 });
    const h = harness({ runs, authMode, handlers });
    await h.start();
    await h.clock.advance(2000);
    const [a, b] = runs;
    assert.equal(a.gradeState, hasAnswerKey ? 'graded' : 'none');
    const [f] = h.runner.getRunFindings(a.runKey).findings;
    assert.equal(f.segmentId, raw.segmentId);
    assert.equal(f.quote, raw.quote);
    assert.equal(f.rationale, raw.rationale);
    assert.deepEqual(f.evidence, raw.evidence);
    if (hasAnswerKey) assert.deepEqual(h.grades[0].findings, W8Blue.projectGradeFindings([W8Blue.normalizeHostedFinding(raw, 0)]));
    const csv = Doe.exportRunsCsv(runs);
    const json = Doe.exportBatchJson(runs, h.runner.summary());
    assert.equal(JSON.parse(json).runs[0].observedFindingCount, 1);
    assert.doesNotMatch(csv, /observedFindingCount/);
    for (const text of [JSON.stringify(runs), h.store.get(Doe.STORAGE_KEY), csv, json]) assert.doesNotMatch(text, /PRIVATE_/);
    const reload = harness({ storage: h.store, authMode });
    reload.runner.resumePersisted();
    await reload.clock.advance(2000);
    assert.equal(reload.runner.getRunFindings(a.runKey), null);
    assert.equal(reload.calls.length, 0);
    h.runner.pause();
    a.state = 'interrupted';
    h.runner.retryFailed();
    assert.equal(h.runner.getRunFindings(a.runKey), null);
    assert.ok(h.runner.getRunFindings(b.runKey));
    h.runner.destroy();
    assert.equal(h.runner.getRunFindings(b.runKey), null);
  }
});

test('incomplete coverage keeps rejection counts and distinguishes absent findings from an empty list', async () => {
  for (const [findings, count] of [[undefined, null], [[], 0]]) {
    const result = { status: 'abstain', findings, coverage: { complete: false, resultCoverage: { rejected: 2 } } };
    const h = harness({ runs: plan(), handlers: { poll: () => ({ job: { ...completedJob('job'), result } }) } });
    await h.start();
    await h.clock.advance(2000);
    const [run] = h.runner.getRuns();
    assert.deepEqual(h.runner.getRunFindings(run.runKey), { status: 'abstain', partial: true, rejectedCount: 2, findings: [] });
    assert.equal(JSON.parse(Doe.exportBatchJson([run], h.runner.summary())).runs[0].observedFindingCount, count);
  }
});

test('reload respects disabled auto-grading and a missing answer key independently', async () => {
  for (const [autoGrade, hasAnswerKey] of [[false, true], [true, false]]) {
    const h = harness();
    h.runner.start(plan({ papers: [{ ...PAPER_A, hasAnswerKey }] }), { autoGrade });
    await h.flush();
    const reload = harness({ storage: h.store });
    const [run] = reload.runner.resumePersisted();
    assert.equal(run.hasAnswerKey, hasAnswerKey);
    await reload.clock.advance(2000);
    assert.equal(run.state, 'completed');
    assert.equal(reload.grades.length, 0);
  }
});

test('team origin survives consecutive reloads, including legacy ATL and explicit local batches', async () => {
  for (const [authMode, gen, expected] of [['atl', undefined, 'unknown'], ['public', undefined, null], ['atl', null, null], ['atl', 3, 3]]) {
    const h = harness({ authMode });
    h.runner.start(plan(), { teamBatchGen: gen });
    await h.flush();
    if (gen === undefined) {
      const saved = JSON.parse(h.store.get(Doe.STORAGE_KEY));
      delete saved.teamBatchGen;
      delete saved.autoGrade;
      delete saved.runs[0].teamUp;
      delete saved.runs[0].codeVerify;
      h.store.set(Doe.STORAGE_KEY, JSON.stringify(saved));
    }
    for (let i = 0; i < 2; i++) {
      const reload = harness({ storage: h.store, authMode });
      const [run] = reload.runner.resumePersisted();
      assert.equal(run.hasAnswerKey, undefined);
      assert.deepEqual([run.teamUp, run.codeVerify], [false, false]);
      assert.equal(reload.runner.getTeamBatchGen(), expected);
      assert.equal(JSON.parse(h.store.get(Doe.STORAGE_KEY)).teamBatchGen, expected);
      if (i === 1) {
        await reload.clock.advance(2000);
        assert.equal(reload.grades.length, authMode === 'atl' ? 1 : 0);
      }
    }
  }
});

test('team and verification axes preserve legacy keys and allow Gemini images only with a vision teammate', () => {
  const axes = { teamUpLevels: [false, true], codeVerifyLevels: [false, true] };
  const runs = plan(axes);
  const legacy = 'claude-opus-5-5|page-777001|tpOFF|visOFF|orcOFF';
  assert.deepEqual(runs.map(r => r.cellKey), ['', '|cvON', '|tuON', '|tuON|cvON'].map(s => legacy + s));
  const summary = Doe.summarizeBatch(runs);
  assert.deepEqual(summary.cells.map(c => [c.teamUp, c.codeVerify]), runs.map(r => [r.teamUp, r.codeVerify]));
  const spec = baseSpec({ ...axes, models: ['gemini-4-neon'], useVisualLevels: [true] });
  const { runs: gemini, skippedNotes } = Doe.expandMatrix(spec, CAPS);
  assert.equal(skippedNotes.length, 1);
  assert.match(skippedNotes[0], /팀업 OFF/);
  assert.equal(gemini.length, 2);
  assert.ok(gemini.every(r => r.teamUp && r.useVisual));
  assert.equal(Doe.expandMatrix(spec, { models: spec.models }).totalCount, 0);
});

test('batch sends enabled options, persists them, and exports actual coverage', async () => {
  const runs = plan({ teamUpLevels: [true], codeVerifyLevels: [true] });
  const h = harness({ runs, handlers: { poll(call, calls, defaults) {
    const response = defaults.poll(call);
    Object.assign(response.job.result.coverage, { teamUp: { applied: true, heterogeneous: false },
      codeVerify: { applied: true, confirmed: 0, consistent: 3 } });
    return response;
  } } });
  await h.start();
  const { body } = h.of('submit')[0];
  assert.deepEqual([body.teamUp, body.codeVerify], [true, true]);
  await h.clock.advance(2000);
  const [run] = harness({ storage: h.store }).runner.resumePersisted();
  assert.deepEqual([run.teamUp, run.codeVerify], [true, true]);
  const fields = ['teamUpApplied', 'teamUpHeterogeneous', 'codeVerifyApplied', 'codeVerifyConfirmed', 'codeVerifyConsistent'];
  const expected = [true, false, true, 0, 3];
  const row = JSON.parse(Doe.exportBatchJson([run], h.runner.summary())).runs[0];
  for (const obj of [run.observed, row]) assert.deepEqual(fields.map(k => obj[k]), expected);
  const [columns, values] = Doe.exportRunsCsv([run]).split('\r\n').map(line => line.split(','));
  assert.deepEqual(fields.map(k => values[columns.indexOf(k)]), expected.map(String));
});

test('runner shares one upload per paper, sends only the BLUE allowlist and grades the shared projection', async () => {
  const h = harness({ runs: plan({ repeats: 2, maxCalls: 6 }), authMode: 'public', grade: undefined });
  await h.start();
  assert.equal(h.of('upload').length, 1, 'both repeats reuse the first upload');
  assert.equal(h.of('upload')[0].opts.headers['X-Falsify-File-Name'], 'paper.pdf');
  assert.deepEqual(Object.keys(h.of('submit')[0].body), ['role', 'uploadId', 'prompt', 'model', 'effort', 'useEvidence', 'twoPass', 'useVisual', 'externalOracle', 'idempotencyKey', 'budget']);
  assert.deepEqual(h.of('submit')[0].body.budget, { maxCalls: 6 });
  assert.equal(h.of('submit')[0].body.prompt, PROMPT_1.text);
  assert.match(h.of('submit')[0].body.idempotencyKey, /^[A-Za-z0-9._:-]{8,128}$/);
  assert.notEqual(h.of('submit')[0].body.idempotencyKey, h.of('submit')[1].body.idempotencyKey);
  await h.clock.advance(2000);
  const [run] = h.runner.getRuns();
  assert.equal(run.state, 'completed');
  assert.equal(run.durationSec, 90);
  assert.deepEqual(run.observed, { teamUpApplied: null, teamUpHeterogeneous: null, codeVerifyApplied: null,
    codeVerifyConfirmed: null, codeVerifyConsistent: null, partial: false, findingCount: 3, verifyPassApplied: true, verifyPassSkippedReason: '', visualAttached: false, visualSkippedReason: 'off', oracleMismatches: 2 });
  assert.equal(run.gradeState, 'none', 'a public batch stays ungraded');
  assert.equal(h.grades.length, 0);

  const team = harness({ runs: plan({ papers: [PAPER_A] }), authMode: 'atl' });
  await team.start();
  assert.equal(team.of('upload')[0].opts.headers['X-Falsify-File-Name'], encodeURIComponent(PAPER_A.label));
  await team.clock.advance(2000);
  assert.deepEqual(team.grades[0].findings.map(f => f.id), ['F1'], 'rejected and 맞음 findings never reach the grader');
  const graded = team.runner.getRuns()[0];
  assert.equal(graded.gradeState, 'graded');
  assert.equal(graded.metrics.detected, 1);
  assert.equal(team.runner.summary().counts.scored, 1);
});

test('a lost response or a 429 resends the same key and body; only retryFailed issues a new key', async () => {
  let fail = 'network';
  const handlers = {
    submit: (call, calls, defaults) => {
      if (fail === 'network') { fail = '429'; throw Object.assign(new Error('offline'), { kind: 'network' }); }
      if (fail === '429') { fail = 'bare429'; throw Object.assign(new Error('slow'), { status: 429, code: 'rate_limited', retryAfter: 5 }); }
      if (fail === 'bare429') { fail = ''; throw Object.assign(new Error('slow'), { status: 429, code: 'rate_limited' }); }
      return defaults.submit(call);
    },
    poll: call => ({ job: { id: call.path.split('/')[4], state: 'failed', failure: { code: 'provider_error' } } }),
  };
  const h = harness({ runs: plan(), handlers });
  await h.start();
  const [run] = h.runner.getRuns();
  assert.equal(run.state, 'pending');
  assert.equal(run.error, 'network');
  assert.equal(h.runner.getState().cooldown.submit.blocked, true);
  await h.clock.advance(60000);
  assert.equal(h.of('submit').length, 1, 'a lost response is not resent on its own');
  h.runner.resume();
  await h.flush();
  assert.equal(h.of('submit').length, 2);
  assert.equal(h.runner.getState().cooldown.submit.until, h.clock.now() + 5000);
  await h.clock.advance(5000);
  assert.equal(h.of('submit').length, 3, 'Retry-After resumes automatically');
  await h.clock.advance(600000);
  assert.equal(h.of('submit').length, 3, 'a 429 without Retry-After waits for the person');
  h.runner.resume();
  await h.flush();
  const bodies = h.of('submit').map(c => JSON.stringify(c.body));
  assert.equal(new Set(bodies).size, 1, 'every resend is the same key and body');
  assert.equal(run.state, 'running');
  const firstKey = run.idempotencyKey;
  await h.clock.advance(2000);
  assert.equal(run.state, 'failed');
  assert.equal(run.error, 'provider_error');
  h.runner.retryFailed();
  await h.flush();
  assert.equal(h.runner.getRuns().length, 1, 'the retry replaces the repeat slot');
  assert.notEqual(h.of('submit').at(-1).body.idempotencyKey, firstKey);
  assert.equal(run.idempotencyKey, h.of('submit').at(-1).body.idempotencyKey);
});

test('a 401 or a changed connection stops new work without switching identity', async () => {
  const h = harness({ runs: plan({ repeats: 5 }), handlers: { submit: () => { throw Object.assign(new Error('auth'), { status: 401 }); } } });
  await h.start();
  assert.equal(h.runner.getState().authPaused, true);
  const sent = h.of('submit').length;
  assert.ok(sent <= 3);
  await h.clock.advance(60000);
  assert.equal(h.of('submit').length, sent);
  assert.ok(h.runner.getRuns().every(r => r.state === 'pending'));

  const gen = { value: 1 };
  const g = harness({ runs: plan({ repeats: 5 }), gen });
  g.runner.pause();
  g.runner.start(plan({ repeats: 5 }));
  gen.value = 2;
  g.runner.resume();
  await g.flush();
  assert.equal(g.of('submit').length, 3, 'resume binds the batch to the connection the person resumed with');
  gen.value = 3;
  await g.clock.advance(2000);
  assert.equal(g.runner.getState().authPaused, true);
  assert.equal(g.of('submit').length, 3);
});

test('unsigned AI batches (open-access or public) never pause on Confluence connection changes and still grade when connected', async () => {
  const gen = { value: 1 };
  const open = harness({ runs: plan({ repeats: 5 }), authMode: 'atl', aiAuth: false, gen });
  await open.start();
  assert.equal(open.of('submit').length, 3);
  gen.value = 2;
  await open.clock.advance(2000);
  assert.equal(open.runner.getState().authPaused, false, 'open-access AI does not pause on Confluence gen change');
  assert.equal(open.of('submit').length, 5, 'remaining runs still submit');
  await open.clock.advance(2000);
  assert.ok(open.runner.getRuns().every(r => r.state === 'completed' && r.gradeState === 'graded'));

  const pubGen = { value: 1 };
  const pub = harness({ runs: plan({ repeats: 5 }), authMode: 'public', gen: pubGen });
  await pub.start();
  pubGen.value = 2;
  await pub.clock.advance(2000);
  assert.equal(pub.runner.getState().authPaused, false, 'public batches ignore Confluence gen changes');
  assert.equal(pub.of('submit').length, 5);

  const rejected = harness({ runs: plan({ repeats: 1 }), authMode: 'atl', aiAuth: false,
    handlers: { submit: () => { throw Object.assign(new Error('auth'), { status: 401, code: 'unauthorized' }); } } });
  await rejected.start();
  assert.equal(rejected.runner.getState().authPaused, false, 'unsigned AI 401 fails plainly instead of blaming Confluence');
  assert.equal(rejected.runner.getRuns()[0].state, 'failed');
  assert.equal(rejected.runner.getRuns()[0].error, 'unauthorized');
});

test('hosted grading forwards the job and distinguishes expired results from skipped grades', async () => {
  for (const [status, code, state, error] of [
    [404, 'job_not_found', 'error', 'result_expired'],
    [404, 'not_found', 'skipped', ''],
    [422, 'not_scoreable', 'skipped', ''],
  ]) {
    const runs = plan(), h = harness({ runs, grade: () => { throw { status, code }; } });
    await h.start();
    await h.clock.advance(2000);
    const [run] = runs;
    assert.ok(run.jobId);
    assert.deepEqual(h.grades[0].opts, { jobId: run.jobId });
    assert.deepEqual([run.state, run.gradeState, run.gradeError], ['completed', state, error]);
  }
});

test('grading runs two at a time, a grading failure keeps the BLUE result and retryGrade only regrades', async () => {
  const waiters = [];
  let failFirst = true;
  const grade = () => new Promise((resolve, reject) => waiters.push(() => {
    if (failFirst) { failFirst = false; reject(Object.assign(new Error('x'), { code: 'ai_unavailable' })); }
    else resolve(GRADED);
  }));
  const h = harness({ runs: plan({ repeats: 3 }), grade });
  await h.start();
  await h.clock.advance(2000);
  assert.equal(h.grades.length, 2, 'at most two grading calls at once');
  waiters.shift()();
  await h.flush();
  const failed = h.runner.getRuns().find(r => r.gradeState === 'error');
  assert.equal(failed.state, 'completed');
  assert.equal(failed.gradeError, 'ai_unavailable');
  assert.equal(h.grades.length, 3);
  while (waiters.length) { waiters.shift()(); await h.flush(); }
  const jobsBefore = h.of('submit').length, pollsBefore = h.of('poll').length;
  assert.equal(h.runner.retryGrade(failed.runKey), true);
  await h.flush();
  waiters.shift()();
  await h.flush();
  assert.equal(failed.gradeState, 'graded');
  assert.equal(h.of('submit').length, jobsBefore);
  assert.equal(h.of('poll').length, pollsBefore);
  assert.equal(h.runner.summary().counts.scored, 3);
});

test('cancelAll cancels queued runs, running jobs and a job id that arrives after the click', async () => {
  let release;
  const handlers = {
    submit: (call, calls, defaults) => call.body.idempotencyKey === h.runner.getRuns()[1].idempotencyKey
      ? new Promise(resolve => { release = () => resolve(defaults.submit(call)); })
      : defaults.submit(call),
    poll: call => ({ job: { id: call.path.split('/')[4], state: call.path.endsWith(h.runner.getRuns()[0].jobId) ? 'completed' : 'cancelled', result: { status: 'ok', findings: [] } } }),
  };
  const h = harness({ runs: plan({ repeats: 5 }), handlers, grade: null });
  await h.start();
  h.runner.cancelAll();
  await h.flush();
  const runs = h.runner.getRuns();
  assert.deepEqual(runs.slice(3).map(r => r.state), ['cancelled', 'cancelled']);
  assert.equal(runs[1].state, 'submitting');
  release();
  await h.flush();
  assert.equal(h.of('cancel').length, 3, 'two running jobs and the late one');
  assert.equal(runs[1].state, 'cancelling');
  await h.clock.advance(2000);
  assert.equal(runs[0].state, 'completed', 'a job that finished first stays completed');
  assert.deepEqual(runs.slice(1, 3).map(r => r.state), ['cancelled', 'cancelled']);
  assert.equal(h.of('submit').length, 3);
});

test('the saved batch keeps accepted job ids and labels only and resumes for the same scope alone', async () => {
  const h = harness({ runs: plan({ repeats: 2, prompts: [PROMPT_2] }) });
  await h.start();
  await h.clock.advance(2000);
  const saved = h.store.get(Doe.STORAGE_KEY);
  const parsed = JSON.parse(saved);
  assert.deepEqual([parsed.version, parsed.apiBase, parsed.authMode, parsed.connectionGen], [1, 'https://api.example.test', 'atl', 1]);
  assert.equal(parsed.runs.length, 2);
  for (const secret of ['SECRET', 'upload-1', 'w8doe-', '"D1"', 'idempotencyKey', 'requestHash', 'uploadId', 'promptText']) {
    assert.equal(saved.includes(secret), false, secret + ' was saved');
  }
  assert.equal(parsed.runs[0].metrics.detected, 1);

  const other = harness({ storage: h.store });
  assert.equal(other.runner.resumePersisted(undefined, { apiBase: 'https://api.example.test', authMode: 'atl', connectionGen: 2 }), null);
  assert.equal(other.runner.resumePersisted(undefined, { apiBase: 'https://other.example.test', authMode: 'atl', connectionGen: 1 }), null);

  // A batch saved mid-run polls its accepted jobs again after a reload.
  const midway = harness({ runs: plan({ repeats: 2 }), handlers: { poll: call => ({ job: { id: call.path.split('/')[4], state: 'running' } }) } });
  await midway.start();
  const reload = harness({ storage: midway.store });
  const restored = reload.runner.resumePersisted();
  assert.equal(restored.length, 2);
  assert.equal(restored[0].paperLabel, 'P1');
  assert.equal(restored[0].promptText, '');
  await reload.clock.advance(2000);
  assert.equal(reload.of('poll').length, 2);
  assert.equal(reload.of('submit').length, 0);
  assert.ok(reload.runner.getRuns().every(r => r.state === 'completed' && r.gradeState === 'graded'));
});

const expiry = { status: 404, code: 'upload_expired', retryable: false };
const limited = { status: 429, retryAfter: 5 };
const rejectWith = fields => Promise.reject(Object.assign(new Error(fields.code), fields));
const done = call => ({ job: completedJob(call.body.idempotencyKey) });

test('five expired PDFs share one replacement each across cells, the sixth uploads once', async () => {
  const papers = Array.from({ length: 6 }, (_, i) => ({ hash: sha('paper' + i), label: i + '.pdf' }));
  const runs = plan({ papers, prompts: [PROMPT_1, PROMPT_2] });
  const uploads = new Map(), accepted = [];
  const h = harness({ runs, handlers: {
    upload: call => {
      const index = parseInt(call.opts.headers['X-Falsify-File-Name'], 10);
      const id = 'pdf-' + index;
      uploads.set(id, (uploads.get(id) || 0) + 1);
      return { upload: { id, sha256: papers[index].hash, deduplicated: uploads.get(id) > 1 } };
    },
    submit: call => {
      const { uploadId, idempotencyKey } = call.body;
      if (uploadId !== 'pdf-0' && uploads.get(uploadId) === 1) return rejectWith(expiry);
      accepted.push(idempotencyKey);
      return done(call);
    },
  } });
  await h.start();
  for (const paper of papers) await h.flush();
  assert.deepEqual([...uploads.values()], [1, 2, 2, 2, 2, 2]);
  assert.equal(accepted.length, 12);
  assert.equal(new Set(accepted).size, 12);
  assert.deepEqual(new Set(h.of('submit').map(c => c.body.idempotencyKey)), new Set(accepted));
  assert.ok(runs.every(r => r.state === 'completed'));
});

// Park the original POSTs so a sibling can reply after the replacement has already succeeded or failed.
async function parkedBatch(repeats, submit = done, replace) {
  const pending = Array.from({ length: repeats }, () => Promise.withResolvers());
  const runs = plan({ repeats });
  const h = harness({ runs, handlers: {
    upload: (call, calls, defaults) => replace && h.of('upload').length === 2 ? replace() : defaults.upload(),
    submit: call => pending[h.of('submit').length - 1]?.promise ?? submit(call),
  } });
  await h.start();
  assert.equal(h.of('submit').length, repeats);
  return { ...h, runs, pending };
}

for (const outcome of ['success', 'expired again', '415', 'changed id', 'changed hash']) {
  test('late old 404 shares the replacement after ' + outcome, async () => {
    const replace = {
      '415': () => rejectWith({ status: 415 }),
      'changed id': () => ({ upload: { id: 'new-id', sha256: PAPER_A.hash } }),
      'changed hash': () => ({ upload: { id: 'upload-1', sha256: PAPER_B.hash } }),
    }[outcome];
    const h = await parkedBatch(2, call => outcome === 'expired again' && h.of('upload').length === 2
      ? rejectWith(expiry) : done(call), replace);
    for (const post of h.pending) { post.reject(expiry); await h.flush(); }
    assert.equal(h.of('upload').length, 2);
    assert.equal(h.of('submit').length, replace ? 2 : outcome === 'success' ? 4 : 3);
    assert.equal(h.runner.getState().cooldown.upload, null);
    assert.ok(h.runs.every(r => r.state === (outcome === 'success' ? 'completed' : 'failed')));
    if (outcome !== 'success') {
      h.runner.retryFailed();
      await h.flush();
      assert.equal(h.of('upload').length, 3);
      assert.ok(h.runs.every(r => r.state === 'completed'));
    }
  });
}

for (const mode of ['re-expiry', '415', 'retry sibling']) {
  test('429 waiter cannot restart recovery after ' + mode, async () => {
    const h = await parkedBatch(3, call => {
      const first = h.of('submit')[0].body.idempotencyKey;
      const waiter = h.of('submit')[2].body.idempotencyKey;
      return call.body.idempotencyKey === (mode === 'retry sibling' ? waiter : first) ? rejectWith(expiry) : done(call);
    }, mode === '415' ? () => rejectWith({ status: 415 }) : undefined);
    h.pending[0].reject(expiry);
    await h.flush();
    h.pending[2].reject(limited);
    h.pending[1].resolve({ job: { id: 'failed-job', state: 'failed' } });
    await h.flush();
    assert.equal(h.of('upload').length, 2);
    if (mode === 'retry sibling') {
      assert.equal(h.runner.summary().counts.completed, 1);
      assert.equal(h.runner.summary().counts.failed, 1);
    }
    h.runner.retryFailed();
    await h.clock.advance(5000);
    await h.flush();
    assert.equal(h.of('upload').length, 2);
    assert.equal(h.runner.summary().counts.failed, mode === 'retry sibling' ? 1 : 3);
    assert.equal(h.runs.find(r => r.idempotencyKey === h.of('submit')[2].body.idempotencyKey).error, 'upload_expired');
  });
}

for (const action of ['cancelAll', 'pause', 'connection change']) {
  test(action + ' during replacement preserves the key and stops the job POST', async () => {
    const upload = Promise.withResolvers();
    const h = await parkedBatch(1, done, () => upload.promise);
    h.pending[0].reject(expiry);
    await h.flush();
    const [run] = h.runs;
    const { idempotencyKey, requestHash } = run;
    if (action === 'connection change') h.gen.value++;
    else h.runner[action]();
    upload.resolve({ upload: { id: run.uploadId, sha256: run.paperHash } });
    await h.flush();
    assert.equal(h.of('submit').length, 1);
    assert.equal(run.state, action === 'cancelAll' ? 'cancelled' : 'pending');
    assert.equal(run.idempotencyKey, idempotencyKey);
    assert.equal(run.requestHash, requestHash);
    assert.equal(h.runner.getState().authPaused, action === 'connection change');
  });
}

for (const reason of ['server', 'network', 'truncated']) {
  test(reason + ' followed by expiry never automatically replaces a possibly accepted POST', async () => {
    const h = await parkedBatch(1, () => rejectWith(expiry));
    if (reason === 'truncated') h.pending[0].resolve({ job: {} });
    else h.pending[0].reject(reason === 'server' ? { status: 503 } : new Error('offline'));
    await h.flush();
    assert.equal(h.runner.getState().cooldown.submit.reason, reason === 'server' ? 'server' : 'network');
    h.runner.retryFailed();
    await h.flush();
    assert.equal(h.runs[0].error, 'upload_expired');
    assert.equal(h.runs[0].state, 'failed');
    assert.equal(h.of('upload').length, 1);
    assert.deepEqual(h.of('submit').map(c => c.body), Array(2).fill(h.of('submit')[0].body));
  });
}

test('429 and 503 preserve the timer and manual block in both arrival orders', async () => {
  for (const errors of [[limited, { status: 503 }], [{ status: 503 }, limited]]) {
    for (const earlyRetry of [false, true]) {
      const h = await parkedBatch(2);
      for (const [i, error] of errors.entries()) { h.pending[i].reject(error); await h.flush(); }
      const until = h.clock.now() + 5000;
      assert.deepEqual(h.runner.getState().cooldown.submit, { blocked: true, reason: 'server', until });
      if (earlyRetry) {
        h.runner.retryFailed();
        assert.deepEqual(h.runner.getState().cooldown.submit, { blocked: false, reason: '', until });
      }
      await h.clock.advance(4999);
      assert.equal(h.of('submit').length, 2);
      await h.clock.advance(1);
      assert.equal(h.of('submit').length, earlyRetry ? 4 : 2);
      if (!earlyRetry) assert.deepEqual(h.runner.getState().cooldown.submit, { blocked: true, reason: 'server', until: 0 });
    }
  }
});

test('retry keeps the longest timer and both pauses', async () => {
  const h = await parkedBatch(3);
  h.pending[0].reject(limited);
  h.pending[1].reject({ status: 429, retryAfter: 1 });
  h.pending[2].reject({ code: 'auth_required' });
  await h.flush();
  h.runner.pause();
  h.runner.retryFailed();
  const { paused, authPaused, cooldown } = h.runner.getState();
  assert.ok(paused && authPaused);
  assert.equal(cooldown.submit.until, h.clock.now() + 5000);
  await h.clock.advance(5000);
  assert.equal(h.of('submit').length, 3);
});

const missingJob = { status: 404, code: 'not_found' };
test('a failed status GET keeps its job ID and retries GET only, including after reload', async () => {
  for (const reload of [false, true]) {
    const h = harness({ runs: plan(), handlers: { poll: (call, calls, defaults) =>
      h.of('poll').length === 1 ? rejectWith(missingJob) : defaults.poll(call) } });
    await h.start();
    const id = h.runner.getRuns()[0].jobId;
    await h.clock.advance(2000);
    const retry = reload ? harness({ storage: h.store }) : h;
    const [run] = reload ? retry.runner.resumePersisted() : retry.runner.getRuns();
    if (reload) assert.equal(run.promptText, '');
    assert.deepEqual([run.state, run.error, run.jobId], ['failed', 'poll_failed', id]);
    retry.runner.retryFailed();
    await retry.clock.advance(5000);
    assert.equal(retry.of('poll').at(-1).path, '/v1/ai/jobs/' + id);
    assert.equal(retry.of('submit').length, reload ? 0 : 1);
    assert.deepEqual([run.state, run.error, retry.grades.length], ['completed', '', 1]);
  }
});

test('a restored grade retry can read the result again after a 404 and grade once', async () => {
  const h = harness({ runs: plan(), grade: () => rejectWith({ status: 503 }) });
  await h.start();
  await h.clock.advance(2000);
  const reload = harness({ storage: h.store, handlers: { poll: (call, calls, defaults) =>
    reload.of('poll').length === 1 ? rejectWith(missingJob) : defaults.poll(call) } });
  const [run] = reload.runner.resumePersisted();
  assert.equal(reload.runner.retryGrade(run.runKey), true);
  await reload.flush();
  assert.equal(run.error, 'poll_failed');
  assert.equal(reload.runner.retryGrade(run.runKey), true);
  await reload.flush();
  reload.runner.resume();
  await reload.clock.advance(12000);
  assert.deepEqual(reload.calls.map(c => c.route), ['poll', 'poll']);
  assert.deepEqual([run.state, run.error, run.gradeState, reload.grades.length], ['completed', '', 'graded', 1]);
});

for (const order of ['resume', 'cancel before running', 'cancel before 404', '404 before cancel']) {
  test('slow status GET settles and grades once: ' + order, async () => {
    const get = Promise.withResolvers(), cancel = Promise.withResolvers();
    const h = harness({ runs: plan(), handlers: {
      poll: (call, calls, defaults) => h.of('poll').length === 1 ? get.promise : defaults.poll(call),
      cancel: () => cancel.promise,
    } });
    await h.start();
    const [run] = h.runner.getRuns();
    const result = { job: completedJob(run.jobId) };
    await h.clock.advance(2000);
    if (order === 'resume') {
      h.runner.resume();
      await h.clock.advance(12000);
      assert.equal(h.of('poll').length, 1);
      get.resolve(result);
    } else {
      h.runner.cancelAll();
      if (order === '404 before cancel') {
        get.reject(missingJob);
        await h.flush();
        assert.equal(run.error, 'poll_failed');
        cancel.resolve(result);
      } else {
        cancel.resolve(result);
        await h.flush();
        assert.equal(run.state, 'completed');
        if (order === 'cancel before running') get.resolve({ job: { state: 'running' } });
        else get.reject(missingJob);
      }
    }
    await h.flush();
    await h.clock.advance(12000);
    assert.equal(h.of('poll').length, 1);
    assert.deepEqual([run.state, run.error, run.gradeState, h.grades.length], ['completed', '', 'graded', 1]);
  });
}

test('running polls reschedule and a manual 429 wakes only the unfinished job', async () => {
  const h = harness({ runs: plan(), handlers: { poll: (call, calls, defaults) => {
    if (h.of('poll').length === 1) return { job: { state: 'running' } };
    if (h.of('poll').length === 2) return rejectWith({ status: 429 });
    return defaults.poll(call);
  } } });
  await h.start();
  await h.clock.advance(2000);
  await h.clock.advance(3000);
  assert.equal(h.runner.getState().cooldown.poll.reason, 'rate_limited');
  h.runner.retryFailed();
  await h.clock.advance(5000);
  h.runner.resume();
  await h.clock.advance(12000);
  assert.equal(h.of('poll').length, 3);
  assert.equal(h.grades.length, 1);
});

test('a 503 during a connection change stays ambiguous after reconnect', async () => {
  const h = await parkedBatch(1, () => rejectWith(expiry));
  h.gen.value++;
  h.pending[0].reject({ status: 503 });
  await h.flush();
  assert.equal(h.runner.getState().authPaused, true);
  h.runner.resume();
  await h.flush();
  assert.equal(h.runs[0].state, 'failed');
  assert.equal(h.runs[0].error, 'upload_expired');
  assert.equal(h.of('submit').length, 2);
  assert.equal(h.of('upload').length, 2, 'one upload for each connection, no replacement');
});

test('a replacement rejected while all cells wait for Retry-After stays failed', async () => {
  const h = await parkedBatch(2, done, () => rejectWith({ status: 415 }));
  h.pending[0].reject(limited);
  await h.flush();
  h.pending[1].reject(expiry);
  await h.flush();
  assert.equal(h.of('upload').length, 2);
  await h.clock.advance(5000);
  assert.equal(h.of('upload').length, 2);
  assert.equal(h.of('submit').length, 2);
  assert.ok(h.runs.every(r => r.state === 'failed' && r.error === 'upload_expired'));
});

test('a blocked grade lookup after reload waits for manual retry and skips already graded jobs', async () => {
  const h = harness({ runs: plan({ repeats: 2 }), grade: n => n === 1 ? rejectWith({ status: 503 }) : GRADED });
  await h.start();
  await h.clock.advance(2000);
  const reload = harness({ storage: h.store, handlers: { poll: (call, calls, defaults) =>
    reload.of('poll').length === 1 ? rejectWith({ status: 503 }) : defaults.poll(call) } });
  const run = reload.runner.resumePersisted().find(r => r.gradeState === 'error');
  reload.runner.retryGrade(run.runKey);
  await reload.flush();
  assert.equal(reload.runner.getState().cooldown.poll.reason, 'server');
  await reload.clock.advance(12000);
  assert.equal(reload.calls.length, 1);
  reload.runner.retryFailed();
  await reload.clock.advance(12000);
  assert.deepEqual(reload.calls.map(c => c.path), Array(2).fill('/v1/ai/jobs/' + run.jobId));
  assert.equal(run.gradeState, 'graded');
  assert.equal(reload.grades.length, 1);
});

function restoredRun(gradeState, poll) {
  const h = harness({ handlers: { poll } });
  const run = { ...plan()[0], jobId: 'job', state: 'completed', gradeState, observed: { findingCount: 8 },
    startedAt: 100, completedAt: 2100, durationSec: 2, usage: { inputTokens: 77 } };
  h.store.set(Doe.STORAGE_KEY, JSON.stringify({ version: 1, authMode: 'atl', apiBase: 'https://api.example.test',
    connectionGen: 1, runs: [run], teamBatchGen: 1 }));
  const [saved] = h.runner.resumePersisted();
  return { ...h, run: saved, key: saved.runKey };
}

test('reading a completed result only hydrates memory and a later grade reuses the projection', async () => {
  const { runner, key, run, calls, grades, store, flush } = restoredRun('error');
  assert.equal(calls.length, 0);
  store.set(Doe.STORAGE_KEY, 'another batch');
  const res = await runner.loadRunFindings(key);
  assert.ok(res.ok);
  assert.equal((await runner.loadRunFindings(key)).detail, res.detail);
  assert.deepEqual(run.observed, { findingCount: 8 });
  assert.equal(store.get(Doe.STORAGE_KEY), 'another batch');
  assert.deepEqual([run.gradeState, grades.length], ['error', 0]);
  assert.ok(runner.retryGrade(key));
  await flush();
  assert.deepEqual([calls.length, grades.length, run.gradeState], [1, 1, 'graded']);
});

for (const state of ['error', 'queued', 'grading']) {
  test('detail and grade recovery share one GET and one grade for ' + state, async () => {
    const get = Promise.withResolvers();
    const h = restoredRun(state, () => get.promise);
    const detail = h.runner.loadRunFindings(h.key);
    if (state === 'error') assert.ok(h.runner.retryGrade(h.key));
    get.resolve({ job: completedJob('job') });
    assert.ok((await detail).ok);
    await h.flush();
    assert.deepEqual([h.calls.length, h.grades.length, h.run.gradeState], [1, 1, 'graded']);
  });
}

test('missing results preserve observed data, time, usage and final grading without inventing empty details', async () => {
  for (const state of ['none', 'error', 'queued', 'grading', 'graded', 'skipped']) {
    const h = restoredRun(state, () => ({ job: { ...completedJob('job'), result: null } }));
    const recovering = ['queued', 'grading'].includes(state);
    if (!recovering) h.store.set(Doe.STORAGE_KEY, 'another batch');
    assert.deepEqual(await h.runner.loadRunFindings(h.key), { ok: false, reason: 'expired' });
    await h.flush();
    if (!recovering) assert.equal(h.store.get(Doe.STORAGE_KEY), 'another batch');
    const { completedAt, durationSec, observed, usage, gradeState, gradeError } = h.run;
    assert.deepEqual([completedAt, durationSec, observed, usage], [2100, 2, { findingCount: 8 }, { inputTokens: 77 }]);
    const final = ['graded', 'skipped'].includes(state);
    assert.deepEqual([gradeState, gradeError], final ? [state, ''] : ['none', 'result_expired']);
    assert.equal(h.runner.getRunFindings(h.key), null);
    const { partial, ungraded } = h.runner.summary().counts;
    assert.deepEqual([partial, ungraded, h.grades.length], [Number(state === 'skipped'), Number(!final), 0]);
  }
});

test('empty findings and abstentions are available results, and only complete reviews can be graded', async () => {
  for (const result of [{ findings: [] }, { status: 'abstain', findings: undefined }]) {
    const h = restoredRun('error', () => ({ job: { state: 'completed', result } }));
    const res = await h.runner.loadRunFindings(h.key);
    assert.deepEqual(res.detail.findings, []);
    assert.equal(res.detail.status, result.status || 'ok');
    h.runner.retryGrade(h.key);
    await h.flush();
    assert.equal(h.run.gradeState, result.status ? 'skipped' : 'graded');
    assert.equal(h.calls.length, 1);
  }
});

test('detail errors leave the run and cooldowns intact and only authentication pauses work', async () => {
  for (const [status, reason] of [[401, 'auth'], [429, 'rate_limited'], [503, 'error']]) {
    const h = restoredRun('error', () => rejectWith({ status, retryAfter: 5 }));
    assert.deepEqual(await h.runner.loadRunFindings(h.key), { ok: false, reason });
    const { authPaused, cooldown } = h.runner.getState();
    assert.equal(authPaused, status === 401);
    assert.deepEqual(cooldown, { submit: null, upload: null, poll: null });
    assert.deepEqual([h.run.state, h.run.gradeState], ['completed', 'error']);
  }
});

test('destroy discards late shared reads, submission and grading without persisting over another batch', async () => {
  for (const stage of ['poll', 'submit', 'grade']) {
    const pending = Promise.withResolvers();
    const runs = plan();
    const h = stage === 'poll' ? restoredRun('queued', () => pending.promise)
      : harness({ runs, handlers: { submit: stage === 'submit' ? () => pending.promise : done }, grade: () => pending.promise });
    if (stage !== 'poll') await h.start();
    const key = h.key || runs[0].runKey;
    const detail = stage === 'poll' && h.runner.loadRunFindings(key);
    const before = structuredClone(h.runner.getRuns());
    h.runner.destroy();
    h.store.set(Doe.STORAGE_KEY, 'replacement');
    pending.resolve(stage === 'grade' ? GRADED : { job: completedJob('job') });
    if (detail) assert.deepEqual(await detail, { ok: false, reason: 'destroyed' });
    await h.flush();
    assert.deepEqual(h.runner.getRuns(), before);
    assert.equal(h.runner.getRunFindings(key), null);
    assert.equal(h.grades.length, Number(stage === 'grade'));
    assert.equal(h.store.get(Doe.STORAGE_KEY), 'replacement');
  }
});

test('15-column findings CSV retains page, confidence, references and every verdict only in the detailed export', async () => {
  const findings = [{ id: 'F1', pageIndex: 2, page: 7, confidence: '높음', references: ['PRIVATE_REF'], verdictLabel: '맞음' },
    { id: 'F2', page: 4, zeroDropRecovered: true }, { id: 'F3', verdictLabel: '아님', quote: 'PRIVATE_QUOTE' }];
  const h = restoredRun('none', () => ({ job: { state: 'completed', result: { findings } } }));
  const { detail } = await h.runner.loadRunFindings(h.key);
  const [a, b] = detail.findings;
  assert.deepEqual([a.page, a.pageIndex, a.confidence, a.references, b.zeroDropRecovered], [7, 2, '높음', ['PRIVATE_REF'], true]);
  const runs = [{ ...h.run, twoPass: true, useVisual: true, externalOracle: true }];
  const csv = Doe.exportFindingsCsv(runs, h.runner.getRunFindings, { participant: '이름' });
  assert.equal(csv.charCodeAt(0), 0xfeff);
  const lines = csv.split('\r\n');
  assert.deepEqual(lines.map(line => line.split(',').length), [15, 15, 15, 15, 1]);
  assert.match(lines[1], /^이름,P1 · 기본 지시 · 2P·V·O,내장 BLUE \(배치 DOE\),claude-opus-5-5 \(high\),1,F1,3,.*맞음.*PRIVATE_REF,높음,/);
  assert.match(lines[2], /,F2,4,.*확인필요/);
  assert.match(lines[3], /아님.*PRIVATE_QUOTE/);
  h.runner.pause();
  for (const text of [h.store.get(Doe.STORAGE_KEY), Doe.exportRunsCsv(runs), Doe.exportBatchJson(runs, h.runner.summary())])
    assert.doesNotMatch(text, /PRIVATE_/);
});

test('grade retry alone settles a missing result without replacing the measured statistics', async () => {
  const h = restoredRun('error', () => ({ job: { state: 'completed' } }));
  assert.ok(h.runner.retryGrade(h.key));
  await h.flush();
  const [saved] = JSON.parse(h.store.get(Doe.STORAGE_KEY)).runs;
  assert.deepEqual([saved.gradeState, saved.gradeError, saved.observed.findingCount, saved.durationSec], ['none', 'result_expired', 8, 2]);
  assert.equal(h.runner.getRunFindings(h.key), null);
  assert.equal(h.grades.length, 0);
  assert.equal(h.runner.retryGrade(h.key), false);
});

test('unsigned AI stops before the next team batch submission after a connection change', async () => {
  const h = harness({ aiAuth: false });
  h.runner.start(plan({ repeats: 2 }), { concurrency: 1, teamBatchGen: h.gen.value });
  await h.flush();
  assert.equal(h.of('submit').length, 1);
  h.gen.value++;
  await h.clock.advance(2000);
  assert.equal(h.runner.getState().authPaused, true);
  assert.equal(h.of('submit').length, 1);
});

test('retryFailed drops stale uploads after expiry or invalid_request, guards connection changes and resets poll backoff', async () => {
  // 1. Ambiguous 503 -> upload_expired leaves stale upload cached; explicit retryFailed re-uploads with a new key.
  let failSubmit = 'server';
  const h = harness({
    runs: plan({ papers: [{ ...PAPER_A, attachmentId: 'att-p20' }] }),
    handlers: {
      upload: () => ({ upload: { id: 'up-' + (h.of('upload').length + 1), sha256: PAPER_A.hash } }),
      submit: (call, calls, defaults) => {
        if (failSubmit === 'server') { failSubmit = 'expiry'; return rejectWith({ status: 503 }); }
        if (failSubmit === 'expiry') { failSubmit = 'invalid'; return rejectWith(expiry); }
        if (failSubmit === 'invalid') { failSubmit = ''; return rejectWith({ status: 400, code: 'invalid_request' }); }
        return defaults.submit(call);
      },
    },
  });
  await h.start();
  h.runner.retryFailed();
  await h.flush();
  assert.deepEqual([h.runner.getRuns()[0].state, h.runner.getRuns()[0].error], ['failed', 'upload_expired']);
  // Failed run without jobId persists paperAttachmentId without leaking into de-identified exports.
  const persisted = JSON.parse(h.store.get(Doe.STORAGE_KEY));
  assert.equal(persisted.runs.length, 1);
  assert.equal(persisted.runs[0].paperAttachmentId, 'att-p20');
  assert.doesNotMatch(Doe.exportBatchJson(h.runner.getRuns(), h.runner.summary()), /att-p20/);
  // Retry upload_expired -> clears stale upload, hits 400 invalid_request -> next retry clears stale upload again and completes.
  h.runner.retryFailed();
  await h.flush();
  assert.deepEqual([h.runner.getRuns()[0].state, h.runner.getRuns()[0].error, h.of('upload').length], ['failed', 'invalid_request', 2]);
  h.runner.retryFailed();
  await h.flush();
  assert.equal(h.of('upload').length, 3);
  await h.clock.advance(2000);
  assert.equal(h.runner.getRuns()[0].state, 'completed');

  // 2. Connection change while idle must pause without wiping failed jobId from storage.
  const gen = { value: 1 };
  const g = harness({
    runs: plan(), gen, aiAuth: false,
    handlers: { poll: call => ({ job: { id: call.path.split('/')[4], state: 'failed', failure: { code: 'provider_unavailable' } } }) },
  });
  g.runner.start(plan(), { teamBatchGen: 1 });
  await g.flush();
  await g.clock.advance(2000);
  const failedJobId = g.runner.getRuns()[0].jobId;
  gen.value = 2;
  g.runner.retryFailed();
  assert.equal(g.runner.getState().authPaused, true);
  assert.equal(g.runner.getRuns()[0].state, 'failed');
  assert.equal(g.runner.getRuns()[0].jobId, failedJobId);
  assert.equal(g.of('submit').length, 1);

  // 3. Poll failure after deep backoff resets pollAttempts so retryFailed polls at 2s instead of 12s.
  let polls = 0;
  const p = harness({
    runs: plan(),
    handlers: {
      poll: (call, calls, defaults) => {
        polls++;
        if (polls <= 4) return { job: { state: 'running' } };
        if (polls === 5) return rejectWith(missingJob);
        return defaults.poll(call);
      },
    },
  });
  await p.start();
  for (const ms of [2000, 3000, 5000, 8000, 12000]) await p.clock.advance(ms);
  assert.deepEqual([p.runner.getRuns()[0].state, p.runner.getRuns()[0].error], ['failed', 'poll_failed']);
  p.runner.retryFailed();
  await p.clock.advance(2000);
  assert.equal(p.runner.getRuns()[0].state, 'completed');
});

test('an active batch reloads unsent runs as interrupted, keeps accepted jobs and retries only the unsent ones', async () => {
  const handlers = { submit: (call, calls, defaults) => (h.of('submit').length === 3 ? new Promise(() => {}) : defaults.submit(call)),
    poll: call => ({ job: { id: call.path.split('/')[4], state: 'running' } }) };
  const h = harness({ runs: plan({ repeats: 5, prompts: [PROMPT_2] }), handlers });
  await h.start();
  assert.deepEqual(h.runner.getRuns().map(r => r.state), ['running', 'running', 'submitting', 'pending', 'pending']);
  const saved = h.store.get(Doe.STORAGE_KEY);
  assert.equal(JSON.parse(saved).runs.length, 5);
  for (const secret of ['SECRET', 'upload-1', 'w8doe-', 'paperLabel', 'idempotencyKey', 'requestHash', 'uploadId', 'promptText']) {
    assert.equal(saved.includes(secret), false, secret + ' was saved');
  }

  const reload = harness({ storage: h.store });
  const runs = reload.runner.resumePersisted();
  assert.deepEqual(runs.map(r => [r.state, r.error]), [['running', ''], ['running', ''],
    ['interrupted', 'reloaded'], ['interrupted', 'reloaded'], ['interrupted', 'reloaded']]);
  assert.deepEqual([runs[2].paperLabel, runs[2].promptText, runs[2].privatePrompt], ['P1', '', false]);
  await reload.clock.advance(2000);
  assert.equal(reload.of('submit').length, 0, 'nothing is sent without its prompt');
  assert.deepEqual(runs.slice(0, 2).map(r => r.state), ['completed', 'completed']);
  for (const run of runs.slice(2)) run.promptText = 'again';
  reload.runner.retryFailed();
  await reload.flush();
  assert.equal(reload.of('submit').length, 3);
});

test('a cancelled run without a job stays cancelled after a reload', async () => {
  const h = harness({ runs: plan({ repeats: 5 }) });
  await h.start();
  h.runner.cancelAll();
  await h.flush();
  assert.deepEqual(harness({ storage: h.store }).runner.resumePersisted().slice(3).map(r => [r.state, r.error]),
    [['cancelled', ''], ['cancelled', '']]);
});

test('inspectPersisted reports a batch from another connection that resumePersisted still refuses', async () => {
  const h = harness({ runs: plan({ repeats: 2 }) });
  await h.start();
  const saved = h.store.get(Doe.STORAGE_KEY);
  const storage = { getItem: k => h.store.get(k) ?? null };
  const scope = { apiBase: 'https://api.example.test', authMode: 'atl', connectionGen: 1 };
  assert.equal(Doe.inspectPersisted(storage, scope), null, 'the same scope resumes instead');
  for (const moved of [{ connectionGen: 2 }, { authMode: 'public' }]) {
    assert.deepEqual(Doe.inspectPersisted(storage, { ...scope, ...moved }), { count: 2, authMode: 'atl' });
    assert.equal(harness({ storage: h.store }).runner.resumePersisted(storage, { ...scope, ...moved }), null);
  }
  assert.equal(Doe.inspectPersisted(storage, { ...scope, apiBase: 'https://other.example.test', connectionGen: 2 }), null);
  for (const raw of [null, '{broken', JSON.stringify({ ...JSON.parse(saved), runs: [] }), JSON.stringify({ ...JSON.parse(saved), version: 2 })]) {
    assert.equal(Doe.inspectPersisted({ getItem: () => raw }, { ...scope, connectionGen: 2 }), null);
  }
  assert.equal(h.store.get(Doe.STORAGE_KEY), saved);
});

test('exportBatchJson takes createdAt, falls back to exportedAt and keeps skipped notes', () => {
  const summary = Doe.summarizeBatch([]);
  const meta = value => { const { createdAt, skippedNotes } = JSON.parse(Doe.exportBatchJson([], summary, value)); return [createdAt, skippedNotes]; };
  assert.deepEqual(meta({ createdAt: 'C', exportedAt: 'E', skippedNotes: ['note'] }), ['C', ['note']]);
  assert.deepEqual(meta({ exportedAt: 'E', skippedNotes: 'note' }), ['E', []]);
  assert.deepEqual(meta(undefined), ['', []]);
});
