---
name: csv
description: "Falsify: export a finished Blue run as the team's v6 CSV. Example: /falsify:csv runs/PMC12215570/blue-run1 (first time add --participant <name>)"
argument-hint: "<blue run folder> [--participant <name>] [--week <n>] [--condition <A|B>] [--detector <tool>] [--out <file.csv>]"
disable-model-invocation: true
allowed-tools:
  - Bash(python "${CLAUDE_PLUGIN_ROOT}/tools/main_blue_csv.py" *)
---

Run `python "${CLAUDE_PLUGIN_ROOT}/tools/main_blue_csv.py" $ARGUMENTS` and show its output as is. Do nothing else.
