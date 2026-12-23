/**
 * Video title extraction and filename sanitization that is safe for the OS and chrome.downloads,
 * which rejects '~' and invisible Unicode format characters (such as the ZWJ in emoji).
 */

const RESERVED_WINDOWS_NAMES = new Set([
  'CON', 'PRN', 'AUX', 'NUL',
  'COM1', 'COM2', 'COM3', 'COM4', 'COM5', 'COM6', 'COM7', 'COM8', 'COM9',
  'LPT1', 'LPT2', 'LPT3', 'LPT4', 'LPT5', 'LPT6', 'LPT7', 'LPT8', 'LPT9',
]);

const GENERIC_TITLES = new Set([
  'video', 'player', 'embed', 'embedded', 'iframe', 'watch', 'stream',
  'live', 'home', 'index', 'untitled', 'loading', 'play', 'media',
  'jw player', 'video.js', 'hls.js', 'shaka player', 'plyr',
]);

const TRAILING_SITE_PATTERNS = [
  /\s*[-–—|•·:]\s*(?:YouTube|Vimeo|Twitch|Dailymotion|Rumble|Bilibili|TikTok|Instagram|Facebook|Twitter|X|Reddit|Vimeo\s+Video|Streamable|Kick|Odysee|PeerTube)\s*$/i,
  /\s*[-–—|•·]\s*(?:Watch\s+Online(?:\s+Free)?|Free\s+Streaming|HD\s+Video|Full\s+Video|Online\s+Video\s+Player)\s*$/i,
];

const MEDIA_EXT_REGEX = /\.(?:mp4|m4v|webm|mkv|mov|avi|flv|ts|m2ts|m3u8|mpd|mp3|m4a|aac|ogg|wav)$/i;

function safeFromCodePoint(code) {
  if (!Number.isInteger(code) || code <= 0 || code > 0x10ffff) return '';
  if (code >= 0xd800 && code <= 0xdfff) return ''; // UTF-16 surrogates
  try {
    return String.fromCodePoint(code);
  } catch {
    return '';
  }
}

export function decodeHtmlEntities(str) {
  if (!str) return '';
  return String(str)
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&nbsp;/gi, ' ')
    .replace(/&#(\d+);/g, (_, num) => safeFromCodePoint(parseInt(num, 10)))
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => safeFromCodePoint(parseInt(hex, 16)));
}

export function cleanRawTitle(raw) {
  if (!raw || typeof raw !== 'string') return '';
  let text = decodeHtmlEntities(raw)
    .replace(/\p{Cf}/gu, '') // Strip invisible Unicode format chars (ZWJ, LRM, BOM, etc.)
    .replace(/[\r\n\t]+/g, ' ')
    .trim();

  // Strip leading notification badges like "(3) ", "[12] ", "• "
  text = text.replace(/^(?:\(\d+\+?\)|\[\d+\+?\]|[•●🔴▶►])\s*/u, '');

  // Strip trailing common site branding conservatively (up to 2 passes)
  for (let pass = 0; pass < 2; pass++) {
    let changed = false;
    for (const re of TRAILING_SITE_PATTERNS) {
      const stripped = text.replace(re, '').trim();
      if (stripped && stripped.length >= 3 && stripped !== text) {
        text = stripped;
        changed = true;
      }
    }
    if (!changed) break;
  }

  // Strip trailing media file extension if present
  text = text.replace(MEDIA_EXT_REGEX, '').trim();

  // Collapse extra whitespace
  text = text.replace(/\s{2,}/g, ' ').trim();
  return text;
}

export function isGenericTitle(title) {
  if (!title) return true;
  const normalized = title.trim().toLowerCase();
  if (normalized.length < 2) return true;
  if (GENERIC_TITLES.has(normalized)) return true;
  if (/^(?:index|master|playlist|manifest|videoplayback|chunklist|media|stream)[_\-\d]*$/i.test(normalized)) {
    return true;
  }
  return false;
}

const comparableTitle = (t) => cleanRawTitle(t).toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');

/**
 * Single-page sites often leave og:/JSON-LD tags from the first page in place. After an in-page
 * navigation, only trust those that agree with the live document title.
 */
export function dropStaleMetadata(candidates = {}) {
  const live = comparableTitle(candidates.documentTitle || candidates.tabTitle || '');
  const agrees = (t) => {
    const c = comparableTitle(t);
    return Boolean(c && live && (live.includes(c) || c.includes(live)));
  };
  const out = { ...candidates };
  for (const key of ['jsonLdTitle', 'ogTitle', 'twitterTitle']) {
    if (out[key] && !agrees(out[key])) out[key] = '';
  }
  return out;
}

export function extractBestTitle(candidates = {}) {
  const ordered = [
    candidates.jsonLdTitle,
    candidates.playerTitle,
    candidates.ogTitle,
    candidates.twitterTitle,
    candidates.h1Title,
    candidates.documentTitle,
    candidates.tabTitle,
    candidates.urlFilename,
  ];

  let fallbackCandidate = '';
  for (const raw of ordered) {
    const cleaned = cleanRawTitle(raw);
    if (!cleaned) continue;
    if (!fallbackCandidate) fallbackCandidate = cleaned;
    if (!isGenericTitle(cleaned)) {
      return sanitizeFilename(cleaned);
    }
  }

  return sanitizeFilename(fallbackCandidate || 'video');
}

export function sanitizeFilename(raw, fallback = 'video', maxLength = 130) {
  let name = cleanRawTitle(raw);

  // Strip Windows/POSIX forbidden characters, '~' (rejected by chrome.downloads), and control/format chars
  name = name
    .replace(/[<>:"/\\|?*~\x00-\x1f\x7f-\x9f]/g, ' ')
    .replace(/\p{Cf}/gu, '')
    .replace(/\s{2,}/g, ' ')
    .replace(/^[\s._-]+|[\s.]+$/g, '');

  if (!name) {
    name = fallback;
  }

  if (name.length > maxLength) {
    const cut = name.slice(0, maxLength);
    const lastSpace = cut.lastIndexOf(' ');
    name = (lastSpace > maxLength * 0.65 ? cut.slice(0, lastSpace) : cut).replace(/[\s.]+$/g, '');
  }

  if (RESERVED_WINDOWS_NAMES.has(name.toUpperCase())) {
    name = `${name}_video`;
  }

  return name || fallback;
}

export function sanitizeSubfolder(folder) {
  if (!folder || typeof folder !== 'string') return '';
  return folder
    .split(/[\\/]+/)
    .map((part) =>
      part
        .replace(/[<>:"/\\|?*~\x00-\x1f\x7f-\x9f]/g, '')
        .replace(/\p{Cf}/gu, '')
        .replace(/^\.+|\.+$/g, '')
        .trim()
    )
    .filter((part) => part && part !== '.' && part !== '..' && !RESERVED_WINDOWS_NAMES.has(part.toUpperCase()))
    .join('/');
}

export function buildOutputFilename({ title, ext = 'mp4', subfolder = '' }) {
  const cleanExt = String(ext || 'mp4').replace(/^\.+/, '').toLowerCase().replace(/[^a-z0-9]/g, '') || 'mp4';
  const cleanTitle = sanitizeFilename(title, 'video');
  const cleanFolder = sanitizeSubfolder(subfolder);
  const file = `${cleanTitle}.${cleanExt}`;
  return cleanFolder ? `${cleanFolder}/${file}` : file;
}

export function extractFilenameFromUrl(url) {
  try {
    const u = new URL(url);
    const seg = decodeURIComponent(u.pathname.split('/').filter(Boolean).pop() || '');
    return cleanRawTitle(seg);
  } catch {
    return '';
  }
}
