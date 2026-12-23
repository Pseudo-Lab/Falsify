"""Offline checks for natural answer keys, clean controls and pair scoring."""
from __future__ import annotations

import contextlib
import hashlib
import io
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

EVAL_DIR = Path(__file__).resolve().parent
if str(EVAL_DIR) not in sys.path:
    sys.path.insert(0, str(EVAL_DIR))

import natural_key_builder as nk  # noqa: E402
from hosted_runtime.grade_service import _validate_inputs  # noqa: E402
from leak_dependence import mcnemar_exact, wilson_interval  # noqa: E402

SHA_A, SHA_B, SHA_C = 'a' * 64, 'b' * 64, 'c' * 64
PAGES = ['Abstract. We report recall.', 'Table 2 Ablation. Baseline recall was 0.54 on the test set. n = 10.54']


def candidate(**extra):
    return {'defectId': 'E1', 'page': 2, 'locationLabel': 'Table 2', 'before': '0.54', 'after': '0.45',
            'quote': 'Baseline recall was 0.54 on the test set', 'findingType': 'D1', **extra}


def spot_row(**extra):
    return {'title': 'Paper One', 'paper_category': 'Physics', 'error_category': 'Equation / proof',
            'error_location': 'Equation 6', 'error_severity': 'errata',
            'error_annotation': 'Equation 6 uses real arithmetic.', **extra}


def signal(page, excerpt, kind='p_value_mismatch', family='D1'):
    return {'family': family, 'kind': kind, 'pageIndex': page, 'excerpt': excerpt}


def finding(quote, **extra):
    return {'id': 'F-1', 'page': 2, 'quote': quote, 'verdictLabel': '아님', **extra}


class FromSpotTests(unittest.TestCase):
    def test_published_rows_group_into_one_key_per_paper(self):
        report = nk.convert_spot([spot_row(), spot_row(error_category='Figure duplication', error_location='Fig 3')])
        key = report['keys']['Paper One']
        self.assertEqual([d['defectId'] for d in key['defects']], ['N1', 'N2'])
        self.assertEqual([d['findingType'] for d in key['defects']], ['MATH', 'D4-2'])
        self.assertEqual([d['surface'] for d in key['defects']], ['prose', 'figure'])
        self.assertEqual((key['keyKind'], key['keyVersion']), ('natural-partial', 'v1'))
        self.assertEqual(key['source'], {'dataset': 'SPOT', 'confirmedBy': 'SPOT errata'})
        self.assertIn('Equation 6', key['defects'][0]['hitCriteria'])
        self.assertIn('real arithmetic', key['defects'][0]['hitCriteria'])
        self.assertIn('sensor_not_run', key['defects'][0]['difficultyReasons'])
        _validate_inputs(key, [])

    def test_criteria_name_value_and_direction_and_keep_supplied_text(self):
        key = nk.convert_spot_record({'title': 'P', 'errors': [
            candidate(), candidate(defectId='E2', hitCriteria='given')]})
        criteria = key['defects'][0]['hitCriteria']
        for part in ('Table 2', "'0.54'", "'0.45'", '크게'):
            self.assertIn(part, criteria)
        self.assertEqual(key['defects'][1]['hitCriteria'], 'given')

    def test_undetectable_errors_leave_the_defects(self):
        rows = [spot_row(), spot_row(detectability='none'), spot_row(title='Paper Two', detectability='none')]
        report = nk.convert_spot(rows)
        self.assertEqual(report['skippedNoPositiveDefects'], ['Paper Two'])
        key = report['keys']['Paper One']
        self.assertEqual(len(key['defects']), 1)
        self.assertEqual(key['excludedOriginalIssues'], [{
            'id': 'N2', 'page': None, 'location': 'Equation 6', 'quote': '',
            'detail': 'Equation 6 uses real arithmetic.'}])

    def test_repeated_defect_ids_and_unknown_detectability_are_errors(self):
        with self.assertRaisesRegex(ValueError, 'duplicate defectId'):
            nk.convert_spot([spot_row(id='x'), spot_row(id='x')])
        with self.assertRaisesRegex(ValueError, 'detectability'):
            nk.convert_spot([spot_row(detectability='maybe')])


class VerifyCandidateTests(unittest.TestCase):
    def verify(self, *items, pages=PAGES, signals=()):
        return nk.verify_candidates(list(items), pages, sensor_signals=list(signals), paper={'fileHash': SHA_A})

    def test_unique_value_survives_and_is_not_confused_with_longer_numbers(self):
        report = self.verify(candidate())
        self.assertEqual(report['key']['defects'][0]['page'], 2)
        self.assertEqual(report['rejected'], [])
        self.assertEqual(report['key']['paper'], {'fileHash': SHA_A, 'dataset': 'erratum'})

    def test_page_is_located_when_omitted(self):
        report = self.verify(candidate(page=None))
        self.assertEqual(report['key']['defects'][0]['page'], 2)

    def test_rejections(self):
        cases = [
            (candidate(), ['', 'recall 0.54 and 0.54'], 'before_ambiguous'),
            (candidate(page=None), ['0.54', '0.54'], 'before_ambiguous'),
            (candidate(), ['0.54', 'nothing here'], 'before_missing'),
            (candidate(page=9), PAGES, 'before_missing'),
            (candidate(before=''), ['', 'nothing here'], 'before_missing'),
        ]
        for item, pages, reason in cases:
            with self.subTest(reason=reason, pages=pages):
                report = self.verify(item, pages=pages)
                self.assertIsNone(report['key'])
                self.assertEqual(report['rejected'][0]['reason'], reason)
                self.assertEqual(report['skippedNoPositiveDefects'], [SHA_A])

    def test_already_corrected(self):
        report = self.verify(candidate(), pages=['', 'recall was 0.45'])
        self.assertEqual(report['alreadyCorrected'][0]['reason'], 'already_corrected')
        self.assertEqual(report['rejected'], [])

    def test_before_inside_after_is_recognised_as_corrected(self):
        item = candidate(before='improved', after='not improved')
        self.assertTrue(self.verify(item, pages=['', 'It was not improved.'])['alreadyCorrected'])
        self.assertTrue(self.verify(item, pages=['', 'It was improved.'])['key'])

    def test_line_breaks_and_typographic_minus_match(self):
        item = candidate(before='slope of -0.3 units')
        self.assertTrue(self.verify(item, pages=['', 'a slope of\n−0.3 units'])['key'])

    def test_detectability_routing(self):
        report = self.verify(candidate(detectability='external'),
                             candidate(defectId='E2', detectability='none'),
                             candidate(defectId='E3', before='', detectability='none', rationale='raw data lost'))
        self.assertEqual([d['defectId'] for d in report['key']['defects']], ['E1'])
        self.assertEqual([d['id'] for d in report['key']['excludedOriginalIssues']], ['E2', 'E3'])

    def test_surface(self):
        for label, surface in (('표 3', 'table'), ('Fig2d', 'figure'), ('그림 1', 'figure'), ('참고문헌 4', 'citation'),
                               ('Appendix B', 'supplement'), ('보충 자료', 'supplement'), ('Methods', 'prose')):
            self.assertEqual(nk.infer_surface('', label), surface, label)
        self.assertEqual(nk.infer_surface('prose', 'Table 1'), 'prose')

    def test_distance_levels(self):
        prose = {'locationLabel': 'Results'}
        arithmetic = signal(1, 'x', kind='table_sum_mismatch')
        cases = [
            (prose, [signal(1, 'x')], 'L1', 'single_oracle_hit'),
            ({}, [arithmetic], 'L2', 'numeric_recomputation_across_rows_columns'),
            (prose, [signal(1, 'x'), signal(1, 'y')], 'L2', 'multiple_layer0_signals'),
            ({}, [signal(1, 'x')], 'L3', 'cross_surface_reasoning_required'),
            ({}, [signal(0, 'elsewhere')], 'L3', 'cross_surface_no_static_signal'),
            (prose, [signal(2, 'elsewhere')], 'L4', 'no_layer0_signal_fired'),
            (prose, [signal(0, 'Baseline recall was 0.54 on the test set')], 'L1', 'single_oracle_hit'),
            ({'findingType': 'D3'}, [signal(1, 'x')], 'L4', 'no_layer0_detector_for_D3'),
        ]
        for extra, signals, level, reason in cases:
            with self.subTest(level=level, reason=reason):
                defect = self.verify(candidate(**extra), signals=signals)['key']['defects'][0]
                self.assertEqual((defect['difficulty'], defect['difficultyReasons']), (level, [reason]))

    def test_error_pdf_runs_the_sensor_and_binds_the_hash(self):
        import pymupdf
        doc = pymupdf.open()
        doc.new_page().insert_text((72, 72), 'Introduction')
        doc.new_page().insert_text((72, 72), 'The paired contrast was t(38) = 1.10, p = 0.004 in the primary analysis.')
        raw = doc.tobytes()
        item = candidate(locationLabel='Results', before='p = 0.004', after='p = 0.278', quote='')
        report = nk.verify_candidates_pdf([item], raw)
        self.assertEqual(report['key']['paper']['fileHash'], hashlib.sha256(raw).hexdigest())
        defect = report['key']['defects'][0]
        self.assertEqual((defect['difficulty'], defect['difficultyReasons']), ('L1', ['single_oracle_hit']))
        with self.assertRaisesRegex(ValueError, 'candidates name paper'):
            nk.verify_candidates_pdf({'paper': {'fileHash': SHA_A}, 'candidates': [item]}, raw)


class CleanControlTests(unittest.TestCase):
    def test_key_shape_is_accepted_by_the_grader(self):
        keys = nk.make_clean_control_keys([SHA_A.upper(), SHA_A, SHA_B], 'real-original', [SHA_C])
        self.assertEqual(keys[0], {'cleanControl': True, 'controlTier': 'real-original',
                                   'paper': {'fileHash': SHA_A}, 'defects': []})
        self.assertEqual(len(keys), 2)
        _validate_inputs(keys[0], [])

    def test_rejections(self):
        for tier in ('corrected-pair', 'other'):
            with self.assertRaisesRegex(ValueError, 'pair-diff' if tier == 'corrected-pair' else 'controlTier'):
                nk.make_clean_control_keys([SHA_A], tier)
        with self.assertRaisesRegex(ValueError, SHA_B):
            nk.make_clean_control_keys([SHA_A, SHA_B], 'synthetic-clean', {SHA_B.upper()})
        with self.assertRaisesRegex(ValueError, 'SHA-256'):
            nk.make_clean_control_keys(['abc'], 'real-original')

    def test_red_manifest_keeps_the_unedited_source_usable(self):
        ledger = {'sourceSha256': SHA_A, 'fileHash': SHA_A, 'blindPdfSha256': SHA_B, 'defects': []}
        self.assertEqual(nk.red_manifest_hashes(ledger), {SHA_B})
        self.assertEqual(nk.red_manifest_hashes([SHA_B, SHA_C]), {SHA_B, SHA_C})
        with self.assertRaisesRegex(ValueError, 'no edited PDF hash'):
            nk.red_manifest_hashes({'sourceSha256': SHA_A})


class PairDiffTests(unittest.TestCase):
    KEY = {'defects': [candidate()]}
    HIT = finding('Baseline recall was 0.54 on the test set')

    def outcome(self, errors, corrections, key=None):
        row = nk.score_pair_diff(key or self.KEY, errors, corrections)['defects'][0]
        return row['errorFlagged'], row['correctedFlagged']

    def test_error_only_detection(self):
        report = nk.score_pair_diff(self.KEY, [self.HIT], [])
        self.assertTrue(report['defects'][0]['pairDetected'])
        self.assertEqual(report['error_only'], 1)
        self.assertEqual(report['mcnemar'], mcnemar_exact(1, 0))
        self.assertEqual(report['wilson95'], wilson_interval(1, 1))

    def test_shared_run_ids_do_not_link_unrelated_findings(self):
        self.assertEqual(self.outcome([self.HIT], [finding('Funding statement is absent')]), (True, False))
        self.assertEqual(self.outcome([finding('Funding statement is absent')], []), (False, False))

    def test_shotgun_finding_on_the_corrected_pdf_cancels(self):
        cases = {
            'after': finding('0.45'),
            'location': finding('Every value here looks off', locationLabel='표 2'),
            'location in quote': finding('Table 2 Ablation'),
            'anchor': finding('Baseline recall was'),
        }
        for name, item in cases.items():
            with self.subTest(name):
                report = nk.score_pair_diff(self.KEY, [self.HIT], [item])
                self.assertTrue(report['defects'][0]['cancelledOut'])
                self.assertEqual((report['error_only'], report['both']), (0, 1))

    def test_neighbouring_labels_and_numbers_do_not_match(self):
        self.assertEqual(self.outcome([self.HIT], [finding('Other', locationLabel='Table 20')]), (True, False))
        self.assertEqual(self.outcome([self.HIT], [finding('10.45')]), (True, False))

    def test_short_values_match_literally(self):
        key = {'defects': [candidate(before='p = 0.004', after='p = 0.278', quote='')]}
        self.assertEqual(self.outcome([finding('p = 0.04')], [], key), (False, False))
        self.assertEqual(self.outcome([finding('was p = 0.004.')], [finding('p = 0.0278')], key), (True, False))

    def test_pages_are_compared_zero_based(self):
        quote = self.HIT['quote']
        self.assertEqual(self.outcome([{'pageIndex': 1, 'quote': quote}], []), (True, False))
        self.assertEqual(self.outcome([{'pageIndex': 2, 'quote': quote}], []), (False, False))
        self.assertEqual(self.outcome([{'page': 1, 'quote': quote}], []), (False, False))
        self.assertEqual(self.outcome([{'quote': quote}], []), (True, False))

    def test_findings_that_confirm_the_text_are_not_flags(self):
        self.assertEqual(self.outcome([finding(self.HIT['quote'], verdictLabel='맞음')], []), (False, False))

    def test_aggregate_counts(self):
        words = ('alpha', 'bravo', 'delta', 'gamma')
        key = {'defects': [{'defectId': word, 'page': None, 'before': f'{word} mortality 11', 'after': f'{word} mortality 12'}
                           for word in words]}
        report = nk.score_pair_diff(
            key, [{'quote': 'alpha mortality 11'}, {'quote': 'bravo mortality 11'}],
            [{'quote': 'bravo mortality 12'}, {'quote': 'delta mortality 12'}])
        self.assertEqual([report[name] for name in ('error_only', 'corrected_only', 'both', 'neither')], [1, 1, 1, 1])
        self.assertEqual(report['mcnemar'], mcnemar_exact(1, 1))
        self.assertEqual(report['wilson95'], wilson_interval(1, 4))

    def test_empty_key_and_unmatchable_defect(self):
        self.assertIsNone(nk.score_pair_diff({'defects': []}, [], [])['wilson95'])
        with self.assertRaisesRegex(ValueError, 'verify-candidates'):
            nk.score_pair_diff({'defects': [{'defectId': 'N1'}]}, [], [])


class CommandLineTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)

    def save(self, name, value):
        path = self.root / name
        path.write_text(value if isinstance(value, str) else json.dumps(value), encoding='utf-8')
        return str(path)

    def run_cli(self, *argv):
        out, err = io.StringIO(), io.StringIO()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            code = nk.main([str(arg) for arg in argv])
        return code, json.loads(out.getvalue()) if code == 0 else err.getvalue()

    def test_from_spot_reads_array_and_jsonl_and_writes_only_positive_keys(self):
        rows = [spot_row(fileHash=SHA_A), spot_row(title='No hash'), spot_row(title='Hidden', detectability='none')]
        for name, text in (('a.json', json.dumps(rows)), ('b.jsonl', '\n'.join(map(json.dumps, rows)))):
            out = self.root / name.split('.')[0]
            code, report = self.run_cli('from-spot', '--input', self.save(name, text), '--out-dir', out)
            self.assertEqual(code, 0)
            self.assertEqual(report['skippedNoPositiveDefects'], ['Hidden'])
            self.assertEqual(list(report['missingFileHash']), ['No hash'])
            files = sorted(out.glob('*.json'))
            self.assertEqual(len(files), 2)
            self.assertNotIn(b'\r', files[0].read_bytes())
            self.assertTrue(all(json.loads(path.read_text(encoding='utf-8'))['defects'] for path in files))

    def test_verify_then_pair_diff(self):
        code, report = self.run_cli(
            'verify-candidates', '--candidates', self.save('c.json', {'paper': {'fileHash': SHA_A}, 'candidates': [candidate()]}),
            '--error-pages', self.save('p.json', PAGES), '--sensor-signals', self.save('s.json', []),
            '--out-dir', self.root / 'keys', '--key-version', 'v2')
        self.assertEqual(code, 0)
        key = report['written'][0]
        self.assertEqual(json.loads(Path(key).read_text(encoding='utf-8'))['keyVersion'], 'v2')
        findings = self.save('e.json', {'findings': [PairDiffTests.HIT]})
        argv = ['pair-diff', '--answer-key', key, '--error-findings', findings, '--corrected-findings']
        code, report = self.run_cli(*argv, self.save('f.json', []), '--out', self.root / 'out.json')
        self.assertEqual((code, report['error_only'], report['mcnemar']), (0, 1, list(mcnemar_exact(1, 0))))
        self.assertTrue((self.root / 'out.json').exists())
        code, error = self.run_cli(*argv, self.save('g.json', {'other': []}))
        self.assertEqual(code, 2)
        self.assertIn('no findings list', error)

    def test_clean_control(self):
        manifest = self.save('red.json', {'sourceSha256': SHA_A, 'blindPdfSha256': SHA_B})
        argv = ['make-clean-control', '--tier', 'real-original', '--red-manifest', manifest,
                '--out-dir', self.root / 'clean', '--hashes', SHA_A]
        self.assertEqual(self.run_cli(*argv)[0], 0)
        self.assertEqual(len(list((self.root / 'clean').glob('*.json'))), 1)
        code, error = self.run_cli(*argv, SHA_B)
        self.assertEqual(code, 2)
        self.assertIn('RED-edited', error)

    def test_script_runs_from_another_directory(self):
        done = subprocess.run([sys.executable, str(EVAL_DIR / 'natural_key_builder.py'), '--help'],
                              cwd=self.root, capture_output=True, text=True)
        self.assertEqual(done.returncode, 0, done.stderr)


if __name__ == '__main__':
    unittest.main()
