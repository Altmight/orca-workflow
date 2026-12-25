# orca-wf

Run with Node 26 inside the intended Orca coordinator workspace. Orca resolves
the current worktree against that coordinator. The CLI uses the absolute
task cwd for local checks and worker starts. If any workspace is frozen,
it runs `orca worktree current` from the coordinator directory before using
an explicit or default `current`. It starts the worker with the verified path
only if the target matches the requested workspace. ORCA_CLI_COMMAND may
point to an executable. All Orca calls select the local environment.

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
exit. A third rework request opens a human gate. Duo uses dsh and forbids
nested delegation.

A non-Git developer holds a path lease in state.json until acceptance or a
verified stop. Concurrent state changes fail fast on state.json.lock. A lock
file holds its writer's PID. After an interrupted process, verify its exit and
check Orca for any unrecorded launches before manually clearing an orphan lock.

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

## Finish a team review

`orca-wf finish <dev-task> [--review-task id] [--auto-rework] [--note text] [--report-file path]`
requires the latest active independent review. The reviewer must end its
final assistant reply with a fenced block like this one.

```ORCA_WF_REVIEW_JSON
{"verdict":"fail","summary":"src/parser.ts:42 accepts an empty ID","checks":["npm test"],"violations":["Reject empty IDs"]}
```

Use exactly one of `pass`, `fail` or `blocked`. Supply a nonempty summary of
up to 4000 characters. Optional `checks` and `violations` contain nonempty
strings. A pass must omit violations or use an empty array.

After `worker-show` confirms settlement without conflicting activity, `finish`
reads assistant text via `worker-read`. Missing or invalid final blocks stop
the command. If the transcript is unavailable, use `--report-file path` with
a trusted UTF-8 copy of the reviewer's fenced reply outside the reviewed
workspace. This replaces only the transcript read. Settlement, identity
and baseline checks still apply.

- A pass accepts the dev task and releases its lease after scope and
  verification checks. The acceptance note defaults to the review summary.
- A failure leaves the dev task active. Use `--auto-rework` on the initial
  finish to send feedback and invalidate the review, or follow a recorded
  failure with `orca-wf rework <dev-task> --feedback <text>`. Review again
  after changes. The rework limit opens a human gate.
- A blocked review leaves the dev task active even with `--auto-rework`.
  Resolve the blocker and request a fresh review.

For a manual workflow, record the actual verdict with `review-result` and
run `accept` separately. A completed review cannot be consumed twice.

## Dispatch and verification

Use `--goal-file path` in place of `--goal text` for UTF-8 instructions.
Long specs travel over stdin. An explicit `--worktree` selects the requested
target even with `--from-bot`, unless a concurrent writer, `--isolate` or
`--high-risk` requires a separate Git worktree.

```sh
orca-wf dispatch dev --cwd "$PWD" --task parser --goal-file goal.md --writable src tests --verify-cmd "npm test"
orca-wf sync --workspace "$PWD" --json
```

Use `orca-wf sync` to reconcile active research and sub-research with Orca.
`status` and `checkpoint` also reconcile automatically. Unreachable workers
remain active. Dev, review and frozen tasks require explicit handling.
`worker-show`, `worker-read` and `worktree` queries time out after 10 seconds. All other
Orca calls, including worker startup, default to 60 seconds. Set
`ORCA_CLI_TIMEOUT_MS` to a positive integer in milliseconds to override both.

Dispatch checks local Codex binaries on Windows and the configured DSH ACP
route and credential keys. Run `node scripts/doctor.mjs --json` to diagnose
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
The last 4096 output characters can appear in state and errors, so avoid
printing credentials.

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
