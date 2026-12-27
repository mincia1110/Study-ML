#!/usr/bin/env node
'use strict';

import { writeFileSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { collectCitationRecommendations, extractArxivIdFromWork, buildOpenAlexUrl, fetchJsonWithRetry } from './lib/openalex.mjs';
import { CITATION_MODES, citationWindow, selectCitationPapers } from './lib/recommend.mjs';
import { normalizeSummary, parsePreviousPapers, readPreviousPapers, reusableSummary } from './lib/paper-cache.mjs';
import { createArxivClient } from './lib/arxiv-client.mjs';

/**
 * collect-papers.mjs — arXiv daily paper collector.
 *
 * SUMMARY GUIDELINES (see also docs/summary-guidelines.md):
 * - detail.problem, detail.method, detail.takeaway: 1-2 Korean sentences each.
 * - Concrete and cautious, no hype, mention limitations when evident.
 * - Uses opencode-go/deepseek-v4.1-flash when a key is available.
 * - Falls back to a source-directed unavailable-summary when no valid LLM summary is available.
 * - Manual review and refinement welcomed when quality matters.
 *
 * Node 18+ only (built-in fetch). No dependencies.
 * Usage:
 *   node scripts/collect-papers.mjs          # writes data/papers.js
 *   node scripts/collect-papers.mjs --dry-run  # prints to stdout, no write
 *
 * API key (optional, enables LLM summaries via opencode-go/deepseek-v4.1-flash):
 *   node --env-file=.env scripts/collect-papers.mjs   # project .env
 *   OPENCODE_GO_API_KEY=sk-... node scripts/...       # inline
 *   # or set OPENCODE_GO_API_KEY as a GitHub Actions secret
 *   # without a key, uses a source-directed unavailable-summary
 */

const ARXIV_API = 'https://export.arxiv.org/api/query';
const ARXIV_DAILY_FEED = 'https://rss.arxiv.org/atom/cs.CV+cs.CL';
const LATEST_SEARCHES = [
  { category: 'cs.CV', terms: ['large language model', 'vision-language', 'multimodal', 'video', '3d', 'benchmark'] },
  { category: 'cs.CL', terms: ['large language model', 'reasoning', 'agent', 'retrieval', 'RAG'] },
];
const CAT_QUERIES = LATEST_SEARCHES.map(({ category, terms }) =>
  `cat:${category} AND (${terms.map(term => `all:${/[ -]/.test(term) ? `"${term}"` : term}`).join(' OR ')})`);
const MAX_RESULTS = 50;
const MAX_PAPERS = 12;
const OUTPUT_PATH = 'data/papers.js';
const IS_SELF_TEST = process.argv.includes('--self-test');
const OPENALEX_API_KEY = IS_SELF_TEST ? '' : (process.env.OPENALEX_API_KEY || '');

const OPENCODE_GO_URL = process.env.OPENCODE_GO_BASE_URL || 'https://opencode.ai/zen/go/v1/chat/completions';
const OPENCODE_GO_MODEL = process.env.OPENCODE_GO_MODEL || 'deepseek-v4.1-flash';
const DEFAULT_LLM_TIMEOUT_MS = 60_000;

function positiveInteger(value, fallback) {
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

const LLM_TIMEOUT_MS = positiveInteger(process.env.OPENCODE_GO_TIMEOUT_MS, DEFAULT_LLM_TIMEOUT_MS);
const configuredRetries = Number(process.env.OPENCODE_GO_MAX_RETRIES ?? 3);
const LLM_MAX_RETRIES = Number.isInteger(configuredRetries) && configuredRetries >= 0
  ? Math.min(3, configuredRetries) : 3;
const ARXIV_REQUEST_TIMEOUT_MS = positiveInteger(process.env.ARXIV_REQUEST_TIMEOUT_MS, 60_000);
const configuredArxivRetries = Number(process.env.ARXIV_MAX_RETRIES ?? 4);
const ARXIV_MAX_RETRIES = Number.isInteger(configuredArxivRetries) && configuredArxivRetries >= 0 ? configuredArxivRetries : 4;
const ARXIV_RATE_LIMIT_RETRY_MS = positiveInteger(process.env.ARXIV_RATE_LIMIT_RETRY_MS, 30_000);
const arxivClient = createArxivClient({
  requestTimeoutMs: ARXIV_REQUEST_TIMEOUT_MS,
  maxRetries: ARXIV_MAX_RETRIES,
  rateLimitRetryMs: ARXIV_RATE_LIMIT_RETRY_MS,
});

// ponytail: read key from env first, fall back to opencodex config so local runs
// "just work" without manual export. CI sets OPENCODE_GO_API_KEY as a secret.
function resolveApiKey() {
  if (IS_SELF_TEST) return '';
  if (process.env.OPENCODE_GO_API_KEY) return process.env.OPENCODE_GO_API_KEY;
  try {
    const cfg = JSON.parse(readFileSync(join(homedir(), '.opencodex', 'config.json'), 'utf-8'));
    return cfg?.providers?.['opencode-go']?.apiKey || '';
  } catch (_) {
    return '';
  }
}

const API_KEY = resolveApiKey();
const USE_LLM = Boolean(API_KEY);

/* ── helpers ── */

function stripHtml(s) {
  const entities = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
  return s.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1').replace(/<[^>]+>/g, '')
    .replace(/&(#x[\da-f]+|#\d+|amp|lt|gt|quot|apos);/gi, (match, entity) => {
      if (!entity.startsWith('#')) return entities[entity.toLowerCase()];
      const point = entity[1].toLowerCase() === 'x' ? Number.parseInt(entity.slice(2), 16) : Number(entity.slice(1));
      return point > 0 && point <= 0x10ffff && !(point >= 0xd800 && point <= 0xdfff) ? String.fromCodePoint(point) : match;
    }).replace(/\s+/g, ' ').trim();
}

function extractArxivId(entry) {
  const m = entry.match(/<id>\s*(?:https?:\/\/(?:export\.)?arxiv\.org\/abs\/|oai:arXiv\.org:)(\d{4}\.\d{4,5})(?:v\d+)?\s*<\/id>/i);
  return m ? m[1] : null;
}

function extractTag(entry, tag) {
  const re = new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)</${tag}>`);
  const m = entry.match(re);
  return m ? stripHtml(m[1]) : '';
}

function extractCategories(entry) {
  const cats = [];
  const re = /<category\s+term="([^"]+)"/g;
  let m;
  while ((m = re.exec(entry)) !== null) cats.push(m[1]);
  return cats;
}

function extractAuthors(entry) {
  const names = [];
  const re = /<author>[\s\S]*?<name>([^<]+)<\/name>/g;
  let m;
  while ((m = re.exec(entry)) !== null) names.push(stripHtml(m[1]));
  if (names.length === 0) return extractTag(entry, 'dc:creator') || 'Unknown';
  if (names.length <= 3) return names.join(', ');
  return names[0] + ' et al.';
}

function parsePreviousPaperIds(source) {
  return new Set(parsePreviousPapers(source).map(p => p.id).filter(Boolean));
}

function latestPreviousIds(previousPapers) {
  return new Set(previousPapers
    .filter(p => !Array.isArray(p.recommendationModes) || p.recommendationModes.includes('latest'))
    .map(p => p.id));
}

function selectFreshFirst(papers, previousIds, limit = MAX_PAPERS) {
  const fresh = papers.filter(p => !previousIds.has(p.id));
  const backfill = papers.filter(p => previousIds.has(p.id));
  return [...fresh, ...backfill].slice(0, limit);
}

/* ── scoring ── */

function computeScore(title, abstract, categories) {
  const text = (title + ' ' + abstract).toLowerCase();
  const catSet = new Set(categories.map(category => category.toLowerCase()));
  let score = 0;
  const terms = [
    'foundation model', 'benchmark', 'diffusion', 'large language',
    'agent', 'retrieval', 'embedding', '3d', 'gaussian',
    'privacy', 'medical', 'autonomous driving', 'video', 'multimodal',
    'visual question answering', 'chain-of-thought', 'reasoning',
    'dataset', 'evaluation', 'survey', 'reinforcement learning',
    'representation learning', 'world model', 'code generation',
    'text-to-image', 'detection', 'segmentation', 'generation',
  ];
  for (const t of terms) {
    if (hasKeyword(text, t)) score += 3;
  }
  if (catSet.has('cs.cv') && catSet.has('cs.cl')) score += 5;
  if (catSet.has('cs.cv') && catSet.has('cs.ai')) score += 3;
  return score;
}

/* ── category inference ── */

function hasTerm(text, term) {
  const escaped = term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/ +/g, '\\s+');
  return new RegExp(`(^|[^a-z0-9])${escaped}([^a-z0-9]|$)`).test(text);
}

function inferCategory(categories, title, abstract) {
  const catSet = new Set(categories.map(c => c.toLowerCase()));
  const text = (title + ' ' + abstract).toLowerCase();
  const hasLlm = catSet.has('cs.cl') || hasTerm(text, 'large language model') || hasTerm(text, 'llm') || hasTerm(text, 'retrieval') || hasTerm(text, 'agent') || hasTerm(text, 'agents') || hasTerm(text, 'code generation');
  const hasCv = catSet.has('cs.cv') || hasTerm(text, 'image') || hasTerm(text, 'vision') || hasTerm(text, 'video') || hasTerm(text, '3d') || hasTerm(text, 'detection') || hasTerm(text, 'segmentation');
  if (hasCv && hasLlm) return 'multimodal';
  if (hasCv) return 'cv';
  return 'llm';
}

function hasKeyword(text, term) {
  if (term === 'autonomous driving') return hasTerm(text, term) || hasTerm(text, 'autonomous-driving');
  return hasTerm(text, term) || hasTerm(text, term + 's');
}

function generateTags(title, abstract) {
  const text = (title + ' ' + (abstract || '')).toLowerCase();
  const tags = new Set();
  const tagMap = {
    benchmark: 'benchmark', diffusion: 'diffusion', agent: 'agents',
    '3d': '3d', privacy: 'privacy', medical: 'medical', video: 'video',
    'autonomous driving': 'autonomous-driving', retrieval: 'retrieval',
    embedding: 'embedding', multimodal: 'multimodal', 'code generation': 'code-generation',
    dataset: 'benchmark', survey: 'survey', generation: 'generation', detection: 'detection',
  };
  for (const [keyword, tag] of Object.entries(tagMap)) {
    if (hasKeyword(text, keyword)) tags.add(tag);
  }
  return [...tags].slice(0, 5);
}

/* ── unavailable Korean summary fallback ── */

function generateSummary() {
  const unavailable = '자동 한국어 요약을 생성하지 못했습니다. 논문 원문과 초록을 확인해 주세요.';
  return {
    summaryKo: unavailable,
    detail: {
      problem: '자동 요약을 제공할 수 없습니다. 연구가 다루는 문제는 논문 원문과 초록에서 확인해 주세요.',
      method: '자동 요약을 제공할 수 없습니다. 제안 방법은 논문 원문과 초록에서 확인해 주세요.',
      takeaway: '자동 요약을 제공할 수 없습니다. 결과와 한계는 논문 원문과 초록에서 확인해 주세요.',
    },
  };
}

/* ── LLM summary via opencode-go ── */

async function summarizeWithLLM(paper, options = {}) {
  const maxRetries = options.maxRetries ?? LLM_MAX_RETRIES;
  const sleep = options.sleep || (ms => new Promise(resolve => setTimeout(resolve, ms)));
  const logger = options.logger || console;
  const sessionId = randomUUID();
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await summarizeWithLLMAttempt(paper, { ...options, sessionId });
    } catch (error) {
      // Retry transient HTTP failures and our per-attempt timeout. Authentication,
      // invalid JSON and other network errors retain their failure behavior.
      const timedOut = error.code === 'LLM_TIMEOUT';
      if ((!timedOut && ![429, 500, 502, 503, 504].includes(error.status)) || attempt >= maxRetries) throw error;
      const retryAfter = error.retryAfter;
      const seconds = Number(retryAfter);
      const serverWait = retryAfter && Number.isFinite(seconds) && seconds >= 0
        ? seconds * 1000
        : Math.max(0, (Date.parse(retryAfter) || 0) - (options.now || Date.now)());
      const delay = Math.max((error.status === 429 ? 10_000 : 5000) * 2 ** attempt, serverWait);
      // Do not retry earlier than Retry-After, or let one paper stall the job.
      if (delay > 60_000) throw error;
      logger.warn(`${timedOut ? 'LLM API timeout' : `LLM API ${error.status}`}; retrying in ${delay / 1000}s (${attempt + 1}/${maxRetries})`);
      await sleep(delay);
    }
  }
}

async function summarizeWithLLMAttempt(paper, options = {}) {
  if (!paper.abstract?.trim()) throw new Error('Missing source abstract for Korean summary');
  const prompt = `다음 arXiv 논문을 한국어로 요약해라. JSON만 반환해라. 과장하지 말고 초록에 없는 내용은 만들지 마라.

제목: ${paper.title}
저자: ${paper.authors}
분야: ${paper.categories.join(', ')}
초록: ${paper.abstract}

형식:
{"summaryKo":"한 문장 요약","detail":{"problem":"1-2문장: 해결하려는 문제","method":"1-2문장: 제안하는 방법","takeaway":"1-2문장: 주요 결과와 한계"}}`;

  const timeoutMs = positiveInteger(options.timeoutMs, LLM_TIMEOUT_MS);
  const fetcher = options.fetcher || fetch;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetcher(OPENCODE_GO_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${API_KEY}`,
        'User-Agent': 'Study-ML-paper-collector/1.0',
        'x-opencode-session': options.sessionId,
      },
      body: JSON.stringify({
        model: OPENCODE_GO_MODEL,
        messages: [{ role: 'user', content: prompt }],
        temperature: 0.3,
      }),
      signal: controller.signal,
    });
    if (!res.ok) {
      const body = await res.json().catch(() => null);
      const type = body?.error?.type;
      // Keep useful error codes without logging arbitrary provider response text.
      const suffix = typeof type === 'string' && /^[A-Za-z0-9_-]{1,80}$/.test(type) ? ` (${type})` : '';
      const hint = res.status === 401
        ? '; check OPENCODE_GO_API_KEY for expiry or revocation in OpenCode Console and replace the local key / GitHub Actions secret if needed'
        : '';
      const error = new Error(`LLM API ${res.status}${suffix}${hint}`);
      error.status = res.status;
      error.retryAfter = res.headers?.get?.('retry-after');
      throw error;
    }
    const data = await res.json();
    const raw = data?.choices?.[0]?.message?.content || '';
    // extract JSON object from response (may be wrapped in markdown fences)
    const match = raw.match(/\{[\s\S]*\}/);
    if (!match) throw new Error('no JSON in LLM response');
    const parsed = JSON.parse(match[0]);
    const summary = normalizeSummary(parsed);
    if (!summary) throw new Error('missing or invalid fields in LLM JSON');
    return summary;
  } catch (error) {
    if (controller.signal.aborted) {
      const timeoutError = new Error(`LLM API timed out after ${timeoutMs}ms`, { cause: error });
      timeoutError.code = 'LLM_TIMEOUT';
      throw timeoutError;
    }
    throw error;
  } finally {
    clearTimeout(timeout);
  }
}

/* ── arXiv feed fetch & parse ── */

function atomEntries(xml) {
  if (!/<feed(?:\s|>)/.test(xml) || !/<\/feed>\s*$/.test(xml) || /<id>[^<]*api\/errors/.test(xml)) {
    const error = new Error('Invalid arXiv Atom feed');
    error.code = 'ARXIV_INVALID_FEED';
    throw error;
  }
  return [...xml.matchAll(/<entry(?:\s[^>]*)?>([\s\S]*?)<\/entry>/g)].map(match => match[1]);
}

async function fetchEntries(query) {
  const url = `${ARXIV_API}?search_query=${encodeURIComponent(query)}&sortBy=submittedDate&sortOrder=descending&max_results=${MAX_RESULTS}`;
  const xml = await arxivClient.fetchText(url, `query=${query}`);
  return atomEntries(xml);
}

async function fetchEntriesByIds(ids) {
  const entries = [];
  for (let offset = 0; offset < ids.length; offset += 50) {
    const batch = ids.slice(offset, offset + 50);
    const params = new URLSearchParams({ id_list: batch.join(','), max_results: String(batch.length) });
    const xml = await arxivClient.fetchText(`${ARXIV_API}?${params}`, 'citation metadata');
    entries.push(...atomEntries(xml));
  }
  return entries;
}

function paperFromEntry(raw) {
  const id = extractArxivId(raw);
  const title = extractTag(raw, 'title').replace(/\s+/g, ' ');
  if (!id || !title) return null;
  const published = extractTag(raw, 'published').substring(0, 10);
  const abstract = extractTag(raw, 'summary').replace(/\s+/g, ' ');
  const categories = extractCategories(raw);
  return {
    id,
    title,
    authors: extractAuthors(raw),
    published,
    category: inferCategory(categories, title, abstract),
    categories,
    abstract,
    tags: [],
    summaryKo: '',
    detail: {},
    sourceUrl: `https://arxiv.org/abs/${id}v1`,
    pdfUrl: `https://arxiv.org/pdf/${id}v1.pdf`,
    _score: computeScore(title, abstract, categories),
  };
}

function dailyFeedPapers(xml, now = new Date()) {
  return atomEntries(xml).flatMap(raw => {
    // Replacements and cross-listings have update dates, not submission dates.
    if (extractTag(raw, 'arxiv:announce_type') !== 'new') return [];
    const paper = paperFromEntry(raw);
    if (!paper) return [];
    const announced = Date.parse(extractTag(raw, 'published'));
    const age = now.getTime() - announced;
    if (!Number.isFinite(age) || age < -86_400_000 || age > 7 * 86_400_000) return [];
    paper.abstract = paper.abstract.replace(/^arXiv:\d{4}\.\d{4,5}v\d+\s+Announce Type:\s*new\s+Abstract:\s*/i, '');
    if (!paper.abstract.trim()) return [];
    const text = `${paper.title} ${paper.abstract}`.toLowerCase();
    if (!LATEST_SEARCHES.some(({ category, terms }) => paper.categories.includes(category)
      && terms.some(term => hasTerm(text, term.toLowerCase())))) return [];
    paper._score = computeScore(paper.title, paper.abstract, paper.categories);
    return [paper];
  });
}

async function collectLatestPapers(now) {
  const seen = new Map();
  try {
    for (const query of CAT_QUERIES) {
      for (const raw of await fetchEntries(query)) {
        const paper = paperFromEntry(raw);
        if (paper && !seen.has(paper.id)) seen.set(paper.id, paper);
      }
    }
    if (!seen.size) throw new Error('No usable latest papers collected; existing data was not overwritten');
    return { seen, metadata: { source: 'arxiv-api', status: 'ok', dateBasis: 'submitted' } };
  } catch (error) {
    if (![406, 429, 500, 502, 503, 504].includes(error.status)
      && !['ARXIV_TIMEOUT', 'ARXIV_NETWORK', 'ARXIV_INVALID_FEED'].includes(error.code)) throw error;
    console.warn(`Latest arXiv API collection failed: ${error.message}; trying the official daily Atom feed`);
    try {
      // The same client retains request spacing and the final Retry-After cooldown.
      const papers = dailyFeedPapers(await arxivClient.fetchText(ARXIV_DAILY_FEED, 'daily Atom feed'), now);
      if (!papers.length) throw new Error('Daily Atom feed contains no recent matching new papers');
      // Discard partial API results so their submission dates are not mixed with announcement dates.
      return {
        seen: new Map(papers.map(paper => [paper.id, paper])),
        metadata: {
          source: 'arxiv-atom', status: 'fallback', dateBasis: 'announced',
          fallbackReason: error.status ? `HTTP ${error.status}` : error.code,
        },
      };
    } catch (feedError) {
      throw new AggregateError([error, feedError], 'Latest collection failed via arXiv API and daily Atom feed; existing data was not overwritten');
    }
  }
}

function addRecommendation(paper, mode, rank) {
  if (!paper.recommendationModes) paper.recommendationModes = [];
  if (!paper.recommendationModes.includes(mode)) paper.recommendationModes.push(mode);
  if (!paper.recommendationRanks) paper.recommendationRanks = {};
  paper.recommendationRanks[mode] = rank;
}

function restorePreviousCitationPapers(selectedById, previousPapers) {
  for (const previous of previousPapers) {
    const modes = (previous.recommendationModes || []).filter(mode => mode !== 'latest');
    if (modes.length === 0) continue;
    const current = selectedById.get(previous.id);
    if (current) {
      for (const mode of modes) addRecommendation(current, mode, previous.recommendationRanks?.[mode] || 999);
      if (!current.metrics && previous.metrics) current.metrics = structuredClone(previous.metrics);
    } else {
      const restored = structuredClone(previous);
      restored.recommendationModes = modes;
      restored.recommendationRanks = Object.fromEntries(modes.map(mode => [mode, previous.recommendationRanks?.[mode] || 999]));
      selectedById.set(previous.id, restored);
    }
  }
}

async function collectPapers(options = {}) {
  const previousPapers = readPreviousPapers(OUTPUT_PATH);
  const previousById = new Map(previousPapers.map(p => [p.id, p]));
  const { seen, metadata: latestMetadata } = await collectLatestPapers(options.now);
  console.error(`Latest candidates: ${seen.size}; source=${latestMetadata.source}; status=${latestMetadata.status}`);

  // Sort first, then prefer papers not shown in the previous generated page.
  const latest = selectFreshFirst(
    [...seen.values()].sort((a, b) => (b._score - a._score) || (b.published > a.published ? 1 : -1)),
    latestPreviousIds(previousPapers),
  );
  latest.forEach((paper, index) => addRecommendation(paper, 'latest', index + 1));

  const selectedById = new Map(latest.map(p => [p.id, p]));
  let citationStatus = options.latestOnly ? 'disabled' : (OPENALEX_API_KEY ? 'ok' : 'missing-key');
  let citationResult = { byMode: {}, windows: {}, queryCount: 0 };
  const citationFallbackModes = [];

  if (!options.latestOnly && latestMetadata.status === 'fallback') {
    citationStatus = 'stale-cache';
    console.warn('arXiv API unavailable; preserving previous citation recommendations');
    restorePreviousCitationPapers(selectedById, previousPapers);
  } else if (!options.latestOnly && OPENALEX_API_KEY) {
    try {
      citationResult = await collectCitationRecommendations(OPENALEX_API_KEY, { now: options.now });
      for (const [mode, recommendations] of Object.entries(citationResult.byMode)) {
        let effective = recommendations;
        if (recommendations.length > 0 && recommendations.every(item => item.citationCount === 0)) {
          const window = citationResult.windows[mode];
          const fallback = latest.filter(item => item.published >= window.from && item.published <= window.to).slice(0, 6);
          if (fallback.length > 0) {
            effective = fallback.map((item, index) => ({ id: item.id, recommendationRank: index + 1, citationCount: 0 }));
            citationFallbackModes.push(mode);
          }
        }
        citationResult.byMode[mode] = effective;
      }

      const citationIds = [...new Set(Object.values(citationResult.byMode).flat().map(p => p.id))];
      const missingIds = citationIds.filter(id => !selectedById.has(id));
      const citationPapers = new Map();
      if (missingIds.length > 0) {
        for (const raw of await fetchEntriesByIds(missingIds)) {
          const paper = paperFromEntry(raw);
          if (paper) citationPapers.set(paper.id, paper);
        }
      }

      for (const [mode, recommendations] of Object.entries(citationResult.byMode)) {
        recommendations.forEach((recommendation, index) => {
          const paper = selectedById.get(recommendation.id) || citationPapers.get(recommendation.id);
          if (!paper) return;
          addRecommendation(paper, mode, recommendation.recommendationRank || index + 1);
          paper.metrics = {
            citationCount: recommendation.citationCount || 0,
            citationSource: 'openalex',
            citationUpdatedAt: new Date().toISOString(),
            ...(recommendation.openAlexId ? { openAlexId: recommendation.openAlexId } : {}),
          };
          selectedById.set(paper.id, paper);
        });
      }
    } catch (error) {
      citationStatus = 'stale-cache';
      console.warn(`Citation collection failed: ${error.message}; preserving previous citation papers`);
      restorePreviousCitationPapers(selectedById, previousPapers);
    }
  } else if (!options.latestOnly) {
    restorePreviousCitationPapers(selectedById, previousPapers);
  }

  const sorted = [...selectedById.values()].sort((a, b) => {
    const aRank = a.recommendationRanks?.latest || 999;
    const bRank = b.recommendationRanks?.latest || 999;
    return (aRank - bRank) || (b.published > a.published ? 1 : -1);
  });

  // Restore cached summaries and tags before recovering source abstracts.
  for (const p of sorted) {
    const cached = reusableSummary(previousById.get(p.id));
    if (cached) {
      p.tags = cached.tags;
      p.summaryKo = cached.summaryKo;
      p.detail = cached.detail;
    }
  }

  // Use already fetched sources before requesting abstracts for restored citations.
  for (const paper of sorted) {
    if (!paper.abstract?.trim() && seen.get(paper.id)?.abstract) paper.abstract = seen.get(paper.id).abstract;
  }
  const missingAbstracts = sorted.filter(p => !normalizeSummary(p) && !p.abstract?.trim());
  if (USE_LLM && missingAbstracts.length && latestMetadata.status !== 'fallback') {
    try {
      const sources = new Map((await fetchEntriesByIds(missingAbstracts.map(p => p.id)))
        .map(paperFromEntry).filter(Boolean).map(p => [p.id, p.abstract]));
      for (const p of missingAbstracts) p.abstract = sources.get(p.id) || '';
    } catch (error) {
      console.warn(`Could not restore source abstracts: ${error.message}`);
    }
  }

  // Summarize with the LLM; otherwise retain a transparent unavailable-summary.
  for (const [index, p] of sorted.entries()) {
    if (p.abstract?.trim() || !Array.isArray(p.tags)) p.tags = generateTags(p.title, p.abstract);
    const currentSummary = normalizeSummary(p);
    if (currentSummary) {
      p.summaryKo = currentSummary.summaryKo;
      p.detail = currentSummary.detail;
      continue;
    }
    const templateSum = generateSummary();
    if (USE_LLM) {
      console.error(`Generating Korean summary for ${p.id} (${index + 1}/${sorted.length})`);
      try {
        const llmSum = await summarizeWithLLM(p);
        p.summaryKo = llmSum.summaryKo;
        p.detail = llmSum.detail;
      } catch (err) {
        console.warn(`LLM summary failed for ${p.id}: ${err.message}; summary unavailable`);
        p.summaryKo = templateSum.summaryKo;
        p.detail = templateSum.detail;
      }
    } else {
      p.summaryKo = templateSum.summaryKo;
      p.detail = templateSum.detail;
    }
  }

  // Strip abstract and _score from output
  for (const p of sorted) {
    delete p.abstract;
    delete p._score;
  }

  return {
    papers: sorted,
    metadata: {
      latest: latestMetadata,
      citation: {
        source: 'OpenAlex',
        status: citationStatus,
        queryCount: citationResult.queryCount,
        windows: citationResult.windows,
        fallbackModes: citationFallbackModes,
      },
    },
  };
}

/* ── output ── */

function serialize(papers, extraMetadata = {}) {
  const available = papers.filter(p => normalizeSummary(p)).length;
  const unavailable = papers.length - available;
  const json = JSON.stringify(papers, null, 2);
  const metadata = JSON.stringify({
    collectedAt: new Date().toISOString(),
    source: 'arXiv',
    note: 'Auto-collected by scripts/collect-papers.mjs. See docs/summary-guidelines.md.',
    summarizer: unavailable ? (available ? 'mixed' : 'unavailable') : (available ? 'llm' : 'unavailable'),
    recommendationVersion: 1,
    ...extraMetadata,
    summary: { total: papers.length, available, unavailable, status: unavailable ? (available ? 'partial' : 'failed') : (available ? 'ok' : 'empty') },
  }, null, 2);
  return `// data/papers.js — Auto-generated by scripts/collect-papers.mjs\n// Run \`node scripts/collect-papers.mjs\` to regenerate.\n/* eslint-disable */\nwindow.PAPERS = ${json};\n\nwindow.PAPER_METADATA = ${metadata};\n`;
}

/* ── main ── */

async function main() {
  if (process.argv.includes('--self-test')) {
    const previous = parsePreviousPaperIds('window.PAPERS = [{"id":"a"},{"id":"b"}];\n\nwindow.PAPER_METADATA = {};');
    assert.deepEqual([...previous], ['a', 'b']);
    assert.deepEqual(selectFreshFirst([{ id: 'a' }, { id: 'c' }, { id: 'b' }, { id: 'd' }], previous, 3).map(p => p.id), ['c', 'd', 'a']);
    assert.deepEqual(citationWindow(7, new Date('2026-07-18T14:00:00Z')), { from: '2026-07-12', to: '2026-07-18' });
    assert.deepEqual(selectCitationPapers([
      { id: 'cv1', category: 'cv', published: '2026-07-01', citationCount: 10 },
      { id: 'cv2', category: 'cv', published: '2026-07-02', citationCount: 9 },
      { id: 'cv3', category: 'cv', published: '2026-07-03', citationCount: 8 },
      { id: 'llm1', category: 'llm', published: '2026-07-01', citationCount: 7 },
      { id: 'llm2', category: 'llm', published: '2026-07-02', citationCount: 6 },
      { id: 'mm1', category: 'multimodal', published: '2026-07-01', citationCount: 5 },
      { id: 'mm2', category: 'multimodal', published: '2026-07-02', citationCount: 4 },
    ], { limit: 6, perCategory: 2, now: new Date('2026-07-18T00:00:00Z') }).map(p => p.id), ['cv1', 'cv2', 'llm1', 'llm2', 'mm1', 'mm2']);
    assert.equal(extractArxivIdFromWork({ locations: [{ landing_page_url: 'https://arxiv.org/abs/2607.12345v2' }] }), '2607.12345');
    assert.match(buildOpenAlexUrl({ apiKey: 'test', category: 'cv', from: '2026-07-12', to: '2026-07-18' }), /from_publication_date%3A2026-07-12/);
    const fixture = JSON.parse(readFileSync('scripts/fixtures/openalex-works.json', 'utf-8'));
    const fixtureResult = await collectCitationRecommendations('test', {
      now: new Date('2026-07-18T00:00:00Z'),
      fetcher: async url => {
        const search = new URL(url).searchParams.get('search') || '';
        const category = search.includes('computer vision') ? 'cv' : (search.includes('large language') ? 'llm' : 'multimodal');
        return { results: fixture[category] };
      },
    });
    for (const payload of [{ error: 'unavailable' }, { results: 'invalid' }, null]) {
      await assert.rejects(collectCitationRecommendations('test', {
        fetcher: async () => payload,
      }), /Invalid OpenAlex/);
    }
    assert.equal(fixtureResult.queryCount, 12);
    assert.deepEqual(Object.keys(fixtureResult.byMode), Object.keys(CITATION_MODES));
    assert.equal(fixtureResult.byMode.week.length, 6);
    assert.deepEqual(fixtureResult.byMode.week.map(p => p.category), ['cv', 'cv', 'llm', 'llm', 'multimodal', 'multimodal']);

    // Citation restoration filters stale latest metadata and preserves current latest ranks.
    const overlap = { id: 'overlap', recommendationModes: ['latest'], recommendationRanks: { latest: 1 } };
    const mixedPrevious = {
      id: 'overlap',
      recommendationModes: ['latest', 'week'],
      recommendationRanks: { latest: 9, week: 3 },
      metrics: { citationCount: 4 },
    };
    const citationOnlyPrevious = {
      id: 'citation-only',
      recommendationModes: ['month', 'year'],
      recommendationRanks: { month: 4, year: 7 },
      summaryKo: '이전 요약',
    };
    const previousForRestore = structuredClone([mixedPrevious, citationOnlyPrevious]);
    const restoredSelection = new Map([[overlap.id, overlap]]);
    restorePreviousCitationPapers(restoredSelection, [mixedPrevious, citationOnlyPrevious]);
    assert.deepEqual(overlap.recommendationRanks, { latest: 1, week: 3 });
    assert.deepEqual(overlap.recommendationModes, ['latest', 'week']);
    assert.deepEqual(restoredSelection.get('citation-only').recommendationModes, ['month', 'year']);
    assert.deepEqual(restoredSelection.get('citation-only').recommendationRanks, { month: 4, year: 7 });
    assert.deepEqual([mixedPrevious, citationOnlyPrevious], previousForRestore);
    const staleMixedSelection = new Map();
    restorePreviousCitationPapers(staleMixedSelection, [mixedPrevious]);
    assert.deepEqual(staleMixedSelection.get('overlap').recommendationModes, ['week']);
    assert.deepEqual(staleMixedSelection.get('overlap').recommendationRanks, { week: 3 });
    assert.deepEqual(mixedPrevious, previousForRestore[0]);

    // Cached summaries use the same strict shape as fresh LLM responses.
    assert.equal(reusableSummary({ summaryKo: 7, detail: { problem: '문제', method: '방법', takeaway: '시사점' } }), null);
    assert.equal(reusableSummary({ summaryKo: '요약', detail: ['문제', '방법', '시사점'] }), null);
    assert.equal(reusableSummary({ summaryKo: '  ', detail: { problem: '문제', method: '방법', takeaway: '시사점' } }), null);
    assert.equal(reusableSummary({ summaryKo: '요약', detail: { problem: '문제', method: null, takeaway: '시사점' } }), null);
    assert.deepEqual(
      reusableSummary({ summaryKo: '  요약  ', detail: { problem: ' 문제 ', method: '방법', takeaway: '시사점', extra: '제외' }, tags: ['tag'] }),
      { tags: ['tag'], summaryKo: '요약', detail: { problem: '문제', method: '방법', takeaway: '시사점' } },
    );

    const summaryFixture = {
      summaryKo: '테스트 요약',
      detail: { problem: '테스트 문제', method: '테스트 방법', takeaway: '테스트 시사점' },
    };
    const retryPaper = { title: 'Retry test', authors: 'Test', categories: ['cs.CL'], abstract: 'Source abstract' };
    for (const status of [429, 500, 502, 503, 504]) {
      const waits = [];
      const requests = [];
      const recovered = await summarizeWithLLM(retryPaper, {
        maxRetries: 3,
        logger: { warn() {} },
        sleep: async ms => waits.push(ms),
        fetcher: async (_url, request) => {
          requests.push(request);
          return requests.length < 4
            ? Response.json({ error: { type: 'server_error' } }, { status })
            : Response.json({ choices: [{ message: { content: JSON.stringify(summaryFixture) } }] });
        },
      });
      assert.deepEqual(recovered, summaryFixture);
      assert.deepEqual(waits, status === 429 ? [10_000, 20_000, 40_000] : [5000, 10_000, 20_000]);
      assert.equal(new Set(requests.map(r => r.headers['x-opencode-session'])).size, 1);
      assert.equal(new Set(requests.map(r => r.signal)).size, 4);
    }
    for (const { status, retryAfter, retries, calls, waits } of [
      { status: 503, retries: 3, calls: 4, waits: [5000, 10_000, 20_000] },
      { status: 503, retries: 0, calls: 1, waits: [] },
      { status: 401, retries: 2, calls: 1, waits: [] },
      { status: 403, retries: 2, calls: 1, waits: [] },
      { status: 400, retries: 2, calls: 1, waits: [] },
      { status: 429, retryAfter: '15', retries: 1, calls: 2, waits: [15_000] },
      { status: 503, retryAfter: 'Wed, 21 Oct 2026 08:30:20 GMT', retries: 1, calls: 2, waits: [20_000] },
      { status: 503, retryAfter: 'invalid', retries: 1, calls: 2, waits: [5000] },
      { status: 429, retryAfter: '120', retries: 2, calls: 1, waits: [] },
    ]) {
      let count = 0;
      const actualWaits = [];
      await assert.rejects(summarizeWithLLM(retryPaper, {
        maxRetries: retries,
        now: () => Date.parse('2026-10-21T08:30:00Z'),
        logger: { warn() {} },
        sleep: async ms => actualWaits.push(ms),
        fetcher: async () => {
          count += 1;
          return Response.json({ error: { type: 'test_error' } }, {
            status, headers: retryAfter ? { 'Retry-After': retryAfter } : {},
          });
        },
      }), error => error.status === status);
      assert.equal(count, calls);
      assert.deepEqual(actualWaits, waits);
    }
    assert.deepEqual(
      await summarizeWithLLM({ title: 'Success test', authors: 'Test', categories: ['cs.CL'], abstract: 'Test abstract' }, {
        timeoutMs: 50,
        fetcher: async (_url, request) => {
          assert.equal(request.headers['User-Agent'], 'Study-ML-paper-collector/1.0');
          assert.equal(JSON.parse(request.body).model, process.env.OPENCODE_GO_MODEL || 'deepseek-v4.1-flash');
          assert.match(request.headers['x-opencode-session'], /^[0-9a-f-]{36}$/);
          return {
            ok: true,
            json: async () => ({ choices: [{ message: { content: JSON.stringify(summaryFixture) } }] }),
          };
        },
      }),
      summaryFixture,
    );
    const fencedSummary = await summarizeWithLLM({ title: 'Fenced test', authors: 'Test', categories: ['cs.CL'], abstract: 'Test abstract' }, {
      timeoutMs: 50,
      fetcher: async () => ({
        ok: true,
        json: async () => ({ choices: [{ message: { content: `\`\`\`json\n${JSON.stringify({ ...summaryFixture, extra: 'ignored', detail: { ...summaryFixture.detail, extra: 'ignored' } })}\n\`\`\`` } }] }),
      }),
    });
    assert.deepEqual(fencedSummary, summaryFixture);
    for (const invalidSummary of [
      { summaryKo: summaryFixture.summaryKo, detail: { problem: '문제' } },
      { summaryKo: summaryFixture.summaryKo, detail: null },
      { summaryKo: 7, detail: summaryFixture.detail },
      { summaryKo: summaryFixture.summaryKo, detail: { problem: '문제', method: null, takeaway: '시사점' } },
      { summaryKo: summaryFixture.summaryKo, detail: ['문제', '방법', '시사점'] },
      { summaryKo: '  ', detail: summaryFixture.detail },
      { summaryKo: summaryFixture.summaryKo, detail: { problem: '문제', method: '  ', takeaway: '시사점' } },
    ]) {
      await assert.rejects(
        summarizeWithLLM({ title: 'Invalid test', authors: 'Test', categories: ['cs.CL'], abstract: 'Test abstract' }, {
          timeoutMs: 50,
          fetcher: async () => ({
            ok: true,
            json: async () => ({ choices: [{ message: { content: JSON.stringify(invalidSummary) } }] }),
          }),
        }),
        /missing or invalid fields in LLM JSON/,
      );
    }
    const unavailableSummary = generateSummary();
    assert.equal(computeScore('Microagent', 'Autonomous reasoning', []), computeScore('', 'Reasoning', []));
    assert.deepEqual(generateTags('Microagent', 'Autonomous reasoning'), []);
    assert.deepEqual(generateTags('Autonomous-driving agents', 'Traffic benchmark'), ['benchmark', 'agents', 'autonomous-driving']);
    for (const status of [400, 401, 403, 429, 503]) {
      const waits = [];
      let calls = 0;
      let canceled = false;
      const fetchResult = fetchJsonWithRetry('https://api.openalex.org/works', {
        sleep: async ms => { waits.push(ms); },
        fetcher: async () => (++calls === 1 ? {
          ok: false, status, headers: new Headers({ 'Retry-After': '3' }),
          body: { cancel: async () => { canceled = true; } },
        } : { ok: true, json: async () => ({ results: [] }) }),
      });
      if (status === 429 || status === 503) {
        assert.deepEqual(await fetchResult, { results: [] });
        assert.deepEqual(waits, [3000]);
        assert.equal(calls, 2);
      } else {
        await assert.rejects(fetchResult, new RegExp(`OpenAlex API ${status}`));
        assert.deepEqual(waits, []);
        assert.equal(calls, 1);
      }
      assert.equal(canceled, true);
    }
    assert.match(unavailableSummary.summaryKo, /원문과 초록/);
    assert.equal(normalizeSummary(unavailableSummary), null);
    assert.equal(reusableSummary(unavailableSummary), null);
    assert.equal(normalizeSummary({ ...summaryFixture, summaryKo: 'English-only summary' }), null);
    await assert.rejects(summarizeWithLLM({ ...summaryFixture, title: 'No abstract' }), /Missing source abstract/);
    await assert.rejects(summarizeWithLLM({ title: 'API error', authors: 'Test', categories: ['cs.CL'], abstract: 'Source abstract' }, {
      fetcher: async () => ({ ok: false, status: 400, json: async () => ({ error: { type: 'MissingSessionID', message: 'private response text' } }) }),
    }), error => error.message === 'LLM API 400 (MissingSessionID)');
    await assert.rejects(summarizeWithLLM({ title: 'Expired key', authors: 'Test', categories: ['cs.CL'], abstract: 'Source abstract' }, {
      fetcher: async () => ({ ok: false, status: 401, json: async () => ({ error: { type: 'authentication_error', message: 'private response text' } }) }),
    }), error => error.message.includes('LLM API 401 (authentication_error)')
      && error.message.includes('OPENCODE_GO_API_KEY')
      && !error.message.includes('private response text'));
    assert.deepEqual(Object.keys(unavailableSummary.detail).sort(), ['method', 'problem', 'takeaway']);
    assert.ok(Object.values(unavailableSummary.detail).every(value => typeof value === 'string' && value.trim()));
    // Both connection and response-body stalls must get a fresh timeout on retry.
    for (const phase of ['fetch', 'body']) {
      for (const { maxRetries, recover, expectedCalls } of [
        { maxRetries: 3, recover: true, expectedCalls: 4 },
        { maxRetries: 3, recover: false, expectedCalls: 4 },
        { maxRetries: 0, recover: false, expectedCalls: 1 },
      ]) {
        const requests = [];
        const waits = [];
        const warnings = [];
        const result = summarizeWithLLM(retryPaper, {
          maxRetries,
          timeoutMs: 5,
          sleep: async ms => {
            assert.equal(requests.at(-1).signal.aborted, true);
            waits.push(ms);
          },
          logger: { warn: message => warnings.push(message) },
          fetcher: async (_url, request) => {
            requests.push(request);
            assert.equal(request.signal.aborted, false);
            if (recover && requests.length === 4) {
              return Response.json({ choices: [{ message: { content: JSON.stringify(summaryFixture) } }] });
            }
            const stall = () => new Promise((resolve, reject) => {
              request.signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
            });
            return phase === 'fetch' ? stall() : { ok: true, json: stall };
          },
        });
        if (recover) {
          assert.deepEqual(await result, summaryFixture);
        } else {
          await assert.rejects(result, error => error.code === 'LLM_TIMEOUT'
            && error.message === 'LLM API timed out after 5ms');
        }
        assert.equal(requests.length, expectedCalls);
        assert.deepEqual(waits, maxRetries ? [5000, 10_000, 20_000] : []);
        assert.equal(warnings.length, maxRetries);
        assert.ok(warnings.every(message => message.startsWith('LLM API timeout; retrying')));
        assert.equal(new Set(requests.map(r => r.signal)).size, expectedCalls);
        assert.equal(new Set(requests.map(r => r.headers['x-opencode-session'])).size, 1);
      }
    }
    let clock = 0;
    const delays = [];
    const statuses = [429, 200, 200];
    const retryClient = createArxivClient({
      fetcher: async (_url, request) => {
        assert.match(request.headers.Accept, /application\/atom\+xml/);
        assert.match(request.headers.Accept, /application\/xml/);
        assert.match(request.headers.Accept, /\*\/\*/);
        assert.match(request.headers['User-Agent'], /^Study-ML-paper-collector\/1\.0/);
        const status = statuses.shift();
        return {
          ok: status === 200,
          status,
          headers: { get: name => name === 'retry-after' && status === 429 ? '7' : null },
        };
      },
      sleep: async ms => { delays.push(ms); clock += ms; },
      now: () => clock,
      requestTimeoutMs: 50,
      minIntervalMs: 3000,
      baseRetryMs: 5000,
      rateLimitRetryMs: 5000,
      maxRetries: 2,
      logger: { warn() {} },
    });
    assert.equal((await retryClient.fetch('test:first')).status, 200);
    assert.equal((await retryClient.fetch('test:second')).status, 200);
    assert.deepEqual(delays, [7000, 3000]);

    // A shared-IP 429 without Retry-After receives a longer cooldown than
    // ordinary transient failures, matching the GitHub Actions failure mode.
    let limitedClock = 0;
    const limitedDelays = [];
    const limitedStatuses = [429, 429, 200];
    const limitedClient = createArxivClient({
      fetcher: async () => {
        const status = limitedStatuses.shift();
        return { ok: status === 200, status, headers: { get: () => null } };
      },
      sleep: async ms => { limitedDelays.push(ms); limitedClock += ms; },
      now: () => limitedClock,
      requestTimeoutMs: 50,
      minIntervalMs: 0,
      rateLimitRetryMs: 30_000,
      maxRetries: 2,
      logger: { warn() {} },
    });
    assert.equal((await limitedClient.fetch('test:shared-ip-limit')).status, 200);
    assert.deepEqual(limitedDelays, [30_000, 60_000]);

    // A timeout between rate-limit responses must not shorten the cooldown.
    let mixedClock = 0;
    let mixedCalls = 0;
    const mixedDelays = [];
    const mixedWarnings = [];
    const mixedClient = createArxivClient({
      fetcher: async (_url, { signal }) => {
        mixedCalls += 1;
        if (mixedCalls === 2) return new Promise((resolve, reject) => {
          signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
        });
        return new Response('', { status: mixedCalls === 4 ? 200 : 429 });
      },
      sleep: async ms => { mixedDelays.push(ms); mixedClock += ms; },
      now: () => mixedClock,
      minIntervalMs: 0,
      requestTimeoutMs: 5,
      maxRetries: 3,
      logger: { warn: message => mixedWarnings.push(message) },
    });
    assert.equal(await mixedClient.fetchText('test:mixed-failures'), '');
    assert.deepEqual(mixedDelays, [30_000, 60_000, 120_000]);
    assert.match(mixedWarnings[1], /timeout after 5ms/);

    // A terminal error still delays the next request, including a fallback feed.
    for (const { status, retryAfter, delay } of [
      { status: 429, retryAfter: '90', delay: 90_000 },
      { status: 429, retryAfter: null, delay: 30_000 },
      { status: 503, retryAfter: 'Wed, 28 Oct 2026 08:31:00 GMT', delay: 60_000 },
      { status: 406, retryAfter: null, delay: 3000 },
    ]) {
      let nextClock = Date.parse('2026-10-28T08:30:00Z');
      let nextCalls = 0;
      const nextDelays = [];
      const nextClient = createArxivClient({
        fetcher: async () => new Response('', {
          status: ++nextCalls === 1 ? status : 200,
          headers: retryAfter ? { 'Retry-After': retryAfter } : {},
        }),
        maxRetries: 0,
        now: () => nextClock,
        sleep: async ms => { nextDelays.push(ms); nextClock += ms; },
      });
      await assert.rejects(nextClient.fetchText('test:api'), error => error.status === status);
      assert.equal(await nextClient.fetchText('test:fallback'), '');
      assert.equal(nextCalls, 2);
      assert.deepEqual(nextDelays, [delay]);
    }

    const dailyEntry = `<entry>
      <id>oai:arXiv.org:2610.30001v1</id><title type="text">Vision &amp; benchmark &lt;1&gt; &#945;</title>
      <published>2026-10-28T00:00:00-04:00</published>
      <summary>arXiv:2610.30001v1 Announce Type: new\nAbstract: Actual video research &amp; evaluation.</summary>
      <category term="cs.CV"/><arxiv:announce_type>new</arxiv:announce_type>
      <dc:creator>First Author, Second Author</dc:creator>
    </entry>`;
    const feedNow = new Date('2026-10-28T08:30:00Z');
    const [dailyPaper] = dailyFeedPapers(`<feed>${dailyEntry}</feed>`, feedNow);
    assert.equal(dailyPaper.id, '2610.30001');
    assert.equal(dailyPaper.title, 'Vision & benchmark <1> α');
    assert.equal(dailyPaper.authors, 'First Author, Second Author');
    assert.equal(dailyPaper.abstract, 'Actual video research & evaluation.');
    assert.equal(dailyPaper.published, '2026-10-28');
    assert.equal(dailyPaper.sourceUrl, 'https://arxiv.org/abs/2610.30001v1');
    for (const excluded of [
      dailyEntry.replace('<arxiv:announce_type>new', '<arxiv:announce_type>replace'),
      dailyEntry.replace('<arxiv:announce_type>new', '<arxiv:announce_type>cross'),
      dailyEntry.replace('2026-10-28T00:00:00-04:00', '2026-10-10T00:00:00-04:00'),
      dailyEntry.replace('2026-10-28T00:00:00-04:00', 'invalid'),
      dailyEntry.replace('term="cs.CV"', 'term="math.AP"'),
      dailyEntry.replace(/<title[\s\S]*?<\/title>/, '<title>Irrelevant</title>')
        .replace(/<summary>[\s\S]*?<\/summary>/, '<summary>Unrelated study</summary>'),
    ]) assert.deepEqual(dailyFeedPapers(`<feed>${excluded}</feed>`, feedNow), []);
    for (const invalidFeed of ['<html>maintenance</html>', '<feed><entry>', '<feed><entry><id>http://arxiv.org/api/errors#x</id></entry></feed>']) {
      assert.throws(() => dailyFeedPapers(invalidFeed, feedNow), error => error.code === 'ARXIV_INVALID_FEED');
    }

    // A response whose headers arrive before a stalled body is still bounded and retried.
    let bodyCalls = 0;
    let bodyAborted = false;
    const bodyClient = createArxivClient({
      fetcher: async (_url, request) => {
        bodyCalls += 1;
        if (bodyCalls === 1) {
          return {
            ok: true,
            status: 200,
            headers: { get: () => null },
            text: () => new Promise((resolve, reject) => {
              request.signal.addEventListener('abort', () => {
                bodyAborted = true;
                reject(new Error('body aborted'));
              }, { once: true });
            }),
          };
        }
        return { ok: true, status: 200, headers: { get: () => null }, text: async () => '<feed />' };
      },
      sleep: async () => {},
      minIntervalMs: 0,
      baseRetryMs: 0,
      requestTimeoutMs: 5,
      maxRetries: 1,
      logger: { warn() {} },
    });
    assert.equal(await bodyClient.fetchText('test:body'), '<feed />');
    assert.equal(bodyCalls, 2);
    assert.equal(bodyAborted, true);

    let badRequestCalls = 0;
    const noRetryClient = createArxivClient({
      fetcher: async () => { badRequestCalls += 1; return { ok: false, status: 400, headers: { get: () => null } }; },
      sleep: async () => {},
      minIntervalMs: 0,
      requestTimeoutMs: 50,
      maxRetries: 2,
      logger: { warn() {} },
    });
    await assert.rejects(noRetryClient.fetch('test:bad-request'), /arXiv API error 400/);
    assert.equal(badRequestCalls, 1);
    console.log('self-test passed');
    return;
  }

  const dryRun = process.argv.includes('--dry-run');
  const latestOnly = process.argv.includes('--latest-only');

  console.error(USE_LLM ? `Using LLM: ${OPENCODE_GO_MODEL} (timeout ${LLM_TIMEOUT_MS}ms)` : 'No API key found; using source-directed unavailable summaries');

  if (!OPENALEX_API_KEY && !latestOnly) console.error('No OPENALEX_API_KEY found; preserving cached citation recommendations');

  const result = await collectPapers({ latestOnly });
  const papers = result.papers;

  if (papers.length === 0) {
    console.error('Warning: no papers collected. Output will be empty.');
  }

  const output = serialize(papers, result.metadata);
  const unavailable = papers.filter(p => !normalizeSummary(p)).length;
  console.error(`Korean summaries: ${papers.length - unavailable}/${papers.length} available; ${unavailable} unavailable`);
  if (process.argv.includes('--require-summaries') && (unavailable || papers.length === 0)) {
    throw new Error('Required Korean summaries are incomplete; existing data was not overwritten');
  }

  if (dryRun) {
    console.log(output);
  } else {
    writeFileSync(OUTPUT_PATH, output, 'utf-8');
    console.log(`Written ${papers.length} papers to ${OUTPUT_PATH}`);
  }
}

main().catch(err => {
  console.error('collect-papers.mjs failed:', err);
  process.exit(1);
});
