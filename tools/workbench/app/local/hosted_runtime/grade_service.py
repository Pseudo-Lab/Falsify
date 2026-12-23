"""LLM grading of BLUE findings against a public answer key (POST /internal/v1/grade)."""

from __future__ import annotations

import hashlib
import json
import os
import re

from .service import ServiceError

GRADE_MODEL = 'claude-haiku-5-5'
GRADE_EFFORT = 'low'
GRADE_TIMEOUT_SECONDS = 40

DEFECT_FIELDS = ('defectId', 'page', 'pages', 'locationLabel', 'before', 'after', 'quote',
                 'rationale', 'detectionCue', 'hitCriteria', 'partialCriteria')
EXCLUDED_FIELDS = ('id', 'page', 'location', 'quote', 'detail')
FINDING_FIELDS = ('id', 'page', 'pageIndex', 'locationLabel', 'findingType', 'verdictLabel',
                  'quote', 'rationale', 'evidence')
VERIFY_FIELDS = ('status', 'computed', 'reported', 'note', 'reason')
VALID_KEY_KINDS = frozenset({'synthetic-complete', 'natural-partial'})

RULES = """당신은 논문 결함 찾기 과제의 채점자입니다. 공식 결함(defects)마다 BLUE 지적(findings)이 그 결함을 찾아냈는지 판정하세요.

채점 규칙:
1. 각 결함의 hitCriteria/partialCriteria를 최우선 기준으로 사용합니다. 둘이 비어 있으면 before/after/quote, detectionCue, rationale로 적중·부분 적중을 판정합니다.
2. detected: 같은 위치·대상을 짚고 결함의 핵심 원인을 정확히 설명했습니다. 한영 표현 차이나 유형 태그(findingType) 차이는 partialCriteria에 명시되지 않은 한 감점하지 않습니다.
3. partial: 같은 위치·대상을 짚었거나 partialCriteria에 해당하지만 핵심 원인이 불명확하거나 부분적입니다.
4. missed: 해당 결함을 다룬 BLUE 지적이 없습니다.
5. verdictLabel이 "확인필요"인 지적도 결함을 정확히 짚으면 매칭하되, reason에 "확인필요로 보고"를 명시합니다.
6. 여러 BLUE 지적이 같은 결함 1건을 가리키면 matchedFindingIds에 모두 포함합니다.
7. 공식 결함에 매칭되지 않은 BLUE 지적 중 excludedOriginalIssues와 일치하는 항목은 excludedMatches에 issueId = excludedOriginalIssues[].id로 기록합니다. excludedOriginalIssues가 비어 있으면 excludedMatches는 []입니다.
8. reason은 한국어 1~2문장으로 간결하게 작성합니다.

모든 defectId를 정확히 한 번씩 items에 포함하세요.
"""
RUBRIC_HASH = hashlib.sha256(RULES.encode('utf-8')).hexdigest()[:12]


def _default_backend(cli_socket=None):
    sock = cli_socket or os.environ.get('HOSTED_AI_CLI_SOCKET') or None
    if not sock:
        raise ServiceError('ai_unavailable', 503)
    from cli_broker import CliBrokerBackend
    return CliBrokerBackend(provider='claude-cli', model=GRADE_MODEL,
                            effort=GRADE_EFFORT, timeout_seconds=GRADE_TIMEOUT_SECONDS,
                            max_prompt_chars=400000, socket_path=sock)


def _pick(item, fields):
    return {key: item[key] for key in fields if item.get(key) not in (None, '', [], {})}


def _object(properties):
    return {'type': 'object', 'additionalProperties': False,
            'required': list(properties), 'properties': properties}


def _schema(defect_ids):
    text = {'type': 'string'}
    return _object({
        'items': {'type': 'array', 'items': _object({
            'defectId': {'type': 'string', 'enum': defect_ids},
            'verdict': {'type': 'string', 'enum': ['detected', 'partial', 'missed']},
            'matchedFindingIds': {'type': 'array', 'items': text},
            'reason': text})},
        'excludedMatches': {'type': 'array', 'items': _object({
            'findingId': text, 'issueId': text, 'reason': text})},
    })


def _is_dict_list(items, *, allow_empty=True):
    return isinstance(items, list) and (allow_empty or bool(items)) and all(isinstance(x, dict) for x in items)


def _validate_key_kind(answer_key):
    kind = answer_key.get('keyKind')
    if kind is not None and not (isinstance(kind, str) and kind in VALID_KEY_KINDS):
        raise ServiceError('invalid_request', 400)


def _validate_inputs(answer_key, findings):
    defects = answer_key.get('defects') if isinstance(answer_key, dict) else None
    clean = isinstance(answer_key, dict) and answer_key.get('cleanControl') is True
    if not _is_dict_list(defects, allow_empty=clean) or not _is_dict_list(findings):
        raise ServiceError('invalid_request', 400)
    _validate_key_kind(answer_key)
    defect_ids = [item.get('defectId') or item.get('id') for item in defects]
    if not all(isinstance(d_id, str) and d_id for d_id in defect_ids):
        raise ServiceError('invalid_request', 400)
    excluded = [item for item in answer_key.get('excludedOriginalIssues') or [] if isinstance(item, dict)]
    return defects, defect_ids, excluded


def _build_prompt(defects, defect_ids, excluded, findings):
    data = {
        'defects': [{**_pick(item, DEFECT_FIELDS), 'defectId': d_id}
                    for item, d_id in zip(defects, defect_ids)],
        'excludedOriginalIssues': [_pick(item, EXCLUDED_FIELDS) for item in excluded],
        'findings': [_pick(item, FINDING_FIELDS) for item in findings],
    }
    return RULES + '\n' + json.dumps(data, ensure_ascii=False, separators=(',', ':'))


def _format_output(output, defect_ids, findings, excluded):
    by_id = {item['defectId']: item for item in output['items']}
    if len(output['items']) != len(defect_ids) or set(by_id) != set(defect_ids):
        raise ServiceError('ai_unavailable', 503)
    finding_ids = {item.get('id') for item in findings}
    issue_ids = {item.get('id') for item in excluded}
    items, matched = [], set()
    for d_id in defect_ids:
        item = by_id[d_id]
        ids = list(dict.fromkeys(f_id for f_id in item['matchedFindingIds'] if f_id in finding_ids))
        matched.update(ids)
        items.append({'defectId': d_id, 'verdict': item['verdict'], 'matchedFindingIds': ids,
                      'reason': item['reason']})
    excluded_matches = [
        {'findingId': m['findingId'], 'issueId': m['issueId'], 'reason': m['reason']}
        for m in output['excludedMatches']
        if m['findingId'] in finding_ids and m['findingId'] not in matched and m['issueId'] in issue_ids
    ]
    return {'model': GRADE_MODEL, 'items': items, 'excludedMatches': excluded_matches}


def _seeded_findings(findings, seed):
    def order(pair):
        idx, f = pair
        return hashlib.sha256(f'{seed}:{idx}:{f.get("id", "")}'.encode('utf-8')).hexdigest(), idx
    return [f for _, f in sorted(enumerate(findings), key=order)]


def grade_findings(answer_key, findings, *, backend_factory=None, cli_socket=None, seed=None):
    defects, defect_ids, excluded = _validate_inputs(answer_key, findings)
    if not defects:
        return {'model': GRADE_MODEL, 'items': [], 'excludedMatches': [], 'cleanControl': True}
    if not findings:
        return {'model': GRADE_MODEL, 'excludedMatches': [], 'items': [
            {'defectId': d_id, 'verdict': 'missed', 'matchedFindingIds': [],
             'reason': 'BLUE 지적이 없습니다.'} for d_id in defect_ids]}
    if seed is not None:
        findings = _seeded_findings(findings, seed)
    prompt = _build_prompt(defects, defect_ids, excluded, findings)
    backend = backend_factory() if backend_factory is not None else _default_backend(cli_socket)
    result = backend.infer(prompt, _schema(defect_ids))
    if result.get('status') != 'ok':
        code = result.get('error_code')
        if code == 'rate_limited':
            raise ServiceError('rate_limited', 429, retryable=True)
        if code in ('subscription_login_required', 'chatgpt_login_required', 'auth_required'):
            raise ServiceError('auth_required', 503, retryable=False)
        if code == 'permission_denied':
            raise ServiceError('permission_denied', 503, retryable=False)
        if code == 'prompt_limit':
            raise ServiceError('payload_too_large', 413, retryable=False)
        if code in ('invalid_request', 'schema_limit'):
            raise ServiceError('invalid_request', 400, retryable=False)
        raise ServiceError('ai_unavailable', 503, retryable=True)
    return _format_output(result['response'], defect_ids, findings, excluded)


UUID_RE = re.compile(r'[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}', re.I)


def can_score_result(result):
    cov = result.get('coverage') or {}
    rejected = (cov.get('resultCoverage') or {}).get('rejectedItems') or []
    return (isinstance(result.get('findings'), list) and not result.get('partial')
            and (not result.get('status') or result['status'] == 'ok') and cov.get('complete') is not False
            and all(s == 'ok' for s in cov.get('batchStatuses') or [])
            and not any(r.get('code') in ('model_abstain', 'model_refusal') for r in rejected))


def clean_str(value, max_len=None):
    return '' if value is None else str(value).strip()[:max_len]


def _explicit_finding_id(item):
    raw = clean_str(item.get('id'), 80)
    internal = not raw or UUID_RE.fullmatch(raw) or raw.startswith('external-') or re.fullmatch(r'p[0-9]+', raw)
    return clean_str(item.get('reportNumber'), 80) or ('' if internal else raw)


def _resolve_projected_ids(findings):
    used = {f['id'] for f in findings if f['id']}
    k = 1
    for f in findings:
        index = f.pop('rawIndex')
        if f['id']:
            continue
        f['id'] = f'F-{index + 1}'
        while f['id'] in used:
            f['id'] = f'F-{k}'
            k += 1
        used.add(f['id'])
    return findings


def _page_index(src):
    idx, page = src.get('pageIndex'), src.get('page')
    if type(idx) is int and idx >= 0:
        return idx
    if type(page) is int and page >= 1:
        return page - 1
    segment = clean_str(src.get('segmentId'))
    label = src.get('locationLabel') or src.get('label') or ''
    for pattern, text, offset in [(r'^(\d{1,6})\s*(?:쪽|p(?:age)?\.?)?$', clean_str(page), 1),
                                  (r'^ocr-page-(\d{1,6})$', segment, 0),
                                  (r'^(?:p(\d{1,6})-[a-z0-9]|page-(\d{1,6})$)', segment, 1),
                                  (r'(?:PDF\s*p\.?|page|p\.)\s*(\d{1,6})\b|\b(\d{1,6})\s*쪽', label, 1)]:
        match = re.search(pattern, text, re.I | re.ASCII)
        if match and int(match[match.lastindex]) >= offset:
            return int(match[match.lastindex]) - offset


def _evidence(raw):
    for entry in raw if isinstance(raw, list) else [raw]:
        if isinstance(entry, str) and entry.strip():
            yield dict(quote=entry.strip(), relation='')
        if not isinstance(entry, dict):
            continue
        quote = clean_str(entry.get('quote', entry.get('text')))
        relation = clean_str(entry.get('relation', entry.get('reason', entry.get('detail'))))
        relation = relation or ' · '.join(filter(None, (clean_str(entry.get(k)) for k in ('label', 'title', 'doi', 'url'))))
        if quote or relation:
            page = _page_index(entry)
            yield dict(quote=quote, relation=relation, **({} if page is None else {'pageIndex': page}))


def _projected_location(src):
    label = clean_str(src.get('label'), 240)
    location = clean_str(src.get('locationLabel') or src.get('location'), 240)
    return location or ('' if re.fullmatch(r'구간 [0-9]+', label) else label)


def _attach_verify(dst, src):
    if isinstance(src.get('codeVerification'), dict):
        dst['codeVerification'] = _pick(src['codeVerification'], VERIFY_FIELDS)
    if isinstance(src.get('quoteStatus'), str) and src['quoteStatus'].strip():
        dst['quoteStatus'] = src['quoteStatus'].strip()


def project_hosted_findings(raw_findings, *, include_verify=False):
    findings = []
    for index, item in enumerate(raw_findings):
        src = item if isinstance(item, dict) else dict(rationale=item)
        verdict = clean_str(src.get('verdictLabel') or src.get('verdict'), 80)
        if verdict == '맞음' or clean_str(src.get('status') or src.get('state'), 40).lower() == 'rejected':
            continue
        findings.append(dict(id=_explicit_finding_id(src), rawIndex=index, page=src.get('page'), pageIndex=_page_index(src),
            locationLabel=_projected_location(src), verdictLabel=verdict,
            findingType=clean_str(src.get('findingType') or src.get('defectFamily') or src.get('type'), 120),
            quote=clean_str(src.get('quote') or src.get('sourceQuote')), evidence=list(_evidence(src.get('evidence'))),
            rationale=clean_str(src.get('rationale') or src.get('summary') or src.get('message'))))
        if include_verify:
            _attach_verify(findings[-1], src)
    return _resolve_projected_ids(findings)


def _recall(verdicts):
    total, detected, partial = len(verdicts), verdicts.count('detected'), verdicts.count('partial')
    score = detected + 0.5 * partial
    return dict(T=total, detected=detected, partial=partial, missed=total - detected - partial,
                weightedScore=score, strictRecall=detected / total if total else None,
                weightedRecall=score / total if total else None)


def _clean_control_metrics(findings):
    return dict(**_recall([]), findingCount=len(findings), matchedCount=0, excludedCount=0, contradiction=False,
                effectivePrecision=None, unmatched=len(findings), incomplete=False, cleanControl=True,
                cleanFlagCount=len(findings), byType={})


def _finding_ids(findings):
    return {f['id'] for f in findings if isinstance(f.get('id'), str) and f['id']}


def _apply_key_kind(metrics, answer_key):
    kind = answer_key.get('keyKind')
    if kind == 'natural-partial':  # the key lists only some real defects, so unmatched findings are not false alarms
        metrics.update(effectivePrecision=None, unmatched=None)
    if kind is not None:
        metrics['keyKind'] = kind
    return metrics


def compute_run_metrics(grade_findings, answer_key, grading):
    findings = _finding_ids(grade_findings)
    if answer_key.get('cleanControl') is True and not answer_key.get('defects'):
        return _clean_control_metrics(findings)
    matched, verdicts, graded, contradiction = set(), {}, set(), False
    for item in grading.get('items') or []:
        ids = findings.intersection(item.get('matchedFindingIds') or [])
        matched.update(ids)
        contradiction |= item.get('verdict') == 'missed' and bool(ids)
        verdicts[item['defectId']] = item.get('verdict')
        if item.get('verdict') in ('detected', 'partial', 'missed'):
            graded.add(item['defectId'])
    excluded = findings.intersection(m.get('findingId') for m in grading.get('excludedMatches') or []) - matched
    denom = len(findings) - len(excluded)
    metrics = dict(**_defect_metrics(answer_key, verdicts, graded), findingCount=len(findings), matchedCount=len(matched),
                   excludedCount=len(excluded), contradiction=contradiction,
                   effectivePrecision=len(matched) / denom if denom and not contradiction else None,
                   unmatched=None if contradiction else denom - len(matched))
    return _apply_key_kind(metrics, answer_key)


def _defect_metrics(answer_key, verdicts, graded):
    keys, groups = [], {}
    for defect in answer_key.get('defects') or []:
        keys.append(defect.get('defectId') or defect.get('id'))
        if kind := clean_str(defect.get('findingType'), 32):
            groups.setdefault(kind, []).append(verdicts.get(keys[-1]))
    by_type = {k: {**{f: r[f] for f in ('detected', 'partial', 'weightedScore')}, 'n': r['T']}
               for k, v in groups.items() for r in (_recall(v),)}
    return dict(**_recall([verdicts.get(k) for k in keys]), incomplete=not keys or not graded.issuperset(keys), byType=by_type)


def _source_findings(source):
    if source is None:
        raise ServiceError('job_not_found', 404)
    live = source['kind'] == 'live'
    if not (can_score_result(source['result']) if live else source['scoreable']):
        raise ServiceError('not_scoreable', 422)
    return project_hosted_findings(source['result']['findings']) if live else source['findings']


def _key_version(answer_key):
    version = answer_key.get('keyVersion')
    valid = isinstance(version, str) and re.fullmatch(r'[A-Za-z0-9._:-]{1,32}', version)
    return {'keyVersion': version} if valid else {}


def grade_archived_job(store, answer_key, *, job_id, file_hash, caller_owner_id=None, backend_factory=None,
                       cli_socket=None, allow_regrade=False):
    owners = {caller_owner_id, 'pub:open'} if caller_owner_id else None
    projected = _source_findings(store.get_grade_source(job_id, file_hash, allowed_owners=owners))
    grading = grade_findings(answer_key, projected, backend_factory=backend_factory, cli_socket=cli_socket,
                             seed=f'{file_hash}:{job_id}')
    metrics = {**compute_run_metrics(projected, answer_key, grading), 'judgeModel': grading['model'],
               'rubricHash': RUBRIC_HASH, **_key_version(answer_key)}
    store.record_archive_grade(job_id, file_hash, metrics, allow_regrade=allow_regrade)
    return grading
