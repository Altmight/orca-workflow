# Triad Workflow

The trusted worker provides a left status bar control and five commands. Click the
control to cycle off → team → duo, or run a specific mode command. The status
command shows the current mode, workflow task counts and focused agents.
Lead and scholar default to team. Ordinary workspaces start off.

## Triad Collaboration

Open **Triad Collaboration** in the right sidebar. Choose **全局默认** for
the global default or **当前工作区** to override the focused workspace.
Team assigns Leader / Planner to AGY (Antigravity), development and independent
review to Codex, and research to DSH (DeepSeek Harness). Duo pairs AGY leadership
with DSH development and research, disables review and forbids delegation.
In Custom, assign AGY, Codex or DSH to any of the four roles and choose
the research delegation policy. Team and Duo defaults stay unchanged.
Save to update the status bar. Older custom profiles without a leader gain AGY on upgrade.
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
bot's previous model and options. Missing bots, disabled collaboration
and unassigned leaders cause no bot changes. Saving the panel does not run this
command. Change Orca's global and new-tab default agent in Settings. There is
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

## Develop

Run from the repository root using Node 26 and the Orca CLI.

```sh
npm test
orca plugin validate ./plugin --json
npm run test:plugin
orca plugin check ./plugin --json
node ./cli/bin/orca-wf.mjs --help
```

The tests use temporary homes under their own test directories and mock workers.
No live orchestration session is required.
