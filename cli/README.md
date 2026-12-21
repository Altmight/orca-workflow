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
orca-wf status --full --json
```

Wait for the developer before dispatching review. Use the returned review ID
and the independent reviewer's actual verdict with review-result. A passing
team review is checked against the worktree again at accept. Before rework,
settle every linked review or use `orca-wf stop <review-id>` to confirm its
exit. A third rework request opens a human gate. Duo uses dsh and forbids
nested delegation.

A non-Git developer holds a path lease in state.json until acceptance or a
verified stop. Concurrent state changes fail fast on state.json.lock. A lock
file holds its writer's PID. After an interrupted process, verify its exit and
check Orca for any unrecorded launches before manually clearing an orphan lock.

Stopping a worker requires `worker-show` to report `liveness: exited`.
A bare `stopped` status, missing evidence or contradictory results freeze the
task and workspace while retaining the lease. While a workspace is frozen,
use an absolute path selector for other worktrees if their names cannot be
resolved locally.
If stop cannot be verified, inspect the worker first. Use unfreeze with a
reason after reconciling it. This resumes tracking the task and preserves
its lease until accepted or stopped. An unknown launch with no dispatch ID
is retired by explicit unfreeze. Checkpoint refuses active or frozen work.
