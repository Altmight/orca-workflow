# Selective Context Transfer, Checkpoint Rollover & Orca Chats

## 1. Three-List Selective Context Transfer

Never dump the full conversation transcript into a new window. Curate transfer material strictly into three buckets:

| Bucket | What Belongs Here | Rules |
| :--- | :--- | :--- |
| **Must Transfer** | Minimal essential context required on Turn 1 | • **Independent new task**: core objective, target repo/path, explicit boundaries.<br>• **Unfinished work rollover**: point **only** to the canonical main-worktree `Session Checkpoint` path and require its full `Resume & Verify` checklist—**never copy decisions or `Do Not Repeat` into a second static snapshot that can drift stale**. |
| **Optional Context** | Helpful non-blocking references | File or doc paths to inspect on demand (paths only, no full file dumps). |
| **Must Exclude** | Pollution and unsafe authority leakage | 1. Prior session's code-write, Git, or high-risk execution authority (never inherited);<br>2. Closed/obsolete task logs and resolved error traces;<br>3. Unverified `[REPORTED]` or `[ASSUMED]` claims dressed up as facts or instructions;<br>4. Unrelated module or queue implementation details. |

## 2. Hardened Checkpoint Rollover Preconditions (Priority 1A)

When handing off unfinished project work to a future/new session:
1. Compare `orca-wf status --full --workspace <abs>` with `orca orchestration worker-list` and reconcile linked reviews, pending results and leases.
2. With active, frozen or unverified workers, block rollover. Report unresolved ownership. For a requested stop require confirmed exit before takeover. Never clear a freeze by starting another chat.
3. Only the coordinator in the main worktree writes a Session Checkpoint via `orca-wf checkpoint --cwd <abs> --summary <state> --next <checklist>`. Include decisions, exclusions and Do Not Repeat once. Reference the returned path only after success.
4. **Resume & Verify** means read that file, confirm cwd, `git status`, HEAD, changed paths, task status, worker liveness and outstanding checks. Reconfirm scope and authority before edits.

## 3. Bot chat consent

Use `orca bot chats --bot <name>` to identify the correct bot and chat when authorized. Chat summaries may be private. Keep lead and scholar memory separate.
- **Default mode**: Recommendation only (**0 write calls**).
- Require explicit approval for a new idle chat. Keep it blank.
- Require separate execution consent before submitting a starter or starting work.
- Verify the bot, workspace and returned chat ID. Never infer IDs from titles.
- Only open an existing chat on request. Listing chats does not switch focus.
- Require approval for rename. If unsupported, suggest a title for manual use.
- Never delete a chat.
- Respect sandbox restrictions and report blocked actions.
- Report only verified results. Offer manual steps if creation or opening is unavailable.
