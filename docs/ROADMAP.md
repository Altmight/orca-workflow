# orca-workflow 工程路线图

本文记录 Stage 2 完成后对插件与 CLI 的联合审计结果（基线 `0d4b912`）。第 1 节说明
`orca-workflow`（本地插件 `local.triad-workflow`）与 Orca 的集成边界，第 2 节列出已知缺陷与技术债，
第 3 节按主题列出可选功能及建议优先级。提案描述的是未来扩展，当前用法见[插件说明](../plugin/README.md)和 [CLI 说明](../cli/README.md)。

## 1. 当前与 Orca 的集成深度与平台边界

### 原生集成层

- **插件**以 `trusted-worker` 运行，提供 React `components` 侧边栏、状态栏和命令。它监听
  `workspace.changed`，通过 `agent.launch.before` 传递协作上下文，通过 `agent.prompt.before` 检查编排提示。
  清单声明五项权限，分别为 `storage:own`、`settings:own`、`workspace:read`、`agent:read` 和 `notifications:show`。
- **CLI** 调用 Orca 原生命令。派工时按需向 `worker-start` 传入 `--deps`、`--repo`、`--model` 和 `--effort`，
  通过 `gate-create` / `gate-resolve` 管理门禁，通过 `agent models` 和 `repo list` 查询模型与仓库。
  只有显式应用 Bot 同步时才通过 `bot set` 更新 Bot。

### 桥接 / Sidecar 层

- 插件解析 bootstrap 写入的 `~/.orca-workflow/bin/orca-wf` 启动脚本（Windows 下为 `orca-wf.cmd`），
  从中读取 CLI 入口路径，再启动外部 Node.js（`>=26`）执行 `cli/bin/orca-wf.mjs` 及其直接导入的 TypeScript 源码。
- 配置在 Orca settings/storage 与 `~/.orca-workflow/runtime-config.json` 之间同步。CLI 将工作流状态写入
  `~/.orca-workflow/state.json`，插件读取后推送给面板。刷新依赖 `fs.watch` 监听运行目录，当前没有原生任务或门禁事件订阅。

### Orca 宿主当前平台边界

以下限制以审计时的 Host API 1.10 为准。

- 全局及新标签页的默认代理只能由用户在设置中更改，宿主没有公开写入接口。`trusted-worker` 内也没有可直接调用的任务、门禁或 Bot 编排 API。
- plugin-host 的环境变量白名单会过滤 `ORCA_TERMINAL_HANDLE`、`ORCA_WF_HOME`、`ORCA_WF_NODE` 和 `ORCA_CLI_COMMAND`。
  在终端可用的覆盖值和调用者身份不会自动传给插件。
- Hook 报错或等待超过 2 秒时，宿主默认放行。当前只有 Claude Code 会等待 `agent.tool.before` 的结果。
  提示中的 `READ-ONLY` 表达行为要求，文件系统隔离仍需宿主权限或沙箱保障。

## 2. 已知缺陷与技术债清单

### P0 · 高优稳定性与行为修复

1. **侧边栏批准后，Orca 原生门禁仍可能待处理。** 缺少 `ORCA_TERMINAL_HANDLE` 时，插件发起的 `gate-resolve`
   会报 `run_required`，本地返工授权仍然生效。面板应根据 `orcaGateResolved` 和 `orcaGateError` 分开显示两端结果，
   并提供一键复制命令，供协调者核对原生门禁 ID 后在所属会话执行
   `orca orchestration gate-resolve --id <gate_id> --resolution "<批准理由>"`。宿主开放门禁 API 后再切换为原生调用。
2. **独立安装依赖外部仓库。** 安装副本缺少 `cli/`，bootstrap 生成的 shim 指向仓库绝对路径，还要求外部 Node `>=26`。
   搬迁仓库或换机后入口可能失效，生产插件又收不到环境变量覆盖。应在启动时检测入口和 Node 版本，指明需重新运行 bootstrap
   或修复运行环境，保留仍可用的面板功能。
3. **激活与写入故障会扩大影响范围。** `worker.ts` 先执行 `mirror()` 和 `focus()`，未捕获的失败会阻断后续 Hook 和命令注册。
   应隔离初始化错误并支持重试。插件侧 `.lock` 只有短暂的争锁重试，需结合锁龄与 PID 存活检查回收遗留锁，
   并对 Windows 文件重命名的瞬时失败做有限重试。`validateActionRequest` 应分别校验标识符和人工理由，允许理由中出现括号、引号。
4. **Hook 策略可能漏检或误拒。** 启动事件没有 `inputKind`，当前保留无标记交互启动，提示检查仅处理 `orchestration`。
   应分别定义无标记启动、`driving` / `launch` 提示以及 `off` 模式下带标记请求的处理规则。
   审阅冲突正则应只检查元数据头，避免正文验收标准引用 `--writable` 时误拒。界面应区分软提示、请求拒绝和工具级拦截。

### P1 · 深度融合 Orca 原生能力

1. **用宿主状态补全面板。** 订阅 `agent.status.changed`、`workspace.created`、`workspace.removed`，结合
   `workspace.list({ includeStatus: true })` 展示真实代理状态卡片。按权限接入 `workspace.open`、`editor.open`、
   `notifications.show` 和 `automation.*`，支持跳转、提醒和定时任务。
2. **统一配置与刷新机制。** 为配置指定唯一权威来源和版本号，其他副本按版本同步。目录监听出错后重建监听并用轮询兜底，
   仅刷新变化部分。缓存 `state.json` 的解析结果和面板快照，限制解析体积与单次推送大小，超限时分批加载历史。
3. **消除跨环境误匹配。** 修正 Windows 工作区标签的大小写匹配，按窗口和面板隔离焦点。将 CLI 固定的
   `--environment local` 扩展为显式选择配对远端服务器，校验工作区、任务和调用者身份属于同一环境。

## 3. 未来可选功能路线图

优先修复 P0。以下建议按依赖安排，**优先**项可在对应缺陷修复后启动，**后续**项依赖基础能力，**待宿主支持**项需先验证新接口。

### A. 工作流自动化进阶（Stage 3）

| 提案 | 价值 | 前提与停止条件 | 建议优先级 |
| --- | --- | --- | --- |
| 扩展 `sync` | 将研究任务对账扩展到活跃的 `dev` / `review`，及时发现本地与 Orca 状态差异 | 按原生任务和派工 ID 核对，连接失败时保留活跃状态，复审结论仍需验收 | 优先 |
| `advance --loop --max-steps <n>` | 将单阶段推进串为开发 → 复审 → 按需自动返工 → 再审，减少人工重复调用 | 依赖可靠对账、显式自动返工授权和步数、总时长双上限。触达门禁、冻结、验收完成或任一上限即停 | 后续 |

### B. 侧边栏交互升级

保留“总览”和“协作”两个主页签，从监控与应急处理逐步扩展到轻量操作台。

| 提案 | 价值 | 前提与依赖 | 建议优先级 |
| --- | --- | --- | --- |
| 配方（Recipes）浏览器与新建、编辑向导 | 浏览 `orca-plugin`、`node-cli`、`ccfa-skill` 和项目自定义配方，一键发起或预填 `dispatch` | 复用 CLI 配方解析与校验，区分内置模板和可编辑的项目配方，写入前检查权限 | 优先 |
| 直接发起 `dispatch`、`review`、`finish`、`advance`、`rework` | 就地推进选中任务并查看异步进度 | 验证参数、协调者身份和目标工作区，提供取消按钮并核实任务是否已停止 | 后续 |
| 审计时间线、返工对比与报告内联预览 | 从完整历史追溯每轮变更与验收依据 | 用原生 `Table`、`Tree` 分页组织记录，用 `Markdown` 展示验收报告 | 后续 |
| 内置 `doctor` 与 `prune --dry-run` | 在二级抽屉中体检环境、预览归档清理范围，避免占用主视图 | 提供可定位的诊断入口，复用 CLI 的归档规则，预览不写入 | 优先 |

### C. 与 Orca 深度融合与跨端体验

| 提案 | 价值 | 前提与依赖 | 建议优先级 |
| --- | --- | --- | --- |
| 原生通知与定时自动化 | 审阅完成、出现门禁或冻结锁时提醒，定期对账减少状态滞后 | 接入 `notifications.show` 与 `automation.*`，按事件去重并允许关闭提醒 | 优先 |
| 跨工作区活跃 Agent 与原生门禁、任务统一视图 | 一处查看执行进度和待决事项 | 先接入代理状态，待 Host API 开放只读编排查询后再按原生 ID 关联任务与门禁 | 待宿主支持 |
| 配对远端服务器、SSH / WSL 选择与多窗口独立焦点 | 切换环境或窗口时保持操作目标明确 | 依赖按面板隔离的上下文、宿主环境选择器与远端路径映射 | 后续 |
| 多语言（i18n） | 按 Orca 语言自动切换中英文界面 | 提取界面文案，读取 `orca/env.locale` 并设置缺失翻译的回退语言 | 后续 |

### D. 独立分发与工程化运维

| 提案 | 价值 | 前提与依赖 | 建议优先级 |
| --- | --- | --- | --- |
| 单插件目录内置编译后的 JS CLI | 即装即用，消除外部仓库绝对路径和 Node `>=26` 原生执行 TypeScript 的硬依赖 | 确定兼容运行时与构建产物布局，在无源码仓库的干净环境验证安装、升级和回滚 | 优先 |
| 配置与状态导出、导入、备份 | 换机或重装 Orca 后恢复协作配置与配方 | 版本化备份格式，迁移时重映射路径，并与 Orca 对账后再恢复活跃任务关联 | 后续 |
| 工具级只读与路径拦截 | 在工具执行前拒绝审阅写入和越界修改 | 待 Orca 将 `agent.tool.before` 的等待机制扩展至 Codex / AGY / DSH，逐一验证拒绝与超时行为 | 待宿主支持 |

## 4. 演进原则

- **任务与门禁以 Orca 为准。** 本地仅保留工作流所需的关联、校验和审计信息，避免重复建设任务或门禁数据库。
- **保持最小权限。** 维持 `plugin/orca-plugin.json` 的现有权限范围，新增权限需单独立项评审。
- **保持双页签低噪。** “总览”突出当前状态和待处理事项，“协作”承载配置。历史、诊断和低频操作按需展开。
