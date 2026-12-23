/**
 * StreamGrab MV3 background service worker.
 *
 * Detects media requests, keeps the per-tab stream lists (see core/tabStreams.js), starts downloads,
 * and routes them to the offscreen engine or the native companion.
 *
 *  - The worker can be stopped at any time: every handler awaits readyPromise, and tab state, jobs,
 *    download ids and header rules are persisted to chrome.storage.session.
 *  - Captured credentials (Authorization, X-*) are only ever sent to the host they were captured for.
 *  - A Referer the browser did not send is never invented.
 *  - Manifests are not fetched until the user opens the popup or starts a download.
 *  - A finished file is kept in OPFS until it is saved, so a failed save can be retried.
 */

import {
  classifyNetworkMedia,
  getHeaderValue,
  normalizeUrlForDedup,
  inferDirectExt,
} from '../core/mediaClassifier.js';
import {
  dropStaleMetadata,
  extractBestTitle,
  extractFilenameFromUrl,
  buildOutputFilename,
  sanitizeFilename,
} from '../core/titleCleaner.js';
import {
  selectDefaultHlsAudioUrl,
  getQualityTier,
  pickVariantByQualityPref,
} from '../core/hlsParser.js';
import { probeManifest } from '../core/manifestProbe.js';
import { splitHistory } from '../core/jobHistory.js';
import {
  applyNowPlaying,
  clearEarlierStreams,
  commitDocument,
  countCurrentStreams,
  createTabState,
  enterPage,
  isSameSignedStream,
  markSeenOnCurrentPage,
  noteTitle,
  rankStreams,
  trimStreams,
} from '../core/tabStreams.js';

const BUILTIN_COMPANION_TOKEN =
  typeof __STREAMGRAB_COMPANION_TOKEN__ === 'string' ? __STREAMGRAB_COMPANION_TOKEN__ : '';

const DEFAULT_SETTINGS = {
  concurrency: 8,
  instantClick: false,
  preferCompanion: true,
  preferredQuality: 'best',
  maxWasmMb: 300,
  saveMode: 'auto',
  saveModeBeforeAsk: 'auto', // restored when "Ask where to save" is unticked
  customFolderName: '',
  subfolder: '',
  companionUrl: 'http://127.0.0.1:47892',
  companionToken: '',       // Only stores user-typed override; empty -> uses fresh BUILTIN_COMPANION_TOKEN
};

const FORWARDABLE_CUSTOM_HEADERS = new Set([
  'x-token',
  'x-auth-token',
  'x-api-key',
  'x-playback-session-id',
  'x-requested-with',
  'x-signature',
  'x-session-id',
  'x-access-token',
]);

const MAX_REQUEST_CACHE = 400;
const MAX_STREAMS_PER_TAB = 40;
const MAX_CHILD_VARIANTS_PER_TAB = 200;
const MAX_HISTORY_JOBS = 40;

const requestHeadersCache = new Map(); // requestId -> CapturedHeaders
const tabStates = new Map();           // tabId -> TabMediaState
const tabOriginMap = new Map();        // tabId -> origin (to match requests from site service workers)
const jobs = new Map();                // jobId -> JobRecord
const downloadIdToJob = new Map();     // chromeDownloadId -> { jobId, blobUrl, ruleKey, isSecondary }
const activeDnrRules = new Map();      // ruleKey -> ruleId
const removedCompanionJobs = new Set(); // removed here, but the companion has not confirmed yet

let nextDnrRuleId = 10000;
let settings = { ...DEFAULT_SETTINGS };
let offscreenCreating = null;
let offscreenPort = null;
let orphanCheckTimer = null;

// ---------------------------------------------------------------------------
// Initialization & Persistence
// ---------------------------------------------------------------------------
async function initServiceWorker() {
  try {
    const stored = await chrome.storage.local.get(['streamgrab_settings', 'removed_companion_jobs']);
    for (const id of stored?.removed_companion_jobs || []) removedCompanionJobs.add(id);
    if (stored?.streamgrab_settings) {
      settings = { ...DEFAULT_SETTINGS, ...stored.streamgrab_settings };
    }
  } catch {
    // Use defaults
  }

  try {
    const data = await chrome.storage.session.get(null);
    if (data && typeof data === 'object') {
      for (const [key, val] of Object.entries(data)) {
        if (key.startsWith('sg_tab_') && val && typeof val === 'object') {
          const tid = Number(key.slice('sg_tab_'.length));
          if (Number.isFinite(tid)) tabStates.set(tid, val);
        }
      }
      const savedJobs = Array.isArray(data.sg_jobs) ? data.sg_jobs : data.streamgrab_jobs;
      if (Array.isArray(savedJobs)) {
        for (const j of savedJobs) {
          if (j?.jobId) jobs.set(j.jobId, j);
        }
      }
      const dlMap = data.sg_dl_map || data.streamgrab_dl_map;
      if (dlMap) {
        for (const [dlId, info] of Object.entries(dlMap)) {
          downloadIdToJob.set(Number(dlId), info);
        }
      }
      const dnrMap = data.sg_dnr_map || data.streamgrab_dnr_map;
      if (dnrMap) {
        for (const [rk, rid] of Object.entries(dnrMap)) {
          activeDnrRules.set(rk, Number(rid));
          nextDnrRuleId = Math.max(nextDnrRuleId, Number(rid) + 1);
        }
      }
    }
  } catch {
    // Fresh session
  }

  // Only clear unused DNR session rules — preserve rules belonging to active/paused jobs or active downloads
  await clearUnusedDnrRules();
  await applyActionClickMode();
  await updateBadgeForTab();

  // Only wake/poll companion at startup if a restored companion job is still actively downloading
  const hasRunningCompanion = Array.from(jobs.values()).some(
    (j) => j.engine === 'companion' && (j.status === 'downloading' || j.status === 'paused')
  );
  if (hasRunningCompanion) {
    startCompanionPolling();
  }
}

const readyPromise = initServiceWorker();

async function saveSettings(patch) {
  await readyPromise;
  if (patch.saveMode === 'ask' && settings.saveMode !== 'ask') {
    patch = { ...patch, saveModeBeforeAsk: settings.saveMode };
  }
  settings = { ...settings, ...patch };
  await chrome.storage.local.set({ streamgrab_settings: settings });
  await applyActionClickMode();
  broadcastToUi({ type: 'SETTINGS_UPDATED', settings });
}

async function applyActionClickMode() {
  try {
    await chrome.action.setPopup({
      popup: settings.instantClick ? '' : 'popup.html',
    });
  } catch {
    // Ignore
  }
}

// Dirty-key per-tab session persistence (1000ms debounce, zero HTTP manifestText bloat)
let sessionPersistTimer = null;
const dirtySessionKeys = new Set();

function scheduleSessionPersist(key = 'jobs') {
  dirtySessionKeys.add(key);
  if (sessionPersistTimer) return;
  sessionPersistTimer = setTimeout(flushSessionPersist, 1000);
}

async function flushSessionPersist() {
  sessionPersistTimer = null;
  if (dirtySessionKeys.size === 0) return;
  const keys = Array.from(dirtySessionKeys);
  dirtySessionKeys.clear();

  const toSet = {};
  const toRemove = [];

  for (const k of keys) {
    if (k === 'jobs') {
      toSet.sg_jobs = Array.from(jobs.values()).slice(-MAX_HISTORY_JOBS).map((j) => {
        if (j.status === 'downloading' || j.status === 'paused' || j.status === 'ready') {
          return { ...j };
        }
        return publicJobView(j);
      });
      toSet.sg_dl_map = Object.fromEntries(downloadIdToJob.entries());
      toSet.sg_dnr_map = Object.fromEntries(activeDnrRules.entries());
    } else if (typeof k === 'number') {
      const st = tabStates.get(k);
      if (st) {
        toSet[`sg_tab_${k}`] = {
          ...st,
          // Keep manifestText in session storage ONLY for ephemeral blob: URLs (never 120 KB HTTP playlists)
          streams: st.streams.map((s) => ({
            ...s,
            manifestText: s.url?.startsWith('blob:') && s.manifestText && s.manifestText.length < 120_000 ? s.manifestText : null,
          })),
        };
      } else {
        toRemove.push(`sg_tab_${k}`);
      }
    }
  }

  try {
    if (toRemove.length) await chrome.storage.session.remove(toRemove).catch(() => {});
    if (Object.keys(toSet).length) await chrome.storage.session.set(toSet).catch(() => {});
  } catch {
    // Ignore storage quota errors
  }
}

function getOrCreateTabState(tabId) {
  let st = tabStates.get(tabId);
  if (!st) {
    st = createTabState(tabId);
    tabStates.set(tabId, st);
  }
  return st;
}

function publicJobView(job) {
  if (!job) return job;
  const copy = { ...job };
  delete copy._dnrHosts;
  delete copy.headers;
  delete copy._readyPayload;
  return copy;
}

function broadcastToUi(msg) {
  chrome.runtime.sendMessage(msg).catch(() => {});
}

// ---------------------------------------------------------------------------
// Offscreen Document Management
// ---------------------------------------------------------------------------
async function ensureOffscreen() {
  if (chrome.runtime.getContexts) {
    const contexts = await chrome.runtime.getContexts({
      contextTypes: ['OFFSCREEN_DOCUMENT'],
    });
    if (contexts.length > 0) return;
  }

  if (offscreenCreating) {
    await offscreenCreating;
    return;
  }

  offscreenCreating = chrome.offscreen.createDocument({
    url: 'offscreen.html',
    reasons: ['BLOBS', 'WORKERS'],
    justification: 'Multi-threaded media downloading and in-browser lossless FFmpeg WASM remuxing',
  });

  try {
    await offscreenCreating;
  } catch (err) {
    if (!String(err?.message || '').includes('Only a single offscreen')) {
      throw err;
    }
  } finally {
    offscreenCreating = null;
  }
}

async function sendToOffscreen(msg) {
  await ensureOffscreen();
  return await chrome.runtime.sendMessage({ ...msg, target: 'offscreen' });
}

// ---------------------------------------------------------------------------
// DeclarativeNetRequest Host-Scoped Header Injection
// ---------------------------------------------------------------------------
function extractHosts(urls) {
  const hosts = new Set();
  for (const u of urls) {
    if (!u || typeof u !== 'string') continue;
    try {
      const parsed = new URL(u);
      if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
        hosts.add(parsed.hostname);
      }
    } catch {
      // Ignore
    }
  }
  return Array.from(hosts);
}

async function setScopedHeaderRules(ruleKey, urls, headers = {}, { includeAllTabs = false } = {}) {
  const hosts = extractHosts(urls);
  if (!hosts.length) return;

  // Base non-credential headers (safe to send to CDN segment hosts)
  const baseHeaders = [];
  if (headers.referer) {
    baseHeaders.push({ header: 'Referer', operation: 'set', value: headers.referer });
  } else if (headers.headersCaptured && headers.hasReferer === false) {
    // Respect absent Referer — explicitly remove if browser sent none
    baseHeaders.push({ header: 'Referer', operation: 'remove' });
  }

  if (headers.origin) {
    baseHeaders.push({ header: 'Origin', operation: 'set', value: headers.origin });
  } else {
    baseHeaders.push({ header: 'Origin', operation: 'remove' });
  }

  if (headers.userAgent) {
    baseHeaders.push({ header: 'User-Agent', operation: 'set', value: headers.userAgent });
  }

  // Sensitive credentials (Authorization / X-*) ONLY go to the exact host they were captured for
  const authHeaders = [];
  if (headers.authorization) {
    authHeaders.push({ header: 'Authorization', operation: 'set', value: headers.authorization });
  }
  if (headers.custom && typeof headers.custom === 'object') {
    for (const [k, v] of Object.entries(headers.custom)) {
      if (k && v) {
        authHeaders.push({ header: k, operation: 'set', value: String(v) });
      }
    }
  }

  const removeIds = [];
  const addRules = [];

  if (baseHeaders.length > 0) {
    const baseId = activeDnrRules.get(ruleKey) || nextDnrRuleId++;
    activeDnrRules.set(ruleKey, baseId);
    removeIds.push(baseId);

    const cond = {
      requestDomains: hosts,
      resourceTypes: ['xmlhttprequest', 'other', 'media', 'main_frame', 'sub_frame'],
    };
    if (!includeAllTabs) {
      cond.tabIds = [-1];
    } else if (urls.length === 1) {
      delete cond.requestDomains;
      cond.urlFilter = urls[0].slice(0, 500);
    }

    addRules.push({
      id: baseId,
      priority: 10,
      action: { type: 'modifyHeaders', requestHeaders: baseHeaders },
      condition: cond,
    });
  }

  const authRuleKey = `${ruleKey}_auth`;
  const authHost = headers.authHost || (hosts.length === 1 ? hosts[0] : '');
  if (authHeaders.length > 0 && authHost && hosts.includes(authHost)) {
    const authId = activeDnrRules.get(authRuleKey) || nextDnrRuleId++;
    activeDnrRules.set(authRuleKey, authId);
    removeIds.push(authId);

    const authCond = {
      requestDomains: [authHost],
      resourceTypes: ['xmlhttprequest', 'other', 'media', 'main_frame', 'sub_frame'],
    };
    if (!includeAllTabs) {
      authCond.tabIds = [-1];
    } else if (urls.length === 1) {
      // Restrict >450 MB native download credential rule to ONLY that exact URL
      delete authCond.requestDomains;
      authCond.urlFilter = urls[0].slice(0, 500);
    }

    addRules.push({
      id: authId,
      priority: 15,
      action: { type: 'modifyHeaders', requestHeaders: [...baseHeaders, ...authHeaders] },
      condition: authCond,
    });
  }

  if (addRules.length > 0) {
    try {
      await chrome.declarativeNetRequest.updateSessionRules({
        removeRuleIds: removeIds,
        addRules,
      });
      scheduleSessionPersist();
    } catch {
      // Ignore invalid rule conditions
    }
  }
}

async function removeHeaderRule(ruleKey) {
  const keys = [ruleKey, `${ruleKey}_auth`];
  const ids = [];
  for (const k of keys) {
    const id = activeDnrRules.get(k);
    if (id) {
      activeDnrRules.delete(k);
      ids.push(id);
    }
  }
  if (!ids.length) return;
  try {
    await chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds: ids });
    scheduleSessionPersist();
  } catch {
    // Ignore
  }
}

async function clearUnusedDnrRules() {
  try {
    const keepRuleIds = new Set();
    for (const job of jobs.values()) {
      if (job.status === 'downloading' || job.status === 'paused') {
        const id1 = activeDnrRules.get(`job_${job.jobId}`);
        const id2 = activeDnrRules.get(`job_${job.jobId}_auth`);
        if (id1) keepRuleIds.add(id1);
        if (id2) keepRuleIds.add(id2);
      }
    }
    for (const entry of downloadIdToJob.values()) {
      if (entry.ruleKey) {
        const id1 = activeDnrRules.get(entry.ruleKey);
        const id2 = activeDnrRules.get(`${entry.ruleKey}_auth`);
        if (id1) keepRuleIds.add(id1);
        if (id2) keepRuleIds.add(id2);
      }
    }

    const existing = await chrome.declarativeNetRequest.getSessionRules();
    const toRemove = existing.map((r) => r.id).filter((id) => !keepRuleIds.has(id));
    if (toRemove.length) {
      await chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds: toRemove });
    }
    for (const [k, v] of Array.from(activeDnrRules.entries())) {
      if (!keepRuleIds.has(v)) activeDnrRules.delete(k);
    }
  } catch {
    // Ignore
  }
}

// ---------------------------------------------------------------------------
// Network Sniffing (resource-type filtered, single-pass, zero-retention hot path)
// ---------------------------------------------------------------------------
const SNIFF_FILTER = {
  urls: ['<all_urls>'],
  types: ['main_frame', 'sub_frame', 'xmlhttprequest', 'media', 'other'],
};

const CAPTURED_HEADER_FIELDS = {
  referer: 'referer',
  origin: 'origin',
  'user-agent': 'userAgent',
  authorization: 'authorization',
};

async function resolveTabIdForWebRequest(details) {
  if (details.tabId >= 0) return details.tabId;
  // Ignore our own extension requests
  const init = details.initiator || '';
  if (!init || init.startsWith('chrome-extension://') || init.startsWith('moz-extension://')) {
    return -1;
  }
  // Match site Service Worker requests lazily (only on media matches)
  try {
    const initOrigin = new URL(init).origin;
    for (const [tid, origin] of tabOriginMap.entries()) {
      if (origin === initOrigin) return tid;
    }
    const openTabs = await chrome.tabs.query({}).catch(() => []);
    for (const t of openTabs) {
      if (t.id >= 0 && t.url && /^https?:/i.test(t.url)) {
        try {
          const orig = new URL(t.url).origin;
          tabOriginMap.set(t.id, orig);
          if (orig === initOrigin) return t.id;
        } catch { /* ignore */ }
      }
    }
  } catch {
    // Ignore
  }
  return -1;
}

// inject.js sees manifests that have no recognisable URL or MIME type, but it can only report them
// once content.js is in the frame. Attach it on the first sign of playback instead of waiting for
// the popup to be opened.
const MEDIA_BYTES_MIME_RE = /^(?:video|audio)\/|^(?:application|binary)\/octet-stream/i;
const bridgedDocs = new Set();

function attachPageBridge({ tabId, frameId, documentId, type }) {
  if (!documentId || type === 'main_frame' || type === 'sub_frame' || bridgedDocs.has(documentId)) return;
  bridgedDocs.add(documentId);
  if (bridgedDocs.size > 300) bridgedDocs.delete(bridgedDocs.values().next().value);
  chrome.scripting.executeScript({
    target: { tabId, frameIds: [frameId] },
    files: ['content.js'],
    injectImmediately: true,
  }).catch(() => {});
}

chrome.webRequest.onBeforeSendHeaders.addListener(
  (details) => {
    // Skip our own extension background/offscreen fetches
    if (details.tabId < 0) {
      const init = details.initiator || '';
      if (!init || init.startsWith('chrome-extension://') || init.startsWith('moz-extension://')) return;
    }

    const rec = {
      headersCaptured: true,
      hasReferer: false,
      referer: '',
      origin: '',
      userAgent: '',
      authorization: '',
      custom: null,
    };

    for (const h of details.requestHeaders || []) {
      if (!h?.name) continue;
      const n = h.name.toLowerCase();
      const field = CAPTURED_HEADER_FIELDS[n];
      if (field) {
        if (n === 'referer') rec.hasReferer = true;
        rec[field] = h.value || '';
      } else if (h.value && FORWARDABLE_CUSTOM_HEADERS.has(n)) {
        if (!rec.custom) rec.custom = {};
        rec.custom[h.name] = h.value;
      }
    }

    requestHeadersCache.set(details.requestId, rec);
    if (requestHeadersCache.size > MAX_REQUEST_CACHE) {
      requestHeadersCache.delete(requestHeadersCache.keys().next().value);
    }
  },
  SNIFF_FILTER,
  ['requestHeaders', 'extraHeaders']
);

chrome.webRequest.onHeadersReceived.addListener(
  (details) => {
    // Read and immediately evict request headers so Authorization values are never retained
    const capturedReq = requestHeadersCache.get(details.requestId);
    if (capturedReq) requestHeadersCache.delete(details.requestId);

    const resHeaders = details.responseHeaders || [];
    const contentType = getHeaderValue(resHeaders, 'content-type');
    const contentLength = parseInt(getHeaderValue(resHeaders, 'content-length') || '0', 10) || 0;
    const contentRange = getHeaderValue(resHeaders, 'content-range');

    const classified = classifyNetworkMedia({
      url: details.url,
      contentType,
      contentLength,
      contentRange,
      statusCode: details.statusCode,
      resourceType: details.type,
    });

    if (details.tabId >= 0 && (classified || details.type === 'media' || MEDIA_BYTES_MIME_RE.test(contentType))) {
      attachPageBridge(details);
    }

    // Return immediately for non-media and segments (zero SW wake / storage churn)
    if (!classified || classified.kind === 'segment') return;

    readyPromise.then(async () => {
      const tabId = await resolveTabIdForWebRequest(details);
      if (tabId < 0) return;

      let authHost = '';
      try { authHost = new URL(details.url).hostname; } catch { /* ignore */ }

      const req = capturedReq || {
        headersCaptured: false,
        hasReferer: false,
        referer: '',
        origin: '',
        userAgent: '',
        authorization: '',
        custom: null,
      };

      registerStreamCandidate(tabId, {
        url: details.url,
        kind: classified.kind,
        ext: classified.ext,
        size: classified.size,
        contentType: classified.contentType,
        headers: {
          headersCaptured: req.headersCaptured,
          hasReferer: req.hasReferer,
          referer: req.referer,
          origin: req.origin,
          userAgent: req.userAgent,
          authorization: req.authorization,
          custom: req.custom || {},
          authHost,
        },
        frameId: details.frameId,
        documentId: details.documentId || '',
        parentDocumentId: details.parentDocumentId || '',
        source: 'network',
      });
    });
  },
  SNIFF_FILTER,
  ['responseHeaders']
);

// ---------------------------------------------------------------------------
// Stream Registration, Lazy Probing & Deduplication
// ---------------------------------------------------------------------------
function registerStreamCandidate(tabId, incoming, { silent = false } = {}) {
  if (tabId < 0 || !incoming?.url) return null;
  const st = getOrCreateTabState(tabId);
  if (!st.documentId && incoming.documentId && incoming.frameId === 0) st.documentId = incoming.documentId;
  const normUrl = normalizeUrlForDedup(incoming.url);
  const isKnownChild = st.childVariantUrls.includes(normUrl);
  const isStaticRecovery =
    incoming.source === 'inline-script' ||
    incoming.source === 'perf-resource' ||
    incoming.source === 'dom-attr';

  const existing = st.streams.find((s) => s.normUrl === normUrl) ||
    // Same video requested again with a fresh signature after coming back to this page
    st.streams.find((s) =>
      !isStaticRecovery && s.kind === incoming.kind && s.pageKey === st.pageKey &&
      s.detectedAt < st.pageEnteredAt && isSameSignedStream(s.url, incoming.url));
  if (existing) {
    if (existing.normUrl !== normUrl) {
      existing.normUrl = normUrl;
      existing.baseUrl = incoming.url;
      existing.probed = false;
      existing.probeAttempted = false;
      existing.variantProbeAttempted = false;
      existing.manifestText = null;
    }
    existing.url = incoming.url;
    if (incoming.baseUrl) existing.baseUrl = incoming.baseUrl;
    // Only bump lastSeen on genuine live/network sightings, not static page recovery
    // An idle <video> left in the DOM is not a sighting either, only a playing one.
    if (!isStaticRecovery && (incoming.source !== 'dom' || incoming.fromPlayingVideo)) {
      existing.lastSeen = Date.now();
      markSeenOnCurrentPage(st, existing);
    }
    if (incoming.size && incoming.size > (existing.size || 0)) existing.size = incoming.size;

    if (incoming.manifestText) {
      existing.manifestText = incoming.manifestText;
      existing.manifestCapturedAt = Date.now();
      existing.probed = false;
      existing.probeAttempted = false;
    }
    if (incoming.headers?.headersCaptured) {
      existing.headers = { ...incoming.headers };
    } else if (incoming.headers?.referer && !existing.headers?.headersCaptured) {
      existing.headers = { ...existing.headers, ...incoming.headers };
    }

    if (incoming.source === 'dom') existing.fromPlayingVideo = Boolean(incoming.fromPlayingVideo);
    if (incoming.width && !existing.width) existing.width = incoming.width;
    if (incoming.width) existing.maxWidth = Math.max(existing.maxWidth || 0, incoming.width);
    if (incoming.height && !existing.height) {
      existing.height = incoming.height;
      existing.maxHeight = Math.max(existing.maxHeight || 0, incoming.height);
    }
    if (incoming.width || incoming.height) {
      existing.maxQualityTier = Math.max(
        existing.maxQualityTier || 0,
        getQualityTier({ width: incoming.width || existing.width, height: incoming.height || existing.height })
      );
    }
    if (incoming.duration && !existing.duration) existing.duration = incoming.duration;
    st.updatedAt = Date.now();
    if (!isStaticRecovery || incoming.manifestText) {
      scheduleSessionPersist(tabId);
    }

    if (incoming.manifestText && (existing.kind === 'hls' || existing.kind === 'dash')) {
      probeCandidate(tabId, existing, { allowNetwork: false, silent }).catch(() => {});
    }
    return existing;
  }

  const now = Date.now();
  // Resource-timing entries cover the whole document, including pages visited earlier in it, and
  // inline scripts describe the page the document was first loaded on.
  const seenAt = incoming.startedAt || now;
  const isFromEarlierPage = st.spaNavigated && (
    (incoming.startedAt && incoming.startedAt < st.pageEnteredAt - 1500) ||
    (incoming.source === 'inline-script' && st.docPageKey !== st.pageKey)
  );
  if (isFromEarlierPage && st.earlierDropped) return null;

  const candidate = {
    id: `s_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`,
    tabId,
    url: incoming.url,
    baseUrl: incoming.baseUrl || incoming.url,
    normUrl,
    kind: incoming.kind,
    ext: incoming.ext || (incoming.kind === 'direct' ? inferDirectExt(incoming.url, incoming.contentType) : 'mp4'),
    size: incoming.size || 0,
    contentType: incoming.contentType || '',
    headers: incoming.headers || {
      headersCaptured: false,
      hasReferer: false,
      referer: '',
      origin: '',
      userAgent: '',
      authorization: '',
      custom: {},
      authHost: '',
    },
    frameId: incoming.frameId ?? 0,
    documentId: incoming.documentId || '',
    parentDocumentId: incoming.parentDocumentId || '',
    pageKey: isFromEarlierPage ? '' : st.pageKey,
    pageTitle: '',
    homedAt: seenAt,
    source: incoming.source || 'network',
    manifestText: incoming.manifestText || null,
    manifestCapturedAt: incoming.manifestText ? Date.now() : 0,
    isMaster: false,
    isSubVariant: isKnownChild,
    isLive: false,
    hasDrm: false,
    hasAes128: false,
    drmSystems: [],
    duration: incoming.duration || 0,
    width: incoming.width || 0,
    height: incoming.height || 0,
    maxWidth: incoming.width || 0,
    maxHeight: incoming.height || 0,
    maxQualityTier: getQualityTier({ width: incoming.width || 0, height: incoming.height || 0 }),
    variants: [],
    audioTracks: [],
    childUrls: [],
    probed: false,
    probeAttempted: false,
    variantProbeAttempted: false,
    probedAt: 0,
    fromPlayingVideo: Boolean(incoming.fromPlayingVideo),
    detectedAt: seenAt,
    lastSeen: isStaticRecovery ? (incoming.startedAt || 0) : now,
  };

  st.streams.push(candidate);
  // Always preserve the newest candidate so long-lived feed tabs (X/Reddit) never stop detecting
  trimStreams(st, MAX_STREAMS_PER_TAB, candidate);

  st.updatedAt = Date.now();
  updateBadgeForTab(tabId);
  scheduleSessionPersist(tabId);
  if (!silent) {
    broadcastToUi({ type: 'TAB_STREAMS_UPDATED', tabId });
  }

  if ((candidate.kind === 'hls' || candidate.kind === 'dash') && candidate.manifestText) {
    probeCandidate(tabId, candidate, { allowNetwork: false, silent }).catch(() => {});
  }

  return candidate;
}

async function probeCandidate(tabId, candidate, { allowNetwork = true, probeTopVariant = false, forceNetwork = false, silent = false } = {}) {
  if (!candidate || (candidate.kind !== 'hls' && candidate.kind !== 'dash')) return;
  if (!allowNetwork && !candidate.manifestText) return;
  if (!forceNetwork && candidate.probeAttempted && (!probeTopVariant || candidate.variantProbeAttempted)) return;

  candidate.probeAttempted = true;
  if (probeTopVariant) candidate.variantProbeAttempted = true;

  const ruleKey = `probe_${candidate.id}`;
  try {
    const hdrs = { ...(candidate.headers || {}) };
    // Guard chrome.tabs.get(tabId) when tabId is missing/negative (manual URL in Manager)
    if (!hdrs.headersCaptured && !hdrs.referer && typeof tabId === 'number' && tabId >= 0) {
      const tab = await chrome.tabs.get(tabId).catch(() => null);
      if (tab?.url && /^https?:/i.test(tab.url)) hdrs.referer = tab.url;
    }

    let credentialsMode = 'omit';
    try {
      const tabOrigin = typeof tabId === 'number' && tabId >= 0 ? tabOriginMap.get(tabId) : '';
      if (tabOrigin && new URL(candidate.url).origin === tabOrigin) {
        credentialsMode = 'include';
      }
    } catch { /* keep omit */ }

    const useCachedText = !forceNetwork && Boolean(candidate.manifestText);
    if (allowNetwork && !useCachedText) {
      await setScopedHeaderRules(ruleKey, [candidate.url], hdrs);
    }

    // Probe manifests directly in the service worker (zero offscreen document creation)
    const info = await probeManifest({
      url: candidate.url,
      baseUrl: candidate.baseUrl || candidate.url,
      kind: candidate.kind,
      manifestText: useCachedText ? candidate.manifestText : null,
      credentialsMode,
    }).catch(() => null);

    if (!info || !info.ok) return;

    candidate.probed = true;
    candidate.probedAt = Date.now();
    if (info.finalUrl && !candidate.url.startsWith('blob:')) {
      candidate.baseUrl = info.finalUrl;
    }
    candidate.isMaster = Boolean(info.isMaster);
    candidate.hasDrm = Boolean(info.hasDrm);
    candidate.hasAes128 = Boolean(info.hasAes128);
    candidate.drmSystems = info.drmSystems || [];
    // Only update isLive from playlists that actually report live/VOD (not HLS master playlists)
    if (!(info.kind === 'hls' && info.isMaster)) {
      candidate.isLive = Boolean(info.isLive);
    }
    if (info.duration) candidate.duration = info.duration;
    if (info.segmentCount) candidate.segmentCount = info.segmentCount;
    if (info.container) candidate.container = info.container;
    candidate.variants = info.variants || [];
    candidate.audioTracks = info.audioTracks || [];
    candidate.childUrls = info.childUrls || [];

    if (candidate.variants.length > 0) {
      candidate.maxWidth = Math.max(...candidate.variants.map((v) => v.width || 0), candidate.maxWidth || 0);
      candidate.maxHeight = Math.max(...candidate.variants.map((v) => v.height || 0), candidate.maxHeight || 0);
      candidate.maxQualityTier = Math.max(
        ...candidate.variants.map((v) => v.qualityTier || getQualityTier({ width: v.width, height: v.height })),
        candidate.maxQualityTier || 0
      );
    }

    const st = typeof tabId === 'number' && tabId >= 0 ? tabStates.get(tabId) : null;
    if (st && candidate.isMaster && candidate.childUrls.length) {
      const childNorms = candidate.childUrls.map(normalizeUrlForDedup);
      for (const cn of childNorms) {
        if (!st.childVariantUrls.includes(cn)) st.childVariantUrls.push(cn);
      }
      if (st.childVariantUrls.length > MAX_CHILD_VARIANTS_PER_TAB) {
        st.childVariantUrls = st.childVariantUrls.slice(-MAX_CHILD_VARIANTS_PER_TAB);
      }
      for (const other of st.streams) {
        if (other.id !== candidate.id && childNorms.includes(other.normUrl)) {
          other.isSubVariant = true;
          if (other.duration && !candidate.duration) candidate.duration = other.duration;
          if (other.isLive) candidate.isLive = true;
          if (other.hasAes128) candidate.hasAes128 = true;
        }
      }
    }

    if (allowNetwork && probeTopVariant && candidate.kind === 'hls' && candidate.isMaster && !candidate.duration && candidate.variants[0]?.url) {
      const vUrl = candidate.variants[0].url;
      let vCreds = 'omit';
      try {
        const mOrigin = new URL(candidate.baseUrl || candidate.url).origin;
        if (new URL(vUrl).origin === mOrigin) vCreds = credentialsMode;
      } catch { /* omit */ }

      await setScopedHeaderRules(ruleKey, [candidate.url, vUrl], hdrs);
      const vInfo = await probeManifest({
        url: vUrl,
        kind: 'hls',
        credentialsMode: vCreds,
      }).catch(() => null);

      if (vInfo?.ok) {
        if (vInfo.duration) candidate.duration = vInfo.duration;
        candidate.isLive = Boolean(vInfo.isLive);
        if (vInfo.hasAes128) candidate.hasAes128 = true;
        if (vInfo.hasDrm) candidate.hasDrm = true;
        if (vInfo.childUrls?.length) {
          candidate.childUrls.push(...vInfo.childUrls);
        }
      }
    }

    if (typeof tabId === 'number' && tabId >= 0) {
      updateBadgeForTab(tabId);
      scheduleSessionPersist(tabId);
      // Don't broadcast TAB_STREAMS_UPDATED back to a popup-initiated probe
      if (!silent) {
        broadcastToUi({ type: 'TAB_STREAMS_UPDATED', tabId });
      }
    }
  } finally {
    await removeHeaderRule(ruleKey);
  }
}

// ---------------------------------------------------------------------------
// Active Tab DOM Scanning & Smart Title Extraction
// ---------------------------------------------------------------------------
// Inject ISOLATED content.js (+ MAIN inject.js fallback for pre-existing tabs) on-demand ONLY
async function ensureTabScripts(tabId, tabUrl = '') {
  if (typeof tabId !== 'number' || tabId < 0 || !chrome.scripting?.executeScript) return;
  if (tabUrl && !/^https?:/i.test(tabUrl)) return;
  const injectBoth = Promise.all([
    chrome.scripting.executeScript({
      target: { tabId, allFrames: true },
      files: ['inject.js'],
      world: 'MAIN',
      injectImmediately: true,
    }).catch(() => {}),
    chrome.scripting.executeScript({
      target: { tabId, allFrames: true },
      files: ['content.js'],
      world: 'ISOLATED',
      injectImmediately: true,
    }).catch(() => {}),
  ]);
  await Promise.race([injectBoth, new Promise((resolve) => setTimeout(resolve, 1500))]);
}

async function scanTabFrames(tabId, { silent = false } = {}) {
  const st = getOrCreateTabState(tabId);
  let tab = null;
  try {
    tab = await chrome.tabs.get(tabId);
    if (tab) {
      enterPage(st, tab.url);
      noteTitle(st, tab.title);
      if (tab.url && /^https?:/i.test(tab.url)) {
        try { tabOriginMap.set(tabId, new URL(tab.url).origin); } catch { /* ignore */ }
      }
    }
  } catch {
    return st;
  }

  // Ensure content.js is attached (idempotent no-op if already attached; flushes buffered inject.js events)
  await ensureTabScripts(tabId, tab?.url || '');

  // Add 1500ms per-frame timeout so one frozen iframe never blocks the popup
  const scanOneFrame = (frameId) =>
    Promise.race([
      chrome.tabs.sendMessage(tabId, { type: 'SCAN_FRAME' }, { frameId })
        .then((r) => (r ? { ...r, frameId } : null))
        .catch(() => null),
      new Promise((resolve) => setTimeout(() => resolve(null), 1500)),
    ]);

  let frameResults = [];
  try {
    const frames = await chrome.webNavigation?.getAllFrames?.({ tabId }).catch(() => null);
    if (Array.isArray(frames) && frames.length) {
      frameResults = await Promise.all(frames.map((f) => scanOneFrame(f.frameId)));
    } else {
      const topRes = await scanOneFrame(0);
      frameResults = topRes ? [topRes] : [];
    }
  } catch {
    // Restricted page (chrome://, brave://)
  }

  let mainVideo = null;
  for (const res of frameResults) {
    if (!res) continue;
    if (res.bestVideoMeta && (!mainVideo || res.bestVideoMeta.weight > mainVideo.weight)) {
      mainVideo = res.bestVideoMeta;
    }
    if (res.isTopFrame && res.titleCandidates) {
      st.titleCandidates = res.titleCandidates;
    }
    if (res.hasDrmVideo) {
      st.drmDetected = true;
      st.drmSystem = st.drmSystem || 'EME DRM';
    }
    if (res.hasBlobVideo && !st.mseActive) {
      st.mseFrameId = res.frameId ?? st.mseFrameId;
    }

    for (const d of res.directUrls || []) {
      const kind = /\.m3u8(?:\?|$)/i.test(d.url) ? 'hls'
        : /\.mpd(?:\?|$)/i.test(d.url) ? 'dash'
        : 'direct';

      registerStreamCandidate(tabId, {
        url: d.url,
        kind,
        ext: kind === 'direct' ? inferDirectExt(d.url, d.type) : 'mp4',
        contentType: d.type || '',
        width: d.width,
        height: d.height,
        duration: d.duration,
        fromPlayingVideo: d.isPlaying,
        headers: {
          headersCaptured: false,
          hasReferer: Boolean(st.pageUrl || res.frameUrl),
          referer: st.pageUrl || res.frameUrl || '',
          origin: '',
          userAgent: '',
          authorization: '',
          custom: {},
          authHost: '',
        },
        frameId: res.frameId ?? 0,
        source: 'dom',
      }, { silent });
    }

    // Deep Page Recovery Scanner results (PerformanceResourceTiming + inline <script> + data-* attrs)
    for (const rec of res.recoveredStreams || []) {
      registerStreamCandidate(tabId, {
        url: rec.url,
        kind: rec.kind,
        ext: rec.ext || 'mp4',
        headers: {
          headersCaptured: false,
          hasReferer: Boolean(res.frameUrl || st.pageUrl),
          referer: res.frameUrl || st.pageUrl || '',
          origin: '',
          userAgent: '',
          authorization: '',
          custom: {},
          authHost: '',
        },
        frameId: res.frameId ?? 0,
        startedAt: rec.startedAt || 0,
        source: rec.source || 'deep-recovery',
      }, { silent });
    }
  }
  applyNowPlaying(st, mainVideo);

  return st;
}

function getSmartTitleForTab(st, streamUrl = '') {
  const candidates = { ...(st?.titleCandidates || {}), tabTitle: st?.pageTitle || '' };
  return extractBestTitle({
    ...(st?.spaNavigated ? dropStaleMetadata(candidates) : candidates),
    urlFilename: extractFilenameFromUrl(streamUrl),
  });
}

/** A stream from an earlier page must be named after that page, not the one now open. */
function getTitleForStream(st, stream) {
  if (stream.isCurrentPage ?? (stream.pageKey === st?.pageKey)) return getSmartTitleForTab(st, stream.url);
  return extractBestTitle({ tabTitle: stream.pageTitle, urlFilename: extractFilenameFromUrl(stream.url) });
}

function getRankedStreamsForTab(st) {
  return rankStreams(st).map((s) => (s.isCurrentPage ? s : { ...s, title: getTitleForStream(st, s) }));
}

// ---------------------------------------------------------------------------
// Badge Controller (cached transitions — eliminates 200 API calls/sec fan-out)
// ---------------------------------------------------------------------------
let activeJobBadgeKey = '';

async function updateBadgeForTab(tabId) {
  const running = Array.from(jobs.values()).filter(
    (j) => j.status === 'downloading' || j.status === 'paused'
  );

  if (running.length > 0) {
    const primary = running[0];
    let text = '…';
    let color = '#3B82F6';
    if (primary.phase === 'recording') {
      text = 'REC';
      color = '#EF4444';
    } else if (primary.phase === 'remuxing') {
      text = 'MUX';
      color = '#8B5CF6';
    } else if (primary.status === 'paused') {
      text = 'II';
      color = '#F59E0B';
    } else if (primary.progress > 0) {
      text = `${Math.min(99, Math.round(primary.progress * 100))}%`;
    }

    const key = `${text}|${color}`;
    if (key === activeJobBadgeKey) return;
    const wasIdle = !activeJobBadgeKey;
    activeJobBadgeKey = key;

    try {
      if (wasIdle) {
        // Clear per-tab overrides ONCE when transitioning idle -> downloading
        for (const tid of tabStates.keys()) {
          chrome.action.setBadgeText({ tabId: tid, text: null }).catch(() => {});
        }
        const [activeTab] = await chrome.tabs.query({ active: true, currentWindow: true }).catch(() => []);
        if (activeTab?.id >= 0) {
          chrome.action.setBadgeText({ tabId: activeTab.id, text: null }).catch(() => {});
        }
      }
      chrome.action.setBadgeText({ text }).catch(() => {});
      chrome.action.setBadgeBackgroundColor({ color }).catch(() => {});
    } catch { /* ignore */ }
    return;
  }

  // Clear global badge ONCE when transitioning back to idle
  if (activeJobBadgeKey) {
    activeJobBadgeKey = '';
    chrome.action.setBadgeText({ text: '' }).catch(() => {});
  }

  if (tabId === undefined || tabId === null) {
    const [activeTab] = await chrome.tabs.query({ active: true, currentWindow: true }).catch(() => []);
    if (!activeTab) return;
    tabId = activeTab.id;
  }

  const st = tabStates.get(tabId);
  const count = countCurrentStreams(st);

  try {
    if (count > 0) {
      await chrome.action.setBadgeText({ tabId, text: String(count) });
      await chrome.action.setBadgeBackgroundColor({ tabId, color: '#10B981' });
    } else if (st?.drmDetected) {
      await chrome.action.setBadgeText({ tabId, text: 'DRM' });
      await chrome.action.setBadgeBackgroundColor({ tabId, color: '#64748B' });
    } else if (st?.mseActive) {
      await chrome.action.setBadgeText({ tabId, text: 'MSE' });
      await chrome.action.setBadgeBackgroundColor({ tabId, color: '#F59E0B' });
    } else {
      await chrome.action.setBadgeText({ tabId, text: '' });
    }
  } catch {
    // Tab may have closed
  }
}

async function flashDoneBadge() {
  if (hasActiveJobs()) return;
  try {
    const [activeTab] = await chrome.tabs.query({ active: true, currentWindow: true }).catch(() => []);
    if (activeTab?.id >= 0) {
      await chrome.action.setBadgeText({ tabId: activeTab.id, text: null }).catch(() => {});
    }
    await chrome.action.setBadgeText({ text: '✓' });
    await chrome.action.setBadgeBackgroundColor({ color: '#10B981' });
    setTimeout(() => {
      chrome.action.setBadgeText({ text: '' }).catch(() => {});
      updateBadgeForTab();
    }, 2500);
  } catch { /* ignore */ }
}

// ---------------------------------------------------------------------------
// Download Job Orchestration
// ---------------------------------------------------------------------------
function pickVariantByPreference(variants, pref) {
  return pickVariantByQualityPref(variants, pref);
}

async function startDownloadJob({
  tabId,
  streamId = null,
  manualUrl = null,
  manualKind = null,
  manualReferer = '',
  variantId = null,
  audioTrackUrl = null,
  audioTrackId = null,
  audioLanguage = '',
  title = '',
}) {
  await readyPromise;
  const st = typeof tabId === 'number' && tabId >= 0 ? tabStates.get(tabId) : null;
  let stream = streamId && st ? st.streams.find((s) => s.id === streamId) : null;

  if (!stream && manualUrl) {
    const guessedKind = manualKind ||
      (/\.m3u8?(?:\?|$)/i.test(manualUrl) ? 'hls' :
       /\.mpd(?:\?|$)/i.test(manualUrl) ? 'dash' : 'direct');
    stream = {
      id: `manual_${Date.now()}`,
      url: manualUrl,
      baseUrl: manualUrl,
      kind: guessedKind,
      ext: guessedKind === 'direct' ? inferDirectExt(manualUrl) : 'mp4',
      size: 0,
      headers: {
        headersCaptured: false,
        hasReferer: Boolean(manualReferer),
        referer: manualReferer || '',
        origin: '',
        userAgent: '',
        authorization: '',
        custom: {},
        authHost: '',
      },
      variants: [],
      audioTracks: [],
      childUrls: [],
    };
  }

  if (!stream) {
    throw new Error('Selected stream is no longer available.');
  }

  // Force fresh network refetch of non-blob master playlists when >15s old
  if (
    (stream.kind === 'hls' || stream.kind === 'dash') &&
    !stream.url.startsWith('blob:') &&
    (!stream.probed || Date.now() - (stream.probedAt || 0) > 15_000)
  ) {
    await probeCandidate(tabId, stream, {
      allowNetwork: true,
      probeTopVariant: false,
      forceNetwork: true,
      silent: true,
    }).catch(() => {});
  }

  if (stream.hasDrm) {
    throw new Error('This stream is DRM-protected and cannot be downloaded.');
  }

  if (stream.kind === 'dash' && stream.isLive) {
    throw new Error('Live dynamic DASH streams are not directly downloadable — use MSE Stream Capture instead.');
  }

  const jobId = `job_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
  const cleanTitle = sanitizeFilename(title || getTitleForStream(st, stream), 'video');

  let variantUrl = stream.url;
  let selectedAudioUrl = audioTrackUrl || null;
  let selectedVideoTrackId = variantId || null;
  let selectedAudioTrackId = audioTrackId || null;
  let selectedAudioLang = audioLanguage || '';
  let qualityLabel = '';
  let pickedHeight = 0;
  let pickedCodecLabel = '';
  let pickedIsHdr = null;

  if (stream.kind === 'hls' && stream.isMaster && stream.variants?.length) {
    const picked = (variantId && stream.variants.find((v) => v.id === variantId)) ||
      pickVariantByPreference(stream.variants, settings.preferredQuality) ||
      stream.variants[0];
    if (picked) {
      variantUrl = picked.url;
      qualityLabel = picked.label || '';
      pickedHeight = picked.qualityTier || getQualityTier({ width: picked.width, height: picked.height }) || picked.height || 0;
      if (picked.codecLabel) pickedCodecLabel = picked.codecLabel;
      if (typeof picked.isHdr === 'boolean') pickedIsHdr = picked.isHdr;
      if (!selectedAudioUrl && audioTrackUrl !== '__builtin__') {
        selectedAudioUrl = picked.defaultAudioUrl ?? selectDefaultHlsAudioUrl(picked.audioTracks);
      }
      if (!selectedAudioLang && selectedAudioUrl && picked.audioTracks?.length) {
        const matchedAud = picked.audioTracks.find((a) => a.url === selectedAudioUrl);
        if (matchedAud?.language) selectedAudioLang = matchedAud.language;
      }
    }
  } else if (stream.kind === 'dash' && stream.variants?.length) {
    const picked = (variantId && stream.variants.find((v) => v.id === variantId)) ||
      pickVariantByPreference(stream.variants, settings.preferredQuality) ||
      stream.variants[0];
    if (picked) {
      selectedVideoTrackId = picked.id;
      qualityLabel = picked.label || '';
      pickedHeight = picked.qualityTier || getQualityTier({ width: picked.width, height: picked.height }) || picked.height || 0;
      if (picked.codecLabel) pickedCodecLabel = picked.codecLabel;
      if (typeof picked.isHdr === 'boolean') pickedIsHdr = picked.isHdr;
    }
    if (!selectedAudioTrackId && stream.audioTracks?.length) {
      selectedAudioTrackId = stream.audioTracks[0].id;
    }
    if (!selectedAudioLang && selectedAudioTrackId && stream.audioTracks?.length) {
      const matchedAud = stream.audioTracks.find((a) => a.id === selectedAudioTrackId);
      if (matchedAud?.language) selectedAudioLang = matchedAud.language;
    }
  }

  if (selectedAudioUrl === '__builtin__') {
    selectedAudioUrl = null;
  }

  const headers = { ...(stream.headers || {}) };
  if (!headers.headersCaptured && !headers.referer && st?.pageUrl && /^https?:/i.test(st.pageUrl)) {
    headers.referer = st.pageUrl;
  }

  // Decide whether to route to Native Companion:
  // - NEVER route live streams to yt-dlp (browser engine has Stop & Save)
  // - Keep small/medium direct MP4s (<=450 MB) in browser engine (6-8 parallel Range threads),
  //   but only if the result can reach the chosen folder. chrome.downloads cannot, and Brave shows its
  //   own Save As dialog for it by default, even with saveAs: false.
  // - Keep cross-host Authorization streams in browser engine (DNR scopes auth strictly to authHost)
  const isSmallDirect = stream.kind === 'direct' && stream.size > 0 && stream.size <= 450 * 1024 * 1024;
  const hasCrossHostAuth = Boolean(
    headers.authorization &&
    headers.authHost &&
    extractHosts([stream.url, variantUrl, ...(stream.childUrls || [])]).some((h) => h !== headers.authHost)
  );

  if (
    settings.preferCompanion &&
    !stream.url.startsWith('blob:') &&
    !stream.isLive &&
    !(isSmallDirect && settings.saveMode === 'ask') &&
    !hasCrossHostAuth
  ) {
    const health = await checkCompanionHealth();
    if (health?.online && health.ytdlpInstalled && !(isSmallDirect && health.canImport)) {
      try {
        const useMasterUrl = Boolean(stream.isMaster && (stream.kind === 'dash' || selectedAudioUrl));
        const companionTargetUrl = useMasterUrl ? stream.url : variantUrl;
        const prefCap = settings.preferredQuality && settings.preferredQuality !== 'best'
          ? (parseInt(settings.preferredQuality, 10) || 0)
          : 0;
        const effectiveMaxHeight = pickedHeight || prefCap;
        const compRes = await sendToCompanion({
          url: companionTargetUrl,
          pageUrl: st?.pageUrl || '',
          tabId,
          streamId: stream.id,
          title: cleanTitle,
          kind: stream.kind,
          qualityLabel: qualityLabel ? `${qualityLabel} · Native` : 'Native MP4',
          maxHeight: effectiveMaxHeight,
          codecLabel: pickedCodecLabel,
          isHdr: pickedIsHdr,
          audioLanguage: selectedAudioLang,
          exactVariantUrl: !useMasterUrl && stream.kind === 'hls',
          headers,
        });
        if (compRes?.job) {
          return publicJobView(compRes.job);
        }
      } catch {
        // Seamless fallback to built-in browser engine if companion fails to accept
      }
    }
  }

  // Register DNR header rule covering initial hosts (downloader will extend with ALL segment hosts before fetching)
  const initialUrls = [
    stream.url,
    stream.baseUrl,
    variantUrl,
    selectedAudioUrl,
    ...(stream.childUrls || []),
  ].filter(Boolean);

  const initialHosts = extractHosts(initialUrls);
  const ruleKey = `job_${jobId}`;
  await setScopedHeaderRules(ruleKey, initialUrls, headers);

  const jobRecord = {
    jobId,
    tabId: tabId ?? -1,
    kind: stream.kind,
    url: stream.url,
    variantUrl,
    title: cleanTitle,
    qualityLabel,
    headers,
    _dnrHosts: initialHosts, // Store unique hostnames only, never unbounded segment URL lists
    status: 'downloading',
    phase: 'initializing',
    statusText: 'Starting…',
    progress: 0,
    downloadedBytes: 0,
    completedUnits: 0,
    totalUnits: 0,
    failedUnits: 0,
    speedBytesPerSec: 0,
    etaSec: 0,
    isLiveRecording: Boolean(stream.isLive),
    isMseCapture: false,
    startedAt: Date.now(),
    finishedAt: null,
    outputFilename: '',
    error: '',
    remuxNote: '',
  };

  jobs.set(jobId, jobRecord);
  trimJobHistory();
  updateBadgeForTab();
  scheduleSessionPersist();
  broadcastToUi({ type: 'JOBS_UPDATED', jobs: getJobsList() });

  // Use manifestCapturedAt (not scanner-bumped lastSeen) for freshness check
  const passManifestText =
    variantUrl === stream.url && (stream.url.startsWith('blob:') || Date.now() - (stream.manifestCapturedAt || 0) < 15_000)
      ? (stream.manifestText || null)
      : null;

  await sendToOffscreen({
    type: 'START_DOWNLOAD',
    job: {
      jobId,
      kind: stream.kind,
      url: stream.url,
      baseUrl: stream.baseUrl || stream.url, // Preserve baseUrl for blob:/redirected cached manifests
      variantUrl,
      audioUrl: selectedAudioUrl,
      videoTrackId: selectedVideoTrackId,
      audioTrackId: selectedAudioTrackId,
      manifestText: passManifestText,
      ext: stream.ext || 'mp4',
      knownSize: stream.size || 0,
      title: cleanTitle,
      saveMode: settings.saveMode || 'auto',
      concurrency: settings.concurrency || 8,
      maxWasmBytes: (Number.isFinite(settings.maxWasmMb) ? settings.maxWasmMb : 300) * 1024 * 1024,
    },
  });

  return publicJobView(jobRecord);
}

async function startMseCaptureJob({ tabId, title = '', restartFromZero = true }) {
  await readyPromise;
  const st = tabStates.get(tabId);
  if (st?.drmDetected) {
    throw new Error('This tab uses DRM-protected playback, which cannot be captured.');
  }

  const jobId = `mse_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
  const cleanTitle = sanitizeFilename(title || getSmartTitleForTab(st, ''), 'captured_video');

  const jobRecord = {
    jobId,
    tabId,
    kind: 'mse',
    url: st?.pageUrl || '',
    title: cleanTitle,
    qualityLabel: 'MSE Lossless',
    status: 'downloading',
    phase: 'recording',
    statusText: 'Capturing playing video… Click Stop & Save when finished',
    progress: 0,
    downloadedBytes: 0,
    speedBytesPerSec: 0,
    isLiveRecording: true,
    isMseCapture: true,
    startedAt: Date.now(),
    finishedAt: null,
    outputFilename: '',
    error: '',
  };

  jobs.set(jobId, jobRecord);
  trimJobHistory();
  updateBadgeForTab();
  scheduleSessionPersist();
  broadcastToUi({ type: 'JOBS_UPDATED', jobs: getJobsList() });

  await sendToOffscreen({
    type: 'START_MSE_SESSION',
    jobId,
    tabId,
    frameId: st?.mseFrameId ?? 0,
    title: cleanTitle,
    saveMode: settings.saveMode || 'auto',
    maxWasmBytes: (Number.isFinite(settings.maxWasmMb) ? settings.maxWasmMb : 300) * 1024 * 1024,
  });

  // Ensure content.js + inject.js are attached on-demand before starting MSE capture
  await ensureTabScripts(tabId, st?.pageUrl || '');

  try {
    const frames = await chrome.webNavigation?.getAllFrames?.({ tabId }).catch(() => null);
    const frameIds = frames?.length ? frames.map((f) => f.frameId) : [0];
    await Promise.all(
      frameIds.map((fid) =>
        chrome.tabs.sendMessage(
          tabId,
          { type: 'CMD_START_MSE_CAPTURE', captureId: jobId, restartFromZero },
          { frameId: fid }
        ).catch(() => {})
      )
    );
  } catch {
    await chrome.tabs.sendMessage(tabId, {
      type: 'CMD_START_MSE_CAPTURE',
      captureId: jobId,
      restartFromZero,
    }).catch(() => {});
  }

  return publicJobView(jobRecord);
}

async function stopMseCaptureOnTab(tabId) {
  if (tabId < 0) return;
  try {
    const frames = await chrome.webNavigation?.getAllFrames?.({ tabId }).catch(() => null);
    const frameIds = frames?.length ? frames.map((f) => f.frameId) : [0];
    await Promise.all(
      frameIds.map((fid) =>
        chrome.tabs.sendMessage(tabId, { type: 'CMD_STOP_MSE_CAPTURE' }, { frameId: fid }).catch(() => {})
      )
    );
  } catch {
    await chrome.tabs.sendMessage(tabId, { type: 'CMD_STOP_MSE_CAPTURE' }).catch(() => {});
  }
}

function trimJobHistory() {
  if (jobs.size <= MAX_HISTORY_JOBS) return;
  const completed = Array.from(jobs.values())
    .filter((j) => j.status === 'complete' || j.status === 'error' || j.status === 'cancelled')
    .sort((a, b) => (a.startedAt || 0) - (b.startedAt || 0));
  while (jobs.size > MAX_HISTORY_JOBS && completed.length > 0) {
    const old = completed.shift();
    jobs.delete(old.jobId);
  }
}

function getJobsList() {
  return Array.from(jobs.values())
    .sort((a, b) => (b.startedAt || 0) - (a.startedAt || 0))
    .map(publicJobView);
}

// ---------------------------------------------------------------------------
// Save Helper for chrome.downloads (retries with a safe ASCII name before failing)
// ---------------------------------------------------------------------------
async function downloadBlobWithFallback({ url, title, ext, subfolder, saveAs }) {
  const primaryFilename = buildOutputFilename({ title, ext, subfolder });
  try {
    const downloadId = await chrome.downloads.download({
      url,
      filename: primaryFilename,
      conflictAction: 'uniquify',
      saveAs,
    });
    return { downloadId, filename: primaryFilename };
  } catch (firstErr) {
    // Do NOT pop up a second Save As dialog if the user explicitly cancelled
    if (/cancel/i.test(String(firstErr?.message || ''))) {
      throw firstErr;
    }
    // Retry once with a guaranteed-safe plain ASCII filename so finished downloads aren't lost
    const safeAscii = `streamgrab_${Date.now()}`;
    const fallbackFilename = buildOutputFilename({ title: safeAscii, ext, subfolder: '' });
    try {
      const downloadId = await chrome.downloads.download({
        url,
        filename: fallbackFilename,
        conflictAction: 'uniquify',
        saveAs,
      });
      return { downloadId, filename: fallbackFilename };
    } catch {
      throw firstErr;
    }
  }
}

// ---------------------------------------------------------------------------
// Handle Offscreen Engine Events & Save to Browser Downloads
// ---------------------------------------------------------------------------
async function handleOffscreenEvent(msg) {
  await readyPromise;
  if (!msg || !msg.type) return;

  if (msg.type === 'OFFSCREEN_JOB_PROGRESS') {
    const job = jobs.get(msg.jobId);
    // Never overwrite status of already-finished/failed/cancelled jobs
    if (!job || job.status === 'complete' || job.status === 'error' || job.status === 'cancelled') return;

    Object.assign(job, {
      phase: msg.phase ?? job.phase,
      status: msg.status ?? job.status,
      statusText: msg.statusText ?? job.statusText,
      progress: msg.progress ?? job.progress,
      downloadedBytes: msg.downloadedBytes ?? job.downloadedBytes,
      completedUnits: msg.completedUnits ?? job.completedUnits,
      totalUnits: msg.totalUnits ?? job.totalUnits,
      failedUnits: msg.failedUnits ?? job.failedUnits,
      speedBytesPerSec: msg.speedBytesPerSec ?? job.speedBytesPerSec,
      etaSec: msg.etaSec ?? job.etaSec,
      isLiveRecording: msg.isLiveRecording ?? job.isLiveRecording,
      recordedDuration: msg.recordedDuration ?? job.recordedDuration,
      elapsedSec: msg.elapsedSec ?? job.elapsedSec,
    });
    updateBadgeForTab();
    broadcastToUi({ type: 'JOB_PROGRESS', job: publicJobView(job) });
    return;
  }

  if (msg.type === 'OFFSCREEN_JOB_SAVED_DIRECTLY') {
    const job = jobs.get(msg.jobId);
    await removeHeaderRule(`job_${msg.jobId}`);
    if (!job || job.status === 'cancelled') return;

    job.status = 'complete';
    job.phase = 'complete';
    job.progress = 1;
    job.downloadedBytes = msg.size || job.downloadedBytes;
    job.outputFilename = `${msg.folderName}/${msg.filename}`;
    job.remuxNote = msg.remuxNote || '';
    job.statusText = msg.remuxNote
      ? `Saved to ${msg.folderName} (${msg.remuxNote})`
      : `Saved directly to ${msg.folderName}`;
    job.finishedAt = Date.now();
    flashDoneBadge();
    updateBadgeForTab();
    scheduleSessionPersist();
    broadcastToUi({ type: 'JOBS_UPDATED', jobs: getJobsList() });
    return;
  }

  if (msg.type === 'OFFSCREEN_JOB_READY') {
    const job = jobs.get(msg.jobId);
    if (!job || job.status === 'cancelled') {
      sendToOffscreen({ type: 'REVOKE_BLOB', blobUrl: msg.blobUrl, jobId: msg.jobId }).catch(() => {});
      if (msg.audioBlobUrl) {
        sendToOffscreen({ type: 'REVOKE_BLOB', blobUrl: msg.audioBlobUrl, jobId: msg.jobId }).catch(() => {});
      }
      return;
    }

    await removeHeaderRule(`job_${job.jobId}`);

    job.downloadedBytes = msg.size || job.downloadedBytes;
    job.remuxNote = msg.remuxNote || '';
    job._readyPayload = {
      blobUrl: msg.blobUrl,
      ext: msg.ext || 'mp4',
      audioBlobUrl: msg.audioBlobUrl || null,
      audioExt: msg.audioExt || 'm4a',
    };
    job.phase = 'saving';
    job.statusText = 'Saving file to Downloads…';
    job.progress = 0.99;
    broadcastToUi({ type: 'JOBS_UPDATED', jobs: getJobsList() });

    await triggerReadyJobSave(job);
    return;
  }

  if (msg.type === 'OFFSCREEN_JOB_NATIVE_HANDOFF') {
    const job = jobs.get(msg.jobId);
    if (!job || job.status === 'cancelled') return;

    const nativeRuleKey = `native_${job.jobId}`;
    await removeHeaderRule(`job_${job.jobId}`);
    await setScopedHeaderRules(nativeRuleKey, [msg.url], job.headers || {}, { includeAllTabs: true });

    job.phase = 'saving';
    job.statusText = 'Streaming large file directly via browser downloads…';

    try {
      const saved = await downloadBlobWithFallback({
        url: msg.url,
        title: job.title,
        ext: msg.ext || 'mp4',
        subfolder: settings.subfolder,
        saveAs: settings.saveMode === 'ask',
      });
      job.outputFilename = saved.filename;
      downloadIdToJob.set(saved.downloadId, {
        jobId: job.jobId,
        blobUrl: null,
        ruleKey: nativeRuleKey,
        isSecondary: false,
      });
    } catch (err) {
      await removeHeaderRule(nativeRuleKey);
      job.status = 'error';
      job.error = err?.message || String(err);
      job.statusText = job.error;
      job.finishedAt = Date.now();
    }
    updateBadgeForTab();
    scheduleSessionPersist();
    broadcastToUi({ type: 'JOBS_UPDATED', jobs: getJobsList() });
    return;
  }

  if (msg.type === 'OFFSCREEN_JOB_ERROR') {
    const job = jobs.get(msg.jobId);
    await removeHeaderRule(`job_${msg.jobId}`);
    if (!job) return;
    if (job.status === 'complete' || job.status === 'cancelled') return;

    job.status = msg.cancelled ? 'cancelled' : 'error';
    job.error = msg.cancelled ? '' : (msg.error || 'Download failed');
    job.statusText = msg.cancelled ? 'Cancelled' : job.error;
    job.finishedAt = Date.now();

    updateBadgeForTab();
    scheduleSessionPersist();
    broadcastToUi({ type: 'JOBS_UPDATED', jobs: getJobsList() });
  }
}

chrome.downloads.onChanged.addListener(async (delta) => {
  await readyPromise;
  const entry = downloadIdToJob.get(delta.id);
  if (!entry) return;

  if (delta.state?.current === 'complete' || delta.state?.current === 'interrupted') {
    downloadIdToJob.delete(delta.id);
    if (entry.ruleKey) {
      await removeHeaderRule(entry.ruleKey);
    }

    const job = jobs.get(entry.jobId);
    if (delta.state.current === 'complete') {
      // Only revoke blob & delete OPFS once save actually succeeded
      if (entry.blobUrl) {
        sendToOffscreen({ type: 'REVOKE_BLOB', blobUrl: entry.blobUrl, jobId: entry.jobId }).catch(() => {});
      }
      if (job && !entry.isSecondary) {
        job.status = 'complete';
        job.phase = 'complete';
        job.progress = 1;
        job.canSaveAgain = false;
        job._readyPayload = null;
        job.statusText = job.remuxNote ? `Saved (${job.remuxNote})` : 'Saved';
        job.finishedAt = Date.now();
        flashDoneBadge();
      }
    } else if (job && !entry.isSecondary) {
      // Interrupted / cancelled save keeps the finished file alive for "Save Again"
      if (job._readyPayload?.blobUrl) {
        job.status = 'ready';
        job.phase = 'ready';
        job.canSaveAgain = true;
        job.statusText = `Save interrupted (${delta.error?.current || 'cancelled'}) — click Save Again`;
      } else {
        job.status = 'error';
        job.error = delta.error?.current || 'Download interrupted';
        job.statusText = job.error;
        job.finishedAt = Date.now();
      }
    }
    updateBadgeForTab();
    scheduleSessionPersist();
    broadcastToUi({ type: 'JOBS_UPDATED', jobs: getJobsList() });
  }
});

// Reusable Save helper — keeps ready blob/OPFS intact on Save As cancel or failure
async function triggerReadyJobSave(job) {
  const ready = job?._readyPayload;
  if (!ready?.blobUrl) {
    throw new Error('Finished file is no longer in memory');
  }
  const saveAs = settings.saveMode === 'ask';
  try {
    const saved = await downloadBlobWithFallback({
      url: ready.blobUrl,
      title: job.title,
      ext: ready.ext || 'mp4',
      subfolder: settings.subfolder,
      saveAs,
    });
    job.outputFilename = saved.filename;
    job.status = 'downloading';
    job.phase = 'saving';
    job.canSaveAgain = false;
    job.statusText = 'Saving file to Downloads…';
    downloadIdToJob.set(saved.downloadId, {
      jobId: job.jobId,
      blobUrl: ready.blobUrl,
      ruleKey: null,
      isSecondary: false,
    });

    if (ready.audioBlobUrl) {
      try {
        const savedAudio = await downloadBlobWithFallback({
          url: ready.audioBlobUrl,
          title: `${job.title}_audio`,
          ext: ready.audioExt || 'm4a',
          subfolder: settings.subfolder,
          saveAs: false,
        });
        downloadIdToJob.set(savedAudio.downloadId, {
          jobId: job.jobId,
          blobUrl: ready.audioBlobUrl,
          ruleKey: null,
          isSecondary: true,
        });
      } catch {
        // Keep main save alive and note audio failure
        job.remuxNote = [job.remuxNote, 'Separate audio save failed'].filter(Boolean).join('; ');
      }
    }
    scheduleSessionPersist();
    broadcastToUi({ type: 'JOBS_UPDATED', jobs: getJobsList() });
  } catch (err) {
    // Keep blob/OPFS alive so user can click "Save Again"
    job.status = 'ready';
    job.phase = 'ready';
    job.canSaveAgain = true;
    const isCancel = /cancel/i.test(String(err?.message || ''));
    job.statusText = isCancel
      ? 'Save As cancelled — click Save Again (or Dismiss to delete)'
      : `Save failed (${err?.message || 'error'}) — click Save Again`;
    updateBadgeForTab();
    scheduleSessionPersist();
    broadcastToUi({ type: 'JOBS_UPDATED', jobs: getJobsList() });
  }
}

// ---------------------------------------------------------------------------
// Optional Local Companion (yt-dlp + 64-bit ffmpeg) Bridge (adaptive polling)
// ---------------------------------------------------------------------------
let companionPolling = false;

function companionBaseUrl() {
  return (settings.companionUrl || DEFAULT_SETTINGS.companionUrl).replace(/\/+$/, '');
}

function companionHeaders(isJson = false) {
  const h = {};
  if (isJson) h['Content-Type'] = 'application/json';
  const tok = settings.companionToken || BUILTIN_COMPANION_TOKEN;
  if (tok) h['X-StreamGrab-Token'] = tok;
  return h;
}

async function checkCompanionHealth() {
  await readyPromise;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 2500);
  try {
    const res = await fetch(`${companionBaseUrl()}/health`, {
      headers: companionHeaders(false),
      signal: ctrl.signal,
    });
    clearTimeout(timer);
    if (!res.ok) return { online: false, authRequired: res.status === 401 || res.status === 403 };
    const data = await res.json();
    return { online: true, ...data };
  } catch {
    clearTimeout(timer);
    return { online: false };
  }
}

/**
 * Forget companion jobs. The companion keeps its own history, so when it is not running the removal
 * is remembered and repeated once it is back. Otherwise it would list the jobs again.
 */
async function removeCompanionJobs(ids) {
  for (const id of ids) {
    jobs.delete(id);
    removedCompanionJobs.add(id);
  }
  await saveRemovedCompanionJobs();
  await sendCompanionRemovals(ids);
}

async function sendCompanionRemovals(ids) {
  try {
    for (const jobId of ids) await companionPost('/remove', { jobId });
  } catch {
    // Not running: pollCompanionJobsOnce() tries again
  }
}

async function saveRemovedCompanionJobs() {
  await chrome.storage.local
    .set({ removed_companion_jobs: Array.from(removedCompanionJobs).slice(-200) })
    .catch(() => {});
}

async function pollCompanionJobsOnce() {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 1500);
  try {
    const res = await fetch(`${companionBaseUrl()}/jobs`, {
      headers: companionHeaders(false),
      signal: ctrl.signal,
    });
    clearTimeout(timer);
    if (!res.ok) return null;
    const data = await res.json();
    if (!data?.ok || !Array.isArray(data.jobs)) return null;

    let anyRunning = false;
    let newlyCompleted = false;
    let statusChanged = false;
    const seenIds = new Set();

    for (const cj of data.jobs) {
      seenIds.add(cj.jobId);
      if (removedCompanionJobs.has(cj.jobId)) continue;
      const prev = jobs.get(cj.jobId);
      if (!prev || prev.status !== cj.status || prev.phase !== cj.phase) {
        statusChanged = true;
      }
      if (prev && prev.status === 'downloading' && cj.status === 'complete') {
        newlyCompleted = true;
      }
      // Preserve source tab/stream refs for fresh-credential retry
      jobs.set(cj.jobId, {
        ...cj,
        _srcTabId: prev?._srcTabId,
        _srcStreamId: prev?._srcStreamId,
      });
      if (cj.status === 'downloading' || cj.status === 'paused') {
        anyRunning = true;
      }
    }

    if (removedCompanionJobs.size > 0) {
      const stillListed = [];
      for (const id of removedCompanionJobs) {
        if (seenIds.has(id)) stillListed.push(id);
        else removedCompanionJobs.delete(id);
      }
      saveRemovedCompanionJobs();
      sendCompanionRemovals(stillListed);
    }

    // Reconcile any local companion job missing from companion's list (e.g. wiped/restarted)
    for (const [jid, j] of jobs.entries()) {
      if (j.engine === 'companion' && !seenIds.has(jid) && j.status === 'downloading') {
        j.status = 'error';
        j.canRetry = false;
        j.speedBytesPerSec = 0;
        j.statusText = 'Companion restarted — start download again';
        statusChanged = true;
      }
    }

    updateBadgeForTab();
    if (newlyCompleted) flashDoneBadge();
    if (statusChanged) scheduleSessionPersist('jobs');
    broadcastToUi({ type: 'JOBS_UPDATED', jobs: getJobsList() });
    return anyRunning;
  } catch {
    clearTimeout(timer);
    return null;
  }
}

async function startCompanionPolling() {
  if (companionPolling) return;
  companionPolling = true;
  try {
    for (let misses = 0; misses < 10;) {
      const running = await pollCompanionJobsOnce();
      if (running === false) break;
      misses = running === null ? misses + 1 : 0;
      const uiOpen = chrome.runtime.getContexts
        ? (await chrome.runtime.getContexts({ contextTypes: ['POPUP', 'TAB'] }).catch(() => [])).length > 0
        : true;
      await new Promise((r) => setTimeout(r, uiOpen ? 650 : 3000));
    }
  } finally {
    companionPolling = false;
  }
}

let pairing = null;

/** Ask the companion for its token. The user confirms in a dialog that the companion shows. */
function pairWithCompanion() {
  pairing ??= requestPairing().finally(() => { pairing = null; });
  return pairing;
}

async function requestPairing() {
  await readyPromise;
  const post = (path, body) => fetch(`${companionBaseUrl()}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });

  const res = await post('/pair', {}).catch(() => null);
  if (!res) throw new Error('The companion is not running.');
  if (res.status === 401 || res.status === 404) {
    throw new Error('This companion is an older version. Download the latest one, or paste its token in Settings.');
  }
  const { pairId, error } = await res.json();
  if (!res.ok) throw new Error(error || 'The companion refused the request.');

  const deadline = Date.now() + 130_000;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 700));
    await chrome.runtime.getPlatformInfo(); // an extension call keeps this worker alive while we wait
    const answer = await post('/pair/status', { pairId }).then((r) => r.json()).catch(() => null);
    if (!answer) throw new Error('The companion stopped.');
    if (answer.status === 'approved') {
      await saveSettings({ companionToken: answer.token });
      return;
    }
    if (answer.status !== 'pending') throw new Error('The connection was declined.');
  }
  throw new Error('Nobody answered the question on the companion.');
}

async function companionPost(path, body = {}) {
  await readyPromise;
  const res = await fetch(`${companionBaseUrl()}${path}`, {
    method: 'POST',
    headers: companionHeaders(true),
    body: JSON.stringify(body),
  });
  if (!res.ok) {
    const errText = await res.text().catch(() => `HTTP ${res.status}`);
    throw new Error(errText || `Companion returned HTTP ${res.status}`);
  }
  return await res.json();
}

async function sendToCompanion({
  url,
  pageUrl,
  tabId = -1,
  streamId = null,
  title,
  kind = 'native',
  qualityLabel = 'Native MP4',
  maxHeight = 0,
  codecLabel = '',
  isHdr = null,
  audioLanguage = '',
  exactVariantUrl = false,
  headers,
}) {
  await readyPromise;
  const targetUrl = url || pageUrl;
  if (!targetUrl || !/^https?:\/\//i.test(targetUrl)) {
    throw new Error('Only http:// or https:// URLs can be sent to the companion.');
  }

  let cookies = [];
  try {
    const rawCookies = await chrome.cookies.getAll({ url: targetUrl });
    cookies = rawCookies.map((c) => ({
      domain: c.domain,
      path: c.path || '/',
      secure: Boolean(c.secure),
      expirationDate: Math.floor(c.expirationDate || 0),
      name: c.name,
      value: c.value,
    }));
  } catch {
    // Proceed without cookies
  }

  let authHeader = '';
  let customHeaders = {};
  try {
    const targetHost = new URL(targetUrl).hostname;
    if (!headers?.authHost || headers.authHost === targetHost) {
      if (headers?.authorization) authHeader = headers.authorization;
      if (headers?.custom) customHeaders = headers.custom;
    }
  } catch { /* ignore */ }

  const res = await companionPost('/download', {
    url: targetUrl,
    pageUrl: pageUrl || '',
    title: sanitizeFilename(title || 'video'),
    kind,
    qualityLabel,
    maxHeight,
    codecLabel: codecLabel || '',
    isHdr: typeof isHdr === 'boolean' ? isHdr : null,
    audioLanguage,
    exactVariantUrl,
    concurrency: settings.concurrency || 8,
    saveMode: settings.saveMode || 'auto', // Let companion ignore subfolder in folder mode
    askUpFront: settings.saveMode === 'ask',
    referer: headers?.referer || '',
    origin: headers?.origin || '',
    userAgent: headers?.userAgent || '',
    authorization: authHeader,
    customHeaders,
    cookies,
    subfolder: settings.subfolder || '',
  });

  if (res?.job) {
    jobs.set(res.job.jobId, { ...res.job, _srcTabId: tabId, _srcStreamId: streamId });
    startCompanionPolling();
    updateBadgeForTab();
    scheduleSessionPersist();
    broadcastToUi({ type: 'JOBS_UPDATED', jobs: getJobsList() });
  }
  return res;
}

// ---------------------------------------------------------------------------
// Port & Message Routing
// ---------------------------------------------------------------------------
chrome.runtime.onConnect.addListener((port) => {
  if (port.name === 'offscreen-engine') {
    offscreenPort = port;
    clearTimeout(orphanCheckTimer);
    port.onMessage.addListener((msg) => {
      handleOffscreenEvent(msg).catch(() => {});
    });
    port.onDisconnect.addListener(() => {
      if (offscreenPort === port) offscreenPort = null;
      // If offscreen crashed while jobs are still running, fail orphaned jobs cleanly
      clearTimeout(orphanCheckTimer);
      orphanCheckTimer = setTimeout(async () => {
        await readyPromise;
        if (offscreenPort) return; // Reconnected cleanly
        let changed = false;
        for (const job of jobs.values()) {
          // Skip companion jobs when the browser offscreen page closes idle
          if (job.engine === 'companion') continue;
          if ((job.status === 'downloading' || job.status === 'paused') && job.phase !== 'saving') {
            job.status = 'error';
            job.error = 'Background downloader restarted — please retry';
            job.statusText = job.error;
            job.finishedAt = Date.now();
            await removeHeaderRule(`job_${job.jobId}`);
            changed = true;
          }
        }
        if (changed) {
          updateBadgeForTab();
          scheduleSessionPersist();
          broadcastToUi({ type: 'JOBS_UPDATED', jobs: getJobsList() });
        }
      }, 2500);
    });
  }
});

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || !msg.type || msg.target === 'offscreen') return;

  // Store unique hostnames only (never unbounded segment URL arrays)
  if (msg.type === 'OFFSCREEN_EXTEND_DNR_HOSTS') {
    (async () => {
      await readyPromise;
      const job = jobs.get(msg.jobId);
      if (job && Array.isArray(msg.urls) && msg.urls.length) {
        const newHosts = extractHosts(msg.urls);
        const mergedSet = new Set([...(job._dnrHosts || []), ...newHosts]);
        if (mergedSet.size > (job._dnrHosts?.length || 0)) {
          job._dnrHosts = Array.from(mergedSet).slice(0, 40);
          const hostUrls = job._dnrHosts.map((h) => `https://${h}/`);
          await setScopedHeaderRules(`job_${job.jobId}`, hostUrls, job.headers || {});
        }
      }
      sendResponse({ ok: true });
    })().catch(() => sendResponse({ ok: false }));
    return true;
  }

  // Where should a file finished by the browser engine go? null = no companion to hand it to.
  if (msg.type === 'OFFSCREEN_RESOLVE_COMPANION_TARGET') {
    (async () => {
      const health = await checkCompanionHealth();
      const wanted = msg.saveMode === 'folder' || (msg.saveMode === 'auto' && settings.preferCompanion);
      if (!wanted || !health.online || !health.canImport) return sendResponse(null);
      sendResponse({
        url: companionBaseUrl(),
        headers: companionHeaders(),
        subfolder: msg.saveMode === 'folder' ? '' : settings.subfolder,
        hasChosenFolder: Boolean(health.configuredDir),
      });
    })().catch(() => sendResponse(null));
    return true;
  }

  if (msg.type.startsWith('OFFSCREEN_')) {
    handleOffscreenEvent(msg).catch(() => {});
    return;
  }

  // Events from MAIN -> ISOLATED content scripts
  if (msg.type === 'PAGE_MANIFEST_INTERCEPTED') {
    readyPromise.then(() => {
      const tabId = sender.tab?.id;
      if (tabId >= 0) {
        registerStreamCandidate(tabId, {
          url: msg.url,
          baseUrl: msg.baseUrl || msg.url,
          kind: msg.kind,
          ext: 'mp4',
          manifestText: msg.manifestText || null,
          headers: {
            headersCaptured: false,
            hasReferer: Boolean(msg.pageUrl || sender.tab?.url),
            referer: msg.pageUrl || sender.tab?.url || '',
            origin: '',
            userAgent: '',
            authorization: '',
            custom: {},
            authHost: '',
          },
          frameId: sender.frameId ?? 0,
          source: 'page-intercept',
        });
      }
    });
    return;
  }

  if (msg.type === 'PAGE_MSE_ACTIVE') {
    readyPromise.then(() => {
      const tabId = sender.tab?.id;
      if (tabId >= 0) {
        const st = getOrCreateTabState(tabId);
        st.mseActive = true;
        st.mseTracks = msg.tracks || [];
        st.mseFrameId = sender.frameId ?? 0;
        if (msg.drmDetected) {
          st.drmDetected = true;
          st.drmSystem = st.drmSystem || 'EME DRM';
        }
        updateBadgeForTab(tabId);
        scheduleSessionPersist(tabId);
        broadcastToUi({ type: 'TAB_STREAMS_UPDATED', tabId });
      }
    });
    return;
  }

  if (msg.type === 'PAGE_DRM_DETECTED') {
    readyPromise.then(() => {
      const tabId = sender.tab?.id;
      if (tabId >= 0) {
        const st = getOrCreateTabState(tabId);
        st.drmDetected = true;
        st.drmSystem = msg.system || 'EME DRM';
        updateBadgeForTab(tabId);
        scheduleSessionPersist(tabId);
        broadcastToUi({ type: 'TAB_STREAMS_UPDATED', tabId });
      }
    });
    return;
  }

  // UI requests. Always reply, even on errors, so the popup never hangs.
  if (msg.type === 'UI_GET_TAB_STATE') {
    (async () => {
      try {
        await readyPromise;
        let tabId = msg.tabId;
        let tab = null;
        if (tabId === undefined || tabId === null) {
          [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
          tabId = tab?.id;
        } else {
          tab = await chrome.tabs.get(tabId).catch(() => null);
        }
        if (tabId === undefined || tabId === null) {
          sendResponse({ ok: false, error: 'No active tab' });
          return;
        }

        const st = await scanTabFrames(tabId, { silent: true });

        // Lazy-probe unprobed HLS/DASH manifests with 500ms race so popup renders instantaneously
        const unprobed = st.streams.filter(
          (s) => (s.kind === 'hls' || s.kind === 'dash') && !s.isSubVariant && (!s.probeAttempted || (s.isMaster && !s.variantProbeAttempted))
        ).slice(0, 4);

        let probesPromise = null;
        if (unprobed.length > 0) {
          probesPromise = Promise.all(
            unprobed.map((s) =>
              probeCandidate(tabId, s, { allowNetwork: true, probeTopVariant: true, silent: true }).catch(() => {})
            )
          );
          await Promise.race([probesPromise, new Promise((r) => setTimeout(r, 500))]);
        }

        pollCompanionJobsOnce().then((running) => { if (running) startCompanionPolling(); }).catch(() => {});
        const streams = getRankedStreamsForTab(st);
        const suggestedTitle = getSmartTitleForTab(st, streams[0]?.isCurrentPage ? streams[0].url : '');

        sendResponse({
          ok: true,
          tabId,
          pageUrl: tab?.url || st.pageUrl || '',
          pageTitle: tab?.title || st.pageTitle || '',
          suggestedTitle,
          streams,
          mseActive: Boolean(st.mseActive),
          mseTracks: st.mseTracks || [],
          drmDetected: Boolean(st.drmDetected),
          drmSystem: st.drmSystem || '',
          jobs: getJobsList(),
          settings,
        });

        // Push enriched qualities directly to popup if any slow probes finished after the 500ms cutoff
        if (probesPromise) {
          probesPromise.then(() => {
            broadcastToUi({ type: 'TAB_STREAMS', tabId, streams: getRankedStreamsForTab(st) });
          });
        }
      } catch (err) {
        sendResponse({ ok: false, error: err?.message || 'Failed to inspect tab' });
      }
    })();
    return true;
  }

  if (msg.type === 'UI_CLEAR_EARLIER_STREAMS') {
    readyPromise.then(() => {
      const st = tabStates.get(msg.tabId);
      if (st) {
        clearEarlierStreams(st);
        scheduleSessionPersist(msg.tabId);
      }
      sendResponse({ ok: true, streams: getRankedStreamsForTab(st) });
    });
    return true;
  }

  if (msg.type === 'UI_START_DOWNLOAD') {
    startDownloadJob(msg)
      .then((job) => sendResponse({ ok: true, job }))
      .catch((err) => sendResponse({ ok: false, error: err?.message || String(err) }));
    return true;
  }

  if (msg.type === 'UI_START_MSE_CAPTURE') {
    startMseCaptureJob(msg)
      .then((job) => sendResponse({ ok: true, job }))
      .catch((err) => sendResponse({ ok: false, error: err?.message || String(err) }));
    return true;
  }

  if (msg.type === 'UI_JOB_ACTION') {
    (async () => {
      try {
        await readyPromise;
        const job = jobs.get(msg.jobId);
        if (!job) return sendResponse({ ok: false, error: 'Job not found' });

        // Handle Native Companion jobs (Cancel, Retry/Resume from disk with fresh credentials, Remove)
        if (job.engine === 'companion') {
          if (msg.action === 'cancel') {
            await companionPost('/cancel', { jobId: msg.jobId }).catch(() => {});
            job.status = 'cancelled';
            job.statusText = 'Cancelled (click Resume to continue from disk)';
            job.speedBytesPerSec = 0;
          } else if (msg.action === 'retry' || msg.action === 'retry_elsewhere') {
            const retryPayload = {
              jobId: msg.jobId,
              useCurrentFolder: msg.action === 'retry_elsewhere',
            };
            // Attach freshest URL, headers & cookies from the source tab if still present
            const srcTab = typeof job._srcTabId === 'number' ? tabStates.get(job._srcTabId) : null;
            const srcStream = srcTab && job._srcStreamId ? srcTab.streams.find((s) => s.id === job._srcStreamId) : null;
            if (srcStream?.url && /^https?:/i.test(srcStream.url)) {
              retryPayload.url = srcStream.url;
              if (srcStream.headers?.referer) retryPayload.referer = srcStream.headers.referer;
              if (srcStream.headers?.origin) retryPayload.origin = srcStream.headers.origin;
              if (srcStream.headers?.userAgent) retryPayload.userAgent = srcStream.headers.userAgent;
              try {
                const rawCookies = await chrome.cookies.getAll({ url: srcStream.url });
                retryPayload.cookies = rawCookies.map((c) => ({
                  domain: c.domain,
                  path: c.path || '/',
                  secure: Boolean(c.secure),
                  expirationDate: Math.floor(c.expirationDate || 0),
                  name: c.name,
                  value: c.value,
                }));
              } catch { /* ignore */ }
            }
            const res = await companionPost('/retry', retryPayload);
            if (res?.job) jobs.set(msg.jobId, { ...res.job, _srcTabId: job._srcTabId, _srcStreamId: job._srcStreamId });
            startCompanionPolling();
          } else if (msg.action === 'remove') {
            await removeCompanionJobs([msg.jobId]);
          }
          updateBadgeForTab();
          scheduleSessionPersist();
          broadcastToUi({ type: 'JOBS_UPDATED', jobs: getJobsList() });
          return sendResponse({ ok: true });
        }

        if (msg.action === 'save_again') {
          // The click may just have renewed the folder permission, so try the chosen folder first
          const res = settings.saveMode === 'folder'
            ? await sendToOffscreen({ type: 'RETRY_FOLDER_SAVE', jobId: msg.jobId }).catch(() => null)
            : null;
          if (!res?.saved) await triggerReadyJobSave(job);
          return sendResponse({ ok: true });
        }

        if (msg.action === 'pause') {
          await sendToOffscreen({ type: 'PAUSE_JOB', jobId: msg.jobId }).catch(() => {});
        } else if (msg.action === 'resume') {
          await sendToOffscreen({ type: 'RESUME_JOB', jobId: msg.jobId }).catch(() => {});
        } else if (msg.action === 'stop') {
          if (job.isMseCapture) {
            await stopMseCaptureOnTab(job.tabId);
          }
          await sendToOffscreen({ type: 'STOP_JOB', jobId: msg.jobId }).catch(() => {});
        } else if (msg.action === 'cancel') {
          // Always mark cancelled in background directly so stuck/orphaned jobs never hang
          job.status = 'cancelled';
          job.statusText = 'Cancelled';
          job.finishedAt = Date.now();
          if (job.isMseCapture) {
            await stopMseCaptureOnTab(job.tabId);
          }
          await sendToOffscreen({ type: 'CANCEL_JOB', jobId: msg.jobId }).catch(() => {});
          await removeHeaderRule(`job_${msg.jobId}`);
          updateBadgeForTab();
          scheduleSessionPersist();
          broadcastToUi({ type: 'JOBS_UPDATED', jobs: getJobsList() });
        } else if (msg.action === 'remove') {
          // Clean up preserved ready blob/OPFS file only when user explicitly dismisses
          if (job._readyPayload?.blobUrl) {
            sendToOffscreen({ type: 'REVOKE_BLOB', blobUrl: job._readyPayload.blobUrl, jobId: job.jobId }).catch(() => {});
          }
          if (job._readyPayload?.audioBlobUrl) {
            sendToOffscreen({ type: 'REVOKE_BLOB', blobUrl: job._readyPayload.audioBlobUrl, jobId: job.jobId }).catch(() => {});
          }
          jobs.delete(msg.jobId);
          scheduleSessionPersist();
          broadcastToUi({ type: 'JOBS_UPDATED', jobs: getJobsList() });
        }
        sendResponse({ ok: true });
      } catch (err) {
        sendResponse({ ok: false, error: err?.message || 'Action failed' });
      }
    })();
    return true;
  }

  if (msg.type === 'UI_CLEAR_HISTORY') {
    readyPromise.then(async () => {
      const { finished, resumable } = splitHistory(jobs.values());
      const ids = msg.includeResumable ? [...finished, ...resumable] : finished;
      const companionIds = ids.filter((id) => jobs.get(id).engine === 'companion');
      for (const id of ids) jobs.delete(id);
      await removeCompanionJobs(companionIds);
      scheduleSessionPersist();
      broadcastToUi({ type: 'JOBS_UPDATED', jobs: getJobsList() });
      sendResponse({ ok: true, jobs: getJobsList() });
    });
    return true;
  }

  if (msg.type === 'UI_GET_JOBS') {
    readyPromise.then(async () => {
      await pollCompanionJobsOnce().catch(() => {});
      sendResponse({ ok: true, jobs: getJobsList(), settings });
    });
    return true;
  }

  if (msg.type === 'UI_PICK_COMPANION_FOLDER') {
    companionPost('/pick-folder', {})
      .then((res) => sendResponse(res))
      .catch((err) => sendResponse({ ok: false, error: err?.message || String(err) }));
    return true;
  }

  if (msg.type === 'UI_RESET_COMPANION_FOLDER') {
    companionPost('/reset-folder', {})
      .then((res) => sendResponse(res))
      .catch((err) => sendResponse({ ok: false, error: err?.message || String(err) }));
    return true;
  }

  if (msg.type === 'UI_SET_COMPANION_AUTOSTART') {
    companionPost('/autostart', { enabled: Boolean(msg.enabled) })
      .then((res) => sendResponse(res))
      .catch((err) => sendResponse({ ok: false, error: err?.message || String(err) }));
    return true;
  }

  if (msg.type === 'UI_SAVE_SETTINGS') {
    saveSettings(msg.patch || {})
      .then(() => sendResponse({ ok: true, settings }))
      .catch((err) => sendResponse({ ok: false, error: err?.message || String(err) }));
    return true;
  }

  if (msg.type === 'UI_PAIR_COMPANION') {
    // The popup closes as soon as the companion's dialog takes focus, so also tell whoever is open
    pairWithCompanion()
      .then(() => ({ ok: true }), (err) => ({ ok: false, error: err?.message || String(err) }))
      .then((result) => {
        broadcastToUi({ type: 'COMPANION_PAIRED', ...result });
        sendResponse(result);
      });
    return true;
  }

  if (msg.type === 'UI_CHECK_COMPANION') {
    checkCompanionHealth().then((status) => sendResponse(status));
    return true;
  }

  if (msg.type === 'UI_SEND_COMPANION') {
    sendToCompanion(msg)
      .then((res) => sendResponse({ ok: true, result: res }))
      .catch((err) => sendResponse({ ok: false, error: err?.message || String(err) }));
    return true;
  }
});

// ---------------------------------------------------------------------------
// Instant 1-Click Mode Handler
// ---------------------------------------------------------------------------
chrome.action.onClicked.addListener(async (tab) => {
  await readyPromise;
  if (!tab?.id) return;
  const st = await scanTabFrames(tab.id);
  const streams = getRankedStreamsForTab(st).filter((s) => s.isCurrentPage && !s.hasDrm);

  if (streams.length > 0) {
    const top = streams[0];
    const title = getSmartTitleForTab(st, top.url);
    try {
      await startDownloadJob({ tabId: tab.id, streamId: top.id, title });
      return;
    } catch {
      // Fall through to open manager on error
    }
  }

  chrome.tabs.create({ url: chrome.runtime.getURL(`manager.html?tabId=${tab.id}`) });
});

// ---------------------------------------------------------------------------
// Tab Navigation & Cleanup Listeners
// ---------------------------------------------------------------------------
chrome.webNavigation.onCommitted.addListener(async (details) => {
  await readyPromise;
  if (details.frameId !== 0 || details.tabId < 0 || details.documentLifecycle === 'prerender') return;
  const prev = tabStates.get(details.tabId);
  if (prev?.documentId !== details.documentId) finishMseCapturesOnTab(details.tabId);
  tabStates.set(details.tabId, commitDocument(prev, details));
  if (details.url && /^https?:/i.test(details.url)) {
    try { tabOriginMap.set(details.tabId, new URL(details.url).origin); } catch { /* ignore */ }
  }
  updateBadgeForTab(details.tabId);
  scheduleSessionPersist(details.tabId);
  broadcastToUi({ type: 'TAB_STREAMS_UPDATED', tabId: details.tabId });
});

// Single-page sites open the next video without loading a new document
async function onInPageNavigation(details) {
  await readyPromise;
  if (details.frameId !== 0 || details.tabId < 0) return;
  const st = getOrCreateTabState(details.tabId);
  if (!enterPage(st, details.url, details.timeStamp)) return;
  updateBadgeForTab(details.tabId);
  scheduleSessionPersist(details.tabId);
  broadcastToUi({ type: 'TAB_STREAMS_UPDATED', tabId: details.tabId });
}
chrome.webNavigation.onHistoryStateUpdated.addListener(onInPageNavigation);
chrome.webNavigation.onReferenceFragmentUpdated.addListener(onInPageNavigation);

/** The captured player is gone, so save what was recorded instead of leaving the job stuck. */
function finishMseCapturesOnTab(tabId) {
  for (const job of jobs.values()) {
    if (job.isMseCapture && job.tabId === tabId && job.status === 'downloading' && job.phase === 'recording') {
      sendToOffscreen({ type: 'STOP_JOB', jobId: job.jobId }).catch(() => {});
    }
  }
}

chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  readyPromise.then(() => {
    if (changeInfo.url && /^https?:/i.test(changeInfo.url)) {
      try { tabOriginMap.set(tabId, new URL(changeInfo.url).origin); } catch { /* ignore */ }
    }
    if (changeInfo.title) {
      const st = tabStates.get(tabId);
      if (st) noteTitle(st, changeInfo.title);
    }
    if (changeInfo.status === 'complete' && tab?.url) {
      const st = tabStates.get(tabId);
      if (st) {
        enterPage(st, tab.url);
        noteTitle(st, tab.title);
      }
      updateBadgeForTab(tabId);
    }
  });
});

chrome.tabs.onActivated.addListener(({ tabId }) => {
  readyPromise.then(() => updateBadgeForTab(tabId));
});

chrome.tabs.onRemoved.addListener((tabId) => {
  readyPromise.then(() => {
    finishMseCapturesOnTab(tabId);
    tabStates.delete(tabId);
    tabOriginMap.delete(tabId);
    scheduleSessionPersist(tabId);
  });
});

// Context menu so user can always reach Manager/Settings even in Instant 1-Click mode
chrome.runtime.onInstalled.addListener(() => {
  chrome.contextMenus.removeAll(() => {
    chrome.contextMenus.create({
      id: 'streamgrab-open-manager',
      title: 'Open StreamGrab Manager & Settings',
      contexts: ['action'],
    });
  });
});

chrome.contextMenus?.onClicked.addListener((info, tab) => {
  if (info.menuItemId === 'streamgrab-open-manager') {
    const q = tab?.id ? `?tabId=${tab.id}` : '';
    chrome.tabs.create({ url: chrome.runtime.getURL(`manager.html${q}`) });
  }
});
