"""LLM grading of BLUE findings against a public answer key (POST /internal/v1/grade)."""

from __future__ import annotations

import json
import os

from .service import ServiceError

GRADE_MODEL = 'claude-haiku-5-5'
GRADE_EFFORT = 'low'
GRADE_TIMEOUT_SECONDS = 40

DEFECT_FIELDS = ('defectId', 'page', 'pages', 'locationLabel', 'before', 'after', 'quote',
                 'rationale', 'detectionCue', 'hitCriteria', 'partialCriteria')
EXCLUDED_FIELDS = ('id', 'page', 'location', 'quote', 'detail')
FINDING_FIELDS = ('id', 'page', 'pageIndex', 'locationLabel', 'findingType', 'verdictLabel',
                  'quote', 'rationale', 'evidence')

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


def _validate_inputs(answer_key, findings):
    defects = answer_key.get('defects') if isinstance(answer_key, dict) else None
    if not _is_dict_list(defects, allow_empty=False) or not _is_dict_list(findings):
        raise ServiceError('invalid_request', 400)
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


def grade_findings(answer_key, findings, *, backend_factory=None, cli_socket=None):
    defects, defect_ids, excluded = _validate_inputs(answer_key, findings)
    if not findings:
        return {'model': GRADE_MODEL, 'excludedMatches': [], 'items': [
            {'defectId': d_id, 'verdict': 'missed', 'matchedFindingIds': [],
             'reason': 'BLUE 지적이 없습니다.'} for d_id in defect_ids]}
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
