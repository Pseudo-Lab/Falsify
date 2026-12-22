import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import prompts from '../dist/prompt-instructions.js';

const cli = name => fileURLToPath(new URL('../../scripts/blue-' + name + '.mjs', import.meta.url));
const exec = promisify(execFile);
const pdf = Buffer.from([37, 80, 68, 70, 0, 255]), sha256 = 'a'.repeat(64);
const key = { defects: [{ defectId: 'private' }] };
const read = async path => JSON.parse(await readFile(path, 'utf8'));

function snapshot(id) {
  if (['interrupted', 'failed', 'cancelled'].includes(id)) return { state: id };
  const bad = {
    partial: { partial: true }, noList: { findings: null }, abstain: { status: 'abstain' },
    coverage: { coverage: { complete: false } }, batch: { coverage: { batchStatuses: ['ok', 'error'] } },
    rejected: { coverage: { resultCoverage: { rejectedItems: [{ code: 'model_refusal' }] } } },
  };
  return { state: 'completed', result: { findings: [], status: 'ok', ...bad[id] } };
}

async function mock(t) {
  const jobs = new Map(), grades = [], uploads = [], owners = [];
  let queued = true;
  const server = createServer(async (req, res) => {
    const reply = data => res.end(JSON.stringify(data));
    const chunks = [];
    for await (const part of req) chunks.push(part);
    const bytes = Buffer.concat(chunks), url = new URL(req.url, 'http://localhost');
    assert.equal(req.headers['x-falsify-service-token'], 'local-only');
    owners.push(req.headers['x-falsify-owner-id']);
    if (req.method === 'GET') {
      assert.match(url.pathname, /^\/internal\/v1\/jobs\//);
      const job = jobs.get(url.pathname.split('/').at(-1));
      if (queued) { queued = false; return reply({ state: 'running' }); }
      return reply(snapshot(job.uploadId));
    }
    assert.equal(req.method, 'POST');
    assert.equal(req.headers['content-length'], String(bytes.length));
    if (url.pathname === '/internal/v1/uploads') {
      assert.deepEqual(bytes, pdf);
      assert.equal(url.searchParams.get('mime'), 'application/pdf');
      const name = url.searchParams.get('name');
      assert.ok(req.url.includes('name=' + encodeURIComponent(name)));
      const id = name.split(' ')[0];
      uploads.push(id);
      return reply({ upload: { id, sha256 } });
    }
    assert.equal(req.headers['content-type'], 'application/json');
    const data = JSON.parse(bytes);
    if (url.pathname === '/internal/v1/jobs') {
      assert.match(data.jobId, /^[a-f0-9-]{36}$/);
      assert.equal(data.idempotencyKey, data.jobId);
      assert.match(data.requestHash, /^[a-f0-9]{64}$/);
      assert.equal(data.ownerId, owners.at(-1));
      assert.equal(data.role, 'blue');
      assert.equal(data.model, 'test');
      assert.equal(data.effort, 'high');
      assert.equal('maxCalls' in data, false);
      jobs.set(data.jobId, data);
      return reply({ state: 'queued' });
    }
    assert.equal(url.pathname, '/internal/v1/grade');
    const id = jobs.get(data.jobId).uploadId;
    grades.push(id);
    const clean = id === 'clean';
    assert.deepEqual(data, { jobId: data.jobId, callerOwnerId: owners.at(-1), fileHash: sha256,
      answerKey: clean ? { cleanControl: true, defects: [] } : key });
    if (id === 'unprocessable') {
      res.statusCode = 422;
      return reply({ error: { code: 'not_scoreable' } });
    }
    if (id === 'missing') return reply({});
    return reply({ archiveRun: { archiveId: data.jobId, paperSlot: 'slot-' + id, model: 'test', promptLabel: 'P0',
      grade: clean ? { cleanControl: true, cleanFlagCount: 2 } : { weightedRecall: .5, effectivePrecision: .8 } } });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  return { jobs, grades, uploads, owners, url: 'http://127.0.0.1:' + server.address().port };
}

async function fixture(t, ids) {
  const dir = await mkdtemp(join(tmpdir(), 'blue-eval-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const server = await mock(t);
  const papers = ids.map(paperId => ({ paperId, pdfPath: paperId + ' 논문.pdf', split: paperId === 'blind' ? 'blind' : 'search',
    ...(paperId === 'clean' ? { cleanControl: true } : { answerKeyPath: 'key.json' }) }));
  for (const p of papers) await writeFile(join(dir, p.pdfPath), pdf);
  await writeFile(join(dir, 'key.json'), JSON.stringify(key));
  const manifest = join(dir, 'suite.json'), out = join(dir, 'out.json'), map = join(dir, 'map.json');
  await writeFile(manifest, JSON.stringify({ suite: 'offline', papers }));
  const run = (split, prompt, ...flags) => exec(process.execPath, [cli('eval-bench'), '--manifest', manifest, '--split', split,
    '--model', 'test', '--effort', 'high', '--prompt', prompt, '--runtime-url', server.url, '--token-env', 'BENCH_TOKEN',
    '--out', out, '--split-map-out', map, ...flags], { env: { ...process.env, BENCH_TOKEN: 'local-only' } });
  return { dir, out, map, run, ...server };
}

test('OCI job and grade failures stay separate, successful archives feed the split harness', async t => {
  const states = ['interrupted', 'cancelled', 'failed'];
  const incomplete = ['partial', 'noList', 'abstain', 'coverage', 'batch', 'rejected'];
  const f = await fixture(t, [...states, ...incomplete, 'unprocessable', 'missing', 'clean', 'normal', 'blind']);
  await f.run('all', 'p2', '--two-pass', '--visual', '--oracle', '--team-up', '--code-verify', '--no-evidence', '--max-calls', '512');
  const report = await read(f.out);
  assert.deepEqual([report.suite, report.split, report.items.length], ['offline', 'all', 3]);
  assert.deepEqual(f.grades, ['unprocessable', 'missing', 'clean', 'normal', 'blind']);
  assert.deepEqual(report.errors, [
    ...states.map(paperId => ({ paperId, stage: 'job', code: paperId })),
    ...incomplete.map(paperId => ({ paperId, stage: 'job', code: 'not_scoreable' })),
    { paperId: 'unprocessable', stage: 'grade', code: 'not_scoreable', status: 422 },
    { paperId: 'missing', stage: 'grade', code: 'missing_archive_run', status: 200 },
  ]);
  assert.ok(f.owners.every(x => x === 'atl:bench-eval'));
  for (const job of f.jobs.values()) {
    assert.deepEqual([job.teamUp, job.codeVerify], [true, true]);
    assert.deepEqual(job.budget, { maxCalls: 512 });
    assert.equal(job.prompt, prompts.PRESETS.blue[1].prompt);
    assert.deepEqual([job.twoPass, job.useVisual, job.externalOracle, job.useEvidence], [true, true, true, false]);
  }
  assert.deepEqual(report.splitMap, { 'slot-clean': 'search', 'slot-normal': 'search', 'slot-blind': 'blind' });
  assert.deepEqual(await read(f.map), report.splitMap);
  const { stdout } = await exec(process.execPath, [cli('harness-loop'), '--input', f.out, '--split-map', f.map, '--split', 'search']);
  assert.match(stdout, /채점 1회/);
  assert.match(stdout, /Clean_FPR\s+- .*1\/1/);
  assert.doesNotMatch(stdout, /local-only|private|slot-|paperSlot|archiveId/);
});

test('runner selects papers before upload and loads preset or UTF-8 file prompts', async t => {
  const f = await fixture(t, ['normal', 'blind']);
  const file = join(f.dir, 'prompt.txt');
  await writeFile(file, '테스트');
  for (const prompt of ['p0', file]) await f.run('blind', prompt, '--owner-id', 'atl:team.2');
  assert.deepEqual(f.uploads, ['blind', 'blind']);
  assert.ok(f.owners.every(x => x === 'atl:team.2'));
  const [preset, custom] = [...f.jobs.values()];
  assert.equal(preset.prompt, prompts.PRESETS.blue[0].prompt);
  assert.equal(custom.prompt, '테스트');
  assert.deepEqual([custom.twoPass, custom.useVisual, custom.externalOracle, custom.useEvidence], [false, false, false, true]);
  assert.equal('teamUp' in custom || 'codeVerify' in custom, false);
  assert.equal(custom.budget.maxCalls, 12);
});

test('invalid owners, splits and budgets fail before upload', async t => {
  const f = await fixture(t, ['normal']);
  for (const value of ['pub:open', 'atl:space here', 'atl:' + 'x'.repeat(125)])
    await assert.rejects(f.run('all', 'p0', '--owner-id', value), /Invalid --owner-id/);
  for (const value of ['0', '3.5', '513']) await assert.rejects(f.run('all', 'p0', '--max-calls', value), /1\.\.512/);
  await assert.rejects(f.run('test', 'p0'), /Invalid --split/);
  assert.deepEqual(f.uploads, []);
});
