/**
 * MAIN-world passive stream and MSE observer.
 * Runs at document_start across all frames (including cross-origin, about:blank and srcdoc iframes).
 *
 *  - fetch responses: only the first 1 KB is read, then the clone is cancelled unless it is a manifest.
 *  - blob: manifests are reported under their own blob URL plus the page as base URL.
 *  - MSE capture records a single MediaSource and re-sends the init segment on quality switches.
 */

(() => {
  if (window.__STREAMGRAB_MAIN_INSTALLED__) return;
  window.__STREAMGRAB_MAIN_INSTALLED__ = true;

  const EVENT_NAME = '__STREAMGRAB_EVENT__';
  const MAX_MANIFEST_BYTES = 1_500_000;
  const PEEK_BYTES = 1024;
  const seenManifests = new Set();

  // Buffer passive events in MAIN world until on-demand content.js attaches
  const MAX_BACKLOG = 30;
  const backlog = [];
  let bridged = false;

  function emit(detail) {
    if (!bridged) {
      // Only the latest player status matters; repeats must not push manifests out of the buffer
      if (detail.type === 'MSE_ACTIVE') {
        const i = backlog.findIndex((d) => d.type === 'MSE_ACTIVE');
        if (i >= 0) backlog.splice(i, 1);
      }
      backlog.push(detail);
      if (backlog.length > MAX_BACKLOG) backlog.shift();
      return;
    }
    try {
      window.dispatchEvent(new CustomEvent(EVENT_NAME, { detail }));
    } catch {
      // Ignore cross-realm dispatch errors
    }
  }

  window.addEventListener('__STREAMGRAB_ATTACH__', () => {
    bridged = true;
    const queued = backlog.splice(0);
    for (const item of queued) emit(item);
  });

  // Live playlists refresh every few seconds under one URL, so report each URL once per page. The
  // page is part of the key because some sites serve every video from the same endpoint.
  function manifestKey(url) {
    return `${location.pathname}${location.search}|${url}`;
  }

  function detectManifestHead(headText) {
    if (!headText || typeof headText !== 'string') return null;
    const head = headText.replace(/^\uFEFF/, '').trimStart();
    if (head.startsWith('#EXTM3U')) return 'hls';
    if (/<(?:[a-z0-9_]+:)?MPD\b/i.test(head)) return 'dash';
    return null;
  }

  function detectManifestFull(text) {
    if (!text || typeof text !== 'string' || text.length < 16) return null;
    const head = text.slice(0, 1024).replace(/^\uFEFF/, '').trimStart();
    if (head.startsWith('#EXTM3U')) return 'hls';
    if (
      /<(?:[a-z0-9_]+:)?MPD\b/i.test(head) &&
      /mediaPresentationDuration|urn:mpeg:dash|<Period\b|<AdaptationSet\b/i.test(text.slice(0, 4096))
    ) {
      return 'dash';
    }
    return null;
  }

  function emitManifest(url, text, source, baseUrl = '') {
    const kind = detectManifestFull(text);
    if (!kind) return;

    const resolvedUrl = (() => {
      if (typeof url === 'string' && url.startsWith('blob:')) return url;
      try {
        return new URL(url || location.href, location.href).href;
      } catch {
        return url || location.href;
      }
    })();

    const key = manifestKey(resolvedUrl);
    if (seenManifests.has(key)) return;
    seenManifests.add(key);
    if (seenManifests.size > 80) {
      const first = seenManifests.values().next().value;
      seenManifests.delete(first);
    }

    emit({
      type: 'MANIFEST_INTERCEPTED',
      kind,
      url: resolvedUrl,
      baseUrl: baseUrl || (resolvedUrl.startsWith('blob:') ? location.href : resolvedUrl),
      manifestText: text.length <= MAX_MANIFEST_BYTES ? text : null,
      pageUrl: location.href,
      source,
    });
  }

  function looksLikePossibleManifestUrl(url) {
    if (!url || typeof url !== 'string') return false;
    return /\.(?:m3u8|m3u|mpd|txt|xml)(?:\?|#|$)|manifest|playlist|master|chunklist/i.test(url);
  }

  function isTextLikeContentType(ct) {
    if (!ct) return true;
    const low = ct.toLowerCase();
    if (
      low.startsWith('image/') ||
      low.startsWith('font/') ||
      low.startsWith('video/') ||
      low.startsWith('audio/mp') ||
      low.includes('javascript') ||
      low.includes('css') ||
      low.includes('html')
    ) {
      return false;
    }
    return (
      low.includes('mpegurl') ||
      low.includes('dash') ||
      low.includes('xml') ||
      low.includes('text/plain') ||
      low.includes('octet-stream')
    );
  }

  /**
   * Reads at most 1 KB first; cancels the cloned response stream immediately
   * if the first 1 KB does not start with #EXTM3U or <MPD! Never buffers 250 MB binary streams.
   */
  async function peekFetchManifest(clonedRes, urlFinal) {
    const body = clonedRes.body;
    if (!body || typeof body.getReader !== 'function') return;

    const reader = body.getReader();
    const decoder = new TextDecoder();
    const chunks = [];
    let totalBytes = 0;
    let verifiedManifest = false;

    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value || value.byteLength === 0) continue;

        totalBytes += value.byteLength;
        if (totalBytes > MAX_MANIFEST_BYTES) {
          await reader.cancel().catch(() => {});
          return;
        }
        chunks.push(value);

        if (!verifiedManifest) {
          // Inspect prefix as soon as we have any data (up to PEEK_BYTES)
          const prefixBytes = chunks.length === 1
            ? value.subarray(0, PEEK_BYTES)
            : (() => {
                const tmp = new Uint8Array(Math.min(totalBytes, PEEK_BYTES));
                let off = 0;
                for (const c of chunks) {
                  const take = Math.min(c.byteLength, tmp.byteLength - off);
                  tmp.set(c.subarray(0, take), off);
                  off += take;
                  if (off >= tmp.byteLength) break;
                }
                return tmp;
              })();

          const headText = decoder.decode(prefixBytes, { stream: false });
          const kind = detectManifestHead(headText);
          if (kind) {
            verifiedManifest = true;
          } else if (totalBytes >= PEEK_BYTES || headText.trimStart().length >= 32) {
            // Definitely NOT a manifest -> cancel clone immediately so 0 extra RAM is buffered
            await reader.cancel().catch(() => {});
            return;
          }
        }
      }

      if (!verifiedManifest || totalBytes === 0) return;

      const merged = new Uint8Array(totalBytes);
      let off = 0;
      for (const c of chunks) {
        merged.set(c, off);
        off += c.byteLength;
      }
      const fullText = new TextDecoder().decode(merged);
      emitManifest(urlFinal, fullText, 'fetch');
    } catch {
      await reader.cancel().catch(() => {});
    }
  }

  // ---------------------------------------------------------------------------
  // 1. Passive fetch() interceptor (1 KB streaming peek, zero memory bloat)
  // ---------------------------------------------------------------------------
  const origFetch = window.fetch;
  if (typeof origFetch === 'function') {
    window.fetch = function streamgrabFetch(input, init) {
      const promise = origFetch.apply(this, arguments);
      try {
        const reqUrl = typeof input === 'string'
          ? input
          : (input && typeof input.url === 'string' ? input.url : '');

        promise.then((res) => {
          try {
            if (!res || !res.ok || res.type === 'opaque') return;
            const ct = res.headers?.get('content-type') || '';
            const cl = parseInt(res.headers?.get('content-length') || '0', 10) || 0;
            if (cl > MAX_MANIFEST_BYTES) return;
            const urlFinal = res.url || reqUrl;
            if (seenManifests.has(manifestKey(urlFinal))) return;
            const isExplicitManifest =
              ct.toLowerCase().includes('mpegurl') ||
              ct.toLowerCase().includes('dash+xml') ||
              /\.(?:m3u8|mpd)(?:\?|#|$)/i.test(urlFinal);

            if (!isExplicitManifest && !(isTextLikeContentType(ct) && looksLikePossibleManifestUrl(urlFinal))) {
              return;
            }

            peekFetchManifest(res.clone(), urlFinal).catch(() => {});
          } catch {
            // Never interfere with page fetch
          }
        }).catch(() => {});
      } catch {
        // Ignore
      }
      return promise;
    };
  }

  // ---------------------------------------------------------------------------
  // 2. Passive XMLHttpRequest interceptor (shared listener prevents leak on reused XHR)
  // ---------------------------------------------------------------------------
  const origXhrSend = XMLHttpRequest.prototype.send;

  function onXhrLoad() {
    try {
      if (this.status < 200 || this.status >= 300) return;
      if (this.responseType && this.responseType !== 'text') return;
      const url = this.responseURL || '';
      if (!url || seenManifests.has(manifestKey(url))) return;
      const ct = this.getResponseHeader('content-type') || '';
      if (/json|javascript|css|html|image\//i.test(ct)) return;
      const text = this.responseText;
      if (!text || text.length < 16 || text.length > MAX_MANIFEST_BYTES) return;
      emitManifest(url, text, 'xhr');
    } catch {
      // Never affect the page
    }
  }

  XMLHttpRequest.prototype.send = function streamgrabXhrSend() {
    try {
      this.addEventListener('load', onXhrLoad);
    } catch {
      // Ignore
    }
    return origXhrSend.apply(this, arguments);
  };

  // ---------------------------------------------------------------------------
  // 3. Passive URL.createObjectURL(Blob) manifest detector
  // ---------------------------------------------------------------------------
  const origCreateObjectURL = URL.createObjectURL;
  if (typeof origCreateObjectURL === 'function') {
    URL.createObjectURL = function streamgrabCreateObjectURL(obj) {
      const blobUrl = origCreateObjectURL.apply(this, arguments);
      try {
        if (obj instanceof Blob && obj.size > 16 && obj.size < MAX_MANIFEST_BYTES) {
          const type = (obj.type || '').toLowerCase();
          if (!type || isTextLikeContentType(type)) {
            obj.slice(0, PEEK_BYTES).text().then((head) => {
              if (detectManifestHead(head)) {
                return obj.text().then((text) => {
                  // Use actual blobUrl so it never collides with pageUrl
                  emitManifest(blobUrl, text, 'blob', location.href);
                });
              }
            }).catch(() => {});
          }
        }
      } catch {
        // Ignore
      }
      return blobUrl;
    };
  }

  // ---------------------------------------------------------------------------
  // 4. Passive EME / DRM detection
  // ---------------------------------------------------------------------------
  let drmReported = false;
  function reportDrm(system) {
    if (drmReported) return;
    drmReported = true;
    emit({
      type: 'DRM_DETECTED',
      system: system || 'EME DRM',
      pageUrl: location.href,
    });
  }

  if (navigator.requestMediaKeySystemAccess) {
    const origReqKeys = navigator.requestMediaKeySystemAccess.bind(navigator);
    navigator.requestMediaKeySystemAccess = function streamgrabReqKeys(keySystem, configs) {
      try {
        const lower = String(keySystem || '').toLowerCase();
        if (lower.includes('widevine') || lower.includes('playready') || lower.includes('fairplay') || lower.includes('clearkey')) {
          reportDrm(keySystem);
        }
      } catch {
        // Ignore
      }
      return origReqKeys(keySystem, configs);
    };
  }

  // ---------------------------------------------------------------------------
  // 5. Passive MediaSource / SourceBuffer tracker + Single-Player Lossless Capture
  // ---------------------------------------------------------------------------
  const sbRegistry = new WeakMap(); // SourceBuffer -> info
  const msStats = new WeakMap();    // MediaSource -> { id }
  const activeBuffers = new Set();
  let nextMsId = 1;
  let mostRecentMsId = null;

  const captureState = {
    active: false,
    captureId: null,
    targetMsId: null,
  };

  function looksLikeInitSegment(u8) {
    if (!u8 || u8.byteLength < 8) return false;
    // MP4 'ftyp' box at bytes 4..7
    if (u8[4] === 0x66 && u8[5] === 0x74 && u8[6] === 0x79 && u8[7] === 0x70) return true;
    // WebM / EBML header 0x1A 0x45 0xDF 0xA3
    if (u8[0] === 0x1a && u8[1] === 0x45 && u8[2] === 0xdf && u8[3] === 0xa3) return true;
    return false;
  }

  function postMseChunk(kind, mimeType, uint8) {
    if (!captureState.active || !uint8 || uint8.byteLength === 0) return;
    const copy = new Uint8Array(uint8.byteLength);
    copy.set(uint8);
    window.postMessage(
      {
        __streamgrab: 'MSE_CHUNK',
        captureId: captureState.captureId,
        kind,
        mimeType,
        data: copy.buffer,
      },
      '*',
      [copy.buffer]
    );
  }

  function notifyMseStatus() {
    const tracks = [];
    for (const info of activeBuffers) {
      if (mostRecentMsId && info.msId !== mostRecentMsId) continue;
      tracks.push({
        kind: info.kind,
        mimeType: info.mimeType,
        hasInit: Boolean(info.initChunk),
      });
    }
    if (tracks.length > 0) {
      emit({
        type: 'MSE_ACTIVE',
        tracks,
        drmDetected: drmReported,
        pageUrl: location.href,
      });
    }
  }

  function hookMediaSourceClass(MSClass) {
    if (!MSClass || !MSClass.prototype || !MSClass.prototype.addSourceBuffer) return;
    const origAddSB = MSClass.prototype.addSourceBuffer;

    MSClass.prototype.addSourceBuffer = function streamgrabAddSourceBuffer(mimeType) {
      const sb = origAddSB.apply(this, arguments);
      try {
        let msMeta = msStats.get(this);
        if (!msMeta) {
          msMeta = { id: nextMsId++ };
          msStats.set(this, msMeta);
        }
        mostRecentMsId = msMeta.id;

        const mime = String(mimeType || '').toLowerCase();
        const kind = mime.startsWith('audio/') ? 'audio' : 'video';
        const info = {
          msId: msMeta.id,
          kind,
          mimeType: String(mimeType || ''),
          initChunk: null,
          sentInitForCapture: null,
        };
        sbRegistry.set(sb, info);
        activeBuffers.add(info);
        if (activeBuffers.size > 24) {
          const oldest = activeBuffers.values().next().value;
          activeBuffers.delete(oldest);
        }
        notifyMseStatus();
      } catch {
        // Ignore
      }
      return sb;
    };
  }

  hookMediaSourceClass(window.MediaSource);
  if (window.ManagedMediaSource) {
    hookMediaSourceClass(window.ManagedMediaSource);
  }

  if (window.SourceBuffer && SourceBuffer.prototype.appendBuffer) {
    const origAppend = SourceBuffer.prototype.appendBuffer;
    SourceBuffer.prototype.appendBuffer = function streamgrabAppendBuffer(data) {
      try {
        const info = sbRegistry.get(this);
        if (info && data) {
          const byteLen = data.byteLength || 0;
          mostRecentMsId = info.msId;

          // Zero-copy view to inspect 8 magic bytes; only copy if it's an init segment
          let view = null;
          if (byteLen >= 8 && (byteLen <= 256 * 1024 || captureState.active)) {
            view = ArrayBuffer.isView(data)
              ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
              : (data instanceof ArrayBuffer ? new Uint8Array(data) : null);
          }

          if (view && byteLen <= 256 * 1024 && looksLikeInitSegment(view)) {
            info.initChunk = view.slice();
          }

          // Zero heartbeat messages during normal playback; only work when captureState.active
          if (captureState.active && byteLen > 0) {
            if (captureState.targetMsId === null) {
              captureState.targetMsId = info.msId;
            }
            if (info.msId === captureState.targetMsId && view) {
              const isInit = looksLikeInitSegment(view);
              if (info.sentInitForCapture !== captureState.captureId) {
                info.sentInitForCapture = captureState.captureId;
                if (!isInit && info.initChunk) {
                  postMseChunk(info.kind, info.mimeType, info.initChunk);
                }
              }
              postMseChunk(info.kind, info.mimeType, view);
            }
          }
        }
      } catch {
        // Never break video playback
      }
      return origAppend.apply(this, arguments);
    };
  }

  window.addEventListener('message', (event) => {
    if (event.source !== window || !event.data) return;
    const msg = event.data;

    if (msg.__streamgrab_cmd === 'START_MSE_CAPTURE') {
      captureState.active = true;
      captureState.captureId = msg.captureId;
      // Lock onto the most active MediaSource (or bind lazily to first MediaSource that appends if fresh)
      captureState.targetMsId = mostRecentMsId;

      for (const info of activeBuffers) {
        info.sentInitForCapture = null;
      }

      if (msg.restartFromZero) {
        try {
          const videos = Array.from(document.querySelectorAll('video'));
          const target = videos.sort((a, b) => (b.videoWidth * b.videoHeight) - (a.videoWidth * a.videoHeight))[0];
          if (target) {
            target.currentTime = 0;
            target.play().catch(() => {});
          }
        } catch {
          // Ignore seek errors
        }
      }
    } else if (msg.__streamgrab_cmd === 'STOP_MSE_CAPTURE') {
      captureState.active = false;
      captureState.captureId = null;
      captureState.targetMsId = null;
    }
  });
})();
