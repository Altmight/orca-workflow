# orca-wf

For [standalone use](../README.md#独立-cli), run the bundled JavaScript entry
from the repository root with Node 22, 24 or 26. No plugin installation or npm
dependencies are required.

```sh
node ./plugin/bundled/cli/bin/orca-wf.mjs --help
node ./plugin/bundled/cli/bin/orca-wf.mjs status --workspace "$PWD" --json
```

In the examples, replace `orca-wf` with `node` and the quoted absolute path
to that entry if you have no launcher. The source entry and bootstrap launcher
require Node ≥ 26. Run dispatch commands inside the intended Orca coordinator
workspace with the desktop app running and your chosen agents signed in. Orca resolves
the current worktree against that coordinator. The CLI uses the absolute
task cwd for local checks and worker starts. If any workspace is frozen,
it runs `orca worktree current` from the coordinator directory before using
an explicit or default `current`. It starts the worker with the verified path
only if the target matches the requested workspace. ORCA_CLI_COMMAND may
point to an executable. On Linux, use the Orca IDE CLI (`orca-ide` outside
Orca terminals). All Orca calls select the local environment.

See the [roadmap](../docs/ROADMAP.md) for known limitations and proposed extensions to `advance` and `sync`.

```sh
orca-wf mode set team --workspace "$PWD"
orca-wf dispatch dev --cwd "$PWD" --task example --goal "Fix the parser" --writable src tests
# Wait for the developer to settle.
orca-wf dispatch review --dev-task example --criteria "Check missing inputs"
# Wait for the reviewer to settle.
orca-wf finish example --json
orca-wf status --full --json
```

Each command validates its own options before opening state or contacting Orca.
Only `prune` accepts `--dry-run`. Use `sync-orca` without `--apply` to preview.
Team requires an assigned reviewer before development can start.

Wait for the developer before dispatching review. Before rework,
settle every linked review or use `orca-wf stop <review-id>` to confirm its
exit. By default a third rework request opens a Leader decision gate. Duo uses dsh and forbids
nested delegation.

A non-Git developer holds a path lease in state.json until acceptance or a
verified stop. The CLI retries a busy state lock five times with short
backoff. Set `ORCA_WF_LOCK_RETRIES` to an integer from 0 to 10 to tune
this limit. A lock file holds its writer's PID. After an interrupted process, verify its exit and
check Orca for any unrecorded launches before manually clearing an orphan lock.
If the CLI cannot commit a worker receipt, it reports the dispatch ID and
saves a reservation-specific `state.json.*.recovery.json` beside the state
file. The next state transaction recovers the ID and freezes the task.
Run `status --full` after contention clears and inspect Orca before unfreezing.
Gate creation and approval also save receipts if finalization fails.
The next state transaction applies the recorded outcome once without
calling Orca again. A sub-research worker that registers during gate
processing keeps its place in the child list. Conflicting task changes
freeze the task for inspection during recovery.

Use `orca-wf stop <id>` only when you intend to stop the worker.
The CLI checks local protections before contacting Orca. A dev must still
match its launch snapshot. Pending gates, failed verification, binding
reviews, active children and unreviewed edits keep the dev protected.
Stopping a review leaves the dev's independent review requirement in place.
Drift invalidates a verdict but cannot prove that its reviewer exited.
When a manual result encounters drift and settlement is unclear, the
review stays active. Before stopping or abandoning a dev, the CLI also
checks stale reviewers for exit, release and successors.

Every stop requires fresh `worker-show` evidence of the worker identity,
worktree, settlement, exit, terminal release and end of lineage.
An `alreadySettled` receipt alone is insufficient, with or without
`processAction: none`. For an explicitly reclaimable settled terminal the
CLI rechecks ownership before requesting release and verifies the result
again. A bare `stopped` status, open session or conflicting evidence leaves
ownership protected. Checkpoint refuses active or frozen work.

## Recover a worker or reservation

### Inspect a frozen or obsolete task

1. Run `orca-wf status --full --json`. Check the task's role, worker IDs,
   reservations, children, latest review, verification and gates. Preserve
   any changes that still need review. Check the actual worktree and
   `orca orchestration worker-show --environment local --dispatch <dispatchId> --json`,
   including the successor named by `dispatch.followedBy`. Check
   `orca orchestration worker-list --environment local --json` for untracked
   writers and compare every dispatch in `freezeEvidence.candidates` and
   any recorded native task IDs in `freezeEvidence.candidateTasks`.
2. For a confirmed live worker, `orca-wf unfreeze parser --reason "Verified current worker"`
   resumes tracking and retains write ownership. For a closed dispatch
   that still needs review or retry, use
   `orca-wf unfreeze parser --continue --reason "Continue pending review"`
   only after checking its original directory and identity. This requires
   the same dispatch with no successor. Continue through the normal
   `advance`, `finish` or `resume` checks as appropriate.
3. Only when deliberately abandoning an obsolete attempt, run
   `orca-wf reconcile parser --abandon --reason "Obsolete attempt, unchanged worktree"`.
   This targeted command works for active and frozen dev records. For a
   superseded review, use its own workflow ID. Its parent must have ended
   or have a newer binding review. Resolve active children and current
   review obligations first. Run `orca-wf status --full --json` again to
   check the stopped record, audit reason, remaining locks and reviews.

`--abandon` makes read-only Orca queries and records **stopped** locally.
It removes only that task's lock and freeze entries, preserves worker IDs
and files, and grants no approval or review verdict. A missing directory
allows a read-only worker lookup from the caller's directory. A superseded
review can still be retired. For a dev, the original worktree, launch
manifest and Git HEAD or directory snapshot must be verifiable. If the
worktree was removed, preserve the record until the original workspace
and its contents can be verified. Creating an empty directory is unsafe.
Neither age, Item status, nor a status refresh retires dev or review work.

For a superseded read-only review under an **accepted** dev, verify that
the later completed **PASS** covers the same recorded snapshot. Use
`orca-wf reconcile <old-review-id> --abandon --reason TEXT` only for the
obsolete reader. The CLI requests `worker-show --full` twice for this
case. A compact response can omit `followedBy`. Only an explicit null
establishes that there is no successor.

The full host response may retain one copy of the original background
terminal creation in `worker.residualResources`. Both reads must agree on
the exact creation and input effects, worker, worktree, endpoint, terminal,
owner and release record. The worker must have succeeded and settled,
with an exact exited observation, no addressable terminal or open session,
and a released resource. Missing or conflicting evidence blocks retirement.
This check issues no stop or release command. It preserves the accepted
parent, later verdict and all write locks.

For a failed reviewer, use `reconcile <old-review-id> --abandon --reason TEXT`
only if it has exited and released its terminal without a successor, and
the active dev has a newer completed **FAIL** on the same current snapshot.
The failed process can report `worker.exitCode: 1` in this case. An error
from the command or cleanup still blocks retirement.
Explicit abandonment saves the failed worker's identity, exit and the
newer FAIL it depends on. Each rework, review launch and acceptance checks
the old worker again. A stopped record alone cannot explain a nonzero exit.
The newer FAIL stays binding until a successful rework dispatch. Rework
uses the normal budget, and only a fresh independent PASS can unlock the dev.
Each reviewer dispatch keeps the first run, terminal and predecessor IDs
reported by the host, starting with the successful `worker-start` receipt.
The CLI saves these fields with the dispatch and native task IDs, without
copying the raw receipt. Pending polls, all transcript pages, manual verdicts,
acceptance and rework must agree, even across separate CLI commands. An
omitted field leaves earlier evidence in place. An explicit null predecessor
means the dispatch has no predecessor. Conflicting aliases or evidence of
a successor freeze the reviewer and keep the dev lock and rework budget
intact. A confirmed retry with a new dispatch starts a new identity check
from its own launch receipt, even when it reuses the native task.

Other retirement requires fresh, consistent success, settlement, exit and
terminal release for the recorded worker and any direct follow-up. A follow-up must
have a new dispatch and native task ID, point back to the original dispatch,
match its run and worktree, and have an explicit end of lineage. Only an
explicit retry can reuse the same native task. Longer or changing chains, missing lineage,
open sessions, cancellation, conflicting identity, reservations, failed
verification, unresolved gates and active dependencies block recovery.
The CLI rereads each worker before committing and rejects changes to the
workflow state or workspace. After a refusal, inspect the new evidence
before retrying. Leave uncertain replacements, conflicting worktrees,
unknown freeze origins and user cancellations protected. Never edit the
state or delete lock files to resolve a workflow record.

A refused probe can freeze an active task or add evidence to an existing
freeze. A user cancellation blocks retry, continuation and release even
if later reports omit it. A successor must be verified directly on both
reads with matching identity and terminal ownership. A later report of
`followedBy: null` cannot clear a previously observed successor. If reports
name different successors or disagree on a native task, preserve the
freeze and escalate the conflicting records for operator inspection.

Before a retry or fresh replacement the CLI checks the prior worker again.
It also rechecks a reclaimable terminal before requesting release. Open
sessions, stale reads and inconsistent resource or worktree IDs block the
action. If `worker-release` names a successor or a different owner, the CLI
freezes the task before starting a replacement. A later lookup that omits
the transfer cannot authorize a retry. Inspect the recorded candidates
and keep the lock and rework budget intact while ownership is uncertain.

Check the worktree on the current dispatch, worker or projection. A worktree
named only by cleanup, a release receipt or a resource owner cannot establish
ownership. All reported owners must agree. A live worker with a released
resource cannot be unfrozen. A nonzero command exit blocks the operation
even if the embedded worker looks settled.

These checks also protect a completed PASS awaiting acceptance. If a later
worker lookup reports a user cancellation or a successor, the review freezes
and the dev keeps its lock. A new lookup that omits that fact cannot clear
the freeze. Inspect the review's recorded candidates and escalate conflicting
receipts. Repeating `accept` or supplying a report file cannot clear them.

Check every review page, including failed reads. If Orca reports a user
cancellation or a successor in the response metadata alongside a transport
error, the CLI preserves that evidence and stops retrying. Text in the
conversation and tool output cannot establish either fact. If a child
registered during the lookup, inspect both records with
`orca-wf status --full --json`. Syncing the child does not clear the
parent's evidence or release its lock.

Check `sub-helper` and `sub-research` records even if an older CLI marked
them completed or stopped. Parent retirement checks each child's recorded
worker twice. A changed or unverifiable child blocks retirement. If a
refresh reports a successor, a different owner or user cancellation,
inspect the child's own `freezeEvidence`. Resolve the conflicting ownership
with the operator before trying to retire the parent. A writable helper
retains its write slot while frozen.

### Recover an interrupted launch

A lost launch receipt freezes the workspace and preserves candidate IDs in
the audit. A timeout or explicit failure with IDs also freezes ownership.
Even with both IDs, the CLI rejects `accepted: false`, `code: denied`,
a failed launch stage such as `failedStage: agent_readiness`, or a reported
failure reason. A validation refusal without a dispatch ID releases the reservation.
The outer JSON-RPC `id` identifies the request. A launch result with only
a task ID keeps the workspace frozen and leaves the dispatch ID unknown.
When Orca returns the dispatch ID as `worker.id`, the CLI retains it even
on a refusal. After transport loss it also freezes every reported worktree
path, including a newly created child outside the original workspace.
A transport error in `cause` or a nested `errors` array takes precedence
over a validation refusal, even when the CLI received no IDs.
If a retry reports conflicting worktree paths, check every frozen path.
Inspect `orca orchestration worker-list` and `worker-show` before
any recovery. Never retry an unverifiable or live worker. If a success
label conflicts with `failed: true` or `success: false`, both acceptance
and retry stay blocked until the worker reports a consistent outcome.
The CLI checks nested worker status and projection fields on `worker-show`.
A failure blocks acceptance, and a success blocks retry even after the
terminal is released. For example, `status.reason` reporting an exit without
a report overrides a success label. A running `status.terminal` blocks
retry even if another field reports the terminal as released.
If the native Task reports success or the worker reports `success: true`
while its dispatch failed or only exited, `resume` refuses to launch another
worker. Neither signal alone satisfies the dispatch checks for acceptance.
An exit without a report in the current worker's or Task's failure details
also blocks acceptance, even alongside a `succeeded` label. Diagnostic
details alone cannot prove that the worker has exited. If `worker-show`
reports both `terminalState: released` and `released: false`, the CLI blocks
retry and keeps the workspace locked until the conflict is resolved.

If Orca reports a definite pre-input `startFailed` at `dispatch_input` during
launch, the CLI retries up to twice under the same reservation with bounded
backoff (`[6000, 15000]` ms live default, overridable via
`ORCA_WF_START_RETRY_DELAYS_MS` or `ORCA_WF_START_RETRY_DELAY_MS`, plus a
workspace catalog warm-up before each live `antigravity` launch) and logs
`startRetry`. When Orca leaves only a matching failed terminal in
`residualResources`, the CLI verifies the worktree or `folder:<id>` workspace
binding and the task lease before every release, including the final attempt.
Current and retired worker IDs belonging to other tasks are off limits.
Fresh rework and stop recheck both IDs against other tasks immediately before
release. Even a terminal handle buried in error details requires explicit exit
and release evidence from the current launch. All reported handles must agree.
An `invalid_argument` response cannot clear the lock or trigger an effort retry
if it also reports execution, delivery or an open worker session.
`worker-release` must explicitly confirm release. A fresh `worker-show` must
identify the same terminal and dispatch, report a failed `dispatch_input`,
release and exit, and show no input delivery, execution or residual resources.
If Orca says a session is still running or suggests `worker-release`, the CLI
cannot treat the failure as clean, even if the hint omits `--dispatch` and
Orca reports `started: false`. If the release receipt or follow-up read says the session
was left open or the terminal could not be released, the CLI freezes the task
and keeps the lock even when the reported state is `released`.
A failed or unrecognized `processAction` also blocks cleanup. The release
operation can succeed, but a nested worker success flag or a diagnostic
saying the worker executed the input contradicts a pre-delivery failure.
If all retries are exhausted on confirmed `dispatch_input` `startFailed`, the
CLI still releases and `worker-show`-verifies any final matching residual
terminal. After confirmed cleanup the CLI logs `start-failed-clean` and clears
the reservation. An unsuccessful initial dispatch releases its new write lock.
Resume and rework preserve the existing developer's lock and worker IDs. Conflicting liveness, transport errors, non-terminal or
mismatched residuals, uncertain cleanup, release failures or contradictory
`worker-show` evidence still freeze ownership for inspection. Cancellation
always blocks resume, even when Orca also reports a failed startup stage.

Before a native retry, the CLI checks the original worker's workspace against
the recorded worktree. A known worktree ID must match. For a path-based
binding, Orca must confirm the original directory or Git root. The new receipt
must confirm the same binding. Missing or conflicting evidence after launch
freezes ownership for reconciliation. A folder ID must match an explicit
`id:folder:…` binding or refer to `current` outside Git. Adding a matching path
cannot override a conflicting folder ID.

- For an active dev task with confirmed exit and a failed or missing outcome,
  use `orca-wf resume parser`. The CLI checks ownership, scope, gates and
  active reviews, then runs `worker-start --task <native-task> --retry-of <dispatch>`
  in the original workspace. Every retry keeps the native task ID, requires
  a new dispatch ID and invalidates
  prior reviews and verification. The rework count stays unchanged.
  After an interrupted `current` launch and explicit `unfreeze`, `worker-show`
  must confirm the original directory or Git root before retry. If the retry
  reports a different worktree ID, the CLI freezes ownership, keeps the
  original worker IDs and records the candidate IDs in the audit.
- For active research or sub-research, use `orca-wf resume <task-id>`.
  For active review, use `orca-wf resume <review-id>`. These commands require
  a confirmed exit with failure or no success report, including a later
  `startFailed` at `dispatch_input`. They reuse the native task and workspace.
  Sub-research requires an active, unfrozen dev parent.
  Review also requires an active, ungated dev parent and an unchanged snapshot.
  If the snapshot changed, run `orca-wf stop <review-id>`.
  A completed manual review can be superseded once Orca confirms that the
  reviewer exited and released its resources without a successor. In team
  mode, run `orca-wf dispatch review --dev-task parser` and wait for the new
  reviewer. Resolve any uncertain ownership before trying again.
- If the CLI died before persisting a receipt, inspect the reservation's
  `lease` in `status --full --json` for owner host, PID, start time, operation
  and task. Run `orca-wf reconcile parser --reason "Owner exited before receipt"`
  to freeze the abandoned reservation. A live owner blocks reconciliation.
  An abandoned reservation, missing native IDs or a lost replacement
  receipt leaves ownership uncertain. Preserve the freeze and escalate
  for operator inspection. A reason alone cannot clear the freeze.
  No reservation expires automatically.

Resolve any pending gate through the normal authorization process before
attempting recovery. A stop cannot cancel the gate.

## Roles and Orca settings

Run `orca-wf mode show --json` to inspect the effective profile, including its
source, roster, roles and delegation. Select `--workspace path|id` or
`--bot lead|scholar` to inspect a specific target. The plugin and CLI share
`runtime-config.json` in `ORCA_WF_HOME` (default `~/.orca-workflow`).
A compatible mode preserves custom roles. A different mode uses its preset.
Turning collaboration off blocks dispatch.

The **AGY 内部子代理** selector stays active even in Off mode. Read
`collaboration.internalSubagents` with `mode show --json`. Set it separately
to keep the current mode, or include it when switching modes.

```sh
orca-wf mode set --global --internal-subagents deny
orca-wf mode set --bot lead --internal-subagents ask
orca-wf mode set --workspace "$PWD" --internal-subagents deny
orca-wf mode set team --workspace "$PWD" --internal-subagents allow
```

The enabled `triad-local-guard` reloads the setting on every call. Workspace
and bot overrides take priority over global settings. The default `deny` blocks
native AGY delegation, `ask` requires owner approval each time, and `allow`
permits it. This covers `invoke_subagent`, `define_subagent`, `run_workflow`,
`swarm`, mutating `manage_subagents` and messages other than child replies to
the root. Only invoking `image-generator` is exempt. Defining a subagent with
that name remains gated. Malformed arguments always fail closed.

The guard uses `TRIAD_WF_INTERNAL_SUBAGENTS` only if the runtime file is
absent. Unreadable files and missing or invalid saved policies default to
`deny`. Run `node scripts/doctor.mjs --json` to check guard enablement and
file hashes. Use `orca-wf dispatch` for tracked work.

Choose one scope per invocation. Combining `--bot` and `--workspace` fails
before changing settings. A bot override applies to that bot across projects.
An explicit workspace query ignores the bot context.

```sh
orca-wf mode set team --bot scholar
orca-wf mode show --bot scholar --json
orca-wf mode set team --workspace "$PWD"
orca-wf mode show --workspace "$PWD" --json
orca-wf status --workspace "$PWD" --json
```

`mode show` and `status` report the queried `scope` (`bot:scholar`, `bot:lead`
or `workspace`), mode `source` (override scope, `default` or `environment`)
and `collaborationSource` (bot, workspace, `global` or `default`).
The existing `mode show` field `collaboration.source` keeps its storage labels
of `workspace` and `global`. On `status` without `--tree`, only `--workspace` filters tasks by
directory. `--bot` selects the mode and profile for the summary.

Team defaults to AGY (Antigravity) as Leader / Planner, Codex for development
and independent review, and DSH (DeepSeek Harness) for read-only research.
Duo defaults to AGY leadership and DSH development and research with review
disabled. In Custom, AGY, Codex and DSH can each fill any of the five roles.
Assigning a reviewer enables team mode. Team and Duo defaults stay unchanged.
`dispatch` selects each configured role, including research for sub-research
and review for `advance`. An unassigned role blocks that dispatch.
Team dev inherits research delegation unless a recipe or `--delegation` overrides it.

The sidebar uses the standalone `plugin/bundled/cli/bin/orca-wf.mjs` to
probe Orca automatically for all five role cards. To inspect the catalog,
run `orca-wf models --json`. Add `--agent antigravity|codex|dsh` or `--workspace path`
to narrow the probe; `--agent` returns only the queried agent instead of empty
placeholders for unqueried agents. Only an explicitly unsupported scope flag
allows global fallback. Transient row failures get one targeted retry,
preserving healthy rows, and empty or transient catalog diagnostics are surfaced
clearly when model or effort resolution fails.
Dispatch resolves model and effort independently from `--model` and `--effort`,
then the selected dev recipe, `roleModels[role]` in the effective profile, then legacy Settings (including
DuoDev). Sub-research uses the research selection. DSH preflight reads the provider
from `provider/model` or a JSON ID such as `["deepseek-account","deepseek-flash"]`.
For `deepseek-official`, supply a nonblank `DEEPSEEK_API_KEY` or a populated
`refs.DEEPSEEK_API_KEY` in `.credentials.yaml`. Empty and null references fail preflight.

When a named model has no configured effort—or when `antigravity` is launched
with both model and effort left unset—dispatch probes the catalog (also warming
up Orca's Antigravity catalog) and explicitly pins the default model (for bare
`antigravity`) and the catalog's safe default effort to prevent inheritance of
the desktop's global `xhigh`. A missing or excessive default (`xhigh`, `ultra`,
`max`, `persistent`) prefers `high`, then `medium`, then `low` before excessive
levels. Explicit supported effort choices are preserved. A live Antigravity launch
refreshes the workspace catalog after verification and before the first attempt,
including resume and fresh rework. This single probe has an eight-second limit.
Failure to refresh does not block launch. The CLI rechecks the lease afterward. The task records `effortSource: "model-default"`. With no
usable catalog entry or no effort options, the CLI degrades gracefully and omits
`--model` (for bare `antigravity`) and `--effort`. Non-Antigravity agent
defaults are unchanged.

Dispatch JSON and launch errors include `collaborationSource`, agent, model,
effort and `effortSource`. Saved efforts are checked against the workspace
catalog when available. A missing saved model in a populated catalog requires
selecting another model. An empty effort list leaves validation to the host.
When a saved effort is unsupported, dispatch selects the next available lower
level in `persistent → ultra → max → xhigh → high → medium → low`, or omits
`--effort` for the model default if no lower level is available.

Orca can advertise an effort and still reject it at launch. Only an exact
pre-launch refusal for the requested agent, model and effort permits a retry.
Dispatch keeps the reservation and tries at most one lower level, then the
model default. A missing receipt, conflicting worker evidence or transport
loss freezes ownership. Explicit `--effort` fails with diagnostic guidance
and never triggers a downgrade. The task and `state.json` audit record
`effortFallback` with `requested`, `applied` (`null` for the default), `reason`
and `source`, such as `bot:scholar` or `recipe:custom`. Saved settings stay intact.

```sh
orca-wf sync-orca [--bot lead|scholar] [--apply] [--json]
```

To apply a preview for one bot, include both agent IDs from its drift row.
Pass any previewed `model` and `effort` as `--expected-model` and
`--expected-effort`. Omitting a field asserts that it was unset.
For example, `orca-wf sync-orca --bot lead --apply --expected-current codex --expected-desired antigravity`
stops before `bot set` if the live agent or configured leader has changed.
Every preview and apply checks each requested Bot's home against
`workspacePaths`, `workspaceModes` and `collaboration.workspaces`, including
paths embedded in workspace IDs. A folder under `.orca/bots/lead/notes`
belongs to its enclosing `lead` home. A sibling named `lead-copy` retains
its full workspace key. If two distinct homes claim the same Bot, even
`sync-orca --bot lead` stops before choosing a profile. An unscoped apply
checks both Bots before its first write. Mode edits targeting a conflicting
Bot also stop before migrating any aliases.
The plugin can pin that home and its mapped workspace ID with
`--expected-home <path>` and `--expected-workspace-id <id>`. After the last
`bot list`, the CLI reloads the configuration and rejects changed mappings,
including conflicts with an ID's path suffix. It checks again after each
write. If that check fails, inspect the Bot before retrying. Orca provides
no atomic transaction across the check and the external Bot update.

To replace the complete leader selection for a single Bot, add
`--leader-options` to that guarded apply. It also works when the two agent
IDs match. Include both expected IDs and every saved model and effort.
The CLI checks the Bot workspace catalog, resolves effort-only choices to
the marked default model, and passes `default` for cleared options. It issues
one write, checks the agent again and reports `appliedModel` and
`optionsReadback` (`verified` or `unavailable`). An agent-only comparison
cannot establish model or effort drift. Check Orca before retrying a failed
or uncertain write. The plugin uses this guarded path when a focused Bot's
leader settings change. New chats and automations inherit the defaults.
Open chats following defaults switch next turn on supporting hosts.
Manual chat overrides remain in effect.

By default this reads `orca bot list` and `orca agent installed` and reports
both bots. JSON includes CLI dispatch, plugin hooks, bot comparisons and the
global default. The first two describe the shared configuration path. They
do not probe plugin activation. Only `--apply` calls `orca bot set` for drift
from the effective Leader / Planner. Switching agents clears the bot's old model
and options. The same write includes any explicit `roleModels.leader` fields. A model-only
change requires the guarded `--leader-options` path. Missing bots, disabled collaboration and
unassigned leaders are left alone. Install the target agent before applying.
Orca exposes no public plugin or CLI write API for the global and new-tab
default agent. Change it in Orca Settings.

## Lightweight helpers

The fifth role `helper` (轻量执行协作者) defaults to DSH DeepSeek-V4.1-Flash.
Existing global, workspace and bot profiles keep their presets. Set the helper
agent, model and effort independently of research. Helpers inherit the parent's
bot or workspace scope when no selector is supplied. A helper receives only its
own goal, scope and response contract. It always has `delegation=forbidden`.

```sh
orca-wf dispatch sub-helper --parent-task "$review" --readonly --goal "Locate repeated checks" --wait --timeout 30000 --json
orca-wf dispatch sub-helper --parent-task parser --writable src/parser tests/parser --goal-file fixes.md --json
orca-wf settle "$helperTaskId" --json
orca-wf sync --workspace "$PWD" --json
```

- A delegating dev must choose exactly one mode. Review defaults to read-only
  under `delegation=helper-readonly`. Use `dispatch review --delegation forbidden`
  for strict review. Cite exit codes and file:line evidence and personally check
  high-risk findings and all core fail conclusions.
- Each parent reuses its own read-only session by follow-up delivery. Completion
  of the parent retires it. Before explicitly stopping a parent, stop its bound
  helper by workflow ID. Each new review starts without prior context.
  Use the same agent and model for follow-ups. Stop the binding before changing them.
- A dev write requires a subset of its writable paths relative to the worktree
  root. One writable helper holds the slot at a time. Pause all other edits
  until settlement. Changes already in the worktree are compared by status
  and content. A successful subset goes through the ordinary dev review.
  Plain `status` shows scope violations until a matching `sync` reports them.
  Use `settle <helperTaskId>` to read the recorded result again.
  Inspect `changedPaths` and revert unintended `outOfScopePaths` on failure.
  This check detects edits after execution. Host sandboxing still matters.
- Use `--goal` or UTF-8 `--goal-file`. Optional overrides are `--agent`, `--model`
  and `--effort`. Only a definite pre-launch DSH installation, credential or
  availability failure permits automatic Codex fallback. The order is
  `gpt-6-luna`, `gpt-6.2-sol`, then the available default. Inspect
  `requestedAgent`, `requestedModel`, `effectiveAgent`, `effectiveModel`,
  `fallbackUsed` and `fallbackReason` in JSON and the state audit.
- With `--wait`, `--timeout` is in milliseconds (default 120000). Without it,
  a successful receipt has `exitCode: null`. Poll with `settle` or `sync`.
  A timeout leaves the worker pending. Inspect before stopping or retrying.
  The final compact brief contains `summary`, `exitCode` and bounded `evidence`
  from `ORCA_WF_HELPER_JSON`. Check `ok` before using the result.
- Set top-level `maxReadonlyPerParent` (6, including sends) and
  `maxWritablePerParent` (3) in `runtime-config.json`. Zero disables that mode.
  A refusal reports `used` and `limit`. The parent can continue directly.

## Advance one team stage

```sh
orca-wf dispatch dev --cwd "$PWD" --task parser --goal-file goal.md --writable src tests --verify-cmd "npm test" --max-rework 2 --criteria "Check empty IDs"
orca-wf advance parser --wait --timeout 300 --json
# Once a review has been dispatched, wait for that review in a separate call.
orca-wf advance parser --wait --auto-rework --note "Reviewed" --json
```

`advance <dev-task>` polls once by default. An unsettled worker returns
`waiting`. With `--wait`, polling backs off from one to five seconds for
the current stage only. `--timeout` is a positive number of seconds and
defaults to 1800. Transport failures and timeouts are errors. Repeating
the command on an accepted or stopped task returns `noop`.

Use `--review-model` and `--review-effort` on `advance` to override the
independent reviewer's settings. Its `--model` and `--effort` flags select
the developer for automatic rework only.

After dev succeeds, the CLI checks writable paths, rejects an empty diff
unless you supply `--allow-empty`, and runs configured verification. A
writable violation always blocks the transition, even with `--auto-rework`.
An empty diff or failed check returns advice or dispatches one automatic
rework. A clean result dispatches an independent review. Both `dispatch review` and `advance`
prefer explicit `--criteria`, then the criteria saved at dev dispatch.
The default asks one reviewer to check **Spec & Scope** first (goal, writable
paths and changed files), then **Quality & Regressions** (edge cases, tests,
verification and residual risk). Only the review reference and
bounded criteria are stored. The reviewer receives the full original goal.

After review settles, `advance` reads the verdict or accepts a trusted
`--report-file` as described below. A verified pass accepts the task.
A failure returns `review_failed` with advice and a suggested command.
You can rerun with `--auto-rework` to act on a recorded failure. A blocked
verdict always requires manual resolution. No call waits for a new worker
it has just started.

## Unattended autopilot loop

```sh
orca-wf autopilot parser --max-rounds 6 --timeout 1800 --total-timeout 7200 \
  --fallback-agent antigravity --review-fallback-agent antigravity --json
```

`orca-wf autopilot <dev-task>` runs a bounded local state-machine loop (zero
coordinator wakeups during polling) driving dev settlement, pre-review scope
and verification gates, fresh independent READ-ONLY review, rework, and final
acceptance.

- Bounds: `--max-rounds` defaults to `6` (hard cap `20`), `--timeout` defaults
  to `1800`s per stage, `--total-timeout` defaults to `7200`s overall, and
  `--poll-ms` overrides polling interval (`1`–`60000` ms).
- Fallback recovery: on confirmed exit with `usageLimitReached`, `notSignedIn`,
  or exhausted `startFailed` (after bounded `resume`), `--fallback-agent`
  (plus optional `--fallback-model` / `--fallback-effort`) switches dev once
  per distinct target agent without oscillation (`A -> B -> A` is forbidden)
  and without losing the write lock or duplicating a live worker. For review,
  `--review-agent` / `--review-model` / `--review-effort` and
  `--review-fallback-agent` / `--review-fallback-model` /
  `--review-fallback-effort` cleanly stop a failed review and redispatch one
  fresh independent review per round.
- Gates and fail-closed stops: hitting the rework gate returns `gate_required`
  with `unlockCommand` unless opt-in `--auto-authorize` is set (audited as
  `autopilot-authorize`). Frozen tasks, `writable_violation`, `blocked` review
  verdicts, and user-cancelled workers always stop immediately. Returns
  `{ id, action, rounds, devAgent, reviewAgent, switches, history, summary, text }`.

## Rework and authorization

Only one active reviewer can own a dev task. If dispatch reports an existing
review, use `advance` to follow it or stop that reviewer before replacing it.
The reservation check also covers launches in progress. A stale pointer or a
different worktree digest does not free an active reviewer.

Before rework, resume or a replacement review, the CLI checks prior reviewers
for confirmed exit, release and any successor. It checks them again before
launch or delivery. `accept`, `finish` and `advance` repeat these checks before
unlocking, even for stale reviews from older clients. A live worker, successor,
missing evidence or conflicting ownership keeps the lock in place. A blocked
rework consumes no attempt.

Automatic rework compares the current failure with the last dispatched
feedback in this revision. On the same workspace digest it compares normalized
violations (or the summary if none), or the pre-review gate, exit code and
bounded diagnostic. A repeat returns `reason: "repeated_failure"` before
spending another attempt, including under `autopilot --auto-authorize`.
Existing hard limits and manual gates still apply. Review the evidence, then
give new instructions with `orca-wf rework parser --fresh --feedback-file fixes.txt`
if warranted. A changed snapshot, different failure or authorized new revision
can proceed. Every rework needs a fresh independent pass.

```sh
orca-wf rework parser --feedback-file fixes.txt --escalate
orca-wf rework parser --agent antigravity --feedback "Continue on AGY"
orca-wf authorize-rework parser --gate gate_ID --reason "Approved another revision"
```

Use `--agent antigravity|codex|dsh` on `rework` to switch the developer agent
without leaking the previous agent's model or effort. Changing `--agent` forces
a fresh launch (`agent_changed`), verifies/releases the prior worker before
launching, re-resolves model/effort for the new agent (pinning safe defaults),
resets `effortFallback`, and commits the replacement worker so subsequent
`finish` and `accept` track it cleanly.

Opt in with `rework --escalate`, `finish --auto-rework --escalate` or
`advance --auto-rework --escalate`. Each retry raises low → medium → high,
capped at high. With no previous effort, the first retry of revision 1 uses
medium. Later attempts or revisions start at high. Explicit `--effort` wins.
A changed effort starts a fresh session and is saved on the task. Agent-specific
tiers outside this ladder are preserved. If effort is set without a model,
dispatch and fresh rework use the agent's default model or the first entry
in its catalog. If the lookup fails, specify `--model` or clear the effort.

Supply either `--feedback text` or a UTF-8 `--feedback-file path`. Rework
normally sends structured findings to the existing dispatch to reuse
the session and prompt cache. A positive delivery receipt is required.
A follow-up Task replaces the stored worker IDs together and preserves the
old pair in the audit. A follow-up status on the message, send or delivery
requires both replacement IDs. They must agree with all nested worker
projections in the receipt. Dispatch, rework and resume check ownership
under the state lock, including when replaying a saved receipt. A worker
cannot claim another task's current or recorded previous IDs. A native
retry must keep its own Task ID with a new dispatch.

If a reopened session fails before input delivery, the CLI verifies the fresh
worker IDs, original `followUpOf`, workspace and failed stage with `worker-show`
before releasing that terminal. A live terminal can still need cleanup, but
`settled: false` on the dispatch blocks release. A second read must confirm
release and exit.
Once cleanup is proven (`ConfirmedStartFailure` with `released: true`), `rework`
performs a single automatic fallback to the fresh launch path (warming the
Antigravity catalog when applicable) and logs `reopen-start-failed-fallback`.
If that fresh launch also exhausts `ConfirmedStartFailure`, `start-failed-clean`
leaves the original IDs, write lock and rework budget intact without freezing.
A release hint alone cannot authorize cleanup. The CLI checks flags such as
`isCancelled` and `dispatchInputDelivered`, timestamps such as `inputAcceptedAt`
and `cancelledAt`, nested results such as `send.result`, and diagnostic text.
An `inputDelivery` value of `confirmed`, a nested `cancellation.requested` flag
set to true, or a diagnostic saying “Input delivery succeeded” overrides a
reported startup failure. If the send or first read reports cancellation, delivery or the start of input
execution, the CLI freezes the task before calling `worker-release`.
Evidence of delivery, execution, cancellation or a conflicting
failure kind, stop reason or stage in any of the four responses freezes the
task, even when release succeeded.

If a follow-up reports a conflicting worktree ID or path, the CLI freezes
the developer's workspace and any other reported paths. The original IDs
remain in place and the audit records the candidate. Conflicting IDs,
unknown delivery statuses, `unsent`, `undeliverable` and transport errors
also freeze the task. A `messageId` cannot override a dropped or unrecognized
`kind`, `stage`, `phase` or `type` on a delivery, send or message receipt.
A `follow_up` value in any of these fields requires both replacement IDs.
If validation fails, the retry budget and existing review stay intact.

Read-only probes that time out before any mutation
leave the task available for retry. Long messages travel over stdin. Use
`--fresh` to start a clean session with the original developer agent on the same worktree. Changing
`--model` or `--effort`, authorizing a revision, or a confirmed unusable
session also selects a fresh start. A rejection such as `unknown dispatch`
can trigger that fallback only if any reported target, dispatch ID and
task ID agree with the current worker. Conflicts freeze the task before
the CLI probes, releases or replaces the worker. These options apply to automatic
rework from `finish` and `advance` too. The prior worker must be settled
or exited. After releasing a terminal the CLI confirms exit with a fresh
`worker-show` before starting another worker. All cumulative edits
remain subject to the original writable scope. An ambiguous send or
launch freezes the task. Reconcile it with Orca before unfreezing.

`dispatch dev --max-rework n` sets a nonnegative per-revision limit.
The Leader can authorize another revision or escalate product risk, scope or
diminishing returns to the owner. Use either the local gate ID in the unlock command
or the native gate ID. **总览** shows both. When a native gate exists,
`authorize-rework` calls Orca `gate-resolve` with the trimmed reason.
Check `orcaGateResolved` and `orcaGateError` in JSON or the audit log.
If sync fails, local approval still takes effect. Check the remote gate
in Orca before retrying any remote action.
Authorization records the reason, increments the revision and resets the
attempt count. It does not itself dispatch work. The next rework starts
fresh. A limit of zero still allows no rework.

## Status and archive

```sh
orca-wf status --tree
orca-wf status --tree --workspace "$PWD"
orca-wf status --tree --json --bot scholar
```

The tree shows the effective role blueprint, including permissions, models and
effort. When work needs attention, the live tree comes first. It follows actual
parents, so a review and its read-only helper appear under the reviewed dev task.
Each parent shows at most six children. `+N 已完成` counts past rounds and
`+N 更多` counts additional live branches. `d=1` means no further delegation.
Look for `已回退` on a fallback and `越界` on a scope violation.

`--workspace` matches overlapping workspace or working-directory paths.
With `--tree`, `--bot` selects that bot's tasks across projects, including
helpers that inherit their parent's scope. With neither selector, the tree
covers all tasks. Use only one selector per command.

`orca-wf status --tree --json` adds `hierarchy` and `treeText` to the status
fields. The hierarchy covers the selected scope even when `--active` or
`--limit` narrows the task detail list. Its `runningAgentCount` counts distinct
active dispatch IDs in local state. The sidebar gets its count from Orca's live
agent list. Plain `status` and `status --json` keep their existing output.

`status --active --limit 10 --json` filters to active, frozen, gated and
pending review tasks. The limit applies separately to tasks and audit
entries. Tasks are selected by last update time, with a sequence number
to break ties. Without filters, `status` retains its compact view and `--full`
includes task details.

```sh
orca-wf prune --older-than 7d --keep-audit 100 --dry-run --json
orca-wf prune --older-than 7d --keep-audit 100
```

Prune archives whole terminal task families only. Live work, frozen tasks,
pending gates and write leases protect the entire family. The default age
is seven days. Use `d`, `h` or `m` for days, hours or minutes. Families
without usable timestamps are skipped unless `--all` removes the age
requirement. Independently, the latest 100 audit entries are kept by
default. Dry runs change neither file. Records are appended and flushed
to `state-archive.jsonl` beside `state.json` before state is rewritten.
An interruption between writes can leave duplicate archive entries.

## Finish a team review

`orca-wf finish <dev-task> [--review-task id] [--auto-rework] [--note text] [--report-file path]`
requires the latest active independent review. The reviewer must end its
final assistant reply with a fenced block like this one. To avoid Orca
transcript clipping, keep the entire reply under 900 characters and use
only the fence with a single line of JSON.

```ORCA_WF_REVIEW_JSON
{"verdict":"fail","summary":"src/parser.ts:42 accepts an empty ID","checks":["npm test"],"violations":["Reject empty IDs"]}
```

Use exactly one of `pass`, `fail` or `blocked`. Supply a nonempty summary of
up to 4000 characters. Optional `checks` and `violations` contain nonempty
strings. A pass must omit violations or use an empty array. Duplicate JSON keys
at any depth invalidate the report, including escaped spellings of the same key.

After `worker-show` confirms settlement without conflicting activity, `finish`
reads assistant text via `worker-read`. Every page, including an empty final
page, must agree with the review's dispatch and native task IDs when supplied.
If host metadata on any page reports an active worker, pending input,
failure or a different resource owner, the CLI rejects the transcript even
after a successful `worker-show`. A PASS cannot override an explicit
`released: false`, even if the process exited and `terminalState` is absent.
The final page can repeat the previous cursor if it explicitly marks the
end of the transcript. A cursor cycle during pagination or an incomplete
transcript at the 200-page limit stops parsing. A limited page needs a
`nextCursor`. A page with `hasMore: true` must supply a usable continuation
cursor that advances the read. The response and nested transcript must agree on the
cursor and whether more pages remain. The final page must contain a valid messages array,
which may be empty. Failed or malformed pages prevent acceptance of an
earlier pass. Each assistant message supersedes the previous verdict, even
when the new message contains only tool calls or results. Tool output cannot
supply a verdict. Non-text assistant blocks (`tool-call`, `tool-result`,
`image-ref`, `image`, `file`, `reasoning`, `thinking`) are skipped when
extracting assistant prose while malformed blocks still fail closed. When
non-text blocks accompany assistant prose in the same reply, the CLI checks
flat text and text blocks for conflicts. A tool-only block array paired with
flat text is invalid. Errors, cancellation and incomplete generation on the final
assistant message or its blocks invalidate even a complete-looking fence.
Clipping on the final assistant turn
(message/block `clipped`/`truncated` flags, hard clipping warnings, or
`… (truncated)` / `... (truncated)` text) or hard page clipping invalidates the
verdict. Item-level `Oversized transcript text was clipped.` or
`Oversized tool input was clipped.` warnings on a page, earlier message, tool
block, or message do not reject a complete, unclipped, cleanly fenced final
`ORCA_WF_REVIEW_JSON` verdict that passes all strict JSON/schema checks, and
still fail closed with the clipping diagnostic if the final turn is truncated,
missing, unclosed or malformed. Missing or invalid text blocks stop the command, including malformed
text after a valid fence. To recover, use `--report-file path` with
a trusted UTF-8 copy of the reviewer's fenced reply outside the reviewed
workspace. This replaces only the transcript read. Settlement, identity
and baseline checks still apply.

- A pass accepts the dev task and releases its lease after scope and
  verification checks. The acceptance note defaults to the review summary.
- A failure leaves the dev task active. Use `--auto-rework` on the initial
  finish to send feedback and invalidate the review, or follow a recorded
  failure with `orca-wf rework <dev-task> --feedback <text>`. Review again
  after changes. The rework limit opens a Leader decision gate.
- A blocked review leaves the dev task active even with `--auto-rework`.
  Resolve the blocker and request a fresh review.

For a manual workflow, `review-result` checks that the native reviewer has
settled successfully before recording any verdict, including FAIL or BLOCKED.
Run `accept` separately. Both native workers must have succeeded, including
after a manual pass. Switching back to Duo still requires the linked Team
review to pass. A terminal release or exit alone cannot establish success.
Only for local tasks with no Orca IDs, `accept parser --manual-override --reason "Offline review verified"`
records the manual resolution. Scope, baseline and independent review checks still apply.

## Task recipes and dependencies

```sh
orca-wf recipes --cwd . --json
orca-wf dispatch dev --cwd "$PWD" --task parser --goal "Fix parsing" --recipe node-cli --deps facts,task_123
```

The read-only catalog lists `node-cli`, `orca-plugin` and `ccfa-skill`.
Each supplies writable paths, a verification command, two review stages,
delegation and a two-attempt limit. Inspect verification commands before
using recipes from a project. They run as trusted shell commands.

Define named recipes in `$ORCA_WF_HOME/recipes.json` or
`.orca-workflow/recipes.json` at the Git root (the selected directory
outside Git). A project definition replaces the global or built-in recipe
of the same name. A global definition replaces a built-in. For example,

```json
{"recipes":{"parser":{"description":"Parser fixes","writable":["src","test"],"verifyCmd":"npm test","criteria":"Check parser boundaries and regression coverage"}}}
```

Only `description` is required in a definition. Other supported fields are
`delegation`, `maxRework`, `escalate`, `model` and `effort`. Set `escalate` to
`true` for automatic effort increases on retries. Explicit flags override
recipe fields. Dev requires writable paths from either source. Review inherits
the dev criteria unless given its own `--criteria`.

Any dispatch accepts repeated or comma-separated `--deps`. Local task names
resolve to their `orcaTaskId`. Native `task_*` IDs also work. The CLI records
the references and deduplicated native IDs and sends the graph to Orca.
**总览** displays the task ID, recipe and dependencies.

## Dispatch and verification

Use `--goal-file path` in place of `--goal text` for UTF-8 instructions.
Long specs travel over stdin. An explicit `--worktree` selects the requested
target even with `--from-bot`, unless a concurrent writer, `--isolate` or
`--high-risk` requires a separate Git worktree. For `new-child`, including
bot dispatches, the CLI matches the exact Git root in `orca repo list`.
Folder entries are ignored. Multiple matching IDs require an explicit
`--repo id:<id>`. With no match, Orca chooses the repository.

```sh
orca-wf dispatch dev --cwd "$PWD" --task parser --goal-file goal.md --writable src tests --verify-cmd "npm test"
orca-wf sync --workspace "$PWD" --json
```

Use `orca-wf sync` to reconcile active research and sub-research with Orca.
`status` and `checkpoint` also reconcile automatically. Unreachable workers
remain active and sync reports transport errors. Confirmed retryable failures
and exits without a success report stay active so you can run the suggested
`orca-wf resume <task-id>` or stop and redispatch. Other settled failures
are recorded as stopped with an outcome note. Standalone research keeps
that behavior for cancellation. Cancellation of a child freezes it for
inspection and prevents automatic parent retirement.
Dev, review and frozen tasks require explicit handling.
Orca calls, verification commands and polling sleeps run outside
`state.json.lock`. State transactions reserve launches and recheck task
identity before committing results. Before accepting a reviewed task the
CLI also rechecks the workspace digest inside the final transaction.
Both `accept` and a passing `finish` check previously settled writable
helpers before verification and again before unlocking. A successor,
cancellation, incomplete release or changed helper record blocks acceptance.
No earlier PASS can override those checks.
`worker-show`, `worker-read`, `gate-resolve` and `worktree` calls time out after 10 seconds. All other
Orca calls, including worker startup, default to 60 seconds. Set
`ORCA_CLI_TIMEOUT_MS` to a positive integer in milliseconds to override both.
Transient host errors retry at most twice (150 and 300 ms plus jitter) within
that budget and any remaining wait deadline. Eligible reads are agent models
and installed, bot and repo lists, worktree current, worker show/read/list
and gate list. Mutations always run once. The review hook checks only the
opening permissions header. Developer scope belongs in the review body.
Doctor reports drift against the lead and workflow skill templates without writing them.

Dispatch checks the selected agent. AGY requires `antigravity` in `orca agent installed --json`.
Codex checks local binaries on Windows. DSH checks its ACP route and credential keys. Run `node scripts/doctor.mjs --json` to diagnose
configuration. `ORCA_WF_PREFLIGHT=1` enables checks for mock adapters too.
`ORCA_WF_SKIP_PREFLIGHT=1` explicitly skips dispatch checks and takes precedence.

Review dispatch and acceptance enforce `--writable` for each changed path
since dev started, including deleted and renamed files, untracked files
and changes between Git heads. Relative paths resolve from the developer
working directory and must stay inside the workspace. Any path containing
a `..` segment is rejected. Explicit absolute paths may point outside the
workspace, for example when editing another directory from a bot home.
The scan still checks changes inside the workspace against `--writable`
and does not scan external directories. Directory matches stop at path
boundaries.

The non-Git scan omits `.git`, `node_modules` and `.handoff`. If the directory
becomes part of a Git repository during development, the scan keeps using
the original directory and reports `.git` as changed. For older tasks without
a manifest, Git checks current dirty paths and non-Git changes cannot be
reconstructed.

Only dev accepts `--verify-cmd`. Supply a trusted shell command. Review
dispatch and acceptance run it in the developer directory outside the state
lock with a two-minute timeout. A failed command, new scope violation or
workspace drift blocks the operation. An unchanged baseline reuses a pass.
Override the timeout with `ORCA_WF_VERIFY_TIMEOUT_MS` (1 to 2147483647 ms).
On timeout the runner terminates the child process group on POSIX. On
Windows it uses Windows PowerShell and a private Job Object. An unset
`ComSpec`, `cmd` or `cmd.exe` selects the system command interpreter.
An explicit shell must be a drive-qualified absolute path to `cmd`,
`cmd.exe` or another `.exe` that accepts `-c`. Both slashes are supported.
The command starts only if Windows can place it in the job at launch.
The deadline runs from command resume through confirmation that the whole job,
including detached descendants, has exited. On timeout the runner terminates
the job and checks for zero active processes. Output can finish draining
after an on-time exit. The host must still close cleanly. Missing PowerShell,
blocked native calls or unconfirmed cleanup fail verification. Allow up to
20 extra seconds on Windows for setup, cleanup and result delivery.
The runner checks both output streams before truncation. A recognized sensitive marker suppresses
the whole diagnostic. Otherwise it buffers the first and last 2048 characters
and stores a summary of at most 1600 characters. Use a trusted project script
such as `node test/verify.cjs`. The command is stored on the dev task and
shared with workers. Keep paths relative. Checks reject recognizable private
paths, credentials, query URLs and manuscript markers. Filtering can miss
secrets, especially when encoded or split across streams.
Never include private data or secrets in arguments, output, goals or feedback.

### Reproducing a fix

Use the smallest check that exercises the failure. For example, if
`node --test test/zero.ts` actually failed with exit 1 on the original input,
record that observation when starting the dev task.

```sh
orca-wf dispatch dev --cwd "$PWD" --task parser --goal-file goal.md --writable src test \
  --verify-cmd "node --test test/zero.ts" --before-exit 1 --high-risk --item 67 --json
```

Replace 67 with the existing Item number. Omit `--before-exit` if no failing
run was observed and explain the gap in the brief. It accepts 1–255 for the
same configured command, including a recipe's command. It never executes a
second command or counts toward acceptance. Dev and review prompts request
the synthetic trigger or test location, expected and actual behavior and
exit codes. `--high-risk` adds an audit of callers and external formats even
with custom review criteria. Name the safety invariant, what was executed,
what was only inspected and what remains unverified. Use the existing compact
`summary` and `checks` in the strict review block.

When configured, review dispatch and finish JSON expose `verification`.
`check` points to the dev task's `verifyCmd`. A runner-observed failing exit
and its digest and timestamp take precedence over a `source: "reported"`
before value. Resume discards the cached pass and diagnostics while preserving
the last failing exit, digest and timestamp for the next check.
The after entry records the actual exit, digest, time and gate
result. Null exit means no normal completion. Confirm the failure was for the
intended reason. A passing check alone cannot accept team work.

These practices draw on Cursor pstack's [proof](https://github.com/cursor/plugins/blob/aa9d1dfec8a1e0a24e6cd71fb4f85d8ce66e75cb/pstack/skills/principle-prove-it-works/SKILL.md),
[regression tests](https://github.com/cursor/plugins/blob/aa9d1dfec8a1e0a24e6cd71fb4f85d8ce66e75cb/pstack/skills/tdd/SKILL.md)
and [blast radius](https://github.com/cursor/plugins/blob/aa9d1dfec8a1e0a24e6cd71fb4f85d8ce66e75cb/pstack/skills/blast-radius/SKILL.md)
guides ([MIT, © 2026 Lauren Tan](https://github.com/cursor/plugins/blob/aa9d1dfec8a1e0a24e6cd71fb4f85d8ce66e75cb/pstack/LICENSE)).
This implementation uses the existing Triad runner and state. No upstream
plugin, script or hook is needed.

## Item tracking and anonymous handoffs

From the bot chat, look up a safe reference with `orca bot item list --link <ref>`
before adding an Item. Confirm the owner, then pass the same `--item <n>` to
research and dev. Review, sub-research, helpers, retries and fresh launches
carry that number. The CLI returns `item` on linked
`advance`, `finish` and `autopilot` results. Orca owns Item tracking.

Rework and helper reuse read the worker before sending. User cancellation
blocks reuse and relaunch. A failed read costs no helper use. For a finished
worker, the CLI sends `--item` and requires new dispatch and task IDs. Live
guidance omits the flag. If the worker finishes during delivery, the receipt
must explicitly link the new dispatch to that Item. An ambiguous write
freezes ownership for inspection. Check the receipt and Item before recovery.
Never resend to repair an uncertain link.

Use the [shared brief and result examples](../assets/skills/orca-triad-workflow/SKILL.md#bot-collaboration)
for engineering work from scholar to lead. Keep the original lead-owned Item,
workflow task and message ID. Run these local checks on the exact JSON bodies
(replace 67 with the original Item number).

```sh
orca-wf handoff check --file brief.json --json
orca-wf handoff result --item 67 --file result.json --json
```

Use `--file -` for stdin. Each check accepts up to 16 KiB of UTF-8 JSON with
unique, exact fields and single-line text up to 1024 characters per value.
Use simple slash-separated repository names for `target_component` and start
`minimal_repro` with `synthetic:`. Keep all three attestations literally true.
The result requires a matching numeric `item`, `verification_results`,
`change_scope` and `residual_risks`. Name each check and its actual integer
exit code, such as `npm test exit 0`. A bare `exit 0` is insufficient.
For a skipped run use `not run: <reason>`.
Invalid input exits 1 without echoing the document.
No checks create, update, send, execute or persist a handoff.

Both sides must inspect the subject, body and links. Filtering obvious paths,
credentials, identifiers, manuscript and library markers cannot detect all
sensitive content or prove synthetic origin. On doubt, stop and ask for a
new anonymous brief without quoting the input. After validation and manual
inspection, lead comments the same safe result on the original Item and
replies to the original message. Scholar retains all academic decisions.

## CCFA skills

`npm run ccfa:verify -- --skill ccf-paper-writer --json` checks both local
roots read-only. The validator uses Python 3 and the installed family's
Python dependencies. Use trusted roots, since it runs their validation scripts.
Override paths with `--agy-root` and `--codex-root`. Repeat `--skill` to select
several skills. Omit it to check the source skill set. Use `--strict-templates`
for bundled templates and `--all-links` to include optional exemplar PDFs
and links from exemplar pages to the repository-level `docs/` directory.

Only `--sync` writes files. It copies changed bytes from AGY to Codex by
default, or in reverse with `--from codex`. It preserves receipts and
source registries and never deletes extra files. Remaining differences
and failed checks produce a nonzero exit.
