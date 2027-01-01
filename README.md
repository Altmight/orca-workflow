# Orca Triad Workflow

在 Orca 中分派任务、限定写入范围、让独立会话审阅结果。可以只用侧栏插件，也可以只用独立 CLI。两者共用本机的模式、角色偏好和任务状态。

## 快速开始

准备 Git（下文的回退命令需要 2.23 或更高版本）和 Node.js。内置 JavaScript CLI 支持 **Node 22、24、26**，源码 CLI、bootstrap 启动脚本和仓库测试需要 **Node ≥ 26**。安装插件需要 [Orca Desktop ≥ 1.4.300](plugin/orca-plugin.json) 及其 CLI。只查看 CLI 帮助和新环境的空状态无需启动 Orca。

在 Windows PowerShell 或 macOS / Linux 的 Bash、Zsh 中执行。保留克隆目录，后续安装和更新都从这里进行。没有外部 npm 运行时依赖，无需 `npm install`。

```sh
git clone https://github.com/Altmight/orca-workflow.git
cd orca-workflow
node --version
git rev-parse HEAD
```

记录提交号，核对来源和代码后，再选择下列任一路线。两条路线都不需要 bootstrap、Bot、Zotero、全局安装或指定模型。

### 独立 CLI

克隆后即可运行。下列命令不会派工或安装插件。Linux 用户若已有任务或准备派工，请先在终端执行 `export ORCA_CLI_COMMAND="${ORCA_CLI_COMMAND:-orca-ide}"`，避免调用同名屏幕阅读器。

```sh
node ./plugin/bundled/cli/bin/orca-wf.mjs --help
node ./plugin/bundled/cli/bin/orca-wf.mjs status --workspace "$PWD" --json
```

应看到帮助和包含 `mode`、`active` 的 JSON。新环境没有活动任务是正常的。已有任务时，`status` 可能查询 Orca 并更新本地任务状态。下文的 `orca-wf` 是上述 Node 命令的简写。要跨目录使用，在克隆目录先保存入口路径。

- PowerShell 执行 `$TRIAD_CLI = "$PWD/plugin/bundled/cli/bin/orca-wf.mjs"`。
- Bash / Zsh 执行 `TRIAD_CLI="$PWD/plugin/bundled/cli/bin/orca-wf.mjs"`。

在同一终端切到目标项目后，用 `node "$TRIAD_CLI" mode show --workspace "$PWD" --json` 查看生效模式。独立 CLI 不提供侧栏或插件钩子。

### 安装侧栏插件

启动本机 Orca Desktop。插件清单位于 `plugin/`，请安装这个子目录。Windows PowerShell 和 macOS 使用以下命令。

```sh
orca --version
orca plugin inspect ./plugin --json
orca plugin install "$PWD/plugin" --environment local
```

Linux 请使用 Orca IDE 的 CLI。以下命令保留 Orca 终端提供的路径，在普通终端默认使用 `orca-ide`。

```sh
export ORCA_CLI_COMMAND="${ORCA_CLI_COMMAND:-orca-ide}"
"$ORCA_CLI_COMMAND" --version
"$ORCA_CLI_COMMAND" plugin inspect ./plugin --json
"$ORCA_CLI_COMMAND" plugin install "$PWD/plugin" --environment local
```

首次安装通常返回 `approval_required`（退出码 3）。先核对本机目标、来源目录、版本、文件指纹和[五项权限](#权限与本地数据)。这是能运行本机代码的 `trusted-worker`。确认信任后，按 Orca 提示执行本次带 `--approve` 的完整命令，保持 `--environment local`。文件变动或批准过期时重新检查。不要把 inspect 的 `contentHash` 当作批准参数。

用 `orca plugin list --environment local` 确认 `local.triad-workflow` 已启用。Linux 在此及下文用 `"$ORCA_CLI_COMMAND"` 代替命令开头的 `orca`。聚焦工作区，打开右侧栏 **Triad Collaboration → 分工与状态**。普通工作区默认 `OFF`，`lead` 和 `scholar` 默认 `TEAM`。插件自带 CLI，安装后不会在终端创建 `orca-wf` 命令。

### 准备派工

在目标项目的 Orca 协调会话中用 `orca status --environment local` 确认连接，用 `orca agent installed --environment local` 核对已安装的代理，再登录要使用的代理。默认 TEAM 使用 Antigravity、Codex 和 DSH。可在[当前工作区配置角色](#配置模式和角色)，让模型跟随默认。DSH 路由按需配置账户或凭据，切勿把密钥写入仓库或任务描述。

[常见问题](#常见问题) · [升级、回滚和卸载](#更新与卸载) · [可选的本机配置](#可选的本机配置) · [CLI 手册](cli/README.md) · [插件说明](plugin/README.md)

## 五个角色如何配合

下表是 **TEAM** 预设。五个角色可以共用三种引擎，Dev 与 Review 各用独立会话。

| 角色 | 负责什么 | 默认引擎与模型 | 自动切换引擎 |
| --- | --- | --- | --- |
| Leader / Planner `leader` | 拆分任务、指定写入范围、决定返工与验收 | Antigravity（AGY）默认模型 | 无 |
| Dev `dev` | 实现、运行验证、提交工作摘要 | Codex 默认模型 | 无 |
| Review `review` | 只读核对需求、越界修改和回归风险 | Codex 默认模型 | 无 |
| Research `research` | 只读查找实现、测试和证据 | DeepSeek Harness（DSH）默认模型 | 无 |
| Lightweight Helper `helper` | 批量检索，或在 Dev 授权的子路径内编辑 | DSH Flash（`deepseek-flash`） | Codex `gpt-6-luna` → `gpt-6.2-sol` → 目录默认模型 |

只有 **Helper** 在启动前明确判定 DSH 不可用时，才按上表顺序从 Codex 模型目录选一个可用模型。回退不改保存的偏好。启动结果不明或会话已经运行时，不会再启动第二个代理接手。

### TEAM 协作层级

```mermaid
flowchart TD
    leader["L0 Leader (AGY)"]
    leader --> research["L1 Research (RO)"]
    leader --> dev["L1 Dev (RW)"]
    leader --> review["L1 Review (RO · helper-readonly)"]
    dev --> sub["L2 Sub-Research (RO · depth=1)"]
    dev --> writer["L2 Lightweight Helper (RO / serialized subpath RW · depth=1)"]
    review --> reader["L2 Lightweight Helper (RO · depth=1 · zero-context per-review reuse)"]
    writer --- flash["DSH Flash"]
    reader --- flash
    flash -. 启动前确认不可用 .-> codex["Codex (gpt-6-luna → gpt-6.2-sol)"]
```

`RO` 表示只读，`RW` 表示在授权路径内写入。Dev 同时只能有一个可写 Helper。Review 每轮从空上下文开始，只在该轮内复用自己的只读 Helper。`d=1` 表示子任务不能继续委派。

侧栏「分工与状态」始终展开一棵**协作层级蓝图**，按生效模式、委派策略和角色分配裁剪。各分支标注「运行中」「待处理」或「待核实」，数字表示并行数量。开发和审阅的助手分开统计。展开「模型与分工详情」可核对分配、派发和运行模型，以及回退情况。

侧栏按派发和终端身份核实活动。已请求停止的派发显示「待处理」，确认结束后移出运行数。未关联角色的进程单列，已结束或被替代的派发提示核对。即使解冻后本地任务又是 `active`，也不会仅凭该状态点亮分支。刷新不会结算任务、释放写锁或解冻。

安装 CLI 后，可在项目根目录运行以下命令。每个父节点最多展开六个子项，`+N 已完成` 汇总历史任务，`+N 更多` 表示还有未展开的任务。

```sh
orca-wf status --tree --workspace "$PWD"
orca-wf status --tree --json --bot lead
```

加上 `--tree` 时，JSON 会在原有字段之外返回 `hierarchy` 和 `treeText`。按目录查询包含重叠路径，按 Bot 查询包含该 Bot 跨项目派发的任务。省略 `--tree` 时沿用原有摘要和筛选规则。

## 配置模式和角色

在 **Triad Collaboration → 角色分工与模型** 选择「当前工作区」或「全局默认」，再选择协作预设。

| 预设 | 行为 |
| --- | --- |
| TEAM | 完整流程。Dev 默认可按需委派，启动开发前必须指定独立审阅者。 |
| DUO | AGY 规划，DSH 开发和调研，关闭独立审阅并禁止下级委派。 |
| OFF | 停止新派工，保留角色偏好。 |
| CUSTOM | 自行分配五个角色并选择调研委派策略。CLI 根据组合执行 TEAM 或 DUO 规则。 |

在五张角色卡分别选代理和模型。模型支持时还可选思考深度（effort）。例如，在「轻量执行协作者」卡选择 DSH 并让模型跟随默认，即优先使用 Flash。用「刷新模型」重新获取目录，用「跟随默认」清除对应覆盖。切换代理会清空该角色原有模型选择。点「保存当前工作区覆盖」或「保存全局默认」，回到「分工与状态」检查。需要撤销本地覆盖时选「恢复继承全局默认」。

指定模型但未设置 effort，或以默认设置启动 `antigravity`（模型与 effort 均未指定）时，CLI 会先探测并预热模型目录：对裸 `antigravity` 自动锁定默认模型并显式传入安全默认 effort（依次优先 `high`、`medium`、`low`，保留显式指定且受支持的 `xhigh`），任务记录为 `effortSource: "model-default"`。目录不可用、返回空列表或默认模型无可选档位时优雅降级并省略对应参数；Codex/DSH 默认模型行为保持不变。

**AGY 内部子代理** 在「当前工作区」和「全局默认」中均可修改，OFF 时也生效。默认「禁止」拦截 `invoke_subagent`、`define_subagent`、`run_workflow` 和 `swarm`，仅放行 `invoke_subagent` 调用 `image-generator`，定义同名代理仍受限。「每次询问确认」需逐次获得所有者批准，「允许调用」放行原生委派。修改子代理的操作和 `send_message` 也受该策略约束，子代理回复根会话时可直接发送。

已启用的新版 `triad-local-guard` 每次调用都会读取配置，保存后立即生效，无需重启 Bot。可用 `node scripts/doctor.mjs --json` 核对守卫是否启用及三个文件的 SHA-256。工作区或 Bot 覆盖优先于全局默认。可单独修改策略，用 `mode show --json` 查看 `collaboration.internalSubagents`。

```sh
orca-wf mode set --global --internal-subagents deny
orca-wf mode set --bot lead --internal-subagents ask
orca-wf mode set --workspace "$PWD" --internal-subagents deny
```

CLI 的 `mode set` 可指定 `team`、`duo`、`off`。**CUSTOM 在侧栏设置**。下例把当前目录的绝对路径作为工作区，请在目标项目根目录执行。`"$PWD"` 在 PowerShell、Bash 和 Zsh 中均可使用。

```sh
orca-wf mode set team --workspace "$PWD"
orca-wf mode show --workspace "$PWD" --json
orca-wf models --agent codex --workspace "$PWD" --json
```

若要按 Bot 跨项目设置，请单独选择 `--bot lead` 或 `--bot scholar`。**同一条命令不能混用 `--bot` 与 `--workspace`**。

```sh
orca-wf mode set team --bot lead
orca-wf mode show --bot lead --json
```

`mode show --json` 可核对 `scope`、`collaborationSource` 和 `collaboration.roles`。在侧栏明确标出本机 Bot 的工作区内，保存领袖变更或恢复继承导致领袖设置变化时，会同步该 Bot 的默认代理、模型和思考深度。全局配置、普通工作区、其他角色编辑和刷新不会触发同步。新聊天和自动化使用新默认值。支持联动的已有聊天在下一轮生效，手动选择保留。

预览和写入前都会复核工作区 ID、路径映射和 Bot 主目录。同一主目录下的子目录（如 `.orca/bots/lead/notes`）共用一份覆盖，可一起重置。即使 Orca 只列出一个主目录，已存配置或旧模式里另一个主目录也会触发「工作区身份冲突」。此时侧栏隐藏当前活动，暂停本地保存、重置和 Bot 同步，仍可编辑全局配置。

Triad 和 Orca 分开保存，遇到超时或结果未确认时，请先核对 Bot 再重试。Orca 可能只允许回读代理，模型与深度请在 Orca 中核实。`orca-wf sync-orca --bot lead` 预览代理差异，详见[插件说明](plugin/README.md)。

## 跑通第一个 TEAM 任务

在 Orca 中打开本仓库的干净练习工作树，从该工作树根目录的 **Leader 协调会话**开始。示例新增 `docs/triad-demo.md`，会真实派工和写文件。请先确认文件不存在。再次练习请统一更换 `demo-facts` 和 `demo-doc` 两个任务 ID。**分阶段执行，等待上一步的代理返回后再继续。**

### 1. Leader 分派只读调研

```sh
orca-wf mode set team --workspace "$PWD"
orca-wf dispatch research --cwd "$PWD" --task demo-facts --goal "从 package.json 核对两个测试命令及检查范围，返回文件行号" --json
```

收到调研回复后，同步本地状态并核对证据。`sync` 不会等待正在运行的调研结束。

```sh
orca-wf sync --workspace "$PWD" --json
orca-wf status --workspace "$PWD" --full --json
```

### 2. Leader 指定开发范围和验证命令

```sh
orca-wf dispatch dev --cwd "$PWD" --task demo-doc --goal "仅新增 docs/triad-demo.md，分别说明 npm test 与 npm run test:plugin 的用途，不提交" --writable docs --verify-cmd "npm run check:plugin-cli" --delegation auto --json
```

这里允许 Dev 改动 `docs/`，实际目标只有一个文件。验证命令会在工作树中执行，请只使用可信命令。此处检查 CLI 是否同步，文档内容由审阅者核对。

修复缺陷时，给出最小复现、预期和实际行为、测试位置及修复前后的退出码。已运行同一条验证命令且失败时，可用 `--before-exit 1` 记录实际退出码为 1 的结果。无法复现就说明原因。高风险改动加 `--high-risk`，让开发者和审阅者核对调用方、数据格式及打包产物，区分已验证的范围与剩余风险。

### 3. Dev 可选用轻量 Helper

以下命令仅由**仍在执行的 Dev** 按需运行。`--parent-task` 使用工作流任务 ID。需要只读检索时可运行以下命令。

```sh
orca-wf dispatch sub-helper --parent-task demo-doc --readonly --goal "列出 package.json 中两个测试脚本的行号" --wait --json
```

若决定让 Helper 起草文档，在 Dev 自己写入前执行以下命令，等待它完成并检查结果。一次只允许一个写入 Helper。路径相对于工作树根目录，必须在父任务的 `--writable` 范围内。

```sh
orca-wf dispatch sub-helper --parent-task demo-doc --writable docs/triad-demo.md --goal "起草 docs/triad-demo.md，说明两个测试命令的用途" --wait --json
```

持锁期间暂停其他编辑。若等待超时，用返回的 Helper 任务 ID 执行 `orca-wf settle <helperTaskId> --json`，核对 `changedPaths`、`outOfScopePaths` 及实际差异后再继续。

### 4. Leader 发起独立审阅并验收

等 Dev 和 Helper 都结束，检查工作树和结果，再派发审阅。CLI 核对写入范围并运行配置的验证命令。

```sh
orca-wf dispatch review --dev-task demo-doc --delegation helper-readonly --criteria "确认只新增 docs/triad-demo.md，两条测试说明与 package.json 一致" --json
```

默认的 `helper-readonly` 允许审阅者用**本次 Review 自己的任务 ID** 复用一个只读 Helper。审阅者须独立复核关键结论，按派工提示返回 `ORCA_WF_REVIEW_JSON`。若不允许任何下级委派，改用 `--delegation forbidden`。

等审阅者结束后，把 **Dev ID** 传给 `finish`。

```sh
orca-wf finish demo-doc --json
```

最终审阅消息必须完整。JSON 键重复、工具输出与正文冲突、生成被截断或报错时，即使看见 `pass` 也不能验收。确认 `action` 为 `accepted`。只有检查通过、最新审阅为 `pass` 且快照仍一致时才验收。验收只更新工作流状态，不会替你提交或推送 Git 变更。

### 5. 按结果选择下一步

- **想逐阶段自动推进**时，可用 `orca-wf advance demo-doc --wait --json` 代替上面的手动审阅与验收。每次只推进一个阶段。看到 `review_dispatched` 后再运行一次等待审阅并处理结论。不要重复派审。
- **想无人值守跑完整个开发→审阅→返工→验收闭环**时，运行 `orca-wf autopilot demo-doc --max-rounds 6 --fallback-agent antigravity --review-fallback-agent antigravity --json`。它在单进程内轮询，按需执行预审阅门禁、独立只读审阅、返工（支持 `rework --agent <id>` 切代理且不泄漏旧代理模型 ID），并在确认退出后对 `usageLimitReached`、`notSignedIn` 或耗尽的 `startFailed` 执行单次无震荡回退。默认遇到 2/2 返工门禁会停下返回 `gate_required`，只有显式传入 `--auto-authorize` 才自动审批继续；绝不绕过 `writable_violation`、阻塞审阅或用户取消的 worker。
- **审阅失败**时，根据实际反馈返工，例如 `orca-wf rework demo-doc --feedback "补充插件测试的检查范围" --json`（可加 `--agent antigravity|codex|dsh` 切换开发代理）。若重开会话时输入未送达且终端释放前后双读确认无残留，CLI 会自动预热目录（Antigravity）并单次回退到全新会话启动，记录 `reopen-start-failed-fallback`；清理不明或存在矛盾时仍冻结。返工后重新独立审阅。若结果为 `blocked`，先解决阻塞原因。
- **Dev 崩溃或传输中断**时，先按下文核实退出状态，符合条件再运行 `orca-wf resume demo-doc --json`。用户已取消的任务禁止重启。即使 `orca-wf stop` 收到 `alreadySettled: true`，仍需核实工作树、进程退出、终端释放、后继派发与子任务。未审改动、待处理审阅或归属不明时保留写锁。目录缺失、Item 关闭均不会自动解锁。详见[恢复流程](cli/README.md#recover-a-worker-or-reservation)。

更多示例见 [CLI 手册](cli/README.md)，包括[任务模板与依赖](cli/README.md#task-recipes-and-dependencies)、[返工授权](cli/README.md#rework-and-authorization)和[审阅结果格式](cli/README.md#finish-a-team-review)。

## 长任务与匿名交接

先用 `orca bot item list --link <ref>` 查重。调研和开发派工带上已有的 `--item <n>`，沿用同一 Item 跟踪审阅、返工、重试和结果。遇到 `repeated_failure` 时，核对未变化的快照和失败证据，给出新反馈后再返工。已有审阅在运行时，先等它完成或确认停止。

scholar 只将共享工程问题交给 lead，学术判断留在 scholar。双方按[匿名交接模板](assets/skills/orca-triad-workflow/SKILL.md#bot-collaboration)用合成数据复现，执行 `orca-wf handoff check --file brief.json` 并人工检查实际内容。lead 用 `orca-wf handoff result --item <n> --file result.json` 核对验证结果、变更范围和剩余风险，再回填原 Item 并回复原消息。命令只做本地检查，不发信。

## 权限与本地数据

[清单](plugin/orca-plugin.json) 只声明以下五项 Orca 权限。

| 权限 | 用途 |
| --- | --- |
| `storage:own` | 读写插件自己的存储 |
| `settings:own` | 访问插件自己的设置 |
| `workspace:read` | 读取聚焦工作区和路径信息 |
| `agent:read` | 读取代理信息和活动状态 |
| `notifications:show` | 显示通知 |

插件是 `trusted-worker`。`agent.launch.before` 和 `agent.prompt.before` 钩子检查带工作流标记的启动与提示，拒绝冲突的审阅权限。两个钩子的 `onError` 均为 `pass`。只读约束和快照检查无法替代宿主的文件系统隔离，请只安装可信代码。

Helper 委派深度限一层。Dev 或 Review 可以调用 Helper，Helper 自身禁止再派工。Review 仅可只读，默认每个父任务最多 6 次只读请求（含追问）、3 次写入启动，写入仅限获准委派的 Dev。详见 [Helper 限制](cli/README.md#lightweight-helpers)。

工作流的配置 `runtime-config.json`、任务状态 `state.json` 和备份默认保存在本机 `~/.orca-workflow/`。将此目录放在被审阅仓库之外。模型请求和任务内容仍会交给所选代理处理，配置、日志和备份都可能包含私密信息。插件宿主[可能过滤终端环境变量](docs/ROADMAP.md)，自定义 `ORCA_WF_HOME` 后请核实插件和 CLI 是否仍指向同一目录。其他路径覆盖见 [paths.mjs](scripts/lib/paths.mjs)。

## 更新与卸载

### 更新或退回旧版

先结束相关任务，备份本地偏好和重要数据。在原克隆目录逐条执行，遇错即停。若第一条有输出，先另存或处理自己的改动。记录第二条打印的旧提交号，确认当前分支是跟踪 `origin/main` 的 `main`。

```sh
git status --short
git rev-parse HEAD
git branch -vv
```

确认后运行 `git pull --ff-only`。若分支已分叉，请停下核对本地提交。核对新提交和文件差异，确认可信后重跑快速开始中的 CLI 验证。独立 CLI 直接使用当前目录的代码。装过插件的用户还需重新检查并更新本机副本。

```sh
orca plugin inspect ./plugin --json
orca plugin update local.triad-workflow --environment local
orca plugin list --environment local
```

同来源且没有扩大访问范围的更新可能沿用批准。若要求重新授权，先核对变更。不要为更新插件重跑 bootstrap。

要回退代码，在干净的原克隆目录执行 `git switch --detach <旧提交号>`，将占位符换成记录的提交号。重复 CLI 验证，已安装插件时也重复上面三条命令。回到新版用 `git switch main` 并再次验证和更新。切换代码不会恢复偏好或任务数据。

### 卸载

仅使用独立 CLI 时，关闭当前终端即可停用临时变量。确认克隆目录没有待保留的修改，也没有插件更新或启动脚本依赖它，再自行移走。使用插件时，先备份需要的数据。以下命令会删除该插件的文件、批准和 Orca 管理的插件数据。

```sh
orca plugin uninstall local.triad-workflow --environment local
orca plugin list --environment local
```

插件卸载会保留独立的 `~/.orca-workflow/` 数据、外部技能和 Bot 文件。做过本机迁移的用户请先看[如何恢复本机配置](#恢复本机配置)。

## 常见问题

| 症状 | 处理方式 |
| --- | --- |
| `orca` 找不到或连接失败 | 确认 Orca Desktop 已启动并使用同一台机器的 IDE CLI。Linux 检查 `ORCA_CLI_COMMAND`。在安装时要传入 Orca 主机可读的绝对目录。 |
| 提示清单无效或批准失效 | 从仓库根目录运行 `orca plugin validate ./plugin --json`，核对 Orca 版本、插件子目录和文件变化，再重新 inspect。 |
| 源码启动时报 TypeScript 错误 | 检查 `node --version`。使用 Node ≥ 26，或按快速开始改用已随仓库分发的 JavaScript 入口。 |
| DSH 缺少密钥 | 核对所选路由和 Orca 进程可见的凭据。只有 DSH Helper 在启动前明确不可用时才自动回退到 Codex。普通 Research 或 DUO Dev 需要修复凭据，或在 CUSTOM 重新分配代理。 |
| 显示的模式与预期不同 | 分开使用 `--workspace "$PWD"` 和 `--bot lead` 查询 `mode show --json`。检查生效范围和覆盖来源，必要时在侧栏恢复继承。 |
| 侧栏提示「工作区身份冲突」 | 核对工作区 ID、实际目录和 Bot 映射，重新聚焦后刷新。冲突期间只显示全局默认，隐藏工作区活动，暂停本地保存、重置和 Bot 同步。 |
| 已保存的模型不支持某个 effort | 派工会尝试较低的可用档位或模型默认值。显式传入不支持的 `--effort` 会报错。用 `orca-wf models` 查询可选项。模型本身已下架时请重新选择。 |
| PowerShell 找不到命令或路径被拆开 | 检查 `PATH`，可直接用 `orca-wf.cmd`。含空格的路径加双引号，长目标可用 `--goal-file` 指向 UTF-8 文件。若侧栏找不到 Node，请检查桌面应用可见的 `PATH` 和 Node 安装位置。 |
| 代理崩溃或连接中断 | 运行 `orca-wf status --full --json`，用其中的 `dispatchId` 查询 `orca orchestration worker-show --dispatch <dispatchId> --json`。核对工作树、变更和写入归属。对已确认退出且失败或仅有退出证据的活跃 Dev、Research、Sub-research、Review 任务使用 `orca-wf resume <task-id>`。恢复必须沿用原生任务 ID，并返回新的派发 ID。Sub-research 的父 Dev 必须活跃且未冻结。审阅快照变更后，先停止旧审阅再重新派审。仍在运行、用户取消或退出不明时不要重启。冻结任务先按[恢复指南](cli/README.md#recover-a-worker-or-reservation)核查。 |
| `dispatch_input` 阶段出现 `startFailed` | CLI 最多自动重试两次。Antigravity 在验证结束后、首次启动前及每次重试前预热当前工作区模型目录，单次最多 8 秒。每次释放残留终端前都会核对预约、工作树和派发归属。释放须有明确回执，再由 `worker-show` 确认同一终端已释放、已退出且没有输入送达或执行记录。三次启动均失败且清理确认后，CLI 记录 `start-failed-clean` 并撤销本次预约。只有首次派工失败才释放新建的写锁。证据矛盾或不明时保留归属并冻结。 |

## 可选的本机配置

### 同步技能、守卫和 Bot 模板

仅在需要这些组件时使用 Node ≥ 26 和 Orca CLI。此步骤会改动多个用户目录。首次运行和每次重跑都先预览，逐一检查 `bin`、`sync`、`souls` 和 `staged`，另存同名文件的本地定制。

```sh
node scripts/bootstrap.mjs --dry-run
```

确认可以覆盖后才执行 `node scripts/bootstrap.mjs --apply`。它不会安装或批准插件，也不会修改 shell 配置。

bootstrap 的 `--apply` 调用 Orca 校验插件，在首次写入各目标前把原状保存在 `~/.orca-workflow/before-bootstrap/`。开发用的 `orca plugin types` 会改变插件目录内容和指纹，请在[开发副本](plugin/README.md#develop)中单独运行。bootstrap 只同步以下内容。

- 在 `~/.orca-workflow/bin/` 生成指向**当前仓库源码**的 `orca-wf` 启动脚本。Windows 文件名为 `orca-wf.cmd`。请保留仓库位置。
- 把 `orca-triad-workflow`、`context-governance`、`tokless-shared` 同步到 `~/.agents/skills/`，把 `triad-local-guard` 放到 `~/.gemini/config/plugins/`。启用守卫见下方可选迁移。
- 写入 [lead 指令](assets/bots/lead/SOUL.md)，暂存 [scholar 模板](assets/bots/scholar/SOUL.md) 到 `~/.orca-workflow/templates/scholar/SOUL.md`。若 `~/.orca/bots/scholar/` 已存在，也更新其 `SOUL.md`。保留 `MEMORY.md`，不会自动创建 Bot。需要 scholar 时，在 Bot 聊天中按输出 `next` 提议创建，确认后重跑 bootstrap。

将启动脚本目录加入当前终端的 `PATH`。长期使用可把对应设置写入自己的 shell 配置，并确保执行任务的 Orca 会话也能访问它。

**Windows PowerShell**

```powershell
$env:Path = "$HOME\.orca-workflow\bin;$env:Path"
orca-wf --help
```

**macOS / Linux**

```sh
export PATH="$HOME/.orca-workflow/bin:$PATH"
orca-wf --help
```

### 可选 · 启用 AGY 守卫并迁移旧配置

仅在完成 bootstrap 且需要切换本机配置时运行 [cutover](scripts/cutover.mjs)。先停止相关任务并关闭配置编辑器。下例**保留全局 Zotero**。逐项检查预览的 `archive` 和 `update`，确认后再应用并记下输出的 `backup` 路径。

```sh
node scripts/cutover.mjs --dry-run --keep-global-zotero
```

确认后执行 `node scripts/cutover.mjs --apply --keep-global-zotero`。

- 有改动时，脚本在 `~/.orca-workflow/backups/` 建立带时间戳的快照，纳入 bootstrap 保存的原件。它启用 AGY 的 `triad-local-guard`，停用并归档旧插件 `dsh-cop`、`codex-orchestrator`、`dsh-routing`，归档旧技能 `cop`、`cop-dsh`、`cop-off`、`cop-team`、`dsh-direct`。它还停用 Codex 的 `dsh-orchestrator@local-plugins`，移除调用 `pre_dsh_send_hook.py` 的钩子。
- 如需把全局 `zotero-mcp` 移交 scholar，预览和应用时都去掉 `--keep-global-zotero`。没有 scholar 时保留全局配置，其他迁移继续。工具无法验证时检查 `warning`，切换可能已跳过。必须迁移成功时改用互斥的 `--require-zotero-migration`。完成后重新加载 AGY 和 Codex。
- 部署脚本默认预览，`--dry-run` 优先于 `--apply`。**只有 cutover 生成的快照可供 rollback 使用**。仅运行 bootstrap 时，请保留原件和自己的备份。

### 检查可选组件

`node scripts/doctor.mjs` 会读取本机配置、检查代理和钩子、查询插件与 Bot，并探测 Zotero 地址。仅在需要这些检查时运行。未安装可选组件时可能返回 `healthy: false`，请按 `checks` 逐项核对。当前没有 `orca-wf doctor` 子命令。

### 恢复本机配置

先停止相关任务、备份后续编辑，并保持与安装时相同的路径环境变量。默认选最新 cutover 快照。先检查 `backup`、`restore` 和 `remove`，确认对应本次部署后才应用。选择旧快照时，两条命令都加 `--backup "<快照名或路径>"`。

```sh
node scripts/rollback.mjs --dry-run
```

确认后执行 `node scripts/rollback.mjs --apply`。

[rollback](scripts/rollback.mjs) 校验快照后恢复原文件、整体替换受管目录、移除原先不存在的目标，并核对迁移新增的 Zotero 工具后再解除关联。它保留 Bot 记录、`MEMORY.md` 和已安装的 Orca 插件。若提示 `No snapshot found`，请勿用无关快照覆盖。只运行过 bootstrap 时，对照 `~/.orca-workflow/before-bootstrap/manifest.json` 的 `file` 和 `existed` 字段，按 `id` 从同目录找回原件。原先不存在的目标请先核实是否含有新内容。重新加载客户端并再次体检。

## 仓库导航

开发与验证另需 npm、Python 3 和 Orca IDE CLI。仅在信任代码后，从仓库根目录依次运行 `npm test` 和 `npm run test:plugin`。前者先核对随包 CLI，再测试命令、守卫和运维脚本。后者调用 `orca plugin test`，在 Linux 只有 `orca-ide` 时请直接用 `"$ORCA_CLI_COMMAND" plugin test ./plugin --json`。PowerShell 若限制 npm 脚本可用 `npm.cmd`。

| 目录 | 内容 |
| --- | --- |
| `cli/` | [命令、验证与恢复手册](cli/README.md)，以及源码和测试 |
| `plugin/` | [侧栏、钩子与配置](plugin/README.md) |
| `plugin/bundled/` | 随插件分发的独立 JavaScript CLI，由[构建脚本](scripts/build-plugin-cli.mjs)生成 |
| `scripts/` | 安装、体检、迁移、备份与回滚 |
| `assets/` | [共享技能](assets/skills/orca-triad-workflow/SKILL.md)、Bot 指令和 [AGY 守卫](assets/agy-hooks/triad-local-guard/guard.mjs) |
| `docs/` | [路线图与宿主限制](docs/ROADMAP.md) |
