import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

function sleepSync(ms) {
  if (ms <= 0) return;
  const arr = new Int32Array(new SharedArrayBuffer(4));
  Atomics.wait(arr, 0, 0, ms);
}

function sleepAsync(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function isTransientFsError(err) {
  const code = err?.code;
  return code === 'EPERM' || code === 'EBUSY' || code === 'EACCES' || code === 'ENOTEMPTY';
}

export function atomicWriteText(targetPath, text, { maxRetries = 6 } = {}) {
  const dir = path.dirname(targetPath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = `${targetPath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(tmpPath, text, 'utf8');
  let lastErr = null;
  for (let attempt = 0; attempt < maxRetries; attempt++) {
    try {
      fs.renameSync(tmpPath, targetPath);
      return;
    } catch (err) {
      lastErr = err;
      if (!isTransientFsError(err) || attempt === maxRetries - 1) break;
      sleepSync(15 * (attempt + 1));
    }
  }
  try { fs.unlinkSync(tmpPath); } catch {}
  throw lastErr;
}

export function atomicWriteJson(targetPath, data) {
  atomicWriteText(targetPath, `${JSON.stringify(data, null, 2)}\n`);
}

export function readJsonFile(filePath, fallback = null) {
  try {
    if (!fs.existsSync(filePath)) return fallback;
    const raw = fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/, '');
    return raw.trim() ? JSON.parse(raw) : fallback;
  } catch {
    return fallback;
  }
}

export function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

function tryReclaimStaleLock(lockPath, leaseMs) {
  try {
    const raw = fs.readFileSync(lockPath, 'utf8');
    const info = JSON.parse(raw);
    const pid = Number(info?.pid || 0);
    const expiresAt = Number(info?.expiresAt || 0);
    const staleByTime = expiresAt > 0 ? Date.now() > expiresAt : false;
    const staleByPid = pid > 0 && !isProcessAlive(pid);
    if (!staleByTime && !staleByPid) {
      // Also guard against corrupted/empty lockfile older than leaseMs
      const st = fs.statSync(lockPath);
      if (Date.now() - st.mtimeMs < leaseMs) return false;
    }
  } catch {
    try {
      const st = fs.statSync(lockPath);
      if (Date.now() - st.mtimeMs < Math.min(leaseMs, 5000)) return false;
    } catch {
      return true;
    }
  }
  try {
    fs.unlinkSync(lockPath);
    return true;
  } catch {
    return false;
  }
}

/**
 * Cross-process exclusive file lock shared by Sidecar, MCP, CLI, and Dreamer.
 */
export async function acquireFileLock(lockPath, { timeoutMs = 4000, leaseMs = 30000, pollMs = 20 } = {}) {
  fs.mkdirSync(path.dirname(lockPath), { recursive: true });
  const token = crypto.randomBytes(12).toString('hex');
  const deadline = Date.now() + Math.max(50, timeoutMs);

  while (true) {
    const now = Date.now();
    const payload = JSON.stringify({
      pid: process.pid,
      token,
      acquiredAt: now,
      expiresAt: now + leaseMs,
    });
    try {
      const fd = fs.openSync(lockPath, 'wx');
      try {
        fs.writeFileSync(fd, payload, 'utf8');
      } finally {
        fs.closeSync(fd);
      }
      let released = false;
      return {
        token,
        renew() {
          if (released) return;
          try {
            const cur = readJsonFile(lockPath, null);
            if (cur?.token === token) {
              atomicWriteJson(lockPath, {
                pid: process.pid,
                token,
                acquiredAt: now,
                expiresAt: Date.now() + leaseMs,
              });
            }
          } catch {}
        },
        release() {
          if (released) return;
          released = true;
          try {
            const cur = readJsonFile(lockPath, null);
            if (!cur || cur.token === token) {
              fs.unlinkSync(lockPath);
            }
          } catch {}
        },
      };
    } catch (err) {
      if (err?.code !== 'EEXIST') throw err;
      tryReclaimStaleLock(lockPath, leaseMs);
      if (Date.now() >= deadline) {
        const e = new Error(`Timed out acquiring lock: ${path.basename(lockPath)}`);
        e.code = 'ELOCKTIMEOUT';
        throw e;
      }
      await sleepAsync(pollMs + Math.floor(Math.random() * 15));
    }
  }
}

export async function withCommitLock(lockPath, fn, opts = {}) {
  const lock = await acquireFileLock(lockPath, opts);
  try {
    return await fn(lock);
  } finally {
    lock.release();
  }
}

export function sha256Hex(text) {
  return crypto.createHash('sha256').update(String(text || ''), 'utf8').digest('hex');
}
