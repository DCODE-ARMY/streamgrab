/**
 * Zero-dependency MPEG-DASH (.mpd) manifest parser.
 *
 *  - Single-file SegmentBase/BaseURL tracks are marked as such so the downloader can stream them.
 *  - <Role> is honoured: Role=main wins over commentary/description/alternate audio.
 *  - Segments are merged across all <Period> elements.
 *  - A SegmentList <Initialization> without sourceURL refers to the representation's base URL.
 */

import {
  resolveUrl,
  formatQualityLabel,
  getQualityTier,
  formatCodecShort,
  isHdrVariant,
} from './hlsParser.js';

const DRM_SCHEME_MAP = {
  'urn:uuid:edef8ba9-79d6-4ace-a3c8-27dcd51d21ed': 'Widevine',
  'urn:uuid:9a04f079-9840-4286-ab92-e65be0885f95': 'PlayReady',
  'urn:uuid:94ce86fb-07ff-4f43-adb8-93d2fa968ca2': 'FairPlay',
  'urn:uuid:1077efec-c0b2-4d02-ace3-3c1e52e2fb4b': 'CENC Common',
};

function decodeXmlEntities(str) {
  if (!str) return '';
  return str
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, n) => {
      const c = parseInt(n, 10);
      return c > 0 && c <= 0x10ffff ? String.fromCodePoint(c) : '';
    })
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => {
      const c = parseInt(h, 16);
      return c > 0 && c <= 0x10ffff ? String.fromCodePoint(c) : '';
    });
}

export function parseXml(xml) {
  const cleaned = xml
    .replace(/^\uFEFF/, '')
    .replace(/<\?[\s\S]*?\?>/g, '')
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, (_, c) =>
      c.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    );

  const root = { tag: '#root', attrs: {}, children: [], text: '' };
  const stack = [root];
  const tagRe = /<(\/?)([a-zA-Z0-9_:-]+)([^>]*?)(\/?)>/g;

  let lastIndex = 0;
  let match;
  while ((match = tagRe.exec(cleaned)) !== null) {
    const [full, isClose, rawTag, rawAttrs, isSelfClosing] = match;
    const textChunk = cleaned.slice(lastIndex, match.index);
    if (textChunk.trim()) {
      stack[stack.length - 1].text += decodeXmlEntities(textChunk.trim());
    }
    lastIndex = match.index + full.length;

    const tag = rawTag.includes(':') ? rawTag.split(':').pop() : rawTag;

    if (isClose) {
      for (let k = stack.length - 1; k >= 1; k--) {
        if (stack[k].tag === tag) {
          stack.length = k;
          break;
        }
      }
      continue;
    }

    const attrs = {};
    const attrRe = /([a-zA-Z0-9_:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
    let am;
    while ((am = attrRe.exec(rawAttrs)) !== null) {
      attrs[am[1]] = decodeXmlEntities(am[2] !== undefined ? am[2] : am[3]);
    }

    const node = { tag, attrs, children: [], text: '' };
    stack[stack.length - 1].children.push(node);

    if (!isSelfClosing) {
      stack.push(node);
    }
  }

  return root.children[0] || null;
}

function findChildren(node, tag) {
  if (!node || !node.children) return [];
  return node.children.filter((c) => c.tag === tag);
}

function findChild(node, tag) {
  if (!node || !node.children) return null;
  return node.children.find((c) => c.tag === tag) || null;
}

export function parseIsoDuration(iso) {
  if (!iso || typeof iso !== 'string') return 0;
  const m = iso.trim().match(
    /^P(?:(\d+(?:\.\d+)?)Y)?(?:(\d+(?:\.\d+)?)M)?(?:(\d+(?:\.\d+)?)D)?(?:T(?:(\d+(?:\.\d+)?)H)?(?:(\d+(?:\.\d+)?)M)?(?:(\d+(?:\.\d+)?)S)?)?$/i
  );
  if (!m) return 0;
  const days = parseFloat(m[3] || '0');
  const hours = parseFloat(m[4] || '0');
  const minutes = parseFloat(m[5] || '0');
  const seconds = parseFloat(m[6] || '0');
  return days * 86400 + hours * 3600 + minutes * 60 + seconds;
}

export function formatDashTemplate(template, vars) {
  if (!template) return '';
  return template.replace(/\$(RepresentationID|Number|Time|Bandwidth)?(?:%0(\d+)d)?\$/g, (full, name, padWidth) => {
    if (!name) return '$';
    const val = vars[name];
    if (val === undefined || val === null) return full;
    let str = String(val);
    if (padWidth) {
      str = str.padStart(parseInt(padWidth, 10), '0');
    }
    return str;
  });
}

function resolveBaseUrl(node, parentBase) {
  const baseEl = findChild(node, 'BaseURL');
  if (baseEl && baseEl.text) {
    return resolveUrl(baseEl.text.trim(), parentBase);
  }
  return parentBase;
}

function detectDrmSystems(nodes) {
  const systems = new Set();
  for (const node of nodes) {
    for (const cp of findChildren(node, 'ContentProtection')) {
      const scheme = (cp.attrs.schemeIdUri || '').toLowerCase();
      if (DRM_SCHEME_MAP[scheme]) {
        systems.add(DRM_SCHEME_MAP[scheme]);
      } else if (scheme.includes('mp4protection')) {
        const val = (cp.attrs.value || '').toLowerCase();
        if (val === 'cenc' || val === 'cbcs' || val === 'cbc1' || val === 'cens') {
          systems.add(`CENC (${val})`);
        }
      } else if (scheme.startsWith('urn:uuid:')) {
        systems.add('DRM');
      }
    }
  }
  return Array.from(systems);
}

function getRoles(node) {
  return findChildren(node, 'Role').map((r) => (r.attrs.value || '').toLowerCase()).filter(Boolean);
}

function parseFrameRate(raw) {
  if (!raw) return 0;
  const s = String(raw).trim();
  if (s.includes('/')) {
    const [num, den] = s.split('/').map((n) => parseFloat(n));
    if (Number.isFinite(num) && Number.isFinite(den) && den > 0) return num / den;
    return 0;
  }
  const n = parseFloat(s);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

function detectDashHdr(nodes, codecs) {
  if (isHdrVariant(codecs, '')) return true;
  for (const node of nodes) {
    for (const tag of ['EssentialProperty', 'SupplementalProperty']) {
      for (const prop of findChildren(node, tag)) {
        const scheme = (prop.attrs.schemeIdUri || '').toLowerCase();
        const val = String(prop.attrs.value || '').trim();
        // CICP TransferCharacteristics: 16 = PQ (HDR10), 18 = HLG
        if (scheme.includes('transfercharacteristics') && (val === '16' || val === '18')) {
          return true;
        }
      }
    }
  }
  return false;
}

function audioRoleScore(roles) {
  if (!roles || roles.length === 0) return 50;
  if (roles.includes('main')) return 100;
  if (roles.includes('commentary') || roles.includes('description') || roles.includes('dub') || roles.includes('alternate')) {
    return 10;
  }
  return 40;
}

function mergeSegmentTemplates(parentTmpl, childTmpl) {
  if (!parentTmpl && !childTmpl) return null;
  if (!parentTmpl) return childTmpl;
  if (!childTmpl) return parentTmpl;
  return {
    tag: 'SegmentTemplate',
    attrs: { ...parentTmpl.attrs, ...childTmpl.attrs },
    children: childTmpl.children.length ? childTmpl.children : parentTmpl.children,
    text: '',
  };
}

function parseRangeAttr(rangeStr) {
  if (!rangeStr) return null;
  const [startStr, endStr] = rangeStr.split('-');
  const start = parseInt(startStr, 10);
  const end = parseInt(endStr, 10);
  if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) return null;
  return { offset: start, length: end - start + 1 };
}

function buildSegmentsForRep({ rep, repBase, periodDuration, template, segmentList, segmentBase, baseUrl, maxSegments = Infinity }) {
  const varsBase = {
    RepresentationID: rep.id,
    Bandwidth: rep.bandwidth,
  };

  // Mode 1: SegmentTemplate
  if (template) {
    const attrs = template.attrs;
    const timescale = parseInt(attrs.timescale || '1', 10) || 1;
    const startNumber = parseInt(attrs.startNumber || '1', 10);
    const initTmpl = attrs.initialization;
    const mediaTmpl = attrs.media;

    const initSegment = initTmpl
      ? { url: resolveUrl(formatDashTemplate(initTmpl, varsBase), repBase), byteRange: null }
      : null;

    const segments = [];
    const timeline = findChild(template, 'SegmentTimeline');

    if (timeline && mediaTmpl) {
      const sNodes = findChildren(timeline, 'S');
      let currentTime = 0;
      let segNum = startNumber;

      for (let idx = 0; idx < sNodes.length; idx++) {
        const s = sNodes[idx];
        if (s.attrs.t !== undefined) {
          currentTime = parseInt(s.attrs.t, 10);
        }
        const d = parseInt(s.attrs.d || '0', 10);
        if (d <= 0) continue;

        let repeat = s.attrs.r !== undefined ? parseInt(s.attrs.r, 10) : 0;
        if (repeat < 0) {
          const nextNode = sNodes[idx + 1];
          const endTime = nextNode && nextNode.attrs.t !== undefined
            ? parseInt(nextNode.attrs.t, 10)
            : Math.round(periodDuration * timescale);
          const remaining = Math.max(0, endTime - currentTime);
          repeat = Math.max(0, Math.ceil(remaining / d) - 1);
          repeat = Math.min(repeat, 20000);
        }

        for (let r = 0; r <= repeat; r++) {
          if (segments.length >= maxSegments) {
            return { initSegment, segments, mode: 'timeline', isSingleFile: false };
          }
          const url = resolveUrl(
            formatDashTemplate(mediaTmpl, { ...varsBase, Number: segNum, Time: currentTime }),
            repBase
          );
          segments.push({
            index: segments.length,
            sequence: segNum,
            url,
            duration: d / timescale,
            byteRange: null,
            key: null,
            map: initSegment,
          });
          currentTime += d;
          segNum++;
        }
      }
      return { initSegment, segments, mode: 'timeline', isSingleFile: false };
    }

    const segDuration = parseInt(attrs.duration || '0', 10);
    if (mediaTmpl && segDuration > 0 && periodDuration > 0) {
      const secPerSeg = segDuration / timescale;
      const count = Math.min(Math.ceil(periodDuration / secPerSeg), 25000, maxSegments);
      for (let i = 0; i < count; i++) {
        const segNum = startNumber + i;
        const url = resolveUrl(
          formatDashTemplate(mediaTmpl, { ...varsBase, Number: segNum, Time: i * segDuration }),
          repBase
        );
        segments.push({
          index: i,
          sequence: segNum,
          url,
          duration: secPerSeg,
          byteRange: null,
          key: null,
          map: initSegment,
        });
      }
      return { initSegment, segments, mode: 'duration', isSingleFile: false };
    }
  }

  // Mode 2: SegmentList
  if (segmentList) {
    const timescale = parseInt(segmentList.attrs.timescale || '1', 10) || 1;
    const duration = parseInt(segmentList.attrs.duration || '0', 10);
    const secPerSeg = duration > 0 ? duration / timescale : 0;

    // When <Initialization range="..."> omits sourceURL, default to repBase
    const initEl = findChild(segmentList, 'Initialization');
    const initSegment = initEl && (initEl.attrs.sourceURL || initEl.attrs.range)
      ? {
          url: initEl.attrs.sourceURL ? resolveUrl(initEl.attrs.sourceURL, repBase) : repBase,
          byteRange: parseRangeAttr(initEl.attrs.range),
        }
      : null;

    const segUrls = findChildren(segmentList, 'SegmentURL');
    const limitedUrls = Number.isFinite(maxSegments) ? segUrls.slice(0, maxSegments) : segUrls;
    const segments = limitedUrls.map((su, idx) => ({
      index: idx,
      sequence: idx,
      url: su.attrs.media ? resolveUrl(su.attrs.media, repBase) : repBase,
      duration: secPerSeg,
      byteRange: parseRangeAttr(su.attrs.mediaRange),
      key: null,
      map: initSegment,
    }));

    return { initSegment, segments, mode: 'list', isSingleFile: false };
  }

  // Mode 3: SegmentBase (single progressive media file at repBase — only if repBase differs from manifest URL)
  if ((segmentBase || (repBase && repBase !== baseUrl)) && repBase) {
    return {
      initSegment: null,
      segments: [
        {
          index: 0,
          sequence: 0,
          url: repBase,
          duration: periodDuration,
          byteRange: null,
          key: null,
          map: null,
        },
      ],
      mode: 'single',
      isSingleFile: true,
    };
  }

  return { initSegment: null, segments: [], mode: 'unknown', isSingleFile: false };
}

function computePeriodDurations(periods, mpdDuration) {
  return periods.map((p, i) => {
    const explicit = parseIsoDuration(p.attrs.duration);
    if (explicit > 0) return explicit;

    const start = parseIsoDuration(p.attrs.start);
    const nextStart = periods[i + 1]?.attrs?.start !== undefined
      ? parseIsoDuration(periods[i + 1].attrs.start)
      : 0;
    if (nextStart > start) return nextStart - start;
    if (i === periods.length - 1 && mpdDuration > start) return mpdDuration - start;
    return periods.length === 1 ? mpdDuration : 0;
  });
}

export function parseDashManifest(xmlText, baseUrl = '', { maxSegments = Infinity } = {}) {
  if (!xmlText || typeof xmlText !== 'string') {
    throw new Error('Empty DASH manifest');
  }

  const mpd = parseXml(xmlText);
  if (!mpd || mpd.tag.toUpperCase() !== 'MPD') {
    throw new Error('Invalid DASH manifest: missing <MPD> root');
  }

  const mpdType = (mpd.attrs.type || 'static').toLowerCase();
  const isLive = mpdType === 'dynamic';
  const mpdDuration = parseIsoDuration(mpd.attrs.mediaPresentationDuration);
  const mpdBase = resolveBaseUrl(mpd, baseUrl);

  const periods = findChildren(mpd, 'Period');
  if (!periods.length) {
    throw new Error('Invalid DASH manifest: no <Period> elements');
  }

  const periodDurations = computePeriodDurations(periods, mpdDuration);
  const totalDuration = mpdDuration || periodDurations.reduce((a, b) => a + b, 0);

  const videoTrackMap = new Map(); // merge key -> track across periods
  const audioTrackMap = new Map();
  const allDrmSystems = new Set();

  for (let pIdx = 0; pIdx < periods.length; pIdx++) {
    const period = periods[pIdx];
    const periodDuration = periodDurations[pIdx];
    const periodBase = resolveBaseUrl(period, mpdBase);
    const periodTemplate = findChild(period, 'SegmentTemplate');

    for (const as of findChildren(period, 'AdaptationSet')) {
      const asBase = resolveBaseUrl(as, periodBase);
      const asTemplate = mergeSegmentTemplates(periodTemplate, findChild(as, 'SegmentTemplate'));
      const asSegmentList = findChild(as, 'SegmentList');
      const asSegmentBase = findChild(as, 'SegmentBase');

      const asContentType = (as.attrs.contentType || '').toLowerCase();
      const asMime = (as.attrs.mimeType || '').toLowerCase();
      const asLang = as.attrs.lang || '';
      const asRoles = getRoles(as);

      for (const rep of findChildren(as, 'Representation')) {
        const repBase = resolveBaseUrl(rep, asBase);
        const mimeType = (rep.attrs.mimeType || asMime || '').toLowerCase();
        const codecs = rep.attrs.codecs || as.attrs.codecs || '';
        const contentType = asContentType ||
          (mimeType.startsWith('video/') ? 'video' :
           mimeType.startsWith('audio/') ? 'audio' :
           /(?:avc|hev|hvc|vp0|vp9|av01)/i.test(codecs) ? 'video' :
           /(?:mp4a|opus|ac-3|ec-3|vorbis)/i.test(codecs) ? 'audio' : 'other');

        if (contentType !== 'video' && contentType !== 'audio') continue;

        const drmSystems = detectDrmSystems([as, rep]);
        for (const s of drmSystems) allDrmSystems.add(s);

        const width = parseInt(rep.attrs.width || as.attrs.width || '0', 10) || 0;
        const height = parseInt(rep.attrs.height || as.attrs.height || '0', 10) || 0;
        const qualityTier = contentType === 'video' ? getQualityTier({ width, height }) : 0;
        const bandwidth = parseInt(rep.attrs.bandwidth || '0', 10) || 0;
        const frameRate = parseFrameRate(rep.attrs.frameRate || as.attrs.frameRate || '');
        const codecLabel = contentType === 'video' ? formatCodecShort(codecs) : '';
        const isHdr = contentType === 'video' ? detectDashHdr([as, rep], codecs) : false;
        const repRoles = [...asRoles, ...getRoles(rep)];
        const id = rep.attrs.id || `${contentType}_${height || bandwidth}_${pIdx}`;

        const repTemplate = mergeSegmentTemplates(asTemplate, findChild(rep, 'SegmentTemplate'));
        const repSegList = findChild(rep, 'SegmentList') || asSegmentList;
        const repSegBase = findChild(rep, 'SegmentBase') || asSegmentBase;

        const built = buildSegmentsForRep({
          rep: { id, bandwidth },
          repBase,
          periodDuration,
          template: repTemplate,
          segmentList: repSegList,
          segmentBase: repSegBase,
          baseUrl,
          maxSegments,
        });

        const container = mimeType.includes('webm') ? 'webm' : 'fmp4';

        // Match cross-period tracks by (id + codecs + container) first, and NEVER merge
        // two different representations within the SAME period
        const map = contentType === 'video' ? videoTrackMap : audioTrackMap;
        let mergeKey = `${pIdx}:${contentType}:${id}:${codecs}:${bandwidth}`;
        let existing = null;

        if (periods.length > 1 && pIdx > 0) {
          // 1. Prefer exact ID + container match from an earlier period
          for (const [k, cand] of map.entries()) {
            if (cand.lastPeriodIdx < pIdx && cand.id === id && cand.container === container) {
              mergeKey = k;
              existing = cand;
              break;
            }
          }
          // 2. Otherwise match by resolution + codecs + container (video) or lang + roles + codecs (audio) from an earlier period
          if (!existing) {
            for (const [k, cand] of map.entries()) {
              if (cand.lastPeriodIdx >= pIdx || cand.container !== container) continue;
              if (contentType === 'video' && cand.height === height && cand.codecs === codecs) {
                mergeKey = k;
                existing = cand;
                break;
              }
              if (
                contentType === 'audio' &&
                cand.language === asLang &&
                cand.codecs === codecs &&
                cand.roles.join(',') === repRoles.join(',')
              ) {
                mergeKey = k;
                existing = cand;
                break;
              }
            }
          }
        }

        if (existing) {
          existing.lastPeriodIdx = pIdx;
          const offset = existing.segments.length;
          for (const seg of built.segments) {
            existing.segments.push({ ...seg, index: offset + seg.index });
          }
          if (built.segments.length > 0 && existing.segments.length > 1) {
            existing.isSingleFile = false;
          }
          if (drmSystems.length > 0) existing.hasDrm = true;
        } else {
          const roleTag = repRoles.includes('commentary') ? ' (Commentary)' :
            repRoles.includes('description') ? ' (Audio Desc)' : '';
          map.set(mergeKey, {
            id,
            lastPeriodIdx: pIdx,
            contentType,
            mimeType: mimeType || (contentType === 'video' ? 'video/mp4' : 'audio/mp4'),
            codecs,
            codecLabel,
            isHdr,
            container,
            width,
            height,
            qualityTier,
            resolution: width && height ? `${width}x${height}` : '',
            bandwidth,
            frameRate,
            language: asLang,
            roles: repRoles,
            roleScore: audioRoleScore(repRoles),
            label: contentType === 'video'
              ? formatQualityLabel({ height, width, bandwidth, codecs })
              : `${asLang ? asLang.toUpperCase() + ' · ' : ''}${Math.round(bandwidth / 1000) || '?'} kbps${roleTag}`,
            initSegment: built.initSegment,
            segments: built.segments,
            mode: built.mode,
            isSingleFile: built.isSingleFile,
            hasDrm: drmSystems.length > 0,
          });
        }
      }
    }
  }

  const videoTracks = Array.from(videoTrackMap.values()).sort((a, b) => {
    if ((b.qualityTier || 0) !== (a.qualityTier || 0)) return (b.qualityTier || 0) - (a.qualityTier || 0);
    const areaA = (a.width || 0) * (a.height || 0);
    const areaB = (b.width || 0) * (b.height || 0);
    if (areaB !== areaA) return areaB - areaA;
    if (b.height !== a.height) return b.height - a.height;
    if ((b.frameRate || 0) !== (a.frameRate || 0)) return (b.frameRate || 0) - (a.frameRate || 0);
    return b.bandwidth - a.bandwidth;
  });

  // Prefer Role=main over commentary/description, then highest bandwidth
  const audioTracks = Array.from(audioTrackMap.values()).sort((a, b) => {
    if (b.roleScore !== a.roleScore) return b.roleScore - a.roleScore;
    return b.bandwidth - a.bandwidth;
  });

  return {
    type: 'dash',
    baseUrl,
    isLive,
    totalDuration,
    periodCount: periods.length,
    videoTracks,
    audioTracks,
    hasDrm: allDrmSystems.size > 0,
    drmSystems: Array.from(allDrmSystems),
  };
}
