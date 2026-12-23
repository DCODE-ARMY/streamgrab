/**
 * RFC 8216 HLS (.m3u8) master and media playlist parser.
 *
 *  - Master playlists are parsed in two passes, so #EXT-X-MEDIA may follow #EXT-X-STREAM-INF.
 *  - Built-in default audio (DEFAULT=YES without a URI) is kept instead of picking commentary.
 *  - The active #EXT-X-KEY is attached to #EXT-X-MAP, so encrypted init segments can be decrypted.
 */

const DRM_KEYFORMATS = [
  'com.apple.streamingkeydelivery',
  'edef8ba9-79d6-4ace-a3c8-27dcd51d21ed', // Widevine
  '9a04f079-9840-4286-ab92-e65be0885f95', // PlayReady
  'com.microsoft.playready',
  'urn:uuid:edef8ba9-79d6-4ace-a3c8-27dcd51d21ed',
];

export function resolveUrl(uri, baseUrl) {
  if (!uri) return '';
  const trimmed = uri.trim();
  if (/^(?:https?|blob|data):/i.test(trimmed)) return trimmed;
  if (!baseUrl) return trimmed;
  try {
    return new URL(trimmed, baseUrl).href;
  } catch {
    return trimmed;
  }
}

export function parseAttributeList(attrStr) {
  const attrs = {};
  if (!attrStr) return attrs;
  let i = 0;
  const len = attrStr.length;

  while (i < len) {
    while (i < len && (attrStr[i] === ' ' || attrStr[i] === ',' || attrStr[i] === '\t')) i++;
    if (i >= len) break;

    const eqIdx = attrStr.indexOf('=', i);
    if (eqIdx === -1) break;
    const key = attrStr.slice(i, eqIdx).trim().toUpperCase();
    i = eqIdx + 1;

    let value = '';
    if (i < len && attrStr[i] === '"') {
      i++;
      const start = i;
      while (i < len && attrStr[i] !== '"') {
        if (attrStr[i] === '\\' && i + 1 < len) i += 2;
        else i++;
      }
      value = attrStr.slice(start, i);
      if (i < len && attrStr[i] === '"') i++;
    } else {
      const commaIdx = attrStr.indexOf(',', i);
      if (commaIdx === -1) {
        value = attrStr.slice(i).trim();
        i = len;
      } else {
        value = attrStr.slice(i, commaIdx).trim();
        i = commaIdx + 1;
      }
    }

    if (key) attrs[key] = value;
  }

  return attrs;
}

function parseByteRange(value, previousRange) {
  if (!value) return null;
  const cleaned = value.replace(/^"|"$/g, '').trim();
  const [lenStr, offStr] = cleaned.split('@');
  const length = parseInt(lenStr, 10);
  if (!Number.isFinite(length) || length <= 0) return null;
  let offset;
  if (offStr !== undefined && offStr !== '') {
    offset = parseInt(offStr, 10);
  } else if (previousRange) {
    offset = previousRange.offset + previousRange.length;
  } else {
    offset = 0;
  }
  return { length, offset };
}

function parseResolution(resStr) {
  if (!resStr) return { width: 0, height: 0 };
  const m = String(resStr).match(/^(\d+)x(\d+)$/i);
  if (!m) return { width: 0, height: 0 };
  return { width: parseInt(m[1], 10), height: parseInt(m[2], 10) };
}

function isDrmKey(method, keyFormat) {
  const m = (method || '').toUpperCase();
  const kf = (keyFormat || '').toLowerCase();
  if (m === 'SAMPLE-AES' || m === 'SAMPLE-AES-CTR' || m === 'SAMPLE-AES-CENC') return true;
  if (kf && DRM_KEYFORMATS.some((d) => kf.includes(d))) return true;
  return false;
}

function guessContainer(segments, hasMap) {
  if (hasMap) return 'fmp4';
  for (const seg of segments.slice(0, 5)) {
    const path = seg.url.split('?')[0].toLowerCase();
    if (/\.(?:m4s|mp4|m4v|m4a|cmfv|cmfa)$/.test(path)) return 'fmp4';
    if (/\.aac$/.test(path)) return 'aac';
    if (/\.webm$/.test(path)) return 'webm';
    if (/\.ts$|\.m2ts$/.test(path)) return 'ts';
  }
  return 'ts';
}

export function getQualityTier({ width = 0, height = 0 } = {}) {
  const w = Number(width) || 0;
  const h = Number(height) || 0;
  if (w <= 0 && h <= 0) return 0;
  const shortSide = w > 0 && h > 0 ? Math.min(w, h) : h || w;
  const longSide = w > 0 && h > 0 ? Math.max(w, h) : h || w;

  if (shortSide >= 4200 || longSide >= 7400) return 4320; // 8K UHD
  if (shortSide >= 2100 || longSide >= 3700) return 2160; // 4K UHD / DCI 4K / CinemaScope 4K / Vertical 4K
  if (shortSide >= 1400 || longSide >= 2480) return 1440; // 2K QHD (2560x1440) / Ultrawide 2K / Vertical 2K
  if (shortSide >= 1040 || longSide >= 1860) return 1080; // 1080p Full HD / CinemaScope 1080p (e.g. 1920x808)
  if (shortSide >= 700 || longSide >= 1220) return 720;   // 720p HD / CinemaScope 720p (e.g. 1280x538)
  if (shortSide >= 520 || longSide >= 940) return 540;    // 540p qHD
  if (shortSide >= 460 || longSide >= 820) return 480;    // 480p SD / CinemaScope 480p
  if (shortSide >= 340 || longSide >= 600) return 360;    // 360p / CinemaScope 360p
  if (shortSide >= 220 || longSide >= 400) return 240;    // 240p / CinemaScope 240p
  if (shortSide >= 130 || longSide >= 240) return 144;    // 144p
  return shortSide || h;
}

export function formatBadgeQuality({ width = 0, height = 0, qualityTier = 0 } = {}) {
  const tier = Number(qualityTier) || getQualityTier({ width, height });
  if (tier >= 4320) return '8K';
  if (tier >= 2160) return '4K';
  if (tier >= 1440) return '2K';
  if (tier > 0) return `${tier}p`;
  return '';
}

export function formatCodecShort(codecs = '') {
  const c = String(codecs || '').toLowerCase();
  if (!c) return '';
  if (/\b(?:dvh1|dvhe)\b/.test(c)) return 'DV';
  if (/\bav01\b/.test(c)) return 'AV1';
  if (/\b(?:hvc1|hev1|hevc|h265)\b/.test(c)) return 'HEVC';
  if (/\b(?:vp09|vp9)\b/.test(c)) return 'VP9';
  if (/\b(?:avc1|avc3|h264)\b/.test(c)) return 'H.264';
  if (/\bvp0?8\b/.test(c)) return 'VP8';
  return '';
}

export function isHdrVariant(codecs = '', videoRange = '') {
  const vr = String(videoRange || '').toUpperCase();
  if (vr === 'PQ' || vr === 'HLG') return true;
  const c = String(codecs || '').toLowerCase();
  if (/\b(?:dvh1|dvhe)\b/.test(c)) return true;
  if (/vp09\.0[23]\./.test(c)) return true; // VP9 Profile 2/3 (10/12-bit HDR)
  if (/\bav01(?:\.[^.,]+){6}\.(?:16|18)\b/.test(c)) return true; // AV1 CICP PQ (16) / HLG (18)
  if (/(?:hvc1|hev1)\.2\./.test(c)) return true; // HEVC Main 10 profile (commonly 4K HDR)
  return false;
}

export function pickVariantByQualityPref(variants, pref) {
  if (!Array.isArray(variants) || variants.length === 0) return null;
  if (!pref || pref === 'best') return variants[0];
  const targetTier = parseInt(pref, 10);
  if (!Number.isFinite(targetTier) || targetTier <= 0) return variants[0];
  const getTier = (v) => v.qualityTier || getQualityTier({ width: v.width, height: v.height });
  const atOrBelow = variants.find((v) => {
    const t = getTier(v);
    return t > 0 && t <= targetTier;
  });
  return atOrBelow || variants[variants.length - 1];
}

export function formatQualityLabel({ height, width, bandwidth, codecs }) {
  const tier = getQualityTier({ width, height });
  if (tier >= 4320) return '8K (4320p)';
  if (tier >= 2160) return '4K (2160p)';
  if (tier >= 1440) return '2K (1440p)';
  if (tier > 0) return `${tier}p`;
  if (width > 0) {
    return `${width}w`;
  }
  if (codecs && !/(?:avc|hev|hvc|vp0|vp9|av01|mp4v|dvh)/i.test(codecs) && /(?:mp4a|opus|ac-3|ec-3|flac)/i.test(codecs)) {
    return 'Audio Only';
  }
  if (bandwidth > 0) {
    return `${(bandwidth / 1_000_000).toFixed(1)} Mbps`;
  }
  return 'Auto';
}

/**
 * Picks the appropriate default external audio URL for an HLS variant,
 * returning null if the default track is built into the video stream (no URI).
 */
export function selectDefaultHlsAudioUrl(audioTracks) {
  if (!Array.isArray(audioTracks) || audioTracks.length === 0) return null;
  // If the DEFAULT=YES track is muxed inside the video stream (no URI), keep built-in audio
  const defaultTrack = audioTracks.find((t) => t.isDefault);
  if (defaultTrack) {
    return defaultTrack.url || null;
  }
  const autoTrack = audioTracks.find((t) => t.autoselect);
  if (autoTrack) {
    return autoTrack.url || null;
  }
  // If first track has no URI (built-in), keep it
  if (!audioTracks[0].url) return null;
  return audioTracks.find((t) => t.url)?.url || null;
}

export function parseHlsPlaylist(text, baseUrl = '') {
  if (!text || typeof text !== 'string') {
    throw new Error('Empty HLS playlist');
  }

  const lines = text.replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n');
  const trimmedLines = lines.map((l) => l.trim()).filter(Boolean);

  if (!trimmedLines.length) {
    throw new Error('Not a valid #EXTM3U HLS playlist');
  }
  trimmedLines[0] = trimmedLines[0].replace(/^\uFEFF/, '');
  if (!trimmedLines[0].startsWith('#EXTM3U')) {
    throw new Error('Not a valid #EXTM3U HLS playlist');
  }

  const isMaster =
    trimmedLines.some((l) => l.startsWith('#EXT-X-STREAM-INF:') || l.startsWith('#EXT-X-MEDIA:')) &&
    !trimmedLines.some((l) => l.startsWith('#EXTINF:'));

  if (isMaster) {
    return parseMasterPlaylist(trimmedLines, baseUrl);
  }
  return parseMediaPlaylist(trimmedLines, baseUrl);
}

function parseMasterPlaylist(lines, baseUrl) {
  const audioGroups = new Map();
  const subtitleGroups = new Map();
  const variants = [];
  let hasDrm = false;

  // PASS 1: Collect all #EXT-X-SESSION-KEY and #EXT-X-MEDIA groups first
  // (RFC 8216 allows #EXT-X-MEDIA to appear after #EXT-X-STREAM-INF)
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];

    if (line.startsWith('#EXT-X-SESSION-KEY:')) {
      const attrs = parseAttributeList(line.slice('#EXT-X-SESSION-KEY:'.length));
      if (isDrmKey(attrs.METHOD, attrs.KEYFORMAT)) hasDrm = true;
      continue;
    }

    if (line.startsWith('#EXT-X-MEDIA:')) {
      const attrs = parseAttributeList(line.slice('#EXT-X-MEDIA:'.length));
      const type = (attrs.TYPE || '').toUpperCase();
      const groupId = attrs['GROUP-ID'] || 'default';
      const entry = {
        type,
        groupId,
        name: attrs.NAME || attrs.LANGUAGE || 'Default',
        language: attrs.LANGUAGE || '',
        isDefault: attrs.DEFAULT === 'YES',
        autoselect: attrs.AUTOSELECT === 'YES',
        channels: attrs.CHANNELS || '',
        url: attrs.URI ? resolveUrl(attrs.URI, baseUrl) : '',
        builtIn: !attrs.URI,
      };

      if (type === 'AUDIO') {
        if (!audioGroups.has(groupId)) audioGroups.set(groupId, []);
        audioGroups.get(groupId).push(entry);
      } else if (type === 'SUBTITLES') {
        if (!subtitleGroups.has(groupId)) subtitleGroups.set(groupId, []);
        subtitleGroups.get(groupId).push(entry);
      }
    }
  }

  // PASS 2: Parse #EXT-X-STREAM-INF variants and bind complete audio groups
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line.startsWith('#EXT-X-STREAM-INF:')) continue;

    const attrs = parseAttributeList(line.slice('#EXT-X-STREAM-INF:'.length));
    let uriLine = '';
    for (let j = i + 1; j < lines.length; j++) {
      if (!lines[j].startsWith('#')) {
        uriLine = lines[j];
        i = j;
        break;
      }
    }
    if (!uriLine) continue;

    const url = resolveUrl(uriLine, baseUrl);
    const { width, height } = parseResolution(attrs.RESOLUTION);
    const qualityTier = getQualityTier({ width, height });
    const bandwidth = parseInt(attrs.BANDWIDTH || attrs['AVERAGE-BANDWIDTH'] || '0', 10) || 0;
    const frameRate = parseFloat(attrs['FRAME-RATE'] || '0') || 0;
    const codecs = attrs.CODECS || '';
    const videoRange = attrs['VIDEO-RANGE'] || '';
    const codecLabel = formatCodecShort(codecs);
    const isHdr = isHdrVariant(codecs, videoRange);
    const audioGroupId = attrs.AUDIO || '';
    const audioTracks = audioGroupId ? (audioGroups.get(audioGroupId) || []) : [];
    const defaultAudioUrl = selectDefaultHlsAudioUrl(audioTracks);

    variants.push({
      id: `hls_v_${variants.length}`,
      url,
      width,
      height,
      qualityTier,
      resolution: width && height ? `${width}x${height}` : '',
      bandwidth,
      frameRate,
      codecs,
      codecLabel,
      isHdr,
      audioGroupId,
      audioTracks,
      defaultAudioUrl,
      hasExternalAudio: Boolean(defaultAudioUrl),
      label: formatQualityLabel({ height, width, bandwidth, codecs }),
    });
  }

  // Deduplicate by resolved URL while keeping highest metadata variant
  const deduped = [];
  const seen = new Set();
  for (const v of variants) {
    if (seen.has(v.url)) continue;
    seen.add(v.url);
    deduped.push(v);
  }

  deduped.sort((a, b) => {
    if ((b.qualityTier || 0) !== (a.qualityTier || 0)) return (b.qualityTier || 0) - (a.qualityTier || 0);
    const areaA = (a.width || 0) * (a.height || 0);
    const areaB = (b.width || 0) * (b.height || 0);
    if (areaB !== areaA) return areaB - areaA;
    if (b.height !== a.height) return b.height - a.height;
    if ((b.frameRate || 0) !== (a.frameRate || 0)) return (b.frameRate || 0) - (a.frameRate || 0);
    return b.bandwidth - a.bandwidth;
  });

  // Collect audio tracks across groups (including built-in default tracks so UI can show them accurately)
  const allAudioTracks = [];
  for (const tracks of audioGroups.values()) {
    for (const t of tracks) {
      allAudioTracks.push(t);
    }
  }

  return {
    type: 'master',
    baseUrl,
    variants: deduped,
    audioGroups: Object.fromEntries(audioGroups),
    audioTracks: allAudioTracks,
    subtitleGroups: Object.fromEntries(subtitleGroups),
    hasDrm,
  };
}

function parseMediaPlaylist(lines, baseUrl) {
  let targetDuration = 6;
  let mediaSequence = 0;
  let hasMediaSequence = false;
  let playlistType = '';
  let hasEndList = false;
  let hasDrm = false;
  let hasAes128 = false;
  let currentKey = null;
  let currentMap = null;
  let pendingDuration = 0;
  let pendingByteRange = null;
  let lastByteRange = null;
  let discontinuityNext = false;
  let hasAnyMap = false;

  const segments = [];
  let seqIndex = 0;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];

    if (line.startsWith('#EXT-X-TARGETDURATION:')) {
      targetDuration = parseFloat(line.slice('#EXT-X-TARGETDURATION:'.length)) || 6;
      continue;
    }

    if (line.startsWith('#EXT-X-MEDIA-SEQUENCE:')) {
      mediaSequence = parseInt(line.slice('#EXT-X-MEDIA-SEQUENCE:'.length), 10) || 0;
      hasMediaSequence = true;
      continue;
    }

    if (line.startsWith('#EXT-X-PLAYLIST-TYPE:')) {
      playlistType = line.slice('#EXT-X-PLAYLIST-TYPE:'.length).trim().toUpperCase();
      continue;
    }

    if (line === '#EXT-X-ENDLIST') {
      hasEndList = true;
      continue;
    }

    if (line === '#EXT-X-DISCONTINUITY') {
      discontinuityNext = true;
      continue;
    }

    if (line.startsWith('#EXT-X-KEY:')) {
      const attrs = parseAttributeList(line.slice('#EXT-X-KEY:'.length));
      const method = (attrs.METHOD || 'NONE').toUpperCase();
      if (method === 'NONE') {
        currentKey = null;
      } else if (isDrmKey(method, attrs.KEYFORMAT)) {
        hasDrm = true;
        currentKey = {
          method,
          uri: attrs.URI ? resolveUrl(attrs.URI, baseUrl) : '',
          iv: attrs.IV || null,
          keyFormat: attrs.KEYFORMAT || '',
          drm: true,
        };
      } else if (method === 'AES-128') {
        hasAes128 = true;
        currentKey = {
          method: 'AES-128',
          uri: attrs.URI ? resolveUrl(attrs.URI, baseUrl) : '',
          iv: attrs.IV || null,
          keyFormat: attrs.KEYFORMAT || '',
          drm: false,
        };
      }
      continue;
    }

    if (line.startsWith('#EXT-X-MAP:')) {
      const attrs = parseAttributeList(line.slice('#EXT-X-MAP:'.length));
      if (attrs.URI) {
        hasAnyMap = true;
        currentMap = {
          url: resolveUrl(attrs.URI, baseUrl),
          byteRange: attrs.BYTERANGE ? parseByteRange(attrs.BYTERANGE, null) : null,
          // RFC 8216: #EXT-X-MAP is encrypted with active AES-128 key if present
          key: currentKey ? { ...currentKey } : null,
          mapSequence: mediaSequence + seqIndex,
        };
      }
      continue;
    }

    if (line.startsWith('#EXT-X-BYTERANGE:')) {
      pendingByteRange = parseByteRange(line.slice('#EXT-X-BYTERANGE:'.length), lastByteRange);
      continue;
    }

    if (line.startsWith('#EXTINF:')) {
      const val = line.slice('#EXTINF:'.length);
      pendingDuration = parseFloat(val.split(',')[0]) || 0;
      continue;
    }

    if (line.startsWith('#')) {
      continue;
    }

    const url = resolveUrl(line, baseUrl);
    const sequence = mediaSequence + seqIndex;
    const byteRange = pendingByteRange;
    lastByteRange = byteRange || null;

    segments.push({
      index: seqIndex,
      sequence,
      url,
      duration: pendingDuration,
      byteRange,
      key: currentKey,
      map: currentMap,
      discontinuity: discontinuityNext,
    });

    seqIndex++;
    pendingDuration = 0;
    pendingByteRange = null;
    discontinuityNext = false;
  }

  const totalDuration = segments.reduce((sum, s) => sum + (s.duration || 0), 0);
  const isLive = !hasEndList && playlistType !== 'VOD';
  const container = guessContainer(segments, hasAnyMap);

  return {
    type: 'media',
    baseUrl,
    targetDuration,
    mediaSequence,
    hasMediaSequence,
    playlistType,
    isLive,
    hasEndList,
    hasDrm,
    hasAes128,
    container,
    totalDuration,
    segments,
  };
}
