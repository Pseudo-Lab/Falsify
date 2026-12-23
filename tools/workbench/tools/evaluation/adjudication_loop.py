"""Weekly stratified adjudication of BLUE findings, kept in a paper-level ledger.

cluster -> sample-weekly -> (a person judges the packet) -> estimate-precision
and apply-verdicts -> export-key / match-known-traps.

Only a person's verdict enters the ledger. Model agreement decides which
clusters get looked at, never what they are. The packet is blind; strata,
inclusion probabilities and sentinel answers live in the operator's sidecar.
"""
from __future__ import annotations

import argparse
from collections import Counter
from datetime import datetime, timezone
import hashlib
from pathlib import Path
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
KEY_SCHEMA = 'falsify.natural-partial-key.v1'
STRATA = ('high_consensus', 'contested', 'rank_decider')
REAL, SPIN, GOLD, FALSE_POSITIVE = swap.CATEGORY_IDS
_NOT_DECIDED = frozenset({None, '', swap.ABSTAIN, swap.UNRESOLVED})


# --- cluster ---------------------------------------------------------------

def _page_index(finding: dict):
    page_index = finding.get('pageIndex')
    if type(page_index) is int and page_index >= 0:
        return page_index
    page = finding.get('page')
    if type(page) is int and page >= 1:
        return page - 1
    return None


def _member(run: dict, run_id: str, finding: dict) -> dict:
    """What blue_ensemble._observation drops, taken from the finding, then its run."""
    claim, defect_type = swap._annotation(finding)
    provenance = finding.get('provenance') or run.get('provenance')
    return {
        'runId': run_id,
        'originalFindingId': swap._blue_finding_id(finding),
        'modelFamily': finding.get('modelFamily') or run.get('modelFamily') or run.get('model') or '',
        'provenance': 'sensor' if provenance == 'sensor' else 'model',
        'codeVerification': finding.get('codeVerification'),
        'quoteStatus': finding.get('quoteStatus'),
        'isChampion': bool(finding.get('isChampion', run.get('isChampion'))),
        'isChallenger': bool(finding.get('isChallenger', run.get('isChallenger'))),
        'locationLabel': blue_ensemble._text_field(finding, 'locationLabel'),
        'defectType': defect_type,
        'claim': claim,
    }


def _sanitized(finding: dict) -> dict:
    """F-1 in one run is unrelated to F-1 in another, so no id reaches _same_unit."""
    kept = {key: value for key, value in finding.items() if key not in swap.BLUE_ID_FIELDS}
    kept['pageIndex'] = _page_index(finding)
    return kept


def _observe(runs: list[dict]) -> list[dict]:
    """blue_ensemble observations, each with its member row under 'meta'."""
    run_ids = [str(run.get('runId') or f'run-{index + 1}') for index, run in enumerate(runs)]
    reports, members = [], []
    for run_id, run in zip(run_ids, runs):
        # A row labelled clean alleges nothing, so there is nothing to judge.
        findings = [row for row in blue_ensemble._findings_of(run) if blue_ensemble._label_of(row) != '맞음']
        reports.append({'findings': [_sanitized(row) for row in findings]})
        members.extend(_member(run, run_id, row) for row in findings)
    observations = blue_ensemble._observations(reports, run_ids)
    for observation, member in zip(observations, members, strict=True):
        observation['meta'] = member
    return observations


def _base_id(paper_hash: str, page_index, quote, location_label, claim, defect_type) -> str:
    norm = blue_ensemble._norm_quote
    anchor = norm(quote or '')
    if not anchor:
        anchor = f"loc:{norm(location_label or '')}|claim:{norm(claim or '')}|type:{defect_type or ''}"
    return hashlib.sha256(f'{paper_hash}|{page_index}|{anchor}'.encode('utf-8')).hexdigest()[:16]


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
    return 0 < cluster['agreementRatio'] < 1.0 or cluster['codeVerifyConflict']


def _build_cluster(paper_hash: str, items: list[dict], run_count: int) -> dict:
    ranked = sorted(items, key=_rank_key)
    members = [item['meta'] for item in ranked]
    lead = ranked[0]
    supporting = len({item['rater'] for item in ranked})
    cluster = {
        'clusterId': '',
        'paperHash': paper_hash,
        'pageIndex': lead['page'],
        'locationLabel': _first(member['locationLabel'] for member in members),
        'canonicalQuote': lead['quote'],
        'claim': _first(member['claim'] for member in members),
        'defectType': _first(member['defectType'] for member in members),
        'agreementRatio': supporting / run_count,
        'families': sorted({member['modelFamily'] for member in members if member['modelFamily']}),
        'runCount': run_count,
        'supportingRunCount': supporting,
        'championPresent': any(member['isChampion'] for member in members),
        'challengerPresent': any(member['isChallenger'] for member in members),
        'provenance': sorted({member['provenance'] for member in members}),
        'codeVerifyConflict': any(_contradicted_by_code(member) for member in members),
        'members': members,
    }
    if lead['supplement']:
        cluster['supplementName'] = lead['supplement']
    cluster['contested'] = _is_contested(cluster)
    cluster['clusterId'] = _base_id(paper_hash, cluster['pageIndex'], cluster['canonicalQuote'],
                                    cluster['locationLabel'], cluster['claim'], cluster['defectType'])
    return cluster


def cluster_paper_findings(paper_hash: str, runs: list[dict]) -> list[dict]:
    """Clusters of one paper's findings over one or more runs, with sampling metadata only."""
    if not runs:
        raise swap.AdjudicationError('runs_empty', 2)
    groups = sorted(blue_ensemble._cluster(_observe(runs)), key=lambda items: min(map(_rank_key, items)))
    clusters = [_build_cluster(paper_hash, items, len(runs)) for items in groups]
    seen: Counter = Counter()
    for cluster in clusters:
        base = cluster['clusterId']
        seen[base] += 1
        if seen[base] > 1:
            cluster['clusterId'] = f'{base}#{seen[base]}'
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


def _pick(rows: list[dict], count: int, seed: str, salt: str) -> list[dict]:
    by_id = {row['clusterId']: row for row in rows}
    return [by_id[cluster_id] for cluster_id in swap._ranked(sorted(by_id), seed, salt)[:count]]


def _described(row: dict) -> dict:
    fields = {key: row.get(key) for key in ('pageIndex', 'locationLabel', 'canonicalQuote', 'claim', 'defectType')}
    if row.get('supplementName'):
        fields['supplementName'] = row['supplementName']
    return fields


def _sentinel(row: dict) -> dict:
    """Same id form as a real cluster, so nothing in the packet marks a sentinel."""
    if row.get('sentinelExpected') not in swap.CATEGORY_IDS:
        raise swap.AdjudicationError('sentinel_expected_invalid', 2)
    cluster_id = _base_id(row['paperHash'], row.get('pageIndex'), row.get('canonicalQuote'),
                          row.get('locationLabel'), row.get('claim'), row.get('defectType'))
    return {**row, 'clusterId': cluster_id}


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


def _packet_finding(row: dict) -> dict:
    return {
        'runId': row['paperHash'][:12],
        'findingId': row['clusterId'],
        'pageIndex': row['pageIndex'],
        'quote': row['canonicalQuote'],
        'claim': row['claim'],
        'defectType': row['defectType'],
    }


def _item_id(row: dict) -> str:
    return swap._item_id(row['paperHash'][:12], row['clusterId'], row['canonicalQuote'])


def sample_weekly_batch(clusters, *, ledger=None, budget=20, quotas=(5, 10, 5), seed='',
                        sentinels=None, sentinel_ratio=0.15, context=None) -> dict:
    """{'packet': blind A/B packet, 'samplingMeta': operator-only sidecar}.

    quotas follow STRATA order: high_consensus, contested, rank_decider.
    """
    confirmed = _ledger_entries(ledger)
    strata: dict[str, list[dict]] = {name: [] for name in STRATA}
    prior_ids = []
    for cluster in {row['clusterId']: row for row in clusters}.values():
        if (cluster['paperHash'], cluster['clusterId']) in confirmed:
            prior_ids.append(cluster['clusterId'])
        else:
            strata[_stratum_of(cluster)].append(cluster)

    known = [_sentinel(row) for row in sentinels or []]
    sentinel_count = min(len(known), budget, round(budget * sentinel_ratio))
    rows = [_meta_row(row, 'sentinel', None, None) for row in _pick(known, sentinel_count, seed, 'sentinel')]
    totals = {}
    for name, quota in zip(STRATA, _allocate(budget - sentinel_count, quotas)):
        size, drawn = len(strata[name]), min(quota, len(strata[name]))
        totals[name] = {'N': size, 'n': drawn}
        rows.extend(_meta_row(row, name, size, drawn) for row in _pick(strata[name], drawn, seed, name))

    # Pass A shows items in the given order, so a grouped order would reveal the strata.
    rows = _pick(rows, len(rows), seed, 'packet-order')
    return {
        'packet': swap.prepare_packet([_packet_finding(row) for row in rows], context=context, seed=seed),
        'samplingMeta': {
            'schema': META_SCHEMA,
            'seed': seed,
            'items': {_item_id(row): row for row in rows},
            'stratumTotals': totals,
            'priorExcludedCount': len(prior_ids),
            'priorExcludedClusterIds': sorted(prior_ids),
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
    excluded = sampling_meta.get('priorExcludedClusterIds')
    return Counter(
        entry['verdict'] for (_paper, cluster_id), entry in _ledger_entries(prior_ledger).items()
        if excluded is None or cluster_id in excluded
    )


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


def estimate_ht_precision(verdicts, sampling_meta, *, prior_ledger=None) -> dict:
    """Category shares over a fixed population size, and the ratio real / (real + pure_fp).

    The shares are Horvitz-Thompson totals over a known N. hardPrecision divides
    two estimated totals, so it is a ratio estimator.
    """
    decided = _human_verdicts(verdicts)
    counts = {name: Counter() for name in STRATA}
    sentinel_hits = []
    for item_id in sampling_meta['items'].keys() & decided.keys():
        item, verdict = sampling_meta['items'][item_id], decided[item_id]['verdict']
        if item['isSentinel']:
            sentinel_hits.append(verdict == item['sentinelExpected'])
        else:
            counts[item['stratum']][verdict] += 1

    prior = _prior_counts(prior_ledger, sampling_meta)
    by_stratum = {name: _stratum_estimate(sampling_meta['stratumTotals'][name], counts[name]) for name in STRATA}
    weighted = {name: prior[name] + sum(row['weightedCounts'][name] for row in by_stratum.values())
                for name in swap.CATEGORY_IDS}
    total = sum(prior.values()) + sum(row['N'] for row in by_stratum.values() if row['judged'])
    shares = {name: _ratio(weighted[name], total) for name in swap.CATEGORY_IDS}
    return {
        'schema': ESTIMATE_SCHEMA,
        'estimatorKind': 'ht_fixed_denominator',
        'nTotal': total,
        'nPrior': sum(prior.values()),
        'priorExcludedCount': sampling_meta.get('priorExcludedCount', 0),
        'htCategoryShares': shares,
        'precisionLowerBound': shares[REAL],
        'precisionUpperBound': shares[REAL] + shares[SPIN] if total else None,
        'hardPrecisionKind': 'ht_ratio',
        'hardPrecision': _hard_precision(weighted),
        'byStratum': by_stratum,
        'unrepresentedStrata': [name for name, row in by_stratum.items() if row['N'] and not row['judged']],
        'unjudgedItemIds': sorted(sampling_meta['items'].keys() - decided.keys()),
        'sentinelAccuracy': _ratio(sum(sentinel_hits), len(sentinel_hits)),
        'sentinelCount': len(sentinel_hits),
    }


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
            keys.append({'schema': KEY_SCHEMA, 'keyKind': 'natural-partial', 'paperHash': paper, 'defects': defects})
        else:
            skipped.append(paper)
    gold = [{'paperHash': owner, **entry} for (owner, _id), entry in sorted(confirmed.items())
            if owner in papers and entry['verdict'] == GOLD]
    return {'keys': keys, 'skippedNoPositiveDefects': skipped, 'goldV2Candidates': gold}


def _hits_trap(paper_hash: str, observation: dict, trap: dict) -> bool:
    if observation['norm']:
        known = blue_ensemble._observation(0, 'ledger', {**trap, 'quote': trap['canonicalQuote']})
        return blue_ensemble._same_unit(observation, known)
    meta = observation['meta']
    base = _base_id(paper_hash, observation['page'], '', meta['locationLabel'], meta['claim'], meta['defectType'])
    return base == trap['clusterId'].split('#')[0]


def match_known_traps(paper_hash: str, run: dict, ledger) -> dict:
    """Findings of a new run that repeat an allegation a person already ruled pure_fp."""
    traps = [entry for (owner, _id), entry in sorted(_ledger_entries(ledger).items())
             if owner == paper_hash and entry['verdict'] == FALSE_POSITIVE]
    matched = []
    for observation in _observe([run]):
        hits = [trap for trap in traps if _hits_trap(paper_hash, observation, trap)]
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
    clusters = cluster_paper_findings(args.paper_hash, runs)
    swap._write_json(args.out, {'schema': CLUSTERS_SCHEMA, 'paperHash': args.paper_hash, 'clusters': clusters})
    return {'runs': len(runs), 'clusters': len(clusters)}


def _cmd_sample(args) -> dict:
    batch = sample_weekly_batch(
        [row for path in args.clusters for row in _load_as(path, CLUSTERS_SCHEMA)['clusters']],
        ledger=_load_as(args.ledger, LEDGER_SCHEMA), budget=args.budget, quotas=args.quotas, seed=args.seed,
        sentinels=swap._optional_json(args.sentinels), sentinel_ratio=args.sentinel_ratio,
        context=swap._optional_json(args.context),
    )
    meta = batch['samplingMeta']
    swap._write_json(args.out, batch['packet'])
    swap._write_json(args.meta_out, meta)
    return {'items': len(meta['items']), 'stratumTotals': meta['stratumTotals'],
            'sentinels': sum(row['isSentinel'] for row in meta['items'].values()),
            'priorExcludedCount': meta['priorExcludedCount']}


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

    cluster = command('cluster', _cmd_cluster, ['--out'])
    cluster.add_argument('--paper-hash', required=True)
    for flag in ('--run', '--champion-run', '--challenger-run'):
        cluster.add_argument(flag, type=Path, action='append', default=[])
    sample = command('sample-weekly', _cmd_sample, ['--out', '--meta-out'], ['--ledger', '--sentinels', '--context'])
    sample.add_argument('--clusters', type=Path, action='append', required=True)
    sample.add_argument('--budget', type=int, default=20)
    sample.add_argument('--quotas', type=int, nargs=3, default=(5, 10, 5), metavar=('HIGH', 'CONTESTED', 'RANK'))
    sample.add_argument('--seed', default='')
    sample.add_argument('--sentinel-ratio', type=float, default=0.15)
    command('apply-verdicts', _cmd_apply, ['--ledger', '--verdicts', '--meta'])
    command('estimate-precision', _cmd_estimate, ['--verdicts', '--meta'], ['--prior-ledger'])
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
