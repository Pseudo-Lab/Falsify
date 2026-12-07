"""Load the findings table of a Blue result into a list of dicts.

Parsing is shared with check_result.py, so the v6 table and the older tables all work.
"""
from pathlib import Path

import check_result as cr

FINDING_FIELDS = ["page", "location", "type", "verdict", "severity", "quote", "why", "confidence", "needed"]
# The v6 prompt saves Blue_v6_결과.md; runs made before v6 have blue_result.md
# (at the top of the run folder, or in results/ for the oldest ones).
RESULT_NAMES = ["Blue_v6_결과.md", "blue_result.md", "results/blue_result.md"]


def find_result_file(run_folder):
    run_folder = Path(run_folder)
    for name in RESULT_NAMES:
        if (run_folder / name).is_file():
            return run_folder / name
    raise FileNotFoundError(f"no result file ({', '.join(RESULT_NAMES)}) in {run_folder}")


def load_blue_findings(result_file):
    header, rows, _ = cr.parse(Path(result_file).read_text(encoding="utf-8"))
    column_map = cr.column_map(header)
    findings = []
    for _, cells in rows:
        finding = {field: cr.cell(cells, column_map, field) for field in FINDING_FIELDS}
        finding["id"] = cells[0].strip() if cells else ""
        findings.append(finding)
    return findings
