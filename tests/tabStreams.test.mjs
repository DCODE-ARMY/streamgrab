import test from 'node:test';
import assert from 'node:assert/strict';

import {
  MAX_EARLIER_STREAMS,
  applyNowPlaying,
  clearEarlierStreams,
  commitDocument,
  createTabState,
  enterPage,
  isSameSignedStream,
  noteTitle,
  pageKeyFor,
  rankStreams,
} from '../src/core/tabStreams.js';
import { classifyNetworkMedia, normalizeUrlForDedup } from '../src/core/mediaClassifier.js';
import { dropStaleMetadata, extractBestTitle } from '../src/core/titleCleaner.js';

const T0 = 1_000_000;

function add(st, name, at, extra = {}) {
  const url = `https://cdn.test/${name}.m3u8`;
  const s = {
    id: name, url, normUrl: normalizeUrlForDedup(url), kind: 'hls', isMaster: true, source: 'network',
    duration: 100, childUrls: [], pageKey: st.pageKey, pageTitle: '',
    detectedAt: at, homedAt: at, lastSeen: at, ...extra,
  };
  st.streams.push(s);
  return s;
}
const page = (url = 'https://site.test/a', at = T0) =>
  commitDocument(null, { tabId: 1, documentId: 'doc1', url, timeStamp: at });
const ids = (st) => rankStreams(st).map((s) => s.id);

test('current page ranks above a higher-quality video from an earlier SPA page', () => {
  const st = page();
  add(st, 'uhd', T0 + 100, { maxQualityTier: 2160 });
  assert.equal(enterPage(st, 'https://site.test/b', T0 + 60_000), true);
  add(st, 'low', T0 + 60_500, { maxQualityTier: 480 });
  const ranked = rankStreams(st);
  assert.deepEqual(ranked.map((s) => [s.id, s.isCurrentPage]), [['low', true], ['uhd', false]]);
});

test('a stream fetched just before pushState belongs to the page being opened', () => {
  const st = page();
  add(st, 'a', T0 + 100);
  add(st, 'b', T0 + 59_600);
  enterPage(st, 'https://site.test/b', T0 + 60_000);
  assert.deepEqual(rankStreams(st).map((s) => [s.id, s.isCurrentPage]), [['b', true], ['a', false]]);
});

test('returning to an earlier SPA page makes its streams current again without a refetch', () => {
  const st = page();
  add(st, 'a', T0 + 100);
  enterPage(st, 'https://site.test/b', T0 + 60_000);
  add(st, 'b', T0 + 60_100);
  enterPage(st, 'https://site.test/a', T0 + 120_000);
  assert.deepEqual(rankStreams(st).map((s) => [s.id, s.isCurrentPage]), [['a', true], ['b', false]]);
});

test('earlier streams are capped, newest kept, and can be cleared', () => {
  const st = page('https://site.test/v0');
  for (let i = 0; i < 30; i++) {
    enterPage(st, `https://site.test/v${i}`, T0 + i * 10_000);
    add(st, `s${i}`, T0 + i * 10_000 + 10);
  }
  enterPage(st, 'https://site.test/last', T0 + 400_000);
  assert.equal(st.streams.length, MAX_EARLIER_STREAMS);
  assert.equal(ids(st)[0], 's29');
  add(st, 'now', T0 + 400_010);
  clearEarlierStreams(st);
  assert.deepEqual(ids(st), ['now']);
});

test('earlier streams keep the title of the page they came from', () => {
  const st = page();
  noteTitle(st, 'Video A', T0 + 50);
  add(st, 'a', T0 + 100);
  // Some routers update the title just before pushState
  noteTitle(st, 'Video B', T0 + 59_900);
  enterPage(st, 'https://site.test/b', T0 + 60_000);
  assert.equal(st.streams[0].pageTitle, 'Video A');
  assert.equal(st.pageTitle, 'Video B');
});

test('without a URL change, a newly opened video outranks an old higher-quality one', () => {
  const st = page();
  add(st, 'uhd', T0, { maxQualityTier: 2160 });
  add(st, 'low', T0 + 90_000, { maxQualityTier: 480 });
  assert.deepEqual(ids(st), ['low', 'uhd']);
  // ...but a small hover preview or ad clip does not displace the main video
  add(st, 'preview', T0 + 200_000, { kind: 'direct', isMaster: false, size: 400_000, duration: 6 });
  assert.equal(ids(st)[0], 'low');
});

test('the video playing on the page is matched by duration and goes first', () => {
  const st = page();
  add(st, 'uhd', T0, { maxQualityTier: 2160, duration: 500 });
  add(st, 'playing', T0 + 10, { maxQualityTier: 360, duration: 321.4 });
  applyNowPlaying(st, { url: 'blob:x', duration: 321.9 });
  assert.equal(ids(st)[0], 'playing');
  assert.equal(rankStreams(st)[0].isNowPlaying, true);
});

test('a replaceState on the same video does not leave the playing stream under "earlier"', () => {
  const st = page('https://site.test/watch');
  add(st, 'v', T0 + 100, { duration: 321 });
  enterPage(st, 'https://site.test/watch?autoplay=1', T0 + 20_000);
  assert.equal(rankStreams(st)[0].isCurrentPage, false);
  applyNowPlaying(st, { url: 'blob:x', duration: 321 });
  assert.equal(rankStreams(st)[0].isCurrentPage, true);
});

test('Back from bfcache (same documentId) restores streams; a new document starts empty', () => {
  const a = page();
  add(a, 'a', T0 + 100);
  const b = commitDocument(a, { tabId: 1, documentId: 'doc2', url: 'https://site.test/b', timeStamp: T0 + 5000 });
  assert.deepEqual(ids(b), []);
  add(b, 'b', T0 + 5100);
  const back = commitDocument(b, { tabId: 1, documentId: 'doc1', url: 'https://site.test/a', timeStamp: T0 + 9000 });
  assert.deepEqual(ids(back), ['a']);
  const fwd = commitDocument(back, { tabId: 1, documentId: 'doc2', url: 'https://site.test/b', timeStamp: T0 + 9900 });
  assert.deepEqual(ids(fwd), ['b']);
  const reload = commitDocument(fwd, { tabId: 1, documentId: 'doc3', url: 'https://site.test/b', timeStamp: T0 + 12_000 });
  assert.deepEqual(ids(reload), []);
  assert.doesNotThrow(() => JSON.stringify(reload));
});

test('requests that beat the commit event are kept for the new document', () => {
  const a = page();
  add(a, 'old', T0 + 100, { documentId: 'doc1' });
  add(a, 'early', T0 + 4990, { documentId: 'doc2' });
  const b = commitDocument(a, { tabId: 1, documentId: 'doc2', url: 'https://site.test/b', timeStamp: T0 + 5000 });
  assert.deepEqual(rankStreams(b).map((s) => [s.id, s.isCurrentPage]), [['early', true]]);
});

test('pageKeyFor ignores anchors and timestamps but honours hash routers and content params', () => {
  const k = (u) => pageKeyFor(`https://s.test${u}`);
  assert.equal(k('/v?id=1#comments'), k('/v?id=1&t=30'));
  assert.notEqual(k('/v?id=1'), k('/v?id=2'));
  assert.notEqual(k('/#/v/1'), k('/#/v/2'));
});

test('isSameSignedStream only ignores signing parameters', () => {
  const u = (q) => `https://cdn.test/v/1.mp4?${q}`;
  assert.equal(isSameSignedStream(u('id=1&token=a&expires=1'), u('id=1&token=b&expires=2')), true);
  assert.equal(isSameSignedStream(u('id=1&token=a'), u('id=2&token=a')), false);
});

test('classifier: media-element requests with a generic MIME, and full videos named like a part', () => {
  const c = (o) => classifyNetworkMedia({ contentLength: 9_000_000, ...o })?.kind;
  assert.equal(c({ url: 'https://c.test/get/123', contentType: 'application/octet-stream', resourceType: 'media' }), 'direct');
  assert.equal(c({ url: 'https://c.test/get/123', contentType: 'application/octet-stream', resourceType: 'xmlhttprequest' }), undefined);
  assert.equal(c({ url: 'https://c.test/song.mp3', contentType: 'application/octet-stream', resourceType: 'media' }), undefined);
  assert.equal(c({ url: 'https://c.test/get/1', contentType: 'audio/mpeg', resourceType: 'media' }), undefined);
  assert.equal(c({ url: 'https://c.test/movie-part2.mp4', contentType: 'video/mp4', contentLength: 300_000_000 }), 'direct');
  assert.equal(c({ url: 'https://c.test/movie-part2.mp4', contentType: 'video/mp4', contentLength: 2_000_000 }), 'segment');
});

test('dropStaleMetadata ignores og/JSON-LD titles left over from the first SPA page', () => {
  const stale = { jsonLdTitle: 'First Video', ogTitle: 'First Video', documentTitle: 'Second Video - Site', h1Title: 'Second Video' };
  assert.equal(extractBestTitle(dropStaleMetadata(stale)), 'Second Video');
  const fresh = { ...stale, ogTitle: 'Second Video' };
  assert.equal(extractBestTitle(dropStaleMetadata(fresh)), 'Second Video');
});
