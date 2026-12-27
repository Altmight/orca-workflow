# Triad Workflow

The trusted worker provides a left status bar control and five commands. Click the
control to cycle off → team → duo, or run a specific mode command. The status
command shows the current mode, workflow task counts and focused agents.
Lead and scholar default to team. Ordinary workspaces start off.

## Triad Collaboration

Open **Triad Collaboration** in the right sidebar for the native **Triad Control Center**
(Triad 工作台). Its two tabs share a live workspace and branch header.
The workbench remembers the last tab for each workspace.

- **总览** shows workers, reviews, verification output and recent tasks.
  Task rows include the recipe, native task ID and dependencies when present.
  Pending approvals show the local and native gate IDs. Approval attempts
  Orca `gate-resolve` and reports whether it succeeded. Local approval
  stands if remote sync fails.
  **同步任务状态** reconciles research workers in the selected scope. Enter a
  reason to approve rework or unfreeze a task. Check worker exit before
  unfreezing. Stopping a task requires confirmation.
- **协作** groups agent, model and supported effort choices in four role cards.
  Drafts survive tab and workspace changes. Expand the workspace and bot table
  for overrides or **同步领袖到 Orca Bot** for preview and confirmation.

The worker probes Orca on activation and refreshes workspace-specific catalogs
on focus changes. Use **重新探测模型** to retry or `orca-wf models --json` to
inspect the catalog. Unavailable saved IDs stay visible. Changing an agent
clears that role's choices. Changing a model clears an unsupported effort.
**跟随默认** removes the corresponding override. Model choices preserve Team
and Duo presets. Dispatch resolves each field from explicit flags, then
the dev recipe, `roleModels` and legacy Settings. With explicit `--effort`
and no model, dispatch and fresh rework fill in the agent's default model. DSH accepts both slash and JSON pair IDs.

Use `orca-wf recipes --cwd .` to inspect templates, `dispatch dev --recipe`
to choose one and `--deps` to link Orca prerequisites. For new child worktrees,
the CLI matches the Git root automatically or accepts an explicit `--repo`.

The worker watches the runtime directory. Use refresh if watching is unavailable.
Actions use the CLI checkout referenced by the bootstrap shim. Keep that checkout
available after installing the plugin.

In **协作**, choose **全局默认** for
the global default or **当前工作区** to override the focused workspace.
Team assigns Leader / Planner to AGY (Antigravity), development and independent
review to Codex, and research to DSH (DeepSeek Harness). Duo pairs AGY leadership
with DSH development and research, disables review and forbids delegation.
In Custom, assign AGY, Codex or DSH to any of the four roles and choose
the research delegation policy. Team and Duo defaults stay unchanged.
On a role change, agents left without any role are unchecked. You can check
an agent before assigning it. The saved status bar shows `CUSTOM` and just the
assigned agents, falling back to the selected roster or `Solo` when no roles
are assigned. Older custom profiles without a leader gain AGY on upgrade.
An explicit **无** keeps the role disabled.
Turning collaboration off preserves the roster for the next time you enable it.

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
orchestration inputs. READ-ONLY is a prompt policy, not filesystem isolation.

See the [roadmap](../docs/ROADMAP.md) for host limits, approval issues and planned fixes.

## Develop

Run from the repository root using Node 26 and the Orca CLI.

```sh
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
