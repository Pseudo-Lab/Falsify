/* Cumulative BLUE archive analytics. AGPL-3.0-only. */
(function (root, factory) {
  'use strict';
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  root.FalsifyW8DoeAnalytics = api;
})(globalThis, function () {
  'use strict';
  const baseAxes = ['model', 'effort', 'promptSlot', 'twoPassReq', 'useVisualReq', 'externalOracleReq', 'useEvidence', 'maxCalls', 'engineVersion'];
  const baseFields = ['promptLabel', ...baseAxes];
  const axes = [...baseAxes, 'teamUpReq', 'codeVerifyReq'];
  const fields = ['promptLabel', ...axes];
  const metrics = ['weightedRecall', 'strictRecall', 'effectivePrecision', 'unmatched'];
  const finite = Number.isFinite;
  const normalizeRun = r => ({ ...r, teamUpReq: Boolean(r.teamUpReq), codeVerifyReq: Boolean(r.codeVerifyReq) });
  function configKeyOf(r) {
    const key = baseFields.map(f => r[f]);
    if (r.teamUpReq || r.codeVerifyReq) key.push(Boolean(r.teamUpReq), Boolean(r.codeVerifyReq));
    return JSON.stringify(key);
  }
  const configLabel = c => [c.model, c.effort, c.promptLabel, c.promptSlot != null && '슬롯 ' + c.promptSlot, c.twoPassReq && '2P', c.useVisualReq && 'V',
    c.externalOracleReq && 'O', c.teamUpReq && '팀업', c.codeVerifyReq && '수치검증', c.useEvidence && '근거', '예산 ' + (c.maxCalls ?? '기본'), c.engineVersion].filter(Boolean).join(' · ');
  const isCleanControl = r => r.grade?.cleanControl === true;
  const isScored = r => Boolean(r.grade && !r.grade.incomplete && !isCleanControl(r));
  // Rows graded before key kinds existed used synthetic, complete keys.
  function keyKindOf(r) {
    if (isCleanControl(r)) return 'clean-control';
    if (!isScored(r)) return null;
    return r.grade?.keyKind === 'natural-partial' ? 'natural-partial' : 'synthetic-complete';
  }
  // The two kinds never share a score. Clean controls serve both; ungraded runs stay in the default view.
  const filterByKeyKind = (runs, kind) => kind === 'natural-partial'
    ? runs.filter(r => isCleanControl(r) || keyKindOf(r) === 'natural-partial')
    : runs.filter(r => keyKindOf(r) !== 'natural-partial');
  function unique(runs) {
    const ids = new Set();
    return runs.filter(({ archiveId }) => {
      if (archiveId == null || archiveId === '') return true;
      if (ids.has(archiveId)) return false;
      ids.add(archiveId);
      return true;
    });
  }
  function group(rows, keyOf) {
    const map = new Map();
    for (const row of rows) {
      const key = keyOf(row);
      if (!map.has(key)) map.set(key, []);
      map.get(key).push(row);
    }
    return map;
  }
  const sum = xs => xs.reduce((s, x) => s + x, 0);
  const mean = xs => xs.length ? sum(xs) / xs.length : null;
  function stat(values) {
    const xs = values.filter(finite), n = xs.length, m = mean(xs);
    return { mean: m, sd: n > 1 ? Math.sqrt(sum(xs.map(x => (x - m) ** 2)) / (n - 1)) : null, n };
  }
  function cleanSummary(rows) {
    const flags = rows.map(r => r.grade.cleanFlagCount ?? 0), n = flags.length;
    const flaggedRuns = flags.filter(x => x > 0).length;
    return { n, flaggedRuns, flagRate: n ? flaggedRuns / n : null, meanFlags: mean(flags) };
  }
  function aggregateConfigs(runs) {
    return [...group(unique(runs).map(normalizeRun), configKeyOf)].map(([configKey, rows]) => {
      const cfg = Object.fromEntries(fields.map(f => [f, rows[0][f]]));
      const ok = rows.filter(isScored), normal = rows.filter(r => !isCleanControl(r));
      const times = normal.map(r => r.durationSec).filter(finite).sort((a, b) => a - b);
      const tokens = normal.filter(r => r.usage).map(({ usage: u }) => (u.inputTokens || 0) + (u.outputTokens || 0));
      const mid = Math.floor(times.length / 2);
      const median = times.length % 2 ? times[mid] : mean(times.slice(mid - 1, mid + 1));
      return { ...cfg, configKey, label: configLabel(cfg), n: rows.length, scoredN: ok.length,
        cleanControl: cleanSummary(rows.filter(isCleanControl)),
        paperCount: new Set(ok.map(r => r.paperSlot).filter(v => v != null)).size,
        ...Object.fromEntries(metrics.map(k => [k, stat(ok.map(r => r.grade[k]))])),
        durationSec: { mean: mean(times), median, n: times.length },
        totalTokens: { mean: mean(tokens), n: tokens.length } };
    });
  }

  function frontierFlags(configs, { xKey, yKey, xHigherBetter = true, yHigherBetter = true }) {
    const value = (c, key) => {
      const v = key.split('.').reduce((o, k) => o?.[k], c);
      return v?.mean ?? v;
    };
    const points = configs.map(c => ({ key: c.configKey, x: value(c, xKey), y: value(c, yKey) }))
      .filter(p => finite(p.x) && finite(p.y));
    const dominates = (a, b) => (xHigherBetter ? a.x >= b.x : a.x <= b.x) &&
      (yHigherBetter ? a.y >= b.y : a.y <= b.y) && (a.x !== b.x || a.y !== b.y);
    return new Set(points.filter(b => !points.some(a => dominates(a, b))).map(p => p.key));
  }
  function annotateFrontiers(configs) {
    const quality = frontierFlags(configs, { xKey: 'effectivePrecision', yKey: 'weightedRecall' });
    const efficiency = frontierFlags(configs, { xKey: 'durationSec.median', yKey: 'weightedRecall', xHigherBetter: false });
    return configs.map(c => ({ ...c, isQualityFrontier: quality.has(c.configKey), isEfficiencyFrontier: efficiency.has(c.configKey) }));
  }

  const v2Labels = { visualHighDpiRuns: '고해상도 시각', visualPanelsRuns: '시각 패널', vectorChartsRuns: '벡터 차트',
    oracleRwHitsRuns: 'RW 적중', oracleClaimGroundingsRuns: '인용 근거', oracleFullTextRuns: '전문 검증' };
  const v2SignalTexts = ({ v2Signals = {} }) => Object.entries(v2Labels)
    .filter(([key]) => v2Signals[key] > 0).map(([key, label]) => label + ' ' + v2Signals[key]);
  function analyzeWeaknesses(runs) {
    const ok = unique(runs).filter(isScored), count = pred => ok.filter(pred).length;
    const types = group(ok.flatMap(r => Object.entries(r.grade.byType || {})), ([type]) => type);
    const byType = [...types].map(([type, rows]) => {
      const total = key => sum(rows.map(([, row]) => row[key]));
      const n = total('n'), detected = total('detected'), partial = total('partial'), missedCount = n - detected - partial;
      return { type, n, detected, partial, missedCount, missRate: n ? missedCount / n : null,
        weightedRecall: n ? total('weightedScore') / n : null };
    }).sort((a, b) => b.missedCount - a.missedCount || b.missRate - a.missRate || a.type.localeCompare(b.type, 'ko'));
    return { byType, signals: {
      visualSkipCount: count(r => r.useVisualReq && [false, 0].includes(r.observed?.visualAttached)),
      oracleMismatchRuns: count(r => r.observed?.oracleMismatches > 0),
      verifyPassOffRuns: count(r => r.observed?.verifyPassApplied === false),
      highUnmatchedRuns: count(r => r.grade.unmatched >= 5),
    }, v2Signals: {
      visualHighDpiRuns: count(r => r.observed?.visualHighDpi > 0),
      visualPanelsRuns: count(r => r.observed?.visualPanels > 0),
      vectorChartsRuns: count(r => r.observed?.vectorCharts > 0),
      oracleRwHitsRuns: count(r => r.observed?.oracleRwHits > 0),
      oracleClaimGroundingsRuns: count(r => r.observed?.oracleClaimGroundings > 0),
      oracleFullTextRuns: count(r => r.observed?.oracleFullText > 0),
    } };
  }

  // Equal weight per shared stratum, regardless of its repeat count.
  function strata(runs, keyOf) {
    return new Map([...group(runs, keyOf)].map(([key, rows]) => [key, { n: rows.length,
      ...Object.fromEntries(metrics.map(k => [k, mean(rows.map(r => r.grade[k]).filter(finite))])),
      durationSec: mean(rows.map(r => r.durationSec).filter(finite)) }]));
  }
  function paired(base, next) {
    const pairs = [...next].filter(([key]) => base.has(key)).map(([key, row]) => [base.get(key), row]);
    const diffs = (key, relative) => pairs.map(([a, b]) => {
      const x = a[key], y = b[key];
      if (!finite(x) || !finite(y) || (relative && x <= 0)) return null;
      return (y - x) / (relative ? x : 1);
    }).filter(finite);
    const delta = (key, relative) => mean(diffs(key, relative));
    return { delta, diffs, strataCount: pairs.length,
      validRunsCount: sum(pairs.map(([a, b]) => a.n + b.n)) };
  }
  const comparable = r => isScored(r) && r.paperSlot != null;
  function pooledMainEffects(runs) {
    const ok = unique(runs).map(normalizeRun).filter(comparable);
    return axes.flatMap(factor => {
      const groups = group(ok.filter(r => r[factor] != null), r => r[factor]);
      if (groups.size < 2) return [];
      const others = axes.filter(k => k !== factor);
      const at = level => strata(groups.get(level), r => JSON.stringify([r.paperSlot, ...others.map(k => r[k])]));
      const baseline = groups.has(false) ? false : groups.keys().next().value, base = at(baseline);
      const comparisons = [...groups.keys()].filter(l => l !== baseline).map(level => {
        const { delta, strataCount, validRunsCount } = paired(base, at(level));
        return { level, strataCount, validRunsCount, deltaWeightedRecall: delta('weightedRecall'),
          deltaPrecision: delta('effectivePrecision'), deltaUnmatched: delta('unmatched'), deltaDurationSec: delta('durationSec') };
      });
      return [{ factor, baseline, comparisons }];
    });
  }

  function pairedBootstrapCi(diffs, { resamples = 1000, seed = 2401 } = {}) {
    const n = diffs.length;
    if (n < 2) return null;
    function mulberry32() {
      seed = (seed + 0x6D2B79F5) >>> 0;
      let t = seed;
      t = Math.imul(t ^ t >>> 15, t | 1);
      t ^= t + Math.imul(t ^ t >>> 7, t | 61);
      return ((t ^ t >>> 14) >>> 0) / 4294967296;
    }
    const means = Array.from({ length: resamples }, () => {
      let total = 0;
      for (let i = 0; i < n; i++) total += diffs[Math.floor(mulberry32() * n)];
      return total / n;
    }).sort((a, b) => a - b);
    return [.025, .975].map(p => means[Math.floor(p * resamples)]);
  }
  const atMost = (value, threshold) => finite(value) && value <= threshold;
  function ciVerdict({ dWR, dPrec, dDurPct, dUPct, dWR_ci, dCleanFpr }, requireCi) {
    if (requireCi && dCleanFpr > 0.05) return ['HOLD', '무결함 대조군 FPR 증가'];
    if (dPrec >= -0.02) {
      if (dWR >= 0.02) return !requireCi || dWR_ci?.[0] > 0 ? ['PROMOTE', '재현율 개선'] : ['HOLD', '95% CI 하한 미달'];
      if (atMost(dDurPct, -0.25) || atMost(dUPct, -0.30))
        return !requireCi || dWR_ci?.[0] >= -0.01 ? ['PROMOTE', '효율 개선'] : ['HOLD', '95% CI 비열등성 미달'];
    }
    return ['HOLD', '승격 기준 미달'];
  }
  function verdict(stats, minStrata, requireCi) {
    const { k, dWR, dPrec, cleanK, dCleanFpr } = stats;
    if (k < minStrata || !finite(dWR)) return ['HOLD', '표본 부족'];
    if (requireCi && (cleanK < 1 || !finite(dCleanFpr))) return ['HOLD', '무결함 대조군 표본 부족'];
    if (dWR <= -0.01 || atMost(dPrec, -0.05)) return ['REJECT', '재현율 또는 정밀도 하락'];
    if (!finite(dPrec)) return ['HOLD', '정밀도 비교 불가'];
    return ciVerdict(stats, requireCi);
  }
  const order = (a, b) => b.isQualityFrontier - a.isQualityFrontier ||
    (b.weightedRecall.mean ?? -Infinity) - (a.weightedRecall.mean ?? -Infinity) ||
    (b.effectivePrecision.mean ?? -Infinity) - (a.effectivePrecision.mean ?? -Infinity) ||
    (a.durationSec.median ?? Infinity) - (b.durationSec.median ?? Infinity);
  // Configurable defaults: three paired papers, unversioned archive rows allowed.
  function rankAndJudge(configs, runs, championKey, { minStrata = 3, minPapers = null, requireCi = false, requireEngineVersion = false } = {}) {
    const leaderboard = annotateFrontiers(configs.filter(c => c.scoredN > 0)).sort(order);
    const versionOK = r => !requireEngineVersion || r.engineVersion?.trim();
    championKey ??= leaderboard.find(versionOK)?.configKey;
    const groups = group(unique(runs).map(normalizeRun).filter(r => r.paperSlot != null && versionOK(r)), configKeyOf);
    const slot = r => r.paperSlot, rows = key => groups.get(key) || [];
    const papers = key => strata(rows(key).filter(isScored), slot);
    const controls = key => new Map([...group(rows(key).filter(isCleanControl), slot)].map(([id, rs]) => [id, cleanSummary(rs)]));
    const base = papers(championKey), cleanBase = controls(championKey);
    const judgments = leaderboard.map(({ configKey }) => {
      if (configKey === championKey) return { configKey, verdict: 'CHAMPION', reason: '기준선' };
      const { diffs, delta } = paired(base, papers(configKey));
      const wr = diffs('weightedRecall'), prec = diffs('effectivePrecision');
      const clean = paired(cleanBase, controls(configKey));
      // Remove binary rounding noise at inclusive decision thresholds.
      const round = value => finite(value) ? Number(value.toFixed(12)) : null;
      const stats = { k: wr.length, dWR: round(mean(wr)), dPrec: round(mean(prec)),
        dDurPct: round(delta('durationSec', true)), dUPct: round(delta('unmatched', true)),
        dWR_ci: pairedBootstrapCi(wr)?.map(round) ?? null, dPrec_ci: pairedBootstrapCi(prec)?.map(round) ?? null,
        cleanK: clean.strataCount, dCleanFpr: round(clean.delta('flagRate')) };
      const [decision, reason] = verdict(stats, minPapers ?? minStrata, requireCi);
      return { configKey, ...stats, verdict: decision, reason };
    });
    return { championKey, leaderboard, judgments };
  }

  function recommendSingleFactorAb(champion, effects, weaknesses, availableModels = []) {
    const c = champion, models = [c.model];
    const oracle = effects.find(e => e.factor === 'externalOracleReq')?.comparisons[0]?.deltaWeightedRecall;
    const other = availableModels.find(m => m !== c.model);
    let factor = 'twoPass';
    if (weaknesses.signals.oracleMismatchRuns || (finite(oracle) && oracle > 0)) factor = 'externalOracle';
    else if (other && !c.useVisualReq && !weaknesses.signals.highUnmatchedRuns) {
      factor = 'model';
      models.push(other);
    }
    const levels = key => factor === key ? [false, true] : [!!c[key + 'Req']];
    return { factor, models, prompts: [{ id: c.promptLabel.toLowerCase(), label: c.promptLabel }], promptSlot: c.promptSlot,
      effortByModel: Object.fromEntries(models.map(m => [m, c.effort])), maxCalls: c.maxCalls, useEvidence: c.useEvidence,
      twoPassLevels: levels('twoPass'), useVisualLevels: levels('useVisual'), externalOracleLevels: levels('externalOracle'),
      teamUpLevels: levels('teamUp'), codeVerifyLevels: levels('codeVerify'),
      needsManualPrompt: c.promptLabel === 'custom', consent: false };
  }

  function formatImprovementBrief({ leaderboard, championKey, judgments, effects, weaknesses, recommendation: ab }) {
    const configs = new Map(leaderboard.map(c => [c.configKey, c])), champion = configs.get(championKey);
    if (!champion) return '# BLUE 개선 브리프\n데이터가 없습니다.';
    const frontier = key => leaderboard.filter(c => c[key]).map(c => c.label).join(', ') || '없음';
    const s = weaknesses.signals, v2 = v2SignalTexts(weaknesses), fmt = x => finite(x) ? x.toFixed(3) : '—';
    const summary = j => j.verdict === 'CHAMPION' ? '' : ' · 논문 ' + j.k + '편 · Δ재현율 ' + fmt(j.dWR) + ' · Δ정밀도 ' + fmt(j.dPrec);
    return ['# BLUE 개선 브리프', '기준 설정 · ' + champion.label,
      '- 채점 ' + champion.scoredN + '회 · 가중 재현율 ' + fmt(champion.weightedRecall.mean) +
      ' · 정밀도 ' + fmt(champion.effectivePrecision.mean) + ' · 중앙 소요 시간(초) ' + fmt(champion.durationSec.median),
      '## 1차 파레토 전선',
      '- 품질 · ' + frontier('isQualityFrontier'), '- 효율 · ' + frontier('isEfficiencyFrontier'), '## 미탐 상위 5개 유형',
      ...weaknesses.byType.slice(0, 5).map(t => '- ' + t.type + ' · 미탐 ' + t.missedCount + '/' + t.n + ' · 가중 재현율 ' + fmt(t.weightedRecall)),
      '시각 입력 생략 ' + s.visualSkipCount + ' · 오라클 불일치 ' + s.oracleMismatchRuns +
      ' · 검증 미적용 ' + s.verifyPassOffRuns + ' · 미매칭 5건 이상 ' + s.highUnmatchedRuns,
      v2.length > 0 && '추가 관측 실행 수 · ' + v2.join(' · '),
      '## 대응 주효과 (가중 재현율 / 정밀도 / 미매칭 / 초)',
      ...effects.flatMap(e => e.comparisons.map(c => '- ' + e.factor + ' ' + e.baseline + ' → ' + c.level + ' (k=' + c.strataCount + ') · ' +
        [c.deltaWeightedRecall, c.deltaPrecision, c.deltaUnmatched, c.deltaDurationSec].map(fmt).join(' / '))),
      '## 판정', ...judgments.map(j => '- ' + configs.get(j.configKey).label + ' · ' + j.verdict + ' · ' + j.reason + summary(j)),
      '## 다음 A/B 실험', '기준 설정에서 ' + ab.factor + '만 변경 · ' + (ab.factor === 'model' ? ab.models.join(' ↔ ') : 'OFF ↔ ON'),
      ab.needsManualPrompt && '사용자 프롬프트를 직접 입력하세요.', ab.externalOracleLevels.includes(true) && '외부 오라클 사용 전 직접 동의하세요.',
    ].filter(Boolean).join('\n').replace(/job_id|paper_hash|prompt_hash|harness_hash|defectId|answerKey|week/gi, '…');
  }

  return Object.freeze({ isCleanControl, isScored, keyKindOf, filterByKeyKind, pairedBootstrapCi, configKeyOf, configLabel, aggregateConfigs, frontierFlags, annotateFrontiers, analyzeWeaknesses, v2SignalTexts,
    pooledMainEffects, rankAndJudge, recommendSingleFactorAb, formatImprovementBrief });
});
