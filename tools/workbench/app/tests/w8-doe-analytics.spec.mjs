import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';

const require = createRequire(import.meta.url);
const A = require('../dist/w8-doe-analytics.js');
const Doe = require('../dist/w8-doe-core.js');
const run = (wr, changes = {}, grade = {}) => ({
  model: 'gpt-base', paperSlot: 1, promptLabel: 'P0', promptSlot: 1, effort: 'high',
  twoPassReq: false, useVisualReq: false, externalOracleReq: false, useEvidence: true,
  maxCalls: 10, engineVersion: 'v1', durationSec: 100, ...changes,
  grade: { weightedRecall: wr, strictRecall: wr, effectivePrecision: 0.8, unmatched: 100, ...grade },
});
const near = (actual, expected) => assert.ok(Math.abs(actual - expected) < 1e-10, String(actual));

test('frozen UMD API exposes the same ten configuration axes in both environments', async () => {
  const context = {};
  vm.runInNewContext(await readFile(new URL('../dist/w8-doe-analytics.js', import.meta.url), 'utf8'), context);
  assert.ok(Object.isFrozen(context.FalsifyW8DoeAnalytics) && Object.isFrozen(A));
  const key = A.configKeyOf(run(1));
  assert.equal(context.FalsifyW8DoeAnalytics.configKeyOf(run(1)), key);
  for (const field of ['model', 'effort', 'promptLabel', 'promptSlot', 'twoPassReq', 'useVisualReq',
    'externalOracleReq', 'useEvidence', 'maxCalls', 'engineVersion']) {
    assert.notEqual(A.configKeyOf(run(1, { [field]: null })), key);
  }
  assert.equal(A.configKeyOf(run(0, { paperSlot: 2, harnessId: 'other' })), key);
});

test('aggregate deduplicates identified runs and keeps ungraded costs outside quality statistics', () => {
  const first = run(0.25, { archiveId: 'first', durationSec: 10, usage: { inputTokens: 40, outputTokens: 10 } });
  const rows = [first, first, run(0.75, { paperSlot: 2, durationSec: 30, usage: { inputTokens: 10 } }, { effectivePrecision: null }),
    run(1, { paperSlot: 3, durationSec: 20 }, { incomplete: true }), { ...run(1), grade: null }];
  const [c] = A.aggregateConfigs(rows);
  assert.deepEqual([c.n, c.scoredN, c.paperCount], [4, 2, 2]);
  assert.deepEqual(c.weightedRecall, { mean: 0.5, sd: Math.sqrt(0.125), n: 2 });
  assert.deepEqual(c.strictRecall, c.weightedRecall);
  assert.deepEqual(c.effectivePrecision, { mean: 0.8, sd: null, n: 1 });
  assert.deepEqual(c.durationSec, { mean: 40, median: 25, n: 4 });
  assert.deepEqual(c.totalTokens, { mean: 30, n: 2 });
  assert.equal(A.aggregateConfigs([run(1, { durationSec: null })])[0].durationSec.median, null);
});

test('Pareto keeps ties, excludes missing coordinates and stops after the first frontier', () => {
  const entry = (model, wr, p, t) => run(wr, { model, durationSec: t }, { effectivePrecision: p });
  const configs = A.aggregateConfigs([entry('a', .8, .8, 50), entry('b', .9, .6, 30), entry('c', .7, .7, 10),
    entry('d', .6, .7, 20), entry('e', .8, .8, 50), entry('f', .85, null, null)]);
  const flags = A.annotateFrontiers(configs);
  assert.deepEqual(flags.filter(c => c.isQualityFrontier).map(c => c.model), ['a', 'b', 'e']);
  assert.deepEqual(flags.filter(c => c.isEfficiencyFrontier).map(c => c.model), ['b', 'c']);
  assert.equal(A.frontierFlags(configs, { xKey: 'weightedRecall.mean', yKey: 'durationSec.median', yHigherBetter: false }).size, 2);
  assert.equal(configs[0].isQualityFrontier, undefined);
});

test('dynamic types rank by missed count then rate, with observed diagnostics on scored rows only', () => {
  const type = (n, detected, partial = 0) => ({ n, detected, partial, weightedScore: detected + partial / 2 });
  const byType = { 수치: type(4, 1, 1), 인용: type(2, 0), D7: type(1, 0), D4: type(1, 0) };
  const observed = { visualAttached: false, verifyPassApplied: false, oracleMismatches: 2 };
  const a = run(.5, { archiveId: '1', useVisualReq: true, observed }, { byType });
  const result = A.analyzeWeaknesses([a, a, run(.4, {}, { unmatched: 4, byType: { 수치: type(1, 0) } }),
    run(0, { observed }, { byType, incomplete: true })]);
  assert.deepEqual(result.byType.map(t => t.type), ['수치', '인용', 'D4', 'D7']);
  assert.deepEqual(result.byType[0], { type: '수치', n: 5, detected: 1, partial: 1, missedCount: 3, missRate: .6, weightedRecall: .3 });
  assert.deepEqual(result.signals, { visualSkipCount: 1, oracleMismatchRuns: 1, verifyPassOffRuns: 1, highUnmatchedRuns: 1 });
  const visual = [0, 3, null].map(visualAttached => run(.5, { useVisualReq: true, observed: { visualAttached } }));
  assert.equal(A.analyzeWeaknesses(visual).signals.visualSkipCount, 1);
});

test('pooled effects average repeats first and refuse confounded strata', () => {
  const on = { twoPassReq: true };
  const runs = [run(1, { ...on, durationSec: 70 }, { effectivePrecision: .9, unmatched: 50 }), run(0, on, { effectivePrecision: null }),
    run(.25), run(.5, { paperSlot: 2 }), run(1, { paperSlot: 2, ...on }, { effectivePrecision: null }),
    run(0, { ...on, engineVersion: 'v2' }), run(0, { ...on, maxCalls: 20 }), run(0, { ...on, promptSlot: 2 }),
    run(0, { ...on, effort: 'low' }), run(0, { ...on, useEvidence: false }), run(0, on, { incomplete: true })];
  const effect = A.pooledMainEffects(runs).find(e => e.factor === 'twoPassReq');
  assert.equal(effect.baseline, false);
  const [c] = effect.comparisons;
  assert.deepEqual([c.level, c.strataCount, c.validRunsCount], [true, 2, 5]);
  near(c.deltaWeightedRecall, .375);
  near(c.deltaPrecision, .1);
  near(c.deltaDurationSec, -7.5);
  near(c.deltaUnmatched, -12.5);
});

function judge(wr, precision, changes = {}, grade = {}, opts = {}, count = 3) {
  const rows = Array.from({ length: count }, (_, paperSlot) => [
    run(.5, { paperSlot }), run(wr, { paperSlot, model: 'b', ...changes }, { effectivePrecision: precision, ...grade }),
  ]).flat();
  const ranked = A.rankAndJudge(A.aggregateConfigs(rows), rows, A.configKeyOf(rows[0]), opts);
  assert.equal(ranked.judgments.find(j => j.configKey === ranked.championKey).verdict, 'CHAMPION');
  return ranked.judgments.find(j => j.configKey !== ranked.championKey);
}

test('rejection precedes speed gains and missing precision blocks promotion', () => {
  const missing = judge(.5, null, {}, { unmatched: 69 });
  assert.deepEqual([missing.dPrec, missing.dWR, missing.dUPct, missing.verdict, missing.reason], [null, 0, -.31, 'HOLD', '정밀도 비교 불가']);
  const worse = judge(.49, .8, { durationSec: 70 });
  assert.deepEqual([worse.dWR, worse.dDurPct, worse.verdict], [-.01, -.3, 'REJECT']);
  assert.equal(judge(.6, .75).verdict, 'REJECT');
  assert.equal(judge(.52, .78).verdict, 'PROMOTE');
  assert.equal(judge(.6, .779).verdict, 'HOLD');
  assert.equal(judge(.5, .8, { durationSec: 75 }).verdict, 'PROMOTE');
  assert.equal(judge(.5, .8, {}, { unmatched: 70 }).verdict, 'PROMOTE');
});

test('only finite recall pairs count, and minimum strata and version filtering are configurable', () => {
  assert.equal(judge(null, .9).k, 0);
  assert.equal(judge(.9, .9, {}, {}, {}, 2).verdict, 'HOLD');
  assert.equal(judge(.9, .9, {}, {}, { minStrata: 2 }, 2).verdict, 'PROMOTE');
  assert.equal(judge(.9, .9, { engineVersion: '' }).verdict, 'PROMOTE');
  assert.equal(judge(.9, .9, { engineVersion: '' }, {}, { requireEngineVersion: true }).k, 0);
  const rows = [run(.9, { engineVersion: '' }), run(.5)];
  const ranked = A.rankAndJudge(A.aggregateConfigs(rows), rows, undefined, { requireEngineVersion: true });
  assert.equal(ranked.championKey, A.configKeyOf(rows[1]));
});

test('ranking and paired judgments handle repeats, zero denominators and unequal coverage', () => {
  const rows = [run(.5, { durationSec: 0 }, { unmatched: 0, effectivePrecision: .81 }), run(.7, { model: 'b' }), run(.3, { model: 'b' }),
    run(.9, { model: 'b', paperSlot: 2 }), run(1, { model: 'c' }, { effectivePrecision: null })];
  const ranked = A.rankAndJudge(A.aggregateConfigs(rows), rows, A.configKeyOf(rows[0]), { minStrata: 1 });
  assert.deepEqual(ranked.leaderboard.map(c => c.model), ['b', 'gpt-base', 'c']);
  const [j] = ranked.judgments;
  assert.deepEqual([j.k, j.dWR, j.dDurPct, j.dUPct, j.verdict], [1, 0, null, null, 'HOLD']);
});

test('recommendations expand to exactly two DOE cells, never supply consent or custom text', () => {
  for (const factor of ['model', 'twoPass', 'externalOracle']) {
    const c = run(.5, { promptLabel: 'custom', externalOracleReq: true });
    const signals = { oracleMismatchRuns: Number(factor === 'externalOracle') };
    const ab = A.recommendSingleFactorAb(c, [], { signals }, factor === 'model' ? [c.model, 'gpt-b', 'gpt-c'] : []);
    assert.equal(ab.factor, factor);
    assert.equal(ab.consent, false);
    assert.equal(ab.needsManualPrompt, true);
    assert.equal(ab.prompts[0].text, undefined);
    const matrix = Doe.expandMatrix({ ...ab, papers: [{ hash: 'synthetic' }], repeats: 1 });
    assert.equal(matrix.cellCount, 2);
    const [a, b] = matrix.runs;
    assert.deepEqual(['model', 'twoPass', 'useVisual', 'externalOracle', 'effort', 'promptId'].filter(k => a[k] !== b[k]), [factor]);
  }
});
