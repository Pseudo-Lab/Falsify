"""Offline PDF chart discovery and calibrated marks in unrotated page coordinates."""
import re
from collections import defaultdict
from contextlib import contextmanager
from functools import reduce
from operator import or_

import pymupdf

from paper_chart_geometry import _value, axis_value, fit_axis
from paper_chart_printed import parse_printed_values
from paper_stat_math import count_decimals

_FIG_REF_RE = re.compile(r"\b(?:Figure|Fig\.?|그림)\s*(\d{1,3}[A-Za-z]?)\b", re.I)
_CONFIDENCE = re.compile(r"\b(?:90|95|99)(?:\.\d+)?\s*%\s*(?:CI|confidence\s+interval|CrI|credible\s+interval)\b", re.I)
_NUM = r"\d+(?:\.\d+)?"
_CLAIM = re.compile(rf"({_NUM})(?:\s*%?\s*(?:±|\+/-)\s*({_NUM})(?:\s*%)?"
                    rf"|\s*%?\s*\((?:SD|SE)\s*[:=]?\s*{_NUM}\s*%?\)(?:\s*%)?|\s*%)", re.I)


def extract_percent_claims(text):
    """Return each estimate, decimal precision, absolute uncertainty and source phrase."""
    claims = []
    for match in _CLAIM.finditer(_CONFIDENCE.sub(" ", text)):
        raw, token = match[0], match[1]
        if "%" not in raw:
            continue
        err = float(match[2] or 0)
        if "(" in raw:
            entry = parse_printed_values([raw.replace("%", "")])[0]
            err = entry["sd"] or entry["se"] or 0.0
        claims.append((float(token), count_decimals(token), err, raw))
    return claims


@contextmanager
def _unrotated(page):
    rotation, matrix, inverse = page.rotation % 360, page.rotation_matrix, page.derotation_matrix
    if rotation:
        page.set_rotation(0)
    try:
        yield matrix, inverse
    finally:
        if rotation:
            page.set_rotation(rotation)


def _figure_label(item):
    match = _FIG_REF_RE.search(str(item.get("caption") or ""))
    return match[1] if match else None


def _word_key(word):
    return (*[round(v, 2) for v in word[:4]], word[4])


def _lines(words, excluded=()):
    groups = defaultdict(list)
    for w in words:
        if _word_key(w) not in excluded:
            groups[w[5:7]].append(w)
    return [dict(text=" ".join(w[4] for w in line), source="pdf-text",
                 bbox=list(reduce(or_, (pymupdf.Rect(w[:4]) for w in line)))) for line in groups.values()]


def _drawing_box(draw):
    rect = draw["rect"]
    half = max(float(draw.get("width") or 1) / 2, 0.5)
    return rect + (-half, -half, half, half) if rect.is_empty else rect


def _background(rect, plot):
    return rect.width >= .85 * plot.width and rect.height >= .85 * plot.height


def _components(boxes):
    remaining = set(range(len(boxes)))
    while remaining:
        group = [boxes[remaining.pop()]]
        for box in group:
            padded = box + (-24, -24, 24, 24)
            neighbors = {i for i in remaining if boxes[i].x0 <= padded.x1 and boxes[i].x1 >= padded.x0
                         and boxes[i].y0 <= padded.y1 and boxes[i].y1 >= padded.y0}
            remaining.difference_update(neighbors)
            group.extend(boxes[i] for i in neighbors)
        if len(group) >= 4:
            yield reduce(or_, group)


def _caption(lines, rect):
    choices = []
    for line in lines:
        left, top, right, bottom = line["bbox"]
        if right < rect.x0 or left > rect.x1 or not _FIG_REF_RE.match(line["text"]):
            continue
        above, below = rect.y0 - bottom, top - rect.y1
        if 0 <= above <= 48 or 0 <= below <= 64:
            choices.append((max(above, below), line["text"]))
    return min(choices, default=(0, ""))[1]


def _candidates(page, occupied):
    drawings = page.get_drawings()
    if len(drawings) > 4000:
        return
    boxes = [_drawing_box(d) for d in drawings if d.get("rect") is not None]
    boxes = [b for b in boxes if not _background(b, page.rect)
             and all((b & area).get_area() < .5 * b.get_area() for area in occupied)]
    for rect in _components(boxes):
        if rect.width < 80 or rect.height < 60:
            continue
        padded = (rect + (-32, -32, 32, 32)) & page.rect
        if sum(_value(w[4].rstrip("%"))[0] is not None for w in page.get_text("words", clip=padded)) >= 2:
            yield padded, _caption(_lines(page.get_text("words")), rect)


def discover_vector_chart_candidates(raw_pdf, existing_figures=(), *, existing_tables=(), max_figures=12, max_pages=80):
    """Find uncovered vector plots and return padded display-space figure items."""
    found = []
    existing = [*existing_figures, *existing_tables]
    with pymupdf.open(stream=raw_pdf, filetype="pdf") as doc:
        for index in range(min(max_pages, len(doc))):
            if len(found) >= max_figures:
                break
            page = doc[index]
            with _unrotated(page) as (matrix, inverse):
                occupied = [pymupdf.Rect(i["bbox"]) * inverse for i in existing
                            if i.get("pageIndex") == index and len(i.get("bbox") or []) == 4]
                for n, (box, caption) in enumerate(_candidates(page, occupied), 1):
                    if len(found) >= max_figures:
                        return found
                    found.append(dict(id=f"vf-{index+1}-{n}", type="figure", pageIndex=index, caption=caption,
                                      bbox=[round(v, 3) for v in box * matrix], source="vector_chart"))
    return found


def _clusters(items, key, tol):
    groups = []
    for item in sorted(items, key=lambda x: x[key]):
        if not groups or item[key] - groups[-1][0][key] > tol:
            groups.append([])
        groups[-1].append(item)
    return groups


def _axis(words, dim, tolerance, extent):
    ticks = []
    for w in words:
        value, explicit = _value(w[4].rstrip("%"))
        if value is not None:
            center = ((w[0]+w[2])/2, (w[1]+w[3])/2)
            ticks.append(dict(pixel=center[dim], align=center[1-dim], value=value,
                              explicitLog=explicit, wordKey=_word_key(w)))
    fits = (fit_axis(group, extent) for group in _clusters(ticks, "align", tolerance))
    return max(filter(None, fits), key=lambda a: len(a["usedTicks"]), default=None)


def _printed(lines):
    values, remaining = [], []
    for line in lines:
        text = line["text"]
        for value, decimals, tol, raw in extract_percent_claims(text):
            values.append(dict(value=value, decimals=decimals, tol=tol, unit="%", rawText=raw))
            text = text.replace(raw, " ", 1)
        remaining.append(dict(line, text=text))
    values.extend(dict(e, unit=None, tol=e["sd"] or e["se"] or 0.0)
                  for e in parse_printed_values(remaining, default_source="pdf-text"))
    return values[:24]


def _label(box, words, vertical):
    anchor = ((box.x0 + box.x1)/2, box.y1) if vertical else (box.x0, (box.y0 + box.y1)/2)
    outside = [w for w in words if (0 <= (w[1]+w[3])/2 - box.y1 <= 32 if vertical
                                    else 0 <= box.x0 - w[2] <= 32)]

    def distance(w):
        return ((w[0]+w[2])/2 - anchor[0])**2 + ((w[1]+w[3])/2 - anchor[1])**2
    return min(outside, key=distance)[4] if outside else ""


def _bars(drawings, rect, plot, words, y_axis, x_axis):
    boxes = [part[1] for draw in drawings if draw.get("fill") is not None
             for part in draw["items"] if part[0] == "re" and not _background(part[1], plot) and part[1] in rect]
    for axis, base, end in ((y_axis, 3, 1), (x_axis, 0, 2)):
        if not axis:
            continue
        group = max(_clusters(boxes, base, 3), key=len, default=[])
        if len(group) >= 2:
            mid = (rect[base] + rect[end]) / 2
            tol = max(.5, abs(axis_value(axis, mid+.5) - axis_value(axis, mid-.5)) / 2)
            return axis, [dict(label=_label(b, words, base == 3), value=axis_value(axis, b[end]),
                               tol=tol, unit=_unit(axis)) for b in group[:16]]
    return y_axis, []


def _unit(axis):
    return "%" if axis and any(t["wordKey"][-1].endswith("%") for t in axis["usedTicks"]) else None


def _vertices(draw, rect, plot):
    points = []
    for part in draw["items"]:
        if part[0] not in ("l", "c"):
            continue
        a, b = part[1], part[-1]
        if a.y == b.y and abs(a.x - b.x) >= .9 * plot.width:
            return []
        if a.x == b.x and abs(a.y - b.y) >= .9 * plot.height:
            return []
        points.extend(tuple(p) for p in (a, b) if p in rect)
    return list(dict.fromkeys(points))


def _series(drawings, rect, plot, axis):
    series = defaultdict(list)
    for draw in drawings:
        if not axis or not draw.get("color") or draw.get("fill") is not None:
            continue
        points = _vertices(draw, rect, plot)
        if len(points) >= 3:
            series[draw["color"]].extend(axis_value(axis, y) for x, y in points)
    return [dict(color=c, min=min(v), max=max(v), start=v[0], end=v[-1], count=len(v))
            for c, v in list(series.items())[:6]]


def _chart(page, item, rect):
    expanded = (rect + (-32, -32, 32, 32)) & page.rect
    ticks = page.get_text("words", clip=expanded)
    y, x = _axis(ticks, 1, 12, expanded.height), _axis(ticks, 0, 8, expanded.width)
    adopted = {t["wordKey"] for axis in (y, x) if axis for t in axis["usedTicks"]}
    printed = _printed(_lines(page.get_text("words", clip=rect), adopted))
    drawings = _inside_drawings(page, rect)
    plot = rect + (32, 32, -32, -32) if item.get("source") == "vector_chart" else rect
    axis, bars = _bars(drawings, rect, plot, ticks, y, x)
    series = _series(drawings, rect, plot, y)
    if bars or series or printed:
        values = [t["value"] for t in axis["usedTicks"]] if axis else []
        return dict(itemId=item.get("id"), pageIndex=page.number, figureLabel=_figure_label(item), bbox=item["bbox"],
                    kind="vector_bar" if bars else "vector_line" if series else "printed_chart",
                    scale=axis and axis["scale"], yRange=[min(values), max(values)] if values else None,
                    yUnit=_unit(axis), bars=bars, seriesExtrema=series, printedValues=printed)


def _inside_drawings(page, rect):
    drawings = [d for d in page.get_drawings() if d.get("rect") is not None and rect.intersects(_drawing_box(d))]
    return drawings if len(drawings) <= 2000 else []


def extract_vector_charts(raw_pdf, figure_items, *, max_figures=12, max_pages=80):
    """Read printed estimates and calibrated marks from display-space figure boxes."""
    charts = []
    with pymupdf.open(stream=raw_pdf, filetype="pdf") as doc:
        for item in figure_items:
            index = item.get("pageIndex")
            if type(index) is not int or not 0 <= index < min(max_pages, len(doc)):
                continue
            if item.get("classification") == "decorative" or len(item.get("bbox") or []) != 4:
                continue
            if max_figures <= 0:
                break
            max_figures -= 1
            page = doc[index]
            with _unrotated(page) as (_, inverse):
                chart = _chart(page, item, pymupdf.Rect(item["bbox"]) * inverse)
                if chart:
                    charts.append(chart)
    return charts


def _ledger_entry(chart):
    title = f'Fig {chart.get("figureLabel") or chart.get("itemId")}(p{chart["pageIndex"]+1}'
    if chart.get("yRange"):
        lo, hi = chart["yRange"]
        title += f', {chart["scale"]} y {lo:g}..{hi:g}{chart.get("yUnit") or ""}'
    groups = dict(bars=[f'{b["label"]}:{b["value"]:.5g}' for b in chart.get("bars", [])],
                  series=[f'{s["min"]:.5g}..{s["max"]:.5g}' for s in chart.get("seriesExtrema", [])],
                  printed=[v["rawText"] for v in chart.get("printedValues", [])])
    return title + "): " + ", ".join(f"{k}=[{', '.join(v)}]" for k, v in groups.items() if v)


def format_chart_ledger(charts):
    """Keep each chart intact so callers can budget whole entries."""
    return " | ".join(_ledger_entry(c).replace(" | ", "|") for c in charts)
