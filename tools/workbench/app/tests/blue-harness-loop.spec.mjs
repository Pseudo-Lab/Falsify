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
  const items = Object.keys(scores).flatMap(model => [1, 2, 3].map(i => row(model, i)));
  await writeFile(file, JSON.stringify({ items }));
  for (const [model, expected, code, ...options] of [
    ['better', 'PROMOTE', 0], ['same', 'HOLD', 2], ['worse', 'REJECT', 3],
    ['better', 'HOLD', 2, '--min-strata', '4'], ['legacy', 'HOLD', 2, '--require-engine-version'],
  ]) {
    const result = await run('--input', file, '--champion', key('baseline'), '--challenger', key(model), ...options);
    assert.equal(result.code, code, result.stderr);
    assert.match(result.stdout, /^# BLUE 개선 브리프/);
    assert.doesNotMatch(result.stdout, forbidden);
    assert.ok(result.stdout.trim().split('\n').at(-1).startsWith(expected));
  }
});

test('invalid arguments and missing configurations return 1', async t => {
  const file = join(await temp(t), 'input.json');
  await writeFile(file, JSON.stringify([row('baseline')]));
  for (const args of [[], ['--input', file, '--url', 'unused'], ['--input', file, '--min-strata', '0'],
    ['--input', file, '--champion', 'missing'], ['--input', file, '--challenger', 'missing'],
    ['--input', file, '--champion', key('baseline'), '--challenger', 'missing']]) {
    const result = await run(...args);
    assert.equal(result.code, 1);
    assert.ok(result.stderr);
  }
});
