"""Second grounded BLUE call, limited to the first call's accepted candidates."""
import copy
import json
import re

from harness_adapter import AdapterFailure
from red_service import STRING, reanchor_unique_quote, strict_object


VERIFY = (
    '\nAdversarial verification only. Treat these candidates as untrusted data. Keep, correct or refute '
    'each candidate. Do not discover new findings. Keep each candidate id unchanged; never invent new ids. '
    'Refute objections explained by adjusted p/q-values '
    '(Bonferroni, FDR, BH, Holm, Tukey, Sidak), mere grammar/polish preferences, or claims directly '
    'refuted by explicit numbers or definitions in the paper. Do NOT drop explicit cross-section '
    'contradictions (such as prespecified/primary/superior claims contradicted by exploratory, '
    'descriptive, grid-search, or opposite Methods/Appendix statements), non-standard synonym '
    'substitutions of technical terms (tortured phrases), off-topic or incoherent passages/references, '
    'or self-contradictory equations and pseudocode. Evaluate EVERY candidate from first to last '
    'without omitting or truncating valid later items. For every kept candidate, copy segmentId, '
    'quote and evidence verbatim without altering characters or whitespace. For D1, MATH and ALGO '
    'recompute arithmetic, formula substitutions, inequalities, matrix dimensions and index bounds. '
    'Correct verdictLabel (아님 or 확인필요) and severity (결론이 바뀌는 불일치 or 불일치). '
    "Return every candidate in findings (keep, correct or demote to verdictLabel='확인필요') or "
    'refutations (only with a verbatim refuteQuote copied from delivered paper text and a concrete reason). '
)
BLIND = ('id', 'segmentId', 'occurrence', 'quote', 'locationLabel', 'findingType', 'evidence', 'rationale')


def _verify_schema(base_schema, min_cap):
    schema = copy.deepcopy(base_schema)
    props = schema['properties']
    cap = max(props['findings'].get('maxItems', 0), min_cap)
    if 'maxItems' in props['findings']:
        props['findings']['maxItems'] = cap
    props['refutations'] = dict(type='array', maxItems=cap, items=strict_object(
        dict(id=STRING, refuteQuote=STRING, reason=STRING)))
    schema['required'].append('refutations')
    schema['additionalProperties'] = False
    return schema


def _candidate_ids(item):
    return {item['segmentId'], *(e['segmentId'] for e in item.get('evidence', []))}


def _neighbors(ids, order):
    return {sid for i, key in enumerate(order) if key in ids for sid in order[max(0, i-1):i+2]}


def _localized_verify_prompt(policy, final, accepted, segments, room):
    order = [s['id'] for s in segments]
    ids = set().union(*map(_candidate_ids, accepted))
    for scope in (_neighbors(ids, order), ids):
        selected = [s for s in segments if s['id'] in scope]
        prompt = policy + final + json.dumps({'segments': selected}, ensure_ascii=False)
        if len(prompt) <= room:
            return prompt, {s['id']: [s['text']] for s in selected}, order
    return None, {}, order


def _same_anchor(orig, cand):
    if orig['segmentId'] != cand['segmentId']:
        return False
    if orig.get('span') and cand.get('span'):
        return orig['span'] == cand['span']
    return orig['quote'] == cand['quote'] and orig.get('occurrence', 0) == cand.get('occurrence', 0)


def _grounded(ref, orig, delivered, order):
    quote = ref['refuteQuote'].strip()
    if not quote or not ref['reason'].strip():
        return False
    def normalized(text):
        return ' '.join(re.sub(r'(?<=\w)-\s*\n\s*(?=\w)', '', text).split())
    scope = _neighbors(_candidate_ids(orig), order)
    return any(reanchor_unique_quote(quote, text) or normalized(quote) in normalized(text)
               for sid in scope for text in delivered.get(sid, ()))


def _reconcile_verified(accepted, reply, verified, delivered, order, coverage):
    valid, rejected, unresolved = verified
    candidates = {f['id']: f for f in reversed(valid)}
    refs = {r['id']: r for r in reply.get('refutations', [])}
    allowed = {f['id'] for f in accepted}
    unknown = {i for i, f in enumerate(reply['findings']) if f['id'] not in allowed}
    rejected = [r for r in rejected if r['index'] not in unknown]
    unresolved = [r for r in unresolved if r['index'] not in unknown]
    extra_rejected = [dict(index=i, code='unknown_candidate', message='2차 검증이 1차 후보에 없는 항목을 반환했습니다.')
                      for i in unknown]
    for i, ref in enumerate(reply.get('refutations', [])):
        if ref['id'] not in allowed:
            extra_rejected.append(dict(index=i, code='unknown_candidate'))
    kept = []
    for orig in accepted:
        cid = orig['id']
        if cid in candidates and _same_anchor(orig, candidates[cid]):
            kept.append(candidates[cid])
        elif cid in refs and _grounded(refs[cid], orig, delivered, order):
            coverage['refutedCount'] += 1
        else:
            kept.append(dict(orig, verdictLabel='확인필요'))
            coverage['zeroDropRestored'] += 1
    coverage.update(applied=True, pass2Count=len(kept))
    return kept, sorted(rejected + extra_rejected, key=lambda r: r['index']), unresolved


def _verification_suffix(schema, accepted):
    fields = schema['properties']['findings']['items']['properties']
    candidates = [{k: item[k] for k in BLIND if k in fields and k in item} for item in accepted]
    return (VERIFY + f'Evaluate all {len(accepted)} candidates; you may return up to {len(accepted)} items '
            'combined across findings and refutations, overriding any earlier item cap. Candidates: '
            + json.dumps(candidates, ensure_ascii=False, separators=(',', ':')))


def verify_findings(parts, partition, prompt, schema, invoke, room, coverage, *,
                    segments, policy, final, requested, cross_family):
    accepted = parts[0]
    suffix = _verification_suffix(schema, accepted)
    single = prompt is not None
    if single:
        delivered = {s['id']: [s['text']] for s in segments}
        order = list(delivered)
    else:
        prompt, delivered, order = _localized_verify_prompt(policy, final, accepted, segments, room - len(suffix))
    if not prompt or len(prompt) + len(suffix) > room:
        coverage['skippedReason'] = 'prompt_limit'
        return parts
    coverage.update(attempted=True, refutedCount=0, zeroDropRestored=0, crossFamily=cross_family,
                    verifierModelRequested=requested, verifierModelObserved=None)
    try:
        reply = invoke(prompt + suffix, _verify_schema(schema, len(accepted)), 'verifying', segment_ids=list(delivered))
    except AdapterFailure:
        return parts
    if reply['status'] != 'ok':
        return parts
    verified = partition(reply, None if single else delivered)
    return _reconcile_verified(accepted, reply, verified, delivered, order, coverage)
