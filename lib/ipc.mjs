import crypto from 'node:crypto';
import http from 'node:http';
import { isProcessAlive, readJsonFile } from './lock.mjs';

function timingSafeStringEqual(a, b) {
  const bufA = Buffer.from(String(a || ''), 'utf8');
  const bufB = Buffer.from(String(b || ''), 'utf8');
  if (bufA.length === 0 || bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

/**
 * Dedicated loopback-only internal IPC HTTP server for Hook <-> Sidecar and MCP <-> Sidecar.
 * Completely separate from SidecarApp's Web UI port so:
 * - SidecarApp enforces Antigravity's ANTIGRAVITY_SIDECAR_UI_TOKEN for UI POSTs.
 * - Internal IPC enforces our 256-bit per-run Bearer token, strict Host check (anti-DNS-rebinding),
 *   and rejects browser Origin/Sec-Fetch-Site headers (anti-CSRF).
 */
export function createInternalIpcServer({ token, handlers }) {
  let boundPort = 0;

  const server = http.createServer((req, res) => {
    const abortController = new AbortController();
    const markAborted = () => {
      if (!res.writableEnded) {
        abortController.abort();
      }
    };
    res.on('close', markAborted);
    req.on('aborted', markAborted);
    const ctx = {
      signal: abortController.signal,
      isAborted: () => abortController.signal.aborted || res.destroyed || Boolean(req.socket?.destroyed),
    };

    const sendJson = (status, body) => {
      if (res.writableEnded || res.destroyed) return;
      res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(body));
    };

    if (req.method !== 'POST') {
      return sendJson(405, { error: 'method_not_allowed' });
    }

    // Anti-DNS-rebinding: require exact loopback Host header
    const expectedHost = `127.0.0.1:${boundPort}`;
    const hostHeader = String(req.headers.host || '').trim();
    if (hostHeader !== expectedHost) {
      return sendJson(403, { error: 'invalid_host' });
    }

    // Anti-CSRF: reject requests coming from browser contexts
    if (req.headers.origin || req.headers['sec-fetch-site']) {
      return sendJson(403, { error: 'browser_origin_forbidden' });
    }

    const auth = String(req.headers.authorization || '');
    const bearer = auth.startsWith('Bearer ') ? auth.slice(7).trim() : '';
    if (!timingSafeStringEqual(bearer, token)) {
      return sendJson(401, { error: 'unauthorized' });
    }

    const pathname = new URL(req.url || '/', `http://${expectedHost}`).pathname;
    const handler = handlers[pathname];
    if (typeof handler !== 'function') {
      return sendJson(404, { error: 'not_found' });
    }

    const chunks = [];
    let totalBytes = 0;
    const maxBytes = 2 * 1024 * 1024;
    req.on('data', chunk => {
      totalBytes += chunk.length;
      if (totalBytes <= maxBytes) chunks.push(chunk);
    });
    req.on('end', async () => {
      if (totalBytes > maxBytes) {
        return sendJson(413, { error: 'payload_too_large' });
      }
      let payload = {};
      try {
        const raw = Buffer.concat(chunks).toString('utf8').trim();
        payload = raw ? JSON.parse(raw) : {};
      } catch {
        return sendJson(400, { error: 'invalid_json' });
      }
      try {
        const result = await handler(payload, ctx);
        sendJson(200, result ?? { ok: true });
      } catch (err) {
        const status = err?.code === 'ECONFLICT' ? 409 : err?.code === 'ENOENT' ? 404 : err?.code === 'EINVAL' ? 400 : 500;
        sendJson(status, { error: String(err?.message || err), code: err?.code || 'EINTERNAL' });
      }
    });
  });

  return {
    async listen() {
      await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', () => {
          boundPort = server.address().port;
          resolve();
        });
      });
      return boundPort;
    },
    get port() {
      return boundPort;
    },
    async close() {
      await new Promise(resolve => server.close(() => resolve()));
    },
  };
}

export function readLiveSidecarRuntime(runtimePath, maxAgeMs = 30_000) {
  const rt = readJsonFile(runtimePath, null);
  if (!rt || typeof rt !== 'object') return null;
  const pid = Number(rt.pid || 0);
  const port = Number(rt.internalPort || 0);
  const token = String(rt.internalToken || '');
  const hb = Number(rt.heartbeatAt || 0);
  if (!Number.isInteger(pid) || pid <= 0 || !Number.isInteger(port) || port <= 0 || !token) {
    return null;
  }
  if (Date.now() - hb > maxAgeMs) return null;
  if (!isProcessAlive(pid)) return null;
  return rt;
}

/**
 * Calls the running Sidecar internal IPC endpoint.
 * Explicitly distinguishes auth failures (401/403) from sidecar-unreachable so callers
 * NEVER treat an auth failure as "sidecar offline, do direct disk write".
 */
export async function callSidecarIpc(runtimePath, endpoint, payload = {}, { timeoutMs = 600 } = {}) {
  const rt = readLiveSidecarRuntime(runtimePath);
  if (!rt) {
    return { ok: false, kind: 'unreachable', error: 'sidecar_not_running' };
  }

  const body = JSON.stringify(payload);
  return new Promise(resolve => {
    let settled = false;
    const finish = val => {
      if (settled) return;
      settled = true;
      resolve(val);
    };

    const req = http.request(
      {
        hostname: '127.0.0.1',
        port: rt.internalPort,
        path: endpoint,
        method: 'POST',
        headers: {
          Host: `127.0.0.1:${rt.internalPort}`,
          Authorization: `Bearer ${rt.internalToken}`,
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(body),
        },
        timeout: Math.max(50, timeoutMs),
      },
      res => {
        const chunks = [];
        res.on('data', c => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let data = null;
          try { data = text ? JSON.parse(text) : {}; } catch {}
          if (res.statusCode >= 200 && res.statusCode < 300) {
            return finish({ ok: true, status: res.statusCode, data });
          }
          if (res.statusCode === 401 || res.statusCode === 403) {
            return finish({ ok: false, kind: 'auth_error', status: res.statusCode, error: data?.error || 'unauthorized' });
          }
          return finish({
            ok: false,
            kind: 'http_error',
            status: res.statusCode,
            code: data?.code,
            error: data?.error || `HTTP ${res.statusCode}`,
          });
        });
      },
    );

    req.on('timeout', () => {
      req.destroy();
      finish({ ok: false, kind: 'timeout', error: 'ipc_timeout' });
    });
    req.on('error', err => {
      finish({ ok: false, kind: 'unreachable', error: String(err?.code || err?.message || err) });
    });
    req.write(body);
    req.end();
  });
}
