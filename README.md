# Orca Workflow

Orca Workflow assigns planning, development, review and research to Antigravity
(AGY), Codex and DeepSeek Harness (DSH). Use Node 26,
Git for worktree isolation, and an Orca installation with the plugin CLI.
The repository uses Node built-ins and needs no package installation.
The installed plugin runs its bundled JavaScript CLI on Node 22, 24 or 26
without a checkout. After source changes run `npm run build:plugin-cli`.
`npm test` checks the generated files before running the suite.

## Architecture

| Layer | Responsibility |
| --- | --- |
| [Worker plugin](plugin/README.md) | Status bar, modes, launch checks, tagged review prompt policy and profile settings |
| [orca-wf CLI](cli/README.md) | Worker dispatch, worktree checks, path leases, review snapshots, retries, freezes and checkpoints |
| [Assets](assets) and [operations](scripts) | Bot instructions, shared skills, two local AGY guards, deployment and reversible migration |
| [Roadmap](docs/ROADMAP.md) | Orca integration boundaries, known issues and proposed features (in Chinese) |

The plugin and CLI share `runtime-config.json` and `state.json` in
`ORCA_WF_HOME`. Keep this directory outside the reviewed repository.
Ordinary workspaces start in **off**. **team** uses the full triad.
**duo** uses DSH for development and forbids nested delegation. Read-only
prompt rules still require appropriate host permissions and sandboxing.

## Collaboration profiles

Open **Triad Collaboration** in the right sidebar. The single view starts with
**分工与状态**, showing the effective preset, five role assignments, models,
effort, live Orca agents and workflow counts for the focused workspace.
Gate and freeze notices are read-only. The Leader handles rework decisions
and recovery in the main chat or CLI.

Use **角色分工与模型** to edit the workspace override or global default.
Drafts survive live refreshes. Expand **多工作区与 Bot 覆盖** to compare
assignments or **Orca Bot 同步** to preview and confirm bot changes.
Both sections start collapsed.

`orca-wf models --json` lists the available models. Dispatch uses explicit flags,
then a dev recipe, saved `roleModels` and legacy Settings for each field. DSH preflight accepts
both `provider/model` and Orca's JSON pair IDs.

The status bar and launch and prompt hooks reflect the saved profile. The CLI reads
`~/.orca-workflow/runtime-config.json` when selecting each worker.

| Preset | Leader / Planner | Dev | Independent review | Read-only research | Helper | Research delegation |
| --- | --- | --- | --- | --- | --- | --- |
| Team | AGY | Codex | Codex | DSH | DSH Flash | Auto |
| Duo | AGY | DSH | None | DSH | DSH Flash | Forbidden |

In **Custom**, AGY, Codex and DSH can each fill any of the five roles.
The Team and Duo defaults above stay unchanged. Choose **None** to disable
a role. Saving a custom assignment updates the status bar to `CUSTOM` with
the agents holding roles. Moving research and helper from DSH to Codex in Team leaves
`Triad: CUSTOM · AGY+Codex`. Check the effective assignments with `orca-wf mode show --json`.

Choose one scope per command. `orca-wf mode set team --bot scholar` sets
Scholar's override. To enable Team in a directory, run
`orca-wf mode set team --workspace "$PWD"`. Use the same selector with
`mode show --json` or `status --json` to see the queried `scope`, the mode's
`source` and the effective `collaborationSource`.

`orca-wf sync-orca [--bot lead|scholar] [--apply] [--json]` previews each bot's
agent against its Leader / Planner. Only `--apply` updates differing bots via
`orca bot set`. Switching a bot's agent clears its previous options
and applies any explicit leader model and effort.
Set the global and new-tab default agent in Orca Settings.
Orca provides no public plugin or CLI write API for that preference.

## Quickstart and plugin setup

From the checkout root, preview first. Run the apply command when ready
to update your local configuration.

```sh
npm test
npm run test:plugin
orca plugin validate ./plugin --json
orca plugin check ./plugin --json
node scripts/doctor.mjs --json
node scripts/bootstrap.mjs --dry-run --json
node scripts/bootstrap.mjs --apply
```

Bootstrap validates the plugin, generates its local typings, installs a shim
pointing to this checkout, and syncs the three shared skills and AGY guard.
Keep the checkout available. Add `~/.orca-workflow/bin` to PATH. For the
current session use `$env:Path = "$HOME\.orca-workflow\bin;$env:Path"` in
PowerShell or `export PATH="$HOME/.orca-workflow/bin:$PATH"` on POSIX.
Use `orca-wf.cmd` in PowerShell if needed. Files are UTF-8.

Choose **one** plugin command. Review the requested access and fingerprint
in Orca before granting consent yourself. Bootstrap never approves a plugin.

```sh
orca plugin dev load ./plugin
orca plugin install ./plugin
```

Development loading tracks this checkout. Installation uses a packaged copy.
Check `orca plugin list --json` and the Triad status bar. Configure profile
models and effort in Orca settings or leave them empty to inherit defaults.

## Bots and shared skills

- [lead](assets/bots/lead/SOUL.md) owns engineering coordination, shared skill/tooling
  fixes and acceptance.
- [scholar](assets/bots/scholar/SOUL.md) owns research, citation verification,
  paper-coupled experiment reproduction and paper writing. Provide ccfa-skills,
  aigc-humanizer-skill and a running Zotero MCP endpoint for this bot.
- **Bot-to-bot collaboration**: `scholar` hands off shared skill/tooling/external repo
  fixes (such as `ccfa-skills` or `orca-workflow` defects) to `bot:lead` via
  `orca orchestration send --to bot:lead --type handoff`, and both bots use
  `--type question` / `orca orchestration reply` for bidirectional clarification
  without polluting paper context or bouncing handoffs.

Both default to AGY and Team. Bootstrap updates lead's SOUL.md,
stages `templates/scholar/SOUL.md` under the workflow home, and updates
scholar's SOUL.md when its bot directory exists. It preserves each MEMORY.md.
If scholar is absent, run the following from a bot chat, accept the creation
card in Orca and rerun bootstrap. Check the bot agent and its workspace.

```sh
orca bot create --offer --name scholar --agent antigravity --purpose "Academic research and papers"
orca bot list --json
```

AGY, Codex and DSH share `orca-triad-workflow`, `context-governance` and
`tokless-shared` under `~/.agents/skills`. The local AGY plugin asks for consent
on native dispatch or a full code read over 200 lines. Root replies and
`list`, `get`, `status`, `inspect` and `wait` pass. Other management actions
require consent. Missing or malformed actions are denied.
Set `TRIAD_GUARD_MAX_LINES` to tune the threshold. Use
`tokless skeleton <path> --depth 2` or `tokless slice <path>#<symbol> -n`
before reading unfamiliar or long code.

## CLI workflow

Run in the intended Orca coordinator workspace. This POSIX example shows
separate steps. Wait for each worker, inspect its evidence and substitute
the returned IDs and real verdict. In PowerShell use `$PWD.Path` for the cwd.

```sh
orca-wf --help
orca-wf mode set team --workspace "$PWD"
orca-wf dispatch research --cwd "$PWD" --task facts --goal "Locate parser tests"
orca-wf status --full --json
orca-wf dispatch dev --cwd "$PWD" --task parser --goal "Fix parser" --writable src tests --delegation auto
# Only the active developer, when permitted
orca-wf dispatch sub-research --parent-task parser --goal "Identify edge cases"
# Coordinator after development settles
orca-wf dispatch review --dev-task parser --criteria "Verify bounds and regressions"
orca-wf review-result --dev-task parser --review-task "$review" --verdict "$verdict" --summary "$evidence"
```

List reusable scopes, checks and review criteria with `orca-wf recipes --cwd . --json`.
For example, use `dispatch dev --recipe node-cli` and override individual
defaults with explicit flags. Add `--deps facts,task_123` to a dev dispatch
to let Orca track prerequisites.

Use `--from-bot` for bot-initiated development. For a new child worktree,
the CLI looks up the exact registered Git root. Use `--repo id:<id>` to
select a repository explicitly. Developer delegation can be
auto, required or forbidden. Reviews use the configured reviewer (Codex by
default in Team, or AGY, Codex or DSH in Custom). Each review starts a fresh,
independent worker with `READ-ONLY` and `delegation=helper-readonly`.
Use `dispatch review --delegation forbidden` to disallow helpers too.

The fifth role **helper** (轻量执行协作者) has independent model and effort settings.
For a batch search, run `orca-wf dispatch sub-helper --parent-task parser --readonly --goal "List parser fixtures" --wait --json`.
Reviews may reuse one read-only session per revision. Cite exit codes and
file:line evidence and verify critical conclusions personally. Only delegating
developers may request a writable subset. One writer runs per parent and
snapshot checks report edits outside the subset. Pause other edits until it settles.
The default limits are six read-only requests and three writes per parent.
If DSH Flash is unavailable before launch, the CLI tries Codex with
`gpt-6-luna`, then `gpt-6.2-sol`, then the catalog default. Check
[helper results and recovery](cli/README.md#lightweight-helpers) before continuing.

Default review criteria cover spec and scope first, then quality and regressions.
The prompt hook checks permissions in the opening header. Scope and criteria
in the body can describe writes without granting them. Only selected read-only
host commands retry transient errors, at most twice within the original timeout.
Explicit criteria override these defaults.
Use `orca-wf accept parser` only on a passing, unchanged snapshot.
After a failed review use `orca-wf rework parser --feedback "…"` and review
again. Add `--escalate` to rework or to `finish` / `advance` with `--auto-rework`
to raise effort up to high. Explicit `--effort` wins. When effort is set
without a model, dispatch and fresh rework look up the agent's default model.
For saved effort settings, dispatch checks the model catalog. If Orca advertises
`xhigh` but explicitly rejects it before launch, dispatch can step down to
`high`. The task and audit log record the change in `effortFallback`.
Explicit `--effort` values are never downgraded. A lost launch receipt still
freezes the workspace. See the [CLI guide](cli/README.md#roles-and-orca-settings).
At the default 2/2 limit, the Leader either escalates scope, risk or diminishing
returns to the owner or authorizes a new revision with
`orca-wf authorize-rework` in the coordinating session. The command
attempts Orca `gate-resolve` and reports any sync
failure while keeping the local approval.

Team requires an assigned reviewer at launch. `advance`, `finish` and
`accept` require explicit worker success for acceptance, including after a
manual pass. Switching back to Duo keeps a linked review in force.
Each transcript page is checked for conflicting worker IDs and failure
signals before the CLI records a verdict.
A complete verdict must come from the final assistant turn, including
text alongside tool events. A later retraction on a tool event invalidates
an earlier pass. Conflicting text or a clipping warning invalidates the
verdict even when its fence looks complete.
Recover clipped output or failed transcript reads with a trusted `--report-file`. On `advance`,
`--review-model` and `--review-effort` select the reviewer independently
of rework settings. Unsupported options fail before dispatch or state changes.

Run `orca-wf resume <dev-id>` to retry a confirmed dead developer using
the original Orca Task and worktree. Success on that Task blocks retry
even if the dispatch failed. A running terminal blocks retry and unlock
even when Orca also reports it as released. For a failed reviewer, stop
the review if it is still active locally, then dispatch a fresh review.
If `review-result` already marked it completed,
go straight to `orca-wf dispatch review --dev-task <dev-id>` in team mode.
A lost launch receipt, a timeout, a failed launch stage or worker outcome
(even with both IDs), or conflicting worktree paths freeze ownership
until reconciliation. Only worker identifiers count toward a launch receipt.
The outer JSON-RPC request ID cannot fill a missing dispatch ID.
The CLI also freezes ownership on transport loss reported inside a
validation error's nested `errors` array. A rejected send that names a
different worker also freezes the task before any fresh launch.
A follow-up receipt needs both a new task ID and
a new dispatch ID. The CLI checks both IDs against other tasks and
checks reported worktree details against the developer's workspace.
The CLI freezes the task and preserves its retry budget and review if
IDs are missing or conflict, a worktree differs, delivery fails or its
status is unknown, or the connection drops. For a CLI crash with
a pending reservation, use `orca-wf reconcile <id> --reason <reason>` to
freeze it before [manual reconciliation](cli/README.md#recover-a-worker-or-reservation).

Use `orca-wf stop <id>` to cancel. Unverifiable exit freezes the workspace.
Check `orca orchestration worker-list` and worker-show before using
`orca-wf unfreeze <id> --reason <reason>`. That resumes tracking and keeps
the lease for identified workers. An untracked launch without a dispatch ID is retired. Once work is settled, run
`orca-wf checkpoint --cwd "$PWD" --summary "…" --next "…"`.
On resume verify HEAD, worktree status, worker exit and scope again.

## Doctor

Doctor compares installed lead and triad skill templates by SHA-256. Review
drift warnings before merging customizations. Even `--fix` leaves them intact.

```sh
node scripts/doctor.mjs --json
node scripts/doctor.mjs --fix --dry-run
node scripts/doctor.mjs --fix
```

Diagnostics report Node (minimum check 22, use 26 for the full workflow),
Orca connectivity, agents and hooks, plugin validation and installation,
tokless, Zotero endpoint reachability, skills, guard, bots and scholar tools.
Read `healthy` and individual checks. A successful diagnostic run can report
missing components or inaccessible services. An HTTP probe only tests reachability.

Fix mode installs missing `@deepseek-ai/dsh-hooks-claude-code` and
`@deepseek-ai/dsh-hook-protocol` in each affected DSH profile using pnpm
or npm. It uses profile or installation metadata, agent version or the DSH
CLI. Supply `--dsh-version <exact-version>` to override. Recheck after repair.

## Soft cutover

Stop overlapping workers and close configuration editors first. Ensure scholar
exists before migrating Zotero. Use `--keep-global-zotero` to skip the entire
Zotero change if scholar is pending or global access is still needed.

```sh
node scripts/cutover.mjs --dry-run --json
node scripts/cutover.mjs --apply --json
orca bot tools --bot scholar --json
node scripts/doctor.mjs --json
```

A timestamped directory in `ORCA_WF_HOME/backups` stores the manifest and
original bytes. Protect snapshots as sensitive configuration. Cutover disables
and archives the AGY plugins dsh-cop, codex-orchestrator and dsh-routing, plus
the skills cop, cop-dsh, cop-off, cop-team and dsh-direct. It enables
triad-local-guard, disables the local Codex DSH orchestrator and removes
only pre_dsh_send_hook.py commands. Orca hooks, other plugins and source
checkouts stay in place.

Cutover verifies that scholar owns zotero-mcp before removing the global
AGY server and disabling the Codex server. If scholar is absent, unrelated
changes continue and both global Zotero registrations stay intact. If tool
lookup, attachment or verification fails, cutover skips local changes.
Both cases report a warning and `zoteroMigrated: false`. Use
`--require-zotero-migration` to exit with an error before changing local
configuration in either case. Verify access after reloading AGY and Codex.

## Rollback

```sh
node scripts/rollback.mjs --dry-run --json
node scripts/rollback.mjs --apply --backup "<snapshot-name-or-path>"
```

Omit `--backup` for the latest snapshot. Use the same roots as cutover.
Review the listed destinations since restoration overwrites later edits.
Before writing, rollback verifies the entire version 2 snapshot against
its directory listing and per-file paths, sizes and SHA-256 digests. A
missing, extra or corrupted archive file stops restoration. Older snapshots
without integrity records cannot be restored automatically. Keep a trusted
copy of the manifest together with the backup.

Bootstrap saves the first state of the guard, shared skills, shim, staged
template and bot instructions under `ORCA_WF_HOME/before-bootstrap`.
Cutover includes those originals in the snapshot. Rollback replaces managed
directories in full, restores pre-existing files and removes targets that
were originally absent. Save later edits separately before applying.
Cutover records the phase, owner, endpoint and available tool ID in the
sealed manifest. If verification fails it rechecks ownership and compensates
a verified addition. An unresolved attachment blocks retries until reconciled.
Rollback refuses to remove a same-name replacement with a different endpoint
or recorded ID. Only a tool added during migration is detached. Bot records, MEMORY.md and
the Orca plugin installation remain. Reload clients and run doctor again.

## Paths and testing

| Override | Default |
| --- | --- |
| ORCA_WF_HOME | ~/.orca-workflow |
| ORCA_HOME | ~/.orca |
| GEMINI_CONFIG_DIR | ~/.gemini/config |
| CODEX_HOME | ~/.codex |
| DSH_HOME | ~/.dsh |
| AGENTS_HOME | ~/.agents |
| ORCA_CLI_COMMAND | orca executable |
| ZOTERO_MCP_URL | http://127.0.0.1:23120/mcp |

All operations accept `--json` and `--dry-run`. Dry run takes precedence over
apply or fix. Without a write flag scripts preview changes or report diagnostics.
`npm test` runs CLI, AGY guard and isolated operations tests with temporary
fixtures. `npm run test:plugin` runs the Orca worker suite separately.
