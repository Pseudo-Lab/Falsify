import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const analytics = require('../dist/w8-doe-analytics.js');
const { mount } = require('../dist/w8-doe-analytics-ui.js');

class Element extends EventTarget {
  constructor(tag) {
    super();
    Object.assign(this, { tag, attrs: {}, children: [], value: '', checked: false });
  }
  setAttribute(k, v) { this.attrs[k] = String(v); }
  get textContent() { return this.children.map(c => typeof c === 'string' ? c : c.textContent).join(''); }
  set textContent(v) { this.replaceChildren(String(v)); }
  append(...nodes) { this.children.push(...nodes); }
  replaceChildren(...nodes) { this.children = nodes; }
  fire(type, key) { this.dispatchEvent(Object.assign(new Event(type, { cancelable: true }), { key })); }
  click() { if (!this.disabled) this.fire('click'); }
  all(tag) {
    return [this, ...this.children.filter(c => c instanceof Element).flatMap(c => c.all())].filter(n => !tag || n.tag === tag);
  }
}

function view(request, clipboard) {
  const host = new Element('div'), calls = [], downloads = [], applied = [];
  const doc = {
    createElement: tag => new Element(tag),
    createElementNS(ns, tag) {
      assert.equal(ns, 'http://www.w3.org/2000/svg');
      return new Element(tag);
    },
  };
  const api = mount(host, { doc, root: { navigator: { clipboard } }, analytics, aiBase: 'https://ai.test',
    team: { aiRequest(...args) { calls.push(args); return request(calls.length); } },
    getAvailableModels: () => ['alpha', 'beta'], onApplyAb: ab => applied.push(ab),
    downloadJson: (...args) => downloads.push(args),
  });
  const get = key => host.all().find(n => n.id === 'w8-an-' + key);
  const rows = key => get(key).all('tbody')[0].children;
  return { ...api, host, calls, get, rows, downloads, doc, applied };
}

function run(i, overrides) {
  return { archiveId: String(i), completedAt: '2026-10-12T12:00:00Z', model: 'alpha', effort: 'high',
    paperSlot: 'p_' + (i % 3), promptSlot: 'pr_1', promptLabel: 'P0', twoPassReq: false, useVisualReq: false,
    externalOracleReq: false, durationSec: 10, usage: { inputTokens: 700, outputTokens: 100 },
    findingCount: 2, grade: null, ...overrides };
}
const page = (items, nextBefore = null) => ({ items, nextBefore });

test('history identifies requested team and verification options', async () => {
  const t = view(() => page([run(1, { teamUpReq: true, codeVerifyReq: true })]));
  await t.load();
  assert.match(t.rows('history')[0].textContent, /T · C/);
});

test('clean runs appear in history and backup while normal KPIs, plots and diagnostics stay unchanged', async () => {
  const clean = { cleanControl: true, cleanFlagCount: 3, weightedRecall: 1, effectivePrecision: 1, unmatched: 8 };
  const items = [...sample(), run(8, { grade: clean, model: 'control', paperSlot: 'new' }),
    run(9, { grade: clean, durationSec: 999, usage: { inputTokens: 9999 } })];
  const t = view(() => page(items));
  await t.load();
  assert.deepEqual(t.get('kpis').children.map(n => n.textContent), ['총 누적 실행8', '채점 완료6', '고유 설정3', '고유 논문 슬롯3']);
  assert.match(t.get('inspector').textContent, /채점 3\/4.*중앙 소요 10초.*평균 토큰 800/);
  assert.equal(t.host.all('circle').length, 4);
  assert.match(t.get('weaknesses').textContent, /미매칭 5\+ 0/);
  assert.match(t.rows('history').at(-1).textContent, /무결함 대조 \(지적 3\)/);
  t.get('filter-graded').checked = true;
  t.get('filter-graded').fire('change');
  assert.equal(t.rows('history').length, 6);
  t.get('download-json').click();
  assert.deepEqual(t.downloads[0][1].items, items);
});

test('full archive follows encoded cursors beyond 1,000 rows, deduplicates boundaries and caches until refresh', async () => {
  const t = view(i => page(Array.from({ length: 100 }, (_, j) => run((i - 1) * 99 + j)), i < 11 ? 'time|' + i : null));
  await t.load(false);
  await t.load(false);
  assert.equal(t.calls.length, 11);
  assert.deepEqual(t.calls[0], ['https://ai.test', '/v1/ai/archive?limit=100', { auth: false }]);
  assert.equal(t.calls[10][1], '/v1/ai/archive?limit=100&before=time%7C10');
  assert.equal(t.rows('history').length, 1090);
  t.get('refresh').click();
  await t.load(false);
  assert.equal(t.calls.length, 12);
  assert.equal(t.rows('history').length, 100);
});

test('a cursor cycle stops with a status and keeps unique rows', async () => {
  const t = view(i => page([run(i)], i % 2 ? 'A' : 'B'));
  await t.load();
  assert.equal(t.calls.length, 3);
  assert.match(t.get('status').textContent, /커서.*반복/);
  assert.equal(t.rows('history').length, 3);
});

test('late pages cannot overwrite a newer load or repopulate a destroyed view', async () => {
  const slow = Promise.withResolvers(), last = Promise.withResolvers();
  const t = view(i => [slow.promise, page([]), last.promise][i - 1]);
  const stale = t.load();
  await t.refresh();
  slow.resolve(page([run(1)], 'older'));
  await stale;
  assert.equal(t.calls.length, 2);
  assert.equal(t.get('status').textContent, '아직 누적된 BLUE 실행 이력이 없습니다.');
  const active = t.refresh();
  t.destroy();
  last.resolve(page([run(2)], 'old'));
  await active;
  assert.equal(t.host.children.length, 0);
  assert.equal(t.calls.length, 3);
});

test('network errors allow retry and do not expose response details', async () => {
  const t = view(async i => {
    if (i === 1) throw Error('PRIVATE');
    return page([run(0)]);
  });
  await t.load();
  assert.match(t.get('status').textContent, /새로고침/);
  assert.doesNotMatch(t.host.textContent, /PRIVATE/);
  await t.load();
  assert.equal(t.rows('history').length, 1);
});

test('47 ungraded runs retain both callouts, every config, counts, history, filter and unfiltered JSON backup', async () => {
  const items = Array.from({ length: 47 }, (_, i) => run(i, { model: i < 2 ? 'beta' : 'alpha', findingCount: i < 2 ? i : 3 }));
  const t = view(() => page(items));
  await t.load();
  assert.deepEqual(t.get('kpis').children.map(n => n.textContent), ['총 누적 실행47', '채점 완료0', '고유 설정2', '고유 논문 슬롯3']);
  for (const chart of ['scatter-quality', 'scatter-efficiency']) assert.match(t.get(chart).textContent, /채점 완료 이력.*Confluence.*재채점/);
  assert.equal(t.host.all('svg').length, 0);
  const summary = t.rows('leaderboard');
  assert.equal(summary.length, 2);
  assert.deepEqual(summary[0].children.slice(1).map(n => n.textContent), ['45', '0', '10초', '800', '3']);
  assert.equal(summary[1].children.at(-1).textContent, '0.5');
  assert.equal(t.rows('history').length, 47);
  const scroll = t.get('history').all('div').find(n => n.attrs.role === 'region');
  assert.equal(scroll.tabIndex, 0);
  assert.equal(scroll.attrs['aria-label'], '누적 실행 이력 표');
  assert.equal(t.get('copy-brief').disabled, true);
  assert.equal(t.get('apply-ab').disabled, true);
  t.get('filter-model').value = 'beta';
  t.get('filter-model').fire('change');
  assert.equal(t.rows('history').length, 2);
  t.get('download-json').click();
  const [doc, backup, name] = t.downloads[0];
  assert.equal(doc, t.doc);
  assert.equal(name, 'falsify-blue-archive.json');
  assert.equal(backup.count, 47);
  assert.equal(new Date(backup.exportedAt).toISOString(), backup.exportedAt);
  assert.deepEqual(backup.items, items);
});

function sample() {
  const grade = { weightedRecall: 0.8, effectivePrecision: 0.7, unmatched: 2,
    byType: { math: { n: 4, detected: 2, partial: 1, weightedScore: 2.5 } } };
  return [0, 1, 2].flatMap(i => [run(i, { grade }), run(i + 3, { model: 'beta', durationSec: 5,
    usage: { inputTokens: 1000 }, observed: { verifyPassApplied: false },
    grade: { ...grade, weightedRecall: 0.6, effectivePrecision: 0.9 } })])
    .concat(run(6, { grade: { ...grade, incomplete: true } }), run(7, { model: 'other' }));
}

test('both plots share inspection, keyboard selection and a live cost frontier', async () => {
  const t = view(() => page(sample()));
  await t.load();
  assert.equal(t.host.all('svg').length, 2);
  for (const svg of t.host.all('svg')) {
    assert.equal(svg.attrs.viewBox, '0 0 460 280');
    assert.equal(svg.attrs.role, 'img');
    assert.match(svg.attrs['aria-label'], /가중 재현율/);
    assert.equal(svg.all('polyline')[0].attrs.class, 'w8-an-frontier');
    assert.equal(svg.all('polyline')[0].attrs.points.split(' ').length, 2);
    assert.equal(svg.all('circle').length, 2);
    for (const { attrs } of svg.all('circle')) {
      assert.equal(attrs.role, 'button');
      assert.equal(attrs.tabindex, '0');
      assert.ok(+attrs.r >= 4.5 && +attrs.r <= 9);
      assert.match(attrs['aria-label'], /정밀도/);
      assert.ok(Number.isFinite(+attrs.cx) && Number.isFinite(+attrs.cy));
    }
  }
  const [a, b] = t.get('scatter-quality').all('circle');
  assert.ok(+a.attrs.cx < +b.attrs.cx);
  assert.match(a.attrs.class, /is-champion/);
  b.fire('focus');
  assert.match(t.get('inspector').textContent, /beta.*REJECT/);
  assert.equal(t.host.all('circle').filter(n => n.attrs.class.includes('is-selected')).length, 2);
  a.click();
  assert.match(t.get('inspector').textContent, /alpha.*CHAMPION/);
  b.fire('keydown', 'Enter');
  assert.match(t.get('inspector').textContent, /beta/);
  a.fire('keydown', ' ');
  assert.match(t.get('inspector').textContent, /alpha/);
  t.get('eff-tokens').click();
  assert.match(t.get('scatter-efficiency').textContent, /평균 토큰/);
  assert.equal(t.get('scatter-efficiency').all('polyline')[0].attrs.points.split(' ').length, 1);
  assert.equal(t.get('eff-tokens').attrs['aria-pressed'], 'true');
  t.get('eff-time').click();
  assert.match(t.get('scatter-efficiency').textContent, /중앙 소요시간/);
});

test('switching Champion updates paired comparisons, markers, brief and A/B. Filters exclude incomplete grades', async () => {
  let brief;
  const t = view(() => page(sample()), { writeText(text) { brief = text; } });
  await t.load();
  assert.match(t.get('weaknesses').textContent, /시각 생략 0.*오라클 불일치 0.*검증 미적용 3.*미매칭 5\+ 0/);
  assert.deepEqual(t.rows('weaknesses')[0].children.map(n => n.textContent), ['math', '24', '12', '6', '6', '25.0%', '62.5%']);
  assert.deepEqual(t.rows('effects')[0].children.slice(0, 5).map(n => n.textContent), ['model', 'alpha → beta', '3', '6', '-20.0%p']);
  const challenger = t.rows('leaderboard')[1];
  assert.equal(challenger.children[6].textContent, '3');
  assert.match(challenger.textContent, /-20.0%p.*REJECT/);
  t.get('apply-ab').click();
  assert.deepEqual(t.applied[0].models, ['alpha', 'beta']);
  challenger.all('button')[0].click();
  assert.match(t.rows('leaderboard')[1].textContent, /beta.*CHAMPION/);
  assert.match(t.rows('leaderboard')[0].textContent, /\+20.0%p.*REJECT/);
  for (const chart of t.host.all('svg')) {
    const champion = chart.all('circle').find(c => c.attrs.class.includes('is-champion'));
    assert.match(champion.attrs['data-config-key'], /beta/);
  }
  t.get('copy-brief').click();
  await Promise.resolve();
  assert.match(brief, /기준 설정 · beta/);
  assert.match(t.get('actions').textContent, /클립보드에 복사했어요/);
  t.get('apply-ab').click();
  assert.deepEqual(t.applied[1].models, ['beta', 'alpha']);
  assert.equal(t.applied[1].consent, false);
  t.get('filter-graded').checked = true;
  t.get('filter-graded').fire('change');
  assert.equal(t.rows('history').length, 6);
  t.get('filter-model').value = 'alpha';
  t.get('filter-model').fire('change');
  assert.equal(t.rows('history').length, 3);
});

test('missing cost and precision do not create fictitious points. Clipboard failure is inline', async () => {
  const t = view(() => page([run(1, { grade: { weightedRecall: 0.75 }, usage: null })]));
  await t.load();
  assert.equal(t.get('scatter-quality').all('circle').length, 0);
  assert.equal(t.get('scatter-efficiency').all('circle').length, 1);
  t.get('eff-tokens').click();
  assert.equal(t.get('scatter-efficiency').all('circle').length, 0);
  t.get('copy-brief').click();
  await Promise.resolve();
  assert.match(t.get('actions').textContent, /클립보드 권한/);
});

test('only public archive metrics, safe DOM, CSS classes and SVG geometry', () => {
  const read = file => readFileSync(new URL('../dist/' + file, import.meta.url), 'utf8');
  const js = read('w8-doe-analytics-ui.js'), css = read('w8-doe.css');
  assert.doesNotMatch(js, /job_id|paper_hash|prompt_hash|harness_hash|owner_id|byDefect|week|filename|findings|instructions/i);
  assert.doesNotMatch(js + css, /innerHTML|outerHTML|insertAdjacentHTML|document\.write|<style|\.style\b|style=|@import|url\(|\b(?:alert|confirm|prompt|setItem)\s*\(/i);
  assert.match(js, /createElementNS\('http:\/\/www.w3.org\/2000\/svg'/);
  for (const name of ['champion', 'promote', 'hold', 'reject']) assert.ok(css.includes('.w8-an-badge-' + name));
  assert.match(css, /@media \(max-width: 640px\)[\s\S]*\.w8-an-plots/);
});

test('leaderboard baseline buttons carry no empty id and name their configuration', async () => {
  const t = view(() => page(sample()));
  await t.load();
  const choose = t.get('leaderboard').all('button').filter(n => n.textContent === '기준 선택');
  assert.ok(choose.length > 1);
  assert.ok(t.host.all('button').every(n => n.id !== ''));
  assert.ok(choose.every(n => !('id' in n)));
  assert.deepEqual(choose.map(n => n.attrs['aria-label']),
    t.get('leaderboard').all('tbody')[0].children.map(row => row.children[0].textContent + ' 기준 선택'));
  assert.equal(new Set(choose.map(n => n.attrs['aria-label'])).size, choose.length);
});
