#!/usr/bin/env node
/**
 * Fast fail-open lifecycle hook handler for SessionStart, PreInvocation, and Stop.
 *
 * Critical latency guarantees:
 * - Worker recursion (FY1_MEMORY_WORKER=1) exits immediately before loading SQLite.
 * - PreInvocation with invocationNum !== 0 exits in < 5ms without touching IPC or disk.
 * - Strict end-to-end deadline with short 50ms SQLite busy_timeout fallback so hooks
 *   never stall Antigravity's agent loop.
 */

const startMs = Date.now();

function readStdin(maxBytes = 512 * 1024) {
  return new Promise(resolve => {
    const chunks = [];
    let total = 0;
    process.stdin.on('data', chunk => {
      total += chunk.length;
      if (total <= maxBytes) chunks.push(chunk);
    });
    process.stdin.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    process.stdin.on('error', () => resolve(''));
  });
}

function emitAndExit(obj) {
  process.stdout.write(`${JSON.stringify(obj)}\n`);
}

function makeSystemInject(text) {
  if (!text || !text.trim()) return {};
  return {
    injectSteps: [
      {
        systemMessage: {
          systemMessage: text,
        },
      },
    ],
  };
}

export async function handleHookPayload(rawInput, { env = process.env, invokedAt = Date.now() } = {}) {
  const callStartMs = Number.isFinite(invokedAt) ? invokedAt : Date.now();
  // Prevent infinite recursion from background Antigravity extraction/Dreaming workers
  if (env.FY1_MEMORY_WORKER === '1') {
    return { output: {}, skipped: 'worker_recursion' };
  }

  const trimmed = String(rawInput || '').trim();
  if (!trimmed) return { output: {}, skipped: 'empty_stdin' };

  let event;
  try {
    event = JSON.parse(trimmed);
  } catch {
    return { output: {}, skipped: 'invalid_json' };
  }

  const eventName = String(event.hookEventName || '').trim();

  // Ultra-fast gate BEFORE importing SQLite or retriever modules
  if (eventName === 'PreInvocation') {
    if (Number.isInteger(event.invocationNum) && event.invocationNum !== 0) {
      return { output: {}, skipped: 'mid_turn_invocation' };
    }
    if (!String(event.lastUserInput || '').trim()) {
      return { output: {}, skipped: 'empty_user_input' };
    }
  } else if (eventName === 'Stop') {
    if (event.continuationActive === true) {
      return { output: { decision: 'allow' }, skipped: 'continuation_active' };
    }
    if (event.fullyIdle === false) {
      return { output: { decision: 'allow' }, skipped: 'not_fully_idle' };
    }
    const term = String(event.terminationReason || '');
    if (['USER_CANCELED', 'ERROR', 'TERMINAL_CUSTOM_HOOK'].includes(term)) {
      return { output: { decision: 'allow' }, skipped: `termination_${term}` };
    }
  } else if (eventName === 'SessionStart') {
    if (!String(event.lastUserInput || '').trim()) {
      return { output: {}, skipped: 'empty_user_input' };
    }
  } else {
    return { output: {}, skipped: 'unsupported_event' };
  }

  // Lazy load modules only after fast-path gates pass
  const [
    { loadConfig },
    { callSidecarIpc },
    {
      canonicalDataRoot,
      ensureDataLayout,
      isPluginAutomationEvent,
      layoutPaths,
      recordProjectRoot,
      resolveWorkspaceFromEvent,
    },
  ] = await Promise.all([
    import('../lib/config.mjs'),
    import('../lib/ipc.mjs'),
    import('../lib/paths.mjs'),
  ]);

  // Skip hooks for internal plugin automation sessions (e.g. fy1-agy-retitle/worker-cwd)
  if (isPluginAutomationEvent(event)) {
    return { output: eventName === 'Stop' ? { decision: 'allow' } : {}, skipped: 'plugin_automation_cwd' };
  }

  const dataDir = canonicalDataRoot(env);
  const basePaths = layoutPaths(dataDir);
  const config = loadConfig(basePaths.configPath);
  if (!config.enabled) {
    return { output: eventName === 'Stop' ? { decision: 'allow' } : {}, skipped: 'disabled' };
  }

  const paths = layoutPaths(dataDir, config.memoryRoot);
  const projectIdentity = resolveWorkspaceFromEvent(event);
  if (projectIdentity?.projectKey && projectIdentity?.rootPath) {
    recordProjectRoot(paths, projectIdentity.projectKey, projectIdentity.rootPath, projectIdentity.displayName);
  }
  const conversationId = String(event.conversationId || '').trim();

  if (eventName === 'SessionStart') {
    const budgetMs = Math.max(150, Number(config.retrieval?.hookBudgetMs || 1500));
    const remaining = Math.max(120, budgetMs - (Date.now() - callStartMs));
    const ipcTimeout = Math.min(remaining, 800);
    const ipc = await callSidecarIpc(
      paths.runtimePath,
      '/ipc/session-start',
      {
        conversationId,
        projectIdentity,
        deadlineAt: Date.now() + Math.max(50, ipcTimeout - 25),
      },
      { timeoutMs: ipcTimeout },
    );
    if (ipc.ok) {
      return { output: makeSystemInject(ipc.data?.message || ''), mode: 'sidecar' };
    }
    if (ipc.kind === 'auth_error') {
      return { output: {}, skipped: 'ipc_auth_error' };
    }

    // Direct lightweight fallback (CLI or Sidecar cold start)
    const [{ openWorkflowDb, suppressSqliteWarning }, { buildSessionStartContext }] = await Promise.all([
      import('../lib/db.mjs'),
      import('../lib/retriever.mjs'),
    ]);
    suppressSqliteWarning();
    ensureDataLayout(paths);
    let wfDb;
    try {
      wfDb = openWorkflowDb(paths.workflowDbPath, { busyTimeoutMs: 50 });
      const msg = buildSessionStartContext({ paths, config, projectIdentity, workflowDb: wfDb, conversationId });
      return { output: makeSystemInject(msg || ''), mode: 'fallback_direct' };
    } catch {
      return { output: {}, skipped: 'fallback_error' };
    } finally {
      try { wfDb?.close(); } catch {}
    }
  }

  if (eventName === 'PreInvocation') {
    const { isTrivialPrompt } = await import('../lib/retriever.mjs');
    const { extractCleanUserText } = await import('../lib/transcript.mjs');
    const cleanQuery = extractCleanUserText(event.lastUserInput);
    if (isTrivialPrompt(cleanQuery)) {
      return { output: {}, skipped: 'trivial_prompt' };
    }

    const budgetMs = Math.max(150, Number(config.retrieval?.hookBudgetMs || 1500));
    const ipcTimeout = Math.max(150, budgetMs - (Date.now() - callStartMs) - 60);
    const ipc = await callSidecarIpc(
      paths.runtimePath,
      '/ipc/recall',
      {
        conversationId,
        query: cleanQuery,
        projectKey: projectIdentity?.projectKey || '',
        projectIdentity,
        includeSessionStart: true,
        deadlineAt: Date.now() + Math.max(50, ipcTimeout - 25),
      },
      { timeoutMs: ipcTimeout },
    );
    if (ipc.ok) {
      return { output: makeSystemInject(ipc.data?.message || ''), mode: 'sidecar' };
    }
    if (ipc.kind === 'auth_error') {
      return { output: {}, skipped: 'ipc_auth_error' };
    }

    // Strict deadline fallback: Resident Profile (once) + BM25-only direct read (<= 50ms DB wait)
    const fallbackBudget = Math.max(100, Number(config.retrieval?.cliFallbackBudgetMs || 400));
    if (Date.now() - callStartMs > fallbackBudget) {
      return { output: {}, skipped: 'budget_exhausted' };
    }

    const fs = await import('node:fs');
    const [
      { openSearchIndexDb, openWorkflowDb, suppressSqliteWarning },
      { buildRecallInjection, buildSessionStartContext, hybridRetrieve },
    ] = await Promise.all([
      import('../lib/db.mjs'),
      import('../lib/retriever.mjs'),
    ]);
    suppressSqliteWarning();
    ensureDataLayout(paths);
    let sDb;
    let wfDb;
    try {
      wfDb = openWorkflowDb(paths.workflowDbPath, { busyTimeoutMs: 50 });
      const profileMsg = buildSessionStartContext({
        paths,
        config,
        projectIdentity,
        workflowDb: wfDb,
        conversationId,
      });

      let recallMsg = '';
      if (fs.existsSync(paths.indexDbPath)) {
        sDb = openSearchIndexDb(paths.indexDbPath, { readOnly: true, busyTimeoutMs: 50 });
        const candidates = hybridRetrieve({
          searchDb: sDb,
          query: cleanQuery,
          projectKey: projectIdentity?.projectKey || '',
          config,
          queryVector: null,
        });
        recallMsg = buildRecallInjection({
          candidates,
          config,
          workflowDb: wfDb,
          conversationId,
        }).message;
      }

      const combined = [profileMsg, recallMsg].filter(Boolean).join('\n\n');
      return { output: makeSystemInject(combined), mode: 'fallback_bm25' };
    } catch {
      return { output: {}, skipped: 'fallback_bm25_error' };
    } finally {
      try { sDb?.close(); } catch {}
      try { wfDb?.close(); } catch {}
    }
  }

  if (eventName === 'Stop') {
    if (config.llm?.provider === 'off') {
      return { output: { decision: 'allow' }, skipped: 'llm_off' };
    }
    const transcriptPath = String(event.transcriptPath || '').trim();
    if (!conversationId || !transcriptPath) {
      return { output: { decision: 'allow' }, skipped: 'missing_transcript' };
    }

    const { inspectTranscriptForEnqueue } = await import('../lib/transcript.mjs');
    const initialTailTurns = Number(config.extraction?.initialTailTurns ?? 6);
    const inspected = inspectTranscriptForEnqueue(transcriptPath, { afterStepIndex: -1, initialTailTurns });
    const targetStep = inspected.latestDoneStep;
    const jobPayload = {
      conversationId,
      transcriptPath,
      workspacePath: projectIdentity?.rootPath || String(event.cwd || ''),
      projectKey: projectIdentity?.projectKey || '',
      targetStep,
    };

    const ipc = await callSidecarIpc(paths.runtimePath, '/ipc/enqueue-extract', jobPayload, { timeoutMs: 160 });
    if (ipc.ok) {
      return { output: { decision: 'allow' }, mode: 'sidecar_enqueued' };
    }
    if (ipc.kind === 'auth_error') {
      return { output: { decision: 'allow' }, skipped: 'ipc_auth_error' };
    }

    // Durable fallback enqueue directly into workflow.sqlite (picked up next time Sidecar runs)
    const [{ openWorkflowDb, suppressSqliteWarning }, { enqueueExtractionJob }] = await Promise.all([
      import('../lib/db.mjs'),
      import('../lib/extractor.mjs'),
    ]);
    suppressSqliteWarning();
    ensureDataLayout(paths);
    let wfDb;
    try {
      wfDb = openWorkflowDb(paths.workflowDbPath, { busyTimeoutMs: 50 });
      const curRow = wfDb.prepare('SELECT last_committed_step FROM extraction_cursors WHERE conversation_id = ?').get(conversationId);
      const afterStep = curRow ? Number(curRow.last_committed_step) : -1;
      const deltaInspect = afterStep >= 0
        ? inspectTranscriptForEnqueue(transcriptPath, { afterStepIndex: afterStep, initialTailTurns })
        : inspected;
      const minTurns = Math.max(1, Number(config.extraction?.minNewUserTurns ?? 3));
      const idleFlushMs = Math.max(0, Number(config.extraction?.idleFlushSeconds ?? 180)) * 1000;
      const deferMs = deltaInspect.unprocessedUserTurns >= minTurns ? 0 : idleFlushMs;
      enqueueExtractionJob(wfDb, {
        ...jobPayload,
        deferMs,
        seedCursorStep: afterStep < 0 ? deltaInspect.seedCursorStep : -1,
      });
      return { output: { decision: 'allow' }, mode: 'fallback_enqueued' };
    } catch {
      return { output: { decision: 'allow' }, skipped: 'enqueue_error' };
    } finally {
      try { wfDb?.close(); } catch {}
    }
  }

  return { output: {} };
}

import path from 'node:path';
import { fileURLToPath } from 'node:url';

const isDirect = Boolean(process.argv[1]) &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isDirect) {
  let raw = '';
  let eventName = '';
  try {
    raw = await readStdin();
    try { eventName = String(JSON.parse(raw)?.hookEventName || ''); } catch {}
    const { output } = await handleHookPayload(raw, { invokedAt: startMs });
    emitAndExit(output || (eventName === 'Stop' ? { decision: 'allow' } : {}));
  } catch {
    emitAndExit(eventName === 'Stop' ? { decision: 'allow' } : {});
  }
}
