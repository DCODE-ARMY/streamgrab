/**
 * Deep Page Recovery Scanner utilities.
 * Recovers stream URLs from:
 *  1. Browser Resource Timing API (performance.getEntriesByType('resource')) — works on already-open tabs
 *  2. Inline <script> blocks (including JSON-escaped https:\/\/... URLs and player vars) — works even before pressing Play
 *  3. Player element data-* attributes (data-src, data-hls, data-stream, data-file, etc.).
 */

import { classifyNetworkMedia, normalizeUrlForDedup } from './mediaClassifier.js';

const MAX_SCRIPT_CHARS = 300_000; // Skip huge minified vendor bundles (>300 KB) for instant scanning

// Matches full http(s) URLs ending in or carrying .m3u8 / .mpd / .mp4 / .webm (after normalizing JSON-escaped slashes)
const ABS_MEDIA_URL_RE = /https?:\/\/[^\s"'`<>\\)]+?(?:\.(?:m3u8|mpd|mp4|webm|m4v|mov)(?:[^\s"'`<>\\)]*)?|(?:\/m3u8|format=m3u8|format=mpd)[^\s"'`<>\\)]*)/gi;

// Matches common inline player config assignments with relative paths: var hlsUrl = '/path/video.m3u8?tok=1'
const REL_MANIFEST_ASSIGN_RE = /(?:hlsUrl|hls_url|m3u8Url|m3u8|manifestUrl|manifest|streamUrl|stream_url|videoUrl|video_url|source|file|src)\s*[:=]\s*["'`]((?:\/|\.\.?\/)[^"'`\s<>]+?\.(?:m3u8|mpd|mp4|webm)(?:\?[^"'`\s<>]*)?)["'`]/gi;

function normalizeJsonEscapes(str) {
  if (!str || typeof str !== 'string') return '';
  return str
    .replace(/\\\//g, '/')
    .replace(/\\u0026/gi, '&')
    .replace(/\\u003d/gi, '=')
    .replace(/\\u002f/gi, '/');
}

function unescapeUrl(raw) {
  if (!raw || typeof raw !== 'string') return '';
  return normalizeJsonEscapes(raw)
    .replace(/&amp;/gi, '&')
    .replace(/[,;.)\]]+$/, '')
    .trim();
}

function tryClassifyAndPush(rawUrl, baseUrl, source, seen, results, extra = {}) {
  const cleaned = unescapeUrl(rawUrl);
  if (!cleaned || cleaned.length > 2048) return;

  let resolved;
  try {
    resolved = new URL(cleaned, baseUrl || undefined).href;
  } catch {
    return;
  }
  if (!/^https?:/i.test(resolved)) return;

  const classified = classifyNetworkMedia({ url: resolved, statusCode: 200 });
  if (!classified || classified.kind === 'segment') return;

  const norm = normalizeUrlForDedup(resolved);
  if (seen.has(norm)) return;
  seen.add(norm);

  results.push({
    url: resolved,
    kind: classified.kind,
    ext: classified.ext,
    source,
    ...extra,
  });
}

/**
 * Extracts stream URLs from resource entries ({ name, startedAt? }) or bare URL strings.
 * startedAt (epoch ms) lets the caller tell apart pages visited within one document.
 */
export function extractStreamsFromResources(entries, baseUrl = '') {
  const results = [];
  const seen = new Set();
  if (!Array.isArray(entries)) return results;

  for (const entry of entries) {
    const name = typeof entry === 'string' ? entry : entry?.name;
    if (!name || typeof name !== 'string') continue;
    const extra = entry?.startedAt ? { startedAt: entry.startedAt } : {};
    tryClassifyAndPush(name, baseUrl, 'perf-resource', seen, results, extra);
  }
  return results;
}

/**
 * Extracts stream URLs from an inline <script> text block (handling JSON-escaped slashes & relative player vars).
 */
export function extractStreamsFromScriptText(scriptText, baseUrl = '') {
  const results = [];
  const seen = new Set();
  if (!scriptText || typeof scriptText !== 'string' || scriptText.length > MAX_SCRIPT_CHARS) {
    return results;
  }

  // Fast pre-filter before running regexes (leading dot prevents 'mov' matching 'remove')
  if (!/(?:m3u8|mpd|\.(?:mp4|webm|m4v|mov)\b)/i.test(scriptText)) {
    return results;
  }

  const normalizedText = normalizeJsonEscapes(scriptText);

  ABS_MEDIA_URL_RE.lastIndex = 0;
  let m;
  let hits = 0;
  while ((m = ABS_MEDIA_URL_RE.exec(normalizedText)) !== null && hits < 30) {
    tryClassifyAndPush(m[0], baseUrl, 'inline-script', seen, results);
    hits++;
  }

  if (baseUrl) {
    REL_MANIFEST_ASSIGN_RE.lastIndex = 0;
    while ((m = REL_MANIFEST_ASSIGN_RE.exec(normalizedText)) !== null && hits < 40) {
      tryClassifyAndPush(m[1], baseUrl, 'inline-script', seen, results);
      hits++;
    }
  }

  return results;
}

/**
 * Extracts stream URLs from DOM data-* attribute values.
 */
export function extractStreamsFromAttributeValues(values, baseUrl = '') {
  const results = [];
  const seen = new Set();
  if (!Array.isArray(values)) return results;
  for (const val of values) {
    if (!val || typeof val !== 'string') continue;
    if (/(?:m3u8|mpd|\.(?:mp4|webm|m4v|mov)\b)/i.test(val)) {
      tryClassifyAndPush(val, baseUrl, 'dom-attr', seen, results);
    }
  }
  return results;
}
