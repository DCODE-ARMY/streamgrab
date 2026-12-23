/**
 * DOM-free HLS / DASH manifest prober.
 * Runs directly in the MV3 background service worker so probing never spawns
 * or wakes the offscreen document (0 MB idle offscreen RAM).
 */

import { parseHlsPlaylist } from './hlsParser.js';
import { parseDashManifest } from './dashParser.js';

export async function probeManifest({
  url,
  baseUrl = '',
  kind,
  manifestText = null,
  credentialsMode = 'omit',
}) {
  let text = manifestText;
  let effectiveBase = baseUrl || url;

  if (!text) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 15000);
    try {
      const res = await fetch(url, {
        credentials: credentialsMode === 'include' ? 'include' : 'omit',
        signal: ctrl.signal,
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      effectiveBase = res.url || url;
      text = await res.text();
    } finally {
      clearTimeout(timer);
    }
  }

  const trimmed = text.replace(/^\uFEFF/, '').trimStart();
  const resolvedKind =
    kind === 'hls' || trimmed.startsWith('#EXTM3U') ? 'hls' :
    kind === 'dash' || /<(?:[a-z0-9_]+:)?MPD\b/i.test(trimmed.slice(0, 1024)) ? 'dash' :
    kind;

  if (resolvedKind === 'hls') {
    const parsed = parseHlsPlaylist(text, effectiveBase);
    if (parsed.type === 'master') {
      const extraUrls = [
        ...parsed.variants.map((v) => v.url),
        ...parsed.audioTracks.map((a) => a.url),
      ].filter(Boolean);

      return {
        ok: true,
        kind: 'hls',
        finalUrl: effectiveBase,
        isMaster: true,
        hasDrm: parsed.hasDrm,
        hasAes128: false,
        isLive: false,
        duration: 0,
        variants: parsed.variants.map((v) => ({
          id: v.id,
          url: v.url,
          width: v.width,
          height: v.height,
          qualityTier: v.qualityTier || 0,
          resolution: v.resolution,
          bandwidth: v.bandwidth,
          frameRate: v.frameRate,
          codecs: v.codecs,
          codecLabel: v.codecLabel || '',
          isHdr: Boolean(v.isHdr),
          label: v.label,
          audioGroupId: v.audioGroupId,
          defaultAudioUrl: v.defaultAudioUrl || null,
          hasExternalAudio: v.hasExternalAudio,
          audioTracks: v.audioTracks.map((a) => ({
            name: a.name,
            language: a.language,
            url: a.url,
            isDefault: a.isDefault,
            builtIn: Boolean(a.builtIn),
          })),
        })),
        audioTracks: parsed.audioTracks.map((a) => ({
          groupId: a.groupId,
          name: a.name,
          language: a.language,
          url: a.url,
          isDefault: a.isDefault,
          builtIn: Boolean(a.builtIn),
        })),
        childUrls: extraUrls,
      };
    }

    const hostUrls = [];
    const seenHosts = new Set();
    for (const s of parsed.segments) {
      for (const candidateUrl of [s.url, s.key?.uri, s.map?.url]) {
        if (!candidateUrl) continue;
        try {
          const h = new URL(candidateUrl).hostname;
          if (!seenHosts.has(h)) {
            seenHosts.add(h);
            hostUrls.push(candidateUrl);
          }
        } catch { /* ignore */ }
      }
    }

    return {
      ok: true,
      kind: 'hls',
      finalUrl: effectiveBase,
      isMaster: false,
      hasDrm: parsed.hasDrm,
      hasAes128: parsed.hasAes128,
      isLive: parsed.isLive,
      duration: parsed.totalDuration,
      container: parsed.container,
      variants: [],
      audioTracks: [],
      childUrls: hostUrls,
    };
  }

  if (resolvedKind === 'dash') {
    // Cap segment expansion to 1 per representation when probing
    const parsed = parseDashManifest(text, effectiveBase, { maxSegments: 1 });
    const hostUrls = [];
    const seenHosts = new Set();
    for (const t of [...parsed.videoTracks, ...parsed.audioTracks]) {
      for (const u of [t.initSegment?.url, t.segments[0]?.url]) {
        if (!u) continue;
        try {
          const h = new URL(u).hostname;
          if (!seenHosts.has(h)) {
            seenHosts.add(h);
            hostUrls.push(u);
          }
        } catch { /* ignore */ }
      }
    }

    return {
      ok: true,
      kind: 'dash',
      finalUrl: effectiveBase,
      isMaster: true,
      hasDrm: parsed.hasDrm,
      drmSystems: parsed.drmSystems,
      isLive: parsed.isLive,
      duration: parsed.totalDuration,
      variants: parsed.videoTracks.map((v) => ({
        id: v.id,
        width: v.width,
        height: v.height,
        qualityTier: v.qualityTier || 0,
        resolution: v.resolution,
        bandwidth: v.bandwidth,
        frameRate: v.frameRate || 0,
        codecs: v.codecs,
        codecLabel: v.codecLabel || '',
        isHdr: Boolean(v.isHdr),
        container: v.container,
        label: v.label,
      })),
      audioTracks: parsed.audioTracks.map((a) => ({
        id: a.id,
        name: a.label,
        language: a.language,
        bandwidth: a.bandwidth,
        codecs: a.codecs,
        container: a.container,
        roles: a.roles || [],
      })),
      childUrls: hostUrls,
    };
  }

  return { ok: false, error: 'Unsupported manifest type' };
}
