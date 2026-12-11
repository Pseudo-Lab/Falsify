"""Offline BLUE sensor evidence and page-scoped quote checks for hosted reviews."""

from collections import Counter

from .evidence import EvidenceError, _extraction_code


def run_hosted_blue_sensor(store, paper_id, file_hash):
    try:
        import paper_blue_sensor
        return paper_blue_sensor.run_blue_sensor(
            paper_id, file_hash=file_hash, store=store, include_external_oracle=False,
            include_figure_forensics=True, include_flow_triage=True,
            include_internal_consistency=True, include_argument_outline=True,
            include_meta_and_tables=True, include_pdf_security=True,
        )
    except Exception as error:
        raise EvidenceError(_extraction_code(error)) from None


def summarize_sensor(report):
    return {
        "schema": report["schema"], "tier": report["tier"], "signalCount": report["signalCount"],
        "byFamily": dict(Counter(signal["family"] for signal in report["signals"])),
        "truncated": bool(report.get("truncated")),
    }


def format_sensor_advisory(report, max_chars):
    advisory = ("UNVERIFIED_LAYER0_FORENSIC_SIGNALS_V1. "
                "Verify each signal and manuscript conclusion against the supplied paper text before reporting it.")
    if len(advisory) > max_chars:
        return ""
    for signal in report["signals"]:
        excerpt = " ".join(signal["excerpt"].split())
        line = f'\n{signal["family"]} {signal["subtype"]} p{signal["pageIndex"] + 1}: {excerpt}'
        if len(advisory) + len(line) <= max_chars:
            advisory += line
    return advisory


def annotate_quote_status(result, raw_pdf):
    if not result.get("findings"):
        return
    import blue_report_validate
    checks = []
    by_id = {}
    for finding in result["findings"]:
        page = int(finding["segmentId"].split("-", 1)[0][1:])
        if page <= blue_report_validate.MAX_SCAN_PAGES:
            checks.append({"id": finding["id"], "quote": finding["quote"], "page": page})
            by_id[finding["id"]] = finding
    if checks:
        validated = blue_report_validate.validate_blue_report(raw_pdf, {"findings": checks})
        for item in validated["quoteCheck"]["quotes"]:
            status = item["status"]
            by_id[item["findingId"]]["quoteStatus"] = "unverified" if status == "missing" else status
