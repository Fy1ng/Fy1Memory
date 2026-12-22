/**
 * Pure-JS bilingual (CJK + ASCII/code identifier) tokenizer & safe SQLite FTS5 query builder.
 *
 * Key invariants:
 * - CJK runs of length >= 2 emit ONLY ordered bigrams (never loose single chars),
 *   so "上海" never matches "海上".
 * - Technical identifiers (snake_case, kebab-case, camelCase, dotted/prefixed keys)
 *   are indexed both as exact normalized tokens and split sub-parts, and verified
 *   against raw normalized text so "foo_bar" never falsely matches "foo bar".
 * - Every FTS5 MATCH literal is double-quoted with internal quotes doubled, so
 *   punctuation like '-', ':', '*', or SQLite operators never throw syntax errors.
 */

const STOPWORDS_EN = new Set([
  'the', 'and', 'for', 'with', 'that', 'this', 'from', 'have', 'not', 'are', 'was',
  'were', 'been', 'will', 'would', 'could', 'should', 'into', 'about', 'just', 'then',
  'than', 'when', 'what', 'which', 'where', 'how', 'why', 'can', 'use', 'using', 'used',
  'your', 'you', 'our', 'their', 'has', 'had', 'does', 'did', 'but', 'all', 'any', 'some',
  'only', 'also', 'more', 'most', 'very', 'please', 'help', 'make', 'need', 'want',
]);

const STOPWORDS_ZH = new Set([
  '的', '了', '在', '是', '我', '有', '和', '就', '不', '人', '都', '一', '个', '上', '也',
  '很', '到', '说', '要', '去', '你', '会', '着', '没有', '看', '好', '自己', '这', '那',
  '吗', '呢', '吧', '啊', '什么', '怎么', '如何', '为什么', '可以', '能否', '一下', '帮我',
  '请问', '现在', '目前', '还是', '或者', '因为', '所以', '如果', '这个', '那个', '我们',
]);

// Matches technical identifiers like foo_bar, nvapi-123, excludeDefaultComponents, Node.js, C++
const IDENT_REGEX = /[A-Za-z0-9][A-Za-z0-9_.:/+-]{1,63}/g;
const CJK_RUN_REGEX = /[\u4E00-\u9FFF\u3400-\u4DBF]+/g;

function normalizeIdentKey(raw) {
  return raw.toLowerCase().replace(/^[^a-z0-9]+|[^a-z0-9]+$/g, '');
}

/**
 * Encodes an identifier into a pure alphanumeric FTS5-safe token so
 * unicode61 will never split "foo_bar" or "foo-bar" into separate tokens.
 */
export function encodeExactIdentToken(ident) {
  const norm = normalizeIdentKey(ident);
  if (!norm) return '';
  if (/^[a-z0-9]+$/.test(norm)) return `id_${norm}`;
  const encoded = norm.replace(/[^a-z0-9]/g, ch => `x${ch.charCodeAt(0).toString(16)}x`);
  return `id_${encoded}`;
}

function splitCamelAndPunct(raw) {
  const withSpaces = raw
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .replace(/[^A-Za-z0-9]+/g, ' ');
  return withSpaces
    .toLowerCase()
    .split(/\s+/)
    .filter(w => w.length >= 2 && !STOPWORDS_EN.has(w));
}

export function extractTokens(text) {
  const str = String(text || '');
  const exactIdents = new Set(); // normalized raw identifiers (for post-verification)
  const identIndexTokens = new Set(); // FTS5-safe encoded exact identifiers
  const wordTokens = new Set(); // split English/code words
  const cjkBigrams = new Set(); // ordered 2-char CJK bigrams
  const cjkUnigrams = new Set(); // only standalone 1-char CJK tokens

  for (const m of str.matchAll(IDENT_REGEX)) {
    const raw = m[0];
    const norm = normalizeIdentKey(raw);
    if (!norm || norm.length < 2) continue;
    const hasPunct = /[_.:/+-]/.test(norm);
    const hasCamel = /[a-z][A-Z]/.test(raw);
    const isAllCapsCode = /^[A-Z][A-Z0-9]{3,}$/.test(raw);
    const hasAlphaNum = /[a-z]/i.test(norm) && /\d/.test(norm);
    const isTechnical = hasPunct || hasCamel || isAllCapsCode || hasAlphaNum;

    if (isTechnical) {
      exactIdents.add(norm);
      identIndexTokens.add(encodeExactIdentToken(norm));
      // Only split camelCase (NOT snake_case/kebab-case like foo_bar) so foo_bar never falsely matches "foo bar"
      if (hasCamel && !hasPunct) {
        for (const part of splitCamelAndPunct(raw)) {
          wordTokens.add(part);
        }
      }
    } else if (!STOPWORDS_EN.has(norm) && norm.length >= 2) {
      wordTokens.add(norm);
    }
  }

  for (const m of str.matchAll(CJK_RUN_REGEX)) {
    const run = m[0];
    if (run.length === 1) {
      if (!STOPWORDS_ZH.has(run)) cjkUnigrams.add(run);
    } else {
      for (let i = 0; i < run.length - 1; i++) {
        const bg = run.slice(i, i + 2);
        if (!STOPWORDS_ZH.has(bg)) cjkBigrams.add(bg);
      }
    }
  }

  return {
    exactIdents: [...exactIdents],
    identIndexTokens: [...identIndexTokens],
    wordTokens: [...wordTokens],
    cjkBigrams: [...cjkBigrams],
    cjkUnigrams: [...cjkUnigrams],
  };
}

/**
 * Produces the pre-tokenized text stored in SQLite FTS5 `memories_fts.tokens`.
 */
export function buildIndexTokenString({ title = '', tags = [], body = '' }) {
  const parts = [];
  // Weight title and tags slightly by repeating once
  const combined = `${title}\n${title}\n${Array.isArray(tags) ? tags.join(' ') : ''}\n${body}`;
  const t = extractTokens(combined);
  parts.push(...t.identIndexTokens, ...t.wordTokens, ...t.cjkBigrams, ...t.cjkUnigrams);
  return parts.join(' ');
}

export function quoteFtsTerm(term) {
  return `"${String(term).replace(/"/g, '""')}"`;
}

/**
 * Builds a guaranteed syntax-safe SQLite FTS5 MATCH query from user input.
 */
export function buildSafeFtsMatchQuery(query, { maxTerms = 24 } = {}) {
  const t = extractTokens(query);
  const terms = [];
  const seen = new Set();
  const push = val => {
    if (!val || seen.has(val) || terms.length >= maxTerms) return;
    seen.add(val);
    terms.push(quoteFtsTerm(val));
  };

  for (const x of t.identIndexTokens) push(x);
  for (const x of t.cjkBigrams) push(x);
  for (const x of t.wordTokens) push(x);
  for (const x of t.cjkUnigrams) push(x);

  return {
    matchExpr: terms.join(' OR '),
    tokens: t,
  };
}

/**
 * Computes deterministic lexical match evidence between query and candidate card text.
 * Eliminates FTS5 tokenizer false positives (e.g., "foo_bar" matching "foo bar",
 * or "上海" matching "海上").
 */
export function verifyLexicalEvidence(queryTokens, rawDocText) {
  const docLower = String(rawDocText || '').toLowerCase();
  const docTokens = extractTokens(rawDocText);
  const docWords = new Set(docTokens.wordTokens);
  const docBigrams = new Set(docTokens.cjkBigrams);
  const docUnigrams = new Set(docTokens.cjkUnigrams);

  let exactIdentHits = 0;
  let strongIdentHit = false;
  for (const ident of queryTokens.exactIdents) {
    // Require exact substring match with non-alphanumeric boundaries on both sides
    const escaped = ident.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const rx = new RegExp(`(?<![a-z0-9_])${escaped}(?![a-z0-9_])`, 'i');
    if (rx.test(docLower)) {
      exactIdentHits++;
      if (ident.length >= 4) strongIdentHit = true;
    }
  }

  let wordHits = 0;
  let strongWordHit = false;
  for (const w of queryTokens.wordTokens) {
    if (docWords.has(w)) {
      wordHits++;
      if (w.length >= 6) strongWordHit = true;
    }
  }

  let cjkBigramHits = 0;
  for (const bg of queryTokens.cjkBigrams) {
    if (docBigrams.has(bg)) cjkBigramHits++;
  }

  let cjkUnigramHits = 0;
  for (const ug of queryTokens.cjkUnigrams) {
    if (docUnigrams.has(ug)) cjkUnigramHits++;
  }

  const totalQueryUnits =
    queryTokens.exactIdents.length +
    queryTokens.wordTokens.length +
    queryTokens.cjkBigrams.length +
    queryTokens.cjkUnigrams.length;
  const matchedUnits = exactIdentHits + wordHits + cjkBigramHits + cjkUnigramHits;
  const coverage = totalQueryUnits > 0 ? matchedUnits / totalQueryUnits : 0;

  // Independent BM25-only / unembedded qualification gate
  const lexicalQualified =
    strongIdentHit ||
    exactIdentHits >= 1 && (matchedUnits >= 2 || coverage >= 0.4) ||
    (cjkBigramHits >= 2 && coverage >= 0.30) ||
    (cjkBigramHits === 1 && queryTokens.cjkBigrams.length <= 2 && coverage >= 0.5) ||
    (wordHits >= 2 && coverage >= 0.35) ||
    (strongWordHit && coverage >= 0.5 && totalQueryUnits <= 2);

  // Normalized lexical score in [0, 1] for raw-score drop-off comparisons
  const lexicalScore = Math.min(
    1,
    coverage * 0.65 +
      (strongIdentHit ? 0.35 : 0) +
      Math.min(0.25, exactIdentHits * 0.15 + cjkBigramHits * 0.08 + wordHits * 0.06),
  );

  return {
    exactIdentHits,
    strongIdentHit,
    wordHits,
    cjkBigramHits,
    matchedUnits,
    totalQueryUnits,
    coverage,
    lexicalQualified,
    lexicalScore,
  };
}
