import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const PLUGIN_ID = 'fy1-memory';

export function pluginRootDir(fromUrl = import.meta.url) {
  return path.resolve(path.dirname(fileURLToPath(fromUrl)), '..');
}

export function expandHome(value, home = os.homedir()) {
  if (!value || typeof value !== 'string') return '';
  if (value === '~') return home;
  if (value.startsWith('~/') || value.startsWith('~\\')) {
    return path.join(home, value.slice(2));
  }
  return value;
}

export function fileUriToPath(uri) {
  if (!uri || typeof uri !== 'string') return '';
  const trimmed = uri.trim();
  if (!trimmed.startsWith('file://')) return trimmed;
  try {
    return fileURLToPath(trimmed);
  } catch {
    const stripped = trimmed.replace(/^file:\/\//i, '');
    if (/^\/[A-Za-z]:/.test(stripped)) return decodeURIComponent(stripped.slice(1));
    return decodeURIComponent(stripped);
  }
}

/**
 * Single canonical data directory shared by Antigravity Desktop App,
 * Antigravity CLI, Sidecar, Hooks, and MCP server.
 * Never depends on product-specific PLUGIN_DATA divergence.
 */
export function canonicalDataRoot(env = process.env, home = os.homedir()) {
  const override = String(env.FY1_MEMORY_DATA_DIR || '').trim();
  if (override) return path.resolve(expandHome(override, home));
  return path.join(home, '.gemini', 'antigravity', 'plugin_data', PLUGIN_ID);
}

export function layoutPaths(dataDir = canonicalDataRoot(), customMemoryRoot = '') {
  const root = path.resolve(dataDir);
  const memoryRoot = customMemoryRoot && String(customMemoryRoot).trim()
    ? path.resolve(expandHome(String(customMemoryRoot).trim()))
    : path.join(root, 'memory');

  return {
    dataDir: root,
    memoryRoot,
    globalDir: path.join(memoryRoot, 'global'),
    globalCardsDir: path.join(memoryRoot, 'global', 'cards'),
    globalProfilePath: path.join(memoryRoot, 'global', 'profile.md'),
    globalIndexPath: path.join(memoryRoot, 'global', 'INDEX.md'),
    projectsDir: path.join(memoryRoot, 'projects'),
    indexDir: path.join(root, 'index'),
    indexDbPath: path.join(root, 'index', 'search-index.sqlite'),
    stateDir: path.join(root, 'state'),
    workflowDbPath: path.join(root, 'state', 'workflow.sqlite'),
    commitLockPath: path.join(root, 'state', 'commit.lock'),
    dreamLockPath: path.join(root, 'state', 'dream.lock'),
    modelsDir: path.join(root, 'models'),
    auditDir: path.join(root, 'audit'),
    auditEventsPath: path.join(root, 'audit', 'events.jsonl'),
    auditDreamPath: path.join(root, 'audit', 'dream-history.jsonl'),
    configPath: path.join(root, 'config.json'),
    secretsPath: path.join(root, 'secrets.json'),
    runtimePath: path.join(root, 'runtime.json'),
    workerCwd: path.join(root, 'worker-cwd'),
    acpGeminiDir: path.join(root, 'acp-gemini-dir'),
  };
}

export function ensureDataLayout(paths) {
  for (const dir of [
    paths.dataDir,
    paths.memoryRoot,
    paths.globalDir,
    paths.globalCardsDir,
    paths.projectsDir,
    paths.indexDir,
    paths.stateDir,
    paths.modelsDir,
    paths.auditDir,
    paths.workerCwd,
    paths.acpGeminiDir,
  ]) {
    fs.mkdirSync(dir, { recursive: true });
  }
}

export function projectPaths(paths, projectKey) {
  if (!projectKey || !/^[a-z0-9._-]+$/i.test(projectKey)) {
    throw new Error(`Invalid projectKey: ${projectKey}`);
  }
  const dir = path.join(paths.projectsDir, projectKey);
  return {
    dir,
    cardsDir: path.join(dir, 'cards'),
    indexPath: path.join(dir, 'INDEX.md'),
    metaPath: path.join(dir, 'project.json'),
  };
}

export function normalizePathForCompare(p, home = os.homedir()) {
  const raw = fileUriToPath(p);
  if (!raw || !raw.trim()) return '';
  let resolved = path.resolve(expandHome(raw.trim(), home));
  try {
    resolved = fs.realpathSync.native(resolved);
  } catch {}
  const slash = resolved.replace(/\\/g, '/').replace(/\/+$/, '');
  return process.platform === 'win32' ? slash.toLowerCase() : slash;
}

export function recordProjectRoot(paths, projectKey, rootPath, displayName = '') {
  if (!paths || !projectKey || !rootPath) return false;
  try {
    const p = projectPaths(paths, projectKey);
    const resolved = path.resolve(expandHome(fileUriToPath(rootPath)));
    fs.mkdirSync(p.dir, { recursive: true });
    const tmp = `${p.metaPath}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(
      tmp,
      `${JSON.stringify({
        projectKey,
        rootPath: resolved,
        displayName: displayName || path.basename(resolved),
        updatedAt: new Date().toISOString(),
      }, null, 2)}\n`,
      'utf8',
    );
    fs.renameSync(tmp, p.metaPath);
    return true;
  } catch {
    return false;
  }
}

export function getProjectRootMap(paths, workflowDb = null) {
  const map = new Map();
  if (workflowDb) {
    try {
      const rows = workflowDb.prepare(
        "SELECT project_key, workspace_path FROM extraction_queue WHERE project_key != '' AND workspace_path != '' ORDER BY updated_at DESC",
      ).all();
      for (const r of rows) {
        if (!map.has(r.project_key)) map.set(r.project_key, r.workspace_path);
      }
    } catch {}
  }
  if (paths?.projectsDir && fs.existsSync(paths.projectsDir)) {
    try {
      for (const ent of fs.readdirSync(paths.projectsDir, { withFileTypes: true })) {
        if (!ent.isDirectory() || !/^[a-z0-9._-]+$/i.test(ent.name)) continue;
        const metaPath = path.join(paths.projectsDir, ent.name, 'project.json');
        if (!fs.existsSync(metaPath)) continue;
        try {
          const parsed = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
          if (parsed?.rootPath) map.set(ent.name, parsed.rootPath);
        } catch {}
      }
    } catch {}
  }
  return map;
}

function normalizeForHash(p) {
  let resolved = path.resolve(p);
  try {
    resolved = fs.realpathSync.native(resolved);
  } catch {
    // Keep resolved path when target does not exist yet
  }
  const slash = resolved.replace(/\\/g, '/').replace(/\/+$/, '');
  return process.platform === 'win32' ? slash.toLowerCase() : slash;
}

export function isInternalPluginAutomationPath(targetPath, home = os.homedir()) {
  const raw = fileUriToPath(targetPath);
  if (!raw || !raw.trim()) return false;
  const resolved = path.resolve(expandHome(raw.trim(), home));
  const norm = normalizeForHash(resolved);
  if (!norm) return false;
  if (norm.includes('/.gemini/config/plugins/') || norm.endsWith('/.gemini/config/plugins')) return true;
  if (norm.includes('/.gemini/antigravity/plugin_data/') || norm.endsWith('/.gemini/antigravity/plugin_data')) return true;
  if (norm.includes('/.gemini/antigravity-cli/plugin_data/') || norm.endsWith('/.gemini/antigravity-cli/plugin_data')) return true;
  if (norm.includes('/plugin_data/fy1-memory')) return true;
  if (norm.includes('/.gemini/') && norm.endsWith('/worker-cwd')) return true;
  return false;
}

export function isPluginAutomationEvent(event, home = os.homedir()) {
  if (!event || typeof event !== 'object') return false;
  const wsList = Array.isArray(event.workspacePaths) ? event.workspacePaths.filter(Boolean) : [];
  if (wsList.length > 0) {
    // Only skip if EVERY workspace path is an internal plugin automation path
    return wsList.every(p => isInternalPluginAutomationPath(p, home));
  }
  if (event.cwd) {
    return isInternalPluginAutomationPath(event.cwd, home);
  }
  return false;
}

function isDisallowedProjectRoot(resolvedPath, home = os.homedir()) {
  const norm = normalizeForHash(resolvedPath);
  const homeNorm = normalizeForHash(home);
  if (!norm || norm === homeNorm) return true;
  if (/^[a-z]:$/.test(norm) || norm === '/') return true;
  if (norm.includes('/.gemini/antigravity/brain/')) return true;
  if (isInternalPluginAutomationPath(resolvedPath, home)) return true;
  return false;
}

/**
 * Walks upward to find the Git common root so sibling worktrees and subdirectories
 * of the same repository share one canonical project_key.
 */
export function resolveGitCommonRoot(startPath) {
  let cur = path.resolve(startPath);
  if (fs.existsSync(cur)) {
    try {
      if (fs.statSync(cur).isFile()) cur = path.dirname(cur);
    } catch {}
  }

  for (let depth = 0; depth < 32; depth++) {
    const dotGit = path.join(cur, '.git');
    if (fs.existsSync(dotGit)) {
      try {
        const st = fs.statSync(dotGit);
        if (st.isDirectory()) {
          return cur;
        }
        if (st.isFile()) {
          const content = fs.readFileSync(dotGit, 'utf8').trim();
          const m = /^gitdir:\s*(.+)$/im.exec(content);
          if (m) {
            const gitDir = path.resolve(cur, m[1].trim());
            // Worktree gitdir looks like <common-git-dir>/worktrees/<name>
            const commondirFile = path.join(gitDir, 'commondir');
            if (fs.existsSync(commondirFile)) {
              const relCommon = fs.readFileSync(commondirFile, 'utf8').trim();
              const commonGitDir = path.resolve(gitDir, relCommon);
              if (path.basename(commonGitDir).toLowerCase() === '.git') {
                return path.dirname(commonGitDir);
              }
              return commonGitDir;
            }
            if (path.basename(gitDir).toLowerCase() === '.git') {
              return path.dirname(gitDir);
            }
            return gitDir;
          }
        }
      } catch {
        return cur;
      }
    }
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return null;
}

function slugifyName(name) {
  const cleaned = String(name || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32);
  return cleaned || 'project';
}

/**
 * Returns { projectKey, rootPath, displayName } or null if workspacePath
 * cannot be unambiguously attributed to a valid project workspace.
 */
export function resolveProjectIdentity(workspacePath, { home = os.homedir() } = {}) {
  const raw = fileUriToPath(workspacePath);
  if (!raw || !raw.trim()) return null;
  const resolved = path.resolve(expandHome(raw.trim(), home));
  if (isDisallowedProjectRoot(resolved, home)) return null;

  const gitRoot = resolveGitCommonRoot(resolved);
  const canonicalRoot = gitRoot || resolved;
  if (isDisallowedProjectRoot(canonicalRoot, home)) return null;

  const norm = normalizeForHash(canonicalRoot);
  const hash = crypto.createHash('sha256').update(norm).digest('hex').slice(0, 8);
  const displayName = path.basename(canonicalRoot) || 'project';
  const slug = slugifyName(displayName);
  return {
    projectKey: `${slug}-${hash}`,
    rootPath: canonicalRoot,
    displayName,
    normalizedRoot: norm,
  };
}

export function resolveWorkspaceFromEvent(event) {
  const list = Array.isArray(event?.workspacePaths) ? event.workspacePaths : [];
  for (const item of list) {
    const id = resolveProjectIdentity(item);
    if (id) return id;
  }
  if (event?.cwd) {
    const id = resolveProjectIdentity(event.cwd);
    if (id) return id;
  }
  return null;
}
