# Triad Workflow

The trusted worker provides a left status bar control and five commands. Click the
control to cycle off → team → duo, or run a specific mode command. The status
command shows the current mode, workflow task counts and focused agents.
Lead and scholar default to team. Ordinary workspaces start off.

## Shared settings

The worker and CLI share runtime-config.json and state.json under ORCA_WF_HOME
(default ~/.orca-workflow). Keep that directory outside the work being reviewed.
Workspace IDs are associated with local paths using workspace.list. The worker
reads settings on activation and after changes. Empty profile fields inherit
Orca defaults. The installed Orca CLI requires a model when passing effort.

Orca 1.4.316 requires a kebab-case status item ID, so triad-mode invokes
triad.mode.cycle. Its launch hook rejects ORCA_* environment additions.
The worker supplies TRIAD_WF_MODE and TRIAD_WF_WORKSPACE instead. The CLI
reads those aliases and also accepts ORCA_WF_MODE and ORCA_WF_WORKSPACE.

The launch event has no inputKind. Duo refuses Codex when the command contains
a workflow or orchestration marker or the environment has a TRIAD_WF tag.
Untagged interactive launches remain available. The prompt hook checks tagged
orchestration inputs. READ-ONLY is a prompt policy, not filesystem isolation.

## Develop

Run from the repository root using Node 26 and the Orca CLI.

```sh
npm test
orca plugin validate ./plugin --json
orca plugin check ./plugin --json
node ./cli/bin/orca-wf.mjs --help
```

The tests use temporary homes under their own test directories and mock workers.
No live orchestration session is required.
