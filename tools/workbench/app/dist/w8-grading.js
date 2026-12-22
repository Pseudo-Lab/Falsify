/* Compare the finished blind review with the answer key saved on this device. */
(function (root) {
  'use strict';
  const key = hash => 'falsify.w8.grading.' + hash;
  const badges = {
    pending: ['판정 보류', 'excluded'],
    detected: ['AI가 찾음', 'caught'],
    partial: ['근처를 짚음', 'partial'],
    missed: ['AI가 놓침', 'missed']
  };

  function load(hash, storage) {
    const value = JSON.parse(storage.getItem(key(hash)) || '{}');
    return { edits: value.edits || [], decisions: value.decisions || {} };
  }
  function capture(hash, edits) {
    if (!edits.length) return;
    const entry = load(hash, root.localStorage);
    if (entry.edits.length) return;
    entry.edits = edits.map(edit => {
      const { id, pageIndex, originalText, newText } = edit;
      const context = /^\d+(?:\.\d+)?$/.test(newText) ? root.FalsifyBoothRecipe?.editContext?.(edit) : '';
      return { id, pageIndex, originalText, newText, ...(context ? { context } : {}) };
    });
    root.localStorage.setItem(key(hash), JSON.stringify(entry));
  }

  function canScore(run) {
    if (!Array.isArray(run.findings) || run.partial || (run.status && run.status !== 'ok')) return false;
    const coverage = run.coverage;
    if (coverage?.complete === false || coverage?.batchStatuses?.some(s => s !== 'ok')) return false;
    return !coverage?.resultCoverage?.rejectedItems?.some(item => ['model_abstain', 'model_refusal'].includes(item.code));
  }
  function unlocated(finding) {
    if (['rejected', 'unresolved'].includes(finding.status)) return false;
    return !Number.isInteger(finding.pageIndex) && !finding.evidence?.some(e => Number.isInteger(e.pageIndex));
  }
  function compare(run, edit, saved, scoreable) {
    let match = { verdict: 'pending', links: [] };
    if (scoreable) {
      match = root.FalsifyW8Matcher.match(edit, run.findings);
      if (match.verdict === 'missed' && run.findings.some(unlocated)) match.verdict = 'pending';
    }
    const verdict = Object.hasOwn(badges, saved.verdict) ? saved.verdict : match.verdict;
    const links = Array.isArray(saved.links) ? saved.links : match.links;
    return { edit, verdict, links, match, saved };
  }
  function results(run, storage) {
    if (!run?.fileHash || !storage) return [];
    let data;
    try { data = load(run.fileHash, storage); } catch { return []; }
    const scoreable = Boolean(root.FalsifyW8Matcher) && canScore(run);
    return data.edits.map(edit => {
      const saved = data.decisions[JSON.stringify([run.id, edit.id])] || {};
      return compare(run, edit, saved, scoreable);
    });
  }
  function summary(run, storage) {
    const rows = results(run, storage);
    if (!rows.length) return null;
    const counts = { total: rows.length, pending: 0, detected: 0, partial: 0, missed: 0 };
    for (const row of rows) counts[row.verdict]++;
    return counts;
  }

  function element(tag, text, className) {
    const node = document.createElement(tag);
    if (text !== undefined) node.textContent = text;
    if (className) node.className = className;
    return node;
  }
  function diff(edit) {
    const line = element('p', undefined, 'booth-diff');
    line.append(element('del', edit.originalText), ' → ', element('ins', edit.newText || '(지움)'));
    return line;
  }
  function locateButton(finding, quote) {
    const located = Number.isInteger(finding.pageIndex);
    if (!quote && !located) return null;
    const button = element('button', '원문에서 보기', 'button secondary booth-btn line slim');
    button.type = 'button';
    button.addEventListener('click', () => document.dispatchEvent(new CustomEvent('falsify:blue-locate', {
      detail: { quote, pageIndex: finding.pageIndex, page: located ? finding.pageIndex + 1 : undefined, label: finding.locationLabel || '' }
    })));
    return button;
  }
  function addEvidence(card, row, run) {
    for (const id of row.links) {
      const finding = run.findings.find(f => f.id === id);
      if (!finding) continue;
      const match = row.match.links.includes(id) ? row.match : {};
      const box = element('div', undefined, 'booth-edit-evidence');
      box.append(element('strong', 'BLUE 근거 · ' + id, 'booth-klab'));
      if (match.quote || finding.quote) box.append(element('blockquote', match.quote || finding.quote, 'booth-quote'));
      if (match.rationale || finding.rationale) box.append(element('p', match.rationale || finding.rationale, 'booth-small'));
      const button = locateButton(finding, match.quote || finding.quote || '');
      if (button) box.append(button);
      card.append(box);
    }
  }
  function save(run, edit, field, value, storage) {
    const data = load(run.fileHash, storage);
    const id = JSON.stringify([run.id, edit.id]);
    const decision = { ...data.decisions[id] };
    if (value === null) delete decision[field];
    else decision[field] = value;
    data.decisions[id] = decision;
    storage.setItem(key(run.fileHash), JSON.stringify(data));
    document.dispatchEvent(new CustomEvent('falsify:w8-grading-change', { detail: { fileHash: run.fileHash, runId: run.id } }));
  }
  function correction(row, run, storage, index, verdicts = Object.keys(badges)) {
    const details = element('details', undefined, 'w8-grading-links');
    details.append(element('summary', '판정 보완'));
    const status = element('span', '', 'booth-feedback');
    status.setAttribute('role', 'status');
    function update(field, value) {
      try { save(run, row.edit, field, value, storage); }
      catch { status.textContent = '이 기기에 판정을 저장하지 못했어요.'; }
    }
    const label = element('label', '판정 ', 'w8-grading-select-row');
    const select = element('select');
    select.name = 'grade-verdict-' + index;
    select.add(new Option('자동 판정', 'auto'));
    for (const value of verdicts) select.add(new Option(badges[value][0], value));
    select.value = row.saved.verdict || 'auto';
    select.addEventListener('change', () => update('verdict', select.value === 'auto' ? null : select.value));
    label.append(select);
    details.append(label, status);
    const active = new Set(row.links);
    for (const [fi, finding] of run.findings.entries()) {
      const option = element('label', undefined, 'w8-grading-link-opt');
      const box = element('input');
      box.type = 'checkbox';
      box.name = 'grade-link-' + index + '-' + fi;
      box.checked = active.has(finding.id);
      box.addEventListener('change', () => {
        if (box.checked) active.add(finding.id);
        else active.delete(finding.id);
        update('links', [...active]);
      });
      option.append(box, ' ' + finding.id + ' · ' + (finding.quote || finding.rationale || '').slice(0, 100));
      details.append(option);
    }
    return details;
  }
  function renderCards(host, run, storage) {
    const rows = results(run, storage);
    const previous = [...host.children];
    host.replaceChildren();
    host.hidden = !rows.length;
    if (!rows.length) return;
    host.append(element('h3', '내가 심은 결함', 'booth-klab'));
    rows.forEach((row, index) => {
      const card = element('section', undefined, 'booth-declared-item w8-grading-item');
      const head = element('div', undefined, 'booth-declared-head');
      const [badge, kind] = badges[row.verdict];
      head.append(element('strong', '결함 ' + (index + 1) + ' · ' + (row.edit.pageIndex + 1) + '쪽', 'booth-klab'),
        element('span', badge, 'booth-edit-verdict ' + kind));
      card.append(head, diff(row.edit));
      addEvidence(card, row, run);
      const details = correction(row, run, storage, index);
      const previousCard = previous[index + 1];
      if (previousCard?.dataset.run === run.id && previousCard.querySelector('details')?.open) details.open = true;
      card.dataset.run = run.id;
      card.append(details);
      host.append(card);
    });
  }

  /* Published answer key graded by the server; only the person's overrides are saved on this device. */
  const publishedVerdicts = ['detected', 'partial', 'missed'];
  function publishedRows(run, published, storage) {
    const decisions = load(run.fileHash, storage).decisions;
    const items = new Map((published?.grading?.items || []).map(item => [item.defectId, item]));
    return (published?.answerKey?.defects || []).map(defect => {
      const id = defect.defectId || defect.id;
      const item = items.get(id) || {};
      const match = { verdict: publishedVerdicts.includes(item.verdict) ? item.verdict : 'missed', links: item.matchedFindingIds || [] };
      const saved = decisions[JSON.stringify([run.id, id])] || {};
      const verdict = publishedVerdicts.includes(saved.verdict) ? saved.verdict : match.verdict;
      return { edit: { id }, defect, item, verdict, links: Array.isArray(saved.links) ? saved.links : match.links, match, saved };
    });
  }
  function summaryPublished(run, published, storage) {
    const rows = publishedRows(run, published, storage);
    if (!rows.length && published?.answerKey?.cleanControl !== true) return null;
    const counts = { total: rows.length, detected: 0, partial: 0, missed: 0, pending: 0 };
    for (const row of rows) counts[row.verdict]++;
    const weightedScore = counts.detected + 0.5 * counts.partial;
    const { week, roundLabel, sourceMode } = published.answerKey;
    const meta = { model: published.grading.model, week, roundLabel, sourceMode };
    if (!rows.length) {
      const findings = root.FalsifyW8Blue.projectGradeFindings(run.findings);
      return { ...counts, ...meta, cleanControl: true, findingCount: new Set(findings.map(f => f.id).filter(Boolean)).size,
        strictRecall: null, weightedScore, weightedRecall: null, excludedCount: 0 };
    }
    return {
      ...counts, ...meta,
      strictRecall: Math.round(counts.detected / counts.total * 100),
      weightedScore,
      weightedRecall: Math.round(weightedScore / counts.total * 100),
      excludedCount: (published.grading.excludedMatches || []).length
    };
  }
  function publishedSource(defect, sourceMode) {
    if (sourceMode === 'real-retraction' || defect.kind === 'real-defect') {
      return [element('blockquote', defect.quote, 'booth-quote'), element('p', defect.rationale, 'booth-small')];
    }
    if (defect.before === '') {
      const line = element('p', '(문장 삽입) → ', 'booth-diff');
      line.append(element('ins', defect.after));
      return [line];
    }
    return [diff({ originalText: defect.before, newText: defect.after })];
  }
  function criteria(defect) {
    const details = element('details', undefined, 'w8-grading-criteria');
    details.append(element('summary', '정답 기준 · 탐지 단서'));
    for (const [label, field] of [['탐지 단서', 'detectionCue'], ['적중 기준', 'hitCriteria'], ['부분 적중 기준', 'partialCriteria']]) {
      if (defect[field]) details.append(element('p', label + ' · ' + defect[field], 'booth-small'));
    }
    if (Number.isInteger(defect.pageIndex)) details.append(locateButton(defect, defect.quote || ''));
    return details;
  }
  function renderPublishedCards(host, run, published, storage) {
    const rows = publishedRows(run, published, storage);
    const open = new Set([...host.children].filter(card => card.querySelector?.('.w8-grading-links')?.open).map(card => card.dataset.defect));
    host.replaceChildren();
    const s = summaryPublished(run, published, storage);
    host.hidden = !s;
    if (!s) return;
    if (s.cleanControl) return host.append(element('h3',
      '공개 정답지 AI 채점 · 무결함 대조 · BLUE 지적 ' + s.findingCount + '건 · 모델 ' + s.model, 'booth-klab w8-grade-summary'));
    host.append(element('h3', '공개 정답지 AI 채점 · ' + (s.roundLabel || s.week), 'booth-klab'),
      element('p', '적중 ' + s.detected + '/' + s.total + ' (회수율 ' + s.strictRecall + '% · 부분0.5 환산 ' + s.weightedRecall + '%) · 부분 ' + s.partial + ' · 놓침 ' + s.missed + ' · 모델 ' + s.model, 'booth-small w8-grade-summary'));
    rows.forEach((row, index) => {
      const { defect } = row;
      const card = element('section', undefined, 'booth-declared-item w8-grading-item');
      const head = element('div', undefined, 'booth-declared-head');
      const [badge, kind] = badges[row.verdict];
      const pages = defect.pages?.length > 1 ? defect.pages.join(', ') : defect.page;
      head.append(element('strong', row.edit.id + ' · ' + pages + '쪽', 'booth-klab'),
        element('span', defect.findingType, 'w8-answer-key-badge'),
        element('span', badge, 'booth-edit-verdict ' + kind));
      card.append(head, ...publishedSource(defect, s.sourceMode));
      if (row.item.reason) card.append(element('p', row.item.reason, 'w8-grade-reason'));
      addEvidence(card, row, run);
      const details = correction(row, run, storage, index, publishedVerdicts);
      details.open = open.has(row.edit.id);
      card.dataset.defect = row.edit.id;
      card.append(criteria(defect), details);
      host.append(card);
    });
    const excluded = published.grading.excludedMatches || [];
    if (!excluded.length) return;
    const box = element('section', undefined, 'w8-grade-excluded');
    box.append(element('h3', '원본 기존 오류·공지 외 관찰 (순수 오탐 제외) · ' + excluded.length + '건', 'booth-klab'));
    for (const match of excluded) box.append(element('p', match.findingId + ' · ' + match.issueId + ' — ' + match.reason, 'booth-small'));
    host.append(box);
  }
  root.FalsifyW8Grading = { capture, canScore, summary, renderCards, summaryPublished, renderPublishedCards };
})(window);
