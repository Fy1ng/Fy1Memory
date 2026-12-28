import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { ProxyAgent, setGlobalDispatcher } from 'undici';

export const DEFAULT_QUERY_INSTRUCTION =
  'Given a coding assistant conversation query, retrieve relevant personal memories, preferences, project decisions, and past troubleshooting lessons.';

export const DEFAULT_ONNX_NUM_THREADS = 4;

export function resolveOnnxThreadOptions(embeddingConfig) {
  const raw = embeddingConfig?.numThreads;
  const intraOpNumThreads = Number.isInteger(raw) && raw >= 1 && raw <= 32
    ? raw
    : DEFAULT_ONNX_NUM_THREADS;
  return {
    intraOpNumThreads,
    interOpNumThreads: 1,
  };
}

export function formatQueryForQwen3(query, instruction = DEFAULT_QUERY_INSTRUCTION) {
  return `Instruct: ${instruction}\nQuery:${String(query || '').trim()}`;
}

export function detectWindowsProxy() {
  if (process.platform !== 'win32') return '';
  try {
    const out = execFileSync(
      'reg',
      ['query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings'],
      { encoding: 'utf8', timeout: 2000, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] },
    );
    const enabled = /ProxyEnable\s+REG_DWORD\s+0x1/i.test(out);
    if (!enabled) return '';
    const m = /ProxyServer\s+REG_SZ\s+([^\r\n]+)/i.exec(out);
    if (!m) return '';
    const raw = m[1].trim();
    if (!raw) return '';
    if (/^https?:\/\//i.test(raw)) return raw;
    // Handle "http=127.0.0.1:7890;https=127.0.0.1:7890" or "127.0.0.1:7890"
    const httpsPart = raw.split(';').find(s => /^https=/i.test(s));
    const hostPort = httpsPart ? httpsPart.split('=')[1] : raw.split(';')[0];
    return hostPort ? `http://${hostPort.replace(/^https?:\/\//i, '')}` : '';
  } catch {
    return '';
  }
}

export function resolveProxyUrl(setting = 'auto', env = process.env) {
  const val = String(setting ?? 'auto').trim();
  if (!val) return '';
  if (val.toLowerCase() !== 'auto') return val;
  const fromEnv = (env.HTTPS_PROXY || env.https_proxy || env.HTTP_PROXY || env.http_proxy || '').trim();
  if (fromEnv) return fromEnv;
  return detectWindowsProxy();
}

let configuredProxy = '';

export function configureFetchProxy(proxySetting = 'auto') {
  const proxyUrl = resolveProxyUrl(proxySetting);
  if (!proxyUrl || proxyUrl === configuredProxy) return proxyUrl;
  try {
    setGlobalDispatcher(new ProxyAgent(proxyUrl));
    configuredProxy = proxyUrl;
  } catch {
    // Keep default dispatcher if invalid proxy URI
  }
  return proxyUrl;
}

export function dotProductNormalized(a, b) {
  if (!a || !b || a.length !== b.length) return -1;
  let sum = 0;
  for (let i = 0; i < a.length; i++) {
    sum += a[i] * b[i];
  }
  return Number.isFinite(sum) ? sum : -1;
}

export function l2Normalize(vec) {
  const out = new Float32Array(vec.length);
  let normSq = 0;
  for (let i = 0; i < vec.length; i++) {
    const v = Number(vec[i]) || 0;
    normSq += v * v;
  }
  const denom = Math.sqrt(normSq);
  if (!Number.isFinite(denom) || denom <= 1e-12) return out;
  for (let i = 0; i < vec.length; i++) {
    out[i] = vec[i] / denom;
  }
  return out;
}

/**
 * Local CPU ONNX embedder running Qwen3-Embedding-0.6B-ONNX via @huggingface/transformers.
 * Uses FS cache (required for external .onnx_data weights), last_token pooling, L2 normalize,
 * and serialized single-lane execution so queries never contend over CPU threads.
 */
export class LocalOnnxEmbedder {
  constructor({ modelsDir, embeddingConfig }) {
    this.modelsDir = modelsDir;
    this.config = embeddingConfig;
    this.state = 'idle'; // idle | downloading | loading | ready | disabled | error
    this.progress = { file: '', percent: 0 };
    this.lastError = '';
    this.extractor = null;
    this.loadPromise = null;
    this.queue = Promise.resolve();
    this.loadedAt = null;
    this.embedCount = 0;
    this.appliedNumThreads = null;
  }

  get modelId() {
    return this.config?.modelId || 'onnx-community/Qwen3-Embedding-0.6B-ONNX';
  }

  get dtype() {
    return this.config?.dtype || 'q8';
  }

  get numThreads() {
    return resolveOnnxThreadOptions(this.config).intraOpNumThreads;
  }

  get modelSignature() {
    return `${this.modelId}:${this.dtype}`;
  }

  isReady() {
    return this.state === 'ready' && Boolean(this.extractor);
  }

  status() {
    return {
      enabled: this.config?.enabled !== false,
      state: this.state,
      modelId: this.modelId,
      dtype: this.dtype,
      numThreads: this.appliedNumThreads ?? this.numThreads,
      progress: this.progress,
      loadedAt: this.loadedAt,
      embedCount: this.embedCount,
      ...(this.lastError ? { lastError: this.lastError } : {}),
    };
  }

  async warmup() {
    if (this.config?.enabled === false) {
      this.state = 'disabled';
      return false;
    }
    if (this.isReady()) return true;
    if (this.loadPromise) return this.loadPromise;

    this.loadPromise = (async () => {
      try {
        fs.mkdirSync(this.modelsDir, { recursive: true });
        configureFetchProxy(this.config?.proxyUrl ?? 'auto');
        this.state = 'loading';
        this.lastError = '';

        const transformers = await import('@huggingface/transformers');
        const { pipeline, env } = transformers;
        env.cacheDir = this.modelsDir;
        env.useFSCache = true;
        env.allowLocalModels = true;
        env.allowRemoteModels = true;
        if (this.config?.hfEndpoint && String(this.config.hfEndpoint).trim()) {
          env.remoteHost = String(this.config.hfEndpoint).trim().replace(/\/+$/, '') + '/';
        }

        const sessionOptions = resolveOnnxThreadOptions(this.config);
        const extractor = await pipeline('feature-extraction', this.modelId, {
          dtype: this.dtype,
          device: 'cpu',
          session_options: sessionOptions,
          progress_callback: info => {
            if (!info) return;
            if (info.status === 'download' || info.status === 'progress') {
              this.state = 'downloading';
              this.progress = {
                file: String(info.file || ''),
                percent: Number.isFinite(info.progress) ? Math.round(info.progress) : 0,
              };
            } else if (info.status === 'initiate') {
              this.progress = { file: String(info.file || ''), percent: 0 };
            }
          },
        });

        // Self-test 1 vector to ensure runtime session is warm and outputs finite normalized dims
        const probe = await extractor('warmup', { pooling: 'last_token', normalize: true });
        const vec = this._extractSingleVector(probe);
        if (!vec || vec.length < 64) {
          throw new Error(`Unexpected embedding vector length: ${vec ? vec.length : 0}`);
        }

        this.extractor = extractor;
        this.appliedNumThreads = sessionOptions.intraOpNumThreads;
        this.state = 'ready';
        this.loadedAt = new Date().toISOString();
        this.progress = { file: '', percent: 100 };
        return true;
      } catch (err) {
        this.state = 'error';
        this.lastError = String(err?.message || err).slice(0, 300);
        this.extractor = null;
        this.appliedNumThreads = null;
        return false;
      } finally {
        this.loadPromise = null;
      }
    })();

    return this.loadPromise;
  }

  _extractSingleVector(tensor) {
    if (!tensor || !tensor.data) return null;
    const raw = tensor.data;
    const f32 = raw instanceof Float32Array ? new Float32Array(raw) : Float32Array.from(raw);
    return l2Normalize(f32);
  }

  async _runSerialized(fn) {
    const run = this.queue.then(fn, fn);
    this.queue = run.catch(() => {});
    return run;
  }

  async embedQuery(queryText) {
    if (!this.isReady()) return null;
    const formatted = formatQueryForQwen3(queryText);
    return this._runSerialized(async () => {
      if (!this.extractor) return null;
      const out = await this.extractor(formatted, {
        pooling: 'last_token',
        normalize: true,
        truncation: true,
      });
      this.embedCount++;
      return this._extractSingleVector(out);
    });
  }

  async embedPassage(passageText) {
    if (!this.isReady()) return null;
    const text = String(passageText || '').trim();
    if (!text) return null;
    return this._runSerialized(async () => {
      if (!this.extractor) return null;
      const out = await this.extractor(text, {
        pooling: 'last_token',
        normalize: true,
        truncation: true,
      });
      this.embedCount++;
      return this._extractSingleVector(out);
    });
  }

  async dispose() {
    this.state = 'idle';
    this.appliedNumThreads = null;
    const ext = this.extractor;
    this.extractor = null;
    if (ext && typeof ext.dispose === 'function') {
      await this.queue.catch(() => {});
      try { await ext.dispose(); } catch {}
    }
  }
}
