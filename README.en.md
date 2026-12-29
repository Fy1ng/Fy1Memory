<p align="center">
  <img src="assets/readme/hero.svg" width="100%" alt="Fy1 Memory: Local-first cross-session long-term memory engine for Antigravity 2.0 and MCP coding agents, powered by Markdown SSOT cards, local Qwen3-0.6B ONNX + SQLite FTS5 hybrid recall, background extraction & Dreaming, and a native management Web UI.">
</p>

<p align="center">
  One local long-term memory vault shared across <strong>Antigravity 2.0</strong> and every MCP coding agent on your machine:<br>
  plain Markdown cards as Single Source of Truth, local ONNX + code-aware BM25 recall, zero cloud lock-in.
</p>

<p align="center">
  <a href="https://github.com/Fy1ng/Fy1Memory/actions/workflows/ci.yml"><img src="https://img.shields.io/github/actions/workflow/status/Fy1ng/Fy1Memory/ci.yml?branch=main&style=flat-square&label=CI&labelColor=18181b" alt="CI Status"></a>
  <img src="https://img.shields.io/badge/MCP-stdio%202024--11--05-8b5cf6?style=flat-square&labelColor=18181b" alt="MCP Protocol 2024-11-05">
  <img src="https://img.shields.io/badge/Antigravity-2.0%20Desktop-3b82f6?style=flat-square&labelColor=18181b" alt="Antigravity 2.0 Desktop">
  <img src="https://img.shields.io/badge/Node.js-%3E%3D22.18-10b981?style=flat-square&labelColor=18181b" alt="Node.js &gt;= 22.18">
  <img src="https://img.shields.io/badge/Local%20Embedding-Qwen3--0.6B%20ONNX-f59e0b?style=flat-square&labelColor=18181b" alt="Local Qwen3-0.6B ONNX">
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-MIT-f4f4f6?style=flat-square&labelColor=18181b" alt="MIT License"></a>
</p>

<p align="center">
  <a href="README.md">简体中文</a> | <strong>English</strong> · <a href="llms.txt"><code>llms.txt</code></a> · <a href="docs/INSTALL_AGENT.md">Agent Install Runbook</a>
</p>

<p align="center">
  <a href="#quick-start">Quick Start</a> ·
  <a href="#mcp-server-setup">MCP Server Setup</a> ·
  <a href="#highlights">Highlights</a> ·
  <a href="#comparison">Comparison</a> ·
  <a href="#how-it-works">How It Works</a> ·
  <a href="#when-not-to-use">Limits</a> ·
  <a href="#privacy--security">Privacy</a>
</p>

> Runs both as a **full-featured native Antigravity 2.0 Desktop plugin** (lifecycle recall Hooks + warm local ONNX Sidecar + native Side-Pane/Full Web UI) and as a **standard `stdio` MCP server** for **Claude Code, Cursor, Claude Desktop, Windsurf, OpenAI Codex CLI, Gemini CLI, Cline, and Zed** — without modifying `app.asar`. Coexists cleanly with [`Fy1 AGY Retitle`](https://github.com/Fy1ng/Fy1AgyRetitle) and [`agy-powertools`](https://github.com/WhiteBr1ck/agy-powertools).
>
> <sub>Independent open-source project; not affiliated with or endorsed by Google LLC or Anthropic PBC. Product names are referenced solely for compatibility.</sub>

<p align="center">
  <img src="assets/readme/before-after.svg" width="100%" alt="Before vs After installing Fy1 Memory: replacing stateless amnesia, bloated static rule files, and siloed tools with precision on-demand hybrid recall, 100% local Markdown cards, automatic Dreaming deduplication, and cross-client MCP sharing.">
</p>

## Why Fy1 Memory

Every new AI coding session starts with amnesia: you re-explain environment preferences, non-obvious repo decisions, and root-cause pitfalls you already debugged yesterday. Dumping everything into static `AGENTS.md` files bloats every prompt regardless of relevance, while cloud memory services upload private engineering discussions to third-party servers.

Fy1 Memory solves cross-session memory with a **100% local, transparent, zero-noise** design:

- **Plain Markdown Cards as Single Source of Truth (SSOT)**: Every memory is a standalone `.md` file with YAML frontmatter on your disk. Inspect or edit cards in any editor, back them up with Git, and rebuild the SQLite search index from Markdown anytime.
- **Local Semantic + Code-Aware Lexical Hybrid Recall**: Combines quantized `Qwen3-Embedding-0.6B` ONNX (`q8`, 1024-dim, running locally on CPU) with an identifier- and CJK-aware SQLite FTS5 BM25 tokenizer that distinguishes `foo_bar` from `foo bar`, handles `--cli-flags` cleanly, and stays **100% silent on unrelated prompts**.
- **Silent Consolidation + One Vault Across All Your Coding Agents**: Automatically extracts durable insights after Antigravity conversations, merges redundant auto-extracted cards via **Dreaming** (never touching explicit user-saved cards), and exposes a standard `stdio` MCP server so Claude Code, Cursor, and Codex share the exact same memory vault.

<a id="comparison"></a>

## Comparison

| | Static `AGENTS.md` | Cloud Memory SaaS | Generic JSON / Graph MCP | **Fy1 Memory** |
| --- | --- | --- | --- | --- |
| Data Ownership | Local plain text | Uploaded to third-party cloud | Monolithic JSON or opaque DB | **100% local Markdown cards (SSOT) + rebuildable SQLite** |
| Recall & Prompt Cost | Dumped in full every turn | Remote vector query | Substring or vector-only | **Local `Qwen3-0.6B` ONNX + code-aware FTS5, silent when irrelevant** |
| Git Worktrees | Manual per-branch sync | Split by folder path | Path-naive or global-only | **Automatic Git `commondir` unification across all worktrees** |
| Curation & Dedup | Manual editing only | Opaque cloud mutation | Agent must remember to call tool | **Async background extraction + Dreaming merge (protects explicit cards)** |
| Multi-Agent Support | Single-tool rule file | Requires cloud API keys | Standard MCP clients | **Native Antigravity Hooks/UI + shared `stdio` MCP for Claude/Cursor/Codex** |

<a id="quick-start"></a>

## Quick Start

<p align="center">
  <img src="assets/readme/steps.svg" width="100%" alt="Three steps to start: install via one agent prompt or two commands, chat and code normally with automatic recall and extraction, and manage or share memories across the side-pane UI and MCP clients.">
</p>

> Prerequisite: **Node.js `>= 22.18.0`** (uses built-in `node:sqlite`; Windows, macOS, and Linux).

### Option 1: Ask Your AI Agent to Install (Recommended)

Paste this prompt into Antigravity, Claude Code, Cursor, or Codex:

> Please install and configure Fy1 Memory from https://github.com/Fy1ng/Fy1Memory. Read README.en.md and docs/INSTALL_AGENT.md first, install production dependencies, register the plugin or stdio MCP server for my current client while preserving all existing settings and memory data, do not force-close my running IDE, and verify `memory_status` when done.

Full agent safety boundaries: [docs/INSTALL_AGENT.md](docs/INSTALL_AGENT.md).

### Option 2: Install as Native Antigravity 2.0 Plugin

```bash
git clone https://github.com/Fy1ng/Fy1Memory.git
cd Fy1Memory
npm ci --omit=dev
npm run install-plugin
```

Enable **Fy1 Memory** in Antigravity under **Customizations -> Plugins** (or restart the desktop app once on first install) to activate lifecycle Hooks and the Side-Pane Web UI. To update later, run `git pull && npm run install-plugin` — your existing memories and settings in `~/.gemini/antigravity/plugin_data/fy1-memory/` stay untouched.

<a id="mcp-server-setup"></a>

### Option 3: Connect Claude Code, Cursor, Codex, Claude Desktop & Windsurf via MCP

After cloning and running `npm ci --omit=dev`, register `scripts/mcp-server.mjs` in any MCP client to **share the same local Markdown memory vault** (replace `/ABSOLUTE/PATH/TO/Fy1Memory` with your actual checkout path, e.g. `C:/Users/YourName/Fy1Memory` on Windows):

**Claude Code CLI**:

```bash
claude mcp add --scope user fy1-memory -- node --no-warnings /ABSOLUTE/PATH/TO/Fy1Memory/scripts/mcp-server.mjs
```

**Cursor / Claude Desktop / Windsurf / Gemini CLI / Cline** (`mcp.json` / `claude_desktop_config.json` / `settings.json`):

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

**OpenAI Codex CLI** (`~/.codex/config.toml`):

```toml
[mcp_servers.fy1-memory]
command = "node"
args = ["--no-warnings", "/ABSOLUTE/PATH/TO/Fy1Memory/scripts/mcp-server.mjs"]
```

### Everyday Usage & MCP Tools

Just speak naturally in chat (*"Remember that this repo uses pnpm and sibling worktrees"*, *"Search my previous root-cause notes on Windows SQLite file locks"*). Every connected agent gets 4 standard MCP tools:

| Tool | Access | What It Does |
| --- | --- | --- |
| `memory_save` | Write | Persist or update `user`, `feedback`, `project`, `dead_end`, or `reference` cards (`scope: "global"` or `"project"`). Rejects raw API keys and secrets. |
| `memory_search` | Read-only | Hybrid local `Qwen3-Embedding-0.6B` ONNX vector + SQLite FTS5 BM25 retrieval across personal and project memories. |
| `memory_forget` | Soft-archive | Mark outdated cards `archived` or `superseded` with an audit reason while keeping Markdown history restorable in one click. |
| `memory_status` | Read-only | Inspect live Sidecar connectivity, local ONNX model readiness, card counts, and background extraction queue health. |

<a id="highlights"></a>

## Highlights

- **Unified Across Git Worktrees**: Resolves Git `commondir` automatically so project memories (`scope: "project"`) follow your repository across `main` and every parallel Git worktree, cleanly separated from `global` personal preferences.
- **Anti-Noise Recall Guardrails**: Injects at most 4 high-confidence cards per turn, deduplicates already-recalled cards within the same session, and attaches a freshness check reminder to project cards older than 7 days so stale notes never override live code.
- **Ephemeral Background LLM Transport**: Reuses your local Antigravity login inside an isolated `--gemini-dir` ACP worker that purges temporary session files immediately after extraction/Dreaming (zero bot-chat clutter in your sidebar). Optionally switch to any OpenAI-compatible endpoint (DeepSeek, local Ollama, etc.) or set `llm.provider: "off"` for explicit-only MCP mode.
- **Native Side-Pane & Full-View Web UI**: Filter, multi-field sort, create, edit (protected by `expectedContentHash` optimistic concurrency), soft-archive/restore, rebuild indexes, and run Dreaming directly inside Antigravity 2.0.

<a id="how-it-works"></a>

## How It Works

<p align="center">
  <img src="assets/readme/architecture.svg" width="100%" alt="Runtime architecture connecting Antigravity lifecycle Hooks, native Web UI, and stdio MCP clients to the local ONNX + FTS5 memory engine and canonical Markdown SSOT vault.">
</p>

1. **Warm Sidecar Fast Path + Lock-Safe Offline Fallback**: When the Antigravity Sidecar is running, Hooks and external MCP clients query it over authenticated loopback IPC (`127.0.0.1`) for instant warm `Qwen3-0.6B` ONNX vector + BM25 search. When Sidecar is closed, `scripts/mcp-server.mjs` falls back seamlessly to cross-process locked (`commit.lock`) Markdown + FTS5 BM25 reads/writes and backfills vectors automatically next time Sidecar starts.
2. **Never Stalls Your Agent Loop**: Mid-turn tool iterations skip in `< 5ms` with zero disk I/O; cold-start fallback enforces a strict millisecond deadline.
3. **Custom Vault Location**: Memories live in `~/.gemini/antigravity/plugin_data/fy1-memory/` by default. Set `FY1_MEMORY_DATA_DIR` to relocate the entire vault, or set `memoryRoot` in `config.json` to store only the Markdown cards inside an Obsidian vault or private Git repo.

<a id="when-not-to-use"></a>

## When Not to Use

- **Built-in multi-device cloud sync**: Fy1 Memory is strictly local-first with zero cloud servers; point `memoryRoot` to your own private Git repo or synced folder if you want multi-machine sync.
- **Zero-download environments where ~600 MB ONNX weights are undesirable**: Set `"embedding": { "enabled": false }` in `config.json` (or the Web UI) to run purely on zero-download SQLite FTS5 code-aware lexical search.
- **Non-Antigravity IDEs expecting automatic prompt hooks**: Standard `stdio` MCP tools (`memory_save`, `memory_search`, `memory_forget`, `memory_status`) work in every MCP client, whereas automatic `PreInvocation`/`Stop` lifecycle hooks and the embedded Sidecar Web UI are native Antigravity 2.0 Desktop features.

<a id="privacy--security"></a>

## Privacy & Security

- **100% Local Storage, Zero Telemetry**: No analytics or third-party servers. Embeddings execute locally on CPU (capped at 4 threads by default; supports custom `embedding.hfEndpoint` mirrors).
- **Secret Blocking & Transcript Redaction**: `memory_save` blocks raw API keys, Bearer tokens, private keys, and plaintext passwords; background extraction reads only user prompts and final assistant replies (stripping raw tool dumps and thinking traces) and applies secret redaction + prompt-injection checks before LLM calls.
- **Hardened Loopback IPC**: Internal IPC binds strictly to `127.0.0.1` with a 256-bit random Bearer token, exact `Host` validation, browser `Origin` rejection, and current-user-only file ACLs.

## Related & License

- Pair with sister plugin [**Fy1 AGY Retitle**](https://github.com/Fy1ng/Fy1AgyRetitle) (auto-retitling, 64 offline vector icons, cross-project Pending Inbox, and per-project unread mute for Antigravity 2.0 Desktop).
- Community link: [LINUX DO](https://linux.do).
- Licensed under the [MIT License](LICENSE).
