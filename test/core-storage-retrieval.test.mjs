import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  commitDeleteCardPermanently,
  commitSaveCard,
  commitTransitionCardStatus,
  reconcileIndexFromMarkdown,
} from '../lib/commit.mjs';
import { DEFAULT_CONFIG, ensureConfigFile, loadConfig, saveConfigPatch, validateConfig } from '../lib/config.mjs';
import {
  getCardById,
  openSearchIndexDb,
  openWorkflowDb,
  suppressSqliteWarning,
  updateCardEmbedding,
} from '../lib/db.mjs';
import { DEFAULT_ONNX_NUM_THREADS, LocalOnnxEmbedder, l2Normalize, resolveOnnxThreadOptions } from '../lib/embedder.mjs';
import { parseCardMarkdown, serializeCardMarkdown } from '../lib/markdown-store.mjs';
import { ensureDataLayout, layoutPaths, resolveProjectIdentity } from '../lib/paths.mjs';
import { hybridRetrieve } from '../lib/retriever.mjs';
import { buildSafeFtsMatchQuery, verifyLexicalEvidence } from '../lib/tokenizer.mjs';

suppressSqliteWarning();

function makeTempEnv(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fy1-mem-test-'));
  const paths = layoutPaths(dir);
  ensureDataLayout(paths);
  const config = ensureConfigFile(paths.configPath);
  const searchDb = openSearchIndexDb(paths.indexDbPath);
  const workflowDb = openWorkflowDb(paths.workflowDbPath);
  const extraClosers = [];
  t.after(() => {
    for (const fn of extraClosers) { try { fn(); } catch {} }
    try { searchDb.close(); } catch {}
    try { workflowDb.close(); } catch {}
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return { dir, paths, config, searchDb, workflowDb, onCleanup: fn => extraClosers.push(fn) };
}

test('resolveProjectIdentity unifies main repo and git worktree and rejects home/drive roots', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fy1-repo-wt-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const mainRepo = path.join(root, 'my-app');
  const commonGit = path.join(mainRepo, '.git');
  const wtGitDir = path.join(commonGit, 'worktrees', 'feat-a');
  const wtRepo = path.join(root, 'my-app-wt-a');

  fs.mkdirSync(wtGitDir, { recursive: true });
  fs.mkdirSync(path.join(mainRepo, 'src'), { recursive: true });
  fs.mkdirSync(path.join(wtRepo, 'sub'), { recursive: true });
  fs.writeFileSync(path.join(wtGitDir, 'commondir'), '../..\n', 'utf8');
  fs.writeFileSync(path.join(wtRepo, '.git'), `gitdir: ${wtGitDir}\n`, 'utf8');

  const idMain = resolveProjectIdentity(path.join(mainRepo, 'src'));
  const idWt = resolveProjectIdentity(path.join(wtRepo, 'sub'));
  assert.ok(idMain && idWt);
  assert.equal(idMain.projectKey, idWt.projectKey);
  assert.equal(resolveProjectIdentity(os.homedir()), null);
  assert.equal(resolveProjectIdentity(process.platform === 'win32' ? 'C:\\' : '/'), null);
});

test('Markdown card serialization round-trips and updates content_hash on mutation', () => {
  const md = serializeCardMarkdown({
    id: 'mem_20261223_abcd1234',
    scope: 'global',
    type: 'user',
    title: '回复风格偏好',
    body: '中文简洁回复，使用英文半角标点。',
    tags: ['style', 'zh'],
    source: 'explicit',
    status: 'active',
  });
  const parsed = parseCardMarkdown(md);
  assert.equal(parsed.id, 'mem_20261223_abcd1234');
  assert.deepEqual(parsed.tags, ['style', 'zh']);
  const md2 = serializeCardMarkdown({ ...parsed, body: '修改后的正文' });
  const parsed2 = parseCardMarkdown(md2);
  assert.notEqual(parsed.content_hash, parsed2.content_hash);
});

test('FTS5 tokenizer blocks 上海/海上, foo_bar/foo bar false positives, and safely escapes foo-bar', t => {
  const { paths, config, searchDb, workflowDb } = makeTempEnv(t);

  return (async () => {
    await commitSaveCard({
      paths, searchDb, workflowDb,
      payload: { scope: 'global', type: 'project', title: '海上航运日志', body: '讨论海上风电与远洋运输', source: 'explicit' },
    });
    await commitSaveCard({
      paths, searchDb, workflowDb,
      payload: { scope: 'global', type: 'project', title: '普通空格词', body: '这里只有 foo bar 两个分开的词', source: 'explicit' },
    });
    await commitSaveCard({
      paths, searchDb, workflowDb,
      payload: { scope: 'global', type: 'dead_end', title: '带连字符配置项', body: '必须设置 foo-bar 与 excludeDefaultComponents 为 false', source: 'explicit' },
    });

    // 1. "上海" must NOT match "海上"
    const resSh = hybridRetrieve({ searchDb, query: '上海', config });
    assert.equal(resSh.length, 0, '上海 should not match 海上');

    // 2. "foo_bar" must NOT match "foo bar"
    const { tokens } = buildSafeFtsMatchQuery('foo_bar');
    const lex = verifyLexicalEvidence(tokens, '这里只有 foo bar 两个分开的词');
    assert.equal(lex.exactIdentHits, 0);
    const resUnderscore = hybridRetrieve({ searchDb, query: 'foo_bar', config });
    assert.equal(resUnderscore.length, 0, 'foo_bar should not match "foo bar"');

    // 3. "foo-bar" must NOT throw SQLite FTS5 syntax error and MUST match the exact hyphen card
    const resHyphen = hybridRetrieve({ searchDb, query: 'foo-bar 怎么配置?', config });
    assert.equal(resHyphen.length, 1);
    assert.equal(resHyphen[0].card.title, '带连字符配置项');

    // 4. Unrelated query must achieve zero-relevance silence
    const resUnrelated = hybridRetrieve({ searchDb, query: '今天晚饭吃红烧排骨还是番茄炒蛋', config });
    assert.equal(resUnrelated.length, 0);
  })();
});

test('Unembedded dirty card remains recallable even when vector channel is active', async t => {
  const { paths, config, searchDb, workflowDb } = makeTempEnv(t);

  const c1 = await commitSaveCard({
    paths, searchDb, workflowDb,
    payload: { scope: 'global', type: 'user', title: '显卡硬件', body: '本机显卡是 AMD Radeon RX 6750 XT', source: 'explicit' },
  });
  const c2 = await commitSaveCard({
    paths, searchDb, workflowDb,
    payload: { scope: 'global', type: 'dead_end', title: '未向量化新坑', body: '遇到 ELOCKTIMEOUT 需要检查 stale lock 清理', source: 'explicit' },
  });

  // Only c1 is embedded; c2 remains embedding_dirty = 1
  const v1 = l2Normalize([1, 0, 0, 0]);
  updateCardEmbedding(searchDb, c1.card.id, c1.card.content_hash, v1, 'test-model:q8');

  const queryVec = l2Normalize([0, 1, 0, 0]); // orthogonal to c1
  const hits = hybridRetrieve({
    searchDb,
    query: 'ELOCKTIMEOUT 报错怎么处理',
    config,
    queryVector: queryVec,
    embeddingModel: 'test-model:q8',
  });
  assert.equal(hits.length, 1);
  assert.equal(hits[0].card.id, c2.card.id);
  assert.equal(hits[0].channel, 'bm25');
});

test('Commit idempotency, optimistic concurrency, Mode 2A/2B, manual protection, and index rebuild isolation', async t => {
  const { paths, searchDb, workflowDb, onCleanup } = makeTempEnv(t);

  // 1. Idempotent opId
  const r1 = await commitSaveCard({
    paths, searchDb, workflowDb, opId: 'op_idem_1',
    payload: { scope: 'global', type: 'user', title: '语言习惯', body: '默认使用中文加英文半角标点', source: 'explicit' },
  });
  const r2 = await commitSaveCard({
    paths, searchDb, workflowDb, opId: 'op_idem_1',
    payload: { scope: 'global', type: 'user', title: '语言习惯', body: '默认使用中文加英文半角标点', source: 'explicit' },
  });
  assert.equal(r2.deduplicated, true);
  assert.equal(r1.card.id, r2.card.id);

  // 2. Optimistic concurrency rejects stale expectedContentHash
  await assert.rejects(
    () => commitSaveCard({
      paths, searchDb, workflowDb,
      expectedContentHash: 'stale_hash_0000',
      payload: { id: r1.card.id, scope: 'global', type: 'user', title: '语言习惯', body: '新内容', source: 'manual_ui' },
    }),
    err => err.code === 'ECONFLICT',
  );

  // 3. Hard protection: auto write cannot silently overwrite or supersede explicit card
  const autoConflict = await commitSaveCard({
    paths, searchDb, workflowDb,
    payload: {
      scope: 'global', type: 'user', title: '改用全角标点', body: '自动提炼误以为改成了全角标点',
      source: 'auto', supersedes_id: r1.card.id,
    },
  });
  assert.equal(autoConflict.routedToConflictReview, true);
  assert.equal(autoConflict.card.status, 'pending_review');
  assert.equal(autoConflict.card.conflict_with, r1.card.id);
  assert.equal(getCardById(searchDb, r1.card.id).status, 'active');

  // Approving the conflict card activates it AND soft-supersedes original card
  const approved = await commitTransitionCardStatus({
    paths, searchDb, workflowDb,
    id: autoConflict.card.id, nextStatus: 'active', promoteToManual: true,
  });
  assert.equal(approved.supersededConflictId, r1.card.id);
  assert.equal(getCardById(searchDb, r1.card.id).status, 'superseded');
  assert.equal(getCardById(searchDb, autoConflict.card.id).source, 'manual_ui');

  // 4. Switch to Mode 2B -> new auto writes MUST land in pending_review
  saveConfigPatch(paths.configPath, { writeMode: '2b' });
  const r2b = await commitSaveCard({
    paths, searchDb, workflowDb,
    payload: { scope: 'global', type: 'feedback', title: '2B自动卡片', body: '处于2B模式时不得直接生效', source: 'auto' },
  });
  assert.equal(r2b.card.status, 'pending_review');

  // 5. Archive a card, add workflow cursor, then wipe & rebuild search-index.sqlite
  await commitTransitionCardStatus({ paths, searchDb, workflowDb, id: r2b.card.id, nextStatus: 'archived' });
  workflowDb.prepare("INSERT INTO extraction_cursors (conversation_id, last_committed_step, updated_at) VALUES ('conv_keep', 42, '2026-12-23T00:00:00Z')").run();

  searchDb.close();
  fs.unlinkSync(paths.indexDbPath);
  const rebuiltDb = openSearchIndexDb(paths.indexDbPath);
  onCleanup(() => rebuiltDb.close());

  const recon = await reconcileIndexFromMarkdown({ paths, searchDb: rebuiltDb });
  assert.equal(recon.total, 3);
  assert.equal(getCardById(rebuiltDb, r2b.card.id).status, 'archived', 'Archived card must NOT resurrect on rebuild');
  assert.equal(getCardById(rebuiltDb, r1.card.id).status, 'superseded');
  const cursorAfter = workflowDb.prepare("SELECT last_committed_step FROM extraction_cursors WHERE conversation_id = 'conv_keep'").get();
  assert.equal(cursorAfter.last_committed_step, 42, 'Workflow cursor must survive search-index rebuild');

  // 6. Permanent delete removes both Markdown file and index row
  const targetPath = getCardById(rebuiltDb, r2b.card.id).file_path;
  await commitDeleteCardPermanently({ paths, searchDb: rebuiltDb, workflowDb, id: r2b.card.id });
  assert.equal(fs.existsSync(targetPath), false);
  assert.equal(getCardById(rebuiltDb, r2b.card.id), null);
});

test('ONNX embedding numThreads defaults to 4, enforces integer bounds [1..32], and resolves session_options', t => {
  const { paths } = makeTempEnv(t);

  assert.equal(DEFAULT_CONFIG.embedding.numThreads, 4);
  assert.equal(DEFAULT_ONNX_NUM_THREADS, 4);

  // Legacy config.json without embedding.numThreads inherits 4 cleanly
  const legacy = JSON.parse(fs.readFileSync(paths.configPath, 'utf8'));
  delete legacy.embedding.numThreads;
  fs.writeFileSync(paths.configPath, JSON.stringify(legacy, null, 2), 'utf8');
  const loaded = loadConfig(paths.configPath);
  assert.equal(loaded.embedding.numThreads, 4);
  assert.equal(loaded._configError, undefined);

  // Valid bounds persist and resolve to exact intraOpNumThreads + interOpNumThreads=1
  for (const valid of [1, 4, 32]) {
    const saved = saveConfigPatch(paths.configPath, { embedding: { numThreads: valid } });
    assert.equal(saved.embedding.numThreads, valid);
    assert.deepEqual(resolveOnnxThreadOptions(saved.embedding), {
      intraOpNumThreads: valid,
      interOpNumThreads: 1,
    });
  }

  // Invalid bounds (0, negative, float, >32, string) must fail validation explicitly
  for (const bad of [0, -2, 2.5, 33, '4', null, Number.NaN]) {
    const candidate = structuredClone(DEFAULT_CONFIG);
    candidate.embedding.numThreads = bad;
    assert.throws(
      () => validateConfig(candidate),
      /embedding\.numThreads must be an integer between 1 and 32/,
      `Expected validation error for numThreads=${String(bad)}`,
    );
    assert.deepEqual(resolveOnnxThreadOptions({ numThreads: bad }), {
      intraOpNumThreads: 4,
      interOpNumThreads: 1,
    });
  }

  // LocalOnnxEmbedder exposes configured numThreads in status()
  const emb = new LocalOnnxEmbedder({
    modelsDir: paths.modelsDir,
    embeddingConfig: { enabled: true, numThreads: 4 },
  });
  assert.equal(emb.numThreads, 4);
  assert.equal(emb.status().numThreads, 4);
});
