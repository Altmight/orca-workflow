# Triad Workflow

See the [local installation guide](../README.md#安装侧栏插件) for Windows,
macOS and Linux. Use Orca Desktop ≥ 1.4.300 and Node 22, 24 or 26 for the
bundled CLI. Inspect the `plugin/` directory before installation. Review the
trusted worker, its hooks, [requested access](../README.md#权限与本地数据)
and the current fingerprint before approving. The sidebar uses its own copy
of the CLI by default. No bootstrap or global CLI installation is required.

The trusted worker provides a left status bar control and five commands. Click the
control to cycle off → team → duo, or run a specific mode command. The status
command shows the current mode, workflow task counts and focused agents.
Lead and scholar default to team. Ordinary workspaces start off.

## Triad Collaboration

Open **Triad Collaboration** in the right sidebar. One view combines live
status and configuration.

- **分工与状态** keeps one **协作层级蓝图** expanded, including when idle.
  Branches show permission, confirmed work (**运行中**), pending items
  (**待处理**) and unverified activity (**待核实**). Counts cover parallel
  workers, with separate helper branches for development and review.
  **模型与分工详情** distinguishes the assignment from dispatched or observed
  settings. **代理进程** lists up to four scoped processes and a remaining count.
- Gate and freeze notices show the affected task and a short reason.
  The Leader decides on further rework or escalates scope and risk to the owner.
  To authorize a new revision, run
  `orca-wf authorize-rework` in the coordinating session and check whether
  the native gate was resolved. Verify worker exit before unfreezing.
- **角色分工与模型** groups agent, model and supported effort choices in five
  role cards. Drafts survive live refreshes, scope changes and workspace changes.
- **多工作区与 Bot 覆盖** and **Orca Bot 同步** start collapsed. Expand the
  first to compare assignments or the second to preview changes. Confirmation
  triggers a fresh comparison. Each write checks `--expected-current` and
  `--expected-desired` for the confirmed bot.

Run `orca-wf status --tree --workspace "$PWD"` for the project tree or
`orca-wf status --tree --json --bot lead` for structured bot tasks across
projects. The CLI keeps its task tree and blueprint. A `d=1` helper
cannot delegate. `已回退` flags a fallback and `越界` flags a scope violation.

The sidebar matches current dispatch identities and reads local
`orca orchestration worker-show --full` for scoped tasks with native IDs.
It probes up to 16 per refresh, four at a time with a shared 2.4-second budget.
During observed work or waiting it checks again after 12 seconds. Missing,
conflicting or failed reads never preserve a previous running signal. Task
and dispatch IDs must agree throughout the current worker report, including
nested dispatches, observations and projections. Terminal handles and IDs
must also agree. A current stop, cancellation, interruption, failure,
unreported exit or release overrides a working projection. A stop request
in progress suppresses the running badge without confirming that the worker
exited. A matching finished terminal from `agents.list` overrides stale work
and stays out of the folded process list and counts. Another worker on the
same engine cannot confirm that dispatch. Cleanup results and diagnostics
cannot establish current activity.
The check skips history, request echoes and chat transcripts.
The worker checks the Bot, workspace selector, checkout and inherited parent
scope before inspecting a dispatch. An isolated task can appear in both the
launch workspace and its child checkout. A collaboration selector, when
present, identifies the launch scope. The execution checkout is checked
separately for `--workspace`, `--bot` and implicit launches. If startup
recorded only a path, the sidebar also checks the checkout ID and paths
reported by `worker-show`, including inside `worker.dispatch`, against
the final workspace list on every refresh. A sibling remap excludes that
task from badges, model details and counts even with no scoped agents.
After the final host read the worker checks the latest task and dispatch
identities again. A follow-up loses the previous running badge and model
until verified, while independent workers keep their own observations.
Unlinked processes and unmatched tasks are reported separately. A shared engine cannot
identify a role. Settled, released or superseded dispatches stay out of live
counts even if the local task is still active. Refresh leaves tasks and locks
unchanged. Inspect the dispatch before deciding how to recover a stale record.

The worker probes Orca on activation and refreshes workspace-specific catalogs
on focus changes. Use **刷新模型** to retry or `orca-wf models --json` to
inspect the catalog. Unavailable saved IDs stay visible. Changing an agent
clears that role's choices. Changing a model clears an unsupported effort.
**跟随默认** removes the corresponding override. Model choices preserve Team
and Duo presets. Dispatch resolves each field from explicit flags, then
the dev recipe, `roleModels` and legacy Settings. With explicit `--effort`
and no model, dispatch and fresh rework fill in the agent's default model. DSH accepts both slash and JSON pair IDs.

Use `orca-wf recipes --cwd .` to inspect templates, `dispatch dev --recipe`
to choose one and `--deps` to link Orca prerequisites. For new child worktrees,
the CLI matches the Git root automatically or accepts an explicit `--repo`.

The panel refreshes on Orca agent and workspace events. The worker watches
the runtime directory and retries after watcher failures. Use **刷新** to
check immediately. Unreadable files and malformed nested profiles trigger a warning.
The panel and hooks use temporary defaults for invalid fields. The worker leaves
the damaged file intact. Repair it and refresh before saving changes.
Model probes and bot sync use the bundled JavaScript CLI on Node 22, 24 or 26.
Lookup order is a valid absolute `ORCA_WF_CLI` override, the bundle, a bootstrap
shim and the development checkout. Probes and previews retry transient errors
once within 30 seconds. Partial failures retry only affected agents. Failed
previews clear stale drift. Apply calls are never replayed.

In **角色分工与模型**, choose **全局默认** for
the global default or **当前工作区** to override the focused workspace.
Team assigns Leader / Planner to AGY (Antigravity), development and independent
review to Codex, and research to DSH (DeepSeek Harness). Duo pairs AGY leadership
with DSH development and research, disables review and forbids delegation.
In Custom, assign AGY, Codex or DSH to any of the five roles and choose
the research delegation policy. Team and Duo defaults stay unchanged.
On a role change, agents left without any role are unchecked. You can check
an agent before assigning it. The saved status bar shows `CUSTOM` and just the
assigned agents, falling back to the selected roster or `Solo` when no roles
are assigned. Older custom profiles without a leader gain AGY on upgrade.
An explicit **无** keeps the role disabled.
Turning collaboration off preserves the roster for the next time you enable it.

**轻量执行协作者** (`helper`) is independent of research. Existing profiles
inherit DSH DeepSeek-V4.1-Flash. After a definite DSH availability failure
before launch, **已回退** shows the effective Codex model (in order,
`gpt-6-luna`, `gpt-6.2-sol`, catalog default). The saved preference stays intact.
Use `orca-wf dispatch sub-helper` for repetitive work. Under
`delegation=helper-readonly` a reviewer gets one reusable read-only session.
Developers can also lock one writable subset until the snapshot check settles.
Runtime defaults allow six read-only requests and three writable launches per
parent. See [CLI controls](../cli/README.md#lightweight-helpers).

Workspace profiles take precedence, followed by legacy CLI workspace or bot
overrides, the saved global profile and finally Orca Settings. Use
**恢复继承全局默认** to remove both local overrides. Mode commands update the
focused workspace. Custom roles are included in orchestration prompts.
The CLI reads role assignments for each dispatch, including review from
`advance` and delegated research. Check the effective profile with
`orca-wf mode show --json`.

## Orca configuration sync

In **当前工作区**, check the Bot named above the form. Saving a changed
enabled leader (agent, model or effort) automatically updates only that local
Bot, including when **恢复继承全局默认** changes the assignment. Startup,
refresh, mode commands, unrelated edits, global saves, ambiguous workspaces,
Off and unassigned leaders never initiate the write. A display name alone
cannot identify a Bot. The worker checks the focused workspace and the full
host list again before applying or retrying. When the workspace ID, host path
or saved mapping disagree, or a Bot has multiple homes, **工作区身份冲突**
hides workspace activity and blocks local saves, resets and Bot sync. Check
`workspacePaths`, `collaboration.workspaces` and `workspaceModes` in
`runtime-config.json`. A second home in a profile or mode still counts even
when Orca lists only one folder. A workspace under `A/.orca/bots/lead/notes`
belongs to the same Bot home as `A/.orca/bots/lead`. You can reset their
override together. An entry under `B/.orca/bots/lead` creates a conflict.
Folders such as `lead-copy` retain their own workspace keys. Refresh and
global saves preserve conflicting entries. Manual sync checks the homes of
all requested Bots even when you open the panel in an ordinary workspace.
The global profile remains available. The same checks protect ordinary folders.
If Orca reuses an ID for another path, the panel keeps both profiles intact
and hides activity from both folders. Check the mapping, refocus and refresh.
When the conflict clears, discard old drafts and check any sync preview again.
An incomplete host list blocks automatic synchronization. A local-only edit
stays local even if the Bot later becomes identifiable. If the scope changes
while editing, use **放弃草稿** and review the new scope before editing again.

The worker validates the catalog before saving. The guarded CLI rechecks
the catalog, saved selection and live agent. After the last Bot list read,
it also checks the focused workspace ID, home and related mappings again.
A conflicting or changed mapping blocks the write. The final read and
`orca bot set` are separate operations, so a concurrent external edit can
still race with the command.
Both option flags are explicit, including `default` resets. Effort alone pins
the current default model. **恢复继承全局默认** clears both plugin storage
copies before removing the override from disk. If storage denies the reset,
the disk override stays in effect across reloads and the Bot is untouched.
The panel confirms inheritance only after checking that the same workspace
has no remaining override.
After restoring access, refresh and choose **恢复继承全局默认** again.
If storage or the host fails after a local save,
the panel reports the partial result. Check the Bot before retrying, especially
after a timeout. **重试同步** checks again and never runs automatically.
**重新应用已保存领袖** also works after a reload. A successful agent readback
can leave model and effort unverified when Orca omits them.

New chats and automations use the updated Bot defaults. On hosts that sync
open chats, chats following those defaults switch on the next turn. Explicit
composer choices remain in effect.

`orca-wf sync-orca [--bot lead|scholar] [--apply] [--json]` compares each bot's
current agent with its Leader / Planner. Preview is read-only. Add `--apply`
to update differing agents via `orca bot set`. Switching an agent clears the
bot's previous model and options and applies any saved leader model and effort.
Missing bots, disabled collaboration
and unassigned leaders cause no bot changes. Change Orca's global and new-tab default agent in Settings. There is
no public plugin or CLI write API for it.

When reloading the plugin, Orca may ask you to approve the trusted worker
again. The panel uses the same five capabilities.

## Shared settings

The worker and CLI share runtime-config.json and state.json under ORCA_WF_HOME
(default ~/.orca-workflow). Keep that directory outside the work being reviewed.
Workspace IDs are associated with local paths using workspace.list. The worker
reads settings on activation and after changes. Empty profile fields inherit
Orca defaults. The installed Orca CLI requires a model when passing effort.

Orca 1.4.316 requires a kebab-case status item ID, so triad-mode invokes
triad.mode.cycle. Its launch hook rejects ORCA_* environment additions.
The worker supplies `TRIAD_WF_MODE`, `TRIAD_WF_WORKSPACE`, `TRIAD_WF_LEADER`
and comma-separated `TRIAD_WF_COLLABORATORS`. The CLI reads the mode and
workspace aliases and also accepts ORCA_WF_MODE and ORCA_WF_WORKSPACE.

The launch event has no inputKind. Duo refuses Codex when the command contains
a workflow or orchestration marker or the environment has a TRIAD_WF tag.
Untagged interactive launches remain available. The prompt hook checks tagged
orchestration inputs against the terminal workspace. It rejects conflicting
review permissions only in the initial header. Task, goal and criteria prose
can quote examples. Filesystem isolation remains the host's responsibility.
Doctor checks for local changes to the lead and triad skill templates.

See the [roadmap](../docs/ROADMAP.md) for host limits, stability fixes and planned work.

## Develop

Run from the repository root using Node ≥ 26, npm and the Orca IDE CLI.
The full repository tests also need Git and Python 3. Only run tests and
`plugin check` on trusted code. They execute local code without a sandbox.
For a clean checkout, use `npm run check:plugin-cli` to verify the bundled
files. Use `npm run build:plugin-cli` only when changing their sources.
Generate typings in a development copy. The files under `plugin/.orca/`
can change the inspected content hash even though Git ignores them.
On Linux, use the Orca IDE CLI for the plugin commands below. If only
`orca-ide` is available, run `orca-ide plugin test ./plugin --json` in place
of `npm run test:plugin`.

```sh
npm run check:plugin-cli
npm test
orca plugin types ./plugin
npx --package typescript tsc -p ./plugin
orca plugin validate ./plugin --json
npm run test:plugin
orca plugin check ./plugin --json
node ./cli/bin/orca-wf.mjs --help
```

The tests use temporary homes under their own test directories and mock workers.
No live orchestration session is required.

`npm run test:plugin` checks every manifest panel entry using Orca's TSX loader.
The frame can import `orca`, `orca/jsx-runtime` and static, relative source
modules under `src/`. Keep Node APIs, worker code and bundled CLI imports on
the worker side. Use `import type` for type-only dependencies. The Node render
in `orca plugin check` alone can miss imports blocked by the browser's CSP.
