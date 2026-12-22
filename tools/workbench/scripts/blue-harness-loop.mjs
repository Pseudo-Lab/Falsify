#!/usr/bin/env node
// Generate an aggregate BLUE brief, optionally gating one challenger against an explicit champion.
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { parseArgs } from 'node:util';

const analytics = createRequire(import.meta.url)('../app/dist/w8-doe-analytics.js');
const exitCodes = { PROMOTE: 0, HOLD: 2, REJECT: 3 };

function options() {
  const string = { type: 'string' };
  const { values: args } = parseArgs({ options: {
    input: string, url: string, out: string, champion: string, challenger: string,
    'min-strata': { type: 'string', default: '3' }, 'require-engine-version': { type: 'boolean' },
  } });
  if (Object.values(args).includes('')) throw Error('Expected a non-empty option value');
  if (Boolean(args.input) === Boolean(args.url)) throw Error('Specify either --input <file> or --url <endpoint>');
  if (args.challenger && (!args.champion || args.champion === args.challenger))
    throw Error('--challenger requires a distinct --champion');
  const minStrata = Number(args['min-strata']);
  if (!Number.isSafeInteger(minStrata) || minStrata < 1) throw Error('--min-strata must be a positive integer');
  return { ...args, minStrata, requireEngineVersion: args['require-engine-version'] };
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

function buildReport(runs, args) {
  const configs = analytics.aggregateConfigs(runs);
  const ranked = analytics.rankAndJudge(configs, runs, args.champion, args);
  const champion = ranked.leaderboard.find(c => c.configKey === ranked.championKey);
  if (!champion) throw Error('Champion configuration missing from archive');
  const effects = analytics.pooledMainEffects(runs);
  const weaknesses = analytics.analyzeWeaknesses(runs);
  const models = ranked.leaderboard.map(c => c.model);
  const recommendation = analytics.recommendSingleFactorAb(champion, effects, weaknesses, models);
  return { ...ranked, weaknesses, effects, recommendation };
}

async function output(report, dir) {
  const markdown = analytics.formatImprovementBrief(report);
  if (!dir) return console.log(markdown);
  await mkdir(dir, { recursive: true });
  const file = join(dir, 'blue-improvement-brief');
  const json = JSON.stringify(report, null, 2).replace(/job_id|paper_hash|prompt_hash|harness_hash|defectId|answerKey|week/gi, '…');
  await writeFile(file + '.md', markdown + '\n');
  await writeFile(file + '.json', json + '\n');
}

async function main() {
  const args = options();
  const runs = args.url ? await fetchArchive(args.url) : itemsOf(JSON.parse(await readFile(args.input, 'utf8')));
  const report = buildReport(runs, args);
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
