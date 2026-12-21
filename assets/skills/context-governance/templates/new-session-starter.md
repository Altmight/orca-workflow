> **建议标题**：`<项目名称>｜<核心目标>｜<阶段/交付物>`
> **状态边界声明**：本启动提示词仅传递最小上下文（或指向权威 Checkpoint），**不继承旧会话的任何代码修改、Git 提交或高风险操作授权**；执行任何写操作前请先核实当前代码状态并与我确认授权范围。

## 目标与范围（Must Transfer）
- **核心目标**：<一句话明确本新窗口要交付什么>
- **项目 / 路径**：`<workspace-or-repo-path-or-none>`
- **权威状态入口（仅续办）**：先读取 `<checkpoint_path>`，执行 `Resume & Verify` 清单，核对工作目录、`git status`、HEAD、`orca-wf status --full` 与 `orca orchestration worker-list`，再确认本轮授权。

## 可选参考（Optional Context）
- `<按需阅读的路径，或 无>`

## 明确排除（Must Exclude）
- 忽略旧窗口中与本目标无关的历史讨论、已关闭任务报错及未验证假设。

## 第一步请求
<具体、可执行的首步指令>
