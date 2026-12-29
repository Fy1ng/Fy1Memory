# Agent Automated Installation Guide (`Fy1 Memory`)

This runbook is written for AI coding agents (Antigravity, Claude Code, Cursor, Codex CLI, Windsurf, Gemini CLI, Cline, etc.) delegated by a user to install or connect **Fy1 Memory** (`https://github.com/Fy1ng/Fy1Memory`). Follow every safety boundary below.

## Safety Boundaries

1. **Never force-kill or restart the user's running IDE / Antigravity Desktop process**: terminating the host kills the active agent session. Ask the user to restart or toggle the plugin when convenient.
2. **Never delete or overwrite existing user memories or configuration**: user data lives under `~/.gemini/antigravity/plugin_data/fy1-memory/` (or `$FY1_MEMORY_DATA_DIR`), completely separate from the plugin code directory `~/.gemini/config/plugins/fy1-memory/`.
3. **Never write plaintext API keys into tracked files or `config.json`**: `secrets.json` inside the data directory (or the Sidecar Web UI settings panel) is the only place for optional OpenAI-compatible credentials.
4. **Verify Node.js runtime**: requires **Node.js >= 22.18.0** (uses built-in `node:sqlite` `DatabaseSync` and ES modules).

---

## Mode A: Install as Full Native Antigravity 2.0 Plugin (Hooks + Sidecar UI + Local ONNX + MCP)

1. **Clone and install production dependencies**:

   ```bash
   git clone https://github.com/Fy1ng/Fy1Memory.git
   cd Fy1Memory
   npm ci --omit=dev
   ```

2. **Sync plugin bundle into `~/.gemini/config/plugins/fy1-memory/`** (in-place safe on Windows even if a previous Sidecar is running; links `node_modules` via Junction/symlink without duplicating ~300 MB of ONNX binaries):

   ```bash
   npm run install-plugin
   ```

3. **Verify health**:

   ```bash
   node --no-warnings scripts/cli.mjs status
   ```

4. **(Optional) Pre-warm the local `Qwen3-Embedding-0.6B` (`q8`) ONNX model**:
   - Only run if the user wants immediate vector readiness now (~600 MB one-time download into `<dataDir>/models`).
   - If the user is in Mainland China and Hugging Face times out, patch `config.json` with `"embedding": { "hfEndpoint": "https://hf-mirror.com" }` before running:

   ```bash
   node --no-warnings scripts/cli.mjs warmup
   ```

5. **Report to the user**:
   - Confirm installation path `~/.gemini/config/plugins/fy1-memory`;
   - Remind Antigravity Desktop users to enable **Fy1 Memory** in **Customizations -> Plugins** (`customization://fy1-memory`) or restart Antigravity once if installing for the first time so the Sidecar Web UI and lifecycle Hooks come online.

---

## Mode B: Connect as Standalone Cross-Agent Stdio MCP Server

Use Mode B when installing for **Claude Code, Cursor, Claude Desktop, Windsurf, Codex CLI, Gemini CLI, Zed, or Cline** (or alongside Mode A so every coding agent on the machine shares the exact same local Markdown memory vault).

1. **Ensure repository checkout and dependencies exist** (skip if already installed in `~/.gemini/config/plugins/fy1-memory` via Mode A — you can point directly to `~/.gemini/config/plugins/fy1-memory/scripts/mcp-server.mjs`):

   ```bash
   git clone https://github.com/Fy1ng/Fy1Memory.git
   cd Fy1Memory
   npm ci --omit=dev
   ```

2. **Register the stdio MCP server in the target agent**:

   - **Claude Code CLI**:
     ```bash
     claude mcp add --scope user fy1-memory -- node --no-warnings /ABSOLUTE/PATH/TO/Fy1Memory/scripts/mcp-server.mjs
     ```

   - **Cursor (`~/.cursor/mcp.json`) / Claude Desktop (`claude_desktop_config.json`) / Windsurf (`mcp_config.json`) / Gemini CLI (`~/.gemini/settings.json`)**:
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
     *(On Windows, replace `/ABSOLUTE/PATH/TO/...` with `C:/Users/<User>/...` or `C:\\Users\\<User>\\...`.)*

   - **OpenAI Codex CLI (`~/.codex/config.toml`)**:
     ```toml
     [mcp_servers.fy1-memory]
     command = "node"
     args = ["--no-warnings", "/ABSOLUTE/PATH/TO/Fy1Memory/scripts/mcp-server.mjs"]
     ```

3. **Smoke-test the stdio JSON-RPC handshake** (must list 4 tools: `memory_save`, `memory_search`, `memory_forget`, `memory_status` with zero errors):

   ```bash
   node -e "const {spawn}=require('node:child_process');const p=spawn(process.execPath,['--no-warnings','scripts/mcp-server.mjs'],{stdio:['pipe','pipe','inherit']});p.stdout.once('data',d=>{console.log(d.toString().trim());p.kill();});p.stdin.write(JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/list',params:{}})+'\n');"
   ```
