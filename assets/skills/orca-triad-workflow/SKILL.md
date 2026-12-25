---
name: orca-triad-workflow
description: Coordinate AGY, Codex and DSH tasks, evidence, review and recovery through orca-wf.
---

# Orca triad

Shared at ~/.agents/skills/orca-triad-workflow/. Use tokless-shared for code
inspection and context-governance for Session Checkpoint rollover.

## AGY coordinator

Use team for the full cycle. Check `orca-wf mode show` and
`orca-wf status --full --json` from the intended workspace. Keep small tasks
local. Assign unique task IDs and disjoint ownership. For example, in a POSIX shell:

```sh
orca-wf dispatch research --cwd "$PWD" --task facts --goal "Locate parser tests"
orca-wf sync --workspace "$PWD"
orca-wf dispatch dev --cwd "$PWD" --task parser --goal-file goal.md --writable src tests --verify-cmd "npm test"
# Wait for completion and inspect the diff before starting fresh Codex review.
orca-wf dispatch review --dev-task parser --criteria "Check bounds and regressions"
# Wait for review settlement.
orca-wf finish parser --json
```

Use `orca-wf sync` for research. Supply UTF-8 goals and trusted verification commands.
`orca-wf finish <dev-task> [--auto-rework]` accepts a verified fresh pass.
On failure, opt into automatic feedback or run `orca-wf rework <id> --feedback <text>`.
Review again after changes. Resolve blocked reviews manually.
After two reworks per revision defer to the Orca gate.
On stop use `orca-wf stop <id>`. Unverifiable exit freezes ownership. Reconcile
with `orca orchestration worker-list` before unfreezing. Once settled use
`orca-wf checkpoint --cwd <abs> --summary <state> --next <checks>`.

## Bot collaboration (`lead` <-> `scholar`)

- Keep paper-coupled experiments/plots inside `scholar`. Hand off shared skill,
  tooling or external engineering fixes (`ccfa-skills`, `orca-workflow`, `tokless`,
  hooks) from `scholar` to `bot:lead` with `--type handoff` and a minimal anonymized
  repro + acceptance criteria.
- Use `orca orchestration send --environment local --to bot:<name> --type question`
  for cross-domain clarification, and `orca orchestration reply --environment local --id <msg_id> --body '<answer>'`
  to return results (no ack/thanks-only mail; never bounce a `handoff` back).

## Codex

Dev edits only assigned paths. In team, auto permits useful research and
required mandates it. Run `orca-wf dispatch sub-research --parent-task <id> --goal <question>`
using the active dev task ID. Verify returned evidence. Report blockers if
required research fails. Never delegate in review, duo or forbidden mode.
A fresh review is READ-ONLY. Inspect the changes and report remaining risk.
End the final assistant reply with this fenced block. Choose one verdict,
include file:line evidence and checks, and omit violations when empty.

```ORCA_WF_REVIEW_JSON
{"verdict":"pass|fail|blocked","summary":"<evidence>","checks":["<check>"],"violations":["<defect>"]}
```

## DSH

Research and sub-research are read-only. Return a low-context brief with the
answer, evidence (file:line or source), checks and uncertainties. Omit raw logs.
In duo dev respect writable paths. Never delegate.
