#!/usr/bin/env node
/**
 * Minimal 4-tool stdio JSON-RPC 2.0 MCP server for Fy1 Memory.
 *
 * - Prefers authenticated Sidecar loopback IPC (so warm Qwen3 ONNX vectors run live).
 * - If Sidecar returns auth_error (401/403), fails clearly without unsafe fallback.
 * - Only when Sidecar is unreachable (e.g., agy CLI), falls back to the SAME
 *   canonicalDataRoot + shared commit.lock + SQLite BM25.
 */

import crypto from 'node:crypto';
import readline from 'node:readline';
import { commitSaveCard, commitTransitionCardStatus } from '../lib/commit.mjs';
import { loadConfig } from '../lib/config.mjs';
import { getIndexStats, openSearchIndexDb, openWorkflowDb, suppressSqliteWarning } from '../lib/db.mjs';
import { getQueueSummary } from '../lib/extractor.mjs';
import { callSidecarIpc } from '../lib/ipc.mjs';
import { canonicalDataRoot, ensureDataLayout, layoutPaths, resolveProjectIdentity } from '../lib/paths.mjs';
import { containsRawSecret } from '../lib/redactor.mjs';
import { hybridRetrieve } from '../lib/retriever.mjs';

suppressSqliteWarning();

const SERVER_INFO = { name: 'fy1-memory', version: '0.1.0' };
const PROTOCOL_VERSION = '2024-11-05';

const TOOLS = [
  {
    name: 'memory_save',
    title: 'Save Memory Card',
    description:
      'Save or update a durable memory card in Markdown SSOT + hybrid index. Use scope="global" for cross-project personal preferences/habits, or scope="project" with explicit workspace_path for repo-specific decisions/dead-ends. Never store raw secrets/API keys.',
    annotations: {
      title: 'Save Memory Card',
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    },
    inputSchema: {
      type: 'object',
      properties: {
        scope: { type: 'string', enum: ['global', 'project'], description: 'Target scope.' },
        workspace_path: {
          type: 'string',
          description: 'Absolute path to project root or file inside repo (required when scope="project").',
        },
        type: {
          type: 'string',
          enum: ['user', 'feedback', 'project', 'dead_end', 'reference'],
          description: 'Memory taxonomy category.',
        },
        title: { type: 'string', description: 'Short descriptive title (<= 60 chars).' },
        content: { type: 'string', description: 'Concise, self-contained factual memory body with absolute dates.' },
        tags: { type: 'array', items: { type: 'string' }, description: 'Optional lowercase tags.' },
        importance: { type: 'integer', minimum: 1, maximum: 5, description: 'Importance 1..5 (default 4).' },
        supersedes_id: { type: 'string', description: 'Optional older memory card ID that this entry replaces.' },
        conversation_id: { type: 'string', description: 'Optional current conversation ID for dedup.' },
      },
      required: ['scope', 'type', 'title', 'content'],
    },
  },
  {
    name: 'memory_search',
    title: 'Search Memories',
    description:
      'Search personal and project memories using local hybrid Qwen3-Embedding-0.6B ONNX + SQLite FTS5 BM25 retrieval.',
    annotations: {
      title: 'Search Memories',
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Natural language query or technical keywords.' },
        scope: { type: 'string', enum: ['all', 'global', 'project'], description: 'Default "all" (global + current project).' },
        workspace_path: { type: 'string', description: 'Optional workspace path to include project-scoped memories.' },
        include_inactive: { type: 'boolean', description: 'Include superseded/archived/pending_review cards (default false).' },
        limit: { type: 'integer', minimum: 1, maximum: 20, description: 'Maximum results (default 6).' },
      },
      required: ['query'],
    },
  },
  {
    name: 'memory_forget',
    title: 'Archive or Supersede Memory',
    description:
      'Soft-archive or mark a memory card as superseded (preserves Markdown history for one-click restore in Sidecar UI).',
    annotations: {
      title: 'Archive or Supersede Memory',
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'Memory card ID (e.g., mem_20261223_a1b2c3d4).' },
        status: { type: 'string', enum: ['archived', 'superseded'], description: 'Target status (default "archived").' },
        superseded_by: { type: 'string', description: 'Optional replacement card ID when status="superseded".' },
        reason: { type: 'string', description: 'Brief reason for audit log.' },
      },
      required: ['id'],
    },
  },
  {
    name: 'memory_status',
    title: 'Inspect Memory Engine Status',
    description: 'Inspect Fy1 Memory health: Sidecar status, local ONNX model readiness, card counts, and background extraction queue.',
    annotations: {
      title: 'Inspect Memory Engine Status',
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    inputSchema: {
      type: 'object',
      properties: {},
    },
  },
];

function getEnvContext() {
  const dataDir = canonicalDataRoot(process.env);
  const basePaths = layoutPaths(dataDir);
  const config = loadConfig(basePaths.configPath);
  const paths = layoutPaths(dataDir, config.memoryRoot);
  return { paths, config };
}

function resolveProjectForTool(args, required = false) {
  const explicitPath = String(args?.workspace_path || '').trim();
  if (explicitPath) {
    const id = resolveProjectIdentity(explicitPath);
    if (!id) {
      throw new Error(`Invalid workspace_path (cannot be home/drive/plugin dir): ${explicitPath}`);
    }
    return id;
  }
  const cwdId = resolveProjectIdentity(process.cwd());
  if (cwdId) return cwdId;
  if (required) {
    throw new Error('scope="project" requires an explicit workspace_path parameter pointing to the target repository.');
  }
  return null;
}

export async function dispatchToolCall(name, args = {}) {
  const { paths, config } = getEnvContext();

  if (name === 'memory_save') {
    const scope = args.scope === 'project' ? 'project' : 'global';
    const title = String(args.title || '').trim();
    const content = String(args.content || '').trim();
    if (!title || !content) throw new Error('title and content are required');
    if (containsRawSecret(title) || containsRawSecret(content)) {
      throw new Error('Refused to store memory containing raw API key/secret/token. Store only the file path or masked reference.');
    }

    const projectId = scope === 'project' ? resolveProjectForTool(args, true) : null;
    const opId = `mcp_${Date.now()}_${crypto.randomBytes(6).toString('hex')}`;
    const payload = {
      scope,
      project_key: projectId ? projectId.projectKey : '',
      type: args.type || 'project',
      title,
      body: content,
      tags: Array.isArray(args.tags) ? args.tags : [],
      importance: Number(args.importance) || 4,
      source: 'explicit',
      status: 'active',
      confidence: 1.0,
      origin_conversation: String(args.conversation_id || process.env.ANTIGRAVITY_CONVERSATION_ID || ''),
      ...(args.supersedes_id ? { supersedes_id: String(args.supersedes_id).trim() } : {}),
    };

    const ipc = await callSidecarIpc(
      paths.runtimePath,
      '/ipc/save',
      { opId, workspacePath: projectId?.rootPath || '', payload },
      { timeoutMs: 8000 },
    );
    if (ipc.ok) {
      return { via: 'sidecar', ...ipc.data };
    }
    if (ipc.kind === 'auth_error' || ipc.kind === 'http_error') {
      throw new Error(`Sidecar rejected memory_save (${ipc.kind}): ${ipc.error}`);
    }

    // Sidecar unreachable (e.g., CLI): commit directly using shared cross-process commit.lock
    ensureDataLayout(paths);
    const sDb = openSearchIndexDb(paths.indexDbPath);
    const wfDb = openWorkflowDb(paths.workflowDbPath);
    try {
      const res = await commitSaveCard({
        paths,
        searchDb: sDb,
        workflowDb: wfDb,
        workspacePath: projectId?.rootPath || '',
        payload,
        opId,
      });
      return { via: 'direct_offline', note: 'Saved with embedding_dirty=1; Desktop Sidecar will embed automatically.', ...res };
    } finally {
      sDb.close();
      wfDb.close();
    }
  }

  if (name === 'memory_search') {
    const query = String(args.query || '').trim();
    if (!query) throw new Error('query is required');
    const scope = ['all', 'global', 'project'].includes(args.scope) ? args.scope : 'all';
    const projectId = scope === 'global' ? null : resolveProjectForTool(args, scope === 'project');
    const statuses = args.include_inactive ? ['active', 'pending_review', 'superseded', 'archived'] : ['active'];
    const limit = Math.max(1, Math.min(20, Number(args.limit) || 6));

    const ipc = await callSidecarIpc(
      paths.runtimePath,
      '/ipc/search',
      { query, scope, projectKey: projectId?.projectKey || '', statuses, limit },
      { timeoutMs: 4000 },
    );
    if (ipc.ok) {
      return { via: 'sidecar', ...ipc.data };
    }
    if (ipc.kind === 'auth_error') {
      throw new Error(`Sidecar auth error: ${ipc.error}`);
    }

    ensureDataLayout(paths);
    const sDb = openSearchIndexDb(paths.indexDbPath);
    try {
      const results = hybridRetrieve({
        searchDb: sDb,
        query,
        scopeFilter: scope,
        projectKey: projectId?.projectKey || '',
        config,
        queryVector: null,
        statuses,
        maxCards: limit,
      });
      return {
        via: 'direct_bm25_fallback',
        count: results.length,
        results: results.map(r => ({
          id: r.card.id,
          scope: r.card.scope,
          project_key: r.card.project_key,
          type: r.card.type,
          source: r.card.source,
          status: r.card.status,
          title: r.card.title,
          body: r.card.body,
          tags: r.card.tags,
          updated_at: r.card.updated_at,
          score: r.score,
          channel: r.channel,
          stale: r.stale,
        })),
      };
    } finally {
      sDb.close();
    }
  }

  if (name === 'memory_forget') {
    const id = String(args.id || '').trim();
    if (!id) throw new Error('id is required');
    const nextStatus = args.status === 'superseded' ? 'superseded' : 'archived';
    const opId = `mcp_forget_${Date.now()}_${crypto.randomBytes(6).toString('hex')}`;
    const body = {
      id,
      nextStatus,
      supersededBy: String(args.superseded_by || '').trim(),
      reason: String(args.reason || '').trim(),
      opId,
    };

    const ipc = await callSidecarIpc(paths.runtimePath, '/ipc/transition', body, { timeoutMs: 5000 });
    if (ipc.ok) return { via: 'sidecar', ...ipc.data };
    if (ipc.kind === 'auth_error' || ipc.kind === 'http_error') {
      throw new Error(`Sidecar rejected memory_forget: ${ipc.error}`);
    }

    ensureDataLayout(paths);
    const sDb = openSearchIndexDb(paths.indexDbPath);
    const wfDb = openWorkflowDb(paths.workflowDbPath);
    try {
      const res = await commitTransitionCardStatus({ paths, searchDb: sDb, workflowDb: wfDb, ...body });
      return { via: 'direct_offline', ...res };
    } finally {
      sDb.close();
      wfDb.close();
    }
  }

  if (name === 'memory_status') {
    const ipc = await callSidecarIpc(paths.runtimePath, '/ipc/status', {}, { timeoutMs: 2000 });
    if (ipc.ok) return { sidecarRunning: true, ...ipc.data };

    ensureDataLayout(paths);
    const sDb = openSearchIndexDb(paths.indexDbPath);
    const wfDb = openWorkflowDb(paths.workflowDbPath);
    try {
      return {
        sidecarRunning: false,
        dataDir: paths.dataDir,
        memoryRoot: paths.memoryRoot,
        writeMode: config.writeMode,
        llmProvider: config.llm?.provider,
        stats: getIndexStats(sDb),
        queue: getQueueSummary(wfDb),
      };
    } finally {
      sDb.close();
      wfDb.close();
    }
  }

  throw new Error(`Unknown tool: ${name}`);
}

function sendRpc(obj) {
  process.stdout.write(`${JSON.stringify(obj)}\n`);
}

function startStdioServer() {
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  rl.on('line', async line => {
    const s = line.trim();
    if (!s) return;
    let msg;
    try { msg = JSON.parse(s); } catch { return; }
    const id = msg.id;
    const method = msg.method;

    // Notifications have no id
    if (id === undefined || id === null) return;

    try {
      if (method === 'initialize') {
        return sendRpc({
          jsonrpc: '2.0',
          id,
          result: {
            protocolVersion: PROTOCOL_VERSION,
            capabilities: { tools: {} },
            serverInfo: SERVER_INFO,
          },
        });
      }
      if (method === 'ping') {
        return sendRpc({ jsonrpc: '2.0', id, result: {} });
      }
      if (method === 'tools/list') {
        return sendRpc({ jsonrpc: '2.0', id, result: { tools: TOOLS } });
      }
      if (method === 'tools/call') {
        const toolName = msg.params?.name;
        const toolArgs = msg.params?.arguments || {};
        try {
          const data = await dispatchToolCall(toolName, toolArgs);
          return sendRpc({
            jsonrpc: '2.0',
            id,
            result: {
              content: [{ type: 'text', text: JSON.stringify(data, null, 2) }],
            },
          });
        } catch (err) {
          return sendRpc({
            jsonrpc: '2.0',
            id,
            result: {
              isError: true,
              content: [{ type: 'text', text: String(err?.message || err) }],
            },
          });
        }
      }

      sendRpc({
        jsonrpc: '2.0',
        id,
        error: { code: -32601, message: `Method not found: ${method}` },
      });
    } catch (err) {
      sendRpc({
        jsonrpc: '2.0',
        id,
        error: { code: -32603, message: String(err?.message || err) },
      });
    }
  });
}

import path from 'node:path';
import { fileURLToPath } from 'node:url';

const isDirect = Boolean(process.argv[1]) &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isDirect) {
  startStdioServer();
}
