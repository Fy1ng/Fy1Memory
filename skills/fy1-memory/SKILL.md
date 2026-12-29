---
name: fy1-memory
description: >-
  Manage, diagnose, configure, search, rebuild, or consolidate Fy1 Memory — a
  local-first cross-session Markdown + SQLite FTS5 + Qwen3-Embedding-0.6B ONNX
  hybrid memory MCP server and Antigravity 2.0 plugin. Activate when the user
  asks to install or connect Fy1 Memory across coding agents, inspect Sidecar or
  ONNX embedding status, configure Hugging Face mirrors or OpenAI extraction
  endpoints, rebuild the SQLite index from Markdown cards, or trigger Dreaming
  memory consolidation. Do not load for routine turn-by-turn memory recall or
  saving when the `memory_*` MCP tools are already available.
license: MIT
---

# Fy1 Memory Operations & Configuration Guide

Fy1 Memory provides a single local-first memory vault (`~/.gemini/antigravity/plugin_data/fy1-memory/` by default, overridable via `FY1_MEMORY_DATA_DIR`) backed by human-readable **Markdown cards (SSOT)**, **CJK/identifier-aware SQLite FTS5 BM25**, and local **`Qwen3-Embedding-0.6B` (`q8`, 1024-dim) ONNX vectors**.

## When to Use This Skill

- **Use MCP tools directly (no need for this skill)** during normal coding/chatting turns:
  - `memory_save` — persist durable `user`, `feedback`, `project`, `dead_end`, or `reference` facts (`scope: "global"` or `scope: "project"` with explicit `workspace_path`).
  - `memory_search` — run hybrid semantic + lexical retrieval across personal and repo memories.
  - `memory_forget` — soft-archive (`archived`) or replace (`superseded`) outdated cards while preserving Markdown history.
  - `memory_status` — check live Sidecar health, ONNX readiness, card counts, and background extraction queue.
- **Activate this skill** when the user wants to:
  1. Diagnose Sidecar/ONNX readiness, warm up or mirror-accelerate the embedding model, or rebuild the index from Markdown files;
  2. Manually trigger a **Dreaming** consolidation pass;
  3. Tune `config.json` (e.g., `embedding.hfEndpoint`, `embedding.numThreads`, `llm.provider`, `privacy.excludedProjects`);
  4. Connect other MCP clients (Claude Code, Cursor, Claude Desktop, Windsurf, Codex CLI, Gemini CLI) to the same local Fy1 Memory vault.

## CLI Administration Commands

Run from the installed plugin directory (`~/.gemini/config/plugins/fy1-memory`) or repository checkout:

```bash
# 1. Inspect Sidecar status, index stats, and extraction queue
node --no-warnings scripts/cli.mjs status

# 2. Reconcile & rebuild SQLite search index from Markdown SSOT files
node --no-warnings scripts/cli.mjs rebuild

# 3. Pre-download and warm up local Qwen3-Embedding-0.6B ONNX (q8)
node --no-warnings scripts/cli.mjs warmup

# 4. Test hybrid/BM25 retrieval from terminal
node --no-warnings scripts/cli.mjs search "<query>"

# 5. Run manual Dreaming consolidation (merges duplicate auto cards, never retires explicit cards)
node --no-warnings scripts/cli.mjs dream
```

## Key Configuration (`config.json`)

Located at `<FY1_MEMORY_DATA_DIR>/config.json` (default `~/.gemini/antigravity/plugin_data/fy1-memory/config.json`). Note: `loadConfig()` is **fail-closed** — malformed JSON or out-of-range fields automatically disable background LLM extraction until fixed.

- **Hugging Face mirror (recommended in Mainland China if ONNX download stalls)**:
  Set `"embedding": { "hfEndpoint": "https://hf-mirror.com", "numThreads": 4 }`, then run `warmup`.
- **Switch background extraction/Dreaming to an OpenAI-compatible API** (or disable background LLM with `"provider": "off"`):
  Set `"llm": { "provider": "openai", "openai": { "baseUrl": "https://api.deepseek.com/v1", "model": "deepseek-chat", "dreamModel": "deepseek-chat" } }` and store the API key in `<dataDir>/secrets.json` (`{ "openaiApiKey": "..." }`) or via the Sidecar Web UI (never commit secrets to Git).
- **Exclude sensitive repositories from automatic extraction**:
  Add absolute paths to `"privacy": { "excludedProjects": ["/path/to/secret-repo"] }`.

## Sharing One Memory Vault Across Multiple MCP Agents

`scripts/mcp-server.mjs` speaks standard stdio MCP (`2024-11-05`). Any MCP client pointed at `node --no-warnings <path-to-fy1-memory>/scripts/mcp-server.mjs` automatically:
1. Connects to the live Antigravity Sidecar over authenticated loopback IPC when running (enabling warm Qwen3 ONNX vector + BM25 hybrid search);
2. Falls back seamlessly to direct cross-process locked (`commit.lock`) Markdown + SQLite FTS5 BM25 access when Sidecar is offline, marking new cards `embedding_dirty=1` for automatic vector backfill later.
