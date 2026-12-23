"""Parallel hosted BLUE specialists and one blind adjudication of their union."""
from collections import Counter, defaultdict
from concurrent.futures import ThreadPoolExecutor
from copy import deepcopy
from functools import partial
from threading import Lock

import blue_service as blue
import harness
from harness_adapter import AdapterFailure
from . import grade_service
from .config import provider_for_model
from .service import _agy_verifier, _usage

ROLES = ('numeric_math', 'method_logic', 'visual_citation')
FOCUS = {
    'numeric_math': 'D1 · MATH · ALGO: tables, arithmetic, ratios, p-values, confusion matrices, equations, pseudocode and complexity.',
    'method_logic': 'D3 · OMISSION · D4(text/protocol) · TERM · D5 · D6: methodology, spin, missing denominators, attrition, controls, dispersion, cross-section contradictions and tortured phrases.',
    'visual_citation': 'D4(figure/chart-text) · D2(citation/reference/retraction/trial registry).',
}
VISUAL = ('anthropic', 'openai')


def _choices(models, efforts, base_effort):
    effort = 'high' if 'high' in efforts else base_effort
    return {provider_for_model(m): _agy_verifier(m, efforts) if provider_for_model(m) == 'agy-cli'
            else dict(model=m, effort=effort) for m in reversed(models)}


def select_team_models(available_models, efforts, *, need_visual, has_cli_socket, base_model, base_effort):
    options = _choices(available_models, efforts, base_effort) if has_cli_socket else {}
    def pick(*families, fallback=base_model):
        return next((options[k] for k in families if options.get(k)), dict(model=fallback, effort=base_effort))
    numeric = pick('openai', 'anthropic', 'agy-cli')
    visual = sorted(VISUAL, key=lambda k: k == provider_for_model(numeric['model']))
    return dict(numeric_math=numeric, method_logic=pick('anthropic', 'agy-cli', 'openai'),
                visual_citation=pick(*visual, fallback=None) if need_visual and has_cli_socket else pick('agy-cli', *VISUAL))


def select_team_verifier(available_models, efforts, *, majority_family, base_model, base_effort, need_visual, has_cli_socket):
    options = _choices(available_models, efforts, base_effort) if has_cli_socket else {}
    for family in VISUAL if need_visual else (*VISUAL, 'agy-cli'):
        if family != majority_family and options.get(family):
            return options[family]['model'], options[family]['effort'], True
    return base_model, base_effort, False


def _role_envelope(data, role, model, effort, max_calls):
    item = deepcopy(data)
    h = item['harness']
    h.update(instructions=f"Focus ({role}): {FOCUS[role]}\n" + h['instructions'],
             adapter=dict(type='hosted', model=model, effort=effort))
    item['maxCalls'] = h['maxCalls'] = max_calls
    item.pop('harnessCanonical', None)
    return item


def _plan_team_or_fallback(data, picks, budget):
    roles = {}
    try:
        for role in ROLES:
            if picks[role]['model'] is None:
                return {}, 'plan_unavailable'
            item = _role_envelope(data, role, **picks[role], max_calls=budget)
            required = blue._plan_review(item, two_pass=False)[2]
            item['maxCalls'] = item['harness']['maxCalls'] = required
            roles[role] = item
    except ValueError:
        return {}, 'plan_unavailable'
    total = sum(d['maxCalls'] for d in roles.values())
    return roles, 'budget_insufficient' if total > budget else None


def _same_location(a, b):
    if a['segmentId'] != b['segmentId']:
        return False
    if a.get('span') and b.get('span'):
        return min(a['span'][1], b['span'][1]) > max(a['span'][0], b['span'][0])
    if a.get('occurrence', 0) != b.get('occurrence', 0):
        return False
    x, y = sorted((a['quote'], b['quote']), key=len)
    left, right = set(x.split()), set(y.split())
    return (len(x) >= 8 and x in y) or len(left & right) >= .6 * len(left | right)


def _cluster_union_findings(by_role, segments):
    order = {s['id']: i for i, s in enumerate(segments)}
    groups = defaultdict(list)
    for role in ROLES:
        for f in by_role[role]:
            bucket = groups[f['segmentId']]
            for group in bucket:
                if role not in group and all(_same_location(f, g) and blue._same_claim(f, g) for g in group.values()):
                    group[role] = f
                    break
            else:
                bucket.append({role: f})
    def rank(pair):
        f = pair[1]
        return f.get('verdictLabel') == '아님', len(f['rationale'])
    def position(pair):
        role, f = pair
        return order[f['segmentId']], (f.get('span') or [0])[0], ROLES.index(role)
    winners = sorted((max(g.items(), key=rank) for bucket in groups.values() for g in bucket), key=position)
    return [dict(f, id=f't{i}') for i, (_, f) in enumerate(winners, 1)]


class _TeamAccumulator:
    def __init__(self, progress, required, cancelled):
        self.lock, self.progress, self.required, self.cancelled = Lock(), progress, required, cancelled
        self.role_completed, self.tail_calls = Counter(), 0
        self.usage, self.models, self.ids = Counter(), set(), {}

    @property
    def calls(self):
        return sum(self.role_completed.values()) + self.tail_calls

    @property
    def request_id(self):
        return next((self.ids[k] for k in ('tail', *reversed(ROLES)) if k in self.ids), None)

    def report(self, phase):
        self.progress(dict(completedCalls=self.calls, requiredCalls=self.required, phase=phase))

    def add_result(self, result, role='tail'):
        with self.lock:
            self.usage.update(_usage(result) or {})
            if isinstance(result.get('provider_model'), str):
                self.models.add(result['provider_model'])
            if isinstance(result.get('request_id'), str):
                self.ids[role] = result['request_id']

    def check(self, message=None):
        if message is not None or self.cancelled.is_set():
            raise blue.ReviewCancelled(message or 'BLUE 취소됨. 결과 폐기', self.usage, self.request_id, self.models)

    def review(self, role, item, options):
        started = 0
        def progress(event):
            nonlocal started
            with self.lock:
                self.role_completed[role] = max(self.role_completed[role], event['completedCalls'])
                self.report(event['phase'])
                started = event['completedCalls'] + int(event['phase'] != 'reread')
        try:
            return blue.run_review(item, progress, self.cancelled, two_pass=False, code_verify=False,
                                   on_model_result=partial(self.add_result, role=role), **options)
        finally:
            with self.lock:
                self.role_completed[role] = started
                self.report('reviewing')


def _parallel(roles, acc, options):
    results, message = {}, None
    with ThreadPoolExecutor(max_workers=3) as pool:
        jobs = {r: pool.submit(acc.review, r, roles[r], options(r)) for r in ROLES}
        for role, job in jobs.items():
            try:
                results[role] = job.result()
            except blue.ReviewCancelled as error:
                message = str(error)
                with acc.lock:
                    acc.models.update(error.models)
            except (AdapterFailure, ValueError) as error:
                failure = error
    acc.check(message)
    if not results:
        failure.usage, failure.request_id = acc.usage, acc.request_id
        raise failure
    return results


def _tail(data, parts, picks, selection, acc, budget, factories, visual, coverage, code_verify, code_verifier,
          refuted_out=None):
    limits = blue.review_limits.for_data(data)
    segments, room = data['segments'], limits['blue_max_prompt']
    verify = coverage['verifyPass'] = dict(attempted=False, applied=False, pass1Count=len(parts[0]), pass2Count=0)
    def invoke(model, effort, prompt, call_schema, phase, segment_ids=None):
        acc.check()
        target = dict(data['harness'], adapter=dict(type='hosted', model=model, effort=effort))
        opts = blue._blue_backend_limits(limits, target, acc.cancelled, factories['cli_socket'])
        engine = harness.backend(dict(data, harness=target, harnessCanonical=None), 'blue', 1,
                                 limits=opts, default_factory=factories.get('backend_factory'),
                                 **{k: v for k, v in factories.items() if k != 'backend_factory'})
        images = ()
        if segment_ids and visual and provider_for_model(model) in VISUAL:
            images, suffix, _ = blue._supplement(visual['visual_images'], visual['visual_labels'], segment_ids, room - len(prompt))
            prompt += suffix
        acc.report(phase)
        acc.tail_calls += 1
        def observe(result):
            acc.add_result(result)
            if segment_ids:
                verify['verifierModelObserved'] = result.get('provider_model')
        try:
            return blue._invoke_blue_call(engine, prompt, call_schema, images, None, acc.cancelled, limits, observe)
        except blue.ReviewCancelled as error:
            acc.add_result(dict(usage=error.usage, request_id=error.request_id))
            acc.models.update(error.models)
            acc.check(str(error))
        finally:
            acc.check()
    def skip():
        return blue._skip_reason('ok', parts[0], acc.calls >= budget)
    if code_verify:
        numeric = picks['numeric_math']
        code_call = partial(invoke, numeric['model'], numeric['effort'])
        coverage['codeVerify'] = blue._verify_code(parts[0], segments, code_call, room, code_verifier,
                                                   skip(), acc.cancelled, acc.check)
    if reason := skip():
        verify['skippedReason'] = reason
        return parts
    majority = Counter(provider_for_model(p['model']) for p in picks.values()).most_common(1)[0][0]
    model, effort, cross = select_team_verifier(**selection, majority_family=majority)
    occ = data.get('allowOccurrenceTargeting') is True
    policy, _ = blue._blue_policy(data['harness'], blue.paper_context(data))
    return blue._adjudicate(parts, segments, occ, limits, None, blue.result_schema(limits, occ),
                            partial(invoke, model, effort), room, verify, policy=policy,
                            final=blue._blue_final_instruction(limits), requested=model, cross_family=cross,
                            refuted_out=refuted_out)


def _combine(data, results, picks, acc, tail):
    failed = [r for r in ROLES if r not in results or not grade_service.can_score_result(results[r])]
    by_role = {r: results[r]['findings'] if r in results else [] for r in ROLES}
    counts = {r: len(items) for r, items in by_role.items()}
    statuses = [s for res in results.values() for s in res['coverage'].get('batchStatuses', [res['status']])]
    def collect(key):
        return [f for res in results.values() for f in res['coverage']['resultCoverage'][key]]
    parts = _cluster_union_findings(by_role, data['segments']), collect('rejectedItems'), collect('unresolvedItems')
    coverage = dict(complete=not failed, batchStatuses=statuses)
    if 'visual_citation' in results and 'visual' in results['visual_citation']['coverage']:
        coverage['visual'] = results['visual_citation']['coverage']['visual']
    refuted = []
    findings, rejected, unresolved = tail(parts, coverage=coverage, refuted_out=refuted)
    status, model_status, _ = blue._hosted_batch_outcome(statuses, findings, rejected, unresolved, not failed)
    if failed and model_status != 'refusal':
        model_status = 'abstain'
    coverage.update(calls=acc.calls, requiredCalls=acc.calls, resultCoverage=dict(
        accepted=len(findings), rejected=len(rejected), unresolved=len(unresolved), modelStatus=model_status,
        rejectedItems=rejected, unresolvedItems=unresolved))
    coverage['teamUp'] = dict(requested=True, applied=True, heterogeneous=len({p['model'] for p in picks.values()}) > 1,
                              modelsByRole=picks, byRoleCounts=counts, rawUnionCount=sum(counts.values()),
                              clusteredCount=len(parts[0]), finalCount=len(findings), degraded=bool(failed), failedRoles=failed)
    h, digest = harness.resolve(data, 'blue')
    provider = dict(id=harness.selection(h)['provider'], models=sorted(acc.models), requestId=acc.request_id)
    acc.required = acc.calls
    acc.report('finalizing')
    result = dict(schema=blue.VERSION, revision=data['revision'], sourceHash=data['sourceHash'], status=status,
                  findings=findings, usage=acc.usage, provider=provider, coverage=coverage, isolation=blue.ISOLATION,
                  harness=h, harnessHash=digest, model=harness.model_label(h), **harness.record(h))
    if refuted and coverage['verifyPass']['applied']:
        result['refutedCandidates'] = list(refuted)
    return result


def run_team_review(data, progress, cancelled, *, available_models, efforts, cli_socket=None, backend_factory=None,
                    sensor_advisory=None, specialist_advisory=None, visual_images=None, visual_labels=(),
                    two_pass=False, code_verify=False, code_verifier=None):
    base = harness.selection(data['harness'])
    budget = min(data['maxCalls'], data['harness']['maxCalls'])
    selection = dict(available_models=available_models, efforts=efforts, has_cli_socket=cli_socket is not None,
                     base_model=base['model'], base_effort=base['effort'], need_visual=bool(visual_images))
    picks = select_team_models(**selection)
    roles, reason = _plan_team_or_fallback(data, picks, budget)
    factories = dict(cli_socket=cli_socket)
    if cli_socket is None and backend_factory is not None:
        factories.update(dict.fromkeys(('backend_factory', 'hosted_factory', 'openai_factory', 'agy_factory'), backend_factory))
    visual = dict(visual_images=visual_images, visual_labels=visual_labels) if visual_images else {}
    if reason:
        strip = visual_images and provider_for_model(base['model']) not in VISUAL
        result = blue.run_review(data, progress, cancelled, **factories, sensor_advisory=sensor_advisory,
                                 code_verify=code_verify, code_verifier=code_verifier, two_pass=two_pass,
                                 **(dict(visual_images=None, visual_labels=()) if strip else visual))
        if strip:
            result['coverage']['visual'] = dict(requested=True, attached=0, skippedReason='provider_text_only')
        result['coverage']['teamUp'] = dict(requested=True, applied=False, skippedReason=reason, budget=budget)
        return result
    def options(role):
        advisory = (lambda cap: specialist_advisory(cap, role)) if specialist_advisory else sensor_advisory
        return dict(factories, sensor_advisory=advisory, **(visual if role == 'visual_citation' else {}))
    total = sum(d['maxCalls'] for d in roles.values()) + 1 + int(code_verify)
    acc = _TeamAccumulator(progress, min(total, budget), cancelled)
    results = _parallel(roles, acc, options)
    tail = partial(_tail, data, picks=picks, selection=selection, acc=acc, budget=budget, factories=factories,
                   visual=visual, code_verify=code_verify, code_verifier=code_verifier)
    return _combine(data, results, picks, acc, tail)
