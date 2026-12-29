# Triad Workflow

The trusted worker provides a left status bar control and five commands. Click the
control to cycle off → team → duo, or run a specific mode command. The status
command shows the current mode, workflow task counts and focused agents.
Lead and scholar default to team. Ordinary workspaces start off.

## Triad Collaboration

Open **Triad Collaboration** in the right sidebar. One view combines live
status and configuration.

- **分工与状态** shows the focused workspace and effective mode. When idle,
  **协作层级蓝图** lists assigned roles, permissions, models and effort.
  With active or pending work, **实时执行树** takes the top spot. Expand
  the blueprint below it to compare the plan with the running agents.
  Each parent shows up to six children, with separate counts for completed
  and additional tasks. **底层代理进程** starts closed and lists up to four
  Orca agents plus the number of additional processes.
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
projects. The CLI and panel share the same hierarchy builder. A `d=1` helper
cannot delegate. `已回退` flags a fallback and `越界` flags a scope violation.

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

`orca-wf sync-orca [--bot lead|scholar] [--apply] [--json]` compares each bot's
current agent with its Leader / Planner. Preview is read-only. Add `--apply`
to update differing agents via `orca bot set`. Switching an agent clears the
bot's previous model and options and applies any saved leader model and effort.
Missing bots, disabled collaboration
and unassigned leaders cause no bot changes. Saving a profile leaves bots unchanged. Change Orca's global and new-tab default agent in Settings. There is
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

Run from the repository root using Node 26 and the Orca CLI.

```sh
npm run build:plugin-cli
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
