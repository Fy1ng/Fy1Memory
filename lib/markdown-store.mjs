import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { atomicWriteText, sha256Hex } from './lock.mjs';
import { projectPaths } from './paths.mjs';

export const VALID_SCOPES = new Set(['global', 'project']);
export const VALID_TYPES = new Set(['user', 'feedback', 'project', 'dead_end', 'reference']);
export const VALID_SOURCES = new Set(['explicit', 'auto', 'manual_ui']);
export const VALID_STATUSES = new Set(['active', 'pending_review', 'superseded', 'archived']);

export function generateCardId(now = new Date()) {
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, '0');
  const d = String(now.getDate()).padStart(2, '0');
  const rand = crypto.randomBytes(4).toString('hex');
  return `mem_${y}${m}${d}_${rand}`;
}

export function computeCardHash(card) {
  const canonical = JSON.stringify({
    scope: card.scope || 'global',
    project_key: card.project_key || '',
    type: card.type || 'project',
    source: card.source || 'explicit',
    importance: Math.max(1, Math.min(5, Math.round(Number(card.importance) || 3))),
    confidence: Number.isFinite(Number(card.confidence)) ? Math.round(Number(card.confidence) * 1000) / 1000 : 1,
    title: String(card.title || '').trim(),
    body: String(card.body || '').trim(),
    tags: Array.isArray(card.tags) ? [...card.tags].map(String).sort() : [],
    status: card.status || 'active',
    superseded_by: card.superseded_by || '',
    conflict_with: card.conflict_with || '',
  });
  return sha256Hex(canonical).slice(0, 16);
}

export function normalizeCard(raw = {}) {
  const nowIso = new Date().toISOString();
  const scope = VALID_SCOPES.has(raw.scope) ? raw.scope : 'global';
  const projectKey = scope === 'project' ? String(raw.project_key || '').trim() : '';
  if (scope === 'project' && !projectKey) {
    throw new Error('project_key is required when scope is "project"');
  }
  const type = VALID_TYPES.has(raw.type) ? raw.type : 'project';
  const source = VALID_SOURCES.has(raw.source) ? raw.source : 'explicit';
  const status = VALID_STATUSES.has(raw.status) ? raw.status : 'active';
  const title = String(raw.title || '').replace(/[\r\n]+/g, ' ').trim().slice(0, 100);
  const body = String(raw.body || '').replace(/\r\n/g, '\n').trim().slice(0, 4000);
  if (!title) throw new Error('Memory card title must not be empty');
  if (!body) throw new Error('Memory card body must not be empty');

  const tags = Array.isArray(raw.tags)
    ? [...new Set(raw.tags.map(t => String(t || '').trim().toLowerCase()).filter(Boolean))].slice(0, 12)
    : [];

  const confidenceNum = Number(raw.confidence);
  const confidence = Number.isFinite(confidenceNum)
    ? Math.max(0, Math.min(1, Math.round(confidenceNum * 1000) / 1000))
    : (source === 'auto' ? 0.8 : 1.0);

  const importanceNum = Math.round(Number(raw.importance));
  const importance = Number.isFinite(importanceNum)
    ? Math.max(1, Math.min(5, importanceNum))
    : (source === 'auto' ? 3 : 4);

  const card = {
    id: String(raw.id || '').trim() || generateCardId(),
    scope,
    project_key: projectKey,
    type,
    title,
    body,
    tags,
    source,
    status,
    confidence,
    importance,
    created_at: String(raw.created_at || nowIso),
    updated_at: String(raw.updated_at || nowIso),
    last_recalled_at: String(raw.last_recalled_at || ''),
    recall_count: Math.max(0, Math.floor(Number(raw.recall_count) || 0)),
    superseded_by: String(raw.superseded_by || ''),
    conflict_with: String(raw.conflict_with || ''),
    origin_conversation: String(raw.origin_conversation || ''),
    file_path: String(raw.file_path || ''),
  };
  card.content_hash = computeCardHash(card);
  return card;
}

function yamlValue(v) {
  if (Array.isArray(v)) return JSON.stringify(v);
  if (typeof v === 'number' || typeof v === 'boolean') return String(v);
  return JSON.stringify(String(v ?? ''));
}

export function serializeCardMarkdown(card) {
  const c = normalizeCard(card);
  const lines = [
    '---',
    `id: ${yamlValue(c.id)}`,
    `scope: ${yamlValue(c.scope)}`,
    `project_key: ${yamlValue(c.project_key)}`,
    `type: ${yamlValue(c.type)}`,
    `title: ${yamlValue(c.title)}`,
    `source: ${yamlValue(c.source)}`,
    `status: ${yamlValue(c.status)}`,
    `confidence: ${yamlValue(c.confidence)}`,
    `importance: ${yamlValue(c.importance)}`,
    `created_at: ${yamlValue(c.created_at)}`,
    `updated_at: ${yamlValue(c.updated_at)}`,
    `last_recalled_at: ${yamlValue(c.last_recalled_at)}`,
    `recall_count: ${yamlValue(c.recall_count)}`,
    `superseded_by: ${yamlValue(c.superseded_by)}`,
    `conflict_with: ${yamlValue(c.conflict_with)}`,
    `origin_conversation: ${yamlValue(c.origin_conversation)}`,
    `tags: ${yamlValue(c.tags)}`,
    '---',
    '',
    c.body,
    '',
  ];
  return lines.join('\n');
}

function parseYamlScalar(raw) {
  const s = raw.trim();
  if (!s) return '';
  if (s.startsWith('[') || s.startsWith('"') || s.startsWith('{')) {
    try { return JSON.parse(s); } catch {}
  }
  if ((s.startsWith("'") && s.endsWith("'")) && s.length >= 2) {
    return s.slice(1, -1).replace(/''/g, "'");
  }
  if (s === 'true') return true;
  if (s === 'false') return false;
  if (/^-?\d+(\.\d+)?$/.test(s)) return Number(s);
  return s;
}

export function parseCardMarkdown(text, filePath = '') {
  const norm = String(text || '').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
  const m = /^---\n([\s\S]*?)\n---\n?([\s\S]*)$/.exec(norm);
  if (!m) {
    throw new Error(`Invalid memory card frontmatter${filePath ? `: ${filePath}` : ''}`);
  }
  const fm = {};
  for (const line of m[1].split('\n')) {
    const idx = line.indexOf(':');
    if (idx <= 0) continue;
    const key = line.slice(0, idx).trim();
    const val = line.slice(idx + 1);
    if (key) fm[key] = parseYamlScalar(val);
  }
  fm.body = m[2].trim();
  if (filePath) fm.file_path = path.resolve(filePath);
  return normalizeCard(fm);
}

export function resolveCardFilePath(paths, card) {
  const safeId = String(card.id || '').replace(/[^a-zA-Z0-9_-]/g, '');
  if (!safeId) throw new Error('Invalid card id');
  if (card.scope === 'project') {
    const p = projectPaths(paths, card.project_key);
    return path.join(p.cardsDir, `${safeId}.md`);
  }
  return path.join(paths.globalCardsDir, `${safeId}.md`);
}

export function writeCardFile(paths, card) {
  const targetPath = resolveCardFilePath(paths, card);
  const full = normalizeCard({ ...card, file_path: targetPath });
  const md = serializeCardMarkdown(full);
  atomicWriteText(targetPath, md);
  return full;
}

export function readCardFile(filePath) {
  if (!fs.existsSync(filePath)) return null;
  const text = fs.readFileSync(filePath, 'utf8');
  return parseCardMarkdown(text, filePath);
}

export function scanAllCards(paths) {
  const cards = [];
  const errors = [];
  const scanDir = dir => {
    if (!fs.existsSync(dir)) return;
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const ent of entries) {
      if (!ent.isFile() || !ent.name.endsWith('.md')) continue;
      const fp = path.join(dir, ent.name);
      try {
        cards.push(readCardFile(fp));
      } catch (err) {
        errors.push({ filePath: fp, error: String(err?.message || err) });
      }
    }
  };

  scanDir(paths.globalCardsDir);
  if (fs.existsSync(paths.projectsDir)) {
    try {
      for (const ent of fs.readdirSync(paths.projectsDir, { withFileTypes: true })) {
        if (!ent.isDirectory()) continue;
        scanDir(path.join(paths.projectsDir, ent.name, 'cards'));
      }
    } catch {}
  }
  return { cards, errors };
}

export function readProfileMarkdown(paths) {
  if (!fs.existsSync(paths.globalProfilePath)) return '';
  try {
    return fs.readFileSync(paths.globalProfilePath, 'utf8').trim();
  } catch {
    return '';
  }
}

export function writeProfileMarkdown(paths, content) {
  const trimmed = String(content || '').replace(/\r\n/g, '\n').trim();
  atomicWriteText(paths.globalProfilePath, trimmed ? `${trimmed}\n` : '');
}

/**
 * Compiles compact INDEX.md for either global or a specific project scope.
 * Hard-capped on line count and byte budget so SessionStart never bloats context.
 */
export function rebuildIndexMarkdown(paths, allCards, {
  scope = 'global',
  projectKey = '',
  maxLines = 80,
  maxBytes = 4096,
} = {}) {
  const filtered = allCards
    .filter(c =>
      c.status === 'active' &&
      c.scope === scope &&
      (scope === 'global' || c.project_key === projectKey),
    )
    .sort((a, b) => {
      const srcDiff = (b.source === 'auto' ? 0 : 1) - (a.source === 'auto' ? 0 : 1);
      if (srcDiff !== 0) return srcDiff;
      if (b.importance !== a.importance) return b.importance - a.importance;
      return String(b.updated_at).localeCompare(String(a.updated_at));
    });

  const header = scope === 'global'
    ? '# Global Memory Index\n'
    : `# Project Memory Index (${projectKey})\n`;
  const lines = [header.trimEnd()];
  let usedBytes = Buffer.byteLength(lines[0], 'utf8');

  for (const c of filtered) {
    if (lines.length >= maxLines) break;
    const date = String(c.updated_at || '').slice(0, 10);
    const snippet = c.body.replace(/\s+/g, ' ').slice(0, 72);
    const line = `- [${c.type}] ${c.title} (${date}): ${snippet}`;
    const lineBytes = Buffer.byteLength(line, 'utf8') + 1;
    if (usedBytes + lineBytes > maxBytes) break;
    lines.push(line);
    usedBytes += lineBytes;
  }

  const out = `${lines.join('\n')}\n`;
  const target = scope === 'global'
    ? paths.globalIndexPath
    : projectPaths(paths, projectKey).indexPath;
  atomicWriteText(target, out);
  return { path: target, count: lines.length - 1, bytes: Buffer.byteLength(out, 'utf8') };
}
