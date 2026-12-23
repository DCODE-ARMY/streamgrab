/**
 * ISOLATED-world content script, injected on demand into every frame (including about:blank / srcdoc).
 *
 * Forwards events from inject.js to the background worker, and scans the page for media: video
 * elements, resource timing entries, inline scripts and data-* attributes. The scan finds streams on
 * tabs that were open before the extension was, and before Play is clicked.
 */

import {
  extractStreamsFromResources,
  extractStreamsFromScriptText,
  extractStreamsFromAttributeValues,
} from '../core/pageScanner.js';

(() => {
  if (window.__STREAMGRAB_CONTENT_INSTALLED__) return;
  window.__STREAMGRAB_CONTENT_INSTALLED__ = true;

  let msePort = null;
  let activeCaptureId = null;

  function uint8ToBase64(bytes) {
    const chunkSize = 0x8000;
    const parts = [];
    for (let i = 0; i < bytes.length; i += chunkSize) {
      parts.push(String.fromCharCode.apply(null, bytes.subarray(i, i + chunkSize)));
    }
    return btoa(parts.join(''));
  }

  function safeSendMessage(payload) {
    try {
      chrome.runtime.sendMessage(payload).catch(() => {});
    } catch {
      // Extension context invalidated after reload
    }
  }

  // Forward passive MAIN-world events to background service worker
  window.addEventListener('__STREAMGRAB_EVENT__', (e) => {
    const detail = e?.detail;
    if (!detail || !detail.type) return;
    safeSendMessage({
      ...detail,
      type: `PAGE_${detail.type}`,
      isTopFrame: window === window.top,
      frameUrl: location.href,
    });
  });

  // Forward active MSE capture chunks via dedicated Port for low latency
  window.addEventListener('message', (event) => {
    if (event.source !== window || !event.data || event.data.__streamgrab !== 'MSE_CHUNK') return;
    const { captureId, kind, mimeType, data } = event.data;
    if (!activeCaptureId || captureId !== activeCaptureId || !data) return;

    try {
      if (!msePort) {
        msePort = chrome.runtime.connect({ name: 'mse-capture' });
        msePort.onDisconnect.addListener(() => {
          msePort = null;
        });
      }
      const bytes = new Uint8Array(data);
      msePort.postMessage({
        type: 'MSE_CHUNK',
        captureId,
        kind,
        mimeType,
        base64: uint8ToBase64(bytes),
        byteLength: bytes.byteLength,
      });
    } catch {
      // Ignore if disconnected
    }
  });

  function collectMediaElements(root, out = []) {
    if (!root) return out;
    try {
      const vids = root.querySelectorAll('video');
      for (const v of vids) out.push(v);

      const all = root.querySelectorAll('*');
      for (const el of all) {
        if (el.shadowRoot) {
          collectMediaElements(el.shadowRoot, out);
        }
      }
    } catch {
      // Ignore DOM traversal errors
    }
    return out;
  }

  function extractJsonLdTitle() {
    try {
      const scripts = document.querySelectorAll('script[type="application/ld+json"]');
      for (const s of scripts) {
        const raw = s.textContent?.trim();
        if (!raw || raw.length > 200_000) continue;
        try {
          const parsed = JSON.parse(raw);
          const items = Array.isArray(parsed)
            ? parsed
            : Array.isArray(parsed['@graph'])
              ? parsed['@graph']
              : [parsed];

          for (const item of items) {
            if (!item || typeof item !== 'object') continue;
            const types = Array.isArray(item['@type']) ? item['@type'] : [item['@type']];
            const isVideo = types.some((t) =>
              /VideoObject|Movie|TVEpisode|Clip|BroadcastEvent/i.test(String(t || ''))
            );
            if (isVideo && typeof item.name === 'string' && item.name.trim()) {
              return item.name.trim();
            }
          }
        } catch {
          // Malformed JSON-LD
        }
      }
    } catch {
      // Ignore
    }
    return '';
  }

  function extractPlayerTitle() {
    const selectors = [
      'h1.ytd-watch-metadata yt-formatted-string',
      'h1.title.ytd-video-primary-info-renderer',
      '.vp-title-header a',
      '[data-testid="video-title"]',
      '[data-testid="videoTitle"]',
      '.video-title h1',
      '.video-title',
      '.player-title',
    ];
    for (const sel of selectors) {
      try {
        const el = document.querySelector(sel);
        const txt = el?.textContent?.trim();
        if (txt && txt.length >= 2 && txt.length <= 220) {
          return txt;
        }
      } catch {
        // Ignore
      }
    }
    return '';
  }

  function extractTitleCandidates() {
    const getMeta = (sel) => document.querySelector(sel)?.getAttribute('content')?.trim() || '';
    const h1 = (() => {
      const els = document.querySelectorAll('h1');
      for (const el of els) {
        const txt = el.textContent?.trim();
        if (txt && txt.length >= 3 && txt.length <= 180) return txt;
      }
      return '';
    })();

    return {
      jsonLdTitle: extractJsonLdTitle(),
      playerTitle: extractPlayerTitle(),
      ogTitle: getMeta('meta[property="og:title"]'),
      twitterTitle: getMeta('meta[name="twitter:title"]'),
      h1Title: h1,
      documentTitle: document.title || '',
    };
  }

  function runDeepRecoveryScan() {
    const recovered = [];
    const seen = new Set();
    const addUnique = (items) => {
      for (const item of items) {
        if (!item?.url || seen.has(item.url)) continue;
        seen.add(item.url);
        recovered.push(item);
      }
    };

    // 1. PerformanceResourceTiming API — recovers .m3u8/.mpd/.mp4 already fetched before extension loaded
    try {
      if (typeof performance?.getEntriesByType === 'function') {
        // Newest first, so a URL requested again on the current page is dated by its latest request
        const entries = performance.getEntriesByType('resource')
          .map((e) => ({ name: e.name, startedAt: performance.timeOrigin + e.startTime }))
          .reverse();
        addUnique(extractStreamsFromResources(entries, location.href));
      }
    } catch {
      // Ignore
    }

    // 2. Inline <script> blocks — catches var hlsUrl = 'https://.../index.m3u8' even before clicking Play
    try {
      const scripts = document.querySelectorAll('script:not([src])');
      for (const s of scripts) {
        const type = (s.type || '').toLowerCase();
        if (type && type !== 'text/javascript' && type !== 'application/javascript' && type !== 'module' && type !== 'application/json') {
          continue;
        }
        const text = s.textContent || '';
        if (!text || text.length < 16) continue;
        addUnique(extractStreamsFromScriptText(text, location.href));
        if (recovered.length >= 20) break;
      }
    } catch {
      // Ignore
    }

    // 3. Common player data-* attributes
    try {
      const attrNames = ['data-src', 'data-hls', 'data-m3u8', 'data-stream', 'data-video', 'data-video-url', 'data-file', 'data-mp4'];
      const selector = attrNames.map((a) => `[${a}]`).join(',');
      const els = document.querySelectorAll(selector);
      const vals = [];
      for (const el of els) {
        for (const a of attrNames) {
          const v = el.getAttribute(a);
          if (v) vals.push(v);
        }
      }
      addUnique(extractStreamsFromAttributeValues(vals, location.href));
    } catch {
      // Ignore
    }

    return recovered;
  }

  function scanFrame() {
    const videos = collectMediaElements(document);
    const directUrls = [];
    let hasBlobVideo = false;
    let hasDrmVideo = false;
    let bestVideoMeta = null;

    for (const v of videos) {
      const currentSrc = v.currentSrc || v.src || '';
      const isPlaying = !v.paused && !v.ended && v.readyState >= 2;
      const width = v.videoWidth || 0;
      const height = v.videoHeight || 0;
      const duration = Number.isFinite(v.duration) ? v.duration : 0;

      if (v.mediaKeys) hasDrmVideo = true;

      if (currentSrc.startsWith('blob:')) {
        hasBlobVideo = true;
      } else if (/^https?:/i.test(currentSrc)) {
        directUrls.push({
          url: currentSrc,
          width,
          height,
          duration,
          isPlaying,
        });
      }

      for (const srcEl of v.querySelectorAll('source')) {
        const sUrl = srcEl.src || srcEl.getAttribute('src') || '';
        if (/^https?:/i.test(sUrl)) {
          directUrls.push({
            url: sUrl,
            type: srcEl.type || '',
            width,
            height,
            duration,
            isPlaying,
          });
        }
      }

      // The main video is the one filling most of the page; looping muted clips are previews or ads
      const rect = v.getBoundingClientRect();
      const weight = rect.width * rect.height * (isPlaying ? 4 : 1) * (v.muted && v.loop ? 0.1 : 1);
      if (currentSrc && weight > (bestVideoMeta?.weight || 0)) {
        bestVideoMeta = { url: currentSrc, width, height, duration, isPlaying, weight };
      }
    }

    const recoveredStreams = runDeepRecoveryScan();

    return {
      isTopFrame: window === window.top,
      frameUrl: location.href,
      titleCandidates: window === window.top ? extractTitleCandidates() : null,
      directUrls,
      recoveredStreams,
      videoCount: videos.length,
      hasBlobVideo,
      hasDrmVideo,
      bestVideoMeta,
    };
  }

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (!msg || !msg.type) return;

    if (msg.type === 'SCAN_FRAME') {
      sendResponse(scanFrame());
      return true;
    }

    if (msg.type === 'CMD_START_MSE_CAPTURE') {
      activeCaptureId = msg.captureId;
      window.postMessage(
        {
          __streamgrab_cmd: 'START_MSE_CAPTURE',
          captureId: msg.captureId,
          restartFromZero: Boolean(msg.restartFromZero),
        },
        '*'
      );
      sendResponse({ ok: true });
      return true;
    }

    if (msg.type === 'CMD_STOP_MSE_CAPTURE') {
      activeCaptureId = null;
      window.postMessage({ __streamgrab_cmd: 'STOP_MSE_CAPTURE' }, '*');
      if (msePort) {
        try { msePort.disconnect(); } catch { /* ignore */ }
        msePort = null;
      }
      sendResponse({ ok: true });
      return true;
    }
  });

  // Flush any passive MAIN-world manifest/MSE/DRM events buffered before attachment
  window.dispatchEvent(new Event('__STREAMGRAB_ATTACH__'));
})();
