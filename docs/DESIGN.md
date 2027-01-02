# agentctl — 本地优先 Agent 工作台设计文档

| 项 | 值 |
|---|---|
| 状态 | Approved v0.1；P0/P1/P2 已实现；v0.2 定位修订详见 §17 |
| 日期 | 2026-12-23（评审通过 2026-12-24；v0.2 修订 2026-12-30） |
| 定位 | 本地优先的 Agent 工作台：统一任务入口调度本机所有 Agent 与模型（本地模型为主、云模型兜底），兼具控制平面与可观测性 |
| 约束 | 本地优先、密钥仅存本地、单用户、可解释、人确认后执行 |
| 技术栈 | Node.js 22 + TypeScript + SQLite + YAML + 零构建 Web GUI |

---

## 0. 评审记录：6 项核心决策（已通过）

| # | 决策点 | 建议默认值 | 影响 |
|---|---|---|---|
| D1 | 项目位置：独立仓库 vs 并入 LSH | 独立仓库 `agentctl`，通过只读 JSON/SQLite 与 LSH 互通 | 决定仓库与发布方式 |
| D2 | 路由算法：确定性打分 vs LLM 决策 | MVP 用确定性打分（可解释、零成本、离线） | 决定 Router 实现复杂度 |
| D3 | 任务执行模型：CLI 子进程 vs 长驻 daemon | MVP 纯短生命周期 CLI 进程，任务状态落 SQLite | 决定是否要常驻服务与端口 |
| D4 | 命令执行确认：默认 dry-run vs 默认执行 | `route` 永远 dry-run；`run` 对 `sideEffects` 非 none 的任务强制 `--yes` | 安全边界 |
| D5 | 数据目录 | `~/.local/share/agentctl/`（macOS 亦可读） | 决定配置与产物路径 |
| D6 | 桌面 UI 时机 | MVP 不做 UI；V1 复用 `zcode/agenthub` Tauri 壳 | 决定 MVP 交付面 |

> 评审结论：D1–D6 全部同意，按上表默认实现。

---

## 1. 目标与非目标

### 1.1 目标

1. **统一注册表**：把本机所有可承担任务的 Agent（CLI 工具、HTTP 服务、MCP Server）收敛到一份可查询的清单，带能力标签、健康状态、资源画像。
2. **能力发现**：自动扫描常见配置源与端口，识别「已安装 / 在线 / 离线 / 已禁用」，离线不等于删除。
3. **任务路由**：给定自然语言任务或结构化 Task Spec，输出「选谁 + 为什么 + 不选谁」，默认只给决策不执行。
4. **任务分发与追踪**：按任务包协议把上下文交给选定 Adapter，记录全过程日志、退出码、产物路径，支持回放。
5. **资源感知**：本机 M1 Pro 32GB 统一内存下，防止并发加载多个大模型导致 OOM 或排队超时。

### 1.2 非目标（MVP 阶段明确不做）

- 不做模型路由（**v0.2 已修订**：新增内置本地优先模型层与云 provider，见 §17；OmniRoute / OrcaRouter 可继续作为 provider 挂载）
- 不重复 LSH 的 L1/L2/L3 健康探针与 auto-scan 实现（只读复用其结果）
- 不做 Agent 之间的自由对话或无限递归编排
- 不做云端同步、多机协同、用户系统
- 不做桌面 UI（**v0.2 已修订**：提供 loopback Web 工作台并可挂 `agenthub` WebView，见 §17）

### 1.3 本机实测基线（2026-12-23 探测）

| 类别 | 实测存在 | 说明 |
|---|---|---|
| CLI | `claude` (`~/.local/bin/claude`)、`opencode`、`codex`、`hermes`、`gemini`、`ollama`、`llmfit`、`gh` | 路径分散在 `~/.local/bin` 与 `/opt/homebrew/bin` |
| HTTP 在线 | Ollama `:11434`、magpie `:3425` | 健康可达 |
| HTTP 离线但已登记 | OmniRoute `:20128`、OrcaRouter `:7001`、ChromaDB `:8100`、SearXNG `:8081` | **当前未监听**，注册表必须保留其定义并标记 `offline` |
| MCP 来源 | `~/.workbuddy/mcp.json`（4 个，均 disabled）、`~/.claude.json`（3 个）、`~/.codex/config.toml`（TOML） | 多来源、格式异构、含 disabled 状态 |
| WorkBuddy 本体 | 无 CLI 入口，通过 MCP Server 暴露 | 印证 MCP Adapter 是必需的，不能只做 CLI |

---

## 2. 核心概念模型

```
Agent        可被调度的能力单元（有唯一 id、adapter 类型、capabilities、资源画像）
 ├─ Capability   原子能力标签，如 code.edit / test.run / doc.write / search.web / model.local
 ├─ Endpoint     实际调用点（命令路径 / baseURL / MCP 启动命令）
 ├─ Health       online | offline | degraded | disabled | unknown
 └─ Resource     预估内存/显存占用、并发槽、冷启动耗时

TaskSpec     一次任务的声明式描述（目标、输入、约束、验收、副作用等级）
 ├─ TaskRun      TaskSpec 的一次执行实例（状态机、时间线、资源快照）
 └─ Artifact     TaskRun 产出的文件/日志/结构化结果，统一落在 artifacts/<runId>/

Plan          多任务编排（phase 序列 + 依赖关系），MVP 仅支持线性阶段
```

**关键抽象原则**：三类 Adapter 只在「如何启动、如何传输入、如何取输出」上不同；对上层一律暴露同一个 `AgentAdapter` 接口和统一的 `RunResult`。

---

## 3. 架构与模块边界

```
┌──────────────────────────────────────────────────────────────┐
│ 入口层   agentctl CLI (Commander)          [V1: agenthub UI] │
├──────────────────────────────────────────────────────────────┤
│ 控制平面                                                     │
│   Discovery ──> Registry ──> Router ──> Scheduler ──> Trace  │
│                    ↑                                         │
│             LSH probe snapshot (只读)                        │
├──────────────────────────────────────────────────────────────┤
│ 适配层   StdioCliAdapter | HttpAdapter | McpStdioAdapter      │
├──────────────────────────────────────────────────────────────┤
│ 被管资源 本机 CLI / HTTP 服务 / MCP Server / 工作目录与仓库   │
└──────────────────────────────────────────────────────────────┘
```

| 模块 | 职责 | 明确不负责 |
|---|---|---|
| `discovery` | 扫 PATH、已知配置源、本地端口、LSH 快照，产出候选清单 | 不做健康探测的细节实现 |
| `registry` | SQLite CRUD、身份去重、手工覆盖、状态机 | 不存密钥 |
| `router` | 能力匹配 + 确定性打分 + 解释输出 | 不启动进程、不调用 LLM |
| `scheduler` | 并发槽、内存预算、超时、取消、阶段编排 | 不做跨机分发 |
| `adapter/*` | 协议转换、stdio/HTTP/MCP 调用、输出归一化 | 不做任务语义判断 |
| `trace` | 结构化日志、时间线、产物归档、回放 | 不做日志聚合服务 |

---

## 4. Registry 数据模型（SQLite）

> Node 22.23.4 内置 `node:sqlite`；实现时先验证是否需要 `--experimental-sqlite`，若运行时不稳则回退 `better-sqlite3`，对上层仓储接口无影响。

```sql
PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;

CREATE TABLE agents (
  id              TEXT PRIMARY KEY,              -- 稳定 slug，如 claude-code / ollama
  display_name    TEXT NOT NULL,
  adapter         TEXT NOT NULL CHECK (adapter IN ('stdio','http','mcp')),
  source          TEXT NOT NULL,                 -- path | config | port | lsh | manual
  source_ref      TEXT,                          -- 配置文件路径或 URL，便于溯源
  endpoint        TEXT NOT NULL,                 -- 命令路径 / baseURL / MCP 启动命令
  args_json       TEXT NOT NULL DEFAULT '[]',
  env_allowlist   TEXT NOT NULL DEFAULT '[]',    -- 允许透传的环境变量名，不含值
  capabilities    TEXT NOT NULL DEFAULT '[]',    -- Capability 标签数组
  health          TEXT NOT NULL DEFAULT 'unknown'
                  CHECK (health IN ('online','offline','degraded','disabled','unknown')),
  last_seen_at    TEXT,
  mem_estimate_mb INTEGER NOT NULL DEFAULT 0,    -- 预估峰值内存；0 表示未知/不限制
  max_concurrency INTEGER NOT NULL DEFAULT 1,
  cold_start_ms   INTEGER NOT NULL DEFAULT 0,
  cost_tier       TEXT NOT NULL DEFAULT 'local'  -- local | free | paid | unknown
                  CHECK (cost_tier IN ('local','free','paid','unknown')),
  priority        INTEGER NOT NULL DEFAULT 100,  -- 路由加分，越小越优先
  enabled         INTEGER NOT NULL DEFAULT 1,
  notes           TEXT,
  created_at      TEXT NOT NULL,
  updated_at      TEXT NOT NULL
);

CREATE TABLE agent_probes (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  agent_id    TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  checked_at  TEXT NOT NULL,
  latency_ms  INTEGER,
  status      TEXT NOT NULL,
  detail_json TEXT
);
CREATE INDEX idx_probes_agent_time ON agent_probes(agent_id, checked_at DESC);

CREATE TABLE tasks (
  id            TEXT PRIMARY KEY,                -- task_<ulid>
  title         TEXT NOT NULL,
  spec_json     TEXT NOT NULL,                   -- 原始 TaskSpec
  state         TEXT NOT NULL
                CHECK (state IN ('draft','routed','queued','running','succeeded','failed','cancelled')),
  selected_agent TEXT,
  decision_json TEXT,                            -- Router 的完整打分解释
  created_at    TEXT NOT NULL,
  updated_at    TEXT NOT NULL
);

CREATE TABLE runs (
  id           TEXT PRIMARY KEY,                 -- run_<ulid>
  task_id      TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  agent_id     TEXT NOT NULL,
  attempt      INTEGER NOT NULL DEFAULT 1,
  started_at   TEXT NOT NULL,
  ended_at     TEXT,
  exit_code    INTEGER,
  duration_ms  INTEGER,
  mem_peak_mb  INTEGER,
  log_path     TEXT,
  artifacts_dir TEXT,
  error        TEXT
);
CREATE INDEX idx_runs_task ON runs(task_id, attempt);

CREATE TABLE lsh_snapshots (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  imported_at TEXT NOT NULL,
  source_path TEXT NOT NULL,
  payload_json TEXT NOT NULL
);
```

### 4.1 身份去重规则

按优先级：`source_ref + endpoint` 精确匹配 → 规范化 `basename(endpoint)` + `adapter` 匹配 → 人工 `id` 覆盖。手工条目（`source = 'manual'`）永远覆盖自动发现结果，且 `scan` 不删除手工条目。

### 4.2 能力标签词表（MVP v1）

| 标签 | 含义 | 典型 Agent |
|---|---|---|
| `code.read` / `code.edit` | 读写代码仓库 | claude-code, opencode, codex, hermes |
| `test.run` | 执行构建与测试 | 同上 |
| `shell.exec` | 本地命令执行 | 同上 |
| `doc.write` | 文档撰写与整理 | claude-code, gemini, workbuddy-mcp |
| `search.web` | 联网检索 | 具备联网工具的 Agent |
| `model.local` | 本地模型推理 | ollama |
| `model.route` | 模型网关（供其他 Agent 调用） | omniroute, orcarouter |
| `embedding` | 向量化 | ollama(bge-m3) |
| `knowledge.query` | 知识库检索 | anythingllm, openviking |
| `mcp.tools` | 暴露 MCP 工具集 | 各 MCP Server |

---

## 5. Discovery 发现器规范

扫描来源按 `source` 分层，逐条产出候选并记录 `source_ref`：

| 来源 | 扫描方式 | 备注 |
|---|---|---|
| `path` | 内建 Agent 清单（`claude`/`opencode`/`codex`/`hermes`/`gemini`/`ollama`/`gh`）+ `PATH` 与 `~/.local/bin`、`/opt/homebrew/bin` | 不盲目扫全盘；`--probe` 时才跑 `--version` 做验证 |
| `config` | `~/.workbuddy/mcp.json`、`~/.claude.json` 的 `mcpServers`、`~/.codex/config.toml` `[mcp_servers.*]`、`~/.config/opencode/` | 解析 `disabled` 字段并保持其状态，不擅自启用 |
| `port` | 已知本地端口表（11434 Ollama、20128 OmniRoute、7001 OrcaRouter、8100 ChromaDB、8081 SearXNG、3425 magpie） | TCP 探活 300ms 超时；不通则写 `offline` 而非删除 |
| `lsh` | 只读导入 LSH 的 scan/probe 快照（路径可配置，缺省跳过） | 仅补充健康与端口信息，不作为唯一发现源 |
| `manual` | `agentctl agent add` 手写条目 | 最高优先级 |

**扫描行为**：
- `agentctl scan` 默认不修改 `health` 为 `online` 的既有记录，只更新 `last_seen_at` 与新增候选；`--probe` 才主动发健康请求。
- `agentctl scan --prune` 才会把连续 N 次（默认 30 天）未见的自动条目标为 `offline`，**永不物理删除**。
- 所有发现结果输出 diff 摘要：新增 / 状态变化 / 未变化，便于评审。

---

## 6. Adapter 接口规范

### 6.1 统一契约

```ts
export interface AdapterContext {
  agent: AgentRecord;
  input: string;                 // 归一化后的任务提示词/请求体
  cwd: string;                   // 工作目录
  artifactsDir: string;          // 本轮产物目录
  timeoutMs: number;
  signal: AbortSignal;           // 取消信号
  env: Record<string, string>;   // 仅 env_allowlist 内的变量
  onLog: (chunk: LogChunk) => void;
}

export interface RunResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  artifacts: string[];           // 相对 artifactsDir 的路径
  startedAt: string;
  endedAt: string;
  peakMemMb?: number;
  error?: string;
}

export interface AgentAdapter {
  readonly kind: 'stdio' | 'http' | 'mcp';
  probe(ctx: Pick<AdapterContext, 'agent' | 'timeoutMs'>): Promise<ProbeResult>;
  run(ctx: AdapterContext): Promise<RunResult>;
  cancel(runId: string): Promise<void>;
}
```

### 6.2 三类 Adapter 细节

| Adapter | 调用方式 | 输入约定 | 输出归一化 | 特殊注意 |
|---|---|---|---|---|
| `stdio` | `spawn(endpoint, [...args, ...taskArgs], { cwd, env, stdio })` | TaskSpec 的 `prompt` 作为 stdin 或末尾位置参数（由 `args_json` 中的 `{{input}}` 占位符决定） | stdout + exitCode + 退出前自动归档 cwd 内指定 artifacts  glob | 杀进程组（`detached: true` + `process.kill(-pid)`）；禁止 shell 拼接，杜绝注入 |
| `http` | `fetch(baseURL + path, { method, headers, body })` | OpenAI 兼容 `/v1/chat/completions` 或自定义路径（由 `args_json` 配置） | `choices[0].message.content` + usage | 仅允许 loopback 地址（`127.0.0.1` / `::1` / `localhost`）；超时与重试（最多 1 次） |
| `mcp` | stdio NDJSON 或 Streamable HTTP（按 `endpoint` 自动选择）JSON-RPC 2.0：`initialize` → `notifications/initialized` → `tools/list` → `tools/call` | `input` 为 JSON `{"tool": "...", "arguments": {...}}` 时显式调用；普通文本按 `inputSchema` 自动映射到首个 string 参数并选择首个工具 | `content[].text` 合并 + `isError` 判定（isError 视为 exit 1） | 握手超时 5s；工具清单缓存到 `agent_probes.detail_json`；HTTP 型强制 loopback、支持 JSON/SSE 与 `Mcp-Session-Id`；stdio 用进程组取消；`argsJson` 支持对象形式 `{args, tool, toolArgs, env, transport}` |

### 6.3 统一安全策略

- **不落库密钥**：只记录 env 变量名白名单，真实值来自运行时进程环境或 `~/.agentctl/secrets`（权限 0600，不进 git）。
- **输入不拼 shell**：所有 stdio 调用一律 `spawn` 数组参数。
- **输出限流**：单轮 stdout/stderr 上限 10MB，超出截断并标记 `truncated`；日志逐块写盘而非全量驻留内存。
- **网络边界**：HTTP Adapter 默认拒绝非 loopback host，除非 `agentctl agent add --allow-remote` 显式登记。

---

## 7. Task Spec 定义（YAML）

```yaml
# task.yaml
version: 1
id: task_review_pr_20261223       # 可选，缺省生成 ULID
title: 审查 agentctl 设计文档并列出评审问题
description: |
  从架构完整性、安全边界、MVP 范围三个角度审阅 DESIGN.md，
  输出不超过 10 条可执行评审意见。

input:
  prompt: "请审阅 docs/DESIGN.md ..."   # 归一化后传给 Adapter
  files: ["docs/DESIGN.md"]             # 相对 cwd，随任务记录便于溯源

constraints:
  cwd: "/path/to/agentctl"
  prefer: ["claude-code", "hermes"]     # 软偏好，加分不强制
  exclude: []                           # 硬排除
  requiredCapabilities: ["code.read", "doc.write"]
  maxBudgetMb: 4096                     # 本任务允许的最大预估内存
  timeoutMs: 600000
  maxDepth: 1                           # 编排深度上限，硬上限 2

sideEffects: none                       # none | read_only | writes_files | external
                                        # external 必须 --yes 才执行
acceptance:
  - "输出结构化问题清单"
  - "不修改任何仓库文件"

artifacts:
  # 执行完成后从 cwd 收集并归档到 artifacts/<runId>/
  collect: ["review-*.md"]
```

### 7.1 字段校验规则

| 字段 | 必填 | 约束 |
|---|---|---|
| `version` | 是 | 固定 `1` |
| `title` | 是 | 非空，≤120 字符 |
| `input.prompt` | 是（或 `input.file` 指向含提示词的文本文件） | 非空 |
| `constraints.requiredCapabilities` | 否 | 必须是 §4.2 词表内标签 |
| `constraints.maxDepth` | 否 | 整数 0..2，默认 1；超过 2 直接拒绝 |
| `sideEffects` | 是 | 枚举值；决定确认策略 |
| `acceptance` | 否 | 字符串数组，仅作为路由上下文与人工核对清单，**MVP 不做自动验收判定** |

---

## 8. Router：确定性打分（决策 D2）

**原则**：可解释、离线可用、零 token 成本。不做「LLM 选 LLM」的套娃。

```
score(agent, task) =
    + 40   * capabilityCoverage       # requiredCapabilities 命中比例，缺一即淘汰
    + 20   * healthFactor             # online=1.0, degraded=0.5, offline/unknown=0
    + 15   * resourceFit              # mem_estimate_mb <= maxBudgetMb ? 1.0 : 淘汰
    + 10   * preferenceBonus          # prefer 命中=1.0，exclude 命中直接淘汰
    + 10   * costTierWeight           # local=1.0, free=0.8, paid=0.4, unknown=0.5
    +  5   * priorityNormalized       # (200 - priority)/200，clamp 0..1
    - 15   * coldStartPenalty         # cold_start_ms > 10000 时扣分
    - 20   * loadPenalty              # 当前并发槽占用比例
```

**硬淘汰条件**：`enabled=0` / `health=disabled` / `health=offline` / `exclude` 命中 / 缺任一 `requiredCapabilities` / `mem_estimate_mb > maxBudgetMb`。（`sideEffects=external` 不在 Router 层淘汰，而在 CLI 层按 §12 强制 `--yes` 确认，避免外部动作被静默拒绝。）

**`agentctl route` 输出示例（永远 dry-run）**：

```
Task: 审查 agentctl 设计文档并列出评审问题
Required: code.read, doc.write | Budget: 4096MB | Side effects: none

RANK  AGENT        ADAPTER  SCORE  REASON
  1   claude-code  stdio    92.4   capabilities 2/2 · online · local · preference +10
  2   hermes       stdio    87.1   capabilities 2/2 · online · preference +10
  3   gemini       stdio    74.6   capabilities 2/2 · online · paid -6

EXCLUDED
  ollama          missing doc.write
  omniroute       offline (port 20128 not listening)
```

加 `--json` 输出完整 `decision_json`（含各维度分项），便于写入 `tasks.decision_json` 和后续审计。

---

## 9. Scheduler 与资源预算

| 机制 | MVP 规则 |
|---|---|
| 全局内存预算 | 默认 `0.75 * 物理内存`（本机约 24GB），可通过 `--mem-budget` 覆盖；`mem_estimate_mb` 未知的 Agent 按保守值 2048MB 计 |
| 并发槽 | 全局默认 `2`；单 Agent 受自身 `max_concurrency` 限制；Ollama 单 slot 特性在 registry 中写死 `max_concurrency=1` |
| 队列 | SQLite 持久化 FIFO，按 `priority` 排序；进程重启后可恢复 `queued` 任务 |
| 超时 | 任务级 `timeoutMs` + Adapter 级握手超时，超时发 `AbortSignal` 并杀进程组 |
| 编排深度 | `maxDepth` 硬上限 2；禁止 Agent 直接调用 `agentctl run`（避免递归） |
| 锁 | SQLite 文件锁 + 单 writer 进程；并发执行由 `scheduler` 内部排队，不依赖外部守护进程 |

> 针对本机已踩过的坑：`qwen3-coder:latest` 在 registry 中预设 `mem_estimate_mb=20480`、`max_concurrency=1`、`cold_start_ms=13000`。预算机制会自然阻止它与另一个大模型同时加载。

---

## 10. Trace / Artifacts / 审计

```
~/.local/share/agentctl/
├── registry.db                    # 注册表 + 任务 + 运行记录
├── runs/
│   └── run_<ulid>/
│       ├── stdout.log             # 逐块落盘
│       ├── stderr.log
│       ├── meta.json              # TaskSpec + decision_json + 资源快照
│       └── artifacts/             # 按 artifacts.collect 归档
├── scheduler-alerts.jsonl         # 压力/拒绝/超时告警（追加写，跨 CLI 进程保留）
└── config.toml                    # 全局配置（预算、已知端口、LSH 快照路径）
```

- `agentctl logs <taskId|runId> [--follow] [--tui]` 读取结构化时间线，或进入交互式 TUI 日志浏览器。
- `agentctl tui [id]` 打开左右分栏 TUI 日志浏览器（运行列表 + stdout/stderr/timeline 切换、搜索高亮、跟随尾部、定时轮询）；零第三方终端依赖，非 TTY 输出单帧静态快照，退出时恢复 raw mode 与光标。
- `agentctl history [--json]` 查询历史运行：任务、选定 Agent、耗时、退出码、峰值内存。
- 所有 `route` 决策落库，即使未执行，用于后续校准打分权重。

---

## 11. CLI 命令契约

| 命令 | 说明 | 关键 flag |
|---|---|---|
| `agentctl scan` | 发现并更新注册表 | `--probe`、`--prune`、`--json`、`--dry-run` |
| `agentctl status [agent]` | 查看健康、资源画像、最近运行 | `--json` |
| `agentctl agent list / show / add / edit / disable / remove` | 注册表管理 | `--capability`、`--adapter`、`--allow-remote` |
| `agentctl capabilities [agent]` | 查看能力标签与匹配 Agent | `--json` |
| `agentctl mcp tools <agent>` | 执行 `tools/list` 并缓存工具清单到 probe 历史 | `--timeout`、`--json` |
| `agentctl mcp call <agent> <tool>` | 执行 `tools/call`（`isError` 退出码 7） | `--args '<json>'`、`--timeout`、`--json` |
| `agentctl route <task.yaml \| "自然语言">` | **永远 dry-run**，输出排序与理由 | `--json`、`--prefer`、`--exclude`、`--budget` |
| `agentctl run <task.yaml \| "自然语言">` | 路由 → 确认 → 执行 → 归档 | `--agent`（跳过路由）、`--yes`、`--cwd`、`--timeout`、`--json` |
| `agentctl dispatch <plan.yaml>` | 线性多阶段编排，逐阶段落盘汇总并支持回放 | `--yes`、`--dry-run`、`--json` |
| `agentctl plans` / `plans show <planId>` | 列出/查看编排计划与阶段级回放 | `--json` |
| `agentctl batch <batch.yaml>` | 并发批次分发、资源预算与 FIFO 等待队列 | `--dry-run`、`--yes`、`--fail-fast`、`--json` |
| `agentctl scheduler [status]` | 调度器压力分级、瓶颈原因与告警计数 | `--warn-ratio`、`--critical-ratio`、`--json` |
| `agentctl scheduler alerts` | 查看/清空跨进程告警历史 | `--limit`、`--clear`、`--json` |
| `agentctl scheduler stress` | 确定性合成压测（虚拟 Agent，不启动子进程） | `--tasks`、`--concurrency`、`--budget`、`--wait-timeout`、`--hold-ms`、`--seed`、`--json` |
| `agentctl tui [id]` | 交互式 TUI 日志浏览器（非 TTY 静态快照） | `--stream`、`--width`、`--height`、`--poll` |
| `agentctl logs <id>` / `history` / `artifacts <id>` | 可观测性 | `--follow`、`--tui`、`--stream`、`--json` |
| `agentctl lsh import <path>` | 只读导入 LSH 快照 | `--dry-run` |

**Plan Spec（version 1）**：`phases[]` 每项可配置 `title`、`task`（自然语言或 task.yaml 路径）、`agent`（指定则跳过路由）、`capability`、`prefer`、`exclude`、`budget`、`timeout`、`cwd`、`sideEffects`、`passOutput`（将上一阶段 stdout 注入当前 prompt）、`artifacts`（`{collect:[...]}` 或字符串数组）。任一阶段失败即短路，`runs/plans/<planId>.json` 记录完整阶段结果，`plans show` 可回放。

**退出码约定**：`0` 成功；`1` 通用错误；`2` 参数/校验错误；`3` 无可用 Agent；`4` 需要 `--yes` 确认；`5` 超时；`6` 被取消；`7` 上游 Agent 非零退出。

**输出规范**：默认人类可读表格；所有命令支持 `--json` 输出稳定 JSON Schema，供脚本与 V1 UI 消费。

---

## 12. 安全与权限边界

1. **人确认优先**：`route` 永远不执行；`run` 遇到 `sideEffects != none` 且未传 `--yes` 时退出码 4 并打印将执行的命令/请求摘要。
2. **白名单环境**：只透传 `env_allowlist` 中的变量，避免把整份 `process.env`（含各类 API Key）无差别传给子进程。
3. **禁用状态尊重**：MCP 配置里 `disabled: true` 的条目在注册表中保持 `disabled`，除非用户显式 `agentctl agent enable <id>`。
4. **不代发外部消息**：邮件、IM、Git push 等外部动作必须 `sideEffects: external` + `--yes`，MVP 不提供自动审批。
5. **审计可追溯**：每条运行记录含完整 TaskSpec、路由决策、启动命令摘要（不含密钥）、时间戳与产物路径。

---

## 13. 与现有项目的集成边界

| 项目 | 关系 | 具体接口 |
|---|---|---|
| **LSH** | 上游数据源 | 只读导入其 scan/probe 快照（JSON 路径可配）；不写 LSH 的数据、不改其探针逻辑 |
| **OmniRoute / OrcaRouter** | 下层模型网关 | 作为 `http` Agent 登记；`agentctl` 只调度任务，不参与模型选择 |
| **`zcode/agenthub`** | V1 UI 宿主 | 通过 `agentctl status --json` / `history --json` 或只读 SQLite 读取数据，V1 再定 |
| **Ollama** | 首个真实 `http` Adapter 验证对象 | `/api/tags` 探活 + `/v1/chat/completions` 调用，预设资源画像 |
| **Claude Code / opencode / hermes** | 首批 `stdio` Adapter 验证对象 | `which` + `--version` 探活，预设能力标签 |

---

## 14. 范围与里程碑

| 阶段 | 内容 | 验收标准 |
|---|---|---|
| **P0（MVP，本次）** | 仓库骨架、Registry DDL、Discovery（path/config/port）、`scan`、`status`、`agent` 管理、Router 打分、`route`、stdio/http Adapter、`run`、Trace/artifacts | 在本机跑 `scan` 发现 ≥8 个 CLI + ≥2 个在线服务 + ≥4 个 MCP；`route` 输出可解释排序；`run` 能真实调起一个本地 Agent 并归档日志 |
| **P1（已完成）** | MCP Adapter 完整实现（stdio/HTTP `tools/list` + `tools/call`）、`mcp tools` / `mcp call` CLI、`dispatch` 线性编排与计划回放、`lsh import`、并发调度与内存预算收紧、TUI 日志 | **已达成**：两阶段分发（本机 MCP `run_code` 计算 → 本地 report agent 生成 Markdown 报告）真实跑通并回放，`examples/two-phase-plan.yaml` 提供可复现演示；并发 `batch` 调度（全局并发槽、内存预算、物理空闲内存底线、FIFO 等待队列、等待超时、峰值统计、fail-fast 取消）已实现，`examples/concurrent-batch.yaml` 与 `runs/batches/<batchId>.json` 汇总落盘；零依赖交互式 TUI 日志浏览器（分栏运行列表、日志流切换、搜索高亮、跟随尾部、非 TTY 静态降级）已实现；调度器压力分级（normal/warning/critical）、告警去重与级别升级、JSONL 跨进程持久化、确定性压测 `scheduler stress` 已实现；48/48 测试通过 |
| **P2（已完成）** | 本地优先模型层、统一任务 Gateway、Orca 式 Web 工作台与 `agenthub` 集成、真实 Ollama 预算压测演示 | **已达成**：`models.ts` / `model-router.ts` 探测 Ollama/llama.cpp/OpenAI 兼容 provider，支持四种策略与云降级；`gateway.ts` 统一任务入口与会话持久化；`agentctl ui` 本地 loopback Web 工作台（统一任务/对话入口 + 运维视图），零前端构建依赖；`--register-agenthub` 幂等写入 `AgentHub/platforms.json`；`examples/ollama-budget-demo.mjs` 使用真实 Ollama Agent 资源画像（20480MB）完成预算/排队/超时/告警演示；58/58 测试通过 |

**明确延期**：多机分发、Agent 间自由对话与递归编排、自动验收判定、云端同步、历史决策权重校准与审批流、MCP Server 形式对外暴露。

---

## 15. 仓库结构与技术选型

```
agentctl/
├── package.json                 # bin: agentctl -> dist/cli.js
├── tsconfig.json
├── src/
│   ├── cli/                     # Commander 命令注册、输出格式化、ui.ts（loopback HTTP 服务）
│   ├── core/
│   │   ├── types.ts             # Agent / TaskSpec / RunResult 类型
│   │   ├── registry.ts          # SQLite 仓储
│   │   ├── discovery/           # path / config / port / lsh 扫描器
│   │   ├── router.ts            # 确定性打分
│   │   ├── scheduler.ts         # 预算、队列、超时、压力指标
│   │   ├── alerts.ts            # 压力分级、告警去重与升级、JSONL 解析
│   │   ├── stress.ts            # 确定性合成压测引擎
│   │   ├── models.ts            # 本地/云 provider 探测、推理与 0600 密钥存储
│   │   ├── model-router.ts      # 本地优先模型打分与云降级
│   │   ├── gateway.ts           # 统一任务入口、会话持久化与 Agent/模型分发
│   │   └── trace.ts             # 日志与产物
│   ├── adapters/                # stdio / http / mcp
│   ├── tui/                     # app（raw mode 控制器）· render · state
│   └── config.ts                # 默认配置与已知清单
├── ui/                          # index.html · style.css · app.js（零构建 Web 面板）
├── examples/                    # 两阶段分发、并发批次、Ollama 预算压测演示
├── docs/DESIGN.md
└── test/                        # 单元测试 + mock agent 集成测试 + UI API 测试
```

选型理由：TypeScript 与用户既有前端栈一致；Commander + yaml 轻量无框架负担；SQLite 单文件零运维、天然契合本地优先；不引入 LangGraph/Mastra 等重型编排框架，因为 MVP 只需要确定性的任务路由与线性执行。

---

## 16. 评审检查点

请重点确认：

1. **D1～D6 六个决策**（§0）是否照建议执行；
2. **能力标签词表**（§4.2）是否需要增删，尤其是否要区分「本地 CLI Agent」与「MCP 工具」的不同授权级别；
3. **Router 权重**（§8）是否符合直觉：`capabilityCoverage` 40 分是否过高，是否应把健康权重提高；
4. **内存预算策略**（§9）：`mem_estimate_mb` 靠手工预置 + 启发式，是否接受「MVP 先预置本机已知 Agent，未知按 2048MB 保守估计」；
5. **Task Spec 字段**（§7）是否够用，是否需要加 `retry` / `onFailure` / `env` 覆盖；
6. **MVP 边界**（§14）是否要收得更小（例如先只做 `scan` + `status` + `route`，把 `run` 推到 P1）。

---

## 17. v0.2 定位修订：本地优先 Agent 工作台（2026-12-30）

v0.1 把 `agentctl` 定位为「运维视角的控制平面」，但实际使用诉求是 **Orca 式每日打开即派活的 GUI**：统一入口调度本机所有 Agent 与模型，本地模型为主、云模型支持。底层注册表、Discovery、Router、Scheduler、Adapter、Trace 全部保留，新增三层：

| 模块 | 职责 | 关键契约 |
|---|---|---|
| `src/core/models.ts` | Ollama `/api/tags` + `/api/ps`、llama.cpp / OpenAI 兼容 `/v1/models` 探测；JSON 与 SSE 推理兼容；provider 配置 0600 落盘 | `probeModels()`、`runModelInference()`、`sanitizeProviderForApi()`（永不回传 `apiKey`） |
| `src/core/model-router.ts` | `local-first` / `local-only` / `auto` / `cloud-only`；能力匹配、已加载加成、内存预算过滤、云模型降级 | `decideModel()` 输出 `selected`、`ranked`、`fallbackUsed`、`reason` |
| `src/core/gateway.ts` | 一句话任务 → `auto` 判断模型直连推理或 Agent 分发，可手动锁定模型/Agent；多轮消息与虚拟模型调度槽 | `submit()`、`SessionStore`（`sessions/<id>.json`，0600） |

GUI 主界面改为三栏工作台：左侧会话/Agent/模型库/监控入口、中央统一输入与消息流、右侧选中模型/Agent/执行轨迹；原运维视图降为二级标签。CLI 新增 `chat` 与 `models` 命令，与 GUI 共用 `Gateway`。

安全边界相应扩展：远程云 provider 必须 HTTPS；provider 密钥仅存本地 `0600` 文件且不进入 SQLite、路由决策或 API 响应；模型推理同样经过 Scheduler 虚拟槽，受内存预算与并发上限约束。

**验证**：58/58 测试通过（新增 `test/gateway.test.ts` 覆盖 provider 权限与密钥隔离、四种模型策略、SSE/JSON 推理、会话持久化、模型/Agent 双路径与 UI API）。

---

## 18. v0.3 治理层与 MCP Server（2026-12-31）

在 v0.2 工作台与本地优先模型层之上补齐两项治理能力，并把控制平面自身反向暴露给外部 MCP 客户端：

| 模块 | 职责 | 关键契约 |
|---|---|---|
| `src/core/approval.ts` | 持久化人工审批队列（`approvals.jsonl`），风险分级、prompt 摘要哈希、15 分钟 TTL、一次性消费与审计 | `create()`、`decide()`、`consume()`、`expireStale()` |
| `src/core/calibration.ts` | 基于 `registry.db` 运行成功率/延迟与 `metrics.jsonl` 推理吞吐生成可解释打分修正，Laplace 平滑，默认关闭 | `buildCalibrationReport()`、`calibrateRouteDecision()`、`calibrateModelDecision()` |
| `src/core/mcp-server.ts` | 将 agentctl 自身暴露为 MCP Server（JSON-RPC 2.0 / NDJSON stdio 与 loopback Streamable HTTP） | `handleMcpRpc()`、`startMcpStdioServer()`、`startMcpHttpServer()`、11 个 `agentctl_*` 工具 |

关键约束：
- `sideEffects !== 'none'` 的任务在 Gateway 层先入审批队列；`approvalSource` 区分 `cli` / `ui` / `mcp`；MCP 客户端显式禁止 `skipApproval`
- 权重校准仅作用于未显式锁定 `modelId` / `agentId` 的自动路由，每条打分原因追加 `history calibration +Δ` 以保留可解释性
- MCP Server 的 stdio 传输只在 stdout 输出 JSON-RPC（日志走 stderr）；HTTP 传输强制 loopback 监听、校验 `Host` 头、256KB 请求体上限与 `Mcp-Session-Id`；provider 密钥永不进入工具响应

**验证**：64/64 测试通过（新增 `test/governance.test.ts` 4 用例、`test/mcp-server.test.ts` 2 用例，含真实 stdio 子进程握手、审批边界、HTTP Host 校验与密钥隔离）。

---

## 19. 3B 本地提示词评测资产（2027-01-03）

为验证本地 3B 模型（Qwen2.5-3B Q4_K_M / llama.cpp）在真实 Gateway 链路上的能力边界，
新增可复现评测工具与可视化报告，并把截图纳入 portfolio 演示：

| 文件 | 职责 |
|---|---|
| `scripts/eval-3b-prompts.json` | 6 维度 / 11 用例固定提示词集，附确定性 checker（contains / regex / json-valid / json-field / max-chars 等） |
| `scripts/eval-3b.mjs` | 经 `agentctl chat --mode model --policy local-only` 真实派发，读取 `sessions/*.json` 吞吐/延迟/token 与 `fallbackUsed`，输出 JSON + 自包含 HTML 报告 |
| `eval-reports/3b-prompt-eval.{json,html}` | 实测报告：综合质量分 82.6、Checker 通过率 84.6%、平均 47.4 tok/s、平均 3020 ms、0 降级 / 0 错误 |
| `eval-reports/screenshots/*.png` | 评测报告页、工作台主界面、本地/云对比面板三张 portfolio 截图 |

设计约束：
- 固定 `--mode model` 隔离 Agent 分发路径（`auto` 会把部分代码/规划类提示词路由到本机 `magpie` Agent，那不是模型本身的能力）
- 固定 `local-only` 策略，确保 0 云端外发；采样参数与模型路径从 llama.cpp `/props` 读取并写入报告以支持复现
- 瞬态网络错误最多重试 2 次并记录 `retries`；实测 0 重试
- 低分用例（多步算术推理、负向约束遵循）如实保留，作为 3B 能力边界的面试讲解素材
