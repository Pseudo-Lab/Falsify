"""Bounded table and figure text for the existing text-only BLUE transport.

context_for_review reads an EvidenceStore and returns {"text", "coverage"}.
It does not call a model. It is not an MCP tool. Image bytes stay out of the
text; crop objects name regions for a separate render. Callers that need tool
calls use paper_mcp.py instead.
"""
import json
import re

SCHEMA = "falsify.paper-evidence.v1"
MAX_CONTEXT_CHARS = 24_000
_HEX = re.compile(r"[0-9a-f]{64}\Z")
_CODE = re.compile(r"[a-z0-9_]{1,80}\Z")
_DELIVERY = "delivery: text for an existing text-only review; not a model tool call; no image bytes in this text"
MCP_TOOL_GUIDANCE = (
    "mcpTools (when MCP is active): status, list_items, read_item, render_region, "
    "read_page_text, search_text, list_references, audit_statistics"
)
_CURVE_KEYS = ('id', 'name', 'color', 'requestedColor', 'effectiveColor', 'axisBinding', 'traceAmbiguous', 'pointKind')
_ROW_KEYS = {"row", "column", "rowSpan", "columnSpan", "text", "bbox", "header"}
HEADER_SUMMARY_CHARS = 240


def mcp_guidance():
    """Return read-only MCP tool guidance for BLUE prompts when MCP is active."""
    return MCP_TOOL_GUIDANCE


def _curve_source(series):
    """Compact series provenance. Points and numeric cells stay out of this copy."""
    summary = {key: series[key] for key in _CURVE_KEYS if key in series}
    points = series.get('points') if isinstance(series.get('points'), list) else []
    origins, roles = [], []
    for point in points:
        if not isinstance(point, dict):
            continue
        origin, role = point.get('origin'), point.get('role')
        if isinstance(origin, str) and origin not in origins:
            origins.append(origin)
        if isinstance(role, str) and role not in roles:
            roles.append(role)
    if origins:
        summary['origins'] = origins
    if roles:
        summary['roles'] = roles
    if isinstance(series.get('sampling'), dict):
        summary['sampling'] = series['sampling']
    if isinstance(series.get('sourceStroke'), dict):
        summary['sourceStroke'] = series['sourceStroke']
    summary['pointCount'] = len(points)
    return summary


class _Block:
    def __init__(self, item_id, kind, text, complete, *, page_index=0, caption=None, classification="scientific", index=0):
        self.item_id = item_id
        self.kind = kind
        self.text = text
        self.complete = complete
        self.page_index = page_index
        self.caption = caption
        self.classification = classification
        self.index = index
        self.header_summary = None

    def rank_key(self):
        if self.kind == "table":
            tier = 0 if self.caption else 1
        elif self.kind == "figure":
            tier = 4 if self.classification == "decorative" else (2 if self.caption else 3)
        else:
            tier = 3
        page = self.page_index if type(self.page_index) is int and self.page_index >= 0 else 10**9
        return (tier, page, self.index)


def _validate_summary_counts(summary):
    counts = summary.get("counts")
    if (not isinstance(counts, dict) or type(counts.get("tables")) is not int or type(counts.get("figures")) is not int
            or counts["tables"] < 0 or counts["figures"] < 0):
        raise ValueError("paper_evidence_summary_invalid")


def _validate_summary_facts(summary):
    if summary.get("status") not in ("ready", "partial"):
        raise ValueError("paper_evidence_summary_invalid")
    if type(summary.get("pageCount")) is not int or summary["pageCount"] < 0:
        raise ValueError("paper_evidence_summary_invalid")
    _validate_summary_counts(summary)
    if type(summary.get("engine")) is not str or not summary["engine"]:
        raise ValueError("paper_evidence_summary_invalid")
    limitations = summary.get("limitations")
    if not isinstance(limitations, list) or any(type(item) is not str for item in limitations):
        raise ValueError("paper_evidence_summary_invalid")
    if type(summary.get("expiresAt")) is not str or not summary["expiresAt"]:
        raise ValueError("paper_evidence_summary_invalid")


def require_summary(summary, paper_id=None, file_hash=None):
    """Reject a store summary that is not the shared evidence contract."""
    if not isinstance(summary, dict) or summary.get("schema") != SCHEMA:
        raise ValueError("paper_evidence_summary_invalid")
    found_id, found_hash = summary.get("paperId"), summary.get("fileHash")
    if type(found_id) is not str or not 1 <= len(found_id) <= 160:
        raise ValueError("paper_evidence_id_invalid")
    if type(found_hash) is not str or _HEX.fullmatch(found_hash) is None:
        raise ValueError("paper_evidence_hash_invalid")
    if paper_id is not None and found_id != paper_id:
        raise ValueError("paper_evidence_unknown_id")
    if file_hash is not None and found_hash != file_hash:
        raise ValueError("paper_evidence_hash_mismatch")
    _validate_summary_facts(summary)
    return summary


def _fixed(exc):
    code = exc.args[0] if exc.args and type(exc.args[0]) is str else ""
    if _CODE.fullmatch(code):
        raise ValueError(code) from None
    raise ValueError("paper_evidence_failed") from None


def _default_store():
    from paper_evidence import default_store
    return default_store


def _require_page(page, paper_id, file_hash):
    if not isinstance(page, dict) or page.get("paperId") != paper_id or page.get("fileHash") != file_hash:
        raise ValueError("paper_evidence_hash_mismatch")
    total, items = page.get("total"), page.get("items")
    if type(total) is not int or total < 0 or not isinstance(items, list):
        raise ValueError("paper_evidence_summary_invalid")
    for meta in items:
        if not isinstance(meta, dict) or type(meta.get("id")) is not str or not meta["id"] or type(meta.get("type")) is not str:
            raise ValueError("paper_evidence_summary_invalid")
    return items, total, page.get("nextOffset")


def _collect(store, paper_id, file_hash):
    items, offset, total, capped = [], 0, 0, True
    for _ in range(10000):
        try:
            page = store.list_items(paper_id, kind=None, page_index=None, offset=offset, limit=50)
        except KeyError:
            raise ValueError("paper_evidence_unknown_id") from None
        except ValueError as exc:
            _fixed(exc)
        batch, total, nxt = _require_page(page, paper_id, file_hash)
        items.extend(batch)
        if len(items) >= total or not batch or nxt is None or type(nxt) is not int or nxt <= offset:
            capped = False
            break
        offset = nxt
    return items, max(0, total - len(items)), capped


def _format_table_logical(item, lines):
    for key in ("logicalTableId", "partIndex", "partCount", "continuedFromId", "continuedIds", "footnotes", "units"):
        if key in item and item[key] not in (None, []):
            lines.append(f"{key}: " + json.dumps(item[key], ensure_ascii=False))
    if isinstance(item.get("logicalTable"), dict) and item["logicalTable"].get("caption") and not item.get("caption"):
        lines.append("logicalCaption: " + json.dumps(item["logicalTable"]["caption"], ensure_ascii=False))


def _compact_cell(cell):
    """Cell without its bbox (the item bbox and crop locate the table) and without default 1-spans."""
    return {key: value for key, value in cell.items()
            if key != "bbox" and not (key in ("rowSpan", "columnSpan") and value == 1)}


def _format_row(row_idx, row_cells):
    """A plain row (one header flag, no spans or richText, columns 0..k-1) is one line; any other row keeps a line per cell."""
    header = row_cells[0].get("header")
    plain = (all(set(cell) <= _ROW_KEYS and cell.get("header") is header
                 and cell.get("rowSpan", 1) == 1 and cell.get("columnSpan", 1) == 1 for cell in row_cells)
             and [cell.get("column") for cell in row_cells] == list(range(len(row_cells))))
    if plain:
        row = {"header": header, "cells": [cell.get("text") for cell in row_cells]}
        return [f"r{row_idx} " + json.dumps(row, ensure_ascii=False, separators=(",", ":"))]
    return ["cell " + json.dumps(_compact_cell(cell), ensure_ascii=False, separators=(",", ":")) for cell in row_cells]


def _extract_header_summary(item):
    """Row-0 cell texts of a table with body rows, so an omitted table still names its columns in the footer."""
    table = item.get("table")
    cells = table.get("cells") if isinstance(table, dict) else None
    if not isinstance(cells, list) or not any(isinstance(cell, dict) and cell.get("row") not in (None, 0) for cell in cells):
        return None
    summary = " | ".join(" ".join(cell["text"].split()) for cell in cells
                         if isinstance(cell, dict) and cell.get("row") == 0 and isinstance(cell.get("text"), str))
    return summary if len(summary) <= HEADER_SUMMARY_CHARS else summary[:HEADER_SUMMARY_CHARS - 3] + "..."


def _format_table(item, lines, complete):
    _format_table_logical(item, lines)
    table = item.get("table")
    cells = table.get("cells") if isinstance(table, dict) else None
    if isinstance(table, dict) and "rows" in table:
        lines.append("storeRows: " + json.dumps(table.get("rows"), ensure_ascii=False))
    if isinstance(table, dict) and "columns" in table:
        lines.append("storeColumns: " + json.dumps(table.get("columns"), ensure_ascii=False))
    if not isinstance(cells, list):
        lines.append("cells: unavailable")
        complete = False
    else:
        lines.append("cells:")
        rows = {}
        for cell in cells:
            if not isinstance(cell, dict):
                lines.append("cell unavailable")
                complete = False
                continue
            rows.setdefault(cell.get("row"), []).append(cell)
        for row_idx, row_cells in rows.items():
            lines.extend(_format_row(row_idx, row_cells))
    return complete


def _format_figure_chart_meta(item, lines):
    chart = item.get("chart") if isinstance(item.get("chart"), dict) else None
    printed_vals = item.get("printedValues") if "printedValues" in item else (chart.get("printedValues") if chart else None)
    if printed_vals not in (None, []):
        lines.append("printedValues: " + json.dumps(printed_vals, ensure_ascii=False, separators=(",", ":")))
    ci_bounds = item.get("ciBounds") if "ciBounds" in item else (chart.get("ciBounds") if chart else None)
    if ci_bounds not in (None, []):
        lines.append("ciBounds: " + json.dumps(ci_bounds, ensure_ascii=False, separators=(",", ":")))
    warnings = _collect_figure_warnings(item, chart)
    if warnings:
        lines.append("chartWarnings: " + json.dumps(warnings, ensure_ascii=False, separators=(",", ":")))
    if isinstance(item.get("digitized"), (dict, list)):
        lines.append("digitized: " + json.dumps(item["digitized"], ensure_ascii=False, separators=(",", ":")))
    if chart:
        skip = {"printedValues", "ciBounds", "warnings", "zeroSeriesWarning", "issues"}
        digitized_part = {k: v for k, v in chart.items() if k not in skip}
        if digitized_part:
            lines.append("digitizedChart: " + json.dumps(digitized_part, ensure_ascii=False, separators=(",", ":")))


def _collect_figure_warnings(item, chart):
    warnings = {}
    for src, prefix in ((item, ""), (chart, "chart.")):
        if not isinstance(src, dict):
            continue
        for key in ("warnings", "zeroSeriesWarning", "issues"):
            val = src.get(key)
            if val not in (None, [], False, ""):
                warnings[f"{prefix}{key}"] = val
    return warnings


def _format_block(paper_id, item, kind, index=0):
    item_id = item["id"]
    page, bbox = item.get("pageIndex"), item.get("bbox")
    caption, provenance = item.get("caption"), item.get("provenance")
    classification = item.get("classification") if kind == "figure" and item.get("classification") in ("decorative", "scientific") else "scientific"
    complete = (type(page) is int and page >= 0 and (caption is None or type(caption) is str)
                and (provenance is None or isinstance(provenance, (str, dict))))
    try:
        crop = {"paperId": paper_id, "itemId": item_id, "pageIndex": page, "bbox": bbox}
        lines = [
            f"{kind.upper()} id={json.dumps(item_id, ensure_ascii=False)} pageIndex={json.dumps(page)} bbox={json.dumps(bbox, ensure_ascii=False)}",
            "crop: " + json.dumps(crop, ensure_ascii=False, separators=(",", ":")),
            "caption: " + json.dumps(caption, ensure_ascii=False),
            "provenance: " + json.dumps(provenance, ensure_ascii=False),
        ]
        if kind == "figure":
            if "classification" in item:
                lines.append("classification: " + json.dumps(classification, ensure_ascii=False))
            _format_figure_chart_meta(item, lines)
        if kind == "table":
            complete = _format_table(item, lines, complete)
        elif kind != "figure":
            lines.append("cells: unavailable")
            complete = False
        text = "\n".join(lines)
    except (TypeError, ValueError):
        return _Block(item_id, kind if kind in ("table", "figure") else "other",
                      f"ITEM id={json.dumps(item_id, ensure_ascii=False)} unavailable", False,
                      page_index=page, caption=caption, classification=classification, index=index)
    return _Block(item_id, kind if kind in ("table", "figure") else "other", text, complete,
                  page_index=page, caption=caption, classification=classification, index=index)


def _load_block(store, paper_id, file_hash, meta, index=0, loaded_items=None):
    item_id, kind = meta["id"], meta["type"] if meta["type"] in ("table", "figure") else "other"
    classification = meta.get("classification") if kind == "figure" and meta.get("classification") in ("decorative", "scientific") else "scientific"
    try:
        item = store.read_item(paper_id, item_id)
    except KeyError:
        return _Block(item_id, kind, f"ITEM id={json.dumps(item_id, ensure_ascii=False)} unavailable", False,
                      page_index=meta.get("pageIndex"), caption=meta.get("caption"), classification=classification, index=index)
    except ValueError as exc:
        _fixed(exc)
    if not isinstance(item, dict) or item.get("id") != item_id:
        raise ValueError("paper_evidence_summary_invalid")
    if "fileHash" in item and item.get("fileHash") != file_hash:
        raise ValueError("paper_evidence_hash_mismatch")
    if loaded_items is not None:
        loaded_items.append(item)
    block = _format_block(paper_id, item, kind, index=index)
    block.header_summary = _extract_header_summary(item)
    return block


def _header(summary, facts, omitted_ids, limitations_in_text, decorative_note=None):
    count = len(omitted_ids) + facts["list_gap"]
    lines = [
        "prepared-evidence falsify.paper-evidence.v1",
        _DELIVERY,
        MCP_TOOL_GUIDANCE,
        f"paperId: {summary['paperId']}",
        f"fileHash: {summary['fileHash']}",
        f"status: {summary['status']}",
        f"pageCount: {summary['pageCount']}",
        f"engine: {summary['engine']}",
        f"expiresAt: {summary['expiresAt']}",
        f"counts: tables={summary['counts']['tables']} figures={summary['counts']['figures']}",
        f"listed: tables={facts['listed_tables']} figures={facts['listed_figures']}",
        "captions are label heuristics, not verified associations. cell text is raw and uncorrected.",
        "limitationsInText: " + ("true" if limitations_in_text else "false"),
    ]
    if limitations_in_text:
        lines.append("limitations:")
        lines.extend(f"- {item}" for item in summary["limitations"])
    if decorative_note:
        lines.append(decorative_note)
    lines.extend([
        f"truncationCount: {count}",
        "omittedIds: " + json.dumps(omitted_ids, ensure_ascii=False),
        f"listGap: {facts['list_gap']}",
        f"unlisted: {facts['unlisted']}",
        f"countGap: {facts['count_gap']}",
        f"unavailableItems: {facts['unavailable']}",
        "listIncomplete: " + ("true" if facts["list_incomplete"] else "false"),
    ])
    return "\n".join(lines)


def _tally(blocks):
    return {"tables": sum(block.kind == "table" for block in blocks),
            "figures": sum(block.kind == "figure" for block in blocks)}


def _result(summary, text, facts, included, omitted, max_chars, limitations_in_text):
    if len(text) > max_chars:
        raise ValueError("paper_evidence_failed")
    omitted_ids = [block.item_id for block in omitted]
    other_in, other_out = sum(block.kind == "other" for block in included), sum(block.kind == "other" for block in omitted)
    coverage = {
        "paperId": summary["paperId"], "fileHash": summary["fileHash"], "engine": summary["engine"],
        "status": summary["status"], "limitations": list(summary["limitations"]), "pageCount": summary["pageCount"],
        "counts": {"tables": summary["counts"]["tables"], "figures": summary["counts"]["figures"]},
        "expiresAt": summary["expiresAt"],
        "listed": {"tables": facts["listed_tables"], "figures": facts["listed_figures"]},
        "included": _tally(included), "omitted": _tally(omitted), "omittedIds": omitted_ids,
        "unlisted": facts["unlisted"], "countGap": facts["count_gap"], "listGap": facts["list_gap"],
        "listIncomplete": facts["list_incomplete"], "unavailableItems": facts["unavailable"],
        "limitationsInText": limitations_in_text, "maxChars": max_chars, "charCount": len(text),
        "truncationCount": len(omitted_ids) + facts["list_gap"],
    }
    coverage["truncated"] = bool(coverage["truncationCount"] or not limitations_in_text or facts["list_incomplete"] or facts["unavailable"])
    if other_in or other_out:
        coverage["other"] = {"included": other_in, "omitted": other_out}
    return {"text": text, "coverage": coverage}


def _decorative_note(decorative_blocks):
    if not decorative_blocks:
        return None
    ids = [b.item_id for b in decorative_blocks]
    shown = ids[:10]
    suffix = f", ... (+{len(ids) - 10} more)" if len(ids) > 10 else ""
    return f"Decorative repeated assets omitted: {len(ids)} (ids: {', '.join(shown)}{suffix})"


def _omitted_scientific_footer(omitted_blocks, budget):
    sci = [b for b in omitted_blocks if b.classification != "decorative"]
    if not sci or budget <= 48:
        return ""
    header = "Omitted scientific items (fetch via read_item / render_region):"
    if len(header) > budget:
        return ""
    lines, used = [header], len(header)
    for b in sci:
        cap = b.caption if isinstance(b.caption, str) else None
        if cap and len(cap) > 80:
            cap = cap[:77] + "..."
        line = (
            f"- id={json.dumps(b.item_id, ensure_ascii=False)} type={json.dumps(b.kind)} "
            f"pageIndex={json.dumps(b.page_index)} caption={json.dumps(cap, ensure_ascii=False)}"
        )
        if b.header_summary:
            line += " headers=" + json.dumps(b.header_summary, ensure_ascii=False)
        if used + 1 + len(line) > budget:
            break
        lines.append(line)
        used += 1 + len(line)
    return "\n".join(lines) if len(lines) > 1 else ""


def _partition_blocks(blocks):
    ranked = sorted(blocks, key=lambda b: b.rank_key())
    scientific = [b for b in ranked if b.classification != "decorative"]
    decorative = [b for b in ranked if b.classification == "decorative"]
    if scientific and decorative:
        return scientific, decorative, _decorative_note(decorative)
    return ranked, [], None


def _try_pack(summary, blocks, facts, max_chars, limitations_in_text):
    """Grow the omitted-id list until the header and the kept items agree."""
    pack_blocks, always_omitted, dec_note = _partition_blocks(blocks)
    omitted_pack = []
    seen = set()
    for _ in range(len(pack_blocks) + 2):
        omitted_ids = [b.item_id for b in omitted_pack] + [b.item_id for b in always_omitted]
        header = _header(summary, facts, omitted_ids, limitations_in_text, decorative_note=dec_note)
        if len(header) > max_chars:
            return None
        footer = _omitted_scientific_footer(omitted_pack, max_chars - len(header) - 1)
        footer_cost = len(footer) + 1 if footer else 0
        room, used, chosen, new_omitted = max_chars - len(header) - footer_cost, 0, [], []
        for block in pack_blocks:
            piece = len(block.text) + 1
            if used + piece <= room:
                chosen.append(block)
                used += piece
            else:
                new_omitted.append(block)
        state = tuple(b.item_id for b in new_omitted)
        if state == tuple(b.item_id for b in omitted_pack):
            body = [header, *(b.text for b in chosen)]
            if footer:
                body.append(footer)
            text = "\n".join(body)
            return _result(summary, text, facts, chosen, new_omitted + always_omitted, max_chars, limitations_in_text)
        if state in seen:
            return None
        seen.add(state)
        omitted_pack = new_omitted
    return None


def _last_resort(summary, blocks, facts, max_chars):
    count = len(blocks) + facts["list_gap"]
    options = [
        f"paperId: {summary['paperId']}\nfileHash: {summary['fileHash']}\ntruncationCount: {count}\nlimitationsInText: false",
        f"truncationCount: {count}",
    ]
    text = next((option for option in options if len(option) <= max_chars), "")
    return _result(summary, text, facts, [], list(blocks), max_chars, False)


def _analysis_header(kind, native, method):
    header = ('DERIVED OCR transcription; may contain recognition errors; confidence is engine-reported.' if kind == 'ocr'
              else 'DERIVED PDF path geometry; source endpoints keep their page coordinates and cubic interiors are interpolated samples with a recorded pixel error. This is not experimental observation data or a confidence interval.'
              if native
              else 'DERIVED curve samples; PlotTracer pixel coordinates and source-bound axis calibration. Samples are not independent observations or confidence-interval endpoints. Point origin and role distinguish measured pixels from interpolated samples such as WPD XStep.'
              if method == 'oss-pixel-calibration'
              else 'DERIVED chart table; caller-selected axis ticks and image points, pixel-calibrated estimates, not measured source data.'
              if method == 'caller-selected-ticks-and-points'
              else 'DERIVED chart table; OCR axis ticks and original curve pixels, calibrated raster estimates. Inspect axis fits, rejected ticks and series binding.'
              if method == 'ocr-tick-pixel-calibration'
              else 'DERIVED chart table; numeric values are model estimates, not measured source data.')
    return header


def _analysis_context_entry(entry, kind, native, method):
    context_entry = entry
    # Pixel-calibrated rows already have their full numeric values and
    # original point bounds in geometry.series.points. Repeating them
    # again as numericCells can evict the entire recovered chart from
    # BLUE's context. Keep the original analysis intact for MCP/export.
    # Native path context keeps the source stroke and a per-series
    # origin summary instead of a second copy of the sample arrays.
    if kind == 'chart' and isinstance(entry['data'].get('geometry'), dict) and (native or method in ('ocr-tick-pixel-calibration','oss-pixel-calibration')):
        context_data = {key: value for key, value in entry['data'].items() if key != 'numericCells'}
        context_data.update(schema='falsify.chart-context.v1', sourceSchema=entry['data']['schema'],
                            representation='table-and-original-curve-points')
        context_entry = {**entry, 'data': context_data}
        if native or method == 'oss-pixel-calibration':
            geometry = entry['data']['geometry']
            context_data.pop('geometry', None)
            context_data['geometrySummary'] = {key: geometry[key] for key in ('plotBbox','sourcePlotBbox','axes','calibrationSource','pointKind','provenance','vectorSource') if key in geometry}
            context_data['curveSources'] = [_curve_source(series) for series in geometry.get('series', [])]
            context_data['representation'] = 'table-and-vector-summary' if native else 'table-and-geometry-summary'
    return context_entry


def _append_analyses(store, paper_id, file_hash, blocks):
    analyses = []
    if hasattr(store, 'list_analyses'):
        listing = store.list_analyses(paper_id)
        if listing.get('fileHash') != file_hash: raise ValueError('paper_evidence_hash_mismatch')
        for meta in listing.get('items', []):
            entry = store.read_analysis(paper_id, meta['analysisId'])
            if entry.get('fileHash') != file_hash: raise ValueError('paper_evidence_hash_mismatch')
            analysis_id = entry['analysisId']
            kind = entry['kind']
            provenance = entry['data'].get('provenance') if isinstance(entry['data'].get('provenance'), dict) else {}
            method = provenance.get('method')
            native = provenance.get('vector') == 'pdf-native-path'
            header = _analysis_header(kind, native, method)
            context_entry = _analysis_context_entry(entry, kind, native, method)
            text = header + '\n' + json.dumps(context_entry, ensure_ascii=False, separators=(',', ':'))
            blocks.append(_Block(analysis_id, 'other', text, True, page_index=entry.get('pageIndex', 0), index=len(blocks)))
            analyses.append({'analysisId':analysis_id, 'kind':kind, 'pageIndex':entry['pageIndex'],
                             'imageSha256':entry['inputImage']['sha256'], 'provenance':entry['data'].get('provenance')})
            if context_entry is not entry:
                analyses[-1]['representation'] = context_entry['data']['representation']
    return analyses


def _coverage_facts(summary, metas, blocks, unlisted, capped):
    listed_tables = sum(meta.get("type") == "table" for meta in metas)
    listed_figures = sum(meta.get("type") == "figure" for meta in metas)
    counts = summary["counts"]
    count_gap = max(0, counts["tables"] - listed_tables) + max(0, counts["figures"] - listed_figures)
    facts = {
        "listed_tables": listed_tables, "listed_figures": listed_figures, "unlisted": unlisted,
        "count_gap": count_gap, "list_gap": max(unlisted, count_gap),
        "list_incomplete": bool(capped or unlisted or count_gap),
        "unavailable": sum(not block.complete for block in blocks),
    }
    return facts


def _validate_context_request(paper_id, file_hash, max_chars):
    if type(paper_id) is not str or not 1 <= len(paper_id) <= 160:
        raise ValueError("paper_evidence_id_invalid")
    if type(file_hash) is not str or _HEX.fullmatch(file_hash) is None:
        raise ValueError("paper_evidence_hash_invalid")
    if type(max_chars) is not int or max_chars < 0:
        raise ValueError("paper_evidence_budget_invalid")


def _stat_audit_footer(signals, budget):
    if not signals or budget <= 72:
        return ""
    header = "Deterministic stat pre-check signals (verify context before citing):"
    if len(header) > budget:
        return ""
    lines, used = [header], len(header)
    for sig in signals:
        detail = str(sig.get("detail") or "").strip()
        if len(detail) > 140:
            detail = detail[:137] + "..."
        line = (
            f"- {sig.get('id')} kind={sig.get('kind')} pageIndex={sig.get('pageIndex')} "
            f"itemId={json.dumps(sig.get('itemId'), ensure_ascii=False)}: {detail}"
        )
        if used + 1 + len(line) > budget:
            break
        lines.append(line)
        used += 1 + len(line)
    return "\n".join(lines) if len(lines) > 1 else ""


def _attach_stat_audit(packed, paper_id, file_hash, summary, loaded_items, store, max_chars):
    if max_chars <= 0:
        return
    from paper_stat_audit import audit_loaded_paper
    audit = audit_loaded_paper(paper_id, file_hash, summary, loaded_items, max_signals=30, store=store)
    signals = audit.get("signals") or []
    if not signals:
        return
    packed["coverage"]["statAuditSignals"] = len(signals)
    room = max_chars - len(packed["text"]) - 1
    budget = min(2400, max_chars // 8, room)
    footer = _stat_audit_footer(signals, budget)
    if footer:
        packed["text"] = packed["text"] + "\n" + footer
        packed["coverage"]["charCount"] = len(packed["text"])


def context_for_review(paper_id, file_hash, store=None, max_chars=MAX_CONTEXT_CHARS, include_stat_audit=True):
    """Return bounded raw table cells and figure captions for one prepared PDF.

    Hash mismatch and an unknown paper id are rejected. truncationCount counts
    items left out of text: budget omissions plus the list gap. Limitations
    that do not fit stay in coverage and limitationsInText is false.
    """
    _validate_context_request(paper_id, file_hash, max_chars)
    store = _default_store() if store is None else store
    try:
        summary = store.status(paper_id)
    except KeyError:
        raise ValueError("paper_evidence_unknown_id") from None
    except ValueError as exc:
        _fixed(exc)
    require_summary(summary, paper_id=paper_id, file_hash=file_hash)
    metas, unlisted, capped = _collect(store, paper_id, file_hash)
    loaded_items = []
    blocks = [_load_block(store, paper_id, file_hash, meta, index=i, loaded_items=loaded_items) for i, meta in enumerate(metas)]
    analyses = _append_analyses(store, paper_id, file_hash, blocks)
    facts = _coverage_facts(summary, metas, blocks, unlisted, capped)
    packed = _try_pack(summary, blocks, facts, max_chars, True)
    if packed is None:
        packed = _try_pack(summary, blocks, facts, max_chars, False)
    if packed is None:
        packed = _last_resort(summary, blocks, facts, max_chars)
    if analyses:
        omitted = set(packed['coverage']['omittedIds'])
        packed['coverage']['analyses'] = {'available':len(analyses), 'included':[x for x in analyses if x['analysisId'] not in omitted],
                                         'omitted':[x['analysisId'] for x in analyses if x['analysisId'] in omitted]}
    if include_stat_audit:
        _attach_stat_audit(packed, paper_id, file_hash, summary, loaded_items, store, max_chars)
    return packed
