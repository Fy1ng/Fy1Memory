<p align="center">
  <img src="assets/logo.svg" width="84" height="84" alt="Fy1 Memory Logo">
</p>

<h1 align="center">Fy1 Memory</h1>

<p align="center">
  <strong>Local-First Cross-Session Long-Term Memory Engine for AI Coding Agents (MCP Server + Antigravity 2.0 Native Plugin)</strong><br>
  Human-Readable Markdown SSOT · SQLite FTS5 + Local Qwen3-Embedding-0.6B ONNX Hybrid Recall · Background Extraction &amp; Dreaming · Native Side-Pane Web UI
</p>

<p align="center">
  <a href="https://github.com/Fy1ng/Fy1Memory/actions/workflows/ci.yml"><img src="https://img.shields.io/github/actions/workflow/status/Fy1ng/Fy1Memory/ci.yml?branch=main&style=flat-square&label=CI&labelColor=18181b" alt="CI Status"></a>
  <img src="https://img.shields.io/badge/MCP-stdio%202024--11--05-8b5cf6?style=flat-square&labelColor=18181b" alt="MCP Protocol">
  <img src="https://img.shields.io/badge/Antigravity-2.0%20Plugin-3b82f6?style=flat-square&labelColor=18181b" alt="Antigravity 2.0 Native Plugin">
  <img src="https://img.shields.io/badge/Node.js-%3E%3D22.18-10b981?style=flat-square&labelColor=18181b" alt="Node.js >= 22.18">
  <img src="https://img.shields.io/badge/Embedding-Qwen3--0.6B%20ONNX%20(Local)-f59e0b?style=flat-square&labelColor=18181b" alt="Local Qwen3 ONNX">
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-MIT-f4f4f6?style=flat-square&labelColor=18181b" alt="MIT License"></a>
</p>

<p align="center">
  <a href="README.md">简体中文</a> | <strong>English</strong> · <a href="llms.txt"><code>llms.txt</code></a> · <a href="docs/INSTALL_AGENT.md">Agent Install Runbook</a>
</p>

<p align="center">
  <a href="#why-fy1-memory">Why Fy1 Memory</a> ·
  <a href="#comparison">Comparison</a> ·
  <a href="#quick-start">Quick Start</a> ·
  <a href="#mcp-server-setup">MCP Server Setup</a> ·
  <a href="#mcp-tools-reference">MCP Tools</a> ·
  <a href="#architecture">Architecture</a> ·
  <a href="#cli--configuration">CLI &amp; Config</a> ·
  <a href="#privacy--security">Privacy &amp; Security</a>
</p>

> Works out of the box both as a **full-featured native Antigravity 2.0 Desktop plugin** (lifecycle recall Hooks + warm local ONNX Sidecar + native Side-Pane/Sidebar Web UI) and as a **standard `stdio` Model Context Protocol (MCP) server** for **Claude Code, Cursor, Claude Desktop, Windsurf, OpenAI Codex CLI, Gemini CLI, Cline, and Zed** — letting every coding agent on your machine share **one canonical local Markdown memory vault**.
>
> <sub>Independent open-source project; not affiliated with or endorsed by Google LLC or Anthropic PBC. Product names are referenced solely for compatibility.</sub>

---

<a id="why-fy1-memory"></a>

## Why Fy1 Memory

Stateless coding sessions force you to repeat hardware preferences, workflow rules, architectural decisions, and hard-won debugging dead-ends over and over. Dumping everything into static `AGENTS.md` files bloats every prompt regardless of relevance, while cloud-hosted memory APIs send private repository conversations to third-party servers.

**Fy1 Memory** gives coding agents durable, low-noise, 100% local long-term memory:

1. **Human-Readable Markdown as Single Source of Truth (SSOT)**: Every memory card is a plain `.md` file with YAML frontmatter stored under `memory/global/cards/` or `memory/projects/<project-key>/cards/`, alongside a concise `memory/global/profile.md`. Edit cards in any editor, version them with Git, and rebuild the entire SQLite index from Markdown in one command (`node scripts/cli.mjs rebuild`).
2. **Local Semantic + Code-Aware Lexical Hybrid Retrieval**: Pairs 1024-dim quantized `Qwen3-Embedding-0.6B-ONNX` (`q8`, running 100% locally on CPU, capped at 4 threads by default) with a custom CJK- and identifier-aware SQLite FTS5 BM25 tokenizer that distinguishes `foo_bar` from `foo bar`, safely handles hyphenated CLI flags (`--gemini-dir`), and blocks character-order false positives (`上海` vs `海上`).
3. **Zero-Noise Lifecycle Recall & Dreaming Consolidation**: In Antigravity 2.0, `PreInvocation` injects relevant cards only when confidence clears strict thresholds (zero injection on unrelated prompts, `< 5ms` skip on mid-turn tool loops, `<= 300ms` offline BM25 fallback, session-level deduplication, and `> 7`-day staleness reminders). On `Stop`, background workers extract durable insights and periodically run **Dreaming** to merge duplicate auto-extracted cards — **never auto-retiring explicit user-saved cards**.

### Key Highlights

- **One Shared Local Memory Vault Across All MCP Clients**: When the Antigravity Sidecar is active, external MCP clients (Claude Code, Cursor, Codex CLI, Claude Desktop, Windsurf) automatically query it over authenticated loopback IPC for live Qwen3 ONNX + BM25 hybrid search. When Sidecar is offline, `scripts/mcp-server.mjs` seamlessly falls back to cross-process lock-safe (`commit.lock`) SQLite FTS5 BM25 + Markdown reads/writes (`embedding_dirty=1`, backfilled automatically next time Sidecar runs).
- **Git Worktree Common-Root Unification**: Resolves Git `commondir` upward so project-scoped memories (`scope: "project"`) automatically unify across your main checkout and all sibling Git worktrees.
- **5-Category Structured Memory Taxonomy**: Organizes facts into `user` (environment & personal preferences), `feedback` (workflow corrections & guardrails), `project` (non-obvious architectural decisions), `dead_end` (verified root-cause pitfalls to never repeat), and `reference` (external pointers & runbooks).
- **Ephemeral Background LLM Transport**: Uses an isolated Antigravity `agy acp` environment (`--gemini-dir` + `--include-default-customizations=false`) that purges temporary session artifacts immediately after each extraction/Dreaming run so zero bot chats leak into your IDE sidebar; optionally routes to any OpenAI-compatible API (DeepSeek, local Ollama, etc.) or turns background LLM off completely (`llm.provider: "off"`).
- **Native Side-Pane & Full-Screen Web UI**: Browse, search, multi-field sort, create, edit (with `expectedContentHash` optimistic concurrency), soft-archive/restore, rebuild indexes, and trigger Dreaming straight inside Antigravity 2.0.

<a id="comparison"></a>

## Comparison

| Capability | Static `AGENTS.md` | Cloud Memory SaaS | Generic JSON / Graph MCP | **Fy1 Memory** |
| --- | --- | --- | --- | --- |
| Storage & Ownership | Local plain text | Conversations sent to cloud | Monolithic JSON or opaque DB | **100% local Markdown cards (SSOT) + rebuildable SQLite** |
| Retrieval Engine | Full dump every turn | Remote vector DB | Substring or vector-only | **Local `Qwen3-0.6B` ONNX vectors + code-aware FTS5 BM25** |
| Exact Code Identifiers & CJK | Consumes prompt budget | Often misses exact flags | High substring noise | **Exact `foo_bar` / `--flag` matching + CJK bigram verification** |
| Git Worktrees | Manual per-branch sync | Split by folder path | Path-naive or global-only | **Automatic Git `commondir` unification across worktrees** |
| Auto-Extraction & GC | Manual editing only | Opaque cloud mutation | Agent must remember to call tool | **Async `Stop` extraction + Dreaming merge (protects explicit cards)** |
| Cross-Agent Compatibility | Tool-specific rule files | Requires cloud API keys | Standard MCP clients | **Native Antigravity Hooks/UI + stdio MCP for Claude/Cursor/Codex** |

<a id="quick-start"></a>

## Quick Start

> **Prerequisite**: **Node.js `>= 22.18.0`** (uses built-in `node:sqlite`; Windows, macOS, and Linux supported).

### Option 1: Ask Your AI Agent to Install (Recommended)

Paste this prompt into Antigravity, Claude Code, Cursor, or Codex:

> Please install and configure Fy1 Memory from https://github.com/Fy1ng/Fy1Memory. Read README.en.md and docs/INSTALL_AGENT.md first, install production dependencies, register the plugin or stdio MCP server for my current client without touching existing memory data or force-closing my running IDE, and verify with `memory_status` (or `node scripts/cli.mjs status`).

### Option 2: Install as Native Antigravity 2.0 Plugin

```bash
git clone https://github.com/Fy1ng/Fy1Memory.git
cd Fy1Memory
npm ci --omit=dev
npm run install-plugin
```

- Syncs plugin files in-place to `~/.gemini/config/plugins/fy1-memory` and links `node_modules` via a Windows Junction or Unix symlink (no duplicate 300 MB ONNX binary copies), leaving user data under `~/.gemini/antigravity/plugin_data/fy1-memory/` untouched.
- Enable **Fy1 Memory** in Antigravity under **Customizations -> Plugins** (or restart the desktop app once on first install) to activate lifecycle Hooks and the Side-Pane Web UI.

<a id="mcp-server-setup"></a>

## MCP Server Setup (Claude Code, Cursor, Claude Desktop, Windsurf, Codex, Gemini CLI)

`scripts/mcp-server.mjs` implements a zero-credential `stdio` JSON-RPC 2.0 MCP server (`2024-11-05`). Clone the repo and run `npm ci --omit=dev` once, then register `/ABSOLUTE/PATH/TO/Fy1Memory/scripts/mcp-server.mjs` (on Windows, e.g. `C:/Users/YourName/Fy1Memory/scripts/mcp-server.mjs`; if installed via Option 2, `~/.gemini/config/plugins/fy1-memory/scripts/mcp-server.mjs` also works):

### Claude Code CLI

```bash
claude mcp add --scope user fy1-memory -- node --no-warnings /ABSOLUTE/PATH/TO/Fy1Memory/scripts/mcp-server.mjs
```

### Cursor / Claude Desktop / Windsurf / Gemini CLI / Cline

Add to `~/.cursor/mcp.json`, `claude_desktop_config.json`, `~/.codeium/windsurf/mcp_config.json`, or `~/.gemini/settings.json`:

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

> **Custom Vault Location (Optional)**: All clients share `~/.gemini/antigravity/plugin_data/fy1-memory` by default. Set `FY1_MEMORY_DATA_DIR=/your/custom/path` in the MCP `env` block to relocate the entire data directory, or set `memoryRoot` inside `config.json` to place only the Markdown cards in an Obsidian/Git-synced folder.

<a id="mcp-tools-reference"></a>

## MCP Tools Reference

| Tool | Access | Description | Parameters |
| --- | --- | --- | --- |
| `memory_save` | Write | Create or update a durable memory card in Markdown SSOT + SQLite/ONNX index. Blocks raw API keys/secrets. | `scope` (`"global"` \| `"project"`), `type` (`"user"` \| `"feedback"` \| `"project"` \| `"dead_end"` \| `"reference"`), `title`, `content`, `workspace_path` (required for `"project"`), `tags`, `importance` (`1..5`), `supersedes_id` |
| `memory_search` | Read-only | Hybrid semantic (`Qwen3-Embedding-0.6B` ONNX) + lexical (SQLite FTS5 BM25) memory search. | `query`, `scope` (`"all"` \| `"global"` \| `"project"`), `workspace_path`, `include_inactive` (`false`), `limit` (`1..20`, default `6`) |
| `memory_forget` | Soft-state | Soft-archive (`"archived"`) or mark `"superseded"` by card ID while keeping Markdown history restorable. | `id` (e.g. `mem_20261229_d0434d01`), `status` (`"archived"` \| `"superseded"`), `superseded_by`, `reason` |
| `memory_status` | Read-only | Report Sidecar health, local ONNX model readiness, card counts by status/scope, and extraction queue summary. | *(none)* |

<a id="architecture"></a>

## Architecture

```mermaid
flowchart LR
  subgraph Agents["Coding Agents & IDEs"]
    AGY["Antigravity 2.0<br/>(Hooks + Sidecar UI + MCP)"]
    CLIENTS["Claude Code / Cursor / Codex<br/>Claude Desktop / Windsurf (stdio MCP)"]
  end

  MCP["scripts/mcp-server.mjs<br/>(stdio JSON-RPC 2.0)"]
  HOOK["scripts/hook.mjs<br/>(SessionStart / PreInvocation / Stop)"]

  subgraph Sidecar["Local Sidecar Daemon (sidecars/memory/main.mjs)"]
    IPC["Authenticated Loopback IPC<br/>(127.0.0.1 + 256-bit Bearer)"]
    ONNX["Qwen3-Embedding-0.6B<br/>(Local ONNX q8 · 1024d)"]
    QUEUE["Async Extraction & Dreaming<br/>(Isolated agy ACP / OpenAI API)"]
    WEB["Side-Pane & Full Web UI"]
  end

  subgraph Data["Canonical Local Vault (plugin_data/fy1-memory)"]
    MD["Markdown Cards (SSOT)<br/>global/ & projects/&lt;repo-key&gt;/"]
    IDX["search-index.sqlite<br/>(FTS5 BM25 + Float32 Vectors)"]
    WF["workflow.sqlite + commit.lock<br/>(Cursors / Dedup / Audit JSONL)"]
  end

  AGY --> HOOK
  AGY --> MCP
  AGY --> WEB
  CLIENTS --> MCP
  HOOK -->|"Warm fast path"| IPC
  MCP -->|"Warm fast path"| IPC
  HOOK -.->|"<=300ms cold fallback"| IDX
  MCP -.->|"Lock-safe offline fallback"| MD
  MCP -.->|"Lock-safe offline search"| IDX
  IPC --> ONNX
  IPC --> MD
  IPC --> IDX
  QUEUE --> MD
  QUEUE --> IDX
  QUEUE --> WF
```

<a id="cli--configuration"></a>

## CLI & Configuration

Run from the repository root or `~/.gemini/config/plugins/fy1-memory`:

```bash
node --no-warnings scripts/cli.mjs status               # Inspect Sidecar, ONNX, stats & queue
node --no-warnings scripts/cli.mjs rebuild              # Rebuild SQLite index from Markdown SSOT
node --no-warnings scripts/cli.mjs warmup               # Pre-download & warm up Qwen3 ONNX model
node --no-warnings scripts/cli.mjs search "<query>"     # Test retrieval from terminal
node --no-warnings scripts/cli.mjs dream                # Run manual Dreaming consolidation
```

<details>
<summary><strong>Expand key <code>config.json</code> options &amp; directory layout</strong></summary>

Configuration lives at `~/.gemini/antigravity/plugin_data/fy1-memory/config.json` (fail-closed validation with automatic `config.last-good.json` backup):

- `embedding.enabled` (`true`), `embedding.modelId` (`"onnx-community/Qwen3-Embedding-0.6B-ONNX"`), `embedding.dtype` (`"q8"`), `embedding.numThreads` (`4`), `embedding.hfEndpoint` (`""` or `"https://hf-mirror.com"`), `embedding.proxyUrl` (`"auto"`).
- `llm.provider`: `"agy"` (default, reuses local Antigravity login via isolated ephemeral ACP), `"openai"` (any OpenAI-compatible API; key stored separately in `secrets.json`), or `"off"` (explicit MCP-only mode).
- `retrieval.maxCardsPerTurn` (`4`), `retrieval.maxCharsPerTurn` (`2500`), `retrieval.stalenessDays` (`7`), `retrieval.hookBudgetMs` (`1500`), `retrieval.cliFallbackBudgetMs` (`400`).
- `dreaming.enabled` (`true`), `dreaming.minHoursBetweenRuns` (`24`), `dreaming.minNewConversations` (`5`), `dreaming.maxActiveAutoCards` (`40`).
- `privacy.excludedProjects` (`[]`), `privacy.redactBeforeLlm` (`true`).

</details>

<a id="privacy--security"></a>

## Privacy & Security

- **100% Local Vault, Zero Telemetry**: No analytics, tracking beacons, or cloud sync. Embeddings run locally via ONNX Runtime on CPU.
- **Secret Blocking & Redaction**: `memory_save` rejects raw API keys, Bearer tokens, private keys, and plaintext passwords; background transcript extraction allowlists only user requests and final assistant replies (excluding raw tool dumps and internal thinking traces) and runs `redactSecrets` + `containsPromptInjection` filters prior to LLM extraction.
- **Hardened Loopback IPC**: The Sidecar Web UI requires Antigravity's `ANTIGRAVITY_SIDECAR_UI_TOKEN`; internal Hook/MCP loopback IPC binds strictly to `127.0.0.1`, enforces a 256-bit random Bearer token + exact `Host` header, blocks any browser `Origin` header (preventing DNS-rebinding or browser probing), and restricts token/secret file ACLs to the current OS user.

## Development & Testing

```bash
git clone https://github.com/Fy1ng/Fy1Memory.git
cd Fy1Memory
npm install
npm test
```

All test suites run fully offline inside temporary directories using Node's built-in `node:test` runner without touching your real local memory vault.

## License

Released under the [MIT License](LICENSE).
