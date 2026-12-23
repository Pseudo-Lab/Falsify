"""Offline natural answer keys, clean controls and error/corrected pair scoring.

Commands
    from-spot           SPOT JSON array or JSONL -> natural-partial key files
    verify-candidates   keep erratum candidates whose error text survives in the PDF
    make-clean-control  empty-defect control keys for hosted_runtime/backfill_grade.py
    pair-diff           compare BLUE findings on an error PDF and its corrected version

No command calls a model or the network. PyMuPDF is required (blue_ensemble imports it);
from-spot and verify-candidates also need the MCP SDK for the RED distance rule.
"""
from __future__ import annotations

import argparse
from decimal import Decimal, InvalidOperation
import hashlib
import json
from pathlib import Path
import random
import re
import sys

_EVAL_DIR = Path(__file__).resolve().parent
if str(_EVAL_DIR) not in sys.path:
    sys.path.insert(0, str(_EVAL_DIR))

from blue_ensemble import (  # noqa: E402  (also puts app/local on sys.path)
    _findings_of, _label_of, _norm_quote, _observation, _quote_close, _quote_of,
)
from leak_dependence import mcnemar_exact, wilson_interval  # noqa: E402
from hosted_runtime.grade_service import project_hosted_findings  # noqa: E402

KEY_KIND = 'natural-partial'
PAIR_SCHEMA = 'falsify.pair-diff.v1'
CONTROL_TIERS = ('real-original', 'synthetic-clean')
DETECTABILITY = ('internal', 'external', 'none')
RUN_ID_KEYS = frozenset({'id', 'findingId', 'candidateId', 'reportNumber', 'page'})
SURFACE_KIND = {
    'table': 'table-cell',
    'figure': 'chart-redraw',
    'citation': 'uri-link',
    'supplement': 'supplement-edit',
    'prose': 'text-span',
}
_SURFACE_RULES = (
    ('table', re.compile(r'\btables?(?![a-z])|표', re.I)),
    ('figure', re.compile(r'\bfig|그림|\bcharts?\b|\bpanels?\b', re.I)),
    ('citation', re.compile(r'\brefs?\b|\breferences?\b|참고문헌|\bdoi\b|\buri\b', re.I)),
    ('supplement', re.compile(r'\bsupp|보충|\bappendix', re.I)),
)
_SPOT_TYPES = (
    ('equation', 'MATH'),
    ('figure duplication', 'D4-2'),
    ('data inconsistency', 'D1'),
    ('statistical', 'D1'),
    ('reagent', 'TERM'),
)
# A sign set apart from its number; after a number or bracket the same mark is a subtraction or a range.
_SIGN_GAP = re.compile(r'(?<![\d)%])(?<![\d)%] )([-−+]) (?=\.?\d)')
_TYPOGRAPHY = str.maketrans('−–—‘’“”', '---\'\'""')
_HEX64 = re.compile(r'[0-9a-f]{64}')
PAIR_COUNTS = ('total', 'error_only', 'corrected_only', 'both', 'neither')
BOOTSTRAP_RESAMPLES = 1000
BOOTSTRAP_SEED = 30


# --- text matching ---------------------------------------------------------

def _squash(text: str) -> str:
    return _SIGN_GAP.sub(r'\1', ' '.join(text.split())).translate(_TYPOGRAPHY)


def _bounded(needle: str) -> str:
    """Pattern for needle that never matches inside a longer number or word."""
    head = tail = ''
    if needle[0].isdigit():
        head = r'(?<![A-Za-z0-9])(?<!\d[.,])(?<![-−+])'
    elif needle[0].isascii() and needle[0].isalpha():
        head = r'(?<![A-Za-z])'
    if needle[-1].isdigit():
        tail = r'(?!\d)(?![.,]\d)'
    elif needle[-1].isascii() and needle[-1].isalpha():
        tail = r'(?![A-Za-z])'
    return head + re.escape(needle) + tail


def _count(needle: str, text: str) -> int:
    return len(re.findall(_bounded(needle), text)) if needle else 0


def _contains(needle: str, text: str) -> bool:
    return _count(needle, text) > 0


def _obs(text: str) -> dict:
    return _observation(0, '', {'quote': _squash(text)})


def _is_prose(obs: dict) -> bool:
    return sum(len(token) > 1 and not token.isdigit() for token in obs['tokens']) >= 4


def _overlaps(text: str, other: str) -> bool:
    """Whether other quotes text; only a sentence may match in part or fuzzily."""
    left, right = _obs(text), _obs(other)
    if _contains(left['norm'], right['norm']):
        return True
    return _is_prose(right) and (_contains(right['norm'], left['norm'])
                                 or (_is_prose(left) and _quote_close(left, right)))


# --- shared key building ---------------------------------------------------

def _text(raw: dict, *names: str) -> str:
    for name in names:
        value = raw.get(name)
        if value is not None and str(value).strip():
            return str(value).strip()
    return ''


def _page_number(raw: dict):
    page = raw.get('page')
    if page is None or (type(page) is int and page >= 1):
        return page
    raise ValueError(f'page must be a 1-based integer: {page!r}')


def infer_surface(explicit: str, location: str) -> str:
    if explicit in SURFACE_KIND:
        return explicit
    for surface, pattern in _SURFACE_RULES:
        if pattern.search(location):
            return surface
    return 'prose'


def _direction(before: str, after: str) -> str:
    try:
        wrong, right = (Decimal(value.rstrip('%').replace(',', '')) for value in (before, after))
        if before.endswith('%') != after.endswith('%'):  # 54% against 0.54
            wrong, right = (number / 100 if value.endswith('%') else number
                            for value, number in ((before, wrong), (after, right)))
        if wrong == right:
            return ''
        return ' (실제보다 크게 기재됨)' if wrong > right else ' (실제보다 작게 기재됨)'
    except InvalidOperation:
        return ''


def _place(issue: dict) -> str:
    return issue['locationLabel'] or (f"{issue['page']}쪽" if issue['page'] else '논문')


def _hit_criteria(issue: dict) -> str:
    before, after, reason = issue['before'], issue['after'], issue['rationale']
    if before and after:
        return f"{_place(issue)}의 '{before}'은(는) 오류이며 '{after}'이(가) 맞음을 지적한다{_direction(before, after)}."
    if before:
        return f"{_place(issue)}의 '{before}'이(가) 오류임을 지적한다. {reason}".strip()
    return f'{_place(issue)}에서 다음 오류를 지적한다: {reason}'


def _finding_type(raw: dict) -> str:
    explicit = _text(raw, 'findingType', 'family')
    if explicit:
        return explicit
    category = _text(raw, 'error_category').lower()
    return next((kind for prefix, kind in _SPOT_TYPES if category.startswith(prefix)), 'OTHER')


def _issue(raw: dict, index: int) -> dict:
    """One raw SPOT error or erratum candidate as a Contract F defect without difficulty."""
    location = _text(raw, 'locationLabel', 'error_location', 'location')
    if location.lower() == 'unknown':
        location = ''
    detectability = _text(raw, 'detectability').lower() or 'internal'
    if detectability not in DETECTABILITY:
        raise ValueError(f'detectability must be one of {DETECTABILITY}: {detectability!r}')
    issue = {
        'defectId': _text(raw, 'defectId', 'id') or f'N{index}',
        'page': _page_number(raw),
        'locationLabel': location,
        'surface': infer_surface(_text(raw, 'surface').lower(), location),
        'before': _text(raw, 'before'),
        'after': _text(raw, 'after'),
        'quote': _text(raw, 'quote'),
        'rationale': _text(raw, 'rationale', 'error_annotation', 'detail'),
        'findingType': _finding_type(raw),
        'detectability': detectability,
        **{name: _text(raw, name) for name in ('itemId', 'paperHash') if _text(raw, name)},
    }
    issue['hitCriteria'] = _text(raw, 'hitCriteria') or _hit_criteria(issue)
    target = f'{_place(issue)}을(를)' if location or issue['page'] else '같은 대상을'
    issue['partialCriteria'] = (_text(raw, 'partialCriteria')
                                or f'{target} 짚었지만 오류의 값이나 원인을 특정하지 못했다.')
    return issue


def _excluded(issue: dict) -> dict:
    return {'id': issue['defectId'], 'page': issue['page'], 'location': issue['locationLabel'],
            'quote': issue['quote'] or issue['before'], 'detail': issue['rationale']}


def _near_signal(issue: dict, signal: dict) -> bool:
    """Whether a sensor signal is about this defect, not merely on its page."""
    page = signal.get('pageIndex')
    if issue['page'] and page is not None and page != issue['page'] - 1:
        return False
    if issue.get('itemId') and signal.get('itemId') == issue['itemId']:
        return True
    return any(_overlaps(issue[key], str(signal.get('excerpt') or '')) for key in ('before', 'quote'))


def assess_difficulty(issue: dict, sensor_signals) -> dict:
    """L1-L4 from the RED distance rule over the signals near this defect."""
    from paper_red_detectability import _distance_rule

    page_index = issue['page'] - 1 if issue['page'] else None
    family = issue['findingType']
    op = {'kind': SURFACE_KIND[issue['surface']], 'family': family, 'pageIndex': page_index}
    near = [signal for signal in sensor_signals or [] if _near_signal(issue, signal)]
    difficulty, reasons = _distance_rule(op, {'family': family}, near)
    if sensor_signals is None:
        reasons = [*reasons, 'sensor_not_run']
    return {**issue, 'difficulty': difficulty, 'difficultyReasons': reasons}


def _build_key(paper: dict, source: dict, defects: list, excluded: list, version: str):
    """Contract F key, or None without a positive defect (the grader rejects empty keys)."""
    ids = [item['defectId'] for item in defects]
    repeated = sorted({item for item in ids if ids.count(item) > 1})
    if repeated:
        raise ValueError(f'duplicate defectId: {repeated}')
    if not defects:
        return None
    return {'keyKind': KEY_KIND, 'keyVersion': version, 'paper': paper, 'source': source,
            'defects': defects, 'excludedOriginalIssues': excluded}


def _paper(raw: dict, dataset: str) -> dict:
    url = _text(raw, 'sourceUrl', 'url', 'doi/arxiv_id', 'doi')
    return {'fileHash': _text(raw, 'fileHash', 'sha256').lower() or None,
            **({'sourceUrl': url} if url else {}), 'dataset': dataset}


# --- from-spot -------------------------------------------------------------

def _spot_name(record: dict) -> str:
    name = _text(record, 'fileHash', 'sha256', 'title', 'doi/arxiv_id', 'doi', 'paperId')
    if not name:
        raise ValueError('SPOT record needs a title, DOI or fileHash')
    return name


def group_spot_rows(rows: list[dict]) -> list[dict]:
    """SPOT publishes one row per error; collect the rows of each paper."""
    papers: dict[str, dict] = {}
    for row in rows:
        paper = papers.setdefault(_spot_name(row), {**row, 'errors': []})
        paper['errors'].extend(row.get('errors') or row.get('defects') or [row])
    return list(papers.values())


def convert_spot_record(record: dict, key_version: str = 'v1'):
    """Contract F key for one paper, or None when no positive defect remains."""
    issues = [_issue(raw, index) for index, raw in
              enumerate(record.get('errors') or record.get('defects') or [record], 1)]
    defects = [assess_difficulty(issue, None) for issue in issues if issue['detectability'] != 'none']
    excluded = [_excluded(issue) for issue in issues if issue['detectability'] == 'none']
    notice = _text(record, 'noticeRef')
    source = {'dataset': 'SPOT', **({'noticeRef': notice} if notice else {}),
              'confirmedBy': _text(record, 'confirmedBy') or f"SPOT {_text(record, 'error_severity')}".strip()}
    return _build_key(_paper(record, 'SPOT'), source, defects, excluded, key_version)


def convert_spot(rows: list[dict], key_version: str = 'v1') -> dict:
    keys, skipped = {}, []
    for record in group_spot_rows(rows):
        key = convert_spot_record(record, key_version)
        if key is None:
            skipped.append(_spot_name(record))
        else:
            keys[_spot_name(record)] = key
    return {'keys': keys, 'skippedNoPositiveDefects': skipped}


# --- verify-candidates -----------------------------------------------------

def _count_error(before: str, after: str, text: str) -> int:
    """Occurrences of before, not counting those that are part of the corrected text."""
    if _contains(before, after):
        text = re.sub(_bounded(after), '\0', text)
    return _count(before, text)


def locate_before(issue: dict, pages: list[str]) -> tuple[str, int | None]:
    """('kept', page) when before occurs exactly once, else (reason, page)."""
    before, after = _squash(issue['before']), _squash(issue['after'])
    texts = {number: _squash(text) for number, text in enumerate(pages, 1)
             if issue['page'] in (None, number)}
    counts = {number: _count_error(before, after, text) for number, text in texts.items()}
    total = sum(counts.values())
    if total == 1:
        return 'kept', next(number for number, count in counts.items() if count)
    if total > 1:
        return 'before_ambiguous', issue['page']
    if any(_contains(after, text) for text in texts.values()):
        return 'already_corrected', issue['page']
    return 'before_missing', issue['page']


def _classify(issue: dict, pages: list[str]) -> str:
    """Set the located page and return kept, excluded, already_corrected or a rejection reason."""
    hidden = issue['detectability'] == 'none'
    if hidden and not issue['before']:
        return 'excluded'
    status, issue['page'] = locate_before(issue, pages)
    return 'excluded' if hidden and status == 'kept' else status


def _read_candidates(candidates) -> tuple[list, list, dict, dict]:
    """(rows, already excluded issues, paper, source) of a candidate list or document."""
    if isinstance(candidates, list):
        return candidates, [], {}, {}
    rows = candidates.get('candidates') or candidates.get('defects') or []
    return (rows, candidates.get('excludedOriginalIssues') or [],
            candidates.get('paper') or {}, candidates.get('source') or {})


def _dropped(reason: str, issues: list[dict]) -> list[dict]:
    return [{'defectId': issue['defectId'], 'page': issue['page'], 'reason': reason} for issue in issues]


def verify_candidates(candidates, error_pdf_pages: list[str], *, sensor_signals=None,
                      paper: dict | None = None, source: dict | None = None,
                      key_version: str = 'v1') -> dict:
    """Check candidates (a list, or a document with candidates/defects) against page texts."""
    rows, known, listed_paper, listed_source = _read_candidates(candidates)
    source = {'dataset': 'erratum', 'confirmedBy': '', **(source or listed_source)}
    paper = _paper(paper or listed_paper, source['dataset'])
    issues = [_issue(raw, index) for index, raw in enumerate(rows, 1)]
    groups: dict[str, list[dict]] = {}
    for issue in issues:
        groups.setdefault(_classify(issue, error_pdf_pages), []).append(issue)
    defects = [assess_difficulty(issue, sensor_signals) for issue in groups.pop('kept', [])]
    excluded = [*known, *map(_excluded, groups.pop('excluded', []))]
    corrected = _dropped('already_corrected', groups.pop('already_corrected', []))
    rejected = [row for reason, items in groups.items() for row in _dropped(reason, items)]
    key = _build_key(paper, source, defects, excluded, key_version)
    name = paper['fileHash'] or paper.get('sourceUrl') or 'paper'
    return {'key': key, 'rejected': rejected, 'alreadyCorrected': corrected,
            'excludedOriginalIssues': excluded, 'skippedNoPositiveDefects': [] if key else [name]}


def pdf_page_texts(raw: bytes) -> list[str]:
    """Page texts with ligatures expanded and line-end hyphenation joined."""
    import pymupdf

    flags = pymupdf.TEXT_PRESERVE_WHITESPACE | pymupdf.TEXT_DEHYPHENATE
    with pymupdf.open(stream=raw, filetype='pdf') as doc:
        return [page.get_text('text', flags=flags) for page in doc]


def pdf_sensor_signals(raw: bytes) -> list[dict]:
    import paper_blue_sensor
    import paper_evidence

    store = paper_evidence.EvidenceStore()
    summary = store.prepare(raw, hashlib.sha256(raw).hexdigest())
    report = paper_blue_sensor.run_blue_sensor(
        summary['paperId'], summary['fileHash'],
        include_figure_forensics=True, include_external_oracle=False, store=store,
    )
    return list(report.get('signals') or [])


def verify_candidates_pdf(candidates, raw: bytes, *, sensor_signals=None, key_version: str = 'v1') -> dict:
    digest = hashlib.sha256(raw).hexdigest()
    paper = dict(candidates.get('paper') or {}) if isinstance(candidates, dict) else {}
    declared = _text(paper, 'fileHash').lower()
    if declared and declared != digest:
        raise ValueError(f'--error-pdf is {digest}, but the candidates name paper {declared}')
    if sensor_signals is None:
        sensor_signals = pdf_sensor_signals(raw)
    return verify_candidates(candidates, pdf_page_texts(raw), sensor_signals=sensor_signals,
                             paper={**paper, 'fileHash': digest}, key_version=key_version)


# --- make-clean-control ----------------------------------------------------

def _sha(value: str) -> str:
    digest = value.strip().lower()
    if not _HEX64.fullmatch(digest):
        raise ValueError(f'not a SHA-256 file hash: {value!r}')
    return digest


def make_clean_control_keys(file_hashes, control_tier: str, red_hashes=()) -> list[dict]:
    if control_tier == 'corrected-pair':
        raise ValueError('corrected-pair PDFs are clean only where they were corrected; score them with pair-diff')
    if control_tier not in CONTROL_TIERS:
        raise ValueError(f'controlTier must be one of {CONTROL_TIERS}: {control_tier!r}')
    hashes = list(dict.fromkeys(_sha(value) for value in file_hashes))
    edited = sorted(set(hashes) & {_sha(value) for value in red_hashes or ()})
    if edited:
        raise ValueError(f'RED-edited PDFs cannot be clean controls: {edited}')
    return [{'cleanControl': True, 'controlTier': control_tier, 'paper': {'fileHash': digest}, 'defects': []}
            for digest in hashes]


def _walk_hashes(node, name: str = ''):
    """Yield (nearest field name, hash) for every SHA-256 in a JSON document."""
    if isinstance(node, dict):
        for key, value in node.items():
            yield from _walk_hashes(value, key)
    elif isinstance(node, list):
        for value in node:
            yield from _walk_hashes(value, name)
    elif isinstance(node, str) and _HEX64.fullmatch(node.strip().lower()):
        yield name, node.strip().lower()


def red_manifest_hashes(manifest) -> set[str]:
    """Hashes in a RED ledger or hash list, minus the unedited sources it names."""
    found = list(_walk_hashes(manifest))
    sources = {digest for name, digest in found if name.lower().startswith(('source', 'original'))}
    edited = {digest for _, digest in found} - sources
    if not edited:
        raise ValueError('RED manifest names no edited PDF hash')
    return edited


# --- pair-diff -------------------------------------------------------------

def normalize_findings(findings: list[dict]) -> list[dict]:
    """Reported problems with a 0-based pageIndex and no per-run ids."""
    flagged = [{**item, 'quote': _quote_of(item)} for item in findings if _label_of(item) != '맞음']
    return [{key: value for key, value in item.items() if key not in RUN_ID_KEYS}
            for item in project_hosted_findings(flagged)]


def _quote_context(defect: dict) -> str:
    """The defect quote with its erroneous and corrected values cut out as NUL marks."""
    values = [_norm_quote(_squash(defect.get(key) or '')) for key in ('before', 'after')]
    pattern = '|'.join(_bounded(value) for value in sorted(values, key=len, reverse=True) if value)
    text = _norm_quote(_squash(defect.get('quote') or ''))
    return re.sub(pattern, '\0', text) if pattern else text


def _near_anchor(quote_ctx: str, quote: str) -> bool:
    """Whether quote covers the sentence around the value; fewer than four words are no anchor."""
    parts, found = quote_ctx.split('\0'), _obs(quote)
    return _is_prose(found) and any(_is_prose(part) and _quote_close(part, found)
                                    for part in map(_obs, [*parts, ' '.join(parts)]))


def _on_page(defect: dict, findings: list[dict]) -> list[dict]:
    page = _page_number(defect)
    return [item for item in findings
            if page is None or item['pageIndex'] is None or item['pageIndex'] == page - 1]


def _matches_side(value: str, quote_ctx: str, findings: list[dict]) -> bool:
    """The one rule for both PDFs: a finding quotes this side's value or the sentence around it."""
    return any(_overlaps(value or quote_ctx, item['quote']) or _near_anchor(quote_ctx, item['quote'])
               for item in findings)


def _score_defect(defect: dict, errors: list[dict], corrections: list[dict]) -> dict:
    if not (defect.get('before') or defect.get('quote')):
        raise ValueError(f"defect {defect.get('defectId')} has no before or quote to match; run verify-candidates first")
    context = _quote_context(defect)
    error, corrected = (_matches_side(defect.get(key) or '', context, _on_page(defect, findings))
                        for key, findings in (('before', errors), ('after', corrections)))
    return {'defectId': defect.get('defectId'), 'errorFlagged': error, 'correctedFlagged': corrected,
            'pairDetected': error and not corrected, 'cancelledOut': error and corrected}


def score_pair_diff(answer_key: dict, error_findings: list[dict], corrected_findings: list[dict]) -> dict:
    errors, corrections = normalize_findings(error_findings), normalize_findings(corrected_findings)
    rows = [_score_defect(defect, errors, corrections) for defect in answer_key['defects']]
    total = len(rows)
    error_only = sum(row['pairDetected'] for row in rows)
    both = sum(row['cancelledOut'] for row in rows)
    corrected_only = sum(row['correctedFlagged'] for row in rows) - both
    return {
        'schema': PAIR_SCHEMA,
        'paperHash': (answer_key.get('paper') or {}).get('fileHash') or answer_key.get('paperHash'),
        'total': total, 'error_only': error_only, 'corrected_only': corrected_only,
        'both': both, 'neither': total - error_only - corrected_only - both,
        'mcnemar': mcnemar_exact(error_only, corrected_only),
        'wilson95': wilson_interval(error_only, total) if total else None,
        'defects': rows,
    }


def _paper_cluster_ci95(clusters: list[dict]):
    """Percentile interval of the pair-detected rate, resampling whole papers."""
    if len(clusters) < 2:
        return None
    rng = random.Random(BOOTSTRAP_SEED)
    rates = []
    for _ in range(BOOTSTRAP_RESAMPLES):
        sample = rng.choices(clusters, k=len(clusters))
        rates.append(sum(row['error_only'] for row in sample) / sum(row['total'] for row in sample))
    rates.sort()
    return [rates[round(BOOTSTRAP_RESAMPLES * 0.025)], rates[round(BOOTSTRAP_RESAMPLES * 0.975) - 1]]


def score_pair_diff_corpus(paper_reports: list[dict]) -> dict:
    """Totals over per-paper score_pair_diff reports, or {'paperHash', 'report'} wrappers of them."""
    papers: dict[str, dict] = {}
    for entry in paper_reports:
        report = entry.get('report') or entry
        paper_hash = entry.get('paperHash') or report.get('paperHash')
        if not paper_hash:
            raise ValueError('every pair-diff report needs a paperHash')
        counts = papers.setdefault(paper_hash, dict.fromkeys(PAIR_COUNTS, 0))
        for name in PAIR_COUNTS:
            counts[name] += report[name]
    clusters = [papers[paper_hash] for paper_hash in sorted(papers) if papers[paper_hash]['total']]
    totals = {name: sum(row[name] for row in clusters) for name in PAIR_COUNTS}
    return {
        'schema': PAIR_SCHEMA, 'paperCount': len(clusters), **totals,
        'pairDetectedRate': totals['error_only'] / totals['total'] if clusters else None,
        'paperClusterCi95': _paper_cluster_ci95(clusters),
    }


# --- command line ----------------------------------------------------------

def _load(path: Path):
    return json.loads(path.read_text(encoding='utf-8-sig'))


def _load_rows(path: Path) -> list[dict]:
    text = path.read_text(encoding='utf-8-sig').strip()
    if text.startswith('['):
        return json.loads(text)
    return [json.loads(line) for line in text.splitlines() if line.strip()]


def _load_findings(path: Path) -> list[dict]:
    data = _load(path)
    if isinstance(data, list):
        return data
    if not any(isinstance(data.get(key), list) for key in ('findings', 'verdicts')):
        raise ValueError(f'{path} has no findings list')
    return _findings_of(data)


def _key_file(prefix: str, name: str) -> str:
    if _HEX64.fullmatch(name):
        return f'{prefix}-{name}.json'
    slug = re.sub(r'[^0-9A-Za-z가-힣]+', '-', name)[:60].strip('-')
    return f"{prefix}-{slug}-{hashlib.sha256(name.encode('utf-8')).hexdigest()[:8]}.json"


def _write_json(path: Path, value) -> str:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(value, ensure_ascii=False, indent=2) + '\n', encoding='utf-8', newline='\n')
    return str(path)


def _write_natural_keys(out_dir: Path, keys: dict) -> dict:
    written = {name: _write_json(out_dir / _key_file('natural', key['paper']['fileHash'] or name), key)
               for name, key in keys.items()}
    return {'written': list(written.values()),
            'missingFileHash': {name: written[name] for name, key in keys.items() if not key['paper']['fileHash']}}


def _cmd_from_spot(args) -> dict:
    report = convert_spot(_load_rows(args.input), args.key_version)
    return {**_write_natural_keys(args.out_dir, report.pop('keys')), **report}


def _cmd_verify(args) -> dict:
    candidates = _load(args.candidates)
    signals = _load(args.sensor_signals) if args.sensor_signals else None
    if args.error_pdf:
        report = verify_candidates_pdf(candidates, args.error_pdf.read_bytes(), sensor_signals=signals,
                                       key_version=args.key_version)
    else:
        report = verify_candidates(candidates, _load(args.error_pages), sensor_signals=signals,
                                   key_version=args.key_version)
    key = report.pop('key')
    return {**_write_natural_keys(args.out_dir, {args.candidates.stem: key} if key else {}), **report}


def _cmd_clean(args) -> dict:
    red = set().union(*(red_manifest_hashes(_load(path)) for path in args.red_manifest))
    keys = make_clean_control_keys(args.hashes, args.tier, red)
    return {'written': [_write_json(args.out_dir / _key_file('clean', key['paper']['fileHash']), key)
                        for key in keys]}


def _cmd_pair_diff(args) -> dict:
    report = score_pair_diff(_load(args.answer_key), _load_findings(args.error_findings),
                             _load_findings(args.corrected_findings))
    if args.out:
        _write_json(args.out, report)
    return report


def _build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    commands = parser.add_subparsers(dest='command', required=True)

    spot = commands.add_parser('from-spot', help='convert SPOT records to natural-partial keys')
    spot.add_argument('--input', type=Path, required=True, help='SPOT JSON array or JSONL')
    spot.set_defaults(run=_cmd_from_spot)

    verify = commands.add_parser('verify-candidates', help='keep candidates that survive in the error PDF')
    verify.add_argument('--candidates', type=Path, required=True)
    pages = verify.add_mutually_exclusive_group(required=True)
    pages.add_argument('--error-pdf', type=Path)
    pages.add_argument('--error-pages', type=Path, help='JSON list of page texts')
    verify.add_argument('--sensor-signals', type=Path, help='JSON list of precomputed sensor signals')
    verify.set_defaults(run=_cmd_verify)

    clean = commands.add_parser('make-clean-control', help='write empty-defect control keys')
    clean.add_argument('--hashes', nargs='+', required=True, metavar='SHA256')
    clean.add_argument('--tier', required=True, help=' or '.join(CONTROL_TIERS))
    clean.add_argument('--red-manifest', type=Path, nargs='+', default=[], help='RED ledgers or hash lists')
    clean.set_defaults(run=_cmd_clean)

    pair = commands.add_parser('pair-diff', help='score error PDF findings against corrected PDF findings')
    pair.add_argument('--answer-key', type=Path, required=True)
    pair.add_argument('--error-findings', type=Path, required=True)
    pair.add_argument('--corrected-findings', type=Path, required=True)
    pair.add_argument('--out', type=Path)
    pair.set_defaults(run=_cmd_pair_diff)

    for command in (spot, verify, clean):
        command.add_argument('--out-dir', type=Path, required=True)
    for command in (spot, verify):
        command.add_argument('--key-version', default='v1')
    return parser


def main(argv: list[str] | None = None) -> int:
    args = _build_parser().parse_args(argv)
    try:
        report = args.run(args)
    except (ValueError, OSError) as exc:
        print(f'{args.command}: {exc}', file=sys.stderr)
        return 2
    print(json.dumps(report, indent=2))
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
