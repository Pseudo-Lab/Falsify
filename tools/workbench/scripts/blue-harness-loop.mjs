#!/usr/bin/env node
// Generate an aggregate BLUE brief, optionally gating one challenger against an explicit champion.
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { createHash } from 'node:crypto';

const analytics = createRequire(import.meta.url)('../app/dist/w8-doe-analytics.js');
const exitCodes = { PROMOTE: 0, HOLD: 2, REJECT: 3 };

function options() {
  const string = { type: 'string' };
  const { values: args } = parseArgs({ options: {
    input: string, url: string, out: string, champion: string, challenger: string,
    'min-papers': string, 'require-ci': { type: 'boolean' }, 'split-map': string, split: string,
    'min-strata': { type: 'string', default: '6' }, 'require-engine-version': { type: 'boolean' },
    'key-kind': { type: 'string', default: 'synthetic-complete' },
  } });
  if (Object.values(args).includes('')) throw Error('Expected a non-empty option value');
  if (Boolean(args.input) === Boolean(args.url)) throw Error('Specify either --input <file> or --url <endpoint>');
  if (args.challenger && (!args.champion || args.champion === args.challenger))
    throw Error('--challenger requires a distinct --champion');
  if (Boolean(args.split) !== Boolean(args['split-map']) || (args.split && !['search', 'val', 'blind'].includes(args.split)))
    throw Error('Specify --split-map <file> together with --split search|val|blind');
  if (!['synthetic-complete', 'natural-partial'].includes(args['key-kind']))
    throw Error('--key-kind must be synthetic-complete or natural-partial');
  function minimum(key) {
    const n = Number(args[key]);
    if (!Number.isSafeInteger(n) || n < 1) throw Error('--' + key + ' must be a positive integer');
    return n;
  }
  return { ...args, minStrata: minimum('min-strata'), minPapers: args['min-papers'] && minimum('min-papers'),
    requireCi: args['require-ci'], requireCleanControl: args['require-ci'],
    requireEngineVersion: args['require-engine-version'], keyKind: args['key-kind'] };
}

function itemsOf(page) {
  const items = Array.isArray(page) ? page : page.items;
  if (!Array.isArray(items)) throw Error('Expected archive items');
  return items;
}

async function fetchArchive(endpoint) {
  const url = new URL(endpoint), runs = [], cursors = new Set();
  while (true) {
    const response = await fetch(url);
    if (!response.ok) throw Error('Archive HTTP ' + response.status);
    const page = await response.json();
    runs.push(...itemsOf(page));
    if (page.nextBefore == null) return runs;
    const cursor = String(page.nextBefore);
    if (cursors.has(cursor)) throw Error('Archive repeated a pagination cursor');
    cursors.add(cursor);
    url.searchParams.set('before', cursor);
  }
}

async function buildReport(runs, args) {
  const split = args.split ?? null;
  let splitHash = null;
  if (split) {
    const map = JSON.parse(await readFile(args['split-map'], 'utf8'));
    runs = runs.filter(r => r.paperSlot != null && map[r.paperSlot] === split);
    const entries = Object.entries(map).sort(([a], [b]) => a.localeCompare(b));
    splitHash = createHash('sha256').update(JSON.stringify(entries)).digest('hex').slice(0, 12);
  }
  runs = analytics.filterByKeyKind(runs, args.keyKind);
  const configs = analytics.aggregateConfigs(runs);
  const ranked = analytics.rankAndJudge(configs, runs, args.champion, args);
  const champion = ranked.leaderboard.find(c => c.configKey === ranked.championKey);
  if (!champion) throw Error('Champion configuration missing from archive');
  const effects = analytics.pooledMainEffects(runs);
  const weaknesses = analytics.analyzeWeaknesses(runs);
  const models = ranked.leaderboard.map(c => c.model);
  const recommendation = analytics.recommendSingleFactorAb(champion, effects, weaknesses, models);
  const Clean_FPR = configs.map(({ label, cleanControl }) => ({ label, ...cleanControl }));
  return { split, splitHash, Clean_FPR, ...ranked, weaknesses, effects, recommendation };
}

async function output(report, dir) {
  const privateFields = /job_id|paper_hash|prompt_hash|harness_hash|defectId|answerKey|week|paperSlot|archiveId/gi;
  const ci = xs => xs ? '[' + xs.join(', ') + ']' : '—';
  const markdown = [analytics.formatImprovementBrief(report),
    '## split ' + (report.split ?? 'all') + ' · splitHash ' + (report.splitHash ?? '—'),
    '## Clean_FPR', ...report.Clean_FPR.map(c => `- ${c.label} · ${c.flaggedRuns}/${c.n} · ${c.flagRate ?? '—'}`),
    '## 95% Bootstrap CI', ...report.judgments.flatMap((j, i) => j.verdict === 'CHAMPION' ? [] :
      [`- ${report.leaderboard[i].label} · ${j.metricUsed === 'strictRecall' ? 'Δ엄격 재현율 ' + ci(j.dSR_ci) : 'Δ재현율 ' + ci(j.dWR_ci)} · Δ정밀도 ${ci(j.dPrec_ci)} · ΔClean_FPR ${j.dCleanFpr ?? '—'} (k=${j.cleanK})`]),
  ].join('\n').replace(privateFields, '…');
  if (!dir) return console.log(markdown);
  await mkdir(dir, { recursive: true });
  const file = join(dir, 'blue-improvement-brief');
  const json = JSON.stringify(report, null, 2).replace(privateFields, '…');
  await writeFile(file + '.md', markdown + '\n');
  await writeFile(file + '.json', json + '\n');
}

async function main() {
  const args = options();
  const runs = args.url ? await fetchArchive(args.url) : itemsOf(JSON.parse(await readFile(args.input, 'utf8')));
  const report = await buildReport(runs, args);
  const judgment = report.judgments.find(j => j.configKey === args.challenger);
  if (args.challenger && !judgment) throw Error('Challenger configuration missing from archive');
  await output(report, args.out);
  if (judgment) {
    console.log(judgment.verdict + ' · ' + judgment.reason + ' (k=' + judgment.k + ')');
    process.exitCode = exitCodes[judgment.verdict];
  }
}

main().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
