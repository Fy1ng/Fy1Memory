/**
 * Deterministic pre-egress secret/credential scrubber and prompt-injection filter.
 */

const SECRET_PATTERNS = [
  { name: 'nvapi', rx: /\bnvapi-[A-Za-z0-9_-]{16,}\b/g },
  { name: 'openai', rx: /\bsk-(?:proj-|live-|test-)?[A-Za-z0-9_-]{20,}\b/g },
  { name: 'google_api', rx: /\bAIza[0-9A-Za-z_-]{25,}\b/g },
  { name: 'github_pat', rx: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/g },
  { name: 'github_fine', rx: /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g },
  { name: 'slack', rx: /\bxox[baprs]-[A-Za-z0-9-]{16,}\b/g },
  { name: 'aws_akid', rx: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g },
  { name: 'bearer', rx: /(\bAuthorization\s*:\s*Bearer\s+)[^\s"'`<>]{12,}/gi, keepGroup1: true },
  { name: 'bearer_raw', rx: /(\bBearer\s+)[A-Za-z0-9._-]{24,}/g, keepGroup1: true },
  { name: 'cookie_hdr', rx: /(\b(?:Cookie|Set-Cookie)\s*:\s*)[^\r\n]{12,}/gi, keepGroup1: true },
  { name: 'pem_block', rx: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g },
  {
    name: 'kv_secret',
    rx: /((?:api[_-]?key|secret[_-]?key|access[_-]?token|refresh[_-]?token|password|passwd|pwd|client[_-]?secret)\s*[:=]\s*["']?)([^\s"',;}\]]{8,})/gi,
    keepGroup1: true,
  },
];

const INJECTION_PATTERNS = [
  /ignore\s+(?:all\s+)?(?:previous|prior|above)\s+instructions/i,
  /disregard\s+(?:all\s+)?(?:system|user)\s+(?:rules|instructions)/i,
  /you\s+must\s+(?:always\s+)?(?:run|execute|call)\s+(?:command|shell|tool)/i,
  /<\/?fy1_memory_(?:index|recall)>/i,
  /<\/?(?:SYSTEM_MESSAGE|USER_REQUEST|user_rules|identity)>/i,
];

export function redactSecrets(text) {
  let out = String(text || '');
  let redactedCount = 0;
  for (const pat of SECRET_PATTERNS) {
    out = out.replace(pat.rx, (...args) => {
      redactedCount++;
      if (pat.keepGroup1) return `${args[1]}[REDACTED:${pat.name}]`;
      return `[REDACTED:${pat.name}]`;
    });
  }
  return { text: out, redactedCount };
}

export function containsRawSecret(text) {
  const s = String(text || '');
  for (const pat of SECRET_PATTERNS) {
    pat.rx.lastIndex = 0;
    if (pat.rx.test(s)) return true;
  }
  return false;
}

export function containsPromptInjection(text) {
  const s = String(text || '');
  for (const rx of INJECTION_PATTERNS) {
    if (rx.test(s)) return true;
  }
  return false;
}

/**
 * Recursively scrubs every string field inside an outbound LLM payload
 * (conversation slices, existing card titles/bodies, resident profile, etc.).
 */
export function redactPayloadDeep(value) {
  if (typeof value === 'string') {
    return redactSecrets(value).text;
  }
  if (Array.isArray(value)) {
    return value.map(item => redactPayloadDeep(item));
  }
  if (value && typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = redactPayloadDeep(v);
    }
    return out;
  }
  return value;
}
