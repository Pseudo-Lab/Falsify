"""Offline index of the Crossref Retraction Watch CSV."""
import argparse, csv, json, os, sqlite3, tempfile
from contextlib import closing, suppress
from datetime import datetime, timezone
from pathlib import Path
from paper_external_grounding import _normalize_title

_SCHEMA = """
PRAGMA journal_mode=DELETE;
CREATE TABLE rw_entries(record_id TEXT PRIMARY KEY, original_doi TEXT, retraction_doi TEXT, original_pmid TEXT,
    norm_title TEXT, orig_year INTEGER, retraction_date TEXT, retraction_type TEXT, reason TEXT);
CREATE INDEX idx_rw_orig_doi ON rw_entries(original_doi);
CREATE INDEX idx_rw_ret_doi ON rw_entries(retraction_doi);
CREATE INDEX idx_rw_orig_pmid ON rw_entries(original_pmid);
CREATE INDEX idx_rw_title_year ON rw_entries(norm_title, orig_year);
CREATE TABLE rw_meta(key TEXT PRIMARY KEY, value TEXT);
"""

def _date(value):
    for fmt in ('%m/%d/%Y %H:%M', '%m/%d/%Y', '%Y-%m-%d', '%Y'):
        with suppress(ValueError):
            day = datetime.strptime(value.strip(), fmt)
            return str(day.year) if fmt == '%Y' else day.date().isoformat()

def _doi(value):
    text = (value or '').strip().lower()
    return text if text.startswith('10.') else None

def _pmid(value):
    text = str(value or '').strip()
    return text if text.isdigit() and text != '0' else None

def _entries(rows, reinstated):
    for row in rows:
        doi, pmid = _doi(row['OriginalPaperDOI']), _pmid(row['OriginalPaperPubMedID'])
        nature = row['RetractionNature'].strip().lower()
        if nature == 'reinstatement':
            reinstated.add((doi, pmid))
        elif nature in ('retraction', 'withdrawal', 'expression of concern'):
            date = _date(row['OriginalPaperDate'])
            kind = 'expression_of_concern' if nature == 'expression of concern' else 'retraction'
            yield (row['Record ID'], doi, _doi(row['RetractionDOI']), pmid, _normalize_title(row['Title']),
                   int(date[:4]) if date else None, _date(row['RetractionDate']), kind, row['Reason'])

def build_retraction_watch_db(csv_path, out_db_path):
    with tempfile.NamedTemporaryFile(dir=Path(out_db_path).parent, delete=False) as tmp:
        path = Path(tmp.name)
    try:
        with closing(sqlite3.connect(path)) as db, open(csv_path, encoding='utf-8-sig', newline='') as source:
            db.executescript(_SCHEMA)
            reinstated = set()
            db.executemany('INSERT OR REPLACE INTO rw_entries VALUES (?,?,?,?,?,?,?,?,?)', _entries(csv.DictReader(source), reinstated))
            db.executemany('DELETE FROM rw_entries WHERE original_doi=? OR original_pmid=?', reinstated)
            count = db.execute('SELECT count(*) FROM rw_entries').fetchone()[0]
            built = datetime.now(timezone.utc).isoformat()
            db.execute("INSERT INTO rw_meta VALUES ('built_at',?), ('row_count',?)", (built, count))
            db.commit()
        os.replace(path, out_db_path)
        return dict(rows=count, builtAt=built)
    finally:
        path.unlink(missing_ok=True)

def lookup_retraction_watch(db_path, *, doi=None, pmid=None, title=None, year=None):
    if db_path is None:
        return None
    doi, pmid, title = _doi(doi), _pmid(pmid), _normalize_title(title)
    queries = [('doi', 'original_doi=?', (doi,)), ('pmid', 'original_pmid=?', (pmid,))]
    if not doi and not pmid and len(title.split()) >= 5:
        queries.append(('title_year', 'norm_title=? AND orig_year=?', (title, year)))
    with suppress(sqlite3.Error, OSError):
        uri = f'{Path(db_path).resolve().as_uri()}?mode=ro&immutable=1'
        with closing(sqlite3.connect(uri, uri=True, timeout=1.0)) as db:
            if db.execute('SELECT 1 FROM rw_entries WHERE retraction_doi=?', (doi,)).fetchone():
                return dict(matched=False, isRetractionNotice=True)
            for basis, clause, params in queries:
                row = db.execute('SELECT record_id, original_doi, retraction_doi, retraction_date, retraction_type, reason '
                                 f'FROM rw_entries WHERE {clause} ORDER BY retraction_type DESC, retraction_date DESC', params).fetchone()
                if row:
                    return dict(matched=True, matchBasis=basis, recordId=row[0], originalDoi=row[1], retractionDoi=row[2],
                                retractionDate=row[3], retractionType=row[4], reason=row[5])

if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('--csv', required=True)
    parser.add_argument('--out', required=True)
    args = parser.parse_args()
    print(json.dumps(build_retraction_watch_db(args.csv, args.out)))
