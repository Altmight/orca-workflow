---
name: orca-triad-workflow
description: Coordinate AGY, Codex and DSH tasks, evidence, review and recovery through orca-wf.
---

# Orca triad

Shared at ~/.agents/skills/orca-triad-workflow/. Use tokless-shared for code
inspection and context-governance for Session Checkpoint rollover.

## AGY coordinator

Never silently fall back to AGY tools (`invoke_subagent`, `define_subagent`,
`run_workflow`, `swarm`). Follow the workspace or bot `internalSubagents`
policy. The default `deny` blocks native delegation, `ask` requires owner
approval each time, and `allow` permits it. Only `invoke_subagent` with
`TypeName=image-generator` is exempt.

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
On failure, opt into automatic feedback or run `orca-wf rework <id> --feedback <text>`
(add `--agent antigravity|codex|dsh` to switch dev agents cleanly without leaking prior model IDs).
Alternatively, use `orca-wf advance <id> --wait --json` one stage at a time, or
run `orca-wf autopilot <id> [--max-rounds 6] [--fallback-agent <id>] [--review-fallback-agent <id>] [--auto-authorize] --json`
for a bounded unattended dev -> review -> rework -> accept loop with single-switch
quota/auth/startFailed recovery (never oscillating, never bypassing `writable_violation`,
blocked verdicts, frozen locks or user cancellations).
Rework requires fresh independent review. Never accept
a failed or blocked review without a fresh pass on the unchanged snapshot.
At 2/2 reworks the Leader decides autonomously whether to open a new revision
with `orca-wf authorize-rework <id> --gate <gate-id> --reason "<reason>"`
or escalate product scope, risk or diminishing returns to the owner (in `autopilot`,
gate authorization happens only when `--auto-authorize` is explicitly opted in). The CLI
automatically attempts native gate resolution. Check `orcaGateResolved` and
reconcile `orcaGateError` separately because local authorization can succeed
even when sync fails. The next rework starts fresh.

For "Worker exited without reporting" or a transport drop, verify workflow
state, worktree changes, ownership and `orca orchestration worker-show --dispatch <id>`.
After verified exit with failure or no outcome, use `orca-wf resume <task-id>`
for active dev, research, sub-research or review, including `startFailed`
at `dispatch_input`. A definite pre-input launch failure gets up to two
automatic retries (after `worker-release` and `worker-show` verification when
only a matching residual terminal remains, with live `[6000, 15000]` ms backoff
and an ownership check before each release). Resume requires the same native
task ID and a new dispatch ID. Sub-research also needs an active, unfrozen
dev parent. If all retries are exhausted on confirmed
`dispatch_input` `startFailed` and final release/`worker-show` verification
confirms exit and no residuals, the CLI clears the reservation and logs
`start-failed-clean`. Existing dev locks and rework budgets stay intact.
For a failed reopen, once matching worker reads before and after release confirm
clean release, `rework` automatically warms Antigravity's catalog (when applicable)
and falls back once to a fresh launch (`reopen-start-failed-fallback`).
Ambiguous evidence freezes ownership. Stop and redispatch stale reviews. Resume at most twice before
escalating. Never restart a user-cancelled worker or duplicate a live worker.
On stop use `orca-wf stop <id>`: `alreadySettled: true` with clean settled/released
`worker-show` evidence releases the lock without freezing, while live/openSession/contradictory
or unverifiable exit still freezes ownership. Reconcile
with `orca orchestration worker-list` before unfreezing. Once settled use
`orca-wf checkpoint --cwd <abs> --summary <state> --next <checks>`.
Item-level `Oversized transcript text/tool input was clipped.` warnings no longer reject
an intact, strictly valid final `ORCA_WF_REVIEW_JSON` block, while truncated/malformed
verdicts and hard clipping still fail closed.

When selecting a model without effort—or launching bare `antigravity` with both
model and effort unset—the CLI probes/warms the catalog and pins the default
model (for bare `antigravity`) and the safe catalog effort (prefer `high`, then `medium`, then `low` when
missing or excessive) to prevent global `xhigh` inheritance. It degrades
gracefully when the catalog or effort levels are unavailable. Live Antigravity
refreshes the catalog after verification just before launch and on retries.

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
required research fails. Never delegate in duo or forbidden mode.

The fifth role `helper` handles repetitive work. Run
`orca-wf dispatch sub-helper --parent-task <id> --readonly --goal "..." --wait --json`.
Reviews with `delegation=helper-readonly` may reuse one isolated read-only helper
per review. Cite exit codes and file:line evidence and personally verify risky
findings and core fail conclusions. Only a delegating dev can replace
`--readonly` with `--writable <subpaths...>` inside its scope. Pause other edits
while that single write lock is held. Inspect and revert out-of-scope changes
reported by the snapshot check. Use `settle <helperTaskId>` after timeout.
Defaults allow six reads including follow-ups and three writes per parent.
DSH Flash may fall back to Codex (Luna, Sol, default) only before launch.
Helpers never delegate. Return a compact `ORCA_WF_HELPER_JSON` brief as requested.

A fresh review is READ-ONLY. Inspect the changes and report remaining risk.
Return only this fenced block with one line of JSON. Keep the entire reply
under 900 characters to avoid clipping. Choose one verdict, give concise
file:line evidence and checks, and omit violations when empty. Use unique JSON
keys. Tool echoes and incomplete or failed final turns cannot establish a pass.

```ORCA_WF_REVIEW_JSON
{"verdict":"pass|fail|blocked","summary":"<evidence>","checks":["<check>"],"violations":["<defect>"]}
```

## DSH

Research and sub-research are read-only. Return a low-context brief with the
answer, evidence (file:line or source), checks and uncertainties. Omit raw logs.
In duo dev respect writable paths. Never delegate.
