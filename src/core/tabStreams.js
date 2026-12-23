/**
 * Per-tab stream bookkeeping: which page a stream belongs to, and in what order to list them.
 *
 * A tab holds one state per loaded document. Within a document, single-page sites change the
 * URL without reloading, so every stream also carries the pageKey it was seen on. Streams of
 * the current page are listed first; the rest are "earlier" and are capped.
 *
 * Pure data in / data out (no chrome.* calls) so it can be unit tested. State must stay
 * JSON-serialisable because it is persisted to chrome.storage.session.
 */

import { normalizeUrlForDedup, scoreCandidate } from './mediaClassifier.js';

export const MAX_EARLIER_STREAMS = 12;
export const MAX_ARCHIVED_DOCS = 5;

// Players often request the next video just before the site calls pushState.
const PAGE_HANDOFF_MS = 1500;
// On pages that never change URL, a stream this much older than the newest video loses rank.
const STALE_AFTER_MS = 30_000;
const STALE_PENALTY = 40;
const SUBSTANTIAL_BYTES = 5 * 1024 * 1024;

const SIGNING_PARAM_RE =
  /^(?:token|tok|expires?|exp|sig|signature|hash|md5|hdne[at]|hdnts|policy|key-pair-id|x-amz-.+|st|auth|auth_?key|validfrom|validto|ttl|nonce)$/i;

export function createTabState(tabId) {
  return {
    tabId,
    documentId: '',
    docPageKey: '',   // page the document was originally loaded on
    pageKey: '',      // page currently shown (changes on SPA navigation)
    pageUrl: '',
    pageTitle: '',
    prevTitle: '',
    titleChangedAt: 0,
    pageEnteredAt: 0,
    spaNavigated: false,
    titleCandidates: null,
    nowPlaying: null,
    streams: [],
    childVariantUrls: [],
    earlierDropped: false, // some earlier streams were pruned or cleared: page rescans must not re-add them
    mseActive: false,
    mseTracks: [],
    mseFrameId: 0,
    drmDetected: false,
    drmSystem: '',
    updatedAt: Date.now(),
    archive: [],      // states of previous documents, for back/forward cache restores
  };
}

/** Identity of a page: ignores #anchors and timestamp params, keeps hash-router paths. */
export function pageKeyFor(url) {
  if (!url) return '';
  let hash = '';
  try {
    const h = new URL(url).hash;
    if (/^#(?:!|\/)/.test(h)) hash = h;
  } catch {
    return url;
  }
  return normalizeUrlForDedup(url) + hash;
}

function withoutSigning(url) {
  try {
    const u = new URL(url);
    for (const key of Array.from(u.searchParams.keys())) {
      if (SIGNING_PARAM_RE.test(key)) u.searchParams.delete(key);
    }
    return normalizeUrlForDedup(u.href);
  } catch {
    return url || '';
  }
}

/** True when two URLs differ only in expiring signature/token parameters. */
export function isSameSignedStream(a, b) {
  return withoutSigning(a) === withoutSigning(b);
}

function moveToCurrentPage(st, stream, at) {
  stream.pageKey = st.pageKey;
  stream.pageTitle = '';
  stream.homedAt = at;
}

/** A genuine new sighting (network/player) proves the stream is in use on the current page. */
export function markSeenOnCurrentPage(st, stream, at = Date.now()) {
  if (stream.pageKey !== st.pageKey) moveToCurrentPage(st, stream, at);
}

export function noteTitle(st, title, at = Date.now()) {
  if (!title || title === st.pageTitle) return;
  st.prevTitle = st.pageTitle;
  st.pageTitle = title;
  st.titleChangedAt = at;
}

/**
 * Switch the tab to another page of the same document (pushState, popstate, hash route).
 * Returns true when the page really changed.
 */
export function enterPage(st, url, at = Date.now()) {
  const key = pageKeyFor(url);
  if (!key) return false;
  st.pageUrl = url;
  if (key === st.pageKey) return false;

  if (!st.pageKey) {
    // First time we learn the URL of a tab that was open before we started tracking it
    st.pageKey = key;
    st.docPageKey = key;
    st.pageEnteredAt = at;
    for (const s of st.streams) if (!s.pageKey) s.pageKey = key;
    return false;
  }

  const oldKey = st.pageKey;
  const titleAlreadyNew = st.prevTitle && at - st.titleChangedAt < PAGE_HANDOFF_MS;
  const oldTitle = titleAlreadyNew ? st.prevTitle : st.pageTitle;

  st.pageKey = key;
  st.pageEnteredAt = at;
  st.spaNavigated = true;
  st.nowPlaying = null;
  st.titleCandidates = null;

  for (const s of st.streams) {
    if (s.pageKey !== oldKey) continue;
    if (s.homedAt >= at - PAGE_HANDOFF_MS) moveToCurrentPage(st, s, s.homedAt);
    else s.pageTitle = oldTitle || s.pageTitle;
  }
  pruneEarlierStreams(st);
  return true;
}

function toArchived(st) {
  const { archive: _drop, ...rest } = st;
  return {
    ...rest,
    // A bfcache page keeps its blob: URLs alive, so only their text is worth keeping
    streams: st.streams.map((s) => ({ ...s, manifestText: s.url?.startsWith('blob:') ? s.manifestText : null })),
  };
}

/**
 * Main-frame document commit. Returns the state to use from now on: the archived one when the
 * browser restored a page from the back/forward cache (no network requests happen then, so
 * nothing would be re-detected), otherwise a fresh one.
 */
export function commitDocument(prev, { tabId, documentId = '', url = '', timeStamp = Date.now() }) {
  const archive = prev ? [toArchived(prev), ...(prev.archive || [])] : [];
  const restored = documentId ? archive.find((a) => a.documentId === documentId) : null;

  const st = restored ? { ...restored } : createTabState(tabId);
  st.documentId = documentId;
  st.archive = archive
    .filter((a) => a !== restored && a.documentId && (a.streams.length > 0 || a.mseActive || a.drmDetected))
    .slice(0, MAX_ARCHIVED_DOCS);

  enterPage(st, url, timeStamp);
  if (prev && !restored) {
    // Responses can be reported before the commit itself; keep those of the new document,
    // plus the navigation request when the tab was pointed straight at a video file.
    const early = prev.streams.filter(
      (s) => (documentId && (s.documentId === documentId || s.parentDocumentId === documentId)) || (url && s.url === url)
    );
    for (const s of early) moveToCurrentPage(st, s, timeStamp);
    st.streams = early;
  }
  return st;
}

function childNormsOf(st) {
  const out = new Set();
  for (const s of st.streams) {
    if (s.isMaster) for (const u of s.childUrls || []) out.add(normalizeUrlForDedup(u));
  }
  return out;
}

/** Forget variants whose master is gone, otherwise they would stay hidden for good. */
function dropOrphanVariants(st) {
  const known = childNormsOf(st);
  st.streams = st.streams.filter((s) => !s.isSubVariant || known.has(s.normUrl));
  st.childVariantUrls = st.childVariantUrls.filter((u) => known.has(u));
}

function pruneEarlierStreams(st, max = MAX_EARLIER_STREAMS) {
  const earlier = st.streams
    .filter((s) => s.pageKey !== st.pageKey && !s.isSubVariant)
    .sort((a, b) => (b.homedAt || 0) - (a.homedAt || 0));
  if (earlier.length > max) {
    const drop = new Set(earlier.slice(max));
    st.streams = st.streams.filter((s) => !drop.has(s));
    st.earlierDropped = true;
  }
  dropOrphanVariants(st);
}

export function clearEarlierStreams(st) {
  st.earlierDropped = true;
  st.streams = st.streams.filter((s) => s.pageKey === st.pageKey);
  dropOrphanVariants(st);
}

/** Enforce the hard cap: earlier streams go first, then the lowest ranked. Never drops `keep`. */
export function trimStreams(st, max, keep = null) {
  if (st.streams.length <= max) return;
  const order = st.streams.slice().sort((a, b) =>
    (b === keep) - (a === keep) ||
    (b.pageKey === st.pageKey) - (a.pageKey === st.pageKey) ||
    scoreCandidate(b) - scoreCandidate(a) ||
    (b.lastSeen || 0) - (a.lastSeen || 0)
  );
  const kept = new Set(order.slice(0, max));
  st.streams = st.streams.filter((s) => kept.has(s));
}

function matchesNowPlaying(s, np) {
  if (!np) return false;
  if (np.url && !np.url.startsWith('blob:') && normalizeUrlForDedup(np.url) === s.normUrl) return true;
  return np.duration > 0 && s.duration > 0 && Math.abs(np.duration - s.duration) <= Math.max(1, s.duration * 0.005);
}

/** Record the main video element of the page: { url, duration } (or null when there is none). */
export function applyNowPlaying(st, np) {
  st.nowPlaying = np || null;
  if (!np) return;
  const matches = st.streams.filter((s) => !s.isSubVariant && matchesNowPlaying(s, np));
  if (matches.length === 1 && matches[0].pageKey !== st.pageKey) {
    // The site changed the URL while the same video kept playing
    moveToCurrentPage(st, matches[0], Date.now());
  }
}

function isSubstantial(s) {
  return s.kind !== 'direct' || !s.size || s.size >= SUBSTANTIAL_BYTES;
}

/** Visible streams, best first: current page (playing video first), then earlier pages, newest first. */
export function rankStreams(st) {
  if (!st) return [];
  const visible = st.streams.filter((s) => !s.isSubVariant);
  const current = visible.filter((s) => s.pageKey === st.pageKey);
  const earlier = visible.filter((s) => s.pageKey !== st.pageKey);

  const newest = Math.max(0, ...current.filter(isSubstantial).map((s) => s.lastSeen || 0));
  const rank = (s) =>
    scoreCandidate(s) - (s.lastSeen && newest - s.lastSeen > STALE_AFTER_MS ? STALE_PENALTY : 0);
  const playing = (s) => matchesNowPlaying(s, st.nowPlaying);

  current.sort((a, b) =>
    playing(b) - playing(a) || rank(b) - rank(a) || (b.lastSeen || 0) - (a.lastSeen || 0)
  );
  earlier.sort((a, b) =>
    (b.homedAt || 0) - (a.homedAt || 0) || scoreCandidate(b) - scoreCandidate(a)
  );

  return [
    ...current.map((s) => ({ ...s, manifestText: undefined, isCurrentPage: true, isNowPlaying: playing(s) })),
    ...earlier.map((s) => ({ ...s, manifestText: undefined, isCurrentPage: false, isNowPlaying: false })),
  ];
}

export function countCurrentStreams(st) {
  if (!st) return 0;
  return st.streams.filter((s) => !s.isSubVariant && !s.hasDrm && s.pageKey === st.pageKey).length;
}
