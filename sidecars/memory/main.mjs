#!/usr/bin/env node
/**
 * Persistent Antigravity Sidecar daemon for Fy1 Memory.
 *
 * Dual-server isolation:
 * 1. SidecarApp (ANTIGRAVITY_SIDECAR_WEB_PORT): exclusively serves Host Web UI
 *    ('/' AUX_PANE + '/full' SIDEBAR) and strictly POST /api/* endpoints protected
 *    by Antigravity's ANTIGRAVITY_SIDECAR_UI_TOKEN.
 * 2. Internal loopback IPC (127.0.0.1:<ephemeral>): dedicated raw HTTP server for
 *    hooks & MCP with 256-bit Bearer token + strict Host + anti-browser-Origin checks.
 */

import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  commitDeleteCardPermanently,
  commitSaveCard,
  commitSaveProfile,
  commitTransitionCardStatus,
  reconcileIndexFromMarkdown,
} from '../../lib/commit.mjs';
import { ensureConfigFile, loadConfig, saveConfigPatch } from '../../lib/config.mjs';
import {
  getIndexStats,
  listCards,
  listDirtyEmbeddingCards,
  openSearchIndexDb,
  openWorkflowDb,
  suppressSqliteWarning,
  updateCardEmbedding,
} from '../../lib/db.mjs';
import { runDreaming, shouldTriggerAutoDream } from '../../lib/dreamer.mjs';
import { LocalOnnxEmbedder } from '../../lib/embedder.mjs';
import {
  claimNextExtractionJob,
  enqueueExtractionJob,
  getQueueSummary,
  markExtractionFailed,
  processExtractionJob,
  recoverExpiredExtractionLeases,
} from '../../lib/extractor.mjs';
import { createInternalIpcServer } from '../../lib/ipc.mjs';
import { atomicWriteJson } from '../../lib/lock.mjs';
import { readProfileMarkdown, VALID_STATUSES } from '../../lib/markdown-store.mjs';
import {
  canonicalDataRoot,
  ensureDataLayout,
  isInternalPluginAutomationPath,
  layoutPaths,
  recordProjectRoot,
  resolveProjectIdentity,
} from '../../lib/paths.mjs';
import { MemoryLlmClient } from '../../lib/llm-client.mjs';
import {
  buildRecallInjection,
  buildSessionStartContext,
  hybridRetrieve,
} from '../../lib/retriever.mjs';
import { inspectTranscriptForEnqueue } from '../../lib/transcript.mjs';
import { renderMemoryUiHtml } from './ui/app.mjs';

suppressSqliteWarning();

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN_VERSION = (() => {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.resolve(__dirname, '..', '..', 'plugin.json'), 'utf8'));
    return pkg.version || '0.1.0';
  } catch {
    return '0.1.0';
  }
})();

function restrictFileToCurrentUserBestEffort(filePath) {
  if (process.platform !== 'win32' || !fs.existsSync(filePath)) return;
  const user = process.env.USERNAME;
  if (!user) return;
  execFile(
    'icacls',
    [filePath, '/inheritance:r', '/grant:r', `${user}:(R,W)`],
    { windowsHide: true, timeout: 4000 },
    () => {},
  );
}

export async function startMemorySidecar({ standalonePort = null, dataDirOverride = null } = {}) {
  const dataDir = dataDirOverride || canonicalDataRoot(process.env);
  let paths = layoutPaths(dataDir);
  ensureDataLayout(paths);
  let config = ensureConfigFile(paths.configPath);
  paths = layoutPaths(dataDir, config.memoryRoot);
  ensureDataLayout(paths);

  const searchDb = openSearchIndexDb(paths.indexDbPath);
  const workflowDb = openWorkflowDb(paths.workflowDbPath);
  const embedder = new LocalOnnxEmbedder({ modelsDir: paths.modelsDir, embeddingConfig: config.embedding });
  const llmClient = new MemoryLlmClient({ paths });

  const internalToken = crypto.randomBytes(32).toString('hex');
  const workerId = `sidecar_${process.pid}`;

  let shuttingDown = false;
  let backfillRunning = false;
  let queueWorkerRunning = false;
  let dreamRunning = false;

  const reloadLiveConfig = () => {
    config = loadConfig(paths.configPath);
    embedder.config = config.embedding;
    return config;
  };

  async function runDirtyEmbeddingBackfill(limit = 16) {
    if (shuttingDown || backfillRunning || !embedder.isReady()) return 0;
    backfillRunning = true;
    let count = 0;
    try {
      const dirty = listDirtyEmbeddingCards(searchDb, { limit, targetModel: embedder.modelSignature });
      for (const card of dirty) {
        if (shuttingDown || !embedder.isReady()) break;
        const vec = await embedder.embedPassage(`${card.title}\n${card.body}`);
        if (vec) {
          updateCardEmbedding(searchDb, card.id, card.content_hash, vec, embedder.modelSignature);
          count++;
        }
      }
    } catch {
      // Retry on next timer sweep
    } finally {
      backfillRunning = false;
    }
    return count;
  }

  async function drainExtractionQueue() {
    if (shuttingDown || queueWorkerRunning) return;
    queueWorkerRunning = true;
    try {
      while (!shuttingDown) {
        const liveCfg = reloadLiveConfig();
        if (!liveCfg.enabled || liveCfg.llm?.provider === 'off') break;
        const leaseMs = Math.max(180_000, Number(liveCfg.llm?.agy?.timeoutSeconds || 60) * 3000);
        const job = claimNextExtractionJob(workflowDb, { workerId, leaseMs });
        if (!job) break;
        try {
          await processExtractionJob({
            paths,
            config: liveCfg,
            searchDb,
            workflowDb,
            embedder,
            llmClient,
            job,
          });
        } catch (err) {
          if (err?.code !== 'ELEASELOST') {
            markExtractionFailed(workflowDb, job.conversation_id, err?.message || String(err), {
              leaseToken: job.lease_token,
            });
          }
        }
      }
      // Check low-frequency auto Dreaming gate after queue drains
      const liveCfg = reloadLiveConfig();
      if (!shuttingDown && !dreamRunning && liveCfg.enabled && shouldTriggerAutoDream(workflowDb, liveCfg, Date.now(), { searchDb }).due) {
        dreamRunning = true;
        try {
          await runDreaming({ paths, config: liveCfg, searchDb, workflowDb, embedder, llmClient, manual: false });
        } catch {
          // Recorded in dream_runs table with failure backoff
        } finally {
          dreamRunning = false;
        }
      }
    } finally {
      queueWorkerRunning = false;
    }
  }

  async function runHybridSearch({ query, scope = 'all', projectKey = '', statuses = ['active'], limit = 6 }) {
    const liveCfg = reloadLiveConfig();
    let qVec = null;
    if (liveCfg.embedding?.enabled !== false && embedder.isReady()) {
      try {
        qVec = await embedder.embedQuery(query);
      } catch {
        qVec = null;
      }
    }
    const results = hybridRetrieve({
      searchDb,
      query,
      scopeFilter: scope,
      projectKey,
      config: liveCfg,
      queryVector: qVec,
      embeddingModel: embedder.modelSignature,
      statuses,
      maxCards: limit,
    });
    return {
      vectorUsed: Boolean(qVec),
      count: results.length,
      results,
    };
  }

  const isIpcAbortedOrExpired = (data, ctx) => {
    if (ctx?.isAborted?.()) return true;
    const deadlineAt = Number(data?.deadlineAt);
    if (Number.isFinite(deadlineAt) && deadlineAt > 0 && Date.now() >= deadlineAt) return true;
    return false;
  };

  // --- Internal IPC server (hooks + MCP) ---
  const ipcServer = createInternalIpcServer({
    token: internalToken,
    handlers: {
      '/ipc/health': async () => ({
        ok: true,
        pid: process.pid,
        version: PLUGIN_VERSION,
        embedder: embedder.status(),
      }),
      '/ipc/session-start': async (data, ctx) => {
        const liveCfg = reloadLiveConfig();
        if (data.projectIdentity?.projectKey && data.projectIdentity?.rootPath) {
          recordProjectRoot(paths, data.projectIdentity.projectKey, data.projectIdentity.rootPath, data.projectIdentity.displayName);
        }
        if (isIpcAbortedOrExpired(data, ctx)) {
          return { aborted: true, message: '' };
        }
        const message = buildSessionStartContext({
          paths,
          config: liveCfg,
          projectIdentity: data.projectIdentity || null,
          workflowDb,
          conversationId: String(data.conversationId || ''),
        });
        return { message: message || '' };
      },
      '/ipc/recall': async (data, ctx) => {
        const liveCfg = reloadLiveConfig();
        const query = String(data.query || '').trim();
        const conversationId = String(data.conversationId || '');
        if (data.projectIdentity?.projectKey && data.projectIdentity?.rootPath) {
          recordProjectRoot(paths, data.projectIdentity.projectKey, data.projectIdentity.rootPath, data.projectIdentity.displayName);
        }
        if (!query) return { message: '', injected: [], count: 0 };

        // Pure read search first; never mutate session_budgets / session_injections / recall_count
        // if the hook client already timed out or disconnected mid-flight.
        const { results, vectorUsed } = await runHybridSearch({
          query,
          scope: 'all',
          projectKey: String(data.projectKey || ''),
          statuses: ['active'],
          limit: liveCfg.retrieval?.maxCardsPerTurn || 4,
        });
        if (isIpcAbortedOrExpired(data, ctx)) {
          return { aborted: true, message: '', vectorUsed, count: 0 };
        }

        const profileMessage = data.includeSessionStart !== false
          ? buildSessionStartContext({
              paths,
              config: liveCfg,
              projectIdentity: data.projectIdentity || null,
              workflowDb,
              conversationId,
            })
          : null;

        const { message: recallMessage, injected } = buildRecallInjection({
          candidates: results,
          config: liveCfg,
          workflowDb,
          conversationId,
        });
        // Update recall counters on injected cards
        if (injected.length > 0) {
          const nowIso = new Date().toISOString();
          const upd = searchDb.prepare('UPDATE memories SET recall_count = recall_count + 1, last_recalled_at = ? WHERE id = ?');
          for (const item of injected) {
            try { upd.run(nowIso, item.card.id); } catch {}
          }
        }
        const combinedMessage = [profileMessage, recallMessage].filter(Boolean).join('\n\n');
        return {
          message: combinedMessage,
          vectorUsed,
          count: injected.length,
          profileInjected: Boolean(profileMessage),
        };
      },
      '/ipc/search': async data => {
        const out = await runHybridSearch({
          query: String(data.query || ''),
          scope: data.scope || 'all',
          projectKey: String(data.projectKey || ''),
          statuses: Array.isArray(data.statuses) ? data.statuses : ['active'],
          limit: Number(data.limit) || 6,
        });
        return {
          vectorUsed: out.vectorUsed,
          count: out.count,
          results: out.results.map(r => ({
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
            cosine: r.cosine,
            lexicalScore: r.lexicalScore,
            channel: r.channel,
            stale: r.stale,
          })),
        };
      },
      '/ipc/save': async data => {
        const payload = data.payload || {};
        let vec = undefined;
        if (embedder.isReady() && payload.title && payload.body) {
          vec = await embedder.embedPassage(`${payload.title}\n${payload.body}`).catch(() => undefined);
        }
        return commitSaveCard({
          paths,
          searchDb,
          workflowDb,
          payload,
          opId: data.opId,
          workspacePath: data.workspacePath || '',
          expectedContentHash: data.expectedContentHash || '',
          embedding: vec,
          embeddingModel: vec ? embedder.modelSignature : undefined,
        });
      },
      '/ipc/transition': async data => {
        return commitTransitionCardStatus({
          paths,
          searchDb,
          workflowDb,
          id: data.id,
          nextStatus: data.nextStatus,
          supersededBy: data.supersededBy || '',
          promoteToManual: Boolean(data.promoteToManual),
          actor: 'user',
          reason: data.reason || '',
          opId: data.opId,
          expectedContentHash: data.expectedContentHash || '',
        });
      },
      '/ipc/enqueue-extract': async data => {
        if (isInternalPluginAutomationPath(data?.workspacePath)) {
          return { ok: true, queued: false, skipped: 'plugin_automation_cwd' };
        }
        const liveCfg = reloadLiveConfig();
        if (data?.projectKey && data?.workspacePath) {
          recordProjectRoot(paths, data.projectKey, data.workspacePath);
        }
        const cid = String(data?.conversationId || '').trim();
        const curRow = cid
          ? workflowDb.prepare('SELECT last_committed_step FROM extraction_cursors WHERE conversation_id = ?').get(cid)
          : null;
        const afterStep = curRow ? Number(curRow.last_committed_step) : -1;
        const initialTailTurns = Number(liveCfg.extraction?.initialTailTurns ?? 6);
        const inspected = inspectTranscriptForEnqueue(data?.transcriptPath, { afterStepIndex: afterStep, initialTailTurns });
        const minTurns = Math.max(1, Number(liveCfg.extraction?.minNewUserTurns ?? 3));
        const idleFlushMs = Math.max(0, Number(liveCfg.extraction?.idleFlushSeconds ?? 180)) * 1000;
        const deferMs = inspected.unprocessedUserTurns >= minTurns ? 0 : idleFlushMs;
        enqueueExtractionJob(workflowDb, {
          ...data,
          deferMs,
          seedCursorStep: afterStep < 0 ? inspected.seedCursorStep : -1,
        });
        if (deferMs === 0) {
          setImmediate(() => { void drainExtractionQueue(); });
        }
        return { ok: true, queued: true, deferredMs: deferMs };
      },
      '/ipc/status': async () => ({
        version: PLUGIN_VERSION,
        pid: process.pid,
        dataDir: paths.dataDir,
        memoryRoot: paths.memoryRoot,
        writeMode: reloadLiveConfig().writeMode,
        embedder: embedder.status(),
        llm: llmClient.health(config),
        stats: getIndexStats(searchDb),
        queue: getQueueSummary(workflowDb),
      }),
    },
  });

  const internalPort = await ipcServer.listen();

  // --- Shared UI POST API handlers (protected by SidecarApp UI token) ---
  const uiApiHandlers = {
    '/api/snapshot': async data => {
      const liveCfg = reloadLiveConfig();
      const uris = Array.isArray(data?.workspaceUris) ? data.workspaceUris : [];
      let activeProject = null;
      for (const u of uris) {
        const id = resolveProjectIdentity(u);
        if (id) {
          activeProject = id;
          recordProjectRoot(paths, id.projectKey, id.rootPath, id.displayName);
          break;
        }
      }
      const cid = String(data?.conversationId || '').trim();
      const sessionInjections = cid
        ? workflowDb.prepare('SELECT * FROM session_injections WHERE conversation_id = ? ORDER BY injected_at DESC').all(cid)
        : [];
      const sessionBudget = cid
        ? (workflowDb.prepare('SELECT * FROM session_budgets WHERE conversation_id = ?').get(cid) || { total_chars: 0 })
        : { total_chars: 0 };
      const dreamRuns = workflowDb.prepare('SELECT * FROM dream_runs ORDER BY started_at DESC LIMIT 10').all();

      return {
        version: PLUGIN_VERSION,
        dataDir: paths.dataDir,
        memoryRoot: paths.memoryRoot,
        config: liveCfg,
        embedder: embedder.status(),
        llm: llmClient.health(liveCfg),
        stats: getIndexStats(searchDb),
        queue: getQueueSummary(workflowDb),
        activeProject,
        cards: listCards(searchDb, { limit: 500 }),
        profile: readProfileMarkdown(paths),
        sessionInjections,
        sessionBudget,
        dreamRuns,
      };
    },
    '/api/search': async data => runHybridSearch({
      query: String(data?.query || ''),
      scope: data?.scope || 'all',
      projectKey: String(data?.projectKey || ''),
      statuses: Array.isArray(data?.statuses) ? data.statuses : ['active'],
      limit: Number(data?.limit) || 12,
    }),
    '/api/card/save': async data => {
      let vec = undefined;
      if (embedder.isReady() && data?.title && data?.body) {
        vec = await embedder.embedPassage(`${data.title}\n${data.body}`).catch(() => undefined);
      }
      return commitSaveCard({
        paths,
        searchDb,
        workflowDb,
        expectedContentHash: data?.expectedContentHash || '',
        requireExpectedHashOnUpdate: true,
        workspacePath: data?.workspacePath || '',
        embedding: vec,
        embeddingModel: vec ? embedder.modelSignature : undefined,
        payload: {
          ...(data?.id ? { id: data.id } : {}),
          scope: data?.scope || 'global',
          project_key: data?.project_key || '',
          type: data?.type || 'user',
          title: data?.title,
          body: data?.body,
          tags: Array.isArray(data?.tags) ? data.tags : [],
          importance: Number(data?.importance) || 4,
          source: 'manual_ui',
          status: data?.status || 'active',
        },
      });
    },
    '/api/card/status': async data => commitTransitionCardStatus({
      paths,
      searchDb,
      workflowDb,
      id: data?.id,
      nextStatus: data?.nextStatus,
      supersededBy: data?.supersededBy || '',
      promoteToManual: Boolean(data?.promoteToManual),
      actor: 'user',
      reason: data?.reason || '',
      expectedContentHash: data?.expectedContentHash || '',
      requireExpectedHash: true,
      expectedConflictContentHash: data?.expectedConflictContentHash || '',
      requireConflictHash: true,
      allowMissingConflictTarget: Boolean(data?.allowMissingConflictTarget),
    }),
    '/api/card/delete': async data => commitDeleteCardPermanently({
      paths,
      searchDb,
      workflowDb,
      id: data?.id,
      expectedContentHash: data?.expectedContentHash || '',
      requireExpectedHash: true,
    }),
    '/api/cards/batch-status': async data => {
      const items = Array.isArray(data?.items) ? data.items : [];
      if (items.length === 0 || items.length > 500) {
        throw new Error('Batch items must contain 1 to 500 cards');
      }
      const nextStatus = String(data?.nextStatus || '').trim();
      if (!VALID_STATUSES.has(nextStatus)) {
        throw new Error(`Invalid batch nextStatus: ${nextStatus}`);
      }
      const promoteToManual = Boolean(data?.promoteToManual);
      const reason = String(data?.reason || 'UI batch action');
      const succeeded = [];
      const failed = [];
      for (const item of items) {
        try {
          await commitTransitionCardStatus({
            paths,
            searchDb,
            workflowDb,
            id: item?.id,
            nextStatus,
            promoteToManual,
            actor: 'user',
            reason,
            expectedContentHash: item?.expectedContentHash || '',
            requireExpectedHash: true,
            expectedConflictContentHash: item?.expectedConflictContentHash || '',
            requireConflictHash: true,
            allowMissingConflictTarget: Boolean(item?.allowMissingConflictTarget),
          });
          succeeded.push(item.id);
        } catch (err) {
          failed.push({ id: item?.id || '', error: String(err?.message || err) });
        }
      }
      return { ok: true, succeeded, failed };
    },
    '/api/cards/batch-delete': async data => {
      const items = Array.isArray(data?.items) ? data.items : [];
      if (items.length === 0 || items.length > 500) {
        throw new Error('Batch items must contain 1 to 500 cards');
      }
      const succeeded = [];
      const failed = [];
      for (const item of items) {
        try {
          await commitDeleteCardPermanently({
            paths,
            searchDb,
            workflowDb,
            id: item?.id,
            expectedContentHash: item?.expectedContentHash || '',
            requireExpectedHash: true,
          });
          succeeded.push(item.id);
        } catch (err) {
          failed.push({ id: item?.id || '', error: String(err?.message || err) });
        }
      }
      return { ok: true, succeeded, failed };
    },
    '/api/profile/save': async data => commitSaveProfile({
      paths,
      content: String(data?.content || ''),
      actor: 'user',
    }),
    '/api/settings/save': async data => {
      const prevThreads = embedder.appliedNumThreads;
      const wasReady = embedder.isReady();
      const next = saveConfigPatch(paths.configPath, data || {});
      config = next;
      embedder.config = next.embedding;
      if (wasReady && prevThreads && prevThreads !== embedder.numThreads) {
        void embedder.dispose().then(() => embedder.warmup());
      }
      return { ok: true, config: next };
    },
    '/api/dream/run': async () => {
      if (dreamRunning) throw new Error('Dreaming is already running');
      dreamRunning = true;
      try {
        return await runDreaming({
          paths,
          config: reloadLiveConfig(),
          searchDb,
          workflowDb,
          embedder,
          llmClient,
          manual: true,
        });
      } finally {
        dreamRunning = false;
      }
    },
    '/api/index/rebuild': async () => {
      const res = await reconcileIndexFromMarkdown({
        paths,
        searchDb,
        targetEmbeddingModel: embedder.isReady() ? embedder.modelSignature : '',
      });
      setImmediate(() => { void runDirtyEmbeddingBackfill(64); });
      return res;
    },
    '/api/model/warmup': async () => {
      embedder.config = reloadLiveConfig().embedding;
      void embedder.warmup().then(ok => { if (ok) void runDirtyEmbeddingBackfill(64); });
      return { ok: true, state: embedder.state };
    },
    '/api/queue/retry': async () => {
      const info = workflowDb.prepare(`
        UPDATE extraction_queue
        SET state = 'pending', attempts = 0, next_retry_at = 0, last_error = '', updated_at = ?
        WHERE state IN ('retry_wait', 'dead_letter')
      `).run(Date.now());
      setImmediate(() => { void drainExtractionQueue(); });
      return { ok: true, requeued: info.changes };
    },
  };

  // --- Start Host SidecarApp or Standalone UI HTTP server ---
  let uiPort = 0;
  let closeUiServer = async () => {};

  const hasHostSidecarEnv = Boolean(
    standalonePort === null &&
    process.env.ANTIGRAVITY_SIDECAR_WEB_PORT &&
    process.env.ANTIGRAVITY_LS_ADDRESS &&
    process.env.ANTIGRAVITY_CSRF_TOKEN,
  );

  if (hasHostSidecarEnv) {
    const { SidecarApp, Response } = await import('sidecar_sdk');
    const app = new SidecarApp();
    app.page('/', () => new Response(renderMemoryUiHtml({ mode: 'aux', version: PLUGIN_VERSION }), {
      contentType: 'text/html; charset=utf-8',
    }));
    app.page('/full', () => new Response(renderMemoryUiHtml({ mode: 'full', version: PLUGIN_VERSION }), {
      contentType: 'text/html; charset=utf-8',
    }));
    for (const [route, fn] of Object.entries(uiApiHandlers)) {
      app.api(route, async data => fn(data || {}), 'POST');
    }
    const srv = await app.run();
    uiPort = srv.address().port;
    closeUiServer = () => app.close();
  } else {
    const port = standalonePort !== null ? standalonePort : 0;
    const standaloneServer = http.createServer((req, res) => {
      const url = new URL(req.url || '/', 'http://127.0.0.1');
      if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/full')) {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(renderMemoryUiHtml({ mode: url.pathname === '/full' ? 'full' : 'aux', version: PLUGIN_VERSION }));
        return;
      }
      if (req.method === 'GET' && url.pathname === '/preload.js') {
        res.writeHead(200, { 'Content-Type': 'application/javascript' });
        res.end('/* standalone mode */');
        return;
      }
      if (req.method === 'POST' && uiApiHandlers[url.pathname]) {
        const chunks = [];
        req.on('data', c => chunks.push(c));
        req.on('end', async () => {
          try {
            const raw = Buffer.concat(chunks).toString('utf8').trim();
            const data = raw ? JSON.parse(raw) : {};
            const out = await uiApiHandlers[url.pathname](data);
            res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify(out));
          } catch (err) {
            res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ error: String(err?.message || err) }));
          }
        });
        return;
      }
      res.writeHead(404);
      res.end('Not found');
    });
    await new Promise((resolve, reject) => {
      standaloneServer.once('error', reject);
      standaloneServer.listen(port, '127.0.0.1', () => {
        uiPort = standaloneServer.address().port;
        resolve();
      });
    });
    closeUiServer = () => new Promise(resolve => standaloneServer.close(() => resolve()));
  }

  function writeRuntimeHeartbeat() {
    if (shuttingDown) return;
    try {
      atomicWriteJson(paths.runtimePath, {
        pid: process.pid,
        version: PLUGIN_VERSION,
        internalPort,
        internalToken,
        uiPort,
        modelState: embedder.state,
        heartbeatAt: Date.now(),
      });
    } catch {}
  }

  writeRuntimeHeartbeat();
  restrictFileToCurrentUserBestEffort(paths.runtimePath);

  // Initial startup maintenance (non-blocking for HTTP readiness)
  recoverExpiredExtractionLeases(workflowDb);
  await reconcileIndexFromMarkdown({ paths, searchDb });
  if (config.embedding?.enabled !== false) {
    void embedder.warmup().then(ok => {
      writeRuntimeHeartbeat();
      if (ok) void runDirtyEmbeddingBackfill(64);
    });
  }

  const heartbeatTimer = setInterval(writeRuntimeHeartbeat, 10_000);
  const queueTimer = setInterval(() => { void drainExtractionQueue(); }, 5_000);
  const backfillTimer = setInterval(() => { void runDirtyEmbeddingBackfill(16); }, 15_000);
  const syncTimer = setInterval(() => {
    void reconcileIndexFromMarkdown({ paths, searchDb }).catch(() => {});
  }, 60_000);

  async function shutdown() {
    if (shuttingDown) return;
    shuttingDown = true;
    clearInterval(heartbeatTimer);
    clearInterval(queueTimer);
    clearInterval(backfillTimer);
    clearInterval(syncTimer);
    try { await llmClient.close(); } catch {}
    try { await embedder.dispose(); } catch {}
    try { await ipcServer.close(); } catch {}
    try { await closeUiServer(); } catch {}
    try { searchDb.close(); } catch {}
    try { workflowDb.close(); } catch {}
    try {
      const rt = JSON.parse(fs.readFileSync(paths.runtimePath, 'utf8'));
      if (rt.pid === process.pid) fs.unlinkSync(paths.runtimePath);
    } catch {}
  }

  return {
    paths,
    internalPort,
    internalToken,
    uiPort,
    embedder,
    llmClient,
    searchDb,
    workflowDb,
    drainExtractionQueue,
    runDirtyEmbeddingBackfill,
    shutdown,
  };
}

const isDirect = Boolean(process.argv[1]) &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isDirect) {
  const args = process.argv.slice(2);
  const portIdx = args.indexOf('--standalone-port');
  const standalonePort = portIdx >= 0 ? Number(args[portIdx + 1] || 0) : null;

  startMemorySidecar({ standalonePort })
    .then(handle => {
      console.error(`[fy1-memory] sidecar ready (ui=${handle.uiPort}, ipc=${handle.internalPort})`);
      const onExit = () => {
        void handle.shutdown().finally(() => process.exit(0));
      };
      process.once('SIGINT', onExit);
      process.once('SIGTERM', onExit);
    })
    .catch(err => {
      console.error(`[fy1-memory] fatal startup error: ${err?.stack || err}`);
      process.exit(1);
    });
}
