import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { buildIndexTokenString } from './tokenizer.mjs';

export function suppressSqliteWarning() {
  const orig = process.emitWarning.bind(process);
  process.emitWarning = (warning, ...args) => {
    const type = typeof args[0] === 'string'
      ? args[0]
      : (args[0] && typeof args[0] === 'object' ? args[0].type : undefined);
    const name = warning && typeof warning === 'object' ? warning.name : undefined;
    if (type === 'ExperimentalWarning' || name === 'ExperimentalWarning') return;
    return orig(warning, ...args);
  };
}

export function float32ToBuffer(vec) {
  if (!vec || !vec.length) return null;
  const f32 = vec instanceof Float32Array ? vec : new Float32Array(vec);
  return Buffer.from(f32.buffer, f32.byteOffset, f32.byteLength);
}

export function bufferToFloat32(buf) {
  if (!buf || buf.byteLength < 4 || buf.byteLength % 4 !== 0) return null;
  const out = new Float32Array(buf.byteLength / 4);
  new Uint8Array(out.buffer).set(new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength));
  return out;
}

/**
 * Opens the disposable, 100% rebuildable search index SQLite database.
 */
export function openSearchIndexDb(dbPath, { readOnly = false, busyTimeoutMs = 2000 } = {}) {
  if (!readOnly) {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  }
  const db = new DatabaseSync(dbPath, { readOnly });
  db.exec(`PRAGMA busy_timeout = ${Math.max(10, Math.floor(busyTimeoutMs))};`);
  if (!readOnly) {
    db.exec('PRAGMA journal_mode = WAL;');
    db.exec('PRAGMA synchronous = NORMAL;');
    db.exec(`
      CREATE TABLE IF NOT EXISTS index_meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS memories (
        id TEXT PRIMARY KEY,
        scope TEXT NOT NULL,
        project_key TEXT NOT NULL DEFAULT '',
        type TEXT NOT NULL,
        title TEXT NOT NULL,
        body TEXT NOT NULL,
        tags_json TEXT NOT NULL DEFAULT '[]',
        source TEXT NOT NULL,
        status TEXT NOT NULL,
        confidence REAL NOT NULL DEFAULT 1.0,
        importance INTEGER NOT NULL DEFAULT 3,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        last_recalled_at TEXT NOT NULL DEFAULT '',
        recall_count INTEGER NOT NULL DEFAULT 0,
        superseded_by TEXT NOT NULL DEFAULT '',
        conflict_with TEXT NOT NULL DEFAULT '',
        origin_conversation TEXT NOT NULL DEFAULT '',
        file_path TEXT NOT NULL UNIQUE,
        content_hash TEXT NOT NULL,
        embedding BLOB,
        embedding_model TEXT NOT NULL DEFAULT '',
        embedding_dirty INTEGER NOT NULL DEFAULT 1
      );

      CREATE INDEX IF NOT EXISTS idx_memories_scope_status
        ON memories(status, scope, project_key);
      CREATE INDEX IF NOT EXISTS idx_memories_dirty
        ON memories(embedding_dirty, status);

      CREATE VIRTUAL TABLE IF NOT EXISTS memories_fts USING fts5(
        id UNINDEXED,
        tokens,
        tokenize = 'unicode61'
      );
    `);
  }
  return db;
}

/**
 * Opens the durable, non-rebuildable workflow state SQLite database.
 * Rebuilding search-index.sqlite NEVER clears cursors, queues, or idempotency logs.
 */
export function openWorkflowDb(dbPath, { readOnly = false, busyTimeoutMs = 2000 } = {}) {
  if (!readOnly) {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  }
  const db = new DatabaseSync(dbPath, { readOnly });
  db.exec(`PRAGMA busy_timeout = ${Math.max(10, Math.floor(busyTimeoutMs))};`);
  if (!readOnly) {
    db.exec('PRAGMA journal_mode = WAL;');
    db.exec('PRAGMA synchronous = NORMAL;');
    db.exec(`
      CREATE TABLE IF NOT EXISTS applied_ops (
        op_id TEXT PRIMARY KEY,
        card_id TEXT NOT NULL,
        action TEXT NOT NULL,
        result_json TEXT NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS extraction_cursors (
        conversation_id TEXT PRIMARY KEY,
        last_committed_step INTEGER NOT NULL DEFAULT -1,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS extraction_queue (
        conversation_id TEXT PRIMARY KEY,
        transcript_path TEXT NOT NULL,
        workspace_path TEXT NOT NULL DEFAULT '',
        project_key TEXT NOT NULL DEFAULT '',
        target_step INTEGER NOT NULL DEFAULT -1,
        state TEXT NOT NULL DEFAULT 'pending',
        attempts INTEGER NOT NULL DEFAULT 0,
        next_retry_at INTEGER NOT NULL DEFAULT 0,
        claimed_by TEXT NOT NULL DEFAULT '',
        lease_token TEXT NOT NULL DEFAULT '',
        lease_until INTEGER NOT NULL DEFAULT 0,
        last_error TEXT NOT NULL DEFAULT '',
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_queue_state_retry
        ON extraction_queue(state, next_retry_at);

      CREATE TABLE IF NOT EXISTS session_budgets (
        conversation_id TEXT PRIMARY KEY,
        total_chars INTEGER NOT NULL DEFAULT 0,
        session_start_injected INTEGER NOT NULL DEFAULT 0,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS session_injections (
        conversation_id TEXT NOT NULL,
        card_id TEXT NOT NULL,
        content_hash TEXT NOT NULL,
        chars INTEGER NOT NULL,
        title TEXT NOT NULL DEFAULT '',
        score REAL NOT NULL DEFAULT 0,
        channel TEXT NOT NULL DEFAULT '',
        injected_at TEXT NOT NULL,
        PRIMARY KEY (conversation_id, card_id, content_hash)
      );

      CREATE TABLE IF NOT EXISTS explicit_turn_writes (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        project_key TEXT NOT NULL DEFAULT '',
        conversation_id TEXT NOT NULL DEFAULT '',
        card_id TEXT NOT NULL,
        title TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_explicit_writes_time
        ON explicit_turn_writes(created_at);

      CREATE TABLE IF NOT EXISTS dream_runs (
        id TEXT PRIMARY KEY,
        started_at TEXT NOT NULL,
        finished_at TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL,
        conversations_processed INTEGER NOT NULL DEFAULT 0,
        summary_json TEXT NOT NULL DEFAULT '{}'
      );
    `);
    // Safe migration for existing workflow.sqlite created before lease_token existed
    const cols = db.prepare('PRAGMA table_info(extraction_queue)').all();
    if (!cols.some(c => c.name === 'lease_token')) {
      db.exec("ALTER TABLE extraction_queue ADD COLUMN lease_token TEXT NOT NULL DEFAULT '';");
    }
  }
  return db;
}

export function rowToCard(row) {
  if (!row) return null;
  let tags = [];
  try { tags = JSON.parse(row.tags_json || '[]'); } catch {}
  return {
    id: row.id,
    scope: row.scope,
    project_key: row.project_key,
    type: row.type,
    title: row.title,
    body: row.body,
    tags,
    source: row.source,
    status: row.status,
    confidence: row.confidence,
    importance: row.importance,
    created_at: row.created_at,
    updated_at: row.updated_at,
    last_recalled_at: row.last_recalled_at,
    recall_count: row.recall_count,
    superseded_by: row.superseded_by,
    conflict_with: row.conflict_with,
    origin_conversation: row.origin_conversation,
    file_path: row.file_path,
    content_hash: row.content_hash,
    embedding_model: row.embedding_model || '',
    embedding_dirty: Number(row.embedding_dirty || 0),
  };
}

export function upsertCardInIndex(searchDb, card, {
  embedding = undefined,
  embeddingModel = undefined,
  embeddingDirty = undefined,
} = {}) {
  const existing = searchDb.prepare(
    'SELECT content_hash, embedding, embedding_model, embedding_dirty FROM memories WHERE id = ?',
  ).get(card.id);

  const hashChanged = !existing || existing.content_hash !== card.content_hash;
  let nextEmb = existing?.embedding ?? null;
  let nextModel = existing?.embedding_model ?? '';
  let nextDirty = hashChanged ? 1 : Number(existing?.embedding_dirty ?? 1);

  if (embedding !== undefined) {
    nextEmb = float32ToBuffer(embedding);
    nextModel = embeddingModel || nextModel;
    nextDirty = nextEmb ? 0 : 1;
  }
  if (embeddingDirty !== undefined) {
    nextDirty = embeddingDirty ? 1 : 0;
  }

  const ftsTokens = buildIndexTokenString({
    title: card.title,
    tags: card.tags,
    body: card.body,
  });

  searchDb.exec('BEGIN IMMEDIATE');
  try {
    searchDb.prepare(`
      INSERT INTO memories (
        id, scope, project_key, type, title, body, tags_json, source, status,
        confidence, importance, created_at, updated_at, last_recalled_at,
        recall_count, superseded_by, conflict_with, origin_conversation,
        file_path, content_hash, embedding, embedding_model, embedding_dirty
      ) VALUES (
        ?, ?, ?, ?, ?, ?, ?, ?, ?,
        ?, ?, ?, ?, ?,
        ?, ?, ?, ?,
        ?, ?, ?, ?, ?
      )
      ON CONFLICT(id) DO UPDATE SET
        scope = excluded.scope,
        project_key = excluded.project_key,
        type = excluded.type,
        title = excluded.title,
        body = excluded.body,
        tags_json = excluded.tags_json,
        source = excluded.source,
        status = excluded.status,
        confidence = excluded.confidence,
        importance = excluded.importance,
        created_at = excluded.created_at,
        updated_at = excluded.updated_at,
        last_recalled_at = excluded.last_recalled_at,
        recall_count = excluded.recall_count,
        superseded_by = excluded.superseded_by,
        conflict_with = excluded.conflict_with,
        origin_conversation = excluded.origin_conversation,
        file_path = excluded.file_path,
        content_hash = excluded.content_hash,
        embedding = excluded.embedding,
        embedding_model = excluded.embedding_model,
        embedding_dirty = excluded.embedding_dirty
    `).run(
      card.id,
      card.scope,
      card.project_key || '',
      card.type,
      card.title,
      card.body,
      JSON.stringify(card.tags || []),
      card.source,
      card.status,
      card.confidence,
      card.importance,
      card.created_at,
      card.updated_at,
      card.last_recalled_at || '',
      card.recall_count || 0,
      card.superseded_by || '',
      card.conflict_with || '',
      card.origin_conversation || '',
      card.file_path,
      card.content_hash,
      nextEmb,
      nextModel,
      nextDirty,
    );

    searchDb.prepare('DELETE FROM memories_fts WHERE id = ?').run(card.id);
    searchDb.prepare('INSERT INTO memories_fts (id, tokens) VALUES (?, ?)').run(card.id, ftsTokens);
    searchDb.exec('COMMIT');
  } catch (err) {
    try { searchDb.exec('ROLLBACK'); } catch {}
    throw err;
  }
}

export function deleteCardFromIndex(searchDb, id) {
  searchDb.exec('BEGIN IMMEDIATE');
  try {
    searchDb.prepare('DELETE FROM memories WHERE id = ?').run(id);
    searchDb.prepare('DELETE FROM memories_fts WHERE id = ?').run(id);
    searchDb.exec('COMMIT');
  } catch (err) {
    try { searchDb.exec('ROLLBACK'); } catch {}
    throw err;
  }
}

export function updateCardEmbedding(searchDb, id, contentHash, embedding, embeddingModel) {
  const blob = float32ToBuffer(embedding);
  if (!blob) return false;
  const info = searchDb.prepare(`
    UPDATE memories
    SET embedding = ?, embedding_model = ?, embedding_dirty = 0
    WHERE id = ? AND content_hash = ?
  `).run(blob, embeddingModel || '', id, contentHash);
  return info.changes > 0;
}

export function getCardById(searchDb, id) {
  const row = searchDb.prepare('SELECT * FROM memories WHERE id = ?').get(id);
  return rowToCard(row);
}

export function listCards(searchDb, {
  scope = null,
  projectKey = null,
  status = null,
  type = null,
  source = null,
  limit = 200,
} = {}) {
  const where = [];
  const params = [];
  if (scope === 'global') {
    where.push("scope = 'global'");
  } else if (scope === 'project') {
    where.push("scope = 'project'");
    if (projectKey) {
      where.push('project_key = ?');
      params.push(projectKey);
    }
  } else if (projectKey) {
    where.push("(scope = 'global' OR project_key = ?)");
    params.push(projectKey);
  }
  if (status) {
    where.push('status = ?');
    params.push(status);
  }
  if (type) {
    where.push('type = ?');
    params.push(type);
  }
  if (source) {
    where.push('source = ?');
    params.push(source);
  }
  const sql = `
    SELECT * FROM memories
    ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
    ORDER BY updated_at DESC
    LIMIT ?
  `;
  params.push(Math.max(1, Math.min(2000, Number(limit) || 200)));
  return searchDb.prepare(sql).all(...params).map(rowToCard);
}

export function searchFtsCandidates(searchDb, {
  matchExpr,
  scopeFilter = 'all',
  projectKey = '',
  statuses = ['active'],
  limit = 30,
} = {}) {
  if (!matchExpr || !matchExpr.trim()) return [];
  const statusPlaceholders = statuses.map(() => '?').join(', ');
  let scopeClause = "m.scope = 'global'";
  const params = [matchExpr, ...statuses];

  if (scopeFilter === 'global') {
    scopeClause = "m.scope = 'global'";
  } else if (scopeFilter === 'project') {
    if (!projectKey) return [];
    scopeClause = "m.scope = 'project' AND m.project_key = ?";
    params.push(projectKey);
  } else if (projectKey) {
    scopeClause = "(m.scope = 'global' OR m.project_key = ?)";
    params.push(projectKey);
  }
  params.push(Math.max(1, Math.min(100, limit)));

  const sql = `
    SELECT m.*, bm25(memories_fts) AS bm25_rank
    FROM memories_fts
    JOIN memories m ON m.id = memories_fts.id
    WHERE memories_fts MATCH ?
      AND m.status IN (${statusPlaceholders})
      AND ${scopeClause}
    ORDER BY bm25_rank ASC
    LIMIT ?
  `;
  return searchDb.prepare(sql).all(...params).map(row => ({
    card: rowToCard(row),
    bm25Rank: Number(row.bm25_rank),
    embedding: bufferToFloat32(row.embedding),
  }));
}

export function loadEmbeddedCandidates(searchDb, {
  scopeFilter = 'all',
  projectKey = '',
  statuses = ['active'],
  embeddingModel = '',
} = {}) {
  const statusPlaceholders = statuses.map(() => '?').join(', ');
  let scopeClause = "scope = 'global'";
  const params = [...statuses];

  if (scopeFilter === 'global') {
    scopeClause = "scope = 'global'";
  } else if (scopeFilter === 'project') {
    if (!projectKey) return [];
    scopeClause = "scope = 'project' AND project_key = ?";
    params.push(projectKey);
  } else if (projectKey) {
    scopeClause = "(scope = 'global' OR project_key = ?)";
    params.push(projectKey);
  }

  let modelClause = 'embedding IS NOT NULL AND embedding_dirty = 0';
  if (embeddingModel) {
    modelClause += ' AND embedding_model = ?';
    params.push(embeddingModel);
  }

  const sql = `
    SELECT * FROM memories
    WHERE status IN (${statusPlaceholders})
      AND ${scopeClause}
      AND ${modelClause}
  `;
  return searchDb.prepare(sql).all(...params).map(row => ({
    card: rowToCard(row),
    embedding: bufferToFloat32(row.embedding),
  })).filter(item => item.embedding !== null);
}

export function listDirtyEmbeddingCards(searchDb, { limit = 32, targetModel = '' } = {}) {
  const sql = targetModel
    ? `SELECT * FROM memories
       WHERE status IN ('active', 'pending_review')
         AND (embedding_dirty = 1 OR embedding IS NULL OR embedding_model != ?)
       ORDER BY updated_at DESC
       LIMIT ?`
    : `SELECT * FROM memories
       WHERE status IN ('active', 'pending_review')
         AND (embedding_dirty = 1 OR embedding IS NULL)
       ORDER BY updated_at DESC
       LIMIT ?`;
  const rows = targetModel
    ? searchDb.prepare(sql).all(targetModel, limit)
    : searchDb.prepare(sql).all(limit);
  return rows.map(rowToCard);
}

export function getIndexStats(searchDb) {
  const rows = searchDb.prepare(`
    SELECT status, source, COUNT(*) AS cnt,
           SUM(CASE WHEN embedding IS NOT NULL AND embedding_dirty = 0 THEN 1 ELSE 0 END) AS embedded_cnt
    FROM memories
    GROUP BY status, source
  `).all();
  const byStatus = { active: 0, pending_review: 0, superseded: 0, archived: 0 };
  const bySource = { explicit: 0, auto: 0, manual_ui: 0 };
  let total = 0;
  let embedded = 0;
  let totalEmbedded = 0;
  for (const r of rows) {
    const cnt = Number(r.cnt || 0);
    const embCnt = Number(r.embedded_cnt || 0);
    total += cnt;
    totalEmbedded += embCnt;
    if (r.status === 'active' || r.status === 'pending_review') {
      embedded += embCnt;
    }
    if (r.status in byStatus) byStatus[r.status] += cnt;
    if (r.source in bySource) bySource[r.source] += cnt;
  }
  return {
    total,
    embedded,
    totalEmbedded,
    pendingEmbed: Math.max(0, (byStatus.active + byStatus.pending_review) - embedded),
    byStatus,
    bySource,
  };
}

export function recordAuditLine(filePath, eventObj) {
  try {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.appendFileSync(filePath, `${JSON.stringify({ ts: new Date().toISOString(), ...eventObj })}\n`, 'utf8');
  } catch {}
}
