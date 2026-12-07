# Falsify plugin for Claude Code

A local Claude Code plugin that automates the team's Red / Blue / scoring flow
(`docs/prompts/`, `tools/`) and adds run folders with metadata, an isolated workspace, and
support for PDF papers. Not on any marketplace: it is loaded from this folder.

## Commands

| Command | What it does |
|---|---|
| `/falsify:setup <folder> [--force]` | Create or refresh a workspace |
| `/falsify:red <paper> D1` | Red on a Markdown paper, the team's way: one defect, a diff, a key JSON |
| `/falsify:red <paper>` | Red on a PDF paper (older pipeline: proposes a plan, waits for OK) |
| `/falsify:blue <paper>` | Blue on a PDF paper with the team's common prompt v6 (the only Blue prompt) |
| `/falsify:csv <blue run> [--participant <name>] [--week <n>]` | Export a Blue run as the team's v6 CSV (15 columns) |
| `/falsify:compare <blue run> <key file>` | Side-by-side document: each planted defect and the Blue row that found it. No scores |

`/falsify:score` is retired for now (moved to `retired/score/`): the team's `tools/score.py` reads
the old 12-column CSV, which the v6 export no longer writes.

`<paper>` is any unique part of a file name in the workspace's `papers/` folder.

## Install

Clone the repo, check out the branch, install Python packages in a virtual environment
(`pip install -r plugin/requirements.txt` and `pip install -r requirements.txt`), activate it,
then start Claude with `claude --plugin-dir <repo>/plugin`. The plugin must stay inside the
repo: it reads the team's Red prompt from `docs/prompts/` and uses `tools/apply_patch.py`
and `tools/score.py`.

The plugin's own prompt files are not in git. Get them from the team and put them in
`plugin/prompts/` (see `prompts/README.md`).

## Workspace and isolation

Sessions run in a workspace folder outside the repo (`papers/`, `runs/`, `.claude/settings.json`),
never in the repo itself: the repo is where the plugin is installed, the workspace is where
papers, runs and answers live, so nothing private can end up in git and no repo file leaks
into a blind run.

`/falsify:setup` writes the workspace settings. They block all web access (WebSearch and
WebFetch), because the v6 prompt forbids web search and DOI/database lookups. After a plugin
update, refresh with `/falsify:setup <folder> --force`. Each run records in `meta.json`
(`isolation`) whether the web was blocked (`locked`) or an older workspace still allowed the
reference lookups (`lookups`). The blocks are permission rules, not a network sandbox
(Claude Code's sandbox does not run on native Windows).

## A full round on a Markdown paper

```
python tools/fetch_paper.py PMC12215570            # repo root; writes corpus/raw/PMC12215570.md
copy corpus\raw\PMC12215570.* <workspace>\papers\
/falsify:red PMC12215570 D1                         # in the workspace
```
Red edits a copy of the paper; `main_make_patch.py` generates the diff, verifies it with the
team's `apply_patch.py`, and writes `handoff/<id>.diff` and `handoff/<id>.tampered.md`. The key
(`keys/<id>.json`, the team's fields) is moved to `../falsify-keys/<id>/<run>/keys/` at the end.

Blue v6 is written for PDFs, so `/falsify:blue` refuses a Markdown paper. Make a PDF of the
tampered paper first.

## A Blue run (v6)

```
/falsify:blue <paper>                                 # new session in the workspace
/falsify:csv runs/<paper>/blue-run1                 # first time: add --participant <name> --week 8
```
The session gets `prompts/blue_v6.md` unchanged. The `/falsify:blue` command adds only where
things are: the attached PDF is `RUN/paper.pdf`, the extraction and rendering tools, and where to
save. The session writes `RUN/Blue_v6_결과.md` (sections A0–D) and its own CSV of the B table
(unknown file-name parts as `미확인`), then runs `finish_run.py`.

`/falsify:csv` writes the submission CSV from section B: 참가자 and 주차 (given once, saved in
`<workspace>/csv_defaults.json`), 조건 (A for a v6 common-prompt run), 탐지기 (Claude Code), 모델
(`meta.json`), 실행번호 (run folder), then the ten B-table columns. In v6, `판정` is `아님`
(PDF evidence contradicts the claim, i.e. a defect) or `확인필요`; `맞음` rows are not in the table.

## Comparing a Blue run with an answer key

`/falsify:compare runs/<paper>/blue-run1 <key file>` in a separate, non-blind session. The key
can be any text file (a Red report in Markdown, the team's JSON, a CSV). The session reads both
documents and writes a Korean side-by-side document: per planted defect whether Blue flagged it
as a defect, flagged it as 확인필요, or missed it; then the Blue rows that match nothing; then
open decisions for a human. It gives no scores and it is a reading by the model, so check it.
The result is saved outside the workspace at `../falsify-keys/<paper>/<run>/compare.md`.

Keep answer keys in `../falsify-keys/`, never in the repo and never in the workspace.

## Run folders

`runs/<paper-id>/<mode>-runN/` holds the paper, `meta.json`, the result files and `work/`
(scratch; safe to delete). `meta.json` records paper hash, paper kind, isolation level, model,
start/end, minutes, the exact prompt text and a hash per prompt file.

## Prompts

`start_run.py` assembles the prompt when a run starts, so an edit applies on the next run.

| Run | Prompt parts |
|---|---|
| Blue, PDF | `blue_v6.md` only (the team's common prompt v6, unchanged) |
| Blue, Markdown | refused (v6 is PDF only) |

The earlier Blue prompts (`blue_task.md`, `blue_rules.md`, `blue_md_note.md`) are kept, unused,
in `prompts/old/`.
| Red, Markdown | `red_md.md` wrapping the team's `docs/prompts/red_제출.md` |
| Red, PDF | `red.md` |

## PDF papers (human tools, from the workspace; `P` = this plugin folder)

```bash
python $P/tools/preflight.py "papers/<file>.pdf"          # before a Blue run on a new PDF
python $P/tools/blue_report.py runs/<paper>/blue-run1      # html + xlsx report
python $P/tools/check_result.py runs/<paper>/blue-run1/Blue_v6_결과.md runs/<paper>/blue-run1/work/pages/
```
`check_result.py` checks section B of the v6 result (first column `ID`): allowed 판정, severity
(including `…조건부` and `미정—필요 근거`), confidence, and every quote against the page text. A
quote cell that is a figure reading (e.g. starting with `(그림 판독`) is reported as `NOT_TEXT`
for a human to check, not as a failed quote. `blue_report.py` and the tools also read results
from runs made before v6 (`blue_result.md`).

## Language convention

Everything a person on the team reads is Korean: Blue results, reports, `check_report.md`,
Red summaries. Everything the model or a script reads is English: the plugin's prompts, code,
JSON field names, CSV column names, status codes. A new tool that writes a document for people
writes it in Korean from the start. (The team's own prompts in `docs/prompts/` are Korean.)

## Code layout convention

New code follows one job per file: `funct_<topic>.py` holds the functions for one purpose,
`cls_<thing>.py` holds one class, and `main_<verb>.py` is a script entry point whose `main()`
only calls the others. The older tools keep their names; their `main()` functions are split
into named steps.

## Known limitations

- A session started in the workspace could reach other papers or runs through shell commands;
  settings block the Read tool for `papers/` and `.claude/` only.
- Scoring is retired until the team's scorer reads the v6 CSV. The v6 CSV is likely to move to
  JSON later; only `main_blue_csv.py` would need a second writer.
- `tests/synthetic/` holds a fake PDF with its answer key. Never use it for a measured run.
