"""Weekly stratified adjudication loop: clustering, sampling, estimates, ledger, keys, traps."""
from __future__ import annotations

from contextlib import redirect_stdout
import io
import itertools
import json
from pathlib import Path
import sys
import tempfile
import unittest

EVAL_DIR = Path(__file__).resolve().parent
if str(EVAL_DIR) not in sys.path:
    sys.path.insert(0, str(EVAL_DIR))

import adjudication_loop as mod  # noqa: E402
import adjudication_swap as swap  # noqa: E402
import arena_runner  # noqa: E402
from hosted_runtime import grade_service  # noqa: E402

PAPER = 'a' * 64
OTHER = 'b' * 64


def _finding(finding_id, quote, page=3, **extra):
    return {'id': finding_id, 'page': page, 'quote': quote, 'rationale': f'claim about {quote}', **extra}


def _run(run_id, *findings, **extra):
    return {'runId': run_id, 'findings': list(findings), **extra}


def _pool_cluster(index, *, ratio=1.0, champion=False, challenger=False, conflict=False, paper=PAPER):
    return {
        'clusterId': f'{index:016x}', 'paperHash': paper, 'pageIndex': index, 'locationLabel': '',
        'canonicalQuote': f'quote {index}', 'claim': f'claim {index}', 'defectType': 'D1',
        'agreementRatio': ratio, 'codeVerifyConflict': conflict,
        'championPresent': champion, 'challengerPresent': challenger,
    }


def _pool(high=40, contested=30, rank=10):
    rows = [_pool_cluster(i) for i in range(high)]
    rows += [_pool_cluster(100 + i, ratio=0.5) for i in range(contested)]
    return rows + [_pool_cluster(200 + i, ratio=0.5, champion=True) for i in range(rank)]


def _verdicts(meta, choose):
    return [{'itemId': item_id, 'verdict': choose(row)} for item_id, row in meta['items'].items()]


def _ledger(*entries, paper=PAPER):
    rows = {}
    for cluster_id, verdict, quote in entries:
        rows[cluster_id] = {'clusterId': cluster_id, 'pageIndex': 2, 'locationLabel': 'Table 2', 'canonicalQuote': quote,
                            'claim': 'old claim', 'defectType': 'D1', 'verdict': verdict, 'decidedAt': 'then'}
    return {'schema': mod.LEDGER_SCHEMA, 'papers': {paper: rows}}


REAL, FP = 'real_source_defect', 'pure_fp'
SENTINELS = [{'paperHash': PAPER, 'pageIndex': 1, 'canonicalQuote': f'known {i}', 'claim': 'c',
              'defectType': 'D1', 'sentinelExpected': FP} for i in range(6)]


def _judged_week(size, judged, real=0, *, drawn=None):
    """(verdicts, samplingMeta) of one contested stratum: size N, judged n of which real are REAL."""
    drawn = judged if drawn is None else drawn
    items = {f'i{i}': {'isSentinel': False, 'stratum': 'contested', 'paperHash': PAPER, 'clusterId': f'c{i}'}
             for i in range(drawn)}
    totals = {name: {'N': 0, 'n': 0} for name in mod.STRATA}
    totals['contested'] = {'N': size, 'n': drawn}
    meta = {'schema': mod.META_SCHEMA, 'seed': 's', 'items': items, 'stratumTotals': totals, 'nPopulation': size,
            'priorExcludedCount': 0, 'priorExcludedPairs': []}
    return [{'itemId': f'i{i}', 'verdict': REAL if i < real else FP} for i in range(judged)], meta


def _all_keys(value):
    if isinstance(value, dict):
        return set(value) | {key for child in value.values() for key in _all_keys(child)}
    if isinstance(value, list):
        return {key for child in value for key in _all_keys(child)}
    return set()


class ClusterTests(unittest.TestCase):
    def test_same_per_run_id_on_other_pages_never_merges(self):
        for key in ('id', 'findingId', 'candidateId', 'reportNumber'):
            left = {key: 'F-1', 'page': 3, 'quote': 'the mean age was 41.2 years'}
            right = {key: 'F-1', 'page': 7, 'quote': 'we randomised 300 patients'}
            clusters = mod.cluster_paper_findings(PAPER, [_run('r1', left), _run('r2', right)])
            self.assertEqual(sorted(row['pageIndex'] for row in clusters), [2, 6], key)

    def test_single_run_works_and_keeps_member_metadata(self):
        finding = _finding('F-1', 'n = 300 patients', provenance='sensor', quoteStatus='verified',
                           codeVerification={'status': 'consistent'}, locationLabel='Table 2', findingType='MATH')
        (cluster,) = mod.cluster_paper_findings(PAPER, [_run('r1', finding, modelFamily='gpt', isChampion=True)])
        self.assertEqual((cluster['agreementRatio'], cluster['runCount']), (1.0, 1))
        self.assertEqual(cluster['families'], ['gpt'])
        self.assertEqual(cluster['provenance'], ['sensor'])
        self.assertTrue(cluster['codeVerifyConflict'] and cluster['contested'] and cluster['championPresent'])
        self.assertFalse(cluster['challengerPresent'])
        self.assertEqual((cluster['locationLabel'], cluster['defectType']), ('Table 2', 'MATH'))
        (member,) = cluster['members']
        self.assertEqual((member['runId'], member['originalFindingId'], member['quoteStatus']), ('r1', 'F-1', 'verified'))

    def test_metadata_stays_aligned_across_runs(self):
        quotes = ['alpha beta gamma delta', 'one two three four', 'red green blue white']
        runs = [_run('r1', *[_finding(f'a{i}', q, claim=f'c{i}') for i, q in enumerate(quotes)]),
                _run('r2', *[_finding(f'b{i}', q, claim=f'c{i}') for i, q in reversed(list(enumerate(quotes)))])]
        clusters = mod.cluster_paper_findings(PAPER, runs)
        self.assertEqual(len(clusters), 3)
        for cluster in clusters:
            index = quotes.index(cluster['canonicalQuote'])
            self.assertEqual(cluster['claim'], f'c{index}')
            self.assertEqual({m['originalFindingId'] for m in cluster['members']}, {f'a{index}', f'b{index}'})
            self.assertEqual(cluster['agreementRatio'], 1.0)
        self.assertEqual([c['clusterId'] for c in clusters],
                         [c['clusterId'] for c in mod.cluster_paper_findings(PAPER, runs[::-1])])

    def test_empty_quotes_on_one_page_get_distinct_ids(self):
        run = _run('r1', _finding('F-1', '', locationLabel='Table 2', claim='sum is off'),
                   _finding('F-2', '', locationLabel='Fig 1', claim='sum is off'))
        ids = [row['clusterId'] for row in mod.cluster_paper_findings(PAPER, [run])]
        self.assertEqual(len(set(ids)), 2)
        self.assertFalse(any('#' in cluster_id for cluster_id in ids))

    def test_colliding_base_ids_get_a_suffix_and_a_valid_packet(self):
        blank = {'page': 3, 'quote': '', 'claim': 'same', 'locationLabel': 'Table 2'}
        clusters = mod.cluster_paper_findings(PAPER, [_run('r1', blank, dict(blank), dict(blank))])
        base = clusters[0]['clusterId']
        self.assertEqual([row['clusterId'] for row in clusters], [base, f'{base}#2', f'{base}#3'])
        self.assertEqual(len(mod.sample_weekly_batch(clusters, seed='w1')['packet']['items']), 3)

    def test_clean_rows_are_not_allegations_and_no_verdict_is_emitted(self):
        runs = [_run('r1', _finding('F-1', 'the mean age was 41.2 years', verdictLabel='아님')),
                _run('r2', _finding('F-1', 'the mean age was 41.2 years', verdictLabel='맞음'))]
        (cluster,) = mod.cluster_paper_findings(PAPER, runs)
        self.assertEqual(cluster['agreementRatio'], 0.5)
        self.assertFalse({'verdict', 'verdictLabel', 'decision', 'consensus'} & _all_keys(cluster))


    def test_claim_signature(self):
        cases = [
            ('wrong p', ('', 'p_value', (), '')),
            ('p값이 0.050', ('', 'p_value', ('0.05',), '')),
            ('wrong N', ('', 'sample_size', (), '')),
            ('분모가 1,200이 아니다', ('', 'sample_size', ('1200',), '')),
            ('12.50% is too high', ('', 'percentage', ('12.5',), 'higher')),
            ('Table 2: the 95% CI is missing', ('', 'ci', (), 'missing')),
            ('합계가 불일치', ('', 'total_sum', (), 'mismatch')),
            ('OR 1.2 or 1.3', ('', 'ratio', ('1.2', '1.3'), '')),
            ('higher in the text, lower in the table', ('', 'other', (), '')),
        ]
        for claim, expected in cases:
            self.assertEqual(mod._claim_sig('', claim), expected, claim)
        self.assertEqual(len(mod._claim_sig('D1', '1 2 3 4 5 6 7 8')[2]), 6)

    def test_conflicting_claims_on_one_quote_stay_apart(self):
        quote = 'the response rate was 45 in the treated group'
        pairs = [('rate is too high', 'rate is too low'), ('wrong p', 'wrong N'), ('should be 40', 'should be 50')]
        for left, right in pairs:
            runs = [_run('r1', _finding('F-1', quote, claim=left)), _run('r2', _finding('F-1', quote, claim=right))]
            ids = {row['clusterId'] for row in mod.cluster_paper_findings(PAPER, runs)}
            self.assertEqual(len(ids), 2, left)
        families = [_run(kind, _finding('F-1', quote, claim='off', findingType=kind)) for kind in ('D1', 'D2')]
        self.assertEqual(len(mod.cluster_paper_findings(PAPER, families)), 2)

    def test_a_long_quote_does_not_bridge_two_short_ones(self):
        quotes = ['endpoint a', 'endpoint a versus therapy b', 'therapy b']
        runs = [_run(f'r{i}', _finding('F-1', quote, claim='off')) for i, quote in enumerate(quotes)]
        for order in itertools.permutations(runs):
            clusters = mod.cluster_paper_findings(PAPER, list(order))
            self.assertEqual([len(row['members']) for row in clusters], [2, 1])

    def test_paper_and_supplement_pages_are_different_places(self):
        runs = [_run('r1', _finding('F-1', 'the mean age was 41.2 years')),
                _run('r2', _finding('F-1', 'the mean age was 41.2 years', supplementName='S1'))]
        self.assertEqual(len({row['clusterId'] for row in mod.cluster_paper_findings(PAPER, runs)}), 2)

    def test_ledger_id_is_inherited_only_one_to_one(self):
        ledger = _ledger(('1' * 16, FP, 'the mean age was 41.2 years'))
        longer = _run('r1', _finding('F-1', 'overall the mean age was 41.2 years', claim='off'))
        (cluster,) = mod.cluster_paper_findings(PAPER, [longer], ledger=ledger)
        self.assertEqual(cluster['clusterId'], '1' * 16)
        # Two clusters, one entry.
        two = _run('r1', _finding('F-1', 'the mean age was 41.2 years', claim='too high'),
                   _finding('F-2', 'the mean age was 41.2 years', claim='too low'))
        ids = {row['clusterId'] for row in mod.cluster_paper_findings(PAPER, [two], ledger=ledger)}
        self.assertEqual((len(ids), '1' * 16 in ids), (2, False))
        # One cluster, two entries.
        ledger = _ledger(('1' * 16, FP, 'the mean age was 41.2 years'), ('2' * 16, REAL, 'mean age was 41.2 years'))
        (cluster,) = mod.cluster_paper_findings(PAPER, [longer], ledger=ledger)
        self.assertNotIn(cluster['clusterId'], ledger['papers'][PAPER])

    def test_one_family_repeating_itself_is_contested(self):
        finding = _finding('F-1', 'the mean age was 41.2 years')
        same = [_run(f'r{i}', finding, modelFamily=name) for i, name in enumerate(['gpt', 'GPT', 'gpt'])]
        (cluster,) = mod.cluster_paper_findings(PAPER, same)
        self.assertEqual((cluster['familyCount'], cluster['totalFamilyCount']), (1, 1))
        self.assertEqual(cluster['withinFamilyReplication'], 3)
        self.assertTrue(cluster['singleFamilyOnly'] and cluster['contested'])
        self.assertEqual(mod._stratum_of(cluster), 'contested')
        (cluster,) = mod.cluster_paper_findings(PAPER, [*same, _run('r9', finding, model='claude')])
        self.assertEqual((cluster['agreementRatio'], mod._stratum_of(cluster)), (1.0, 'high_consensus'))
        (cluster,) = mod.cluster_paper_findings(PAPER, [*same, _run('r9', model='claude')])
        self.assertEqual((cluster['agreementRatio'], cluster['supportingRunCount']), (0.5, 3))

    def test_auto_refuted_goes_to_contested_before_rank_decider(self):
        refutation = {'status': 'auto_refuted_candidate', 'reason': 'x'}
        live = _finding('F-1', 'the mean age was 41.2 years', refutation=refutation)
        gone = _finding('F-2', 'we randomised 300 patients')
        run = _run('r1', live, isChampion=True, refutedCandidates=[live, {**gone, 'refutation': refutation}, gone])
        (cluster,) = mod.cluster_paper_findings(PAPER, [run])
        self.assertNotEqual(cluster['championPresent'], cluster['challengerPresent'])
        self.assertEqual((cluster['autoRefuted'], mod._stratum_of(cluster)), (True, 'contested'))
        clusters = mod.cluster_paper_findings(PAPER, [run], include_refuted=True)
        self.assertEqual(sorted(m['originalFindingId'] for c in clusters for m in c['members']), ['F-1', 'F-2'])
        self.assertEqual({mod._stratum_of(row) for row in clusters}, {'contested'})


class SampleTests(unittest.TestCase):
    def test_default_batch_is_5_10_5_with_exact_pi(self):
        batch = mod.sample_weekly_batch(_pool(), seed='w1')
        meta = batch['samplingMeta']
        self.assertEqual(meta['stratumTotals'], {
            'high_consensus': {'N': 40, 'n': 5}, 'contested': {'N': 30, 'n': 10}, 'rank_decider': {'N': 10, 'n': 5}})
        self.assertEqual({row['stratum']: row['pi'] for row in meta['items'].values()},
                         {'high_consensus': 5 / 40, 'contested': 10 / 30, 'rank_decider': 5 / 10})
        self.assertEqual({item['itemId'] for item in batch['packet']['items']}, set(meta['items']))
        self.assertEqual(batch, mod.sample_weekly_batch(_pool()[::-1], seed='w1'))
        self.assertNotEqual(set(meta['items']), set(mod.sample_weekly_batch(_pool(), seed='w2')['samplingMeta']['items']))

    def test_strata_are_exclusive_in_priority_order(self):
        cases = [
            (dict(ratio=0.5, champion=True, conflict=True), 'rank_decider'),
            (dict(ratio=0.5, champion=True, challenger=True), 'contested'),
            (dict(conflict=True), 'contested'),
            (dict(champion=True, challenger=True), 'high_consensus'),
        ]
        for fields, expected in cases:
            self.assertEqual(mod._stratum_of(_pool_cluster(1, **fields)), expected)

    def test_small_stratum_is_taken_whole(self):
        totals = mod.sample_weekly_batch(_pool(high=2, contested=0, rank=9), seed='w1')['samplingMeta']['stratumTotals']
        self.assertEqual(totals['high_consensus'], {'N': 2, 'n': 2})
        self.assertEqual(totals['contested'], {'N': 0, 'n': 0})

    def test_ledger_verdicts_leave_the_pool(self):
        pool = _pool()
        ledger = _ledger((pool[0]['clusterId'], 'pure_fp', 'q'), (pool[1]['clusterId'], None, 'q'))
        meta = mod.sample_weekly_batch(pool, ledger=ledger, budget=80, quotas=(40, 30, 10), seed='w1')['samplingMeta']
        self.assertEqual(meta['priorExcludedCount'], 1)
        self.assertEqual(meta['stratumTotals']['high_consensus']['N'], 39)
        self.assertNotIn(pool[0]['clusterId'], {row['clusterId'] for row in meta['items'].values()})

    def test_sentinels_share_the_budget_and_stay_blind(self):
        sentinels = [{'paperHash': PAPER, 'pageIndex': 1, 'canonicalQuote': f'known {i}', 'claim': 'c',
                      'defectType': 'D1', 'sentinelExpected': 'pure_fp'} for i in range(6)]
        batch = mod.sample_weekly_batch(_pool(), sentinels=sentinels, seed='w1')
        rows = list(batch['samplingMeta']['items'].values())
        self.assertEqual((len(rows), sum(row['isSentinel'] for row in rows)), (20, 3))
        self.assertEqual([t['n'] for t in batch['samplingMeta']['stratumTotals'].values()], [4, 9, 4])
        hidden = {'pi', 'stratum', 'isSentinel', 'sentinelExpected', 'N_h', 'n_h', 'samplingMeta'}
        self.assertFalse((hidden | swap.ANSWER_KEY_FIELDS) & _all_keys(batch['packet']))
        order = [batch['samplingMeta']['items'][item['itemId']]['stratum'] for item in batch['packet']['items']]
        self.assertGreater(sum(a != b for a, b in zip(order, order[1:])), 3)
        self.assertTrue(all(len(item['findingId']) == 16 for item in batch['packet']['items']))


    def test_blank_seed_is_refused(self):
        for seed in ('', '  '):
            with self.assertRaisesRegex(swap.AdjudicationError, 'seed_required'):
                mod.sample_weekly_batch(_pool(), seed=seed)

    def test_two_week_inclusion_matches_the_recorded_pi(self):
        pool, target, trials = _pool(high=10, contested=0, rank=0), f'{3:016x}', 3000
        drawn, expected = [0, 0], [0.0, 0.0]
        for trial in range(trials):
            ledger = None
            for week in (0, 1):
                meta = mod.sample_weekly_batch(pool, ledger=ledger, budget=2, quotas=(1, 0, 0),
                                               seed=f'{trial}-w{week}')['samplingMeta']
                rows = {row['clusterId']: row for row in meta['items'].values()}
                drawn[week] += target in rows
                pi = next(iter(rows.values()))['pi']
                expected[week] += 0 if ledger and target in ledger['papers'][PAPER] else pi
                ledger = mod.apply_verdicts(ledger, _verdicts(meta, lambda row: FP), meta)['ledger']
        for week in (0, 1):
            self.assertAlmostEqual(drawn[week] / trials, expected[week] / trials, delta=0.02)

    def test_sentinels_do_not_repeat_until_the_pool_runs_out(self):
        def week(seed, **used):
            meta = mod.sample_weekly_batch(_pool(), sentinels=SENTINELS, seed=seed, **used)['samplingMeta']
            return meta, {row['clusterId'] for row in meta['items'].values() if row['isSentinel']}
        first, shown = week('w1')
        second, shown_next = week('w2', prior_meta=[first])
        self.assertEqual((len(shown), len(shown_next), shown & shown_next), (3, 3, set()))
        self.assertFalse(second['sentinelPoolRecycled'])
        third, _ids = week('w3', prior_meta=[first, second])
        self.assertTrue(third['sentinelPoolRecycled'])
        fourth, ids = week('w4', prior_meta=[first], used_sentinel_ids=sorted(shown_next)[:1])
        self.assertTrue(fourth['sentinelPoolRecycled'] and shown_next - set(sorted(shown_next)[:1]) <= ids)

    def test_sentinel_sharing_a_cluster_id_keeps_both_rows_and_stays_blind(self):
        (cluster,) = mod.cluster_paper_findings(PAPER, [_run('r1', _finding('F-1', 'the mean age was 41.2 years'))])
        batch = mod.sample_weekly_batch([cluster], sentinels=[{**cluster, 'sentinelExpected': REAL}], budget=4,
                                        sentinel_ratio=0.25, seed='w1')
        items = batch['packet']['items']
        rows = batch['samplingMeta']['items']
        self.assertEqual({row['clusterId'] for row in rows.values()}, {cluster['clusterId']})
        self.assertEqual(sorted(row['isSentinel'] for row in rows.values()), [False, True])
        self.assertEqual({item['itemId'] for item in items}, set(rows))
        self.assertEqual(len({item['runId'] for item in items}), 2)
        for item in items:
            self.assertRegex(item['runId'], '^[0-9a-f]{12}$')

    def test_same_cluster_id_in_two_papers_keeps_both(self):
        meta = mod.sample_weekly_batch([_pool_cluster(1), _pool_cluster(1, paper=OTHER)], seed='w1')['samplingMeta']
        self.assertEqual((meta['nPopulation'], len(meta['items'])), (2, 2))

    def test_reworded_repeat_is_prior_but_an_unjudged_lookalike_is_not(self):
        judged = {**_pool_cluster(2), 'canonicalQuote': 'the mean age was 41.2 years', 'claim': 'off'}
        lookalike = {**judged, 'clusterId': 'e' * 16, 'canonicalQuote': 'mean age was 41.2 years'}
        ledger = _ledger((judged['clusterId'], FP, judged['canonicalQuote']))
        meta = mod.sample_weekly_batch([lookalike], ledger=ledger, seed='w1')['samplingMeta']
        self.assertEqual((meta['priorExcludedPairs'], meta['nPopulation']), ([[PAPER, judged['clusterId']]], 1))
        self.assertTrue(mod.estimate_ht_precision([], meta, prior_ledger=ledger)['complete'])
        meta = mod.sample_weekly_batch([judged, lookalike], ledger=ledger, seed='w1')['samplingMeta']
        self.assertEqual((meta['priorExcludedCount'], meta['nPopulation']), (1, 2))
        self.assertEqual([row['clusterId'] for row in meta['items'].values()], ['e' * 16])


class EstimateTests(unittest.TestCase):
    def test_hand_computed_shares_and_ratio(self):
        meta = mod.sample_weekly_batch(_pool(), seed='w1')['samplingMeta']
        by_stratum = {'high_consensus': 'real_source_defect', 'contested': 'pure_fp', 'rank_decider': 'spin_boundary'}
        result = mod.estimate_ht_precision(_verdicts(meta, lambda row: by_stratum[row['stratum']]), meta)
        self.assertEqual(result['nTotal'], 80)
        self.assertEqual(result['htCategoryShares'],
                         {'real_source_defect': 0.5, 'spin_boundary': 0.125, 'gold_error': 0.0, 'pure_fp': 0.375})
        self.assertEqual((result['precisionLowerBound'], result['precisionUpperBound']), (0.5, 0.625))
        self.assertAlmostEqual(result['hardPrecision'], 40 / 70)
        self.assertEqual((result['estimatorKind'], result['hardPrecisionKind']), ('ht_fixed_denominator', 'ht_ratio'))
        self.assertEqual(result['byStratum']['contested']['weight'], 3.0)
        self.assertIsNone(result['sentinelAccuracy'])

    def test_shares_are_unbiased_over_seeds(self):
        pool = _pool(high=12, contested=12, rank=6)
        truth = {row['clusterId']: 'real_source_defect' if index % 3 == 0 else 'pure_fp' for index, row in enumerate(pool)}
        lower = []
        for seed in range(400):
            meta = mod.sample_weekly_batch(pool, seed=str(seed), budget=8)['samplingMeta']
            result = mod.estimate_ht_precision(_verdicts(meta, lambda row: truth[row['clusterId']]), meta)
            self.assertAlmostEqual(sum(result['htCategoryShares'].values()), 1.0)
            lower.append(result['precisionLowerBound'])
        self.assertAlmostEqual(sum(lower) / len(lower), 10 / 30, delta=0.03)

    def test_no_hard_verdict_gives_none_and_sentinels_stay_out(self):
        sentinel = {'paperHash': PAPER, 'pageIndex': 1, 'canonicalQuote': 'known', 'claim': 'c', 'defectType': 'D1',
                    'sentinelExpected': 'pure_fp'}
        meta = mod.sample_weekly_batch(_pool(), sentinels=[sentinel], seed='w1')['samplingMeta']
        choose = {True: 'pure_fp', False: 'spin_boundary'}
        result = mod.estimate_ht_precision(_verdicts(meta, lambda row: choose[row['isSentinel']]), meta)
        self.assertIsNone(result['hardPrecision'])
        self.assertEqual((result['sentinelAccuracy'], result['sentinelCount']), (1.0, 1))
        self.assertEqual(result['htCategoryShares']['spin_boundary'], 1.0)

    def test_unjudged_items_and_unrepresented_strata(self):
        meta = mod.sample_weekly_batch(_pool(), seed='w1')['samplingMeta']
        rows = _verdicts(meta, lambda row: {'rank_decider': 'abstain'}.get(row['stratum'], 'pure_fp'))
        dropped = next(r for r in rows if meta['items'][r['itemId']]['stratum'] == 'contested')
        rows.remove(dropped)
        result = mod.estimate_ht_precision(rows, meta)
        self.assertEqual(result['unrepresentedStrata'], ['rank_decider'])
        self.assertEqual((result['nTotal'], result['complete'], result['estimatorKind']), (80, False, 'ht_incomplete'))
        self.assertIsNone(result['htCategoryShares'])
        self.assertEqual(len(result['unjudgedItemIds']), 6)
        empty = mod.estimate_ht_precision([], meta)
        self.assertEqual((empty['nTotal'], empty['precisionLowerBound'], empty['hardPrecision']), (80, None, None))
        self.assertEqual(empty['nonresponseBounds'], {'real': [0.0, 1.0], 'realPlusSpin': [0.0, 1.0]})

    def test_prior_ledger_counts_once_even_after_apply(self):
        pool = _pool()
        prior = _ledger(*[(row['clusterId'], 'real_source_defect', 'q') for row in pool[:10]], ('f' * 16, 'pure_fp', 'q'))
        meta = mod.sample_weekly_batch(pool, ledger=prior, seed='w1')['samplingMeta']
        rows = _verdicts(meta, lambda row: 'pure_fp')
        before = mod.estimate_ht_precision(rows, meta, prior_ledger=prior)
        self.assertEqual((before['nPrior'], before['nTotal']), (10, 80))
        self.assertEqual(before['precisionLowerBound'], 10 / 80)
        self.assertEqual(before['hardPrecision'], 10 / 80)
        after = mod.apply_verdicts(prior, rows, meta)['ledger']
        self.assertEqual(mod.estimate_ht_precision(rows, meta, prior_ledger=after), before)


    def test_partial_response_gives_bounds_only(self):
        verdicts, meta = _judged_week(98, 1, 1, drawn=2)
        meta['stratumTotals']['high_consensus'] = {'N': 2, 'n': 2}
        meta['nPopulation'] = 100
        for i in range(2):
            meta['items'][f'h{i}'] = {'isSentinel': False, 'stratum': 'high_consensus'}
            verdicts.append({'itemId': f'h{i}', 'verdict': FP})
        meta['items']['s0'] = {'isSentinel': True, 'sentinelExpected': FP}
        result = mod.estimate_ht_precision(verdicts, meta)
        self.assertEqual((result['estimatorKind'], result['complete'], result['nTotal']), ('ht_incomplete', False, 100))
        self.assertEqual(result['nonresponseBounds'], {'real': [0.01, 0.98], 'realPlusSpin': [0.01, 0.98]})
        self.assertEqual((result['unjudgedItemIds'], result['unjudgedSentinelItemIds']), (['i1'], ['s0']))
        for key in ('htCategoryShares', 'precisionLowerBound', 'precisionUpperBound', 'hardPrecision', 'variance', 'se',
                    'jeffreysPosteriorPredictiveCi95'):
            self.assertIsNone(result[key], key)

    def test_unjudged_sentinel_does_not_block_completion(self):
        verdicts, meta = _judged_week(4, 2, 1)
        meta['items']['s0'] = {'isSentinel': True, 'sentinelExpected': FP}
        self.assertTrue(mod.estimate_ht_precision(verdicts, meta)['complete'])

    def test_empty_population(self):
        result = mod.estimate_ht_precision([], mod.sample_weekly_batch([], seed='w1')['samplingMeta'])
        self.assertEqual((result['complete'], result['nTotal'], result['nonresponseBounds']), (False, 0, None))
        self.assertIsNone(result['htCategoryShares'])

    def test_prior_verdicts_count_in_the_interval_and_must_be_supplied(self):
        pool = _pool()
        prior = _ledger(*[(row['clusterId'], REAL, 'q') for row in pool[:10]])
        # The same clusterId under another paper is another cluster.
        prior['papers'][OTHER] = {pool[0]['clusterId']: {**prior['papers'][PAPER][pool[0]['clusterId']]}}
        meta = mod.sample_weekly_batch(pool, ledger=prior, budget=280, quotas=(1, 1, 1), seed='w1')['samplingMeta']
        rows = _verdicts(meta, lambda row: FP)
        result = mod.estimate_ht_precision(rows, meta, prior_ledger=prior)
        self.assertEqual((result['nPrior'], result['nTotal'], result['variance']), (10, 80, 0.0))
        self.assertEqual(result['jeffreysPosteriorPredictiveCi95'],
                         {'real': [0.125, 0.125], 'realPlusSpin': [0.125, 0.125]})
        without = mod.estimate_ht_precision(rows, meta)
        self.assertEqual((without['complete'], without['missingPriorCount']), (False, 10))

    def test_jeffreys_interval_and_design_variance(self):
        verdicts, meta = _judged_week(10, 9, 9)
        result = mod.estimate_ht_precision(verdicts, meta)
        low, high = result['jeffreysPosteriorPredictiveCi95']['real']
        self.assertGreaterEqual(low, 0.9)
        self.assertEqual(high, 1.0)
        self.assertEqual(result, mod.estimate_ht_precision(verdicts, meta))
        # s^2 = 1/3 with n = 4, N = 10: (1 - 4/10) * (1/3) / 4
        self.assertAlmostEqual(mod.estimate_ht_precision(*_judged_week(10, 4, 2))['variance'], 0.05)
        single = mod.estimate_ht_precision(*_judged_week(10, 1, 1))
        self.assertEqual((single['complete'], single['variance'], single['se']), (True, None, None))


class CombineTests(unittest.TestCase):
    def test_equal_weights_stay_unbiased_when_sample_size_adapts(self):
        units = [REAL] * 3 + [FP] * 3
        cache = {}

        def week(drawn):
            key = (len(drawn), sum(verdict == REAL for verdict in drawn))
            if key not in cache:
                cache[key] = mod.estimate_ht_precision(*_judged_week(6, *key))
            return cache[key]

        combined, pooled = [], []
        firsts = list(itertools.combinations(units, 2))
        for first in firsts:
            size = 1 if first == (REAL, REAL) else 5
            seconds = list(itertools.combinations(units, size))
            for second in seconds:
                chance = 1 / len(firsts) / len(seconds)
                combined.append(chance * mod.combine_weekly_estimates([week(first), week(second)])['estimate'])
                pooled.append(chance * sum(verdict == REAL for verdict in first + second) / (2 + size))
        self.assertAlmostEqual(sum(combined), 0.5, places=12)
        self.assertGreater(abs(sum(pooled) - 0.5), 0.01)

    def test_variance_estimand_and_refusals(self):
        weeks = [mod.estimate_ht_precision(*_judged_week(10, 4, 2)), mod.estimate_ht_precision(*_judged_week(10, 5, 5))]
        result = mod.combine_weekly_estimates(weeks, weights=[0.25, 0.75])
        self.assertAlmostEqual(result['estimate'], 0.875)
        self.assertAlmostEqual(result['variance'], 0.05 / 16)
        self.assertEqual((result['ci95'][1] <= 1.0, result['estimand']), (True, 'weighted_mean_of_weekly_rates'))
        self.assertEqual(mod.combine_weekly_estimates(weeks, fixed_population=True)['estimand'], 'population_rate')
        other = mod.estimate_ht_precision(*_judged_week(12, 1, 1))
        mixed = mod.combine_weekly_estimates([*weeks, other], fixed_population=True)
        self.assertEqual(mixed['estimand'], 'weighted_mean_of_weekly_rates')
        self.assertEqual((mixed['complete'], mixed['variance'], mixed['se'], mixed['ci95']), (True, None, None, None))
        for bad in ([1.0], [0.5, 0.6], [-0.5, 1.5]):
            with self.assertRaisesRegex(swap.AdjudicationError, 'weights_invalid'):
                mod.combine_weekly_estimates(weeks, weights=bad)
        for incomplete in ([], [weeks[0], mod.estimate_ht_precision(*_judged_week(10, 1, 1, drawn=2))]):
            result = mod.combine_weekly_estimates(incomplete)
            self.assertEqual((result['complete'], result['unbiased'], result['estimate'], result['ci95']),
                             (False, False, None, None))


class LedgerTests(unittest.TestCase):
    def test_apply_skips_sentinels_and_model_labels_and_is_rerunnable(self):
        sentinel = {'paperHash': PAPER, 'pageIndex': 1, 'canonicalQuote': 'known', 'claim': 'c', 'defectType': 'D1',
                    'sentinelExpected': 'pure_fp'}
        meta = mod.sample_weekly_batch(_pool(), sentinels=[sentinel], seed='w1')['samplingMeta']
        model = {'items': [{'itemId': key, 'preliminary': 'pure_fp', 'category': 'pure_fp', 'finalCategory': None}
                           for key in meta['items']]}
        self.assertEqual(mod.apply_verdicts(None, model, meta)['applied'], 0)
        human = {'items': [{**row, 'finalCategory': 'gold_error'} for row in model['items']]}
        first = mod.apply_verdicts(None, human, meta, decided_at='t1')
        self.assertEqual(first['applied'], 19)
        entries = first['ledger']['papers'][PAPER]
        self.assertEqual(set(entries), {row['clusterId'] for row in meta['items'].values() if not row['isSentinel']})
        self.assertEqual(set(next(iter(entries.values()))), {
            'clusterId', 'pageIndex', 'locationLabel', 'canonicalQuote', 'claim', 'defectType', 'verdict', 'decidedAt'})
        again = mod.apply_verdicts(first['ledger'], human, meta, decided_at='t2')
        self.assertEqual((again['applied'], again['ledger']), (0, first['ledger']))
        changed = mod.apply_verdicts(first['ledger'], _verdicts(meta, lambda row: 'pure_fp'), meta)
        self.assertEqual(changed['revised'][0]['from'], 'gold_error')
        with self.assertRaisesRegex(swap.AdjudicationError, 'verdict_unknown:real'):
            mod.apply_verdicts(None, _verdicts(meta, lambda row: 'real'), meta)

    def test_export_is_positive_only(self):
        ledger = _ledger(('1' * 16, 'real_source_defect', 'the mean age was 41.2 years'), ('2' * 16, 'pure_fp', 'x'))
        ledger['papers'].update(_ledger(('3' * 16, 'gold_error', 'y'), paper=OTHER)['papers'])
        result = mod.export_natural_keys(ledger)
        (key,) = result['keys']
        self.assertEqual((key['keyKind'], key['paperHash'], len(key['defects'])), ('natural-partial', PAPER, 1))
        self.assertEqual(result['skippedNoPositiveDefects'], [OTHER])
        self.assertEqual([row['clusterId'] for row in result['goldV2Candidates']], ['3' * 16])
        self.assertEqual(mod.export_natural_keys(ledger, OTHER)['keys'], [])
        (gold,) = arena_runner._normalize_gold_ledger(key)
        self.assertEqual((gold['defectId'], gold['pageIndex'], gold['family']), ('1' * 16, 2, 'D1'))
        self.assertEqual(gold['texts'], ['the mean age was 41.2 years'])

    def test_exported_key_reaches_the_grader(self):
        ledger = _ledger(('1' * 16, REAL, 'the mean age was 41.2 years'))
        (key,) = mod.export_natural_keys(ledger)['keys']
        self.assertEqual((key['paper'], key['paperHash']), ({'fileHash': PAPER}, PAPER))
        self.assertEqual((key['defects'][0]['findingType'], key['defects'][0]['defectType']), ('D1', 'D1'))
        grading = {'items': [{'defectId': '1' * 16, 'verdict': 'detected', 'matchedFindingIds': ['F-1']}]}
        metrics = grade_service.compute_run_metrics([{'id': 'F-1'}], key, grading)
        self.assertEqual((metrics['byType']['D1']['detected'], metrics['byType']['D1']['n']), (1, 1))

    def test_another_complaint_about_a_trapped_quote_is_not_a_trap(self):
        quote = 'the response rate was 45 in the treated group'
        ledger = _ledger(('1' * 16, FP, quote))
        ledger['papers'][PAPER]['1' * 16]['claim'] = 'wrong p, should be 0.04'
        claims = {'F-1': 'wrong N', 'F-2': 'p should be 0.2', 'F-3': 'the p value should be 0.040'}
        run = _run('new', *[_finding(key, quote, claim=claim) for key, claim in claims.items()],
                   _finding('F-4', quote, claim='wrong p', findingType='D2'))
        matched = mod.match_known_traps(PAPER, run, ledger)['matchedTraps']
        self.assertEqual([row['findingId'] for row in matched], ['F-3'])

    def test_known_traps_match_by_quote_or_empty_quote_anchor(self):
        blank = _finding('F-9', '', locationLabel='Fig 1', claim='axis is cut')
        (cluster,) = mod.cluster_paper_findings(PAPER, [_run('old', blank)])
        ledger = _ledger(('1' * 16, 'pure_fp', 'the mean age was 41.2 years'),
                         ('2' * 16, 'real_source_defect', 'we randomised 300 patients'),
                         (cluster['clusterId'] + '#2', 'pure_fp', ''))
        ledger['papers'][PAPER][cluster['clusterId'] + '#2'].update(locationLabel='fig  1', claim='axis is cut')
        run = _run('new', _finding('1' * 16, 'unrelated words on another page', page=9),
                   _finding('F-2', 'mean age was 41.2 years'), _finding('F-3', 'we randomised 300 patients'),
                   _finding('F-4', 'the mean age was 41.2 years', page=8), blank,
                   _finding('F-5', '', locationLabel='Table 2', claim='axis is cut'))
        result = mod.match_known_traps(PAPER, run, ledger)
        self.assertEqual([row['findingId'] for row in result['matchedTraps']], ['F-2', 'F-9'])
        self.assertEqual(result['trapHitCount'], 2)
        self.assertEqual(mod.match_known_traps(OTHER, run, ledger)['trapHitCount'], 0)


class CliTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.dir = Path(temp.name)

    def _path(self, name, payload=None):
        path = self.dir / name
        if payload is not None:
            path.write_text(json.dumps(payload), encoding='utf-8')
        return str(path)

    def _cli(self, *argv, code=0):
        out = io.StringIO()
        with redirect_stdout(out):
            self.assertEqual(mod.main(list(argv)), code, out.getvalue())
        return json.loads(out.getvalue())

    def test_whole_week(self):
        shared, solo = 'the mean age was 41.2 years', 'we randomised 300 patients'
        champion = self._path('champion.json', _run('r1', _finding('F-1', shared), _finding('F-2', solo, page=7)))
        challenger = self._path('challenger.json', _run('r2', _finding('F-1', shared)))
        clusters, packet, meta, ledger = map(self._path, ('clusters.json', 'packet.json', 'meta.json', 'ledger.json'))
        self.assertEqual(self._cli('cluster', '--paper-hash', PAPER, '--champion-run', champion,
                                   '--challenger-run', challenger, '--out', clusters)['clusters'], 2)
        sampled = self._cli('sample-weekly', '--clusters', clusters, '--seed', 'w1',
                            '--out', packet, '--meta-out', meta)
        self.assertEqual(sampled['stratumTotals']['rank_decider'], {'N': 1, 'n': 1})
        items = json.loads(Path(packet).read_text(encoding='utf-8'))['items']
        verdicts = self._path('verdicts.json', {'verdicts': [
            {'itemId': item['itemId'], 'verdict': 'pure_fp' if item['quote'] == shared else 'real_source_defect'}
            for item in items]})
        self.assertEqual(self._cli('estimate-precision', '--verdicts', verdicts, '--meta', meta)['hardPrecision'], 0.5)
        applied = self._cli('apply-verdicts', '--ledger', ledger, '--verdicts', verdicts, '--meta', meta)
        self.assertEqual((applied['applied'], applied['ledgerCreated']), (2, True))
        (written,) = self._cli('export-key', '--ledger', ledger, '--out-dir', self._path('keys'))['written']
        self.assertEqual(json.loads(Path(written).read_text(encoding='utf-8'))['defects'][0]['quote'], solo)
        self.assertEqual(self._cli('match-known-traps', '--paper-hash', PAPER, '--run', challenger,
                                   '--ledger', ledger)['trapHitCount'], 1)
        next_week = self._cli('sample-weekly', '--clusters', clusters, '--ledger', ledger, '--seed', 'w2',
                              '--prior-meta', meta, '--out', packet, '--meta-out', meta)
        self.assertEqual((next_week['items'], next_week['priorExcludedCount']), (0, 2))

    def test_ledger_refuted_and_combine_options(self):
        refuted = _finding('F-1', 'overall the mean age was 41.2 years')
        run = self._path('run.json', _run('r1', refutedCandidates=[refuted]))
        ledger = self._path('ledger.json', _ledger(('1' * 16, FP, 'the mean age was 41.2 years')))
        out = self._path('clusters.json')
        cluster = ('cluster', '--paper-hash', PAPER, '--run', run, '--ledger', ledger, '--out', out)
        self.assertEqual(self._cli(*cluster)['clusters'], 0)
        self._cli(*cluster, '--include-refuted')
        self.assertEqual(json.loads(Path(out).read_text(encoding='utf-8'))['clusters'][0]['clusterId'], '1' * 16)
        weeks = [self._path(f'e{i}.json', mod.estimate_ht_precision(*_judged_week(10, 4, i))) for i in (1, 3)]
        combined = self._cli('combine-precision', '--estimate', weeks[0], '--estimate', weeks[1],
                             '--weights', '0.5', '0.5', '--fixed-population')
        self.assertEqual((combined['estimate'], combined['estimand']), (0.5, 'population_rate'))

    def test_wrong_files_fail_and_leave_the_file_alone(self):
        notes = self._path('notes.json', {'schema': 'something-else'})
        verdicts = self._path('verdicts.json', [])
        meta = self._path('meta.json', mod.sample_weekly_batch(_pool(), seed='w1')['samplingMeta'])
        self._cli('apply-verdicts', '--ledger', notes, '--verdicts', verdicts, '--meta', meta, code=2)
        self.assertEqual(json.loads(Path(notes).read_text(encoding='utf-8')), {'schema': 'something-else'})
        self.assertIn('run_without_findings', self._cli('cluster', '--paper-hash', PAPER, '--run', notes,
                                                        '--out', self._path('c.json'), code=2)['error'])


if __name__ == '__main__':
    unittest.main()
