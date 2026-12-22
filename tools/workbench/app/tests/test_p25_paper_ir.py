"""Claim and extraction evidence from synthetic papers."""

import hashlib
import sys
import unittest
from pathlib import Path
from unittest.mock import patch

import pymupdf

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "local"))
import paper_argument_outline as outline
import paper_blue_sensor as sensor
from paper_evidence import EvidenceStore


class PaperIRTests(unittest.TestCase):
    def test_claim_values_and_evidence_survive_compaction(self):
        sentence = "Response rates were 35% and 41% in each group."
        pages = [(0, f"Abstract\n{sentence} Mortality was 8.2% overall."),
                 (1, "Results\nResponse was 35% and mortality was 8.20% overall.")]
        summary = sensor._argument_outline_pack(pages, 50)
        compact = sensor.compact_argument_outline(summary)
        self.assertNotIn("claimEvidenceMap", compact)
        self.assertEqual(compact["claimLedger"], " | ".join([
            f"abstract(p1) [supported p2] 35%: {sentence}",
            f"abstract(p1) [unsupported] 41%: {sentence}",
            "abstract(p1) [uncertain p2] 8.2%: Mortality was 8.2% overall.",
        ]))

    def test_missing_claim_page_and_first_evidence_page(self):
        row = dict(section="conclusion", pageIndex=None, status="supported", evidencePageIndex=0,
                   value="", claim="The   outcome\n improved.")
        with patch.object(outline, "_claims", return_value=[row]):
            report = outline.audit_argument_outline(segments=["Conclusion\nThe outcome improved."])
        self.assertEqual(report["claimLedger"], "conclusion(p?) [supported p1] The outcome improved.")

    def test_scientific_pdf_whitespace_and_math_are_clean(self):
        with pymupdf.open() as doc:
            page = doc.new_page()
            page.insert_text((50, 50), "Results α β ∑ ≤ ± x\n" * 24, fontname="china-s")
            text = page.get_text()
        self.assertEqual(len(text.splitlines()), 24)
        self.assertIn("α β ∑ ≤ ±", text)
        self.assertEqual(sensor._extraction_uncertainty_hints([(0, text + "\t\r\n" * 30)], []), [])

    def test_page_threshold_counts_tokens_and_non_whitespace(self):
        pages = [(0, "\ufffd" * 4), (1, "(cid:12)" * 4), (2, "\ufffd" * 6 + "a" * 195),
                 (3, "\ufffd" * 6 + "a" * 194 + " \n" * 500), (4, "(cid:12)" * 5),
                 (5, "\x01" * 5), (6, "\t\r\n " * 50)]
        hints = sensor._extraction_uncertainty_hints(pages, [])
        self.assertEqual([h["pageIndex"] for h in hints], [3, 4, 5])
        self.assertIn("3.00%", hints[0]["excerpt"])

    def test_shared_bound_tables_and_report_hints(self):
        with pymupdf.open() as doc:
            page = doc.new_page()
            page.insert_text((50, 50), "Abstract\nThe response rate was 41% overall.")
            raw = doc.tobytes()
        store = EvidenceStore()
        paper = store.prepare(raw, hashlib.sha256(raw).hexdigest())
        cells = [{"row": 0, "column": i, "text": t} for i, t in enumerate(["\ufffd\ufffd", "\x01", "(cid:12)"])]
        table = {"id": "tbl", "type": "table", "pageIndex": 0, "table": {"cells": cells}}
        single = {**table, "table": {"cells": cells[:2]}}
        self.assertEqual(sensor._extraction_uncertainty_hints([], [single, single]), [])
        with patch.object(sensor, "_bound_flow_tables", return_value=[table]) as read:
            report = sensor.run_blue_sensor(paper["paperId"], store=store, include_flow_triage=True,
                                            include_internal_consistency=True, include_meta_and_tables=True,
                                            include_argument_outline=True)
        read.assert_called_once_with(store, paper["paperId"])
        hints = report["triageHints"]
        self.assertIn("conclusion_claim_without_results_support", [h["kind"] for h in hints])
        warning, = [h for h in hints if h["kind"] == "extraction_uncertainty"]
        self.assertEqual((warning["family"], warning["advisoryOnly"], warning["pageIndex"]), ("D3", True, 0))
        self.assertEqual(warning["detail"], "PDF 텍스트/표 추출 손상 의심 — 원문 이미지 확인 없이 추출 오류를 논문 결함으로 단정하지 마세요.")
        sensor._assert_no_red_keys(report)
