import fs from 'node:fs';
import path from 'node:path';
import { atomicWriteJson, readJsonFile } from './lock.mjs';

export const CONFIG_VERSION = 1;

export const DEFAULT_CONFIG = Object.freeze({
  version: CONFIG_VERSION,
  enabled: true,
  writeMode: 'auto', // Fixed full-auto ('auto'; legacy '2a' normalized to 'auto')
  memoryRoot: '',
  llm: {
    provider: 'agy', // 'agy' | 'openai' | 'off'
    agy: {
      extractModel: 'gemini-helium-medium',
      dreamModel: 'gemini-helium-medium',
      transport: 'auto', // 'auto' (warm ACP + agy -p fallback) | 'acp' | 'print'
      bin: null,
      timeoutSeconds: 60,
    },
    openai: {
      baseUrl: '',
      model: '',
      dreamModel: '',
      proxyUrl: 'auto',
      disableThinking: false,
      timeoutSeconds: 45,
    },
  },
  embedding: {
    enabled: true,
    modelId: 'onnx-community/Qwen3-Embedding-0.6B-ONNX',
    dtype: 'q8',
    dimensions: 1024,
    numThreads: 4,
    hfEndpoint: '', // '' (default) | 'https://hf-mirror.com'
    proxyUrl: 'auto', // 'auto' | '' (direct) | explicit http://...
  },
  retrieval: {
    maxCardsPerTurn: 4,
    maxCharsPerTurn: 2500,
    maxCharsSessionStart: 3000,
    maxCharsPerSession: 12000,
    vecMinScore: 0.45,
    hybridVecMinScore: 0.34,
    scoreDropoffRatio: 0.72,
    stalenessDays: 7,
    hookBudgetMs: 1500,
    cliFallbackBudgetMs: 400,
  },
  dreaming: {
    enabled: true,
    minHoursBetweenRuns: 24,
    minNewConversations: 5,
    maxActiveAutoCards: 40,
  },
  extraction: {
    minImportance: 3,
    maxCardsPerBatch: 2,
    existingSummaryChars: 480,
    maxAssistantChars: 320,
    minNewUserTurns: 3,
    idleFlushSeconds: 180,
    initialTailTurns: 6,
    allowAutoDeadEnd: false,
    dedupCosineThreshold: 0.86,
    conflictCosineThreshold: 0.80,
  },
  privacy: {
    excludedProjects: [],
    redactBeforeLlm: true,
  },
});

function isPlainObject(v) {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v);
}

function deepMerge(base, override) {
  if (!isPlainObject(base)) return override === undefined ? base : override;
  const out = { ...base };
  if (!isPlainObject(override)) return out;
  for (const [k, v] of Object.entries(override)) {
    if (isPlainObject(base[k]) && isPlainObject(v)) {
      out[k] = deepMerge(base[k], v);
    } else if (v !== undefined) {
      out[k] = v;
    }
  }
  return out;
}

export function validateConfig(cfg) {
  if (typeof cfg.enabled !== 'boolean') throw new Error('config.enabled must be boolean');
  if (cfg.writeMode === '2a') cfg.writeMode = 'auto';
  if (!['auto', '2b'].includes(cfg.writeMode)) {
    throw new Error(`Invalid writeMode: ${cfg.writeMode}`);
  }
  if (!['agy', 'openai', 'off'].includes(cfg.llm?.provider)) {
    throw new Error(`Invalid llm.provider: ${cfg.llm?.provider}`);
  }
  if (!['auto', 'acp', 'print'].includes(cfg.llm?.agy?.transport)) {
    throw new Error(`Invalid llm.agy.transport: ${cfg.llm?.agy?.transport}`);
  }
  if (typeof cfg.embedding?.enabled !== 'boolean') {
    throw new Error('config.embedding.enabled must be boolean');
  }
  if (!Number.isInteger(cfg.embedding?.numThreads) || cfg.embedding.numThreads < 1 || cfg.embedding.numThreads > 32) {
    throw new Error('embedding.numThreads must be an integer between 1 and 32');
  }
  if (typeof cfg.dreaming?.enabled !== 'boolean') {
    throw new Error('config.dreaming.enabled must be boolean');
  }
  if (typeof cfg.privacy?.redactBeforeLlm !== 'boolean') {
    throw new Error('config.privacy.redactBeforeLlm must be boolean');
  }
  if (typeof cfg.extraction?.allowAutoDeadEnd !== 'boolean') {
    throw new Error('config.extraction.allowAutoDeadEnd must be boolean');
  }
  const numBounds = [
    ['retrieval.maxCardsPerTurn', cfg.retrieval?.maxCardsPerTurn, 1, 10],
    ['retrieval.maxCharsPerTurn', cfg.retrieval?.maxCharsPerTurn, 400, 10000],
    ['retrieval.maxCharsSessionStart', cfg.retrieval?.maxCharsSessionStart, 500, 8000],
    ['retrieval.maxCharsPerSession', cfg.retrieval?.maxCharsPerSession, 2000, 30000],
    ['retrieval.vecMinScore', cfg.retrieval?.vecMinScore, 0.1, 0.95],
    ['retrieval.hybridVecMinScore', cfg.retrieval?.hybridVecMinScore, 0.05, 0.9],
    ['retrieval.scoreDropoffRatio', cfg.retrieval?.scoreDropoffRatio, 0.1, 0.98],
    ['retrieval.stalenessDays', cfg.retrieval?.stalenessDays, 1, 365],
    ['retrieval.hookBudgetMs', cfg.retrieval?.hookBudgetMs, 150, 5000],
    ['retrieval.cliFallbackBudgetMs', cfg.retrieval?.cliFallbackBudgetMs, 100, 3000],
    ['dreaming.minHoursBetweenRuns', cfg.dreaming?.minHoursBetweenRuns, 1, 720],
    ['dreaming.minNewConversations', cfg.dreaming?.minNewConversations, 1, 100],
    ['dreaming.maxActiveAutoCards', cfg.dreaming?.maxActiveAutoCards, 10, 500],
    ['extraction.minImportance', cfg.extraction?.minImportance, 1, 5],
    ['extraction.maxCardsPerBatch', cfg.extraction?.maxCardsPerBatch, 1, 10],
    ['extraction.existingSummaryChars', cfg.extraction?.existingSummaryChars, 120, 1200],
    ['extraction.maxAssistantChars', cfg.extraction?.maxAssistantChars, 80, 2500],
    ['extraction.minNewUserTurns', cfg.extraction?.minNewUserTurns, 1, 20],
    ['extraction.idleFlushSeconds', cfg.extraction?.idleFlushSeconds, 0, 3600],
    ['extraction.initialTailTurns', cfg.extraction?.initialTailTurns, 1, 50],
    ['extraction.dedupCosineThreshold', cfg.extraction?.dedupCosineThreshold, 0.65, 0.99],
    ['extraction.conflictCosineThreshold', cfg.extraction?.conflictCosineThreshold, 0.55, 0.98],
  ];
  for (const [label, val, min, max] of numBounds) {
    if (typeof val !== 'number' || !Number.isFinite(val) || val < min || val > max) {
      throw new Error(`${label} must be between ${min} and ${max}`);
    }
  }
  if (!Array.isArray(cfg.privacy?.excludedProjects)) {
    throw new Error('config.privacy.excludedProjects must be an array');
  }
  return cfg;
}

function lastGoodPath(configPath) {
  return path.join(path.dirname(configPath), 'config.last-good.json');
}

function failSafeConfig(errorMessage, baseCfg = null) {
  const safe = structuredClone(baseCfg || DEFAULT_CONFIG);
  safe.enabled = false;
  safe.writeMode = '2b';
  safe.llm.provider = 'off';
  safe.dreaming.enabled = false;
  safe._configError = String(errorMessage || 'Invalid config.json');
  return safe;
}

/**
 * Loads config.json fail-closed for background LLM & auto-writes:
 * if config.json exists but is corrupted or fails validation, NEVER silently re-enables
 * enabled=true, writeMode=2a, or llm.provider=agy. Locks down background automation until fixed.
 */
export function loadConfig(configPath) {
  if (!fs.existsSync(configPath)) {
    return structuredClone(DEFAULT_CONFIG);
  }
  let raw;
  try {
    const text = fs.readFileSync(configPath, 'utf8').replace(/^\uFEFF/, '').trim();
    if (!text) {
      throw new Error('Empty config.json');
    }
    raw = JSON.parse(text);
    if (!isPlainObject(raw)) {
      throw new Error('config.json root must be a JSON object');
    }
  } catch (err) {
    const backup = readJsonFile(lastGoodPath(configPath), null);
    let safeBase = null;
    if (isPlainObject(backup)) {
      try { safeBase = validateConfig(deepMerge(structuredClone(DEFAULT_CONFIG), backup)); } catch {}
    }
    return failSafeConfig(`JSON parse error: ${err?.message || err}`, safeBase);
  }

  try {
    const merged = deepMerge(structuredClone(DEFAULT_CONFIG), raw);
    return validateConfig(merged);
  } catch (err) {
    const backup = readJsonFile(lastGoodPath(configPath), null);
    let safeBase = null;
    if (isPlainObject(backup)) {
      try { safeBase = validateConfig(deepMerge(structuredClone(DEFAULT_CONFIG), backup)); } catch {}
    }
    return failSafeConfig(`Validation error: ${err?.message || err}`, safeBase);
  }
}

export function saveConfigPatch(configPath, patch) {
  const cur = loadConfig(configPath);
  delete cur._configError;
  const next = validateConfig(deepMerge(cur, patch || {}));
  atomicWriteJson(configPath, next);
  try { atomicWriteJson(lastGoodPath(configPath), next); } catch {}
  return next;
}

export function ensureConfigFile(configPath) {
  if (!fs.existsSync(configPath)) {
    const init = structuredClone(DEFAULT_CONFIG);
    atomicWriteJson(configPath, init);
    try { atomicWriteJson(lastGoodPath(configPath), init); } catch {}
  }
  return loadConfig(configPath);
}
