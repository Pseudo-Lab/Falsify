"""Weekly stratified adjudication loop: clustering, sampling, estimates, ledger, keys, traps."""
from __future__ import annotations

from contextlib import redirect_stdout
import io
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
        self.assertEqual(len(mod.sample_weekly_batch(clusters)['packet']['items']), 3)

    def test_clean_rows_are_not_allegations_and_no_verdict_is_emitted(self):
        runs = [_run('r1', _finding('F-1', 'the mean age was 41.2 years', verdictLabel='아님')),
                _run('r2', _finding('F-1', 'the mean age was 41.2 years', verdictLabel='맞음'))]
        (cluster,) = mod.cluster_paper_findings(PAPER, runs)
        self.assertEqual(cluster['agreementRatio'], 0.5)
        self.assertFalse({'verdict', 'verdictLabel', 'decision', 'consensus'} & _all_keys(cluster))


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
        totals = mod.sample_weekly_batch(_pool(high=2, contested=0, rank=9))['samplingMeta']['stratumTotals']
        self.assertEqual(totals['high_consensus'], {'N': 2, 'n': 2})
        self.assertEqual(totals['contested'], {'N': 0, 'n': 0})

    def test_ledger_verdicts_leave_the_pool(self):
        pool = _pool()
        ledger = _ledger((pool[0]['clusterId'], 'pure_fp', 'q'), (pool[1]['clusterId'], None, 'q'))
        meta = mod.sample_weekly_batch(pool, ledger=ledger, budget=80, quotas=(40, 30, 10))['samplingMeta']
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
        meta = mod.sample_weekly_batch(_pool(), sentinels=[sentinel])['samplingMeta']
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
        self.assertEqual(result['nTotal'], 70)
        self.assertAlmostEqual(sum(result['htCategoryShares'].values()), 1.0)
        self.assertEqual(len(result['unjudgedItemIds']), 6)
        empty = mod.estimate_ht_precision([], meta)
        self.assertEqual((empty['nTotal'], empty['precisionLowerBound'], empty['hardPrecision']), (0, None, None))

    def test_prior_ledger_counts_once_even_after_apply(self):
        pool = _pool()
        prior = _ledger(*[(row['clusterId'], 'real_source_defect', 'q') for row in pool[:10]], ('f' * 16, 'pure_fp', 'q'))
        meta = mod.sample_weekly_batch(pool, ledger=prior)['samplingMeta']
        rows = _verdicts(meta, lambda row: 'pure_fp')
        before = mod.estimate_ht_precision(rows, meta, prior_ledger=prior)
        self.assertEqual((before['nPrior'], before['nTotal']), (10, 80))
        self.assertEqual(before['precisionLowerBound'], 10 / 80)
        self.assertEqual(before['hardPrecision'], 10 / 80)
        after = mod.apply_verdicts(prior, rows, meta)['ledger']
        self.assertEqual(mod.estimate_ht_precision(rows, meta, prior_ledger=after), before)


class LedgerTests(unittest.TestCase):
    def test_apply_skips_sentinels_and_model_labels_and_is_rerunnable(self):
        sentinel = {'paperHash': PAPER, 'pageIndex': 1, 'canonicalQuote': 'known', 'claim': 'c', 'defectType': 'D1',
                    'sentinelExpected': 'pure_fp'}
        meta = mod.sample_weekly_batch(_pool(), sentinels=[sentinel])['samplingMeta']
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

    def test_known_traps_match_by_quote_or_empty_quote_anchor(self):
        blank = _finding('F-9', '', locationLabel='Fig 1', claim='axis is cut')
        (cluster,) = mod.cluster_paper_findings(PAPER, [_run('old', blank)])
        ledger = _ledger(('1' * 16, 'pure_fp', 'the mean age was 41.2 years'),
                         ('2' * 16, 'real_source_defect', 'we randomised 300 patients'),
                         (cluster['clusterId'] + '#2', 'pure_fp', ''))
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
        sampled = self._cli('sample-weekly', '--clusters', clusters, '--out', packet, '--meta-out', meta)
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
        next_week = self._cli('sample-weekly', '--clusters', clusters, '--ledger', ledger,
                              '--out', packet, '--meta-out', meta)
        self.assertEqual((next_week['items'], next_week['priorExcludedCount']), (0, 2))

    def test_wrong_files_fail_and_leave_the_file_alone(self):
        notes = self._path('notes.json', {'schema': 'something-else'})
        verdicts = self._path('verdicts.json', [])
        meta = self._path('meta.json', mod.sample_weekly_batch(_pool())['samplingMeta'])
        self._cli('apply-verdicts', '--ledger', notes, '--verdicts', verdicts, '--meta', meta, code=2)
        self.assertEqual(json.loads(Path(notes).read_text(encoding='utf-8')), {'schema': 'something-else'})
        self.assertIn('run_without_findings', self._cli('cluster', '--paper-hash', PAPER, '--run', notes,
                                                        '--out', self._path('c.json'), code=2)['error'])


if __name__ == '__main__':
    unittest.main()
