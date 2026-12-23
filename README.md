# StreamGrab — Video Downloader for Chrome, Edge, Brave and other Chromium Browsers

A fast, self-contained Manifest V3 browser extension to detect, download, and cleanly remux web videos into `.mp4` / `.webm` named with the active tab's video title.

<p align="center">
  <img src="docs/popup.png" width="380" alt="StreamGrab popup showing the video on the current page, with a quality menu and a Download button">
</p>

The Download Manager, opened with **Manager ↗** in the popup:

<p align="center">
  <img src="docs/manager.png" width="800" alt="Download Manager with a manual URL downloader, settings, and the download queue and history">
</p>

## Why It Works Where Other Extensions Fail

| Problem in Typical Plugins | How StreamGrab Solves It |
|---|---|
| Only detects `.m3u8` URLs | Multi-layer detection: HTTP MIME + URL sniffer, cross-origin iframe & Shadow DOM scanner, MAIN-world `fetch`/`XHR`/`Blob` manifest interceptor, **and** lossless MSE `SourceBuffer` capture |
| Fails on DASH (`.mpd`) or extensionless CDNs | Full MPEG-DASH parser (`SegmentTemplate`, `SegmentTimeline`, `SegmentList`, `SegmentBase`) + MIME-based detection for extensionless video/manifest URLs |
| 403 Forbidden / anti-hotlink errors | Captures exact `Referer`, `Origin`, `User-Agent`, and `Authorization` headers and applies scoped MV3 `declarativeNetRequest` session rules (`tabIds: [-1]`) across multi-CDN segment/key hosts + browser cookies |
| Raw `.ts` dumps or missing audio tracks | Bundled local **FFmpeg WASM** (`-c copy -movflags +faststart`) automatically muxes separate video + audio tracks and remuxes TS/fMP4 into clean `.mp4` |
| Slow single-thread downloads & RAM crashes | Adaptive multi-threaded downloader (default 8 threads) with automatic retry/backoff + OPFS disk-backed ordered streaming |
| Closing popup kills download | Runs invisibly inside an MV3 Offscreen Engine with live percentage badge on the toolbar icon |
| Messy filenames (`index.m3u8.mp4`) | Smart title extractor checks JSON-LD, OpenGraph, player headings, and cleaned top-tab title with Windows-safe sanitization |
| Silent failure on DRM sites | Passively detects Widevine/PlayReady/FairPlay EME DRM and warns honestly (DRM-protected streams cannot be downloaded) |

## Supported browsers

| Browser | Status |
|---|---|
| Brave, Chrome, Edge | Tested |
| Opera, Vivaldi and other desktop Chromium browsers (version 116 or later) | Should work, not tested |
| Firefox, Safari, mobile browsers | Not supported |

## What works and what doesn't

| | Extension only | With the companion |
|---|---|---|
| Direct video files (MP4, WebM, MOV, MKV) | Yes | Yes |
| HLS streams (`.m3u8`), including AES-128 encrypted ones | Yes | Yes |
| DASH streams (`.mpd`) | Yes | Yes |
| Live HLS streams | Yes, recorded until you press Stop | Same |
| Players with no visible stream (`blob:` / MediaSource) | Yes, captured while the video plays | Same |
| Large HLS/DASH videos (over 300 MB by default) | Saved unconverted: may be `.ts`, or have a separate audio file | Saved as one MP4 |
| Resume after a browser or PC restart | No | Yes |
| YouTube, TikTok, Instagram, X and other sites `yt-dlp` knows | Not reliably | Yes |

**Not supported**

- DRM-protected video, such as Netflix, Disney+ or Prime Video. StreamGrab tells you when a page uses DRM.
- Live DASH streams as a direct download. Use the capture option instead.
- Subtitles, audio-only files and whole playlists.

## Install

1. Get a build: unzip the latest [release](https://github.com/dcode-army/streamgrab/releases), or run `npm install && npm run build`
2. Open your browser's extensions page: `brave://extensions`, `chrome://extensions` or `edge://extensions`
3. Enable **Developer mode**
4. Click **Load unpacked** and select the `dist` folder (or the unzipped release)
5. Pin **StreamGrab** to your toolbar!

## Daily Usage

1. Play any video on a tab — the StreamGrab icon badge turns green showing the count of detected streams.
2. Click the **StreamGrab** icon:
   - Videos on the page you are looking at come first. Videos you opened before in the same tab are under **Earlier in this tab**, and keep their own titles.
   - The cleaned video title from the tab is pre-filled (and editable).
   - Pick quality (defaults to highest available) and click **Download** (or **Record Live** for live streams).
   - Close the popup whenever you want — downloads continue in the background with live progress (`42%` → `MUX` → `✓`) on the icon badge.
   - **Clear history** on the Downloads tab empties the list. Saved videos are never deleted, and it asks before dropping downloads you could still resume.
3. **Instant 1-Click Mode**: Open the **Settings** tab in the popup and toggle **Instant 1-Click Scrape Mode** ON — clicking the toolbar icon will immediately scrape the top video on the current tab without opening the popup! (Right-click the icon → **Open StreamGrab Manager & Settings** anytime to change settings.)
4. **Hidden `blob:` / MediaSource players**: Click **Capture** in the **MSE Stream Capture** bar (optionally restarting the video from `0:00`), let the video play/buffer, then click **Stop & Save** to losslessly remux the captured video + audio buffers into `.mp4`.

## Optional Local `yt-dlp` Companion (for YouTube / TikTok / Instagram / X)

StreamGrab works 100% standalone with zero external installs. If you also want `yt-dlp`'s 1,000+ site extractors integrated directly into the extension popup:

1. Double-click `companion\start-companion.bat` (auto-installs `yt-dlp` via `pip` if needed and starts a localhost-only bridge at `http://127.0.0.1:47892`).
2. If you installed a release instead of building it yourself, copy the token from `companion/token.txt` into the popup's **Settings** tab. A local build already contains it.
3. ffmpeg is needed for merging. Put `ffmpeg` and `ffprobe` in `companion/bin/`, or have them on your `PATH`.
4. The StreamGrab popup will automatically show **yt-dlp Companion Online** with a 1-click **Send Page** button (forwarding your tab's title, cookies, and headers).

### Where files are saved

With the companion running, every download goes to the folder you chose, with no dialog. Without it, small files, live recordings and captures go through the browser's own downloads. If the browser is set to ask where to save each file (Brave is by default), an extension cannot override that; turn it off in the browser's download settings.

## Development

```bash
npm install
npm run build           # Builds dist/ for your own use (contains your companion token, do not share it)
npm run build:release   # Builds release/ without any token, for publishing
npm test                # Extension unit and local HTTP integration tests
npm run test:companion  # Companion server tests
```

To publish a version, update it in `package.json` and `src/extension/manifest.json`, then push a matching tag (`v1.5.0`). GitHub Actions builds the zip and attaches it to the release.

## Responsible use

Only download videos you have the right to save. StreamGrab does not bypass DRM.

## License

[GPL-3.0-or-later](LICENSE). Releases bundle [`@ffmpeg/core`](https://github.com/ffmpegwasm/ffmpeg.wasm) (GPL-2.0-or-later).
