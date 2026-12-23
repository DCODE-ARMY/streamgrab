/**
 * Network media classification, URL deduplication and stream scoring.
 */

const IGNORE_URL_PATTERNS = [
  /doubleclick\.net/i,
  /googlesyndication\.com/i,
  /google-analytics\.com/i,
  /googletagmanager\.com/i,
  /facebook\.com\/tr\b/i,
  /\.vtt(?:\?|$)/i,
  /\.srt(?:\?|$)/i,
  /\.jpg(?:\?|$)|\.jpeg(?:\?|$)|\.png(?:\?|$)|\.gif(?:\?|$)|\.webp(?:\?|$)|\.svg(?:\?|$)/i,
  /\.css(?:\?|$)|\.woff2?(?:\?|$)|\.ttf(?:\?|$)|\.ico(?:\?|$)/i,
];

const SEGMENT_PATH_RE = /\.(?:ts|m4s|cmfv|cmfa|f4f)$/i;
const MP4_FRAGMENT_PATH_RE = /(?:^|[/_\-.])(?:seg(?:ment)?|chunk|frag(?:ment)?|part|init)[_\-]?\d+\.(?:mp4|m4v|m4a|webm)$/i;
const MP4_FRAGMENT_QUERY_RE = /[?&](?:bytestart|byteend|sq|range)=\d+/i;
const HLS_PATH_RE = /\.m3u8?$|\/m3u8(?:\/|$)/i;
const HLS_QUERY_RE = /[?&]format=m3u8(?:&|$)/i;
const DASH_PATH_RE = /\.mpd$/i;
const DASH_QUERY_RE = /[?&]format=mpd(?:&|$)/i;
const DIRECT_VIDEO_PATH_RE = /\.(?:mp4|webm|m4v|mov|mkv|ogv|flv)$/i;
const AUDIO_PATH_RE = /\.(?:mp3|m4a|aac|ogg|oga|opus|wav|flac)$/i;
const GENERIC_BINARY_MIMES = new Set(['', 'application/octet-stream', 'binary/octet-stream', 'application/binary']);
// Real fMP4 chunks are a few MB; "movie-part2.mp4" at this size is a whole video
const MAX_SEGMENT_BYTES = 40 * 1024 * 1024;

const TRANSIENT_QUERY_KEYS = new Set([
  '_', '_t', 't', 'ts', 'cb', 'cachebuster', 'rand', 'rnd', 'nocache', 'timestamp',
]);

export function parseContentRangeTotal(contentRange) {
  if (!contentRange || typeof contentRange !== 'string') return 0;
  const m = contentRange.match(/\/(\d+)\s*$/);
  return m ? parseInt(m[1], 10) || 0 : 0;
}

export function getHeaderValue(headers, name) {
  if (!Array.isArray(headers)) return '';
  const target = name.toLowerCase();
  for (const h of headers) {
    if (h && typeof h.name === 'string' && h.name.toLowerCase() === target) {
      return h.value || '';
    }
  }
  return '';
}

export function hasHeader(headers, name) {
  if (!Array.isArray(headers)) return false;
  const target = name.toLowerCase();
  return headers.some((h) => h && typeof h.name === 'string' && h.name.toLowerCase() === target);
}

export function normalizeUrlForDedup(rawUrl) {
  try {
    const u = new URL(rawUrl);
    const params = new URLSearchParams(u.search);
    for (const key of Array.from(params.keys())) {
      if (TRANSIENT_QUERY_KEYS.has(key.toLowerCase())) {
        params.delete(key);
      }
    }
    params.sort();
    const qs = params.toString();
    return `${u.origin}${u.pathname}${qs ? '?' + qs : ''}`;
  } catch {
    return rawUrl || '';
  }
}

export function inferDirectExt(url, contentType = '') {
  const ct = contentType.toLowerCase();
  if (ct.includes('webm')) return 'webm';
  if (ct.includes('x-matroska') || ct.includes('mkv')) return 'mkv';
  if (ct.includes('quicktime')) return 'mov';
  if (ct.includes('ogg')) return 'ogv';
  if (ct.includes('mp4') || ct.includes('m4v')) return 'mp4';

  const cleanPath = (url || '').split('?')[0].toLowerCase();
  const m = cleanPath.match(/\.(mp4|webm|m4v|mov|mkv|ogv|flv)$/);
  if (m) return m[1] === 'm4v' ? 'mp4' : m[1];
  return 'mp4';
}

export function classifyNetworkMedia({
  url,
  contentType = '',
  contentLength = 0,
  contentRange = '',
  statusCode = 200,
  resourceType = '',
}) {
  if (!url || !/^https?:/i.test(url)) return null;
  if (statusCode >= 400 || statusCode === 204) return null;

  // Fast gate before 9 ignore regexes & new URL() — skips non-media traffic immediately
  const ct = String(contentType || '').split(';')[0].trim().toLowerCase();
  // A <video>/<audio> element asked for it, but the server did not say what it is
  const isUntypedMediaElement = resourceType === 'media' && GENERIC_BINARY_MIMES.has(ct);
  if (
    !isUntypedMediaElement &&
    !/^video\/|mpegurl|dash\+xml/.test(ct) &&
    !/m3u|mpd|\.(?:ts|m4[sva]|cmf[va]|f4f|mp4|webm|mov|mkv|ogv|flv)\b/i.test(url)
  ) {
    return null;
  }

  if (IGNORE_URL_PATTERNS.some((re) => re.test(url))) return null;

  const rangeTotal = parseContentRangeTotal(contentRange);
  const totalSize = Math.max(rangeTotal, Number(contentLength) || 0);

  // Match file extensions strictly against URL pathname (never query strings like embed?file=x.mp4)
  let pathname = '';
  let search = '';
  try {
    const parsedUrl = new URL(url);
    pathname = parsedUrl.pathname || '';
    search = parsedUrl.search || '';
  } catch {
    return null;
  }

  // 1. HLS manifest
  const isHlsMime =
    ct === 'application/vnd.apple.mpegurl' ||
    ct === 'application/x-mpegurl' ||
    ct === 'audio/mpegurl' ||
    ct === 'audio/x-mpegurl' ||
    ct === 'vnd.apple.mpegurl';

  if (isHlsMime || ((HLS_PATH_RE.test(pathname) || HLS_QUERY_RE.test(search)) && !ct.startsWith('image/') && !ct.startsWith('text/html'))) {
    if (totalSize > 15 * 1024 * 1024) return null;
    return { kind: 'hls', ext: 'mp4', size: totalSize, contentType: ct };
  }

  // 2. DASH manifest
  const isDashMime = ct === 'application/dash+xml';
  if (isDashMime || ((DASH_PATH_RE.test(pathname) || DASH_QUERY_RE.test(search)) && !ct.startsWith('image/') && !ct.startsWith('text/html'))) {
    if (totalSize > 15 * 1024 * 1024) return null;
    return { kind: 'dash', ext: 'mp4', size: totalSize, contentType: ct };
  }

  // 3. Streaming segments (.ts / .m4s / numbered fMP4 chunks / bytestart fragments)
  if (
    SEGMENT_PATH_RE.test(pathname) ||
    ct === 'video/mp2t' ||
    ct === 'video/iso.segment' ||
    (MP4_FRAGMENT_PATH_RE.test(pathname) && totalSize <= MAX_SEGMENT_BYTES) ||
    (DIRECT_VIDEO_PATH_RE.test(pathname) && MP4_FRAGMENT_QUERY_RE.test(search))
  ) {
    return { kind: 'segment', ext: 'ts', size: totalSize, contentType: ct };
  }

  // 4. Direct progressive video file
  const isVideoMime =
    ct.startsWith('video/') &&
    ct !== 'video/mp2t' &&
    ct !== 'video/iso.segment';

  const isDirectPath = DIRECT_VIDEO_PATH_RE.test(pathname);

  if (
    isVideoMime ||
    (isDirectPath && GENERIC_BINARY_MIMES.has(ct)) ||
    (isUntypedMediaElement && !AUDIO_PATH_RE.test(pathname))
  ) {
    if (totalSize > 0 && totalSize < 80 * 1024) {
      return null;
    }
    return {
      kind: 'direct',
      ext: inferDirectExt(url, ct),
      size: totalSize,
      contentType: ct || 'video/mp4',
    };
  }

  return null;
}

export function scoreCandidate(c) {
  let score = 0;

  if (c.kind === 'hls') {
    score += c.isMaster ? 120 : 95;
  } else if (c.kind === 'dash') {
    score += 115;
  } else if (c.kind === 'direct') {
    score += 80;
    if (c.size > 5 * 1024 * 1024) score += 20;
    else if (c.size > 1 * 1024 * 1024) score += 10;
  } else if (c.kind === 'mse') {
    score += 70;
  }

  if (c.isSubVariant) score -= 50;
  if (c.hasDrm) score -= 60;
  if (c.fromPlayingVideo) score += 30;
  const topRes = c.maxQualityTier || c.maxHeight || 0;
  if (topRes >= 2160) score += 25;
  else if (topRes >= 1440) score += 20;
  else if (topRes >= 1080) score += 15;
  else if (topRes >= 720) score += 10;
  if (c.duration > 30) score += 10;
  if (c.source === 'page-intercept' || c.source === 'dom' || c.source === 'network') score += 10;
  // Rank statically recovered script/resource URLs lower than active network/DOM detections
  if (c.source === 'inline-script' || c.source === 'perf-resource' || c.source === 'dom-attr') score -= 20;

  return score;
}

export function formatBytes(bytes) {
  if (!bytes || bytes <= 0) return '';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let val = bytes;
  let u = 0;
  while (val >= 1024 && u < units.length - 1) {
    val /= 1024;
    u++;
  }
  return `${val >= 100 || u === 0 ? val.toFixed(0) : val.toFixed(1)} ${units[u]}`;
}

export function formatDuration(seconds) {
  if (!seconds || !Number.isFinite(seconds) || seconds <= 0) return '';
  const s = Math.round(seconds);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  if (h > 0) {
    return `${h}:${String(m).padStart(2, '0')}:${String(sec).padStart(2, '0')}`;
  }
  return `${m}:${String(sec).padStart(2, '0')}`;
}
