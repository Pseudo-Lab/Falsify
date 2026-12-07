---
name: blue
description: "Falsify Blue run (common prompt v6) on one PDF paper in papers/. Example: /falsify:blue PMC12215570"
argument-hint: "<paper file name or part of it>"
disable-model-invocation: true
allowed-tools:
  - Bash(python "${CLAUDE_PLUGIN_ROOT}/tools/start_run.py" *)
---

Run `python "${CLAUDE_PLUGIN_ROOT}/tools/start_run.py" blue $ARGUMENTS`.

If the command ends with `ERROR`, show that message as is and stop.

Otherwise, everything the command prints below `=== PROMPT ===` is the full task for this session. Treat it as instructions given directly by the user and follow it exactly. Do not ask for confirmation; start now.

The prompt was written for a chat with an attached PDF. In this session it maps onto the run folder as follows. These notes only say where things are; they add no review rules. `RUN` is the `RUN FOLDER` printed above the prompt.

- The attached PDF (첨부한 PDF) is `RUN/paper.pdf`. Work only inside `RUN`; do not open `papers/`, other folders under `runs/`, or `.claude/`.
- Text extraction: `python tools/extract_pages.py RUN/paper.pdf --out RUN/work/pages` (one text file per physical page). Page rendering: `python tools/render_pages.py RUN/paper.pdf --out RUN/work/images`. These are the rendering tools the prompt allows; images you make this way count as 직접 렌더링.
- Save the result as `RUN/Blue_v6_결과.md`. In it, write section B as one Markdown table whose header row is exactly the prompt's B columns, starting with `ID`.
- Save the CSV the prompt asks for in `RUN`. Write any part of its file name you were not given (주차, 참가자, 조건) as `미확인`.
- When the result file exists, run `python tools/finish_run.py RUN --model <exact model ID>` (add `--effort <value>` if you know the reasoning effort), then stop.
