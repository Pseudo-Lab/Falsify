"""Synthetic, text-native PDFs for vector discovery and BLUE chart claims."""
import hashlib
import sys
import unittest
from pathlib import Path

import pymupdf

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "local"))
import paper_evidence as evidence
import paper_figure_forensics as forensic
import paper_vector_chart_audit as charts


def _pdf(rotation=0, suffix="%", extra=0, printed="", prose="50%"):
    with pymupdf.open() as doc:
        page = doc.new_page(width=400, height=520)
        page.draw_line((100, 100), (100, 300))
        page.draw_line((100, 300), (300, 300))
        for val in (0, 50, 100):
            page.insert_text((72, 303.88 - val * 2), f"{val}{suffix}", fontsize=10)
        for x, label, value in [(130, "A", 62.4), (210, "B", 41)]:
            page.draw_rect((x, 300 - 2 * value, x+40, 300), fill=(0, .3, .5))
            page.insert_text((x+16, 318), label)
        if extra:
            shape = page.new_shape()
            for _ in range(extra):
                shape.draw_line((130, 150), (150, 155))
                shape.finish()
            shape.commit()
        if printed:
            page.insert_text((125, 140), printed)
        page.insert_text((100, 350), "Figure 1. Responses")
        page.set_rotation(rotation)
        page = doc.new_page()
        page.insert_text((50, 70), f"As shown in Fig. 1, response was {prose}.")
        return doc.tobytes()


def _audit(raw):
    store = evidence.EvidenceStore()
    summary = store.prepare(raw, hashlib.sha256(raw).hexdigest())
    return forensic.audit_figure_forensics(summary["paperId"], store=store)


class ChartAuditTests(unittest.TestCase):
    def test_rotations_and_cross_page_mismatch(self):
        for rotation in (0, 90, 180, 270):
            with self.subTest(rotation=rotation):
                raw = _pdf(rotation)
                item, = charts.discover_vector_chart_candidates(raw)
                self.assertEqual(item["caption"], "Figure 1. Responses")
                with pymupdf.open(stream=raw, filetype="pdf") as doc:
                    self.assertFalse(doc[0].get_images())
                    rect = pymupdf.Rect(item["bbox"]) * doc[0].derotation_matrix
                    self.assertEqual(list(rect), [67.5, 67.5, 332.5, 332.5])
                self.assertEqual(charts.discover_vector_chart_candidates(raw, [item]), [])
                self.assertEqual(charts.discover_vector_chart_candidates(raw, existing_tables=[item]), [])
                chart, = charts.extract_vector_charts(raw, [item])
                self.assertEqual(chart["printedValues"], [])
                self.assertEqual(chart["yRange"], [0, 100])
                self.assertEqual(chart["yUnit"], "%")
                self.assertEqual([b["label"] for b in chart["bars"]], ["A", "B"])
                self.assertAlmostEqual(chart["bars"][0]["value"], 62.4, places=2)
                self.assertAlmostEqual(chart["bars"][1]["value"], 41, places=2)
                result = _audit(raw)
                self.assertEqual(result["vectorChartCount"], 1)
                self.assertIn("Fig 1(p1, linear y 0..100%)", result["chartLedger"])
                sig, = [s for s in result["signals"] if s["kind"] == "chart_printed_value_mismatch"]
                self.assertEqual((sig["reported"]["pageIndex"], sig["computed"]["pageIndex"], sig["pageIndex"]), (0, 1, 1))
                self.assertEqual(sig["computed"]["proseValue"], 50.)

    def test_non_percent_axis_and_matching_uncertainty(self):
        for raw in (_pdf(suffix=""), _pdf(printed="72.4 ± 0.8%", prose="72.0%"),
                    _pdf(printed="72.4% ± 0.8", prose="72.4 ± 0.8%"), _pdf(prose="95% CI")):
            result = _audit(raw)
            self.assertEqual(result["vectorChartCount"], 1)
            self.assertFalse([s for s in result["signals"] if s["kind"] == "chart_printed_value_mismatch"])

    def test_dense_chart_and_ledger(self):
        raw = _pdf(extra=1997, printed="62.4 ± 0.8% | 41%")
        item, = charts.discover_vector_chart_candidates(raw)
        chart, = charts.extract_vector_charts(raw, [item])
        self.assertEqual(chart["kind"], "printed_chart")
        self.assertEqual(chart["bars"], [])
        first, second = chart["printedValues"]
        self.assertEqual((first["value"], first["tol"], second["value"]), (62.4, .8, 41))
        first["rawText"] = "62.4% | sample"
        ledger = charts.format_chart_ledger([chart, chart])
        self.assertEqual(ledger.count(" | "), 1)
        self.assertIn("62.4%|sample", ledger)

    def test_horizontal_bars_and_line_extrema(self):
        with pymupdf.open() as doc:
            page = doc.new_page()
            for n in (0, 50, 100):
                page.insert_text((96 + 2*n, 320), f"{n}%", fontsize=6)
            for y, label, width in [(120, "X", 140), (190, "Y", 50)]:
                page.draw_rect((100, y, 100+width, y+25), fill=(0, .2, .5))
                page.insert_text((75, y+15), label)
            item = dict(id="f", pageIndex=0, bbox=[100, 100, 300, 300])
            chart, = charts.extract_vector_charts(doc.tobytes(), [dict(item, classification="decorative"), item], max_figures=1)
            self.assertEqual([b["label"] for b in chart["bars"]], ["X", "Y"])
            self.assertAlmostEqual(chart["bars"][0]["value"], 70, delta=2)
            self.assertEqual(chart["yUnit"], "%")
            page = doc.new_page()
            for n in (0, 50, 100):
                page.insert_text((75, 303.88 - 2*n), str(n), fontsize=10)
            page.draw_polyline([(110, 260), (180, 120), (290, 200)], closePath=False)
            page.draw_polyline([(101, 101), (101, 299), (299, 299)], closePath=False)
            page.draw_polyline([(101, 150), (299, 150), (299, 180)], closePath=False)
            page.insert_text((130, 150), "11 (SE: 2)")
            chart, = charts.extract_vector_charts(doc.tobytes(), [dict(item, pageIndex=1)])
            self.assertEqual(chart["kind"], "vector_line")
            self.assertEqual(chart["printedValues"][0]["tol"], 2.)
            series, = chart["seriesExtrema"]
            self.assertEqual(series["count"], 3)
            for key, value in dict(min=20, max=90, start=20, end=50).items():
                self.assertAlmostEqual(series[key], value, places=2)

    def test_claim_formats(self):
        for raw in ("62.4% ± 0.8", "62.4 ± 0.8%", "62.4% +/- 0.8%", "62.4% (SD: 0.8)", "62.4 (SE: 0.8%)"):
            self.assertEqual(charts.extract_percent_claims(raw), [(62.4, 1, .8, raw)])
        text = "62%, 90% CrI 95% confidence interval 99.9% credible interval 95% CI"
        self.assertEqual(charts.extract_percent_claims(text), [(62., 0, 0., "62%")])

    def test_mixed_units_in_a_single_line(self):
        raw = _pdf(printed="72.4 ± 0.8% and 11 (SE: 2)")
        chart, = charts.extract_vector_charts(raw, charts.discover_vector_chart_candidates(raw))
        self.assertEqual([(entry["unit"], entry["value"], entry["tol"]) for entry in chart["printedValues"]],
                         [("%", 72.4, .8), (None, 11., 2.)])
