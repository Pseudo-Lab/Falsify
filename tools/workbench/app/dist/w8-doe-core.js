/* W8 batch DOE engine: matrix expansion, run metrics, paired main effects, de-identified exports
   and the batch run queue. No DOM: the page supplies transport, storage and timers. AGPL-3.0-only. */
(function (root, factory) {
  'use strict';
  const api = factory(root);
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root && typeof root === 'object') root.FalsifyW8DoeCore = api;
})(typeof globalThis === 'object' ? globalThis : this, function (root) {
  'use strict';

  const STORAGE_KEY = 'falsify.w8.doe.v1';
  const TERMINAL = ['completed', 'failed', 'cancelled', 'interrupted'];
  const ACTIVE = ['submitting', 'running', 'cancelling'];
  const SCORES = { detected: 1, partial: 0.5, missed: 0 };
  // [run field, label, toggle]. A toggle's baseline is OFF; a model or prompt baseline is its first level.
  const FACTORS = [
    ['model', '모델', false], ['promptLabel', '프롬프트', false], ['twoPass', '2단계 검증', true],
    ['useVisual', '시각 입력', true], ['externalOracle', '외부 오라클', true],
    ['teamUp', '팀업 분업', true], ['codeVerify', '수치 검증', true],
  ];
  const METRICS = {
    weightedRecall: m => m.weightedRecall, strictRecall: m => m.strictRecall,
    effectivePrecision: m => m.effectivePrecision, unmatched: m => m.U_count,
  };
  const POLL_DELAYS = [2000, 3000, 5000, 8000, 12000];
  const GRADE_SLOTS = 2;

  // The page loads these as globals; Node tests load the sibling files.
  function sibling(name, file) {
    return root[name] || (typeof require === 'function' ? require(file) : {});
  }
  const onOff = value => (value ? 'ON' : 'OFF');
  const paperTag = index => 'P' + (index + 1);
  const toggles = list => (Array.isArray(list) && list.length ? [...new Set(list.map(v => v === true))] : [false]);

  function groupBy(list, keyOf) {
    const map = new Map();
    for (const item of list) {
      const key = keyOf(item);
      if (!map.has(key)) map.set(key, []);
      map.get(key).push(item);
    }
    return map;
  }

  /* ---------- matrix ---------- */
  function runDefaults() {
    return { state: 'pending', idempotencyKey: '', requestHash: '', jobId: '', uploadId: '', gradeState: 'none',
      gradeResult: null, gradeError: '', metrics: null, observed: null, error: '', startedAt: 0, completedAt: 0,
      durationSec: null, usage: null };
  }
  function cellKeyOf(cell) {
    const base = [cell.model, cell.prompt.id, 'tp' + onOff(cell.twoPass), 'vis' + onOff(cell.useVisual), 'orc' + onOff(cell.externalOracle)].join('|');
    return base + (cell.teamUp ? '|tuON' : '') + (cell.codeVerify ? '|cvON' : '');
  }
  function visualLevels(model, levels, caps, notes, { teamUp }) {
    if (sibling('FalsifyW8Blue', './w8-blue.js').supportsVisual(model, caps, teamUp)) return levels;
    const kept = levels.filter(v => !v);
    if (kept.length < levels.length) {
      notes.push(model + ' · 팀업 ' + onOff(teamUp) + (kept.length
        ? ': 시각 입력 미지원 — 시각 입력 OFF로만 실행합니다.' : ': 시각 입력 미지원 — 시각 입력 ON만 선택되어 이 조합을 건너뜁니다.'));
    }
    return kept;
  }
  function matrixCells(spec, caps, notes) {
    const cells = [];
    for (const model of new Set(spec.models)) for (const teamUp of toggles(spec.teamUpLevels)) {
      const visual = visualLevels(model, toggles(spec.useVisualLevels), caps, notes, { teamUp });
      for (const prompt of spec.prompts) for (const twoPass of toggles(spec.twoPassLevels)) for (const useVisual of visual) {
        for (const externalOracle of toggles(spec.externalOracleLevels)) for (const codeVerify of toggles(spec.codeVerifyLevels)) {
          cells.push({ model, prompt, twoPass, useVisual, externalOracle, teamUp, codeVerify });
        }
      }
    }
    return cells;
  }
  function planRun(spec, paper, paperIndex, cell, cellKey, repeatIndex, seq) {
    return {
      runKey: [spec.batchId, paper.hash, cellKey, repeatIndex].join('|'), batchId: spec.batchId, seq, paperIndex,
      paperHash: paper.hash, paperLabel: paper.label || paperTag(paperIndex), cellKey, model: cell.model,
      effort: (spec.effortByModel || {})[cell.model] || '', promptId: cell.prompt.id, promptLabel: cell.prompt.label,
      promptText: cell.prompt.text, privatePrompt: cell.prompt.privatePrompt === true, twoPass: cell.twoPass,
      teamUp: cell.teamUp, codeVerify: cell.codeVerify,
      useVisual: cell.useVisual, externalOracle: cell.externalOracle, repeatIndex, maxCalls: spec.maxCalls || 0,
      ...(paper.attachmentId ? { paperAttachmentId: paper.attachmentId } : {}),
      ...(paper.hasAnswerKey !== undefined ? { hasAnswerKey: paper.hasAnswerKey } : {}), ...runDefaults(),
    };
  }
  // spec.papers: [{ hash, label }]; spec.prompts: [{ id, label, text, privatePrompt }].
  function expandMatrix(spec, caps) {
    if (!Number.isInteger(spec.repeats) || spec.repeats < 1) throw new RangeError('반복 횟수는 1 이상의 정수여야 합니다.');
    const skippedNotes = [];
    const cells = matrixCells(spec, caps, skippedNotes);
    const runs = [], seen = new Set(), cellKeys = new Set(), papers = new Set();
    spec.papers.forEach((paper, paperIndex) => {
      for (const cell of cells) {
        const cellKey = cellKeyOf(cell);
        // An accidental duplicate (same paper twice, same prompt id twice) is one cell; repeats stay.
        if (seen.has(paper.hash + '\n' + cellKey)) continue;
        seen.add(paper.hash + '\n' + cellKey);
        cellKeys.add(cellKey);
        papers.add(paper.hash);
        for (let r = 1; r <= spec.repeats; r++) runs.push(planRun(spec, paper, paperIndex, cell, cellKey, r, runs.length + 1));
      }
    });
    return { runs, skippedNotes, cellCount: cellKeys.size, paperCount: papers.size, totalCount: runs.length };
  }

  /* ---------- run metrics ---------- */
  function idSet(list, pick) {
    return new Set(list.map(pick).filter(id => typeof id === 'string' && id));
  }
  /* Finding assignment: hosted_runtime/grade_service.py runs the same algorithm. */
  const MATCH_WEIGHTS = { detected: 2n, partial: 1n };
  const defectIdOf = defect => defect.defectId || defect.id;
  function groupKey(defect) {
    const root = defect.sharedRootGroup;
    return typeof root === 'string' && root.trim() ? 'group\n' + root : 'defect\n' + defectIdOf(defect);
  }
  // finding id -> Map(group -> bit mask of the defects it supports there), in defect order.
  function claimLinks(defects, claims) {
    const links = new Map();
    defects.forEach((defect, index) => {
      const group = groupKey(defect);
      for (const id of claims.get(defectIdOf(defect))?.ids || []) {
        if (!links.has(id)) links.set(id, new Map());
        links.get(id).set(group, (links.get(id).get(group) || 0n) | 1n << BigInt(index));
      }
    });
    return links;
  }
  // Verdict weight per defect; the low bits prefer earlier defects among equal totals.
  function defectValues(defects, claims) {
    const size = defects.length;
    return defects.map((defect, index) =>
      (MATCH_WEIGHTS[claims.get(defectIdOf(defect))?.verdict] || 0n) << BigInt(size) | 1n << BigInt(size - 1 - index));
  }
  const maskValue = (values, mask) => values.reduce((sum, value, index) => (mask >> BigInt(index) & 1n ? sum + value : sum), 0n);
  const unionMask = pairs => pairs.reduce((sum, [, mask]) => sum | mask, 0n);
  // Contested findings split into parts that share no group.
  function components(contested, links) {
    let parts = [];
    const touches = (part, id) => [...links.get(id).keys()].some(group => part.has(group));
    for (const id of contested) {
      const linked = parts.filter(part => touches(part, id));
      parts = [...parts.filter(part => !linked.includes(part)), new Set([...links.get(id).keys(), ...linked.flatMap(part => [...part])])];
    }
    return parts.map(part => contested.filter(id => touches(part, id)));
  }
  function groupMasks(members, links) {
    const masks = new Map();
    for (const id of members) for (const [group, mask] of links.get(id)) masks.set(group, (masks.get(group) || 0n) | mask);
    return masks;
  }
  // One defect per group: augmenting paths, most valuable defect first.
  function matchSingletons(members, links, values, covered) {
    const owner = new Map();
    function augment(group, seen) {
      for (const id of members) {
        if (!links.get(id).has(group) || seen.has(id)) continue;
        seen.add(id);
        if (!owner.has(id) || augment(owner.get(id), seen)) { owner.set(id, group); return true; }
      }
      return false;
    }
    const uncovered = [...groupMasks(members, links)].filter(([, mask]) => !(mask & covered))
      .map(([group, mask]) => [group, maskValue(values, mask)]).sort((a, b) => (a[1] < b[1] ? 1 : -1));
    for (const [group] of uncovered) augment(group, new Set());
    return members.map(id => [id, owner.get(id) || links.get(id).keys().next().value]);
  }
  function combinations(list, size) {
    if (!size) return [[]];
    return list.flatMap((head, i) => combinations(list.slice(i + 1), size - 1).map(rest => [head, ...rest]));
  }
  // Exact search over groups with several defects; findings with equal links are assigned together.
  function searchGroups(members, links, values, covered) {
    const folded = [...groupBy(members, id => JSON.stringify([...links.get(id)].map(([group, mask]) => [group, String(mask)]))).values()];
    const signatures = folded.map(ids => [...links.get(ids[0])]);
    const reach = [0n]; // reach[i]: defects that signatures i, i + 1, ... can still cover
    for (const signature of [...signatures].reverse()) reach.unshift(reach[0] | unionMask(signature));
    const memo = new Map();
    function search(index, uncovered) {
      const signature = signatures[index];
      const options = combinations(signature, Math.min(folded[index].length, signature.length)).map(chosen => {
        const left = uncovered & ~unionMask(chosen);
        const gain = maskValue(values, uncovered & ~left), rest = left & reach[index + 1];
        return { chosen, gain, rest, bound: gain + maskValue(values, rest) };
      }).sort((a, b) => (a.bound === b.bound ? 0 : a.bound < b.bound ? 1 : -1));
      let top = -1n, pick = [];
      for (const { chosen, gain, rest, bound } of options) {
        if (bound <= top) break;
        const total = gain + best(index + 1, rest).top;
        if (total > top) { top = total; pick = chosen; }
      }
      return { top, pick };
    }
    function best(index, uncovered) {
      if (index === signatures.length) return { top: 0n, pick: [] };
      const key = index + ':' + uncovered;
      if (!memo.has(key)) memo.set(key, search(index, uncovered));
      return memo.get(key);
    }
    let uncovered = reach[0] & ~covered;
    return folded.flatMap((ids, index) => {
      const { pick } = best(index, uncovered);
      uncovered &= ~unionMask(pick) & reach[index + 1];
      return ids.map((id, position) => [id, pick[position % pick.length][0]]);
    });
  }
  // Gives every finding to one defect group so that the covered verdict weight is maximal. claims: defect id ->
  // positive { verdict, ids }. Returns defect id -> ids kept; an empty list means other groups took its findings.
  function assignMatches(defects, claims, F) {
    const links = claimLinks(defects, claims), values = defectValues(defects, claims);
    const linked = [...F].filter(id => links.has(id));
    const contested = linked.filter(id => links.get(id).size > 1);
    const owner = new Map(linked.filter(id => links.get(id).size === 1).map(id => [id, links.get(id).keys().next().value]));
    const covered = unionMask([...owner].map(([id, group]) => [group, links.get(id).get(group)]));
    for (const members of components(contested, links)) {
      const single = [...groupMasks(members, links).values()].every(mask => !(mask & (mask - 1n)));
      const solve = single ? matchSingletons : searchGroups;
      for (const [id, group] of solve(members, links, values, covered)) owner.set(id, group);
    }
    return new Map(defects.filter(defect => claims.has(defectIdOf(defect))).map(defect =>
      [defectIdOf(defect), claims.get(defectIdOf(defect)).ids.filter(id => owner.get(id) === groupKey(defect))]));
  }
  // Positive { verdict, valid ids } by defect, and whether a raw verdict contradicts its ids.
  function readClaims(items, F) {
    const claims = new Map();
    let contradiction = false;
    for (const { defectId, verdict, matchedFindingIds, invalidMatch } of items) {
      const ids = [...new Set(Array.isArray(matchedFindingIds) ? matchedFindingIds : [])].filter(id => F.has(id));
      const positive = Object.hasOwn(MATCH_WEIGHTS, verdict);
      if (invalidMatch === true || (positive && !ids.length) || (verdict === 'missed' && ids.length)) contradiction = true;
      if (positive && ids.length) claims.set(defectId, { verdict, ids });
    }
    return { claims, contradiction };
  }
  function defectRows(defects, claims, kept) {
    return defects.map(defect => {
      const defectId = defectIdOf(defect);
      const verdict = kept.get(defectId)?.length ? claims.get(defectId).verdict : 'missed';
      return {
        defectId, findingType: defect.findingType || '', difficulty: defect.difficulty ?? null,
        externalLookupRequired: typeof defect.externalLookupRequired === 'boolean' ? defect.externalLookupRequired : null,
        verdict, score: SCORES[verdict],
      };
    });
  }
  function recallOf(byDefect) {
    const T = byDefect.length;
    const detected = byDefect.filter(d => d.verdict === 'detected').length;
    const partial = byDefect.filter(d => d.verdict === 'partial').length;
    const weightedScore = detected + 0.5 * partial;
    return { T, detected, partial, missed: T - detected - partial, strictRecall: T ? detected / T : null,
      weightedScore, weightedRecall: T ? weightedScore / T : null };
  }
  // A natural-partial key lists only some real defects, so unmatched findings are not false positives.
  function applyKeyKind(metrics, answerKey) {
    const kind = ['synthetic-complete', 'natural-partial'].includes(answerKey?.keyKind) ? answerKey.keyKind : null;
    if (kind === 'natural-partial') return { ...metrics, effectivePrecision: null, U_count: null, keyKind: kind };
    return kind ? { ...metrics, keyKind: kind } : metrics;
  }
  // F: unique graded finding ids. M: ids in F that a defect keeps. E: excluded ids in F that no defect matched.
  function computeRunMetrics(gradeFindings, answerKey, grading) {
    const F = idSet(gradeFindings, f => f?.id);
    if (answerKey?.cleanControl === true && answerKey.defects.length === 0) {
      return { ...recallOf([]), findingCount: F.size, matchedCount: 0, excludedCount: 0, contradiction: false,
        effectivePrecision: null, U_count: F.size, byDefect: [], incomplete: false, cleanControl: true, cleanFlagCount: F.size };
    }
    const items = Array.isArray(grading?.items) ? grading.items : [];
    const defects = answerKey?.defects || [];
    const { claims, contradiction } = readClaims(items, F);
    // A defect that loses its findings to another group is missed, not contradictory.
    const kept = assignMatches(defects, claims, F);
    const M = new Set([...kept.values()].flat());
    const E = idSet(grading?.excludedMatches || [], m => m?.findingId);
    for (const id of E) if (!F.has(id) || M.has(id)) E.delete(id);
    const byDefect = defectRows(defects, claims, kept);
    const graded = new Set(items.filter(i => Object.hasOwn(SCORES, i.verdict)).map(i => i.defectId));
    const precDenom = F.size - E.size;
    return applyKeyKind({
      ...recallOf(byDefect), findingCount: F.size, matchedCount: M.size, excludedCount: E.size, contradiction,
      effectivePrecision: !contradiction && precDenom > 0 ? M.size / precDenom : null,
      U_count: contradiction ? null : F.size - M.size - E.size,
      byDefect, incomplete: !byDefect.length || byDefect.some(d => !graded.has(d.defectId)),
    }, answerKey);
  }

  /* ---------- batch summary ---------- */
  function stat(values) {
    const xs = values.filter(Number.isFinite);
    const n = xs.length;
    if (!n) return { mean: null, sd: null, n: 0 };
    const mean = xs.reduce((s, x) => s + x, 0) / n;
    const sumSq = xs.reduce((s, x) => s + (x - mean) ** 2, 0);
    return { mean, sd: n >= 2 ? Math.sqrt(sumSq / (n - 1)) : null, n };
  }
  const isCleanRun = run => run.metrics?.cleanControl === true;
  const scored = run => !isCleanRun(run) && run.state === 'completed' && run.gradeState === 'graded' && Boolean(run.metrics) && !run.metrics.incomplete;
  function quality(runs) {
    const ok = runs.filter(scored);
    const out = { scoredN: ok.length };
    for (const [name, pick] of Object.entries(METRICS)) out[name] = stat(ok.map(r => pick(r.metrics)));
    return out;
  }
  function countRuns(runs) {
    const n = pred => runs.filter(pred).length;
    const done = r => r.state === 'completed';
    return {
      total: runs.length, pending: n(r => r.state === 'pending'), running: n(r => ACTIVE.includes(r.state)),
      completed: n(done), scored: n(scored), cleanControl: n(isCleanRun), partial: n(r => done(r) && r.gradeState === 'skipped'),
      failed: n(r => r.state === 'failed'), cancelled: n(r => r.state === 'cancelled'),
      interrupted: n(r => r.state === 'interrupted'), ungraded: n(r => done(r) && r.gradeState === 'none'),
      gradeError: n(r => r.gradeState === 'error'), contradictions: n(r => r.metrics?.contradiction === true),
    };
  }
  function cellRows(runs) {
    return [...groupBy(runs, r => r.cellKey).values()].map(group => {
      const { cellKey, model, promptLabel, twoPass, useVisual, externalOracle, teamUp, codeVerify } = group[0];
      const flags = group.filter(isCleanRun).map(r => r.metrics.cleanFlagCount);
      const n = flags.length, flaggedRuns = flags.filter(x => x > 0).length;
      const perPaper = [...groupBy(group, r => r.paperIndex)].map(([paperIndex, list]) =>
        ({ paperIndex, weightedRecall: stat(list.filter(scored).map(r => r.metrics.weightedRecall)) }));
      return { cellKey, model, promptLabel, twoPass, useVisual, externalOracle, teamUp, codeVerify, plannedN: group.length, ...quality(group),
        cleanControl: { n, flaggedRuns, flagRate: n ? flaggedRuns / n : null, meanFlags: stat(flags).mean },
        durationSec: stat(group.filter(r => !isCleanRun(r)).map(r => r.durationSec)), perPaper };
    });
  }
  // Stratum = paper + the other factors; repeats are averaged inside the stratum first.
  function strataMeans(runs, field, level) {
    const others = FACTORS.map(f => f[0]).filter(f => f !== field);
    const groups = groupBy(runs.filter(r => r[field] === level), r => JSON.stringify([r.paperHash, ...others.map(f => r[f])]));
    const out = new Map();
    for (const [key, list] of groups) {
      const means = {};
      for (const [name, pick] of Object.entries(METRICS)) means[name] = stat(list.map(r => pick(r.metrics))).mean;
      out.set(key, { n: list.length, means });
    }
    return out;
  }
  const diff = (a, b) => (Number.isFinite(a) && Number.isFinite(b) ? a - b : null);
  function compareLevel(runs, field, level, base, toggle) {
    const a = strataMeans(runs, field, level), b = strataMeans(runs, field, base);
    const common = [...a.keys()].filter(key => b.has(key));
    const delta = name => stat(common.map(key => diff(a.get(key).means[name], b.get(key).means[name]))).mean;
    return {
      levelLabel: toggle ? onOff(level) : String(level),
      deltaWeightedRecall: delta('weightedRecall'), deltaStrictRecall: delta('strictRecall'),
      deltaPrecision: delta('effectivePrecision'), deltaUnmatched: delta('unmatched'),
      strataCount: common.length, validRunsCount: common.reduce((s, key) => s + a.get(key).n + b.get(key).n, 0),
    };
  }
  function mainEffects(runs) {
    const ok = runs.filter(scored);
    return FACTORS.flatMap(([field, factorLabel, toggle]) => {
      const levels = [...new Set(runs.map(r => r[field]))];
      if (levels.length < 2) return [];
      const base = toggle && levels.includes(false) ? false : levels[0];
      return [{ factor: field, factorLabel, baselineLabel: toggle ? onOff(base) : String(base),
        comparisons: levels.filter(l => l !== base).map(l => compareLevel(ok, field, l, base, toggle)) }];
    });
  }
  // Denominators are the official answer-key defects; a key without the field adds nothing.
  function byDefectField(runs, field) {
    const rows = runs.filter(scored).flatMap(r => r.metrics.byDefect).filter(d => d[field] != null && d[field] !== '');
    return [...groupBy(rows, d => d[field])].map(([key, list]) => {
      const detected = list.filter(d => d.verdict === 'detected').length;
      return { key, n: list.length, detected, partial: list.filter(d => d.verdict === 'partial').length,
        strictRecall: detected / list.length, weightedRecall: list.reduce((s, d) => s + d.score, 0) / list.length };
    });
  }
  function paperRows(runs) {
    return [...groupBy(runs, r => r.paperIndex)].map(([paperIndex, list]) => {
      const q = quality(list);
      return { paperIndex, paperLabel: list[0].paperLabel, plannedN: list.length, scoredN: q.scoredN,
        weightedRecall: q.weightedRecall, effectivePrecision: q.effectivePrecision, unmatched: q.unmatched };
    });
  }
  function summarizeBatch(runs) {
    return {
      counts: countRuns(runs), cells: cellRows(runs), mainEffects: mainEffects(runs),
      byType: byDefectField(runs, 'findingType'), byDifficulty: byDefectField(runs, 'difficulty'),
      byExternal: byDefectField(runs, 'externalLookupRequired'), byPaper: paperRows(runs),
    };
  }

  const runOptionFlags = run => [run.twoPass && '2P', run.useVisual && 'V', run.externalOracle && 'O', run.teamUp && 'T', run.codeVerify && 'C'].filter(Boolean).join('·');
  function exportFindingsCsv(runs, getDetail, options = {}) {
    const csvApi = options.csv || root.FalsifyW8Csv || (typeof require === 'function' ? require('./w8-csv.js') : null);
    const projected = [];
    for (const run of runs) {
      const detail = getDetail(run.runKey);
      if (Array.isArray(detail?.findings)) projected.push({ id: run.runKey, detector: '내장 BLUE (배치 DOE)',
        condition: [run.paperLabel || paperTag(run.paperIndex), run.promptLabel, runOptionFlags(run)].filter(Boolean).join(' · '),
        model: run.effort ? run.model + ' (' + run.effort + ')' : (run.model || ''), runNumber: run.repeatIndex, findings: detail.findings });
    }
    return csvApi.toCsv(projected, { participant: options.participant || '' });
  }

  /* ---------- de-identified exports: sequence numbers, factor labels, numbers and flags only ---------- */
  function csvValue(value) {
    if (typeof value === 'number') return Number.isFinite(value) ? String(value) : '';
    return sibling('FalsifyW8Csv', './w8-csv.js').csvCell(typeof value === 'boolean' ? String(value) : value);
  }
  function toCsv(columns, rows) {
    const { BOM, CRLF } = sibling('FalsifyW8Csv', './w8-csv.js');
    const lines = [columns.join(','), ...rows.map(row => columns.map(c => csvValue(row[c])).join(','))];
    return BOM + lines.join(CRLF) + CRLF;
  }
  function runRow(run) {
    const m = run.metrics || {};
    const o = run.observed || {};
    return {
      seq: run.seq, paper: paperTag(run.paperIndex), model: run.model, effort: run.effort, prompt: run.promptLabel,
      twoPass: onOff(run.twoPass), useVisual: onOff(run.useVisual), externalOracle: onOff(run.externalOracle),
      teamUp: onOff(run.teamUp), codeVerify: onOff(run.codeVerify),
      repeat: run.repeatIndex, state: run.state, gradeState: run.gradeState, defects: m.T, detected: m.detected,
      partial: m.partial, missed: m.missed, strictRecall: m.strictRecall, weightedRecall: m.weightedRecall,
      effectivePrecision: m.effectivePrecision, unmatched: m.U_count, findingCount: m.findingCount,
      contradiction: m.contradiction, verifyPassApplied: o.verifyPassApplied, verifyPassSkippedReason: o.verifyPassSkippedReason,
      visualAttached: o.visualAttached, visualSkippedReason: o.visualSkippedReason, oracleMismatches: o.oracleMismatches,
      teamUpApplied: o.teamUpApplied ?? null, teamUpHeterogeneous: o.teamUpHeterogeneous ?? null,
      codeVerifyApplied: o.codeVerifyApplied ?? null, codeVerifyConfirmed: o.codeVerifyConfirmed ?? null,
      codeVerifyConsistent: o.codeVerifyConsistent ?? null,
      durationSec: run.durationSec, inputTokens: run.usage?.inputTokens, outputTokens: run.usage?.outputTokens,
    };
  }
  function exportRunsCsv(runs) {
    return toCsv(Object.keys(runRow({ paperIndex: 0 })), runs.map(runRow));
  }
  const SUMMARY_COLUMNS = ['section', 'group', 'level', 'baseline', 'metric', 'value', 'sd', 'n', 'k'];
  function statRows(section, group, level, stats) {
    return Object.entries(stats).map(([metric, s]) => ({ section, group, level, metric, value: s.mean, sd: s.sd, n: s.n }));
  }
  function cellSummaryRows(c) {
    const group = [c.model, c.promptLabel, '2단계 ' + onOff(c.twoPass), '시각 ' + onOff(c.useVisual), '오라클 ' + onOff(c.externalOracle),
      '팀업 ' + onOff(c.teamUp), '수치 검증 ' + onOff(c.codeVerify)].join(' / ');
    const { weightedRecall, strictRecall, effectivePrecision, unmatched, durationSec } = c;
    return [{ section: 'cell', group, metric: 'plannedN', value: c.plannedN }, { section: 'cell', group, metric: 'scoredN', value: c.scoredN },
      ...statRows('cell', group, '', { weightedRecall, strictRecall, effectivePrecision, unmatched, durationSec }),
      ...c.perPaper.flatMap(p => statRows('cellPaper', group, paperTag(p.paperIndex), { weightedRecall: p.weightedRecall }))];
  }
  function effectSummaryRows(effect) {
    return effect.comparisons.flatMap(c => ['deltaWeightedRecall', 'deltaStrictRecall', 'deltaPrecision', 'deltaUnmatched'].map(metric =>
      ({ section: 'mainEffect', group: effect.factorLabel, level: c.levelLabel, baseline: effect.baselineLabel, metric,
        value: c[metric], n: c.validRunsCount, k: c.strataCount })));
  }
  function groupSummaryRows(section, list) {
    return list.flatMap(g => ['strictRecall', 'weightedRecall'].map(metric => ({ section, group: String(g.key), metric, value: g[metric], n: g.n })));
  }
  function paperSummaryRows(p) {
    const group = paperTag(p.paperIndex);
    return [{ section: 'paper', group, metric: 'plannedN', value: p.plannedN }, { section: 'paper', group, metric: 'scoredN', value: p.scoredN },
      ...statRows('paper', group, '', { weightedRecall: p.weightedRecall, effectivePrecision: p.effectivePrecision, unmatched: p.unmatched })];
  }
  function exportSummaryCsv(summary) {
    const rows = [
      ...Object.entries(summary.counts).map(([metric, value]) => ({ section: 'counts', group: 'all', metric, value })),
      ...summary.cells.flatMap(cellSummaryRows), ...summary.mainEffects.flatMap(effectSummaryRows),
      ...groupSummaryRows('byType', summary.byType), ...groupSummaryRows('byDifficulty', summary.byDifficulty),
      ...groupSummaryRows('byExternal', summary.byExternal), ...summary.byPaper.flatMap(paperSummaryRows),
    ];
    return toCsv(SUMMARY_COLUMNS, rows);
  }
  function exportBatchJson(runs, summary, meta) {
    const s = summary;
    return JSON.stringify({
      schema: 'falsify.w8.doe-export.v1', createdAt: meta?.createdAt || meta?.exportedAt || '',
      skippedNotes: Array.isArray(meta?.skippedNotes) ? meta.skippedNotes : [],
      runs: runs.map(r => ({ ...runRow(r), observedFindingCount: r.observed?.findingCount ?? null })),
      summary: {
        counts: s.counts, mainEffects: s.mainEffects, byType: s.byType, byDifficulty: s.byDifficulty, byExternal: s.byExternal,
        cells: s.cells.map(({ cellKey, perPaper, ...c }) => ({ ...c, perPaper: perPaper.map(({ paperIndex, ...p }) => ({ paper: paperTag(paperIndex), ...p })) })),
        byPaper: s.byPaper.map(({ paperIndex, paperLabel, ...p }) => ({ paper: paperTag(paperIndex), ...p })),
      },
    }, null, 2);
  }

  /* ---------- batch runner ---------- */
  const PERSIST_FIELDS = ['runKey', 'batchId', 'seq', 'paperIndex', 'paperHash', 'cellKey', 'model', 'effort', 'promptId',
    'promptLabel', 'twoPass', 'useVisual', 'externalOracle', 'teamUp', 'codeVerify', 'repeatIndex', 'state', 'jobId', 'gradeState', 'gradeError',
    'observed', 'error', 'startedAt', 'completedAt', 'durationSec', 'usage', 'hasAnswerKey'];
  function persistable(run) {
    const out = {};
    for (const field of PERSIST_FIELDS) out[field] = run[field];
    if (run.paperAttachmentId) out.paperAttachmentId = run.paperAttachmentId;
    // Answer-key defect ids stay on the device that graded them only while the page is open.
    out.metrics = run.metrics && { ...run.metrics, byDefect: run.metrics.byDefect.map(({ defectId, ...rest }) => rest) };
    return out;
  }
  // Unsent runs lose their PDF and prompt with the page, so they come back as retryable instead of pending.
  function restoreRun(r) {
    const run = { ...runDefaults(), teamUp: false, codeVerify: false, ...r, paperLabel: paperTag(r.paperIndex), promptText: '', privatePrompt: false };
    if (!r.jobId && ['pending', 'submitting'].includes(r.state)) Object.assign(run, { state: 'interrupted', error: 'reloaded' });
    return run;
  }
  function readPersisted(storage) {
    try { return JSON.parse(storage.getItem(STORAGE_KEY) || 'null'); } catch { return null; }
  }
  // Read-only: a saved batch of this server that resumePersisted() refuses because the connection differs.
  function inspectPersisted(storage, scope) {
    const saved = readPersisted(storage);
    const found = saved?.version === 1 && saved.apiBase === scope.apiBase && Array.isArray(saved.runs) && saved.runs.length > 0;
    const moved = found && (saved.authMode !== scope.authMode || saved.connectionGen !== scope.connectionGen);
    return moved ? { count: saved.runs.length, authMode: saved.authMode } : null;
  }
  function observedOptions({ teamUp, codeVerify }) {
    return { teamUpApplied: teamUp?.applied ?? null, teamUpHeterogeneous: teamUp?.heterogeneous ?? null,
      codeVerifyApplied: codeVerify?.applied ?? null, codeVerifyConfirmed: codeVerify?.confirmed ?? null,
      codeVerifyConsistent: codeVerify?.consistent ?? null };
  }
  function observe(result, findings) {
    const cov = result?.coverage || {};
    return {
      ...observedOptions(cov),
      partial: result?.partial === true || cov.complete === false, findingCount: findings ? findings.length : null,
      verifyPassApplied: cov.verifyPass?.applied ?? null, verifyPassSkippedReason: cov.verifyPass?.skippedReason || '',
      visualAttached: cov.visual?.attached ?? null, visualSkippedReason: cov.visual?.skippedReason || '',
      oracleMismatches: result?.sensorSummary?.oracle?.mismatches ?? null,
    };
  }
  function detailFinding(norm, raw) {
    const { id, findingType, verdictLabel, severity, segmentId, locationLabel, rationale, uncertainty, pageIndex, confidence } = norm;
    return { id, findingType, verdictLabel, severity, segmentId, locationLabel, rationale, uncertainty,
      ...(Number.isInteger(pageIndex) && { pageIndex }), ...(confidence !== undefined && { confidence }),
      ...(raw?.page !== undefined && { page: raw.page }), ...(raw?.references !== undefined && { references: raw.references }),
      ...((raw?.zeroDropRecovered === true || norm?.zeroDropRecovered === true) && { zeroDropRecovered: true }),
      quote: typeof raw?.quote === 'string' ? raw.quote : (norm.quote || ''),
      evidence: Array.isArray(raw?.evidence) ? raw.evidence.map(e => ({
        segmentId: e?.segmentId || '', relation: e?.relation || '', quote: typeof e?.quote === 'string' ? e.quote : '',
      })) : (norm.evidence || []) };
  }
  function restoredTeamGen(saved) {
    const gen = saved.teamBatchGen;
    if (gen === null || Number.isInteger(gen) || gen === 'unknown') return gen;
    return saved.authMode === 'atl' ? 'unknown' : null;
  }
  function jobDuration(job, run) {
    const ms = Date.parse(job.completedAt) - Date.parse(job.createdAt);
    if (Number.isFinite(ms) && ms >= 0) return ms / 1000;
    return run.startedAt ? (run.completedAt - run.startedAt) / 1000 : null;
  }
  const hex = bytes => Array.from(new Uint8Array(bytes), b => b.toString(16).padStart(2, '0')).join('');

  function createBatchRunner(deps) {
    const d = { nowFn: Date.now, setTimeoutFn: (fn, ms) => root.setTimeout(fn, ms), clearTimeoutFn: id => root.clearTimeout(id),
      cryptoApi: root.crypto, ...deps };
    const maxSlots = Math.max(1, Number(d.caps?.limits?.activeJobsPerOwner) || 1);
    const st = { runs: [], batchId: '', createdAt: '', startGen: d.getConnectionGen(), slots: maxSlots, autoGrade: true,
      paused: false, authPaused: false, cancelled: false, cooldown: { submit: null, upload: null, poll: null },
      uploads: new Map(), gradeInputs: new Map(), gradeQueue: [], grading: new Set(), pollTimers: new Map(),
      uploadRecovery: new Map(), recoveredRuns: new Set(), ambiguousRuns: new Set(), polling: new Set(),
      destroyed: false, jobReads: new Map(), gradeRetries: new Set(),
      runFindings: new Map(), teamBatchGen: null, pollAttempts: new Map(), listeners: new Set() };

    function notify() { for (const fn of st.listeners) fn(); }
    function changed() { if (st.destroyed) return; persist(); notify(); }
    function persist() {
      if (!d.storage) return;
      const runs = st.runs.map(persistable);
      try {
        d.storage.setItem(STORAGE_KEY, JSON.stringify({ version: 1, apiBase: d.apiBase, authMode: d.authMode,
          autoGrade: st.autoGrade, teamBatchGen: st.teamBatchGen,
          connectionGen: st.startGen, batchId: st.batchId, createdAt: st.createdAt, runs }));
      } catch { /* A full storage only loses reload recovery; the open batch keeps running. */ }
    }
    const usesAiAuth = d.aiAuth !== undefined ? Boolean(d.aiAuth) : d.authMode !== 'public';
    const genChanged = () => (usesAiAuth || st.teamBatchGen !== null) && d.getConnectionGen() !== st.startGen;
    const runByKey = key => st.runs.find(r => r.runKey === key);

    const ensureCooldown = kind => st.cooldown[kind] ??= { until: 0, timer: null, blocked: false, reason: '' };
    const blockCooldown = (kind, reason) => Object.assign(ensureCooldown(kind), { blocked: true, reason });
    function clearBlockedCooldowns() {
      for (const [kind, c] of Object.entries(st.cooldown)) if (c?.blocked) {
        Object.assign(c, { blocked: false, reason: '' });
        if (!(c.until > d.nowFn())) clearCooldown(kind);
      }
    }
    function cooling(kind) {
      const c = st.cooldown[kind];
      return Boolean(c) && (c.blocked || c.until > d.nowFn());
    }
    function coolDown(kind, error) {
      const seconds = Number(error.retryAfter);
      const c = ensureCooldown(kind);
      if (!(seconds > 0)) return blockCooldown(kind, c.reason || 'rate_limited');
      c.until = Math.max(c.until, d.nowFn() + seconds * 1000);
      if (c.timer !== null) d.clearTimeoutFn(c.timer);
      c.timer = d.setTimeoutFn(() => {
        Object.assign(c, { until: 0, timer: null });
        if (!c.blocked) st.cooldown[kind] = null;
        pump();
      }, Math.max(0, c.until - d.nowFn()));
    }
    function clearCooldown(kind) {
      if (st.cooldown[kind]?.timer != null) d.clearTimeoutFn(st.cooldown[kind].timer);
      st.cooldown[kind] = null;
    }

    function pump() {
      if (st.destroyed) return;
      if (genChanged()) st.authPaused = true;
      const free = () => !st.paused && !st.authPaused && !st.cancelled && !cooling('submit');
      while (free() && st.runs.filter(r => ACTIVE.includes(r.state)).length < st.slots) {
        const run = st.runs.find(r => r.state === 'pending' && (st.uploads.has(uploadKey(r)) || !cooling('upload')));
        if (!run) break;
        run.state = 'submitting';
        void submit(run);
      }
      changed();
    }

    /* N3: one upload per (batch, auth mode, connection, paper); a failed upload is forgotten. */
    function uploadKey(run) {
      return [st.batchId, d.authMode, st.startGen, run.paperHash].join('|');
    }
    function uploadFor(run, opts = {}) {
      const key = uploadKey(run);
      if (!st.uploads.has(key)) {
        const name = d.authMode === 'public' ? 'paper.pdf' : run.paperLabel || 'paper.pdf';
        const pending = Promise.resolve(d.getPdfBytes(run.paperHash))
          .then(bytes => d.aiRequest('/v1/ai/uploads', { method: 'POST', body: bytes,
            headers: { 'Content-Type': 'application/pdf', 'X-Falsify-File-Name': encodeURIComponent(name) } }))
          .then(data => {
            if (data?.upload?.sha256 !== run.paperHash) throw Object.assign(new Error('upload hash mismatch'), { kind: 'protocol' });
            if (opts.recoveryEntry && data.upload.id !== opts.expectedUploadId) throw Object.assign(new Error('upload id mismatch'), { kind: 'protocol' });
            return data.upload.id;
          })
          .catch(error => {
            if (opts.recoveryEntry) opts.recoveryEntry.failed = true;
            st.uploads.delete(key); error.stage = 'upload'; throw error;
          });
        st.uploads.set(key, pending);
      }
      return st.uploads.get(key);
    }
    async function sha256Text(text) {
      return hex(await d.cryptoApi.subtle.digest('SHA-256', new TextEncoder().encode(text)));
    }
    // B2: a billing attempt keeps its key while the request is unchanged, so a resend after a lost
    // response or a 429 is the same job. Only retryFailed() clears the key.
    async function jobBody(run, uploadId) {
      const options = { role: 'blue', uploadId, prompt: String(run.promptText).normalize('NFC').trim(), model: run.model,
        ...(run.effort ? { effort: run.effort } : {}), useEvidence: true, twoPass: run.twoPass, useVisual: run.useVisual,
        externalOracle: run.externalOracle };
      if (run.teamUp) options.teamUp = true;
      if (run.codeVerify) options.codeVerify = true;
      const budget = run.maxCalls ? { budget: { maxCalls: run.maxCalls } } : {};
      const requestHash = await sha256Text(JSON.stringify({ ...options, ...budget }));
      if (!run.idempotencyKey || run.requestHash !== requestHash) {
        run.idempotencyKey = 'w8doe-' + hex(d.cryptoApi.getRandomValues(new Uint8Array(16)));
        run.requestHash = requestHash;
      }
      return { ...options, idempotencyKey: run.idempotencyKey, ...budget };
    }
    const expired = run => Object.assign(run, { state: 'failed', error: 'upload_expired' });
    function recoverUploadExpired(run, uploadPromise) {
      if (st.ambiguousRuns.has(run.runKey)) return expired(run);
      const key = uploadKey(run);
      let entry = st.uploadRecovery.get(key);
      if (!entry) {
        entry = { recovered: true, failed: false, sourcePromise: uploadPromise, replacementPromise: null };
        st.uploadRecovery.set(key, entry);
        if (st.uploads.get(key) === uploadPromise) {
          st.uploads.delete(key);
          entry.replacementPromise = uploadFor(run, { expectedUploadId: run.uploadId, recoveryEntry: entry });
          entry.replacementPromise.catch(() => {});
        }
      } else if (entry.failed || uploadPromise === entry.replacementPromise || st.recoveredRuns.has(run.runKey)) {
        entry.failed = true;
        if (st.uploads.get(key) === uploadPromise) st.uploads.delete(key);
        return expired(run);
      }
      st.recoveredRuns.add(run.runKey);
      Object.assign(run, { state: st.cancelled ? 'cancelled' : 'pending', error: '' });
    }
    async function submit(run) {
      if (st.uploadRecovery.get(uploadKey(run))?.failed) return expired(run);
      let uploadPromise;
      run.error = '';
      try {
        uploadPromise = uploadFor(run);
        const uploadId = await uploadPromise;
        if (st.destroyed) return;
        run.uploadId = uploadId;
        const body = await jobBody(run, run.uploadId);
        if (st.destroyed) return;
        if (st.cancelled) { run.state = 'cancelled'; return; }
        if (genChanged()) { st.authPaused = true; run.error = 'auth'; }
        if (st.paused || st.authPaused || cooling('submit')) { run.state = 'pending'; return; }
        run.startedAt = run.startedAt || d.nowFn();
        const data = await d.aiRequest('/v1/ai/jobs', { method: 'POST', body: JSON.stringify(body), headers: { 'Content-Type': 'application/json' } });
        if (st.destroyed) return;
        if (typeof data?.job?.id !== 'string' || !data.job.id) throw Object.assign(new Error('bad job'), { kind: 'protocol' });
        run.jobId = data.job.id;
        if (st.cancelled) void requestCancel(run);
        else applyJob(run, data.job);
      } catch (error) {
        submitFailed(run, error, uploadPromise);
      } finally { pump(); }
    }
    const authError = error => usesAiAuth && (error.status === 401 || error.code === 'auth_required');
    const isExpiry = error => error.stage !== 'upload' && error.status === 404 && error.code === 'upload_expired';
    const shouldBlock = (kind, error) => error.kind === 'protocol' ? kind === 'submit' : !error.status || error.status >= 500;
    function submitFailed(run, error, uploadPromise) {
      if (st.destroyed) return;
      const kind = error.stage === 'upload' ? 'upload' : 'submit';
      const requeue = reason => { run.state = st.cancelled ? 'cancelled' : 'pending'; run.error = reason; };
      // B1: closed deployments never fall back to another identity; unsigned AI runs stay unblocked by Confluence changes.
      if (authError(error)) { st.authPaused = true; return requeue('auth'); }
      if (error.status === 429) { coolDown(kind, error); return requeue('rate_limited'); }
      if (shouldBlock(kind, error)) {
        if (kind === 'submit') st.ambiguousRuns.add(run.runKey);
        blockCooldown(kind, error.status >= 500 ? 'server' : 'network');
        return requeue('network');
      }
      if (genChanged()) return requeue('auth');
      if (isExpiry(error)) return recoverUploadExpired(run, uploadPromise);
      run.state = 'failed';
      run.error = error.code || 'request_failed';
    }

    const isPollFailure = run => run.state === 'failed' && run.error === 'poll_failed';
    const isGrading = run => st.grading.has(run.runKey) || st.gradeQueue.includes(run);
    const needsGradeRecovery = run => run.state === 'completed' &&
      (['queued', 'grading'].includes(run.gradeState) || st.gradeRetries.has(run.runKey)) && !isGrading(run);
    const isSettled = run => TERMINAL.includes(run.state) && !isPollFailure(run) &&
      (run.state !== 'completed' || (st.runFindings.has(run.runKey) && !needsGradeRecovery(run)));
    function readJob({ runKey, jobId }) {
      if (st.jobReads.has(runKey)) return st.jobReads.get(runKey);
      const read = d.aiRequest('/v1/ai/jobs/' + encodeURIComponent(jobId), { method: 'GET' }).then(data => data?.job)
        .finally(() => { if (st.jobReads.get(runKey) === read) st.jobReads.delete(runKey); });
      st.jobReads.set(runKey, read);
      return read;
    }
    function applyJob(run, job) {
      if (isSettled(run)) return;
      if (isPollFailure(run)) run.error = '';
      if (TERMINAL.includes(job?.state)) return settle(run, job);
      if (run.state !== 'cancelling') run.state = 'running';
      schedulePoll(run);
    }
    function schedulePoll(run) {
      if (st.destroyed) return;
      if (st.cooldown.poll?.blocked && run.gradeState === 'error' && !isSettled(run)) run.gradeState = 'queued';
      if (st.polling.has(run.runKey) || isSettled(run) || st.pollTimers.has(run.runKey) || st.cooldown.poll?.blocked) return;
      const attempt = st.pollAttempts.get(run.runKey) || 0;
      st.pollAttempts.set(run.runKey, attempt + 1);
      const wait = Math.max(POLL_DELAYS[Math.min(attempt, POLL_DELAYS.length - 1)], (st.cooldown.poll?.until || 0) - d.nowFn());
      st.pollTimers.set(run.runKey, d.setTimeoutFn(() => { st.pollTimers.delete(run.runKey); void poll(run); }, wait));
    }
    async function poll(run) {
      if (st.polling.has(run.runKey) || isSettled(run)) return;
      if (cooling('poll')) return schedulePoll(run);
      st.polling.add(run.runKey);
      try {
        let job;
        try { job = await readJob(run); }
        finally { st.polling.delete(run.runKey); }
        if (st.destroyed) return;
        if (typeof job?.state !== 'string') throw Object.assign(new Error('bad job'), { kind: 'protocol' });
        applyJob(run, job);
      } catch (error) {
        if (st.destroyed) return;
        pollFailed(run, error);
      }
      pump();
    }
    function pollFailed(run, error) {
      if (isSettled(run)) return;
      if (authError(error)) { st.authPaused = true; return; }
      if (error.status === 429) coolDown('poll', error);
      if (!error.status || error.status >= 500) blockCooldown('poll', error.status >= 500 ? 'server' : 'network');
      if (error.status >= 400 && error.status < 500 && error.status !== 429) {
        run.state = 'failed';
        st.gradeRetries.delete(run.runKey);
        run.error = 'poll_failed';
        return;
      }
      schedulePoll(run);
    }
    function kickPolls() {
      for (const run of st.runs) if (run.jobId && (ACTIVE.includes(run.state)
        || (run.state === 'completed' && ['queued', 'grading'].includes(run.gradeState)))) schedulePoll(run);
    }

    const hasResult = job => Boolean(job?.result && typeof job.result === 'object');
    function markResultExpired(run, job) {
      run.completedAt ||= d.nowFn();
      run.durationSec ??= jobDuration(job, run);
      run.usage ??= job.usage || null;
      if (['queued', 'grading', 'error'].includes(run.gradeState)) run.gradeState = 'none';
      if (run.gradeState === 'none') run.gradeError = 'result_expired';
    }
    function settle(run, job) {
      st.gradeRetries.delete(run.runKey);
      run.state = job.state;
      st.pollAttempts.delete(run.runKey);
      if (job.state === 'completed' && !hasResult(job)) return markResultExpired(run, job);
      run.completedAt = d.nowFn();
      run.durationSec = jobDuration(job, run);
      run.usage = job.usage || null;
      if (job.state === 'completed') receiveResult(run, job.result);
      else run.error = job.failure?.code || job.state;
    }
    // B3: the same normalisation, canScore gate and grading projection as the single-run BLUE path.
    function hydrateRunResult(run, result, updateObserved = false) {
      const findings = Array.isArray(result?.findings) ? d.normalizeFindings(result.findings) : null;
      const observed = observe(result, findings);
      if (updateObserved) run.observed = observed;
      const view = { findings, partial: observed.partial, status: result?.status || 'ok', coverage: result?.coverage || null };
      const detail = { status: view.status, partial: view.partial,
        findings: (findings || []).map((f, i) => detailFinding(f, result.findings[i])),
        rejectedCount: view.coverage?.resultCoverage?.rejected || 0 };
      st.runFindings.set(run.runKey, detail);
      const scorable = Boolean(findings && d.canScore?.(view));
      if (scorable && typeof d.projectGradeFindings === 'function') st.gradeInputs.set(run.runKey, d.projectGradeFindings(findings));
      return { detail, scorable };
    }
    function receiveResult(run, result) {
      const { scorable } = hydrateRunResult(run, result, true);
      if (d.authMode === 'public' || !d.gradeWithPublishedKey || !st.autoGrade || run.hasAnswerKey === false) return;
      scorable ? queueGrade(run) : (run.gradeState = 'skipped');
    }
    function queueGrade(run) {
      if (st.destroyed || isGrading(run)) return;
      run.gradeState = 'queued';
      st.gradeQueue.push(run);
      while (st.grading.size < GRADE_SLOTS && st.gradeQueue.length) void grade(st.gradeQueue.shift());
    }
    async function grade(run) {
      st.grading.add(run.runKey);
      run.gradeState = 'grading';
      run.gradeError = '';
      const findings = st.gradeInputs.get(run.runKey);
      try {
        const data = await d.gradeWithPublishedKey(run.paperHash, findings, run.jobId ? { jobId: run.jobId } : undefined);
        if (st.destroyed) return;
        run.metrics = computeRunMetrics(findings, data.answerKey, data.grading);
        run.gradeResult = { model: data.grading?.model || '' };
        run.gradeState = 'graded';
      } catch (error) {
        if (st.destroyed) return;
        if (error?.code === 'job_not_found') { run.gradeState = 'error'; run.gradeError = 'result_expired'; }
        else if (error?.status === 404 || ['not_found', 'not_scoreable'].includes(error?.code)) { run.gradeState = 'skipped'; }
        else { run.gradeState = 'error'; run.gradeError = error?.code || 'grade_failed'; }
      }
      st.grading.delete(run.runKey);
      if (st.gradeQueue.length) void grade(st.gradeQueue.shift());
      changed();
    }

    async function requestCancel(run) {
      run.state = 'cancelling';
      try {
        const data = await d.aiRequest('/v1/ai/jobs/' + encodeURIComponent(run.jobId) + '/cancel', { method: 'POST' });
        if (st.destroyed) return;
        applyJob(run, data?.job);
      } catch {
        schedulePoll(run);
      }
      changed();
    }

    function resetRunForRetry(run, resetKeys, staleUploadKeys) {
      if (isPollFailure(run) && run.jobId) {
        st.pollAttempts.delete(run.runKey);
        Object.assign(run, { state: 'running', error: '' });
        return;
      }
      if (!['failed', 'interrupted'].includes(run.state) || !run.promptText) return;
      if (run.error === 'upload_expired' || run.error === 'invalid_request') staleUploadKeys.add(uploadKey(run));
      st.gradeInputs.delete(run.runKey);
      st.runFindings.delete(run.runKey);
      st.ambiguousRuns.delete(run.runKey);
      st.recoveredRuns.delete(run.runKey);
      Object.assign(run, runDefaults());
      resetKeys.add(uploadKey(run));
    }

    const api = {
      start(runs, opts = {}) {
        const req = Number(opts.concurrency);
        st.slots = Number.isInteger(req) && req >= 1 ? Math.min(req, maxSlots) : maxSlots;
        st.autoGrade = opts.autoGrade !== false;
        st.teamBatchGen = Number.isInteger(opts.teamBatchGen) ? opts.teamBatchGen : null;
        st.runs = runs;
        st.batchId = runs[0]?.batchId || '';
        st.createdAt = new Date(d.nowFn()).toISOString();
        st.startGen = d.getConnectionGen();
        pump();
      },
      pause() { st.paused = true; changed(); },
      // Resume also releases a header-less 429 or a lost response; the next send reuses the same key.
      resume() {
        st.paused = false;
        st.authPaused = false;
        st.startGen = d.getConnectionGen();
        clearBlockedCooldowns();
        kickPolls();
        pump();
      },
      cancelAll() {
        st.cancelled = true;
        clearCooldown('submit');
        clearCooldown('upload');
        for (const run of st.runs) {
          if (run.state === 'pending') run.state = 'cancelled';
          else if (run.state === 'running') void requestCancel(run);
        }
        changed();
      },
      retryFailed() {
        if (genChanged()) { st.authPaused = true; changed(); return; }
        clearBlockedCooldowns();
        const resetKeys = new Set(), staleUploadKeys = new Set();
        const busy = new Set(st.runs.filter(r => ['pending', 'submitting'].includes(r.state)).map(uploadKey));
        for (const run of st.runs) resetRunForRetry(run, resetKeys, staleUploadKeys);
        for (const key of staleUploadKeys) if (!busy.has(key)) st.uploads.delete(key);
        for (const key of resetKeys) if (st.uploadRecovery.get(key)?.failed && !busy.has(key)) st.uploadRecovery.delete(key);
        st.cancelled = false;
        kickPolls();
        pump();
      },
      retryGrade(runKey) {
        const run = runByKey(runKey);
        if (st.destroyed || run?.gradeState !== 'error') return false;
        if (st.gradeInputs.has(runKey)) queueGrade(run);
        else if (st.runFindings.has(runKey)) run.gradeState = 'skipped';
        else { st.gradeRetries.add(runKey); void poll(run); }
        changed();
        return true;
      },
      resumePersisted(storage = d.storage, scope = { apiBase: d.apiBase, authMode: d.authMode, connectionGen: d.getConnectionGen() }) {
        const saved = readPersisted(storage);
        const same = saved?.version === 1 && saved.apiBase === scope.apiBase && saved.authMode === scope.authMode
          && saved.connectionGen === scope.connectionGen;
        if (!same) return null;
        st.autoGrade = typeof saved.autoGrade === 'boolean' ? saved.autoGrade : true;
        st.teamBatchGen = restoredTeamGen(saved);
        Object.assign(st, { batchId: saved.batchId, createdAt: saved.createdAt, startGen: scope.connectionGen });
        st.runs = saved.runs.map(restoreRun);
        for (const run of st.runs) if (run.state === 'completed' && ['queued', 'grading'].includes(run.gradeState)) void poll(run);
        kickPolls();
        changed();
        return st.runs;
      },
      async loadRunFindings(runKey) {
        if (st.destroyed) return { ok: false, reason: 'destroyed' };
        const cached = st.runFindings.get(runKey);
        if (cached) return { ok: true, detail: cached };
        const run = runByKey(runKey);
        if (!run || run.state !== 'completed' || !run.jobId) return { ok: false, reason: 'unavailable' };
        try {
          const job = await readJob(run);
          if (st.destroyed) return { ok: false, reason: 'destroyed' };
          if (job?.state !== 'completed') return { ok: false, reason: 'error' };
          if (!hasResult(job)) { markResultExpired(run, job); notify(); return { ok: false, reason: 'expired' }; }
          const detail = st.runFindings.get(runKey) || hydrateRunResult(run, job.result).detail;
          notify();
          return { ok: true, detail };
        } catch (error) {
          if (st.destroyed) return { ok: false, reason: 'destroyed' };
          if (authError(error)) { st.authPaused = true; notify(); return { ok: false, reason: 'auth' }; }
          return { ok: false, reason: error?.status === 429 ? 'rate_limited' : 'error' };
        }
      },
      getRuns: () => st.runs,
      getRunFindings: runKey => st.runFindings.get(runKey) || null,
      getTeamBatchGen: () => st.teamBatchGen,
      getState: () => ({ runs: st.runs, paused: st.paused, authPaused: st.authPaused, cancelled: st.cancelled,
        cooldown: Object.fromEntries(Object.entries(st.cooldown).map(([k, c]) => [k, c && { blocked: c.blocked, until: c.until, reason: c.reason }])) }),
      summary: () => summarizeBatch(st.runs),
      subscribe(fn) { st.listeners.add(fn); return () => st.listeners.delete(fn); },
      destroy() {
        st.destroyed = true;
        st.runFindings.clear(); st.gradeInputs.clear(); st.gradeQueue.length = 0;
        st.jobReads.clear(); st.gradeRetries.clear(); st.grading.clear();
        for (const timer of st.pollTimers.values()) d.clearTimeoutFn(timer);
        st.pollTimers.clear();
        for (const kind of Object.keys(st.cooldown)) clearCooldown(kind);
        st.listeners.clear();
      },
    };
    return api;
  }

  return Object.freeze({
    STORAGE_KEY, expandMatrix, computeRunMetrics, summarizeBatch, exportRunsCsv, exportSummaryCsv, exportBatchJson,
    createBatchRunner, exportFindingsCsv, inspectPersisted,
  });
});
