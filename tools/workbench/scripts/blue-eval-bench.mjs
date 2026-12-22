#!/usr/bin/env node
// Run a public BLUE manifest against an OCI runtime. Paper paths are relative to the manifest.
import { createHash, randomUUID } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { basename, dirname, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import prompts from '../app/dist/prompt-instructions.js';

const readJson = async path => JSON.parse(await readFile(path, 'utf8'));
const save = (path, data) => writeFile(path, JSON.stringify(data, null, 2) + '\n');

function options() {
  const required = ['manifest', 'split', 'model', 'effort', 'prompt', 'runtime-url', 'token-env', 'out'];
  const strings = [...required, 'max-calls', 'owner-id', 'split-map-out'];
  const flags = ['two-pass', 'visual', 'oracle', 'no-evidence', 'team-up', 'code-verify'];
  const { values: args } = parseArgs({ options: Object.fromEntries([
    ...strings.map(k => [k, { type: 'string' }]), ...flags.map(k => [k, { type: 'boolean' }]),
  ]) });
  for (const key of required) if (!args[key]) throw Error('Missing --' + key);
  if (!['search', 'val', 'blind', 'all'].includes(args.split)) throw Error('Invalid --split');
  const ownerId = args['owner-id'] ?? 'atl:bench-eval', maxCalls = Number(args['max-calls'] ?? 12);
  if (!/^atl:[A-Za-z0-9:_.-]{1,124}$/.test(ownerId)) throw Error('Invalid --owner-id');
  if (!Number.isInteger(maxCalls) || maxCalls < 1 || maxCalls > 512) throw Error('--max-calls must be an integer 1..512');
  const token = process.env[args['token-env']];
  if (!token) throw Error('Missing service token in ' + args['token-env']);
  return { ...args, ownerId, token, maxCalls };
}

function runtime(args) {
  return async (path, payload, signal) => {
    const headers = { 'X-Falsify-Service-Token': args.token, 'X-Falsify-Owner-Id': args.ownerId };
    const pdf = Buffer.isBuffer(payload), body = pdf ? payload : JSON.stringify(payload);
    if (body) {
      headers['Content-Type'] = pdf ? 'application/pdf' : 'application/json';
      headers['Content-Length'] = String(Buffer.byteLength(body));
    }
    const url = new URL('/internal/v1/' + path, args['runtime-url']);
    const res = await fetch(url, { method: body ? 'POST' : 'GET', headers, body, signal, redirect: 'error' });
    const data = await res.json().catch(() => null);
    if (!res.ok || !data || data.error) throw Object.assign(Error(), { code: data?.error?.code ?? 'invalid_response', status: res.status });
    if (path === 'grade' && !data.archiveRun) throw Object.assign(Error(), { code: 'missing_archive_run', status: res.status });
    return data;
  };
}

function scoreable(result) {
  const coverage = result?.coverage;
  return Array.isArray(result?.findings) && !result.partial && (!result.status || result.status === 'ok')
    && coverage?.complete !== false && (coverage?.batchStatuses || []).every(s => s === 'ok')
    && !(coverage?.resultCoverage?.rejectedItems || []).some(r => ['model_abstain', 'model_refusal'].includes(r.code));
}

async function poll(request, jobId) {
  const signal = AbortSignal.timeout(60 * 60 * 1000);
  while (true) {
    const { state, result } = await request('jobs/' + jobId, undefined, signal);
    if (state === 'completed') return scoreable(result) ? null : 'not_scoreable';
    if (['failed', 'cancelled', 'interrupted'].includes(state)) return state;
    await sleep(1000);
  }
}

async function evaluate(paper, dir, request, config, report) {
  const paperId = paper.paperId ?? paper.id, { ownerId } = config;
  let stage = 'upload';
  try {
    const pdf = resolve(dir, paper.pdfPath), name = encodeURIComponent(basename(pdf));
    const { upload } = await request('uploads?name=' + name + '&mime=application/pdf', await readFile(pdf));
    stage = 'job';
    const jobId = randomUUID(), job = { ...config, jobId, idempotencyKey: jobId, uploadId: upload.id };
    const requestHash = createHash('sha256').update(JSON.stringify(job)).digest('hex');
    await request('jobs', { ...job, requestHash });
    const code = await poll(request, jobId);
    if (code) return report.errors.push({ paperId, stage, code });
    stage = 'grade';
    const answerKey = paper.cleanControl === true ? { cleanControl: true, defects: [] } : await readJson(resolve(dir, paper.answerKeyPath));
    const { archiveRun } = await request('grade', { answerKey, jobId, fileHash: upload.sha256, callerOwnerId: ownerId });
    report.items.push(archiveRun);
    report.splitMap[archiveRun.paperSlot] = paper.split;
  } catch (error) {
    const code = error.name === 'TimeoutError' ? 'timeout' : error.code ?? error.cause?.code ?? error.name;
    const failure = { paperId, stage, code };
    if (stage === 'grade' || error.status) failure.status = error.status ?? null;
    report.errors.push(failure);
  }
}

async function main() {
  const args = options(), { split, ownerId, model, effort, maxCalls } = args;
  const { suite, papers } = await readJson(args.manifest);
  const preset = prompts.PRESETS.blue.find(p => p.tier.toLowerCase() === args.prompt);
  const prompt = preset?.prompt ?? await readFile(args.prompt, 'utf8');
  const config = { ownerId, role: 'blue', model, effort, prompt, budget: { maxCalls }, useEvidence: !args['no-evidence'],
    twoPass: !!args['two-pass'], useVisual: !!args.visual, externalOracle: !!args.oracle };
  if (args['team-up']) config.teamUp = true;
  if (args['code-verify']) config.codeVerify = true;
  const request = runtime(args), report = { suite, split, items: [], splitMap: {}, errors: [] };
  for (const paper of papers) {
    if (split === 'all' || paper.split === split) await evaluate(paper, dirname(args.manifest), request, config, report);
  }
  await save(args.out, report);
  if (args['split-map-out']) await save(args['split-map-out'], report.splitMap);
}

main().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
