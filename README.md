<p align="center">
  <img src="assets/readme/hero.svg" width="100%" alt="Fy1 Memory: 面向 Antigravity 2.0 与各类 MCP 编程智能体的本地跨会话长期记忆引擎。以人类可读 Markdown 卡片为单一真源，结合本地 Qwen3-0.6B ONNX 向量与代码级 SQLite FTS5 混合召回、后台无感提炼与 Dreaming 整理，以及原生侧边栏管理面板。">
</p>

<p align="center">
  给 <strong>Antigravity 2.0</strong> 和你本机所有 MCP 编程助手共用的本地长期记忆库：<br>
  每条记忆都是可读可改的 Markdown 卡片，按需秒级召回，不再换个窗口就从头踩坑。
</p>

<p align="center">
  <a href="https://github.com/Fy1ng/Fy1Memory/actions/workflows/ci.yml"><img src="https://img.shields.io/github/actions/workflow/status/Fy1ng/Fy1Memory/ci.yml?branch=main&style=flat-square&label=CI&labelColor=18181b" alt="CI 状态"></a>
  <img src="https://img.shields.io/badge/MCP-stdio%202024--11--05-8b5cf6?style=flat-square&labelColor=18181b" alt="MCP Protocol 2024-11-05">
  <img src="https://img.shields.io/badge/Antigravity-2.0%20Desktop-3b82f6?style=flat-square&labelColor=18181b" alt="Antigravity 2.0 桌面端">
  <img src="https://img.shields.io/badge/Node.js-%3E%3D22.18-10b981?style=flat-square&labelColor=18181b" alt="Node.js &gt;= 22.18">
  <img src="https://img.shields.io/badge/%E6%9C%AC%E5%9C%B0%E5%90%91%E9%87%8F-Qwen3--0.6B%20ONNX-f59e0b?style=flat-square&labelColor=18181b" alt="本地 Qwen3-0.6B ONNX">
  <a href="LICENSE"><img src="https://img.shields.io/badge/%E8%AE%B8%E5%8F%AF-MIT-f4f4f6?style=flat-square&labelColor=18181b" alt="MIT License"></a>
</p>

<p align="center">
  <strong>简体中文</strong> | <a href="README.en.md">English</a> · <a href="llms.txt"><code>llms.txt</code></a> · <a href="docs/INSTALL_AGENT.md">Agent 安装指南</a>
</p>

<p align="center">
  <a href="#三步开始">三步开始</a> ·
  <a href="#mcp-server-setup">跨客户端 MCP 接入</a> ·
  <a href="#核心能力">核心能力</a> ·
  <a href="#和常见方案相比">对比</a> ·
  <a href="#怎么工作">怎么工作</a> ·
  <a href="#不适合的情况">不适合的情况</a> ·
  <a href="#常见问题">常见问题</a>
</p>

> 既可作为 **Antigravity 2.0 原生插件**运行（生命周期自动召回 + 常驻本地向量 Sidecar + 侧边栏可视化面板），也可作为**标准 `stdio` MCP Server** 接入 **Claude Code、Cursor、Claude Desktop、Windsurf、OpenAI Codex CLI、Gemini CLI** 等客户端，多工具共享同一份本地记忆库；不修改客户端安装包（`app.asar`），可与 [`Fy1 AGY Retitle`](https://github.com/Fy1ng/Fy1AgyRetitle)、[`agy-powertools`](https://github.com/WhiteBr1ck/agy-powertools) 等插件稳定共存。
>
> <sub>独立开源项目，与 Google LLC、Anthropic 等无隶属或背书关系；文中涉及的产品名称仅用于兼容性说明。</sub>

<p align="center">
  <img src="assets/readme/before-after.svg" width="100%" alt="传统无记忆或手塞长规则 vs 装上 Fy1 Memory 后：左侧换会话或切 Worktree 即失忆重踩坑、全量塞入规则浪费上下文且多工具割裂；右侧按需精准召回相关卡片、100% 本地 Markdown 存储并自动归并重复记忆，多款 MCP 编程工具共享同一记忆库。">
</p>

## 这是什么

日常用 AI 写代码时，最耗心力的往往不是新问题，而是**重复交待旧背景**：本机环境偏好、代码里看不出的架构取舍、昨天刚排完的隐蔽死胡同，新开一个会话或切个 Git Worktree 就忘得一干二净。把所有经验全塞进静态 `AGENTS.md` 会让无关任务也背上大段上下文噪声；把工程对话传给第三方云端记忆服务又有隐私顾虑。

Fy1 Memory 把跨会话记忆做成了一套**纯本地、看得见、不添乱**的记忆库：

- **每条记忆都是本地 Markdown 文件**：所有记忆以带 Frontmatter 的 `.md` 卡片保存在本机目录，编辑器随时可改、Git 随时可备，SQLite 索引只是加速层，删掉也能一键从 Markdown 完整还原。
- **语义 + 代码标识符双通道精准召回**：在本地 CPU 运行量化版 `Qwen3-Embedding-0.6B` ONNX 向量模型，配合针对中文与代码专门调校的 FTS5 分词检索——既懂自然语言语义，又分得清 `foo_bar` 与 `--gemini-dir`，不相关的问题保持**零注入零打扰**。
- **后台无感沉淀 + 全家编程工具互通**：在 Antigravity 2.0 中对话结束自动提炼高价值经验，并定期通过 **Dreaming** 归并重复的自动卡片（绝不动你手动锁定的记忆）；同时提供标准 `stdio` MCP 接口，让 Claude Code、Cursor、Codex 读写同一份本地记忆。

## 和常见方案相比

| | 手写长 `AGENTS.md` | 云端记忆服务 | 通用 JSON / 图谱 MCP | **Fy1 Memory** |
| --- | --- | --- | --- | --- |
| 数据归属与可读性 | 本地纯文本 | 对话上传第三方云端 | 多为大 JSON 或黑盒库 | **100% 本地独立 Markdown 卡片 + 可重建索引** |
| 检索与上下文开销 | 每轮全量塞入 | 云端向量检索 | 子串匹配或纯向量 | **本地 `Qwen3-0.6B` 向量 + 代码分词混合召回，无关零注入** |
| Git 多 Worktree | 需跨分支同步 | 常按文件夹硬切分 | 无项目隔离或按路径硬分 | **自动追溯 Git 主仓，所有并行 Worktree 共享项目记忆** |
| 维护方式 | 纯手工增删 | 云端黑盒改写 | 仅靠模型记得调工具 | **后台静默提炼 + Dreaming 自动去重（保护手动卡片）** |
| 多客户端支持 | 仅单工具规则文件 | 需配云端 API Key | 支持 MCP 客户端 | **Antigravity 原生 Hook/侧栏 UI + 全系 MCP 客户端同库互通** |

## 三步开始

<p align="center">
  <img src="assets/readme/steps.svg" width="100%" alt="三步上手 Fy1 Memory：第一步发一句话给 Agent 或运行安装命令；第二步照常写代码自动召回与沉淀；第三步在侧边栏面板或多款 MCP 客户端中共享管理与一键恢复。">
</p>

> 环境要求：本机已安装 **Node.js `>= 22.18.0`**（使用内置 `node:sqlite`，支持 Windows、macOS、Linux）。

### 方式一：复制给 Agent 自动安装（推荐）

把下面这段话直接发给 Antigravity、Claude Code、Cursor 或 Codex：

> 请帮我安装并配置 Fy1 Memory：https://github.com/Fy1ng/Fy1Memory 。请先阅读 README.md 和 docs/INSTALL_AGENT.md，按我当前的客户端完成依赖安装与插件或 MCP 注册，保留现有的配置与记忆数据，不要强制关闭正在运行的客户端；完成后检查一次 `memory_status` 并告诉我结果。

详细安全边界见 [Agent 安装指南](docs/INSTALL_AGENT.md)。

### 方式二：安装为 Antigravity 2.0 原生插件（完整体验）

```bash
git clone https://github.com/Fy1ng/Fy1Memory.git
cd Fy1Memory
npm ci --omit=dev
npm run install-plugin
```

首次安装后，在 Antigravity 的 **Customizations -> Plugins** 页面启用 **Fy1 Memory**（或重启一次客户端），侧边栏面板、首轮自动召回与后台提炼即刻生效。后续覆盖更新只需 `git pull && npm run install-plugin`，已有记忆卡片与配置均完整保留。

<a id="mcp-server-setup"></a>

### 方式三：接入 Claude Code / Cursor / Codex 等任意 MCP 客户端

完成上面的 `git clone` 与 `npm ci --omit=dev` 后，把 `scripts/mcp-server.mjs` 注册到其他支持 MCP 的客户端，即可与 Antigravity **实时共享同一个本地记忆库**（请将 `/ABSOLUTE/PATH/TO/Fy1Memory` 换为实际绝对路径，Windows 下如 `C:/Users/YourName/Fy1Memory`）：

**Claude Code CLI**：

```bash
claude mcp add --scope user fy1-memory -- node --no-warnings /ABSOLUTE/PATH/TO/Fy1Memory/scripts/mcp-server.mjs
```

**Cursor / Claude Desktop / Windsurf / Gemini CLI / Cline**（写入对应 `mcp.json` / `claude_desktop_config.json` / `settings.json`）：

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

**OpenAI Codex CLI**（写入 `~/.codex/config.toml`）：

```toml
[mcp_servers.fy1-memory]
command = "node"
args = ["--no-warnings", "/ABSOLUTE/PATH/TO/Fy1Memory/scripts/mcp-server.mjs"]
```

### 日常怎么用（4 个标准 MCP 工具）

装好后无需记命令，正常用自然语言对话即可（例如“记住以后这个仓库提交前先跑集成测试”“查一下上次解决 Windows 句柄占用的办法”）。所有客户端统一获得以下 4 个 MCP 工具：

| 工具名 | 属性 | 作用 |
| --- | --- | --- |
| `memory_save` | 写入 | 保存或更新个人偏好（`user`）、协作纠偏（`feedback`）、项目决策（`project`）、排错踩坑（`dead_end`）或参考入口（`reference`），自动拦截明文密钥 |
| `memory_search` | 只读 | 基于本地 `Qwen3-Embedding-0.6B` ONNX 向量 + SQLite FTS5 BM25 混合搜索全局与当前项目记忆 |
| `memory_forget` | 软归档 | 将过时或错误的记忆标记为归档（`archived`）或已替代（`superseded`），保留原始 Markdown 历史可随时恢复 |
| `memory_status` | 只读 | 查看本地 Sidecar 状态、向量模型就绪情况、记忆卡统计与后台提炼队列 |

## 核心能力

- **Git Worktree 同仓记忆自动打通**：自动向上识别 Git 共同仓库根路径，无论你在主目录还是十几个并行 Worktree 分支间切换，项目专属记忆自动汇聚到同一项目池，同时与全局个人习惯清晰分层。
- **不添乱的零噪召回护栏**：仅在高置信相关时按需注入最多 4 张卡片；同一会话绝不重复塞入同一张卡片；超过 7 天未更新的项目记忆会自动附带“行动前先核对现网文件”提示，防止旧记忆误导新代码。
- **用完即焚的后台提炼与 Dreaming 整理**：默认在独立隔离环境中复用本机 Antigravity 登录静默提炼（临时会话用完立即物理清理，绝不污染你的聊天侧边栏），也可随时切到 DeepSeek、本地 Ollama 等任意 OpenAI 兼容接口，或关闭后台提炼仅保留显式存取。
- **原生侧边栏与全屏记忆管理中心**：在 Antigravity 内直接按归属/分类/重要度筛选、多字段排序、可视化新建与编辑（带并发哈希保护，后台任务绝不覆盖你正在编辑的内容）、软归档一键还原，以及手动触发 Dreaming 整理。

## 怎么工作

<p align="center">
  <img src="assets/readme/architecture.svg" width="100%" alt="运行时架构：左侧 Antigravity 生命周期 Hook、原生 Web 面板与外部 MCP 客户端接入中间的本地记忆引擎；记忆引擎负责 Qwen3-0.6B ONNX + FTS5 混合检索、隐私脱敏及后台异步提炼与 Dreaming；右侧以本地 Markdown 卡片为单一真源，配合可随时重建的 SQLite 索引与跨进程锁落盘。">
</p>

1. **热通路优先 + 离线无缝兜底**：当 Antigravity Sidecar 常驻运行时，Hook 与所有外部 MCP 客户端自动走本机鉴权回环接口，直接复用内存中已预热的 `Qwen3-0.6B` 向量模型；即使未开桌面端，任意 MCP 客户端也能通过跨进程文件锁安全直连同一套 Markdown 与 SQLite BM25 索引，新写入卡片会在下次 Sidecar 启动时自动补齐向量。
2. **决不卡住主对话**：工具链中间轮次在 `< 5ms` 内直接跳过；冷启动离线回退严格限制在毫秒级预算内返回，绝不拖慢打字与响应。
3. **纯文本兜底**：`~/.gemini/antigravity/plugin_data/fy1-memory/memory/`（可通过环境变量 `FY1_MEMORY_DATA_DIR` 或配置项 `memoryRoot` 自定义到任意本地同步目录）下的 `.md` 文件永远是唯一真源。

## 不适合的情况

- **需要跨多台电脑实时云端同步**：本项目坚持 100% 本地运行、不附带任何云端服务器；如需多机共享，可将 `memoryRoot` 指向你自己的 Git 私有仓库或同步盘目录。
- **完全不想下载约 600 MB 本地向量模型**：可以在设置或 `config.json` 中把 `embedding.enabled` 设为 `false`，插件会自动退化为纯 SQLite FTS5 代码分词检索（零模型下载，依然可用）。
- **只用其他编辑器、未安装 Antigravity**：标准 `stdio` MCP 记忆存取与检索完全可用，但首轮生命周期无感注入 Hook 与内嵌侧边栏面板为 Antigravity 2.0 桌面端原生特性。

## 常见问题

<details>
<summary>首次启用时本地 Qwen3 向量模型下载较慢怎么办？</summary>

<br>

模型只需在首次启动时下载一次并永久缓存在本地数据目录 `models/` 下（默认限制 4 线程推理，不抢占编译 CPU）。国内网络可在面板设置或 `~/.gemini/antigravity/plugin_data/fy1-memory/config.json` 中配置镜像源：

```json
{
  "embedding": {
    "hfEndpoint": "https://hf-mirror.com",
    "numThreads": 4
  }
}
```

</details>

<details>
<summary>怎么让后台自动提炼不消耗 Antigravity 额度，或者只用手动记忆？</summary>

<br>

在侧边栏 **Fy1 Memory -> 设置** 面板（或 `config.json`）中可将后台模型切到任意 OpenAI 兼容接口（如 DeepSeek 或本机 Ollama，API Key 仅保存在受本机用户权限保护的 `secrets.json` 中）；如果你只希望在明确调用 `memory_save` 时才记笔记，将 `llm.provider` 设为 `"off"` 即可彻底关闭后台自动提炼与 Dreaming。

</details>

<details>
<summary>Dreaming 自动整理会不会把我自己特意保存的重要规则删掉？</summary>

<br>

不会。所有通过对话显式保存（`memory_save`）或在管理面板手动新建/编辑过的卡片都会标记为受保护来源，Dreaming 只允许归并后台自动提炼产生的重复卡片，且所有归并均为软状态流转，原始 Markdown 内容随时可在面板中查看与一键恢复。

</details>

## 隐私与数据

- **零遥测、零暗网请求**：无任何统计上报逻辑；除首次拉取开源 ONNX 权重及你自行选择的提炼模型外，所有索引与向量计算均在本机离线完成。
- **敏感凭据拦截与脱敏**：显式写入含 API Key、Bearer Token、私钥或明文密码的内容会被直接拒绝；后台提炼只读取用户需求与最终文本回复（剔除工具原始大日志），并在送往模型前强制执行正则脱敏与提示词注入过滤。
- **本机鉴权隔离**：内部回环服务仅绑定 `127.0.0.1`，强制校验 256-bit 随机令牌、精确 `Host` 头并拒绝任何带浏览器 `Origin` 的网页探测请求。

## 关联项目与许可

- 推荐搭配姊妹插件 [**Fy1 AGY Retitle**](https://github.com/Fy1ng/Fy1AgyRetitle)（Antigravity 2.0 侧边栏自动命名、64 枚高清矢量图标、顶部待处理收件箱与单项目未读免打扰）。
- 友情链接：[LINUX DO](https://linux.do) — 新的理想型社区。
- 本项目基于 [MIT License](LICENSE) 开源。
