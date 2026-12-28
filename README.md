# agentctl

> 本地 Agent 控制平面：发现、注册、路由、分发与回放本机所有异构 Agent。

[![Node.js](https://img.shields.io/badge/Node.js-%3E%3D22.5-339933?logo=node.js)](https://nodejs.org/)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.7-3178C6?logo=typescript)](https://www.typescriptlang.org/)
[![Tests](https://img.shields.io/badge/tests-53%2F53%20passing-brightgreen)](./test/)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue)](./LICENSE)

**本地优先 · 零云依赖 · 无常驻进程 · 人确认后执行**

---

## 为什么需要它

一台开发机上往往同时存在多种形态的 Agent：CLI 工具（`claude` / `opencode` / `codex` / `hermes` / `gemini`）、本地 HTTP 服务（Ollama / 路由网关 / 向量库）以及 MCP Server（stdio 与 Streamable HTTP）。它们各自独立、能力不透明、调用协议不统一，也缺少统一的执行日志与产物追踪。

`agentctl` 不试图把 Agent 塞进一个万能对话接口，也不重复做模型选路或健康探针，而是补上缺失的**任务控制平面**：

| 层 | 职责 | 不在本层 |
|---|---|---|
| 模型路由层 | 选择具体 LLM / 供应商 | 由 OmniRoute / OrcaRouter 承担 |
| 服务探针层 | L1/L2/L3 健康探测与生命周期 | 可只读导入快照 |
| **agentctl（本层）** | **Agent 注册表、能力画像、任务包路由、分发编排、日志与产物回放** | 不做 Agent 自由对话、不做多机协同 |

## 核心能力

- **多来源自动发现**：PATH/常见安装目录、MCP 配置（`~/.workbuddy/mcp.json`、`~/.claude.json`、`~/.codex/config.toml`）、已知 loopback 端口、LSH 探针快照；离线服务保留记录并标 `offline`，禁用配置标 `disabled`
- **统一注册表**：SQLite（`node:sqlite`）持久化能力标签、健康状态、资源画像（内存/并发/冷启动）、成本等级与探活历史
- **确定性打分路由**：可解释、离线、零 token 成本；输出完整排序、分项得分与淘汰原因，`route` 永远 dry-run
- **三类 Adapter**：`stdio`（子进程、`{{input}}` 模板、进程组取消）、`http`（loopback 限制、OpenAI 兼容响应）、`mcp`（JSON-RPC 2.0，stdio NDJSON + Streamable HTTP，`initialize` / `tools/list` / `tools/call`）
- **两阶段及多阶段编排**：Plan phase 级能力/超时/预算/目录/副作用/产物配置，`passOutput` 传递上一阶段 stdout，失败短路，计划汇总落盘可回放
- **资源感知调度与压力告警**：全局/单 Agent 并发槽、内存预算、物理空闲内存底线、FIFO 等待队列与等待超时，防止本机并发加载多个大模型导致 OOM；实时压力分级（normal/warning/critical）、告警去重与级别升级、JSONL 持久化，以及可复现的确定性压测
- **全链路可观测**：每次运行留存 `stdout.log` / `stderr.log` / `timeline.jsonl` / `meta.json` 与归档产物；内置零依赖交互式 TUI 日志浏览器（多流切换、搜索高亮、跟随尾部、非 TTY 自动静态降级）
- **本地 Web 控制台**：`agentctl ui` 启动 loopback 面板（总览/调度压力/告警/Agent 注册表/路由模拟/运行日志/压测报告/计划回放），零前端构建依赖，可直接作为 `agenthub` Tauri 壳的 WebView 标签页承载

## 架构

```mermaid
flowchart LR
  subgraph Sources["发现源"]
    PATH["PATH / 安装目录"]
    CFG["MCP 配置<br/>JSON / TOML"]
    PORT["loopback 端口"]
    LSH["LSH 探针快照"]
  end

  subgraph Core["agentctl 控制平面"]
    REG[("SQLite Registry")]
    ROUTER["确定性 Router"]
    SCHED["预算 Scheduler"]
    DISPATCH["Plan / Dispatch"]
    TRACE["Trace & Artifacts"]
  end

  subgraph Adapters["统一 Adapter 契约"]
    STDIO["stdio"]
    HTTP["http"]
    MCP["mcp<br/>tools/list + tools/call"]
  end

  Sources --> REG
  REG --> ROUTER --> SCHED --> DISPATCH --> TRACE
  DISPATCH --> STDIO & HTTP & MCP
  STDIO & HTTP & MCP --> TRACE
```

## 快速开始

要求 **Node.js ≥ 22.5**（使用内置 `node:sqlite`，无需编译原生模块）。

```bash
git clone <your-fork>/agentctl.git
cd agentctl
npm install
npm run build

# 发现本机 Agent 并主动探活
./dist/cli/index.js scan --probe

# 查看注册表概览
./dist/cli/index.js status

# 只输出路由决策，不执行
./dist/cli/index.js route "审查设计文档并列出问题" --capability code.read --capability doc.write

# 执行单任务（含副作用时需 --yes）
./dist/cli/index.js run task.yaml --yes
```

全局安装后可直接用 `agentctl` 命令：`npm link`。

数据默认落在 `~/.local/share/agentctl/`（`registry.db`、`runs/<runId>/`、`runs/plans/`、`runs/batches/`），可通过 `--data-dir` 隔离，测试均使用临时目录。

全局资源参数（对所有命令生效，批次内也可在 YAML 中覆盖）：

| 参数 | 说明 |
|---|---|
| `--max-concurrency <n>` | 全局最大并发运行数 |
| `--mem-budget <mb>` | 全局内存预算（MB） |
| `--min-free <mb>` | 物理空闲内存底线（MB）；不设则不检查 |
| `--wait-timeout <ms>` | 等待资源槽超时（ms） |
| `--warn-ratio <r>` | 压力告警阈值（0..1，默认 `0.75`） |
| `--critical-ratio <r>` | 严重压力告警阈值（0..1，默认 `0.9`） |

`status` 会输出当前调度器快照（预算、空闲/保留内存、并发上限、活跃/排队数、峰值并发与峰值内存、压力等级与告警计数）。

## 真实演示：两阶段分发

示例 `examples/two-phase-plan.yaml` 演示跨协议编排：**本机 MCP `run_code` 计算指标 → 本地 report agent 生成 Markdown 报告**。

```bash
# 1. 注册示例中的本地报告 Agent（从仓库根目录执行）
./dist/cli/index.js agent add local-report \
  --adapter stdio \
  --endpoint "$(command -v node)" \
  --args '["report-agent.mjs","-p","{{input}}"]' \
  --capability doc.write --cost local

# 2. 预览计划（dry-run）
./dist/cli/index.js dispatch examples/two-phase-plan.yaml --dry-run

# 3. 执行（阶段 2 有 writes_files 副作用，需显式确认）
./dist/cli/index.js dispatch examples/two-phase-plan.yaml --yes

# 4. 回放与查看产物
./dist/cli/index.js plans
./dist/cli/index.js plans show <planId>
./dist/cli/index.js artifacts <runId>
./dist/cli/index.js logs <runId>
```

阶段 1 通过 `mcp-claude-magpie` 的 `run_code` 输出健康指标 JSON；阶段 2 由 `passOutput: true` 接收该输出并生成 `examples/out/agentctl-dispatch-report.md`，同时归档到 `runs/<runId>/artifacts/out/agentctl-dispatch-report.md`。

不带 `--yes` 执行时，阶段 2 会被 `writes_files` 安全策略拦截，计划标记 `failed` 并短路——可用于验证确认门禁。

> 示例中的 `mcp-claude-magpie`、`local-report` 是作者本机的注册表 ID；在其他机器上请先运行 `agentctl scan`（并用 `agent add` 注册自定义 Agent），再按 `agentctl status` 的输出替换 `agent` 字段。

## 真实演示：并发批次分发

`batch` 将多个任务并发派发，由 `Scheduler` 统一约束并发槽与内存预算；超出的任务进入 FIFO 等待队列，超时则给出阻塞原因。汇总落盘到 `runs/batches/<batchId>.json`。

```bash
# 预览批次与调度参数
./dist/cli/index.js batch examples/concurrent-batch.yaml --dry-run

# 执行（可用全局参数覆盖 YAML 配置）
./dist/cli/index.js batch examples/concurrent-batch.yaml --max-concurrency 2 --mem-budget 4096

# 任一任务失败即取消其余活跃任务
./dist/cli/index.js batch examples/concurrent-batch.yaml --fail-fast
```

批次中任一任务带 `sideEffects` 非 `none` 时，必须显式 `--yes` 才会执行。

## CLI 速查

| 命令 | 说明 |
|---|---|
| `scan [--probe] [--prune] [--dry-run]` | 发现并更新注册表 |
| `status [agent]` | 注册表概览或单个 Agent 详情与探活历史 |
| `agent list / show / add / edit / enable / disable / remove` | 手工注册表管理（add/edit 自动探活） |
| `capabilities [agent]` | 能力词表与匹配 Agent |
| `mcp tools <agent>` | 执行 MCP `tools/list` 并缓存工具清单 |
| `mcp call <agent> <tool> --args '<json>'` | 执行 MCP `tools/call`（`isError` → 退出码 7） |
| `route <task.yaml \| "自然语言">` | **永远 dry-run**，输出排序与分项理由 |
| `run <task.yaml \| "自然语言">` | 路由 → 确认 → 执行 → 归档 |
| `dispatch <plan.yaml> [--dry-run] [--yes]` | 线性多阶段编排与计划汇总 |
| `batch <batch.yaml> [--dry-run] [--yes] [--fail-fast]` | 并发批次分发、资源预算与等待队列 |
| `plans` / `plans show <planId>` | 列出/回放计划与阶段结果 |
| `scheduler [status]` | 调度器压力指标、阈值与告警计数 |
| `scheduler alerts [--limit <n>] [--clear]` | 查看/清空持久化的告警历史 |
| `scheduler stress [--tasks <n>] [--concurrency <n>] [--budget <mb>] [--wait-timeout <ms>] [--seed <n>]` | 确定性合成压测，输出压力采样、峰值、超时与告警报告 |
| `tui [id] [--stream <name>] [--width <n>] [--height <n>] [--poll <ms>]` | 交互式 TUI 日志浏览器（非 TTY 输出静态帧） |
| `ui [--port <n>] [--open] [--register-agenthub]` | 启动本地 Web 控制台（仅 loopback） |
| `logs <id> [--tui]` / `history` / `artifacts <id>` | 日志、历史与产物 |
| `lsh import <path>` | 只读导入 LSH 探针快照 |

所有命令支持 `--json`。退出码：`0` 成功、`1` 通用错误、`2` 参数/校验错误、`3` 无可用 Agent、`4` 需要 `--yes`、`5` 超时、`6` 取消、`7` 上游非零退出。

### Task Spec 示例

```yaml
version: 1
title: 审阅设计文档
input:
  prompt: "从架构与边界角度审阅 docs/DESIGN.md"
constraints:
  cwd: "."
  requiredCapabilities: ["code.read", "doc.write"]
  maxBudgetMb: 4096
  timeoutMs: 600000
sideEffects: none
artifacts:
  collect: ["review-*.md"]
```

### Plan Spec 示例

```yaml
version: 1
title: 两阶段任务
phases:
  - title: 采集
    agent: mcp-claude-magpie
    capability: [mcp.tools]
    task: '{"tool":"run_code","arguments":{"code":"return 21 * 2"}}'
  - title: 归档
    agent: local-report
    capability: [doc.write]
    sideEffects: writes_files
    passOutput: true
    cwd: examples
    artifacts:
      collect: ["out/agentctl-dispatch-report.md"]
    task: "根据上一阶段输出生成报告"
```

### Batch Spec 示例

```yaml
version: 1
title: 并发任务分发
concurrency: 2
memBudgetMb: 4096
minFreeMemMb: 0
waitTimeoutMs: 20000
failFast: false
tasks:
  - title: 计算 A
    agent: mcp-claude-magpie
    capability: [mcp.tools]
    task: '{"tool":"run_code","arguments":{"code":"return 6 * 7"}}'
  - title: 计算 B
    agent: mcp-claude-magpie
    capability: [mcp.tools]
    task: '{"tool":"run_code","arguments":{"code":"return 21 * 2"}}'
```

每个 task 还支持 `sideEffects` / `cwd` / `prefer` / `exclude` / `budget` / `timeout` / `artifacts`，以及直接指向另一个 Task Spec YAML 文件。

## 交互式 TUI 日志

零第三方终端依赖（Node 原生 raw mode + ANSI），左右分栏浏览最近 50 次运行与对应日志流；自动轮询刷新，支持 `NO_COLOR`。非 TTY 环境（CI、重定向、管道）自动输出一帧静态快照，便于脚本与快照测试。

```bash
./dist/cli/index.js tui                    # 打开最近运行的日志浏览器
./dist/cli/index.js tui <runId> --stream stderr
./dist/cli/index.js logs <runId> --tui     # 从 logs 直接进入 TUI
```

| 按键 | 作用 |
|---|---|
| `↑↓` / `j` `k` | 日志上下滚动 |
| `PgUp` / `PgDn` / `J` `K` | 整页滚动 |
| `Home` / `End` / `g` `G` | 跳到首行 / 末行 |
| `←→` / `Tab` / `1` `2` `3` | 切换 `stdout` / `stderr` / `timeline` |
| `[` `]` | 切换左侧运行列表中的上/下一条 |
| `f` | 开关跟随尾部（Follow） |
| `/` → 输入 → `Enter` | 搜索并高亮匹配行，`n` / `N` 跳下/上一个匹配，`Esc` 取消 |
| `r` | 立即刷新运行列表与日志 |
| `q` / `Ctrl+C` | 退出并恢复终端光标与 raw mode |

## 调度器压力、告警与压测

压力等级由 `concurrencyRatio`、`budgetRatio`、排队长度和物理空闲内存余量共同决定（默认 `warning ≥ 0.75`、`critical ≥ 0.9`；仅当显式设置 `--min-free` 时检查物理空闲内存）。告警按 `dedupeKey` 在 30 秒内去重，但 `warning → critical` 升级会立即放行；事件落盘到 `<data-dir>/scheduler-alerts.jsonl`，适配无常驻 daemon 的短生命周期 CLI。

告警码：`CONCURRENCY_HIGH`、`MEMORY_BUDGET_HIGH`、`FREE_MEMORY_LOW`、`QUEUE_BACKLOG`、`SLOT_REJECTED`、`SLOT_TIMEOUT`。

```bash
./dist/cli/index.js scheduler status
./dist/cli/index.js scheduler alerts --limit 20
./dist/cli/index.js scheduler alerts --clear

# 确定性压测：固定 seed 可复现峰值、排队、超时与告警
./dist/cli/index.js scheduler stress --tasks 24 --concurrency 2 --budget 2048 --wait-timeout 100 --hold-ms 5
./dist/cli/index.js scheduler stress --tasks 24 --concurrency 1 --wait-timeout 10 --hold-ms 12 --json
```

压测使用虚拟 Agent（不启动真实子进程），输出 `passed`、成功/超时/失败数、峰值并发与内存、峰值队列、平均/最大等待时长、压力采样分布与告警汇总；严重拥塞时 `passed: false`，可用于验证预算与等待超时策略是否生效。

## 可视化面板（P2 · 复用 agenthub Tauri 壳）

`agentctl ui` 在 `127.0.0.1:4173` 启动零构建依赖的本地控制台，前端位于 `ui/`，后端仅暴露只读快照与受控的 dry-run/压测/扫描接口：

```bash
./dist/cli/index.js ui                       # http://127.0.0.1:4173
./dist/cli/index.js ui --port 4180 --open    # 换端口并打开浏览器
./dist/cli/index.js ui --register-agenthub   # 注册为 agenthub WebView 标签页
```

面板包含五个视图：**总览与调度**（KPI、三维度压力条、告警时间线）、**Agent 注册表**（搜索/筛选、探针详情、确定性路由打分模拟）、**运行与日志**（stdout/stderr/timeline 切换）、**压力与告警**（预设压测、压力采样分布、历史报告回放）、**计划与批次**（结构化汇总回放）。

`--register-agenthub` 会把 `http://127.0.0.1:<port>` 写入 `~/Library/Application Support/AgentHub/platforms.json`（`id: agentctl`，幂等更新），启动 `agenthub` 后即可在侧边栏「我添加的」中以独立 WebView 标签页打开，无需改动 Tauri Rust 代码或重新编译桌面壳。

### 真实本机 Ollama 预算压测演示

```bash
node examples/ollama-budget-demo.mjs \
  --tasks 8 --budget 24576 --concurrency 2 --wait-timeout 4000 --hold-ms 140
```

脚本读取注册表中 `ollama` Agent 的真实资源画像（`memEstimateMb=20480`，对应 `qwen3-coder` 30B MoE 加载占用），用 `Scheduler` + `AlertManager` 施加预算与并发约束，输出峰值、排队、等待、压力采样与告警，并把报告写入 `runs/stress/`，可在面板「压力与告警 → 已保存报告」中直接回放。

- 当 `qwen3-coder:latest` 已 pull 到本机时，自动发送真实 `POST /api/generate` 推理请求（`mode=real-inference`）
- 若模型缓存为空，则降级为 `mode=scheduler-only`（仍真实探测 `/api/tags` 与 `/api/generate`），报告中明确标注，便于在没有大模型权重时演示调度器预算保护

## 安全边界

- **仅 loopback**：`http` / Streamable HTTP MCP 拒绝非 `127.0.0.1` / `localhost` / `::1` 地址
- **不落库密钥**：MCP 配置中的 `env` 仅记录变量名白名单（`envAllowlist`），真实值运行时从进程环境读取
- **人确认后执行**：`route` 永远 dry-run；`sideEffects` 非 `none` 的任务必须显式 `--yes`
- **无常驻 daemon、无对外监听端口**：短生命周期 CLI 进程，状态全落本地 SQLite；`ui` 服务仅绑定 loopback，校验 `Host` 头、静态路径穿越与请求体上限（256KB）
- **资源上限**：内存预算、并发槽、超时与进程组取消，避免失控子进程

## 项目结构

```
src/
  core/      types · config · ids · registry · discovery · router · scheduler · alerts · stress · trace
  adapters/  base · stdio · http · mcp
  cli/       index · spec · format · ui（loopback HTTP 控制台服务）
  tui/       app · render · state
ui/          index.html · style.css · app.js（零构建 Web 面板）
test/        单元 + mock MCP server + 真实 CLI 端到端（53 用例）
examples/    两阶段分发、并发批次与真实 Ollama 预算压测演示
docs/DESIGN.md  完整设计文档（数据模型、算法、契约、安全边界）
```

## 测试

```bash
npm test   # 先 build，再跑 node --test 全量套件
npm run typecheck
```

53/53 用例通过，覆盖 Registry CRUD 与去重、Router 打分与硬淘汰、Scheduler 预算/并发/FIFO 等待/超时/取消、压力分级与告警去重/升级/持久化、确定性压测与拥塞超时、stdio/http/mcp 三类 Adapter（含握手超时、ENOENT、SSE、进程组取消）、CLI 端到端（扫描→路由→执行→产物归档→副作用拦截）、两阶段 dispatch 与计划回放、并发 batch 与 fail-fast 取消、TUI 状态机/渲染/搜索/按键解码/交互与静态降级、Web 控制台 API/静态资源/路径穿越与 Host 校验/压测报告持久化/agenthub 平台注册。

## 路线图

| 阶段 | 状态 | 内容 |
|---|---|---|
| P0 | ✅ | 注册表、发现、Router、Scheduler、stdio/http Adapter、Trace、CLI |
| P1 | ✅ | MCP Adapter（stdio/HTTP `tools/list` + `tools/call`）、`mcp` CLI、dispatch 线性编排与计划回放、并发 batch 调度（并发槽/内存预算/FIFO 等待/等待超时/峰值统计/fail-fast）、交互式 TUI 日志浏览器 |
| P1 补完 | ✅ | 调度器压力分级、告警去重/升级/JSONL 持久化、确定性压测 CLI |
| P2 | 🚧 | 本地 Web 控制台与 `agenthub` Tauri WebView 集成、真实 Ollama 预算压测演示已达成；剩余：历史决策权重校准、以 MCP Server 形式对外暴露自身能力 |

**明确不做**：多机分发、Agent 自由对话、自动验收判定、云端同步。

详细设计见 [docs/DESIGN.md](./docs/DESIGN.md)。
