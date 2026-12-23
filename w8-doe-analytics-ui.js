/* Cumulative BLUE history and comparisons. AGPL-3.0-only. */
(function (root, factory) {
  'use strict';
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  root.FalsifyW8DoeAnalyticsUi = api;
})(globalThis, function () {
  'use strict';
  const finite = Number.isFinite;
  const num = x => finite(x) ? String(+x.toFixed(2)) : '—';
  const pct = x => finite(x) ? (100 * x).toFixed(1) + '%' : '—';
  const delta = x => finite(x) ? (x > 0 ? '+' : '') + pct(x) + 'p' : '—';
  const pValue = x => finite(x) ? x.toFixed(4) : '—';
  const secs = x => finite(x) ? num(x) + '초' : '—';
  const gradingHint = '채점 완료 이력이 쌓이면 산점도와 1차 파레토 전선이 표시됩니다. 배치 DOE에서 Confluence 연결 후 자동 채점하거나 기존 완료 실행의 [재채점]을 눌러 주세요.';

  const VERDICT_TEXT = { CHAMPION: '기준 (CHAMPION)', PROMOTE: '승격 (PROMOTE)', HOLD: '보류 (HOLD)', REJECT: '제외 (REJECT)' };
  const verdictText = v => VERDICT_TEXT[v] || v;
  const devNote = '탐색·개발(Dev) 비교용 · 엄격 재현율(strictRecall) 쌍체 부호뒤집기 검정(최소 6편) — 정식 승격은 봉인 금고에서 확정해요.';
  // Entries on the same pixel fan out on a circle whose center is first pulled inside the axes.
  function spreadOverlaps(entries) {
    const groups = new Map(), keyOf = e => Math.round(e.x) + ':' + Math.round(e.y);
    for (const e of entries) groups.set(keyOf(e), [...(groups.get(keyOf(e)) || []), e]);
    const clamp = (v, low, high) => Math.min(high, Math.max(low, v));
    return entries.map(e => {
      const group = groups.get(keyOf(e));
      if (group.length === 1) return e;
      const radius = clamp(5 + 2.5 * group.length, 12, 18);
      const angle = 2 * Math.PI * group.indexOf(e) / group.length - Math.PI / 2;
      return { ...e, crowded: true, x: clamp(group[0].x, 48 + radius, 432 - radius) + radius * Math.cos(angle),
        y: clamp(group[0].y, 36 + radius, 228 - radius) + radius * Math.sin(angle) };
    });
  }

  function mount(host, { doc, root, analytics, team, aiBase, getAvailableModels, onApplyAb, onOpenRun, downloadJson }) {
    let runs = [], normal, configs, effects, weaknesses, report, champion, selected, efficiency;
    let keyKind = 'synthetic-complete', manualKeyKind = false, mixedKinds = false, activeRuns = [];
    let generation = 0, pending, destroyed = false, tokens = false;
    const id = key => 'w8-an-' + key;
    function el(tag, props, ...children) {
      const node = Object.assign(doc.createElement(tag), props);
      node.append(...children);
      return node;
    }
    function button(key, text, click) {
      const props = { type: 'button', className: 'booth-btn line slim' };
      if (key) props.id = id(key);
      const node = el('button', props, text);
      node.addEventListener('click', click);
      return node;
    }
    const card = (key, title, ...kids) => el('section', { id: id(key), className: 'w8-doe-card' },
      el('h2', { className: 'w8-doe-title' }, title), ...kids);
    function table(label, headers, rows) {
      const head = el('tr', {}, ...headers.map(h => el('th', { scope: 'col' }, h)));
      const body = el('tbody', {});
      for (const cells of rows) body.append(el('tr', {}, ...cells.map(v => el('td', {}, typeof v === 'number' ? String(v) : v ?? '—'))));
      const scroll = el('div', { className: 'w8-doe-scroll', tabIndex: 0 },
        el('table', { className: 'w8-doe-table' }, el('thead', {}, head), body));
      scroll.setAttribute('role', 'region');
      scroll.setAttribute('aria-label', label);
      return scroll;
    }

    const status = el('span', { id: id('status'), className: 'booth-small' });
    status.setAttribute('role', 'status');
    const content = el('div', { className: 'w8-an-content' });
    const backup = button('download-json', 'JSON 백업 다운로드', () =>
      downloadJson(doc, { exportedAt: new Date().toISOString(), count: runs.length, items: runs }, 'falsify-blue-archive.json'));
    backup.disabled = true;
    const refresh = () => load(true);
    const keyKindSelect = el('select', { id: id('filter-key-kind'), hidden: true },
      el('option', { value: 'synthetic-complete' }, '합성·완전 키'), el('option', { value: 'natural-partial' }, '자연·부분 키'));
    keyKindSelect.setAttribute('aria-label', '정답지 유형');
    keyKindSelect.addEventListener('change', () => {
      keyKind = keyKindSelect.value;
      manualKeyKind = true;
      render();
    });
    host.replaceChildren(el('div', { className: 'w8-doe-actions' }, button('refresh', '새로고침', refresh), backup, keyKindSelect, status), content);

    function load(force = false) {
      if (destroyed) return;
      if (force || !pending) pending = fetchArchive(++generation);
      return pending;
    }
    async function fetchArchive(gen) {
      status.textContent = '누적 이력을 불러오는 중…';
      const rows = new Map(), cursors = new Set();
      let before;
      try {
        do {
          const path = '/v1/ai/archive?limit=100' + (before ? '&before=' + encodeURIComponent(before) : '');
          const page = await team.aiRequest(aiBase, path, { auth: false });
          if (gen !== generation) return;
          for (const r of page.items) if (!rows.has(r.archiveId)) rows.set(r.archiveId, r);
          before = page.nextBefore;
          if (cursors.has(before)) break;
          cursors.add(before);
        } while (before != null);
      } catch {
        if (gen === generation) {
          pending = null;
          if (rows.size) show(rows, '일부 이력(' + rows.size + '건)만 불러왔어요. 새로고침해 주세요.');
          else status.textContent = '누적 이력을 불러오지 못했어요. 새로고침해 주세요.';
        }
        return;
      }
      show(rows, before != null ? '커서가 반복되어 여기까지 불러왔어요. 새로고침해 주세요.'
        : rows.size ? '' : '아직 누적된 BLUE 실행 이력이 없습니다.');
    }
    function syncKeyKind() {
      const has = kind => runs.some(r => analytics.keyKindOf(r) === kind);
      const hasSynthetic = has('synthetic-complete'), hasNatural = has('natural-partial');
      if (!manualKeyKind || !has(keyKind)) keyKind = hasNatural && !hasSynthetic ? 'natural-partial' : 'synthetic-complete';
      mixedKinds = hasSynthetic && hasNatural;
      keyKindSelect.hidden = !hasNatural;
      keyKindSelect.value = keyKind;
    }
    function show(rows, text) {
      runs = [...rows.values()];
      syncKeyKind();
      backup.disabled = !runs.length;
      status.textContent = text;
      if (runs.length) render();
      else content.replaceChildren(emptyCard());
    }
    function emptyCard() {
      const open = typeof onOpenRun === 'function'
        ? [el('div', { className: 'w8-doe-actions' }, button('open-run', '배치 실행으로 이동', () => onOpenRun()))] : [];
      return card('empty', '누적 이력 비교', el('p', { className: 'w8-doe-note' },
        '배치 DOE를 실행하고 채점하면 설정별 성능 비교가 여기에 쌓여요.'), ...open);
    }

    function svg(tag, attrs, text) {
      const node = doc.createElementNS('http://www.w3.org/2000/svg', tag);
      for (const [key, value] of Object.entries(attrs)) node.setAttribute(key, value);
      if (text != null) node.textContent = text;
      return node;
    }
    function axes(plot, label, max, quality) {
      const tick = (x, y, text, anchor = 'middle') => plot.append(svg('text', { x, y, 'text-anchor': anchor }, text));
      tick(48, 22, '가중 재현율', 'start');
      tick(240, 273, label);
      for (let i = 0; i <= 4; i++) {
        const x = 48 + 96 * i, y = 228 - 48 * i;
        plot.append(svg('line', { x1: 48, x2: 432, y1: y, y2: y }), svg('line', { x1: x, x2: x, y1: 36, y2: 228 }));
        tick(40, y + 4, i * 25 + '%', 'end');
        tick(x, 249, quality ? i * 25 + '%' : num(max * i / 4), !quality && i === 4 ? 'end' : 'middle');
      }
    }
    const points = new Map();
    function point({ c, x: cx, y: cy, frontier, crowded }, hits) {
      const classes = ['w8-an-point', frontier && 'is-frontier', c === champion && 'is-champion'].filter(Boolean).join(' ');
      const circle = svg('circle', { cx, cy, r: Math.min(9, Math.max(5.5, 3 + 1.5 * Math.sqrt(c.scoredN))), tabindex: 0,
        role: 'button', 'data-config-key': c.configKey, 'aria-label': c.label + ' · ' + metrics(c) });
      circle.append(svg('title', {}, c.label + '\n' + metrics(c)));
      const sz = crowded ? 24 : 28;
      const hit = svg('rect', { class: 'w8-an-hit', x: cx - sz / 2, y: cy - sz / 2, width: sz, height: sz, rx: sz / 2, 'aria-hidden': 'true' });
      hits.push(hit);
      const select = () => inspect(c);
      hit.addEventListener('click', select);
      circle.addEventListener('focus', select);
      circle.addEventListener('click', select);
      circle.addEventListener('keydown', e => {
        if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); select(); }
      });
      points.set(circle, { c, classes });
      return circle;
    }
    function scatter(quality, label, xValue) {
      const data = report.leaderboard.filter(c => finite(c.weightedRecall.mean) && finite(xValue(c)))
        .sort((a, b) => xValue(a) - xValue(b));
      if (!data.length) return el('p', { className: 'w8-doe-note w8-an-empty' },
        champion ? '이 축에 표시할 채점 지표가 없습니다.' : gradingHint);
      const plot = svg('svg', { viewBox: '0 0 460 280', role: 'img', 'aria-label': label + ' 대비 가중 재현율과 1차 파레토 전선' });
      const max = quality ? 1 : Math.ceil(xValue(data.at(-1)) / 4) * 4 || 1;
      axes(plot, label, max, quality);
      const entries = data.map(c => ({ c, x: 48 + 384 * xValue(c) / max, y: 228 - 192 * c.weightedRecall.mean,
        frontier: quality ? c.isQualityFrontier : efficiency.has(c.configKey) }));
      const line = entries.filter(e => e.frontier).map(e => e.x + ',' + e.y);
      const hits = [], dots = spreadOverlaps(entries).map(e => point(e, hits));
      // Hit areas stay behind every visible point so a neighbour's area never covers a dot.
      plot.append(...hits, svg('polyline', { class: 'w8-an-frontier', points: line.join(' ') }), ...dots);
      return plot;
    }
    const inspector = el('div', { id: id('inspector'), className: 'w8-doe-note' });
    inspector.setAttribute('aria-live', 'polite');
    const qualityPlot = el('div', { id: id('scatter-quality') });
    const efficiencyPlot = el('div', { id: id('scatter-efficiency') });
    const time = button('eff-time', '소요시간', () => plots(false));
    const cost = button('eff-tokens', '평균 토큰', () => plots(true));
    function plots(useTokens) {
      tokens = useTokens;
      time.setAttribute('aria-pressed', String(!tokens));
      cost.setAttribute('aria-pressed', String(tokens));
      efficiency = analytics.frontierFlags(report.leaderboard, { xKey: tokens ? 'totalTokens.mean' : 'durationSec.median',
        yKey: 'weightedRecall', xHigherBetter: false });
      points.clear();
      qualityPlot.replaceChildren(scatter(true, '정밀도', c => c.effectivePrecision.mean));
      efficiencyPlot.replaceChildren(scatter(false, tokens ? '평균 토큰' : '중앙 소요시간 (초)',
        c => tokens ? c.totalTokens.mean : c.durationSec.median));
      inspect(selected);
      renderBoard();
    }
    function metrics(c) {
      return ['채점 ' + c.scoredN + '/' + c.n, '가중 재현율 ' + pct(c.weightedRecall.mean), '정밀도 ' + pct(c.effectivePrecision.mean),
        '중앙 소요 ' + secs(c.durationSec.median), '평균 토큰 ' + num(c.totalTokens.mean)].join(' · ');
    }
    function flags(c) {
      return [c.isQualityFrontier && '품질', efficiency.has(c.configKey) && '효율'].filter(Boolean).join(' · ') || '—';
    }
    function inspect(c) {
      inspector.hidden = !c;
      if (!c) return inspector.replaceChildren();
      selected = c;
      for (const [circle, p] of points) circle.setAttribute('class', p.classes + (c === p.c ? ' is-selected' : ''));
      const j = report.judgments.find(row => row.configKey === c.configKey);
      inspector.replaceChildren(el('strong', {}, c.label), el('div', {}, metrics(c)),
        el('div', {}, '논문 ' + c.paperCount + '편 · 엄격 재현율 ' + pct(c.strictRecall.mean) + ' · 미매칭 ' + num(c.unmatched.mean)
          + ' · 파레토 ' + flags(c) + ' · ' + verdictText(j.verdict) + ' (' + j.reason + ')'
          + (finite(j.dSR) ? ' · Δ엄격 재현율 ' + delta(j.dSR) : '') + (finite(j.signFlipP) ? ' · 개선 p ' + pValue(j.signFlipP) : '')),
        el('small', {}, '실선은 1차 파레토 전선, 점선 테두리는 기준 설정입니다. 점을 선택해 설정별 지표를 확인하세요.'));
    }

    const board = el('div', { id: id('leaderboard') });
    function summary() {
      const counts = new Map();
      for (const r of normal) {
        const key = analytics.configKeyOf(r);
        counts.set(key, (counts.get(key) || 0) + r.findingCount);
      }
      return table('설정 요약 표', ['설정', '전체 n', '채점 n', '중앙 소요시간', '평균 토큰', '평균 지적 수'],
        configs.slice().sort((a, b) => b.n - a.n).map(c => [c.label, c.n, c.scoredN, secs(c.durationSec.median),
          num(c.totalTokens.mean), num(counts.get(c.configKey) / c.n)]));
    }
    function renderBoard() {
      if (!champion) return board.replaceChildren(summary());
      const rows = report.leaderboard.map((c, i) => {
        const j = report.judgments[i];
        const badge = el('span', { className: 'w8-doe-badge w8-an-badge-' + j.verdict.toLowerCase(), title: j.reason }, verdictText(j.verdict));
        const choose = button('', '기준 선택', () => rank(c.configKey));
        choose.setAttribute('aria-label', c.label + ' 기준 선택');
        choose.disabled = c === champion;
        return [c.label, flags(c), c.scoredN + '/' + c.n, pct(c.weightedRecall.mean), pct(c.effectivePrecision.mean),
          secs(c.durationSec.median), j.k, delta(j.dWR), delta(j.dSR), pValue(j.signFlipP), delta(j.dPrec), badge, choose];
      });
      board.replaceChildren(el('p', { className: 'w8-doe-note' }, devNote), table('Champion vs Challenger 리더보드',
        ['설정', '파레토', '채점/전체', '가중재현율', '정밀도', '중앙 소요', '비교 k', 'Δ가중재현율', 'Δ엄격재현율', '개선 p', 'Δ정밀도', '판정', '기준'], rows));
    }
    function diagnostics() {
      const s = weaknesses.signals;
      const chips = ['시각 생략 ' + s.visualSkipCount, '오라클 불일치 ' + s.oracleMismatchRuns,
        '검증 미적용 ' + s.verifyPassOffRuns, '미매칭 5+ ' + s.highUnmatchedRuns, ...analytics.v2SignalTexts(weaknesses)];
      return [card('weaknesses', '약점 프로파일',
        el('div', { className: 'w8-doe-actions' }, ...chips.map(text => el('span', { className: 'w8-doe-badge' }, text))),
        table('유형별 약점', ['유형', '총 결함', '탐지', '부분', '미탐', '미탐률', '가중재현율'],
          weaknesses.byType.map(t => [t.type, t.n, t.detected, t.partial, t.missedCount, pct(t.missRate), pct(t.weightedRecall)]))),
      card('effects', '대응 주효과', table('대응 주효과', ['요인', '기준 → 비교', '층 k', '유효 실행', 'Δ가중재현율', 'Δ정밀도', 'Δ미매칭', 'Δ소요(초)'],
        effects.flatMap(e => e.comparisons.map(c => [e.factor, e.baseline + ' → ' + c.level, c.strataCount, c.validRunsCount,
          delta(c.deltaWeightedRecall), delta(c.deltaPrecision), num(c.deltaUnmatched), num(c.deltaDurationSec)]))))];
    }

    const message = el('span', { className: 'booth-small' });
    message.setAttribute('role', 'status');
    const recommend = () => analytics.recommendSingleFactorAb(champion, effects, weaknesses, getAvailableModels());
    const apply = button('apply-ab', '추천 단일 요인 A/B DOE 채우기', () => onApplyAb(recommend()));
    const copy = button('copy-brief', '개선 브리프 복사', async () => {
      const clipboard = root.navigator?.clipboard;
      const failure = '복사하지 못했어요. 클립보드 권한을 확인해 주세요.';
      if (!clipboard?.writeText) { message.textContent = failure; return; }
      const leaderboard = report.leaderboard.map(c => ({ ...c, isEfficiencyFrontier: efficiency.has(c.configKey) }));
      const brief = analytics.formatImprovementBrief({ ...report, leaderboard, effects, weaknesses, recommendation: recommend() });
      try {
        await clipboard.writeText(brief);
        message.textContent = '개선 브리프를 클립보드에 복사했어요.';
      } catch { message.textContent = failure; }
    });
    function rank(key) {
      const graded = configs.filter(c => c.scoredN);
      const current = graded.find(c => c.configKey === key);
      report = graded.length ? analytics.rankAndJudge(graded, activeRuns, current?.configKey, { keyKind }) : { leaderboard: [] };
      champion = selected = report.leaderboard.find(c => c.configKey === report.championKey);
      apply.disabled = copy.disabled = !champion;
      message.textContent = champion ? '추천 변경 요인 · ' + recommend().factor : '';
      plots(tokens);
    }
    function historyRow(r) {
      const grade = analytics.isScored(r) ? r.grade : null;
      const recall = analytics.isCleanControl(r) ? '무결함 대조 (지적 ' + (finite(r.grade.cleanFlagCount) ? r.grade.cleanFlagCount : '미기록') + ')' : pct(grade?.weightedRecall);
      const options = [r.twoPassReq && '2P', r.useVisualReq && 'V', r.externalOracleReq && 'O', r.teamUpReq && 'T', r.codeVerifyReq && 'C'].filter(Boolean);
      const total = r.usage ? (r.usage.inputTokens || 0) + (r.usage.outputTokens || 0) : null;
      return [r.completedAt, r.paperSlot, r.model, r.promptLabel, options.join(' · ') || '—', r.findingCount,
        recall, pct(grade?.effectivePrecision), secs(r.durationSec), num(total)];
    }
    function history() {
      const model = el('select', { id: id('filter-model') }, el('option', { value: '' }, '전체 모델'));
      model.setAttribute('aria-label', '모델');
      for (const m of new Set(activeRuns.map(r => r.model))) model.append(el('option', { value: m }, m));
      const graded = el('input', { id: id('filter-graded'), type: 'checkbox' });
      const data = el('div', { className: 'w8-doe-sub' });
      function filter() {
        const rows = activeRuns.filter(r => (!model.value || r.model === model.value) && (!graded.checked || analytics.isScored(r)));
        data.replaceChildren(table('누적 실행 이력 표', ['완료 시각', '논문 슬롯', '모델', '프롬프트', '옵션', '지적',
          '가중재현율', '정밀도', '소요시간', '토큰'], rows.map(historyRow)));
      }
      model.addEventListener('change', filter);
      graded.addEventListener('change', filter);
      filter();
      const cleanCount = activeRuns.filter(analytics.isCleanControl).length;
      const cleanNote = cleanCount ? [el('span', { className: 'booth-small' }, '무결함 대조 ' + cleanCount + '건 별도 집계 (원본 플래그 수 상한 기준)')] : [];
      return card('history', '누적 실행 이력', el('div', { className: 'w8-doe-actions' }, model,
        el('label', { className: 'w8-doe-check' }, graded, '채점 완료만 보기'), ...cleanNote), data);
    }
    function guidance(scoredCount) {
      if (report.leaderboard.length > 1) return [];
      const text = !normal.length ? '일반 채점 실행이 아직 없어 비교 결과가 비어 있어요.'
        : '현재 채점 완료 ' + scoredCount + ' / ' + normal.length + '건 (' + Math.round(scoredCount * 100 / normal.length)
          + '%) · 비교 가능한 채점 설정이 2개 이상 모이면 파레토·주효과 비교가 채워져요.';
      return [el('p', { id: id('guidance'), className: 'w8-doe-note' }, text)];
    }
    function render() {
      activeRuns = analytics.filterByKeyKind(runs, keyKind);
      normal = activeRuns.filter(r => !analytics.isCleanControl(r));
      configs = analytics.aggregateConfigs(normal);
      weaknesses = analytics.analyzeWeaknesses(activeRuns);
      effects = analytics.pooledMainEffects(activeRuns);
      rank(champion?.configKey);
      const scoredCount = normal.filter(analytics.isScored).length;
      const kpis = [['총 누적 실행', normal.length], ['채점 완료', scoredCount],
        ['고유 설정', configs.length], ['고유 논문 슬롯', new Set(normal.map(r => r.paperSlot)).size]];
      const splitNote = mixedKinds ? [el('p', { id: id('key-kind-note'), className: 'w8-doe-note' },
        '합성·완전 키와 자연·부분 키는 지표를 섞지 않고 분리 집계해요. 상단 [정답지 유형]에서 전환할 수 있어요.')] : [];
      content.replaceChildren(...splitNote, el('div', { id: id('kpis') }, ...kpis.map(([name, value]) =>
        el('div', {}, name, el('strong', {}, String(value))))), ...guidance(scoredCount),
      el('div', { className: 'w8-an-plots' }, card('quality', '품질 산점도', qualityPlot),
        card('efficiency', '효율 산점도', el('div', { className: 'w8-an-toggle' }, time, cost), efficiencyPlot)),
      inspector, card('ranking', champion ? 'Champion vs Challenger 리더보드' : '설정 요약', board),
      ...diagnostics(), el('div', { id: id('actions'), className: 'w8-doe-actions' }, copy, apply, message), history());
    }
    function destroy() {
      destroyed = true;
      generation++;
      host.replaceChildren();
    }
    return { load, refresh, destroy };
  }
  return Object.freeze({ mount });
});
