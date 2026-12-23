/**
 * Multi-threaded media downloader engine.
 *
 *  - Range requests must return HTTP 206 with the exact byte length. A missing chunk of a direct file
 *    is fatal; missing HLS/DASH segments are reported.
 *  - Single-file DASH tracks stream straight to OPFS, never through one big ArrayBuffer.
 *  - Live HLS is tracked by media sequence (not URL, tokens rotate), tolerates playlist outages, and
 *    saves what was recorded when the stream goes quiet.
 *  - Manifests are resolved against the final redirected URL.
 *  - A 25-second stall timeout per request keeps hung connections from freezing a job.
 *  - Every segment, key, map and audio host is registered before it is fetched, so header rules apply.
 *  - Live dynamic DASH is rejected with a clear error.
 */

import { parseHlsPlaylist, selectDefaultHlsAudioUrl } from './hlsParser.js';
import { parseDashManifest } from './dashParser.js';
import { decryptAes128Cbc, resolveSegmentIv } from './aesCrypto.js';
import { OrderedTrackWriter, cleanupJobStorage, stripFakeTsPrefix } from './opfsStore.js';
import { remuxMedia, DEFAULT_MAX_WASM_BYTES } from './remuxClient.js';

const DIRECT_PARALLEL_MIN_BYTES = 4 * 1024 * 1024;   // 4 MB
const DIRECT_PARALLEL_MAX_BYTES = 450 * 1024 * 1024; // 450 MB
const DIRECT_CHUNK_SIZE = 4 * 1024 * 1024;           // 4 MB per chunk
const STALL_TIMEOUT_MS = 25 * 1000;                  // 25s inactivity timeout per fetch/read

class RangeNotSupportedError extends Error {
  constructor(msg) {
    super(msg);
    this.name = 'RangeNotSupportedError';
  }
}

function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new DOMException('Aborted', 'AbortError'));
    const t = setTimeout(resolve, ms);
    signal?.addEventListener('abort', () => {
      clearTimeout(t);
      reject(new DOMException('Aborted', 'AbortError'));
    }, { once: true });
  });
}

function collectDistinctHostUrls(urls) {
  const byHost = new Map();
  for (const u of urls) {
    if (!u || typeof u !== 'string') continue;
    try {
      const parsed = new URL(u);
      if ((parsed.protocol === 'http:' || parsed.protocol === 'https:') && !byHost.has(parsed.hostname)) {
        byHost.set(parsed.hostname, u);
      }
    } catch {
      // Ignore invalid URL
    }
  }
  return Array.from(byHost.values());
}

function stripQueryForLiveDedup(url) {
  try {
    const u = new URL(url);
    return `${u.origin}${u.pathname}`;
  } catch {
    return url;
  }
}

function looksLikeInitChunk(bytes) {
  if (!bytes || bytes.byteLength < 8) return false;
  if (bytes[4] === 0x66 && bytes[5] === 0x74 && bytes[6] === 0x79 && bytes[7] === 0x70) return true;
  if (bytes[0] === 0x1a && bytes[1] === 0x45 && bytes[2] === 0xdf && bytes[3] === 0xa3) return true;
  return false;
}

class SpeedTracker {
  constructor(windowMs = 4000) {
    this.windowMs = windowMs;
    this.samples = [];
  }

  add(bytes) {
    const now = Date.now();
    this.samples.push({ t: now, b: bytes });
    this._prune(now);
  }

  _prune(now) {
    const cutoff = now - this.windowMs;
    while (this.samples.length > 0 && this.samples[0].t < cutoff) {
      this.samples.shift();
    }
  }

  getBytesPerSec() {
    const now = Date.now();
    this._prune(now);
    if (this.samples.length === 0) return 0;
    const total = this.samples.reduce((s, x) => s + x.b, 0);
    const spanMs = Math.max(500, now - this.samples[0].t);
    return (total / spanMs) * 1000;
  }
}

export class DownloadController {
  constructor(jobId, onUpdate, { onBeforeFetchUrls = null, maxWasmBytes = DEFAULT_MAX_WASM_BYTES, stallTimeoutMs = STALL_TIMEOUT_MS } = {}) {
    this.jobId = jobId;
    this.onUpdate = onUpdate;
    this.onBeforeFetchUrls = onBeforeFetchUrls;
    this.maxWasmBytes = maxWasmBytes;
    this.stallTimeoutMs = stallTimeoutMs;
    this.abortController = new AbortController();
    this.userCancelled = false; // Distinguish explicit user Cancel from internal fatal errors
    this.paused = false;
    this.stopRequested = false;
    this._pauseResolvers = [];
    this._offlineWakers = [];
    this.speedTracker = new SpeedTracker();
    this.downloadedBytes = 0;
    this.completedUnits = 0;
    this.totalUnits = 0;
    this.failedUnits = 0;
    this.audioWarning = '';
    this.phase = 'initializing';
    this.statusText = 'Starting…';
    this.keyCache = new Map();
    this._lastEmit = 0;
  }

  get signal() {
    return this.abortController.signal;
  }

  pause() {
    this.paused = true;
    this.emit(true, { status: 'paused', statusText: 'Paused' });
  }

  resume() {
    this.paused = false;
    const resolvers = this._pauseResolvers.splice(0);
    for (const r of resolvers) r();
    this.emit(true, { status: 'downloading', statusText: this.statusText });
  }

  requestGracefulStop() {
    this.stopRequested = true;
    if (this.paused) this.resume();
    // Wake any offline-reconnect wait immediately so Stop & Save never hangs offline
    const wakers = this._offlineWakers.splice(0);
    for (const wake of wakers) wake();
    this.emit(true, { statusText: 'Finishing & remuxing…' });
  }

  cancel() {
    this.userCancelled = true;
    this.paused = false;
    const resolvers = this._pauseResolvers.splice(0);
    for (const r of resolvers) r();
    const wakers = this._offlineWakers.splice(0);
    for (const wake of wakers) wake();
    this.abortController.abort();
  }

  async waitIfPaused({ allowStopWake = false } = {}) {
    while (this.paused && !this.signal.aborted) {
      await new Promise((resolve) => this._pauseResolvers.push(resolve));
    }
    if (this.signal.aborted) {
      throw new DOMException('Download cancelled', 'AbortError');
    }
    if (allowStopWake && this.stopRequested) return;

    if (typeof navigator !== 'undefined' && navigator.onLine === false && typeof addEventListener === 'function') {
      const prevStatus = this.statusText;
      this.emit(true, { statusText: 'Connection lost — waiting to reconnect…' });
      await new Promise((resolve, reject) => {
        const onWake = () => {
          cleanup();
          resolve();
        };
        const onAbort = () => {
          cleanup();
          reject(new DOMException('Download cancelled', 'AbortError'));
        };
        const cleanup = () => {
          removeEventListener('online', onWake);
          this.signal.removeEventListener('abort', onAbort);
          const idx = this._offlineWakers.indexOf(onWake);
          if (idx >= 0) this._offlineWakers.splice(idx, 1);
        };
        this._offlineWakers.push(onWake);
        addEventListener('online', onWake, { once: true });
        this.signal.addEventListener('abort', onAbort, { once: true });
      });
      this.emit(true, { statusText: prevStatus });
    }
  }

  emit(force = false, extra = {}) {
    if (this.signal.aborted && !extra._allowAfterAbort) return;
    const now = Date.now();
    if (!force && now - this._lastEmit < 250) return;
    this._lastEmit = now;

    const speed = this.speedTracker.getBytesPerSec();
    let progress = 0;
    if (this.phase === 'remuxing') {
      progress = extra.progress ?? 0.96;
    } else if (this.totalUnits > 0) {
      progress = Math.min(0.95, this.completedUnits / this.totalUnits);
    }

    let etaSec = 0;
    if (speed > 0 && this.totalUnits > 0 && this.completedUnits > 0 && this.completedUnits < this.totalUnits) {
      const avgUnitBytes = this.downloadedBytes / this.completedUnits;
      const remainingBytes = avgUnitBytes * (this.totalUnits - this.completedUnits);
      etaSec = Math.round(remainingBytes / speed);
    }

    this.onUpdate({
      jobId: this.jobId,
      phase: this.phase,
      status: this.paused ? 'paused' : extra.status || 'downloading',
      statusText: extra.statusText || this.statusText,
      progress,
      downloadedBytes: this.downloadedBytes,
      completedUnits: this.completedUnits,
      totalUnits: this.totalUnits,
      failedUnits: this.failedUnits,
      speedBytesPerSec: Math.round(speed),
      etaSec,
      ...extra,
    });
  }

  async _registerHosts(urls) {
    if (!this.onBeforeFetchUrls || !urls?.length) return;
    const distinct = collectDistinctHostUrls(urls);
    if (distinct.length > 0) {
      await this.onBeforeFetchUrls(distinct);
    }
  }

  /**
   * Fetch with per-request inactivity/stall timeout, strict Range 206 validation,
   * and final redirected URL capture.
   */
  async fetchWithRetry(url, { byteRange = null, maxRetries = 4, asText = false, returnMeta = false } = {}) {
    let lastError = null;

    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      await this.waitIfPaused();

      const attemptCtrl = new AbortController();
      let timedOut = false;
      const onParentAbort = () => attemptCtrl.abort();
      this.signal.addEventListener('abort', onParentAbort, { once: true });

      let stallTimer = null;
      const resetStallTimer = () => {
        clearTimeout(stallTimer);
        stallTimer = setTimeout(() => {
          timedOut = true;
          attemptCtrl.abort();
        }, this.stallTimeoutMs);
      };

      try {
        resetStallTimer();
        const headers = {};
        if (byteRange) {
          const end = byteRange.offset + byteRange.length - 1;
          headers.Range = `bytes=${byteRange.offset}-${end}`;
        }

        const res = await fetch(url, {
          credentials: 'include',
          headers,
          signal: attemptCtrl.signal,
        });

        if (res.status === 429 || res.status === 503 || res.status === 502 || res.status === 504) {
          clearTimeout(stallTimer);
          try { await res.body?.cancel(); } catch { /* ignore */ }
          const retryAfterSec = parseInt(res.headers.get('Retry-After') || '0', 10);
          const backoff = retryAfterSec > 0
            ? Math.min(retryAfterSec * 1000, 12000)
            : Math.min(1000 * Math.pow(2, attempt) + Math.random() * 400, 10000);
          if (attempt < maxRetries) {
            await sleep(backoff, this.signal);
            continue;
          }
        }

        if (!res.ok) {
          try { await res.body?.cancel(); } catch { /* ignore */ }
          throw new Error(`HTTP ${res.status} (${res.statusText || 'Error'})`);
        }

        // If we requested a byteRange, server MUST return 206 Partial Content
        if (byteRange && res.status !== 206) {
          try { await res.body?.cancel(); } catch { /* ignore */ }
          throw new RangeNotSupportedError(`Server ignored Range header (HTTP ${res.status})`);
        }

        const finalUrl = res.url || url;

        if (asText) {
          const text = await this._readTextWithStallReset(res, resetStallTimer);
          clearTimeout(stallTimer);
          return returnMeta ? { text, finalUrl } : text;
        }

        const data = await this._readBytesWithStallReset(res, resetStallTimer);
        clearTimeout(stallTimer);

        // Verify returned range chunk matches requested byteRange length
        if (byteRange && data.byteLength !== byteRange.length) {
          throw new Error(`Truncated range response: got ${data.byteLength} of ${byteRange.length} bytes`);
        }

        return returnMeta ? { data, finalUrl } : data;
      } catch (err) {
        clearTimeout(stallTimer);
        if (err instanceof RangeNotSupportedError) throw err;
        if (this.signal.aborted) throw new DOMException('Download cancelled', 'AbortError');
        lastError = timedOut ? new Error(`Connection stalled after ${Math.round(this.stallTimeoutMs / 1000)}s`) : err;
        if (attempt < maxRetries) {
          const backoff = Math.min(600 * Math.pow(2, attempt) + Math.random() * 300, 8000);
          await sleep(backoff, this.signal);
        }
      } finally {
        clearTimeout(stallTimer);
        this.signal.removeEventListener('abort', onParentAbort);
      }
    }

    throw lastError || new Error(`Failed to fetch ${url}`);
  }

  async _readBytesWithStallReset(res, resetTimer) {
    if (!res.body?.getReader) {
      const ab = await res.arrayBuffer();
      resetTimer();
      return new Uint8Array(ab);
    }
    const reader = res.body.getReader();
    const parts = [];
    let total = 0;
    while (true) {
      const { done, value } = await reader.read();
      resetTimer();
      if (done) break;
      if (value && value.byteLength > 0) {
        parts.push(value);
        total += value.byteLength;
      }
    }
    if (parts.length === 1) return parts[0];
    const out = new Uint8Array(total);
    let offset = 0;
    for (const p of parts) {
      out.set(p, offset);
      offset += p.byteLength;
    }
    return out;
  }

  async _readTextWithStallReset(res, resetTimer) {
    const bytes = await this._readBytesWithStallReset(res, resetTimer);
    return new TextDecoder().decode(bytes);
  }

  /**
   * Streams a single URL directly into an OrderedTrackWriter with zero whole-file RAM buffering.
   *
   *  - Clears stall timer while paused/offline so pausing >25s never kills the job
   *  - Auto-resumes mid-stream drops using Range: bytes=<written>- (up to 6 resumes)
   *  - Rejects text/html error/embed pages so HTML is never saved as .mp4
   */
  async streamUrlToWriter(url, writer, { trackName = 'stream', knownSize = 0 } = {}) {
    let written = 0;
    let totalExpected = knownSize || 0;
    const MAX_RESUMES = 6;

    for (let attempt = 0; attempt <= MAX_RESUMES; attempt++) {
      await this.waitIfPaused();
      const attemptCtrl = new AbortController();
      let timedOut = false;
      const onParentAbort = () => attemptCtrl.abort();
      this.signal.addEventListener('abort', onParentAbort, { once: true });

      let stallTimer = null;
      const clearStall = () => {
        clearTimeout(stallTimer);
        stallTimer = null;
      };
      const resetStall = () => {
        clearTimeout(stallTimer);
        stallTimer = setTimeout(() => {
          timedOut = true;
          attemptCtrl.abort();
        }, this.stallTimeoutMs);
      };

      try {
        resetStall();
        const headers = {};
        if (written > 0) {
          headers.Range = `bytes=${written}-`;
        }

        const res = await fetch(url, { credentials: 'include', headers, signal: attemptCtrl.signal });
        if (!res.ok) {
          clearStall();
          try { await res.body?.cancel(); } catch { /* ignore */ }
          throw new Error(`HTTP ${res.status} (${res.statusText || `Failed to download ${trackName}`})`);
        }

        const ct = (res.headers.get('Content-Type') || '').toLowerCase();
        if (ct.includes('text/html') || ct.includes('application/xhtml')) {
          clearStall();
          try { await res.body?.cancel(); } catch { /* ignore */ }
          throw new Error('URL returned an HTML page instead of a video file');
        }

        // If we asked to resume from `written` bytes, server MUST respond with 206
        if (written > 0 && res.status !== 206) {
          clearStall();
          try { await res.body?.cancel(); } catch { /* ignore */ }
          throw new Error('Server does not support Range resume after disconnect');
        }

        if (written === 0) {
          const headerLen = parseInt(res.headers.get('Content-Length') || '0', 10) || totalExpected;
          if (headerLen > 0) {
            totalExpected = headerLen;
            if (this.totalUnits === 0) this.totalUnits = headerLen;
          }
        }

        if (res.body?.getReader) {
          const reader = res.body.getReader();
          while (true) {
            // Pause stall timer while waiting for Pause/Offline
            clearStall();
            await this.waitIfPaused();
            resetStall();
            const { done, value } = await reader.read();
            clearStall();
            if (done) break;
            if (value && value.byteLength > 0) {
              await writer.appendImmediate(value);
              written += value.byteLength;
              this.downloadedBytes += value.byteLength;
              this.completedUnits = this.downloadedBytes;
              this.speedTracker.add(value.byteLength);
              this.emit(false);
            }
          }
        } else {
          const buf = new Uint8Array(await res.arrayBuffer());
          clearStall();
          await writer.appendImmediate(buf);
          written += buf.byteLength;
          this.downloadedBytes += buf.byteLength;
          this.completedUnits = this.downloadedBytes;
          this.speedTracker.add(buf.byteLength);
        }

        if (totalExpected > 0 && written < totalExpected && attempt < MAX_RESUMES) {
          // Premature EOF — resume from `written`
          await sleep(1200, this.signal);
          continue;
        }
        return;
      } catch (err) {
        clearStall();
        if (this.signal.aborted) throw new DOMException('Download cancelled', 'AbortError');
        const msg = timedOut ? `Download stalled after ${Math.round(this.stallTimeoutMs / 1000)}s` : (err?.message || String(err));
        if (attempt < MAX_RESUMES && !/HTML page|does not support Range/i.test(msg)) {
          this.emit(true, { statusText: `Connection interrupted — resuming from ${Math.round(written / (1024 * 1024))} MB…` });
          await sleep(Math.min(1500 * (attempt + 1), 6000), this.signal);
          continue;
        }
        throw new Error(msg);
      } finally {
        clearStall();
        this.signal.removeEventListener('abort', onParentAbort);
      }
    }
  }

  async getAesKey(keyUri) {
    if (this.keyCache.has(keyUri)) return this.keyCache.get(keyUri);
    const promise = this.fetchWithRetry(keyUri, { maxRetries: 4 }).then((bytes) => {
      if (bytes.byteLength !== 16) {
        throw new Error(`Unexpected AES-128 key size (${bytes.byteLength} bytes)`);
      }
      return bytes;
    });
    this.keyCache.set(keyUri, promise);
    try {
      return await promise;
    } catch (err) {
      this.keyCache.delete(keyUri);
      throw err;
    }
  }

  async fetchAndDecryptItem(item, sequence = 0) {
    const raw = await this.fetchWithRetry(item.url, { byteRange: item.byteRange });
    if (item.key && item.key.method === 'AES-128' && item.key.uri) {
      const keyBytes = await this.getAesKey(item.key.uri);
      const iv = resolveSegmentIv(item.key, sequence);
      return await decryptAes128Cbc(raw, keyBytes, iv);
    }
    return raw;
  }

  /**
   * Adaptive multi-threaded pool downloading a track's init + segments into an OrderedTrackWriter.
   */
  async downloadSegmentedTrack({
    trackName,
    initSegment,
    segments,
    concurrency = 8,
    isTsContainer = false,
    strictAllSegments = false,
  }) {
    const writer = new OrderedTrackWriter(this.jobId, trackName, {
      maxWindowGap: Math.max(8, concurrency * 2),
    });
    await writer.init();

    try {
      // Cache and decrypt encrypted #EXT-X-MAP init segments using map's own key & declaration sequence
      const mapCache = new Map();
      const mapCacheKey = (mapInfo) => {
        if (!mapInfo || !mapInfo.url) return '';
        const seq = mapInfo.mapSequence ?? 0;
        const keySig = mapInfo.key?.uri ? `${mapInfo.key.uri}:${mapInfo.key.iv || seq}` : '';
        return `${mapInfo.url}|${mapInfo.byteRange ? `${mapInfo.byteRange.offset}:${mapInfo.byteRange.length}` : ''}|${keySig}`;
      };
      const getInitBytes = async (mapInfo) => {
        if (!mapInfo || !mapInfo.url) return null;
        const cacheKey = mapCacheKey(mapInfo);
        if (!mapCache.has(cacheKey)) {
          mapCache.set(cacheKey, this.fetchAndDecryptItem(mapInfo, mapInfo.mapSequence ?? 0));
        }
        return mapCache.get(cacheKey);
      };

      let wroteTopInitKey = '';
      if (initSegment && initSegment.url) {
        const initBytes = await getInitBytes(initSegment);
        if (initBytes) {
          await writer.appendImmediate(initBytes);
          this.downloadedBytes += initBytes.byteLength;
          this.speedTracker.add(initBytes.byteLength);
          wroteTopInitKey = mapCacheKey(initSegment);
        }
      }

      let cursor = 0;
      const total = segments.length;
      const maxWorkers = Math.max(1, Math.min(concurrency, total || 1));
      let fatalError = null;

      const worker = async () => {
        while (!fatalError && !this.signal.aborted) {
          await this.waitIfPaused();
          const idx = cursor++;
          if (idx >= total) break;

          await writer.waitForWindow(idx, this.signal);

          const seg = segments[idx];
          try {
            let chunk = await this.fetchAndDecryptItem(seg, seg.sequence);
            if (isTsContainer) {
              chunk = stripFakeTsPrefix(chunk);
            }

            if (seg.map && seg.map.url) {
              const segMapKey = mapCacheKey(seg.map);
              const prevSeg = idx > 0 ? segments[idx - 1] : null;
              const prevMapKey = prevSeg?.map ? mapCacheKey(prevSeg.map) : wroteTopInitKey;

              if (segMapKey !== prevMapKey) {
                const mapBytes = await getInitBytes(seg.map);
                if (mapBytes) {
                  const combined = new Uint8Array(mapBytes.byteLength + chunk.byteLength);
                  combined.set(mapBytes, 0);
                  combined.set(chunk, mapBytes.byteLength);
                  chunk = combined;
                }
              }
            }

            this.downloadedBytes += chunk.byteLength;
            this.speedTracker.add(chunk.byteLength);
            this.completedUnits++;
            await writer.writeIndexed(idx, chunk);
            this.emit(false);
          } catch (err) {
            if (err instanceof RangeNotSupportedError || err?.name === 'QuotaExceededError') {
              fatalError = err;
              this.abortController.abort();
              throw err;
            }
            if (err?.name === 'AbortError' || this.signal.aborted) throw err;

            // Direct files must NEVER silently skip chunks; abort immediately
            if (strictAllSegments) {
              fatalError = new Error(`Download incomplete (chunk ${idx + 1}/${total} failed): ${err.message}`);
              this.abortController.abort();
              throw fatalError;
            }

            this.failedUnits++;
            this.completedUnits++;
            await writer.skipIndex(idx);
            this.emit(false);

            if (this.failedUnits >= Math.max(5, Math.ceil(total * 0.15))) {
              fatalError = new Error(`Too many segments failed (${this.failedUnits}/${total}): ${err.message}`);
              this.abortController.abort();
              throw fatalError;
            }
          }
        }
      };

      const workers = [];
      for (let w = 0; w < maxWorkers; w++) {
        workers.push(worker());
      }
      await Promise.all(workers);

      if (fatalError) throw fatalError;
      return await writer.finalize();
    } catch (err) {
      await writer.abort();
      throw err;
    }
  }

  /**
   * Executes an HLS VOD or LIVE download job.
   */
  async runHlsJob({
    variantUrl,
    baseUrl = '',
    audioUrl = null,
    manifestText = null,
    concurrency = 8,
  }) {
    this.phase = 'parsing';
    this.statusText = 'Loading HLS playlist…';
    this.emit(true);

    await this._registerHosts([variantUrl, baseUrl, audioUrl]);

    let videoText = manifestText;
    // Always use explicit baseUrl (redirected or page base for blob:) when parsing cached text
    let videoBaseUrl = baseUrl || variantUrl;
    if (!videoText) {
      const fetched = await this.fetchWithRetry(variantUrl, { asText: true, returnMeta: true });
      videoText = fetched.text;
      videoBaseUrl = fetched.finalUrl;
    }
    let videoPl = parseHlsPlaylist(videoText, videoBaseUrl);

    if (videoPl.type === 'master') {
      if (videoPl.hasDrm) {
        throw new Error('This stream is DRM-protected and cannot be downloaded.');
      }
      const best = videoPl.variants[0];
      if (!best) throw new Error('No playable variants found in HLS master playlist.');
      variantUrl = best.url;
      // Preserve built-in default audio; only select external audio when default has a URI
      if (!audioUrl) {
        audioUrl = selectDefaultHlsAudioUrl(best.audioTracks);
      }
      // Register variant + audio hosts BEFORE fetching them
      await this._registerHosts([variantUrl, audioUrl]);
      const fetchedVar = await this.fetchWithRetry(variantUrl, { asText: true, returnMeta: true });
      videoBaseUrl = fetchedVar.finalUrl;
      videoPl = parseHlsPlaylist(fetchedVar.text, videoBaseUrl);
    }

    if (videoPl.hasDrm) {
      throw new Error('This stream uses DRM encryption (SAMPLE-AES / FairPlay / Widevine) and cannot be downloaded.');
    }

    if (videoPl.isLive) {
      return await this._runHlsLiveRecording({ variantUrl: videoBaseUrl, audioUrl, initialPlaylist: videoPl });
    }

    let audioPl = null;
    if (audioUrl) {
      await this._registerHosts([audioUrl]);
      try {
        const fetchedAud = await this.fetchWithRetry(audioUrl, { asText: true, returnMeta: true });
        audioPl = parseHlsPlaylist(fetchedAud.text, fetchedAud.finalUrl);
        if (audioPl.hasDrm) {
          audioPl = null;
          this.audioWarning = 'External audio track is DRM-protected — saved video only';
        }
      } catch (audioErr) {
        // Never silently hide missing external audio
        audioPl = null;
        this.audioWarning = `External audio failed (${audioErr?.message || 'unreachable'}) — video saved without external audio`;
      }
    }

    this.totalUnits = videoPl.segments.length + (audioPl ? audioPl.segments.length : 0);
    if (this.totalUnits === 0) {
      throw new Error('HLS playlist contains 0 segments.');
    }

    // Register EVERY distinct host across ALL segments, keys, and maps (not just first 10)
    const allUrls = [];
    for (const s of videoPl.segments) {
      if (s.url) allUrls.push(s.url);
      if (s.key?.uri) allUrls.push(s.key.uri);
      if (s.map?.url) allUrls.push(s.map.url);
    }
    if (audioPl) {
      for (const s of audioPl.segments) {
        if (s.url) allUrls.push(s.url);
        if (s.key?.uri) allUrls.push(s.key.uri);
        if (s.map?.url) allUrls.push(s.map.url);
      }
    }
    await this._registerHosts(allUrls);

    this.phase = 'downloading';
    this.statusText = audioPl
      ? `Downloading video + audio (${this.totalUnits} segments)…`
      : `Downloading ${videoPl.segments.length} segments…`;
    this.emit(true);

    const videoInit = videoPl.segments[0]?.map || null;
    const audioInit = audioPl?.segments[0]?.map || null;

    const tasks = [
      this.downloadSegmentedTrack({
        trackName: 'video',
        initSegment: videoInit,
        segments: videoPl.segments,
        concurrency: audioPl ? Math.max(2, Math.ceil(concurrency * 0.7)) : concurrency,
        isTsContainer: videoPl.container === 'ts',
      }),
    ];

    if (audioPl && audioPl.segments.length > 0) {
      tasks.push(
        this.downloadSegmentedTrack({
          trackName: 'audio',
          initSegment: audioInit,
          segments: audioPl.segments,
          concurrency: Math.max(2, Math.floor(concurrency * 0.3)),
          isTsContainer: audioPl.container === 'ts',
        })
      );
    }

    const [videoBlob, audioBlob = null] = await Promise.all(tasks);

    return await this._remuxResult({
      videoBlob,
      videoExt: videoPl.container,
      audioBlob,
      audioExt: audioPl?.container || 'm4a',
      outputExt: 'mp4',
    });
  }

  /**
   * Resilient Live HLS Stream Recorder.
   * - Deduplicates by media sequence number (or stripped path when sequence doesn't advance)
   *   so rotating signed query tokens never duplicate footage.
   * - Tolerates transient playlist outages and saves everything captured instead of discarding.
   * - Auto-finishes when no new segments appear for ~8 polls (handles VODs missing #EXT-X-ENDLIST).
   */
  async _runHlsLiveRecording({ variantUrl, audioUrl, initialPlaylist }) {
    this.phase = 'recording';
    this.statusText = 'Recording live stream… Click Stop & Save when done';
    this.emit(true, { isLiveRecording: true });

    const videoWriter = new OrderedTrackWriter(this.jobId, 'video');
    await videoWriter.init();
    const audioWriter = audioUrl ? new OrderedTrackWriter(this.jobId, 'audio') : null;
    if (audioWriter) await audioWriter.init();

    const seenVideoSeqs = new Set();
    const seenVideoPaths = new Set();
    const seenAudioSeqs = new Set();
    const seenAudioPaths = new Set();
    let wroteVideoMap = '';
    let wroteAudioMap = '';
    let container = initialPlaylist.container || 'ts';
    let audioContainer = 'm4a';
    let recordedDuration = 0;
    let consecutivePollErrors = 0;
    let stalePolls = 0;
    const MAX_CONSECUTIVE_POLL_ERRORS = 6;
    // Wait at least ~60s of quiet polls regardless of short targetDuration
    const calcMaxStalePolls = (td) => Math.max(8, Math.ceil(60 / Math.max(1, td || 4)));

    try {
      let currentVideoPl = initialPlaylist;
      let activeVariantUrl = variantUrl;

      while (!this.stopRequested && !this.signal.aborted) {
        await this.waitIfPaused({ allowStopWake: true });
        if (this.stopRequested) break;

        // Register all hosts in this live window
        const liveHosts = currentVideoPl.segments.flatMap((s) => [s.url, s.key?.uri, s.map?.url].filter(Boolean));
        await this._registerHosts(liveHosts);

        let addedInPass = 0;
        const useSeqDedup = currentVideoPl.hasMediaSequence || currentVideoPl.mediaSequence > 0;

        for (const seg of currentVideoPl.segments) {
          if (this.stopRequested || this.signal.aborted) break;
          const cleanPath = stripQueryForLiveDedup(seg.url);
          if (useSeqDedup) {
            if (seenVideoSeqs.has(seg.sequence)) continue;
            seenVideoSeqs.add(seg.sequence);
          } else {
            if (seenVideoPaths.has(cleanPath)) continue;
            seenVideoPaths.add(cleanPath);
          }

          try {
            const mapPath = seg.map?.url ? stripQueryForLiveDedup(seg.map.url) : '';
            if (mapPath && mapPath !== wroteVideoMap) {
              const initData = await this.fetchAndDecryptItem(seg.map, seg.map.mapSequence ?? seg.sequence);
              await videoWriter.appendImmediate(initData);
              wroteVideoMap = mapPath;
            }
            let data = await this.fetchAndDecryptItem(seg, seg.sequence);
            if (container === 'ts') data = stripFakeTsPrefix(data);
            await videoWriter.appendImmediate(data);
            this.downloadedBytes += data.byteLength;
            this.speedTracker.add(data.byteLength);
            this.completedUnits++;
            recordedDuration += seg.duration || 0;
            addedInPass++;
            this.emit(false, { isLiveRecording: true, recordedDuration });
          } catch (err) {
            if (err?.name === 'AbortError' || this.signal.aborted) throw err;
            this.failedUnits++;
          }
        }

        if (audioUrl && audioWriter && !this.stopRequested) {
          try {
            const aFetched = await this.fetchWithRetry(audioUrl, { asText: true, returnMeta: true, maxRetries: 2 });
            const aPl = parseHlsPlaylist(aFetched.text, aFetched.finalUrl);
            audioContainer = aPl.container || 'm4a';
            await this._registerHosts(aPl.segments.flatMap((s) => [s.url, s.key?.uri, s.map?.url].filter(Boolean)));
            const aUseSeq = aPl.hasMediaSequence || aPl.mediaSequence > 0;
            for (const seg of aPl.segments) {
              if (this.stopRequested || this.signal.aborted) break;
              const aPath = stripQueryForLiveDedup(seg.url);
              if (aUseSeq) {
                if (seenAudioSeqs.has(seg.sequence)) continue;
                seenAudioSeqs.add(seg.sequence);
              } else {
                if (seenAudioPaths.has(aPath)) continue;
                seenAudioPaths.add(aPath);
              }
              const aMapPath = seg.map?.url ? stripQueryForLiveDedup(seg.map.url) : '';
              if (aMapPath && aMapPath !== wroteAudioMap) {
                const initData = await this.fetchAndDecryptItem(seg.map, seg.map.mapSequence ?? seg.sequence);
                await audioWriter.appendImmediate(initData);
                wroteAudioMap = aMapPath;
              }
              let data = await this.fetchAndDecryptItem(seg, seg.sequence);
              if (audioContainer === 'ts') data = stripFakeTsPrefix(data);
              await audioWriter.appendImmediate(data);
              this.downloadedBytes += data.byteLength;
              this.speedTracker.add(data.byteLength);
            }
          } catch {
            // Non-fatal audio poll miss
          }
        }

        if (addedInPass > 0) {
          stalePolls = 0;
        } else {
          stalePolls++;
          if (stalePolls >= calcMaxStalePolls(currentVideoPl.targetDuration) && this.completedUnits > 0) {
            break;
          }
        }

        if (currentVideoPl.hasEndList || this.stopRequested) break;

        const pollDelay = Math.max(1200, Math.min(5000, (currentVideoPl.targetDuration || 4) * 500));
        await sleep(pollDelay, this.signal);
        if (this.stopRequested) break;

        // Tolerate temporary playlist outages and save captured footage instead of deleting it
        try {
          const nextFetched = await this.fetchWithRetry(activeVariantUrl, { asText: true, returnMeta: true, maxRetries: 2 });
          activeVariantUrl = nextFetched.finalUrl;
          currentVideoPl = parseHlsPlaylist(nextFetched.text, activeVariantUrl);
          container = currentVideoPl.container || container;
          consecutivePollErrors = 0;
        } catch (pollErr) {
          if (pollErr?.name === 'AbortError' || this.signal.aborted) throw pollErr;
          consecutivePollErrors++;
          this.statusText = `Live playlist interrupted (retry ${consecutivePollErrors}/${MAX_CONSECUTIVE_POLL_ERRORS})…`;
          this.emit(true, { isLiveRecording: true, recordedDuration });
          if (consecutivePollErrors >= MAX_CONSECUTIVE_POLL_ERRORS) {
            break; // Exit loop cleanly and SAVE what was captured
          }
          await sleep(2500, this.signal);
        }
      }

      const videoBlob = await videoWriter.finalize();
      const audioBlob = audioWriter ? await audioWriter.finalize() : null;

      if (videoBlob.size === 0) {
        throw new Error('No live segments were captured before stopping.');
      }

      return await this._remuxResult({
        videoBlob,
        videoExt: container,
        audioBlob: audioBlob && audioBlob.size > 0 ? audioBlob : null,
        audioExt: audioContainer,
        outputExt: 'mp4',
      });
    } catch (err) {
      await videoWriter.abort();
      if (audioWriter) await audioWriter.abort();
      throw err;
    }
  }

  /**
   * Executes a DASH (.mpd) VOD download job.
   */
  async runDashJob({
    manifestUrl,
    baseUrl = '',
    manifestText = null,
    videoTrackId = null,
    audioTrackId = null,
    concurrency = 8,
  }) {
    this.phase = 'parsing';
    this.statusText = 'Loading DASH manifest…';
    this.emit(true);

    await this._registerHosts([manifestUrl, baseUrl]);

    let xml = manifestText;
    let effectiveBase = baseUrl || manifestUrl;
    if (!xml) {
      const fetched = await this.fetchWithRetry(manifestUrl, { asText: true, returnMeta: true });
      xml = fetched.text;
      effectiveBase = fetched.finalUrl;
    }
    const parsed = parseDashManifest(xml, effectiveBase);

    if (parsed.hasDrm) {
      throw new Error(`This DASH stream is DRM-protected (${parsed.drmSystems.join(', ')}) and cannot be downloaded.`);
    }

    // Reject live dynamic DASH cleanly instead of saving XML
    if (parsed.isLive) {
      throw new Error('Live dynamic DASH streams are not directly downloadable — use MSE Stream Capture instead.');
    }

    const vTrack = (videoTrackId && parsed.videoTracks.find((t) => t.id === videoTrackId)) || parsed.videoTracks[0];
    const aTrack = (audioTrackId && parsed.audioTracks.find((t) => t.id === audioTrackId)) || parsed.audioTracks[0] || null;

    if (!vTrack && !aTrack) {
      throw new Error('No playable video or audio tracks found in DASH manifest.');
    }

    const totalSegs = (vTrack?.segments.length || 0) + (aTrack?.segments.length || 0);
    if (totalSegs === 0) {
      throw new Error('DASH manifest resolved 0 downloadable segments.');
    }

    // Register ALL distinct hosts across every video + audio segment & init URL
    const dashUrls = [];
    for (const t of [vTrack, aTrack]) {
      if (!t) continue;
      if (t.initSegment?.url) dashUrls.push(t.initSegment.url);
      for (const s of t.segments) {
        if (s.url) dashUrls.push(s.url);
      }
    }
    await this._registerHosts(dashUrls);

    const isStreamingSingle = Boolean(vTrack?.isSingleFile || aTrack?.isSingleFile);
    this.totalUnits = isStreamingSingle ? 0 : totalSegs;

    this.phase = 'downloading';
    this.statusText = aTrack
      ? (isStreamingSingle ? 'Streaming DASH video + audio to disk…' : `Downloading DASH video + audio (${totalSegs} segments)…`)
      : (isStreamingSingle ? 'Streaming DASH video to disk…' : `Downloading DASH stream (${totalSegs} segments)…`);
    this.emit(true);

    // Stream single-file SegmentBase/BaseURL tracks directly to OPFS (never OOM via arrayBuffer())
    const downloadTrack = async (track, trackName, trackConc) => {
      if (!track) return null;
      if (track.isSingleFile && track.segments.length === 1 && !track.segments[0].byteRange) {
        const writer = new OrderedTrackWriter(this.jobId, trackName);
        await writer.init();
        try {
          await this.streamUrlToWriter(track.segments[0].url, writer, { trackName });
          return await writer.finalize();
        } catch (err) {
          await writer.abort();
          throw err;
        }
      }
      return await this.downloadSegmentedTrack({
        trackName,
        initSegment: track.initSegment,
        segments: track.segments,
        concurrency: trackConc,
      });
    };

    const [videoBlob, audioBlob] = await Promise.all([
      downloadTrack(vTrack, 'video', aTrack ? Math.max(2, Math.ceil(concurrency * 0.7)) : concurrency),
      downloadTrack(aTrack, 'audio', Math.max(2, Math.floor(concurrency * 0.3))),
    ]);

    const wantsWebm = vTrack?.container === 'webm' && (!aTrack || aTrack.container === 'webm');
    const outputExt = wantsWebm ? 'webm' : 'mp4';

    if (videoBlob && !audioBlob && vTrack?.isSingleFile) {
      return { blob: videoBlob, ext: outputExt, remuxFallback: false, failedUnits: this.failedUnits };
    }

    return await this._remuxResult({
      videoBlob: videoBlob || audioBlob,
      videoExt: vTrack ? vTrack.container : (aTrack?.container || 'fmp4'),
      audioBlob: videoBlob ? audioBlob : null,
      audioExt: aTrack?.container || 'fmp4',
      outputExt,
    });
  }

  /**
   * Executes a Direct progressive video download (MP4/WebM/MKV/MOV).
   * - Uses strict HTTP 206 parallel Range downloading (3-5x faster), falling back cleanly to single-stream
   *   if the server ignores Range headers.
   * - For >450 MB files: hands off to the browser's own downloads UNLESS user has Custom Folder mode granted,
   *   in which case streams directly to OPFS -> Custom Folder with near-zero RAM.
   */
  async runDirectJob({ url, ext = 'mp4', knownSize = 0, concurrency = 6, preferStreamForFolder = false }) {
    this.phase = 'probing';
    this.statusText = 'Probing direct video…';
    this.emit(true);

    let totalSize = knownSize || 0;
    let supportsRange = false;

    const probeCtrl = new AbortController();
    const probeTimer = setTimeout(() => probeCtrl.abort(), 12000);
    const onParentAbort = () => probeCtrl.abort();
    this.signal.addEventListener('abort', onParentAbort, { once: true });

    try {
      const probeRes = await fetch(url, {
        method: 'GET',
        credentials: 'include',
        headers: { Range: 'bytes=0-0' },
        signal: probeCtrl.signal,
      });

      if (probeRes.status === 206) {
        const probeCt = (probeRes.headers.get('Content-Type') || '').toLowerCase();
        if (probeCt.includes('text/html') || probeCt.includes('application/xhtml')) {
          try { await probeRes.body?.cancel(); } catch { /* ignore */ }
          throw new Error('URL returned an HTML page instead of a video file');
        }
        supportsRange = true;
        const cr = probeRes.headers.get('Content-Range') || '';
        const m = cr.match(/\/(\d+)$/);
        if (m) totalSize = parseInt(m[1], 10) || totalSize;
      } else if (probeRes.ok) {
        const probeCt = (probeRes.headers.get('Content-Type') || '').toLowerCase();
        if (probeCt.includes('text/html') || probeCt.includes('application/xhtml')) {
          try { await probeRes.body?.cancel(); } catch { /* ignore */ }
          throw new Error('URL returned an HTML page instead of a video file');
        }
        const cl = parseInt(probeRes.headers.get('Content-Length') || '0', 10);
        if (cl > 0) totalSize = cl;
        supportsRange = false;
      }
      try { await probeRes.body?.cancel(); } catch { /* ignore */ }
    } catch (err) {
      if (this.signal.aborted) throw new DOMException('Download cancelled', 'AbortError');
      if (/HTML page/i.test(String(err?.message || ''))) throw err;
    } finally {
      clearTimeout(probeTimer);
      this.signal.removeEventListener('abort', onParentAbort);
    }

    if (totalSize > DIRECT_PARALLEL_MAX_BYTES && !preferStreamForFolder) {
      return { useNativeDownload: true, url, ext };
    }

    // Parallel Range download (strict 206 + strict all chunks, automatic fallback to single stream)
    if (supportsRange && totalSize >= DIRECT_PARALLEL_MIN_BYTES && totalSize <= DIRECT_PARALLEL_MAX_BYTES) {
      const chunks = [];
      for (let offset = 0; offset < totalSize; offset += DIRECT_CHUNK_SIZE) {
        const length = Math.min(DIRECT_CHUNK_SIZE, totalSize - offset);
        chunks.push({
          index: chunks.length,
          sequence: chunks.length,
          url,
          byteRange: { offset, length },
          key: null,
          map: null,
        });
      }

      this.totalUnits = chunks.length;
      this.phase = 'downloading';
      this.statusText = `Downloading in ${Math.min(concurrency, chunks.length)} parallel threads…`;
      this.emit(true);

      try {
        const blob = await this.downloadSegmentedTrack({
          trackName: 'direct',
          initSegment: null,
          segments: chunks,
          concurrency: Math.min(concurrency, 8),
          strictAllSegments: true,
        });
        return { blob, ext, remuxFallback: false, failedUnits: 0 };
      } catch (err) {
        if (err instanceof RangeNotSupportedError) {
          // Server lied about Range support — reset abort & fall back cleanly to single-stream
          this.abortController = new AbortController();
          this.downloadedBytes = 0;
          this.completedUnits = 0;
          this.totalUnits = 0;
        } else {
          throw err;
        }
      }
    }

    // Standard single-connection streaming straight to OPFS disk (handles any file size cleanly)
    this.phase = 'downloading';
    this.statusText = 'Streaming video to disk…';
    this.emit(true);

    const writer = new OrderedTrackWriter(this.jobId, 'direct');
    await writer.init();
    try {
      await this.streamUrlToWriter(url, writer, { trackName: 'video', knownSize: totalSize });
      const blob = await writer.finalize(`video/${ext}`);
      return { blob, ext, remuxFallback: false, failedUnits: 0 };
    } catch (err) {
      await writer.abort();
      throw err;
    }
  }

  async _remuxResult({ videoBlob, videoExt, audioBlob, audioExt, outputExt }) {
    if (this.signal.aborted) {
      throw new DOMException('Download cancelled', 'AbortError');
    }

    this.phase = 'remuxing';
    this.statusText = audioBlob ? 'Muxing video + audio into clean file…' : 'Remuxing into clean MP4…';
    this.emit(true, { progress: 0.96 });

    const res = await remuxMedia({
      jobId: this.jobId,
      videoBlob,
      videoExt,
      audioBlob,
      audioExt,
      outputExt,
      maxWasmBytes: this.maxWasmBytes,
      signal: this.signal,
      onProgress: (p) => {
        this.emit(false, { progress: 0.95 + Math.min(0.04, p * 0.04) });
      },
    });

    if (this.signal.aborted) {
      throw new DOMException('Download cancelled', 'AbortError');
    }

    const notes = [];
    if (this.audioWarning) notes.push(this.audioWarning);
    if (res.fallback && res.reason) notes.push(res.reason);
    if (this.failedUnits > 0) notes.push(`${this.failedUnits} segment${this.failedUnits === 1 ? '' : 's'} missing`);

    return {
      blob: res.blob,
      ext: res.ext,
      secondaryAudioBlob: res.secondaryAudioBlob || null,
      secondaryAudioExt: res.secondaryAudioExt || '',
      remuxFallback: Boolean(res.fallback),
      remuxNote: notes.join('; '),
      failedUnits: this.failedUnits,
    };
  }
}

/**
 * Manages an active MSE SourceBuffer capture session in offscreen OPFS storage.
 * Tracks mid-capture init segment changes (quality switches) into separate clean
 * segment files and selects the largest valid track segment for FFmpeg remuxing so quality
 * switches don't produce broken/undecodable fMP4 files.
 */
export class MseCaptureSession {
  constructor(jobId, { tabId, frameId, title, maxWasmBytes = DEFAULT_MAX_WASM_BYTES }, onUpdate) {
    this.jobId = jobId;
    this.tabId = tabId;
    this.frameId = frameId;
    this.title = title;
    this.maxWasmBytes = maxWasmBytes;
    this.onUpdate = onUpdate;
    this.abortController = new AbortController();
    this.userCancelled = false;
    this.videoSegments = []; // [{ writer, mimeType, bytes }]
    this.audioSegments = [];
    this.videoBytes = 0;
    this.audioBytes = 0;
    this.chunkCount = 0;
    this.startedAt = Date.now();
    this._lastEmit = 0;
    this._queue = Promise.resolve();
  }

  async _openNewTrackSegment(list, prefix, mimeType) {
    const writer = new OrderedTrackWriter(this.jobId, `${prefix}_${list.length}`);
    await writer.init();
    const entry = { writer, mimeType: mimeType || '', bytes: 0, hasMediaAfterInit: false };
    list.push(entry);
    return entry;
  }

  async appendChunk({ kind, mimeType, bytes }) {
    if (!bytes || bytes.byteLength === 0 || this.abortController.signal.aborted) return;

    this._queue = this._queue.then(async () => {
      if (this.abortController.signal.aborted) return;
      const isAudio = kind === 'audio';
      const list = isAudio ? this.audioSegments : this.videoSegments;
      const isInit = looksLikeInitChunk(bytes);

      let current = list[list.length - 1];
      // Start a fresh clean segment file if a new init arrives AFTER media data (mid-capture quality switch)
      if (!current || (isInit && current.hasMediaAfterInit)) {
        if (current) {
          current.blob = await current.writer.finalize();
        }
        current = await this._openNewTrackSegment(list, isAudio ? 'mse_a' : 'mse_v', mimeType);
      } else if (!current.mimeType && mimeType) {
        current.mimeType = mimeType;
      }

      if (!isInit) current.hasMediaAfterInit = true;
      await current.writer.appendImmediate(bytes);
      current.bytes += bytes.byteLength;

      if (isAudio) this.audioBytes += bytes.byteLength;
      else this.videoBytes += bytes.byteLength;
      this.chunkCount++;

      const now = Date.now();
      if (now - this._lastEmit >= 300) {
        this._lastEmit = now;
        this.onUpdate({
          jobId: this.jobId,
          phase: 'recording',
          status: 'downloading',
          isMseCapture: true,
          statusText: `Capturing stream (${this.chunkCount} chunks)…`,
          downloadedBytes: this.videoBytes + this.audioBytes,
          videoBytes: this.videoBytes,
          audioBytes: this.audioBytes,
          elapsedSec: Math.round((now - this.startedAt) / 1000),
        });
      }
    });

    return this._queue;
  }

  async _pickBestSegment(list) {
    let best = null;
    for (const seg of list) {
      if (!seg.blob) {
        seg.blob = await seg.writer.finalize();
      }
      if (!best || (seg.blob?.size || 0) > (best.blob?.size || 0)) {
        best = seg;
      }
    }
    return best;
  }

  async finalizeAndRemux() {
    await this._queue;
    if (this.abortController.signal.aborted) {
      throw new DOMException('Cancelled', 'AbortError');
    }

    const bestVideo = await this._pickBestSegment(this.videoSegments);
    const bestAudio = await this._pickBestSegment(this.audioSegments);
    const videoBlob = bestVideo?.blob || null;
    const audioBlob = bestAudio?.blob || null;

    if ((!videoBlob || videoBlob.size === 0) && (!audioBlob || audioBlob.size === 0)) {
      throw new Error('No MSE video buffers were captured. Make sure the video is playing!');
    }

    this.onUpdate({
      jobId: this.jobId,
      phase: 'remuxing',
      status: 'downloading',
      statusText: 'Remuxing captured stream…',
      progress: 0.96,
      downloadedBytes: (videoBlob?.size || 0) + (audioBlob?.size || 0),
    });

    const vExt = (bestVideo?.mimeType || '').includes('webm') ? 'webm' : 'fmp4';
    const aExt = (bestAudio?.mimeType || '').includes('webm') ? 'webm' : 'fmp4';
    const outExt = vExt === 'webm' && (!audioBlob?.size || aExt === 'webm') ? 'webm' : 'mp4';

    const primaryBlob = videoBlob?.size ? videoBlob : audioBlob;
    const secondaryBlob = videoBlob?.size && audioBlob?.size ? audioBlob : null;

    const res = await remuxMedia({
      jobId: this.jobId,
      videoBlob: primaryBlob,
      videoExt: videoBlob?.size ? vExt : aExt,
      audioBlob: secondaryBlob,
      audioExt: aExt,
      outputExt: outExt,
      preserveTimestamps: Boolean(secondaryBlob), // Keep aligned video/audio timestamps
      maxWasmBytes: this.maxWasmBytes,
      signal: this.abortController.signal,
    });

    if (this.abortController.signal.aborted) {
      throw new DOMException('Cancelled', 'AbortError');
    }

    const switchWarning = this.videoSegments.length > 1
      ? `Quality switched ${this.videoSegments.length - 1}x during capture — saved largest clean segment`
      : '';
    const notes = [res.fallback ? res.reason : '', switchWarning].filter(Boolean);

    return {
      blob: res.blob,
      ext: res.ext,
      secondaryAudioBlob: res.secondaryAudioBlob || null,
      secondaryAudioExt: res.secondaryAudioExt || '',
      remuxFallback: Boolean(res.fallback),
      remuxNote: notes.join('; '),
    };
  }

  async abort() {
    this.userCancelled = true;
    this.abortController.abort();
    await this._queue.catch(() => {});
    for (const seg of [...this.videoSegments, ...this.audioSegments]) {
      await seg.writer.abort().catch(() => {});
    }
    await cleanupJobStorage(this.jobId);
  }
}
