import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  commitDeleteCardPermanently,
  commitSaveCard,
  commitTransitionCardStatus,
  reconcileIndexFromMarkdown,
} from '../lib/commit.mjs';
import { ensureConfigFile, loadConfig, saveConfigPatch } from '../lib/config.mjs';
import {
  getCardById,
  getIndexStats,
  listCards,
  openSearchIndexDb,
  openWorkflowDb,
  suppressSqliteWarning,
} from '../lib/db.mjs';
import { runDreaming, shouldTriggerAutoDream } from '../lib/dreamer.mjs';
import {
  AUTO_EXTRACTION_TYPES,
  assertExtractionLease,
  claimNextExtractionJob,
  enqueueExtractionJob,
  markExtractionCommitted,
  markExtractionFailed,
  processExtractionJob,
  renewExtractionLease,
  validateExtractedMemories,
} from '../lib/extractor.mjs';
import { MemoryLlmClient, buildTextPrompt } from '../lib/llm-client.mjs';
import { atomicWriteJson } from '../lib/lock.mjs';
import { readProfileMarkdown, writeProfileMarkdown } from '../lib/markdown-store.mjs';
import { ensureDataLayout, layoutPaths, projectPaths, resolveProjectIdentity } from '../lib/paths.mjs';
import { buildSessionStartContext, hybridRetrieve, isTrivialPrompt } from '../lib/retriever.mjs';
import { inspectTranscriptForEnqueue } from '../lib/transcript.mjs';
import { handleHookPayload } from '../scripts/hook.mjs';
import { startMemorySidecar } from '../sidecars/memory/main.mjs';
import { readClientScript, renderMemoryUiHtml } from '../sidecars/memory/ui/app.mjs';

suppressSqliteWarning();

function makeTempEnv(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fy1-reg-'));
  const paths = layoutPaths(dir);
  ensureDataLayout(paths);
  const config = ensureConfigFile(paths.configPath);
  const searchDb = openSearchIndexDb(paths.indexDbPath);
  const workflowDb = openWorkflowDb(paths.workflowDbPath);
  const extraClosers = [];
  t.after(async () => {
    for (const fn of extraClosers) {
      try { await fn(); } catch {}
    }
    try { searchDb.close(); } catch {}
    try { workflowDb.close(); } catch {}
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return { dir, paths, config, searchDb, workflowDb, onCleanup: fn => extraClosers.push(fn) };
}

test('Regression #1: Rendered UI scripts compile cleanly and UI POST endpoints enforce expectedContentHash', async t => {
  for (const mode of ['aux', 'full']) {
    const html = renderMemoryUiHtml({ mode, version: '0.1.0' });
    const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/gi)].map(m => m[1]);
    assert.ok(scripts.length >= 2, `Expected inline bootstrap and client scripts for mode=${mode}`);
    for (const src of scripts) {
      assert.doesNotThrow(() => new Function(src), `Inline script failed JS syntax parse in mode=${mode}`);
    }
  }
  const clientJs = readClientScript();
  assert.doesNotThrow(() => new Function(clientJs));
  assert.match(clientJs, /isUserEditing/);
  assert.match(clientJs, /expectedContentHash/);
  assert.match(clientJs, /syncThemeScheme/);

  // Theme token isolation: NEVER declare unprefixed host tokens (--muted, --accent, --border, --radius) on :root
  const fullHtml = renderMemoryUiHtml({ mode: 'full', version: '0.1.0' });
  const styleMatch = /<style>([\s\S]*?)<\/style>/i.exec(fullHtml);
  assert.ok(styleMatch);
  const css = styleMatch[1];
  for (const forbidden of [/--muted\s*:/, /--accent\s*:/, /--border\s*:/, /--radius\s*:/]) {
    assert.doesNotMatch(css, forbidden, `CSS must not shadow host token ${forbidden}`);
  }
  assert.match(css, /--fm-muted:\s*var\(--muted-foreground/);
  assert.match(css, /--fm-primary-fg:\s*var\(--primary-foreground/);
  assert.match(css, /:root\[data-theme="dark"\]/);

  // Verify standalone Sidecar UI POST endpoints enforce expectedContentHash
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fy1-ui-http-'));
  const paths = layoutPaths(dir);
  ensureDataLayout(paths);
  atomicWriteJson(paths.configPath, { embedding: { enabled: false }, llm: { provider: 'off' } });
  const sidecar = await startMemorySidecar({ standalonePort: 0, dataDirOverride: dir });
  t.after(async () => {
    await sidecar.shutdown();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const post = async (route, body) => {
    const res = await fetch(`http://127.0.0.1:${sidecar.uiPort}${route}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    return { status: res.status, json: await res.json() };
  };

  const saved = await post('/api/card/save', {
    scope: 'global', type: 'user', title: 'UI并发测试卡', body: '初始正文内容', tags: ['ui'],
  });
  assert.equal(saved.status, 200);
  const cardId = saved.json.card.id;
  const origHash = saved.json.card.content_hash;

  // Stale hash on status transition must be rejected
  const staleStatus = await post('/api/card/status', {
    id: cardId, nextStatus: 'archived', expectedContentHash: 'wrong_hash_0000',
  });
  assert.equal(staleStatus.status, 500);
  assert.match(staleStatus.json.error, /Conflict/i);

  // Matching hash succeeds
  const okArchive = await post('/api/card/status', {
    id: cardId, nextStatus: 'archived', expectedContentHash: origHash,
  });
  assert.equal(okArchive.status, 200);
  const archivedHash = okArchive.json.card.content_hash;

  // Stale hash on delete must be rejected
  const staleDel = await post('/api/card/delete', { id: cardId, expectedContentHash: origHash });
  assert.equal(staleDel.status, 500);
  assert.match(staleDel.json.error, /Conflict/i);

  // Matching hash deletes cleanly
  const okDel = await post('/api/card/delete', { id: cardId, expectedContentHash: archivedHash });
  assert.equal(okDel.status, 200);
  assert.equal(okDel.json.deleted, true);
});

test('Regression #2: Mode 2B holds Dreaming & auto updates in pending_review without mutating active cards or profile.md', async t => {
  const { paths, searchDb, workflowDb } = makeTempEnv(t);
  writeProfileMarkdown(paths, '- 原始画像: 保持不变');

  const c1 = await commitSaveCard({
    paths, searchDb, workflowDb,
    payload: { scope: 'global', type: 'user', title: '自动卡A', body: '昨天决定使用 Node 22 开发。', source: 'auto' },
  });
  const c2 = await commitSaveCard({
    paths, searchDb, workflowDb,
    payload: { scope: 'global', type: 'user', title: '自动卡B', body: '重复的 Node 22 偏好。', source: 'auto' },
  });
  const h1Before = c1.card.content_hash;
  const h2Before = c2.card.content_hash;

  // Switch to Mode 2B
  const cfg2b = saveConfigPatch(paths.configPath, { writeMode: '2b' });

  // Direct auto update to existing active card under 2B must NOT mutate active card in place
  const direct2b = await commitSaveCard({
    paths, searchDb, workflowDb,
    payload: {
      id: c1.card.id,
      scope: 'global',
      type: 'user',
      title: '被2B拦下的改写',
      body: '这条自动改写只能进待确认栏，不能覆写生效卡。',
      source: 'auto',
    },
  });
  assert.equal(direct2b.heldFor2bReview, true);
  assert.equal(direct2b.card.status, 'pending_review');
  assert.equal(direct2b.card.conflict_with, c1.card.id);
  assert.notEqual(direct2b.card.id, c1.card.id);
  assert.equal(getCardById(searchDb, c1.card.id).content_hash, h1Before);

  // Dreaming under Mode 2B must NOT mutate active cards, retire cards, or overwrite profile.md
  const dreamLlm = {
    invokeJson: async () => ({
      json: {
        merges: [{
          keep_id: c1.card.id,
          retire_ids: [c2.card.id],
          merged_title: '合并后的自动卡',
          merged_body: '2026-12-22 决定使用 Node 22 开发。',
          reason: '去重',
        }],
        supersedes: [{ old_id: c2.card.id, new_id: c1.card.id, reason: '旧卡' }],
        date_updates: [{ id: c1.card.id, updated_body: '2026-12-22 决定使用 Node 22 开发。', reason: '绝对日期' }],
        profile_markdown: '- 被 Dreaming 覆写的画像',
      },
      model: 'mock', transport: 'mock',
    }),
  };

  const res = await runDreaming({ paths, config: cfg2b, searchDb, workflowDb, embedder: null, llmClient: dreamLlm, manual: true });
  assert.equal(res.ok, true);
  assert.equal(res.summary.mergesCount, 0);
  assert.equal(res.summary.supersedesCount, 0);
  assert.equal(res.summary.dateUpdatesCount, 0);
  assert.equal(res.summary.profileUpdated, false);
  assert.ok(res.summary.pendingCandidatesCount >= 2);
  assert.equal(getCardById(searchDb, c1.card.id).status, 'active');
  assert.equal(getCardById(searchDb, c1.card.id).content_hash, h1Before);
  assert.equal(getCardById(searchDb, c2.card.id).status, 'active');
  assert.equal(getCardById(searchDb, c2.card.id).content_hash, h2Before);
  assert.equal(readProfileMarkdown(paths), '- 原始画像: 保持不变');
});

test('Regression #3: Auto-to-manual promotion changes content_hash and blocks in-flight Dreaming auto transitions', async t => {
  const { paths, config, searchDb, workflowDb } = makeTempEnv(t);
  const c1 = await commitSaveCard({
    paths, searchDb, workflowDb,
    payload: { scope: 'global', type: 'user', title: '编辑器偏好', body: '偏好紧凑字体与深色主题。', source: 'auto' },
  });
  const c2 = await commitSaveCard({
    paths, searchDb, workflowDb,
    payload: { scope: 'global', type: 'user', title: '字体偏好重复', body: '也提到了紧凑字体偏好。', source: 'auto' },
  });

  // Promote c2 to manual_ui with IDENTICAL title & body -> content_hash MUST change
  const beforeHash = c2.card.content_hash;
  const promoted = await commitTransitionCardStatus({
    paths, searchDb, workflowDb,
    id: c2.card.id, nextStatus: 'active', promoteToManual: true, actor: 'user',
  });
  assert.equal(promoted.card.source, 'manual_ui');
  assert.notEqual(promoted.card.content_hash, beforeHash);

  // Automatic status transition against manual_ui card MUST fail even without expectedContentHash
  await assert.rejects(
    () => commitTransitionCardStatus({
      paths, searchDb, workflowDb,
      id: c2.card.id, nextStatus: 'superseded', supersededBy: c1.card.id, actor: 'auto',
    }),
    err => err.code === 'EPROTECTED',
  );

  // Mid-flight promotion during Dreaming inference MUST be caught and skipped
  const c3 = await commitSaveCard({
    paths, searchDb, workflowDb,
    payload: { scope: 'global', type: 'user', title: '并发提升卡', body: '稍后会在 Dreaming 推理中被用户手动锁定。', source: 'auto' },
  });
  const dreamLlm = {
    invokeJson: async () => {
      // Simulate user promoting c3 mid-flight while Dreaming LLM is running
      await commitTransitionCardStatus({
        paths, searchDb, workflowDb,
        id: c3.card.id, nextStatus: 'active', promoteToManual: true, actor: 'user',
      });
      return {
        json: {
          merges: [],
          supersedes: [{ old_id: c3.card.id, new_id: c1.card.id, reason: 'stale plan' }],
          date_updates: [],
          profile_markdown: '',
        },
        model: 'mock', transport: 'mock',
      };
    },
  };
  const res = await runDreaming({ paths, config, searchDb, workflowDb, embedder: null, llmClient: dreamLlm, manual: true });
  assert.equal(res.summary.supersedesCount, 0);
  assert.ok(res.summary.details.skippedConflicts.includes(c3.card.id));
  assert.equal(getCardById(searchDb, c3.card.id).status, 'active');
  assert.equal(getCardById(searchDb, c3.card.id).source, 'manual_ui');
});

test('Regression #4: Long transcript processes chronologically in multi-batches without skipping turns, and buildTextPrompt keeps valid JSON', async t => {
  const { paths, config, searchDb, workflowDb } = makeTempEnv(t);
  const trPath = path.join(paths.dataDir, 'long-conv.jsonl');
  const lines = [];
  for (let i = 0; i < 7; i++) {
    lines.push(JSON.stringify({
      step_index: i * 2,
      source: 'USER_EXPLICIT',
      type: 'USER_INPUT',
      status: 'DONE',
      content: `<USER_REQUEST>TURN_MARKER_${i} ${'A'.repeat(2100)}</USER_REQUEST>`,
    }));
    lines.push(JSON.stringify({
      step_index: i * 2 + 1,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      content: `REPLY_MARKER_${i} ${'B'.repeat(400)}`,
    }));
  }
  fs.writeFileSync(trPath, lines.join('\n') + '\n', 'utf8');

  enqueueExtractionJob(workflowDb, { conversationId: 'conv-long', transcriptPath: trPath, targetStep: 13 });
  const seenMarkers = [];
  const llm = {
    invokeJson: async ({ payload }) => {
      for (const m of payload.conversation_slice) {
        const hit = /TURN_MARKER_(\d+)/.exec(m.text);
        if (hit) seenMarkers.push(Number(hit[1]));
      }
      return { json: { memories: [] }, model: 'mock', transport: 'mock' };
    },
  };

  // Batch 1 (strictly < 14,000 chars -> must stop mid-transcript and leave queue pending)
  const j1 = claimNextExtractionJob(workflowDb, { workerId: 'w1' });
  const r1 = await processExtractionJob({ paths, config, searchDb, workflowDb, embedder: null, llmClient: llm, job: j1 });
  assert.equal(r1.hasMore, true);
  assert.ok(r1.committedStep < 13);
  const q1 = workflowDb.prepare("SELECT state FROM extraction_queue WHERE conversation_id = 'conv-long'").get();
  assert.equal(q1.state, 'pending');

  // Batch 2 -> must continue chronologically and finish all remaining turns
  const j2 = claimNextExtractionJob(workflowDb, { workerId: 'w1' });
  const r2 = await processExtractionJob({ paths, config, searchDb, workflowDb, embedder: null, llmClient: llm, job: j2 });
  assert.equal(r2.hasMore, false);
  assert.equal(r2.committedStep, 13);
  const q2 = workflowDb.prepare("SELECT state FROM extraction_queue WHERE conversation_id = 'conv-long'").get();
  assert.equal(q2.state, 'committed');
  assert.deepEqual(seenMarkers, [0, 1, 2, 3, 4, 5, 6], 'Every single turn must be processed chronologically without skips');

  // Structural JSON prompt shrinking must ALWAYS yield parseable JSON
  const hugePayload = {
    existing_memories: Array.from({ length: 40 }, (_, i) => ({ id: `m${i}`, summary: 'X'.repeat(300) })),
    conversation_slice: Array.from({ length: 12 }, (_, i) => ({ role: 'user', text: `msg_${i}_` + 'Y'.repeat(2000) })),
  };
  const compact = buildTextPrompt('System prompt.', hugePayload, 3500);
  assert.ok(compact.length <= 3500, `Expected <= 3500 chars, got ${compact.length}`);
  const start = compact.indexOf('{');
  const end = compact.lastIndexOf('}');
  assert.doesNotThrow(() => JSON.parse(compact.slice(start, end + 1)));
});

test('Regression #5: Scope isolation in extraction/Dreaming, excludedProjects filter, and pre-truncation scopeFilter', async t => {
  const { paths, searchDb, workflowDb } = makeTempEnv(t);
  const cfg = saveConfigPatch(paths.configPath, {
    privacy: { excludedProjects: ['proj_secret'] },
  });

  const g1 = await commitSaveCard({
    paths, searchDb, workflowDb,
    payload: { scope: 'global', type: 'user', title: '全局卡', body: '全局内容。', source: 'auto' },
  });
  const pA = await commitSaveCard({
    paths, searchDb, workflowDb,
    payload: { scope: 'project', project_key: 'proj_alpha', type: 'project', title: 'Alpha项目卡', body: 'Alpha 决策。', source: 'auto' },
  });
  const pB = await commitSaveCard({
    paths, searchDb, workflowDb,
    payload: { scope: 'project', project_key: 'proj_beta', type: 'project', title: 'Beta项目卡', body: 'Beta 决策。', source: 'auto' },
  });
  const pSec = await commitSaveCard({
    paths, searchDb, workflowDb,
    payload: { scope: 'project', project_key: 'proj_secret', type: 'project', title: '私密项目卡', body: '绝不发送给LLM。', source: 'auto' },
  });

  // 1. Project-less extraction MUST only include global cards in existing_memories
  const trPath = path.join(paths.dataDir, 'noproj.jsonl');
  fs.writeFileSync(trPath, JSON.stringify({ step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', content: '随便聊聊技术架构' }) + '\n', 'utf8');
  enqueueExtractionJob(workflowDb, { conversationId: 'conv-noproj', transcriptPath: trPath, projectKey: '', targetStep: 0 });
  const j = claimNextExtractionJob(workflowDb, { workerId: 'w1' });
  let capturedExisting = null;
  await processExtractionJob({
    paths, config: cfg, searchDb, workflowDb, embedder: null, job: j,
    llmClient: {
      invokeJson: async ({ payload }) => {
        capturedExisting = payload.existing_memories;
        return { json: { memories: [] }, model: 'mock', transport: 'mock' };
      },
    },
  });
  assert.deepEqual(capturedExisting.map(m => m.id), [g1.card.id]);

  // 2. Dreaming MUST exclude proj_secret AND reject cross-scope merges/supersedes
  let dreamCardsSent = null;
  const dreamRes = await runDreaming({
    paths, config: cfg, searchDb, workflowDb, embedder: null, manual: true,
    llmClient: {
      invokeJson: async ({ payload }) => {
        dreamCardsSent = payload.active_cards;
        return {
          json: {
            merges: [{ keep_id: pA.card.id, retire_ids: [pB.card.id], merged_title: 'Cross', merged_body: 'Cross merge body', reason: 'bad' }],
            supersedes: [{ old_id: pA.card.id, new_id: g1.card.id, reason: 'cross scope' }],
            date_updates: [],
            profile_markdown: '',
          },
          model: 'mock', transport: 'mock',
        };
      },
    },
  });
  assert.ok(!dreamCardsSent.some(c => c.id === pSec.card.id), 'Excluded project card must never be sent to Dreaming LLM');
  assert.equal(dreamRes.summary.mergesCount, 0);
  assert.equal(dreamRes.summary.supersedesCount, 0);
  assert.equal(dreamRes.summary.skippedCrossScopeCount, 2);
  assert.equal(getCardById(searchDb, pA.card.id).status, 'active');
  assert.equal(getCardById(searchDb, pB.card.id).status, 'active');

  // 3. Pre-truncation scopeFilter: 6 global cards with same token must NOT crowd out 1 project card when scopeFilter='project'
  for (let i = 0; i < 6; i++) {
    await commitSaveCard({
      paths, searchDb, workflowDb,
      payload: {
        scope: 'global', type: 'reference', title: `全局管线说明 ${i}`,
        body: `这里详细讨论 quantum_pipeline_token 的全局配置 ${i}`, source: 'explicit',
      },
    });
  }
  const projMatch = await commitSaveCard({
    paths, searchDb, workflowDb,
    payload: {
      scope: 'project', project_key: 'proj_alpha', type: 'project', title: 'Alpha 管线特例',
      body: 'Alpha 仓库对 quantum_pipeline_token 有独立约束。', source: 'auto',
    },
  });
  const hits = hybridRetrieve({
    searchDb, query: 'quantum_pipeline_token', scopeFilter: 'project', projectKey: 'proj_alpha', config: cfg, maxCards: 2,
  });
  assert.equal(hits.length, 1);
  assert.equal(hits[0].card.id, projMatch.card.id);
});

test('Regression #6: MemoryLlmClient.invokeJson deeply redacts secrets in existing cards, profile, and transcript before egress', async t => {
  const { paths, config } = makeTempEnv(t);
  let captured = null;
  const client = new MemoryLlmClient({
    paths,
    transportOverride: async ({ payload }) => {
      captured = payload;
      return { json: { memories: [] }, model: 'mock', transport: 'mock' };
    },
  });

  await client.invokeJson({
    config,
    systemPrompt: 'sys',
    kind: 'dream',
    payload: {
      profile_markdown: 'my token is nvapi-1234567890abcdef1234567890abcd',
      active_cards: [
        { title: 'API key sk-proj-abcdefghijklmnopqrstuvwxyz1234', body: 'password=TopSecretValue999' },
      ],
      conversation_slice: [
        { role: 'user', text: 'Authorization: Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.aaa.bbb' },
      ],
    },
  });

  const dumped = JSON.stringify(captured);
  assert.ok(!dumped.includes('nvapi-1234567890'));
  assert.ok(!dumped.includes('sk-proj-abcdefgh'));
  assert.ok(!dumped.includes('TopSecretValue999'));
  assert.ok(!dumped.includes('eyJhbGciOiJIUzI1NiIs'));
  assert.match(dumped, /\[REDACTED/);
});

test('Regression #7 & #8: Corrupt config fails closed AND Dreaming enforces exponential failure backoff', async t => {
  const { paths, config, workflowDb } = makeTempEnv(t);
  saveConfigPatch(paths.configPath, { privacy: { excludedProjects: ['vault-private'] } });

  // Corrupt JSON -> fail-closed lockdown while preserving last-good excludedProjects
  fs.writeFileSync(paths.configPath, '{ broken json !!!', 'utf8');
  const badJsonCfg = loadConfig(paths.configPath);
  assert.equal(badJsonCfg.enabled, false);
  assert.equal(badJsonCfg.writeMode, '2b');
  assert.equal(badJsonCfg.llm.provider, 'off');
  assert.equal(badJsonCfg.dreaming.enabled, false);
  assert.ok(badJsonCfg._configError);
  assert.deepEqual(badJsonCfg.privacy.excludedProjects, ['vault-private']);

  // Out-of-bounds config -> same fail-closed lockdown
  fs.writeFileSync(paths.configPath, JSON.stringify({ enabled: true, retrieval: { vecMinScore: 99 } }), 'utf8');
  const badValCfg = loadConfig(paths.configPath);
  assert.equal(badValCfg.enabled, false);
  assert.equal(badValCfg.writeMode, '2b');
  assert.equal(badValCfg.llm.provider, 'off');
  assert.ok(badValCfg._configError);

  // Seed 6 extraction cursors so conversation threshold is met
  for (let i = 0; i < 6; i++) {
    workflowDb.prepare(
      "INSERT INTO extraction_cursors (conversation_id, last_committed_step, updated_at) VALUES (?, 5, '2026-12-23T00:00:00.000Z')",
    ).run(`c_${i}`);
  }

  // Disabled config NEVER triggers auto-Dream
  assert.equal(shouldTriggerAutoDream(workflowDb, badValCfg).due, false);
  assert.equal(shouldTriggerAutoDream(workflowDb, badValCfg).reason, 'disabled');

  // Exponential failure backoff on Dreaming runs
  const baseMs = Date.parse('2026-12-23T10:00:00.000Z');
  workflowDb.prepare(
    "INSERT INTO dream_runs (id, started_at, finished_at, status, conversations_processed, summary_json) VALUES ('d1', ?, ?, 'failed', 0, '{}')",
  ).run(new Date(baseMs - 10_000).toISOString(), new Date(baseMs).toISOString());

  // 5 seconds after 1st failure -> blocked by 15m backoff
  const g1 = shouldTriggerAutoDream(workflowDb, config, baseMs + 5_000);
  assert.equal(g1.due, false);
  assert.equal(g1.reason, 'failure_backoff');
  assert.equal(g1.consecutiveFailures, 1);

  // 16 minutes after 1st failure -> eligible again
  const g2 = shouldTriggerAutoDream(workflowDb, config, baseMs + 16 * 60_000);
  assert.equal(g2.due, true);

  // Add 2nd consecutive failure -> needs 60m backoff
  workflowDb.prepare(
    "INSERT INTO dream_runs (id, started_at, finished_at, status, conversations_processed, summary_json) VALUES ('d2', ?, ?, 'failed', 0, '{}')",
  ).run(new Date(baseMs + 16 * 60_000).toISOString(), new Date(baseMs + 16 * 60_000 + 2000).toISOString());
  const g3 = shouldTriggerAutoDream(workflowDb, config, baseMs + 40 * 60_000);
  assert.equal(g3.due, false);
  assert.equal(g3.reason, 'failure_backoff');
  assert.equal(g3.consecutiveFailures, 2);
});

test('Regression #9: Extraction lease_token fencing blocks stale worker writes, cursor commits, and failure overwrites', async t => {
  const { paths, config, searchDb, workflowDb } = makeTempEnv(t);
  const trPath = path.join(paths.dataDir, 'lease.jsonl');
  fs.writeFileSync(trPath, JSON.stringify({ step_index: 2, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', content: '记录一条租约测试记忆' }) + '\n', 'utf8');

  enqueueExtractionJob(workflowDb, { conversationId: 'conv-lease', transcriptPath: trPath, targetStep: 2 });
  const jobA = claimNextExtractionJob(workflowDb, { workerId: 'worker-A', leaseMs: 15_000 });
  assert.ok(jobA.lease_token);

  // Simulate lease expiry & Worker B taking over while Worker A is stuck in slow LLM call
  let jobB = null;
  const slowLlmA = {
    invokeJson: async () => {
      workflowDb.prepare("UPDATE extraction_queue SET lease_until = 1 WHERE conversation_id = 'conv-lease'").run();
      jobB = claimNextExtractionJob(workflowDb, { workerId: 'worker-B', leaseMs: 60_000 });
      assert.ok(jobB && jobB.lease_token !== jobA.lease_token);
      return {
        json: {
          memories: [{
            action: 'add', scope: 'global', type: 'user',
            title: '过期 Worker A 幻影卡片', body: '绝对不能被过期租约写入磁盘。',
          }],
        },
        model: 'mock', transport: 'mock',
      };
    },
  };

  await assert.rejects(
    () => processExtractionJob({ paths, config, searchDb, workflowDb, embedder: null, llmClient: slowLlmA, job: jobA }),
    err => err.code === 'ELEASELOST',
  );
  assert.equal(listCards(searchDb).length, 0, 'Stale worker must not commit any card');

  // Stale worker calling markExtractionCommitted or markExtractionFailed MUST NOT touch Worker B's running lease
  const staleCommit = markExtractionCommitted(workflowDb, 'conv-lease', 2, 2, { leaseToken: jobA.lease_token });
  assert.equal(staleCommit.committed, false);
  const staleFail = markExtractionFailed(workflowDb, 'conv-lease', 'late error', { leaseToken: jobA.lease_token });
  assert.equal(staleFail.updated, false);

  const row = workflowDb.prepare("SELECT state, claimed_by, lease_token FROM extraction_queue WHERE conversation_id = 'conv-lease'").get();
  assert.equal(row.state, 'running');
  assert.equal(row.claimed_by, 'worker-B');
  assert.equal(row.lease_token, jobB.lease_token);
});

test('Regression #10 & #11: Stale edit never resurrects deleted card; deleting last project card clears project INDEX.md', async t => {
  const { paths, config, searchDb, workflowDb } = makeTempEnv(t);

  const saved = await commitSaveCard({
    paths, searchDb, workflowDb,
    payload: { scope: 'project', project_key: 'proj_cleanup', type: 'project', title: '唯一项目卡片', body: '删除后索引必须清空。', source: 'explicit' },
  });
  const origHash = saved.card.content_hash;
  const cardFile = saved.card.file_path;

  // Verify project INDEX.md on disk records the project card, while buildSessionStartContext never dumps project index
  const projectIdentity = { projectKey: 'proj_cleanup', displayName: 'cleanup-app' };
  const idxBefore = fs.readFileSync(projectPaths(paths, 'proj_cleanup').indexPath, 'utf8');
  assert.match(idxBefore, /唯一项目卡片/);
  const startBefore = buildSessionStartContext({ paths, config, projectIdentity, workflowDb, conversationId: 'conv-start-1' });
  assert.equal(startBefore, null, 'Opening context must stay profile-only and never dump Project Memory Index');

  // Delete card permanently, then try stale edit with old expectedContentHash -> MUST throw ECONFLICT, never resurrect!
  await commitDeleteCardPermanently({ paths, searchDb, workflowDb, id: saved.card.id, expectedContentHash: origHash });
  await assert.rejects(
    () => commitSaveCard({
      paths, searchDb, workflowDb,
      expectedContentHash: origHash,
      payload: { id: saved.card.id, scope: 'project', project_key: 'proj_cleanup', type: 'project', title: '复活测试', body: '绝不能复活', source: 'manual_ui' },
    }),
    err => err.code === 'ECONFLICT',
  );
  assert.equal(fs.existsSync(cardFile), false);

  // Test external file deletion + reconcileIndexFromMarkdown clearing last project's INDEX.md
  const saved2 = await commitSaveCard({
    paths, searchDb, workflowDb,
    payload: { scope: 'project', project_key: 'proj_cleanup', type: 'project', title: '外部删除项目卡', body: '手动删文件后由重建索引清空。', source: 'explicit' },
  });
  fs.unlinkSync(saved2.card.file_path);
  await reconcileIndexFromMarkdown({ paths, searchDb });

  const idxText = fs.readFileSync(projectPaths(paths, 'proj_cleanup').indexPath, 'utf8');
  assert.ok(!idxText.includes('外部删除项目卡'), 'Project INDEX.md must be cleared when last card is removed');
  const startAfter = buildSessionStartContext({ paths, config, projectIdentity, workflowDb, conversationId: 'conv-start-2' });
  assert.equal(startAfter, null, 'SessionStart must not inject stale deleted project card');

  // Also verify getIndexStats counts embedded strictly against active + pending_review
  const stats = getIndexStats(searchDb);
  assert.equal(stats.embedded, 0);
  assert.equal(stats.pendingEmbed, 0);
});

test('Round-2 B1: Empty, whitespace, non-object config.json & bad boolean types all fail closed while preserving last-good backup', t => {
  const { paths } = makeTempEnv(t);
  saveConfigPatch(paths.configPath, { privacy: { excludedProjects: ['keep-this-excluded'] } });

  for (const badRaw of ['', '   \n\t  ', 'null', '[]', '123', '"hello"', JSON.stringify({ dreaming: { enabled: 'yes' } })]) {
    fs.writeFileSync(paths.configPath, badRaw, 'utf8');
    const cfg = loadConfig(paths.configPath);
    assert.equal(cfg.enabled, false, `Expected enabled=false for raw=${JSON.stringify(badRaw)}`);
    assert.equal(cfg.writeMode, '2b');
    assert.equal(cfg.llm.provider, 'off');
    assert.equal(cfg.dreaming.enabled, false);
    assert.ok(cfg._configError);
    assert.deepEqual(cfg.privacy.excludedProjects, ['keep-this-excluded']);
  }
});

test('Round-2 B2 & B3: Path/parent-dir privacy exclusions apply to Dreaming AND project-less extraction never leaks explicit project writes', async t => {
  const { paths, searchDb, workflowDb } = makeTempEnv(t);
  const wsRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'fy1-excl-'));
  t.after(() => fs.rmSync(wsRoot, { recursive: true, force: true }));

  const exactExcludedRepo = path.join(wsRoot, 'secret-direct');
  const parentExcludedDir = path.join(wsRoot, 'confidential-group');
  const childExcludedRepo = path.join(parentExcludedDir, 'child-repo');
  const normalRepo = path.join(wsRoot, 'public-repo');
  for (const d of [exactExcludedRepo, childExcludedRepo, normalRepo]) fs.mkdirSync(d, { recursive: true });

  const idExact = resolveProjectIdentity(exactExcludedRepo);
  const idChild = resolveProjectIdentity(childExcludedRepo);
  const idPublic = resolveProjectIdentity(normalRepo);

  const cfg = saveConfigPatch(paths.configPath, {
    privacy: { excludedProjects: [exactExcludedRepo, parentExcludedDir] },
  });

  const cExact = await commitSaveCard({
    paths, searchDb, workflowDb, workspacePath: idExact.rootPath,
    payload: { scope: 'project', project_key: idExact.projectKey, type: 'project', title: '直排私密卡', body: '直接路径排除内容', source: 'explicit', origin_conversation: 'conv-mix' },
  });
  const cChild = await commitSaveCard({
    paths, searchDb, workflowDb, workspacePath: idChild.rootPath,
    payload: { scope: 'project', project_key: idChild.projectKey, type: 'project', title: '父目录私密卡', body: '父目录排除内容', source: 'explicit', origin_conversation: 'conv-mix' },
  });
  const cPub = await commitSaveCard({
    paths, searchDb, workflowDb, workspacePath: idPublic.rootPath,
    payload: { scope: 'project', project_key: idPublic.projectKey, type: 'project', title: '公开项目卡', body: '允许整理的项目内容', source: 'explicit', origin_conversation: 'conv-mix' },
  });
  const cGlobal = await commitSaveCard({
    paths, searchDb, workflowDb,
    payload: { scope: 'global', type: 'user', title: '全局显式卡', body: '允许无项目会话看到的全局内容', source: 'explicit', origin_conversation: 'conv-mix' },
  });

  // B2: Dreaming must exclude BOTH exact path AND parent directory path projects
  let sentDreamIds = null;
  await runDreaming({
    paths, config: cfg, searchDb, workflowDb, embedder: null, manual: true,
    llmClient: {
      invokeJson: async ({ payload }) => {
        sentDreamIds = payload.active_cards.map(c => c.id);
        return { json: { merges: [], supersedes: [], date_updates: [], profile_markdown: '' }, model: 'mock', transport: 'mock' };
      },
    },
  });
  assert.ok(!sentDreamIds.includes(cExact.card.id), 'Exact path excluded project must not enter Dreaming');
  assert.ok(!sentDreamIds.includes(cChild.card.id), 'Parent-dir excluded project must not enter Dreaming');
  assert.ok(sentDreamIds.includes(cPub.card.id));
  assert.ok(sentDreamIds.includes(cGlobal.card.id));

  // B3: Project-less extraction in same conversation 'conv-mix' must NEVER leak project titles in recent_explicit_writes
  const trPath = path.join(paths.dataDir, 'mix.jsonl');
  fs.writeFileSync(trPath, JSON.stringify({ step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', content: '全局聊聊工具链偏好' }) + '\n', 'utf8');
  enqueueExtractionJob(workflowDb, { conversationId: 'conv-mix', transcriptPath: trPath, projectKey: '', targetStep: 0 });
  const job = claimNextExtractionJob(workflowDb, { workerId: 'w-b3' });
  let capturedPayload = null;
  await processExtractionJob({
    paths, config: cfg, searchDb, workflowDb, embedder: null, job,
    llmClient: {
      invokeJson: async ({ payload }) => {
        capturedPayload = payload;
        return { json: { memories: [] }, model: 'mock', transport: 'mock' };
      },
    },
  });
  assert.deepEqual(capturedPayload.existing_memories.map(m => m.id), [cGlobal.card.id]);
  assert.deepEqual(capturedPayload.recent_explicit_writes.map(w => w.id), [cGlobal.card.id]);
});

test('Round-2 B4: Mixed-scope Dreaming merge rejects entire group in BOTH 2A and 2B without writing blended body', async t => {
  const { paths, config, searchDb, workflowDb } = makeTempEnv(t);
  const g1 = await commitSaveCard({
    paths, searchDb, workflowDb,
    payload: { scope: 'global', type: 'user', title: '全局A', body: '原始全局A正文', source: 'auto' },
  });
  const g2 = await commitSaveCard({
    paths, searchDb, workflowDb,
    payload: { scope: 'global', type: 'user', title: '全局B', body: '原始全局B正文', source: 'auto' },
  });
  const p1 = await commitSaveCard({
    paths, searchDb, workflowDb,
    payload: { scope: 'project', project_key: 'proj_x', type: 'project', title: '项目X私密', body: '项目X内部细节', source: 'auto' },
  });

  const mixedLlm = {
    invokeJson: async () => ({
      json: {
        merges: [{
          keep_id: g1.card.id,
          retire_ids: [g2.card.id, p1.card.id],
          merged_title: '混杂全局与项目X',
          merged_body: '包含项目X内部细节的混合正文',
          reason: 'mixed',
        }],
        supersedes: [],
        date_updates: [],
        profile_markdown: '',
      },
      model: 'mock', transport: 'mock',
    }),
  };

  // Mode 2A
  const res2a = await runDreaming({ paths, config, searchDb, workflowDb, embedder: null, llmClient: mixedLlm, manual: true });
  assert.equal(res2a.summary.mergesCount, 0);
  assert.equal(res2a.summary.skippedCrossScopeCount, 1);
  assert.equal(getCardById(searchDb, g1.card.id).body, '原始全局A正文');
  assert.equal(getCardById(searchDb, g2.card.id).status, 'active');
  assert.equal(getCardById(searchDb, p1.card.id).status, 'active');

  // Mode 2B
  const cfg2b = saveConfigPatch(paths.configPath, { writeMode: '2b' });
  const res2b = await runDreaming({ paths, config: cfg2b, searchDb, workflowDb, embedder: null, llmClient: mixedLlm, manual: true });
  assert.equal(res2b.summary.pendingCandidatesCount, 0);
  assert.equal(res2b.summary.skippedCrossScopeCount, 1);
  assert.equal(listCards(searchDb, { status: 'pending_review' }).length, 0);
});

test('Round-2 B5: Long sessions never drop trailing assistant replies or overflow print transport without cursor backpressure', async t => {
  const { paths, config, searchDb, workflowDb } = makeTempEnv(t);

  // Path 1: 6 alternating turns of 2500 chars each (U0, A1, U2, A3, U4, A5)
  const tr1 = path.join(paths.dataDir, 'six-turns.jsonl');
  const lines1 = [];
  for (let i = 0; i < 6; i++) {
    const isUser = i % 2 === 0;
    lines1.push(JSON.stringify({
      step_index: i,
      source: isUser ? 'USER_EXPLICIT' : 'MODEL',
      type: isUser ? 'USER_INPUT' : 'PLANNER_RESPONSE',
      status: 'DONE',
      content: `${isUser ? 'U' : 'A'}_MSG_${i}_` + 'X'.repeat(2450),
    }));
  }
  fs.writeFileSync(tr1, lines1.join('\n') + '\n', 'utf8');
  enqueueExtractionJob(workflowDb, { conversationId: 'conv-six', transcriptPath: tr1, targetStep: 5 });

  const sentSix = [];
  let guard = 0;
  while (guard++ < 10) {
    const job = claimNextExtractionJob(workflowDb, { workerId: 'w-six' });
    if (!job) break;
    await processExtractionJob({
      paths, config, searchDb, workflowDb, embedder: null, job,
      llmClient: {
        invokeJson: async ({ payload }) => {
          for (const m of payload.conversation_slice) {
            const hit = /([UA]_MSG_\d+)_/.exec(m.text);
            if (hit) sentSix.push(hit[1]);
          }
          return { json: { memories: [] }, model: 'mock', transport: 'mock' };
        },
      },
    });
  }
  assert.deepEqual(sentSix, ['U_MSG_0', 'A_MSG_1', 'U_MSG_2', 'A_MSG_3', 'U_MSG_4', 'A_MSG_5']);

  // Path 2: 200 short messages under tight transport prompt cap (e.g. Windows print transport budget = 6000)
  const tr2 = path.join(paths.dataDir, 'many-short.jsonl');
  const lines2 = [];
  for (let i = 0; i < 200; i++) {
    const isUser = i % 2 === 0;
    lines2.push(JSON.stringify({
      step_index: i,
      source: isUser ? 'USER_EXPLICIT' : 'MODEL',
      type: isUser ? 'USER_INPUT' : 'PLANNER_RESPONSE',
      status: 'DONE',
      content: `SHORT_TAG_${i}_1234567890`,
    }));
  }
  fs.writeFileSync(tr2, lines2.join('\n') + '\n', 'utf8');
  enqueueExtractionJob(workflowDb, { conversationId: 'conv-short', transcriptPath: tr2, targetStep: 199 });

  const sentShort = [];
  guard = 0;
  while (guard++ < 50) {
    const job = claimNextExtractionJob(workflowDb, { workerId: 'w-short' });
    if (!job) break;
    await processExtractionJob({
      paths, config, searchDb, workflowDb, embedder: null, job, maxPromptChars: 6000,
      llmClient: {
        invokeJson: async ({ systemPrompt, payload }) => {
          // Verify print builder accepts the exact payload without dropping any turn
          assert.doesNotThrow(() => buildTextPrompt(systemPrompt, payload, 6000, { forbidConversationDrop: true }));
          for (const m of payload.conversation_slice) {
            const hit = /SHORT_TAG_(\d+)_/.exec(m.text);
            if (hit) sentShort.push(Number(hit[1]));
          }
          return { json: { memories: [] }, model: 'mock', transport: 'mock' };
        },
      },
    });
  }
  assert.equal(sentShort.length, 200);
  assert.deepEqual(sentShort, Array.from({ length: 200 }, (_, i) => i));

  // Verify buildTextPrompt refuses silent drop when forbidConversationDrop=true
  assert.throws(
    () => buildTextPrompt('sys', { conversation_slice: Array.from({ length: 200 }, (_, i) => ({ role: 'user', text: `m_${i}_` + 'Z'.repeat(50) })) }, 2000, { forbidConversationDrop: true }),
    err => err.code === 'EPROMPTTOOLARGE',
  );
});

test('Round-2 B6: Mid-flight disable or 2A->2B switch during Dreaming inference/embedding blocks active card & profile mutations', async t => {
  const { paths, config, searchDb, workflowDb } = makeTempEnv(t);
  writeProfileMarkdown(paths, '- 初始常驻画像');

  const c1 = await commitSaveCard({
    paths, searchDb, workflowDb,
    payload: { scope: 'global', type: 'user', title: '卡1', body: '正文1', source: 'auto' },
  });
  const c2 = await commitSaveCard({
    paths, searchDb, workflowDb,
    payload: { scope: 'global', type: 'user', title: '卡2', body: '正文2', source: 'auto' },
  });
  const h1 = c1.card.content_hash;
  const h2 = c2.card.content_hash;

  // Race 1: Flip 2a -> 2b DURING async embedder.embedPassage()
  const raceEmbedder = {
    isReady: () => true,
    modelSignature: 'fake:q8',
    embedPassage: async () => {
      saveConfigPatch(paths.configPath, { writeMode: '2b' });
      return new Float32Array([1, 0, 0, 0]);
    },
  };
  const planLlm = {
    invokeJson: async () => ({
      json: {
        merges: [{ keep_id: c1.card.id, retire_ids: [c2.card.id], merged_title: '合并卡1', merged_body: '合并后的正文', reason: 'dup' }],
        supersedes: [],
        date_updates: [],
        profile_markdown: '- 不应覆写的画像',
      },
      model: 'mock', transport: 'mock',
    }),
  };
  const res2bRace = await runDreaming({ paths, config, searchDb, workflowDb, embedder: raceEmbedder, llmClient: planLlm, manual: true });
  assert.equal(res2bRace.summary.mergesCount, 0);
  assert.equal(res2bRace.summary.profileUpdated, false);
  assert.equal(getCardById(searchDb, c1.card.id).content_hash, h1);
  assert.equal(getCardById(searchDb, c2.card.id).status, 'active');
  assert.equal(getCardById(searchDb, c2.card.id).content_hash, h2);
  assert.equal(readProfileMarkdown(paths), '- 初始常驻画像');

  // Race 2: Disable plugin (enabled=false while keeping 2a) DURING LLM inference
  const cfg2a = saveConfigPatch(paths.configPath, { enabled: true, writeMode: '2a' });
  const disableDuringInferLlm = {
    invokeJson: async () => {
      saveConfigPatch(paths.configPath, { enabled: false, writeMode: '2a' });
      return {
        json: {
          merges: [{ keep_id: c1.card.id, retire_ids: [c2.card.id], merged_title: '禁用后合并', merged_body: '绝不能写入', reason: 'dup' }],
          supersedes: [],
          date_updates: [],
          profile_markdown: '- 禁用后绝不能写入的画像',
        },
        model: 'mock', transport: 'mock',
      };
    },
  };
  const resDisabled = await runDreaming({ paths, config: cfg2a, searchDb, workflowDb, embedder: null, llmClient: disableDuringInferLlm, manual: true });
  assert.equal(resDisabled.summary.abortedDisabled, true);
  assert.equal(resDisabled.summary.mergesCount, 0);
  assert.equal(resDisabled.summary.profileUpdated, false);
  assert.equal(getCardById(searchDb, c1.card.id).content_hash, h1);
  assert.equal(getCardById(searchDb, c2.card.id).status, 'active');
  assert.equal(readProfileMarkdown(paths), '- 初始常驻画像');
});

test('Round-2 B7 & NB1: UI requires hashes on mutations, protects conflicted original card on approval, and blocks expired un-reclaimed leases', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fy1-b7-'));
  const paths = layoutPaths(dir);
  ensureDataLayout(paths);
  atomicWriteJson(paths.configPath, { embedding: { enabled: false }, llm: { provider: 'off' } });
  const sidecar = await startMemorySidecar({ standalonePort: 0, dataDirOverride: dir });
  t.after(async () => {
    await sidecar.shutdown();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const post = async (route, body) => {
    const res = await fetch(`http://127.0.0.1:${sidecar.uiPort}${route}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    return { status: res.status, json: await res.json() };
  };

  // Create original explicit card + conflicting auto pending_review candidate
  const origRes = await post('/api/card/save', {
    scope: 'global', type: 'user', title: '原卡', body: '原卡内容',
  });
  assert.equal(origRes.status, 200);
  const origCard = origRes.json.card;

  // Missing expectedContentHash on update/status/delete MUST be rejected
  assert.equal((await post('/api/card/save', { id: origCard.id, scope: 'global', type: 'user', title: '无锁改写', body: 'x' })).status, 500);
  assert.equal((await post('/api/card/status', { id: origCard.id, nextStatus: 'archived' })).status, 500);
  assert.equal((await post('/api/card/delete', { id: origCard.id })).status, 500);

  // Create pending conflict candidate referencing origCard
  const cand = await commitSaveCard({
    paths, searchDb: sidecar.searchDb, workflowDb: sidecar.workflowDb,
    payload: {
      scope: 'global', type: 'user', title: '冲突候选', body: '提炼出的冲突版本',
      source: 'auto', status: 'pending_review', conflict_with: origCard.id,
    },
  });

  // Concurrently modify origCard in another window
  const modOrig = await post('/api/card/save', {
    id: origCard.id, expectedContentHash: origCard.content_hash,
    scope: 'global', type: 'user', title: '原卡已被另一窗口更新', body: '最新手动内容',
  });
  assert.equal(modOrig.status, 200);
  const latestOrigHash = modOrig.json.card.content_hash;

  // Approving candidate WITHOUT expectedConflictContentHash OR WITH stale origCard hash MUST fail cleanly with zero partial mutation!
  const noConflictHash = await post('/api/card/status', {
    id: cand.card.id, expectedContentHash: cand.card.content_hash, nextStatus: 'active', promoteToManual: true,
  });
  assert.equal(noConflictHash.status, 500);
  assert.match(noConflictHash.json.error, /Conflict/i);

  const staleConflictHash = await post('/api/card/status', {
    id: cand.card.id, expectedContentHash: cand.card.content_hash,
    expectedConflictContentHash: origCard.content_hash,
    nextStatus: 'active', promoteToManual: true,
  });
  assert.equal(staleConflictHash.status, 500);
  assert.match(staleConflictHash.json.error, /Conflict/i);

  // Verify ZERO partial state change on either card!
  assert.equal(getCardById(sidecar.searchDb, cand.card.id).status, 'pending_review');
  assert.equal(getCardById(sidecar.searchDb, origCard.id).status, 'active');

  // Approving with BOTH fresh hashes succeeds cleanly
  const okApprove = await post('/api/card/status', {
    id: cand.card.id, expectedContentHash: cand.card.content_hash,
    expectedConflictContentHash: latestOrigHash,
    nextStatus: 'active', promoteToManual: true,
  });
  assert.equal(okApprove.status, 200);
  assert.equal(getCardById(sidecar.searchDb, cand.card.id).status, 'active');
  assert.equal(getCardById(sidecar.searchDb, origCard.id).status, 'superseded');

  // NB1: Expired lease even BEFORE another worker reclaims must fail renew, assert, and commit!
  enqueueExtractionJob(sidecar.workflowDb, { conversationId: 'conv-exp', transcriptPath: path.join(dir, 'none.jsonl'), targetStep: 1 });
  const jobExp = claimNextExtractionJob(sidecar.workflowDb, { workerId: 'w-exp' });
  sidecar.workflowDb.prepare("UPDATE extraction_queue SET lease_until = 1 WHERE conversation_id = 'conv-exp'").run();
  assert.equal(renewExtractionLease(sidecar.workflowDb, 'conv-exp', jobExp.lease_token), false);
  assert.throws(() => assertExtractionLease(sidecar.workflowDb, 'conv-exp', jobExp.lease_token), err => err.code === 'ELEASELOST');
  assert.equal(markExtractionCommitted(sidecar.workflowDb, 'conv-exp', 1, 1, { leaseToken: jobExp.lease_token }).committed, false);
});

test('Fixed auto UX removes 2A/2B copy, tightens extraction quality gates, blocks plugin_data roots, and filters numbered confirmations', async t => {
  // 1. Zero 2A/2B or modePill copy in UI, plugin manifest, and MCP descriptions
  for (const mode of ['aux', 'full']) {
    const html = renderMemoryUiHtml({ mode, version: '0.1.0' });
    assert.doesNotMatch(html, /\b2A\b|\b2B\b|modePill|sWriteMode/i, `Found legacy 2A/2B UI reference in mode=${mode}`);
  }
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  assert.doesNotMatch(fs.readFileSync(path.join(repoRoot, 'plugin.json'), 'utf8'), /\b2A\b|\b2B\b/i);
  assert.doesNotMatch(fs.readFileSync(path.join(repoRoot, 'scripts', 'mcp-server.mjs'), 'utf8'), /\b2A\b|\b2B\b/i);

  // 2. Extraction quality gates: drop importance < 3 and cap to maxPerBatch = 3 (highest importance first)
  const filtered = validateExtractedMemories({
    memories: [
      { scope: 'global', type: 'feedback', title: '极碎条目1', body: '这是一条低重要度的临时小调整记录。', importance: 1, confidence: 0.9 },
      { scope: 'global', type: 'project', title: '极碎条目2', body: '这是一条重要度为2的单次合入里程碑。', importance: 2, confidence: 0.95 },
      { scope: 'global', type: 'project', title: '重要条目A', body: '这是一条重要度为3的长期有效约束。', importance: 3, confidence: 0.8 },
      { scope: 'global', type: 'dead_end', title: '重要条目B', body: '这是一条重要度为5的关键排坑根因。', importance: 5, confidence: 0.9 },
      { scope: 'global', type: 'user', title: '重要条目C', body: '这是一条重要度为4的核心长期偏好。', importance: 4, confidence: 0.85 },
      { scope: 'global', type: 'reference', title: '重要条目D', body: '这是一条重要度为3的外部入口记录。', importance: 3, confidence: 0.9 },
    ],
  }, { minImportance: 3, maxPerBatch: 3 });
  assert.equal(filtered.length, 3);
  assert.deepEqual(filtered.map(m => m.title), ['重要条目B', '重要条目C', '重要条目D']);

  const onlyLow = validateExtractedMemories({
    memories: [
      { scope: 'global', type: 'feedback', title: '低分卡1', body: '这是一条低重要度的临时小调整记录。', importance: 1, confidence: 0.9 },
      { scope: 'global', type: 'project', title: '低分卡2', body: '这是一条重要度为2的单次合入里程碑。', importance: 2, confidence: 0.95 },
    ],
  }, { minImportance: 3, maxPerBatch: 3 });
  assert.equal(onlyLow.length, 0, 'Items below minImportance must be dropped even when under maxPerBatch');

  // 3. Wider summary (480 chars) & explicit-first priority in extraction payload
  const { paths, config, searchDb, workflowDb } = makeTempEnv(t);
  const longBody = 'HEAD_PART_'.padEnd(200, '甲') + 'TAIL_MARKER_AT_350_' + '乙'.repeat(200);
  await commitSaveCard({
    paths, searchDb, workflowDb,
    payload: { scope: 'global', type: 'user', title: '综合显式汇总卡', body: longBody, source: 'explicit', importance: 5 },
  });
  const trPath = path.join(paths.dataDir, 'wide.jsonl');
  fs.writeFileSync(trPath, JSON.stringify({ step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', content: '核对一下综合信息是否已经记录' }) + '\n', 'utf8');
  enqueueExtractionJob(workflowDb, { conversationId: 'conv-wide', transcriptPath: trPath, targetStep: 0 });
  const job = claimNextExtractionJob(workflowDb, { workerId: 'w-wide' });
  let capturedSummary = '';
  await processExtractionJob({
    paths, config, searchDb, workflowDb, embedder: null, job,
    llmClient: {
      invokeJson: async ({ payload }) => {
        capturedSummary = payload.existing_memories[0]?.summary || '';
        return { json: { memories: [] }, model: 'mock', transport: 'mock' };
      },
    },
  });
  assert.match(capturedSummary, /TAIL_MARKER_AT_350_/, 'Extractor must see >160 chars of explicit summary cards');

  // 4. Reject sibling plugin_data & plugins directories as project roots
  const fakeHome = os.homedir();
  assert.equal(resolveProjectIdentity(path.join(fakeHome, '.gemini', 'antigravity', 'plugin_data', 'fy1-agy-retitle', 'worker-cwd')), null);
  assert.equal(resolveProjectIdentity(path.join(fakeHome, '.gemini', 'config', 'plugins', 'some-other-plugin')), null);

  // 5. Short numbered confirmation replies are trivial; substantive short queries are NOT
  assert.equal(isTrivialPrompt('1. 是\n2. 我来筛选'), true);
  assert.equal(isTrivialPrompt('1. 可以\n2. 按推荐'), true);
  assert.equal(isTrivialPrompt('1. A\n2. B'), true);
  assert.equal(isTrivialPrompt('显卡型号'), false);
  assert.equal(isTrivialPrompt('foo-bar'), false);
  assert.equal(isTrivialPrompt('PowerShell 5.1 怎么检查 $LASTEXITCODE'), false);
});

test('Anti-noise upgrade: tail-only first enqueue, assistant truncation, turn debounce, explicit-write skip, plugin CWD isolation, auto dead_end block & dedup', async t => {
  const { dir, paths, config, searchDb, workflowDb } = makeTempEnv(t);
  const env = { ...process.env, FY1_MEMORY_DATA_DIR: dir };

  // 1. Historical 20-turn transcript on first Stop hook fast-forwards to last 6 turns only
  const histPath = path.join(dir, 'huge-history.jsonl');
  const histLines = [];
  for (let i = 0; i < 20; i++) {
    histLines.push(JSON.stringify({
      step_index: i * 2,
      source: 'USER_EXPLICIT',
      type: 'USER_INPUT',
      status: 'DONE',
      content: `<USER_REQUEST>HIST_TURN_${i} 讨论长期工作流偏好 ${i}</USER_REQUEST>`,
    }));
    histLines.push(JSON.stringify({
      step_index: i * 2 + 1,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      content: `收到回复 ${i}\n\`\`\`js\nconst hugeCodeDump = "${'Z'.repeat(1200)}";\n\`\`\`\n${'汇报流水账内容'.repeat(120)}`,
    }));
  }
  fs.writeFileSync(histPath, histLines.join('\n') + '\n', 'utf8');

  const stopHist = await handleHookPayload(JSON.stringify({
    hookEventName: 'Stop',
    conversationId: 'conv-hist-20',
    transcriptPath: histPath,
    fullyIdle: true,
    continuationActive: false,
    terminationReason: 'NO_TOOL_CALL',
  }), { env });
  assert.deepEqual(stopHist.output, { decision: 'allow' });

  const seeded = workflowDb.prepare("SELECT last_committed_step FROM extraction_cursors WHERE conversation_id = 'conv-hist-20'").get();
  assert.equal(seeded.last_committed_step, 27, '20 turns with initialTailTurns=6 must seed cursor right before step 28 (TURN 14)');

  // 6 unprocessed turns >= minNewUserTurns (3) -> immediately claimable (next_retry_at = 0)
  const histJob = claimNextExtractionJob(workflowDb, { workerId: 'w-hist' });
  assert.ok(histJob);
  let capturedHistSlice = [];
  await processExtractionJob({
    paths, config, searchDb, workflowDb, embedder: null, job: histJob,
    llmClient: {
      invokeJson: async ({ payload }) => {
        capturedHistSlice = payload.conversation_slice;
        return { json: { memories: [] }, model: 'mock', transport: 'mock' };
      },
    },
  });
  const seenTurns = capturedHistSlice
    .filter(m => m.role === 'user')
    .map(m => Number(/HIST_TURN_(\d+)/.exec(m.text)?.[1]));
  assert.deepEqual(seenTurns, [14, 15, 16, 17, 18, 19], 'Must only extract the last 6 tail turns on first encounter');
  const assistantReplies = capturedHistSlice.filter(m => m.role === 'assistant');
  assert.equal(assistantReplies.length, 6);
  for (const a of assistantReplies) {
    assert.ok(!a.text.includes('hugeCodeDump'), 'Fenced code blocks must be stripped from assistant replies');
    assert.ok(a.text.length <= 345, `Assistant reply must be clipped near 320 chars, got ${a.text.length}`);
  }

  // 2. Turn throttling: 1-turn Stop defers via idleFlushSeconds; 3rd turn clears defer immediately
  const throttlePath = path.join(dir, 'throttle.jsonl');
  const writeTurns = count => {
    const ls = [];
    for (let i = 0; i < count; i++) {
      ls.push(JSON.stringify({ step_index: i * 2, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', content: `短轮次 ${i}` }));
      ls.push(JSON.stringify({ step_index: i * 2 + 1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', content: `回复 ${i}` }));
    }
    fs.writeFileSync(throttlePath, ls.join('\n') + '\n', 'utf8');
  };
  writeTurns(1);
  await handleHookPayload(JSON.stringify({
    hookEventName: 'Stop', conversationId: 'conv-thr', transcriptPath: throttlePath,
    fullyIdle: true, continuationActive: false, terminationReason: 'NO_TOOL_CALL',
  }), { env });
  const row1 = workflowDb.prepare("SELECT next_retry_at FROM extraction_queue WHERE conversation_id = 'conv-thr'").get();
  assert.ok(row1.next_retry_at > Date.now() + 60_000, '1-turn Stop must defer extraction');
  assert.equal(claimNextExtractionJob(workflowDb, { workerId: 'w-thr' }), null);

  writeTurns(3);
  await handleHookPayload(JSON.stringify({
    hookEventName: 'Stop', conversationId: 'conv-thr', transcriptPath: throttlePath,
    fullyIdle: true, continuationActive: false, terminationReason: 'NO_TOOL_CALL',
  }), { env });
  const row3 = workflowDb.prepare("SELECT next_retry_at FROM extraction_queue WHERE conversation_id = 'conv-thr'").get();
  assert.equal(row3.next_retry_at, 0, '3rd turn must release throttle immediately');
  const thrJob = claimNextExtractionJob(workflowDb, { workerId: 'w-thr' });
  assert.equal(thrJob?.conversation_id, 'conv-thr');
  workflowDb.prepare("DELETE FROM extraction_queue WHERE conversation_id = 'conv-thr'").run();

  // 3. Turn-matched explicit write mutual exclusion (and follow-up turn re-enables extraction)
  const expPath = path.join(dir, 'explicit-skip.jsonl');
  const t0 = Date.now() - 2000;
  fs.writeFileSync(expPath, [
    JSON.stringify({ step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', created_at: new Date(t0).toISOString(), content: '记住我的主数据库配置' }),
    JSON.stringify({ step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', created_at: new Date(t0 + 500).toISOString(), content: '已为你保存' }),
  ].join('\n') + '\n', 'utf8');
  await commitSaveCard({
    paths, searchDb, workflowDb,
    payload: { scope: 'global', type: 'reference', title: '主数据库显式记录', body: '显式保存的数据库入口说明。', source: 'explicit', origin_conversation: 'conv-exp-skip' },
  });
  enqueueExtractionJob(workflowDb, { conversationId: 'conv-exp-skip', transcriptPath: expPath, targetStep: 1 });
  const jExp1 = claimNextExtractionJob(workflowDb, { workerId: 'w-exp' });
  let llmCalls = 0;
  const skipRes = await processExtractionJob({
    paths, config, searchDb, workflowDb, embedder: null, job: jExp1,
    llmClient: { invokeJson: async () => { llmCalls++; return { json: { memories: [] }, model: 'mock', transport: 'mock' }; } },
  });
  assert.equal(skipRes.status, 'skipped_explicit_write');
  assert.equal(llmCalls, 0, 'Must skip LLM when explicit write already occurred during this turn');

  // Append a NEW user turn AFTER the explicit write -> extraction MUST run
  fs.appendFileSync(expPath, JSON.stringify({
    step_index: 2, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE',
    created_at: new Date(Date.now() + 60_000).toISOString(),
    content: '另外以后所有前端代码默认用中文注释',
  }) + '\n', 'utf8');
  enqueueExtractionJob(workflowDb, { conversationId: 'conv-exp-skip', transcriptPath: expPath, targetStep: 2 });
  const jExp2 = claimNextExtractionJob(workflowDb, { workerId: 'w-exp' });
  const runRes = await processExtractionJob({
    paths, config, searchDb, workflowDb, embedder: null, job: jExp2,
    llmClient: { invokeJson: async () => { llmCalls++; return { json: { memories: [] }, model: 'mock', transport: 'mock' }; } },
  });
  assert.equal(runRes.status, 'committed');
  assert.equal(llmCalls, 1, 'Subsequent turn after explicit write must run extraction normally');

  // 4. Plugin automation CWD isolation (fy1-agy-retitle/worker-cwd) skips SessionStart, PreInvocation, Stop, AND extractor
  const retitleCwd = path.join(os.homedir(), '.gemini', 'antigravity', 'plugin_data', 'fy1-agy-retitle', 'worker-cwd');
  for (const hookEventName of ['SessionStart', 'PreInvocation', 'Stop']) {
    const res = await handleHookPayload(JSON.stringify({
      hookEventName,
      conversationId: 'conv-retitle-bot',
      invocationNum: 0,
      lastUserInput: '请为以下对话生成简短标题',
      cwd: retitleCwd,
      transcriptPath: histPath,
      fullyIdle: true,
      continuationActive: false,
      terminationReason: 'NO_TOOL_CALL',
    }), { env });
    assert.equal(res.skipped, 'plugin_automation_cwd', `${hookEventName} must skip plugin automation CWD`);
  }
  assert.equal(workflowDb.prepare("SELECT * FROM extraction_queue WHERE conversation_id = 'conv-retitle-bot'").get(), undefined);

  // Defense-in-depth inside processExtractionJob
  enqueueExtractionJob(workflowDb, { conversationId: 'conv-retitle-direct', transcriptPath: expPath, workspacePath: retitleCwd, targetStep: 2 });
  const jBot = claimNextExtractionJob(workflowDb, { workerId: 'w-bot' });
  let botLlmCalled = false;
  const botRes = await processExtractionJob({
    paths, config, searchDb, workflowDb, embedder: null, job: jBot,
    llmClient: { invokeJson: async () => { botLlmCalled = true; return { json: { memories: [] }, model: 'mock', transport: 'mock' }; } },
  });
  assert.equal(botRes.status, 'skipped_plugin_automation');
  assert.equal(botLlmCalled, false);

  // 5. Auto dead_end blocked by default + lexical & vector dedup (0.86) + explicit conflict (0.80)
  const autoFiltered = validateExtractedMemories({
    memories: [
      { scope: 'global', type: 'dead_end', title: '一次性报错记录', body: '某次调试时遇到的偶发构建错误和临时解法。', importance: 5, confidence: 0.95 },
      { scope: 'global', type: 'feedback', title: '优先使用中文标签', body: '面板内全部筛选和分类名称默认使用中文展示。', importance: 4, confidence: 0.9 },
    ],
  }, { minImportance: 3, maxPerBatch: 2, allowedTypes: AUTO_EXTRACTION_TYPES });
  assert.deepEqual(autoFiltered.map(x => x.type), ['feedback'], 'Auto extraction must drop dead_end instead of reclassifying it');

  // Seed 1 explicit card + 1 auto card with known vectors to verify 0.86 dedup & 0.80 manual conflict
  const baseAuto = await commitSaveCard({
    paths, searchDb, workflowDb,
    embedding: new Float32Array([1, 0, 0, 0]),
    embeddingModel: 'unit:q8',
    payload: { scope: 'global', type: 'user', title: '本机硬件 48GB 内存与 9800X3D', body: '主力开发台式机为 Ryzen 9800X3D 搭配 48GB 内存运行 Windows 11。', source: 'auto', importance: 4 },
  });
  const baseExplicit = await commitSaveCard({
    paths, searchDb, workflowDb,
    embedding: new Float32Array([0, 1, 0, 0]),
    embeddingModel: 'unit:q8',
    payload: { scope: 'global', type: 'feedback', title: '严禁修改已有测试断言', body: '修复代码时绝不为了跑绿而删改原有测试断言。', source: 'explicit', importance: 5 },
  });
  const trDedup = path.join(dir, 'dedup.jsonl');
  fs.writeFileSync(trDedup, JSON.stringify({ step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', content: '确认硬件和测试规范' }) + '\n', 'utf8');
  enqueueExtractionJob(workflowDb, { conversationId: 'conv-dedup', transcriptPath: trDedup, targetStep: 0 });
  const jDedup = claimNextExtractionJob(workflowDb, { workerId: 'w-dedup' });
  const fakeEmbedder = {
    isReady: () => true,
    modelSignature: 'unit:q8',
    embedPassage: async text => {
      if (text.includes('向量近重')) return new Float32Array([0.88, 0, 0.47497, 0]); // cos = 0.88 vs baseAuto -> dedup skip!
      if (text.includes('手动冲突')) return new Float32Array([0, 0.83, 0.55776, 0]); // cos = 0.83 vs baseExplicit -> pending_review!
      return new Float32Array([0, 0, 0, 1]);
    },
  };
  const dedupRes = await processExtractionJob({
    paths, config: { ...config, extraction: { ...config.extraction, maxCardsPerBatch: 4 } },
    searchDb, workflowDb, embedder: fakeEmbedder, job: jDedup,
    llmClient: {
      invokeJson: async () => ({
        json: {
          memories: [
            { scope: 'global', type: 'dead_end', title: '自动排错应被丢弃', body: '默认配置下自动提炼不得写入排错踩坑卡片。', importance: 5 },
            { scope: 'global', type: 'user', title: '本机硬件 48GB 内存与 9800X3D 复述', body: '主力开发台式机为 Ryzen 9800X3D 搭配 48GB 内存运行 Windows 11 系统。', importance: 4 },
            { scope: 'global', type: 'user', title: '向量近重硬件描述', body: '完全换了措辞但向量相似度达到零点八八的重复硬件信息。', importance: 4 },
            { scope: 'global', type: 'feedback', title: '手动冲突测试规则', body: '自动提炼出的与显式测试规范高度相关的新说法。', importance: 4 },
          ],
        },
        model: 'mock', transport: 'mock',
      }),
    },
  });
  assert.equal(dedupRes.saved, 0);
  assert.equal(dedupRes.skippedDuplicates, 2, 'Both lexical near-dup AND 0.88 cosine near-dup must be skipped');
  assert.equal(dedupRes.conflicts, 1, '0.83 cosine against explicit card must route to pending_review');
  const pendingCards = listCards(searchDb, { status: 'pending_review' });
  assert.equal(pendingCards.length, 1);
  assert.equal(pendingCards[0].conflict_with, baseExplicit.card.id);
  assert.equal(getCardById(searchDb, baseAuto.card.id).status, 'active');

  // Verify inspectTranscriptForEnqueue returns -1 seedCursorStep when turns <= initialTailTurns
  const smallInfo = inspectTranscriptForEnqueue(trDedup, { afterStepIndex: -1, initialTailTurns: 6 });
  assert.equal(smallInfo.seedCursorStep, -1);
  assert.equal(smallInfo.unprocessedUserTurns, 1);
});

test('Dreaming cooldown ignores zero-card skipped runs and active pruning archives stale auto cards while protecting manual cards', async t => {
  const { paths, config, searchDb, workflowDb } = makeTempEnv(t);

  // Seed 6 extraction cursors so conversation count gate is satisfied
  for (let i = 0; i < 6; i++) {
    workflowDb.prepare(
      "INSERT INTO extraction_cursors (conversation_id, last_committed_step, updated_at) VALUES (?, 5, '2026-12-23T01:00:00.000Z')",
    ).run(`dc_${i}`);
  }

  // 1. With 0 active cards: shouldTriggerAutoDream returns too_few_cards, and non-manual runDreaming logs status='skipped'
  const gateEmpty = shouldTriggerAutoDream(workflowDb, config, Date.parse('2026-12-23T02:00:00.000Z'), { searchDb });
  assert.equal(gateEmpty.due, false);
  assert.equal(gateEmpty.reason, 'too_few_cards');

  const skipRun = await runDreaming({ paths, config, searchDb, workflowDb, embedder: null, llmClient: { invokeJson: async () => { throw new Error('should not call LLM'); } }, manual: false });
  assert.equal(skipRun.summary.skipped, true);
  const runRow = workflowDb.prepare('SELECT status FROM dream_runs WHERE id = ?').get(skipRun.runId);
  assert.equal(runRow.status, 'skipped');

  // Also insert a legacy zero-card row that old versions logged as status='completed' with {"skipped":true}
  workflowDb.prepare(`
    INSERT INTO dream_runs (id, started_at, finished_at, status, conversations_processed, summary_json)
    VALUES ('legacy_zero', '2026-12-23T01:30:00.000Z', '2026-12-23T01:30:01.000Z', 'completed', 0, '{"skipped":true,"reason":"too_few_cards"}')
  `).run();

  // Add 2 auto cards + 1 explicit card -> gate MUST now be due (not blocked by either skipped row!)
  const staleAuto = await commitSaveCard({
    paths, searchDb, workflowDb,
    payload: { scope: 'global', type: 'project', title: '一次性发布日志噪声', body: '2026-12-20 合入本地主分支测试通过。', source: 'auto', importance: 2 },
  });
  const keepAuto = await commitSaveCard({
    paths, searchDb, workflowDb,
    payload: { scope: 'global', type: 'user', title: '长期环境配置', body: 'Windows 11 + Node 22 开发环境。', source: 'auto', importance: 4 },
  });
  const manualCard = await commitSaveCard({
    paths, searchDb, workflowDb,
    payload: { scope: 'global', type: 'feedback', title: '手动保护核心卡', body: '绝对不能被 Dreaming 主动归档。', source: 'explicit', importance: 5 },
  });

  const gateReady = shouldTriggerAutoDream(workflowDb, config, Date.parse('2026-12-23T02:00:00.000Z'), { searchDb });
  assert.equal(gateReady.due, true, 'Skipped 0-card runs must NEVER lock out 24h cooldown');

  // 2. Dreaming active pruning under auto mode archives staleAuto, protects manualCard, and sends budget metadata
  let capturedDreamPayload = null;
  const pruneLlm = {
    invokeJson: async ({ payload }) => {
      capturedDreamPayload = payload;
      return {
        json: {
          merges: [],
          supersedes: [],
          archives: [
            { id: staleAuto.card.id, reason: 'one-off merge changelog noise' },
            { id: manualCard.card.id, reason: 'attempt to archive explicit card' },
          ],
          date_updates: [],
          profile_markdown: '',
        },
        model: 'mock', transport: 'mock',
      };
    },
  };

  // First test Mode 2B: archive MUST become advisory suggestion only, leaving staleAuto active
  const cfg2b = saveConfigPatch(paths.configPath, { writeMode: '2b' });
  const res2b = await runDreaming({ paths, config: cfg2b, searchDb, workflowDb, embedder: null, llmClient: pruneLlm, manual: true });
  assert.equal(res2b.summary.archivesCount, 0);
  assert.equal(res2b.summary.advisorySuggestionsCount, 1);
  assert.equal(getCardById(searchDb, staleAuto.card.id).status, 'active');

  // Now test fixed auto mode: staleAuto archived, manualCard & keepAuto stay active
  const cfgAuto = saveConfigPatch(paths.configPath, { writeMode: 'auto' });
  const resAuto = await runDreaming({ paths, config: cfgAuto, searchDb, workflowDb, embedder: null, llmClient: pruneLlm, manual: true });
  assert.equal(capturedDreamPayload.max_active_auto_cards, 40);
  assert.equal(capturedDreamPayload.active_auto_counts_by_scope.global, 2);
  assert.equal(resAuto.summary.archivesCount, 1);
  assert.equal(getCardById(searchDb, staleAuto.card.id).status, 'archived');
  assert.equal(getCardById(searchDb, keepAuto.card.id).status, 'active');
  assert.equal(getCardById(searchDb, manualCard.card.id).status, 'active', 'Explicit card must NEVER be archived by Dreaming');
});

test('UI renders Chinese category filters & batch controls and Sidecar batch endpoints enforce per-card content_hash & status validation', async t => {
  // 1. Verify rendered UI copy, script syntax, in-page confirm modal (no native confirm()), delete buttons, and icon close button
  const fullHtml = renderMemoryUiHtml({ mode: 'full', version: '0.1.0' });
  for (const label of ['个人偏好', '协作纠偏', '项目决策', '排错踩坑', '外部参考', '全选', '反选', '取消选择', '批量归档', '批量彻底删除']) {
    assert.ok(fullHtml.includes(label), `Full UI must include Chinese label "${label}"`);
  }
  assert.doesNotMatch(fullHtml, /\b2A\b|\b2B\b/i);
  assert.ok(fullHtml.includes('id="confirmModal"'), 'UI must include in-page confirmation modal');
  assert.ok(fullHtml.includes('id="deleteEditBtn"'), 'Edit modal must include delete button');
  assert.match(fullHtml, /id="closeModalBtn"[^>]*aria-label="关闭"[\s\S]*?<svg/, 'Close modal button must use icon SVG instead of text');
  assert.doesNotMatch(fullHtml, /id="closeModalBtn"[^>]*>\s*关闭\s*<\/button>/, 'Close modal button must not use plain text 关闭');
  const uiClientJs = readClientScript();
  assert.doesNotMatch(uiClientJs, /(?<![.\w$])confirm\s*\(/, 'UI must NEVER call native window.confirm() which sandboxed Sidecar iframes block');
  assert.doesNotMatch(uiClientJs, /window\.confirm\s*\(/, 'UI must NEVER call window.confirm()');
  assert.match(uiClientJs, /function formatDateTime\(/, 'UI must format timestamps down to seconds');
  assert.doesNotMatch(uiClientJs, /updated_at[\s\S]{0,20}\.slice\(0,\s*10\)/, 'Card timestamp must not truncate to YYYY-MM-DD only');
  assert.match(uiClientJs, /function sortCards\(/, 'UI must support multi-field sorting');
  for (const sortLabel of ['按修改时间', '按首次添加时间', '按重要度', '按召回次数', '按最近召回时间', '按标题', '按分类', '按来源']) {
    assert.ok(fullHtml.includes(sortLabel), `Full UI must include sort option "${sortLabel}"`);
  }

  // 2. Verify Sidecar /api/cards/batch-status & /api/cards/batch-delete HTTP contracts
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fy1-batch-'));
  const paths = layoutPaths(dir);
  ensureDataLayout(paths);
  atomicWriteJson(paths.configPath, { embedding: { enabled: false }, llm: { provider: 'off' } });
  const sidecar = await startMemorySidecar({ standalonePort: 0, dataDirOverride: dir });
  t.after(async () => {
    await sidecar.shutdown();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const post = async (route, body) => {
    const res = await fetch(`http://127.0.0.1:${sidecar.uiPort}${route}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    return { status: res.status, json: await res.json() };
  };

  const c1 = (await post('/api/card/save', { scope: 'global', type: 'user', title: '批量测试1', body: '正文内容1' })).json.card;
  const c2 = (await post('/api/card/save', { scope: 'global', type: 'project', title: '批量测试2', body: '正文内容2' })).json.card;
  const c3 = (await post('/api/card/save', { scope: 'global', type: 'reference', title: '批量测试3', body: '正文内容3' })).json.card;

  // Invalid nextStatus must be rejected (never silently default to 'active')
  const badStatus = await post('/api/cards/batch-status', {
    items: [{ id: c1.id, expectedContentHash: c1.content_hash }],
    nextStatus: 'bogus_status',
  });
  assert.equal(badStatus.status, 500);
  assert.match(badStatus.json.error, /Invalid batch nextStatus/i);

  // Partial hash conflict: c1 fresh hash succeeds, c2 stale hash fails cleanly
  const batchArch = await post('/api/cards/batch-status', {
    items: [
      { id: c1.id, expectedContentHash: c1.content_hash },
      { id: c2.id, expectedContentHash: 'wrong_hash_0000' },
    ],
    nextStatus: 'archived',
  });
  assert.equal(batchArch.status, 200);
  assert.deepEqual(batchArch.json.succeeded, [c1.id]);
  assert.equal(batchArch.json.failed.length, 1);
  assert.equal(batchArch.json.failed[0].id, c2.id);
  assert.equal(getCardById(sidecar.searchDb, c1.id).status, 'archived');
  assert.equal(getCardById(sidecar.searchDb, c2.id).status, 'active');

  // Batch delete with fresh hashes for c1 (re-read after archive!) & c3, plus stale hash for c2
  const c1Archived = getCardById(sidecar.searchDb, c1.id);
  const batchDel = await post('/api/cards/batch-delete', {
    items: [
      { id: c1.id, expectedContentHash: c1Archived.content_hash },
      { id: c3.id, expectedContentHash: c3.content_hash },
      { id: c2.id, expectedContentHash: 'stale_del_hash' },
    ],
  });
  assert.equal(batchDel.status, 200);
  assert.deepEqual(batchDel.json.succeeded, [c1.id, c3.id]);
  assert.equal(batchDel.json.failed.length, 1);
  assert.equal(batchDel.json.failed[0].id, c2.id);
  assert.equal(getCardById(sidecar.searchDb, c1.id), null);
  assert.equal(getCardById(sidecar.searchDb, c3.id), null);
  assert.equal(getCardById(sidecar.searchDb, c2.id).status, 'active');
});

test('Turn-1 prompt-driven recall: profile-only opening, zero unrelated global/project index dump, subagent skip, and no ghost commit on IPC timeout', async t => {
  const { dir, paths, config, searchDb, workflowDb } = makeTempEnv(t);
  const env = { ...process.env, FY1_MEMORY_DATA_DIR: dir };
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

  // 1. hooks.json must NOT register unconditional SessionStart; default hookBudgetMs >= 1500
  const hooksJson = JSON.parse(fs.readFileSync(path.join(repoRoot, 'hooks.json'), 'utf8'));
  assert.equal(hooksJson['fy1-memory'].SessionStart, undefined, 'Unconditional SessionStart hook must be removed from hooks.json');
  assert.ok(Array.isArray(hooksJson['fy1-memory'].PreInvocation) && hooksJson['fy1-memory'].PreInvocation.length > 0);
  assert.ok(config.retrieval.hookBudgetMs >= 1500, `Expected default hookBudgetMs >= 1500, got ${config.retrieval.hookBudgetMs}`);

  // 2. Seed Resident Profile + unrelated global UI card + Rust cache card + project card
  writeProfileMarkdown(paths, '- 主力环境: Windows 11 台式机 9800X3D + 48GB');
  const uiCard = await commitSaveCard({
    paths, searchDb, workflowDb,
    payload: {
      scope: 'global', type: 'feedback',
      title: '深色底禁止叠加半透明彩色覆盖层',
      body: '深色背景下的按钮与横幅禁止使用半透明彩色覆盖层。',
      tags: ['ui', 'dark-mode'], source: 'explicit', importance: 5,
    },
  });
  const rustCard = await commitSaveCard({
    paths, searchDb, workflowDb,
    payload: {
      scope: 'global', type: 'feedback',
      title: 'Rust 构建缓存与 WSL2 磁盘清理规范',
      body: '清理 C 盘空间时优先检查 Rust target 构建缓存与 WSL2 原生构建目录。',
      tags: ['rust', 'disk'], source: 'explicit', importance: 4,
    },
  });
  await commitSaveCard({
    paths, searchDb, workflowDb,
    payload: {
      scope: 'project', project_key: 'proj_unrelated', type: 'project',
      title: '项目专属内部决策卡片',
      body: '此卡片绝不应在开场被无条件硬塞。',
      source: 'explicit', importance: 5,
    },
  });

  // buildSessionStartContext must ONLY emit Resident Profile, NEVER Global/Project Memory Index
  const projectIdentity = { projectKey: 'proj_unrelated', displayName: 'unrelated-repo' };
  const startOnly = buildSessionStartContext({ paths, config, projectIdentity, workflowDb, conversationId: 'conv-profile-only' });
  assert.match(startOnly, /Resident Profile/);
  assert.match(startOnly, /9800X3D/);
  assert.doesNotMatch(startOnly, /Global Memory Index/);
  assert.doesNotMatch(startOnly, /Project Memory Index/);
  assert.doesNotMatch(startOnly, /深色底禁止叠加半透明彩色覆盖层/);
  assert.doesNotMatch(startOnly, /项目专属内部决策卡片/);

  // 3. Turn-1 PreInvocation injects Resident Profile ONCE + ONLY prompt-matching card (zero unrelated UI dump)
  const turn1Rust = await handleHookPayload(JSON.stringify({
    hookEventName: 'PreInvocation',
    conversationId: 'conv-turn1-rust',
    invocationNum: 0,
    lastUserInput: 'C盘又爆满了, Rust 构建缓存怎么清理?',
  }), { env });
  assert.equal(turn1Rust.output.injectSteps.length, 1);
  const msg1 = turn1Rust.output.injectSteps[0].systemMessage.systemMessage;
  assert.match(msg1, /Resident Profile/, 'Turn 1 must include Resident Profile');
  assert.match(msg1, /Rust 构建缓存与 WSL2 磁盘清理规范/, 'Turn 1 must recall Rust prompt-matched card');
  assert.doesNotMatch(msg1, /深色底禁止叠加半透明彩色覆盖层/, 'Turn 1 must NOT inject unrelated UI card');
  assert.doesNotMatch(msg1, /Global Memory Index/);

  // Turn 2 with unrelated question must NOT repeat Resident Profile and must stay silent
  const turn2Unrelated = await handleHookPayload(JSON.stringify({
    hookEventName: 'PreInvocation',
    conversationId: 'conv-turn1-rust',
    invocationNum: 0,
    lastUserInput: '今天晚饭吃红烧排骨还是番茄炒蛋',
  }), { env });
  assert.deepEqual(turn2Unrelated.output, {}, 'Turn 2 must not repeat profile or inject unrelated cards');

  // Turn 3 asking about dark-mode UI DOES recall the UI card (and still no profile repeat)
  const turn3Ui = await handleHookPayload(JSON.stringify({
    hookEventName: 'PreInvocation',
    conversationId: 'conv-turn1-rust',
    invocationNum: 0,
    lastUserInput: '帮我改一下深色底按钮半透明彩色覆盖层样式',
  }), { env });
  assert.equal(turn3Ui.output.injectSteps.length, 1);
  const msg3 = turn3Ui.output.injectSteps[0].systemMessage.systemMessage;
  assert.doesNotMatch(msg3, /Resident Profile/, 'Profile must only be injected once per session');
  assert.match(msg3, /深色底禁止叠加半透明彩色覆盖层/);

  // Turn 1 with completely unrelated prompt injects ONLY compact Resident Profile (zero cards)
  const turn1Unrelated = await handleHookPayload(JSON.stringify({
    hookEventName: 'PreInvocation',
    conversationId: 'conv-turn1-clean',
    invocationNum: 0,
    lastUserInput: '帮我写一首关于春天的五言绝句',
  }), { env });
  assert.equal(turn1Unrelated.output.injectSteps.length, 1);
  const msgClean = turn1Unrelated.output.injectSteps[0].systemMessage.systemMessage;
  assert.match(msgClean, /Resident Profile/);
  assert.doesNotMatch(msgClean, /fy1_memory_recall/);
  assert.doesNotMatch(msgClean, /深色底禁止叠加半透明彩色覆盖层/);

  // 4. Subagent (empty lastUserInput) skips BOTH PreInvocation AND SessionStart completely
  for (const hookEventName of ['PreInvocation', 'SessionStart']) {
    const subRes = await handleHookPayload(JSON.stringify({
      hookEventName,
      conversationId: `conv-sub-${hookEventName}`,
      invocationNum: 0,
      lastUserInput: '',
    }), { env });
    assert.deepEqual(subRes.output, {}, `Subagent ${hookEventName} with empty lastUserInput must inject nothing`);
  }

  // 5. Timed-out / aborted Sidecar /ipc/recall MUST NOT ghost-commit session_injections, session_budgets, or recall_count
  const scDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fy1-abort-'));
  const scPaths = layoutPaths(scDir);
  ensureDataLayout(scPaths);
  atomicWriteJson(scPaths.configPath, { embedding: { enabled: false }, llm: { provider: 'off' } });
  writeProfileMarkdown(scPaths, '- 测试常驻画像');
  const sidecar = await startMemorySidecar({ standalonePort: 0, dataDirOverride: scDir });
  t.after(async () => {
    await sidecar.shutdown();
    fs.rmSync(scDir, { recursive: true, force: true });
  });

  const slowCard = await commitSaveCard({
    paths: scPaths, searchDb: sidecar.searchDb, workflowDb: sidecar.workflowDb,
    payload: {
      scope: 'global', type: 'feedback',
      title: '超慢向量测试卡片',
      body: '用于验证客户端超时断开后服务端不得误记已注入 rust_cache_sentinel。',
      source: 'explicit',
    },
  });

  // Inject an artificial slow embedder into the running Sidecar so client times out mid-flight
  saveConfigPatch(scPaths.configPath, { embedding: { enabled: true } });
  sidecar.embedder.state = 'ready';
  sidecar.embedder.extractor = () => {};
  let slowDelayMs = 260;
  let embedQueryCalls = 0;
  sidecar.embedder.embedQuery = async () => {
    embedQueryCalls++;
    await new Promise(r => setTimeout(r, slowDelayMs));
    return new Float32Array([1, 0, 0, 0]);
  };

  // Case A: Client socket timeout WITHOUT deadlineAt (tests server-side socket close detection)
  const { callSidecarIpc } = await import('../lib/ipc.mjs');
  const timedOutSock = await callSidecarIpc(
    scPaths.runtimePath,
    '/ipc/recall',
    {
      conversationId: 'conv-abort-sock',
      query: 'rust_cache_sentinel 怎么处理',
      projectKey: '',
      includeSessionStart: true,
    },
    { timeoutMs: 70 },
  );
  assert.equal(timedOutSock.ok, false);
  assert.equal(timedOutSock.kind, 'timeout');

  // Case B: Client timeout WITH deadlineAt (tests monotonic deadline guard even before TCP FIN poll)
  const timedOutDeadline = await callSidecarIpc(
    scPaths.runtimePath,
    '/ipc/recall',
    {
      conversationId: 'conv-abort-1',
      query: 'rust_cache_sentinel 怎么处理',
      projectKey: '',
      includeSessionStart: true,
      deadlineAt: Date.now() + 55,
    },
    { timeoutMs: 70 },
  );
  assert.equal(timedOutDeadline.ok, false);
  assert.equal(timedOutDeadline.kind, 'timeout');

  // Wait for Sidecar's in-flight slow embedder calls to finish
  await new Promise(r => setTimeout(r, 340));

  // Verify ZERO ghost commits in SQLite for BOTH cases (and slow embedQuery genuinely executed)!
  assert.equal(embedQueryCalls, 2, 'Slow embedQuery must have executed for both timed-out IPC calls');
  for (const cid of ['conv-abort-sock', 'conv-abort-1']) {
    const ghostInj = sidecar.workflowDb.prepare('SELECT * FROM session_injections WHERE conversation_id = ?').all(cid);
    assert.equal(ghostInj.length, 0, `Aborted /ipc/recall (${cid}) must NOT write ghost rows into session_injections`);
    const ghostBudget = sidecar.workflowDb.prepare('SELECT * FROM session_budgets WHERE conversation_id = ?').get(cid);
    assert.ok(!ghostBudget || (ghostBudget.total_chars === 0 && ghostBudget.session_start_injected === 0), `Aborted /ipc/recall (${cid}) must NOT consume session budget`);
  }
  assert.equal(getCardById(sidecar.searchDb, slowCard.card.id).recall_count, 0, 'Aborted /ipc/recall must NOT increment recall_count');

  // Subsequent non-timed-out call MUST succeed and inject BOTH Resident Profile and the matched card!
  slowDelayMs = 15;
  const recovered = await callSidecarIpc(
    scPaths.runtimePath,
    '/ipc/recall',
    {
      conversationId: 'conv-abort-1',
      query: 'rust_cache_sentinel 怎么处理',
      projectKey: '',
      includeSessionStart: true,
      deadlineAt: Date.now() + 2000,
    },
    { timeoutMs: 2500 },
  );
  assert.equal(recovered.ok, true);
  assert.match(recovered.data.message, /测试常驻画像/);
  assert.match(recovered.data.message, /超慢向量测试卡片/);
  assert.equal(getCardById(sidecar.searchDb, slowCard.card.id).recall_count, 1);

  // Silence unused var check
  assert.ok(uiCard.card.id && rustCard.card.id);
});
