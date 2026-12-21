---
name: tokless-shared
description: Inspect unfamiliar directories, locate symbols and scope large code reads across AGY, Codex and DSH.
---

Shared at ~/.agents/skills/tokless-shared/. Before reading unfamiliar code or
any code file over 200 lines, AGY, Codex and DSH first run one of:

- `tokless skeleton <path> --depth 2` for a map.
- `tokless slice <path>#<symbol> -n` for a focused definition.

Quote the entire path or path#symbol in PowerShell. Use tokless.cmd where
needed. Read only relevant returned line ranges. Refresh slices after edits.
If unavailable or unsupported, use targeted search and bounded reads.
Keep shell output concise and cite locations instead of dumping entire files.
