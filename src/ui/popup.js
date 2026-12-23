import { setupClearHistory } from './clearHistory.js';
import { setupConnectCompanion } from './connectCompanion.js';
import { formatBytes, formatDuration } from '../core/mediaClassifier.js';
import { formatBadgeQuality, getQualityTier, pickVariantByQualityPref } from '../core/hlsParser.js';
import { getSavedDirHandle, queryDirPermission, requestDirPermission } from '../core/folderStore.js';

const state = {
  tabId: null,
  pageUrl: '',
  suggestedTitle: '',
  titleEdited: false,
  streams: [],
  mseActive: false,
  mseTracks: [],
  drmDetected: false,
  drmSystem: '',
  jobs: [],
  selectedVariants: new Map(), // streamId -> variantId (preserve across refreshes)
  selectedAudios: new Map(),   // streamId -> audioVal
  showEarlier: false,
  settings: {
    concurrency: 8,
    instantClick: false,
    preferCompanion: true,
    preferredQuality: 'best',
    maxWasmMb: 300,
    saveMode: 'auto',
    customFolderName: '',
    subfolder: '',
    companionUrl: 'http://127.0.0.1:47892',
    companionToken: '',
  },
  companionOnline: false,
  companionDir: '',
  companionFreeBytes: 0,
  companionStorageWarning: '',
  companionAutoStart: false,
  activeTab: 'streams',
};

const $ = (id) => document.getElementById(id);

function showToast(msg) {
  const el = $('toast');
  el.textContent = msg;
  el.classList.remove('hidden');
  clearTimeout(showToast._t);
  showToast._t = setTimeout(() => el.classList.add('hidden'), 2200);
}

function showError(msg) {
  if (!msg) {
    $('errorBanner').classList.add('hidden');
    return;
  }
  $('errorBannerText').textContent = msg;
  $('errorBanner').classList.remove('hidden');
}

function escapeHtml(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function formatSpeed(bps) {
  if (!bps || bps <= 0) return '';
  return `${formatBytes(bps)}/s`;
}

function switchTab(tabName) {
  state.activeTab = tabName;
  document.querySelectorAll('.tab-btn').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.tab === tabName);
  });
  ['streams', 'downloads', 'settings'].forEach((name) => {
    $(`panel-${name}`).classList.toggle('hidden', name !== tabName);
  });
}

function pickPreferredVariantId(variants, pref) {
  const picked = pickVariantByQualityPref(variants, pref);
  return picked ? picked.id : '';
}

function getPreferredMaxHeight() {
  const pref = state.settings.preferredQuality || 'best';
  if (!pref || pref === 'best') return 0;
  return parseInt(pref, 10) || 0;
}

function getPreferredQualityLabel() {
  const h = getPreferredMaxHeight();
  if (h >= 2160) return '4K · Native';
  if (h >= 1440) return '2K · Native';
  if (h > 0) return `${h}p · Native`;
  return 'Best (4K/Max) · Native';
}

/** The filename box describes the current page; earlier videos keep their own page's title. */
function titleForStream(stream) {
  if (!stream.isCurrentPage && stream.title) return stream.title;
  return $('titleInput').value.trim() || state.suggestedTitle;
}

function renderStreamCard(stream, index) {
  const card = document.createElement('div');
  card.className = `card${index === 0 && stream.isCurrentPage && !stream.hasDrm ? ' primary-stream' : ''}`;

  const pills = [];
  const kindClass =
    stream.kind === 'hls' ? 'pill-hls' :
    stream.kind === 'dash' ? 'pill-dash' : 'pill-direct';
  pills.push(`<span class="pill ${kindClass}">${escapeHtml(stream.kind.toUpperCase())}</span>`);

  if (stream.isNowPlaying) pills.push('<span class="pill pill-playing">ON SCREEN</span>');
  if (stream.isLive) pills.push('<span class="pill pill-live">LIVE</span>');
  if (stream.hasDrm) pills.push('<span class="pill pill-drm">DRM</span>');
  if (stream.hasAes128) pills.push('<span class="pill pill-aes">AES-128</span>');

  const topTier = stream.maxQualityTier || getQualityTier({ width: stream.maxWidth || stream.width, height: stream.maxHeight || stream.height });
  if (topTier > 0) {
    const q = formatBadgeQuality({ qualityTier: topTier });
    const qClass = topTier >= 2160 ? 'pill-uhd' : topTier >= 1440 ? 'pill-qhd' : 'pill-meta';
    pills.push(`<span class="pill ${qClass}">${escapeHtml(q)}</span>`);
  }
  if (stream.variants?.some((v) => v.isHdr)) {
    pills.push('<span class="pill pill-hdr">HDR</span>');
  }
  if (stream.duration > 0) {
    pills.push(`<span class="pill pill-meta">${escapeHtml(formatDuration(stream.duration))}</span>`);
  }
  if (stream.size > 0 && stream.kind === 'direct') {
    pills.push(`<span class="pill pill-meta">${escapeHtml(formatBytes(stream.size))}</span>`);
  }
  if (stream.audioTracks?.length > 0) {
    pills.push(`<span class="pill pill-meta">+Audio</span>`);
  }

  let shortUrl = stream.url;
  try {
    const u = new URL(stream.url);
    shortUrl = `${u.hostname}${u.pathname}`;
  } catch { /* keep raw */ }

  card.innerHTML = `
    <div class="card-head">
      <div class="pills">${pills.join('')}</div>
      <div style="display:flex; gap:4px;">
        <button class="btn btn-icon btn-sm copy-url-btn" title="Copy stream URL">⧉</button>
        ${state.companionOnline ? '<button class="btn btn-icon btn-sm companion-stream-btn" title="Send stream to yt-dlp Companion">⚡</button>' : ''}
      </div>
    </div>
    ${stream.isCurrentPage ? '' : `<div class="stream-page-title">${escapeHtml(stream.title)}</div>`}
    <div class="stream-url" title="${escapeHtml(stream.url)}">${escapeHtml(shortUrl)}</div>
    <div class="card-controls"></div>
  `;

  card.querySelector('.copy-url-btn').addEventListener('click', () => {
    navigator.clipboard.writeText(stream.url).then(() => showToast('Stream URL copied'));
  });

  const compBtn = card.querySelector('.companion-stream-btn');
  if (compBtn) {
    compBtn.addEventListener('click', async () => {
      try {
        const res = await chrome.runtime.sendMessage({
          type: 'UI_SEND_COMPANION',
          tabId: state.tabId,
          streamId: stream.id,
          url: stream.url,
          pageUrl: state.pageUrl,
          title: titleForStream(stream),
          maxHeight: getPreferredMaxHeight(),
          qualityLabel: getPreferredQualityLabel(),
          headers: stream.headers,
        });
        if (res?.ok) showToast('Sent to yt-dlp Companion!');
        else showError(res?.error || 'Companion error');
      } catch (err) {
        showError(err?.message || 'Companion error');
      }
    });
  }

  const controls = card.querySelector('.card-controls');

  // Preselect from settings.preferredQuality & preserve user selection across re-renders
  let variantSelect = null;
  if (stream.variants && stream.variants.length > 0) {
    variantSelect = document.createElement('select');
    variantSelect.className = 'select';
    const desiredId =
      state.selectedVariants.get(stream.id) ||
      pickPreferredVariantId(stream.variants, state.settings.preferredQuality);

    stream.variants.forEach((v, vi) => {
      const opt = document.createElement('option');
      opt.value = v.id;
      const bw = v.bandwidth > 0 ? ` · ${(v.bandwidth / 1_000_000).toFixed(1)} Mbps` : '';
      const fps = v.frameRate && v.frameRate >= 48 ? ` ${Math.round(v.frameRate)}fps` : '';
      const codec = v.codecLabel ? ` · ${v.codecLabel}` : '';
      const hdr = v.isHdr ? ' HDR' : '';
      opt.textContent = `${vi === 0 ? '★ ' : ''}${v.label}${fps}${hdr}${codec}${bw}`;
      if (v.id === desiredId) opt.selected = true;
      variantSelect.appendChild(opt);
    });
    variantSelect.addEventListener('change', () => {
      state.selectedVariants.set(stream.id, variantSelect.value);
    });
    controls.appendChild(variantSelect);
  }

  // Populate audio dropdown ONLY from the selected variant's audio group (or DASH audioTracks),
  // and ONLY pass an explicit audio override if the user actually interacted with it
  let audioSelect = null;
  let audioUserChanged = state.selectedAudios.has(stream.id);

  const getTracksForSelectedVariant = () => {
    if (stream.kind === 'hls' && stream.isMaster && variantSelect) {
      const picked = stream.variants.find((v) => v.id === variantSelect.value) || stream.variants[0];
      return picked?.audioTracks || [];
    }
    return stream.audioTracks || [];
  };

  const renderAudioOptions = () => {
    const tracks = getTracksForSelectedVariant();
    if (tracks.length <= 1) {
      if (audioSelect) {
        audioSelect.remove();
        audioSelect = null;
      }
      return;
    }
    if (!audioSelect) {
      audioSelect = document.createElement('select');
      audioSelect.className = 'select';
      audioSelect.style.maxWidth = '130px';
      audioSelect.addEventListener('change', () => {
        audioUserChanged = true;
        state.selectedAudios.set(stream.id, audioSelect.value);
      });
      controls.insertBefore(audioSelect, dlBtn);
    }
    audioSelect.innerHTML = '';
    const savedAudio = state.selectedAudios.get(stream.id);
    let pickedDefault = false;
    tracks.forEach((a) => {
      const opt = document.createElement('option');
      const val = a.builtIn ? '__builtin__' : (a.url || a.id || '');
      opt.value = val;
      opt.dataset.lang = a.language || '';
      opt.textContent = `🔊 ${a.name || a.language || 'Audio'}${a.builtIn ? ' (Built-in)' : ''}`;
      if (savedAudio !== undefined) {
        if (val === savedAudio) opt.selected = true;
      } else if (a.isDefault && !pickedDefault) {
        opt.selected = true;
        pickedDefault = true;
      }
      audioSelect.appendChild(opt);
    });
  };

  if (variantSelect) {
    variantSelect.addEventListener('change', () => {
      state.selectedVariants.set(stream.id, variantSelect.value);
      renderAudioOptions();
    });
  }

  const isUnsupportedLiveDash = stream.kind === 'dash' && stream.isLive;
  const dlBtn = document.createElement('button');
  dlBtn.className = stream.isLive ? 'btn btn-amber' : 'btn btn-primary';
  dlBtn.disabled = Boolean(stream.hasDrm || isUnsupportedLiveDash);
  dlBtn.textContent = stream.hasDrm
    ? 'DRM Protected'
    : isUnsupportedLiveDash
      ? 'Use MSE Capture'
      : stream.isLive
        ? '● Record Live'
        : '⬇ Download';

  controls.appendChild(dlBtn);
  renderAudioOptions();

  dlBtn.addEventListener('click', async () => {
    showError('');
    await ensureCustomFolderPermissionOnGesture();
    dlBtn.disabled = true;
    const origText = dlBtn.textContent;
    dlBtn.textContent = 'Starting…';
    try {
      const payload = {
        type: 'UI_START_DOWNLOAD',
        tabId: state.tabId,
        streamId: stream.id,
        title: titleForStream(stream),
        variantId: variantSelect ? variantSelect.value : null,
      };
      if (audioSelect && audioSelect.value && audioUserChanged) {
        const chosenOpt = audioSelect.selectedOptions[0];
        if (chosenOpt?.dataset?.lang) payload.audioLanguage = chosenOpt.dataset.lang;
        if (stream.kind === 'dash') payload.audioTrackId = audioSelect.value;
        else payload.audioTrackUrl = audioSelect.value;
      }
      const res = await chrome.runtime.sendMessage(payload);
      if (!res?.ok) {
        showError(res?.error || 'Could not start download');
      } else if (res.job?.cancelled) {
        showToast('Save cancelled');
      } else {
        showToast(stream.isLive ? 'Live recording started' : 'Download started');
        await refreshJobsOnly();
      }
    } catch (err) {
      showError(err?.message || 'Failed to start download');
    } finally {
      dlBtn.disabled = Boolean(stream.hasDrm || isUnsupportedLiveDash);
      dlBtn.textContent = origText;
    }
  });

  return card;
}

/**
 * In-place job card updater — updates progress bar, text, and stats WITHOUT
 * destroying buttons on every 250ms tick so clicks on Cancel / Pause / Stop & Save
 * are NEVER swallowed
 */
function computeJobViewModel(job) {
  const pct = Math.min(100, Math.round((job.progress || 0) * 100));
  const isActive = job.status === 'downloading' || job.status === 'paused';
  const isRecording = job.phase === 'recording' && isActive;
  const isRemuxing = job.phase === 'remuxing' && isActive;

  let fillClass = 'progress-fill';
  if (isRecording) fillClass += ' recording';
  else if (isRemuxing) fillClass += ' remuxing';
  else if (job.status === 'complete') fillClass += ' done';
  else if (job.status === 'error') fillClass += ' error';

  const pillClass =
    job.status === 'complete' || job.status === 'ready' ? 'pill-hls' :
    job.status === 'error' ? 'pill-drm' :
    isRecording ? 'pill-live' : 'pill-direct';
  const pillText =
    isRecording ? 'REC' :
    isRemuxing ? 'MUX' :
    job.status === 'complete' ? 'DONE' :
    job.status === 'ready' ? 'READY' :
    job.status === 'error' ? 'ERR' : `${pct}%`;

  const statsParts = [];
  if (job.qualityLabel) statsParts.push(job.qualityLabel);
  if (job.downloadedBytes > 0) statsParts.push(formatBytes(job.downloadedBytes));
  if (isActive && job.speedBytesPerSec > 0) statsParts.push(formatSpeed(job.speedBytesPerSec));
  if (isActive && job.totalUnits > 0 && job.kind !== 'direct') {
    statsParts.push(`${job.completedUnits}/${job.totalUnits} segs`);
  }
  if (isActive && job.etaSec > 0) statsParts.push(`ETA ${formatDuration(job.etaSec)}`);
  if (isRecording && job.recordedDuration > 0) statsParts.push(formatDuration(job.recordedDuration));
  if (isRecording && job.elapsedSec > 0 && !job.recordedDuration) statsParts.push(formatDuration(job.elapsedSec));

  const actionStateKey = `${job.status}|${job.phase}|${isRecording}|${job.storageErrorCode || ''}`;
  return { pct, isActive, isRecording, isRemuxing, fillClass, pillClass, pillText, statsText: statsParts.join(' · '), actionStateKey };
}

function createJobCardElement(job) {
  const el = document.createElement('div');
  el.className = 'job-card';
  el.dataset.jobId = job.jobId;
  el.innerHTML = `
    <div class="job-top">
      <div>
        <div class="job-title"></div>
        <div class="job-sub job-status-text"></div>
      </div>
      <span class="pill job-pill"></span>
    </div>
    <div class="progress-track">
      <div class="progress-fill"></div>
    </div>
    <div class="job-actions">
      <span class="job-sub job-stats-text"></span>
      <div class="job-btns"></div>
    </div>
  `;
  updateJobCardInPlace(el, job);
  return el;
}

function updateJobCardInPlace(el, job) {
  const vm = computeJobViewModel(job);
  el.querySelector('.job-title').textContent = job.title || 'video';
  el.querySelector('.job-status-text').textContent = job.statusText || job.status;
  const pill = el.querySelector('.job-pill');
  pill.className = `pill job-pill ${vm.pillClass}`;
  pill.textContent = vm.pillText;

  const fill = el.querySelector('.progress-fill');
  fill.className = vm.fillClass;
  fill.style.width = `${job.status === 'complete' ? 100 : vm.pct}%`;
  el.querySelector('.job-stats-text').textContent = vm.statsText;

  // Only rebuild buttons when job status/phase actually changes
  if (el.dataset.actionState !== vm.actionStateKey) {
    el.dataset.actionState = vm.actionStateKey;
    const btns = el.querySelector('.job-btns');
    btns.innerHTML = '';

    if (vm.isRecording) {
      const stopBtn = document.createElement('button');
      stopBtn.className = 'btn btn-primary btn-sm';
      stopBtn.textContent = '■ Stop & Save';
      stopBtn.addEventListener('click', () => sendJobAction(job.jobId, 'stop'));
      btns.appendChild(stopBtn);
    } else if (job.status === 'downloading' && !vm.isRemuxing && job.phase !== 'saving' && job.engine !== 'companion') {
      const pauseBtn = document.createElement('button');
      pauseBtn.className = 'btn btn-sm';
      pauseBtn.textContent = 'Pause';
      pauseBtn.addEventListener('click', () => sendJobAction(job.jobId, 'pause'));
      btns.appendChild(pauseBtn);
    } else if (job.status === 'paused') {
      const resumeBtn = document.createElement('button');
      resumeBtn.className = 'btn btn-primary btn-sm';
      resumeBtn.textContent = 'Resume';
      resumeBtn.addEventListener('click', () => sendJobAction(job.jobId, 'resume'));
      btns.appendChild(resumeBtn);
    }

    if (vm.isActive && job.phase !== 'saving') {
      const cancelBtn = document.createElement('button');
      cancelBtn.className = 'btn btn-danger btn-sm';
      cancelBtn.textContent = 'Cancel';
      cancelBtn.addEventListener('click', () => sendJobAction(job.jobId, 'cancel'));
      btns.appendChild(cancelBtn);
    } else if (!vm.isActive) {
      if (job.status === 'ready' && job.canSaveAgain) {
        const saveAgainBtn = document.createElement('button');
        saveAgainBtn.className = 'btn btn-primary btn-sm';
        saveAgainBtn.textContent = '⬇ Save Again';
        saveAgainBtn.addEventListener('click', () => sendJobAction(job.jobId, 'save_again'));
        btns.appendChild(saveAgainBtn);
      }
      if (job.canRetry && (job.status === 'error' || job.status === 'cancelled')) {
        const retryBtn = document.createElement('button');
        retryBtn.className = 'btn btn-primary btn-sm';
        retryBtn.textContent = '↻ Resume';
        retryBtn.addEventListener('click', () => sendJobAction(job.jobId, 'retry'));
        btns.appendChild(retryBtn);

        if (job.engine === 'companion' && job.storageErrorCode) {
          const relocateBtn = document.createElement('button');
          relocateBtn.className = 'btn btn-amber btn-sm';
          relocateBtn.textContent = '📁 Save Elsewhere';
          relocateBtn.title = 'Restart download into your currently available folder (or Downloads)';
          relocateBtn.addEventListener('click', () => sendJobAction(job.jobId, 'retry_elsewhere'));
          btns.appendChild(relocateBtn);
        }
      }
      const rmBtn = document.createElement('button');
      rmBtn.className = 'btn btn-sm';
      rmBtn.textContent = 'Dismiss';
      rmBtn.addEventListener('click', () => sendJobAction(job.jobId, 'remove'));
      btns.appendChild(rmBtn);
    }
  }
}

function syncJobListContainer(container, list, emptyHtml) {
  if (list.length === 0) {
    if (!container.querySelector('.empty-state')) {
      container.innerHTML = emptyHtml || '';
    }
    return;
  }

  const emptyEl = container.querySelector('.empty-state');
  if (emptyEl) emptyEl.remove();

  const wantedIds = new Set(list.map((j) => j.jobId));
  const existingMap = new Map();
  for (const child of Array.from(container.children)) {
    const jid = child.dataset?.jobId;
    if (!jid || !wantedIds.has(jid)) {
      child.remove();
    } else {
      existingMap.set(jid, child);
    }
  }

  list.forEach((job, idx) => {
    let card = existingMap.get(job.jobId);
    if (card) {
      updateJobCardInPlace(card, job);
    } else {
      card = createJobCardElement(job);
    }
    const currentAtIdx = container.children[idx];
    if (currentAtIdx !== card) {
      container.insertBefore(card, currentAtIdx || null);
    }
  });
}

async function sendJobAction(jobId, action) {
  if (action === 'save_again') await ensureCustomFolderPermissionOnGesture();
  const res = await chrome.runtime.sendMessage({ type: 'UI_JOB_ACTION', jobId, action }).catch(() => null);
  if (res && !res.ok && res.error) {
    showError(res.error);
  }
  await refreshJobsOnly();
}

let lastStreamsRenderSig = '';

function renderStreams() {
  const sig = JSON.stringify({
    comp: state.companionOnline,
    drm: state.drmDetected ? state.drmSystem : '',
    mse: state.mseActive ? state.mseTracks.length : -1,
    pref: state.settings.preferredQuality,
    streams: state.streams.map((s) => [s.id, s.url, s.probed, s.maxQualityTier, s.duration, s.size, s.variants?.length || 0, s.audioTracks?.length || 0, s.isLive, s.hasDrm, s.isCurrentPage, s.isNowPlaying, s.title]),
    showEarlier: state.showEarlier,
  });
  if (sig === lastStreamsRenderSig) return;
  lastStreamsRenderSig = sig;

  const list = $('streamList');
  list.innerHTML = '';
  const current = state.streams.filter((s) => s.isCurrentPage);
  const earlier = state.streams.filter((s) => !s.isCurrentPage);
  $('streamsCount').textContent = String(current.length);

  if (state.drmDetected) {
    $('drmBanner').classList.remove('hidden');
    $('drmBannerText').textContent =
      `DRM-protected playback detected (${state.drmSystem || 'EME'}). Encrypted DRM streams cannot be scraped.`;
  } else {
    $('drmBanner').classList.add('hidden');
  }

  if (state.mseActive) {
    $('mseStatusTag').textContent = `${state.mseTracks.length || 1} track(s) active`;
    $('mseStatusTag').className = 'pill pill-aes';
  } else {
    $('mseStatusTag').textContent = 'Standby';
    $('mseStatusTag').className = 'pill pill-meta';
  }
  $('startMseBtn').disabled = state.drmDetected;

  if (current.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'empty-state';
    empty.innerHTML = `
      <h3>No stream URLs detected yet</h3>
      <p>Play the video for a second or two and it will show up here — or use <strong>MSE Stream Capture</strong> below for blob players.</p>
    `;
    list.appendChild(empty);
  }

  current.forEach((s, idx) => list.appendChild(renderStreamCard(s, idx)));
  if (earlier.length > 0) list.appendChild(renderEarlierSection(earlier, current.length === 0));
}

function renderEarlierSection(earlier, forceOpen) {
  const open = forceOpen || state.showEarlier;
  const section = document.createElement('div');
  section.className = 'earlier-section';

  const head = document.createElement('div');
  head.className = 'earlier-head';
  const toggle = document.createElement('button');
  toggle.className = 'earlier-toggle';
  toggle.setAttribute('aria-expanded', String(open));
  toggle.textContent = `${open ? '▾' : '▸'} Earlier in this tab (${earlier.length})`;
  toggle.disabled = forceOpen;
  toggle.addEventListener('click', () => {
    state.showEarlier = !state.showEarlier;
    renderStreams();
  });
  const clear = document.createElement('button');
  clear.className = 'btn btn-sm';
  clear.textContent = 'Clear';
  clear.addEventListener('click', async () => {
    const res = await chrome.runtime.sendMessage({ type: 'UI_CLEAR_EARLIER_STREAMS', tabId: state.tabId }).catch(() => null);
    if (res?.ok) {
      state.streams = res.streams;
      renderStreams();
    }
  });
  head.append(toggle, clear);
  section.appendChild(head);
  if (open) earlier.forEach((s) => section.appendChild(renderStreamCard(s, -1)));
  return section;
}

const refreshClearHistory = setupClearHistory({
  button: $('clearHistoryBtn'),
  confirmBox: $('clearHistoryConfirm'),
  getJobs: () => state.jobs,
  onCleared: (jobs) => {
    state.jobs = jobs || [];
    renderJobs();
  },
  showToast,
});

function renderJobs() {
  refreshClearHistory();
  const activeCount = state.jobs.filter((j) => j.status === 'downloading' || j.status === 'paused').length;
  $('downloadsCount').textContent = String(activeCount || state.jobs.length);

  syncJobListContainer(
    $('jobsList'),
    state.jobs,
    `<div class="empty-state">
      <h3>No downloads yet</h3>
      <p>Click Download on any stream to start. Downloads continue in the background even if you close this popup.</p>
    </div>`
  );

  const inline = $('inlineActiveJobs');
  const activeJobs = state.jobs
    .filter((j) => j.status === 'downloading' || j.status === 'paused' || j.status === 'ready')
    .slice(0, 2);
  inline.classList.toggle('hidden', activeJobs.length === 0);
  syncJobListContainer(inline, activeJobs, '');
}

async function ensureCustomFolderPermissionOnGesture() {
  if (state.settings.saveMode !== 'folder') return;
  const handle = await getSavedDirHandle();
  if (!handle) return;
  const perm = await queryDirPermission(handle);
  if (perm !== 'granted') {
    await requestDirPermission(handle);
  }
}

function renderSettings() {
  $('setPreferCompanion').checked = state.settings.preferCompanion !== false;
  $('setInstantClick').checked = Boolean(state.settings.instantClick);
  $('setConcurrency').value = String(state.settings.concurrency || 8);
  $('concurrencyVal').textContent = String(state.settings.concurrency || 8);
  $('setQuality').value = state.settings.preferredQuality || 'best';
  $('setMaxWasmMb').value = String(Number.isFinite(state.settings.maxWasmMb) ? state.settings.maxWasmMb : 300);
  const saveMode = state.settings.saveMode || 'auto';
  $('setSaveMode').value = saveMode;
  $('quickAskSaveAs').checked = saveMode === 'ask';
  $('quickAskLabel').textContent = state.companionOnline && state.settings.preferCompanion !== false
    ? 'Ask where to save (Save As upfront)'
    : 'Ask where to save (when ready)';

  const folderDisplay = state.companionOnline && state.companionDir
    ? state.companionDir
    : (state.settings.customFolderName ? `📁 ${state.settings.customFolderName}` : 'Downloads');

  $('quickSaveDest').textContent =
    saveMode === 'ask' ? 'Ask every time' :
    saveMode === 'folder' ? folderDisplay :
    state.companionOnline && state.companionDir
      ? (state.settings.subfolder ? `${state.companionDir}\\${state.settings.subfolder}` : state.companionDir)
      : (state.settings.subfolder ? `Downloads/${state.settings.subfolder}` : 'Downloads');

  $('subfolderRow').classList.toggle('hidden', saveMode === 'folder');
  $('customFolderRow').classList.toggle('hidden', saveMode !== 'folder');
  $('customFolderLabel').textContent = state.companionOnline && state.companionDir
    ? `📁 ${state.companionDir}`
    : state.settings.customFolderName
      ? `📁 ${state.settings.customFolderName}`
      : 'No folder chosen yet';
  $('setSubfolder').value = state.settings.subfolder || '';
  $('setCompanionUrl').value = state.settings.companionUrl || 'http://127.0.0.1:47892';
  $('setCompanionToken').value = state.settings.companionToken || '';
}

const refreshConnect = setupConnectCompanion({
  box: $('connectBox'),
  text: $('connectText'),
  button: $('connectBtn'),
  onConnected: () => loadTabState().then(checkCompanion),
  showToast,
});

async function checkCompanion() {
  const res = await chrome.runtime.sendMessage({ type: 'UI_CHECK_COMPANION' }).catch(() => ({ online: false }));
  refreshConnect(res);
  state.companionOnline = Boolean(res?.online);
  state.companionDir = res?.downloadsDir || '';
  state.companionFreeBytes = Number(res?.freeBytes) || 0;
  state.companionStorageWarning = res?.storageWarning || '';
  state.companionAutoStart = Boolean(res?.autoStartEnabled);
  $('setAutoStart').checked = state.companionAutoStart;
  $('setAutoStart').disabled = !state.companionOnline;
  $('companionDot').classList.toggle('online', state.companionOnline);
  $('companionStatusText').textContent = state.companionOnline
    ? `Online (${res.ytdlpVersion || 'yt-dlp'}${res.ffmpegInstalled ? ' + ffmpeg' : ''})`
    : res?.authRequired
      ? 'Not connected'
      : 'Offline';
  $('companionBar').classList.toggle('hidden', !state.companionOnline);
  if (state.companionOnline && state.companionStorageWarning) {
    $('storageWarnText').textContent = state.companionStorageWarning;
    $('storageWarnBanner').classList.remove('hidden');
  } else {
    $('storageWarnBanner').classList.add('hidden');
  }
  if (state.companionOnline && $('companionBarSub')) {
    const freeStr = state.companionFreeBytes > 0 ? ` (${formatBytes(state.companionFreeBytes)} free)` : '';
    $('companionBarSub').textContent = state.settings.preferCompanion !== false
      ? `Default · MP4 + resume → ${state.companionDir || 'Downloads'}${freeStr}`
      : 'Online (manual mode — enable Default in Settings)';
  }
  renderSettings();
  renderStreams();
}

async function loadTabState() {
  const res = await chrome.runtime.sendMessage({ type: 'UI_GET_TAB_STATE' }).catch(() => null);
  if (!res?.ok) {
    $('tabHostLabel').textContent = res?.error || 'Unavailable tab';
    return;
  }
  state.tabId = res.tabId;
  state.pageUrl = res.pageUrl || '';
  state.suggestedTitle = res.suggestedTitle || 'video';
  state.streams = res.streams || [];
  state.mseActive = Boolean(res.mseActive);
  state.mseTracks = res.mseTracks || [];
  state.drmDetected = Boolean(res.drmDetected);
  state.drmSystem = res.drmSystem || '';
  state.jobs = res.jobs || [];
  if (res.settings) state.settings = { ...state.settings, ...res.settings };

  try {
    $('tabHostLabel').textContent = state.pageUrl ? new URL(state.pageUrl).hostname : 'Active tab';
  } catch {
    $('tabHostLabel').textContent = 'Active tab';
  }

  // A filename typed for one video must not carry over to the next one opened in this tab
  if (state.titleEditedFor !== state.pageUrl) state.titleEdited = false;
  if (!state.titleEdited) {
    $('titleInput').value = state.suggestedTitle;
  }

  scheduleEmptyRescan();
  renderStreams();
  renderJobs();
  renderSettings();
}

// Some players start without any event we can observe, so look again for a while if nothing was found
let emptyRescansLeft = 10;
let emptyRescanTimer = null;
function scheduleEmptyRescan() {
  clearTimeout(emptyRescanTimer);
  if (state.streams.some((s) => s.isCurrentPage) || emptyRescansLeft <= 0) return;
  emptyRescansLeft--;
  emptyRescanTimer = setTimeout(loadTabState, 2000);
}

async function refreshJobsOnly() {
  const res = await chrome.runtime.sendMessage({ type: 'UI_GET_JOBS' }).catch(() => null);
  if (res?.ok) {
    state.jobs = res.jobs || [];
    renderJobs();
  }
}

// Event bindings
document.querySelectorAll('.tab-btn').forEach((btn) => {
  btn.addEventListener('click', () => switchTab(btn.dataset.tab));
});

$('titleInput').addEventListener('input', () => {
  state.titleEdited = true;
  state.titleEditedFor = state.pageUrl;
});

$('resetTitleBtn').addEventListener('click', () => {
  state.titleEdited = false;
  $('titleInput').value = state.suggestedTitle;
});

$('quickAskSaveAs').addEventListener('change', async (e) => {
  // Unticking goes back to the previous choice, so a custom folder is not lost
  const previous = state.settings.saveModeBeforeAsk || 'auto';
  await saveSettingPatch({ saveMode: e.target.checked ? 'ask' : previous });
  renderSettings();
  showToast(e.target.checked ? 'Will ask where to save each video' : `Saving to ${$('quickSaveDest').textContent}`);
});

$('rescanBtn').addEventListener('click', async () => {
  await loadTabState();
  showToast('Tab rescanned');
});

$('openManagerBtn').addEventListener('click', () => {
  const q = state.tabId ? `?tabId=${state.tabId}` : '';
  chrome.tabs.create({ url: chrome.runtime.getURL(`manager.html${q}`) });
});

$('startMseBtn').addEventListener('click', async () => {
  showError('');
  await ensureCustomFolderPermissionOnGesture();
  const res = await chrome.runtime.sendMessage({
    type: 'UI_START_MSE_CAPTURE',
    tabId: state.tabId,
    title: $('titleInput').value.trim() || state.suggestedTitle,
    restartFromZero: $('mseRestartCheck').checked,
  });
  if (!res?.ok) {
    showError(res?.error || 'Could not start MSE capture');
  } else {
    showToast('MSE capture active — click Stop & Save when done');
    await refreshJobsOnly();
  }
});

$('sendPageCompanionBtn').addEventListener('click', async () => {
  showError('');
  const res = await chrome.runtime.sendMessage({
    type: 'UI_SEND_COMPANION',
    tabId: state.tabId,
    url: state.pageUrl,
    pageUrl: state.pageUrl,
    title: $('titleInput').value.trim() || state.suggestedTitle,
    maxHeight: getPreferredMaxHeight(),
    qualityLabel: getPreferredQualityLabel(),
    headers: { referer: state.pageUrl },
  });
  if (res?.ok) showToast('Page sent to yt-dlp Companion!');
  else showError(res?.error || 'Companion rejected request');
});

async function saveSettingPatch(patch) {
  const res = await chrome.runtime.sendMessage({ type: 'UI_SAVE_SETTINGS', patch });
  if (res?.ok) state.settings = res.settings;
}

$('setPreferCompanion').addEventListener('change', async (e) => {
  await saveSettingPatch({ preferCompanion: e.target.checked });
  checkCompanion();
  showToast(e.target.checked ? 'Native Engine set as default' : 'Browser Engine set as default');
});

$('setAutoStart').addEventListener('change', async (e) => {
  const res = await chrome.runtime.sendMessage({
    type: 'UI_SET_COMPANION_AUTOSTART',
    enabled: e.target.checked,
  }).catch(() => null);
  if (res?.ok) {
    state.companionAutoStart = Boolean(res.autoStartEnabled);
    showToast(state.companionAutoStart ? 'Windows auto-start enabled' : 'Windows auto-start disabled');
  } else {
    e.target.checked = state.companionAutoStart;
    showToast(res?.error || 'Could not update Windows auto-start');
  }
});

$('setInstantClick').addEventListener('change', async (e) => {
  await saveSettingPatch({ instantClick: e.target.checked });
  showToast(e.target.checked ? 'Instant 1-Click Mode enabled' : 'Popup mode restored');
});

$('setConcurrency').addEventListener('input', (e) => {
  $('concurrencyVal').textContent = e.target.value;
});
$('setConcurrency').addEventListener('change', (e) => {
  saveSettingPatch({ concurrency: parseInt(e.target.value, 10) || 8 });
});

$('setQuality').addEventListener('change', async (e) => {
  await saveSettingPatch({ preferredQuality: e.target.value });
  state.selectedVariants.clear();
  renderStreams();
});

$('setMaxWasmMb').addEventListener('change', (e) => {
  saveSettingPatch({ maxWasmMb: parseInt(e.target.value, 10) });
  showToast('RAM guard updated');
});

$('setSaveMode').addEventListener('change', async (e) => {
  const mode = e.target.value;
  await saveSettingPatch({ saveMode: mode });
  renderSettings();
  if (mode === 'folder' && !state.settings.customFolderName) {
    chrome.tabs.create({ url: chrome.runtime.getURL('manager.html?pickFolder=1') });
  } else {
    showToast('Download location mode updated');
  }
});

$('pickFolderBtn').addEventListener('click', async () => {
  if (state.companionOnline) {
    const res = await chrome.runtime.sendMessage({ type: 'UI_PICK_COMPANION_FOLDER' }).catch(() => null);
    if (res?.ok && !res.cancelled && res.downloadsDir) {
      state.companionDir = res.downloadsDir;
      await saveSettingPatch({ saveMode: 'folder', customFolderName: res.downloadsDir });
      await checkCompanion();
      showToast(`Save folder set: ${res.downloadsDir}`);
    }
    return;
  }
  chrome.tabs.create({ url: chrome.runtime.getURL('manager.html?pickFolder=1') });
});

$('setSubfolder').addEventListener('change', (e) => {
  saveSettingPatch({ subfolder: e.target.value.trim() });
  showToast('Subfolder saved');
});

$('setCompanionUrl').addEventListener('change', (e) => {
  saveSettingPatch({ companionUrl: e.target.value.trim() || 'http://127.0.0.1:47892' });
});

$('setCompanionToken').addEventListener('change', (e) => {
  saveSettingPatch({ companionToken: e.target.value.trim() });
});

$('testCompanionBtn').addEventListener('click', async () => {
  await saveSettingPatch({
    companionUrl: $('setCompanionUrl').value.trim() || 'http://127.0.0.1:47892',
    companionToken: $('setCompanionToken').value.trim(),
  });
  await checkCompanion();
  showToast(state.companionOnline ? 'Companion connected!' : 'Companion offline or invalid token');
});

let refreshStreamsDebounce = null;
chrome.runtime.onMessage.addListener((msg) => {
  if (!msg || !msg.type) return;
  if (msg.type === 'TAB_STREAMS' && msg.tabId === state.tabId && Array.isArray(msg.streams)) {
    // Apply background probe completion directly without triggering another full tab rescan
    state.streams = msg.streams;
    renderStreams();
  } else if (msg.type === 'TAB_STREAMS_UPDATED' && msg.tabId === state.tabId) {
    // Debounce stream updates so rapid page events never spam scans
    clearTimeout(refreshStreamsDebounce);
    refreshStreamsDebounce = setTimeout(() => loadTabState(), 350);
  } else if (msg.type === 'JOBS_UPDATED' && Array.isArray(msg.jobs)) {
    state.jobs = msg.jobs;
    renderJobs();
  } else if (msg.type === 'JOB_PROGRESS' && msg.job) {
    const idx = state.jobs.findIndex((j) => j.jobId === msg.job.jobId);
    if (idx >= 0) {
      const prevStatus = state.jobs[idx].status;
      state.jobs[idx] = msg.job;
      if (prevStatus === msg.job.status) {
        // Update ONLY the single changed job card instead of scanning/syncing every card
        const c1 = $('jobsList')?.querySelector(`.job-card[data-job-id="${CSS.escape(msg.job.jobId)}"]`);
        if (c1) updateJobCardInPlace(c1, msg.job);
        const c2 = $('inlineActiveJobs')?.querySelector(`.job-card[data-job-id="${CSS.escape(msg.job.jobId)}"]`);
        if (c2) updateJobCardInPlace(c2, msg.job);
        return;
      }
    } else {
      state.jobs.unshift(msg.job);
    }
    renderJobs();
  }
});

loadTabState().then(() => checkCompanion());
