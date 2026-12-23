/* Batch DOE view of the W8 workbench: paper pool, factor matrix, live run queue and DOE dashboard.
   FalsifyW8DoeCore plans, runs and summarises the batch; hosted calls go only through
   FalsifyW8Team.aiRequest. DOE runs never enter the single-paper review, its run events or paper sync. */
(function (root, factory) {
  const api = factory(root);
  if (typeof module === 'object' && module.exports) module.exports = api;
  root.FalsifyW8DoeUi = api;
})(typeof globalThis === 'object' ? globalThis : this, function (root) {
  'use strict';

  const DEFAULT_MODELS = ['claude-fable-5-2', 'gemini-4-neon'];
  const GEMINI_FLEX_EFFORTS = ['low', 'medium', 'high', 'xhigh'];
  const OPTION_FACTORS = [['twoPass', '2단계 자체 검증'], ['useVisual', '그림·수식 시각 첨부'], ['externalOracle', '외부 오라클'],
    ['teamUp', '팀업 분업'], ['codeVerify', '수치 검증']];
  const LEVELS = { off: [false], on: [true], both: [false, true] };
  const LEVEL_LABELS = [['off', 'OFF'], ['on', 'ON'], ['both', '둘 다(A/B)']];
  const ORACLE_SCOPE = '서지 메타데이터(제목·저자·연도·인용문 일부, DOI, NCT)를 외부 API(Crossref/Europe PMC/OpenAlex/DataCite/ClinicalTrials.gov)로 조회합니다.';
  const RUN_STATES = { pending: '대기', uploading: '업로드 중', submitting: '접수 중', queued: '대기열', running: '실행 중', cancelling: '취소 중', completed: '완료', failed: '실패', cancelled: '취소', interrupted: '중단' };
  const FAIL_REASONS = { provider_unavailable: '모델 일시 오류', provider_error: '모델 오류', timeout: '시간 초과',
    invalid_request: '요청 오류', request_failed: '요청 실패', rate_limited: '요청 한도 초과', reloaded: '새로고침으로 중단됨' };
  const TEAM_STALE = 'Confluence 연결이 바뀌어 이전 팀 배치는 이어서 실행할 수 없어요.';
  const TERMINAL = new Set(['completed', 'failed', 'cancelled', 'interrupted']);
  const KEY_LABELS = { findingType: '결함 유형', difficulty: '난이도', externalLookupRequired: '외부 조회 필요', total: '결함 수', detected: '탐지', partial: '부분', missed: '놓침', weightedRecall: 'Weighted Recall', strictRecall: 'Strict Recall', n: 'n' };

  /* Same page-wide cache as w8-blue.js: only the unauthenticated, public capabilities are shared. */
  function publicCapabilities(base, load) {
    const cache = root.__falsifyPublicCaps || (root.__falsifyPublicCaps = new Map());
    const key = String(base).replace(/\/+$/, '');
    let pending = cache.get(key);
    if (!pending) {
      pending = load();
      cache.set(key, pending);
      pending.catch(() => { if (cache.get(key) === pending) cache.delete(key); });
    }
    return pending;
  }

  function formatServerQueue(q) {
    const valid = q && [q.running, q.queued].every(n => Number.isInteger(n) && n >= 0) && Number.isInteger(q.capacity) && q.capacity > 0;
    if (!valid) return '';
    const busy = q.queued > 0 || q.running >= q.capacity;
    const level = busy ? '혼잡' : q.running >= Math.ceil(q.capacity * 0.7) ? '보통' : '여유';
    const models = Object.entries(q.byModel || {}).filter(([, c]) => Number.isInteger(c) && c > 0)
      .sort((a, b) => b[1] - a[1]).map(([m, c]) => m + ' ' + c);
    return '서버 현황 · 실행 중 ' + q.running + ' / ' + q.capacity + ' · 대기 ' + q.queued + ' (' + level + ')' + (models.length ? ' · ' + models.join(', ') : '');
  }
  function el(doc, tag, props, ...kids) {
    const node = doc.createElement(tag);
    for (const [key, value] of Object.entries(props || {})) {
      if (key === 'text') node.textContent = value;
      else if (/^(?:aria-|data-)|^(?:for|role|accept)$/.test(key)) node.setAttribute(key, value);
      else node[key] = value;
    }
    for (const kid of kids) if (kid !== null && kid !== undefined && kid !== false) node.append(kid);
    return node;
  }
  function on(node, type, fn) { node.addEventListener(type, fn); return node; }
  function detailSummary(detail) {
    const status = detail.status === 'abstain' ? '유보(abstain)' : detail.status === 'refusal' ? '거절(refusal)' : '';
    return [status, detail.partial && '부분 검토', '탐지 ' + detail.findings.length + '건',
      detail.rejectedCount > 0 && '제외 ' + detail.rejectedCount + '건'].filter(Boolean).join(' · ');
  }
  function findingItem(doc, f) {
    const label = [f.id, f.findingType, f.verdictLabel, f.severity, f.segmentId, f.locationLabel].filter(Boolean).join(' · ');
    const quote = text => text && el(doc, 'blockquote', { className: 'w8-doe-quote', text });
    return el(doc, 'li', { className: 'w8-doe-finding' },
      el(doc, 'strong', { text: label }), quote(f.quote), el(doc, 'div', { text: f.rationale }),
      f.uncertainty && el(doc, 'div', { text: '불확실성 · ' + f.uncertainty }),
      ...f.evidence.map(e => el(doc, 'div', { className: 'w8-doe-ev' },
        el(doc, 'div', { text: ['근거', e.segmentId, e.relation].filter(Boolean).join(' · ') }), quote(e.quote))));
  }
  function detailRow(doc, detail) {
    const list = detail.findings.length
      ? el(doc, 'ol', { className: 'w8-doe-findings' }, ...detail.findings.map(f => findingItem(doc, f)))
      : el(doc, 'div', { text: '탐지된 결함이 없어요.' });
    return el(doc, 'tr', { className: 'w8-doe-detail-row' },
      el(doc, 'td', { colSpan: 12 }, el(doc, 'strong', { text: detailSummary(detail) }), list));
  }
  function pct(value) { return Number.isFinite(value) ? (value * 100).toFixed(1) + '%' : '—'; }
  function delta(value) { return Number.isFinite(value) ? (value > 0 ? '+' : '') + (value * 100).toFixed(1) + '%p' : '—'; }
  function num(value) { return Number.isFinite(value) ? (Number.isInteger(value) ? String(value) : value.toFixed(2)) : '—'; }
  function secs(value) { return Number.isFinite(value) ? Math.round(value) + '초' : '—'; }
  function stat(s, fmt = pct) { return s && Number.isFinite(s.mean) ? fmt(s.mean) + (Number.isFinite(s.sd) ? ' ± ' + fmt(s.sd) : '') : '—'; }
  function cellValue(key, value) {
    if (typeof value === 'number') return /recall|precision|rate/i.test(key) ? pct(value) : num(value);
    return value === null || value === undefined ? '—' : String(value);
  }
  function levelName(levels) { return levels.length > 1 ? 'both' : levels[0] ? 'on' : 'off'; }
  function positiveInt(value, fallback) { const n = Number(value); return Number.isInteger(n) && n >= 1 ? n : fallback; }
  function optionFlags(x) { return [x.twoPass && '2P', x.useVisual && 'V', x.externalOracle && 'O', x.teamUp && 'T', x.codeVerify && 'C'].filter(Boolean).join('·') || '—'; }
  async function sha256Hex(cryptoApi, bytes) {
    const digest = await cryptoApi.subtle.digest('SHA-256', bytes);
    return Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, '0')).join('');
  }
  const uniqueItems = items => [...new Map(items.map(item => [item.attachmentId, item])).values()];
  async function blobBytes(blob) { return new Uint8Array(await blob.arrayBuffer()); }
  function teamPromptText(raw) {
    const text = String(raw || '').replace(/^\uFEFF/, '').trim();
    if (!text.startsWith('{')) return text;
    try { const parsed = JSON.parse(text); return String(parsed.prompt || parsed.instructions || parsed.text || '').trim(); } catch { return text; }
  }
  function isGeminiModel(model, caps) {
    return /^(?:gemini-|agy(?:-|$))/i.test(model) || caps?.modelProviders?.[model] === 'agy-cli';
  }
  function modelEfforts(model, caps) {
    const efforts = Array.isArray(caps?.efforts) ? caps.efforts : [];
    return isGeminiModel(model, caps) ? efforts.filter(e => GEMINI_FLEX_EFFORTS.includes(e)) : efforts;
  }
  function effortFor(model, caps) {
    const efforts = modelEfforts(model, caps);
    if (isGeminiModel(model, caps)) return efforts.includes('high') ? 'high' : efforts[0] || '';
    if (efforts.includes(caps.blueDefaultEffort)) return caps.blueDefaultEffort;
    return efforts.includes('high') ? 'high' : efforts[0] || '';
  }
  function answerKeyBadge(paper) {
    if (paper.error) return paper.error;
    if (!paper.hash) return paper.source === 'team' ? 'PDF 불러오는 중…' : '파일 확인 중…';
    if (paper.answerKey === undefined) return '정답지 확인 중…';
    if (!paper.answerKey) return '미채점 (Confluence 미연결)';
    return paper.answerKey.available ? '공개 정답지 ✓ (' + paper.answerKey.week + ' · ' + paper.answerKey.defectCount + '결함)' : '정답지 없음';
  }
  function elapsedLabel(runs, now) {
    const starts = runs.map(r => r.startedAt).filter(Boolean);
    if (!starts.length) return '';
    const end = runs.some(r => !TERMINAL.has(r.state)) ? now : Math.max(...runs.map(r => r.completedAt || 0));
    const total = Math.max(0, Math.round((end - Math.min(...starts)) / 1000));
    return ' · 경과 ' + Math.floor(total / 60) + '분 ' + (total % 60) + '초';
  }
  function activeCooldown(cool, now) {
    if (!cool) return null;
    if (typeof cool.retryAfterSec === 'number') return cool;
    const entries = Object.values(cool).filter(Boolean);
    if (!entries.length) return null;
    const block = entries.find(c => c.blocked);
    if (block) return { blocked: true, reason: block.reason || 'rate_limited', retryAfterSec: 0 };
    const maxUntil = Math.max(...entries.map(c => Number(c.until) || 0));
    return maxUntil > now ? { blocked: false, reason: 'rate_limited', retryAfterSec: Math.ceil((maxUntil - now) / 1000) } : null;
  }
  function shouldShowReconnect(state, active, aiAuth, connected, teamStale) {
    if (teamStale && connected) return false;
    return Boolean(state?.authPaused || (!connected && teamStale) || (active && aiAuth && !connected));
  }
  function queueAlert(state, teamStale = false, connected = false) {
    if (teamStale) return TEAM_STALE + ' 현재 연결로 새 실험을 시작해 주세요.';
    if (state?.authPaused) return 'Confluence 연결이 끊기거나 계정이 바뀌어 새 실행을 멈췄어요. 다시 연결하면 같은 인증으로 이어서 실행해요.';
    const cool = activeCooldown(state?.cooldown, Date.now());
    if (!cool) return '';
    if (cool.blocked && cool.reason === 'server') return '서버 오류로 접수 여부를 확인할 수 없어요. 잠시 뒤 [실패만 재시도]를 눌러 주세요.';
    if (cool.blocked && cool.reason === 'network') return '서버 응답을 받지 못했어요. 잠시 뒤 [실패만 재시도]를 눌러 주세요.';
    return cool.retryAfterSec > 0 ? '서버 요청 한도에 도달했어요. ' + cool.retryAfterSec + '초 뒤 자동으로 이어서 실행해요.' : '서버 요청 한도에 도달했어요. 잠시 뒤 [실패만 재시도]로 다시 보내 주세요.';
  }
  function queueControls(state, runs, cool, teamStale = false, canRetryRun = null) {
    const active = runs.some(r => !TERMINAL.has(r.state));
    if (teamStale) return { active, canStart: true, canPauseToggle: false, canRetry: false, canCancel: false };
    const defaultRetry = r => r.error === 'poll_failed' ? r.state === 'failed' && r.jobId
      : ['failed', 'interrupted'].includes(r.state) && r.promptText;
    const hasRetryableRun = runs.some(r => (canRetryRun ? canRetryRun(r) : defaultRetry(r)));
    const hasManualBlock = Boolean(cool && (cool.blocked || !(cool.retryAfterSec > 0)));
    const canRetry = !state?.authPaused && !state?.paused && (hasRetryableRun || hasManualBlock);
    return { active, canStart: !active, canCancel: active, canRetry, canPauseToggle: active || Boolean(state?.paused && (hasRetryableRun || hasManualBlock)) };
  }
  async function callAi(team, aiBase, aiAuth, path, opts = {}) {
    const isUpload = path === '/v1/ai/uploads';
    const body = !isUpload && typeof opts.body === 'string' ? JSON.parse(opts.body) : opts.body;
    const rawName = opts.headers?.['X-Falsify-File-Name'] || opts.headers?.['x-falsify-file-name'] || '';
    const fileName = opts.fileName || (rawName ? decodeURIComponent(rawName) : 'paper.pdf');
    try {
      return await team.aiRequest(aiBase, path, { method: opts.method, body, ...(isUpload ? { fileName } : {}), auth: !!aiAuth });
    } catch (err) {
      if (err && typeof err === 'object' && err.retryAfter === undefined) err.retryAfter = err.retryAfterSec;
      throw err;
    }
  }
  function downloadJson(doc, text, filename) {
    const view = doc.defaultView || root;
    const url = view.URL.createObjectURL(new view.Blob([text], { type: 'application/json' }));
    el(doc, 'a', { href: url, download: filename }).click();
    view.setTimeout(() => view.URL.revokeObjectURL(url), 1000);
  }

  // Every collaborator can be injected for tests; the page uses the globals the other scripts define.
  function resolveDeps(host, options) {
    const pick = (key, name) => options[key] || root[name];
    return {
      doc: options.doc || host.ownerDocument || root.document,
      team: pick('team', 'FalsifyW8Team'), core: pick('core', 'FalsifyW8DoeCore'), blue: pick('blue', 'FalsifyW8Blue'),
      csv: pick('csv', 'FalsifyW8Csv'), grading: pick('grading', 'FalsifyW8Grading'),
      presets: pick('prompts', 'FalsifyPromptInstructions')?.PRESETS?.blue || [],
      config: pick('config', 'FalsifyCloudConfig') || {},
      storage: pick('storage', 'localStorage'), cryptoApi: pick('crypto', 'crypto'),
      paperSync: pick('paperSync', 'FalsifyW8PaperSync'),
    };
  }

  function mount(host, options = {}) {
    const { doc, team, core, blue, csv, grading, presets, config, storage, cryptoApi, paperSync } = resolveDeps(host, options);
    const authBase = paperSync?.resolveAuthBase ? paperSync.resolveAuthBase(doc, config.apiBase) : (config.apiBase || '');
    const reconnect = options.reconnect || (() => team.connect({ ...(authBase ? { base: authBase } : {}), paperLibrary: true }).then(refreshTeam));
    const aiBase = config.hostedAi?.apiBase || '';
    const presetText = tier => presets.find(p => p.tier === tier)?.prompt || '';
    const st = {
      openRuns: new Set(), loadingRuns: new Set(), exportingFindings: false,
      caps: null, papers: [], localSeq: 0, attachments: [], attCursor: '', teamPrompts: [], promptCursor: '', customSeq: 0,
      prompts: [
        { id: 'p0', label: '기본 BLUE (P0 v8.2)', text: presetText('P0'), selected: true, privatePrompt: false },
        { id: 'p2', label: '교차 검증 BLUE (P2 v8.2)', text: presetText('P2'), selected: false, privatePrompt: false },
      ],
      models: new Set(), effortByModel: {}, levels: Object.fromEntries(OPTION_FACTORS.map(([key]) => [key, 'off'])),
      consent: false, authMode: '', aiAuth: false, runner: null, bytesByHash: new Map(), retrying: false, canStart: true, autoHint: false,
      clock: 0, shown: false, destroyed: false, sessionGen: team.connectionGeneration(),
      attLoading: null, promptLoading: null, scopeMismatch: null, analyticsStale: false, analyticsSig: '', batchCreatedAt: '', batchSkippedNotes: [],
    };
    // Session memory only: a new connection generation empties each cache on its next use, and a failed load is forgotten.
    const answerKeyCache = { gen: null, pending: null };
    const paperCache = { gen: null, entries: new Map() };
    const n = { levelSelects: {} };
    let analyticsUi;
    const td = value => el(doc, 'td', { text: String(value ?? '') });
    const thead = labels => el(doc, 'thead', {}, el(doc, 'tr', {}, ...labels.map(text => el(doc, 'th', { scope: 'col', text }))));
    const table = (labels, body, label) => el(doc, 'div', { className: 'w8-doe-scroll', tabIndex: 0, role: 'region', 'aria-label': label }, el(doc, 'table', { className: 'w8-doe-table' }, thead(labels), body));
    const button = (text, fn, props) => on(el(doc, 'button', { type: 'button', className: 'booth-btn line slim', text, ...props }), 'click', fn);
    const section = (title, ...kids) => el(doc, 'section', { className: 'w8-doe-card' }, el(doc, 'h2', { className: 'w8-doe-title', text: title }), ...kids);
    const fieldset = (legend, ...kids) => el(doc, 'fieldset', { className: 'w8-doe-fieldset' }, el(doc, 'legend', { text: legend }), ...kids);
    const field = (label, input) => el(doc, 'label', { className: 'w8-doe-field' }, el(doc, 'span', { text: label }), input);
    function checkbox(label, checked, fn) {
      const input = on(el(doc, 'input', { type: 'checkbox', checked }), 'change', () => fn(input.checked));
      return el(doc, 'label', { className: 'w8-doe-check' }, input, el(doc, 'span', { text: label }));
    }
    const currentRuns = () => st.runner?.getState()?.runs || [];
    const readyPapers = () => st.papers.filter(p => p.hash && p.bytes);
    const needsTeam = () => st.papers.some(p => p.source === 'team') || st.prompts.some(p => p.selected && p.id.startsWith('team:'));
    const isOpenAi = () => config.openAccess?.enabled === true || st.caps?.openAccess?.enabled === true;
    const aiNeedsAuth = () => team.isConnected() && !isOpenAi();

    /* ---------- papers ---------- */
    function loadAnswerKeyIndex() {
      if (!team.isConnected()) return Promise.resolve(null);
      const gen = team.connectionGeneration();
      if (answerKeyCache.gen !== gen) Object.assign(answerKeyCache, { gen, pending: null });
      if (!answerKeyCache.pending) {
        const pending = team.listAnswerKeyMetas().then(res => (res && typeof res.items === 'object' && res.items ? res.items : {}));
        answerKeyCache.pending = pending;
        pending.catch(() => { if (answerKeyCache.pending === pending) answerKeyCache.pending = null; });
      }
      return answerKeyCache.pending;
    }
    async function lookupAnswerKey(hash) {
      let index;
      try { index = await loadAnswerKeyIndex(); }
      catch { return team.isConnected() ? team.getAnswerKeyMeta(hash).catch(() => ({ available: false })) : null; }
      if (!index) return null;
      const hit = index[hash];
      return hit ? { available: true, week: hit.week, defectCount: hit.defectCount } : { available: false };
    }
    function loadTeamPdf(attachmentId) {
      const gen = team.connectionGeneration();
      if (paperCache.gen !== gen) { paperCache.gen = gen; paperCache.entries.clear(); }
      let pending = paperCache.entries.get(attachmentId);
      if (!pending) {
        pending = team.getPaperAttachment(attachmentId).then(blobBytes).then(async bytes => ({ bytes, hash: await sha256Hex(cryptoApi, bytes) }));
        paperCache.entries.set(attachmentId, pending);
        pending.catch(() => { if (paperCache.entries.get(attachmentId) === pending) paperCache.entries.delete(attachmentId); });
      }
      return pending;
    }
    function dropStaleTeamState() {
      const before = st.papers.length + st.prompts.length;
      const current = p => team.isConnected() && p.gen === team.connectionGeneration();
      st.papers = st.papers.filter(p => p.source !== 'team' || current(p));
      st.prompts = st.prompts.filter(p => !p.id.startsWith('team:') || current(p));
      return before !== st.papers.length + st.prompts.length;
    }
    async function fillPaper(paper, bytes, hash) {
      paper.bytes = bytes;
      paper.hash = hash || await sha256Hex(cryptoApi, bytes);
      const gen = team.connectionGeneration();
      if (!team.isConnected()) { paper.answerKey = null; return; }
      paintPapers();
      const meta = await lookupAnswerKey(paper.hash);
      if (team.connectionGeneration() !== gen) {
        if (paper.source === 'local' && !team.isConnected()) paper.answerKey = null;
        if (dropStaleTeamState()) paintPrompts();
        return;
      }
      paper.answerKey = meta;
    }
    async function addTeamPaper(item) {
      const gen = team.connectionGeneration();
      const paper = { key: 'att:' + item.attachmentId, attachmentId: item.attachmentId, source: 'team', label: item.title, hash: '', bytes: null, gen };
      st.papers.push(paper);
      paintPapers();
      const loaded = await loadTeamPdf(item.attachmentId).catch(err => ({ error: err.message || 'PDF를 받지 못했어요.' }));
      if (team.connectionGeneration() !== gen) { dropStaleTeamState(); paintPrompts(); return; }
      if (loaded.error) paper.error = loaded.error;
      else await fillPaper(paper, loaded.bytes, loaded.hash);
      paintPapers();
    }
    const isPdfBytes = b => b.length >= 5 && b[0] === 0x25 && b[1] === 0x50 && b[2] === 0x44 && b[3] === 0x46 && b[4] === 0x2d;
    function reportPdfMatch(added, waiting) {
      const hashes = added.map(p => p.hash).filter(Boolean);
      if (!waiting.length || !hashes.length) return;
      setStatus(waiting.some(r => hashes.includes(r.paperHash)) ? ''
        : '선택한 PDF는 이전 실패 실험의 논문과 해시가 달라요. 이전 실패 작업을 재시도하려면 원래 PDF를 선택해 주세요.');
      paintQueue();
    }
    async function addLocalFiles(files) {
      const runner = st.runner, waiting = runsNeedingPdf();
      const added = files.map(file => ({ key: 'local:' + ++st.localSeq, source: 'local', label: file.name, file, hash: '', bytes: null }));
      st.papers.push(...added);
      paintPapers();
      await Promise.all(added.map(async paper => {
        try {
          const bytes = await blobBytes(paper.file);
          if (!isPdfBytes(bytes)) paper.error = 'PDF 파일만 추가할 수 있어요.';
          else await fillPaper(paper, bytes);
        } catch { paper.error = 'PDF를 읽지 못했어요.'; }
        paintPapers();
      }));
      if (!st.destroyed && st.runner === runner) reportPdfMatch(added, waiting);
    }
    function removePaper(key) { st.papers = st.papers.filter(p => p.key !== key); paintPapers(); }
    async function refreshAnswerKeys() {
      const gen = team.connectionGeneration();
      const unknown = st.papers.filter(p => p.hash && !p.answerKey);
      await Promise.all(unknown.map(async p => {
        const meta = await lookupAnswerKey(p.hash);
        if (team.connectionGeneration() === gen) p.answerKey = meta;
      }));
    }
    async function fetchPage(list, cursor, map) {
      const res = await list(cursor ? { cursor } : {});
      const items = (Array.isArray(res?.items) ? res.items : []).filter(item => item?.attachmentId).map(map);
      return { items, cursor: typeof res?.nextCursor === 'string' ? res.nextCursor : '' };
    }
    async function loadAttachments(more) {
      if (more && st.attLoading) return;
      const load = st.attLoading = team.isConnected() ? {} : null;
      if (!load) { st.attachments = []; st.attCursor = ''; n.attStatus.textContent = '팀 PDF는 Confluence에 연결하면 고를 수 있어요.'; return paintPapers(); }
      if (!more) void loadAnswerKeyIndex().catch(() => {});
      n.attStatus.textContent = '팀 PDF 목록을 불러오는 중…';
      n.attMore.disabled = true;
      try {
        const page = await fetchPage(team.listPaperAttachments, more && st.attCursor, i => ({ attachmentId: String(i.attachmentId), title: String(i.title || '첨부 PDF') }));
        if (st.attLoading !== load) return;
        st.attachments = more ? uniqueItems(st.attachments.concat(page.items)) : page.items;
        st.attCursor = page.cursor;
        n.attStatus.textContent = st.attachments.length ? '' : '팀 공간에 PDF 첨부가 없어요.';
      } catch (err) {
        if (st.attLoading !== load) return;
        n.attStatus.textContent = err.message || '팀 PDF 목록을 불러오지 못했어요.';
      }
      st.attLoading = null;
      paintPapers();
    }
    function attachmentRow(item) {
      const key = 'att:' + item.attachmentId;
      const paper = st.papers.find(p => p.key === key);
      const box = checkbox(item.title, !!paper, checked => (checked ? void addTeamPaper(item) : removePaper(key)));
      return el(doc, 'li', { className: 'w8-doe-item' }, box, paper ? el(doc, 'span', { className: 'w8-doe-badge', text: answerKeyBadge(paper) }) : null);
    }
    function localRow(paper) {
      return el(doc, 'li', { className: 'w8-doe-item' }, el(doc, 'span', { className: 'w8-doe-name', text: paper.label }),
        el(doc, 'span', { className: 'w8-doe-badge', text: answerKeyBadge(paper) }), button('빼기', () => removePaper(paper.key)));
    }
    function modeNote() {
      if (isOpenAi()) {
        return team.isConnected()
          ? '공개 AI 서버로 실행하고, 공개 정답지가 있는 논문은 자동 채점해요.'
          : '로컬 PDF만 고르면 Confluence 연결 없이 공개 실행할 수 있어요. 공개 실행 결과는 채점하지 않아요.';
      }
      if (needsTeam()) return '팀 PDF나 팀 프롬프트가 있어 Confluence 인증으로만 실행해요. 연결이 끊기면 새 실행을 멈추고 다시 연결을 기다려요.';
      return team.isConnected()
        ? 'Confluence 인증으로 실행하고, 공개 정답지가 있는 논문은 자동 채점해요.'
        : '로컬 PDF만 고르면 Confluence 연결 없이 공개 실행할 수 있어요. 공개 실행 결과는 채점하지 않아요.';
    }
    function paintPapers() {
      n.mode.textContent = modeNote();
      n.attConnect.hidden = team.isConnected();
      n.attMore.hidden = !st.attCursor;
      n.attMore.disabled = Boolean(st.attLoading);
      n.attList.replaceChildren(...st.attachments.map(attachmentRow));
      n.localList.replaceChildren(...st.papers.filter(p => p.source === 'local').map(localRow));
      paintPreview();
      if (st.runner) paintQueue();
    }

    /* ---------- factors ---------- */
    async function loadCaps() {
      try {
        st.caps = await (aiNeedsAuth()
          ? team.aiRequest(aiBase, '/v1/ai/capabilities', { auth: true })
          : publicCapabilities(aiBase, () => team.aiRequest(aiBase, '/v1/ai/capabilities', { auth: false })));
        n.capsStatus.textContent = st.caps.enabled === false ? '이 서버에서는 내장 BLUE 실행이 꺼져 있어요.' : '';
      } catch (err) {
        st.caps = null;
        n.capsStatus.textContent = 'AI 서버 정보를 불러오지 못했어요. ' + (err.message || '');
        return;
      }
      const models = Array.isArray(st.caps.models) ? st.caps.models : [];
      st.models = new Set([...st.models].filter(m => models.includes(m)));
      if (!st.models.size) st.models = new Set(DEFAULT_MODELS.filter(m => models.includes(m)));
      if (!st.models.size && models.length) st.models.add(models[0]);
      st.effortByModel = Object.fromEntries(models.map(model => {
        const prev = st.effortByModel[model];
        const allowed = modelEfforts(model, st.caps);
        return [model, allowed.includes(prev) ? prev : effortFor(model, st.caps)];
      }));
      const cap = positiveInt(st.caps.limits?.activeJobsPerOwner, 1);
      n.concurrency.max = cap;
      n.concurrency.value = String(Math.min(positiveInt(n.concurrency.value, 8), cap));
    }
    async function loadTeamPrompts(more) {
      if (more && st.promptLoading) return;
      const load = st.promptLoading = team.isConnected() ? {} : null;
      if (!load) { st.teamPrompts = []; st.promptCursor = ''; return paintPrompts(); }
      n.promptMore.disabled = true;
      try {
        const page = await fetchPage(team.listBluePrompts, more && st.promptCursor, i => ({ attachmentId: String(i.attachmentId), label: String(i.label || i.title || '팀 프롬프트') }));
        if (st.promptLoading !== load) return;
        st.teamPrompts = more ? uniqueItems(st.teamPrompts.concat(page.items)) : page.items;
        st.promptCursor = page.cursor;
      } catch (err) {
        if (st.promptLoading !== load) return;
        n.promptStatus.textContent = err.message || '팀 프롬프트를 불러오지 못했어요.';
      }
      st.promptLoading = null;
      paintPrompts();
    }
    function removePrompt(id) { st.prompts = st.prompts.filter(p => p.id !== id); paintPrompts(); }
    async function addTeamPrompt(item) {
      const gen = team.connectionGeneration();
      const prompt = { gen, id: 'team:' + item.attachmentId, label: 'W8 팀 · ' + item.label, text: '', selected: true, privatePrompt: true, loading: true };
      st.prompts.push(prompt);
      paintPrompts();
      const stale = () => team.connectionGeneration() !== gen || !st.prompts.includes(prompt);
      const discard = () => { st.prompts = st.prompts.filter(p => p !== prompt); dropStaleTeamState(); paintPrompts(); };
      try {
        const data = await team.getBluePrompt(item.attachmentId);
        if (stale()) return discard();
        prompt.text = teamPromptText(data?.text);
      } catch (err) {
        if (!stale()) n.promptStatus.textContent = err.message || '팀 프롬프트를 불러오지 못했어요.';
        return discard();
      }
      prompt.loading = false;
      paintPrompts();
    }
    function newCustomPrompt() {
      const seq = ++st.customSeq;
      const prompt = { id: 'user:' + seq, label: '사용자 프롬프트 ' + seq, text: '', selected: true, privatePrompt: true, custom: true };
      st.prompts.push(prompt);
      return prompt;
    }
    function addCustomPrompt() { newCustomPrompt(); paintPrompts(); }
    function customRow(prompt) {
      const area = on(el(doc, 'textarea', { rows: 4, value: prompt.text, 'aria-label': prompt.label }), 'input', () => { prompt.text = area.value; paintPreview(); if (st.runner) paintQueue(); });
      const limit = positiveInt(st.caps?.limits?.maxPromptChars, 0);
      if (limit) area.maxLength = limit;
      return el(doc, 'div', { className: 'w8-doe-custom' },
        checkbox(prompt.label, prompt.selected, checked => { prompt.selected = checked; paintPreview(); }),
        area, button('삭제', () => removePrompt(prompt.id)));
    }
    function teamPromptRow(item) {
      const id = 'team:' + item.attachmentId;
      const chosen = st.prompts.find(p => p.id === id);
      return checkbox(item.label + (chosen?.loading ? ' (불러오는 중…)' : ''), !!chosen, checked => (checked ? void addTeamPrompt(item) : removePrompt(id)));
    }
    function paintPrompts() {
      const builtin = st.prompts.filter(p => p.id === 'p0' || p.id === 'p2');
      n.builtinPrompts.replaceChildren(...builtin.map(p => checkbox(p.label, p.selected, checked => { p.selected = checked; paintPapers(); })));
      n.teamPrompts.replaceChildren(...st.teamPrompts.map(teamPromptRow));
      n.promptMore.hidden = !st.promptCursor;
      n.promptMore.disabled = Boolean(st.promptLoading);
      n.customPrompts.replaceChildren(...st.prompts.filter(p => p.custom).map(customRow));
      const limit = positiveInt(st.caps?.limits?.maxPromptChars, 0);
      n.promptLimit.textContent = limit ? '프롬프트 하나당 서버 한도 ' + limit.toLocaleString('ko-KR') + '자까지 보낼 수 있어요.' : '';
      paintPapers();
    }
    function effortSelect(model) {
      const caps = st.caps || {};
      const efforts = modelEfforts(model, caps);
      const opts = efforts.map(value => el(doc, 'option', { value, text: value }));
      const select = el(doc, 'select', {
        className: 'w8-doe-effort', 'aria-label': model + ' 추론 강도',
        disabled: !st.models.has(model) || !efforts.length,
      }, ...opts);
      select.value = st.effortByModel[model] || effortFor(model, caps);
      on(select, 'change', () => { st.effortByModel[model] = select.value; paintPreview(); });
      return select;
    }
    function modelRow(model, onToggle) {
      const select = effortSelect(model);
      const box = checkbox(model, st.models.has(model), checked => {
        if (checked) st.models.add(model); else st.models.delete(model);
        select.disabled = !checked || !modelEfforts(model, st.caps).length;
        onToggle?.();
        paintPreview();
      });
      return el(doc, 'div', { className: 'w8-doe-model' }, box, select);
    }
    function claudeSummary(claudeModels) {
      const picked = claudeModels.filter(m => st.models.has(m));
      if (!picked.length) return 'Claude · 선택 안 함';
      return picked.length === 1 ? 'Claude · ' + picked[0] : 'Claude · ' + picked.length + '개 선택';
    }
    function claudeGroup(claudeModels) {
      const summary = el(doc, 'summary', { className: 'w8-doe-group-btn' });
      const details = el(doc, 'details', { className: 'w8-doe-group', id: 'w8-doe-claude-group' });
      const sync = () => {
        summary.textContent = claudeSummary(claudeModels);
        details.setAttribute('data-selected', String(claudeModels.some(m => st.models.has(m))));
      };
      const menu = el(doc, 'div', { className: 'w8-doe-group-menu' }, ...claudeModels.map(m => modelRow(m, sync)));
      details.append(summary, menu);
      on(details, 'keydown', event => {
        if (event.key !== 'Escape' || !details.open) return;
        event.preventDefault();
        details.open = false;
        summary.focus?.();
      });
      sync();
      return details;
    }
    function paintModels() {
      const models = Array.isArray(st.caps?.models) ? st.caps.models : [];
      const claude = models.filter(m => m.startsWith('claude-'));
      if (claude.length < 2) { n.models.replaceChildren(...models.map(m => modelRow(m))); return; }
      const nodes = [];
      let placed = false;
      for (const model of models) {
        if (model.startsWith('claude-')) {
          if (!placed) { nodes.push(claudeGroup(claude)); placed = true; }
        } else nodes.push(modelRow(model));
      }
      n.models.replaceChildren(...nodes);
    }
    function factorSelect(key, label) {
      const select = el(doc, 'select', { 'aria-label': label }, ...LEVEL_LABELS.map(([value, text]) => el(doc, 'option', { value, text })));
      select.value = st.levels[key];
      n.levelSelects[key] = select;
      on(select, 'change', () => { st.levels[key] = select.value; n.oracle.hidden = st.levels.externalOracle === 'off'; paintPreview(); });
      return field(label, select);
    }
    function buildSpec(batchId) {
      const caps = st.caps || {};
      return {
        batchId,
        papers: readyPapers().map(p => ({ hash: p.hash, label: p.label, hasAnswerKey: !!p.answerKey?.available,
          ...(p.attachmentId ? { attachmentId: p.attachmentId } : {}) })),
        models: [...st.models],
        prompts: st.prompts.filter(p => p.selected && p.text.trim()).map(p => ({ id: p.id, label: p.label, text: p.text.trim(), privatePrompt: p.privatePrompt })),
        ...Object.fromEntries(OPTION_FACTORS.map(([key]) => [key + 'Levels', LEVELS[st.levels[key]]])),
        repeats: positiveInt(n.repeats.value, 1),
        effortByModel: Object.fromEntries([...st.models].map(model => [model, st.effortByModel[model] || effortFor(model, caps)])),
      };
    }
    function invalidCountError() {
      const invalid = (input, max) => {
        const text = String(input.value).trim();
        return !/^\d+$/.test(text) || Number(text) < 1 || Number(text) > max;
      };
      if (invalid(n.repeats, Infinity)) return '반복 횟수는 1 이상의 정수로 입력해 주세요.';
      const cap = positiveInt(st.caps?.limits?.activeJobsPerOwner, 1);
      // The cap is unknown until the server limits load, and startProblem reports missing limits first.
      return st.caps && invalid(n.concurrency, cap) ? '동시 실행 수는 1~' + cap + ' 사이의 정수로 입력해 주세요.' : '';
    }
    function syncStartDisabled(canStart = st.canStart) {
      st.canStart = canStart;
      n.start.disabled = !canStart || st.retrying || st.papers.length === 0;
    }
    function paintPreview() {
      const spec = buildSpec('preview');
      const plan = core.expandMatrix(spec, st.caps || {});
      const uploads = new Set(spec.papers.map(p => p.hash)).size;
      const limits = st.caps?.limits || {};
      const problem = invalidCountError();
      n.preview.textContent = problem || '총 ' + plan.totalCount + '건 (= 논문 ' + plan.paperCount + ' × 조건 ' + plan.cellCount + ' × 반복 ' + spec.repeats + ') · 업로드 ' + uploads + '회(중복 제거)'
        + (st.papers.length === 0 ? ' · 위에서 로컬 PDF를 추가하거나 Confluence 팀 PDF를 골라 주세요.' : '');
      n.notes.replaceChildren(...plan.skippedNotes.map(note => el(doc, 'li', { text: String(note) })));
      n.limits.textContent = limits.jobsPerOwnerHour ? '서버 한도: 시간당 ' + limits.jobsPerOwnerHour + '건 · 동시 ' + positiveInt(limits.activeJobsPerOwner, 1) + '건'
        + (!problem && plan.totalCount > limits.jobsPerOwnerHour ? ' · 이번 실험 ' + plan.totalCount + '건은 시간당 한도를 넘어 중간에 대기할 수 있어요.' : '') : '';
      syncStartDisabled();
      return plan;
    }

    /* ---------- live queue ---------- */
    // A user-action message replaces the automatic retry hint and is not overwritten by it.
    function setStatus(text) { st.autoHint = false; n.queueStatus.textContent = text; }
    const pdfBytesFor = hash => st.bytesByHash.get(hash) || readyPapers().find(p => p.hash === hash)?.bytes;
    function builtinPromptText(promptId) {
      if (promptId === 'p0') return presetText('P0');
      if (promptId === 'p2') return presetText('P2');
      return '';
    }
    function canHydratePrompt(run) {
      if (run.promptText) return true;
      if (!run.promptId) return false;
      if (builtinPromptText(run.promptId)) return true;
      return run.promptId.startsWith('team:') && team.isConnected();
    }
    function canHydratePdf(run) {
      return Boolean(pdfBytesFor(run.paperHash) || (run.paperAttachmentId && team.isConnected()));
    }
    const runsNeedingPdf = () => (teamBatchStale() ? [] : currentRuns().filter(r => ['failed', 'interrupted'].includes(r.state)
      && r.error !== 'poll_failed' && canHydratePrompt(r) && !canHydratePdf(r)));
    // Reloaded runs keep only P1, P2, …; name the paper again from what this session can match.
    function displayPaperLabel(run) {
      if (run.paperLabel && !/^P\d+$/.test(run.paperLabel)) return run.paperLabel;
      const known = st.papers.find(p => p.hash && p.hash === run.paperHash)?.label
        || (run.paperAttachmentId && st.attachments.find(a => a.attachmentId === run.paperAttachmentId)?.title);
      return known || (run.paperLabel || 'P1') + (run.paperHash ? ' (' + run.paperHash.slice(0, 8) + ')' : '');
    }
    function canRetryRun(run) {
      if (run.error === 'poll_failed') return Boolean(run.state === 'failed' && run.jobId);
      if (!['failed', 'interrupted'].includes(run.state)) return false;
      return Boolean(run.promptText || (canHydratePrompt(run) && canHydratePdf(run)));
    }
    function unrecoverableHint(runs, canRetry, state, teamStale) {
      if (canRetry || state?.paused || state?.authPaused || teamStale) return '';
      const stuck = runs.filter(r => ['failed', 'interrupted'].includes(r.state) && r.error !== 'poll_failed' && !canRetryRun(r));
      if (!stuck.length) return '';
      if (stuck.some(r => !canHydratePrompt(r))) return '새로고침 후 사용자 프롬프트 원문이 비워져 [실패만 재시도]를 쓸 수 없어요. 새 실험으로 실행해 주세요.';
      const missing = [...new Set(stuck.map(displayPaperLabel))].join(', ');
      return '새로고침 후 PDF(' + missing + ')가 메모리에서 비워져 있어요. 위에서 같은 PDF를 다시 선택하면 [실패만 재시도]가 활성화돼요.';
    }
    function syncRetryHint(runs, canRetry, state, teamStale) {
      const hint = unrecoverableHint(runs, canRetry, state, teamStale);
      if (hint && (!n.queueStatus.textContent || st.autoHint)) { n.queueStatus.textContent = hint; st.autoHint = true; }
      else if (!hint && st.autoHint) { n.queueStatus.textContent = ''; st.autoHint = false; }
    }
    async function hydrateRun(run, promptCache) {
      if (!pdfBytesFor(run.paperHash)) {
        const loaded = await loadTeamPdf(run.paperAttachmentId);
        if (loaded.hash !== run.paperHash) throw new Error('팀 PDF 내용이 이전 실험과 달라 재시도할 수 없어요.');
        st.bytesByHash.set(run.paperHash, loaded.bytes);
      }
      if (!run.promptText) {
        const local = builtinPromptText(run.promptId);
        if (local) run.promptText = local;
        else {
          if (!promptCache.has(run.promptId)) promptCache.set(run.promptId, teamPromptText((await team.getBluePrompt(run.promptId.slice(5)))?.text));
          const text = promptCache.get(run.promptId);
          if (!text) throw new Error('팀 프롬프트를 불러오지 못했어요.');
          run.promptText = text;
        }
      }
    }
    async function hydrateAndRetry(runner, targets) {
      st.retrying = true;
      setStatus('실패한 작업의 PDF·프롬프트를 다시 불러오는 중…');
      paintQueue();
      const promptCache = new Map();
      try {
        for (const run of targets) {
          await hydrateRun(run, promptCache);
          if (st.destroyed || st.runner !== runner) return;
          if (teamBatchStale()) return setStatus(TEAM_STALE);
        }
        setStatus('');
        runner.retryFailed();
        void refreshServerQueue();
      } catch (err) {
        if (!st.destroyed && st.runner === runner) setStatus(teamBatchStale() ? TEAM_STALE : err?.message || '실패한 작업을 재시도할 데이터를 불러오지 못했어요.');
      } finally {
        if (!st.destroyed && st.runner === runner) { st.retrying = false; paintQueue(); }
      }
    }
    function retryFailedBatch() {
      const runner = st.runner;
      if (!runner || st.retrying) return;
      if (teamBatchStale()) return paintQueue();
      const runs = runner.getState()?.runs || [];
      const needHydration = runs.filter(r => ['failed', 'interrupted'].includes(r.state) && r.error !== 'poll_failed'
        && (!r.promptText || !pdfBytesFor(r.paperHash)) && canHydratePrompt(r) && canHydratePdf(r));
      if (needHydration.length) { void hydrateAndRetry(runner, needHydration); return; }
      setStatus('');
      runner.retryFailed();
      void refreshServerQueue();
    }
    function createRunner(authMode, bytesByHash = new Map(), aiAuth = authMode === 'atl') {
      st.bytesByHash = bytesByHash;
      const runner = core.createBatchRunner({
        // Closed deployments keep the auth mode they started with; open-access AI runs unsigned.
        aiRequest: (path, opts) => callAi(team, aiBase, aiAuth, path, opts),
        getPdfBytes: hash => pdfBytesFor(hash),
        gradeWithPublishedKey: (fileHash, findings, opts) => {
          if (st.destroyed || st.runner !== runner || !teamDetailAllowed())
            return Promise.reject(Object.assign(new Error('auth'), { status: 401, code: 'auth_required' }));
          return team.gradeWithPublishedKey(fileHash, findings, opts);
        },
        caps: st.caps, apiBase: aiBase, authMode, aiAuth,
        getConnectionGen: () => team.connectionGeneration(),
        storage,
        normalizeFindings: blue?.normalizeHostedFindings,
        projectGradeFindings: blue?.projectGradeFindings,
        canScore: grading?.canScore,
        nowFn: () => Date.now(),
        setTimeoutFn: (fn, ms) => root.setTimeout(fn, ms),
        clearTimeoutFn: id => root.clearTimeout(id),
        cryptoApi,
      });
      runner.subscribe(() => { markAnalyticsStale(currentRuns()); paintQueue(); });
      return runner;
    }
    function markAnalyticsStale(runs) {
      const completed = runs.filter(r => r.state === 'completed');
      const sig = completed.length + ':' + completed.filter(r => r.gradeState === 'graded').length;
      if (completed.length && sig !== st.analyticsSig) Object.assign(st, { analyticsSig: sig, analyticsStale: true });
    }
    function startProblem(plan) {
      if (!st.caps) return 'AI 서버 정보를 불러오지 못했어요. 잠시 후 다시 열어 주세요.';
      const countError = invalidCountError();
      if (countError) return countError;
      if (st.papers.some(p => (!p.hash || p.answerKey === undefined) && !p.error)) return 'PDF와 정답지 여부를 확인하는 중이에요. 잠시 후 다시 눌러 주세요.';
      const picked = st.prompts.filter(p => p.selected);
      if (picked.length && !picked.some(p => p.text.trim())) return '선택한 프롬프트 내용이 비어 있어요. 내용을 입력하거나 기본 프롬프트를 골라 주세요.';
      if (!plan.totalCount) return '논문, 모델, 프롬프트를 하나 이상 골라 주세요.';
      if (needsTeam() && !team.isConnected()) return '팀 PDF·팀 프롬프트는 Confluence에 연결해야 실행할 수 있어요.';
      if (st.levels.externalOracle !== 'off' && !st.consent) return '외부 오라클 전송 범위에 동의해야 실행할 수 있어요.';
      return '';
    }
    function startBatch() {
      if (dropStaleTeamState()) paintPrompts();
      const problem = startProblem(paintPreview());
      setStatus(problem);
      if (problem) return;
      st.runner?.destroy();
      clearDetailUi();
      st.authMode = team.isConnected() ? 'atl' : 'public';
      st.aiAuth = aiNeedsAuth();
      st.runner = createRunner(st.authMode, new Map(readyPapers().map(p => [p.hash, p.bytes])), st.aiAuth);
      const plan = core.expandMatrix(buildSpec(cryptoApi.randomUUID()), st.caps);
      // An empty signature lets a batch with the same counts as the last one refresh the analytics too.
      Object.assign(st, { scopeMismatch: null, analyticsSig: '', batchCreatedAt: new Date().toISOString(), batchSkippedNotes: plan.skippedNotes });
      const cap = positiveInt(st.caps.limits?.activeJobsPerOwner, 1);
      void st.runner.start(plan.runs, { concurrency: Math.min(positiveInt(n.concurrency.value, 1), cap), autoGrade: n.autoGrade.checked,
        ...(needsTeam() ? { teamBatchGen: team.connectionGeneration() } : {}) });
      paintQueue();
      void refreshServerQueue();
    }
    const teamBatchStale = () => Boolean(st.runner && st.runner.getTeamBatchGen() !== null && !teamDetailAllowed());
    function togglePause() {
      if (teamBatchStale()) return paintQueue();
      if (st.runner?.getState()?.paused) st.runner.resume();
      else st.runner?.pause();
    }
    async function reconnectAndResume() {
      const runner = st.runner;
      try { await reconnect(); } catch (err) {
        if (!st.destroyed && st.runner === runner) n.alert.textContent = err.message || 'Confluence에 연결하지 못했어요.';
        return;
      }
      if (st.destroyed || st.runner !== runner) return;
      if (team.isConnected() && runner?.getState()?.authPaused && !teamBatchStale()) runner.resume();
      paintQueue();
    }
    function clearDetailUi() { st.openRuns.clear(); st.loadingRuns.clear(); st.exportingFindings = false; }
    function onStorage() {
      if (dropStaleTeamState()) paintPrompts(); else paintPapers();
      if (!teamDetailAllowed()) clearDetailUi();
      paintQueue();
    }
    function stateLabel(run) {
      const label = RUN_STATES[run.state] || run.state;
      if (run.state === 'failed' && run.error === 'upload_expired') return label + ' · PDF 재선택 필요';
      if (run.state === 'failed' && run.error === 'poll_failed') return label + ' · 상태 조회 재시도';
      if (['failed', 'interrupted'].includes(run.state) && FAIL_REASONS[run.error]) return label + ' · ' + FAIL_REASONS[run.error];
      if (run.state === 'completed' && run.gradeError === 'result_expired') return label + ' · 보관 만료';
      if (run.gradeState === 'error') return label + ' · 채점 실패';
      return run.gradeState === 'graded' ? label + ' · 채점됨' : label;
    }
    function teamDetailAllowed() {
      const tgen = st.runner ? st.runner.getTeamBatchGen() : null;
      return tgen === null || (Number.isInteger(tgen) && team.isConnected() && team.connectionGeneration() === tgen);
    }
    const detailErrorText = reason => ({ expired: '결과 보관 기간이 만료됐어요.', auth: 'Confluence에 다시 연결해 주세요.',
      rate_limited: '요청이 많아요. 잠시 후 다시 시도해 주세요.' })[reason] || '결과를 불러오지 못했어요. 다시 시도해 주세요.';
    async function openDetail(runKey) {
      const runner = st.runner;
      if (!runner || st.destroyed || !teamDetailAllowed() || st.loadingRuns.has(runKey)) return;
      st.loadingRuns.add(runKey); setStatus(''); paintQueue();
      const res = await runner.loadRunFindings(runKey);
      if (st.destroyed || st.runner !== runner) return;
      st.loadingRuns.delete(runKey);
      if (!teamDetailAllowed()) { clearDetailUi(); return paintQueue(); }
      if (res.ok) st.openRuns.add(runKey);
      else setStatus(detailErrorText(res.reason));
      paintQueue();
    }
    function detailToggleButton(run, detail) {
      const key = run.runKey, open = st.openRuns.has(key);
      if (detail) return button('결과 (' + detail.findings.length + ')', () => {
        if (!teamDetailAllowed()) { clearDetailUi(); return paintQueue(); }
        if (open) st.openRuns.delete(key);
        else st.openRuns.add(key);
        paintQueue();
      }, { 'aria-expanded': String(open) });
      if (run.state !== 'completed' || !run.jobId) return null;
      const loading = st.loadingRuns.has(key), count = run.observed?.findingCount;
      const label = Number.isInteger(count) ? '결과 (' + count + ')' : '결과 불러오기';
      return button(loading ? '불러오는 중…' : label, () => void openDetail(key), { disabled: loading });
    }
    function runRows(run) {
      const m = run.metrics;
      const allowed = teamDetailAllowed();
      const regrade = allowed && run.gradeState === 'error' && run.gradeError !== 'result_expired'
        && button('재채점', () => { if (teamDetailAllowed()) st.runner?.retryGrade(run.runKey); });
      const modelLabel = run.effort ? run.model + ' (' + run.effort + ')' : run.model;
      const scores = m?.cleanControl ? ['대조', '—', num(m.cleanFlagCount)] : [pct(m?.weightedRecall), pct(m?.effectivePrecision), num(m?.U_count)];
      const values = [run.seq, displayPaperLabel(run), modelLabel, run.promptLabel, optionFlags(run), run.repeatIndex, stateLabel(run), ...scores, secs(run.durationSec)];
      const detail = allowed && st.runner?.getRunFindings(run.runKey);
      const row = el(doc, 'tr', {}, ...values.map(td), el(doc, 'td', {}, regrade, allowed && detailToggleButton(run, detail)));
      return detail && st.openRuns.has(run.runKey) ? [row, detailRow(doc, detail)] : [row];
    }
    function paintProgress(runs, counts) {
      n.progress.max = counts.total || 1;
      n.progress.value = counts.completed + counts.failed + counts.cancelled + counts.interrupted;
      const countText = runs.length
        ? '완료 ' + counts.completed + ' · 실행 중 ' + counts.running + ' · 대기 ' + counts.pending + ' · 실패 ' + (counts.failed + counts.interrupted) + ' · 취소 ' + counts.cancelled
        : '아직 실행한 실험이 없어요.';
      // Live region: rewrite it only when a count changes; the ticking clock stays outside it.
      if (n.progressText.textContent !== countText) n.progressText.textContent = countText;
      n.elapsed.textContent = elapsedLabel(runs, Date.now());
    }
    function scopeMismatchAlert(runs) {
      if (runs.length || !st.scopeMismatch) return '';
      return '이전 ' + (st.scopeMismatch.authMode === 'atl' ? 'Confluence 연결' : '비연결 상태') + '에서 실행한 배치(' + st.scopeMismatch.count
        + '건)는 연결 변경으로 복원하지 않았어요. 새 실험을 시작하면 이전 기록이 교체됩니다.';
    }
    function paintQueue() {
      if (st.destroyed) return;
      const connected = team.isConnected(), teamStale = teamBatchStale();
      if (teamStale) clearDetailUi();
      const state = st.runner?.getState() || null;
      const runs = state?.runs || [];
      const summary = core.summarizeBatch(runs);
      const { active, canRetry, canPauseToggle, canStart, canCancel } = queueControls(state, runs, activeCooldown(state?.cooldown, Date.now()), teamStale, canRetryRun);
      paintProgress(runs, summary.counts);
      syncStartDisabled(canStart);
      n.pause.disabled = !canPauseToggle;
      n.pause.textContent = state?.paused ? '재개' : '일시정지';
      n.retry.disabled = !canRetry || st.retrying;
      n.cancel.disabled = !canCancel;
      n.reconnect.hidden = !shouldShowReconnect(state, active, st.aiAuth, connected, teamStale);
      n.alert.textContent = scopeMismatchAlert(runs) || queueAlert(state, teamStale, connected);
      syncRetryHint(runs, canRetry, state, teamStale);
      n.rows.replaceChildren(...runs.flatMap(runRows));
      paintDashboard(summary, runs);
      if (active && !st.clock) st.clock = root.setInterval(() => {
        paintProgress(currentRuns(), core.summarizeBatch(currentRuns()).counts);
        n.alert.textContent = queueAlert(st.runner?.getState() || null, teamBatchStale(), team.isConnected());
      }, 1000);
      if (!active && st.clock) { root.clearInterval(st.clock); st.clock = 0; }
    }

    /* ---------- dashboard & export ---------- */
    function effectCard(effect) {
      const rows = effect.comparisons.map(c => el(doc, 'tr', {}, td(c.levelLabel), td(delta(c.deltaWeightedRecall)), td(delta(c.deltaPrecision)), td(c.strataCount), td(c.validRunsCount)));
      return el(doc, 'article', { className: 'w8-doe-effect' }, el(doc, 'h4', { text: effect.factorLabel }),
        el(doc, 'p', { className: 'booth-small', text: '옵션 요청 효과 · 기준 수준 ' + effect.baselineLabel }),
        table(['비교 수준', 'Δ 가중재현율', 'Δ 정밀도', '공통 층 k', '유효 반복 n'], el(doc, 'tbody', {}, ...rows), effect.factorLabel + ' 주효과 표'));
    }
    const cellLabel = cell => [cell.model, cell.promptLabel, optionFlags(cell)].join(' · ');
    function cellRow(cell) {
      return el(doc, 'tr', {}, td(cellLabel(cell)), td(cell.scoredN + '/' + cell.plannedN), td(stat(cell.weightedRecall)), td(stat(cell.strictRecall)),
        td(stat(cell.effectivePrecision)), td(stat(cell.unmatched, num)), td(stat(cell.durationSec, secs)));
    }
    function paperRows(cell) {
      return (cell.perPaper || []).map(p => el(doc, 'tr', {}, td(cellLabel(cell)), td(p.paperLabel || 'P' + (p.paperIndex + 1)), td(stat(p.weightedRecall)), td(p.weightedRecall?.n ?? '')));
    }
    function statTable(title, rows) {
      if (!Array.isArray(rows) || !rows.length) return null;
      const keys = Object.keys(rows[0]).filter(key => rows[0][key] === null || typeof rows[0][key] !== 'object');
      return el(doc, 'section', { className: 'w8-doe-stat' }, el(doc, 'h4', { text: title }),
        table(keys.map(key => KEY_LABELS[key] || key), el(doc, 'tbody', {}, ...rows.map(row => el(doc, 'tr', {}, ...keys.map(key => td(cellValue(key, row[key])))))), title + ' 표'));
    }
    const hasDetailSource = r => r.state === 'completed' && (st.runner?.getRunFindings(r.runKey) || r.jobId);
    function paintDashboard(summary, runs) {
      n.exportFindings.disabled = !teamDetailAllowed() || st.exportingFindings || !runs.some(hasDetailSource);
      n.exportFindings.textContent = st.exportingFindings ? '지적 불러오는 중…' : '지적 CSV (15열)';
      n.dashboard.hidden = !runs.length;
      n.effects.replaceChildren(...summary.mainEffects.map(effectCard));
      n.cells.replaceChildren(...summary.cells.map(cellRow));
      n.perPaper.replaceChildren(...summary.cells.flatMap(paperRows));
      n.types.replaceChildren(...[statTable('공식 결함 유형별', summary.byType), statTable('난이도별', summary.byDifficulty), statTable('외부 조회 여부별', summary.byExternal)].filter(Boolean));
    }
    async function exportFindings() {
      const runner = st.runner, details = new Map();
      const current = () => !st.destroyed && st.runner === runner && teamDetailAllowed();
      if (!runner || !current() || st.exportingFindings) return;
      st.exportingFindings = true; setStatus(''); paintQueue();
      const targets = currentRuns().filter(hasDetailSource);
      let reason;
      try {
        for (const run of targets) {
          const cached = runner.getRunFindings(run.runKey);
          const res = cached ? { ok: true, detail: cached } : await runner.loadRunFindings(run.runKey);
          if (!current()) return;
          if (res.ok) details.set(run.runKey, res.detail);
          else reason = res.reason;
        }
        if (!details.size) { setStatus(detailErrorText(reason)); return; }
        const { participant } = csv.loadProfile(storage);
        const text = core.exportFindingsCsv(targets.filter(r => details.has(r.runKey)), k => details.get(k), { participant });
        if (!current()) return;
        csv.triggerDownload(doc, text, 'falsify-doe-findings.csv');
        if (reason) setStatus('보관 만료 또는 조회 실패로 ' + (targets.length - details.size) + '건 제외했어요.');
      } finally {
        if (!st.destroyed && st.runner === runner) { st.exportingFindings = false; paintQueue(); }
      }
    }
    const exportRuns = () => csv.triggerDownload(doc, core.exportRunsCsv(currentRuns()), 'falsify-doe-runs.csv');
    const exportSummary = () => csv.triggerDownload(doc, core.exportSummaryCsv(core.summarizeBatch(currentRuns())), 'falsify-doe-summary.csv');
    function exportJson() {
      const runs = currentRuns(), now = new Date().toISOString();
      const meta = { createdAt: st.batchCreatedAt || now, exportedAt: now, authMode: st.authMode, skippedNotes: st.batchSkippedNotes };
      downloadJson(doc, core.exportBatchJson(runs, core.summarizeBatch(runs), meta), 'falsify-doe-batch.json');
    }

    /* ---------- layout ---------- */
    function buildPapers() {
      n.mode = el(doc, 'p', { className: 'w8-doe-note' });
      n.attStatus = el(doc, 'p', { className: 'booth-feedback', role: 'status' });
      n.attConnect = button('Confluence 연결', () => void reconnect().catch(err => { n.attStatus.textContent = err.message; }));
      n.attList = el(doc, 'ul', { className: 'w8-doe-list', id: 'w8-doe-att-list' });
      n.attMore = button('더 보기', () => void loadAttachments(true), { hidden: true });
      n.file = el(doc, 'input', { type: 'file', accept: 'application/pdf,.pdf', multiple: true, id: 'w8-doe-files' });
      on(n.file, 'change', () => { const files = [...n.file.files]; n.file.value = ''; void addLocalFiles(files); });
      n.localList = el(doc, 'ul', { className: 'w8-doe-list', id: 'w8-doe-local-list' });
      return section('1 · 논문 풀', n.mode,
        el(doc, 'div', { className: 'w8-doe-sub' }, el(doc, 'span', { className: 'booth-klab', text: 'Confluence 팀 PDF' }), n.attStatus, n.attConnect, n.attList, n.attMore),
        el(doc, 'div', { className: 'w8-doe-sub' }, el(doc, 'label', { className: 'booth-klab', for: 'w8-doe-files', text: '로컬 PDF (여러 개 선택 가능)' }), n.file, n.localList));
    }
    function buildFactors() {
      n.capsStatus = el(doc, 'p', { className: 'booth-feedback', role: 'status' });
      n.models = el(doc, 'div', { className: 'w8-doe-checks', id: 'w8-doe-models' });
      n.builtinPrompts = el(doc, 'div', { className: 'w8-doe-checks' });
      n.teamPrompts = el(doc, 'div', { className: 'w8-doe-checks', id: 'w8-doe-team-prompts' });
      n.promptMore = button('팀 프롬프트 더 보기', () => void loadTeamPrompts(true), { hidden: true });
      n.promptStatus = el(doc, 'p', { className: 'booth-feedback', role: 'status' });
      n.customPrompts = el(doc, 'div', { className: 'w8-doe-customs' });
      n.promptLimit = el(doc, 'p', { className: 'booth-small' });
      n.oracleConsent = on(el(doc, 'input', { type: 'checkbox' }), 'change', () => { st.consent = n.oracleConsent.checked; });
      n.oracle = el(doc, 'div', { className: 'w8-doe-oracle', id: 'w8-doe-oracle', hidden: true }, el(doc, 'p', { className: 'booth-small', text: ORACLE_SCOPE }),
        el(doc, 'label', { className: 'w8-doe-check' }, n.oracleConsent, '이 실험에서 외부 조회 전송에 동의합니다.'));
      n.repeats = on(el(doc, 'input', { type: 'number', min: 1, step: 1, value: '2', id: 'w8-doe-repeats' }), 'input', () => paintPreview());
      n.concurrency = on(el(doc, 'input', { type: 'number', min: 1, step: 1, value: '8', id: 'w8-doe-concurrency' }), 'input', () => paintPreview());
      n.autoGrade = el(doc, 'input', { type: 'checkbox', checked: true, id: 'w8-doe-autograde' });
      n.preview = el(doc, 'p', { className: 'w8-doe-preview', id: 'w8-doe-preview', 'aria-live': 'polite' });
      n.notes = el(doc, 'ul', { className: 'w8-doe-notes' });
      n.limits = el(doc, 'p', { className: 'booth-small', id: 'w8-doe-limits' });
      return section('2 · DOE 요인 매트릭스', n.capsStatus,
        el(doc, 'fieldset', { className: 'w8-doe-fieldset' }, el(doc, 'legend', { text: '모델 및 추론 강도 (effort)' }), n.models),
        fieldset('프롬프트', n.builtinPrompts, n.teamPrompts, n.promptMore, n.promptStatus, n.customPrompts,
          button('+ 사용자 프롬프트 추가', addCustomPrompt, { id: 'w8-doe-add-prompt' }), n.promptLimit),
        fieldset('실행 옵션', ...OPTION_FACTORS.map(([key, label]) => factorSelect(key, label)), n.oracle),
        el(doc, 'div', { className: 'w8-doe-grid' }, field('반복 횟수', n.repeats), field('동시 실행 수', n.concurrency),
          el(doc, 'label', { className: 'w8-doe-check' }, n.autoGrade, el(doc, 'span', { text: '자동 채점 (공개 정답지가 있는 논문만)' }))),
        n.preview, n.notes, n.limits);
    }
    function buildQueue() {
      n.serverQueue = el(doc, 'p', { className: 'w8-doe-note', id: 'w8-doe-server-queue', 'aria-live': 'polite', hidden: true });
      n.start = button('실험 시작', startBatch, { className: 'booth-btn ink slim', id: 'w8-doe-start' });
      n.pause = button('일시정지', togglePause, { id: 'w8-doe-pause', disabled: true });
      n.retry = button('실패만 재시도', retryFailedBatch, { id: 'w8-doe-retry', disabled: true });
      n.cancel = button('전체 취소', () => st.runner.cancelAll(), { id: 'w8-doe-cancel', disabled: true });
      n.reconnect = button('Confluence 다시 연결', () => void reconnectAndResume(), { id: 'w8-doe-reconnect', hidden: true });
      n.queueStatus = el(doc, 'p', { className: 'booth-feedback', role: 'status', id: 'w8-doe-queue-status' });
      n.alert = el(doc, 'p', { className: 'w8-doe-alert', role: 'status', id: 'w8-doe-alert' });
      n.progress = el(doc, 'progress', { className: 'w8-doe-progress', 'aria-labelledby': 'w8-doe-progress-text', max: 1, value: 0 });
      n.progressText = el(doc, 'p', { className: 'booth-small', id: 'w8-doe-progress-text', role: 'status', 'aria-live': 'polite' });
      n.elapsed = el(doc, 'span', { className: 'booth-small', id: 'w8-doe-elapsed' });
      n.rows = el(doc, 'tbody', { id: 'w8-doe-rows' });
      return section('3 · 실시간 실행 큐', n.serverQueue, el(doc, 'div', { className: 'w8-doe-actions' }, n.start, n.pause, n.retry, n.cancel, n.reconnect),
        n.queueStatus, n.alert, n.progress, el(doc, 'div', { className: 'w8-doe-actions' }, n.progressText, n.elapsed),
        table(['순번', '논문', '모델', '프롬프트', '옵션(2P/V/O/T/C)', '반복', '상태', '가중재현율', '정밀도', 'U', '소요시간', '동작'], n.rows, '실시간 실행 큐 표'),
        el(doc, 'p', { className: 'booth-small', text: '2P=2단계 검증 · V=시각 첨부 · O=외부 조회 · T=팀업 분업 · C=수치 검증 · U=미매칭 지적 · 가중재현율=Weighted Recall' }));
    }
    function buildDashboard() {
      n.exportFindings = button('지적 CSV (15열)', () => void exportFindings(), { id: 'w8-doe-export-findings', disabled: true });
      n.effects = el(doc, 'div', { className: 'w8-doe-effects', id: 'w8-doe-effects' });
      n.cells = el(doc, 'tbody', { id: 'w8-doe-cells' });
      n.perPaper = el(doc, 'tbody');
      n.types = el(doc, 'div', { className: 'w8-doe-types', id: 'w8-doe-types' });
      n.dashboard = section('4 · DOE 통계 대시보드', el(doc, 'h3', { text: '대응 주효과 (Main Effects Δ)' }), n.effects,
        el(doc, 'h3', { text: '조건별 요약' }), table(['조건', '채점 n', '가중재현율 (mean±sd)', '엄격재현율', '정밀도', '미매칭(U)', '소요시간'], n.cells, '조건별 요약 표'),
        el(doc, 'details', {}, el(doc, 'summary', { text: '논문별 반복 SD' }), table(['조건', '논문', 'Weighted Recall (mean±sd)', 'n'], n.perPaper, '논문별 반복 SD 표')),
        n.types,
        el(doc, 'div', { className: 'w8-doe-actions' }, n.exportFindings, button('런별 CSV', exportRuns, { id: 'w8-doe-export-runs' }),
          button('요약 CSV', exportSummary, { id: 'w8-doe-export-summary' }), button('JSON 내보내기', exportJson, { id: 'w8-doe-export-json' })));
      n.dashboard.hidden = true;
      return n.dashboard;
    }
    function buildHead() {
      n.title = el(doc, 'h1', { className: 'booth-headline small', id: 'w8-doe-title', tabIndex: -1, text: '배치 DOE 실험' });
      n.backPaper = button('현재 논문으로 돌아가기', () => options.onBack?.('paper'), { id: 'w8-doe-back-paper', hidden: true });
      return el(doc, 'div', { className: 'w8-doe-head' },
        on(el(doc, 'button', { type: 'button', className: 'booth-back', id: 'w8-doe-back', text: '← 논문 고르기' }), 'click', () => options.onBack?.('pick')),
        n.title, n.backPaper,
        el(doc, 'p', { className: 'booth-small', text: '여러 논문 × 모델 × 프롬프트 × 옵션 조합을 한 번에 실행해요. Confluence에 연결하면 공개 정답지로 자동 채점해 조건 간 차이를 비교해요.' }));
    }

    function loadAnalytics() {
      const force = st.analyticsStale;
      st.analyticsStale = false;
      void analyticsUi?.load(force);
    }
    function switchTab(analytics) {
      const wasAnalytics = !n.analytics.hidden;
      n.run.hidden = analytics;
      n.analytics.hidden = !analytics;
      n.runTab.setAttribute('aria-selected', String(!analytics));
      n.analyticsTab.setAttribute('aria-selected', String(analytics));
      n.runTab.tabIndex = analytics ? -1 : 0;
      n.analyticsTab.tabIndex = analytics ? 0 : -1;
      if (analytics && !wasAnalytics) loadAnalytics();
    }
    function onTabKey(event) {
      // Alt+Arrow and the like stay with the browser (Back, Forward).
      if (event.altKey || event.ctrlKey || event.metaKey) return;
      const other = n.analytics.hidden;
      const analytics = { ArrowLeft: other, ArrowRight: other, Home: false, End: true }[event.key];
      if (analytics === undefined) return;
      event.preventDefault();
      switchTab(analytics);
      (analytics ? n.analyticsTab : n.runTab).focus();
    }
    function buildTabs() {
      const panel = key => el(doc, 'div', { id: 'w8-doe-panel-' + key, role: 'tabpanel', className: 'w8-doe-panel',
        'aria-labelledby': 'w8-doe-tab-' + key, hidden: key !== 'run' });
      const tab = (key, text) => button(text, () => switchTab(key === 'analytics'), { id: 'w8-doe-tab-' + key,
        role: 'tab', 'aria-controls': 'w8-doe-panel-' + key, 'aria-selected': String(key === 'run'), tabIndex: key === 'run' ? 0 : -1 });
      n.run = panel('run');
      n.run.append(buildPapers(), buildFactors(), buildQueue(), buildDashboard());
      n.analytics = panel('analytics');
      n.runTab = tab('run', '배치 실행');
      n.analyticsTab = tab('analytics', '누적 이력 & 분석');
      const analytics = root.FalsifyW8DoeAnalytics;
      if (analytics && root.FalsifyW8DoeAnalyticsUi) analyticsUi = root.FalsifyW8DoeAnalyticsUi.mount(n.analytics, {
        doc, root, analytics, team, aiBase, getAvailableModels: () => st.caps?.models || [], onApplyAb: applyRecommendedAb,
        onOpenRun: () => { switchTab(false); n.runTab.focus(); },
        downloadJson: (d, data, name) => downloadJson(d, JSON.stringify(data), name),
      });
      return on(el(doc, 'div', { className: 'w8-doe-tabs', role: 'tablist', 'aria-label': '배치 DOE 보기' }, n.runTab, n.analyticsTab), 'keydown', onTabKey);
    }
    function pickFallbackModel(available) {
      const checkVis = root.FalsifyW8Blue?.supportsVisual;
      const needVis = st.levels.useVisual === 'on' && typeof checkVis === 'function';
      const visual = needVis && available.find(m => checkVis(m, st.caps, st.levels.teamUp !== 'off'));
      return visual || available[0] || null;
    }
    function applyRecommendedPrompt(ab) {
      const id = ab.prompts?.[0]?.id;
      const manual = Boolean(ab.needsManualPrompt) || !['p0', 'p2'].includes(id);
      st.prompts = st.prompts.filter(p => !p.id.startsWith('team:'));
      for (const p of st.prompts) p.selected = !manual && p.id === id;
      if (!manual) return { manual, focusCustom: false };
      const customs = st.prompts.filter(p => p.custom), filled = customs.find(p => p.text.trim());
      (filled || customs[0] || newCustomPrompt()).selected = true;
      return { manual, focusCustom: !filled };
    }
    function formatRecommendedStatus({ manual, dropped, replaced, plan }) {
      let text = manual ? '추천 기준 설정은 사용자/팀 프롬프트입니다. 프롬프트를 직접 선택하거나 입력해 주세요. ' : '';
      if (dropped > 0) {
        text += '사용할 수 없는 모델을 제외했어요.' + (replaced ? ' 대신 ' + replaced + '을 선택했어요. 필요하면 모델을 바꿔 주세요.' : ' 모델을 직접 선택해 주세요.');
      } else if (!manual) {
        // Without a ready paper the core plans zero cells for every setting, so that alone is no conflict.
        text += plan.cellCount > 0 || !readyPapers().length ? '추천 단일 요인 A/B 조건을 채웠어요.' : '추천 조건으로 실행할 수 있는 조합이 없어요. 모델·옵션을 확인해 주세요.';
      }
      return text + (n.oracle.hidden ? '' : ' 외부 오라클 동의 체크박스를 직접 확인해 주세요.');
    }
    function applyRecommendedAb(ab) {
      switchTab(false);
      for (const [key] of OPTION_FACTORS) {
        st.levels[key] = n.levelSelects[key].value = levelName(ab[key + 'Levels']);
      }
      n.oracle.hidden = st.levels.externalOracle === 'off';
      st.consent = n.oracleConsent.checked = false;
      const available = st.caps ? st.caps.models || [] : ab.models;
      st.models = new Set(ab.models.filter(m => available.includes(m)));
      Object.assign(st.effortByModel, ab.effortByModel);
      const dropped = ab.models.length - st.models.size;
      const replaced = st.models.size ? null : pickFallbackModel(available);
      if (replaced) st.models.add(replaced);
      const { manual, focusCustom } = applyRecommendedPrompt(ab);
      paintModels();
      paintPrompts();
      const plan = paintPreview();
      n.capsStatus.textContent = formatRecommendedStatus({ manual, dropped, replaced, plan });
      const area = focusCustom ? n.customPrompts.querySelector?.('textarea') : null;
      (area || n.runTab).focus();
    }

    /* ---------- lifecycle ---------- */
    async function refreshTeam() {
      if (!team.isConnected() || team.connectionGeneration() !== st.sessionGen) {
        onStorage();
        for (const p of st.papers) if (p.source === 'local') p.answerKey = team.isConnected() ? undefined : null;
        st.sessionGen = team.connectionGeneration();
        paintPapers();
      }
      await loadCaps();
      await refreshAnswerKeys();
      paintModels();
      paintPrompts();
      if (st.shown) await Promise.all([loadAttachments(false), loadTeamPrompts(false)]);
      paintQueue();
    }
    function onSync(event) {
      if (['connected', 'disconnected', 'expired'].includes(event?.detail?.status)) void refreshTeam();
    }
    async function refreshServerQueue() {
      if (st.destroyed || !aiBase) return;
      try {
        const text = formatServerQueue(await team.aiRequest(aiBase, '/v1/ai/queue', { auth: false }));
        if (st.destroyed) return;
        n.serverQueue.textContent = text;
        n.serverQueue.hidden = !text;
      } catch {}
    }
    function show() {
      n.backPaper.hidden = !options.hasPaper?.();
      n.title.focus?.();
      if (!n.analytics.hidden && st.analyticsStale) loadAnalytics();
      void refreshServerQueue();
      if (!st.queueClock && typeof root.requestAnimationFrame === 'function') {
        st.queueClock = root.setInterval(() => { if (doc.visibilityState !== 'hidden' && st.shown) void refreshServerQueue(); }, 20000);
      }
      if (st.shown) return;
      st.shown = true;
      void loadAttachments(false);
      void loadTeamPrompts(false);
    }
    function onDocClick(event) {
      const group = n.models.all ? n.models.all().find(x => x.id === 'w8-doe-claude-group') : doc.getElementById?.('w8-doe-claude-group');
      if (group?.open && (!group.contains || !group.contains(event.target))) group.open = false;
    }
    function destroy() {
      st.destroyed = true;
      analyticsUi?.destroy();
      clearDetailUi();
      root.removeEventListener?.('storage', onStorage);
      doc.removeEventListener('falsify:w8-paper-sync', onSync);
      doc.removeEventListener('falsify:w8-team-auth', onSync);
      doc.removeEventListener('click', onDocClick);
      if (st.clock) root.clearInterval(st.clock);
      if (st.queueClock) root.clearInterval(st.queueClock);
      st.runner?.destroy();
      host.replaceChildren();
    }

    host.replaceChildren(buildHead(), buildTabs(), n.run, n.analytics);
    root.addEventListener?.('storage', onStorage);
    doc.addEventListener('falsify:w8-paper-sync', onSync);
    doc.addEventListener('falsify:w8-team-auth', onSync);
    doc.addEventListener('click', onDocClick);
    paintPrompts();
    const ready = loadCaps().then(() => {
      paintModels();
      paintPrompts();
      if (st.destroyed) return null;
      st.authMode = team.isConnected() ? 'atl' : 'public';
      st.aiAuth = aiNeedsAuth();
      st.runner = createRunner(st.authMode, new Map(), st.aiAuth);
      const scope = { apiBase: aiBase, authMode: st.authMode, connectionGen: team.connectionGeneration() };
      const restored = st.runner.resumePersisted(storage, scope);
      if (restored === null) st.scopeMismatch = core.inspectPersisted?.(storage, scope) || null;
      return restored;
    }).then(() => paintQueue());
    return { ready, show, destroy, state: () => ({ papers: st.papers.length, authMode: st.authMode, consent: st.consent, runs: currentRuns().length }) };
  }

  return Object.freeze({ mount });
});
