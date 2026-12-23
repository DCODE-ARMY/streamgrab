import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import crypto from 'node:crypto';

import {
  sanitizeFilename,
  extractBestTitle,
  buildOutputFilename,
} from '../src/core/titleCleaner.js';
import {
  parseHlsPlaylist,
  parseAttributeList,
  getQualityTier,
  formatBadgeQuality,
  pickVariantByQualityPref,
} from '../src/core/hlsParser.js';
import { parseDashManifest, parseIsoDuration, formatDashTemplate } from '../src/core/dashParser.js';
import { sequenceToIv, parseHexIv, decryptAes128Cbc } from '../src/core/aesCrypto.js';
import {
  classifyNetworkMedia,
  normalizeUrlForDedup,
  scoreCandidate,
  parseContentRangeTotal,
} from '../src/core/mediaClassifier.js';
import { OrderedTrackWriter, stripFakeTsPrefix } from '../src/core/opfsStore.js';
import { DownloadController } from '../src/core/downloaderEngine.js';
import {
  extractStreamsFromResources,
  extractStreamsFromScriptText,
  extractStreamsFromAttributeValues,
} from '../src/core/pageScanner.js';

// ---------------------------------------------------------------------------
// 1. Title Cleaner Tests
// ---------------------------------------------------------------------------
test('titleCleaner strips notification badges, site suffixes, illegal Windows chars & reserved names', () => {
  assert.equal(
    sanitizeFilename('(3) How to Build a Rocket: Part 1? | Vimeo'),
    'How to Build a Rocket Part 1'
  );
  assert.equal(
    sanitizeFilename('Epic Live Session &amp; Encore - YouTube'),
    'Epic Live Session & Encore'
  );
  assert.equal(sanitizeFilename('CON'), 'CON_video');
  assert.equal(sanitizeFilename('my_clip.mp4'), 'my_clip');
  assert.equal(sanitizeFilename('trailing dots...   '), 'trailing dots');
});

test('extractBestTitle ignores generic player/iframe titles and chooses descriptive title', () => {
  const best = extractBestTitle({
    playerTitle: 'JW Player',
    ogTitle: 'Embed',
    documentTitle: 'Interstellar Docking Scene (4K) - Watch Online Free',
    urlFilename: 'master',
  });
  assert.equal(best, 'Interstellar Docking Scene (4K)');
});

test('buildOutputFilename builds clean subfolder paths safely', () => {
  assert.equal(
    buildOutputFilename({ title: 'My: Video?', ext: '.MP4', subfolder: '../StreamGrab\\Clips/' }),
    'StreamGrab/Clips/My Video.mp4'
  );
  assert.equal(
    buildOutputFilename({ title: 'Clean Video', ext: 'webm', subfolder: '' }),
    'Clean Video.webm'
  );
});

// ---------------------------------------------------------------------------
// 2. HLS Parser Tests
// ---------------------------------------------------------------------------
test('hlsParser parses master playlist with quoted codecs, audio groups, sorting, and relative URLs', () => {
  const master = `#EXTM3U
#EXT-X-VERSION:4
#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud1",NAME="English, Stereo",LANGUAGE="en",DEFAULT=YES,URI="audio/en.m3u8"
#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud1",NAME="Spanish",LANGUAGE="es",DEFAULT=NO,URI="audio/es.m3u8"
#EXT-X-STREAM-INF:BANDWIDTH=1200000,RESOLUTION=854x480,CODECS="avc1.4d401f,mp4a.40.2",AUDIO="aud1"
low/index.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=5400000,RESOLUTION=1920x1080,FRAME-RATE=60.000,CODECS="avc1.64002a,mp4a.40.2",AUDIO="aud1"
https://cdn2.example.com/1080p/index.m3u8?token=abc
#EXT-X-STREAM-INF:BANDWIDTH=2800000,RESOLUTION=1280x720,CODECS="avc1.4d401f,mp4a.40.2",AUDIO="aud1"
mid/index.m3u8
`;

  const parsed = parseHlsPlaylist(master, 'https://edge.example.com/hls/master.m3u8');
  assert.equal(parsed.type, 'master');
  assert.equal(parsed.hasDrm, false);
  assert.equal(parsed.variants.length, 3);
  // Sorted descending by resolution
  assert.equal(parsed.variants[0].height, 1080);
  assert.equal(parsed.variants[0].label, '1080p');
  assert.equal(parsed.variants[0].frameRate, 60);
  assert.equal(parsed.variants[0].url, 'https://cdn2.example.com/1080p/index.m3u8?token=abc');
  assert.equal(parsed.variants[0].audioTracks.length, 2);
  assert.equal(parsed.variants[0].audioTracks[0].name, 'English, Stereo');
  assert.equal(parsed.variants[0].audioTracks[0].url, 'https://edge.example.com/hls/audio/en.m3u8');
  assert.equal(parsed.variants[2].url, 'https://edge.example.com/hls/low/index.m3u8');
});

test('hlsParser parses fMP4 media playlist with #EXT-X-MAP, byte ranges, AES-128, and VOD/LIVE status', () => {
  const media = `#EXTM3U
#EXT-X-VERSION:7
#EXT-X-TARGETDURATION:6
#EXT-X-MEDIA-SEQUENCE:100
#EXT-X-KEY:METHOD=AES-128,URI="keys/k1.key",IV=0x0000000000000000000000000000000A
#EXT-X-MAP:URI="init.mp4",BYTERANGE="720@0"
#EXTINF:6.0,
#EXT-X-BYTERANGE:1000@720
media.mp4
#EXTINF:5.5,
#EXT-X-BYTERANGE:2000
media.mp4
#EXT-X-ENDLIST
`;

  const parsed = parseHlsPlaylist(media, 'https://cdn.example.com/v/list.m3u8');
  assert.equal(parsed.type, 'media');
  assert.equal(parsed.isLive, false);
  assert.equal(parsed.hasAes128, true);
  assert.equal(parsed.hasDrm, false);
  assert.equal(parsed.container, 'fmp4');
  assert.equal(parsed.totalDuration, 11.5);
  assert.equal(parsed.segments.length, 2);
  assert.equal(parsed.segments[0].map.url, 'https://cdn.example.com/v/init.mp4');
  assert.deepEqual(parsed.segments[0].map.byteRange, { length: 720, offset: 0 });
  assert.equal(parsed.segments[0].map.key?.method, 'AES-128');
  assert.deepEqual(parsed.segments[0].byteRange, { length: 1000, offset: 720 });
  // Implicit sequential offset: 720 + 1000 = 1720
  assert.deepEqual(parsed.segments[1].byteRange, { length: 2000, offset: 1720 });
  assert.equal(parsed.segments[0].sequence, 100);
  assert.equal(parsed.segments[1].sequence, 101);
});

test('hlsParser flags SAMPLE-AES / FairPlay as DRM and detects live playlists', () => {
  const liveDrm = `#EXTM3U
#EXT-X-TARGETDURATION:4
#EXT-X-KEY:METHOD=SAMPLE-AES,URI="skd://key",KEYFORMAT="com.apple.streamingkeydelivery"
#EXTINF:4.0,
seg1.ts
`;
  const parsed = parseHlsPlaylist(liveDrm, 'https://example.com/live.m3u8');
  assert.equal(parsed.isLive, true);
  assert.equal(parsed.hasDrm, true);
});

test('parseAttributeList handles escaped/quoted commas cleanly', () => {
  const attrs = parseAttributeList('CODECS="avc1.640028,mp4a.40.2",NAME="Main, Audio",DEFAULT=YES');
  assert.equal(attrs.CODECS, 'avc1.640028,mp4a.40.2');
  assert.equal(attrs.NAME, 'Main, Audio');
  assert.equal(attrs.DEFAULT, 'YES');
});

// ---------------------------------------------------------------------------
// 3. DASH Parser Tests
// ---------------------------------------------------------------------------
test('dashParser parses ISO durations and template formatting', () => {
  assert.equal(parseIsoDuration('PT1H2M3.5S'), 3723.5);
  assert.equal(parseIsoDuration('PT45S'), 45);
  assert.equal(
    formatDashTemplate('seg-$RepresentationID$-$Number%05d$-$$.m4s', { RepresentationID: 'v1080', Number: 42 }),
    'seg-v1080-00042-$.m4s'
  );
});

test('dashParser parses SegmentTimeline + SegmentTemplate + separate Audio/Video tracks', () => {
  const mpd = `<?xml version="1.0" encoding="utf-8"?>
<MPD type="static" mediaPresentationDuration="PT12S">
  <BaseURL>https://dash.example.com/asset/</BaseURL>
  <Period duration="PT12S">
    <AdaptationSet contentType="video" mimeType="video/mp4">
      <SegmentTemplate timescale="1000" initialization="$RepresentationID$/init.m4s" media="$RepresentationID$/chunk_$Time$.m4s">
        <SegmentTimeline>
          <S t="0" d="4000" r="2"/>
        </SegmentTimeline>
      </SegmentTemplate>
      <Representation id="v720" width="1280" height="720" bandwidth="2500000" codecs="avc1.64001f"/>
      <Representation id="v1080" width="1920" height="1080" bandwidth="5000000" codecs="avc1.640028"/>
    </AdaptationSet>
    <AdaptationSet contentType="audio" mimeType="audio/mp4" lang="en">
      <SegmentTemplate timescale="1000" duration="4000" startNumber="1" initialization="aud/init.m4s" media="aud/seg_$Number%03d$.m4s"/>
      <Representation id="a128" bandwidth="128000" codecs="mp4a.40.2"/>
    </AdaptationSet>
  </Period>
</MPD>`;

  const parsed = parseDashManifest(mpd, 'https://dash.example.com/manifest.mpd');
  assert.equal(parsed.hasDrm, false);
  assert.equal(parsed.totalDuration, 12);
  assert.equal(parsed.videoTracks.length, 2);
  assert.equal(parsed.videoTracks[0].id, 'v1080');
  assert.equal(parsed.videoTracks[0].segments.length, 3);
  assert.equal(parsed.videoTracks[0].initSegment.url, 'https://dash.example.com/asset/v1080/init.m4s');
  assert.equal(parsed.videoTracks[0].segments[2].url, 'https://dash.example.com/asset/v1080/chunk_8000.m4s');

  assert.equal(parsed.audioTracks.length, 1);
  assert.equal(parsed.audioTracks[0].segments.length, 3);
  assert.equal(parsed.audioTracks[0].segments[0].url, 'https://dash.example.com/asset/aud/seg_001.m4s');
});

test('dashParser detects Widevine DRM ContentProtection cleanly', () => {
  const drmMpd = `<MPD type="static" mediaPresentationDuration="PT60S">
    <Period>
      <AdaptationSet mimeType="video/mp4">
        <ContentProtection schemeIdUri="urn:uuid:edef8ba9-79d6-4ace-a3c8-27dcd51d21ed"/>
        <Representation id="1" width="1920" height="1080" bandwidth="4000000">
          <BaseURL>https://cdn.example.com/enc.mp4</BaseURL>
        </Representation>
      </AdaptationSet>
    </Period>
  </MPD>`;
  const parsed = parseDashManifest(drmMpd, 'https://cdn.example.com/m.mpd');
  assert.equal(parsed.hasDrm, true);
  assert.ok(parsed.drmSystems.includes('Widevine'));
});

// ---------------------------------------------------------------------------
// 4. AES-128 Crypto Tests
// ---------------------------------------------------------------------------
test('aesCrypto decrypts RFC 8216 AES-128-CBC with sequence IV and explicit hex IV', async () => {
  const key = crypto.randomBytes(16);
  const plaintext = Buffer.from('StreamGrab AES-128 test payload 0123456789ABCDEF');

  // Test 1: media-sequence IV
  const seqIv = sequenceToIv(42);
  assert.equal(seqIv[15], 42);
  assert.equal(seqIv[0], 0);
  const cipher1 = crypto.createCipheriv('aes-128-cbc', key, seqIv);
  const enc1 = Buffer.concat([cipher1.update(plaintext), cipher1.final()]);
  const dec1 = await decryptAes128Cbc(enc1, key, seqIv);
  assert.equal(Buffer.from(dec1).toString('utf8'), plaintext.toString('utf8'));

  // Test 2: explicit hex IV
  const hexIv = parseHexIv('0x00112233445566778899AABBCCDDEEFF');
  const cipher2 = crypto.createCipheriv('aes-128-cbc', key, hexIv);
  const enc2 = Buffer.concat([cipher2.update(plaintext), cipher2.final()]);
  const dec2 = await decryptAes128Cbc(enc2, key, hexIv);
  assert.equal(Buffer.from(dec2).toString('utf8'), plaintext.toString('utf8'));
});

// ---------------------------------------------------------------------------
// 5. Media Classifier & Ranking Tests
// ---------------------------------------------------------------------------
test('mediaClassifier detects extensionless HLS/DASH/MP4 by MIME and parses Content-Range size', () => {
  assert.equal(parseContentRangeTotal('bytes 0-131071/48234496'), 48234496);

  const extlessHls = classifyNetworkMedia({
    url: 'https://cdn.site.com/v1/stream/98123?tok=xyz',
    contentType: 'application/vnd.apple.mpegurl; charset=utf-8',
    statusCode: 200,
  });
  assert.equal(extlessHls?.kind, 'hls');

  const rangedMp4 = classifyNetworkMedia({
    url: 'https://cdn.site.com/media/abc',
    contentType: 'video/mp4',
    contentLength: 65536, // small range slice
    contentRange: 'bytes 0-65535/52428800', // real 50 MB file
    statusCode: 206,
  });
  assert.equal(rangedMp4?.kind, 'direct');
  assert.equal(rangedMp4?.size, 52428800);

  // Tiny tracking clip is ignored
  const tinyClip = classifyNetworkMedia({
    url: 'https://cdn.site.com/pixel.mp4',
    contentType: 'video/mp4',
    contentLength: 12000,
    statusCode: 200,
  });
  assert.equal(tinyClip, null);

  // Individual .ts segment is categorized as segment (not top-level video noise)
  const tsSeg = classifyNetworkMedia({
    url: 'https://cdn.site.com/seg_001.ts',
    contentType: 'video/mp2t',
    contentLength: 400000,
    statusCode: 200,
  });
  assert.equal(tsSeg?.kind, 'segment');

  // Dedup strips transient cache busters but preserves stream IDs
  assert.equal(
    normalizeUrlForDedup('https://cdn.site.com/p.m3u8?id=7&cb=12345'),
    normalizeUrlForDedup('https://cdn.site.com/p.m3u8?cb=99999&id=7')
  );

  // Master HLS outranks direct mp4 and child variant
  const masterScore = scoreCandidate({ kind: 'hls', isMaster: true, maxHeight: 1080 });
  const childScore = scoreCandidate({ kind: 'hls', isMaster: false, isSubVariant: true });
  const directScore = scoreCandidate({ kind: 'direct', size: 10_000_000 });
  assert.ok(masterScore > directScore);
  assert.ok(directScore > childScore);
});

// ---------------------------------------------------------------------------
// 6. OrderedTrackWriter Out-of-Order Flush Test
// ---------------------------------------------------------------------------
test('OrderedTrackWriter flushes out-of-order concurrent chunks in exact sequence order', async () => {
  const writer = new OrderedTrackWriter('test_order', 'video');
  await writer.init();

  await writer.writeIndexed(2, new TextEncoder().encode('CCC'));
  await writer.writeIndexed(0, new TextEncoder().encode('AAA'));
  await writer.skipIndex(1);
  await writer.writeIndexed(3, new TextEncoder().encode('DDD'));

  const blob = await writer.finalize();
  const text = await blob.text();
  assert.equal(text, 'AAACCCDDD');
});

test('OrderedTrackWriter sliding-window backpressure pauses racing workers until stalled segment flushes', async () => {
  const writer = new OrderedTrackWriter('test_bp', 'video', {
    maxPendingBytes: 10,
    maxWindowGap: 4,
  });
  await writer.init();

  // Segment 0 hasn't arrived yet; segment 1 fills 10-byte pending budget
  await writer.writeIndexed(1, new Uint8Array(10).fill(66));
  assert.equal(writer.pendingBytes, 10);

  let unblocked = false;
  const waiter = writer.waitForWindow(2).then(() => { unblocked = true; });

  // Give microtasks a tick — waiter MUST stay blocked because pendingBytes >= 10
  await new Promise((r) => setTimeout(r, 25));
  assert.equal(unblocked, false);

  // Now stalled segment 0 arrives -> drains both 0 and 1 -> wakes waiter immediately!
  await writer.writeIndexed(0, new Uint8Array(4).fill(65));
  await waiter;
  assert.equal(unblocked, true);
  assert.equal(writer.pendingBytes, 0);
  await writer.finalize();
});

test('stripFakeTsPrefix removes fake PNG/image prefix bytes before 0x47 MPEG-TS sync packets', () => {
  const fakePngHeader = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]);
  const tsPayload = Buffer.alloc(188 * 3, 0x11);
  tsPayload[0] = 0x47;
  tsPayload[188] = 0x47;
  tsPayload[376] = 0x47;

  const disguised = Buffer.concat([fakePngHeader, tsPayload]);
  const stripped = stripFakeTsPrefix(disguised);
  assert.equal(stripped.byteLength, tsPayload.byteLength);
  assert.equal(stripped[0], 0x47);
  assert.equal(stripped[188], 0x47);

  // Clean TS passes through untouched
  const clean = stripFakeTsPrefix(tsPayload);
  assert.equal(clean.byteLength, tsPayload.byteLength);
  assert.equal(clean[0], 0x47);
});

// ---------------------------------------------------------------------------
// 7. Integration Test: Real HTTP Multi-Threaded Encrypted HLS + Retry on 503
// ---------------------------------------------------------------------------
test('DownloadController downloads multi-threaded AES-128 HLS segments with 503 retry in exact order', async () => {
  const aesKey = crypto.randomBytes(16);
  const segPayloads = ['[SEG-0]', '[SEG-1]', '[SEG-2]', '[SEG-3]', '[SEG-4]'];
  let seg2Attempts = 0;

  const encryptSeg = (idx, str) => {
    const iv = sequenceToIv(10 + idx);
    const c = crypto.createCipheriv('aes-128-cbc', aesKey, iv);
    return Buffer.concat([c.update(Buffer.from(str, 'utf8')), c.final()]);
  };

  const server = http.createServer((req, res) => {
    if (req.url === '/master.m3u8') {
      res.writeHead(200, { 'Content-Type': 'application/vnd.apple.mpegurl' });
      res.end(`#EXTM3U
#EXT-X-STREAM-INF:BANDWIDTH=3000000,RESOLUTION=1920x1080
/variant.m3u8
`);
      return;
    }
    if (req.url === '/variant.m3u8') {
      res.writeHead(200, { 'Content-Type': 'application/vnd.apple.mpegurl' });
      res.end(`#EXTM3U
#EXT-X-TARGETDURATION:4
#EXT-X-MEDIA-SEQUENCE:10
#EXT-X-KEY:METHOD=AES-128,URI="/key.bin"
${segPayloads.map((_, i) => `#EXTINF:4.0,\n/seg_${i}.ts`).join('\n')}
#EXT-X-ENDLIST
`);
      return;
    }
    if (req.url === '/key.bin') {
      res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
      res.end(aesKey);
      return;
    }
    const m = req.url?.match(/^\/seg_(\d+)\.ts$/);
    if (m) {
      const idx = parseInt(m[1], 10);
      if (idx === 2 && seg2Attempts++ === 0) {
        // Simulate transient CDN 503 throttling
        res.writeHead(503);
        res.end('Busy');
        return;
      }
      res.writeHead(200, { 'Content-Type': 'video/mp2t' });
      res.end(encryptSeg(idx, segPayloads[idx]));
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    const updates = [];
    const ctrl = new DownloadController('int_hls_1', (u) => updates.push(u));
    // Stub _remuxResult in Node (no browser Web Worker) to inspect exact decrypted assembled bytes
    ctrl._remuxResult = async ({ videoBlob, videoExt }) => ({
      blob: videoBlob,
      ext: videoExt,
      remuxFallback: false,
    });

    const result = await ctrl.runHlsJob({
      variantUrl: `${baseUrl}/master.m3u8`,
      concurrency: 3,
    });

    const assembled = await result.blob.text();
    assert.equal(assembled, segPayloads.join(''));
    assert.equal(seg2Attempts, 2); // Verified retry happened cleanly!
    assert.ok(updates.length > 0);
  } finally {
    server.close();
  }
});

// ---------------------------------------------------------------------------
// 8. Integration Test: Real HTTP DASH Video + Audio Multi-Track Download
// ---------------------------------------------------------------------------
test('DownloadController downloads DASH video + audio tracks concurrently with init segments', async () => {
  const mpdXml = `<?xml version="1.0"?>
<MPD type="static" mediaPresentationDuration="PT6S">
  <Period duration="PT6S">
    <AdaptationSet contentType="video" mimeType="video/mp4">
      <SegmentTemplate timescale="1000" duration="3000" startNumber="1" initialization="/v_init.mp4" media="/v_$Number$.m4s"/>
      <Representation id="v1080" width="1920" height="1080" bandwidth="5000000"/>
    </AdaptationSet>
    <AdaptationSet contentType="audio" mimeType="audio/mp4" lang="en">
      <SegmentTemplate timescale="1000" duration="3000" startNumber="1" initialization="/a_init.mp4" media="/a_$Number$.m4s"/>
      <Representation id="a128" bandwidth="128000"/>
    </AdaptationSet>
  </Period>
</MPD>`;

  const routes = {
    '/manifest.mpd': mpdXml,
    '/v_init.mp4': 'VINIT|',
    '/v_1.m4s': 'V1|',
    '/v_2.m4s': 'V2',
    '/a_init.mp4': 'AINIT|',
    '/a_1.m4s': 'A1|',
    '/a_2.m4s': 'A2',
  };

  const server = http.createServer((req, res) => {
    if (routes[req.url]) {
      res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
      res.end(routes[req.url]);
    } else {
      res.writeHead(404);
      res.end();
    }
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();

  try {
    const ctrl = new DownloadController('int_dash_1', () => {});
    let capturedVideo = '';
    let capturedAudio = '';
    ctrl._remuxResult = async ({ videoBlob, audioBlob }) => {
      capturedVideo = await videoBlob.text();
      capturedAudio = await audioBlob.text();
      return { blob: videoBlob, ext: 'mp4', remuxFallback: false };
    };

    await ctrl.runDashJob({
      manifestUrl: `http://127.0.0.1:${port}/manifest.mpd`,
      concurrency: 4,
    });

    assert.equal(capturedVideo, 'VINIT|V1|V2');
    assert.equal(capturedAudio, 'AINIT|A1|A2');
  } finally {
    server.close();
  }
});

// ---------------------------------------------------------------------------
// 9. Integration Test: Direct Parallel HTTP Range Download
// ---------------------------------------------------------------------------
test('DownloadController downloads direct video using parallel HTTP Range requests', async () => {
  // 5 MB deterministic payload (> 4 MB threshold for parallel Range mode)
  const size = 5 * 1024 * 1024 + 123;
  const payload = Buffer.alloc(size);
  for (let i = 0; i < size; i += 1024) {
    payload[i] = (i / 1024) & 0xff;
  }
  const expectedHash = crypto.createHash('sha256').update(payload).digest('hex');
  let rangeRequestCount = 0;

  const server = http.createServer((req, res) => {
    const range = req.headers.range;
    if (range) {
      rangeRequestCount++;
      const m = range.match(/bytes=(\d+)-(\d*)/);
      const start = parseInt(m[1], 10);
      const end = m[2] ? Math.min(parseInt(m[2], 10), size - 1) : size - 1;
      res.writeHead(206, {
        'Content-Type': 'video/mp4',
        'Accept-Ranges': 'bytes',
        'Content-Range': `bytes ${start}-${end}/${size}`,
        'Content-Length': String(end - start + 1),
      });
      res.end(payload.subarray(start, end + 1));
      return;
    }
    res.writeHead(200, { 'Content-Length': String(size), 'Accept-Ranges': 'bytes' });
    res.end(payload);
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();

  try {
    const ctrl = new DownloadController('int_direct_1', () => {});
    const result = await ctrl.runDirectJob({
      url: `http://127.0.0.1:${port}/movie.mp4`,
      ext: 'mp4',
      concurrency: 4,
    });

    const outBuf = Buffer.from(await result.blob.arrayBuffer());
    const actualHash = crypto.createHash('sha256').update(outBuf).digest('hex');
    assert.equal(outBuf.length, size);
    assert.equal(actualHash, expectedHash);
    assert.ok(rangeRequestCount >= 3, `Expected probe + parallel range chunks, got ${rangeRequestCount}`);
  } finally {
    server.close();
  }
});

// ---------------------------------------------------------------------------
// 10. Regression Tests
// ---------------------------------------------------------------------------
test('titleCleaner strips ~, ZWJ/invisible Unicode, and survives malformed &#99999999;', () => {
  assert.equal(sanitizeFilename('hello~world\u200D\u200Etest'), 'hello worldtest');
  assert.equal(sanitizeFilename('Title &#99999999; &#x110000; &#55296; OK'), 'Title OK');
});

test('HLS master captures audio listed AFTER variants and keeps built-in DEFAULT audio', () => {
  const master = `#EXTM3U
#EXT-X-STREAM-INF:BANDWIDTH=4000000,RESOLUTION=1920x1080,AUDIO="aud"
video.m3u8
#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="Main",DEFAULT=YES
#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="Commentary",DEFAULT=NO,URI="commentary.m3u8"
`;
  const parsed = parseHlsPlaylist(master, 'https://example.com/master.m3u8');
  assert.equal(parsed.variants[0].audioTracks.length, 2);
  // Built-in default audio has no URI -> must NOT pick commentary.m3u8!
  assert.equal(parsed.variants[0].defaultAudioUrl, null);
  assert.equal(parsed.variants[0].hasExternalAudio, false);
});

test('Multi-period DASH merges all periods, prefers Role=main, and defaults ranged init URL', () => {
  const mpd = `<MPD type="static" mediaPresentationDuration="PT20S">
    <Period start="PT0S" duration="PT10S">
      <AdaptationSet contentType="video" mimeType="video/mp4">
        <SegmentList timescale="1" duration="5">
          <Initialization range="0-511"/>
          <SegmentURL media="p1_v1.m4s"/>
          <SegmentURL media="p1_v2.m4s"/>
        </SegmentList>
        <Representation id="v1" width="1280" height="720" bandwidth="2000000"><BaseURL>https://cdn.example.com/p1/</BaseURL></Representation>
      </AdaptationSet>
      <AdaptationSet contentType="audio" mimeType="audio/mp4" lang="en">
        <Role schemeIdUri="urn:mpeg:dash:role:2011" value="commentary"/>
        <Representation id="ac" bandwidth="320000"><BaseURL>https://cdn.example.com/commentary.m4a</BaseURL></Representation>
      </AdaptationSet>
      <AdaptationSet contentType="audio" mimeType="audio/mp4" lang="en">
        <Role schemeIdUri="urn:mpeg:dash:role:2011" value="main"/>
        <Representation id="am" bandwidth="128000"><BaseURL>https://cdn.example.com/main.m4a</BaseURL></Representation>
      </AdaptationSet>
    </Period>
    <Period start="PT10S" duration="PT10S">
      <AdaptationSet contentType="video" mimeType="video/mp4">
        <SegmentList timescale="1" duration="5">
          <SegmentURL media="p2_v1.m4s"/>
          <SegmentURL media="p2_v2.m4s"/>
        </SegmentList>
        <Representation id="v1" width="1280" height="720" bandwidth="2000000"><BaseURL>https://cdn.example.com/p2/</BaseURL></Representation>
      </AdaptationSet>
    </Period>
  </MPD>`;

  const parsed = parseDashManifest(mpd, 'https://cdn.example.com/manifest.mpd');
  assert.equal(parsed.periodCount, 2);
  // Both periods merged -> 4 total segments instead of dropping period 1!
  assert.equal(parsed.videoTracks[0].segments.length, 4);
  // Ranged init without sourceURL defaults to repBase
  assert.equal(parsed.videoTracks[0].initSegment.url, 'https://cdn.example.com/p1/');
  assert.deepEqual(parsed.videoTracks[0].initSegment.byteRange, { offset: 0, length: 512 });
  // Role=main audio beats higher-bitrate commentary!
  assert.equal(parsed.audioTracks[0].id, 'am');
});

test('mediaClassifier treats numbered fMP4 chunks and bytestart URLs as segments', () => {
  assert.equal(
    classifyNetworkMedia({ url: 'https://cdn.site.com/chunk_012.mp4', contentType: 'video/mp4', contentLength: 500000 })?.kind,
    'segment'
  );
  assert.equal(
    classifyNetworkMedia({ url: 'https://cdn.site.com/video.mp4?bytestart=0&byteend=65535', contentType: 'video/mp4', contentLength: 500000 })?.kind,
    'segment'
  );
});

test('Direct download falls back to single stream cleanly when server ignores Range with HTTP 200', async () => {
  const payload = Buffer.alloc(5 * 1024 * 1024, 0x42);
  let probeCalls = 0;

  const server = http.createServer((req, res) => {
    if (req.headers.range === 'bytes=0-0' && probeCalls++ === 0) {
      // Probe claims 206 support
      res.writeHead(206, { 'Content-Range': `bytes 0-0/${payload.length}`, 'Content-Length': '1' });
      res.end(payload.subarray(0, 1));
      return;
    }
    // Subsequent range chunk requests wrongly return 200 full body!
    res.writeHead(200, { 'Content-Type': 'video/mp4', 'Content-Length': String(payload.length) });
    res.end(payload);
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();

  try {
    const ctrl = new DownloadController('reg_range_200', () => {});
    const res = await ctrl.runDirectJob({ url: `http://127.0.0.1:${port}/file.mp4`, concurrency: 3 });
    assert.equal(res.blob.size, payload.length); // Exact 5 MB, NOT 10 MB / 15 MB!
  } finally {
    server.close();
  }
});

test('Redirected HLS + encrypted #EXT-X-MAP + stall timeout + all hosts registered', async () => {
  const aesKey = crypto.randomBytes(16);
  const encrypt = (seq, str) => {
    const c = crypto.createCipheriv('aes-128-cbc', aesKey, sequenceToIv(seq));
    return Buffer.concat([c.update(Buffer.from(str, 'utf8')), c.final()]);
  };

  let seg0StalledOnce = false;
  const server = http.createServer((req, res) => {
    if (req.url === '/redirect.m3u8') {
      res.writeHead(302, { Location: '/deep/sub/list.m3u8' });
      res.end();
      return;
    }
    if (req.url === '/deep/sub/list.m3u8') {
      res.writeHead(200, { 'Content-Type': 'application/vnd.apple.mpegurl' });
      res.end(`#EXTM3U
#EXT-X-TARGETDURATION:4
#EXT-X-MEDIA-SEQUENCE:5
#EXT-X-KEY:METHOD=AES-128,URI="k.bin"
#EXT-X-MAP:URI="init.mp4"
#EXTINF:4.0,
s0.m4s
#EXTINF:4.0,
s1.m4s
#EXT-X-ENDLIST
`);
      return;
    }
    if (req.url === '/deep/sub/k.bin') {
      res.writeHead(200);
      res.end(aesKey);
      return;
    }
    if (req.url === '/deep/sub/init.mp4') {
      res.writeHead(200);
      res.end(encrypt(5, 'INIT|'));
      return;
    }
    if (req.url === '/deep/sub/s0.m4s') {
      if (!seg0StalledOnce) {
        seg0StalledOnce = true;
        // Hang first attempt to prove stallTimeoutMs aborts and retries!
        return;
      }
      res.writeHead(200);
      res.end(encrypt(5, 'SEG0|'));
      return;
    }
    if (req.url === '/deep/sub/s1.m4s') {
      res.writeHead(200);
      res.end(encrypt(6, 'SEG1'));
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();

  try {
    const registered = [];
    const ctrl = new DownloadController(
      'reg_redirect_stall',
      () => {},
      {
        stallTimeoutMs: 300,
        onBeforeFetchUrls: (urls) => registered.push(...urls),
      }
    );
    ctrl._remuxResult = async ({ videoBlob, videoExt }) => ({ blob: videoBlob, ext: videoExt, remuxFallback: false });

    const out = await ctrl.runHlsJob({
      variantUrl: `http://127.0.0.1:${port}/redirect.m3u8`,
      concurrency: 2,
    });

    assert.equal(await out.blob.text(), 'INIT|SEG0|SEG1');
    assert.equal(seg0StalledOnce, true);
    assert.ok(registered.length > 0);
  } finally {
    server.close();
  }
});

test('Live HLS deduplicates rotating query tokens and saves captured data after poll outage', async () => {
  let pollNum = 0;
  const server = http.createServer((req, res) => {
    if (req.url === '/live.m3u8') {
      pollNum++;
      if (pollNum === 1) {
        res.writeHead(200);
        res.end(`#EXTM3U
#EXT-X-TARGETDURATION:1
#EXT-X-MEDIA-SEQUENCE:10
#EXTINF:1.0,
/seg10.ts?tok=aaa
#EXTINF:1.0,
/seg11.ts?tok=bbb
`);
        return;
      }
      if (pollNum === 2) {
        // Same sequences 10 & 11 with rotated tokens + new sequence 12!
        res.writeHead(200);
        res.end(`#EXTM3U
#EXT-X-TARGETDURATION:1
#EXT-X-MEDIA-SEQUENCE:10
#EXTINF:1.0,
/seg10.ts?tok=ROTATED1
#EXTINF:1.0,
/seg11.ts?tok=ROTATED2
#EXTINF:1.0,
/seg12.ts?tok=ccc
#EXT-X-ENDLIST
`);
        return;
      }
    }
    const m = req.url?.match(/^\/seg(\d+)\.ts/);
    if (m) {
      res.writeHead(200);
      res.end(`[${m[1]}]`);
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();

  try {
    const ctrl = new DownloadController('reg_live_rot', () => {});
    ctrl._remuxResult = async ({ videoBlob, videoExt }) => ({ blob: videoBlob, ext: videoExt, remuxFallback: false });

    const out = await ctrl.runHlsJob({ variantUrl: `http://127.0.0.1:${port}/live.m3u8` });
    assert.equal(await out.blob.text(), '[10][11][12]'); // No duplicates despite rotated tokens!
  } finally {
    server.close();
  }
});

test('Live dynamic DASH fails with clear unsupported error instead of saving XML', async () => {
  const dynMpd = `<MPD type="dynamic"><Period><AdaptationSet mimeType="video/mp4"><Representation id="1" bandwidth="1000"/></AdaptationSet></Period></MPD>`;
  const ctrl = new DownloadController('reg_live_dash', () => {});
  await assert.rejects(
    () => ctrl.runDashJob({ manifestUrl: 'https://example.com/live.mpd', manifestText: dynMpd }),
    /Live dynamic DASH/i
  );
});

// ---------------------------------------------------------------------------
// 11. Deep Page Recovery Scanner Tests
// ---------------------------------------------------------------------------
test('pageScanner recovers streams from PerformanceResourceTiming, JSON-escaped inline scripts & data-* attrs while ignoring segments', () => {
  const resStreams = extractStreamsFromResources([
    { name: 'https://cdn.example.com/assets/app.js' },
    { name: 'https://cdn.example.com/hls/seg_001.ts' },
    { name: 'https://cdn.example.com/hls/chunk_004.mp4' },
    { name: 'https://cdn.example.com/hls/master.m3u8?token=abc' },
    { name: 'https://cdn.example.com/dash/manifest.mpd' },
  ]);
  assert.equal(resStreams.length, 2);
  assert.equal(resStreams[0].kind, 'hls');
  assert.equal(resStreams[1].kind, 'dash');

  const inlineJs = `
    var hlsUrl = 'https:\\/\\/edge.site.tv\\/videos\\/12345\\/index.m3u8?sig=xyz\\u0026exp=999';
    const playerCfg = { file: "/fallback/stream.m3u8" };
  `;
  const scriptStreams = extractStreamsFromScriptText(inlineJs, 'https://example.tv/watch/12345');
  assert.equal(scriptStreams.length, 2);
  assert.equal(scriptStreams[0].url, 'https://edge.site.tv/videos/12345/index.m3u8?sig=xyz&exp=999');
  assert.equal(scriptStreams[1].url, 'https://example.tv/fallback/stream.m3u8');

  const attrStreams = extractStreamsFromAttributeValues([
    'https://cdn.example.com/poster.jpg',
    'https://cdn.example.com/clip/full.mp4',
  ]);
  assert.equal(attrStreams.length, 1);
  assert.equal(attrStreams[0].kind, 'direct');
});

// ---------------------------------------------------------------------------
// 12. More Regression Tests
// ---------------------------------------------------------------------------
test('DASH never merges two representations at the same height inside the SAME period', () => {
  const mpd = `<MPD type="static" mediaPresentationDuration="PT10S">
    <Period duration="PT10S">
      <AdaptationSet contentType="video" mimeType="video/mp4">
        <SegmentTemplate timescale="1" duration="5" startNumber="1" media="$RepresentationID$_$Number$.m4s"/>
        <Representation id="v1080_avc" width="1920" height="1080" bandwidth="4000000" codecs="avc1.640028"/>
        <Representation id="v1080_hevc" width="1920" height="1080" bandwidth="3000000" codecs="hvc1.1.6.L120"/>
      </AdaptationSet>
    </Period>
  </MPD>`;
  const parsed = parseDashManifest(mpd, 'https://cdn.example.com/m.mpd');
  assert.equal(parsed.videoTracks.length, 2);
  assert.equal(parsed.videoTracks[0].segments.length, 2);
  assert.equal(parsed.videoTracks[1].segments.length, 2);
});

test('mediaClassifier ignores query-string .mp4 and direct downloader rejects text/html responses', async () => {
  assert.equal(
    classifyNetworkMedia({ url: 'https://site.com/embed?file=https://cdn.site.com/x.mp4', statusCode: 200 }),
    null
  );

  const server = http.createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end('<html><body>Not a video</body></html>');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();

  try {
    const ctrl = new DownloadController('reg_html_reject', () => {});
    await assert.rejects(
      () => ctrl.runDirectJob({ url: `http://127.0.0.1:${port}/fake.mp4` }),
      /HTML page/i
    );
    // Fatal error must NOT set userCancelled!
    assert.equal(ctrl.userCancelled, false);
  } finally {
    server.close();
  }
});

test('userCancelled is true ONLY on explicit cancel(), false on internal fatal chunk failure', async () => {
  const payload = Buffer.alloc(5 * 1024 * 1024, 0x33);
  const server = http.createServer((req, res) => {
    if (req.headers.range === 'bytes=0-0') {
      res.writeHead(206, { 'Content-Range': `bytes 0-0/${payload.length}`, 'Content-Length': '1' });
      res.end(payload.subarray(0, 1));
      return;
    }
    // Fail all range chunks with 403
    res.writeHead(403);
    res.end('Forbidden');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();

  try {
    const ctrl = new DownloadController('reg_user_cancel', () => {});
    await assert.rejects(() => ctrl.runDirectJob({ url: `http://127.0.0.1:${port}/v.mp4`, concurrency: 2 }));
    assert.equal(ctrl.userCancelled, false);

    const ctrl2 = new DownloadController('reg_user_cancel_2', () => {});
    ctrl2.cancel();
    assert.equal(ctrl2.userCancelled, true);
  } finally {
    server.close();
  }
});

test('2K & 4K support: landscape, CinemaScope, vertical 2K/4K/8K tiers, codecs, HDR, 60fps & quality preference', () => {
  // Quality tiers across aspect ratios & orientations
  assert.equal(getQualityTier({ width: 7680, height: 4320 }), 4320);
  assert.equal(formatBadgeQuality({ width: 7680, height: 4320 }), '8K');
  assert.equal(getQualityTier({ width: 3840, height: 2160 }), 2160);
  assert.equal(getQualityTier({ width: 3840, height: 1608 }), 2160); // CinemaScope 4K
  assert.equal(getQualityTier({ width: 2160, height: 3840 }), 2160); // Vertical 4K
  assert.equal(formatBadgeQuality({ width: 3840, height: 1608 }), '4K');
  assert.equal(getQualityTier({ width: 2560, height: 1440 }), 1440); // 2K QHD
  assert.equal(getQualityTier({ width: 2560, height: 1080 }), 1440); // Ultrawide 2K
  assert.equal(getQualityTier({ width: 1440, height: 2560 }), 1440); // Vertical 2K
  assert.equal(formatBadgeQuality({ width: 2560, height: 1440 }), '2K');
  assert.equal(getQualityTier({ width: 1920, height: 1080 }), 1080);
  // CinemaScope / cropped-letterbox widescreen resolutions map to standard player labels
  assert.equal(getQualityTier({ width: 1920, height: 808 }), 1080);
  assert.equal(formatBadgeQuality({ width: 1920, height: 808 }), '1080p');
  assert.equal(getQualityTier({ width: 1280, height: 538 }), 720);
  assert.equal(getQualityTier({ width: 960, height: 540 }), 540);
  assert.equal(getQualityTier({ width: 854, height: 358 }), 480);
  assert.equal(getQualityTier({ width: 640, height: 480 }), 480);
  assert.equal(getQualityTier({ width: 640, height: 268 }), 360);
  assert.equal(getQualityTier({ width: 426, height: 178 }), 240);

  // HLS master with 4K HEVC HDR 60fps, 4K CinemaScope, 2K AV1, and 1080p H.264
  const hls4k = `#EXTM3U
#EXT-X-STREAM-INF:BANDWIDTH=6000000,RESOLUTION=1920x1080,CODECS="avc1.64002a,mp4a.40.2"
v1080.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=12000000,RESOLUTION=2560x1440,FRAME-RATE=60.000,CODECS="av01.0.12M.08,mp4a.40.2"
v2k.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=24000000,RESOLUTION=3840x2160,FRAME-RATE=60.000,VIDEO-RANGE=PQ,CODECS="hvc1.2.4.L153.B0,mp4a.40.2"
v4k_hdr.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=18000000,RESOLUTION=3840x1608,CODECS="hvc1.1.6.L150.90,mp4a.40.2"
v4k_scope.m3u8
`;
  const parsedHls = parseHlsPlaylist(hls4k, 'https://cdn.example.com/master.m3u8');
  assert.equal(parsedHls.variants.length, 4);
  assert.equal(parsedHls.variants[0].label, '4K (2160p)');
  assert.equal(parsedHls.variants[0].codecLabel, 'HEVC');
  assert.equal(parsedHls.variants[0].isHdr, true);
  assert.equal(parsedHls.variants[0].frameRate, 60);
  assert.equal(parsedHls.variants[1].label, '4K (2160p)'); // CinemaScope 3840x1608
  assert.equal(parsedHls.variants[2].label, '2K (1440p)');
  assert.equal(parsedHls.variants[2].codecLabel, 'AV1');
  assert.equal(parsedHls.variants[3].label, '1080p');

  assert.equal(pickVariantByQualityPref(parsedHls.variants, 'best').url, 'https://cdn.example.com/v4k_hdr.m3u8');
  assert.equal(pickVariantByQualityPref(parsedHls.variants, '2160').url, 'https://cdn.example.com/v4k_hdr.m3u8');
  assert.equal(pickVariantByQualityPref(parsedHls.variants, '1440').url, 'https://cdn.example.com/v2k.m3u8');
  assert.equal(pickVariantByQualityPref(parsedHls.variants, '1080').url, 'https://cdn.example.com/v1080.m3u8');

  // Vertical 4K must still match '2160' cap!
  const verticalVariants = [
    { id: 'v4k', width: 2160, height: 3840, qualityTier: 2160 },
    { id: 'v1080', width: 1080, height: 1920, qualityTier: 1080 },
  ];
  assert.equal(pickVariantByQualityPref(verticalVariants, '2160').id, 'v4k');

  // DASH with 4K VP9 HDR 59.94fps + 2K AV1 + 1080p AVC
  const mpd4k = `<?xml version="1.0" encoding="UTF-8"?>
  <MPD type="static" mediaPresentationDuration="PT60S">
    <Period>
      <AdaptationSet mimeType="video/mp4" contentType="video">
        <SegmentTemplate timescale="1" duration="6" initialization="init-$RepresentationID$.m4s" media="seg-$RepresentationID$-$Number$.m4s" startNumber="1" />
        <Representation id="v1080" width="1920" height="1080" bandwidth="5000000" frameRate="30" codecs="avc1.640028" />
        <Representation id="v2k" width="2560" height="1440" bandwidth="11000000" frameRate="60" codecs="av01.0.12M.08" />
        <Representation id="v4k" width="3840" height="2160" bandwidth="22000000" frameRate="60000/1001" codecs="vp09.02.51.10" />
      </AdaptationSet>
    </Period>
  </MPD>`;
  const parsedDash = parseDashManifest(mpd4k, 'https://cdn.example.com/manifest.mpd');
  assert.equal(parsedDash.videoTracks[0].id, 'v4k');
  assert.equal(parsedDash.videoTracks[0].qualityTier, 2160);
  assert.equal(parsedDash.videoTracks[0].codecLabel, 'VP9');
  assert.equal(parsedDash.videoTracks[0].isHdr, true);
  assert.ok(parsedDash.videoTracks[0].frameRate > 59.9 && parsedDash.videoTracks[0].frameRate < 60);
  assert.equal(parsedDash.videoTracks[1].id, 'v2k');
  assert.equal(parsedDash.videoTracks[1].label, '2K (1440p)');

  // Candidate scoring prefers 4K > 2K > 1080p
  const s4k = scoreCandidate({ kind: 'hls', isMaster: true, maxQualityTier: 2160, source: 'network' });
  const s2k = scoreCandidate({ kind: 'hls', isMaster: true, maxQualityTier: 1440, source: 'network' });
  const s1080 = scoreCandidate({ kind: 'hls', isMaster: true, maxQualityTier: 1080, source: 'network' });
  assert.ok(s4k > s2k && s2k > s1080);
});

test('DASH maxSegments probe cap, AV1 HDR detection, and pageScanner .mov gate', () => {
  const longMpd = `<?xml version="1.0" encoding="UTF-8"?>
  <MPD type="static" mediaPresentationDuration="PT2H">
    <Period>
      <AdaptationSet mimeType="video/mp4" contentType="video">
        <SegmentTemplate timescale="1" duration="2" initialization="init-$RepresentationID$.m4s" media="seg-$RepresentationID$-$Number$.m4s" startNumber="1" />
        <Representation id="v4k_av1_hdr" width="3840" height="2160" bandwidth="20000000" frameRate="60" codecs="av01.0.12M.10.0.110.09.16.09.0" />
        <Representation id="v1080" width="1920" height="1080" bandwidth="5000000" frameRate="30" codecs="avc1.640028" />
      </AdaptationSet>
    </Period>
  </MPD>`;
  const probed = parseDashManifest(longMpd, 'https://cdn.example.com/long.mpd', { maxSegments: 1 });
  assert.equal(probed.totalDuration, 7200);
  assert.equal(probed.videoTracks.length, 2);
  assert.equal(probed.videoTracks[0].segments.length, 1); // Not 3600!
  assert.equal(probed.videoTracks[0].isHdr, true);        // AV1 PQ (transfer 16)
  assert.equal(probed.videoTracks[0].codecLabel, 'AV1');

  // pageScanner must not choke on 'remove' (no leading dot before mov), but must still find .mov URLs
  assert.equal(extractStreamsFromScriptText('el.remove(); const removeItem = true;', 'https://ex.com/').length, 0);
  const movFound = extractStreamsFromScriptText('const u = "https://cdn.ex.com/clip.mov";', 'https://ex.com/');
  assert.equal(movFound.length, 1);
  assert.equal(movFound[0].ext, 'mov');
});
