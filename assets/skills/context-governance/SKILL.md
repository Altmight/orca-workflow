---
name: context-governance
description: Route Orca bot sessions using five dimensions of context fit, anti-nagging cooldowns, selective transfer, naming and Session Checkpoint rollover.
---

# context-governance: 会话边界与上下文自治管理手册

AGY、Codex 与 DSH 共用本技能判断话题归属和上下文裁剪。AGY 协调者通过 `orca-wf` 管理任务、文件所有权与 Worktree 隔离。

> **按需加载原则**：以下 `references/` 与 `templates/` 按需读取，避免空耗上下文。

| 场景 | 按需读取文档 | 对应模板 |
| :--- | :--- | :--- |
| 识别当前意图、五分类话题与五维 Context Fit 评估 | `references/context-classification.md` | — |
| 4 级优先级路由、反打扰与目标级 Cooldown 生命周期 | `references/session-boundary.md` | `templates/session-routing.md` |
| 上下文纯净度评估与轮数/长度辅助信号判据 | `references/context-budget.md` | — |
| `[项目名称]｜[核心目标]｜[阶段/交付物]` 命名与重命名建议 | `references/session-naming.md` | — |
| 三类裁剪清单、Checkpoint Rollover 与 Orca 会话权限 | `references/context-transfer.md` | `templates/new-session-starter.md` |

---

## 1. 核心原则与双 Skill 分工红线

1. **复用既有交接机制**：`templates/session-routing.md` 与 `templates/new-session-starter.md` 仅为面向用户的轻量卡片与可复制提示词（不含 `schema_version` / `protocol:` 头）。延续未完成工作时直接复用 `orca-triad-workflow` 的 **`Session Checkpoint`**（状态可继承，执行写权限绝不自动继承）。
2. **绝不因切窗绕过硬隔离**：对话窗口选择不能替代 Git Worktree 隔离。只有**同 Worktree 且 Ownership 重叠**、**旧 Worker 未确认终止而准备同 Worktree 接管**，或**无法证明隔离安全**时才触发 Priority 0 硬阻塞；不同 Worktree 且文件所有权不重叠的任务交由 `orca-triad-workflow` 正常规划。
3. **克制反打扰**：`CONTINUE` 保持完全静默；`ASK_USER` 控制在 ≤ 4 行；`RECOMMEND_NEW_SESSION` 最多输出 1 张短卡 + 1 份可复制启动词。

---

## 2. 六大能力与 4 级优先级决策速查

按 **Priority 0 → 1 → 2 → 3** 自上而下首次命中即定案（详细判据见 `references/context-classification.md` 与 `references/session-boundary.md`）：

- **Priority 0（硬隔离阻塞）**：同 Worktree 且 Ownership 重叠 / 旧 Worker 未确认终止拟同 Worktree 接管 / 无法证明隔离安全 → 交由 `orca-triad-workflow` 的 `Escalation` 或阻塞处理。
- **Priority 1A（显式暂停 / Checkpoint Rollover）**：先用 `orca-wf status --full`、`orca orchestration worker-list` 对账。活动、冻结或退出不明时停止交接。主工作区负责人执行 `orca-wf checkpoint --cwd <abs> --summary <状态> --next <核验清单>` 后，仅引用返回路径，要求新会话先 `Resume & Verify`。
- **Priority 1B（显式用户否决）**：用户明确要求留在当前窗口 → `CONTINUE` 并绑定目标级 Cooldown（仅当前会话有效；用户要求重评、目标完成/放弃或实质目标变化时解除；全新 `NEW_PROJECT` 自动重评）。
- **Priority 1C（显式授权新窗口）**：核对目标 Bot。创建空白窗口和立即发送启动词分别授权，操作不可用时提供手动步骤。
- **Priority 2A / 2B / 2C（五维 Context Fit 常规路由，定性序 `HIGH > MEDIUM > LOW`）**：
  - `CONTINUE`：短暂偏题（`Pollution == LOW`），或同项目直接/相关子任务且 `Goal >= MEDIUM AND Project >= MEDIUM` 且无独立新交付物；
  - `RECOMMEND_NEW_SESSION`：`INDEPENDENT_TASK` / `NEW_PROJECT` 且 `Dependency == LOW` 且 `(Project == LOW OR (Goal == LOW AND (Pollution == HIGH OR Cognitive == HIGH)))`；
  - `ASK_USER`：`Project == HIGH` 且 `Dependency >= MEDIUM` 且具独立交付物或显著角色/污染分离。
- **Priority 3（默认兜底）**：未命中组合一律静默 `CONTINUE`。

---

## 3. Orca 会话与分步授权

1. 经授权查看 `orca bot chats --bot <name>` 的真实会话 ID，默认只推荐，禁止删除。
2. 创建、改名、打开和发送分别尊重用户授权。仅创建时保持空闲。
3. 查不到会话或操作受限时说明原因，提供可复制启动词。
4. 只报告已核实的结果，不声称已切换焦点。
