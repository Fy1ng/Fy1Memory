import crypto from 'node:crypto';
import fs from 'node:fs';
import { loadConfig } from './config.mjs';
import {
  deleteCardFromIndex,
  getCardById,
  listCards,
  recordAuditLine,
  upsertCardInIndex,
} from './db.mjs';
import { withCommitLock } from './lock.mjs';
import {
  generateCardId,
  normalizeCard,
  readCardFile,
  rebuildIndexMarkdown,
  resolveCardFilePath,
  scanAllCards,
  writeCardFile,
  writeProfileMarkdown,
} from './markdown-store.mjs';
import { ensureDataLayout, recordProjectRoot } from './paths.mjs';

function makeOpId(prefix = 'op') {
  return `${prefix}_${Date.now()}_${crypto.randomBytes(6).toString('hex')}`;
}

function getAppliedOp(workflowDb, opId) {
  if (!workflowDb || !opId) return null;
  const row = workflowDb.prepare('SELECT result_json FROM applied_ops WHERE op_id = ?').get(opId);
  if (!row) return null;
  try { return JSON.parse(row.result_json); } catch { return null; }
}

function saveAppliedOp(workflowDb, opId, cardId, action, result) {
  if (!workflowDb || !opId) return;
  workflowDb.prepare(`
    INSERT OR REPLACE INTO applied_ops (op_id, card_id, action, result_json, created_at)
    VALUES (?, ?, ?, ?, ?)
  `).run(opId, String(cardId || ''), String(action || ''), JSON.stringify(result), new Date().toISOString());
}

function recordExplicitWrite(workflowDb, card) {
  if (!workflowDb || card.source === 'auto') return;
  try {
    workflowDb.prepare(`
      INSERT INTO explicit_turn_writes (project_key, conversation_id, card_id, title, created_at)
      VALUES (?, ?, ?, ?, ?)
    `).run(card.project_key || '', card.origin_conversation || '', card.id, card.title, Date.now());
    workflowDb.prepare('DELETE FROM explicit_turn_writes WHERE created_at < ?').run(Date.now() - 86_400_000);
  } catch {}
}

function refreshScopeIndex(paths, searchDb, scope, projectKey) {
  const all = listCards(searchDb, { status: 'active', limit: 2000 });
  rebuildIndexMarkdown(paths, all, { scope, projectKey });
}

function listKnownProjectKeysOnDisk(paths) {
  const set = new Set();
  if (!fs.existsSync(paths.projectsDir)) return set;
  try {
    for (const ent of fs.readdirSync(paths.projectsDir, { withFileTypes: true })) {
      if (ent.isDirectory() && /^[a-z0-9._-]+$/i.test(ent.name)) {
        set.add(ent.name);
      }
    }
  } catch {}
  return set;
}

/**
 * Reconciles search-index.sqlite against canonical Markdown files under paths.memoryRoot.
 * Also rebuilds INDEX.md for every existing & previously-indexed project folder so deleting
 * the last card of a project clears its INDEX.md instead of leaving stale SessionStart data.
 */
export async function reconcileIndexFromMarkdown({ paths, searchDb, targetEmbeddingModel = '' }) {
  ensureDataLayout(paths);
  return withCommitLock(paths.commitLockPath, async () => {
    const { cards, errors } = scanAllCards(paths);
    const liveIds = new Set();
    const allProjectKeys = listKnownProjectKeysOnDisk(paths);
    let upserted = 0;

    for (const card of cards) {
      liveIds.add(card.id);
      if (card.scope === 'project' && card.project_key) {
        allProjectKeys.add(card.project_key);
      }
      const existing = searchDb.prepare(
        'SELECT content_hash, embedding_model, embedding_dirty FROM memories WHERE id = ?',
      ).get(card.id);

      const needsModelReembed = Boolean(
        targetEmbeddingModel &&
        existing?.embedding_model &&
        existing.embedding_model !== targetEmbeddingModel,
      );

      if (!existing || existing.content_hash !== card.content_hash || needsModelReembed) {
        upsertCardInIndex(searchDb, card, {
          ...(needsModelReembed ? { embedding: null, embeddingDirty: 1 } : {}),
        });
        upserted++;
      }
    }

    const existingRows = searchDb.prepare('SELECT id, project_key FROM memories').all();
    let removed = 0;
    for (const r of existingRows) {
      if (r.project_key) allProjectKeys.add(r.project_key);
      if (!liveIds.has(r.id)) {
        deleteCardFromIndex(searchDb, r.id);
        removed++;
      }
    }

    rebuildIndexMarkdown(paths, cards, { scope: 'global' });
    for (const pk of allProjectKeys) {
      rebuildIndexMarkdown(paths, cards, { scope: 'project', projectKey: pk });
    }

    return { total: cards.length, upserted, removed, parseErrors: errors };
  });
}

/**
 * Unified cross-process commit protocol shared by Sidecar UI, Extractor, Dreamer, and CLI MCP.
 *
 * Enforces:
 * 1. Cross-process commit.lock mutual exclusion + optional in-lock lease verifyGuard().
 * 2. Persistent operationId idempotency.
 * 3. Live config re-check inside lock (Mode 2B NEVER mutates live active cards in place).
 * 4. Strict optimistic concurrency via expectedContentHash (rejects both hash mismatch AND missing card!).
 * 5. Hard protection: actor/source='auto' can NEVER silently overwrite or supersede explicit/manual cards
 *    or cross scope/project boundaries.
 */
export async function commitSaveCard({
  paths,
  searchDb,
  workflowDb,
  payload,
  opId = makeOpId('save'),
  expectedContentHash = '',
  requireExpectedHashOnUpdate = false,
  workspacePath = '',
  embedding = undefined,
  embeddingModel = undefined,
  verifyGuard = null,
}) {
  ensureDataLayout(paths);
  return withCommitLock(paths.commitLockPath, async () => {
    if (typeof verifyGuard === 'function') verifyGuard();

    const prev = getAppliedOp(workflowDb, opId);
    if (prev) return { ...prev, deduplicated: true };

    const liveConfig = loadConfig(paths.configPath);
    const nowIso = new Date().toISOString();
    const isAuto = payload.source === 'auto';

    if (isAuto && liveConfig.enabled === false) {
      const err = new Error('Refused automatic memory write while plugin is disabled');
      err.code = 'EDISABLED';
      throw err;
    }

    if (requireExpectedHashOnUpdate && payload.id && !expectedContentHash) {
      const err = new Error('Conflict: expectedContentHash is required when updating an existing card');
      err.code = 'ECONFLICT';
      throw err;
    }

    // Load live card from disk if updating by id
    let existing = null;
    if (payload.id) {
      const idxCard = getCardById(searchDb, payload.id);
      if (idxCard?.file_path) {
        existing = readCardFile(idxCard.file_path);
      }
    }

    // Strict optimistic concurrency: if caller expects a specific version, a missing/deleted card MUST fail!
    if (expectedContentHash) {
      if (!existing) {
        const err = new Error('Conflict: target memory card was deleted concurrently');
        err.code = 'ECONFLICT';
        throw err;
      }
      if (existing.content_hash !== expectedContentHash) {
        const err = new Error('Conflict: memory card was modified concurrently');
        err.code = 'ECONFLICT';
        throw err;
      }
    }

    // Hard protection 1: auto write may NEVER silently overwrite an explicit/manual card
    if (isAuto && existing && existing.source !== 'auto') {
      const conflictCard = normalizeCard({
        ...payload,
        id: generateCardId(),
        source: 'auto',
        status: 'pending_review',
        conflict_with: existing.id,
        created_at: nowIso,
        updated_at: nowIso,
      });
      const written = writeCardFile(paths, conflictCard);
      upsertCardInIndex(searchDb, written, { embedding, embeddingModel });
      const res = { ok: true, opId, card: written, routedToConflictReview: true, conflictWith: existing.id };
      saveAppliedOp(workflowDb, opId, written.id, 'save_conflict_review', res);
      recordAuditLine(paths.auditEventsPath, {
        event: 'card_conflict_review',
        cardId: written.id,
        conflictWith: existing.id,
        scope: written.scope,
      });
      return res;
    }

    // Hard protection 2: Under Mode 2B, auto updates to an existing active card MUST NOT overwrite
    // the active card in place — create a standalone pending_review candidate linked via conflict_with.
    if (isAuto && liveConfig.writeMode === '2b' && existing && existing.status === 'active') {
      const candidateCard = normalizeCard({
        ...payload,
        id: generateCardId(),
        source: 'auto',
        status: 'pending_review',
        conflict_with: existing.id,
        created_at: nowIso,
        updated_at: nowIso,
      });
      const written = writeCardFile(paths, candidateCard);
      upsertCardInIndex(searchDb, written, { embedding, embeddingModel });
      const res = { ok: true, opId, card: written, created: true, heldFor2bReview: true, conflictWith: existing.id };
      saveAppliedOp(workflowDb, opId, written.id, 'save_2b_candidate', res);
      return res;
    }

    let targetStatus = payload.status || (existing ? existing.status : 'active');
    if (isAuto && liveConfig.writeMode === '2b') {
      targetStatus = 'pending_review';
    }

    // Supersede target verification (including same-scope boundary + manual-card protection + Mode 2B)
    let supersedeTarget = null;
    if (payload.supersedes_id) {
      const t = getCardById(searchDb, payload.supersedes_id);
      const diskT = t?.file_path ? readCardFile(t.file_path) : null;
      if (diskT) {
        const targetScope = payload.scope || (existing?.scope || 'global');
        const targetPk = targetScope === 'project' ? String(payload.project_key || existing?.project_key || '') : '';
        if (diskT.scope !== targetScope || diskT.project_key !== targetPk) {
          const err = new Error('Refused cross-scope supersede between incompatible scopes/projects');
          err.code = 'EINVAL';
          throw err;
        }
        if (isAuto && diskT.source !== 'auto') {
          const conflictCard = normalizeCard({
            ...payload,
            id: generateCardId(),
            source: 'auto',
            status: 'pending_review',
            conflict_with: diskT.id,
            created_at: nowIso,
            updated_at: nowIso,
          });
          const written = writeCardFile(paths, conflictCard);
          upsertCardInIndex(searchDb, written, { embedding, embeddingModel });
          const res = { ok: true, opId, card: written, routedToConflictReview: true, conflictWith: diskT.id };
          saveAppliedOp(workflowDb, opId, written.id, 'supersede_conflict_review', res);
          return res;
        }
        if (!isAuto || liveConfig.writeMode !== '2b') {
          supersedeTarget = diskT;
        } else {
          // Mode 2B: hold new candidate in pending_review, leave old active card untouched
          payload = { ...payload, conflict_with: diskT.id };
          targetStatus = 'pending_review';
        }
      }
    }

    const oldFilePath = existing?.file_path || '';
    const merged = normalizeCard({
      ...(existing || {}),
      ...payload,
      id: existing ? existing.id : (payload.id || generateCardId()),
      status: targetStatus,
      created_at: existing ? existing.created_at : (payload.created_at || nowIso),
      updated_at: nowIso,
      recall_count: existing ? existing.recall_count : (payload.recall_count || 0),
      last_recalled_at: existing ? existing.last_recalled_at : (payload.last_recalled_at || ''),
    });

    const written = writeCardFile(paths, merged);
    if (oldFilePath && oldFilePath !== written.file_path && fs.existsSync(oldFilePath)) {
      try { fs.unlinkSync(oldFilePath); } catch {}
    }

    const contentChanged = !existing || existing.content_hash !== written.content_hash;
    upsertCardInIndex(searchDb, written, {
      ...(embedding !== undefined ? { embedding, embeddingModel } : {}),
      ...(contentChanged && embedding === undefined ? { embeddingDirty: 1 } : {}),
    });

    if (supersedeTarget && supersedeTarget.id !== written.id) {
      const updatedOld = normalizeCard({
        ...supersedeTarget,
        status: 'superseded',
        superseded_by: written.id,
        updated_at: nowIso,
      });
      const writtenOld = writeCardFile(paths, updatedOld);
      upsertCardInIndex(searchDb, writtenOld);
    }

    refreshScopeIndex(paths, searchDb, written.scope, written.project_key);
    if (existing && (existing.scope !== written.scope || existing.project_key !== written.project_key)) {
      refreshScopeIndex(paths, searchDb, existing.scope, existing.project_key);
    }
    const effectiveWs = workspacePath || payload.workspace_path || '';
    if (written.scope === 'project' && written.project_key && effectiveWs) {
      recordProjectRoot(paths, written.project_key, effectiveWs);
    }

    recordExplicitWrite(workflowDb, written);

    const result = {
      ok: true,
      opId,
      card: written,
      created: !existing,
      supersededId: supersedeTarget ? supersedeTarget.id : '',
    };
    saveAppliedOp(workflowDb, opId, written.id, existing ? 'update' : 'create', result);
    recordAuditLine(paths.auditEventsPath, {
      event: existing ? 'card_updated' : 'card_created',
      cardId: written.id,
      scope: written.scope,
      type: written.type,
      source: written.source,
      status: written.status,
      ...(supersedeTarget ? { supersededId: supersedeTarget.id } : {}),
    });
    return result;
  });
}

export async function commitTransitionCardStatus({
  paths,
  searchDb,
  workflowDb,
  id,
  nextStatus,
  supersededBy = '',
  promoteToManual = false,
  actor = 'user', // 'user' | 'auto'
  reason = '',
  opId = makeOpId('status'),
  expectedContentHash = '',
  requireExpectedHash = false,
  expectedConflictContentHash = '',
  requireConflictHash = false,
  allowMissingConflictTarget = false,
  verifyGuard = null,
}) {
  ensureDataLayout(paths);
  return withCommitLock(paths.commitLockPath, async () => {
    if (typeof verifyGuard === 'function') verifyGuard();

    const prev = getAppliedOp(workflowDb, opId);
    if (prev) return { ...prev, deduplicated: true };

    const liveConfig = loadConfig(paths.configPath);
    if (requireExpectedHash && !expectedContentHash) {
      const err = new Error('Conflict: expectedContentHash is required for status transitions');
      err.code = 'ECONFLICT';
      throw err;
    }

    const idxCard = getCardById(searchDb, id);
    const existing = idxCard?.file_path ? readCardFile(idxCard.file_path) : null;
    if (!existing) {
      const err = new Error(`Memory card not found: ${id}`);
      err.code = (expectedContentHash || requireExpectedHash) ? 'ECONFLICT' : 'ENOENT';
      throw err;
    }

    if (expectedContentHash && existing.content_hash !== expectedContentHash) {
      const err = new Error('Conflict: memory card was modified concurrently');
      err.code = 'ECONFLICT';
      throw err;
    }

    // Re-check enabled, manual protection & Mode 2B inside lock for automatic status transitions
    if (actor === 'auto') {
      if (liveConfig.enabled === false) {
        const err = new Error('Refused automatic status mutation while plugin is disabled');
        err.code = 'EDISABLED';
        throw err;
      }
      if (existing.source !== 'auto') {
        const err = new Error(`Refused automatic status transition on manual/explicit card: ${id}`);
        err.code = 'EPROTECTED';
        throw err;
      }
      if (liveConfig.writeMode === '2b') {
        const err = new Error('Refused automatic status mutation under Mode 2B');
        err.code = 'EMODE2B';
        throw err;
      }
    }

    // Validate same-scope supersede target when supersededBy is specified
    if (nextStatus === 'superseded' && supersededBy) {
      const supCard = getCardById(searchDb, supersededBy);
      if (supCard && (supCard.scope !== existing.scope || supCard.project_key !== existing.project_key)) {
        const err = new Error('Refused cross-scope supersede transition');
        err.code = 'EINVAL';
        throw err;
      }
    }

    // Pre-verify conflicted original card BEFORE writing ANY card so stale conflict approval never mutates either card
    const willApproveConflict = nextStatus === 'active' && existing.status === 'pending_review' && Boolean(existing.conflict_with);
    let conflictDisk = null;
    if (willApproveConflict) {
      const conflictIdx = getCardById(searchDb, existing.conflict_with);
      conflictDisk = conflictIdx?.file_path ? readCardFile(conflictIdx.file_path) : null;
      if (expectedConflictContentHash || requireConflictHash) {
        if (!conflictDisk) {
          if (expectedConflictContentHash || !allowMissingConflictTarget) {
            const err = new Error('Conflict: original conflicted memory card was deleted concurrently');
            err.code = 'ECONFLICT';
            throw err;
          }
        } else if (conflictDisk.content_hash !== expectedConflictContentHash) {
          const err = new Error('Conflict: original conflicted memory card was modified concurrently');
          err.code = 'ECONFLICT';
          throw err;
        }
      }
    }

    const nowIso = new Date().toISOString();
    let supersededConflictId = '';
    if (
      willApproveConflict &&
      conflictDisk &&
      conflictDisk.status === 'active' &&
      conflictDisk.scope === existing.scope &&
      conflictDisk.project_key === existing.project_key
    ) {
      const oldMarked = normalizeCard({
        ...conflictDisk,
        status: 'superseded',
        superseded_by: existing.id,
        updated_at: nowIso,
      });
      const writtenOld = writeCardFile(paths, oldMarked);
      upsertCardInIndex(searchDb, writtenOld);
      supersededConflictId = writtenOld.id;
    }

    const updated = normalizeCard({
      ...existing,
      status: nextStatus,
      source: promoteToManual ? 'manual_ui' : existing.source,
      confidence: promoteToManual ? 1.0 : existing.confidence,
      superseded_by: nextStatus === 'superseded'
        ? (supersededBy || existing.superseded_by)
        : (nextStatus === 'active' ? '' : existing.superseded_by),
      conflict_with: nextStatus === 'active' ? '' : existing.conflict_with,
      updated_at: nowIso,
    });
    const written = writeCardFile(paths, updated);
    upsertCardInIndex(searchDb, written);
    refreshScopeIndex(paths, searchDb, written.scope, written.project_key);

    const res = { ok: true, opId, card: written, supersededConflictId };
    saveAppliedOp(workflowDb, opId, written.id, `status_${nextStatus}`, res);
    recordAuditLine(paths.auditEventsPath, {
      event: 'card_status_changed',
      cardId: written.id,
      actor,
      fromStatus: existing.status,
      toStatus: nextStatus,
      reason: String(reason || '').slice(0, 120),
    });
    return res;
  });
}

export async function commitSaveProfile({
  paths,
  content,
  actor = 'user',
}) {
  ensureDataLayout(paths);
  return withCommitLock(paths.commitLockPath, async () => {
    if (actor === 'auto') {
      const liveConfig = loadConfig(paths.configPath);
      if (liveConfig.enabled === false) {
        return { ok: false, updated: false, skipped: 'disabled' };
      }
      if (liveConfig.writeMode === '2b') {
        return { ok: false, updated: false, skipped: 'mode_2b', suggestion: String(content || '').trim() };
      }
    }
    writeProfileMarkdown(paths, String(content || ''));
    return { ok: true, updated: true };
  });
}

export async function commitDeleteCardPermanently({
  paths,
  searchDb,
  workflowDb,
  id,
  expectedContentHash = '',
  requireExpectedHash = false,
  opId = makeOpId('delete'),
}) {
  ensureDataLayout(paths);
  return withCommitLock(paths.commitLockPath, async () => {
    const prev = getAppliedOp(workflowDb, opId);
    if (prev) return { ...prev, deduplicated: true };

    if (requireExpectedHash && !expectedContentHash) {
      const err = new Error('Conflict: expectedContentHash is required for permanent deletion');
      err.code = 'ECONFLICT';
      throw err;
    }

    const idxCard = getCardById(searchDb, id);
    const diskCard = idxCard?.file_path ? readCardFile(idxCard.file_path) : null;
    if (!idxCard && !diskCard) {
      if (expectedContentHash || requireExpectedHash) {
        const err = new Error('Conflict: memory card was already deleted');
        err.code = 'ECONFLICT';
        throw err;
      }
      return { ok: true, opId, deleted: false };
    }
    if (expectedContentHash || requireExpectedHash) {
      if (!diskCard || diskCard.content_hash !== expectedContentHash) {
        const err = new Error('Conflict: memory card changed before deletion');
        err.code = 'ECONFLICT';
        throw err;
      }
    }

    const refCard = diskCard || idxCard;
    const fp = refCard.file_path || resolveCardFilePath(paths, refCard);
    if (fp && fs.existsSync(fp)) {
      fs.unlinkSync(fp);
    }
    deleteCardFromIndex(searchDb, id);
    refreshScopeIndex(paths, searchDb, refCard.scope, refCard.project_key);

    const res = { ok: true, opId, deleted: true, id };
    saveAppliedOp(workflowDb, opId, id, 'delete', res);
    recordAuditLine(paths.auditEventsPath, { event: 'card_deleted', cardId: id, scope: refCard.scope });
    return res;
  });
}
