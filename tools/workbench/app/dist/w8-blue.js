/* W8 Stage 1 BLUE adapter and unified results panel.
   Connects built-in hosted BLUE (direct /v1/ai/* route + pending resume) and external My AI BLUE
   (copy prompt, paste or file import) to a durable per-document run store and standard CSV projection.
   Strictly separates RED edit/gold metadata from BLUE inputs. DOM built via textContent only. */
(function(root, factory){
  const api = factory(root);
  if(typeof module === 'object' && module.exports) module.exports = api;
  if(root) root.FalsifyW8Blue = api;
})(typeof globalThis === 'object' ? globalThis : this, function(root){
  'use strict';

  const VERSION = '1';
  const RUNS_STORE_KEY = 'falsify.w8-blue.runs.v1';
  const PENDING_STORE_KEY = 'falsify.w8-blue.pending.v1';
  const PROMPT_VERSIONS_KEY = 'falsify.prompt-versions.v1.blue';
  const PROMPT_DRAFT_KEY = 'falsify.w8-blue.prompt-draft.v1';
  const HOSTED_SESSION_KEY = 'falsify.hosted-ai.session.v1';
  const HOSTED_UPLOAD_KEY = 'falsify.hosted-ai.upload.v1';
  const HOSTED_RUNS_KEY = 'falsify.hosted-ai.runs.v1';

  const HEX_64 = /^[0-9a-f]{64}$/;
  const TOKEN_RE = /^fss_[A-Za-z0-9_-]{43}$/;
  const HEADER_TOKEN_RE = /^[\x21-\x7e]{8,4096}$/;
  const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  const TERMINAL_STATES = ['cancelled', 'completed', 'failed', 'interrupted'];
  const POLL_DELAYS = [1200, 2000, 3000, 5000, 8000, 12000];
  const MAX_POLL_FAILURES = 6;
  const MAX_PROMPT_FALLBACK = 32000;
  const MAX_UPLOAD_FALLBACK = 33554432;
  const TIMEOUTS = { auth: 20000, upload: 60000, job: 20000, cancel: 20000 };

  const DETECTOR_HOSTED = '내장 BLUE';
  const DETECTOR_EXTERNAL = '내 AI';
  const W8_TEAM_PROMPT_V6_CONDITION = '공통 프롬프트 v6';
  const CUSTOM_PROMPT_LABEL = '직접 입력 (커스텀)';

  const DEFAULT_BLUE_P0_PROMPT = '첨부한 PDF만 사용해 독립·맹검 2단계 검증을 수행하세요. 웹 검색이나 외부 기억 없이 D1(수치·표·통계 불일치), D2(참고문헌·링크 오류), D3/D4-1/S1(논리 모순·지위 오표기·기전 역전) 의심 지점을 원문 인용과 근거로 빠짐없이 보고하세요.';
  const DEFAULT_BLUE_P2_PROMPT = '첨부한 PDF와 구조화 표·그림 근거를 교차 대조해 독립 검증을 수행하세요. 본문-표-그림 수치 불일치, 참고문헌·등록부 왜곡, 논리 비약을 원문 인용과 근거로 구분해 보고하세요.';
  const DEFAULT_BLUE_FORMAT = JSON.stringify({
    findings: [{
      id: 'F-1',
      page: 1,
      locationLabel: 'Results / Table 1',
      findingType: 'D1',
      verdictLabel: '아님',
      severity: '불일치',
      quote: '원문 인용',
      rationale: '근거와 이유',
      evidence: [{ quote: '대응 원문 인용', relation: '모순 또는 불일치 관계' }],
      confidence: '높음',
      uncertainty: ''
    }]
  }, null, 2);

  const STATE_LABELS = {
    queued: '대기 중',
    running: '검수 중',
    cancelling: '취소 중',
    cancelled: '취소됨',
    completed: '완료',
    failed: '실패',
    interrupted: '중단됨(부분 결과)'
  };
  const PHASE_LABELS = { reviewing: '1차 원문 검토 중', reread: '심층 재독 중', verifying: '2차 자체 검증 중',
    team_up: '팀업 분업 검수 중', code_verify: '수치 재계산 검증 중' };
  const PHASE_STEPS = {
    reread: '원문을 다시 읽으며 놓친 부분을 찾는 중', verifying: '1차 지적을 원문과 다시 대조하는 중',
    team_up: '역할을 나눠 논문을 함께 검수하는 중', code_verify: '지적한 수치를 다시 계산해 확인하는 중'
  };
  const UNDECIDED_RUNS = {
    abstain: { stamp: { kind: 'void', word: '판정 유보', latin: 'ABSTAIN', wide: true }, lead: '검수 유보 · ', strong: '판정 보류',
      hosted: '내장 BLUE 유보(abstain) · 자동 기록됨', external: '판정 유보(abstain)' },
    refusal: { stamp: { kind: 'fail', word: '검수 거절', latin: 'REFUSAL', wide: true }, lead: '검수 거절 · ', strong: '모델 응답 거절',
      hosted: '내장 BLUE 거절(refusal) · 자동 기록됨', external: '검수 거절(refusal)' }
  };
  const GEMINI_BLUE_EFFORT = 'high';
  const GEMINI_FLEX_EFFORTS = ['low', 'medium', 'high', 'xhigh'];
  const ALLOWED_PROVIDERS = new Set(['agy-cli', 'anthropic', 'openai']);
  const PROVIDER_LABELS = { 'agy-cli': '로컬 Gemini', anthropic: 'Claude', openai: 'OpenAI' };
  const PROVIDER_GROUP_ORDER = ['agy-cli', 'anthropic', 'openai'];
  const FAILURE_LABELS = {
    auth_required: '서버 인증이 필요합니다',
    permission_denied: '이 계정에는 실행 권한이 없습니다',
    invalid_request: '요청 형식을 확인하세요',
    not_found: '작업 또는 파일을 찾지 못했습니다',
    request_too_large: '입력이 서버 한도를 넘습니다',
    payload_too_large: '입력이 서버 한도를 넘습니다',
    unsupported_media_type: 'PDF 파일만 지원합니다',
    rate_limited: '요청 한도에 도달했습니다',
    provider_error: '제공자 오류가 발생했습니다',
    overloaded: '제공자가 혼잡합니다',
    timeout: '시간 제한을 넘겼습니다',
    budget_exhausted: '실행 예산을 모두 사용했습니다',
    ai_unavailable: '내장 BLUE 서비스를 사용할 수 없습니다',
    internal_error: '서버 내부 오류입니다',
    model_jobs_operator_only: '이 화면에서는 내장 BLUE를 실행할 수 없습니다.'
  };
  const KIND_ERRORS = {
    timeout: '서버 응답 시간이 초과되었습니다.',
    network: '서버에 연결하지 못했습니다.',
    protocol: '서버 응답을 해석하지 못했습니다.'
  };
  const HTTP_ERRORS = {
    401: '로그인이 필요합니다.',
    403: '이 작업 권한이 없습니다.',
    404: '작업을 찾지 못했습니다.',
    409: '같은 요청 키로 다른 작업이 접수되어 있습니다.',
    413: 'PDF가 서버 크기 한도를 넘습니다.',
    415: 'PDF 파일만 지원합니다.',
    429: '요청이 너무 많습니다. 잠시 후 다시 시도하세요.'
  };
  const DIRECT_PROPS = new Set([
    'hidden', 'disabled', 'checked', 'value', 'id', 'type', 'readOnly', 'rows',
    'placeholder', 'accept', 'min', 'max', 'step', 'name', 'autocomplete', 'spellcheck', 'maxLength'
  ]);
  const UNKNOWN_MODELS = new Set(['manual-model-unverified', 'unknown', '미확인', '모델 미상']);

  /* ---------- pure utilities ---------- */
  function isObj(v){ return !!v && typeof v === 'object' && !Array.isArray(v); }
  function clone(v){ return v === undefined ? undefined : JSON.parse(JSON.stringify(v)); }
  function cleanStr(v, max){
    if(v === null || v === undefined) return '';
    const s = String(v).trim();
    return max && s.length > max ? s.slice(0, max) : s;
  }
  function safeName(v, max = 200){
    const s = typeof v === 'string' ? v : '';
    return s.replace(/[\u0000-\u001f\u007f]/g, '').replace(/\s+/g, ' ').trim().slice(0, max);
  }
  function allowlistedCode(v){ return typeof v === 'string' && /^[a-z0-9_]{1,64}$/.test(v) ? v : ''; }
  function allowlistedId(v){ return typeof v === 'string' && /^[A-Za-z0-9_.:-]{1,96}$/.test(v) ? v : ''; }
  function positiveInt(v){
    const n = Number(v);
    return Number.isFinite(n) && n > 0 && n <= Number.MAX_SAFE_INTEGER ? Math.floor(n) : 0;
  }
  function codePoints(text){ return [...String(text ?? '')].length; }
  function isPdfBytes(bytes){
    if(!bytes || bytes.byteLength < 5) return false;
    return bytes[0] === 0x25 && bytes[1] === 0x50 && bytes[2] === 0x44 && bytes[3] === 0x46 && bytes[4] === 0x2d;
  }
  function sizeLabel(bytes){
    const n = Number(bytes);
    if(!Number.isFinite(n) || n < 0) return '';
    if(n >= 1024 * 1024) return (n / (1024 * 1024)).toFixed(1) + ' MiB';
    if(n >= 1024) return (n / 1024).toFixed(1) + ' KiB';
    return n + ' B';
  }
  function isLoopbackHost(host){
    return host === '127.0.0.1' || host === 'localhost' || host === '::1' || host === '[::1]';
  }
  function isSafeHttpUrl(value){
    if(typeof value !== 'string' || !value) return false;
    try{
      const url = new URL(value);
      return url.protocol === 'https:' || (isLoopbackHost(url.hostname) && url.protocol === 'http:');
    }catch{ return false; }
  }
  function parseBase(value, loopbackOk){
    if(typeof value !== 'string' || !value) return '';
    try{
      const url = new URL(value);
      const allowedProto = url.protocol === 'https:' || (loopbackOk && isLoopbackHost(url.hostname) && url.protocol === 'http:');
      if(!allowedProto || url.username || url.password || url.search || url.hash) return '';
      return url.origin + url.pathname.replace(/\/+$/, '');
    }catch{ return ''; }
  }
  function makeId(prefix, cryptoApi){
    const c = cryptoApi || root?.crypto;
    if(c && typeof c.randomUUID === 'function') return prefix + '-' + c.randomUUID();
    return prefix + '-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 10);
  }
  async function sha256Hex(bytes, cryptoApi){
    const c = cryptoApi || root?.crypto;
    if(!c?.subtle?.digest) throw new Error('SHA-256을 계산할 수 없습니다.');
    const buf = await c.subtle.digest('SHA-256', bytes);
    return Array.from(new Uint8Array(buf)).map(b => b.toString(16).padStart(2, '0')).join('');
  }
  async function digestText(text, cryptoApi, Encoder){
    const Enc = Encoder || root?.TextEncoder || TextEncoder;
    return sha256Hex(new Enc().encode(String(text || '')), cryptoApi);
  }
  function formatTime(iso){
    if(!iso) return '';
    const d = new Date(iso);
    if(!Number.isFinite(d.getTime())) return '';
    try{ return d.toLocaleString('ko-KR', { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }); }
    catch{ return iso.slice(0, 16).replace('T', ' '); }
  }
  function formatDateDot(ms){
    const at = new Date(ms);
    if(!Number.isFinite(at.getTime())) return '';
    return [at.getFullYear(), String(at.getMonth() + 1).padStart(2, '0'), String(at.getDate()).padStart(2, '0')].join('.');
  }
  function formatClock(ms){
    const total = Math.max(0, Math.floor((Number(ms) || 0) / 1000));
    return Math.floor(total / 60) + ':' + String(total % 60).padStart(2, '0');
  }
  function shortPaperTitle(name){
    const stem = fileStem(name) || cleanStr(name, 80);
    const head = stem.split(/:\s/)[0];
    return head.length > 28 ? head.slice(0, 27).trimEnd() + '…' : head;
  }
  function paintBars(pen, code, width, height){
    let hash = 2166136261;
    let x = 0;
    const text = String(code || 'FALSIFY');
    while(x < width){
      for(let i = 0; i < text.length && x < width; i++){
        hash = Math.imul(hash ^ text.charCodeAt(i), 16777619) >>> 0;
        const bar = 1 + (hash % 3);
        pen.fillRect(x, 0, bar, height);
        x += bar + 1 + ((hash >> 3) % 3);
      }
    }
  }
  function findingVerdictInfo(f){
    if(f.status === 'rejected') return { text: '제외됨', kind: 'excluded' };
    if(f.zeroDropRecovered || f.verdictLabel === '확인필요' || f.status === 'unresolved'){
      return { text: f.verdictLabel || '확인필요', kind: 'partial' };
    }
    if(f.verdictLabel === '맞음') return { text: '맞음', kind: 'ok' };
    if(f.verdictLabel) return { text: f.verdictLabel, kind: 'caught' };
    return { text: '지적', kind: 'excluded' };
  }
  const KO_LABELS = {
    numerical_mismatch: '수치 불일치', table_inconsistency: '표 불일치', method_concern: '방법론 의문',
    citation_error: '참고문헌 오류', contradicts: '모순', supports: '근거', references: '참조'
  };
  function koLabel(token){
    return Object.hasOwn(KO_LABELS, token) ? KO_LABELS[token] : token;
  }
  function formatGradingSub(g, metaParts){
    const parts = [];
    if(g.detected) parts.push('적발 ' + g.detected + '곳');
    if(g.partial) parts.push('부분 적발 ' + g.partial + '곳');
    if(g.missed) parts.push('미검출 ' + g.missed + '곳');
    if(g.pending) parts.push('미채점 ' + g.pending + '곳');
    return parts.concat(metaParts).join(' · ');
  }
  function summarizeGradedTicket(g, metaParts){
    const n = g.total;
    const sub = formatGradingSub(g, metaParts);
    if(g.pending > 0){
      return { state: 'review', stamp: { kind: 'void', word: '채점 중', latin: 'GRADING', wide: true }, lead: '채점 ', strong: (n - g.pending) + '/' + n + '곳 진행 중', sub };
    }
    if(g.missed === n){
      return { state: 'missed', stamp: { kind: 'void', word: '미검출', latin: 'MISSED' }, lead: 'AI가 ', strong: n > 1 ? n + '개 모두 놓쳤어요' : '못 찾았어요', sub };
    }
    if(g.missed > 0){
      return { state: 'missed', stamp: { kind: 'void', word: '미검출', latin: 'MISSED' }, lead: n + '개 중 ' + g.missed + '개가 ', strong: 'AI 눈을 피했어요', sub };
    }
    if(g.detected === n){
      return { state: 'caught', stamp: { kind: 'fail', word: '적발', latin: 'DETECTED' }, lead: 'AI가 ', strong: n > 1 ? n + '개를 모두 찾아냈어요' : '찾아냈어요', sub };
    }
    if(g.partial === n){
      return { state: 'partial', stamp: { kind: 'fail', word: '부분 적발', latin: 'PARTIAL', wide: true }, lead: 'AI가 ', strong: n > 1 ? n + '개 모두 근처를 짚었어요' : '근처를 짚었어요', sub };
    }
    return { state: 'partial', stamp: { kind: 'fail', word: '부분 적발', latin: 'PARTIAL', wide: true }, lead: '적발 ' + g.detected + '곳 · ', strong: '부분 적발 ' + g.partial + '곳', sub };
  }
  function formatFindingCounts(findings){
    let definite = 0, checkNeeded = 0, correct = 0, excluded = 0;
    for(const f of findings){
      const kind = findingVerdictInfo(f).kind;
      if(kind === 'caught') definite++;
      else if(kind === 'partial') checkNeeded++;
      else if(kind === 'ok') correct++;
      else if(f.status === 'rejected') excluded++;
    }
    const counts = [];
    if(definite) counts.push('아님 ' + definite + '건');
    if(checkNeeded) counts.push('확인필요 ' + checkNeeded + '건');
    if(correct) counts.push('맞음 ' + correct + '건');
    if(excluded) counts.push('제외 ' + excluded + '건');
    return counts.length ? counts : ['지적 ' + findings.length + '건'];
  }
  function rejectionReason(run){
    const items = run.coverage?.resultCoverage?.rejectedItems;
    return Array.isArray(items) ? items.map(x => cleanStr(x?.message || x?.code)).find(Boolean) : '';
  }
  function summarizeUndecidedTicket(run, metaParts){
    const { stamp, lead, strong } = UNDECIDED_RUNS[run.status];
    const count = run.findings.length;
    return {
      state: 'completed', stamp, lead,
      strong: run.status === 'abstain' && count ? '지적 ' + count + '건' : strong,
      sub: (count ? formatFindingCounts(run.findings) : []).concat(rejectionReason(run) || [], metaParts).join(' · ')
    };
  }
  function summarizeUngradedTicket(run, metaParts){
    if(UNDECIDED_RUNS[run.status]) return summarizeUndecidedTicket(run, metaParts);
    const partial = Boolean(run.partial || run.status === 'interrupted');
    const stamp = partial
      ? { kind: 'void', word: '부분 완료', latin: 'PARTIAL', wide: true }
      : { kind: 'void', word: '검수 완료', latin: 'DONE', wide: true };
    const findings = Array.isArray(run.findings) ? run.findings : [];
    const leadParts = findings.length ? formatFindingCounts(findings) : [];
    return {
      state: 'completed',
      stamp,
      lead: '검수 완료 · ',
      strong: '지적 ' + findings.length + '건',
      sub: leadParts.concat(metaParts).join(' · ')
    };
  }
  function publishedTicketMeta(g){
    if(g.cleanControl) return '무결함 대조 · 지적 ' + g.findingCount + '건';
    return '적중 ' + g.detected + ' · 부분 ' + g.partial + ' · 놓침 ' + g.missed;
  }
  function summarizePublishedTicket(g, metaParts){
    const recall = g.cleanControl ? '' : ' · 회수율 ' + g.strictRecall + '% (부분 환산 ' + g.weightedRecall + '%)';
    const sub = metaParts.join(' · ') + recall + ' · 채점 ' + g.model;
    if(g.cleanControl){
      const n = g.findingCount;
      return { state: n ? 'review' : 'caught', lead: '무결함 대조 · ', strong: '지적 ' + n + '건', sub,
        stamp: { kind: n ? 'void' : 'pass', word: n ? 'BLUE 지적 ' + n + '건' : '오탐 지적 없음', latin: 'CONTROL', wide: true } };
    }
    if(g.detected === g.total){
      return { state: 'caught', stamp: { kind: 'pass', word: '전부 적중', latin: '100%', wide: true },
        lead: '정답 ', strong: g.total + '개를 모두 찾아냈어요', sub };
    }
    if(g.detected + g.partial > 0){
      return { state: 'partial', stamp: { kind: 'pass', word: '환산 ' + g.weightedRecall + '%', latin: 'RECALL', wide: true },
        lead: '정답 ' + g.total + '건 중 ', strong: g.detected + '건 적중' + (g.partial ? ' · 부분 ' + g.partial + '건' : ''), sub };
    }
    return { state: 'missed', stamp: { kind: 'void', word: '미적중', latin: '0%' },
      lead: '정답 ', strong: g.total + '건을 찾지 못했어요', sub };
  }
  function summarizeRunTicket(run, runNumber, grading, published){
    const metaParts = ['#' + runNumber, run.detector || 'BLUE', cleanModel(run.model), cleanStr(run.condition)].filter(Boolean);
    if(run.partial || run.status === 'interrupted') metaParts.push('부분 결과');
    if(published) return summarizePublishedTicket(published, metaParts);
    if (!grading) return summarizeUngradedTicket(run, metaParts);
    if (grading.pending === grading.total) return {
      state: 'review', stamp: { kind: 'void', word: '판정 보류', latin: 'REVIEW', wide: true },
      lead: '심은 결함 ', strong: grading.total + '곳 판정 보류', sub: metaParts.join(' · ')
    };
    return summarizeGradedTicket(grading, metaParts);
  }
  function cleanModel(value){
    const s = cleanStr(value, 120);
    if(!s || UNKNOWN_MODELS.has(s.toLowerCase()) || UNKNOWN_MODELS.has(s)) return '';
    return s;
  }
  function fileStem(name){
    return safeName(name, 120).replace(/^.*[\\/]/, '').replace(/\.[^.]{1,12}$/, '').trim();
  }
  function parsePageFromOneBased(match){
    if(!match) return null;
    const p = Number(match[1] || match[2]);
    return Number.isSafeInteger(p) && p >= 1 ? p - 1 : null;
  }
  function parsePageIndexFromSegmentId(segmentId){
    if(typeof segmentId !== 'string' || !segmentId) return null;
    const s = segmentId.trim();
    const pb = /^p([0-9]{1,6})-[a-z0-9]/i.exec(s);
    if(pb) return parsePageFromOneBased(pb);
    const ocr = /^ocr-page-([0-9]{1,6})$/i.exec(s);
    if(ocr){ const p = Number(ocr[1]); return Number.isSafeInteger(p) && p >= 0 ? p : null; }
    return parsePageFromOneBased(/^page-([0-9]{1,6})$/i.exec(s));
  }
  function parsePageIndexFromLabel(label){
    if(typeof label !== 'string' || !label) return null;
    return parsePageFromOneBased(/(?:PDF\s*p\.?|page|p\.)\s*([0-9]{1,6})\b|\b([0-9]{1,6})\s*쪽/i.exec(label));
  }
  function parseExplicitPage(item){
    if(Number.isInteger(item.pageIndex) && item.pageIndex >= 0) return item.pageIndex;
    if(Number.isInteger(item.page) && item.page >= 1) return item.page - 1;
    if(typeof item.page !== 'string') return null;
    return parsePageFromOneBased(/^\s*([0-9]{1,6})\s*(?:쪽|p(?:age)?\.?)?\s*$/i.exec(item.page));
  }
  function pageIndexFromSegments(segmentId, segments){
    if(!segmentId || !Array.isArray(segments)) return null;
    const seg = segments.find(s => s && s.id === segmentId);
    if(!seg) return null;
    if(Number.isInteger(seg.pageIndex) && seg.pageIndex >= 0) return seg.pageIndex;
    return parsePageIndexFromLabel(seg.label);
  }
  function resolvePageIndex(item, segments){
    if(!isObj(item)) return null;
    const explicit = parseExplicitPage(item);
    if(explicit !== null) return explicit;
    const fromId = parsePageIndexFromSegmentId(item.segmentId);
    if(fromId !== null) return fromId;
    const fromSeg = pageIndexFromSegments(item.segmentId, segments);
    if(fromSeg !== null) return fromSeg;
    return parsePageIndexFromLabel(item.locationLabel || item.label);
  }
  function usableLabel(value){
    const text = cleanStr(value, 240);
    return text && !/^구간 \d+$/.test(text) ? text : '';
  }
  function resolveLocationLabel(item, segments){
    const direct = cleanStr(item.locationLabel || item.location, 240) || usableLabel(item.label);
    if(direct) return direct;
    if(!Array.isArray(segments) || !item.segmentId) return '';
    const seg = segments.find(s => s && s.id === item.segmentId);
    return usableLabel(seg?.label);
  }
  function normalizeEvidenceEntry(entry, segments){
    if(typeof entry === 'string'){
      const q = entry.trim();
      return q ? { quote: q, relation: '' } : null;
    }
    if(!isObj(entry)) return null;
    const quote = cleanStr(entry.quote ?? entry.text);
    const baseRel = cleanStr(entry.relation ?? entry.reason ?? entry.detail);
    const metaRel = baseRel || [entry.label, entry.title, entry.doi, entry.url].map(x => cleanStr(x)).filter(Boolean).join(' · ');
    if(!quote && !metaRel) return null;
    const item = { quote, relation: metaRel };
    const pageIndex = resolvePageIndex(entry, segments);
    if(pageIndex !== null) item.pageIndex = pageIndex;
    return item;
  }
  function normalizeEvidence(raw, segments){
    if(!raw) return [];
    const list = Array.isArray(raw) ? raw : [raw];
    const out = [];
    for(const entry of list){
      const item = normalizeEvidenceEntry(entry, segments);
      if(item) out.push(item);
    }
    return out;
  }
  function isInternalFindingId(rawId){
    return !rawId || UUID_RE.test(rawId) || /^external-/.test(rawId) || /^p\d+$/.test(rawId);
  }
  function cleanFindingId(item, index){
    const rn = cleanStr(item?.reportNumber, 80);
    if(rn) return rn;
    const rawId = cleanStr(item?.id, 80);
    return isInternalFindingId(rawId) ? 'F-' + (index + 1) : rawId;
  }

  /* Strict RED/BLUE boundary: only extract { file, sha256, revision } from artifact(). */
  async function extractArtifactInfo(raw, cryptoApi){
    if(!isObj(raw)) return null;
    const file = raw.file || null;
    let sha256 = typeof raw.sha256 === 'string' && HEX_64.test(raw.sha256) ? raw.sha256.toLowerCase() : '';
    if(!sha256 && file && typeof file.arrayBuffer === 'function'){
      const bytes = new Uint8Array(await file.arrayBuffer());
      if(bytes.byteLength > 0) sha256 = await sha256Hex(bytes, cryptoApi);
    }
    if(!sha256) return null;
    const revision = cleanStr(raw.revision, 160) || ('rev-' + sha256.slice(0, 12));
    const name = safeName(file?.name || raw.name || '', 200) || ('paper-' + sha256.slice(0, 8) + '.pdf');
    return { file, sha256, revision, name };
  }

  /* ---------- standard CSV projection ---------- */
  function projectFinding(f, idx){
    const item = isObj(f) ? f : {};
    const pageIndex = Number.isInteger(item.pageIndex) && item.pageIndex >= 0 ? item.pageIndex : null;
    const projected = {
      id: cleanStr(item.id, 80) || ('F-' + (idx + 1)),
      pageIndex,
      locationLabel: cleanStr(item.locationLabel, 240),
      findingType: cleanStr(item.findingType, 120),
      verdictLabel: cleanStr(item.verdictLabel, 80),
      severity: cleanStr(item.severity, 80),
      quote: cleanStr(item.quote),
      rationale: cleanStr(item.rationale),
      evidence: normalizeEvidence(item.evidence),
      confidence: cleanStr(item.confidence, 80),
      uncertainty: cleanStr(item.uncertainty)
    };
    const st = cleanStr(item.status, 40);
    if(st) projected.status = st;
    return projected;
  }
  function projectRun(record, runNumber){
    const r = isObj(record) ? record : {};
    const list = Array.isArray(r.findings) ? r.findings : [];
    return {
      id: cleanStr(r.id, 160),
      fileHash: cleanStr(r.fileHash, 64),
      detector: cleanStr(r.detector, 80),
      model: cleanModel(r.model),
      condition: cleanStr(r.condition, 160),
      runNumber: Number.isInteger(runNumber) && runNumber >= 1 ? runNumber : 1,
      findings: list.map((f, i) => projectFinding(f, i))
    };
  }
  function sortRunsChronologically(records){
    return records.slice().sort((a, b) => {
      const ta = Date.parse(a?.createdAt || '') || 0;
      const tb = Date.parse(b?.createdAt || '') || 0;
      return ta !== tb ? ta - tb : String(a?.id || '').localeCompare(String(b?.id || ''));
    });
  }
  function projectRuns(records, fileHash){
    const list = Array.isArray(records) ? records : [];
    const filtered = list.filter(r => r && (!fileHash || r.fileHash === fileHash));
    return sortRunsChronologically(filtered).map((r, i) => projectRun(r, i + 1));
  }

  /* ---------- storage helpers (never silently truncate prior runs) ---------- */
  function getLocalStorage(override){
    if(override) return override;
    try{ return root.localStorage || null; }catch{ return null; }
  }
  function getSessionStorage(override){
    if(override) return override;
    try{ return root.sessionStorage || null; }catch{ return null; }
  }
  function readJson(storage, key){
    if(!storage) return null;
    try{
      const raw = storage.getItem(key);
      if(!raw) return null;
      const parsed = JSON.parse(raw);
      return isObj(parsed) ? parsed : null;
    }catch{ return null; }
  }
  function writeJson(storage, key, value){
    if(!storage) return { ok: false, error: '브라우저 저장소를 사용할 수 없습니다.' };
    let raw = '';
    try{ raw = JSON.stringify(value); }catch{ return { ok: false, error: '저장 데이터를 직렬화하지 못했습니다.' }; }
    try{ storage.setItem(key, raw); return { ok: true }; }
    catch(e){ return { ok: false, error: '저장 공간 부족으로 기존 기록만 유지했습니다 (' + (e?.name || '저장 오류') + ').' }; }
  }
  function removeJson(storage, key){
    if(!storage) return;
    try{ storage.removeItem(key); }catch{}
  }
  function readW8Runs(ls){
    const data = readJson(ls, RUNS_STORE_KEY);
    if(!data || data.schema !== RUNS_STORE_KEY || !Array.isArray(data.runs)) return [];
    return data.runs.filter(r => isObj(r) && typeof r.id === 'string' && HEX_64.test(r.fileHash || ''))
      .map(r => ({ authSource: '', ...r }));
  }
  function writeW8Runs(ls, runs){
    return writeJson(ls, RUNS_STORE_KEY, { schema: RUNS_STORE_KEY, runs });
  }
  function readPendingJobs(ls){
    const data = readJson(ls, PENDING_STORE_KEY);
    if(!data || data.schema !== PENDING_STORE_KEY || !Array.isArray(data.jobs)) return [];
    return data.jobs.filter(j => isObj(j) && typeof j.id === 'string' && HEX_64.test(j.fileHash || ''));
  }
  function writePendingJobs(ls, jobs){
    return writeJson(ls, PENDING_STORE_KEY, { schema: PENDING_STORE_KEY, jobs });
  }

  function readRunsForFile(ls, fileHash){
    const w8 = readW8Runs(ls).filter(r => !fileHash || r.fileHash === fileHash);
    return sortRunsChronologically(w8);
  }

  /* ---------- normalizing hosted & external findings (zero silent dropping) ---------- */
  function cleanQuoteStatus(value){
    return ['exact', 'normalized', 'unverified'].includes(value) ? value : '';
  }
  function cleanSensorSummary(value){
    if(!isObj(value) || !Number.isInteger(value.signalCount) || value.signalCount < 0) return null;
    const byFamily = {};
    for(const family of ['D1', 'D2', 'D3', 'D4', 'D4-1', 'D4-2', 'D5', 'D6', 'D7', 'S1']){
      const count = value.byFamily?.[family];
      if(Number.isInteger(count) && count > 0) byFamily[family] = count;
    }
    const summary = { schema: cleanStr(value.schema), tier: cleanStr(value.tier), signalCount: value.signalCount,
      byFamily, truncated: value.truncated === true };
    const oracle = value.oracle;
    const count = n => Number.isSafeInteger(n) && n > 0 ? n : 0;
    if(count(value.vectorCharts)) summary.vectorCharts = value.vectorCharts;
    if(oracle?.enabled === true){
      summary.oracle = { enabled: true, checkedRefs: count(oracle.checkedRefs), mismatches: count(oracle.mismatches),
        retracted: count(oracle.retracted), partialTimeout: oracle.partialTimeout === true };
      for(const key of ['rwSnapshotHits', 'claimGroundings', 'fullTextGrounded']){
        if(count(oracle[key])) summary.oracle[key] = oracle[key];
      }
    }
    return summary;
  }

  function cleanCodeVerification(value){
    if(!isObj(value)) return {};
    const fields = {};
    for(const key of ['status', 'computed', 'reported', 'note', 'reason']){
      if(Number.isFinite(value[key]) || typeof value[key] === 'boolean') fields[key] = value[key];
      else if(typeof value[key] === 'string') fields[key] = cleanStr(value[key]);
    }
    return { codeVerification: fields };
  }
  function normalizeHostedFinding(item, idx, segments){
    const src = isObj(item) ? item : { rationale: cleanStr(item) };
    const pageIndex = resolvePageIndex(src, segments);
    return {
      id: cleanFindingId(src, idx),
      syntheticId: !cleanStr(src.reportNumber, 80) && isInternalFindingId(cleanStr(src.id, 80)), rawIndex: idx,
      pageIndex,
      locationLabel: resolveLocationLabel(src, segments),
      quoteStatus: cleanQuoteStatus(src.quoteStatus),
      findingType: cleanStr(src.findingType || src.defectFamily || src.type, 120),
      verdictLabel: cleanStr(src.verdictLabel || src.verdict, 80),
      severity: cleanStr(src.severity, 80),
      quote: cleanStr(src.quote || src.sourceQuote),
      rationale: cleanStr(src.rationale || src.summary || src.message),
      evidence: normalizeEvidence(src.evidence, segments),
      confidence: cleanStr(src.confidence, 80),
      uncertainty: cleanStr(src.uncertainty || src.additionalInfo || src.neededInfo),
      status: cleanStr(src.status || src.state, 40),
      matchStatus: pageIndex !== null ? 'matched' : 'missing',
      segmentId: cleanStr(src.segmentId) || null,
      matches: [],
      ...cleanCodeVerification(src.codeVerification),
      zeroDropRecovered: src.zeroDropRecovered === true
    };
  }
  function normalizeExternalFinding(item, idx, segments){
    const src = isObj(item) ? item : { rationale: cleanStr(item) };
    const pageIndex = resolvePageIndex(src, segments);
    return {
      id: cleanFindingId(src, idx),
      pageIndex,
      locationLabel: resolveLocationLabel(src, segments),
      findingType: cleanStr(src.findingType || src.defectFamily, 120),
      verdictLabel: cleanStr(src.verdictLabel, 80),
      severity: cleanStr(src.severity, 80),
      quote: cleanStr(src.quote || src.sourceQuote),
      rationale: cleanStr(src.rationale),
      evidence: normalizeEvidence(src.evidence, segments),
      confidence: cleanStr(src.confidence, 80),
      uncertainty: cleanStr(src.uncertainty || src.additionalInfo || src.neededInfo),
      status: cleanStr(src.status || src.state, 40),
      matchStatus: cleanStr(src.matchStatus) || (pageIndex !== null ? 'matched' : 'missing'),
      segmentId: cleanStr(src.segmentId) || null,
      matches: Array.isArray(src.matches) ? src.matches.slice(0, 10) : [],
      zeroDropRecovered: src.zeroDropRecovered === true
    };
  }
  function parseJsonBlock(raw){
    const text = String(raw || '').trim().replace(/^\uFEFF/, '');
    if(!text) return null;
    try{ return JSON.parse(text); }catch{}
    const fence = /```(?:json)?\s*\n([\s\S]*?)```/i.exec(text);
    if(fence){ try{ return JSON.parse(fence[1]); }catch{} }
    return null;
  }
  function isExplicitZeroFindingResponse(raw){
    const obj = parseJsonBlock(raw);
    if(!isObj(obj)) return false;
    const known = obj.status === 'ok' || Boolean(UNDECIDED_RUNS[obj.status]);
    if(obj.error || (obj.status && !known)) return false;
    const list = obj.findings ?? obj.verdicts ?? obj.items;
    if(Array.isArray(list) && list.length === 0) return true;
    return known && list === undefined;
  }
  // The same pasted response imported twice is one opinion, so consensus counts it once.
  function externalRawKey(model, condition, raw){
    let hash = 2166136261;
    for(const ch of [model, condition, raw.trim()].join('\n').replace(/\r\n?/g, '\n')){
      hash = Math.imul(hash ^ ch.codePointAt(0), 16777619) >>> 0;
    }
    return hash.toString(16).padStart(8, '0');
  }
  // The published-key grading input: rejected and '맞음' findings drop out, '확인필요'/unresolved stay.
  // Shared by the single-run grade button and the batch DOE runner so both grade the same projection.
  function resolveProjectedIds(findings){
    const kept = findings.filter(f => f && f.verdictLabel !== '맞음' && String(f.status || '').toLowerCase() !== 'rejected');
    const used = new Set(kept.filter(f => !f.syntheticId).map(f => f.id));
    let k = 1;
    for(const f of kept){
      if(!f.syntheticId) continue;
      f.id = 'F-' + (f.rawIndex + 1);
      while(used.has(f.id)) f.id = 'F-' + k++;
      used.add(f.id);
    }
    return kept;
  }
  function normalizeHostedFindings(rawList, segments){
    const findings = rawList.map((f, i) => normalizeHostedFinding(f, i, segments));
    resolveProjectedIds(findings);
    return findings;
  }
  function projectGradeFindings(findings){
    return resolveProjectedIds(findings.map(f => f?.syntheticId ? { ...f } : f))
      .map(({ id, page, pageIndex, locationLabel, findingType, verdictLabel, quote, rationale, evidence }) =>
        ({ id, page, pageIndex, locationLabel, findingType, verdictLabel, quote, rationale, evidence }));
  }
  function hasValidHostedFindings(job){
    if(!isObj(job) || !isObj(job.result)) return false;
    return Array.isArray(job.result.findings);
  }
  function describeHostedError(error, context){
    if(error?.code === 'upload_expired') return '서버에서 PDF가 만료됐어요. 다시 실행해 주세요.';
    if(!error) return '요청을 처리하지 못했습니다.';
    if(error.kind === 'local' && error.message) return String(error.message);
    if(error.code && FAILURE_LABELS[error.code]) return FAILURE_LABELS[error.code];
    if(error.kind && KIND_ERRORS[error.kind]) return KIND_ERRORS[error.kind];
    if(context === 'login' && error.status === 401) return '아이디 또는 비밀번호가 올바르지 않습니다.';
    if(HTTP_ERRORS[error.status]) return HTTP_ERRORS[error.status];
    return error.status >= 500 ? '서버 오류가 발생했습니다.' : '요청을 처리하지 못했습니다.';
  }
  function readModelProviders(raw){
    if(!isObj(raw)) return null;
    const map = {};
    for(const k of Object.keys(raw)){
      const provider = raw[k] === 'agy' ? 'agy-cli' : raw[k];
      if(/^[A-Za-z0-9._-]{1,64}$/.test(k) && ALLOWED_PROVIDERS.has(provider)) map[k] = provider;
    }
    return map;
  }
  function isLocalGeminiModel(model, caps){
    if(!model) return false;
    return /^(gemini-|agy(?:-|$))/i.test(model) || caps?.modelProviders?.[model] === 'agy-cli';
  }
  function formatServerQueue(q){
    const valid = isObj(q) && [q.running, q.queued].every(n => Number.isInteger(n) && n >= 0) && Number.isInteger(q.capacity) && q.capacity > 0;
    if(!valid) return '';
    const busy = q.queued > 0 || q.running >= q.capacity;
    const level = busy ? '혼잡' : q.running >= Math.ceil(q.capacity * 0.7) ? '보통' : '여유';
    const models = Object.entries(isObj(q.byModel) ? q.byModel : {}).filter(([, c]) => Number.isInteger(c) && c > 0)
      .sort((a, b) => b[1] - a[1]).map(([m, c]) => m + ' ' + c);
    return '서버 현황 · 실행 중 ' + q.running + ' / ' + q.capacity + ' · 대기 ' + q.queued + ' (' + level + ')' + (models.length ? ' · ' + models.join(', ') : '');
  }
  function effortsForModel(model, caps){
    const efforts = Array.isArray(caps?.efforts) ? caps.efforts : [];
    return isLocalGeminiModel(model, caps) ? efforts.filter(e => GEMINI_FLEX_EFFORTS.includes(e)) : efforts;
  }
  function supportsVisual(model, caps, teamUp = false){
    if(teamUp && caps?.models?.some(m => supportsVisual(m, caps))) return true;
    if(isLocalGeminiModel(model, caps)) return false;
    const provider = caps?.modelProviders?.[model];
    return provider ? ['anthropic', 'openai'].includes(provider) : /^(claude-|gpt-|o\d)/.test(model);
  }
  function defaultBlueModel(caps){
    if(!caps) return '';
    if(caps.blueDefaultModel && caps.models.includes(caps.blueDefaultModel)) return caps.blueDefaultModel;
    return caps.models[0] || '';
  }
  function defaultBlueEffort(caps, model){
    if(isLocalGeminiModel(model, caps)) return GEMINI_BLUE_EFFORT;
    if(caps?.blueDefaultEffort && caps.efforts.includes(caps.blueDefaultEffort)) return caps.blueDefaultEffort;
    if(caps?.efforts?.includes('high')) return 'high';
    return caps?.efforts?.[0] || '';
  }
  /* Unauthenticated /v1/ai/capabilities is public and the same for every caller on this page, so the
     BLUE panel and the DOE view share one request per base. Authenticated calls never use this. */
  function publicCapabilities(base, load){
    const cache = root.__falsifyPublicCaps || (root.__falsifyPublicCaps = new Map());
    const key = String(base).replace(/\/+$/, '');
    let pending = cache.get(key);
    if(!pending){
      pending = load();
      cache.set(key, pending);
      pending.catch(() => { if(cache.get(key) === pending) cache.delete(key); });
    }
    return pending;
  }
  function normalizeCapabilities(data){
    if(!isObj(data)) return null;
    const models = Array.isArray(data.models) ? data.models.filter(m => typeof m === 'string' && /^[A-Za-z0-9._-]{1,64}$/.test(m)).slice(0, 20) : [];
    const efforts = Array.isArray(data.efforts) ? data.efforts.filter(e => typeof e === 'string' && /^[a-z]{1,16}$/.test(e)).slice(0, 12) : [];
    const limits = isObj(data.limits) ? data.limits : {};
    const blueDefaultModel = typeof data.blueDefaultModel === 'string' && models.includes(data.blueDefaultModel) ? data.blueDefaultModel : '';
    const blueDefaultEffort = typeof data.blueDefaultEffort === 'string' && /^[a-z]{1,16}$/.test(data.blueDefaultEffort) ? data.blueDefaultEffort : '';
    return {
      enabled: data.enabled === true,
      models,
      efforts,
      modelProviders: readModelProviders(data.modelProviders),
      blueDefaultModel,
      blueDefaultEffort,
      maxUploadBytes: positiveInt(limits.maxUploadBytes) || MAX_UPLOAD_FALLBACK,
      maxPromptChars: positiveInt(limits.maxPromptChars) || MAX_PROMPT_FALLBACK,
      maxCallsPerJob: positiveInt(limits.maxCallsPerJob) || 32,
      blueJobs: data.blueJobs !== false,
      modelJobs: data.modelJobs !== false
    };
  }
  function tryParseTeamPromptJson(trimmed, def){
    try{
      const parsed = JSON.parse(trimmed);
      if(!isObj(parsed)) return def;
      const body = cleanStr(parsed.prompt || parsed.instructions || parsed.text);
      if(!body) return def;
      return {
        name: def.name,
        text: body,
        format: typeof parsed.format === 'string' ? parsed.format : '',
        condition: cleanStr(parsed.condition || parsed.name, 120) || def.condition
      };
    }catch{ return def; }
  }
  function teamConditionForFile(fileName){
    const stem = fileStem(fileName).replace(/\s*\(\d+\)$/, '').trim();
    if(/^(?:blue[_\s-]*)?공통[_\s-]*프롬프트[_\s-]*v6$/i.test(stem)) return W8_TEAM_PROMPT_V6_CONDITION;
    return stem || 'W8-team';
  }
  function parseTeamPromptText(raw, fileName){
    const trimmed = String(raw || '').replace(/^\uFEFF/, '').trim();
    if(!trimmed) throw new Error('팀 프롬프트 파일이 비어 있습니다.');
    const def = { name: safeName(fileName, 120) || 'team-prompt.txt', text: trimmed, format: '', condition: teamConditionForFile(fileName) };
    const isJsonLike = /\.json$/i.test(fileName || '') || trimmed.startsWith('{');
    return isJsonLike ? tryParseTeamPromptJson(trimmed, def) : def;
  }
  function promptWeekRank(label){
    const m = /^(?:W(\d+)|(\d+)\s*주차)/i.exec(String(label || '').trim());
    return m ? Number(m[1] || m[2]) : Number.MAX_SAFE_INTEGER;
  }
  function compareTeamPrompts(a, b){
    const diff = promptWeekRank(a.label) - promptWeekRank(b.label);
    return diff !== 0 ? diff : a.label.localeCompare(b.label, 'ko');
  }
  function sanitizeTeamPromptItem(raw){
    if(!isObj(raw)) return null;
    const id = typeof raw.attachmentId === 'string' || typeof raw.attachmentId === 'number' ? String(raw.attachmentId).trim() : '';
    if(!/^(?:att)?\d{1,20}$/.test(id)) return null;
    const title = safeName(raw.title || raw.label, 160);
    const label = safeName(raw.label || fileStem(title), 160);
    return label ? { attachmentId: id, title: title || label, label } : null;
  }
  function isTeamAuthError(err){
    const code = err?.errorCode || err?.code || '';
    return err?.status === 401 || code === 'unauthorized' || code === 'session_expired' || code === 'auth_required';
  }
  function resolveTeamPromptBase(paperSync, team){
    const fromSync = parseBase(paperSync?.state?.()?.syncBase || '', true);
    if(fromSync) return fromSync;
    return parseBase(team?.status?.()?.authBase || '', true);
  }
  function formatJobProgress(job){
    const p = isObj(job.progress) ? job.progress : {};
    const done = Number.isFinite(Number(p.completedCalls)) ? Math.floor(Number(p.completedCalls)) : null;
    const req = Number.isFinite(Number(p.requiredCalls)) && Number(p.requiredCalls) > 0 ? Math.floor(Number(p.requiredCalls)) : null;
    const phase = cleanStr(p.phase, 32);
    const parts = [STATE_LABELS[job.state] || job.state];
    if(done !== null) parts.push('호출 ' + done + (req !== null ? '/' + req : ''));
    if(phase && phase !== 'queued' && phase !== 'running') parts.push(Object.hasOwn(PHASE_LABELS, phase) ? PHASE_LABELS[phase] : phase);
    return '내장 BLUE ' + parts.join(' · ');
  }

  /* ---------- DOM helpers (textContent only) ---------- */
  function applyElProp(node, k, v){
    if(v === undefined || v === null || v === false) return;
    if(k === 'textContent') node.textContent = String(v);
    else if(k === 'className') node.className = String(v);
    else if(DIRECT_PROPS.has(k)) node[k] = v;
    else node.setAttribute(k, String(v));
  }
  function appendKids(node, kids){
    for(const kid of kids){
      if(kid === null || kid === undefined || kid === false) continue;
      if(Array.isArray(kid)) appendKids(node, kid);
      else node.append(kid);
    }
  }
  function createEl(doc, tag, props, ...kids){
    const node = doc.createElement(tag);
    if(props) for(const [k, v] of Object.entries(props)) applyElProp(node, k, v);
    appendKids(node, kids);
    return node;
  }
  function clearNode(node){
    if(!node) return;
    if(typeof node.replaceChildren === 'function') node.replaceChildren();
    else node.textContent = '';
  }

  function resolveCoreDeps(host, options){
    return {
      doc: options.document || host.ownerDocument || root.document,
      ls: getLocalStorage(options.localStorage || options.storage),
      ss: getSessionStorage(options.sessionStorage),
      fetchImpl: options.fetch || ((u, i) => root.fetch(u, i)),
      cryptoApi: options.crypto || root.crypto || null,
      UrlApi: options.URL || root.URL || URL,
      Encoder: options.TextEncoder || root.TextEncoder || TextEncoder,
      Abort: options.AbortController || root.AbortController || null
    };
  }
  function resolveBridgeDeps(options){
    const pick = (a, b) => a !== undefined ? a : b;
    return {
      nowFn: options.now || (() => Date.now()),
      setT: options.setTimeout || ((fn, ms) => root.setTimeout(fn, ms)),
      clearT: options.clearTimeout || (id => root.clearTimeout(id)),
      configFn: options.config || (() => root.FalsifyCloudConfig),
      providerFn: options.sessionProvider || (() => root.FalsifyHostedSession),
      exchangeFn: () => pick(options.exchange, root.FalsifyExternalExchange) || null,
      promptApiFn: () => pick(options.promptInstructions, root.FalsifyPromptInstructions) || null,
      importApiFn: () => pick(options.importModule, root.FalsifyImport) || null,
      paperLinksFn: () => pick(options.paperLinks, root.FalsifyW8PaperLinks) || null,
      archiveFn: () => pick(options.archive, root.FalsifyW8Archive) || null,
      teamFn: () => pick(options.team, root.FalsifyW8Team) || null,
      paperSyncFn: () => pick(options.paperSync, root.FalsifyW8Sync) || null
    };
  }
  function resolveDeps(host, options){
    return Object.assign(resolveCoreDeps(host, options), resolveBridgeDeps(options));
  }
  function createInitialState(){
    return {
      mode: 'hosted',
      artifact: null,
      artifactEpoch: 0,
      artifactStale: false,
      copyEpoch: 0,
      copyingLink: false,
      segmentsByHash: new Map(),
      apiBase: '',
      hostedGate: 'checking',
      hostedDisabledMsg: '',
      capabilities: null,
      session: null,
      hookError: null,
      uploadByHash: new Map(),
      busy: '', busySeq: 0, busyToken: 0, paperGen: 0,
      hostedStatus: '',
      hostedError: '',
      activeJob: null,
      activePending: null,
      pollTimer: null,
      pollAttempt: 0,
      pollFailures: 0,
      clockTimer: null,
      queueTimer: null,
      jobStartedAt: 0,
      lastTerminalState: '',
      model: '',
      effort: '',
      useEvidence: true,
      twoPass: true,
      useVisual: true,
      externalOracle: false,
      teamUp: false,
      codeVerify: false,
      maxCalls: '',
      promptSource: 'preset:p0',
      promptText: '',
      promptFormat: DEFAULT_BLUE_FORMAT,
      promptLabel: '기본 BLUE (P0)',
      condition: 'P0',
      privatePrompt: false,
      teamPromptFile: null,
      teamPrompts: [],
      teamPromptCache: new Map(),
      teamPromptGen: 0,
      teamPromptLoadGen: 0,
      teamPromptLoading: false,
      savedPrompts: [],
      prefilledPromptName: '',
      externalModel: '',
      externalStatus: '',
      externalError: '',
      copyStatus: '',
      filterRunId: 'all',
      filterType: 'all',
      filterSeverityOnly: false,
      filterUnmatchedOnly: false,
      filterVerdict: 'all',
      compactFindings: false,
      activeFindingKey: '',
      consensusOnly: false,
      answerKeyMeta: null,
      publishedGrades: new Map(),
      gradeBusyKey: '',
      gradeError: null,
      lastEmittedSig: null,
      destroyed: false,
      timers: new Set(),
      docListeners: []
    };
  }

  /* ---------- active mount registry ---------- */
  const mountedByHost = new WeakMap();
  let activeInstance = null;

  /* ---------- controller ---------- */
  function createController(host, options){
    const d = resolveDeps(host, options);
    const st = createInitialState();
    const nodes = {};
    let visibleEntries = [];

    function later(fn, ms){
      const id = d.setT(() => { st.timers.delete(id); if(!st.destroyed) fn(); }, ms);
      st.timers.add(id);
      return id;
    }
    function cancelLater(id){
      if(id === null || id === undefined) return;
      st.timers.delete(id);
      d.clearT(id);
    }
    function stopPoll(){
      if(st.pollTimer !== null){ cancelLater(st.pollTimer); st.pollTimer = null; }
      st.pollAttempt = 0;
    }
    function stopClock(){
      if(st.clockTimer !== null){ cancelLater(st.clockTimer); st.clockTimer = null; }
    }
    async function refreshServerQueue(){
      if(st.destroyed || !st.apiBase || st.hostedGate !== 'ready' || !nodes.serverQueue) return;
      try{
        const text = formatServerQueue(await jsonCall('/v1/ai/queue', { timeout: 5000 }));
        if(st.destroyed) return;
        nodes.serverQueue.textContent = text;
        nodes.serverQueue.hidden = !text;
      }catch{}
    }
    function scheduleQueueRefresh(){
      if(st.queueTimer !== null || st.destroyed || typeof root.requestAnimationFrame !== 'function') return;
      const tick = () => {
        st.queueTimer = null;
        if(st.destroyed || st.hostedGate !== 'ready') return;
        if(d.doc.visibilityState !== 'hidden') void refreshServerQueue();
        st.queueTimer = later(tick, 20000);
      };
      st.queueTimer = later(tick, 20000);
    }
    function syncTicketElapsed(){
      if(!nodes.ticketElapsed) return;
      const p = isObj(st.activeJob?.progress) ? st.activeJob.progress : null;
      const done = p && Number.isFinite(Number(p.completedCalls)) ? Math.floor(Number(p.completedCalls)) : null;
      const req = p && Number.isFinite(Number(p.requiredCalls)) && Number(p.requiredCalls) > 0 ? Math.floor(Number(p.requiredCalls)) : null;
      const clock = st.jobStartedAt > 0 ? formatClock(d.nowFn() - st.jobStartedAt) : '';
      const calls = done !== null ? '호출 ' + done + (req !== null ? '/' + req : '') : '';
      nodes.ticketElapsed.textContent = [calls, clock].filter(Boolean).join(' · ') || '0:00';
    }
    function startClock(startedMs){
      const base = Number.isFinite(startedMs) && startedMs > 0 ? startedMs : d.nowFn();
      if(!st.jobStartedAt) st.jobStartedAt = base;
      syncTicketElapsed();
      if(st.clockTimer !== null || st.destroyed || typeof root.requestAnimationFrame !== 'function') return;
      const tick = () => {
        st.clockTimer = null;
        if(st.destroyed || !st.jobStartedAt) return;
        syncTicketElapsed();
        st.clockTimer = later(tick, 1000);
      };
      st.clockTimer = later(tick, 1000);
    }
    function onDoc(type, fn){
      if(!d.doc || typeof d.doc.addEventListener !== 'function') return;
      d.doc.addEventListener(type, fn);
      st.docListeners.push([type, fn]);
    }
    function emitEvent(name, detail){
      if(!d.doc || typeof d.doc.dispatchEvent !== 'function' || typeof CustomEvent !== 'function') return;
      try{ d.doc.dispatchEvent(new CustomEvent(name, { detail })); }catch{}
    }

    /* ---------- artifact & segment extraction ---------- */
    async function resolveArtifact(){
      if(typeof options.artifact !== 'function') return null;
      try{
        const raw = await Promise.resolve(options.artifact());
        return await extractArtifactInfo(raw, d.cryptoApi);
      }catch{
        return null;
      }
    }
    async function segmentsFromImport(file){
      const imp = d.importApiFn();
      if(!imp || typeof imp.extract !== 'function' || !file) return null;
      try{
        const imported = await imp.extract(file, {});
        const rawSegs = Array.isArray(imported?.segments) ? imported.segments : [];
        const segments = rawSegs.map((s, i) => ({
          id: s.id || ('s' + i),
          label: cleanStr(s.label) || ('PDF p. ' + (i + 1)),
          pageIndex: Number.isInteger(s.pageIndex) ? s.pageIndex : (parsePageIndexFromLabel(s.label) ?? i),
          text: String(s.text || '')
        }));
        const sourceHash = segments.length ? await digestText(segments.map(s => s.text).join('\n\n'), d.cryptoApi, d.Encoder) : '';
        return { sourceHash, segments };
      }catch{ return null; }
    }
    async function ensureSegments(art){
      if(!art?.sha256) return { sourceHash: '', segments: [] };
      if(st.segmentsByHash.has(art.sha256)) return st.segmentsByHash.get(art.sha256);
      const entry = await segmentsFromImport(art.file);
      if(entry){ st.segmentsByHash.set(art.sha256, entry); return entry; }
      return { sourceHash: '', segments: [] };
    }

    /* ---------- prompt catalog & presets ---------- */
    function presetEntry(kind){
      const list = Array.isArray(d.promptApiFn()?.PRESETS?.blue) ? d.promptApiFn().PRESETS.blue : [];
      const wantP2 = kind === 'p2';
      const entry = list.find(p => p.tier === (wantP2 ? 'P2' : 'P0')) || list[wantP2 ? 1 : 0];
      return {
        prompt: entry?.prompt || (wantP2 ? DEFAULT_BLUE_P2_PROMPT : DEFAULT_BLUE_P0_PROMPT),
        format: entry?.format || DEFAULT_BLUE_FORMAT,
        label: entry?.label || (wantP2 ? '교차 검증 BLUE (P2)' : '기본 BLUE (P0)'),
        condition: wantP2 ? 'P2' : 'P0'
      };
    }
    function loadSavedPrompts(){
      try{
        const str = d.ls?.getItem(PROMPT_VERSIONS_KEY);
        const parsed = str ? JSON.parse(str) : [];
        return Array.isArray(parsed) ? parsed.filter(v => isObj(v) && typeof v.id === 'string' && typeof v.text === 'string') : [];
      }catch{ return []; }
    }
    async function refreshPromptCatalog(){
      st.savedPrompts = loadSavedPrompts();
      renderPromptOptions();
    }
    function resolvePromptChoice(sourceId){
      if(sourceId === 'preset:p0') return Object.assign(presetEntry('p0'), { privatePrompt: false });
      if(sourceId === 'preset:p2') return Object.assign(presetEntry('p2'), { privatePrompt: false });
      if(sourceId === 'team-file' && st.teamPromptFile){
        return {
          prompt: st.teamPromptFile.text, format: st.teamPromptFile.format || '',
          label: 'W8 팀 프롬프트 · ' + st.teamPromptFile.name, condition: st.teamPromptFile.condition, privatePrompt: true
        };
      }
      if(sourceId.startsWith('saved:')){
        const v = st.savedPrompts.find(x => x.id === sourceId.slice(6));
        return v ? { prompt: v.text, format: v.format || '', label: v.name || '저장 지시문', condition: cleanStr(v.name, 120), privatePrompt: false } : null;
      }
      return null;
    }
    function teamPromptBaseOpts(){
      const b = resolveTeamPromptBase(d.paperSyncFn(), d.teamFn());
      return b ? { base: b } : {};
    }
    function teamPromptsConnected(){
      const team = d.teamFn();
      return !!(team && typeof team.listBluePrompts === 'function' && (!team.isConnected || team.isConnected()));
    }
    function clearTeamPrompts(){
      st.teamPromptLoadGen++;
      st.teamPromptGen++;
      st.teamPromptLoading = false;
      st.teamPrompts = [];
      st.teamPromptCache.clear();
      if(st.promptSource.startsWith('team-prompt:')){
        applyPromptSelection('preset:p0');
        if(nodes.promptFeedback) nodes.promptFeedback.textContent = '';
        return;
      }
      renderPromptOptions();
      render();
    }
    async function collectTeamPrompts(team, baseOpts){
      const byId = new Map();
      let cursor = '';
      for(let page = 0; page < 4; page++){
        const res = await team.listBluePrompts(cursor ? Object.assign({ cursor }, baseOpts) : baseOpts);
        const rows = Array.isArray(res?.items) ? res.items : [];
        for(const raw of rows){
          const item = sanitizeTeamPromptItem(raw);
          if(item && !byId.has(item.attachmentId)) byId.set(item.attachmentId, item);
        }
        cursor = typeof res?.nextCursor === 'string' && res.nextCursor ? res.nextCursor : '';
        if(!cursor) break;
      }
      return [...byId.values()].sort(compareTeamPrompts);
    }
    async function refreshTeamPrompts(){
      const team = d.teamFn();
      if(!team || typeof team.listBluePrompts !== 'function') return;
      if(!teamPromptsConnected()){ clearTeamPrompts(); return; }
      const gen = ++st.teamPromptLoadGen;
      try{
        const items = await collectTeamPrompts(team, teamPromptBaseOpts());
        if(st.destroyed || gen !== st.teamPromptLoadGen || !teamPromptsConnected()) return;
        st.teamPrompts = items;
        renderPromptOptions();
      }catch(err){
        if(st.destroyed || gen !== st.teamPromptLoadGen) return;
        if(isTeamAuthError(err)) clearTeamPrompts();
      }
    }
    async function bootstrapTeamPrompts(){
      const team = d.teamFn();
      if(!team || typeof team.listBluePrompts !== 'function') return;
      const sync = d.paperSyncFn();
      if(sync?.ready?.then) await sync.ready.catch(() => {});
      else if(typeof team.restoreSession === 'function') await team.restoreSession().catch(() => {});
      if(st.destroyed) return;
      void refreshAnswerKeyMeta(st.artifact?.sha256);
      await refreshTeamPrompts();
    }
    function applyLoadedTeamPrompt(item, loaded){
      st.teamPromptLoading = false;
      st.promptText = loaded.text;
      st.promptFormat = loaded.format || '';
      st.promptLabel = item.label;
      st.condition = item.label;
      st.privatePrompt = true;
      if(nodes.promptText) nodes.promptText.value = st.promptText;
      if(nodes.conditionInput) nodes.conditionInput.value = st.condition;
      if(nodes.promptFeedback) nodes.promptFeedback.textContent = '「' + item.label + '」을 불러왔습니다 (메모리에만 유지).';
      renderPromptOptions();
      render();
    }
    async function selectTeamPrompt(attachmentId){
      const item = st.teamPrompts.find(x => x.attachmentId === attachmentId);
      const team = d.teamFn();
      if(!item || typeof team?.getBluePrompt !== 'function'){ applyPromptSelection('preset:p0'); return; }
      const myGen = ++st.teamPromptGen;
      st.promptSource = 'team-prompt:' + attachmentId;
      const cached = st.teamPromptCache.get(attachmentId);
      if(cached){ applyLoadedTeamPrompt(item, cached); return; }
      st.teamPromptLoading = true;
      if(nodes.promptFeedback) nodes.promptFeedback.textContent = '「' + item.label + '」 불러오는 중…';
      renderPromptOptions();
      render();
      try{
        const res = await team.getBluePrompt(attachmentId, teamPromptBaseOpts());
        if(st.destroyed || myGen !== st.teamPromptGen || st.promptSource !== 'team-prompt:' + attachmentId) return;
        const loaded = parseTeamPromptText(res?.text, res?.title || item.title);
        st.teamPromptCache.set(attachmentId, loaded);
        applyLoadedTeamPrompt(item, loaded);
      }catch(err){
        if(st.destroyed || myGen !== st.teamPromptGen) return;
        st.teamPromptLoading = false;
        if(isTeamAuthError(err)){ clearTeamPrompts(); return; }
        if(nodes.promptFeedback) nodes.promptFeedback.textContent = '주차별 BLUE 하네스를 불러오지 못했습니다. 다시 선택하거나 파일로 불러와 주세요.';
        renderPromptOptions();
        render();
      }
    }
    function applyPromptSelection(sourceId){
      st.externalOracle = sourceId === 'preset:p2';
      if(sourceId.startsWith('team-prompt:')){
        void selectTeamPrompt(sourceId.slice('team-prompt:'.length));
        return;
      }
      st.teamPromptGen++;
      st.teamPromptLoading = false;
      st.promptSource = sourceId;
      const choice = resolvePromptChoice(sourceId);
      if(choice){
        st.promptText = choice.prompt;
        st.promptFormat = choice.format;
        st.promptLabel = choice.label;
        st.condition = choice.condition;
        st.privatePrompt = choice.privatePrompt;
      }
      if(nodes.promptText) nodes.promptText.value = st.promptText;
      if(nodes.conditionInput) nodes.conditionInput.value = st.condition;
      renderPromptOptions();
      savePromptDraft();
      render();
    }
    // A private team prompt stays in memory; every other prompt choice survives a reload.
    function savePromptDraft(){
      if(st.privatePrompt) return;
      writeJson(d.ls, PROMPT_DRAFT_KEY, { source: st.promptSource, text: st.promptText, condition: st.condition });
    }
    function restorePromptDraft(){
      const draft = readJson(d.ls, PROMPT_DRAFT_KEY);
      const source = typeof draft?.source === 'string' ? draft.source : '';
      const choice = source === 'custom' ? { format: st.promptFormat, label: CUSTOM_PROMPT_LABEL } : resolvePromptChoice(source);
      if(!choice || typeof draft.text !== 'string') return;
      const promptText = source.startsWith('preset:') ? choice.prompt : draft.text;
      Object.assign(st, { promptSource: source, promptText, promptFormat: choice.format, promptLabel: choice.label, condition: cleanStr(draft.condition, 160) });
    }
    function editPromptText(){
      st.promptText = nodes.promptText.value;
      const isPrivateSource = st.promptSource === 'team-file' || st.promptSource.startsWith('team-prompt:');
      if(!isPrivateSource && st.promptSource !== 'custom'){
        if(st.promptSource.startsWith('saved:') && !nodes.promptName.value.trim()){
          nodes.promptName.value = st.prefilledPromptName = st.promptLabel;
        }
        st.promptSource = 'custom';
        st.promptLabel = CUSTOM_PROMPT_LABEL;
        renderPromptOptions();
      }
      savePromptDraft();
      renderHostedControls();
      renderExternalControls();
    }
    function savePromptVersion(){
      if(st.privatePrompt) return;
      const name = cleanStr(nodes.promptName.value);
      if(!name){
        nodes.promptFeedback.textContent = '저장할 프롬프트 이름을 입력하세요.';
        nodes.promptName.focus();
        return;
      }
      const list = loadSavedPrompts();
      const existing = list.find(v => v.name === name);
      const entry = existing || { id: makeId('prompt', d.cryptoApi), name };
      Object.assign(entry, { text: st.promptText, format: st.promptFormat });
      const saved = writeJson(d.ls, PROMPT_VERSIONS_KEY, existing ? list : list.concat(entry));
      if(!saved.ok){ nodes.promptFeedback.textContent = saved.error; return; }
      st.savedPrompts = loadSavedPrompts();
      nodes.promptName.value = '';
      applyPromptSelection('saved:' + entry.id);
      nodes.promptFeedback.textContent = '「' + name + '」 프롬프트를 ' + (existing ? '덮어써 ' : '') + '저장했습니다.';
    }
    function deleteSavedPrompt(){
      const id = st.promptSource.slice('saved:'.length);
      const removed = writeJson(d.ls, PROMPT_VERSIONS_KEY, loadSavedPrompts().filter(v => v.id !== id));
      if(!removed.ok){ nodes.promptFeedback.textContent = removed.error; return; }
      st.savedPrompts = loadSavedPrompts();
      applyPromptSelection('preset:p0');
      nodes.promptFeedback.textContent = '저장한 프롬프트를 삭제했습니다.';
    }
    async function readFileText(file){
      if(typeof file.text === 'function') return file.text();
      return new TextDecoder().decode(new Uint8Array(await file.arrayBuffer()));
    }
    async function loadTeamPromptFile(file){
      if(!file) return;
      try{
        const raw = await readFileText(file);
        st.teamPromptFile = parseTeamPromptText(raw, file.name);
        renderPromptOptions();
        applyPromptSelection('team-file');
        st.hostedError = st.externalError = '';
        st.copyStatus = '비공개 팀 프롬프트를 불러왔습니다(메모리에만 유지).';
      }catch(e){
        st.hostedError = st.externalError = '팀 프롬프트 파일을 읽지 못했습니다: ' + (e?.message || '오류');
      }
      render();
    }
    function archiveSharingAllowed(){
      const archive = d.archiveFn();
      if(archive && typeof archive.enabled === 'function'){
        try{ return archive.enabled() === true; }catch{ return true; }
      }
      return true;
    }
    function currentArtifactLink(art){
      const target = art || st.artifact;
      if(!target?.sha256 || (!art && st.artifactStale) || !archiveSharingAllowed()) return '';
      const links = d.paperLinksFn();
      if(!links || typeof links.url !== 'function') return '';
      try{
        const value = cleanStr(links.url(target.sha256), 2048);
        return isSafeHttpUrl(value) ? value : '';
      }catch{
        return '';
      }
    }
    function buildExternalCopyPrompt(art, linkUrl){
      const target = art || st.artifact;
      const safeLink = isSafeHttpUrl(linkUrl) ? linkUrl : '';
      const attach = safeLink
        ? 'PDF: ' + safeLink + '\n위 링크의 PDF를 처음부터 끝까지 읽고 그 파일만 기준으로 작업하세요. 링크를 열 수 없으면 PDF 파일을 이 대화에 첨부해 작업하세요.'
        : (target?.name
          ? '원본 파일 ' + target.name + '을 이 대화에 첨부하고 그 파일을 기준으로 작업하세요.'
          : '검수 대상 PDF 파일을 이 대화에 첨부하고 그 파일을 기준으로 작업하세요.');
      const api = d.promptApiFn();
      const rules = st.promptSource.startsWith('preset:') ? api?.BLUE_EXTERNAL_RULES : '';
      const base = [cleanStr(st.promptText) || presetEntry('p0').prompt, rules].filter(Boolean).join('\n\n');
      const fmt = st.privatePrompt ? cleanStr(st.promptFormat) : (cleanStr(st.promptFormat) || DEFAULT_BLUE_FORMAT);
      return api && typeof api.compose === 'function' ? api.compose(base, fmt, attach) : [base, attach, fmt].filter(Boolean).join('\n\n');
    }

    /* ---------- hosted API & auth (direct /v1/ai/* route) ---------- */
    function readConfig(){ try{ return d.configFn() || null; }catch{ return null; } }
    function openMode(){ const cfg = readConfig(); return !!(cfg?.openAccess?.enabled === true); }
    function hookPresent(){ const p = d.providerFn(); return !!p && typeof p.token === 'function'; }
    async function hookToken(){
      const p = d.providerFn();
      if(!p || typeof p.token !== 'function') return '';
      try{
        const value = await p.token();
        const token = typeof value === 'string' && HEADER_TOKEN_RE.test(value) ? value : '';
        if(token) st.hookError = null;
        return token;
      }catch(e){
        st.hookError = { status: Number(e?.status) || 0, code: allowlistedCode(e?.code) };
        return '';
      }
    }
    function storedPasswordSession(){
      const data = readJson(d.ss, HOSTED_SESSION_KEY);
      if(!data || data.apiBase !== st.apiBase || !TOKEN_RE.test(data.token || '')) return null;
      if(data.expiresAt && Number.isFinite(Date.parse(data.expiresAt)) && Date.parse(data.expiresAt) <= d.nowFn()) return null;
      return { source: 'password', token: data.token, apiBase: data.apiBase, author: isObj(data.author) ? data.author : null, expiresAt: cleanStr(data.expiresAt) };
    }
    function currentToken(){ return st.session ? st.session.token : ''; }
    function hostedAuthSource(){ return st.session?.source || (openMode() ? 'open' : ''); }
    async function resolveSession(){
      // Open mode sends no Authorization header: no login and no guest token.
      if(openMode()) return { source: 'open', token: '', apiBase: st.apiBase, author: null, expiresAt: '' };
      if(!hookPresent()) return storedPasswordSession();
      const token = await hookToken();
      return token ? { source: 'hook', token, apiBase: st.apiBase, author: null, expiresAt: '' } : null;
    }
    async function ensureAuthToken(){
      if(!st.session) st.session = await resolveSession();
      return !!st.session;
    }
    async function httpCall(path, opts = {}){
      if(!st.apiBase) throw Object.assign(new Error('missing base'), { kind: 'config' });
      const headers = Object.assign({}, opts.headers || {});
      if(opts.token) headers.Authorization = 'Bearer ' + opts.token;
      const controller = d.Abort ? new d.Abort() : null;
      const timer = controller && opts.timeout ? d.setT(() => { try{ controller.abort(); }catch{} }, opts.timeout) : null;
      try{
        return await d.fetchImpl(st.apiBase + path, {
          method: opts.method || 'GET', headers, body: opts.body,
          signal: controller ? controller.signal : undefined,
          credentials: 'omit', redirect: 'error', cache: 'no-store', mode: 'cors'
        });
      }catch(e){
        throw Object.assign(new Error('request failed'), { kind: e?.name === 'AbortError' ? 'timeout' : 'network' });
      }finally{
        if(timer !== null) d.clearT(timer);
      }
    }
    async function readJsonBody(res){
      try{ const txt = await res.text(); return txt ? JSON.parse(txt) : null; }catch{ return null; }
    }
    function errorFromResponse(res, data){
      const detail = isObj(data?.error) ? data.error : null;
      return Object.assign(new Error('http ' + res.status), {
        status: Number(res.status) || 0,
        code: detail ? allowlistedCode(detail.code) : '',
        requestId: detail ? allowlistedId(detail.requestId) : '',
        retryable: detail?.retryable === true
      });
    }
    async function jsonCall(path, opts = {}){
      const res = await httpCall(path, opts);
      const data = await readJsonBody(res);
      if(!res.ok) throw errorFromResponse(res, data);
      if(!isObj(data)) throw Object.assign(new Error('unexpected response'), { kind: 'protocol' });
      return data;
    }
    function handleSessionEnded(error){
      if(!error || error.status !== 401) return false;
      stopPoll();
      if(openMode()){
        st.hostedError = '서버가 요청을 거부했습니다 (401). 잠시 뒤 다시 시도하세요.';
      }else{
        if(st.session?.source !== 'hook') removeJson(d.ss, HOSTED_SESSION_KEY);
        st.session = null;
        st.hostedError = '세션이 끝났습니다. 다시 로그인하세요.';
      }
      render();
      return true;
    }

    function readyHostedStatus(){
      if(!st.capabilities.modelJobs || !st.capabilities.blueJobs) return '내장 BLUE 실행이 제한되어 있습니다.';
      return (openMode() || st.session) ? '내장 BLUE 준비됨' : '로그인하면 내장 BLUE를 실행할 수 있습니다.';
    }
    function applyCapabilitiesSuccess(caps){
      st.capabilities = caps;
      st.hostedGate = 'ready';
      st.model = caps.models.includes(st.model) ? st.model : defaultBlueModel(caps);
      const allowed = effortsForModel(st.model, caps);
      st.effort = allowed.includes(st.effort) ? st.effort : defaultBlueEffort(caps, st.model);
      fillHostedSelects();
      nodes.hostedMaxCalls.max = caps.maxCallsPerJob;
      nodes.hostedBudgetLabel.textContent = '최대 호출 수 (1–' + caps.maxCallsPerJob + ')';
      st.hostedStatus = readyHostedStatus();
      void refreshServerQueue();
      scheduleQueueRefresh();
    }
    function handleCapabilitiesError(error){
      if(error?.status === 401 || error?.status === 403){
        if(st.session?.source !== 'hook') removeJson(d.ss, HOSTED_SESSION_KEY);
        st.session = null;
        st.hostedGate = 'ready';
        st.hostedStatus = openMode() ? '서버가 요청을 거부했습니다 (' + error.status + '). 잠시 뒤 다시 시도하세요.' : '로그인하면 내장 BLUE를 실행할 수 있습니다.';
        return;
      }
      st.hostedGate = 'disabled';
      st.hostedDisabledMsg = '내장 BLUE 연결 실패 · ' + describeHostedError(error, 'capabilities');
    }
    async function probeCapabilities(){
      const cfg = readConfig();
      const hosted = isObj(cfg?.hostedAi) ? cfg.hostedAi : null;
      const base = hosted?.enabled === true ? (parseBase(hosted.apiBase, true) || parseBase(cfg?.apiBase, true)) : '';
      if(!base){
        st.hostedGate = 'disabled';
        st.hostedDisabledMsg = '내장 BLUE 서비스가 설정되지 않았습니다. 내 AI를 사용하세요.';
        render();
        return;
      }
      st.apiBase = base;
      st.session = await resolveSession();
      st.hostedGate = 'checking';
      st.hostedStatus = '연결 확인 중…';
      render();
      try{
        const token = currentToken();
        const load = () => jsonCall('/v1/ai/capabilities', { token, timeout: TIMEOUTS.auth });
        const caps = normalizeCapabilities(await (token ? load() : publicCapabilities(st.apiBase, load)));
        if(!caps?.enabled){
          st.hostedGate = 'disabled';
          st.hostedDisabledMsg = '이 배포에서는 내장 BLUE가 비활성화되어 있습니다.';
          st.capabilities = null;
        }else{
          applyCapabilitiesSuccess(caps);
        }
      }catch(error){
        handleCapabilitiesError(error);
      }
      render();
    }

    async function hostedLogin(){
      if(st.busy || st.hostedGate === 'disabled' || !st.apiBase) return;
      const username = cleanStr(nodes.loginUser?.value);
      const password = String(nodes.loginPass?.value || '');
      if(nodes.loginPass) nodes.loginPass.value = '';
      if(!username || !password){ st.hostedError = '아이디와 비밀번호를 입력하세요.'; render(); return; }
      st.busy = 'login';
      st.hostedError = '';
      st.hostedStatus = '로그인하는 중…';
      render();
      try{
        const data = await jsonCall('/v1/auth/login', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ username, password }), timeout: TIMEOUTS.auth
        });
        if(!TOKEN_RE.test(data.token || '')) throw Object.assign(new Error('bad token'), { kind: 'protocol' });
        st.session = { source: 'password', token: data.token, apiBase: st.apiBase, author: isObj(data.author) ? data.author : null, expiresAt: cleanStr(data.expiresAt) };
        writeJson(d.ss, HOSTED_SESSION_KEY, { apiBase: st.apiBase, token: st.session.token, author: st.session.author, expiresAt: st.session.expiresAt });
        if(nodes.loginUser) nodes.loginUser.value = '';
        st.busy = '';
        await probeCapabilities();
        await restorePendingHosted();
      }catch(error){
        st.hostedError = describeHostedError(error, 'login');
      }finally{
        if(nodes.loginPass) nodes.loginPass.value = '';
        st.busy = '';
        render();
      }
    }
    async function hostedLogout(){
      if(st.busy) return;
      const sess = st.session;
      stopPoll();
      st.busy = 'logout';
      render();
      try{ if(sess?.source !== 'hook') await httpCall('/v1/logout', { method: 'POST', token: sess.token, timeout: TIMEOUTS.auth }); }catch{}
      finally{
        if(sess?.source !== 'hook') removeJson(d.ss, HOSTED_SESSION_KEY);
        st.session = null;
        st.activeJob = null;
        st.busy = '';
        st.hostedStatus = '로그아웃했습니다.';
        render();
      }
    }

    /* ---------- durable auto-record (no fabricated provenance or silent truncation) ---------- */
    function currentRunsRaw(fileHash){
      const hash = fileHash ?? st.artifact?.sha256;
      return hash ? readRunsForFile(d.ls, hash) : [];
    }
    function currentProjectedRuns(fileHash){
      const hash = fileHash ?? st.artifact?.sha256;
      return hash ? projectRuns(readRunsForFile(d.ls, hash), hash) : [];
    }
    function notifyRunsChange(force){
      const hash = st.artifact?.sha256 || '';
      const revision = st.artifact?.revision || '';
      const runs = hash ? currentProjectedRuns(hash) : [];
      const sig = hash + '|' + revision + '|' + JSON.stringify(runs);
      if(!force && sig === st.lastEmittedSig) return;
      st.lastEmittedSig = sig;
      emitEvent('falsify:w8-runs-change', { fileHash: hash, revision, runs });
    }
    function upsertW8Run(record){
      const all = readW8Runs(d.ls);
      let idx = all.findIndex(r => r.id === record.id);
      if(idx < 0 && record.jobId) idx = all.findIndex(r => r.jobId === record.jobId && r.fileHash === record.fileHash);
      const next = all.slice();
      if(idx >= 0){
        next[idx] = Object.assign({}, next[idx], record, { id: next[idx].id, createdAt: next[idx].createdAt, updatedAt: new Date(d.nowFn()).toISOString() });
      }else{
        next.push(record);
      }
      const saved = writeW8Runs(d.ls, next);
      if(!saved.ok) throw new Error(saved.error);
      return idx >= 0 ? next[idx] : record;
    }
    function buildHostedRecord(job, meta, art, findings){
      const ts = job.updatedAt || job.createdAt || new Date(d.nowFn()).toISOString();
      const isPartial = job.state === 'interrupted' || job.result?.partial === true || job.result?.coverage?.complete === false;
      return {
        id: 'hosted-' + job.id,
        fileHash: art.sha256,
        revision: art.revision,
        fileName: art.name,
        detector: DETECTOR_HOSTED,
        sourceKind: 'hosted',
        authSource: meta.authSource || '',
        jobId: job.id,
        requestId: 'hosted:' + job.id,
        model: cleanModel(job.model || meta.model),
        effort: cleanStr(job.effort || meta.effort, 16),
        condition: cleanStr(meta.condition, 160),
        promptLabel: cleanStr(meta.promptLabel, 160),
        privatePrompt: meta.privatePrompt === true,
        status: job.state === 'interrupted' ? 'interrupted' : (cleanStr(job.result?.status, 32) || 'ok'),
        partial: isPartial,
        sensorSummary: cleanSensorSummary(job.result?.sensorSummary),
        coverage: isObj(job.result?.coverage) ? clone(job.result.coverage) : null,
        createdAt: job.createdAt || ts,
        updatedAt: ts,
        findings
      };
    }
    async function persistHostedBlueResult(job, meta){
      const fileHash = meta.fileHash;
      if(!HEX_64.test(fileHash || '') || !hasValidHostedFindings(job)) return null;
      const art = st.artifact?.sha256 === fileHash
        ? st.artifact
        : { file: null, sha256: fileHash, revision: meta.revision || ('rev-' + fileHash.slice(0, 12)), name: meta.fileName || 'hosted.pdf' };
      const segInfo = await ensureSegments(art);
      const findings = normalizeHostedFindings(job.result.findings, segInfo.segments);
      const saved = upsertW8Run(buildHostedRecord(job, meta, art, findings));
      if(st.artifact?.sha256 === fileHash) notifyRunsChange(true);
      return saved;
    }

    /* ---------- hosted upload, submit, poll, cancel, pending resume ---------- */
    function readCachedUpload(fileHash){
      if(st.uploadByHash.has(fileHash)) return st.uploadByHash.get(fileHash);
      const stored = readJson(d.ss, HOSTED_UPLOAD_KEY);
      if(stored?.apiBase === st.apiBase && stored.sha256 === fileHash && stored.id){
        st.uploadByHash.set(fileHash, stored);
        return stored;
      }
      return null;
    }
    async function readVerifiedPdfBytes(art){
      if(!art.file || typeof art.file.arrayBuffer !== 'function'){
        throw Object.assign(new Error('검수할 PDF 파일이 준비되지 않았습니다.'), { kind: 'local' });
      }
      const limit = st.capabilities?.maxUploadBytes || MAX_UPLOAD_FALLBACK;
      if(Number(art.file.size) > limit) throw Object.assign(new Error('PDF가 서버 한도(' + sizeLabel(limit) + ')를 넘습니다.'), { kind: 'local' });
      const bytes = new Uint8Array(await art.file.arrayBuffer());
      if(!bytes.byteLength || bytes.byteLength > limit) throw Object.assign(new Error('PDF 크기를 확인하세요.'), { kind: 'local' });
      if(!isPdfBytes(bytes)) throw Object.assign(new Error('내장 BLUE는 PDF 파일만 지원합니다.'), { kind: 'local' });
      if(await sha256Hex(bytes, d.cryptoApi) !== art.sha256){
        throw Object.assign(new Error('PDF 해시가 현재 버전과 다릅니다.'), { kind: 'local' });
      }
      return bytes;
    }
    async function ensureHostedUpload(art, expectedId){
      const cached = !expectedId && readCachedUpload(art.sha256);
      if(cached) return cached;
      const bytes = await readVerifiedPdfBytes(art);
      const data = await jsonCall('/v1/ai/uploads', {
        method: 'POST', token: currentToken(), body: bytes, timeout: TIMEOUTS.upload,
        headers: { 'Content-Type': 'application/pdf', 'X-Falsify-File-Name': encodeURIComponent(art.name) }
      });
      const upload = isObj(data.upload) && typeof data.upload.id === 'string' ? data.upload : null;
      if(!upload || upload.sha256 !== art.sha256 || (expectedId && upload.id !== expectedId)) throw Object.assign(new Error('업로드 정보 불일치'), { kind: 'protocol' });
      const desc = {
        id: upload.id, sha256: upload.sha256, apiBase: st.apiBase,
        name: safeName(upload.name) || art.name, mime: 'application/pdf',
        bytes: positiveInt(upload.bytes) || bytes.byteLength, deduplicated: upload.deduplicated === true
      };
      st.uploadByHash.set(art.sha256, desc);
      writeJson(d.ss, HOSTED_UPLOAD_KEY, desc);
      return desc;
    }

    function upsertPending(entry){
      const list = readPendingJobs(d.ls);
      const idx = list.findIndex(x => x.id === entry.id || (entry.jobId && x.jobId === entry.jobId));
      const next = list.slice();
      if(idx >= 0) next[idx] = Object.assign({}, next[idx], entry, { updatedAt: new Date(d.nowFn()).toISOString() });
      else next.push(entry);
      writePendingJobs(d.ls, next);
      return idx >= 0 ? next[idx] : entry;
    }
    function dropPending(entryId, jobId){
      const list = readPendingJobs(d.ls).filter(x => x.id !== entryId && (!jobId || x.jobId !== jobId));
      writePendingJobs(d.ls, list);
      if(st.activePending && (st.activePending.id === entryId || (jobId && st.activePending.jobId === jobId))){
        st.activePending = null;
      }
    }
    function pendingForCurrent(){
      const hash = st.artifact?.sha256;
      if(!hash) return null;
      return readPendingJobs(d.ls).filter(j => j.fileHash === hash && (!st.apiBase || j.apiBase === st.apiBase)).at(-1) || null;
    }
    function fallbackJobMeta(job){
      return {
        id: 'pend-' + job.id,
        authSource: hostedAuthSource(),
        fileHash: st.artifact?.sha256 || '',
        revision: st.artifact?.revision || '',
        fileName: st.artifact?.name || 'hosted.pdf',
        model: job.model || st.model,
        effort: job.effort || st.effort,
        condition: st.condition,
        promptLabel: st.promptLabel,
        privatePrompt: st.privatePrompt
      };
    }
    function isCurrentPaper(paperGen, hash){
      return !st.destroyed && st.paperGen === paperGen && (!hash || st.artifact?.sha256 === hash);
    }
    function beginBusy(kind){
      const tok = ++st.busySeq;
      st.busy = kind; st.busyToken = tok;
      return tok;
    }
    function endBusy(tok){
      if(st.busyToken === tok){ st.busy = ''; st.busyToken = 0; }
    }
    function applyRunningJob(job, meta, paperGen, statusText){
      const nextPending = upsertPending({ ...meta, apiBase: st.apiBase, jobId: job.id, state: job.state,
        model: job.model || meta.model, effort: job.effort || meta.effort });
      if(!isCurrentPaper(paperGen, meta.fileHash)) return;
      st.pollFailures = 0;
      st.activeJob = job; st.activePending = nextPending;
      st.hostedStatus = statusText;
      schedulePoll(job.id, nextPending);
    }
    async function settleTerminalHostedJob(job, meta, paperGen){
      let saved, outcome = '결과 형식이 올바르지 않아 기록하지 않았습니다.';
      if(!['failed', 'cancelled'].includes(job.state)){
        try{ saved = await persistHostedBlueResult(job, meta); }
        catch(e){ outcome = e?.message || '결과를 저장하지 못했습니다.'; }
      }
      dropPending(meta.id, job.id);
      if(!isCurrentPaper(paperGen, meta.fileHash)) return;
      stopPoll(); stopClock(); st.jobStartedAt = 0;
      applyTerminalUi(job, outcome, saved, meta);
    }
    function applyTerminalUi(job, outcome, saved, meta){
      st.activeJob = job;
      if(job.state === 'failed'){
        st.lastTerminalState = 'failed';
        st.hostedStatus = '';
        const code = allowlistedCode(job.failure?.code);
        st.hostedError = '내장 BLUE 실패' + (code && FAILURE_LABELS[code] ? ': ' + FAILURE_LABELS[code] : '');
      }else if(job.state === 'cancelled'){
        st.lastTerminalState = 'cancelled';
        st.hostedStatus = '내장 BLUE 실행이 취소되었습니다.';
      }else if(!saved){
        st.lastTerminalState = 'failed';
        st.hostedStatus = '';
        st.hostedError = outcome;
      }else{
        st.lastTerminalState = '';
        if(st.filterRunId !== 'all') st.filterRunId = saved.id;
        nodes.ticketSection?.scrollIntoView?.({ behavior: 'smooth', block: 'start' });
        const count = saved.findings.length;
        st.hostedStatus = UNDECIDED_RUNS[saved.status]?.hosted || (job.state === 'interrupted'
          ? '중단된 부분 결과를 기록했습니다 · 지적 ' + count + '건'
          : '내장 BLUE 완료 · 지적 ' + count + '건 자동 기록됨');
      }
    }
    function handlePollError(error, jobId, pendingMeta){
      if(handleSessionEnded(error)) return;
      st.pollFailures++;
      if(error?.status === 404){
        stopPoll();
        st.activeJob = null;
        if(pendingMeta) dropPending(pendingMeta.id, jobId);
        st.hostedError = '서버에서 해당 작업을 찾지 못했습니다.';
      }else if(st.pollFailures >= MAX_POLL_FAILURES){
        stopPoll(); stopClock();
        st.hostedStatus = '';
        st.hostedError = '작업 상태 요청이 ' + MAX_POLL_FAILURES + '번 연속 실패했습니다. 「상태 새로고침」을 누르세요.';
      }else if(st.activeJob && !TERMINAL_STATES.includes(st.activeJob.state)){
        schedulePoll(jobId, pendingMeta || st.activePending);
        st.hostedStatus = '연결을 다시 확인하는 중…';
      }
    }
    async function refreshHostedJob(jobId, pendingMeta, opts = {}){
      const paperGen = st.paperGen, meta = pendingMeta || st.activePending || fallbackJobMeta({ id: jobId });
      const targetHash = meta.fileHash;
      if(!jobId || !(await ensureAuthToken()) || !isCurrentPaper(paperGen, targetHash)) return;
      const tok = opts.poll ? 0 : beginBusy('refresh');
      if(tok){ st.hostedError = ''; render(); }
      try{
        const data = await jsonCall('/v1/ai/jobs/' + encodeURIComponent(jobId), { token: currentToken(), timeout: TIMEOUTS.job });
        const job = hostedResponseJob(data, 'refresh');
        if(TERMINAL_STATES.includes(job.state)) await settleTerminalHostedJob(job, meta, paperGen);
        else applyRunningJob(job, meta, paperGen, formatJobProgress(job));
      }catch(error){
        if(isCurrentPaper(paperGen, targetHash)) handlePollError(error, jobId, meta);
      }finally{
        if(tok) endBusy(tok);
        if(!st.destroyed) render();
      }
    }
    function schedulePoll(jobId, meta){
      if(st.pollTimer !== null || st.destroyed) return;
      const delay = POLL_DELAYS[Math.min(st.pollAttempt, POLL_DELAYS.length - 1)];
      st.pollAttempt++;
      st.pollTimer = later(() => {
        st.pollTimer = null;
        if(jobId && !st.destroyed) void refreshHostedJob(jobId, meta, { poll: true });
      }, delay);
    }

    function validateHostedLaunch(art){
      if(!st.capabilities?.modelJobs || !st.capabilities?.blueJobs) return '이 화면에서는 내장 BLUE를 실행할 수 없습니다.';
      if(st.activeJob && !TERMINAL_STATES.includes(st.activeJob.state)) return '이미 실행 중인 내장 BLUE 작업이 있습니다.';
      if(!art) return '검수할 PDF를 먼저 열어 주세요.';
      const prompt = String(st.promptText || '').normalize('NFC').trim();
      const maxPrompt = st.capabilities.maxPromptChars || MAX_PROMPT_FALLBACK;
      if(!prompt) return '검수 지시문이 비어 있습니다.';
      if(codePoints(prompt) > maxPrompt) return '검수 지시문이 서버 한도(' + maxPrompt + '자)를 넘습니다.';
      if(st.maxCalls !== ''){
        const n = Number(st.maxCalls);
        const maxCalls = st.capabilities.maxCallsPerJob;
        if(!Number.isInteger(n) || n < 1 || n > maxCalls) return '최대 호출 수는 1–' + maxCalls + ' 사이 정수여야 합니다.';
      }
      return '';
    }
    function effectiveHostedEffort(){
      return st.effort;
    }
    function buildHostedJobBody(){
      // Strict RED/BLUE separation: only allowlisted BLUE fields enter /v1/ai/jobs.
      const body = { role: 'blue', prompt: st.promptText.normalize('NFC').trim(), useEvidence: st.useEvidence,
        twoPass: st.twoPass, useVisual: st.useVisual && supportsVisual(st.model, st.capabilities, st.teamUp), externalOracle: st.externalOracle };
      if(st.teamUp) body.teamUp = true;
      if(st.codeVerify) body.codeVerify = true;
      if(st.model) body.model = st.model;
      const effort = effectiveHostedEffort();
      if(effort) body.effort = effort;
      if(st.maxCalls !== '') body.budget = { maxCalls: Number(st.maxCalls) };
      return body;
    }
    async function prepareHostedPending(art, reusePending, paperGen){
      // Snapshot options before upload. Compare retries by digest without storing prompt text.
      const body = buildHostedJobBody();
      const meta = { model: st.model, effort: effectiveHostedEffort(), condition: cleanStr(st.condition, 160),
        authSource: hostedAuthSource(),
        promptLabel: st.promptLabel, privatePrompt: st.privatePrompt, maxCalls: st.maxCalls,
        useEvidence: body.useEvidence, twoPass: body.twoPass, useVisual: body.useVisual,
        externalOracle: body.externalOracle, teamUp: st.teamUp, codeVerify: st.codeVerify };
      if(reusePending?.fileHash !== art.sha256) reusePending = null;
      const upload = reusePending?.uploadId
        ? { id: reusePending.uploadId, sha256: art.sha256 }
        : await ensureHostedUpload(art);
      body.uploadId = upload.id;
      const requestHash = await digestText(JSON.stringify(body), d.cryptoApi, d.Encoder);
      const retry = reusePending?.requestHash === requestHash;
      if(retry) meta.authSource = reusePending.authSource || '';
      body.idempotencyKey = retry ? reusePending.idempotencyKey
        : 'w8blue-' + (await digestText(art.sha256 + '\n' + makeId('run', d.cryptoApi) + '\n' + d.nowFn(), d.cryptoApi, d.Encoder)).slice(0, 40);
      const nowIso = new Date(d.nowFn()).toISOString();
      const pending = upsertPending({
        id: reusePending?.id || makeId('pend', d.cryptoApi),
        apiBase: st.apiBase, fileHash: art.sha256, revision: art.revision, fileName: art.name,
        uploadId: upload.id, idempotencyKey: body.idempotencyKey, requestHash, jobId: '', state: 'queued',
        ...meta, createdAt: retry ? reusePending.createdAt : nowIso, updatedAt: nowIso
      });
      if(isCurrentPaper(paperGen, art.sha256)) st.activePending = pending;
      return { body, pending, reused: retry };
    }
    function clearStaleHostedUpload(art, prep, paperGen){
      st.uploadByHash.delete(art.sha256);
      const stored = readJson(d.ss, HOSTED_UPLOAD_KEY);
      if(stored?.apiBase === st.apiBase && stored.id === prep.body.uploadId) removeJson(d.ss, HOSTED_UPLOAD_KEY);
      prep.pending = upsertPending({ ...prep.pending, uploadId: '' });
      if(isCurrentPaper(paperGen, art.sha256)) st.activePending = prep.pending;
    }
    async function submitHostedJob(art, prep, paperGen){
      const body = JSON.stringify(prep.body);
      for(const retry of [false, true]){
        try{
          return await jsonCall('/v1/ai/jobs', {
            method: 'POST', token: currentToken(), headers: { 'Content-Type': 'application/json' },
            body, timeout: TIMEOUTS.job
          });
        }catch(error){
          if(error.status !== 404 || error.code !== 'upload_expired') throw Object.assign(error, { stage: 'submit' });
          clearStaleHostedUpload(art, prep, paperGen);
          if(prep.reused) throw Object.assign(new Error('이전 제출의 접수 여부를 확인하기 전에 PDF가 만료됐어요. 새 작업을 원할 때만 다시 실행해 주세요.'), { kind: 'local' });
          if(retry) throw error;
          const upload = await ensureHostedUpload(art, prep.body.uploadId);
          prep.pending = upsertPending({ ...prep.pending, uploadId: upload.id });
          if(isCurrentPaper(paperGen, art.sha256)) st.activePending = prep.pending;
        }
      }
    }
    function hostedResponseJob(data, stage){
      if(!isObj(data.job) || typeof data.job.id !== 'string' || !data.job.id) throw Object.assign(new Error('bad job'), { kind: 'protocol', stage });
      return data.job;
    }
    async function handleHostedSubmitResponse(data, pending, paperGen){
      const job = hostedResponseJob(data, 'submit');
      if(TERMINAL_STATES.includes(job.state)) await settleTerminalHostedJob(job, pending, paperGen);
      else applyRunningJob(job, pending, paperGen, data.replayed ? '기존 내장 BLUE 작업을 이어서 확인합니다.' : '내장 BLUE 검수를 시작했습니다.');
    }
    function handleHostedSubmitError(error, unanswered){
      stopClock();
      st.jobStartedAt = 0;
      if(handleSessionEnded(error)) return;
      st.lastTerminalState = 'failed';
      st.hostedStatus = '';
      st.hostedError = unanswered
        ? '접수 응답을 확인하지 못했습니다. 같은 설정으로 「내장 BLUE 실행」을 다시 누르면 같은 요청으로 이어집니다. 지시문이나 실행 옵션을 바꾸면 새 요청을 보냅니다.'
        : describeHostedError(error, 'submit');
    }
    function cleanFailedSubmission(error, prep){
      const pending = prep?.pending;
      if(error?.stage === 'submit' && (['network', 'timeout', 'protocol'].includes(error.kind) || error.status >= 500)) return true;
      if(pending?.uploadId && !pending.jobId && !(error.status === 429 && prep.reused)) dropPending(pending.id);
      return false;
    }
    async function startHostedBlue(){
      if(st.busy || st.hostedGate !== 'ready') return;
      const paperGen = st.paperGen;
      const authorized = await ensureAuthToken();
      if(!isCurrentPaper(paperGen)) return;
      if(!authorized){ st.hostedError = '먼저 로그인하세요.'; render(); return; }
      const art = await resolveArtifact();
      if(!isCurrentPaper(paperGen) || st.busy) return;
      if(art){ st.artifact = art; st.artifactStale = false; }
      const problem = validateHostedLaunch(art);
      if(problem){ st.hostedError = problem; render(); return; }
      const tok = beginBusy('submit'), artHash = art.sha256;
      st.hostedError = ''; st.lastTerminalState = ''; st.jobStartedAt = d.nowFn(); st.hostedStatus = 'PDF 업로드 확인 중…'; render();
      // Reuse the upload for this PDF. Only an unchanged request also reuses its key.
      const unanswered = st.activePending?.jobId ? null : st.activePending;
      let prep;
      try{
        prep = await prepareHostedPending(art, unanswered, paperGen);
        if(isCurrentPaper(paperGen, artHash)){ st.hostedStatus = '내장 BLUE 작업 접수 중…'; render(); }
        const data = await submitHostedJob(art, prep, paperGen);
        await handleHostedSubmitResponse(data, prep.pending, paperGen);
      }catch(error){
        const uncertain = cleanFailedSubmission(error, prep);
        if(isCurrentPaper(paperGen, artHash)) handleHostedSubmitError(error, uncertain);
      }finally{
        endBusy(tok);
        if(!st.destroyed) render();
      }
    }

    function applyCancelResponse(job, targetMeta, paperGen){
      const terminal = TERMINAL_STATES.includes(job.state);
      if(terminal) dropPending(targetMeta.id, job.id);
      if(!isCurrentPaper(paperGen, targetMeta.fileHash)) return;
      st.activeJob = job;
      if(terminal){
        stopPoll(); stopClock(); st.jobStartedAt = 0;
        st.lastTerminalState = job.state === 'failed' ? 'failed' : 'cancelled';
        st.hostedStatus = '내장 BLUE 실행을 취소했습니다.';
      }else{
        st.hostedStatus = '취소를 요청했습니다.';
        schedulePoll(job.id, targetMeta);
      }
    }
    async function cancelHostedBlue(){
      if(st.busy || !st.activeJob || TERMINAL_STATES.includes(st.activeJob.state)) return;
      const paperGen = st.paperGen, targetJob = st.activeJob;
      const targetMeta = st.activePending || fallbackJobMeta(targetJob), targetHash = targetMeta.fileHash;
      if(!(await ensureAuthToken()) || !isCurrentPaper(paperGen, targetHash)) return;
      const tok = beginBusy('cancel');
      st.hostedError = ''; render();
      try{
        const { job } = await jsonCall('/v1/ai/jobs/' + encodeURIComponent(targetJob.id) + '/cancel', { method: 'POST', token: currentToken(), timeout: TIMEOUTS.cancel });
        if(!isObj(job) || !job.id) return;
        if(job.state === 'completed') await settleTerminalHostedJob(job, targetMeta, paperGen);
        else applyCancelResponse(job, targetMeta, paperGen);
      }catch(error){
        if(isCurrentPaper(paperGen, targetHash) && !handleSessionEnded(error)) st.hostedError = describeHostedError(error, 'cancel');
      }finally{
        endBusy(tok);
        if(!st.destroyed) render();
      }
    }

    function legacyHostedPending(hash){
      if(!hash) return null;
      const hostedRuns = readJson(d.ss, HOSTED_RUNS_KEY);
      const entries = isObj(hostedRuns?.runs) ? Object.values(hostedRuns.runs) : [];
      const m = entries.find(e => e?.role === 'blue' && e.sha256 === hash && e.apiBase === st.apiBase && e.jobId);
      if(!m || readW8Runs(d.ls).some(r => r.jobId === m.jobId && r.fileHash === hash)) return null;
      return {
        id: 'hosted-legacy-' + m.jobId, apiBase: st.apiBase, fileHash: hash,
        revision: st.artifact?.revision || '', fileName: st.artifact?.name || 'hosted.pdf',
        uploadId: m.uploadId || '', idempotencyKey: m.key || '', jobId: m.jobId, state: 'running',
        model: m.model || '', effort: m.effort || '', condition: '', promptLabel: '내장 BLUE', privatePrompt: false,
        createdAt: m.updatedAt || new Date(d.nowFn()).toISOString()
      };
    }
    const hostedFlags = ['useEvidence', 'twoPass', 'useVisual', 'externalOracle', 'teamUp', 'codeVerify'];
    function restoreHostedOptions(pending){
      for(const key of ['model', 'effort', 'maxCalls', ...hostedFlags]){
        if(key in pending) st[key] = pending[key];
      }
      fillHostedSelects();
      nodes.hostedMaxCalls.value = st.maxCalls;
      syncHostedOptions();
    }
    async function restorePendingHosted(){
      if(st.hostedGate !== 'ready' || !st.apiBase) return;
      const pending = pendingForCurrent() || legacyHostedPending(st.artifact?.sha256 || '');
      st.activePending = pending;
      if(!pending?.jobId){
        if(pending) restoreHostedOptions(pending);
        return;
      }
      if(!st.session && !openMode()){
        st.hostedStatus = '진행 중이던 내장 BLUE 작업이 있습니다. 로그인하면 이어서 확인합니다.';
        render();
        return;
      }
      st.hostedStatus = '진행 중이던 내장 BLUE 작업을 이어서 확인합니다…';
      render();
      await refreshHostedJob(pending.jobId, pending, { poll: true });
    }

    /* ---------- external AI import & durable dedupe across reload ---------- */
    function parseExternalBatch(raw, art, segInfo, modelInput, conditionInput){
      const X = d.exchangeFn();
      if(typeof X?.parse === 'function'){
        return X.parse(raw, {
          role: 'blue', fileHash: art.sha256, sourceHash: segInfo.sourceHash || undefined,
          segments: segInfo.segments, model: modelInput || undefined, condition: conditionInput || undefined,
          prompt: st.privatePrompt ? undefined : cleanStr(st.promptText) || undefined
        });
      }
      const parsed = parseJsonBlock(raw);
      const items = Array.isArray(parsed?.findings) ? parsed.findings : (Array.isArray(parsed) ? parsed : (parsed ? [] : [{ rationale: raw.trim(), matchStatus: 'missing' }]));
      return {
        schema: 'falsify.external-batch.v1', id: makeId('ext', d.cryptoApi), role: 'blue',
        fileHash: art.sha256, raw, model: modelInput || parsed?.model, condition: conditionInput || parsed?.condition,
        importedAt: new Date(d.nowFn()).toISOString(), status: items.length || isExplicitZeroFindingResponse(raw) ? 'ok' : 'unparsed',
        items, diagnostics: []
      };
    }
    function validateExternalBatch(batch, raw){
      if(batch.diagnostics?.some(diag => diag.code === 'role-mismatch')) return 'RED 역할 응답입니다. BLUE 검수 응답을 넣어 주세요.';
      if(batch.diagnostics?.some(diag => diag.code === 'input-limit')) return '응답 길이가 한도를 넘어 가져오지 않았습니다.';
      const invalidJson = batch.diagnostics?.find(diag => diag.code === 'invalid-blue-json');
      if(invalidJson) return invalidJson.message;
      if(!batch.items?.length && !isExplicitZeroFindingResponse(raw)){
        return '지적 항목이나 정상 무결함 응답을 찾지 못해 기록하지 않았습니다.';
      }
      return '';
    }
    function buildExternalRecord(art, batch, segInfo, meta){
      const nowIso = new Date(d.nowFn()).toISOString();
      const zero = !batch.items.length && isExplicitZeroFindingResponse(meta.raw);
      const parsed = parseJsonBlock(meta.raw);
      const model = cleanModel(meta.modelInput || batch.model);
      const condition = cleanStr(meta.conditionInput || batch.condition, 160);
      return {
        id: makeId('ext', d.cryptoApi),
        fileHash: art.sha256,
        revision: art.revision,
        fileName: art.name,
        detector: DETECTOR_EXTERNAL,
        sourceKind: 'external',
        rawKey: externalRawKey(model, condition, meta.raw),
        model,
        condition,
        promptLabel: st.promptLabel,
        privatePrompt: st.privatePrompt,
        partial: batch.partial === true || parsed?.partial === true || parsed?.coverage?.complete === false,
        status: cleanStr(parsed?.status, 32) || (zero ? 'ok' : (cleanStr(batch.status, 32) || 'ok')),
        report: cleanStr(batch.report),
        zeroDropSummary: batch.zeroDropSummary ? clone(batch.zeroDropSummary) : null,
        diagnostics: Array.isArray(batch.diagnostics) ? clone(batch.diagnostics) : [],
        createdAt: nowIso,
        updatedAt: nowIso,
        findings: (batch.items || []).map((item, idx) => normalizeExternalFinding(item, idx, segInfo.segments))
      };
    }
    function externalSummaryLine(saved, batch){
      const unmatched = saved.findings.filter(f => f.pageIndex === null).length;
      const diag = (batch.diagnostics || []).map(x => x.message).filter(Boolean).join(' ');
      const undecided = UNDECIDED_RUNS[saved.status]?.external;
      const count = undecided && !saved.findings.length ? ''
        : '지적 ' + saved.findings.length + '건' + (unmatched ? ' (위치 미지정 ' + unmatched + '건)' : '');
      return ['기록됨', undecided, count, diag].filter(Boolean).join(' · ');
    }
    function focusImportedResult(){
      const scrollEl = nodes.ticketSection && !nodes.ticketSection.hidden ? nodes.ticket : nodes.resultsSummary;
      const focusEl = nodes.verdictTitle && !nodes.verdictBox?.hidden ? nodes.verdictTitle : (nodes.ticket && !nodes.ticketSection?.hidden ? nodes.ticket : null);
      if(scrollEl && typeof scrollEl.scrollIntoView === 'function'){
        try{ scrollEl.scrollIntoView({ block: 'start' }); }catch{}
      }
      if(focusEl && typeof focusEl.focus === 'function'){
        try{ focusEl.focus({ preventScroll: true }); }catch{ try{ focusEl.focus(); }catch{} }
      }
    }
    function failExternalImport(message){
      st.externalError = message;
      st.externalStatus = '';
      render();
      return null;
    }
    async function importExternalText(rawText, opts = {}){
      const paperGen = st.paperGen;
      const raw = typeof rawText === 'string' ? rawText : '';
      if(!raw.trim()) return failExternalImport('AI 응답을 붙여넣거나 파일을 선택하세요.');
      const art = await resolveArtifact();
      if(!isCurrentPaper(paperGen, art?.sha256)) return null;
      if(!art) return failExternalImport('검수할 PDF를 먼저 열어 주세요.');
      st.artifact = art;
      st.artifactStale = false;
      const modelInput = cleanModel(opts.model !== undefined ? opts.model : st.externalModel);
      const conditionInput = cleanStr(opts.condition !== undefined ? opts.condition : st.condition, 160);
      const segInfo = await ensureSegments(art);
      if(!isCurrentPaper(paperGen, art.sha256)) return null;
      const batch = parseExternalBatch(raw, art, segInfo, modelInput, conditionInput);
      const invalid = validateExternalBatch(batch, raw);
      if(invalid) return failExternalImport(invalid);
      try{
        const saved = upsertW8Run(buildExternalRecord(art, batch, segInfo, { raw, modelInput, conditionInput }));
        st.lastTerminalState = '';
        st.externalError = '';
        st.externalStatus = externalSummaryLine(saved, batch);
        if(st.filterRunId !== 'all') st.filterRunId = saved.id;
        if(nodes.externalAnswer) nodes.externalAnswer.value = '';
        if(nodes.externalFile) nodes.externalFile.value = '';
        notifyRunsChange(true);
        render();
        focusImportedResult();
        return saved;
      }catch(e){
        return failExternalImport(e?.message || '저장하지 못했습니다.');
      }
    }

    /* ---------- post-record edits ---------- */
    function ensureMutableRun(runId){
      const all = readW8Runs(d.ls);
      const idx = all.findIndex(r => r.id === runId);
      return idx >= 0 ? { all, idx } : null;
    }
    function updateRunMeta(runId, patch){
      const found = ensureMutableRun(runId);
      if(!found) return false;
      const rec = Object.assign({}, found.all[found.idx]);
      if(Object.hasOwn(patch, 'model')) rec.model = cleanModel(patch.model);
      if(Object.hasOwn(patch, 'condition')) rec.condition = cleanStr(patch.condition, 160);
      rec.updatedAt = new Date(d.nowFn()).toISOString();
      found.all[found.idx] = rec;
      const saved = writeW8Runs(d.ls, found.all);
      if(!saved.ok){ st.externalError = saved.error; render(); return false; }
      notifyRunsChange(true);
      render();
      return true;
    }
    function updateFindingLocation(runId, findingIndex, patch){
      const found = ensureMutableRun(runId);
      if(!found) return false;
      const rec = clone(found.all[found.idx]);
      const f = Array.isArray(rec.findings) ? rec.findings[findingIndex] : null;
      if(!f) return false;
      if(Object.hasOwn(patch, 'pageIndex')) f.pageIndex = Number.isInteger(patch.pageIndex) && patch.pageIndex >= 0 ? patch.pageIndex : null;
      if(Object.hasOwn(patch, 'locationLabel')) f.locationLabel = cleanStr(patch.locationLabel, 240);
      if(Object.hasOwn(patch, 'segmentId')) f.segmentId = cleanStr(patch.segmentId) || null;
      f.matchStatus = f.pageIndex !== null ? 'manual' : 'missing';
      rec.updatedAt = new Date(d.nowFn()).toISOString();
      found.all[found.idx] = rec;
      const saved = writeW8Runs(d.ls, found.all);
      if(!saved.ok){ st.externalError = saved.error; render(); return false; }
      notifyRunsChange(true);
      render();
      return true;
    }
    function deleteRun(runId){
      const all = readW8Runs(d.ls);
      const next = all.filter(r => r.id !== runId);
      if(next.length === all.length) return false;
      writeW8Runs(d.ls, next);
      if(st.filterRunId === runId) st.filterRunId = 'all';
      notifyRunsChange(true);
      render();
      return true;
    }

    /* ---------- clipboard & PDF download ---------- */
    function isCopyStale(myCopyEpoch, myArtEpoch){
      return st.destroyed || myCopyEpoch !== st.copyEpoch || myArtEpoch !== st.artifactEpoch;
    }
    function applyFreshArtifact(nextArt){
      const changed = nextArt?.sha256 !== st.artifact?.sha256;
      st.artifact = nextArt;
      st.artifactStale = false;
      if(changed){
        resetForNewArtifact(nextArt, true);
        notifyRunsChange(true);
      }
      return changed;
    }
    function ensureArtifactLink(links, art){
      const archive = d.archiveFn();
      return archive?.revision ? archive.revision(art) : links.ensure(art.file, art.sha256);
    }
    function availableLink(url){ return archiveSharingAllowed() ? url : ''; }
    async function resolveExternalLink(art, myCopyEpoch, myArtEpoch){
      const links = d.paperLinksFn();
      if(!art?.sha256 || !archiveSharingAllowed()) return { url: '', failed: false, stale: false };
      const existing = currentArtifactLink(art);
      if(existing) return { url: existing, failed: false, stale: false };
      if(!art.file || typeof links?.ensure !== 'function') return { url: '', failed: false, stale: false };
      st.copyingLink = true;
      st.copyStatus = 'PDF 링크를 준비하는 중…';
      renderExternalControls();
      let linkUrl = '';
      let failed = false;
      try{
        const ensured = cleanStr(await ensureArtifactLink(links, art), 2048);
        linkUrl = isSafeHttpUrl(ensured) ? ensured : '';
        if(!linkUrl) failed = true;
      }catch{
        failed = true;
        linkUrl = '';
      }finally{
        if(myCopyEpoch === st.copyEpoch) st.copyingLink = false;
      }
      if(isCopyStale(myCopyEpoch, myArtEpoch)) return { url: '', failed, stale: true };
      const latest = await resolveArtifact();
      if(isCopyStale(myCopyEpoch, myArtEpoch)) return { url: '', failed, stale: true };
      if(!latest || latest.sha256 !== art.sha256){
        applyFreshArtifact(latest);
        render();
        return { url: '', failed, stale: true };
      }
      return { url: availableLink(linkUrl), failed, stale: false };
    }
    function copyFeedback(copied, linkUrl, linkFailed){
      if(linkUrl){
        return copied
          ? '지시문과 PDF 링크를 복사했습니다. 내 AI에 붙여 넣으세요.'
          : 'PDF 링크가 포함된 지시문을 아래 상자에서 직접 복사하세요.';
      }
      if(linkFailed){
        return copied
          ? 'PDF 링크를 만들지 못해 파일 첨부 안내로 지시문을 복사했습니다. PDF를 첨부하고 붙여 넣으세요.'
          : 'PDF 링크를 만들지 못했습니다. 아래 상자에서 지시문을 직접 복사하고 PDF를 첨부하세요.';
      }
      return copied
        ? '지시문을 복사했습니다. PDF를 첨부하고 붙여 넣으세요.'
        : '아래 상자에서 지시문을 직접 복사하세요.';
    }
    async function copyInstructions(){
      const myCopyEpoch = ++st.copyEpoch;
      const myArtEpoch = st.artifactEpoch;
      const art = await resolveArtifact();
      if(isCopyStale(myCopyEpoch, myArtEpoch)) return;
      if(!art){
        st.artifact = null;
        st.artifactStale = false;
        st.copyStatus = '검수할 PDF를 먼저 열어 주세요.';
        render();
        return;
      }
      applyFreshArtifact(art);
      const linkResult = await resolveExternalLink(art, myCopyEpoch, myArtEpoch);
      if(linkResult.stale || isCopyStale(myCopyEpoch, myArtEpoch)) return;
      const text = buildExternalCopyPrompt(art, linkResult.url);
      const clip = root.navigator?.clipboard;
      if(clip && typeof clip.writeText === 'function'){
        try{
          await clip.writeText(text);
          if(isCopyStale(myCopyEpoch, myArtEpoch)) return;
          if(nodes.copyFallback){ nodes.copyFallback.value = ''; nodes.copyFallback.hidden = true; }
          st.copyStatus = copyFeedback(true, linkResult.url, linkResult.failed);
          render();
          return;
        }catch{}
      }
      if(isCopyStale(myCopyEpoch, myArtEpoch)) return;
      if(nodes.copyFallback){
        nodes.copyFallback.value = text;
        nodes.copyFallback.hidden = false;
        nodes.copyFallback.focus?.();
        nodes.copyFallback.select?.();
      }
      st.copyStatus = copyFeedback(false, linkResult.url, linkResult.failed);
      render();
    }
    async function downloadCurrentPdf(){
      const art = st.artifact;
      if(!art?.file || typeof art.file.arrayBuffer !== 'function') return;
      try{
        const bytes = await art.file.arrayBuffer();
        const href = d.UrlApi.createObjectURL(new Blob([bytes], { type: 'application/pdf' }));
        createEl(d.doc, 'a', { href, download: art.name || 'paper.pdf', rel: 'noopener', hidden: true }).click();
        later(() => { try{ d.UrlApi.revokeObjectURL(href); }catch{} }, 15000);
      }catch{}
    }
    function locateFinding(f){
      const detail = {
        quote: f.quote || '',
        page: Number.isInteger(f.pageIndex) ? f.pageIndex + 1 : undefined,
        pageIndex: f.pageIndex,
        label: f.locationLabel || ''
      };
      emitEvent('falsify:blue-locate', detail);
      if(typeof options.onLocate === 'function'){ try{ options.onLocate(detail); }catch{} }
    }

    /* ---------- UI rendering ---------- */
    function modelOptionLabel(model, caps){
      return caps?.blueDefaultModel && model === caps.blueDefaultModel ? model + ' (기본)' : model;
    }
    function fillGroupedModels(select, caps){
      const placed = new Set();
      for(const prov of PROVIDER_GROUP_ORDER){
        const members = caps.models.filter(m => caps.modelProviders[m] === prov);
        if(!members.length) continue;
        const group = createEl(d.doc, 'optgroup', { label: PROVIDER_LABELS[prov] || prov });
        for(const m of members){ group.append(createEl(d.doc, 'option', { value: m, textContent: modelOptionLabel(m, caps) })); placed.add(m); }
        select.append(group);
      }
      for(const m of caps.models.filter(x => !placed.has(x))) select.append(createEl(d.doc, 'option', { value: m, textContent: modelOptionLabel(m, caps) }));
    }
    function fillFlatOptions(select, values, emptyLabel, labelFn){
      if(!values.length){ select.append(createEl(d.doc, 'option', { value: '', textContent: emptyLabel })); return; }
      for(const v of values) select.append(createEl(d.doc, 'option', { value: v, textContent: labelFn ? labelFn(v) : v }));
    }
    function syncHostedEffortSelect(){
      if(!nodes.hostedEffort || !st.capabilities) return;
      clearNode(nodes.hostedEffort);
      const allowed = effortsForModel(st.model, st.capabilities);
      fillFlatOptions(nodes.hostedEffort, allowed, '서버 기본 강도');
      if(!allowed.includes(st.effort)) st.effort = defaultBlueEffort(st.capabilities, st.model);
      nodes.hostedEffort.value = st.effort || '';
      nodes.hostedEffort.disabled = !allowed.length;
    }
    function fillHostedSelects(){
      if(!nodes.hostedModel || !nodes.hostedEffort || !st.capabilities) return;
      clearNode(nodes.hostedModel);
      if(st.capabilities.models.length && st.capabilities.modelProviders) fillGroupedModels(nodes.hostedModel, st.capabilities);
      else fillFlatOptions(nodes.hostedModel, st.capabilities.models, '서버 기본 모델', m => modelOptionLabel(m, st.capabilities));
      nodes.hostedModel.value = st.model || '';
      syncHostedEffortSelect();
    }
    function appendOptionGroup(select, label, items, mapItem){
      if(!items.length) return;
      const g = createEl(d.doc, 'optgroup', { label });
      for(const item of items){
        const opt = mapItem(item);
        g.append(createEl(d.doc, 'option', { value: opt.value, textContent: opt.text }));
      }
      select.append(g);
    }
    function renderPromptOptions(){
      if(!nodes.promptSelect) return;
      clearNode(nodes.promptSelect);
      nodes.promptSelect.append(
        createEl(d.doc, 'option', { value: 'preset:p0', textContent: '기본 BLUE (P0 · 맹검 v8.2)' }),
        createEl(d.doc, 'option', { value: 'preset:p2', textContent: '교차 검증 BLUE (P2 · 외부 오라클 v8.2)' })
      );
      appendOptionGroup(nodes.promptSelect, '주차별 BLUE 하네스', st.teamPrompts, p => ({ value: 'team-prompt:' + p.attachmentId, text: p.label }));
      if(st.promptSource === 'custom') nodes.promptSelect.append(createEl(d.doc, 'option', { value: 'custom', textContent: CUSTOM_PROMPT_LABEL }));
      if(st.teamPromptFile){
        nodes.promptSelect.append(createEl(d.doc, 'option', { value: 'team-file', textContent: 'W8 팀 프롬프트 · ' + st.teamPromptFile.name }));
      }
      appendOptionGroup(nodes.promptSelect, '저장한 BLUE 지시문', st.savedPrompts, v => ({ value: 'saved:' + v.id, text: v.name || '저장 지시문' }));
      nodes.promptSelect.value = st.promptSource;
      nodes.promptDeleteBtn.hidden = !st.promptSource.startsWith('saved:');
      nodes.promptSaveBtn.disabled = st.privatePrompt || st.teamPromptLoading;
      if(nodes.promptTeamHint){
        const hasTeamApi = typeof d.teamFn()?.listBluePrompts === 'function';
        nodes.promptTeamHint.hidden = !(hasTeamApi && !teamPromptsConnected() && !st.teamPrompts.length);
      }
    }

    function buildPromptDetails(){
      nodes.promptSelect = createEl(d.doc, 'select', { id: 'w8-blue-prompt-select', 'aria-label': '검수 지시문 선택' });
      nodes.promptSelect.addEventListener('change', () => {
        // Drop an untouched auto-filled name, or saving the next prompt would overwrite the previous one.
        if(nodes.promptName.value === st.prefilledPromptName) nodes.promptName.value = '';
        applyPromptSelection(nodes.promptSelect.value);
      });
      nodes.conditionInput = createEl(d.doc, 'input', { id: 'w8-blue-condition', type: 'text', maxLength: 160, placeholder: '예: P0, W8-v6', 'aria-label': '실행 조건' });
      nodes.conditionInput.addEventListener('input', () => { st.condition = nodes.conditionInput.value; savePromptDraft(); });
      nodes.teamPromptFile = createEl(d.doc, 'input', { id: 'w8-blue-team-prompt-file', type: 'file', accept: '.txt,.md,.json,text/plain,text/markdown,application/json', 'aria-label': '프롬프트 파일 불러오기' });
      nodes.teamPromptFile.addEventListener('change', () => { if(nodes.teamPromptFile.files?.[0]) void loadTeamPromptFile(nodes.teamPromptFile.files[0]); });
      nodes.promptText = createEl(d.doc, 'textarea', { id: 'w8-blue-prompt-text', rows: 7, spellcheck: false, 'aria-label': 'BLUE 검수 지시문' });
      nodes.promptText.addEventListener('input', editPromptText);
      nodes.promptName = createEl(d.doc, 'input', { id: 'w8-blue-prompt-name', className: 'w8-blue-prompt-name', type: 'text', placeholder: '저장할 프롬프트 이름', 'aria-label': '저장할 프롬프트 이름' });
      nodes.promptSaveBtn = createEl(d.doc, 'button', { id: 'w8-blue-prompt-save', type: 'button', className: 'button secondary', textContent: '저장' });
      nodes.promptSaveBtn.addEventListener('click', savePromptVersion);
      nodes.promptDeleteBtn = createEl(d.doc, 'button', { id: 'w8-blue-prompt-delete', type: 'button', className: 'button text-button', textContent: '삭제', hidden: true });
      nodes.promptDeleteBtn.addEventListener('click', deleteSavedPrompt);
      nodes.promptFeedback = createEl(d.doc, 'p', { id: 'w8-blue-prompt-feedback', className: 'form-feedback', role: 'status', 'aria-live': 'polite' });
      nodes.promptTeamHint = createEl(d.doc, 'p', { id: 'w8-blue-team-prompt-hint', className: 'muted booth-small', textContent: 'Confluence에 연결하면 주차별 BLUE 하네스를 바로 선택할 수 있어요.', hidden: true });

      return createEl(d.doc, 'details', { className: 'red-help', id: 'w8-blue-prompt-details' },
        createEl(d.doc, 'summary', { textContent: '프롬프트 · 실행 조건 설정 (선택)' }), nodes.docMeta,
        createEl(d.doc, 'div', { className: 'hosted-ai-grid' },
          createEl(d.doc, 'label', { for: 'w8-blue-prompt-select' }, '검수 프롬프트', nodes.promptSelect),
          createEl(d.doc, 'label', { for: 'w8-blue-condition' }, '실행 조건 (CSV 기록)', nodes.conditionInput)),
        nodes.promptTeamHint,
        createEl(d.doc, 'label', { for: 'w8-blue-team-prompt-file' }, '프롬프트 파일 불러오기 (.txt · .md · .json, 로컬 전용)', nodes.teamPromptFile),
        createEl(d.doc, 'label', { for: 'w8-blue-prompt-text' }, '검수 지시문 내용', nodes.promptText),
        createEl(d.doc, 'div', { className: 'w8-blue-prompt-bar' }, nodes.promptName, nodes.promptSaveBtn, nodes.promptDeleteBtn),
        nodes.promptFeedback);
    }
    function hostedOption(key, suffix, label){
      const id = 'w8-blue-hosted-' + suffix;
      const input = createEl(d.doc, 'input', { id, type: 'checkbox', checked: st[key] });
      nodes[key] = input;
      input.addEventListener('change', () => { st[key] = input.checked; syncHostedOptions(); });
      return createEl(d.doc, 'label', { className: 'check-row', for: id }, input, createEl(d.doc, 'span', { textContent: label }));
    }
    function syncHostedOptions(){
      for(const key of hostedFlags) nodes[key].checked = st[key];
      nodes.useVisual.disabled = !supportsVisual(st.model, st.capabilities, st.teamUp);
      nodes.useVisual.checked = !nodes.useVisual.disabled && st.useVisual;
      nodes.geminiNote.hidden = !nodes.useVisual.disabled || !isLocalGeminiModel(st.model, st.capabilities);
      nodes.oracleNote.hidden = !st.externalOracle;
      nodes.p2OracleEnable.hidden = nodes.p2OracleWarn.hidden = !(st.promptSource === 'preset:p2' && !st.externalOracle);
      nodes.hostedAdvancedSummary.textContent = '모델 · 예산 · 검토 옵션' + (st.model ? ' · ' + st.model : '');
    }
    function buildHostedPanel(){
      nodes.hostedStatus = createEl(d.doc, 'p', { id: 'w8-blue-hosted-status', className: 'form-feedback', role: 'status', 'aria-live': 'polite' });
      nodes.hostedError = createEl(d.doc, 'p', { id: 'w8-blue-hosted-error', className: 'form-feedback error', role: 'alert', hidden: true });
      nodes.hostedDisabled = createEl(d.doc, 'p', { id: 'w8-blue-hosted-disabled', className: 'muted', hidden: true });
      nodes.hostedRetryCapBtn = createEl(d.doc, 'button', { id: 'w8-blue-hosted-retry-cap', type: 'button', className: 'button secondary booth-btn line slim', textContent: '다시 연결', hidden: true });
      nodes.hostedRetryCapBtn.addEventListener('click', () => { void probeCapabilities(); });

      nodes.loginUser = createEl(d.doc, 'input', { id: 'w8-blue-login-user', type: 'text', autocomplete: 'username', maxLength: 200, spellcheck: false });
      nodes.loginPass = createEl(d.doc, 'input', { id: 'w8-blue-login-pass', type: 'password', autocomplete: 'current-password', maxLength: 256 });
      nodes.loginBtn = createEl(d.doc, 'button', { id: 'w8-blue-login-btn', type: 'button', className: 'button primary', textContent: '로그인' });
      nodes.loginBtn.addEventListener('click', () => { void hostedLogin(); });
      nodes.loginForm = createEl(d.doc, 'form', { id: 'w8-blue-login-form', className: 'hosted-ai-login', hidden: true },
        createEl(d.doc, 'h3', { textContent: '내장 BLUE 로그인' }),
        createEl(d.doc, 'label', { for: 'w8-blue-login-user' }, '아이디', nodes.loginUser),
        createEl(d.doc, 'label', { for: 'w8-blue-login-pass' }, '비밀번호', nodes.loginPass),
        createEl(d.doc, 'div', { className: 'button-row' }, nodes.loginBtn));
      nodes.loginForm.addEventListener('submit', e => { e.preventDefault?.(); void hostedLogin(); });

      nodes.sessionText = createEl(d.doc, 'span', { id: 'w8-blue-session-text' });
      nodes.logoutBtn = createEl(d.doc, 'button', { id: 'w8-blue-logout-btn', type: 'button', className: 'text-button', textContent: '로그아웃' });
      nodes.logoutBtn.addEventListener('click', () => { void hostedLogout(); });
      nodes.sessionRow = createEl(d.doc, 'div', { id: 'w8-blue-session-row', className: 'hosted-ai-session', hidden: true }, nodes.sessionText, nodes.logoutBtn);

      nodes.hostedRunBtn = createEl(d.doc, 'button', { id: 'w8-blue-hosted-run', type: 'button', className: 'button primary booth-btn ink wide', textContent: '내장 BLUE 실행', disabled: true });
      nodes.hostedRunBtn.addEventListener('click', () => { void startHostedBlue(); });
      nodes.hostedCancelBtn = createEl(d.doc, 'button', { id: 'w8-blue-hosted-cancel', type: 'button', className: 'button secondary booth-btn line slim', textContent: '실행 취소', hidden: true });
      nodes.hostedCancelBtn.addEventListener('click', () => { void cancelHostedBlue(); });
      nodes.hostedRefreshBtn = createEl(d.doc, 'button', { id: 'w8-blue-hosted-refresh', type: 'button', className: 'text-button booth-btn line slim', textContent: '상태 새로고침', hidden: true });
      nodes.hostedRefreshBtn.addEventListener('click', () => { const id = st.activeJob?.id || st.activePending?.jobId; if(id) void refreshHostedJob(id, st.activePending); });
      nodes.oracleNote = createEl(d.doc, 'div', { id: 'w8-blue-hosted-oracle-note', hidden: true,
        textContent: '서지 메타데이터(제목·저자·연도·인용문 일부, DOI, NCT)를 외부 API(Crossref/Europe PMC/OpenAlex/DataCite/ClinicalTrials.gov)로 조회합니다.' });
      nodes.hostedSendNote = createEl(d.doc, 'div', { id: 'w8-blue-hosted-send-note', className: 'muted booth-small', 'aria-live': 'polite' },
        '실행 시 현재 PDF를 검수 서비스에 전송합니다 (결과 7일 보관).', nodes.oracleNote);
      nodes.p2OracleWarn = createEl(d.doc, 'p', { id: 'w8-blue-hosted-p2-oracle-warn', className: 'muted booth-small', hidden: true,
        textContent: 'P2 외부 조회가 꺼져 있습니다. 검토 옵션에서 오라클을 켜세요.' });
      nodes.p2OracleEnable = createEl(d.doc, 'button', { type: 'button', id: 'w8-blue-hosted-p2-oracle-enable', className: 'button secondary', textContent: '외부 조회 켜기', hidden: true });
      nodes.p2OracleEnable.addEventListener('click', () => { st.externalOracle = true; syncHostedOptions(); render(); });
      nodes.geminiNote = createEl(d.doc, 'p', { id: 'w8-blue-hosted-gemini-note', className: 'muted booth-small', textContent: 'Gemini 모델은 텍스트+구조화 근거로만 검토합니다.' });

      nodes.hostedModel = createEl(d.doc, 'select', { id: 'w8-blue-hosted-model', 'aria-label': '내장 BLUE 모델' });
      nodes.hostedModel.addEventListener('change', () => { st.model = nodes.hostedModel.value; syncHostedEffortSelect(); syncHostedOptions(); });
      nodes.hostedEffort = createEl(d.doc, 'select', { id: 'w8-blue-hosted-effort', 'aria-label': '추론 강도' });
      nodes.hostedEffort.addEventListener('change', () => { st.effort = nodes.hostedEffort.value; });
      nodes.hostedMaxCalls = createEl(d.doc, 'input', { id: 'w8-blue-hosted-budget', type: 'number', min: 1, max: 32, step: 1, placeholder: '서버 기본값', 'aria-label': '최대 모델 호출 수' });
      nodes.hostedMaxCalls.addEventListener('input', () => { st.maxCalls = nodes.hostedMaxCalls.value.trim(); });
      nodes.hostedBudgetLabel = createEl(d.doc, 'span', { textContent: '최대 호출 수 (1–32)' });
      nodes.hostedAdvancedSummary = createEl(d.doc, 'summary');
      nodes.hostedAdvanced = createEl(d.doc, 'details', { className: 'red-help hosted-ai-advanced', id: 'w8-blue-hosted-advanced' },
        nodes.hostedAdvancedSummary,
        createEl(d.doc, 'div', { className: 'hosted-ai-grid' },
          createEl(d.doc, 'label', { for: 'w8-blue-hosted-model' }, '모델', nodes.hostedModel),
          createEl(d.doc, 'label', { for: 'w8-blue-hosted-effort' }, '추론 강도', nodes.hostedEffort),
          createEl(d.doc, 'label', { for: 'w8-blue-hosted-budget' }, nodes.hostedBudgetLabel, nodes.hostedMaxCalls)),
        hostedOption('useEvidence', 'evidence', '표·그림 구조화 근거 사용'),
        hostedOption('twoPass', 'two-pass', '2단계 자체 검증'),
        hostedOption('useVisual', 'visual', '그림·수식 이미지 함께 검토'),
        hostedOption('teamUp', 'team-up', '팀업 분업 검수'),
        hostedOption('codeVerify', 'code-verify', '수치 재계산 검증'),
        hostedOption('externalOracle', 'external-oracle', '외부 서지·임상시험 오라클'));

      nodes.serverQueue = createEl(d.doc, 'p', { id: 'w8-blue-server-queue', className: 'muted booth-small', 'aria-live': 'polite', hidden: true });
      nodes.hostedPanel = createEl(d.doc, 'div', { id: 'w8-blue-hosted-panel', className: 'hosted-ai' },
        nodes.geminiNote, nodes.hostedSendNote, nodes.p2OracleWarn, nodes.p2OracleEnable, nodes.serverQueue,
        createEl(d.doc, 'div', { className: 'button-row' },
          nodes.hostedRunBtn, nodes.hostedCancelBtn, nodes.hostedRefreshBtn),
        nodes.hostedStatus, nodes.hostedError, nodes.hostedDisabled, nodes.hostedRetryCapBtn, nodes.sessionRow, nodes.loginForm, nodes.hostedAdvanced);
      return nodes.hostedPanel;
    }
    function buildExternalPanel(){
      nodes.copyBtn = createEl(d.doc, 'button', { id: 'w8-blue-copy-prompt', type: 'button', className: 'button primary', textContent: '검수 지시문 복사' });
      nodes.copyBtn.addEventListener('click', () => { void copyInstructions(); });
      nodes.downloadPdfBtn = createEl(d.doc, 'button', { id: 'w8-blue-download-pdf', type: 'button', className: 'button secondary', textContent: '현재 PDF 내려받기' });
      nodes.downloadPdfBtn.addEventListener('click', () => { void downloadCurrentPdf(); });
      nodes.externalLinkAnchor = createEl(d.doc, 'a', {
        id: 'w8-blue-pdf-link',
        className: 'text-link',
        target: '_blank',
        rel: 'noopener noreferrer'
      });
      nodes.externalLinkPreview = createEl(d.doc, 'p', {
        id: 'w8-blue-pdf-link-preview',
        className: 'muted',
        hidden: true
      }, 'PDF 링크: ', nodes.externalLinkAnchor);
      nodes.copyStatus = createEl(d.doc, 'p', { id: 'w8-blue-copy-status', className: 'form-feedback', role: 'status', 'aria-live': 'polite' });
      nodes.copyFallback = createEl(d.doc, 'textarea', { id: 'w8-blue-copy-fallback', rows: 6, readOnly: true, hidden: true, 'aria-label': '수동 복사할 검수 지시문' });

      nodes.externalModel = createEl(d.doc, 'input', { id: 'w8-blue-external-model', type: 'text', maxLength: 120, placeholder: '예: ChatGPT, Claude, Gemini (선택)', 'aria-label': '외부 AI 모델명' });
      nodes.externalModel.addEventListener('input', () => { st.externalModel = nodes.externalModel.value; });
      nodes.externalFile = createEl(d.doc, 'input', { id: 'w8-blue-external-file', type: 'file', accept: '.json,.txt,.md,application/json,text/plain,text/markdown', 'aria-label': '외부 AI 응답 파일 가져오기' });
      nodes.externalFile.addEventListener('change', () => { void onExternalFileChange(); });
      nodes.externalAnswer = createEl(d.doc, 'textarea', { id: 'w8-blue-external-answer', rows: 6, spellcheck: false, placeholder: '내 AI 응답(JSON · Markdown 표 · 텍스트)을 붙여넣으세요.', 'aria-label': '외부 AI 응답 텍스트' });
      nodes.externalImportBtn = createEl(d.doc, 'button', { id: 'w8-blue-external-import', type: 'button', className: 'button primary', textContent: '응답 가져오기' });
      nodes.externalImportBtn.addEventListener('click', () => { void importExternalText(nodes.externalAnswer.value); });
      nodes.externalStatus = createEl(d.doc, 'p', { id: 'w8-blue-external-status', className: 'form-feedback', role: 'status', 'aria-live': 'polite' });
      nodes.externalError = createEl(d.doc, 'p', { id: 'w8-blue-external-error', className: 'form-feedback error', role: 'alert', hidden: true });

      nodes.externalPanel = createEl(d.doc, 'div', { id: 'w8-blue-external-panel', className: 'external-blue', hidden: true },
        createEl(d.doc, 'div', { className: 'button-row' }, nodes.copyBtn, nodes.downloadPdfBtn),
        nodes.externalLinkPreview, nodes.copyStatus, nodes.copyFallback,
        createEl(d.doc, 'label', { for: 'w8-blue-external-answer' }, 'AI 응답 붙여넣기', nodes.externalAnswer),
        createEl(d.doc, 'div', { className: 'button-row' }, nodes.externalImportBtn),
        createEl(d.doc, 'div', { className: 'hosted-ai-grid' },
          createEl(d.doc, 'label', { for: 'w8-blue-external-file' }, '응답 파일 불러오기', nodes.externalFile),
          createEl(d.doc, 'label', { for: 'w8-blue-external-model' }, '사용한 모델명 (선택)', nodes.externalModel)),
        nodes.externalStatus, nodes.externalError);
      return nodes.externalPanel;
    }
    async function onExternalFileChange(){
      const f = nodes.externalFile.files?.[0];
      if(!f) return;
      const expectedHash = st.artifact?.sha256;
      try{
        const text = await readFileText(f);
        if(expectedHash && st.artifact?.sha256 !== expectedHash){
          failExternalImport('파일을 읽는 동안 PDF가 바뀌어 가져오지 않았습니다.');
          return;
        }
        await importExternalText(text);
      }catch(e){
        failExternalImport('응답 파일을 읽지 못했습니다: ' + (e?.message || '오류'));
      }
    }
    function buildTicketCell(label, id, className){
      const labelNode = createEl(d.doc, 'dt', { className: 'booth-klab', textContent: label });
      const valNode = createEl(d.doc, 'dd', { id, className });
      const cell = createEl(d.doc, 'div', { id: id + '-cell', className: 'booth-cell' }, labelNode, valNode);
      return { cell, labelNode, valNode };
    }
    function buildTicketSection(){
      const c1 = buildTicketCell('실행', 'w8-blue-ticket-code', 'booth-code');
      const c2 = buildTicketCell('탐지기', 'w8-blue-ticket-detector', 'booth-val');
      const c3 = buildTicketCell('논문', 'w8-blue-ticket-paper', 'booth-val');
      const c4 = buildTicketCell('결과', 'w8-blue-ticket-metric', 'booth-val');
      nodes.ticketCode = c1.valNode;
      nodes.ticketDetector = c2.valNode;
      nodes.ticketPaper = c3.valNode;
      nodes.ticketMetricLabel = c4.labelNode;
      nodes.ticketMetric = c4.valNode;

      nodes.ticketState = createEl(d.doc, 'b', { id: 'w8-blue-ticket-state', textContent: 'AI가 논문을 읽는 중' });
      nodes.ticketElapsed = createEl(d.doc, 'span', { id: 'w8-blue-ticket-elapsed', className: 'booth-elapsed', textContent: '0:00' });
      nodes.ticketStubDate = createEl(d.doc, 'p', { id: 'w8-blue-stub-date', className: 'booth-val' });
      nodes.ticketBarcode = createEl(d.doc, 'canvas', { id: 'w8-blue-barcode', className: 'booth-barcode', 'aria-hidden': 'true', height: '34' });
      nodes.ticketStubCode = createEl(d.doc, 'p', { id: 'w8-blue-stub-code', className: 'booth-code booth-desk' });
      nodes.ticketWait = createEl(d.doc, 'div', { id: 'w8-blue-ticket-wait', className: 'booth-sec', hidden: true },
        createEl(d.doc, 'div', { className: 'booth-status-row' }, nodes.ticketState, nodes.ticketElapsed),
        createEl(d.doc, 'div', { className: 'booth-track', 'aria-hidden': 'true' }, createEl(d.doc, 'i')),
        createEl(d.doc, 'div', { id: 'w8-blue-ticket-stub', className: 'booth-bp-stub' },
          createEl(d.doc, 'div', { className: 'booth-desk' },
            createEl(d.doc, 'p', { className: 'booth-klab', textContent: 'Paper Workbench' }),
            nodes.ticketStubDate),
          nodes.ticketBarcode,
          nodes.ticketStubCode));

      nodes.ticketDate = createEl(d.doc, 'p', { id: 'w8-blue-ticket-date', className: 'booth-small' });
      nodes.stampWord = createEl(d.doc, 'b', { id: 'w8-blue-stamp-word' });
      nodes.stampLatin = createEl(d.doc, 'span', { id: 'w8-blue-stamp-latin' });
      nodes.ticketStamp = createEl(d.doc, 'div', { id: 'w8-blue-stamp', className: 'booth-stamp', 'aria-hidden': 'true' },
        nodes.stampWord, nodes.stampLatin);
      nodes.ticketResult = createEl(d.doc, 'div', { id: 'w8-blue-ticket-result', className: 'booth-sec booth-res', hidden: true },
        createEl(d.doc, 'div', {},
          createEl(d.doc, 'p', { className: 'booth-klab', textContent: 'AI 검증 결과' }),
          nodes.ticketDate),
        nodes.ticketStamp);

      nodes.ticket = createEl(d.doc, 'article', { id: 'w8-blue-ticket', className: 'booth-tk booth-tk-v', tabindex: '-1', 'data-state': 'pending', 'aria-label': 'AI 검증 티켓' },
        createEl(d.doc, 'div', { className: 'booth-sec' },
          createEl(d.doc, 'p', { className: 'booth-lab', textContent: 'FALSIFY · AI REVIEW TICKET' }),
          createEl(d.doc, 'dl', { className: 'booth-grid2' }, c1.cell, c2.cell, c3.cell, c4.cell)),
        createEl(d.doc, 'div', { className: 'booth-cut', 'aria-hidden': 'true' }),
        nodes.ticketWait,
        nodes.ticketResult);

      nodes.ticketStepCheck = createEl(d.doc, 'span', { id: 'w8-blue-step-check', textContent: 'AI가 앞뒤 문장과 표를 대조하는 중' });
      nodes.ticketSteps = createEl(d.doc, 'ol', { id: 'w8-blue-ticket-steps', className: 'booth-list', hidden: true },
        createEl(d.doc, 'li', { className: 'done' }, createEl(d.doc, 'i'), '수정본 준비'),
        createEl(d.doc, 'li', { className: 'now' }, createEl(d.doc, 'i'), nodes.ticketStepCheck),
        createEl(d.doc, 'li', { className: 'wait' }, createEl(d.doc, 'i'), '결과'));

      nodes.verdictTitle = createEl(d.doc, 'h2', { id: 'w8-blue-verdict-title', className: 'booth-headline', tabindex: '-1', role: 'status', 'aria-live': 'polite' });
      nodes.verdictSub = createEl(d.doc, 'p', { id: 'w8-blue-verdict-sub', className: 'booth-copy', hidden: true });
      nodes.verdictMeta = createEl(d.doc, 'p', { id: 'w8-blue-verdict-meta', className: 'booth-small', hidden: true });
      nodes.verdictBox = createEl(d.doc, 'div', { id: 'w8-blue-verdict', className: 'booth-verdict', hidden: true },
        nodes.verdictTitle, nodes.verdictSub, nodes.verdictMeta);

      nodes.ticketLive = createEl(d.doc, 'div', { id: 'w8-blue-live', className: 'booth-live', 'data-state': 'pending' },
        nodes.ticketSteps, nodes.verdictBox);
      nodes.editResults = createEl(d.doc, 'section', {
        id: 'w8-blue-edit-results',
        className: 'booth-panel booth-declared w8-blue-edit-results',
        hidden: true,
        'aria-label': '내가 심은 결함'
      });
      nodes.ticketSection = createEl(d.doc, 'section', { id: 'w8-blue-ticket-section', className: 'w8-blue-ticket-section', hidden: true, 'aria-label': 'AI 검증 티켓 요약' },
        nodes.ticket, nodes.ticketLive, nodes.editResults);
      return nodes.ticketSection;
    }
    const layout = { hash: null, completedRuns: 0, state: '', attention: '' };
    function buildDom(){
      clearNode(host);
      nodes.docMeta = createEl(d.doc, 'p', { id: 'w8-blue-doc-meta', className: 'muted', textContent: '검수할 PDF를 먼저 열어 주세요.' });
      nodes.tabHosted = createEl(d.doc, 'button', { id: 'w8-blue-tab-hosted', type: 'button', className: 'booth-tab is-active', 'aria-pressed': 'true', textContent: '내장 BLUE' });
      nodes.tabExternal = createEl(d.doc, 'button', { id: 'w8-blue-tab-external', type: 'button', className: 'booth-tab', 'aria-pressed': 'false', textContent: '내 AI' });
      nodes.tabHosted.addEventListener('click', () => { st.mode = 'hosted'; st.lastTerminalState = st.hostedError = ''; if(nodes.launcherDetails) nodes.launcherDetails.open = true; render(); });
      nodes.tabExternal.addEventListener('click', () => { st.mode = 'external'; st.lastTerminalState = st.hostedError = ''; if(nodes.launcherDetails) nodes.launcherDetails.open = true; render(); });

      nodes.launcherTitle = createEl(d.doc, 'h2', { id: 'w8-blue-title', className: 'booth-myai-title', tabindex: '-1', textContent: 'BLUE 검수' });
      nodes.launcherSummary = createEl(d.doc, 'summary', { id: 'w8-blue-launcher-summary', className: 'w8-blue-launcher-summary', textContent: '다시 검수 · 내 AI' });
      nodes.launcherBody = createEl(d.doc, 'div', { id: 'w8-blue-launcher-body', className: 'w8-blue-launcher-body' },
        createEl(d.doc, 'div', { className: 'booth-tabs w8-review-tabs', role: 'group', 'aria-label': 'BLUE 검수 경로' }, nodes.tabHosted, nodes.tabExternal),
        buildHostedPanel(),
        buildExternalPanel(),
        buildPromptDetails());
      nodes.launcherDetails = createEl(d.doc, 'details', { id: 'w8-blue-launcher-details', className: 'w8-blue-launcher-details' },
        nodes.launcherSummary,
        nodes.launcherBody);
      nodes.launcherDetails.open = true;

      const header = createEl(d.doc, 'section', { className: 'role-step document-red booth-panel w8-blue-runner', id: 'w8-blue-adapter', 'aria-labelledby': 'w8-blue-title' },
        createEl(d.doc, 'div', { className: 'step-head w8-blue-runner-head' },
          createEl(d.doc, 'span', { className: 'booth-lab', textContent: 'BLUE REVIEW' }),
          nodes.launcherTitle),
        nodes.launcherDetails);

      nodes.resultsSummary = createEl(d.doc, 'p', { id: 'w8-blue-results-summary', className: 'booth-small muted', role: 'status', 'aria-live': 'polite' });
      nodes.runFilterBar = createEl(d.doc, 'div', { id: 'w8-blue-run-filters', className: 'w8-blue-filters', role: 'group', 'aria-label': '실행 필터' });
      nodes.compareWrap = createEl(d.doc, 'div', { id: 'w8-blue-compare-wrap', className: 'ledger-table-wrap', hidden: true });
      nodes.runsList = createEl(d.doc, 'div', { id: 'w8-blue-runs-list', className: 'w8-blue-runs-list' });
      nodes.findingsList = createEl(d.doc, 'div', { id: 'w8-blue-findings-list', className: 'hosted-ai-candidates booth-findings' });
      nodes.resultsTitle = createEl(d.doc, 'h2', { id: 'w8-blue-results-title', className: 'w8-blue-results-title', textContent: '항목별 AI 검증 결과' });
      nodes.gradeBtn = createEl(d.doc, 'button', { id: 'w8-blue-grade-btn', type: 'button', className: 'button secondary booth-btn line slim', hidden: true });
      nodes.gradeBtn.addEventListener('click', () => { void gradeActiveRun(); });
      nodes.gradeBadge = createEl(d.doc, 'span', { className: 'w8-answer-key-badge', hidden: true });
      nodes.gradeStatus = createEl(d.doc, 'p', { id: 'w8-blue-grade-status', className: 'booth-small', role: 'status', 'aria-live': 'polite' });
      nodes.reopenLauncherBtn = createEl(d.doc, 'button', { id: 'w8-blue-reopen-launcher', type: 'button', className: 'button secondary booth-btn line slim', textContent: '새 검수 / 내 AI' });
      nodes.reopenLauncherBtn.addEventListener('click', () => {
        nodes.launcherDetails.open = true;
        nodes.launcherDetails.scrollIntoView?.({ block: 'nearest' });
        nodes.launcherSummary?.focus?.();
      });
      nodes.resultsHead = createEl(d.doc, 'div', { className: 'step-head w8-blue-results-head' },
        createEl(d.doc, 'div', {}, nodes.resultsTitle, nodes.resultsSummary),
        createEl(d.doc, 'div', { className: 'w8-blue-grade-actions' }, nodes.gradeBtn, nodes.gradeBadge, nodes.gradeStatus, nodes.reopenLauncherBtn));

      nodes.findingsSummary = createEl(d.doc, 'summary', { id: 'w8-blue-findings-summary', className: 'w8-blue-fold-summary', textContent: 'AI 전체 지적 보기' });
      nodes.findingTools = createEl(d.doc, 'div');
      nodes.findingsDetails = createEl(d.doc, 'details', { id: 'w8-blue-findings-details', className: 'booth-more w8-blue-fold' },
        nodes.findingsSummary, nodes.findingTools, nodes.findingsList);
      nodes.findingsDetails.open = false;

      nodes.runsSummary = createEl(d.doc, 'summary', { id: 'w8-blue-runs-summary', className: 'w8-blue-fold-summary', textContent: '실행 상세' });
      nodes.runsDetails = createEl(d.doc, 'details', { id: 'w8-blue-runs-details', className: 'booth-more w8-blue-fold' },
        nodes.runsSummary,
        createEl(d.doc, 'div', { className: 'w8-blue-runs-body' }, nodes.compareWrap, nodes.runsList));
      nodes.runsDetails.open = false;

      const results = createEl(d.doc, 'section', { className: 'role-step document-red booth-panel w8-blue-results-panel', id: 'w8-blue-results', 'aria-labelledby': 'w8-blue-results-title' },
        nodes.resultsHead,
        nodes.runFilterBar,
        nodes.findingsDetails,
        nodes.runsDetails);

      nodes.bodyGrid = createEl(d.doc, 'div', { id: 'w8-blue-body', className: 'w8-blue-body' }, results, header);
      host.append(buildTicketSection(), nodes.bodyGrid);
    }

    function hostedViewFlags(){
      const disabled = st.hostedGate === 'disabled';
      const signed = !!st.session;
      const open = openMode();
      const caps = st.capabilities;
      const allowed = !!caps?.blueJobs && caps.modelJobs;
      const activeJob = !!st.activeJob && !TERMINAL_STATES.includes(st.activeJob.state);
      const hasFile = !!(st.artifact?.file || (st.artifact && readCachedUpload(st.artifact.sha256)));
      const ready = !disabled && (open || signed) && allowed && hasFile && !st.busy && !activeJob && !st.teamPromptLoading;
      const emptyPrompt = ready && !cleanStr(st.promptText);
      return { disabled, signed, open, allowed, activeJob, emptyPrompt, canRun: ready && !emptyPrompt };
    }
    function renderHostedSessionUI(f){
      nodes.loginForm.hidden = f.disabled || f.open || hookPresent() || f.signed;
      nodes.loginBtn.disabled = !!st.busy;
      const showSession = !f.disabled && f.signed && !f.open;
      nodes.sessionRow.hidden = !showSession;
      if(!showSession) return;
      const who = safeName(st.session.author?.displayName || st.session.author?.username) || '로그인됨';
      nodes.sessionText.textContent = '계정: ' + who;
      nodes.logoutBtn.hidden = st.session.source === 'hook';
      nodes.logoutBtn.disabled = !!st.busy;
    }
    function renderHostedButtonsUI(f){
      nodes.hostedAdvanced.hidden = f.disabled || !f.allowed;
      nodes.hostedRetryCapBtn.hidden = !f.disabled;
      nodes.hostedRunBtn.disabled = !f.canRun;
      nodes.hostedRunBtn.textContent = st.busy === 'submit' ? '접수 중…' : f.activeJob ? '검수 중…'
        : st.teamPromptLoading ? '프롬프트 불러오는 중…' : '내장 BLUE 실행';
      nodes.hostedCancelBtn.hidden = !f.activeJob;
      nodes.hostedCancelBtn.disabled = !!st.busy;
      nodes.hostedRefreshBtn.hidden = !(f.activeJob || st.activePending?.jobId);
      nodes.hostedRefreshBtn.disabled = !!st.busy;
    }
    function renderHostedControls(){
      if(!nodes.hostedPanel) return;
      syncHostedOptions();
      const isHosted = st.mode === 'hosted';
      nodes.hostedPanel.hidden = !isHosted;
      nodes.externalPanel.hidden = isHosted;
      nodes.tabHosted.className = isHosted ? 'booth-tab is-active' : 'booth-tab';
      nodes.tabHosted.setAttribute('aria-pressed', String(isHosted));
      nodes.tabExternal.className = isHosted ? 'booth-tab' : 'booth-tab is-active';
      nodes.tabExternal.setAttribute('aria-pressed', String(!isHosted));
      const f = hostedViewFlags();
      nodes.launcherSummary.textContent = isHosted && !f.disabled ? '다시 검수 · 내장 BLUE' : '다시 검수 · 내 AI';
      nodes.hostedStatus.textContent = f.emptyPrompt ? '검수 지시문이 비어 있습니다. 프롬프트를 입력하거나 프리셋을 선택하세요.' : (st.hostedStatus || '');
      nodes.hostedError.textContent = st.hostedError || '';
      nodes.hostedError.hidden = !st.hostedError;
      nodes.hostedDisabled.textContent = st.hostedDisabledMsg || '';
      nodes.hostedDisabled.hidden = !f.disabled;
      renderHostedSessionUI(f);
      renderHostedButtonsUI(f);
    }
    function renderPdfLink(linkUrl){
      if(nodes.externalLinkPreview && nodes.externalLinkAnchor){
        nodes.externalLinkPreview.hidden = !linkUrl;
        if(linkUrl){
          nodes.externalLinkAnchor.setAttribute('href', linkUrl);
          nodes.externalLinkAnchor.textContent = linkUrl;
        }else{
          nodes.externalLinkAnchor.textContent = '';
          if(typeof nodes.externalLinkAnchor.removeAttribute === 'function') nodes.externalLinkAnchor.removeAttribute('href');
          else nodes.externalLinkAnchor.setAttribute('href', '');
        }
      }
    }
    function renderExternalControls(){
      if(!nodes.externalPanel) return;
      const hasArt = !!st.artifact;
      const linkUrl = currentArtifactLink();
      nodes.copyBtn.disabled = !hasArt || st.copyingLink || st.teamPromptLoading;
      nodes.copyBtn.textContent = st.copyingLink ? 'PDF 링크 준비 중…' : '검수 지시문 복사';
      nodes.downloadPdfBtn.hidden = !st.artifact?.file;
      renderPdfLink(linkUrl);
      if(nodes.copyFallback && !nodes.copyFallback.hidden){
        if(hasArt && !st.artifactStale) nodes.copyFallback.value = buildExternalCopyPrompt(st.artifact, linkUrl);
        else{ nodes.copyFallback.value = ''; nodes.copyFallback.hidden = true; }
      }
      nodes.externalImportBtn.disabled = !hasArt;
      nodes.externalFile.disabled = !hasArt;
      nodes.copyStatus.textContent = st.copyStatus || '';
      nodes.externalStatus.textContent = st.externalStatus || '';
      nodes.externalError.textContent = st.externalError || '';
      nodes.externalError.hidden = !st.externalError;
    }

    function renderComparisonTable(runs){
      clearNode(nodes.compareWrap);
      if(runs.length < 2){ nodes.compareWrap.hidden = true; return; }
      nodes.compareWrap.hidden = false;
      const tbody = createEl(d.doc, 'tbody');
      runs.forEach((r, i) => {
        const pages = [...new Set(r.findings.map(f => Number.isInteger(f.pageIndex) ? f.pageIndex + 1 : null).filter(p => p !== null))].sort((a, b) => a - b);
        const unmatched = r.findings.filter(f => f.pageIndex === null).length;
        tbody.append(createEl(d.doc, 'tr', {},
          createEl(d.doc, 'td', { textContent: '#' + (i + 1) + ' · ' + (r.detector || 'BLUE') }),
          createEl(d.doc, 'td', { textContent: cleanModel(r.model) || '—' }),
          createEl(d.doc, 'td', { textContent: cleanStr(r.condition) || '—' }),
          createEl(d.doc, 'td', { textContent: r.findings.length + '건' + (unmatched ? ' (미지정 ' + unmatched + ')' : '') }),
          createEl(d.doc, 'td', { textContent: pages.length ? pages.map(p => p + '쪽').join(', ') : '—' })));
      });
      nodes.compareWrap.append(createEl(d.doc, 'table', { className: 'ledger-table' },
        createEl(d.doc, 'caption', { textContent: '현재 문서 실행별 비교' }),
        createEl(d.doc, 'thead', {}, createEl(d.doc, 'tr', {},
          createEl(d.doc, 'th', { textContent: '실행 · 탐지기' }), createEl(d.doc, 'th', { textContent: '모델' }),
          createEl(d.doc, 'th', { textContent: '조건' }), createEl(d.doc, 'th', { textContent: '지적 수' }),
          createEl(d.doc, 'th', { textContent: '지적 쪽' }))), tbody));
    }

    function appendRejectedCount(card, rejected){
      if(Number.isInteger(rejected) && rejected > 0){
        card.append(createEl(d.doc, 'span', { className: 'w8-blue-trust-tag', textContent: '제외 ' + rejected + '건' }));
      }
    }
    function buildRunCard(run, runNumber){
      const unmatched = run.findings.filter(f => f.pageIndex === null).length;
      const parts = ['#' + runNumber, run.detector || 'BLUE', cleanModel(run.model) || '모델 미입력', cleanStr(run.condition) || '조건 미입력', '지적 ' + run.findings.length + '건'];
      if(unmatched) parts.push('위치 미지정 ' + unmatched + '건');
      if(run.partial) parts.push('부분 결과');
      const when = formatTime(run.createdAt);
      if(when) parts.push(when);

      const card = createEl(d.doc, 'article', { className: 'hosted-ai-candidate', 'data-run-id': run.id },
        createEl(d.doc, 'p', { className: 'hosted-ai-candidate-head' }, createEl(d.doc, 'strong', { textContent: parts.join(' · ') })));
      appendRejectedCount(card, run.coverage?.resultCoverage?.rejected);
      if(run.zeroDropSummary){
        const z = run.zeroDropSummary;
        card.append(createEl(d.doc, 'p', { className: 'blue-zerodrop-audit muted', textContent: '지적 집계(Zero-Drop): 1단계 ' + z.stage1Count + ' · 해소 ' + z.resolvedOkCount + ' · 보고 ' + z.reportedDefectCount + ' · 복원 ' + z.recoveredCount }));
      }
      if(run.report) card.append(createEl(d.doc, 'p', { className: 'muted', textContent: '검토 메모: ' + run.report.slice(0, 280) }));

      const modelInput = createEl(d.doc, 'input', { type: 'text', name: 'run-model-' + runNumber, value: cleanModel(run.model), maxLength: 120, placeholder: '모델명', 'aria-label': '실행 #' + runNumber + ' 모델명' });
      const condInput = createEl(d.doc, 'input', { type: 'text', name: 'run-cond-' + runNumber, value: cleanStr(run.condition), maxLength: 160, placeholder: '실행 조건', 'aria-label': '실행 #' + runNumber + ' 조건' });
      const saveBtn = createEl(d.doc, 'button', { type: 'button', className: 'button secondary', textContent: '메타 저장' });
      saveBtn.addEventListener('click', () => updateRunMeta(run.id, { model: modelInput.value, condition: condInput.value }));
      const row = createEl(d.doc, 'div', { className: 'button-row' }, saveBtn);
      const delBtn = createEl(d.doc, 'button', { type: 'button', className: 'text-button', textContent: '이 실행 삭제' });
      const cancel = createEl(d.doc, 'button', { type: 'button', className: 'text-button', textContent: '취소', hidden: true });
      delBtn.addEventListener('click', () => {
        if(!cancel.hidden) return deleteRun(run.id);
        delBtn.textContent = '정말 삭제할까요?'; cancel.hidden = false;
      });
      cancel.addEventListener('click', () => { delBtn.textContent = '이 실행 삭제'; cancel.hidden = true; });
      row.append(delBtn, cancel);
      card.append(createEl(d.doc, 'details', { className: 'red-help' },
        createEl(d.doc, 'summary', { textContent: '모델·조건 보완' }),
        createEl(d.doc, 'div', { className: 'hosted-ai-grid' },
          createEl(d.doc, 'label', {}, '모델명', modelInput), createEl(d.doc, 'label', {}, '실행 조건', condInput)),
        row));
      return card;
    }

    function findingTitle(run, runNumber, f, findingIndex){
      const pageLabel = Number.isInteger(f.pageIndex) ? (f.pageIndex + 1) + '쪽' : '위치 미지정';
      const parts = ['#' + runNumber + ' ' + (run.detector || 'BLUE'), cleanStr(f.id) || ('F-' + (findingIndex + 1)), pageLabel];
      for(const val of [f.locationLabel, koLabel(f.findingType), f.severity]) if(val) parts.push(val);
      if(f.confidence) parts.push('확신 ' + f.confidence);
      return parts.join(' · ');
    }
    function appendFindingAction(card, f){
      const locBtn = createEl(d.doc, 'button', { type: 'button', className: 'button secondary booth-btn line slim', textContent: '원문에서 보기' });
      locBtn.addEventListener('click', () => locateFinding(f));
      card.append(createEl(d.doc, 'div', { className: 'button-row w8-finding-actions' }, locBtn));
    }
    function appendFindingBody(card, f){
      if(f.zeroDropRecovered) card.append(createEl(d.doc, 'p', { className: 'blue-verdict-label is-recovered booth-small', textContent: 'Zero-Drop 복원 · 확인필요' }));
      if(f.quote){
        card.append(
          createEl(d.doc, 'p', { className: 'booth-klab', textContent: 'AI가 짚은 문장' }),
          createEl(d.doc, 'blockquote', { className: 'booth-quote', translate: 'no', textContent: f.quote }));
        appendFindingAction(card, f);
      }
      if(f.rationale){
        card.append(
          createEl(d.doc, 'p', { className: f.quote ? 'booth-klab gap' : 'booth-klab', textContent: 'AI 의견' }),
          createEl(d.doc, 'p', { className: 'booth-txt', textContent: f.rationale }));
      }
      if(!f.quote && (Number.isInteger(f.pageIndex) || f.locationLabel)) appendFindingAction(card, f);
      const ev = normalizeEvidence(f.evidence);
      if(ev.length){
        const wrap = createEl(d.doc, 'div', { className: 'booth-edit-evidence' });
        wrap.append(createEl(d.doc, 'p', { className: 'booth-klab gap', textContent: '대응 근거' }));
        for(const e of ev) appendEvidenceItem(wrap, f, e);
        card.append(wrap);
      }
      if(f.uncertainty) card.append(createEl(d.doc, 'p', { className: 'booth-small muted', textContent: '추가로 필요한 정보: ' + f.uncertainty }));
    }
    function appendEvidenceItem(wrap, f, e){
      if(e.relation) wrap.append(createEl(d.doc, 'p', { className: 'booth-small', textContent: koLabel(e.relation) }));
      if(e.quote) wrap.append(createEl(d.doc, 'blockquote', { className: 'booth-quote', translate: 'no', textContent: e.quote }));
      if(!e.quote && !Number.isInteger(e.pageIndex)) return;
      const btn = createEl(d.doc, 'button', { type: 'button', className: 'button text-button booth-btn slim', textContent: '원문에서 보기' });
      btn.addEventListener('click', () => locateFinding({ quote: e.quote, pageIndex: e.pageIndex ?? f.pageIndex, locationLabel: f.locationLabel }));
      wrap.append(createEl(d.doc, 'div', { className: 'button-row w8-finding-actions' }, btn));
    }
    function appendCandidateButtons(card, runId, findingIndex, f, segments){
      if(f.pageIndex !== null || !Array.isArray(f.matches) || !f.matches.length) return;
      const row = createEl(d.doc, 'div', { className: 'button-row' });
      f.matches.slice(0, 3).forEach((m, mi) => {
        const label = Number.isInteger(m.pageIndex) ? (m.pageIndex + 1) + '쪽' : '후보 ' + (mi + 1);
        const btn = createEl(d.doc, 'button', { type: 'button', className: 'button secondary', textContent: label + ' 후보에 연결' });
        btn.addEventListener('click', () => {
          const seg = segments.find(s => s.id === m.segmentId);
          updateFindingLocation(runId, findingIndex, { pageIndex: Number.isInteger(m.pageIndex) ? m.pageIndex : null, locationLabel: f.locationLabel || cleanStr(seg?.label, 240), segmentId: m.segmentId || null });
        });
        row.append(btn);
      });
      card.append(row);
    }
    function buildLocationDetails(runId, findingIndex, f, segments){
      const key = runId + '-' + findingIndex;
      const pageInput = createEl(d.doc, 'input', { type: 'number', name: 'loc-page-' + key, min: 1, max: 9999, step: 1, value: Number.isInteger(f.pageIndex) ? String(f.pageIndex + 1) : '', placeholder: '쪽 번호 (1부터)', 'aria-label': '쪽 번호' });
      const locInput = createEl(d.doc, 'input', { type: 'text', name: 'loc-label-' + key, maxLength: 240, value: cleanStr(f.locationLabel), placeholder: '예: Results / Table 1', 'aria-label': '위치(절·그림·표)' });
      let segSelect = null;
      if(segments.length){
        segSelect = createEl(d.doc, 'select', { name: 'loc-seg-' + key, 'aria-label': '원문 구간 선택' }, createEl(d.doc, 'option', { value: '', textContent: '원문 구간 선택 (선택)' }));
        segments.forEach((s, si) => {
          const pIdx = Number.isInteger(s.pageIndex) ? s.pageIndex : si;
          segSelect.append(createEl(d.doc, 'option', { value: s.id, textContent: (pIdx + 1) + '쪽 · ' + (s.label || s.id) }));
        });
        segSelect.addEventListener('change', () => {
          const seg = segments.find(s => s.id === segSelect.value);
          if(!seg) return;
          pageInput.value = String((Number.isInteger(seg.pageIndex) ? seg.pageIndex : segments.indexOf(seg)) + 1);
          if(!locInput.value.trim()) locInput.value = cleanStr(seg.label, 240);
        });
      }
      const saveBtn = createEl(d.doc, 'button', { type: 'button', className: 'button secondary', textContent: '위치 저장' });
      saveBtn.addEventListener('click', () => {
        const pageNum = pageInput.value.trim() ? Number(pageInput.value.trim()) : null;
        const pageIndex = pageNum !== null && Number.isInteger(pageNum) && pageNum >= 1 ? pageNum - 1 : null;
        updateFindingLocation(runId, findingIndex, { pageIndex, locationLabel: locInput.value, segmentId: segSelect?.value || f.segmentId || null });
      });
      return createEl(d.doc, 'details', { className: 'red-help' },
        createEl(d.doc, 'summary', { textContent: f.pageIndex === null ? '위치 연결·보완 (미지정)' : '위치 보완' }),
        createEl(d.doc, 'div', { className: 'hosted-ai-grid' },
          createEl(d.doc, 'label', {}, '쪽 번호 (1부터)', pageInput), createEl(d.doc, 'label', {}, '위치 (절·그림·표)', locInput)),
        segSelect ? createEl(d.doc, 'label', {}, '원문 구간 연결', segSelect) : null,
        createEl(d.doc, 'div', { className: 'button-row' }, saveBtn));
    }
    function appendFindingBadges(head, f, agreement){
      if(agreement >= 2) head.append(createEl(d.doc, 'span', {
        className: 'booth-edit-verdict consensus', textContent: '합의 (' + agreement + '개 실행)'
      }));
      if(!cleanQuoteStatus(f.quoteStatus)) return;
      const warn = f.quoteStatus === 'unverified';
      head.append(createEl(d.doc, 'span', { className: 'w8-blue-trust-tag ' + (warn ? 'is-warn' : 'is-ok'),
        textContent: warn ? '인용 미검증' : '원문 일치' }));
    }
    function countLabels(fields){
      return fields.filter(([, n]) => Number.isSafeInteger(n) && n > 0)
        .map(([label, n]) => label + ' ' + n).join(' · ');
    }
    function buildSensorSummaryCard(runs){
      const run = runs.find(r => r.id === st.filterRunId) || runs.at(-1);
      const summary = run?.sensorSummary;
      const oracle = summary?.oracle;
      if(!summary?.signalCount && !oracle?.enabled && !summary?.vectorCharts) return null;
      const counts = countLabels([['벡터 차트', summary.vectorCharts], ['Retraction Watch', oracle?.rwSnapshotHits],
        ['인용 근거', oracle?.claimGroundings], ['원문 근거', oracle?.fullTextGrounded]]);
      const breakdown = Object.entries(summary.byFamily).map(([key, n]) => key + ' ' + n + '건').join(' · ');
      const lookup = oracle?.enabled ? '외부 조회 ' + oracle.checkedRefs + '편 · 불일치 ' + oracle.mismatches
        + '건 · 철회 ' + oracle.retracted + '건 · ' + (oracle.partialTimeout ? '일부 시간 초과' : '시간 초과 없음') : '';
      const card = createEl(d.doc, 'details', { className: 'red-help w8-blue-sensor-box' },
        createEl(d.doc, 'summary', { textContent: 'Layer-0 자동 점검 (신호 ' + summary.signalCount + '건)' }),
        lookup ? createEl(d.doc, 'p', { textContent: lookup }) : null,
        counts ? createEl(d.doc, 'p', { textContent: counts }) : null,
        breakdown ? createEl(d.doc, 'p', { textContent: breakdown }) : null);
      card.open = Boolean(lookup || counts);
      return card;
    }
    function buildFindingCard(run, runNumber, f, findingIndex, segments, agreement){
      const fid = cleanStr(f.id) || ('F-' + (findingIndex + 1));
      const modelSub = cleanModel(run.model);
      const badgeInfo = findingVerdictInfo(f);
      const head = createEl(d.doc, 'div', { className: 'booth-declared-head hosted-ai-candidate-head' },
        createEl(d.doc, 'div', { className: 'w8-finding-head-main' },
          createEl(d.doc, 'strong', { className: 'booth-klab w8-finding-head', textContent: findingTitle(run, runNumber, f, findingIndex) }),
          modelSub ? createEl(d.doc, 'small', { className: 'booth-mono-meta', textContent: modelSub + (run.condition ? ' · ' + run.condition : '') }) : null),
        createEl(d.doc, 'span', { className: 'booth-edit-verdict ' + badgeInfo.kind, textContent: badgeInfo.text }));
      const card = createEl(d.doc, 'article', { className: 'hosted-ai-candidate booth-declared-item w8-finding-card', 'data-run-id': run.id, 'data-finding-id': fid }, head);
      appendFindingBadges(head, f, agreement);
      appendFindingBody(card, f);
      appendCandidateButtons(card, run.id, findingIndex, f, segments);
      card.append(buildLocationDetails(run.id, findingIndex, f, segments));
      return card;
    }

    function appendRunChoices(group, allRuns){
      const allBtn = createEl(d.doc, 'button', { type: 'button', className: st.filterRunId === 'all' ? 'booth-chip on' : 'booth-chip', 'aria-pressed': String(st.filterRunId === 'all'), textContent: '전체 실행 (' + allRuns.length + ')' });
      allBtn.addEventListener('click', () => { st.lastTerminalState = ''; st.filterRunId = 'all'; renderResults(); });
      group.append(allBtn);
      allRuns.forEach((r, i) => {
        const label = '#' + (i + 1) + ' ' + (r.detector || 'BLUE') + (cleanModel(r.model) ? ' · ' + cleanModel(r.model) : '') + ' (' + r.findings.length + ')';
        const btn = createEl(d.doc, 'button', { type: 'button', className: st.filterRunId === r.id ? 'booth-chip on' : 'booth-chip', 'aria-pressed': String(st.filterRunId === r.id), textContent: label });
        btn.addEventListener('click', () => { st.lastTerminalState = ''; st.filterRunId = r.id; renderResults(); });
        group.append(btn);
      });
    }
    const VERDICT_CHOICES = [['caught', '아님'], ['partial', '확인필요'], ['ok', '맞음']];
    function consensusKey(f){
      if(!Number.isInteger(f.pageIndex) || f.pageIndex < 0) return '';
      const kind = findingVerdictInfo(f).kind;
      const quote = root.FalsifyW8Matcher?.fold?.(f.quote) ?? cleanStr(f.quote).toLowerCase().replace(/\s+/g, ' ');
      return quote && kind !== 'excluded' ? f.pageIndex + '|' + kind + '|' + quote : '';
    }
    function computeConsensusMap(runs){
      const voters = new Map();
      for(const run of runs){
        const voter = run.rawKey ? 'ext:' + run.rawKey : run.id;
        for(const f of run.findings){
          const key = consensusKey(f);
          if(!key) continue;
          if(!voters.has(key)) voters.set(key, new Set());
          voters.get(key).add(voter);
        }
      }
      return voters;
    }
    function filterGroup(label){
      return createEl(d.doc, 'div', { className: 'w8-blue-filter-group booth-chips', role: 'group', 'aria-label': label },
        createEl(d.doc, 'span', { className: 'w8-blue-filter-label', textContent: label }));
    }
    function filterChip(group, text, on, select){
      const btn = createEl(d.doc, 'button', { type: 'button', className: on ? 'booth-chip on' : 'booth-chip',
        'aria-pressed': String(on), textContent: text });
      btn.addEventListener('click', () => { select(); renderResults(); });
      group.append(btn);
    }
    const HIGH_SEVERITY = '결론이 바뀌는 불일치';
    function matchesConditions(entry){
      return (!st.filterUnmatchedOnly || entry.f.pageIndex === null) && (!st.consensusOnly || entry.agreement >= 2)
        && (st.filterType === 'all' || entry.typeLabel === st.filterType)
        && (!st.filterSeverityOnly || entry.f.severity === HIGH_SEVERITY);
    }
    function appendVerdictChoices(group, entries){
      const available = new Set(entries.map(entry => entry.kind));
      const present = VERDICT_CHOICES.filter(([kind]) => available.has(kind));
      if(present.length < 2 || !available.has(st.filterVerdict)) st.filterVerdict = 'all';
      if(present.length < 2) return;
      const counts = {};
      for(const entry of entries.filter(matchesConditions)) counts[entry.kind] = (counts[entry.kind] || 0) + 1;
      const chip = (kind, label) => filterChip(group, label, st.filterVerdict === kind, () => { st.filterVerdict = kind; });
      chip('all', '전체');
      for(const [kind, label] of present) chip(kind, label + ' (' + (counts[kind] || 0) + ')');
    }
    function appendConditionChoices(group, entries, allRuns){
      const unmatched = entries.filter(e => e.f.pageIndex === null).length;
      const agreed = entries.filter(e => e.agreement >= 2).length;
      if(unmatched || st.filterUnmatchedOnly){
        filterChip(group, '위치 미지정만 (' + unmatched + ')', st.filterUnmatchedOnly,
          () => { st.filterUnmatchedOnly = !st.filterUnmatchedOnly; });
      }
      if(allRuns.length < 2) st.consensusOnly = false;
      if(agreed || st.consensusOnly){
        filterChip(group, '합의만 (' + agreed + ')', st.consensusOnly, () => { st.consensusOnly = !st.consensusOnly; });
      }
    }
    function renderFilterButtons(allRuns, entries){
      const types = new Map();
      for(const { typeLabel } of entries){
        if(typeLabel) types.set(typeLabel, (types.get(typeLabel) || 0) + 1);
      }
      const severe = entries.filter(e => e.f.severity === HIGH_SEVERITY).length;
      if(types.size < 2 || !types.has(st.filterType)) st.filterType = 'all';
      if(!severe) st.filterSeverityOnly = false;
      const compare = allRuns.length > 1;
      nodes.resultsTitle.textContent = compare ? '검수 결과 · 전체 실행 비교' : '항목별 AI 검증 결과';
      nodes.resultsSummary.hidden = !compare;
      if(compare){
        const group = filterGroup('실행');
        appendRunChoices(group, allRuns);
        nodes.runFilterBar.append(group);
      }
      if(types.size >= 2){
        const group = filterGroup('유형');
        for(const [label, count] of types){
          const selected = st.filterType === label;
          filterChip(group, label + ' (' + count + ')', selected, () => { st.filterType = selected ? 'all' : label; });
        }
        nodes.runFilterBar.append(group);
      }
      const filters = filterGroup('필터');
      appendConditionChoices(filters, entries, allRuns);
      if(severe) filterChip(filters, HIGH_SEVERITY + '만 (' + severe + ')', st.filterSeverityOnly,
        () => { st.filterSeverityOnly = !st.filterSeverityOnly; });
      appendVerdictChoices(filters, entries);
      if(filters.children.length > 1) nodes.runFilterBar.append(filters);
      nodes.runFilterBar.hidden = !nodes.runFilterBar.children.length;
    }
    function collectOpenDetails(container, keyFn){
      const openKeys = new Set();
      if(!container || !container.children) return openKeys;
      for(const child of container.children){
        if(!child || typeof child.querySelector !== 'function') continue;
        if(child.querySelector('details')?.open){
          const key = keyFn(child);
          if(key) openKeys.add(key);
        }
      }
      return openKeys;
    }
    function resultPairs(allRuns){
      const votes = computeConsensusMap(allRuns);
      return allRuns.map((run, i) => ({ run, runNumber: i + 1 }))
        .filter(({run}) => st.filterRunId === 'all' || run.id === st.filterRunId)
        .map(pair => ({ ...pair, entries: pair.run.findings.map((f, index) => ({
          f, index, key: pair.run.id + ':' + index, kind: findingVerdictInfo(f).kind,
          typeLabel: cleanStr(koLabel(f.findingType)),
          agreement: votes.get(consensusKey(f))?.size || 0
        })) }));
    }
    function emptyRunCard(run, runNumber){
      return createEl(d.doc, 'article', { className: 'hosted-ai-candidate booth-declared-item w8-finding-card', 'data-run-id': run.id },
        createEl(d.doc, 'div', { className: 'booth-declared-head hosted-ai-candidate-head' },
          createEl(d.doc, 'strong', { className: 'booth-klab w8-finding-head', textContent: '#' + runNumber + ' ' + (run.detector || 'BLUE') + ' · 지적 0건' }),
          createEl(d.doc, 'span', { className: 'booth-edit-verdict excluded', textContent: '지적 0건' })),
        createEl(d.doc, 'p', { className: 'booth-txt', textContent: '지적 없이 완료된 실행입니다.' }));
    }
    function appendVisibleEntry(entry, pair, segments, openKeys){
      const card = buildFindingCard(pair.run, pair.runNumber, entry.f, entry.index, segments, entry.agreement);
      if(openKeys.has(entry.key)) card.querySelector('details').open = true;
      card.setAttribute('data-finding-key', entry.key);
      entry.card = card;
      visibleEntries.push(entry);
      nodes.findingsList.append(card);
    }
    function findingVisible(entry){
      return matchesConditions(entry) && (st.filterVerdict === 'all' || entry.kind === st.filterVerdict);
    }
    function emptyFilterMessage(){
      return st.filterUnmatchedOnly && !st.consensusOnly && !st.filterSeverityOnly && st.filterType === 'all' && st.filterVerdict === 'all'
        ? '선택한 실행에는 위치 미지정 지적이 없습니다.' : '선택한 필터 조건에 맞는 지적이 없습니다.';
    }
    function renderVisibleFindings(pairs, segments, openKeys){
      const filtered = st.filterUnmatchedOnly || st.consensusOnly || st.filterSeverityOnly || st.filterType !== 'all' || st.filterVerdict !== 'all';
      for(const pair of pairs){
        if(!pair.entries.length && !filtered) nodes.findingsList.append(emptyRunCard(pair.run, pair.runNumber));
        for(const entry of pair.entries.filter(findingVisible)) appendVisibleEntry(entry, pair, segments, openKeys);
      }
      if(filtered && !visibleEntries.length){
        nodes.findingsList.append(createEl(d.doc, 'p', { className: 'muted', textContent: emptyFilterMessage() }));
      }
      return visibleEntries.length;
    }
    function updateActiveFinding(index){
      const previous = visibleEntries.find(e => e.key === st.activeFindingKey);
      if(previous){
        previous.card.classList.toggle('is-active', false);
        previous.card.removeAttribute('aria-current');
      }
      const next = visibleEntries[index];
      st.activeFindingKey = next?.key || '';
      if(next){
        next.card.classList.toggle('is-active', true);
        next.card.setAttribute('aria-current', 'true');
      }
      if(nodes.stepPosition) nodes.stepPosition.textContent = (index + 1) + ' / ' + visibleEntries.length;
    }
    function activateEntry(index){
      updateActiveFinding(index);
      nodes.findingsDetails.open = true;
      visibleEntries[index].card.scrollIntoView({ block: 'nearest' });
    }
    function stepFinding(direction){
      const n = visibleEntries.length;
      const current = visibleEntries.findIndex(entry => entry.key === st.activeFindingKey);
      const start = current < 0 && direction < 0 ? 0 : current;
      const index = (start + direction + n) % n;
      activateEntry(index);
      locateFinding(visibleEntries[index].f);
    }
    function stepOnKey(event){
      const panel = d.doc.getElementById('w8-review');
      if(panel?.hidden !== false || visibleEntries.length < 2) return;
      if(event.ctrlKey || event.metaKey || event.altKey) return;
      if(event.target?.closest?.('input, textarea, select, [contenteditable]')) return;
      const key = event.key?.toLowerCase();
      if(key !== 'j' && key !== 'k') return;
      event.preventDefault();
      stepFinding(key === 'j' ? 1 : -1);
    }
    function applyCompactMode(button){
      button.textContent = st.compactFindings ? '자세히 보기' : '간략히 보기';
      button.setAttribute('aria-pressed', String(st.compactFindings));
      for(const card of nodes.findingsList.children){
        if(card.tagName !== 'ARTICLE') continue;
        card.classList.toggle('is-compact', st.compactFindings);
      }
    }
    function buildStepperBar(entries){
      if(!entries.length) return null;
      const compact = createEl(d.doc, 'button', { type: 'button', className: 'booth-chip' });
      compact.addEventListener('click', () => { st.compactFindings = !st.compactFindings; applyCompactMode(compact); });
      applyCompactMode(compact);
      if(entries.length < 2) return st.compactFindings ? compact : null;
      const step = (label, direction) => {
        const btn = createEl(d.doc, 'button', { type: 'button', className: 'booth-chip', textContent: label });
        btn.addEventListener('click', () => stepFinding(direction));
        return btn;
      };
      nodes.stepPosition = createEl(d.doc, 'span', { 'aria-live': 'polite' });
      return createEl(d.doc, 'div', { className: 'w8-blue-stepper button-row' },
        step('← 이전', -1), nodes.stepPosition, step('다음 →', 1), compact);
    }
    function publishPageCounts(){
      const countsByPage = {};
      for(const {f} of visibleEntries){
        if(!Number.isInteger(f.pageIndex) || f.pageIndex < 0) continue;
        const page = f.pageIndex + 1;
        countsByPage[page] = (countsByPage[page] || 0) + 1;
      }
      emitEvent('falsify:blue-page-counts', { countsByPage });
    }
    function drawTicketBarcode(code){
      const canvas = nodes.ticketBarcode;
      if(!canvas || typeof canvas.getContext !== 'function') return;
      const width = Math.max(1, Math.round(canvas.clientWidth || 200));
      const height = Math.max(1, Math.round(canvas.clientHeight || 34));
      const ratio = Math.min(3, Number(root.devicePixelRatio) || 1);
      canvas.width = Math.round(width * ratio);
      canvas.height = Math.round(height * ratio);
      const pen = canvas.getContext('2d');
      if(!pen) return;
      pen.setTransform(ratio, 0, 0, ratio, 0, 0);
      pen.clearRect(0, 0, width, height);
      pen.fillStyle = '#16191e';
      paintBars(pen, code, width, height);
    }
    function paintTicketStamp(stamp){
      if(!nodes.ticketStamp) return;
      nodes.ticketStamp.hidden = !stamp;
      if(!stamp) return;
      nodes.ticketStamp.className = 'booth-stamp ' + stamp.kind + (stamp.wide ? ' wide' : '');
      nodes.stampWord.textContent = stamp.word;
      nodes.stampLatin.textContent = stamp.latin;
    }
    function paintVerdictHeading(lead, strong){
      clearNode(nodes.verdictTitle);
      if(lead) nodes.verdictTitle.append(lead);
      nodes.verdictTitle.append(createEl(d.doc, 'b', { textContent: strong }));
    }
    function pollStopped(){ return st.busy !== 'submit' && st.pollFailures >= MAX_POLL_FAILURES; }
    function checkingTicketCopy(activeJob, queued){
      if(pollStopped()) return { state: '상태 확인 중단 · 새로고침 필요', step: '「상태 새로고침」을 눌러 작업 상태를 다시 확인하세요' };
      if(st.busy === 'submit') return { state: st.hostedStatus || 'PDF 업로드 확인 중…', step: 'AI가 앞뒤 문장과 표를 대조하는 중' };
      if(queued) return { state: 'AI 검증 차례를 기다리는 중', step: '차례가 오면 AI가 앞뒤 문장과 표를 대조해요' };
      const phase = activeJob?.progress?.phase;
      if(PHASE_STEPS[phase]) return { state: PHASE_LABELS[phase], step: PHASE_STEPS[phase] };
      return { state: activeJob ? 'AI가 논문을 읽는 중' : (st.hostedStatus || 'AI 검증을 준비하는 중'), step: 'AI가 앞뒤 문장과 표를 대조하는 중' };
    }
    function checkingModelName(activeJob, pending){
      const raw = (activeJob && activeJob.model) || (pending && pending.model) || st.model;
      return cleanModel(raw) || '기본 모델';
    }
    function checkingStartMs(activeJob, pending){
      const raw = (activeJob && activeJob.createdAt) || (pending && pending.createdAt) || '';
      return Date.parse(raw) || st.jobStartedAt || d.nowFn();
    }
    function checkingTicketMeta(allRuns, activeJob, pending){
      const nextNum = allRuns.length + 1;
      const stubCode = activeJob && activeJob.id ? activeJob.id.slice(0, 8).toUpperCase() : ('RUN-' + nextNum);
      const art = st.artifact;
      return {
        runCode: '#' + nextNum,
        stubCode,
        paper: shortPaperTitle(art ? art.name : '현재 논문'),
        model: checkingModelName(activeJob, pending),
        barcode: stubCode + '-' + (art ? art.sha256 : '').slice(0, 8)
      };
    }
    function renderCheckingTicket(allRuns){
      const activeJob = st.activeJob && !TERMINAL_STATES.includes(st.activeJob.state) ? st.activeJob : null;
      const pending = st.activePending;
      const queued = Boolean(activeJob && activeJob.state === 'queued');
      const meta = checkingTicketMeta(allRuns, activeJob, pending);
      const copy = checkingTicketCopy(activeJob, queued);
      nodes.ticketSection.hidden = false;
      nodes.ticket.setAttribute('data-state', 'pending');
      nodes.ticketLive.setAttribute('data-state', 'pending');
      nodes.ticketCode.textContent = meta.runCode;
      nodes.ticketDetector.textContent = DETECTOR_HOSTED;
      nodes.ticketPaper.textContent = meta.paper;
      nodes.ticketMetricLabel.textContent = '모델';
      nodes.ticketMetric.textContent = meta.model;
      nodes.ticketStubCode.textContent = meta.stubCode;
      nodes.ticketStubDate.textContent = formatDateDot(d.nowFn());
      nodes.ticketWait.hidden = false;
      nodes.ticketWait.setAttribute('data-poll', pollStopped() ? 'stopped' : 'live');
      nodes.ticketResult.hidden = true;
      nodes.ticketSteps.hidden = false;
      nodes.verdictBox.hidden = true;
      nodes.ticketState.textContent = copy.state;
      nodes.ticketStepCheck.textContent = copy.step;
      if(pollStopped()) stopClock();
      else startClock(checkingStartMs(activeJob, pending));
      drawTicketBarcode(meta.barcode);
    }
    function failureTicketCopy(cancelled){
      if(cancelled){
        return {
          state: 'cancelled', metric: '취소됨',
          stamp: { kind: 'void', word: '취소', latin: 'CANCELLED' },
          lead: '내장 BLUE 실행을 ', strong: '취소했어요',
          sub: st.hostedStatus || '다시 실행해 검수할 수 있어요.'
        };
      }
      return {
        state: 'failed', metric: '실패',
        stamp: { kind: 'fail', word: '실패', latin: 'FAILED' },
        lead: '내장 BLUE 검수가 ', strong: '실패했어요',
        sub: st.hostedError || '오류가 발생해 결과를 기록하지 못했어요.'
      };
    }
    function renderFailureTicket(allRuns){
      stopClock();
      const copy = failureTicketCopy(st.lastTerminalState === 'cancelled');
      nodes.ticketSection.hidden = false;
      nodes.ticket.setAttribute('data-state', copy.state);
      nodes.ticketLive.setAttribute('data-state', copy.state);
      nodes.ticketCode.textContent = '#' + (allRuns.length + 1);
      nodes.ticketDetector.textContent = DETECTOR_HOSTED;
      nodes.ticketPaper.textContent = shortPaperTitle(st.artifact ? st.artifact.name : '현재 논문');
      nodes.ticketMetricLabel.textContent = '상태';
      nodes.ticketMetric.textContent = copy.metric;
      nodes.ticketDate.textContent = formatDateDot(d.nowFn());
      nodes.ticketWait.hidden = true;
      nodes.ticketResult.hidden = false;
      nodes.ticketSteps.hidden = true;
      nodes.verdictBox.hidden = false;
      paintTicketStamp(copy.stamp);
      paintVerdictHeading(copy.lead, copy.strong);
      nodes.verdictSub.textContent = copy.sub;
      nodes.verdictSub.hidden = false;
      nodes.verdictMeta.textContent = '';
      nodes.verdictMeta.hidden = true;
    }
    function verifyPassLabel(verifyPass, fallback){
      const count = (verifyPass.applied ? verifyPass.pass2Count : verifyPass.pass1Count) ?? fallback;
      if(verifyPass.applied && Number.isInteger(verifyPass.pass1Count) && verifyPass.pass1Count !== count){
        return '1차 ' + verifyPass.pass1Count + '건 → 2차 검증 후 ' + count + '건';
      }
      return (verifyPass.applied ? '2차 검증 후 ' : '1차 결과 ') + count + '건';
    }
    function teamLabel(team){
      const failed = Array.isArray(team.failedRoles) ? team.failedRoles.length : team.failedRoles;
      return '팀업 ' + (team.applied ? '적용' : '미적용') + (team.heterogeneous ? ' (이종 모델)' : '')
        + (failed ? ' · 역할 실패 ' + failed + '건' : '');
    }
    function visualLabel(visual){
      const detail = countLabels([['고해상도', visual.highDpi], ['패널', visual.panelCrops]]);
      return '이미지 ' + visual.attached + '장 함께 검토' + (detail ? ' (' + detail + ')' : '');
    }
    function resultMeta(run, allRuns){
      const parts = [];
      const { verifyPass, visual, teamUp, codeVerify } = run.coverage || {};
      if(verifyPass) parts.push(verifyPassLabel(verifyPass, run.findings.length));
      if(visual?.attached > 0) parts.push(visualLabel(visual));
      else if(visual?.skippedReason === 'provider_text_only' || (run.sourceKind === 'hosted' && isLocalGeminiModel(run.model, st.capabilities))) parts.push('텍스트 전용 모델');
      if(teamUp) parts.push(teamLabel(teamUp));
      if(codeVerify) parts.push('수치 검증 · 확인 ' + (codeVerify.confirmed ?? 0) + ' · 일치 ' + (codeVerify.consistent ?? 0) + ' · 오류 ' + (codeVerify.errors ?? 0));
      if(allRuns.length > 1){
        const total = allRuns.reduce((sum, r) => sum + r.findings.length, 0);
        parts.push('전체 실행 ' + allRuns.length + '건 · 누적 지적 ' + total + '건');
      }
      return parts.join(' · ');
    }
    function renderResultTicket(allRuns){
      stopClock();
      const focusIdx = st.filterRunId !== 'all'
        ? Math.max(0, allRuns.findIndex(r => r.id === st.filterRunId))
        : allRuns.length - 1;
      const run = allRuns[focusIdx];
      const runNumber = focusIdx + 1;
      const published = publishedSummary(run);
      const grading = published || root.FalsifyW8Grading?.summary(run, d.ls);
      const view = summarizeRunTicket(run, runNumber, grading, published);
      const unmatched = run.findings.filter(f => f.pageIndex === null).length;
      nodes.ticketSection.hidden = false;
      nodes.ticket.setAttribute('data-state', view.state);
      nodes.ticketLive.setAttribute('data-state', view.state);
      nodes.ticketCode.textContent = '#' + runNumber;
      nodes.ticketDetector.textContent = [run.detector || 'BLUE', cleanModel(run.model)].filter(Boolean).join(' · ');
      nodes.ticketPaper.textContent = shortPaperTitle(st.artifact?.name || run.fileName || '현재 논문');
      nodes.ticketMetricLabel.textContent = published ? '공개 정답지 · ' + published.week : grading ? '심은 결함' : '지적';
      nodes.ticketMetric.textContent = published ? publishedTicketMeta(published)
        : grading ? grading.total + '곳' : run.findings.length + '건' + (unmatched ? ' (미지정 ' + unmatched + ')' : '');
      nodes.ticketDate.textContent = formatDateDot(Date.parse(run.updatedAt || run.createdAt) || d.nowFn());
      nodes.ticketWait.hidden = true;
      nodes.ticketResult.hidden = false;
      nodes.ticketSteps.hidden = true;
      nodes.verdictBox.hidden = false;
      paintTicketStamp(view.stamp);
      paintVerdictHeading(view.lead, view.strong);
      nodes.verdictSub.textContent = view.sub;
      nodes.verdictSub.hidden = !view.sub;
      const meta = resultMeta(run, allRuns);
      nodes.verdictMeta.textContent = meta;
      nodes.verdictMeta.hidden = !meta;
    }
    function renderTicket(allRuns){
      if(!nodes.ticketSection) return;
      const f = hostedViewFlags();
      const checking = st.busy === 'submit' || f.activeJob;
      if(checking){
        renderCheckingTicket(allRuns);
        return;
      }
      if(st.lastTerminalState === 'failed' || st.lastTerminalState === 'cancelled' || (st.hostedError && !allRuns.length)){
        renderFailureTicket(allRuns);
        return;
      }
      if(st.artifact && allRuns.length){
        renderResultTicket(allRuns);
        return;
      }
      stopClock();
      nodes.ticketSection.hidden = true;
    }
    function activeCompletedRun(allRuns){
      if(!st.artifact || !allRuns.length) return null;
      const f = hostedViewFlags();
      if(st.busy === 'submit' || f.activeJob) return null;
      if(st.lastTerminalState === 'failed' || st.lastTerminalState === 'cancelled') return null;
      const idx = st.filterRunId !== 'all' ? allRuns.findIndex(r => r.id === st.filterRunId) : -1;
      return idx >= 0 ? allRuns[idx] : allRuns[allRuns.length - 1];
    }
    /* ---------- published answer key: badge, AI grading, cards ---------- */
    const gradeKey = run => run.fileHash + ':' + run.id;
    function publishedSummary(run){
      const published = st.publishedGrades.get(gradeKey(run));
      return published ? root.FalsifyW8Grading.summaryPublished(run, published, d.ls) : null;
    }
    async function refreshAnswerKeyMeta(fileHash){
      const team = d.teamFn();
      if(!fileHash || !team || typeof team.getAnswerKeyMeta !== 'function' || (team.isConnected && !team.isConnected())){
        st.answerKeyMeta = null;
        return;
      }
      const res = await team.getAnswerKeyMeta(fileHash, teamPromptBaseOpts()).catch(() => null);
      if(st.destroyed || st.artifact?.sha256 !== fileHash) return;
      st.answerKeyMeta = { fileHash, available: Boolean(res?.available), week: res?.week, defectCount: res?.defectCount };
      renderResults();
    }
    function renderGradeControls(run){
      const meta = st.answerKeyMeta;
      const available = Boolean(meta?.available && meta.fileHash === st.artifact?.sha256);
      const scorable = Boolean(available && run && root.FalsifyW8Grading?.canScore?.(run));
      const label = available ? meta.week + ' (' + meta.defectCount + '건)' : '';
      const key = run && gradeKey(run);
      const busy = key === st.gradeBusyKey;
      nodes.gradeBtn.hidden = !scorable;
      nodes.gradeBtn.disabled = !!st.gradeBusyKey;
      nodes.gradeBtn.textContent = busy ? 'AI 채점 중…' : st.publishedGrades.has(key) ? '다시 채점' : 'AI 채점 · ' + label;
      nodes.gradeBadge.hidden = !available || scorable;
      nodes.gradeBadge.textContent = '공개 정답지 있음 · ' + label;
      clearNode(nodes.gradeStatus);
      if(!scorable || busy) return;
      if(st.gradeError?.key === key){
        nodes.gradeStatus.textContent = st.gradeError.message;
        return;
      }
      const g = publishedSummary(run);
      if(g) nodes.gradeStatus.append(createEl(d.doc, 'span', { className: 'w8-grade-summary',
        textContent: '채점 완료 · ' + publishedTicketMeta(g) + (g.cleanControl ? '' : ' (회수율 ' + g.strictRecall + '%)') }));
    }
    function gradeErrorMessage(err){
      if(err?.code === 'job_not_found') return '서버 보관 기간이 만료되어 채점할 수 없어요.';
      if(err?.code === 'not_scoreable') return '불완전하거나 유보된 실행은 자동 채점할 수 없어요.';
      if(err?.code === 'grade_auth_unavailable') return '서버 AI 채점 인증이 만료되어 지금은 채점할 수 없어요. 운영자에게 문의해 주세요.';
      if([400, 413].includes(err?.status)) return '채점 요청 크기가 한도를 넘거나 형식이 올바르지 않아요.';
      if(err?.status === 401 || err?.status === 403 || err?.code === 'auth_required') return '팀 로그인 후 AI 채점을 사용할 수 있어요.';
      if(err?.status === 404 || err?.code === 'not_found') return '이 논문에 공개된 정답지가 없습니다.';
      return 'AI 채점 요청이 실패했습니다. 잠시 후 다시 눌러 주세요.';
    }
    async function gradeActiveRun(){
      const run = activeCompletedRun(currentRunsRaw(st.artifact.sha256));
      const useServerJob = Boolean(run.jobId && (run.authSource === 'open' || run.authSource === 'hook'));
      const key = gradeKey(run);
      st.gradeBusyKey = key;
      st.gradeError = null;
      renderResults();
      let published;
      try{
        published = await d.teamFn().gradeWithPublishedKey(run.fileHash, useServerJob ? undefined : projectGradeFindings(run.findings),
          useServerJob ? { ...teamPromptBaseOpts(), jobId: run.jobId } : teamPromptBaseOpts());
        st.publishedGrades.set(key, published);
      }catch(err){
        if(st.artifact?.sha256 === run.fileHash) st.gradeError = { key, message: gradeErrorMessage(err) };
      }
      st.gradeBusyKey = '';
      if(st.destroyed) return;
      renderResults();
      if(!published || nodes.editResults.hidden) return;
      const active = activeCompletedRun(currentRunsRaw());
      if(active && gradeKey(active) === key) nodes.editResults.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }
    function renderEditResults(run){
      if(!nodes.editResults) return;
      renderGradeControls(run);
      const published = run && st.publishedGrades.get(gradeKey(run));
      nodes.editResults.setAttribute('aria-label', published ? '공개 정답지 채점 결과' : '내가 심은 결함');
      if(published){
        root.FalsifyW8Grading.renderPublishedCards(nodes.editResults, run, published, d.ls);
        return;
      }
      const renderCards = root.FalsifyW8Grading?.renderCards;
      if(!run || typeof renderCards !== 'function'){
        clearNode(nodes.editResults);
        nodes.editResults.hidden = true;
        return;
      }
      nodes.editResults.hidden = false;
      renderCards(nodes.editResults, run, d.ls);
      if(!(nodes.editResults.children && nodes.editResults.children.length > 0) && !nodes.editResults.firstChild){
        nodes.editResults.hidden = true;
      }
    }
    function launcherState(count) {
      if (!count) return 'empty';
      const flags = hostedViewFlags();
      if (st.busy === 'submit' || flags.activeJob) return 'checking';
      if (['failed', 'cancelled'].includes(st.lastTerminalState)) return 'retry';
      return 'results';
    }
    function syncFoldState(allRuns){
      const hash = st.artifact?.sha256 || null;
      const count = allRuns.length;
      const state = launcherState(count);
      const attention = st.externalError || st.hostedError;
      const changedPaper = hash !== layout.hash;
      if (changedPaper || count !== layout.completedRuns) nodes.findingsDetails.open = count > 0;
      if (changedPaper || !count) nodes.runsDetails.open = false;
      if (attention && attention !== layout.attention) nodes.launcherDetails.open = true;
      else if (changedPaper || state !== layout.state || count !== layout.completedRuns) {
        nodes.launcherDetails.open = state !== 'results' || Boolean(attention);
      }
      Object.assign(layout, {hash, state, completedRuns: count, attention});
    }
    function renderResultsContent(allRuns, openRunMetaIds, openFindingKeys){
      const totalFindings = allRuns.reduce((sum, r) => sum + r.findings.length, 0);
      const totalUnmatched = allRuns.reduce((sum, r) => sum + r.findings.filter(f => f.pageIndex === null).length, 0);
      const hostedCount = allRuns.filter(r => r.detector === DETECTOR_HOSTED).length;
      const extCount = allRuns.filter(r => r.detector === DETECTOR_EXTERNAL).length;
      nodes.resultsSummary.textContent = '전체 실행 ' + allRuns.length + '건 (내장 ' + hostedCount + ' · 내 AI ' + extCount + ') · 전체 지적 ' + totalFindings + '건' + (totalUnmatched ? ' · 위치 미지정 ' + totalUnmatched + '건' : '');
      const visiblePairs = resultPairs(allRuns);
      renderFilterButtons(allRuns, visiblePairs.flatMap(pair => pair.entries));
      renderComparisonTable(allRuns);
      for(const { run, runNumber } of visiblePairs){
        const runCard = buildRunCard(run, runNumber);
        if(openRunMetaIds.has(run.id)){
          const det = runCard.querySelector('details');
          if(det) det.open = true;
        }
        nodes.runsList.append(runCard);
      }
      const visibleFindingCount = renderVisibleFindings(visiblePairs, st.segmentsByHash.get(st.artifact.sha256)?.segments || [], openFindingKeys);
      appendKids(nodes.findingTools, [buildSensorSummaryCard(allRuns), buildStepperBar(visibleEntries)]);
      updateActiveFinding(visibleEntries.findIndex(e => e.key === st.activeFindingKey));
      if(nodes.findingsSummary){
        const label = st.filterUnmatchedOnly
          ? 'AI 전체 지적 보기 (위치 미지정 ' + visibleFindingCount + '건)'
          : 'AI 전체 지적 보기 (' + visibleFindingCount + '건)';
        nodes.findingsSummary.textContent = label;
      }
      if(nodes.runsSummary){
        nodes.runsSummary.textContent = allRuns.length > 1
          ? '실행 상세 · 비교 (' + allRuns.length + '건)'
          : '실행 상세 · 모델·조건 (1건)';
      }
    }
    function renderResults(){
      const openRunMetaIds = collectOpenDetails(nodes.runsList, el => el.getAttribute('data-run-id'));
      const openFindingKeys = collectOpenDetails(nodes.findingsList, el => el.getAttribute('data-finding-key'));
      clearNode(nodes.findingTools);
      visibleEntries = [];
      nodes.stepPosition = null;
      clearNode(nodes.runFilterBar); clearNode(nodes.runsList); clearNode(nodes.findingsList);
      const allRuns = st.artifact ? currentRunsRaw(st.artifact.sha256) : [];
      nodes.bodyGrid.setAttribute('data-results', allRuns.length ? 'ready' : 'empty');
      if(!allRuns.length) publishPageCounts();
      if(!st.artifact){
        nodes.resultsSummary.textContent = 'PDF를 열면 이 문서의 BLUE 실행과 지적이 여기에 모입니다.';
        nodes.compareWrap.hidden = true;
        renderTicket([]);
        renderEditResults(null);
        syncFoldState([]);
        return;
      }
      renderTicket(allRuns);
      renderEditResults(activeCompletedRun(allRuns));
      syncFoldState(allRuns);
      if(!allRuns.length){
        nodes.resultsSummary.textContent = '아직 BLUE 실행 기록이 없습니다.';
        nodes.compareWrap.hidden = true;
        return;
      }
      renderResultsContent(allRuns, openRunMetaIds, openFindingKeys);
      publishPageCounts();
    }

    function render(){
      if(st.destroyed) return;
      if(nodes.docMeta){
        nodes.docMeta.textContent = st.artifact
          ? st.artifact.name + ' · SHA-256 ' + st.artifact.sha256.slice(0, 12) + ' · 버전 ' + st.artifact.revision
          : '검수할 PDF를 먼저 열어 주세요.';
      }
      renderHostedControls();
      renderExternalControls();
      renderResults();
    }

    /* ---------- refresh & lifecycle ---------- */
    function resetForNewArtifact(nextArt, preserveCopyEpoch){
      st.filterRunId = 'all';
      st.filterType = 'all';
      st.filterSeverityOnly = false;
      st.filterUnmatchedOnly = false;
      st.filterVerdict = 'all';
      st.compactFindings = false;
      st.activeFindingKey = '';
      st.consensusOnly = false;
      st.externalStatus = '';
      st.externalError = '';
      st.copyStatus = '';
      st.copyingLink = false;
      st.lastTerminalState = '';
      st.gradeError = null;
      st.answerKeyMeta = null;
      void refreshAnswerKeyMeta(nextArt?.sha256);
      if(!preserveCopyEpoch) st.copyEpoch++;
      if(nodes.copyFallback){ nodes.copyFallback.value = ''; nodes.copyFallback.hidden = true; }
      st.paperGen++;
      st.busy = ''; st.busyToken = 0;
      stopPoll(); stopClock(); st.jobStartedAt = 0;
      st.activeJob = null; st.activePending = null; st.pollFailures = 0;
      st.hostedStatus = st.hostedGate === 'ready' && st.capabilities ? readyHostedStatus() : '';
      st.hostedError = '';
    }
    async function refresh(){
      if(st.destroyed) return currentProjectedRuns();
      const myEpoch = ++st.artifactEpoch;
      const nextArt = await resolveArtifact();
      if(st.destroyed || myEpoch !== st.artifactEpoch) return currentProjectedRuns();
      const changedHash = nextArt?.sha256 !== st.artifact?.sha256;
      st.artifact = nextArt;
      st.artifactStale = false;
      if(changedHash) resetForNewArtifact(nextArt);
      render();
      notifyRunsChange(changedHash);
      if(nextArt){
        void ensureSegments(nextArt).then(() => { if(!st.destroyed) renderResults(); });
        if(st.hostedGate === 'ready') await restorePendingHosted();
      }
      return currentProjectedRuns();
    }

    function destroy(){
      st.destroyed = true;
      stopPoll();
      stopClock();
      st.jobStartedAt = 0;
      for(const id of [...st.timers]) cancelLater(id);
      for(const [type, fn] of st.docListeners){
        if(d.doc && typeof d.doc.removeEventListener === 'function') d.doc.removeEventListener(type, fn);
      }
      st.docListeners.length = 0;
      mountedByHost.delete(host);
      if(activeInstance === handle) activeInstance = null;
      clearNode(host);
    }

    /* ---------- legacy bridge listeners ---------- */
    onDoc('falsify:hosted-blue-result', event => {
      const detail = event?.detail;
      if(!detail?.job || !HEX_64.test(detail.fileHash || '')) return;
      void persistHostedBlueResult(detail.job, {
        fileHash: detail.fileHash, fileName: detail.fileName || st.artifact?.name || 'hosted.pdf',
        model: detail.job.model || '', effort: detail.job.effort || '', condition: '', promptLabel: '내장 BLUE', privatePrompt: false
      }).then(() => { if(!st.destroyed) renderResults(); }).catch(() => {});
    });
    onDoc('keydown', stepOnKey);
    onDoc('falsify:blue-page-select', event => {
      const page = event.detail?.page;
      if(!Number.isInteger(page) || page < 1) return;
      const index = visibleEntries.findIndex(e => e.f.pageIndex === page - 1);
      if(index >= 0) activateEntry(index);
    });
    onDoc('falsify:w8-artifact-change', () => { void refresh(); });
    onDoc('falsify:w8-paper-change', event => {
      if(st.destroyed || !st.artifact) return;
      const detail = event?.detail;
      const hasArtField = isObj(detail) && Object.hasOwn(detail, 'artifact');
      const nextArtSha = cleanStr(detail?.artifact?.sha256, 64).toLowerCase();
      if(!hasArtField || nextArtSha !== st.artifact.sha256){
        st.artifactStale = true;
        st.copyEpoch++;
        st.copyingLink = false;
        st.copyStatus = '';
        if(nodes.copyFallback){ nodes.copyFallback.value = ''; nodes.copyFallback.hidden = true; }
        renderExternalControls();
      }
    });
    onDoc('falsify:w8-pdf-link', event => {
      if(st.destroyed) return;
      const sha = cleanStr(event?.detail?.sha256, 64).toLowerCase();
      if(!sha || sha === st.artifact?.sha256) renderExternalControls();
    });
    onDoc('falsify:blue-state', () => { if(!st.destroyed) renderResults(); });
    onDoc('falsify:w8-grading-change', event => {
      if(st.destroyed) return;
      const hash = cleanStr(event?.detail?.fileHash, 64).toLowerCase();
      if(!hash || hash === st.artifact?.sha256) renderResults();
    });
    onDoc('falsify:w8-paper-sync', event => {
      if(st.destroyed) return;
      const status = event?.detail?.status;
      if(status === 'disconnected' || status === 'expired'){
        st.answerKeyMeta = null;
        renderResults();
        clearTeamPrompts();
      }else if(status === 'connected' || status === 'synced'){
        void refreshAnswerKeyMeta(st.artifact?.sha256);
        if(!st.teamPrompts.length) void refreshTeamPrompts();
      }
    });

    /* ---------- bootstrap ---------- */
    buildDom();
    const p0 = presetEntry('p0');
    st.promptText = p0.prompt; st.promptFormat = p0.format; st.promptLabel = p0.label; st.condition = p0.condition;
    st.savedPrompts = loadSavedPrompts();
    restorePromptDraft();
    renderPromptOptions();
    if(nodes.promptText) nodes.promptText.value = st.promptText;
    if(nodes.conditionInput) nodes.conditionInput.value = st.condition;

    const ready = (async () => {
      await Promise.all([refreshPromptCatalog(), bootstrapTeamPrompts(), refresh(), probeCapabilities()]);
      if(!st.destroyed && st.artifact && st.hostedGate === 'ready') await restorePendingHosted();
      return currentProjectedRuns();
    })();

    const handle = {
      ready,
      runs: fileHash => currentProjectedRuns(fileHash),
      refresh,
      setMode: mode => { st.mode = mode === 'external' ? 'external' : 'hosted'; st.lastTerminalState = st.hostedError = ''; render(); },
      state: () => ({
        mode: st.mode,
        fileHash: st.artifact?.sha256 || '',
        revision: st.artifact?.revision || '',
        fileName: st.artifact?.name || '',
        hostedGate: st.hostedGate,
        signed: !!st.session,
        busy: st.busy,
        activeJobId: st.activeJob?.id || st.activePending?.jobId || '',
        runCount: st.artifact ? currentRunsRaw(st.artifact.sha256).length : 0,
        findingCount: st.artifact ? currentRunsRaw(st.artifact.sha256).reduce((s, r) => s + r.findings.length, 0) : 0
      }),
      destroy
    };

    mountedByHost.set(host, handle);
    activeInstance = handle;
    return handle;
  }

  function mount(host, options = {}){
    if(!host || typeof host.append !== 'function') throw new Error('FalsifyW8Blue.mount requires a host element.');
    const existing = mountedByHost.get(host);
    if(existing && typeof existing.destroy === 'function') existing.destroy();
    return createController(host, isObj(options) ? options : {});
  }
  function runs(fileHash){
    if(fileHash && HEX_64.test(fileHash)) return projectRuns(readRunsForFile(getLocalStorage(), fileHash), fileHash);
    return activeInstance ? activeInstance.runs() : [];
  }
  function refresh(){
    return activeInstance ? activeInstance.refresh() : Promise.resolve([]);
  }

  return Object.freeze({
    version: VERSION,
    mount,
    runs,
    refresh,
    projectRun,
    projectRuns,
    extractArtifactInfo,
    normalizeHostedFinding, normalizeHostedFindings,
    projectGradeFindings,
    supportsVisual,
    RUNS_STORE_KEY,
    PENDING_STORE_KEY
  });
});
