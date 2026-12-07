"""Export a finished Blue run as the team's CSV (Blue v6 format).

Usage: python <plugin>/tools/main_blue_csv.py <blue run folder>
           [--participant <name>] [--condition <A|B>] [--detector <tool>] [--week <n>] [--out <file.csv>]

Run info is filled in automatically:
- 참가자: saved in <workspace>/csv_defaults.json the first time it is given; reused afterwards.
- 조건: A when the run used the v6 common prompt (meta.json), else --condition. Not saved.
- 탐지기: saved value, else "Claude Code".
- 주차: saved value (file name only); give --week once when the week changes.
Any flag overrides the automatic value; --participant, --detector and --week are saved for next time.

Columns (fixed by the team):
  참가자, 조건, 탐지기, 모델, 실행번호, ID, 물리 페이지, 위치(절·그림·표), 유형,
  판정(아님/확인필요), 심각도, 정확한 원문 인용, 대응 근거·이유·검산, 확신, 추가로 필요한 정보

- 모델: from the run's meta.json (written by finish_run.py); 미확인 when missing.
- 실행번호: the run number (blue-run2 -> 2).
- The other columns are copied from section B of Blue_v6_결과.md, one row per finding.
  A run made before v6 has no 판정 column: 확인필요 rows get 확인필요, every other row 아님.
Default output: <run>/Blue_W<week>_<participant>_<condition>.csv (Blue_<participant>_<condition>.csv
without --week). Written as UTF-8 with a BOM so Excel shows the Korean correctly.
"""
import argparse
import csv
import json
import re
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from funct_blue_findings import find_result_file, load_blue_findings  # noqa: E402

COLUMNS = ["참가자", "조건", "탐지기", "모델", "실행번호", "ID", "물리 페이지", "위치(절·그림·표)", "유형",
           "판정(아님/확인필요)", "심각도", "정확한 원문 인용", "대응 근거·이유·검산", "확신", "추가로 필요한 정보"]
# CSV column -> field of a parsed finding (funct_blue_findings.FINDING_FIELDS)
FINDING_COLUMNS = {"ID": "id", "물리 페이지": "page", "위치(절·그림·표)": "location", "유형": "type",
                   "판정(아님/확인필요)": "verdict", "심각도": "severity", "정확한 원문 인용": "quote",
                   "대응 근거·이유·검산": "why", "확신": "confidence", "추가로 필요한 정보": "needed"}


def parse_args():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("run")
    parser.add_argument("--participant", help="참가자 (saved after the first time)")
    parser.add_argument("--condition", help="조건 (A 공통 / B 자유); default A for a v6 common-prompt run")
    parser.add_argument("--detector", help="탐지기 (saved; default \"Claude Code\")")
    parser.add_argument("--week", help="주차 number for the file name (saved)")
    parser.add_argument("--out")
    parser.add_argument("--auto", action="store_true",
                        help="called by finish_run.py: an unknown 참가자 becomes 미확인 instead of an error")
    return parser.parse_args()


def load_meta(run):
    meta_file = run / "meta.json"
    return json.loads(meta_file.read_text(encoding="utf-8")) if meta_file.is_file() else {}


DEFAULTS_FILE = "csv_defaults.json"
SAVED_FIELDS = ("participant", "detector", "week")


def workspace_of(run):
    """<workspace>/runs/<paper>/<run> -> <workspace>"""
    return run.resolve().parents[2]


def fill_run_info(args, meta, run):
    """Fill participant / condition / detector / week from flags, saved defaults and meta.json;
    save the flags that were given. Exits when 참가자 or 조건 cannot be decided."""
    path = workspace_of(run) / DEFAULTS_FILE
    saved = json.loads(path.read_text(encoding="utf-8")) if path.is_file() else {}
    given = {f: getattr(args, f) for f in SAVED_FIELDS if getattr(args, f)}
    if given:
        path.write_text(json.dumps({**saved, **given}, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    args.participant = args.participant or saved.get("participant")
    args.detector = args.detector or saved.get("detector") or "Claude Code"
    args.week = args.week or saved.get("week")
    if not args.condition and "blue_v6.md" in meta.get("prompt_parts", {}):
        args.condition = "A"
    if not args.participant and args.auto:
        args.participant = "미확인"
    if not args.participant:
        sys.exit("ERROR: 참가자를 아직 모릅니다. 처음 한 번만 --participant <이름> 을 붙여 실행하세요. 다음부터는 저장된 값을 씁니다.")
    if not args.condition:
        sys.exit("ERROR: 이 실행은 v6 공통 프롬프트가 아니라 조건을 정할 수 없습니다. --condition A 또는 B 를 붙여 실행하세요.")


def clean(text):
    """Table cell -> CSV value: unescape \\| and turn <br> into line breaks."""
    return re.sub(r"<br\s*/?>", "\n", text.replace("\\|", "|")).strip()


def verdict_of(finding):
    if finding["verdict"].strip():
        return finding["verdict"]
    return "확인필요" if re.search(r"확인\s*필요|needs check", finding["type"], re.I) else "아님"


def build_rows(findings, meta, args, run):
    number = re.search(r"(\d+)$", run.name)
    common = {"참가자": args.participant, "조건": args.condition, "탐지기": args.detector,
              "모델": meta.get("model") or "미확인", "실행번호": number.group(1) if number else "1"}
    rows = []
    for finding in findings:
        row = dict(common)
        for column, field in FINDING_COLUMNS.items():
            row[column] = clean(verdict_of(finding) if field == "verdict" else finding[field])
        rows.append(row)
    return rows


def default_name(args):
    parts = ([f"W{args.week}"] if args.week else []) + [args.participant, args.condition]
    name = "_".join(["Blue", *parts]) + ".csv"
    return re.sub(r'[\\/:*?"<>|]', "", name.replace(" ", "_"))


def write_csv(path, rows):
    with path.open("w", encoding="utf-8-sig", newline="") as handle:
        writer = csv.DictWriter(handle, fieldnames=COLUMNS)
        writer.writeheader()
        writer.writerows(rows)


def main():
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    sys.stderr.reconfigure(encoding="utf-8", errors="replace")  # ERROR messages are Korean
    args = parse_args()
    run = Path(args.run)
    try:
        result = find_result_file(run)
    except FileNotFoundError as err:
        sys.exit(f"ERROR: {err}")
    findings = load_blue_findings(result)
    meta = load_meta(run)
    fill_run_info(args, meta, run)
    rows = build_rows(findings, meta, args, run)
    out = Path(args.out) if args.out else run / default_name(args)
    write_csv(out, rows)
    # The session also writes a CSV of the B table (the v6 prompt asks for one), with 미확인 in its
    # name and without a BOM; this file replaces it.
    for old in run.glob("Blue_*.csv"):
        if old.resolve() != out.resolve():
            old.unlink()
            print(f"세션이 만든 CSV를 이 파일로 대체함: {old.name}")
    print(f"저장: {out} ({len(rows)}행, 원본 {result.name})")
    print(f"실행 정보: 참가자 {args.participant} · 조건 {args.condition} · 탐지기 {args.detector} · "
          f"주차 {args.week or '없음(파일 이름에서 생략)'}. 바꾸려면 해당 옵션을 붙여 다시 실행하세요.")
    if not findings:
        print("경고: 결과 파일에서 결함 표(첫 열 ID)를 찾지 못해 머리글만 저장했습니다.")
    if not meta.get("model"):
        print("경고: meta.json에 모델이 없어 '미확인'으로 적었습니다. finish_run.py가 실행됐는지 확인하세요.")
    if findings and not any(f["verdict"].strip() for f in findings):
        print("참고: 판정 열이 없는 이전 형식 결과라 유형에서 판정을 추정했습니다 (확인필요 외에는 아님).")


if __name__ == "__main__":
    main()
