"""Offline BLUE classification and omission checks on synthetic papers."""
import sys
import unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "local"))
import paper_blue_sensor as sensor
import paper_stat_audit as audit
from paper_internal_consistency import audit_internal_consistency


def table_report(headers, *rows, caption="", parent=None):
    matrix = ([parent] if parent else []) + [headers, *rows]
    cells = [{"row": r, "column": c, "text": text, "header": r < len(matrix) - len(rows)}
             for r, row in enumerate(matrix) for c, text in enumerate(row)]
    table = {"type": "table", "id": "T1", "pageIndex": 2, "caption": caption, "table": {"cells": cells}}
    return audit.audit_loaded_paper("id", "hash", {"pageCount": 3}, [table])


PRF = ["Model", "Precision", "Recall", "F1"]
CM = ["Model", "TP", "FP", "FN", "TN", "Accuracy", "Precision", "Recall", "Specificity"]


class ClassificationTests(unittest.TestCase):
    def test_cell_precision(self):
        for raw, expected in [(".85", (.85, 2, False)), ("0.850", (.85, 3, False)),
                              (" 85.2 % ", (85.2, 1, True)), ("85.2", (85.2, 1, False)),
                              ("1,000", (1000, 0, False)), ("n/a", None), ("0.9 ± 0.1", None)]:
            self.assertEqual(audit._parse_metric_cell(raw), expected, raw)

    def test_scales_rounding_and_zero(self):
        report = table_report(PRF, ["A", ".85", "0.85", ".83"], ["touch", ".85", ".85", ".86"],
                              ["zero", "0.00", "0.00", "0.00"], ["bad zero", ".00", ".00", ".02"])
        self.assertEqual([s["kind"] for s in report["signals"]], ["classification_f1_mismatch"] * 2)
        self.assertEqual([s["excerpt"] for s in report["signals"]], ["A F1=.83", "bad zero F1=.02"])
        for pct in ["%", ""]:
            report = table_report(["Model", "PPV", "Sensitivity", "F1-score"],
                                  ["B", "85.0" + pct, "85.0" + pct, "85.1" + pct],
                                  ["C", "85.0" + pct, "85.0" + pct, "85.2" + pct])
            self.assertEqual([s["excerpt"] for s in report["signals"]], ["C F1=85.2" + pct])

    def test_scale_is_column_wide_and_uses_merged_headers(self):
        small = ["A", "0.80", "0.80", ".008"]
        self.assertEqual(table_report(PRF, small, ["B", "90", "90%", ".90"])["signals"], [])
        self.assertEqual(table_report(PRF, small, parent=["", "%", "%", ""])["signals"], [])

    def test_no_harmonic_assumption_for_aggregates_or_missing_headers(self):
        bad = ["A", ".85", ".85", ".70"]
        for word in ("Macro", "Weighted", "AVERAGE", "mean"):
            self.assertEqual(table_report(PRF, [word, *bad[1:]])["signals"], [])
            self.assertEqual(table_report(PRF, bad, caption=word)["signals"], [])
            self.assertEqual(table_report(PRF, bad, parent=["", "", "", word])["signals"], [])
        self.assertEqual(table_report(["Model", "P", "R", "F1"], bad)["signals"], [])

    def test_confusion_matrix_multiple_errors_survive_d1(self):
        headers = ["Model", "True positive", "False positive", "False negative", "True negative",
                   "Accuracy", "PPV", "Sensitivity", "Specificity"]
        for label in ("micro", "overall"):
            report = table_report(headers, [label, "8", "2", "2", "8", "70%", "70%", "70%", "70%"])
            with patch.object(sensor, "audit_paper_statistics", return_value=report):
                signals = sensor._collect_d1_signals("id", "hash", 30, None)
            self.assertEqual({s["excerpt"] for s in signals}, {f"{label} {m}=70%" for m in CM[5:]})
            for s in signals:
                self.assertEqual((s["kind"], s["family"]), ("confusion_matrix_metric_mismatch", "D1"))
                self.assertEqual((s["pageIndex"], s["itemId"]), (2, "T1"))
                self.assertEqual(s["computed"], {"min": .8, "max": .8})

    def test_zero_denominators_and_invalid_counts(self):
        for tp in ("0", "-1", "1.5", "2%", ""):
            row = ["A", tp, "0", "0", "0", ".90", ".90", ".90", ".90"]
            self.assertEqual(table_report(CM, row)["signals"], [], tp)
        report = table_report(CM, ["B", "0", "0", "1", "9", "90%", ".40", ".30", "1.00"])
        self.assertEqual([s["excerpt"] for s in report["signals"]], ["B Recall=.30"])
        rounded = ["C", "1", "2", "0", "1", ".50", ".33", "1.00", ".33"]
        self.assertEqual(table_report(CM, rounded)["signals"], [])


class OmissionTests(unittest.TestCase):
    def omissions(self, text):
        report = audit_internal_consistency(text)
        self.assertFalse(any(s["kind"].startswith("omitted_") for s in report["signals"]))
        hints = [h for h in report["triageHints"] if h["kind"].startswith("omitted_")]
        for h in hints:
            self.assertIs(h["advisoryOnly"], True)
            self.assertEqual(h["family"], "D3")
        return {h["kind"] for h in hints}

    def test_references_cutoff_and_denominator(self):
        for heading in ("References", "Bibliography", "참고문헌", "5. REFERENCES"):
            text = f"Abstract\nAUC=0.84.\nResults\nResponse was 42% and remission 20%.\n{heading}\nN=32. AUC=0.99."
            self.assertEqual(self.omissions(text), {"omitted_denominator_n"})
            self.assertEqual(audit_internal_consistency(text)["sectionLedger"], "Abstract: AUC=0.84")
        self.assertFalse(self.omissions("Results\nResponse was 42%.\nReferences\nRemission 20%."))

    def test_denominator_exemptions(self):
        for rates in ("95% CI and 90% CI.", "AUC=90%. Accuracy 95%.", "Precision 80%, recall 85%.",
                      "10/50 (20%) and 15/50 (30%).", "N=50. Rates were 20% and 30%.", "Rate was 15%."):
            self.assertFalse(self.omissions("Methods\nTrial.\nResults\n" + rates), rates)
        for section in ("Abstract", "Methods"):
            self.assertFalse(self.omissions(f"{section}\n100 patients.\nResults\nRates were 20% and 30%."))

    def test_attrition_nearest_role_and_threshold(self):
        for sentence in ("We enrolled 100 and analyzed 80 participants.", "We screened 100, but included 90.",
                         "We randomized 100.\nResults\nWe completed 80.",
                         "100 patients were enrolled.\nResults\n80 were analyzed."):
            self.assertEqual(self.omissions("Methods\n" + sentence), {"omitted_attrition_explanation"})
        for pair in ("Group A enrolled 100. Group B analyzed 80.", "We enrolled 100 and analyzed 91.",
                     "Training enrolled 100. Test analyzed 80.", "We enrolled 100. Validation included 80.",
                     "Control enrolled 100. Treatment analyzed 80.", "We enrolled 100 and analyzed 80. 20 dropped.",
                     "We enrolled 100 and analyzed 80. 20명 제외."):
            self.assertFalse(self.omissions("Methods\nTrial.\nResults\n" + pair), pair)

    def test_dispersion_local_to_mean_sentences(self):
        means = "Mean age was 32. Average duration was 12."
        self.assertEqual(self.omissions("Results\nSD was recorded. Other data. " + means),
                         {"omitted_dispersion_for_mean"})
        for cue in ("SD", "SEM", "CI", "IQR", "range", "±", "min–max"):
            self.assertFalse(self.omissions(f"Results\n{means} {cue} 4."), cue)
        self.assertFalse(self.omissions("Results\nMean age was 32. Average duration was unavailable."))

    def test_ledger_is_uncapped_and_grouped(self):
        text = "Abstract\nN=200. AUC=0.84.\nMethods\nN=200. N=200.\nResults\nN=182. AUC=0.81."
        self.assertEqual(audit_internal_consistency(text)["sectionLedger"],
                         "Abstract: N=200, AUC=0.84 | Methods: N=200 | Results: N=182, AUC=0.81")
        self.assertEqual(audit_internal_consistency("Results\nAccuracy was 88.50%.")["sectionLedger"],
                         "Results: ACCURACY=88.50%")
        ledger = audit_internal_consistency("Results\n" + " ".join(f"N={i}." for i in range(101)))["sectionLedger"]
        self.assertGreater(len(ledger), 500)
        self.assertTrue(ledger.endswith("N=100"))
