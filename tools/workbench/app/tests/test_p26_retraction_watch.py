import csv
import io
import json
from contextlib import closing, redirect_stdout
from pathlib import Path
import runpy
import sqlite3
import sys
import tempfile
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'local'))
import retraction_watch_index as rw

TITLE = 'Long-term changes in coastal flood risk'


class RetractionWatchTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.db = Path(temp.name) / 'index #1.sqlite'
        self.csv = self.db.with_suffix('.csv')
        with self.csv.open('w', encoding='utf-8-sig', newline='') as out:
            writer = csv.writer(out)
            writer.writerow(['Record ID', 'Title', 'OriginalPaperDOI', 'RetractionDOI', 'OriginalPaperPubMedID',
                             'OriginalPaperDate', 'RetractionDate', 'RetractionNature', 'Reason'])
            writer.writerow(['1', TITLE, ' 10.1000/ORIG ', '10.1000/Notice', '12345', '05/13/2018',
                             '06/09/2020 12:32', 'Retraction', 'Data, methods'])
            writer.writerow(['2', 'Short title', 'unavailable', '', '0', '2018', '2021', 'Withdrawal', ''])
            writer.writerow(['3', 'Changes in flood risk estimates', 'none', 'n/a', '23456', '2019-01-03',
                             '2021-04-15', 'Expression of concern', ''])
            for i, kind in enumerate(['Reinstatement', 'Retraction', 'Withdrawal', 'Erratum', 'Correction', 'Corrigendum'], 4):
                writer.writerow([i, 'Example', '10.1000/lifted' if i <= 5 else f'10.1000/{i}', 'invalid',
                                 '99999' if i in (4, 6) else 'bad', '', '', kind, ''])
        self.meta = rw.build_retraction_watch_db(self.csv, self.db)

    def test_index_and_identifier_precedence(self):
        self.assertEqual(self.meta['rows'], 3)
        with patch.object(sqlite3, 'connect', wraps=sqlite3.connect) as connect:
            hit = rw.lookup_retraction_watch(self.db, doi='10.1000/Orig', pmid=23456)
            connect.assert_called_once_with(self.db.resolve().as_uri() + '?mode=ro&immutable=1', uri=True, timeout=1.0)
        self.assertEqual(hit, dict(matched=True, matchBasis='doi', recordId='1', originalDoi='10.1000/orig',
                                   retractionDoi='10.1000/notice', retractionDate='2020-06-09',
                                   retractionType='retraction', reason='Data, methods'))
        self.assertEqual(rw.lookup_retraction_watch(self.db, doi='10.1000/NOTICE', pmid='12345'),
                         {'matched': False, 'isRetractionNotice': True})
        concern = rw.lookup_retraction_watch(self.db, pmid=23456)
        self.assertEqual(concern['matchBasis'], 'pmid')
        self.assertEqual(concern['retractionType'], 'expression_of_concern')
        self.assertEqual(concern['retractionDate'], '2021-04-15')
        self.assertEqual(set(self.db.parent.iterdir()), {self.db, self.csv})

    def test_duplicate_ids_and_most_recent_retraction_take_priority(self):
        with self.csv.open('a', encoding='utf-8', newline='') as out:
            writer = csv.writer(out)
            for record_id, date, kind, reason in [
                ('10', '2025', 'Expression of concern', 'Newer concern'),
                ('11', '2021', 'Retraction', 'Earlier version'),
                ('11', '2023', 'Retraction', 'Updated version'),
            ]:
                writer.writerow([record_id, TITLE, '10.1000/orig', '', '12345', '2018', date, kind, reason])
        self.assertEqual(rw.build_retraction_watch_db(self.csv, self.db)['rows'], 5)
        for query in (dict(doi='10.1000/orig'), dict(pmid='12345'), dict(title=TITLE, year=2018)):
            hit = rw.lookup_retraction_watch(self.db, **query)
            self.assertEqual((hit['retractionType'], hit['retractionDate'], hit['reason']),
                             ('retraction', '2023', 'Updated version'))

    def test_title_year_only_without_identifiers(self):
        hit = rw.lookup_retraction_watch(self.db, title=TITLE.upper().replace('-', ' '), year=2018)
        self.assertEqual(hit['matchBasis'], 'title_year')
        for other in (dict(year=2017), dict(year=2018, doi='10.1000/no'), dict(year=2018, pmid='56789')):
            self.assertIsNone(rw.lookup_retraction_watch(self.db, title=TITLE, **other))
        self.assertIsNone(rw.lookup_retraction_watch(self.db, title='Short title', year=2018))
        self.assertIsNone(rw.lookup_retraction_watch(self.db, pmid='0'))

    def test_reinstatement_nulls_and_metadata(self):
        for name in ('lifted', '6', '7', '8', '9'):
            self.assertIsNone(rw.lookup_retraction_watch(self.db, doi='10.1000/' + name))
        with closing(sqlite3.connect(self.db)) as db:
            self.assertEqual(db.execute('PRAGMA journal_mode').fetchone(), ('delete',))
            self.assertEqual(dict(db.execute('SELECT * FROM rw_meta')), {'built_at': self.meta['builtAt'], 'row_count': '3'})
            self.assertEqual(db.execute('SELECT original_doi, retraction_doi, original_pmid, orig_year, retraction_date, '
                                        "retraction_type FROM rw_entries WHERE record_id='2'").fetchone(),
                             (None, None, None, 2018, '2021', 'retraction'))
            self.assertEqual(db.execute("SELECT count(*) FROM sqlite_master WHERE name LIKE 'idx_rw_%'").fetchone(), (4,))

    def test_missing_and_invalid_database(self):
        for db in (None, self.db.with_suffix('.missing'), self.csv):
            self.assertIsNone(rw.lookup_retraction_watch(db, pmid=12345))

    def test_cli_replaces_database_and_failed_build_keeps_old_index(self):
        stdout = io.StringIO()
        with patch.object(sys, 'argv', ['rw', '--csv', str(self.csv), '--out', str(self.db)]), redirect_stdout(stdout):
            runpy.run_module('retraction_watch_index', run_name='__main__')
        self.assertEqual(json.loads(stdout.getvalue())['rows'], 3)
        with patch.object(rw.os, 'replace', side_effect=OSError):
            with self.assertRaises(OSError):
                rw.build_retraction_watch_db(self.csv, self.db)
        self.assertEqual(rw.lookup_retraction_watch(self.db, pmid=12345)['recordId'], '1')
        self.assertEqual(set(self.db.parent.iterdir()), {self.db, self.csv})
