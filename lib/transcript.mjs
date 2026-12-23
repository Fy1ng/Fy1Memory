import fs from 'node:fs';
import path from 'node:path';

/**
 * Strips host metadata wrappers and our own injected memory tags from USER_INPUT
 * so background extraction NEVER forms a self-reinforcing memory feedback loop.
 */
export function extractCleanUserText(rawContent) {
  let text = String(rawContent || '');
  text = text.replace(/<fy1_memory_(?:index|recall)\b[\s\S]*?<\/fy1_memory_(?:index|recall)>/gi, '');
  text = text.replace(/<SYSTEM_MESSAGE>[\s\S]*?<\/SYSTEM_MESSAGE>/gi, '');
  text = text.replace(/<CONTEXT_SUMMARY>[\s\S]*?<\/CONTEXT_SUMMARY>/gi, '');
  text = text.replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/gi, '');

  const reqMatches = [...text.matchAll(/<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/gi)];
  if (reqMatches.length > 0) {
    text = reqMatches.map(m => m[1].trim()).filter(Boolean).join('\n\n');
  }
  return text.replace(/\r\n/g, '\n').trim();
}

export function extractCleanAssistantText(rawContent) {
  let text = String(rawContent || '');
  text = text.replace(/<fy1_memory_(?:index|recall)\b[\s\S]*?<\/fy1_memory_(?:index|recall)>/gi, '');
  // Strip fenced code blocks from assistant replies so changelog diffs/code dumps never pollute extraction
  text = text.replace(/```[\s\S]*?```/g, '[code omitted]');
  text = text.replace(/\r\n/g, '\n').replace(/\n{3,}/g, '\n\n');
  return text.trim();
}

function readSpecificLines(filePath, lineIndexesSet) {
  const map = new Map();
  if (!filePath || !lineIndexesSet.size || !fs.existsSync(filePath)) return map;
  try {
    const raw = fs.readFileSync(filePath, 'utf8');
    const lines = raw.split(/\r?\n/);
    for (const idx of lineIndexesSet) {
      if (idx >= 0 && idx < lines.length && lines[idx].trim()) {
        try {
          map.set(idx, JSON.parse(lines[idx]));
        } catch {}
      }
    }
  } catch {}
  return map;
}

/**
 * Positive-allowlist chronological batch reader for Antigravity transcript.jsonl.
 * - Keeps ONLY status === 'DONE' records of type 'USER_INPUT' or final 'PLANNER_RESPONSE' (without tool_calls).
 * - Batches chronologically oldest -> newest up to maxTotalChars and reports exact `processedMaxStep`
 *   plus `hasMore`, ensuring long sessions NEVER silently skip unprocessed turns.
 */
export function readTranscriptDelta(transcriptPath, {
  afterStepIndex = -1,
  maxStepIndex = Infinity,
  maxCharsPerMessage = 2500,
  maxCharsPerUserMessage = null,
  maxCharsPerAssistantMessage = null,
  maxTotalChars = 12000,
  maxMessages = 60,
} = {}) {
  if (!transcriptPath || !fs.existsSync(transcriptPath)) {
    return {
      messages: [],
      processedMaxStep: afterStepIndex,
      maxSeenStep: afterStepIndex,
      hasMore: false,
      userCount: 0,
      assistantCount: 0,
    };
  }

  const raw = fs.readFileSync(transcriptPath, 'utf8');
  const lines = raw.split(/\r?\n/);
  const fullPath = path.join(path.dirname(transcriptPath), 'transcript_full.jsonl');

  const kept = [];
  const truncatedLineNums = new Set();
  let maxSeenStep = afterStepIndex;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line) continue;
    let obj;
    try { obj = JSON.parse(line); } catch { continue; }

    const stepIdx = Number(obj.step_index);
    if (!Number.isInteger(stepIdx) || stepIdx <= afterStepIndex || stepIdx > maxStepIndex) {
      continue;
    }
    if (obj.status !== 'DONE') continue;

    if (stepIdx > maxSeenStep) maxSeenStep = stepIdx;

    if (obj.type === 'USER_INPUT' && obj.source === 'USER_EXPLICIT') {
      kept.push({ lineNum: i, role: 'user', obj });
      if (Array.isArray(obj.truncated_fields) && obj.truncated_fields.includes('content')) {
        truncatedLineNums.add(i);
      }
    } else if (obj.type === 'PLANNER_RESPONSE' && obj.source === 'MODEL') {
      const hasTools = Array.isArray(obj.tool_calls) && obj.tool_calls.length > 0;
      const content = String(obj.content || '').trim();
      if (!hasTools && content.length > 0) {
        kept.push({ lineNum: i, role: 'assistant', obj });
        if (Array.isArray(obj.truncated_fields) && obj.truncated_fields.includes('content')) {
          truncatedLineNums.add(i);
        }
      }
    }
  }

  const fullRecords = readSpecificLines(fullPath, truncatedLineNums);
  const cleanedAll = [];

  for (const item of kept) {
    const rec = fullRecords.get(item.lineNum) || item.obj;
    const cleaned = item.role === 'user'
      ? extractCleanUserText(rec.content)
      : extractCleanAssistantText(rec.content);
    if (!cleaned) continue;
    if (item.role === 'user' && cleaned.startsWith('/')) continue;

    const charCap = item.role === 'assistant'
      ? Math.max(80, Number(maxCharsPerAssistantMessage ?? maxCharsPerMessage))
      : Math.max(200, Number(maxCharsPerUserMessage ?? maxCharsPerMessage));
    const clipped = cleaned.length > charCap
      ? `${cleaned.slice(0, charCap)}...[truncated]`
      : cleaned;

    cleanedAll.push({
      step_index: Number(rec.step_index),
      role: item.role,
      created_at: String(rec.created_at || ''),
      text: clipped,
    });
  }

  // Chronological oldest -> newest batching with serialized JSON overhead accounting
  // and atomic (user + assistant) turn grouping so assistant replies are never orphaned.
  const msgSerializedCost = m => JSON.stringify({ role: m.role, text: m.text }).length + 2;
  const batch = [];
  let usedChars = 0;
  let hasMore = false;
  let i = 0;
  while (i < cleanedAll.length) {
    const m = cleanedAll[i];
    const next = cleanedAll[i + 1];
    const isTurnPair = m.role === 'user' && next && next.role === 'assistant';
    const pairCost = isTurnPair ? msgSerializedCost(m) + msgSerializedCost(next) : msgSerializedCost(m);
    const pairCount = isTurnPair ? 2 : 1;

    if (batch.length > 0 && (usedChars + pairCost > maxTotalChars || batch.length + pairCount > maxMessages)) {
      hasMore = true;
      break;
    }

    if (isTurnPair) {
      // Even as first pair in batch, include both user and assistant if within budget (or alone)
      if (batch.length === 0 && pairCost > maxTotalChars) {
        batch.push(m);
        usedChars += msgSerializedCost(m);
        i += 1;
        if (i < cleanedAll.length) hasMore = true;
        break;
      }
      batch.push(m, next);
      usedChars += pairCost;
      i += 2;
    } else {
      batch.push(m);
      usedChars += msgSerializedCost(m);
      i += 1;
    }
  }
  if (i < cleanedAll.length) hasMore = true;

  let userCount = 0;
  let assistantCount = 0;
  for (const m of batch) {
    if (m.role === 'user') userCount++;
    else assistantCount++;
  }

  const processedMaxStep = hasMore
    ? batch[batch.length - 1].step_index
    : maxSeenStep;

  return {
    messages: batch,
    processedMaxStep,
    maxSeenStep,
    hasMore,
    userCount,
    assistantCount,
  };
}

export function getTranscriptLatestDoneStep(transcriptPath) {
  if (!transcriptPath || !fs.existsSync(transcriptPath)) return -1;
  try {
    const raw = fs.readFileSync(transcriptPath, 'utf8');
    const lines = raw.split(/\r?\n/);
    for (let i = lines.length - 1; i >= 0; i--) {
      const line = lines[i].trim();
      if (!line) continue;
      try {
        const obj = JSON.parse(line);
        if (obj.status === 'DONE' && Number.isInteger(obj.step_index)) {
          return obj.step_index;
        }
      } catch {}
    }
  } catch {}
  return -1;
}

/**
 * Lightweight scan used on Stop hook / enqueue to:
 * 1. Count substantive unprocessed user turns since `afterStepIndex` (for turn throttling / debounce).
 * 2. On first encounter (`afterStepIndex < 0`) of a huge existing historical transcript, compute a
 *    `seedCursorStep` pointing right before the last `initialTailTurns` user turns so we NEVER
 *    archaeologically mine a 4,000-step old conversation into 10 spam chunks.
 */
export function inspectTranscriptForEnqueue(transcriptPath, {
  afterStepIndex = -1,
  initialTailTurns = 6,
} = {}) {
  if (!transcriptPath || !fs.existsSync(transcriptPath)) {
    return { latestDoneStep: -1, unprocessedUserTurns: 0, seedCursorStep: -1 };
  }
  try {
    const raw = fs.readFileSync(transcriptPath, 'utf8');
    const lines = raw.split(/\r?\n/);
    let latestDoneStep = -1;
    const userSteps = [];
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i].trim();
      if (!line) continue;
      let obj;
      try { obj = JSON.parse(line); } catch { continue; }
      if (obj.status !== 'DONE') continue;
      const stepIdx = Number(obj.step_index);
      if (!Number.isInteger(stepIdx)) continue;
      if (stepIdx > latestDoneStep) latestDoneStep = stepIdx;
      if (stepIdx <= afterStepIndex) continue;
      if (obj.type === 'USER_INPUT' && obj.source === 'USER_EXPLICIT') {
        const cleaned = extractCleanUserText(obj.content);
        if (cleaned && !cleaned.startsWith('/')) {
          userSteps.push(stepIdx);
        }
      }
    }
    const tailLimit = Math.max(1, Number(initialTailTurns) || 6);
    let seedCursorStep = -1;
    if (afterStepIndex < 0 && userSteps.length > tailLimit) {
      const firstKeptStep = userSteps[userSteps.length - tailLimit];
      seedCursorStep = Math.max(0, firstKeptStep - 1);
    }
    const effectiveTurns = seedCursorStep >= 0 ? tailLimit : userSteps.length;
    return {
      latestDoneStep,
      unprocessedUserTurns: effectiveTurns,
      totalNewUserTurns: userSteps.length,
      seedCursorStep,
    };
  } catch {
    return { latestDoneStep: -1, unprocessedUserTurns: 0, seedCursorStep: -1 };
  }
}
