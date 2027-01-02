# agentctl

> 本地优先的 Agent 工作台：一个入口调度本机所有 Agent 与模型，本地模型为主、云模型兜底。

[![Node.js](https://img.shields.io/badge/Node.js-%3E%3D22.5-339933?logo=node.js)](https://nodejs.org/)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.7-3178C6?logo=typescript)](https://www.typescriptlang.org/)
[![Tests](https://img.shields.io/badge/tests-64%2F64%20passing-brightgreen)](./test/)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue)](./LICENSE)

**本地优先 · 本地模型为主 / 云模型兜底 · 零构建 GUI · 无常驻 daemon · 人确认后执行**

---

## 定位

打开 `agentctl ui`，在一个统一输入框里派活：**自动选出本机最合适的模型与 Agent，分发执行，结果回填会话流**；需要时手动指定模型、Agent 或策略，也可以切到运维视图查看调度压力、告警、日志与计划回放。

| 层 | 职责 |
|---|---|
| **模型层**（`models.ts` / `model-router.ts`） | 探测 Ollama / llama.cpp / OpenAI 兼容 endpoint，本地优先打分，能力匹配、内存预算适配，云模型降级兜底 |
| **统一入口**（`gateway.ts`） | 一句话任务 → 自动选模型 + Agent / 直连本地模型推理 / Agent 分发执行 → 会话与消息持久化 |
| **Agent 控制平面**（`registry.ts` / `router.ts` / `scheduler.ts` / `adapters/`） | 多来源发现、SQLite 注册表、确定性打分路由、资源预算与并发调度、stdio/http/mcp 适配器、Trace 与产物 |
| **GUI + CLI** | 深蓝科技风 Web 工作台（可挂 `agenthub` Tauri WebView），以及完整命令行与交互式 TUI |

主机上已经跑着的 Orca / OmniRoute / OrcaRouter 不必拆掉：`agentctl` 既能直连 Ollama 本地模型，也能把 OmniRoute 这类本机网关作为 OpenAI 兼容 provider 挂载为云模型源。

## 核心能力

- **统一任务/对话入口**：一句话输入 → `auto` 自动判断走本地模型推理还是最合适的本机 Agent；`model` / `agent` 手动锁定；会话与消息落盘 `~/.local/share/agentctl/sessions/`
- **本地优先模型路由**：`local-first` / `local-only` / `auto` / `cloud-only` 四种策略；本地模型优先、按已加载状态与内存预算打分，本地不可用时显式降级云模型并标注 `fallbackUsed`
- **云模型可配置**：任意 OpenAI 兼容 endpoint（含本机 OmniRoute / OrcaRouter、DeepSeek、Agnes 等），密钥仅存本地 `0600` 文件，API 永不回传密钥值
- **多来源 Agent 发现**：PATH/常见安装目录、MCP 配置（`~/.workbuddy/mcp.json`、`~/.claude.json`、`~/.codex/config.toml`）、已知 loopback 端口、LSH 探针快照
- **三类 Adapter**：`stdio`（子进程、`{{input}}` 模板、进程组取消）、`http`（loopback 限制）、`mcp`（JSON-RPC 2.0，stdio NDJSON + Streamable HTTP，`initialize` / `tools/list` / `tools/call`）
- **确定性打分路由与编排**：`route` 永远 dry-run；`dispatch` 多阶段编排（`passOutput`、失败短路、计划回放），`batch` 并发分发
- **资源感知调度与压力告警**：全局/单 Agent 并发槽、内存预算、物理空闲内存底线、FIFO 等待队列与等待超时；压力分级（normal/warning/critical）、告警去重/升级/JSONL 持久化、确定性压测
- **全链路可观测**：每次执行留存 `stdout.log` / `stderr.log` / `timeline.jsonl` / `meta.json` 与产物；零依赖交互式 TUI 日志浏览器

## 架构

```mermaid
flowchart LR
  subgraph Sources["发现源"]
    PATH["PATH / 安装目录"]
    CFG["MCP 配置"]
    PORT["loopback 端口"]
    LSH["LSH 探针"]
  end

  subgraph Models["本地优先模型层"]
    OLLAMA["Ollama / llama.cpp"]
    CLOUD["OpenAI 兼容云模型 / OmniRoute"]
    MR["Model Router"]
    OLLAMA --> MR
    CLOUD --> MR
  end

  subgraph Core["agentctl"]
    GW["统一任务 Gateway<br/>会话 / 自动选择"]
    REG[("SQLite Registry")]
    ROUTER["Agent Router"]
    SCHED["预算 Scheduler"]
    DISPATCH["Dispatch / Batch"]
    TRACE["Trace & Artifacts"]
  end

  subgraph Adapters["统一 Adapter 契约"]
    STDIO["stdio"]
    HTTP["http"]
    MCP["mcp<br/>tools/list + tools/call"]
  end

  Sources --> REG
  MR --> GW
  GW --> ROUTER --> SCHED --> DISPATCH --> TRACE
  GW -->|model-inference| TRACE
  DISPATCH --> STDIO & HTTP & MCP
  STDIO & HTTP & MCP --> TRACE
```

## 快速开始

要求 **Node.js ≥ 22.5**（内置 `node:sqlite`，无需编译原生模块）。

```bash
npm install
npm run build

# 启动本地工作台（默认 http://127.0.0.1:4173）
./dist/cli/index.js ui --open

# 发现本机 Agent，查看模型库与注册表
./dist/cli/index.js scan --probe
./dist/cli/index.js models
./dist/cli/index.js status

# 从 CLI 使用统一入口（与 GUI 共用 Gateway）
./dist/cli/index.js chat "用一句话解释本地优先模型路由"
./dist/cli/index.js chat "执行代码检查" --mode agent --agent local-report
```

数据落在 `~/.local/share/agentctl/`（`registry.db`、`model-providers.json`、`sessions/`、`runs/`、`scheduler-alerts.jsonl`），可通过 `--data-dir` 隔离，测试均使用临时目录。

### 添加云模型 provider

工作台「模型库 → 添加 Provider」或 CLI：

```bash
# 挂本机 OmniRoute 网关作为云模型源
./dist/cli/index.js models provider add omniroute \
  --kind openai-compatible --base-url http://127.0.0.1:20128/v1 \
  --display-name "OmniRoute" --models auto/best-coding,auto/best-chat

# 带密钥的云端 provider（密钥仅存本地 0600 文件）
./dist/cli/index.js models provider add deepseek \
  --kind openai-compatible --base-url https://api.deepseek.com/v1 \
  --api-key "$DEEPSEEK_API_KEY" --models deepseek-chat
```

默认策略 `local-first`：本机 Ollama 有模型时优先本地推理；模型缓存为空或超出预算时自动降级云模型，并在消息与运行元数据中标注降级原因。开 `local-only` 可强制断网级本地运行。

### 纯 `local-only` 真推理演示（llama.cpp + 本地权重）

无需外网、无需 Ollama 模型缓存：把本机已有的 Qwen2/Qwen2.5 HuggingFace safetensors 权重离线转成 GGUF，用 `llama-quantize` 压到 Q4_K_M，再由 `llama-server` 以 OpenAI 兼容接口挂载。

```bash
# 1) 仅用 numpy + safetensors 转换（不依赖 torch / transformers）
python3 scripts/convert-hf-to-gguf-numpy.py \
  --src /path/to/fused/jindy-local-f16 \
  --tokenizer /path/to/fused/jindy-local-q8/tokenizer.json \
  --out ~/.local/share/agentctl/models/jindy-local-f16.gguf

# 2) 量化为 Q4_K_M（约 2.0 GB / 4.94 BPW），随后可删除中间 F16 GGUF
llama-quantize ~/.local/share/agentctl/models/jindy-local-f16.gguf \
  ~/.local/share/agentctl/models/jindy-local-q4_k_m.gguf Q4_K_M

# 3) 启动 llama.cpp 与工作台，一键跑完四步 local-only 验收
llama-server -m ~/.local/share/agentctl/models/jindy-local-q4_k_m.gguf \
  --alias jindy-local-q4 --host 127.0.0.1 --port 8080 -c 2048 --n-gpu-layers 99
./dist/cli/index.js ui --port 4173
./scripts/demo-local-only.sh
```

验收脚本会依次检查 `/v1/models`、`models --policy local-only`（`fallbackUsed=false`、选中 `llamacpp:*`）、CLI `chat --policy local-only` 与工作台 `POST /api/chat`（`policy=local-only`）。实测 Apple Silicon 上 Q4_K_M 推理约 50 tok/s、单轮 0.6–0.8s，全程零云请求。

全局资源参数（对所有命令生效，批次内可在 YAML 覆盖）：

| 参数 | 说明 |
|---|---|
| `--max-concurrency <n>` | 全局最大并发运行数 |
| `--mem-budget <mb>` | 全局内存预算（MB） |
| `--min-free <mb>` | 物理空闲内存底线（MB）；不设则不检查 |
| `--wait-timeout <ms>` | 等待资源槽超时（ms） |
| `--warn-ratio <r>` / `--critical-ratio <r>` | 压力告警阈值（默认 `0.75` / `0.9`） |

## 可视化工作台（P2）

`agentctl ui` 在 `127.0.0.1:4173` 启动零构建依赖的本地 GUI，前端在 `ui/`，后端仅绑定 loopback 并校验 `Host` 头、静态路径穿越与 256KB 请求体上限。

```bash
./dist/cli/index.js ui                       # http://127.0.0.1:4173
./dist/cli/index.js ui --port 4180 --open    # 换端口并打开浏览器
./dist/cli/index.js ui --register-agenthub   # 注册为 agenthub WebView 标签页
```

主界面布局（Orca 式工作台）：

- **左侧栏**：会话列表、本机 Agent、模型库、本地 / 云对比、调度监控与运维视图入口
- **中央**：统一任务输入框 + 消息流，`auto / model / agent` 模式与 `local-first / local-only / auto / cloud-only` 策略芯片一键切换
- **右侧上下文**：本次选中的模型、Agent、路由打分依据、执行轨迹、运行 ID 与本地/云均速摘要
- **模型库**：本地/云 provider 探测状态、模型能力标签、已加载状态，支持添加/删除 provider
- **本地 / 云对比**（`/api/metrics`）：每次真实推理自动采集 `fallbackUsed`、输出 token 与吞吐（tok/s），持久化到 `metrics.jsonl`；首次打开自动从既有会话回填历史样本。支持「▶ 跑本地推理 / ▶ 跑云降级」一键对照，展示本地与云平均吞吐、延迟、峰值、吞吐走势图、fallbackUsed 状态带与样本明细；带 `~` 的 token 数表示 provider 未返回 usage、按中英文字符估算
- **运维视图**（二级标签）：调度压力与告警时间线、Agent 注册表与路由模拟、运行日志、压测配置与压力采样图、计划与批次回放

`--register-agenthub` 会把 `http://127.0.0.1:<port>` 幂等写入 `~/Library/Application Support/AgentHub/platforms.json`（`id: agentctl`），启动 `agenthub` 后即可在侧边栏「我添加的」中以独立 WebView 标签页打开，无需改动 Tauri Rust 代码或重新编译桌面壳。

![本地优先 Agent 工作台](./eval-reports/screenshots/workbench.png)

![本地 / 云实时对比](./eval-reports/screenshots/local-vs-cloud.png)

## CLI 速查

| 命令 | 说明 |
|---|---|
| `ui [--port <n>] [--open] [--register-agenthub]` | 启动本地 GUI 工作台（仅 loopback） |
| `chat <prompt> [--mode auto\|model\|agent] [--model <id>] [--agent <id>] [--policy <p>]` | 统一任务/对话入口（与 GUI 共用 Gateway） |
| `models [--policy <p>] [--refresh]` | 列出探测到的本地/云模型与当前策略决策 |
| `models provider add\|remove\|list` | 管理本地/云模型 provider |
| `scan [--probe] [--prune] [--dry-run]` | 发现并更新 Agent 注册表 |
| `status [agent]` | 注册表概览或单个 Agent 详情与探活历史 |
| `agent list / show / add / edit / enable / disable / remove` | 手工注册表管理（add/edit 自动探活） |
| `capabilities [agent]` | 能力词表与匹配 Agent |
| `mcp tools <agent>` / `mcp call <agent> <tool> --args '<json>'` | MCP `tools/list` / `tools/call` |
| `route <task.yaml \| "自然语言">` | **永远 dry-run**，输出排序与分项理由 |
| `run <task.yaml \| "自然语言">` | 路由 → 确认 → 执行 → 归档 |
| `dispatch <plan.yaml> [--dry-run] [--yes]` | 线性多阶段编排与计划汇总 |
| `batch <batch.yaml> [--dry-run] [--yes] [--fail-fast]` | 并发批次分发、资源预算与等待队列 |
| `plans` / `plans show <planId>` | 列出/回放计划与阶段结果 |
| `scheduler [status]` / `scheduler alerts` / `scheduler stress` | 调度压力指标、告警历史与确定性压测 |
| `tui [id]` / `logs <id> [--tui]` / `history` / `artifacts <id>` | 交互式 TUI 日志与运行产物 |
| `lsh import <path>` | 只读导入 LSH 探针快照 |
| `approval list/show/approve/reject` | 人工审批队列（待审、批准、拒绝、审计落盘） |
| `calibrate report/set` | 历史决策可靠性报告与打分权重校准配置 |
| `mcp serve [--transport stdio\|http]` | 将 agentctl 自身暴露为 MCP Server |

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

### Plan Spec / Batch Spec

见 `examples/two-phase-plan.yaml`（MCP `run_code` 计算 → 本地 report agent 生成报告）与 `examples/concurrent-batch.yaml`（并发批次 + 资源预算）。

## 交互式 TUI 日志

零第三方终端依赖（Node 原生 raw mode + ANSI），左右分栏浏览最近 50 次运行与对应日志流；非 TTY 环境自动输出一帧静态快照。

```bash
./dist/cli/index.js tui
./dist/cli/index.js tui <runId> --stream stderr
./dist/cli/index.js logs <runId> --tui
```

按键：`↑↓/jk` 滚动 · `PgUp/PgDn` 翻页 · `←→/1-3` 切流 · `[/]` 切运行 · `f` 跟随 · `/` 搜索 + `n/N` · `r` 刷新 · `q` 退出。

## 调度器压力、告警与压测

```bash
./dist/cli/index.js scheduler status
./dist/cli/index.js scheduler alerts --limit 20
./dist/cli/index.js scheduler stress --tasks 24 --concurrency 2 --budget 2048 --wait-timeout 100 --hold-ms 5
```

告警码：`CONCURRENCY_HIGH`、`MEMORY_BUDGET_HIGH`、`FREE_MEMORY_LOW`、`QUEUE_BACKLOG`、`SLOT_REJECTED`、`SLOT_TIMEOUT`。按 `dedupeKey` 30 秒去重，`warning → critical` 升级立即放行，落盘 `<data-dir>/scheduler-alerts.jsonl`。

真实本机 Ollama 预算压测演示：`node examples/ollama-budget-demo.mjs --tasks 8 --budget 24576 --concurrency 2`；脚本读取 `ollama` Agent 的真实内存画像，模型存在时自动切真实 `/api/generate` 推理，否则明确标注 `mode=scheduler-only`，报告落 `runs/stress/` 并可在面板回放。

## 审批流与历史决策权重校准

### 人工审批队列（Human-in-the-loop）
`sideEffects` 非 `none` 的任务不再只靠 `--yes` 一次性确认，而是进入持久化审批队列（`<data-dir>/approvals.jsonl`）：

```bash
./dist/cli/index.js chat "修改 README 并跑构建" --side-effects writes_files
./dist/cli/index.js approval list --pending
./dist/cli/index.js approval approve <approvalId> --by jindy --note "已核对改动范围"
./dist/cli/index.js approval reject <approvalId> --by jindy
./dist/cli/index.js chat "修改 README 并跑构建" --approval <approvalId>
```

- `sideEffects` 取值 `none | read_only | writes_files | external`，风险分级对应 `low / medium / high`；审批请求含 prompt 摘要哈希、来源、过期时间（默认 15 分钟）与审计记录
- 一个审批请求只能被消费一次；过期自动转 `expired`；`--skip-approval` 可显式跳过（仅脚本/自动化场景）
- UI 侧对应「审批队列」视图与 `/api/approvals`、`/api/approvals/:id/approve|reject`；消息带 `awaitingApproval` 标记

### 历史决策权重校准
基于 `registry.db` 的历史运行成功率/延迟与 `metrics.jsonl` 的推理吞吐样本，生成可解释的打分修正，默认关闭，需显式开启：

```bash
./dist/cli/index.js calibrate report --refresh
./dist/cli/index.js calibrate set --enable --strength 0.6 --min-samples 3
./dist/cli/index.js calibrate set --disable
```

- 可靠性用 Laplace 平滑（`(successes + 1) / (total + 2)`），样本数不足 `minSamples` 不调整
- 仅对未显式指定 `modelId` / `agentId` 的自动路由生效；每条打分原因都会追加 `history calibration +Δ` 以便审计
- UI 侧对应「审批与校准」视图与 `/api/calibration`；配置落 `<data-dir>/calibration.json`

## 将 agentctl 暴露为 MCP Server

```bash
# stdio（供 Claude Code / WorkBuddy / 任意 MCP 客户端拉起）
./dist/cli/index.js mcp serve --transport stdio

# Streamable HTTP（仅 loopback，返回 Mcp-Session-Id）
./dist/cli/index.js mcp serve --transport http --port 4174
```

客户端配置示例（stdio）：

```json
{
  "mcpServers": {
    "agentctl": {
      "command": "/Users/jindy/Archive/WorkBuddy/agentctl/dist/cli/index.js",
      "args": ["mcp", "serve", "--transport", "stdio"]
    }
  }
}
```

对外暴露 11 个工具：`agentctl_list_agents`、`agentctl_route`、`agentctl_dispatch`、`agentctl_list_models`、`agentctl_infer`、`agentctl_sessions`、`agentctl_approvals`、`agentctl_approval_decide`、`agentctl_calibration`、`agentctl_metrics`、`agentctl_scheduler`。

安全约束：
- stdio 模式只在 stdout 写 NDJSON JSON-RPC，日志仅走 stderr；HTTP 模式强制 loopback 监听、校验 `Host` 头、256KB 请求体上限与 `Mcp-Session-Id` 会话
- **MCP 客户端不能跳过审批**：`skipApproval` 被显式拒绝；`sideEffects` 非 `none` 的任务仍须由人工通过 `agentctl_approval_decide` 批准后再凭 `approvalId` 一次性执行，`approvalSource='mcp'`
- provider 密钥仅存本地 `0600` 文件，`agentctl_list_models` 只返回 `hasApiKey` 布尔值

## 3B 本地提示词评测（可复现资产）

用真实 Gateway 链路（`agentctl chat --mode model`）对挂载的 3B 本地模型跑一轮 6 维度提示词评测，
输出 `eval-reports/3b-prompt-eval.json` 与自包含可视化报告 `eval-reports/3b-prompt-eval.html`：

```bash
node scripts/eval-3b.mjs --model llamacpp:jindy-local-q4 --policy local-only --mode model
```

固定 `--mode model` 是为了隔离 Agent 分发路径（`auto` 会把部分代码/规划类提示词路由到本机的 `magpie` Agent），
专测模型本身；评测集固定为 `scripts/eval-3b-prompts.json`（11 个用例、确定性 checker），
吞吐/延迟/token 数/`fallbackUsed` 直接取自 Gateway 写入的 `sessions/*.json` 与 `metrics.jsonl`。

| 指标 | 实测（Qwen2.5-3B Q4_K_M / llama.cpp） |
|---|---|
| 综合质量分 / Checker 通过率 | 82.6 / 84.6% |
| 平均生成吞吐 | 47.4 tok/s（真实 token，非估算） |
| 平均推理延迟 / P95 | 3020 ms / 6933 ms |
| 云降级 / 错误 | 0 / 0（local-only） |

质量短板集中在**多步算术推理**（时钟题 2:51 vs 正确 3:09、并发调度 6s vs 正确 4s）与**负向约束遵循**
（禁用词、编号条目），而事实问答、代码生成、结构化 JSON、任务分解与不确定性边界均满分。
报告页支持点击每行展开原始输出与逐条断言明细，可直接作为 portfolio 演示资产。

![3B 提示词评测报告](./eval-reports/screenshots/3b-prompt-eval.png)

## 安全边界

- **仅 loopback**：`http` / Streamable HTTP MCP、UI 服务、本地 provider 均拒绝非 loopback 明文监听；远程云 provider 必须 HTTPS
- **密钥不落库、不回传**：provider 密钥仅存本地 `0600` 的 `model-providers.json`，API 只返回 `hasApiKey`；MCP 配置中的 `env` 仅保存变量名白名单
- **人确认后执行**：`route` 永远 dry-run；`sideEffects` 非 `none` 的任务必须显式 `--yes`
- **无常驻 daemon**：短生命周期 CLI 进程；`ui` 服务仅按需启动，校验 `Host` 头、静态路径穿越与请求体上限（256KB）
- **资源上限**：内存预算、并发槽、超时与进程组取消，避免失控子进程

## 项目结构

```
src/
  core/      types · config · ids · registry · discovery · router · scheduler · alerts · stress · trace
             models · model-router · gateway · metrics（本地优先模型层、统一入口与推理指标）
             approval · calibration · mcp-server（审批队列、权重校准与 MCP Server）
  adapters/  base · stdio · http · mcp
  cli/       index · spec · format · ui（loopback HTTP 工作台服务）
  tui/       app · render · state
ui/          index.html · style.css · app.js（零构建 Web 工作台）
test/        单元 + mock MCP/模型服务 + 真实 CLI 端到端（64 用例）
examples/    两阶段分发、并发批次与真实 Ollama 预算压测演示
scripts/     eval-3b.mjs 与 eval-3b-prompts.json（3B 本地提示词评测）
eval-reports/  3b-prompt-eval.json / .html 与 screenshots/（可视化报告与演示截图）
docs/DESIGN.md  完整设计文档
```

## 测试

```bash
npm test   # 先 build，再跑 node --test 全量套件
npm run typecheck
```

64/64 用例通过，覆盖 Registry CRUD 与去重、Router 打分与硬淘汰、Scheduler 预算/并发/FIFO 等待/超时/取消、压力分级与告警去重/升级/持久化、确定性压测、stdio/http/mcp 三类 Adapter、模型 provider 持久化与 `0600` 权限、本地优先模型路由与云降级、SSE/JSON 推理、会话持久化与统一 Gateway、GUI API/静态资源/路径穿越/Host 校验/压测回放、CLI 端到端与 TUI、审批队列与历史决策权重校准、agentctl MCP Server（stdio + Streamable HTTP）。

## 路线图

| 阶段 | 状态 | 内容 |
|---|---|---|
| P0 | ✅ | 注册表、发现、Router、Scheduler、stdio/http Adapter、Trace、CLI |
| P1 | ✅ | MCP Adapter、dispatch 线性编排、并发 batch、交互式 TUI、压力分级与告警、确定性压测 |
| P2 | ✅ | 本地优先模型层与统一任务 Gateway、Orca 式 Web 工作台与 `agenthub` Tauri WebView 集成、真实 Ollama 预算压测演示 |
| P2+ | ✅ | 历史决策权重校准、审批流（人工审批队列与审计） |
| P3 | ✅ | 将 agentctl 自身以 MCP Server 形式对外暴露（11 工具、stdio + loopback HTTP） |

详细设计见 [docs/DESIGN.md](./docs/DESIGN.md)。
