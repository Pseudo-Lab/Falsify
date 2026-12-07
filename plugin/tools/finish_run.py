"""Close a run: stamp end time, duration and model in meta.json.

Usage: python tools/finish_run.py <run folder> --model <model id> [--effort <level>]

For red runs, also moves keys/ (the answers and red_report.html) out of the workspace to
../falsify-keys/<paper>/<run>/, so later Blue sessions cannot read them.
"""
import argparse
import json
import re
import shutil
import subprocess
import sys
from datetime import datetime
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]  # the workspace (this file is the copy in <workspace>/tools)
KEYS_ROOT = ROOT.parent / "falsify-keys"


# Blue v6 saves Blue_v6_결과.md; older runs have blue_result.md (or results/blue_result.md).
RESULT_NAMES = ["Blue_v6_결과.md", "blue_result.md", "results/blue_result.md"]


def split_cells(line):
    return [c.strip() for c in re.split(r"(?<!\\)\|",line.strip().strip("|"))]


def findings_table(result):
    """(header, data rows) of the findings table: the first table whose first header cell is
    ID (v6) or 번호 / No. (older results). The v6 result also has other tables (A0, D-1, D-2)."""
    lines = result.read_text(encoding="utf-8").splitlines()
    for i, line in enumerate(lines):
        if not line.strip().startswith("|"):
            continue
        header = split_cells(line)
        if not re.fullmatch(r"(id|no\.?|번호)", header[0].strip("*` ").lower()):
            continue
        rows = []
        for row in lines[i + 1:]:
            if not row.strip().startswith("|"):
                break
            if not re.fullmatch(r"[\s|:-]+", row):
                rows.append(split_cells(row))
        return header, rows
    return None, []


def count_findings(run):
    """{'findings': n} plus, for a v6 table, the 아님 / 확인필요 counts from the 판정 column."""
    result = next((run / n for n in RESULT_NAMES if (run / n).is_file()), None)
    if result is None:
        return {"findings": None}
    header, rows = findings_table(result)
    counts = {"findings": len(rows)}
    verdict = next((i for i, h in enumerate(header or []) if h.startswith("판정")), None)
    if verdict is not None:
        values = [re.sub(r"\s", "", r[verdict]) if verdict < len(r) else "" for r in rows]
        counts["verdict_아님"] = values.count("아님")
        counts["verdict_확인필요"] = values.count("확인필요")
    return counts


def export_csv(run):
    """Write the team's 15-column CSV (with BOM, named from the saved 참가자/주차) and remove the
    CSV the session wrote. Uses the copy of main_blue_csv.py in <workspace>/tools."""
    script = ROOT / "tools" / "main_blue_csv.py"
    if not script.is_file():
        print("참고: tools/main_blue_csv.py가 없어 CSV를 만들지 않았습니다. /falsify:csv로 만드세요.")
        return
    done = subprocess.run([sys.executable, str(script), str(run), "--auto"],
                          capture_output=True, text=True, encoding="utf-8", errors="replace")
    print((done.stdout + done.stderr).strip())


def main():
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("run")
    parser.add_argument("--model", required=True)
    parser.add_argument("--effort", default="")
    args = parser.parse_args()

    run = Path(args.run)
    if not run.is_absolute():
        run = ROOT / run
    meta_file = run / "meta.json"
    if not meta_file.is_file():
        sys.exit(f"ERROR: {meta_file} not found")
    meta = json.loads(meta_file.read_text(encoding="utf-8"))
    if meta.get("finished_at"):
        sys.exit(f"ERROR: {meta['run_dir']} was already finished at {meta['finished_at']}")

    end = datetime.now().astimezone()
    start = datetime.fromisoformat(meta["started_at"])
    meta.update(finished_at=end.isoformat(timespec="seconds"),
                duration_minutes=round((end - start).total_seconds() / 60, 1),
                model=args.model)
    if args.effort:
        meta["reasoning_effort"] = args.effort

    if meta["mode"] == "red":
        key_file = run / "keys" / "answer_key.json"
        if not key_file.is_file():  # Markdown runs write keys/<paper-id>.json in the team's format
            key_file = next(iter(sorted((run / "keys").glob("*.json"))), key_file)
        if key_file.is_file():
            data = json.loads(key_file.read_text(encoding="utf-8"))
            meta["defects_planted"] = len(data if isinstance(data, list) else data.get("defects", []))
        dest = KEYS_ROOT / run.parent.name / run.name
        if dest.exists():
            sys.exit(f"ERROR: {dest} already exists; not moving keys")
        dest.mkdir(parents=True)
        for sub in ("keys", "results"):  # results/ only exists in runs made before the flat layout
            if (run / sub).exists():
                shutil.move(str(run / sub), str(dest / sub))
        meta["answers_moved_to"] = str(dest)
    else:
        meta.update(count_findings(run))

    meta_file.write_text(json.dumps(meta, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    print(f"finished {meta['run_dir']}: {meta['duration_minutes']} min, model {meta['model']}"
          + (f", {meta.get('findings')} findings"
             + (f" (아님 {meta['verdict_아님']}, 확인필요 {meta['verdict_확인필요']})" if "verdict_아님" in meta else "")
             if meta["mode"] != "red" else
             f", answers moved to {meta['answers_moved_to']}"))
    if meta["mode"] != "red":
        export_csv(run)  # after meta.json is written, so the CSV gets the model


if __name__ == "__main__":
    main()
