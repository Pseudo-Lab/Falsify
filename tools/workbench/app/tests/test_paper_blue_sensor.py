"""Tests for BLUE Layer 0 offline PDF forensic sensor, adjusted-p guard, HTTP wiring, and opt-in P2 oracle."""
import base64
import hashlib
import json
import socket
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import pymupdf

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "local"))
import paper_blue_sensor as sensor
import paper_evidence as pe
import paper_evidence_http as http
import paper_stat_audit as audit
from retraction_watch_index import build_retraction_watch_db

sha = lambda data: hashlib.sha256(data).hexdigest()
FORBIDDEN_RED_KEYS = {"before", "after", "patch", "gold", "why_hard", "candidateRationales"}


def _no_network(*args, **kwargs):
    raise AssertionError("unexpected_real_network_call")


def _sha_json(obj):
    return hashlib.sha256(json.dumps(obj, sort_keys=True).encode("utf-8")).hexdigest()


def _assert_no_forbidden_keys(obj):
    if isinstance(obj, dict):
        for k, v in obj.items():
            assert k not in FORBIDDEN_RED_KEYS, f"forbidden RED key leaked: {k}"
            _assert_no_forbidden_keys(v)
    elif isinstance(obj, list):
        for item in obj:
            _assert_no_forbidden_keys(item)


class AdjustedPValueGuardTests(unittest.TestCase):
    def test_multiple_testing_cue_detection(self):
        for cue in (
            "Bonferroni-adjusted p = 0.11",
            "FDR q-value = 0.08",
            "Benjamini-Hochberg procedure",
            "Holm-Šidák correction",
            "Scheffé post-hoc",
            "Games-Howell test",
            "p_adj = 0.12",
            "padj = 0.09",
            "p-adj < 0.05",
            "multiple-testing correction",
            "다중비교 보정 p = 0.12",
            "보정된 p = 0.08",
        ):
            self.assertTrue(audit.has_multiple_testing_adjustment(cue), msg=cue)
        self.assertFalse(audit.has_multiple_testing_adjustment("Unadjusted two-tailed t-test p = 0.25"))

    def test_negated_adjustment_keeps_the_warning(self):
        for text in (
            "No correction for multiple comparisons (Bonferroni) was applied",
            "Bonferroni correction was not implemented",
            "without multiple-testing correction",
            "non-adjusted p = 0.25",
            "Bonferroni adjustment has not been made; FDR was not used",
            "다중 비교 보정 없음",
            "다중 비교 보정을 시행하지 않았다",
        ):
            self.assertFalse(audit.has_multiple_testing_adjustment(text), msg=text)
        for text in (
            "Tukey was not used; Bonferroni-adjusted p = 0.11",
            "Groups did not differ. Holm correction was applied",
            "Bonferroni-adjusted p = 0.11. Age was not adjusted",
        ):
            self.assertTrue(audit.has_multiple_testing_adjustment(text), msg=text)
        cue = "t(28) = 2.50, p = 0.11, "
        for note, expected in (("Bonferroni correction was not implemented", 1), ("Bonferroni correction applied", 0)):
            sigs = audit._scan_stat_pvalues(cue + note, 0)
            self.assertEqual(len([s for s in sigs if s["kind"] == "stat_pvalue_mismatch"]), expected, msg=note)

    def test_sum_tolerance_follows_each_printed_precision(self):
        def warns(summands, total):
            return audit._summand_check([audit._parse_plain_number(s) for s in summands], total, 0, "t", "Total", "column") is not None

        for summands, total, expected in (
            (("1", "2.34"), "99.99", True),
            (("1.2", "2.34"), "3.58", False),
            (("1.2", "2.34"), "3.61", True),
            (("1", "2.34"), "3.34", False),
            (("10", "20"), "31", True),
            (("10", "20"), "30", False),
        ):
            self.assertEqual(warns(summands, total), expected, msg=(summands, total))

    def test_adjusted_p_guard_and_impossible_downward_claim(self):
        doc = pymupdf.open()
        p0 = doc.new_page(width=595, height=842)
        p0.insert_text((72, 80), "Raw mismatch: t(28) = 2.50, p = 0.25.", fontsize=10)
        p0.insert_text((72, 100), "Adjusted valid: t(28) = 2.50, Bonferroni-adjusted p = 0.11.", fontsize=10)
        p0.insert_text((72, 120), "FDR adjusted valid: t(28) = 2.50, Benjamini-Hochberg FDR p = 0.09.", fontsize=10)
        p0.insert_text((72, 140), "Impossible downward: t(28) = 1.00, Bonferroni-adjusted p = 0.001.", fontsize=10)
        raw = doc.tobytes()
        doc.close()

        store = pe.EvidenceStore()
        summary = store.prepare(raw, sha(raw))
        res = audit.audit_paper_statistics(summary["paperId"], summary["fileHash"], store=store)
        mismatches = [s for s in res["signals"] if s["kind"] == "stat_pvalue_mismatch"]
        self.assertEqual(len(mismatches), 2)
        self.assertEqual([s["reported"]["p"] for s in mismatches], [0.25, 0.001])

    def test_table_header_context_suppresses_adjusted_p_false_positive(self):
        item = {
            "id": "tbl-adj",
            "type": "table",
            "pageIndex": 0,
            "table": {
                "cells": [
                    {"row": 0, "column": 0, "text": "Endpoint", "header": True},
                    {"row": 0, "column": 1, "text": "Bonferroni-adjusted p", "header": True},
                    {"row": 1, "column": 0, "text": "Outcome A", "header": False},
                    {"row": 1, "column": 1, "text": "t(28) = 2.50, p = 0.11", "header": False},
                ]
            },
        }
        sigs = audit._audit_table_item(item, 0, "tbl-adj")
        self.assertEqual([s for s in sigs if s["kind"] == "stat_pvalue_mismatch"], [])


class OfflineForensicSensorTests(unittest.TestCase):
    def setUp(self):
        self._net = patch.object(socket, "create_connection", side_effect=_no_network)
        self._net.start()
        self.store = pe.EvidenceStore()

    def tearDown(self):
        self._net.stop()

    def test_w5_d2_1_hidden_uri_doi_mismatch_offline(self):
        doc = pymupdf.open()
        p0 = doc.new_page(width=595, height=842)
        p0.insert_text((72, 70), "References", fontsize=12)
        ref_line = "[1] Kim J, Park S. Deep learning biomarkers (2023). Nature. doi:10.1038/s41586-023-00001-1"
        p0.insert_text((72, 100), ref_line, fontsize=9.5)
        p0.insert_link({
            "kind": pymupdf.LINK_URI,
            "from": pymupdf.Rect(70, 88, 520, 106),
            "uri": "https://doi.org/10.1038/s41586-019-99999-9",
        })
        raw = doc.tobytes()
        doc.close()

        summary = self.store.prepare(raw, sha(raw))
        res = sensor.run_blue_sensor(summary["paperId"], summary["fileHash"], store=self.store)
        self.assertEqual(res["schema"], sensor.SCHEMA)
        self.assertEqual(res["tier"], "P0")
        self.assertIsNone(res["oraclePack"])
        kinds = {s["kind"]: s for s in res["signals"]}
        self.assertIn("uri_visible_doi_mismatch", kinds)
        sig = kinds["uri_visible_doi_mismatch"]
        self.assertEqual(sig["family"], "D2")
        self.assertEqual(sig["subtype"], "identifier-hijack")
        self.assertEqual(sig["reported"]["visibleDoi"], "10.1038/s41586-023-00001-1")
        self.assertEqual(sig["computed"]["uriDoi"], "10.1038/s41586-019-99999-9")
        self.assertEqual(res["uriLinks"]["mismatchCount"], 1)
        _assert_no_forbidden_keys(res)

    def test_w5_d2_3_shared_uri_hijack_without_visible_doi(self):
        doc = pymupdf.open()
        p0 = doc.new_page(width=595, height=842)
        p0.insert_text((72, 70), "References", fontsize=12)
        p0.insert_text((72, 100), "[32] Alice B. Cardiac imaging cohort study. Science. 2021.", fontsize=9.5)
        p0.insert_link({
            "kind": pymupdf.LINK_URI,
            "from": pymupdf.Rect(70, 88, 450, 106),
            "uri": "https://doi.org/10.1126/science.abc1234",
        })
        p0.insert_text((72, 130), "[33] Bob C. Unrelated soil microbes analysis. Ecology. 2022.", fontsize=9.5)
        p0.insert_link({
            "kind": pymupdf.LINK_URI,
            "from": pymupdf.Rect(70, 118, 450, 136),
            "uri": "https://doi.org/10.1126/science.abc1234",
        })
        raw = doc.tobytes()
        doc.close()

        summary = self.store.prepare(raw, sha(raw))
        res = sensor.run_blue_sensor(summary["paperId"], summary["fileHash"], store=self.store)
        shared = [s for s in res["signals"] if s["kind"] == "duplicate_reference_uri_or_doi"]
        self.assertEqual(len(shared), 1)
        self.assertEqual(shared[0]["family"], "D2")
        self.assertEqual(shared[0]["subtype"], "identifier-hijack")
        self.assertEqual(shared[0]["reported"]["entries"], [32, 33])
        self.assertEqual(shared[0]["computed"]["target"], "10.1126/science.abc1234")
        self.assertEqual(res["uriLinks"]["sharedTargetCount"], 1)

    def test_w5_d2_2_duplicate_ref_out_of_range_citation_and_malformed_doi(self):
        doc = pymupdf.open()
        p0 = doc.new_page(width=595, height=842)
        p0.insert_text((72, 70), "Introduction", fontsize=12)
        p0.insert_text((72, 95), "Prior work [1, 99] and [2021] with probability in [0, 1].", fontsize=10)
        p0.insert_text((72, 130), "References", fontsize=12)
        p0.insert_text((72, 155), "[1] Lee K. Valid cardiology study. Lancet. 2021. doi:10.1016/S0140-6736(21)0001-2", fontsize=9)
        p0.insert_text((72, 175), "[4] Smith J. Identical trial outcomes in hypertension. JAMA. 2020.", fontsize=9)
        p0.insert_text((72, 195), "[5] Smith J. Identical trial outcomes in hypertension. JAMA. 2020.", fontsize=9)
        p0.insert_text((72, 215), "[6] Chen W. Corrupt DOI reference. Nature. 2022. doi:10.12/broken", fontsize=9)
        raw = doc.tobytes()
        doc.close()

        summary = self.store.prepare(raw, sha(raw))
        res = sensor.run_blue_sensor(summary["paperId"], summary["fileHash"], store=self.store)
        kinds = {s["kind"] for s in res["signals"]}
        self.assertIn("duplicate_reference_entry", kinds)
        self.assertIn("citation_index_out_of_range", kinds)
        self.assertIn("missing_reference_number", kinds)
        self.assertIn("malformed_doi", kinds)
        self.assertEqual(res["bibliography"]["duplicateCount"], 1)
        self.assertEqual(res["bibliography"]["outOfRangeCitations"], [99])
        # Verify valid parenthesized DOI is not falsely flagged as malformed
        mal_tokens = [s["reported"]["token"] for s in res["signals"] if s["kind"] == "malformed_doi"]
        self.assertEqual(mal_tokens, ["doi:10.12/broken"])

    def test_w4_fls8_acroform_widget_extraction(self):
        doc = pymupdf.open()
        p0 = doc.new_page(width=595, height=842)
        p0.insert_text((72, 60), "Nature Research Reporting Summary", fontsize=12)
        specs = [
            ("author_name", "Corresponding author", "Dr. Jane Doe", 100),
            ("code_avail", "Code availability", "", 130),
            ("data_avail", "Data availability", "", 160),
        ]
        for name, label, val, y in specs:
            w = pymupdf.Widget()
            w.rect = pymupdf.Rect(72, y, 300, y + 20)
            w.field_name = name
            w.field_label = label
            w.field_type = pymupdf.PDF_WIDGET_TYPE_TEXT
            w.field_value = val
            p0.add_widget(w)
        raw = doc.tobytes()
        doc.close()

        summary = self.store.prepare(raw, sha(raw))
        res = sensor.run_blue_sensor(summary["paperId"], summary["fileHash"], store=self.store)
        self.assertEqual(res["acroForm"]["fieldCount"], 3)
        self.assertEqual(res["acroForm"]["filledCount"], 1)
        self.assertEqual(res["acroForm"]["emptyCount"], 2)
        self.assertEqual([f["fieldName"] for f in res["acroForm"]["fields"]], ["author_name", "code_avail", "data_avail"])
        acro_sigs = [s for s in res["signals"] if s["kind"] == "acroform_blank_fields"]
        self.assertEqual(len(acro_sigs), 1)
        self.assertEqual(acro_sigs[0]["family"], "D4-1")
        self.assertEqual(acro_sigs[0]["subtype"], "reporting-summary-incomplete")


class HttpAndOracleIntegrationTests(unittest.TestCase):
    def setUp(self):
        self._net = patch.object(socket, "create_connection", side_effect=_no_network)
        self._net.start()
        self.store = pe.EvidenceStore()

    def tearDown(self):
        self._net.stop()

    def test_http_query_blue_sensor_and_validation(self):
        doc = pymupdf.open()
        p0 = doc.new_page(width=595, height=842)
        p0.insert_text((72, 80), "Result: t(28) = 2.10, p = 0.002.", fontsize=10)
        raw = doc.tobytes()
        doc.close()

        prep = http.prepare({"fileHash": sha(raw), "file": base64.b64encode(raw).decode()}, store=self.store)
        res = http.query({"paperId": prep["paperId"], "operation": "blue_sensor"}, store=self.store)
        self.assertEqual(res["schema"], sensor.SCHEMA)
        self.assertEqual(res["tier"], "P0")
        self.assertIsNone(res["oraclePack"])
        self.assertTrue(any(s["family"] == "D1" and s["kind"] == "stat_pvalue_mismatch" for s in res["signals"]))

        for bad in (
            {"paperId": prep["paperId"], "operation": "blue_sensor", "maxSignals": 0},
            {"paperId": prep["paperId"], "operation": "blue_sensor", "maxSignals": True},
            {"paperId": prep["paperId"], "operation": "blue_sensor", "includeExternalOracle": "yes"},
        ):
            with self.assertRaises(ValueError) as caught:
                http.query(bad, store=self.store)
            self.assertEqual(caught.exception.args[0], "paper_evidence_request_invalid")

    def test_p2_oracle_datacite_404_and_clinical_trials(self):
        doc = pymupdf.open()
        p0 = doc.new_page(width=595, height=842)
        p0.insert_text((72, 70), "Trial NCT01234567 enrolled 200 patients.", fontsize=10)
        p0.insert_text((72, 90), "The primary outcome was overall survival at 12 months.", fontsize=10)
        p0.insert_text((72, 120), "References", fontsize=12)
        p0.insert_text((72, 145), "[1] Doe J. Open benchmark dataset. Zenodo. 2023. doi:10.5281/zenodo.123456", fontsize=9)
        p0.insert_text((72, 165), "[2] Fake X. Fabricated paper. Nature. 2024. doi:10.1000/fabricated404", fontsize=9)
        raw = doc.tobytes()
        doc.close()

        summary = self.store.prepare(raw, sha(raw))

        def bib_transport(provider, path):
            if provider == "crossref":
                return 404, None, hashlib.sha256(b"not found").hexdigest()
            if provider == "europepmc":
                empty = {"resultList": {"result": []}}
                return 200, empty, _sha_json(empty)
            if provider == "datacite" and "zenodo.123456" in path:
                dc = {"data": {"attributes": {
                    "doi": "10.5281/zenodo.123456",
                    "titles": [{"title": "Open benchmark dataset"}],
                    "creators": [{"name": "Doe, Jane", "familyName": "Doe"}],
                    "publicationYear": 2023,
                    "descriptions": [{"description": "Zenodo benchmark archive"}],
                }}}
                return 200, dc, _sha_json(dc)
            if provider == "datacite":
                return 404, None, hashlib.sha256(b"not found").hexdigest()
            raise AssertionError((provider, path))

        def trial_transport(nct_id):
            data = {"protocolSection": {
                "identificationModule": {"nctId": nct_id, "briefTitle": "Trial"},
                "statusModule": {"overallStatus": "COMPLETED"},
                "designModule": {"studyType": "INTERVENTIONAL", "enrollmentInfo": {"count": 100, "type": "ACTUAL"}},
                "outcomesModule": {
                    "primaryOutcomes": [{"measure": "Progression-free cardiac biomarker score", "timeFrame": "6 months"}],
                    "secondaryOutcomes": [{"measure": "Overall survival at 12 months", "timeFrame": "12 months"}],
                },
            }}
            return 200, data, _sha_json(data)

        res = sensor.run_blue_sensor(
            summary["paperId"], summary["fileHash"],
            include_external_oracle=True, store=self.store,
            bib_transport=bib_transport, trial_transport=trial_transport,
        )
        self.assertEqual(res["tier"], "P2")
        pack = res["oraclePack"]
        self.assertIsNotNone(pack)
        self.assertEqual(pack["bibliographySummary"]["counts"].get("verifiedByDatacite"), 1)
        self.assertEqual(pack["bibliographySummary"]["counts"].get("doiNotFoundInCrossref"), 1)
        self.assertEqual(len(pack["mismatchedReferences"]), 1)
        self.assertEqual(pack["mismatchedReferences"][0]["doi"], "10.1000/fabricated404")
        kinds = {s["kind"] for s in res["signals"]}
        self.assertIn("doi_not_found", kinds)
        self.assertIn("potential_outcome_switch", kinds)
        self.assertIn("enrollment_discrepancy_candidate", kinds)
        _assert_no_forbidden_keys(res)

    def test_p2_two_provider_mock_falls_back_gracefully(self):
        doc = pymupdf.open()
        p0 = doc.new_page(width=595, height=842)
        p0.insert_text((72, 70), "References", fontsize=12)
        p0.insert_text((72, 95), "[1] Fake X. Missing paper. Nature. 2024. doi:10.1000/missing404", fontsize=9)
        raw = doc.tobytes()
        doc.close()
        summary = self.store.prepare(raw, sha(raw))

        def two_provider_only(provider, path):
            if provider == "crossref":
                return 404, None, hashlib.sha256(b"404").hexdigest()
            if provider == "europepmc":
                empty = {"resultList": {"result": []}}
                return 200, empty, _sha_json(empty)
            raise AssertionError(f"unsupported provider {provider}")

        res = sensor.run_blue_sensor(
            summary["paperId"], summary["fileHash"],
            include_external_oracle=True, store=self.store,
            bib_transport=two_provider_only,
        )
        self.assertEqual(res["tier"], "P2")
        self.assertTrue(any(s["kind"] == "doi_not_found" for s in res["signals"]))


class WrappedDoiLinkTests(unittest.TestCase):
    """Line-wrapped DOIs and split /URI link rectangles must not raise false DOI signals."""

    def setUp(self):
        self._net = patch.object(socket, "create_connection", side_effect=_no_network)
        self._net.start()
        self.store = pe.EvidenceStore()

    def tearDown(self):
        self._net.stop()

    def _scan(self, raw):
        summary = self.store.prepare(raw, sha(raw))
        return sensor.run_blue_sensor(summary["paperId"], summary["fileHash"], store=self.store)

    def _wrapped_link_pdf(self, uri_suffix):
        doc = pymupdf.open()
        p0 = doc.new_page(width=595, height=842)
        p0.insert_text((72, 70), "References", fontsize=12)
        p0.insert_text((72, 100), "[1] Kim J. Alloy behaviour study. Acta Materialia. 2003.", fontsize=9.5)
        p0.insert_text((72, 116), "doi:10.1016/j.msea.", fontsize=9.5)
        p0.insert_text((72, 132), "2003.10.257.", fontsize=9.5)
        uri = "https://doi.org/10.1016/j.msea." + uri_suffix
        for rect in ((70, 106, 240, 122), (70, 122, 180, 138)):
            p0.insert_link({"kind": pymupdf.LINK_URI, "from": pymupdf.Rect(*rect), "uri": uri})
        raw = doc.tobytes()
        doc.close()
        return raw

    def _wrapped_entry_pdf(self, first_line, second_line):
        doc = pymupdf.open()
        p0 = doc.new_page(width=595, height=842)
        p0.insert_text((72, 70), "References", fontsize=12)
        p0.insert_text((72, 100), "[1] Kim J. Wrapped metadata study. Journal of Tests. 2019.", fontsize=9.5)
        p0.insert_text((72, 116), first_line, fontsize=9.5)
        p0.insert_text((72, 132), second_line, fontsize=9.5)
        raw = doc.tobytes()
        doc.close()
        return raw

    def test_split_link_rectangles_with_shared_uri_raise_no_signal(self):
        res = self._scan(self._wrapped_link_pdf("2003.10.257"))
        self.assertEqual(res["signals"], [])
        self.assertEqual(res["uriLinks"]["total"], 2)
        self.assertEqual(res["uriLinks"]["mismatchCount"], 0)

    def test_split_link_rectangles_with_hijacked_uri_raise_one_signal(self):
        res = self._scan(self._wrapped_link_pdf("2003.10.999"))
        mismatches = [s for s in res["signals"] if s["kind"] == "uri_visible_doi_mismatch"]
        self.assertEqual(len(mismatches), 1)
        sig = mismatches[0]
        self.assertEqual(sig["reported"]["visibleDoi"], "10.1016/j.msea.2003.10.257")
        self.assertEqual(sig["computed"]["uriDoi"], "10.1016/j.msea.2003.10.999")
        self.assertEqual(sig["pageIndex"], 0)
        self.assertEqual(sig["excerpt"], "doi:10.1016/j.msea.")
        self.assertEqual([s for s in res["signals"] if s["kind"] == "malformed_doi"], [])

    def test_doi_wrapped_after_prefix_or_slash_is_not_malformed(self):
        cases = (
            ("doi:", "10.1038/s41524-019-0153-8."),
            ("doi:10.", "1038/s41524-019-0153-8."),
            ("doi:10.1016/", "j.actamat.2016.08.081."),
        )
        for first_line, second_line in cases:
            res = self._scan(self._wrapped_entry_pdf(first_line, second_line))
            malformed = [s for s in res["signals"] if s["kind"] == "malformed_doi"]
            self.assertEqual(malformed, [], msg=first_line)

    def test_genuinely_malformed_doi_is_still_reported(self):
        doc = pymupdf.open()
        p0 = doc.new_page(width=595, height=842)
        p0.insert_text((72, 70), "References", fontsize=12)
        p0.insert_text((72, 100), "[1] Lee K. Valid prior study. Lancet. 2021.", fontsize=9.5)
        p0.insert_text((72, 116), "[2] Chen W. Corrupt DOI reference. Nature. 2022. doi:10.10/x", fontsize=9.5)
        raw = doc.tobytes()
        doc.close()

        res = self._scan(raw)
        malformed = [s for s in res["signals"] if s["kind"] == "malformed_doi"]
        self.assertEqual(len(malformed), 1)
        self.assertEqual(malformed[0]["reported"]["token"], "doi:10.10/x")
        self.assertEqual(malformed[0]["reported"]["refIndex"], 2)


def _line_pdf(lines):
    doc = pymupdf.open()
    try:
        page = doc.new_page(width=595, height=842)
        y_pos = 72
        for line in lines:
            if line:
                page.insert_text((72, y_pos), line, fontsize=11)
            y_pos += 16
        return doc.tobytes()
    finally:
        doc.close()


_OUTLINE_LINES = (
    "Abstract",
    "The response rate was 40% in the enrolled cohort overall across follow-up.",
    "Results",
    "Adverse events were similar between arms and no serious events were attributed to study treatment.",
    "Discussion",
    "The cohort completed follow-up and investigators recorded outcomes on the prespecified form today.",
)
_CITATION_LINE = (
    "[1] Smith J. Effects of aspirin on cardiovascular mortality. Lancet. 2021. doi:10.1000/time1"
)


def _crossref_time(date_parts):
    data = {"message": {
        "DOI": "10.1000/time1",
        "title": ["Effects of aspirin on cardiovascular mortality"],
        "author": [{"given": "Ann", "family": "Smith"}],
        "published": {"date-parts": [date_parts]},
    }}
    return 200, data, _sha_json(data)


def _epmc_time(date_text):
    data = {"resultList": {"result": [{
        "doi": "10.1000/time1",
        "title": "Effects of aspirin on cardiovascular mortality",
        "authorString": "Smith J",
        "pubYear": "2021",
        "firstPublicationDate": date_text,
    }]}}
    return 200, data, _sha_json(data)


def _chronology_transport(provider, path):
    if provider == "crossref" and "time1" in path:
        return _crossref_time([2021, 6, 15])
    if provider == "europepmc" and "time1" in path:
        return _epmc_time("2021-06-15")
    if provider == "openalex":
        empty = {"results": []}
        return 200, empty, _sha_json(empty)
    if provider == "datacite":
        return 404, None, hashlib.sha256(b"not found").hexdigest()
    raise AssertionError((provider, path))


class OracleIntegrationTests(unittest.TestCase):
    def setUp(self):
        self.enterContext(patch.object(socket, "create_connection", side_effect=_no_network))
        self.store = pe.EvidenceStore()
        self.claim = "Cardiovascular mortality decreased by 20% after treatment [1]."
        raw = _line_pdf((self.claim, _CITATION_LINE))
        self.paper = self.store.prepare(raw, sha(raw))["paperId"]

    def run_sensor(self, transport, **options):
        return sensor.run_blue_sensor(self.paper, store=self.store, include_external_oracle=True,
            oracle_only=True, include_registry_identifiers=False, bib_transport=transport, **options)

    def test_snapshot_only_and_notice_guards(self):
        def unavailable(*args):
            raise TimeoutError()

        hit = dict(matched=True, recordId="42", retractionDate=None, reason="error")
        with patch.object(sensor, "lookup_retraction_watch", return_value=hit) as lookup:
            report = self.run_sensor(unavailable, retraction_watch_db="snapshot", manuscript_date="2021")
            self.assertEqual(lookup.call_args.kwargs["doi"], "10.1000/time1")
        pack = report["oraclePack"]
        self.assertEqual(pack["oracle"], dict(enabled=True, checkedRefs=1, partialTimeout=False,
                                              mismatches=0, retracted=1, rwSnapshotHits=1))
        self.assertEqual(pack["bibliographySummary"]["counts"]["retractedCount"], 1)
        self.assertEqual(pack["retractedReferences"][0]["provider"], "retraction-watch")
        self.assertEqual(report["signals"][0]["provider"], "retraction-watch")
        for result, raw in [(None, "citation"), (dict(isRetractionNotice=True), "notice"), (hit, "RETRACTED work")]:
            item = dict(rawText=raw, retractionDetails=dict(sources=[dict(provider="crossref")]))
            with patch.object(sensor, "lookup_retraction_watch", return_value=result):
                sensor._merge_rw_and_finalize_retractions([item], "snapshot", None, [])
            if result is None:
                self.assertEqual(item["retractionProvider"], "crossref")
            else:
                self.assertTrue(item["retractionAcknowledged"])
                self.assertFalse(item["retracted"])
                for key in ("retractionDetails", "retractionType", "retractionProvider"):
                    self.assertIsNone(item[key])

    def test_duplicate_references_to_one_snapshot_record_count_once(self):
        with tempfile.TemporaryDirectory() as directory:
            csv, db = Path(directory) / "sample.csv", Path(directory) / "sample.db"
            csv.write_text("Record ID,Title,OriginalPaperDOI,OriginalPaperPubMedID,OriginalPaperDate,"
                           "RetractionDOI,RetractionNature,RetractionDate,Reason\n"
                           "42,Sample,10.1000/time1,,2019,10.1000/n,Retraction,2020,Error\n", encoding="utf-8")
            build_retraction_watch_db(csv, db)
            refs = [dict(index=i, rawText=_CITATION_LINE, doi="10.1000/time1") for i in (1, 2)]
            with patch.object(sensor, "list_references", return_value={"references": refs}):
                report = self.run_sensor(_chronology_transport, retraction_watch_db=db, oracle_deadline_seconds=30)
        pack = report["oraclePack"]
        self.assertEqual(pack["oracle"]["checkedRefs"], 1)
        self.assertEqual(pack["oracle"]["retracted"], 1)
        self.assertEqual(pack["bibliographySummary"]["counts"]["retractedCount"], 2)
        self.assertEqual(pack["retractedReferences"][0]["retractionDetails"]["sources"][0]["recordId"], "42")

    def test_mixed_notices_coalesce_before_manuscript_filtering(self):
        eoc = dict(retractionType="expression_of_concern", provider="crossref", date="2020")
        sources = [eoc, dict(source="relation.has-retraction", ids=["10.1234/Notice"]),
                   dict(source="isRetracted", provider="europepmc"), dict(source="title_prefix")]
        hit = dict(matched=True, retractionType="retraction", retractionDate="2023", retractionDoi="10.1234/NOTICE")
        for keep in (True, False):
            item = dict(index=1, provider="europepmc", retractionType="retraction",
                        retractionDetails=dict(sources=sources if keep else sources[1:]))
            hints = []
            with patch.object(sensor, "lookup_retraction_watch", return_value=hit):
                sensor._merge_rw_and_finalize_retractions([item], "snapshot", "2021", hints)
            self.assertEqual(item["retracted"], keep)
            self.assertEqual(item["retractionDetails"], {"sources": [eoc]} if keep else None)
            self.assertEqual(item["retractionProvider"], "crossref" if keep else None)
            self.assertEqual(item["retractionType"], "expression_of_concern" if keep else None)
            self.assertEqual(len(hints), 1)
            self.assertEqual(hints[0]["kind"], "retracted_after_manuscript")
            self.assertEqual(hints[0]["family"], "D2")
            self.assertEqual(hints[0]["retractionDate"], "2023")
            self.assertIs(hints[0]["advisoryOnly"], True)

    @staticmethod
    def transport(provider, path):
        status, data, _ = _chronology_transport(provider, path)
        if provider == "crossref":
            data["message"]["updated-by"] = [{"type": "retraction", "DOI": "10.1000/notice"}]
        if provider == "europepmc":
            data["resultList"]["result"][0].update(pmcid="PMC12345", abstractText="Mortality decreased by 20%.")
        return status, data, _sha_json(data)

    def test_headerless_grounding_and_crossref_provider_with_epmc_abstract(self):
        with patch.object(sensor, "fetch_epmc_xml") as fetch, \
                patch.object(sensor, "build_claim_groundings", wraps=sensor.build_claim_groundings) as build:
            report = self.run_sensor(self.transport, manuscript_date="2021")
            fetch.assert_not_called()
            pages, parsed, verified = build.call_args.args
        self.assertEqual(pages, [(0, self.claim)])
        self.assertEqual(verified[1]["parsed"], parsed[0])
        self.assertEqual(verified[1]["provider"], "europepmc")
        self.assertEqual(verified[1]["retractionProvider"], "crossref")
        signal = report["signals"][0]
        self.assertEqual(signal["provider"], "crossref")
        self.assertIn("by crossref", signal["detail"])
        pack = report["oraclePack"]
        self.assertEqual(pack["retractedReferences"][0]["provider"], "crossref")
        self.assertEqual(pack["claimGroundings"][0]["evidenceScope"], "abstract_only")
        self.assertNotIn("fullTextGrounded", pack["oracle"])

    def test_xml_groundings_and_timeout_with_and_without_deadline(self):
        def xml(path):
            self.assertTrue(path.endswith("/PMC12345/fullTextXML"))
            return 200, b"<article><sec><p>Mortality fell by 20%.</p></sec></article>", "hash"

        def timeout(path):
            raise TimeoutError()

        for seconds in (None, 30):
            for fetch in (xml, timeout):
                report = self.run_sensor(self.transport, oracle_deadline_seconds=seconds, fulltext_transport=fetch)
                pack = report["oraclePack"]
                counts = dict(enabled=True, checkedRefs=1, mismatches=0, retracted=1,
                              partialTimeout=fetch is timeout, claimGroundings=1)
                if fetch is xml:
                    counts["fullTextGrounded"] = 1
                self.assertEqual(pack["oracle"], counts)
                self.assertEqual(pack["bibliographySummary"]["checkedCount"], 1)
                self.assertEqual(pack["retractedReferences"][0]["provider"], "crossref")
        expired = self.run_sensor(self.transport, oracle_deadline_seconds=0)["oraclePack"]
        self.assertIs(expired["oracle"]["partialTimeout"], True)
        self.assertEqual(expired["claimGroundings"], [])

    def test_epmc_search_and_xml_share_throttle(self):
        for first, second in [("europepmc", "europepmc_xml"), ("europepmc_xml", "europepmc")]:
            calls = []
            def limited(*args):
                calls.append(args)
                return 429, None, ""
            request = sensor._oracle_transport(limited, None, limited, float("inf"), None)
            for provider in (first, second):
                with self.assertRaisesRegex(ValueError, "api_status_429"):
                    request(provider, "path")
            self.assertEqual(len(calls), 1)

    def test_datacite_doi_and_pmcid_binding(self):
        doi = "10.1000/time1"
        parsed = sensor.parse_reference_entry(dict(index=1, rawText=_CITATION_LINE, doi=doi))
        attrs = dict(doi="10.1000/other", titles=[dict(title="Effects of aspirin on cardiovascular mortality")])
        def transport(*args):
            return 200, dict(data=dict(attributes=attrs)), "sha"
        previous = dict(doi=doi.upper(), pmcid="PMC12345")
        item = dict(parsed=parsed, status="doi_not_found_in_crossref", retrievedRecord=previous)
        self.assertEqual(sensor._apply_datacite_fallback([item], transport), ([item], 0))
        attrs["doi"] = doi.upper()
        updated, count = sensor._apply_datacite_fallback([item], transport)
        self.assertEqual(count, 1)
        self.assertEqual(updated[0]["retrievedRecord"]["pmcid"], "PMC12345")
        previous["doi"] = "10.1000/different"
        updated, _ = sensor._apply_datacite_fallback([item], transport)
        self.assertNotIn("pmcid", updated[0]["retrievedRecord"])

    def test_chart_ledger_reaches_sensor_summary(self):
        with patch.object(sensor, "audit_figure_forensics", return_value=dict(chartLedger="p1", vectorChartCount=3)):
            report = sensor.run_blue_sensor(self.paper, store=self.store, include_figure_forensics=True)
        self.assertEqual(report["figureForensics"]["chartLedger"], "p1")
        self.assertEqual(report["figureForensics"]["vectorChartCount"], 3)


class ArgumentOutlineSensorTests(unittest.TestCase):
    def setUp(self):
        self._net = patch.object(socket, "create_connection", side_effect=_no_network)
        self._net.start()
        self.store = pe.EvidenceStore()

    def tearDown(self):
        self._net.stop()

    def test_flag_off_matches_default_and_adds_no_outline(self):
        raw = _line_pdf(_OUTLINE_LINES)
        summary = self.store.prepare(raw, sha(raw))
        base = sensor.run_blue_sensor(summary["paperId"], summary["fileHash"], store=self.store)
        off = sensor.run_blue_sensor(
            summary["paperId"], summary["fileHash"], store=self.store,
            include_argument_outline=False, manuscript_date=None,
        )
        self.assertEqual(off, base)
        self.assertNotIn("argumentOutline", base)
        self.assertNotIn("triageHints", base)

    def test_flag_on_keeps_signals_and_marks_hints_advisory(self):
        raw = _line_pdf(_OUTLINE_LINES)
        summary = self.store.prepare(raw, sha(raw))
        kwargs = {"store": self.store}
        base = sensor.run_blue_sensor(summary["paperId"], summary["fileHash"], **kwargs)
        on = sensor.run_blue_sensor(
            summary["paperId"], summary["fileHash"], include_argument_outline=True, **kwargs,
        )
        self.assertEqual(on["signalCount"], base["signalCount"])
        self.assertEqual(on["signals"], base["signals"])
        pack = on["argumentOutline"]
        self.assertEqual(pack["schema"], "falsify.argument-outline.v1")
        self.assertEqual(pack["signals"], [])
        self.assertEqual(pack["signalCount"], 0)
        self.assertGreaterEqual(pack["hintCount"], 1)
        self.assertTrue(pack["triageHints"])
        self.assertTrue(all(hint.get("advisoryOnly") is True for hint in pack["triageHints"]))
        self.assertEqual(on["triageHints"], pack["triageHints"])
        stripped = dict(on)
        stripped.pop("argumentOutline")
        stripped.pop("triageHints")
        self.assertEqual(stripped, base)

    def test_invalid_outline_flag_and_manuscript_date_use_value_error(self):
        with self.assertRaises(ValueError) as bad_flag:
            sensor.run_blue_sensor("unused", include_argument_outline="yes")
        self.assertEqual(bad_flag.exception.args[0], "include_argument_outline")
        for bad_date in ("2020-13", "2020-02-31", "2020/01/01", "2020-1-01", 2020, ""):
            with self.assertRaises(ValueError) as bad:
                sensor.run_blue_sensor("unused", manuscript_date=bad_date)
            self.assertEqual(bad.exception.args[0], "invalid_manuscript_date")

    def test_red_key_in_outline_report_is_still_refused(self):
        raw = _line_pdf(("Abstract", "A short methods note for the sensor refusal check today."))
        summary = self.store.prepare(raw, sha(raw))
        planted = {
            "schema": "falsify.argument-outline.v1",
            "signals": [{"kind": "planted", "gold": "hidden"}],
            "triageHints": [{"kind": "limitations_absent", "advisoryOnly": True}],
            "hintCount": 1,
        }
        with patch("paper_blue_sensor.audit_argument_outline", return_value=planted):
            with self.assertRaisesRegex(ValueError, "forbidden_red_key"):
                sensor.run_blue_sensor(
                    summary["paperId"], summary["fileHash"], store=self.store,
                    include_argument_outline=True,
                )

    def test_manuscript_date_is_forwarded_and_hint_stays_advisory(self):
        raw = _line_pdf(("References", _CITATION_LINE))
        summary = self.store.prepare(raw, sha(raw))
        common = {
            "store": self.store,
            "include_external_oracle": True,
            "bib_transport": _chronology_transport,
        }
        base = sensor.run_blue_sensor(summary["paperId"], summary["fileHash"], **common)
        dated = sensor.run_blue_sensor(
            summary["paperId"], summary["fileHash"], manuscript_date="2020-01-01", **common,
        )
        self.assertEqual(dated["signalCount"], base["signalCount"])
        self.assertEqual(dated["signals"], base["signals"])
        self.assertNotIn("triageHints", base)
        hints = dated["triageHints"]
        self.assertEqual(len(hints), 1)
        hint = hints[0]
        self.assertEqual(hint["code"], "citation_postdates_manuscript")
        self.assertIs(hint["advisoryOnly"], True)
        self.assertEqual(hint["manuscriptDate"], "2020-01-01")
        self.assertNotIn("citation_postdates_manuscript", {s.get("kind") for s in dated["signals"]})
        calls = []

        def boom(provider, path):
            calls.append(provider)
            raise AssertionError("transport should not run for an invalid date")

        with self.assertRaises(ValueError) as bad:
            sensor.run_blue_sensor(
                summary["paperId"], manuscript_date="2020-13",
                include_external_oracle=True, bib_transport=boom, store=self.store,
            )
        self.assertEqual(bad.exception.args[0], "invalid_manuscript_date")
        self.assertEqual(calls, [])

    def test_standalone_numbered_refs_wrapped_doi_post_ref_stop_and_doi_priority(self):
        import paper_evidence_text as pet
        raw = _line_pdf((
            "References",
            "1.",
            "Alpha A. Web guide https://example.org/policy (2024).",
            "2.",
            "Beta B. Wrapped slash https://doi.org/",
            "10.1000/wrapped-slash (2025).",
            "3.",
            "Gamma G. Wrapped hyphen https://doi.org/10.1000/j-example-",
            "2026-99999-1 (2026).",
            "Publisher\u2019s note Example Press remains neutral.",
            "Methods",
            "4. Not a reference.",
        ))
        summary = self.store.prepare(raw, sha(raw))
        listed = pet.list_references(summary["paperId"], offset=0, limit=20, store=self.store)
        refs = listed["references"]
        self.assertEqual([r["index"] for r in refs], [1, 2, 3])
        self.assertEqual([r["doi"] for r in refs], [None, "10.1000/wrapped-slash", "10.1000/j-example-2026-99999-1"])
        ordered = sensor._oracle_refs(summary["paperId"], [], self.store, 3)
        self.assertEqual([r["index"] for r in ordered], [2, 3, 1])


if __name__ == "__main__":
    unittest.main()
