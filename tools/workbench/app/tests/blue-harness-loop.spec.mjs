import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createHash } from 'node:crypto';

const cli = fileURLToPath(new URL('../../scripts/blue-harness-loop.mjs', import.meta.url));
const { configKeyOf } = createRequire(import.meta.url)('../dist/w8-doe-analytics.js');
const forbidden = /job_id|paper_hash|prompt_hash|harness_hash|defectId|answerKey|week|PRIVATE|archiveId|paperSlot/i;
const scores = { baseline: .5, better: .55, same: .5, worse: .49, legacy: .6 };
const row = (model, paperSlot = 1) => ({
  archiveId: model + paperSlot, model, paperSlot, promptSlot: 'P2', promptLabel: 'P2', effort: 'high',
  twoPassReq: true, useVisualReq: false, externalOracleReq: false, useEvidence: true, maxCalls: 10,
  engineVersion: model === 'legacy' ? '' : 'v1', durationSec: 100, harnessId: 'PRIVATE',
  job_id: 'PRIVATE', paper_hash: 'PRIVATE', prompt_hash: 'PRIVATE', harness_hash: 'PRIVATE', week: 8,
  observed: { verifyPassApplied: false, answerKey: 'PRIVATE' },
  grade: { weightedRecall: scores[model], effectivePrecision: .9, unmatched: 1, defectId: 'PRIVATE',
    byType: Object.fromEntries(['수치', 'D2', 'D3', 'D4', 'D5', 'D6'].map((type, i) =>
      [type, { n: 6 - i, detected: 0, partial: 0, weightedScore: 0, defectId: 'PRIVATE' }])) },
});
const key = model => configKeyOf(row(model));
async function run(...args) {
  const result = await promisify(execFile)(process.execPath, [cli, ...args]).catch(error => error);
  return { ...result, code: result.code ?? 0 };
}
async function temp(t) {
  const dir = await mkdtemp(join(tmpdir(), 'blue-harness-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

test('HTTP paginates opaque cursors, deduplicates overlapping pages and emits blind-safe briefs', async t => {
  const dir = await temp(t), requests = [];
  const cursor = '2026+01:23/4?x=y&z';
  const server = createServer((req, res) => {
    const params = new URL(req.url, 'http://localhost').searchParams;
    requests.push([params.get('before'), params.get('limit')]);
    const pages = [
      { items: [row('baseline')], nextBefore: cursor },
      { items: [row('baseline'), row('better')], nextBefore: 'last' },
      { items: [row('better', 2)], nextBefore: null },
    ];
    res.end(JSON.stringify(pages[requests.length - 1]));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const url = 'http://127.0.0.1:' + server.address().port + '/v1/ai/archive?limit=2';
  const result = await run('--url', url, '--out', dir);
  assert.equal(result.code, 0, result.stderr);
  assert.deepEqual(requests, [[null, '2'], [cursor, '2'], ['last', '2']]);
  const md = await readFile(join(dir, 'blue-improvement-brief.md'), 'utf8');
  const json = await readFile(join(dir, 'blue-improvement-brief.json'), 'utf8');
  assert.doesNotMatch(md + json, forbidden);
  assert.match(md, /수치 · 미탐 18\/18/);
  assert.match(md, /채점 2회 · 가중 재현율 0\.550/);
  assert.match(md, /논문 1편 · Δ재현율 -0\.050/);
  assert.doesNotMatch(md, /D6/);
  assert.match(md, /다음 A\/B 실험/);
  const report = JSON.parse(json);
  assert.equal(report.championKey, key('better'));
  assert.deepEqual(report.leaderboard.map(c => c.n), [2, 1]);
  assert.equal(report.weaknesses.signals.verifyPassOffRuns, 3);
  assert.equal(report.effects[0].comparisons[0].strataCount, 1);
  assert.equal(report.recommendation.consent, false);
});

test('file input prints Markdown and returns regression gate codes including version and sample options', async t => {
  const file = join(await temp(t), 'input.json');
  const items = Object.keys(scores).flatMap(model => [1, 2, 3, 4, 5, 6].map(i => row(model, i)));
  await writeFile(file, JSON.stringify({ items }));
  for (const [model, expected, code, ...options] of [
    ['better', 'PROMOTE', 0], ['same', 'HOLD', 2], ['worse', 'REJECT', 3],
    ['better', 'HOLD', 2, '--min-strata', '7'], ['legacy', 'HOLD', 2, '--require-engine-version'],
  ]) {
    const result = await run('--input', file, '--champion', key('baseline'), '--challenger', key(model), ...options);
    assert.equal(result.code, code, result.stderr);
    assert.match(result.stdout, /^# BLUE 개선 브리프/);
    assert.doesNotMatch(result.stdout, forbidden);
    assert.ok(result.stdout.trim().split('\n').at(-1).startsWith(expected));
  }
});

test('split filtering precedes every analysis, CI gating and A/B selection', async t => {
  const dir = await temp(t), input = join(dir, 'runs.json'), map = join(dir, 'map.json');
  const slots = { z: 'blind', b: 'search', c: 'search', a: 'search', d: 'val',
    e: 'search', f: 'search', g: 'search', h: 'search' };
  const controls = ['baseline', 'better'].map(model => ({
    ...row(model, 'c'), grade: { cleanControl: true, cleanFlagCount: 0 },
  }));
  const items = ['a', 'b', 'e', 'f', 'g', 'h'].flatMap(slot => [row('baseline', slot), row('better', slot)]).concat(controls,
    ['z', 'd', 'unknown'].map(slot => ({ ...row('PRIVATE', slot), observed: { oracleMismatches: 2 } })));
  await writeFile(input, JSON.stringify(items));
  await writeFile(map, JSON.stringify(slots));
  const args = ['--input', input, '--split-map', map, '--split', 'search', '--out', dir,
    '--champion', key('baseline'), '--challenger', key('better'), '--require-ci', '--min-papers', '2'];
  const result = await run(...args);
  assert.equal(result.code, 0, result.stderr);
  const md = await readFile(join(dir, 'blue-improvement-brief.md'), 'utf8');
  const json = await readFile(join(dir, 'blue-improvement-brief.json'), 'utf8');
  const report = JSON.parse(json);
  const hash = createHash('sha256').update(JSON.stringify(Object.entries(slots).sort())).digest('hex').slice(0, 12);
  assert.deepEqual([report.split, report.splitHash, report.recommendation.factor], ['search', hash, 'model']);
  assert.deepEqual(report.Clean_FPR.map(x => x.flagRate), [0, 0]);
  assert.deepEqual(report.judgments[0].dWR_ci, [.05, .05]);
  assert.equal(report.weaknesses.signals.verifyPassOffRuns, 12);
  assert.equal(report.effects[0].comparisons[0].validRunsCount, 12);
  assert.match(md, new RegExp('search.*' + hash));
  assert.match(md, /95% Bootstrap CI/);
  assert.match(md, /Clean_FPR/);
  assert.doesNotMatch(md + json, forbidden);
  await writeFile(map, JSON.stringify({ ...slots, c: 'blind' }));
  const missing = await run(...args);
  assert.equal(missing.code, 2);
  assert.match(missing.stdout, /무결함 대조군 표본 부족/);
  const optional = await run(...args.filter(arg => arg !== '--require-ci'));
  assert.equal(optional.code, 0, optional.stderr);
});

test('key kinds are gated separately and the printed interval belongs to the deciding metric', async t => {
  const file = join(await temp(t), 'input.json');
  const graded = (model, i, strictRecall, keyKind) => ({ ...row(model, i), archiveId: keyKind + model + i,
    grade: { ...row(model).grade, keyKind, strictRecall, effectivePrecision: keyKind === 'natural-partial' ? null : .9 } });
  await writeFile(file, JSON.stringify([1, 2, 3, 4, 5, 6].flatMap(i => [
    graded('baseline', i, .5, 'synthetic-complete'), graded('better', i, .25, 'synthetic-complete'),
    graded('baseline', i, .5, 'natural-partial'), graded('better', i, .75, 'natural-partial')])));
  const args = ['--input', file, '--champion', key('baseline'), '--challenger', key('better')];
  const synthetic = await run(...args), natural = await run(...args, '--key-kind', 'natural-partial');
  assert.equal(synthetic.code, 3, synthetic.stderr);
  assert.match(synthetic.stdout, /Δ엄격 재현율 \[-0\.25, -0\.25\]/);
  assert.equal(natural.code, 0, natural.stderr);
  assert.match(natural.stdout, /Δ엄격 재현율 \[0\.25, 0\.25\]/);
  assert.match(natural.stdout, /PROMOTE · 자연 재현율 개선 \(탐색\) \(k=6\)/);
});

test('invalid arguments and missing configurations return 1', async t => {
  const file = join(await temp(t), 'input.json');
  await writeFile(file, JSON.stringify([row('baseline')]));
  for (const args of [[], ['--input', file, '--url', 'unused'], ['--input', file, '--min-strata', '0'],
    ['--input', file, '--min-papers', '1.2'], ['--input', file, '--min-papers', '0'],
    ['--input', file, '--key-kind', 'mixed'], ['--input', file, '--split-map', file], ['--input', file, '--split', 'val'],
    ['--input', file, '--split-map', file, '--split', 'all'],
    ['--input', file, '--champion', 'missing'], ['--input', file, '--challenger', 'missing'],
    ['--input', file, '--champion', key('baseline'), '--challenger', 'missing']]) {
    const result = await run(...args);
    assert.equal(result.code, 1);
    assert.ok(result.stderr);
  }
});
