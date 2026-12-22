#!/usr/bin/env node
import { reconcileIndexFromMarkdown } from '../lib/commit.mjs';
import { ensureConfigFile, loadConfig } from '../lib/config.mjs';
import { getIndexStats, openSearchIndexDb, openWorkflowDb, suppressSqliteWarning } from '../lib/db.mjs';
import { runDreaming } from '../lib/dreamer.mjs';
import { LocalOnnxEmbedder } from '../lib/embedder.mjs';
import { getQueueSummary } from '../lib/extractor.mjs';
import { callSidecarIpc } from '../lib/ipc.mjs';
import { MemoryLlmClient } from '../lib/llm-client.mjs';
import { canonicalDataRoot, ensureDataLayout, layoutPaths, resolveProjectIdentity } from '../lib/paths.mjs';
import { hybridRetrieve } from '../lib/retriever.mjs';

suppressSqliteWarning();

const [cmd = 'status', ...rest] = process.argv.slice(2);
const dataDir = canonicalDataRoot(process.env);
let paths = layoutPaths(dataDir);
ensureDataLayout(paths);
const config = ensureConfigFile(paths.configPath);
paths = layoutPaths(dataDir, config.memoryRoot);
ensureDataLayout(paths);

if (cmd === 'status') {
  const ipc = await callSidecarIpc(paths.runtimePath, '/ipc/status', {}, { timeoutMs: 1500 });
  if (ipc.ok) {
    console.log(JSON.stringify({ sidecarRunning: true, ...ipc.data }, null, 2));
  } else {
    const sDb = openSearchIndexDb(paths.indexDbPath);
    const wfDb = openWorkflowDb(paths.workflowDbPath);
    console.log(JSON.stringify({
      sidecarRunning: false,
      ipcKind: ipc.kind,
      dataDir: paths.dataDir,
      memoryRoot: paths.memoryRoot,
      config,
      stats: getIndexStats(sDb),
      queue: getQueueSummary(wfDb),
    }, null, 2));
    sDb.close();
    wfDb.close();
  }
} else if (cmd === 'rebuild') {
  const sDb = openSearchIndexDb(paths.indexDbPath);
  const res = await reconcileIndexFromMarkdown({ paths, searchDb: sDb });
  console.log(JSON.stringify(res, null, 2));
  sDb.close();
} else if (cmd === 'search') {
  const query = rest.join(' ').trim();
  const sDb = openSearchIndexDb(paths.indexDbPath);
  const proj = resolveProjectIdentity(process.cwd());
  const results = hybridRetrieve({ searchDb: sDb, query, projectKey: proj?.projectKey || '', config });
  console.log(JSON.stringify(results, null, 2));
  sDb.close();
} else if (cmd === 'warmup') {
  const embedder = new LocalOnnxEmbedder({ modelsDir: paths.modelsDir, embeddingConfig: config.embedding });
  const t0 = Date.now();
  const ok = await embedder.warmup();
  console.log(JSON.stringify({ ok, elapsedMs: Date.now() - t0, status: embedder.status() }, null, 2));
  await embedder.dispose();
} else if (cmd === 'dream') {
  const sDb = openSearchIndexDb(paths.indexDbPath);
  const wfDb = openWorkflowDb(paths.workflowDbPath);
  const llmClient = new MemoryLlmClient({ paths });
  try {
    const res = await runDreaming({ paths, config, searchDb: sDb, workflowDb: wfDb, embedder: null, llmClient, manual: true });
    console.log(JSON.stringify(res, null, 2));
  } finally {
    await llmClient.close();
    sDb.close();
    wfDb.close();
  }
} else {
  console.error('Usage: node scripts/cli.mjs <status|rebuild|search <q>|warmup|dream>');
  process.exit(1);
}
