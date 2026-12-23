import crypto from 'node:crypto';
import { commitSaveCard, commitSaveProfile, commitTransitionCardStatus } from './commit.mjs';
import { loadConfig } from './config.mjs';
import { listCards, recordAuditLine } from './db.mjs';
import { isProjectExcluded } from './extractor.mjs';
import { acquireFileLock } from './lock.mjs';
import { readProfileMarkdown } from './markdown-store.mjs';
import { getProjectRootMap } from './paths.mjs';
import { containsPromptInjection, containsRawSecret } from './redactor.mjs';

const DREAM_SYSTEM_PROMPT = `You are a memory consolidation ("Dreaming") curator for a developer's personal memory store.
Review the provided active memory cards and current resident profile, and produce a conservative, high-precision consolidation and pruning plan.

Rules:
1. Merge ONLY genuinely duplicate auto-extracted cards within the EXACT SAME scope and project_key. Never merge across different scopes or projects, and never invent facts.
2. Mark clearly outdated or contradicted auto cards as superseded (pointing to a newer card in the EXACT SAME scope and project_key).
3. Normalize vague relative dates ("yesterday", "this week", "next month") to absolute YYYY-MM-DD dates using current_date when unambiguous.
4. Actively archive ("archives") AUTO cards that are clearly stale, redundant, or low-value noise (one-off release notes, commit/merge milestones, abandoned drafts, trivial temporary debugging notes, or fragments already fully covered by an explicit/manual_ui card).
5. Respect soft budget "max_active_auto_cards": if active auto cards in a scope exceed max_active_auto_cards, prioritize merging related auto cards and archiving the lowest-importance / least-recalled / stalest auto cards to stay lean.
6. Keep resident profile_markdown ultra-concise (<= 850 chars) summarizing stable global user identity, hardware, OS, and top work habits ONLY. Leave profile_markdown empty string "" if no update is needed.
7. NEVER drop, archive, merge-retire, or alter explicit/manual_ui cards.
8. If everything is already clean, return empty arrays.

Output Schema (STRICT JSON OBJECT ONLY):
{
  "merges": [
    {
      "keep_id": "mem_...",
      "retire_ids": ["mem_..."],
      "merged_title": "...",
      "merged_body": "...",
      "reason": "..."
    }
  ],
  "supersedes": [
    {
      "old_id": "mem_...",
      "new_id": "mem_...",
      "reason": "..."
    }
  ],
  "archives": [
    {
      "id": "mem_...",
      "reason": "..."
    }
  ],
  "date_updates": [
    {
      "id": "mem_...",
      "updated_body": "...",
      "reason": "..."
    }
  ],
  "profile_markdown": ""
}`;

// Failure backoff schedule (ms): 15m -> 60m -> 4h -> 24h
const DREAM_FAILURE_BACKOFFS_MS = [
  15 * 60_000,
  60 * 60_000,
  4 * 3_600_000,
  24 * 3_600_000,
];

export function shouldTriggerAutoDream(workflowDb, config, nowMs = Date.now(), { searchDb = null } = {}) {
  if (!config?.enabled || !config?.dreaming?.enabled || config?.llm?.provider === 'off') {
    return { due: false, reason: 'disabled' };
  }
  if (searchDb) {
    try {
      const cntRow = searchDb.prepare("SELECT COUNT(*) AS cnt FROM memories WHERE status = 'active'").get();
      const activeCount = Number(cntRow?.cnt || 0);
      if (activeCount < 2) {
        return { due: false, reason: 'too_few_cards', activeCount };
      }
    } catch {}
  }
  const minHours = Number(config.dreaming.minHoursBetweenRuns || 24);
  const minConvs = Number(config.dreaming.minNewConversations || 5);

  const recentRuns = workflowDb.prepare(`
    SELECT status, started_at, finished_at, summary_json FROM dream_runs
    WHERE status != 'skipped'
    ORDER BY started_at DESC
    LIMIT 8
  `).all();

  // Check consecutive recent failures first to prevent rapid quota-burn loops
  let consecutiveFailures = 0;
  let lastFailedMs = 0;
  for (const r of recentRuns) {
    if (r.status === 'failed' || r.status === 'running') {
      consecutiveFailures++;
      const t = Date.parse(r.finished_at || r.started_at || '') || 0;
      if (t > lastFailedMs) lastFailedMs = t;
    } else if (r.status === 'completed') {
      break;
    }
  }
  if (consecutiveFailures > 0 && lastFailedMs > 0) {
    const backoff = DREAM_FAILURE_BACKOFFS_MS[Math.min(consecutiveFailures - 1, DREAM_FAILURE_BACKOFFS_MS.length - 1)];
    if (nowMs - lastFailedMs < backoff) {
      return {
        due: false,
        reason: 'failure_backoff',
        consecutiveFailures,
        retryAfterSeconds: Math.ceil((backoff - (nowMs - lastFailedMs)) / 1000),
      };
    }
  }

  // Ignore historical zero-card skipped runs that were logged as 'completed' with {"skipped":true}
  const lastCompleted = workflowDb.prepare(`
    SELECT finished_at FROM dream_runs
    WHERE status = 'completed'
      AND summary_json NOT LIKE '%"skipped":true%'
    ORDER BY finished_at DESC
    LIMIT 1
  `).get();

  const lastIso = lastCompleted?.finished_at || '1970-01-01T00:00:00.000Z';
  const lastMs = Date.parse(lastIso) || 0;
  const elapsedHours = (nowMs - lastMs) / 3_600_000;
  if (lastMs > 0 && elapsedHours < minHours) {
    return { due: false, reason: 'cooldown', elapsedHours: Math.round(elapsedHours * 10) / 10 };
  }

  const convRow = workflowDb.prepare(`
    SELECT COUNT(*) AS cnt FROM extraction_cursors
    WHERE updated_at > ?
  `).get(lastIso);
  const newConvs = Number(convRow?.cnt || 0);
  if (newConvs < minConvs) {
    return { due: false, reason: 'not_enough_conversations', newConvs, minConvs };
  }

  return { due: true, newConvs, elapsedHours: Math.round(elapsedHours * 10) / 10 };
}

function sameScopeBoundary(a, b) {
  return Boolean(a && b && a.scope === b.scope && (a.project_key || '') === (b.project_key || ''));
}

export async function runDreaming({
  paths,
  config,
  searchDb,
  workflowDb,
  embedder,
  llmClient,
  manual = false,
}) {
  if (!config?.enabled || config?.llm?.provider === 'off') {
    throw new Error('Cannot run Dreaming while plugin or LLM backend is disabled');
  }

  const dreamLock = await acquireFileLock(paths.dreamLockPath, { timeoutMs: 1500, leaseMs: 180_000 });
  const runId = `dream_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
  const startedAt = new Date().toISOString();

  workflowDb.prepare(`
    INSERT INTO dream_runs (id, started_at, status, conversations_processed, summary_json)
    VALUES (?, ?, 'running', 0, '{}')
  `).run(runId, startedAt);

  try {
    // Respect privacy.excludedProjects (matching project_key, exact repo path, AND parent directory path!)
    const projectRoots = getProjectRootMap(paths, workflowDb);
    const allActive = listCards(searchDb, { status: 'active', limit: 250 });
    const activeCards = allActive.filter(c =>
      c.scope === 'global' || !isProjectExcluded(config, projectRoots.get(c.project_key) || '', c.project_key),
    );

    if (activeCards.length < 2 && !manual) {
      const summary = { skipped: true, reason: 'too_few_cards', totalActive: activeCards.length };
      workflowDb.prepare(`
        UPDATE dream_runs SET finished_at = ?, status = 'skipped', summary_json = ?
        WHERE id = ?
      `).run(new Date().toISOString(), JSON.stringify(summary), runId);
      return { ok: true, runId, summary };
    }

    const hashById = new Map(activeCards.map(c => [c.id, c.content_hash]));
    const cardById = new Map(activeCards.map(c => [c.id, c]));
    const currentProfile = readProfileMarkdown(paths);
    const maxActiveAutoCards = Math.max(10, Number(config?.dreaming?.maxActiveAutoCards ?? 40));
    const autoCountsByScope = {};
    for (const c of activeCards) {
      if (c.source !== 'auto') continue;
      const key = c.scope === 'project' ? `project:${c.project_key}` : 'global';
      autoCountsByScope[key] = (autoCountsByScope[key] || 0) + 1;
    }

    const llmRes = await llmClient.invokeJson({
      config,
      systemPrompt: DREAM_SYSTEM_PROMPT,
      payload: {
        current_date: new Date().toISOString().slice(0, 10),
        max_active_auto_cards: maxActiveAutoCards,
        active_auto_counts_by_scope: autoCountsByScope,
        profile_markdown: currentProfile,
        active_cards: activeCards.map(c => ({
          id: c.id,
          scope: c.scope,
          project_key: c.project_key,
          type: c.type,
          source: c.source,
          importance: c.importance,
          recall_count: c.recall_count,
          title: c.title,
          body: c.body,
          updated_at: c.updated_at,
        })),
      },
      kind: 'dream',
    });

    const plan = llmRes.json || {};
    let liveConfig = loadConfig(paths.configPath);
    const applied = {
      mode: liveConfig.writeMode,
      abortedDisabled: false,
      merges: [],
      supersedes: [],
      archives: [],
      dateUpdates: [],
      pendingCandidates: [],
      advisorySuggestions: [],
      skippedConflicts: [],
      skippedCrossScope: [],
      profileUpdated: false,
      profileSuggestion: '',
    };
    const retiredOrMutatedIds = new Set();

    const refreshLiveGate = () => {
      liveConfig = loadConfig(paths.configPath);
      applied.mode = liveConfig.writeMode;
      if (liveConfig.enabled === false) {
        applied.abortedDisabled = true;
        return null;
      }
      return liveConfig;
    };

    // 1. Merges
    for (const m of (Array.isArray(plan.merges) ? plan.merges : [])) {
      const curCfg = refreshLiveGate();
      if (!curCfg) break;

      const keep = cardById.get(m.keep_id);
      const rawRetire = Array.isArray(m.retire_ids)
        ? m.retire_ids.filter(id => id !== m.keep_id && cardById.has(id))
        : [];
      if (!keep || rawRetire.length === 0) continue;
      if (containsRawSecret(m.merged_body) || containsPromptInjection(m.merged_body)) continue;

      // Strict atomic scope check: if ANY participant crosses scope/project boundaries, reject the ENTIRE merge group
      const hasCrossScope = rawRetire.some(rid => !sameScopeBoundary(keep, cardById.get(rid)));
      if (hasCrossScope) {
        applied.skippedCrossScope.push({ keepId: keep.id, retireIds: rawRetire });
        continue;
      }

      const safeRetireIds = rawRetire.filter(rid => cardById.get(rid).source === 'auto');
      if (safeRetireIds.length === 0) continue;

      const vec = (m.merged_title && m.merged_body && embedder?.isReady())
        ? await embedder.embedPassage(`${m.merged_title}\n${m.merged_body}`)
        : undefined;

      // Re-check live config AFTER async embedding
      const afterEmbCfg = refreshLiveGate();
      if (!afterEmbCfg) break;

      if (afterEmbCfg.writeMode === '2b') {
        // Under Mode 2B: NEVER modify or supersede existing active cards — emit standalone pending candidate only
        if (m.merged_title && m.merged_body) {
          try {
            const cand = await commitSaveCard({
              paths,
              searchDb,
              workflowDb,
              opId: `${runId}_2b_merge_${keep.id}`,
              embedding: vec,
              embeddingModel: vec ? embedder.modelSignature : undefined,
              payload: {
                scope: keep.scope,
                project_key: keep.project_key,
                type: keep.type,
                title: String(m.merged_title).slice(0, 80),
                body: String(m.merged_body).slice(0, 1200),
                tags: keep.tags,
                source: 'auto',
                status: 'pending_review',
                conflict_with: keep.id,
                importance: keep.importance,
              },
            });
            applied.pendingCandidates.push({ candidateId: cand.card.id, targetId: keep.id, kind: 'merge' });
          } catch (err) {
            if (err?.code === 'EDISABLED') { applied.abortedDisabled = true; break; }
            if (['ECONFLICT', 'EPROTECTED', 'EMODE2B'].includes(err?.code)) {
              applied.skippedConflicts.push(keep.id);
            }
          }
        }
        continue;
      }

      try {
        let keepHeldForReview = false;
        if (keep.source === 'auto' && m.merged_title && m.merged_body) {
          const keepRes = await commitSaveCard({
            paths,
            searchDb,
            workflowDb,
            opId: `${runId}_merge_keep_${keep.id}`,
            expectedContentHash: hashById.get(keep.id),
            embedding: vec,
            embeddingModel: vec ? embedder.modelSignature : undefined,
            payload: {
              ...keep,
              title: String(m.merged_title).slice(0, 80),
              body: String(m.merged_body).slice(0, 1200),
            },
          });
          if (keepRes?.heldFor2bReview || keepRes?.routedToConflictReview) {
            keepHeldForReview = true;
            applied.pendingCandidates.push({ candidateId: keepRes.card.id, targetId: keep.id, kind: 'merge' });
          }
        }
        if (keepHeldForReview) continue;

        const actuallyRetired = [];
        for (const rid of safeRetireIds) {
          try {
            await commitTransitionCardStatus({
              paths,
              searchDb,
              workflowDb,
              id: rid,
              nextStatus: 'superseded',
              supersededBy: keep.id,
              actor: 'auto',
              reason: `Dreaming merge: ${String(m.reason || '').slice(0, 80)}`,
              opId: `${runId}_merge_retire_${rid}`,
              expectedContentHash: hashById.get(rid),
            });
            actuallyRetired.push(rid);
          } catch (err) {
            if (err?.code === 'EDISABLED') { applied.abortedDisabled = true; break; }
            if (['ECONFLICT', 'EPROTECTED', 'EMODE2B'].includes(err?.code)) {
              applied.skippedConflicts.push(rid);
            }
          }
        }
        if (actuallyRetired.length > 0) {
          for (const rid of actuallyRetired) retiredOrMutatedIds.add(rid);
          retiredOrMutatedIds.add(keep.id);
          applied.merges.push({ keepId: keep.id, retiredIds: actuallyRetired, reason: m.reason || '' });
        }
        if (applied.abortedDisabled) break;
      } catch (err) {
        if (err?.code === 'EDISABLED') { applied.abortedDisabled = true; break; }
        if (['ECONFLICT', 'EPROTECTED', 'EMODE2B'].includes(err?.code)) {
          applied.skippedConflicts.push(keep.id);
        }
      }
    }

    // 2. Supersedes (strict same-scope + advisory only in Mode 2B + auto-actor protection inside lock)
    if (!applied.abortedDisabled) {
      for (const s of (Array.isArray(plan.supersedes) ? plan.supersedes : [])) {
        const curCfg = refreshLiveGate();
        if (!curCfg) break;

        const oldCard = cardById.get(s.old_id);
        const newCard = cardById.get(s.new_id);
        if (!oldCard || !newCard || oldCard.id === newCard.id) continue;
        if (!sameScopeBoundary(oldCard, newCard)) {
          applied.skippedCrossScope.push({ oldId: oldCard.id, newId: newCard.id });
          continue;
        }
        if (oldCard.source !== 'auto') continue;
        if (curCfg.writeMode === '2b') {
          applied.advisorySuggestions.push({ oldId: oldCard.id, newId: newCard.id, kind: 'supersede_suggestion', reason: s.reason || '' });
          continue;
        }
        try {
          await commitTransitionCardStatus({
            paths,
            searchDb,
            workflowDb,
            id: oldCard.id,
            nextStatus: 'superseded',
            supersededBy: newCard.id,
            actor: 'auto',
            reason: `Dreaming supersede: ${String(s.reason || '').slice(0, 80)}`,
            opId: `${runId}_sup_${oldCard.id}`,
            expectedContentHash: hashById.get(oldCard.id),
          });
          retiredOrMutatedIds.add(oldCard.id);
          applied.supersedes.push({ oldId: oldCard.id, newId: newCard.id, reason: s.reason || '' });
        } catch (err) {
          if (err?.code === 'EDISABLED') { applied.abortedDisabled = true; break; }
          if (['ECONFLICT', 'EPROTECTED', 'EMODE2B'].includes(err?.code)) {
            applied.skippedConflicts.push(oldCard.id);
          }
        }
      }
    }

    // 2.5 Active pruning (soft-archive stale / noisy auto cards ONLY — never touches explicit/manual_ui!)
    if (!applied.abortedDisabled) {
      for (const a of (Array.isArray(plan.archives) ? plan.archives : [])) {
        const curCfg = refreshLiveGate();
        if (!curCfg) break;

        const target = cardById.get(a.id);
        if (!target || retiredOrMutatedIds.has(target.id)) continue;
        if (target.source !== 'auto') continue;
        if (curCfg.writeMode === '2b') {
          applied.advisorySuggestions.push({ id: target.id, kind: 'archive_suggestion', reason: a.reason || '' });
          continue;
        }
        try {
          await commitTransitionCardStatus({
            paths,
            searchDb,
            workflowDb,
            id: target.id,
            nextStatus: 'archived',
            actor: 'auto',
            reason: `Dreaming prune: ${String(a.reason || '').slice(0, 80)}`,
            opId: `${runId}_archive_${target.id}`,
            expectedContentHash: hashById.get(target.id),
          });
          retiredOrMutatedIds.add(target.id);
          applied.archives.push({ id: target.id, reason: a.reason || '' });
        } catch (err) {
          if (err?.code === 'EDISABLED') { applied.abortedDisabled = true; break; }
          if (['ECONFLICT', 'EPROTECTED', 'EMODE2B'].includes(err?.code)) {
            applied.skippedConflicts.push(target.id);
          }
        }
      }
    }

    // 3. Date normalizations
    if (!applied.abortedDisabled) {
      for (const u of (Array.isArray(plan.date_updates) ? plan.date_updates : [])) {
        const curCfg = refreshLiveGate();
        if (!curCfg) break;

        const target = cardById.get(u.id);
        if (!target || target.source !== 'auto' || !u.updated_body) continue;
        if (containsRawSecret(u.updated_body) || containsPromptInjection(u.updated_body)) continue;
        try {
          const vec = embedder?.isReady()
            ? await embedder.embedPassage(`${target.title}\n${u.updated_body}`)
            : undefined;
          const afterEmbCfg = refreshLiveGate();
          if (!afterEmbCfg) break;

          if (afterEmbCfg.writeMode === '2b') {
            const cand = await commitSaveCard({
              paths,
              searchDb,
              workflowDb,
              opId: `${runId}_2b_date_${target.id}`,
              embedding: vec,
              embeddingModel: vec ? embedder.modelSignature : undefined,
              payload: {
                scope: target.scope,
                project_key: target.project_key,
                type: target.type,
                title: target.title,
                body: String(u.updated_body).slice(0, 1200),
                tags: target.tags,
                source: 'auto',
                status: 'pending_review',
                conflict_with: target.id,
                importance: target.importance,
              },
            });
            applied.pendingCandidates.push({ candidateId: cand.card.id, targetId: target.id, kind: 'date_update' });
          } else {
            const updRes = await commitSaveCard({
              paths,
              searchDb,
              workflowDb,
              opId: `${runId}_date_${target.id}`,
              expectedContentHash: hashById.get(target.id),
              embedding: vec,
              embeddingModel: vec ? embedder.modelSignature : undefined,
              payload: {
                ...target,
                body: String(u.updated_body).slice(0, 1200),
              },
            });
            if (updRes?.heldFor2bReview || updRes?.routedToConflictReview) {
              applied.pendingCandidates.push({ candidateId: updRes.card.id, targetId: target.id, kind: 'date_update' });
            } else {
              applied.dateUpdates.push({ id: target.id, reason: u.reason || '' });
            }
          }
        } catch (err) {
          if (err?.code === 'EDISABLED') { applied.abortedDisabled = true; break; }
          if (['ECONFLICT', 'EPROTECTED', 'EMODE2B'].includes(err?.code)) {
            applied.skippedConflicts.push(target.id);
          }
        }
      }
    }

    // 4. Optional resident profile update (enforced inside commit.lock against enabled + Mode 2B!)
    const nextProfile = typeof plan.profile_markdown === 'string' ? plan.profile_markdown.trim() : '';
    if (
      !applied.abortedDisabled &&
      nextProfile &&
      nextProfile.length <= 1000 &&
      nextProfile !== currentProfile &&
      !containsRawSecret(nextProfile) &&
      !containsPromptInjection(nextProfile)
    ) {
      const profRes = await commitSaveProfile({ paths, content: nextProfile, actor: 'auto' });
      if (profRes.updated) {
        applied.profileUpdated = true;
      } else if (profRes.skipped === 'mode_2b') {
        applied.profileSuggestion = nextProfile;
      } else if (profRes.skipped === 'disabled') {
        applied.abortedDisabled = true;
      }
    }

    const finishedAt = new Date().toISOString();
    const summary = {
      model: llmRes.model,
      manual,
      writeMode: applied.mode,
      abortedDisabled: applied.abortedDisabled,
      totalActiveReviewed: activeCards.length,
      mergesCount: applied.merges.length,
      supersedesCount: applied.supersedes.length,
      archivesCount: applied.archives.length,
      dateUpdatesCount: applied.dateUpdates.length,
      pendingCandidatesCount: applied.pendingCandidates.length,
      advisorySuggestionsCount: applied.advisorySuggestions.length,
      skippedConflictsCount: applied.skippedConflicts.length,
      skippedCrossScopeCount: applied.skippedCrossScope.length,
      profileUpdated: applied.profileUpdated,
      details: applied,
    };

    workflowDb.prepare(`
      UPDATE dream_runs
      SET finished_at = ?, status = 'completed', conversations_processed = ?, summary_json = ?
      WHERE id = ?
    `).run(finishedAt, activeCards.length, JSON.stringify(summary), runId);

    recordAuditLine(paths.auditDreamPath, { runId, ...summary });
    return { ok: true, runId, summary };
  } catch (err) {
    workflowDb.prepare(`
      UPDATE dream_runs SET finished_at = ?, status = 'failed', summary_json = ?
      WHERE id = ?
    `).run(new Date().toISOString(), JSON.stringify({ error: String(err?.message || err).slice(0, 300) }), runId);
    throw err;
  } finally {
    dreamLock.release();
  }
}
