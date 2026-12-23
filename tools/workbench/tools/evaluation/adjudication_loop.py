"""Weekly stratified adjudication of BLUE findings, kept in a paper-level ledger.

cluster -> sample-weekly -> (a person judges the packet) -> estimate-precision
and apply-verdicts -> export-key / match-known-traps. combine-precision pools
several weeks of estimates.

Only a person's verdict enters the ledger. Model agreement decides which
clusters get looked at, never what they are. The packet is blind; strata,
inclusion probabilities and sentinel answers live in the operator's sidecar.
"""
from __future__ import annotations

import argparse
from collections import Counter
from datetime import datetime, timezone
from decimal import Decimal
import hashlib
import json
import math
from pathlib import Path
import random
import re
import sys

_EVAL_DIR = Path(__file__).resolve().parent
if str(_EVAL_DIR) not in sys.path:
    sys.path.insert(0, str(_EVAL_DIR))

import adjudication_swap as swap  # noqa: E402
import blue_ensemble  # noqa: E402

CLUSTERS_SCHEMA = 'falsify.adjudication-clusters.v1'
META_SCHEMA = 'falsify.adjudication-sampling-meta.v1'
LEDGER_SCHEMA = 'falsify.adjudication-ledger.v1'
ESTIMATE_SCHEMA = 'falsify.adjudication-precision.v1'
COMBINED_SCHEMA = 'falsify.adjudication-precision-combined.v1'
KEY_SCHEMA = 'falsify.natural-partial-key.v1'
STRATA = ('high_consensus', 'contested', 'rank_decider')
REAL, SPIN, GOLD, FALSE_POSITIVE = swap.CATEGORY_IDS
_NOT_DECIDED = frozenset({None, '', swap.ABSTAIN, swap.UNRESOLVED})
AUTO_REFUTED = 'auto_refuted_candidate'
JEFFREYS_DRAWS = 4000
_Z95 = 1.959964


# --- claim signature -------------------------------------------------------

def _patterns(**sources) -> dict:
    return {name: re.compile(source, re.IGNORECASE) for name, source in sources.items()}


# First match wins. Letter lookarounds instead of \b, because a Korean particle may follow: "p값", "N이".
_METRICS = _patterns(
    p_value=r'(?<![a-z])p(?![a-z])(?!\.\s*\d)|유의\s*확률',
    sample_size=r'(?<![a-z])n(?![a-z])|sample size|denominator|분모|표본',
    percentage=r'%|percent|퍼센트|백분율',
    total_sum=r'(?<![a-z])(?:sub)?(?:total|sum)s?(?![a-z])|합계|총합|총계',
    ci=r'(?<![a-z])ci(?![a-z])|confidence interval|신뢰\s*구간',
    ratio=r'(?<![a-z])(?:ratio|hr|rr)(?![a-z])|(?-i:(?<![A-Za-z])OR(?![A-Za-z]))|비율|오즈비|위험비',
    citation=r'citation|(?<![a-z])cit(?:e|es|ed|ing)(?![a-z])|(?<![a-z])ref(?:erence)?s?\.?\s*\[?\d|참고\s*문헌|인용',
)
_POLARITIES = _patterns(
    higher=r'(?<![a-z])(?:higher|larger|greater|exceed|overstat|overestimat|inflat|too (?:high|large|many)|increas)'
           r'|높|더 큰|크다|크게|과대|초과|많|증가',
    lower=r'(?<![a-z])(?:lower|smaller|less|fewer|understat|underestimat|too (?:low|small|few)|decreas)'
          r'|낮|더 작은|작다|작게|과소|미만|적다|적게|감소',
    missing=r'missing|omit|absent|not reported|누락|빠[졌진짐]|미기재',
    mismatch=r'mismatch|inconsisten|(?:does not|do not|doesn.t|don.t) match|differ|contradict|불일치|모순|맞지|다르',
)
# "Table 2" and the 95 of "95% CI" say where or how, not which number is disputed.
_NOT_A_VALUE = re.compile(
    r'(?<![a-z가-힣])(?:tables?|fig(?:ure)?s?|sections?|pages?|eq(?:uation)?s?|표|그림)\.?\s*\d+(?:\.\d+)*'
    r'|\d+(?:\.\d+)?\s*%\s*(?=ci(?![a-z])|confidence|신뢰)', re.IGNORECASE)
_NUMBER = re.compile(r'(?<![A-Za-z0-9.])(?:\d+(?:,\d{3})*(?:\.\d+)?|\.\d+)')


def _polarity(text: str) -> str:
    found = [name for name, pattern in _POLARITIES.items() if pattern.search(text)]
    if 'higher' in found and 'lower' in found:
        found = found[2:]  # names both directions, so it takes neither
    return next(iter(found), '')


def _claim_sig(defect_type, claim) -> tuple:
    """(norm_family, target_metric, numeric_entities, polarity): what an allegation is about."""
    text = _NOT_A_VALUE.sub(' ', claim or '')
    numbers = dict.fromkeys(f"{Decimal(token.replace(',', '')).normalize():f}" for token in _NUMBER.findall(text))
    metric = next((name for name, pattern in _METRICS.items() if pattern.search(text)), 'other')
    return (blue_ensemble._norm_quote(defect_type or ''), metric, tuple(sorted(list(numbers)[:6])), _polarity(text))


def _claims_compatible(sig_a: tuple, sig_b: tuple) -> bool:
    """False only when both sides state something and the statements conflict."""
    (family_a, metric_a, numbers_a, polarity_a), (family_b, metric_b, numbers_b, polarity_b) = sig_a, sig_b
    if family_a and family_b and family_a != family_b:
        return False
    if 'other' not in (metric_a, metric_b) and metric_a != metric_b:
        return False
    if numbers_a and numbers_b and not set(numbers_a) & set(numbers_b):
        return False
    return {polarity_a, polarity_b} != {'higher', 'lower'}


# --- cluster ---------------------------------------------------------------

def _page_index(finding: dict):
    page_index = finding.get('pageIndex')
    if type(page_index) is int and page_index >= 0:
        return page_index
    page = finding.get('page')
    if type(page) is int and page >= 1:
        return page - 1
    return None


def _family(run: dict, run_id: str, finding: dict) -> str:
    name = finding.get('modelFamily') or run.get('modelFamily') or run.get('model') or run_id
    return str(name).strip().lower()


def _member(run: dict, run_id: str, finding: dict) -> dict:
    """What blue_ensemble._observation drops, taken from the finding, then its run."""
    claim, defect_type = swap._annotation(finding)
    provenance = finding.get('provenance') or run.get('provenance')
    refutation = finding.get('refutation')
    return {
        'runId': run_id,
        'originalFindingId': swap._blue_finding_id(finding),
        'modelFamily': _family(run, run_id, finding),
        'provenance': 'sensor' if provenance == 'sensor' else 'model',
        'codeVerification': finding.get('codeVerification'),
        'quoteStatus': finding.get('quoteStatus'),
        'isChampion': bool(finding.get('isChampion', run.get('isChampion'))),
        'isChallenger': bool(finding.get('isChallenger', run.get('isChallenger'))),
        'autoRefuted': isinstance(refutation, dict) and refutation.get('status') == AUTO_REFUTED,
        'locationLabel': blue_ensemble._text_field(finding, 'locationLabel'),
        'defectType': defect_type,
        'claim': claim,
    }


def _sanitized(finding: dict) -> dict:
    """F-1 in one run is unrelated to F-1 in another, so no id reaches _same_unit."""
    kept = {key: value for key, value in finding.items() if key not in swap.BLUE_ID_FIELDS}
    kept['pageIndex'] = _page_index(finding)
    return kept


def _run_ids(runs: list[dict]) -> list[str]:
    return [str(run.get('runId') or f'run-{index + 1}') for index, run in enumerate(runs)]


def _refuted_only(run: dict) -> list[dict]:
    """refutedCandidates whose id is not already among the run's live findings."""
    seen = {swap._blue_finding_id(row) for row in blue_ensemble._findings_of(run)} - {''}
    rows = []
    for row in run.get('refutedCandidates') or []:
        finding_id = row.get('originalFindingId') or swap._blue_finding_id(row)
        if finding_id in seen:
            continue
        if finding_id:
            seen.add(finding_id)
        rows.append({**row, 'findingId': finding_id, 'refutation': {'status': AUTO_REFUTED}})
    return rows


def _observe(runs: list[dict], include_refuted: bool = False) -> list[dict]:
    """blue_ensemble observations, each with its member row under 'meta' and claim signature under 'sig'."""
    observations = []
    for index, (run_id, run) in enumerate(zip(_run_ids(runs), runs)):
        # A row labelled clean alleges nothing, so there is nothing to judge.
        rows = [row for row in blue_ensemble._findings_of(run) if blue_ensemble._label_of(row) != '맞음']
        for row in rows + (_refuted_only(run) if include_refuted else []):
            member = _member(run, run_id, row)
            observations.append({**blue_ensemble._observation(index, run_id, _sanitized(row)), 'meta': member,
                                 'sig': _claim_sig(member['defectType'], member['claim'])})
    return observations


def _unit_of(row: dict) -> dict:
    """A cluster or ledger entry in the shape _observe gives a finding."""
    unit = blue_ensemble._observation(0, 'ledger', {**_described(row), 'quote': row.get('canonicalQuote')})
    return {**unit, 'meta': {'locationLabel': row.get('locationLabel') or '', 'claim': row.get('claim') or ''},
            'sig': _claim_sig(row.get('defectType'), row.get('claim'))}


def _same_place_strict(left: dict, right: dict) -> bool:
    """Page 3 of the paper is not page 3 of a supplement."""
    if left['supplement'] != right['supplement']:
        return False
    if left['page'] == right['page']:
        return left['page'] is not None or bool(left['supplement'])
    return bool(left['supplement']) and None in (left['page'], right['page'])


def _same_unit_strict(left: dict, right: dict) -> bool:
    """Same place and overlapping quote; without quotes, same place and same location label."""
    if not _same_place_strict(left, right):
        return False
    if left['norm'] or right['norm']:
        return blue_ensemble._quote_close(left, right)
    norm = blue_ensemble._norm_quote
    label = norm(left['meta']['locationLabel'])
    if label != norm(right['meta']['locationLabel']):
        return False
    # With no quote and no label, only the wording is left to identify the allegation.
    return bool(label) or norm(left['meta']['claim']) == norm(right['meta']['claim'])


def _same_allegation(left: dict, right: dict) -> bool:
    return _same_unit_strict(left, right) and _claims_compatible(left['sig'], right['sig'])


def _base_id(row: dict) -> str:
    """Id from a cluster's own content: place, quote (or label and claim), claim signature."""
    norm = blue_ensemble._norm_quote
    label, claim, defect_type = (row.get(key) or '' for key in ('locationLabel', 'claim', 'defectType'))
    anchor = norm(row.get('canonicalQuote') or '') or f'loc:{norm(label)}|claim:{norm(claim)}|type:{defect_type}'
    parts = [row['paperHash'], row.get('pageIndex'), row.get('supplementName') or '', anchor,
             _claim_sig(defect_type, claim)]
    return hashlib.sha256(json.dumps(parts, ensure_ascii=False).encode('utf-8')).hexdigest()[:16]


def _rank_key(item: dict) -> tuple:
    """Longest quote first; the rest only makes the order independent of run order."""
    meta = item['meta']
    page = -1 if item['page'] is None else item['page']
    return (-len(item['norm']), item['norm'], item['quote'], page, item['supplement'], meta['locationLabel'],
            meta['claim'], meta['defectType'], meta['runId'], meta['originalFindingId'])


def _first(values):
    return next((value for value in values if value), '')


def _contradicted_by_code(member: dict) -> bool:
    """The numeric replay found the numbers consistent while BLUE alleges a defect."""
    check = member['codeVerification']
    return isinstance(check, dict) and check.get('status') == 'consistent'


def _is_contested(cluster: dict) -> bool:
    """Families disagree, one family only repeated itself, or a check argues against the allegation."""
    return bool(0 < cluster['agreementRatio'] < 1.0 or cluster['codeVerifyConflict']
                or cluster.get('singleFamilyOnly') or cluster.get('autoRefuted'))


def _joins(observation: dict, group: list[dict]) -> bool:
    """Complete link: the observation must match every member, so A-AB-B never becomes one cluster."""
    for member in group:
        # One run listing two unquoted findings means two findings.
        if not observation['norm'] and observation['rater'] == member['rater']:
            return False
        if not _same_allegation(observation, member):
            return False
    return True


def _cluster_observations(observations: list[dict]) -> list[list[dict]]:
    groups: list[list[dict]] = []
    for observation in sorted(observations, key=_rank_key):
        group = next((group for group in groups if _joins(observation, group)), None)
        if group is None:
            groups.append([observation])
        else:
            group.append(observation)
    return groups


def _build_cluster(paper_hash: str, ranked: list[dict], run_count: int, family_total: int) -> dict:
    members = [item['meta'] for item in ranked]
    lead = ranked[0]
    runs_by_family = Counter(family for _rater, family in
                             {(item['rater'], item['meta']['modelFamily']) for item in ranked})
    cluster = {
        'clusterId': '',
        'paperHash': paper_hash,
        'pageIndex': lead['page'],
        'locationLabel': _first(member['locationLabel'] for member in members),
        'canonicalQuote': lead['quote'],
        'claim': _first(member['claim'] for member in members),
        'defectType': _first(member['defectType'] for member in members),
        'agreementRatio': len(runs_by_family) / family_total,
        'families': sorted(runs_by_family),
        'familyCount': len(runs_by_family),
        'totalFamilyCount': family_total,
        # Most supporting runs that any single family contributed.
        'withinFamilyReplication': max(runs_by_family.values()),
        'singleFamilyOnly': run_count > 1 and family_total == 1,
        'runCount': run_count,
        'supportingRunCount': len({item['rater'] for item in ranked}),
        'championPresent': any(member['isChampion'] for member in members),
        'challengerPresent': any(member['isChallenger'] for member in members),
        'provenance': sorted({member['provenance'] for member in members}),
        'codeVerifyConflict': any(_contradicted_by_code(member) for member in members),
        'autoRefuted': any(member['autoRefuted'] for member in members),
        'members': members,
    }
    if lead['supplement']:
        cluster['supplementName'] = lead['supplement']
    cluster['contested'] = _is_contested(cluster)
    return cluster


def _family_total(runs: list[dict], observations: list[dict]) -> int:
    """Families that took part, counting a run that found nothing."""
    families = {observation['meta']['modelFamily'] for observation in observations}
    for run_id, run in zip(_run_ids(runs), runs):
        families.update(_family(run, run_id, row) for row in blue_ensemble._findings_of(run) or [{}])
    return len(families)


def _ledger_matches(clusters: list[dict], confirmed: dict) -> dict[int, tuple[str, str]]:
    """Cluster index -> ledger (paperHash, clusterId), only where neither side has a second match."""
    known = [(pair, _unit_of(entry)) for pair, entry in confirmed.items()]
    hits = []
    for cluster in clusters:
        unit = _unit_of(cluster)
        hits.append([pair for pair, entry in known
                     if pair[0] == cluster['paperHash'] and _same_allegation(unit, entry)])
    claimed = Counter(pair for pairs in hits for pair in pairs)
    return {index: pairs[0] for index, pairs in enumerate(hits) if len(pairs) == 1 and claimed[pairs[0]] == 1}


def cluster_paper_findings(paper_hash: str, runs: list[dict], *, ledger=None, include_refuted=False) -> list[dict]:
    """Clusters of one paper's findings over one or more runs, with sampling metadata only.

    A cluster that matches exactly one ledger entry, and is that entry's only match, keeps its clusterId.
    """
    if not runs:
        raise swap.AdjudicationError('runs_empty', 2)
    observations = _observe(runs, include_refuted)
    family_total = _family_total(runs, observations)
    clusters = [_build_cluster(paper_hash, items, len(runs), family_total)
                for items in _cluster_observations(observations)]
    inherited = _ledger_matches(clusters, _ledger_entries(ledger))
    used = {cluster_id for _paper, cluster_id in inherited.values()}
    for index, cluster in enumerate(clusters):
        if index in inherited:
            cluster['clusterId'] = inherited[index][1]
            continue
        base = cluster_id = _base_id(cluster)
        copies = 1
        while cluster_id in used:
            copies += 1
            cluster_id = f'{base}#{copies}'
        used.add(cluster_id)
        cluster['clusterId'] = cluster_id
    return clusters


# --- sample-weekly ---------------------------------------------------------

def _ledger_entries(ledger) -> dict[tuple[str, str], dict]:
    """Confirmed entries by (paperHash, clusterId)."""
    return {
        (paper_hash, cluster_id): entry
        for paper_hash, entries in ((ledger or {}).get('papers') or {}).items()
        for cluster_id, entry in entries.items()
        if entry.get('verdict') in swap.CATEGORY_IDS
    }


def _stratum_of(cluster: dict) -> str:
    if cluster.get('autoRefuted'):
        return 'contested'
    if cluster['championPresent'] != cluster['challengerPresent']:
        return 'rank_decider'
    return 'contested' if _is_contested(cluster) else 'high_consensus'


def _allocate(budget: int, quotas) -> list[int]:
    """Split budget in proportion to quotas; leftover seats go to the largest remainders."""
    total = sum(quotas)
    seats = [budget * quota // total for quota in quotas]
    by_remainder = sorted(range(len(quotas)), key=lambda index: -(budget * quotas[index] % total))
    for index in by_remainder[:budget - sum(seats)]:
        seats[index] += 1
    return seats


def _row_key(row: dict) -> str:
    """A sentinel may share its clusterId with a regular row, and two papers may share one too."""
    return f"{int(bool(row.get('isSentinel')))}\0{row['paperHash']}\0{row['clusterId']}"


def _pick(rows: list[dict], count: int, seed: str, salt: str) -> list[dict]:
    by_key = {_row_key(row): row for row in rows}
    return [by_key[key] for key in swap._ranked(sorted(by_key), seed, salt)[:count]]


def _described(row: dict) -> dict:
    fields = {key: row.get(key) for key in ('pageIndex', 'locationLabel', 'canonicalQuote', 'claim', 'defectType')}
    if row.get('supplementName'):
        fields['supplementName'] = row['supplementName']
    return fields


def _sentinel(row: dict) -> dict:
    """Same id form as a real cluster, so nothing in the packet marks a sentinel."""
    if row.get('sentinelExpected') not in swap.CATEGORY_IDS:
        raise swap.AdjudicationError('sentinel_expected_invalid', 2)
    return {**row, 'clusterId': _base_id(row)}


def _pick_sentinels(sentinels, count: int, seed: str, used_ids, prior_meta) -> tuple[list[dict], bool]:
    """(sentinels, recycled). A sentinel shown before returns only when the unused ones run out."""
    metas = [prior_meta] if isinstance(prior_meta, dict) else prior_meta or []
    used = set(used_ids or ())
    used.update(_base_id(row) for meta in metas for row in meta['items'].values() if row['isSentinel'])
    fresh = [row for row in sentinels if row['clusterId'] not in used]
    spent = [row for row in sentinels if row['clusterId'] in used]
    picked = _pick(fresh, count, seed, 'sentinel')
    recycled = _pick(spent, count - len(picked), seed, 'sentinel')
    return picked + recycled, bool(recycled)


def _meta_row(row: dict, stratum: str, size, drawn) -> dict:
    is_sentinel = stratum == 'sentinel'
    return {
        'paperHash': row['paperHash'],
        'clusterId': row['clusterId'],
        'stratum': stratum,
        'N_h': size,
        'n_h': drawn,
        'pi': None if is_sentinel else drawn / size,
        'isSentinel': is_sentinel,
        'sentinelExpected': row['sentinelExpected'] if is_sentinel else None,
        **_described(row),
    }


def _opaque_run_id(seed: str, row: dict) -> str:
    """Keeps equal clusterIds apart in the packet without saying which one is the sentinel."""
    return hashlib.sha256(f'run\0{seed}\0{_row_key(row)}'.encode('utf-8')).hexdigest()[:12]


def _packet_finding(seed: str, row: dict) -> dict:
    return {
        'runId': _opaque_run_id(seed, row),
        'findingId': row['clusterId'],
        'pageIndex': row['pageIndex'],
        'quote': row['canonicalQuote'],
        'claim': row['claim'],
        'defectType': row['defectType'],
    }


def _item_id(seed: str, row: dict) -> str:
    return swap._item_id(_opaque_run_id(seed, row), row['clusterId'], row['canonicalQuote'])


def _split_prior(clusters, ledger) -> tuple[list[dict], list[tuple[str, str]]]:
    """(clusters still to judge, ledger pairs that already answer the others)."""
    confirmed = _ledger_entries(ledger)
    pool = {(row['paperHash'], row['clusterId']): row for row in clusters}
    prior = [pair for pair in pool if pair in confirmed]
    rest = [row for pair, row in pool.items() if pair not in confirmed]
    # An entry already answered by id is spoken for; a lookalike that nobody judged stays in the pool.
    matches = _ledger_matches(rest, {pair: entry for pair, entry in confirmed.items() if pair not in pool})
    return [row for index, row in enumerate(rest) if index not in matches], sorted(prior + list(matches.values()))


def sample_weekly_batch(clusters, *, ledger=None, budget=20, quotas=(5, 10, 5), seed='',
                        sentinels=None, sentinel_ratio=0.15, context=None,
                        used_sentinel_ids=None, prior_meta=None) -> dict:
    """{'packet': blind A/B packet, 'samplingMeta': operator-only sidecar}.

    quotas follow STRATA order: high_consensus, contested, rank_decider. The seed
    must change every week; a repeated one repeats the draw. prior_meta takes the
    samplingMeta of earlier weeks, whose sentinels are then used last.
    """
    if not isinstance(seed, str) or not seed.strip():
        raise swap.AdjudicationError('seed_required', 2)
    pending, prior_pairs = _split_prior(clusters, ledger)
    strata: dict[str, list[dict]] = {name: [] for name in STRATA}
    for cluster in pending:
        strata[_stratum_of(cluster)].append(cluster)

    known = list({row['clusterId']: row for row in map(_sentinel, sentinels or [])}.values())
    sentinel_count = min(len(known), budget, round(budget * sentinel_ratio))
    chosen, recycled = _pick_sentinels(known, sentinel_count, seed, used_sentinel_ids, prior_meta)
    rows = [_meta_row(row, 'sentinel', None, None) for row in chosen]
    totals = {}
    for name, quota in zip(STRATA, _allocate(budget - sentinel_count, quotas)):
        size, drawn = len(strata[name]), min(quota, len(strata[name]))
        totals[name] = {'N': size, 'n': drawn}
        rows.extend(_meta_row(row, name, size, drawn) for row in _pick(strata[name], drawn, seed, name))

    # Pass A shows items in the given order, so a grouped order would reveal the strata.
    rows = _pick(rows, len(rows), seed, 'packet-order')
    return {
        'packet': swap.prepare_packet([_packet_finding(seed, row) for row in rows], context=context, seed=seed),
        'samplingMeta': {
            'schema': META_SCHEMA,
            'seed': seed,
            'items': {_item_id(seed, row): row for row in rows},
            'stratumTotals': totals,
            'nPopulation': len(prior_pairs) + len(pending),
            'priorExcludedCount': len(prior_pairs),
            'priorExcludedPairs': [list(pair) for pair in prior_pairs],
            'priorExcludedClusterIds': sorted(cluster_id for _paper, cluster_id in prior_pairs),
            'sentinelPoolRecycled': recycled,
        },
    }


# --- verdicts --------------------------------------------------------------

def _human_verdicts(payload) -> dict[str, dict]:
    """Decided rows by itemId, from 'verdict' or a filled-in reconcile 'finalCategory'.

    A model's 'category' or 'preliminary' is never read.
    """
    if isinstance(payload, dict):
        payload = payload.get('verdicts', payload.get('items'))
    if not isinstance(payload, list):
        raise swap.AdjudicationError('verdicts_invalid', 2)
    decided = {}
    for row in payload:
        verdict = row.get('verdict', row.get('finalCategory'))
        if verdict in _NOT_DECIDED:
            continue
        if verdict not in swap.CATEGORY_IDS:
            raise swap.AdjudicationError(f'verdict_unknown:{verdict}', 2)
        decided[row['itemId']] = {'verdict': verdict, 'decidedAt': row.get('decidedAt')}
    return decided


def apply_verdicts(ledger, verdicts, sampling_meta, *, decided_at: str | None = None) -> dict:
    """{'ledger', 'applied', 'revised', 'unjudged'}. Sentinels never enter the ledger."""
    decided = _human_verdicts(verdicts)
    now = decided_at or datetime.now(timezone.utc).isoformat(timespec='seconds')
    papers = {key: dict(entries) for key, entries in ((ledger or {}).get('papers') or {}).items()}
    applied, revised, unjudged = 0, [], 0
    for item_id, item in sampling_meta['items'].items():
        if item['isSentinel']:
            continue
        if item_id not in decided:
            unjudged += 1
            continue
        choice, cluster_id = decided[item_id], item['clusterId']
        entries = papers.setdefault(item['paperHash'], {})
        previous = entries.get(cluster_id, {}).get('verdict')
        if previous == choice['verdict']:
            continue
        if previous:
            revised.append({'clusterId': cluster_id, 'from': previous, 'to': choice['verdict']})
        entries[cluster_id] = {'clusterId': cluster_id, **_described(item), 'verdict': choice['verdict'],
                               'decidedAt': choice['decidedAt'] or now}
        applied += 1
    return {'ledger': {'schema': LEDGER_SCHEMA, 'papers': papers},
            'applied': applied, 'revised': revised, 'unjudged': unjudged}


# --- estimate-precision ----------------------------------------------------

def _prior_counts(prior_ledger, sampling_meta: dict) -> Counter:
    """Verdicts this batch excluded, not ones added to the ledger since or for other papers."""
    confirmed = _ledger_entries(prior_ledger)
    if 'priorExcludedPairs' in sampling_meta:
        pairs = {tuple(pair) for pair in sampling_meta['priorExcludedPairs']}
        return Counter(confirmed[pair]['verdict'] for pair in pairs if pair in confirmed)
    legacy_ids = set(sampling_meta.get('priorExcludedClusterIds') or [])
    by_id = {cluster_id: entry['verdict'] for (_paper, cluster_id), entry in confirmed.items()
             if cluster_id in legacy_ids}
    return Counter(by_id.values())


def _ratio(numerator, denominator):
    return numerator / denominator if denominator else None


def _hard_precision(weighted) -> float | None:
    return _ratio(weighted[REAL], weighted[REAL] + weighted[FALSE_POSITIVE])


def _stratum_estimate(totals: dict, counts: Counter) -> dict:
    """Weight is N/judged: exactly 1/pi once every drawn item has a verdict."""
    size, judged = totals['N'], sum(counts.values())
    weighted = {name: size * counts[name] / judged if judged else 0.0 for name in swap.CATEGORY_IDS}
    return {
        'N': size,
        'n': totals['n'],
        'judged': judged,
        'weight': _ratio(size, judged),
        'counts': {name: counts[name] for name in swap.CATEGORY_IDS},
        'weightedCounts': weighted,
        'hardPrecision': _hard_precision(weighted),
    }


def _design_variance(by_stratum: dict, population: int) -> float | None:
    """Stratified without-replacement variance of the real share; None when a stratum has one draw to show for many."""
    total = 0.0
    for row in by_stratum.values():
        size, judged = row['N'], row['judged']
        if judged == size:
            continue
        if judged == 1:
            return None
        share = row['counts'][REAL] / judged
        total += (size / population) ** 2 * (1 - judged / size) * share * (1 - share) / (judged - 1)
    return total


def _jeffreys_interval(by_stratum: dict, prior: Counter, population: int, names: tuple, seed: str) -> list[float]:
    """Central 95% of the population share: judged units are fixed, only the undrawn ones are simulated."""
    rng = random.Random(f"jeffreys\0{seed}\0{'+'.join(names)}")
    fixed = sum(prior[name] for name in names)
    undrawn = []
    for row in by_stratum.values():
        hits = sum(row['counts'][name] for name in names)
        fixed += hits
        if row['judged'] < row['N']:
            undrawn.append((row['N'] - row['judged'], hits + 0.5, row['judged'] - hits + 0.5))
    draws = sorted(fixed + sum(rng.binomialvariate(size, rng.betavariate(a, b)) for size, a, b in undrawn)
                   for _ in range(JEFFREYS_DRAWS))
    tail = JEFFREYS_DRAWS // 40
    return [draws[tail] / population, draws[-1 - tail] / population]


_TARGETS = {'real': (REAL,), 'realPlusSpin': (REAL, SPIN)}
_NO_ESTIMATE = dict.fromkeys(('htCategoryShares', 'precisionLowerBound', 'precisionUpperBound', 'hardPrecision',
                              'variance', 'se', 'jeffreysPosteriorPredictiveCi95'))


def _full_estimate(by_stratum: dict, prior: Counter, population: int, seed: str) -> dict:
    weighted = {name: prior[name] + sum(row['weightedCounts'][name] for row in by_stratum.values())
                for name in swap.CATEGORY_IDS}
    shares = {name: weighted[name] / population for name in swap.CATEGORY_IDS}
    variance = _design_variance(by_stratum, population)
    return {
        'htCategoryShares': shares,
        'precisionLowerBound': shares[REAL],
        'precisionUpperBound': shares[REAL] + shares[SPIN],
        'hardPrecision': _hard_precision(weighted),
        'variance': variance,
        'se': None if variance is None else math.sqrt(variance),
        'jeffreysPosteriorPredictiveCi95': {
            target: _jeffreys_interval(by_stratum, prior, population, names, seed)
            for target, names in _TARGETS.items()},
    }


def _nonresponse_bounds(by_stratum: dict, prior: Counter, population: int) -> dict | None:
    """Share if every unit without a verdict were a miss, and if every one were a hit."""
    if not population:
        return None
    confirmed = sum((Counter(row['counts']) for row in by_stratum.values()), Counter(prior))
    unresolved = population - sum(confirmed.values())
    bounds = {}
    for target, names in _TARGETS.items():
        hits = sum(confirmed[name] for name in names)
        bounds[target] = [hits / population, (hits + unresolved) / population]
    return bounds


def _tally(items: dict, decided: dict) -> tuple[dict[str, Counter], list[bool]]:
    """(verdict counts by stratum, whether each judged sentinel was answered as expected)."""
    counts = {name: Counter() for name in STRATA}
    sentinel_hits = []
    for item_id in items.keys() & decided.keys():
        item, verdict = items[item_id], decided[item_id]['verdict']
        if item['isSentinel']:
            sentinel_hits.append(verdict == item['sentinelExpected'])
        else:
            counts[item['stratum']][verdict] += 1
    return counts, sentinel_hits


def _unjudged(items: dict, decided: dict, sentinel: bool) -> list[str]:
    return sorted(item_id for item_id, item in items.items()
                  if item['isSentinel'] == sentinel and item_id not in decided)


def estimate_ht_precision(verdicts, sampling_meta, *, prior_ledger=None) -> dict:
    """Category shares over the population frozen at sampling time, and the ratio real / (real + pure_fp).

    The shares are Horvitz-Thompson totals over nPopulation, given only once every
    drawn item and every excluded ledger entry has a verdict; until then
    nonresponseBounds is the answer. variance and se belong to the real share
    (precisionLowerBound). hardPrecision divides two estimated totals, so it is a
    ratio estimator.
    """
    decided = _human_verdicts(verdicts)
    items = sampling_meta['items']
    counts, sentinel_hits = _tally(items, decided)
    prior = _prior_counts(prior_ledger, sampling_meta)
    by_stratum = {name: _stratum_estimate(sampling_meta['stratumTotals'][name], counts[name]) for name in STRATA}
    excluded = sampling_meta.get('priorExcludedCount', 0)
    population = sampling_meta.get('nPopulation', excluded + sum(row['N'] for row in by_stratum.values()))
    missing_prior = max(0, excluded - sum(prior.values()))
    unrepresented = [name for name, row in by_stratum.items() if row['N'] and not row['judged']]
    unjudged = _unjudged(items, decided, sentinel=False)
    # A stratum nobody drew from has no judged row either, so it is among the unrepresented.
    complete = population > 0 and not (unrepresented or unjudged or missing_prior)
    return {
        'schema': ESTIMATE_SCHEMA,
        'estimatorKind': 'ht_fixed_denominator' if complete else 'ht_incomplete',
        'complete': complete,
        'nTotal': population,
        'nPrior': sum(prior.values()),
        'priorExcludedCount': excluded,
        'missingPriorCount': missing_prior,
        'hardPrecisionKind': 'ht_ratio',
        **(_full_estimate(by_stratum, prior, population, sampling_meta.get('seed', '')) if complete else _NO_ESTIMATE),
        'nonresponseBounds': _nonresponse_bounds(by_stratum, prior, population),
        'byStratum': by_stratum,
        'unrepresentedStrata': unrepresented,
        'unjudgedItemIds': unjudged,
        'unjudgedSentinelItemIds': _unjudged(items, decided, sentinel=True),
        'sentinelAccuracy': _ratio(sum(sentinel_hits), len(sentinel_hits)),
        'sentinelCount': len(sentinel_hits),
    }


# --- combine-precision -----------------------------------------------------

def _fixed_weights(weights, count: int) -> list[float]:
    if weights is None:
        return [1 / count] * count
    valid = len(weights) == count and all(weight >= 0 for weight in weights)
    if not valid or not math.isclose(sum(weights), 1, abs_tol=1e-9):
        raise swap.AdjudicationError('weights_invalid', 2)
    return list(weights)


def _combined_spread(estimate: float, weights: list[float], variances: list) -> dict:
    if None in variances:
        return {'variance': None, 'se': None, 'ci95': None}
    variance = sum(weight ** 2 * value for weight, value in zip(weights, variances))
    se = math.sqrt(variance)
    return {'variance': variance, 'se': se,
            'ci95': [max(0.0, estimate - _Z95 * se), min(1.0, estimate + _Z95 * se)]}


def combine_weekly_estimates(weekly_estimates, *, weights=None, fixed_population=False) -> dict:
    """Fixed-weight mean of the weekly real shares (precisionLowerBound).

    Weights must be chosen before the results, equal by default. Each week's error
    has mean zero given the weeks before it, so the errors are uncorrelated and the
    variances add. Weights taken from the realised sample sizes would break that.
    """
    weeks = list(weekly_estimates)
    same_size = len({week.get('nTotal') for week in weeks}) == 1
    result = {
        'schema': COMBINED_SCHEMA,
        'weeks': len(weeks),
        'estimand': 'population_rate' if fixed_population is True and same_size else 'weighted_mean_of_weekly_rates',
    }
    if not weeks or any(week.get('complete') is not True for week in weeks):
        return {**result, 'complete': False, 'unbiased': False, 'weights': None,
                'estimate': None, 'variance': None, 'se': None, 'ci95': None}
    fixed = _fixed_weights(weights, len(weeks))
    estimate = sum(weight * week['precisionLowerBound'] for weight, week in zip(fixed, weeks))
    return {**result, 'complete': True, 'unbiased': True, 'weights': fixed, 'estimate': estimate,
            **_combined_spread(estimate, fixed, [week['variance'] for week in weeks])}


# --- export-key / match-known-traps ----------------------------------------

def _key_defect(entry: dict) -> dict:
    """Field names read by arena_runner._normalize_gold_item and hosted grade_service."""
    page_index = entry['pageIndex']
    defect = {
        'defectId': entry['clusterId'],
        'pageIndex': page_index,
        'page': None if page_index is None else page_index + 1,
        'locationLabel': entry['locationLabel'],
        'quote': entry['canonicalQuote'],
        'rationale': entry['claim'],
        'findingType': entry['defectType'],
        'defectType': entry['defectType'],
    }
    if entry.get('supplementName'):
        defect['supplementName'] = entry['supplementName']
    return defect


def export_natural_keys(ledger, paper_hash: str | None = None) -> dict:
    """One natural-partial key per paper that has a confirmed real source defect."""
    confirmed = _ledger_entries(ledger)
    papers = [paper_hash] if paper_hash else sorted((ledger.get('papers') or {}))
    keys, skipped = [], []
    for paper in papers:
        defects = [_key_defect(entry) for (owner, _id), entry in sorted(confirmed.items())
                   if owner == paper and entry['verdict'] == REAL]
        if defects:
            keys.append({'schema': KEY_SCHEMA, 'keyKind': 'natural-partial', 'paper': {'fileHash': paper},
                         'paperHash': paper, 'defects': defects})
        else:
            skipped.append(paper)
    gold = [{'paperHash': owner, **entry} for (owner, _id), entry in sorted(confirmed.items())
            if owner in papers and entry['verdict'] == GOLD]
    return {'keys': keys, 'skippedNoPositiveDefects': skipped, 'goldV2Candidates': gold}


def _hits_trap(observation: dict, trap_unit: dict) -> bool:
    """Same passage and same allegation; another complaint about that passage is new."""
    return _same_allegation(observation, trap_unit)


def match_known_traps(paper_hash: str, run: dict, ledger) -> dict:
    """Findings of a new run that repeat an allegation a person already ruled pure_fp."""
    traps = [entry for (owner, _id), entry in sorted(_ledger_entries(ledger).items())
             if owner == paper_hash and entry['verdict'] == FALSE_POSITIVE]
    units = [_unit_of(trap) for trap in traps]
    matched = []
    for observation in _observe([run]):
        hits = [trap for trap, unit in zip(traps, units) if _hits_trap(observation, unit)]
        if hits:
            matched.append({
                'findingId': observation['meta']['originalFindingId'],
                'pageIndex': observation['page'],
                'quote': observation['quote'],
                'claim': observation['meta']['claim'],
                'traps': [{'clusterId': trap['clusterId'], 'claim': trap['claim']} for trap in hits],
            })
    return {'paperHash': paper_hash, 'matchedTraps': matched, 'trapHitCount': len(matched)}


# --- CLI -------------------------------------------------------------------

def _load_as(path: Path | None, schema: str):
    """A mixed-up path must not pass for a ledger, which apply-verdicts writes back."""
    if path is None:
        return None
    payload = swap._load_json(path)
    if not isinstance(payload, dict) or payload.get('schema') != schema:
        raise swap.AdjudicationError(f'expected_{schema}:{path.name}', 2)
    return payload


def _load_run(path: Path, **flags) -> dict:
    run = swap._load_json(path)
    if not isinstance(run, dict) or not any(isinstance(run.get(key), list) for key in ('findings', 'verdicts')):
        raise swap.AdjudicationError(f'run_without_findings:{path.name}', 2)
    return {**run, **flags}


def _cmd_cluster(args) -> dict:
    runs = [_load_run(path) for path in args.run]
    runs += [_load_run(path, isChampion=True) for path in args.champion_run]
    runs += [_load_run(path, isChallenger=True) for path in args.challenger_run]
    clusters = cluster_paper_findings(args.paper_hash, runs, ledger=_load_as(args.ledger, LEDGER_SCHEMA),
                                      include_refuted=args.include_refuted)
    swap._write_json(args.out, {'schema': CLUSTERS_SCHEMA, 'paperHash': args.paper_hash, 'clusters': clusters})
    return {'runs': len(runs), 'clusters': len(clusters)}


def _cmd_sample(args) -> dict:
    batch = sample_weekly_batch(
        [row for path in args.clusters for row in _load_as(path, CLUSTERS_SCHEMA)['clusters']],
        ledger=_load_as(args.ledger, LEDGER_SCHEMA), budget=args.budget, quotas=args.quotas, seed=args.seed,
        sentinels=swap._optional_json(args.sentinels), sentinel_ratio=args.sentinel_ratio,
        context=swap._optional_json(args.context),
        prior_meta=[_load_as(path, META_SCHEMA) for path in args.prior_meta],
    )
    meta = batch['samplingMeta']
    swap._write_json(args.out, batch['packet'])
    swap._write_json(args.meta_out, meta)
    return {'items': len(meta['items']), 'stratumTotals': meta['stratumTotals'],
            'sentinels': sum(row['isSentinel'] for row in meta['items'].values()),
            'sentinelPoolRecycled': meta['sentinelPoolRecycled'], 'priorExcludedCount': meta['priorExcludedCount']}


def _cmd_apply(args) -> dict:
    created = not args.ledger.exists()
    result = apply_verdicts(None if created else _load_as(args.ledger, LEDGER_SCHEMA),
                            swap._load_json(args.verdicts), _load_as(args.meta, META_SCHEMA))
    ledger = result.pop('ledger')
    swap._write_json(args.ledger, ledger)
    return {**result, 'ledgerCreated': created, 'ledgerEntries': len(_ledger_entries(ledger))}


def _cmd_estimate(args) -> dict:
    return estimate_ht_precision(swap._load_json(args.verdicts), _load_as(args.meta, META_SCHEMA),
                                 prior_ledger=_load_as(args.prior_ledger, LEDGER_SCHEMA))


def _cmd_combine(args) -> dict:
    return combine_weekly_estimates([_load_as(path, ESTIMATE_SCHEMA) for path in args.estimate],
                                    weights=args.weights, fixed_population=args.fixed_population)


def _cmd_export(args) -> dict:
    result = export_natural_keys(_load_as(args.ledger, LEDGER_SCHEMA), args.paper_hash)
    args.out_dir.mkdir(parents=True, exist_ok=True)
    written = []
    for key in result.pop('keys'):
        path = args.out_dir / f"{re.sub(r'[^A-Za-z0-9._-]', '_', key['paperHash'])}.natural-partial.json"
        swap._write_json(path, key)
        written.append(str(path))
    return {'written': written, **result}


def _cmd_traps(args) -> dict:
    return match_known_traps(args.paper_hash, _load_run(args.run), _load_as(args.ledger, LEDGER_SCHEMA))


def _build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description='Weekly stratified adjudication of BLUE findings.')
    sub = parser.add_subparsers(dest='command', required=True)

    def command(name, handler, required=(), optional=()):
        cmd = sub.add_parser(name)
        cmd.set_defaults(handler=handler)
        for flag in required:
            cmd.add_argument(flag, type=Path, required=True)
        for flag in optional:
            cmd.add_argument(flag, type=Path)
        return cmd

    cluster = command('cluster', _cmd_cluster, ['--out'], ['--ledger'])
    cluster.add_argument('--paper-hash', required=True)
    for flag in ('--run', '--champion-run', '--challenger-run'):
        cluster.add_argument(flag, type=Path, action='append', default=[])
    cluster.add_argument('--include-refuted', action='store_true',
                         help='also cluster refutedCandidates that are not among the live findings')
    sample = command('sample-weekly', _cmd_sample, ['--out', '--meta-out'], ['--ledger', '--sentinels', '--context'])
    sample.add_argument('--clusters', type=Path, action='append', required=True)
    sample.add_argument('--budget', type=int, default=20)
    sample.add_argument('--quotas', type=int, nargs=3, default=(5, 10, 5), metavar=('HIGH', 'CONTESTED', 'RANK'))
    sample.add_argument('--seed', required=True,
                        help='new every week; recommended: sha256(ledgerHash|isoWeek|nonce)')
    sample.add_argument('--prior-meta', type=Path, action='append', default=[],
                        help='samplingMeta of an earlier week, repeatable; its sentinels are used last')
    sample.add_argument('--sentinel-ratio', type=float, default=0.15)
    command('apply-verdicts', _cmd_apply, ['--ledger', '--verdicts', '--meta'])
    command('estimate-precision', _cmd_estimate, ['--verdicts', '--meta'], ['--prior-ledger'])
    combine = command('combine-precision', _cmd_combine)
    combine.add_argument('--estimate', type=Path, action='append', required=True,
                         help='estimate-precision output of one week, repeatable')
    combine.add_argument('--weights', type=float, nargs='+',
                         help='one per --estimate, sum 1, fixed before the results; default equal')
    combine.add_argument('--fixed-population', action='store_true',
                         help='every week sampled the same unchanged population')
    export = command('export-key', _cmd_export, ['--ledger', '--out-dir'])
    export.add_argument('--paper-hash')
    traps = command('match-known-traps', _cmd_traps, ['--ledger', '--run'])
    traps.add_argument('--paper-hash', required=True)
    return parser


def main(argv: list[str] | None = None) -> int:
    args = _build_parser().parse_args(argv)
    try:
        swap._emit({'ok': True, 'command': args.command, **args.handler(args)})
        return 0
    except swap.AdjudicationError as error:
        swap._emit(swap._error_payload(args.command, error.code, error.exit_code))
        return error.exit_code
    except OSError as error:
        swap._emit(swap._error_payload(args.command, str(error), 2))
        return 2


if __name__ == '__main__':
    raise SystemExit(main())
