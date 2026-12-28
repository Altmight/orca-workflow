# orca-wf

Run with Node 26 inside the intended Orca coordinator workspace. Orca resolves
the current worktree against that coordinator. The CLI uses the absolute
task cwd for local checks and worker starts. If any workspace is frozen,
it runs `orca worktree current` from the coordinator directory before using
an explicit or default `current`. It starts the worker with the verified path
only if the target matches the requested workspace. ORCA_CLI_COMMAND may
point to an executable. All Orca calls select the local environment.

See the [roadmap](../docs/ROADMAP.md) for known limitations and proposed extensions to `advance` and `sync`.

```sh
node ./cli/bin/orca-wf.mjs --help
orca-wf mode set team --workspace "$PWD"
orca-wf dispatch dev --cwd "$PWD" --task example --goal "Fix the parser" --writable src tests
orca-wf dispatch review --dev-task example --criteria "Check missing inputs"
# Wait for the reviewer to settle.
orca-wf finish example --json
orca-wf status --full --json
```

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

Stopping a worker requires fresh exit evidence from `worker-show`, including
a released terminal on a settled worker. The CLI attempts `worker-release`
for a settled reclaimable worker, then inspects it again.
A bare `stopped` status, missing evidence or contradictory results freeze the
task and workspace while retaining the lease. While a workspace is frozen,
use an absolute path selector for other worktrees if their names cannot be
resolved locally.
If stop cannot be verified, inspect the worker first. Use unfreeze with a
reason after reconciling it. This resumes tracking the task and preserves
its lease until accepted or stopped. An unknown launch with no dispatch ID
is retired by explicit unfreeze. Checkpoint refuses active or frozen work.

## Roles and Orca settings

Run `orca-wf mode show --json` to inspect the effective profile, including its
source, roster, roles and delegation. Select `--workspace path|id` or
`--bot lead|scholar` to inspect a specific target. The plugin and CLI share
`runtime-config.json` in `ORCA_WF_HOME` (default `~/.orca-workflow`).
A compatible mode preserves custom roles. A different mode uses its preset.
Turning collaboration off blocks dispatch.

Team defaults to AGY (Antigravity) as Leader / Planner, Codex for development
and independent review, and DSH (DeepSeek Harness) for read-only research.
Duo defaults to AGY leadership and DSH development and research with review
disabled. In Custom, AGY, Codex and DSH can each fill any of the four roles.
Assigning a reviewer enables team mode. Team and Duo defaults stay unchanged.
`dispatch` selects each configured role, including research for sub-research
and review for `advance`. An unassigned role blocks that dispatch.
Team dev inherits research delegation unless a recipe or `--delegation` overrides it.

The sidebar uses the standalone `plugin/bundled/cli/bin/orca-wf.mjs` to
probe Orca automatically for all four role cards. To inspect the catalog,
run `orca-wf models --json`. Add `--agent antigravity|codex|dsh` or `--workspace path`
to narrow the probe. Only an explicitly unsupported scope flag allows global
fallback. Transient row failures get one targeted retry, preserving healthy rows.
Dispatch resolves model and effort independently from `--model` and `--effort`,
then the selected dev recipe, `roleModels[role]` in the effective profile, then legacy Settings (including
DuoDev). Sub-research uses the research selection. DSH preflight reads the provider
from `provider/model` or a JSON ID such as `["deepseek-account","deepseek-flash"]`.

```sh
orca-wf sync-orca [--bot lead|scholar] [--apply] [--json]
```

To apply a preview for one bot, include both agent IDs from its drift row.
For example, `orca-wf sync-orca --bot lead --apply --expected-current codex --expected-desired antigravity`
stops before `bot set` if the live agent or configured leader has changed.

By default this reads `orca bot list` and `orca agent installed` and reports
both bots. JSON includes CLI dispatch, plugin hooks, bot comparisons and the
global default. The first two describe the shared configuration path. They
do not probe plugin activation. Only `--apply` calls `orca bot set` for drift
from the effective Leader / Planner. Switching agents clears the bot's old model
and options. The same write includes any explicit `roleModels.leader` fields. A model-only
change does not trigger a bot write. Missing bots, disabled collaboration and
unassigned leaders are left alone. Install the target agent before applying.
Orca exposes no public plugin or CLI write API for the global and new-tab
default agent. Change it in Orca Settings.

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

After dev settles, the CLI checks writable paths, rejects an empty diff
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

## Rework and authorization

```sh
orca-wf rework parser --feedback-file fixes.txt --escalate
orca-wf authorize-rework parser --gate gate_ID --reason "Approved another revision"
```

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
the session and prompt cache. Long messages travel over stdin. Use
`--fresh` to start a clean session with the original developer agent on the same worktree. Changing
`--model` or `--effort`, authorizing a revision, or a confirmed unusable
session also selects a fresh start. These options apply to automatic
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
strings. A pass must omit violations or use an empty array.

After `worker-show` confirms settlement without conflicting activity, `finish`
reads assistant text via `worker-read`. A repeated cursor at explicit
end of transcript is valid. A cursor cycle during pagination or incomplete
transcript at the 200-page limit stops parsing. Missing or invalid final blocks stop
the command. If the transcript is unavailable, use `--report-file path` with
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

For a manual workflow, record the actual verdict with `review-result` and
run `accept` separately. A completed review cannot be consumed twice.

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
remain active and sync reports transport errors. Failed, errored or
cancelled research is recorded as stopped with an outcome note.
Dev, review and frozen tasks require explicit handling.
Orca calls, verification commands and polling sleeps run outside
`state.json.lock`. State transactions reserve launches and recheck task
identity before committing results. Before accepting a reviewed task the
CLI also rechecks the workspace digest inside the final transaction.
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
Override the timeout with a positive `ORCA_WF_VERIFY_TIMEOUT_MS` value.
On timeout the runner terminates the child process tree. It keeps the
first and last 2048 output characters and stores a head and tail summary
of at most 1600 characters. Avoid printing credentials.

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
