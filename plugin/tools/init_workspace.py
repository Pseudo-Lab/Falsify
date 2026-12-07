"""Create (or refresh) a Falsify workspace: the folder every Blue/Red session starts in.

Usage: python <plugin>/tools/init_workspace.py [folder] [--force] [--participant <name>] [--week <n>]
       (folder defaults to the current folder)

--participant and --week are saved in <folder>/csv_defaults.json. Every Blue run then writes its
CSV at finish with them (name and 참가자 column). Give --week again when the week changes.

Creates papers/, runs/ and .claude/settings.json (copied from <plugin>/templates/settings.json).
The settings block all web access (WebSearch and WebFetch): the Blue v6 prompt forbids
external lookups, so a run sees only its own paper.
Safe to re-run: existing papers and runs are never touched; an existing settings.json is
replaced only with --force (use it after the template changes).

Refuses a folder that is inside a git repo or has a CLAUDE.md in it or above it,
because Claude Code loads every CLAUDE.md above the folder a session starts in,
and a run must get its rules only from the prompt.
"""
import json
import shlex
import shutil
import subprocess
import sys
from pathlib import Path

PLUGIN = Path(__file__).resolve().parents[1]


VALUE_FLAGS = ("--participant", "--week")


def parse_args():
    """Flags may arrive inside one quoted string (from the skill), so split again.
    Returns (folder, force, {"participant": ..., "week": ...} for the flags given)."""
    words = [w.strip("\"'") for w in shlex.split(" ".join(sys.argv[1:]), posix=False)]
    values, rest, i = {}, [], 0
    while i < len(words):
        if words[i] in VALUE_FLAGS:
            if i + 1 >= len(words):
                sys.exit(f"ERROR: {words[i]} needs a value\n{__doc__}")
            values[words[i][2:]] = words[i + 1]
            i += 2
        else:
            rest.append(words[i])
            i += 1
    flags = {w for w in rest if w.startswith("--")}
    unknown = flags - {"--force"}
    if unknown:
        sys.exit(f"ERROR: unknown option {', '.join(sorted(unknown))}\n{__doc__}")
    folders = [w for w in rest if not w.startswith("--")]
    return Path(folders[0] if folders else ".").resolve(), "--force" in flags, values


def save_csv_defaults(ws, values):
    """Save 참가자 / 주차 for the CSV every Blue run writes at finish (csv_defaults.json)."""
    path = ws / "csv_defaults.json"
    saved = json.loads(path.read_text(encoding="utf-8")) if path.is_file() else {}
    if values:
        saved.update(values)
        path.write_text(json.dumps(saved, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    print(f"CSV 정보: 참가자 {saved.get('participant', '미확인')} · 주차 {saved.get('week', '없음')}"
          + ("" if saved.get("participant") else
             "  ← 한 번만 /falsify:setup <폴더> --participant <이름> --week <n> 으로 저장하세요"))


def refuse_unsafe_location(ws):
    try:
        top = subprocess.run(["git", "-C", str(ws), "rev-parse", "--show-toplevel"],
                             capture_output=True, text=True).stdout.strip()
    except OSError:
        top = ""
    if top:
        sys.exit(f"ERROR: {ws} is inside the git repo {top}. Choose a folder outside any repo.")
    for folder in [ws, *ws.parents]:
        for name in ("CLAUDE.md", "CLAUDE.local.md", ".claude/CLAUDE.md"):
            if (folder / name).is_file():
                sys.exit(f"ERROR: {folder / name} would be loaded into every run. Choose another folder.")


def write_settings(ws, force):
    target = ws / ".claude" / "settings.json"
    if target.exists() and not force:
        print(f"kept existing {target} (use --force to replace it with the plugin's template)")
        return
    shutil.copyfile(PLUGIN / "templates" / "settings.json", target)
    print(f"wrote {target} (all web access blocked)")


def main():
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    ws, force, values = parse_args()
    ws.mkdir(parents=True, exist_ok=True)
    refuse_unsafe_location(ws)
    for sub in ("papers", "runs", ".claude"):
        (ws / sub).mkdir(exist_ok=True)
    write_settings(ws, force)
    save_csv_defaults(ws, values)

    user_md = Path.home() / ".claude" / "CLAUDE.md"
    if user_md.is_file():
        print(f"WARNING: {user_md} loads in every session, including blind runs.")
    print(f"Workspace ready: {ws}")
    print("Next: put papers in papers/ (Blue: PDF only; Red: .pdf or .md), start `claude` in this folder, then /falsify:blue <paper>.")
    print(f"Red answers will be moved to: {ws.parent / 'falsify-keys'}")


if __name__ == "__main__":
    main()
