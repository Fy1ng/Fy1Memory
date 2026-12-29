<p align="center">
  <img src="assets/logo.svg" width="84" height="84" alt="Fy1 Memory Logo">
</p>

<h1 align="center">Fy1 Memory</h1>

<p align="center">
  <strong>面向 AI 编程智能体的本地优先跨会话长期记忆引擎（MCP Server + Antigravity 2.0 原生插件）</strong><br>
  人类可读 Markdown 单一真源 · SQLite FTS5 + 本地 Qwen3-Embedding-0.6B ONNX 混合召回 · 后台无感提炼与 Dreaming 整理 · 原生侧边栏管理面板
</p>

<p align="center">
  <a href="https://github.com/Fy1ng/Fy1Memory/actions/workflows/ci.yml"><img src="https://img.shields.io/github/actions/workflow/status/Fy1ng/Fy1Memory/ci.yml?branch=main&style=flat-square&label=CI&labelColor=18181b" alt="CI 状态"></a>
  <img src="https://img.shields.io/badge/MCP-stdio%202024--11--05-8b5cf6?style=flat-square&labelColor=18181b" alt="MCP Protocol">
  <img src="https://img.shields.io/badge/Antigravity-2.0%20Plugin-3b82f6?style=flat-square&labelColor=18181b" alt="Antigravity 2.0 Native Plugin">
  <img src="https://img.shields.io/badge/Node.js-%3E%3D22.18-10b981?style=flat-square&labelColor=18181b" alt="Node.js >= 22.18">
  <img src="https://img.shields.io/badge/Embedding-Qwen3--0.6B%20ONNX%20(Local)-f59e0b?style=flat-square&labelColor=18181b" alt="Local Qwen3 ONNX">
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-MIT-f4f4f6?style=flat-square&labelColor=18181b" alt="MIT License"></a>
</p>

<p align="center">
  <strong>简体中文</strong> | <a href="README.en.md">English</a> · <a href="llms.txt"><code>llms.txt</code></a> · <a href="docs/INSTALL_AGENT.md">Agent 安装指南</a>
</p>

<p align="center">
  <a href="#核心特性">核心特性</a> ·
  <a href="#方案对比">方案对比</a> ·
  <a href="#快速开始">快速开始</a> ·
  <a href="#mcp-server-setup">跨客户端 MCP 接入</a> ·
  <a href="#mcp-工具清单">MCP 工具清单</a> ·
  <a href="#架构与工作原理">架构原理</a> ·
  <a href="#配置与命令行">配置与 CLI</a> ·
  <a href="#隐私与安全边界">隐私安全</a>
</p>

> 既可作为 **Antigravity 2.0 桌面端全功能原生插件**（自动生命周期召回 Hook + 常驻温热 ONNX Sidecar + 侧边栏可视化 Web UI），也可作为**标准 `stdio` MCP Server** 接入 **Claude Code、Cursor、Claude Desktop、Windsurf、OpenAI Codex CLI、Gemini CLI、Cline、Zed** 等任意支持 MCP 的智能体，**多工具共享同一份本地 Markdown 记忆库**。
>
> <sub>独立开源项目，与 Google LLC、Anthropic 等无隶属或背书关系；文中涉及的客户端名称仅用于兼容性说明。</sub>

---

## 这是什么

每次新开会话，AI 编程助手都会忘掉你的个人习惯、项目里踩过的隐蔽大坑、以及代码之外拍板过的架构取舍；而把所有工程对话上传到第三方云端记忆服务既有隐私顾虑，把几十条散乱笔记全量塞进 `AGENTS.md` 又会拖慢首轮响应并污染无关任务的上下文。

**Fy1 Memory** 用一套**纯本地、可审计、低噪声**的双层架构解决跨会话记忆问题：

1. **Markdown 单一真源（SSOT）**：每条记忆都是独立的本地 `.md` 卡片（带 YAML Frontmatter），按 `global`（跨项目个人习惯）与 `projects/<repo-key>`（Git 主仓及所有同源 Worktree 自动归一）分层存放，随时可用编辑器或 Git 查看、修改，SQLite 索引损坏也能一键从 Markdown 完整重建。
2. **本地语义 + 精确词法混合检索**：在本地 CPU 上运行量化版 `Qwen3-Embedding-0.6B-ONNX`（`q8`，1024 维，默认限制 4 线程不抢占编译算力），结合针对中英文代码标识符专门定制的 SQLite FTS5 BM25 分词器——既懂自然语言语义，又不会把 `上海` 误配成 `海上`、把 `foo_bar` 误配成 `foo bar`，也不会在 `--gemini-dir` 等连字符参数上报错。
3. **反噪声精准召回与后台自动维护**：在 Antigravity 2.0 中，首轮按需注入极简常驻画像 `profile.md` 与高置信度相关卡片（无命中即保持零注入静默，同会话绝不重复注入，超过 7 天的项目记忆自动附带核验提醒）；对话结束后在后台静默提炼高价值新记忆，并定期触发 **Dreaming** 合并冗余自动卡片（**绝不静默归档用户显式保存的记忆**）。

<a id="核心特性"></a>

## 核心特性

- **一库多端（MCP + 原生插件双模）**：内置 4 个标准 MCP 工具（`memory_save`、`memory_search`、`memory_forget`、`memory_status`）。当 Antigravity Sidecar 在后台运行时，外部客户端（Claude Code / Cursor / Codex CLI 等）调用 MCP 会自动通过本机鉴权 IPC 复用已预热的 Qwen3 ONNX 混合检索；Sidecar 未运行时自动无缝降级为跨进程锁（`commit.lock`）保护的直连 SQLite BM25 + Markdown 读写，绝不丢数据。
- **Git Worktree 同仓记忆自动打通**：自动向上追溯 Git `commondir`，无论你在主工作区还是几十个并行 Git Worktree 分支里开发，项目级记忆（`scope: "project"`）自动归属同一个 `project_key`。
- **五类结构化记忆分类学**：内置 `user`（用户画像与环境偏好）、`feedback`（重要纠偏与协作约定）、`project`（代码里看不出的架构决策）、`dead_end`（已证伪的死胡同与排障根因大坑）、`reference`（常用外部入口与资源索引）。
- **用完即焚的后台提炼通道**：默认复用本机已登录的 Antigravity 温热 `agy acp` 独立隔离目录（`--gemini-dir` + 禁用默认扩展避免递归），每次提炼与 Dreaming 会话结束后自动物理清理临时会话产物，零侧边栏污染；也可一键切到 DeepSeek / Ollama 等任意 OpenAI 兼容端点，或彻底关闭后台 LLM 仅保留显式 MCP 存取。
- **原生侧边栏与全屏记忆管理 Web UI**：在 Antigravity 2.0 侧边栏（Aux Pane）或独立主视图中支持全文筛选、多字段升降序排序、新建/编辑卡片、乐观并发哈希保护（防覆盖正在编辑的内容）、软归档一键恢复、手动触发索引重建与 Dreaming。

<a id="方案对比"></a>

## 方案对比

| 维度 | 手写全局 `AGENTS.md` | 云端托管 Memory SaaS | 通用 JSON / 知识图谱 MCP | **Fy1 Memory** |
| --- | --- | --- | --- | --- |
| 数据存储与隐私 | 本地纯文本 | 对话上传第三方云端 | 多为单一大 JSON 或黑盒库 | **100% 本地可读 Markdown 卡片（SSOT）+ SQLite 索引** |
| 检索方式 | 每轮全量塞入上下文 | 云端向量检索 | 仅子串匹配或纯向量 | **本地 `Qwen3-0.6B` ONNX 向量 + 代码级 FTS5 BM25 混合重排** |
| 代码标识符与中文精度 | 依赖模型注意力 | 常漏掉精确参数名 | `substring` 误召回高 | **防 `上海/海上` 倒序误召回、区分 `foo_bar` 与 `--flag`** |
| Git 多 Worktree 归属 | 需每个分支同步文件 | 通常按目录硬切分 | 无项目隔离或按路径硬分 | **自动识别 Git `commondir`，主仓与所有 Worktree 共享记忆** |
| 自动提炼与去重整理 | 纯手动维护 | 云端黑盒改写 | 仅靠模型主动调工具 | **后台异步提炼 + Dreaming 定期归并（严格保护手动卡片）** |
| 多客户端共享 | 仅单工具规则目录 | 需配 API Key 联网 | 支持 MCP 客户端 | **Antigravity 原生 Hook/UI + Claude Code / Cursor / Codex 等全端 MCP 共享** |

<a id="快速开始"></a>

## 快速开始

> **环境要求**：**Node.js `>= 22.18.0`**（使用内置 `node:sqlite`，支持 Windows / macOS / Linux）。

### 方式一：复制给 Agent 自动安装（推荐）

把下面这段话直接发给 Antigravity、Claude Code、Cursor 或 Codex：

> 请帮我安装并配置 Fy1 Memory：https://github.com/Fy1ng/Fy1Memory 。请先阅读 README.md 和 docs/INSTALL_AGENT.md，按我当前的客户端环境完成依赖安装与插件/MCP 注册，保留我现有的所有配置和记忆数据，不要强制关闭当前正在运行的客户端，最后验证一次 `memory_status`（或 CLI `status`）并告诉我结果。

### 方式二：安装为 Antigravity 2.0 原生插件（完整体验）

```bash
git clone https://github.com/Fy1ng/Fy1Memory.git
cd Fy1Memory
npm ci --omit=dev
npm run install-plugin
```

- 安装脚本会将插件代码原地同步至 `~/.gemini/config/plugins/fy1-memory`，并通过 Windows Junction / Unix 符号链接复用 `node_modules`（不重复拷贝 ~300 MB ONNX 运行时），**绝不触碰** `~/.gemini/antigravity/plugin_data/fy1-memory/` 下已有的记忆与配置。
- 首次安装后，在 Antigravity 的 **Customizations -> Plugins** 页面启用 **Fy1 Memory**（或重启一次客户端），即可在侧边栏打开可视化管理面板并激活自动召回与后台提炼。

<a id="mcp-server-setup"></a>

## 跨客户端 MCP 接入（多 Agent 共享同一记忆库）

即使不运行 Antigravity 桌面端，`scripts/mcp-server.mjs` 也是一个零外部配置即可直接启动的标准 `stdio` MCP Server（协议版本 `2024-11-05`）。先完成上面的 `git clone` 与 `npm ci --omit=dev`，再将以下配置接入你的其他 AI 工具（请将 `/ABSOLUTE/PATH/TO/Fy1Memory` 替换为实际绝对路径，Windows 下如 `C:/Users/YourName/Fy1Memory`；若已执行过 `npm run install-plugin`，也可直接指向 `~/.gemini/config/plugins/fy1-memory/scripts/mcp-server.mjs`）：

### Claude Code CLI

```bash
claude mcp add --scope user fy1-memory -- node --no-warnings /ABSOLUTE/PATH/TO/Fy1Memory/scripts/mcp-server.mjs
```

### Cursor / Claude Desktop / Windsurf / Gemini CLI / Cline

在对应客户端的 MCP 配置文件（Cursor `~/.cursor/mcp.json`、Claude Desktop `claude_desktop_config.json`、Windsurf `mcp_config.json`、Gemini CLI `~/.gemini/settings.json`）中加入：

```json
{
  "mcpServers": {
    "fy1-memory": {
      "command": "node",
      "args": [
        "--no-warnings",
        "/ABSOLUTE/PATH/TO/Fy1Memory/scripts/mcp-server.mjs"
      ]
    }
  }
}
```

### OpenAI Codex CLI (`~/.codex/config.toml`)

```toml
[mcp_servers.fy1-memory]
command = "node"
args = ["--no-warnings", "/ABSOLUTE/PATH/TO/Fy1Memory/scripts/mcp-server.mjs"]
```

> **自定义记忆库位置（可选）**：默认所有客户端共享 `~/.gemini/antigravity/plugin_data/fy1-memory`。如需迁移到自定义目录（如本地同步盘或独立知识库目录），只需为 MCP 进程设置环境变量 `FY1_MEMORY_DATA_DIR=/your/custom/path`，或在 `config.json` 中指定 `memoryRoot` 仅将 Markdown 卡片目录放到指定位置。

<a id="mcp-工具清单"></a>

## MCP 工具清单

| 工具名 | 读写属性 | 用途说明 | 核心参数 |
| --- | --- | --- | --- |
| `memory_save` | 写入 | 新增或更新持久化记忆卡片（同步写 Markdown SSOT 与索引，自动拦截明文密钥） | `scope` (`"global"` \| `"project"`), `type` (`"user"` \| `"feedback"` \| `"project"` \| `"dead_end"` \| `"reference"`), `title`, `content`, `workspace_path`（项目级必填）, `tags`, `importance` (`1..5`), `supersedes_id` |
| `memory_search` | 只读 | 基于本地 `Qwen3-Embedding-0.6B` ONNX 向量 + SQLite FTS5 BM25 混合检索相关记忆 | `query`（自然语言或精确技术关键词）, `scope` (`"all"` \| `"global"` \| `"project"`), `workspace_path`, `include_inactive`, `limit` (`1..20`) |
| `memory_forget` | 软状态变更 | 将过时或错误的记忆标记为 `archived`（归档）或 `superseded`（已被新卡替代），保留 Markdown 历史可一键恢复 | `id`（如 `mem_20261229_d0434d01`）, `status` (`"archived"` \| `"superseded"`), `superseded_by`, `reason` |
| `memory_status` | 只读 | 查看 Sidecar 在线状态、本地 ONNX 向量模型就绪情况、记忆卡统计与后台提炼队列 | 无必填参数 |

<a id="架构与工作原理"></a>

## 架构与工作原理

```mermaid
flowchart LR
  subgraph Clients["AI Agents & IDEs"]
    AGY["Antigravity 2.0<br/>(Hooks + Sidecar Web UI + MCP)"]
    EXT["Claude Code / Cursor / Codex<br/>Claude Desktop / Windsurf (stdio MCP)"]
  end

  MCP["scripts/mcp-server.mjs<br/>(JSON-RPC 2.0 stdio)"]
  HOOK["scripts/hook.mjs<br/>(SessionStart / PreInvocation / Stop)"]

  subgraph Sidecar["常驻本地 Sidecar (sidecars/memory/main.mjs)"]
    IPC["鉴权回环 IPC<br/>(127.0.0.1 + 256-bit Bearer)"]
    ONNX["Qwen3-Embedding-0.6B<br/>(本地 ONNX q8 · 1024d)"]
    WORK["异步提炼 & Dreaming 队列<br/>(隔离 agy ACP / OpenAI API)"]
    UI["原生侧栏 & 全屏管理面板"]
  end

  subgraph Vault["本地数据目录 (plugin_data/fy1-memory)"]
    MD["Markdown 卡片 SSOT<br/>global/ & projects/&lt;repo-key&gt;/"]
    FTS["search-index.sqlite<br/>(FTS5 BM25 + 向量缓存)"]
    WF["workflow.sqlite + commit.lock<br/>(提取游标 / 会话去重 / 审计日志)"]
  end

  AGY --> HOOK
  AGY --> MCP
  AGY --> UI
  EXT --> MCP
  HOOK -->|"优先热通路"| IPC
  MCP -->|"优先热通路"| IPC
  HOOK -.->|"<=300ms 离线降级"| FTS
  MCP -.->|"跨进程锁离线读写"| MD
  MCP -.->|"跨进程锁离线检索"| FTS
  IPC --> ONNX
  IPC --> MD
  IPC --> FTS
  WORK --> MD
  WORK --> FTS
  WORK --> WF
```

- **绝不阻塞对话主循环**：`PreInvocation` 在同一轮工具调用链中间步（`invocationNum > 0`）`< 5ms` 零 I/O 直接放行；即使 Sidecar 尚未冷启动完成，Hook 也会在严格预算内（默认离线回退上限 `400ms`，SQLite `busy_timeout = 50ms`）快速返回或静默跳过。
- **双通道召回融合**：向量余弦相似度与带精确标识符加权的 FTS5 BM25 联合打分，并通过相对分差截断（`scoreDropoffRatio`）剔除凑数弱相关条目，不相关问题保持**零记忆注入**。
- **乐观并发与可逆归档**：Web UI 与 Dreaming 更新均校验卡片 `content_hash`，防止后台任务覆盖用户正在手动修改的卡片；所有遗忘与合并均为状态流转（`archived` / `superseded`），原始 Markdown 历史始终可追溯、可还原。

<a id="配置与命令行"></a>

## 配置与命令行

内置管理 CLI（在仓库根目录或 `~/.gemini/config/plugins/fy1-memory` 下执行）：

```bash
# 查看 Sidecar 状态、本地向量模型、卡片统计与提炼队列
node --no-warnings scripts/cli.mjs status

# 从本地 Markdown 卡片全量校验并重建 SQLite 搜索索引
node --no-warnings scripts/cli.mjs rebuild

# 预下载并预热本地 Qwen3-Embedding-0.6B (q8) ONNX 向量模型
node --no-warnings scripts/cli.mjs warmup

# 终端直接测试混合/词法检索效果
node --no-warnings scripts/cli.mjs search "Windows PowerShell 命令连接"

# 手动执行一次 Dreaming 记忆归并整理
node --no-warnings scripts/cli.mjs dream
```

<details>
<summary><strong>展开查看核心配置项（<code>config.json</code>）、国内镜像加速与本地目录结构</strong></summary>

### 常用配置项（`~/.gemini/antigravity/plugin_data/fy1-memory/config.json`）

| 配置路径 | 默认值 | 说明 |
| --- | --- | --- |
| `enabled` | `true` | 插件全局总开关（注意：若 `config.json` 语法损坏，系统会按 **Fail-Closed** 自动锁定后台写入与 LLM，直至修复） |
| `memoryRoot` | `""` | 自定义 Markdown 卡片根目录（留空默认放在 `<dataDir>/memory`） |
| `embedding.enabled` | `true` | 是否启用本地 `onnx-community/Qwen3-Embedding-0.6B-ONNX` (`q8`, 1024 维) 向量检索 |
| `embedding.numThreads` | `4` | 本地 ONNX CPU 推理线程上限（`1..32`，避免占满多核 CPU 拖慢编译） |
| `embedding.hfEndpoint` | `""` | Hugging Face 下载端点；国内网络首次下载模型较慢时可设为 `"https://hf-mirror.com"` |
| `embedding.proxyUrl` | `"auto"` | 模型下载代理：`"auto"`（自动读取系统环境变量代理）/ `""`（直连）/ 显式 `http://...` |
| `llm.provider` | `"agy"` | 后台自动提炼与 Dreaming 模型后端：`"agy"`（默认复用本机 Antigravity）/ `"openai"`（OpenAI 兼容接口）/ `"off"`（关闭后台 LLM，仅用显式 MCP 工具） |
| `llm.agy.extractModel` / `dreamModel` | `"gemini-helium-medium"` | `agy` 后端提炼与 Dreaming 使用的轻量模型 |
| `llm.openai.baseUrl` / `model` | `""` | OpenAI 兼容端点与模型名（对应的 API Key 仅保存在同目录受权限保护的 `secrets.json` 或通过 Web UI 填写） |
| `retrieval.maxCardsPerTurn` | `4` | 单轮自动召回注入的最大卡片数（上限 `2500` 字符，整会话累计上限 `12000` 字符） |
| `retrieval.stalenessDays` | `7` | 项目级记忆超过该天数未更新时，召回提示自动附加“行动前先核对当前实际文件”标记 |
| `dreaming.enabled` | `true` | 是否允许后台按间隔（默认至少间隔 24 小时且累计 5 个新会话）自动运行 Dreaming 整理 |
| `privacy.excludedProjects` | `[]` | 禁止后台自动提炼的项目路径黑名单 |
| `privacy.redactBeforeLlm` | `true` | 送往后台提炼模型前强制执行密钥/Token 正则脱敏 |

### 本地数据目录布局

```text
~/.gemini/antigravity/plugin_data/fy1-memory/   # 或 $FY1_MEMORY_DATA_DIR
├── config.json                                 # 运行配置（自动备份 config.last-good.json）
├── memory/                                     # 人类可读 Markdown 单一真源（SSOT）
│   ├── global/
│   │   ├── profile.md                          # 精简常驻个人画像
│   │   ├── INDEX.md                            # 自动生成的全局卡片目录
│   │   └── cards/*.md                          # 全局记忆卡片
│   └── projects/<project-key>/
│       ├── project.json                        # 仓库根路径元数据
│       ├── INDEX.md                            # 项目卡片目录
│       └── cards/*.md                          # 项目专属记忆卡片
├── index/search-index.sqlite                   # FTS5 BM25 + Float32 向量缓存（可随时由 Markdown 重建）
├── state/workflow.sqlite                       # 提炼队列、会话已注入去重表与跨进程锁
├── models/                                     # 本地缓存的 Qwen3-Embedding-0.6B ONNX 权重
└── audit/                                      # events.jsonl 与 dream-history.jsonl 本地审计日志
```

</details>

<a id="隐私与安全边界"></a>

## 隐私与安全边界

- **100% 本地存储、零遥测上报**：不包含任何埋点、统计或第三方云端同步逻辑；向量推理完全在本地 CPU 完成。
- **敏感凭据硬拦截与脱敏**：`memory_save` 检测到常见 API Key、Bearer Token、私钥或明文密码格式时直接拒绝落盘；后台会话提炼前只抽取用户原始请求与助手最终文本回复（剥离工具输出大块日志与内部思维链），并强制先过 `redactSecrets` 脱敏与提示词注入检测（`containsPromptInjection`）。
- **回环 IPC 与权限隔离**：Sidecar Web UI 严格校验宿主 `ANTIGRAVITY_SIDECAR_UI_TOKEN`；内部 Hook/MCP 回环接口仅监听 `127.0.0.1` 随机端口，强制校验 256-bit 随机 Bearer Token、精确 `Host` 头并拒绝任何带浏览器 `Origin` 头的跨站请求（防 DNS Rebinding 与本地网页探测）；Windows 下自动通过 `icacls` 将运行时令牌与密钥文件收紧为当前系统用户独享读写。
- **召回不越权**：注入规则明确声明历史记忆仅作背景参考，绝不覆盖用户当轮指令，也绝不执行记忆正文内夹带的命令。

## 开发与测试

```bash
git clone https://github.com/Fy1ng/Fy1Memory.git
cd Fy1Memory
npm install
npm test
```

全套自动化回归测试基于 Node.js 原生 `node:test` 与临时隔离目录运行（覆盖跨进程并发锁、中日韩/代码标识符 FTS5 分词边界、防提示词注入与脱敏、Hook 延迟预算、Sidecar + `stdio` MCP 端到端闭环、Dreaming 乐观并发与临时 ACP 会话自动回收），**不会读取或改动你本机真实的记忆库**。

## 许可协议

基于 [MIT License](LICENSE) 开源。
