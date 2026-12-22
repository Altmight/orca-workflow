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
orca-wf dispatch dev --cwd "$PWD" --task parser --goal "Fix parser" --writable src tests --delegation auto
# Wait for completion and inspect the diff before starting fresh Codex review.
orca-wf dispatch review --dev-task parser --criteria "Check bounds and regressions"
orca-wf review-result --dev-task parser --review-task "$review" --verdict "$verdict" --summary "$evidence"
```

Use returned IDs and actual pass/fail/blocked evidence. Accept a fresh pass
with `orca-wf accept parser`. For failure use `orca-wf rework parser --feedback <text>`,
then review again. After two reworks per revision defer to the Orca gate.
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
A fresh review is READ-ONLY. Inspect the actual changes and return verdict,
file:line evidence, checks and remaining risk.

## DSH

Research and sub-research are read-only. Return a low-context brief with the
answer, evidence (file:line or source), checks and uncertainties. Omit raw logs.
In duo dev respect writable paths. Never delegate.
