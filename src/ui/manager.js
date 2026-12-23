import { setupClearHistory } from './clearHistory.js';
import { setupConnectCompanion } from './connectCompanion.js';
import { formatBytes, formatDuration } from '../core/mediaClassifier.js';
import { formatBadgeQuality, getQualityTier, pickVariantByQualityPref } from '../core/hlsParser.js';
import {
  getSavedDirHandle,
  saveDirHandle,
  clearSavedDirHandle,
  queryDirPermission,
  requestDirPermission,
} from '../core/folderStore.js';

const $ = (id) => document.getElementById(id);
const params = new URLSearchParams(location.search);
const targetTabId = params.get('tabId') ? parseInt(params.get('tabId'), 10) : null;

let jobs = [];
let settings = {};
let tabTitle = 'video';
let companionOnline = false;
let companionDir = '';
let companionFreeBytes = 0;
let companionStorageWarning = '';

function showToast(msg) {
  const el = $('toast');
  el.textContent = msg;
  el.classList.remove('hidden');
  clearTimeout(showToast._t);
  showToast._t = setTimeout(() => el.classList.add('hidden'), 3000);
}

function escapeHtml(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

async function ensureCustomFolderPerm() {
  if (settings.saveMode !== 'folder') return;
  const h = await getSavedDirHandle();
  if (h && (await queryDirPermission(h)) !== 'granted') {
    await requestDirPermission(h);
  }
}

function createManagerJobCard(job) {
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
  updateManagerJobCard(el, job);
  return el;
}

function updateManagerJobCard(el, job) {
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
    job.status === 'complete' ? 'pill-hls' :
    job.status === 'error' ? 'pill-drm' :
    isRecording ? 'pill-live' : 'pill-direct';
  const pillText = isRecording ? 'REC' : isRemuxing ? 'MUX' : job.status === 'complete' ? 'DONE' : job.status === 'error' ? 'ERR' : `${pct}%`;

  const meta = [
    job.kind?.toUpperCase(),
    job.qualityLabel,
    job.downloadedBytes ? formatBytes(job.downloadedBytes) : '',
    isActive && job.speedBytesPerSec ? `${formatBytes(job.speedBytesPerSec)}/s` : '',
    isActive && job.totalUnits && job.kind !== 'direct' ? `${job.completedUnits}/${job.totalUnits} segs` : '',
    isActive && job.etaSec ? `ETA ${formatDuration(job.etaSec)}` : '',
    job.outputFilename ? `→ ${job.outputFilename}` : '',
  ].filter(Boolean).join(' · ');

  el.querySelector('.job-title').textContent = job.title || 'video';
  el.querySelector('.job-status-text').textContent = job.statusText || job.status;
  const pill = el.querySelector('.job-pill');
  pill.className = `pill job-pill ${pillClass}`;
  pill.textContent = pillText;
  const fill = el.querySelector('.progress-fill');
  fill.className = fillClass;
  fill.style.width = `${job.status === 'complete' ? 100 : pct}%`;
  el.querySelector('.job-stats-text').textContent = meta;

  const stateKey = `${job.status}|${job.phase}|${isRecording}|${job.storageErrorCode || ''}`;
  if (el.dataset.actionState !== stateKey) {
    el.dataset.actionState = stateKey;
    const btns = el.querySelector('.job-btns');
    btns.innerHTML = '';
    const act = async (action) => {
      if (action === 'save_again') await ensureCustomFolderPerm();
      await chrome.runtime.sendMessage({ type: 'UI_JOB_ACTION', jobId: job.jobId, action });
      await refreshAll();
    };

    if (isRecording) {
      const b = document.createElement('button');
      b.className = 'btn btn-primary btn-sm';
      b.textContent = '■ Stop & Save';
      b.onclick = () => act('stop');
      btns.appendChild(b);
    } else if (job.status === 'downloading' && !isRemuxing && job.phase !== 'saving' && job.engine !== 'companion') {
      const b = document.createElement('button');
      b.className = 'btn btn-sm';
      b.textContent = 'Pause';
      b.onclick = () => act('pause');
      btns.appendChild(b);
    } else if (job.status === 'paused') {
      const b = document.createElement('button');
      b.className = 'btn btn-primary btn-sm';
      b.textContent = 'Resume';
      b.onclick = () => act('resume');
      btns.appendChild(b);
    }

    if (isActive && job.phase !== 'saving') {
      const b = document.createElement('button');
      b.className = 'btn btn-danger btn-sm';
      b.textContent = 'Cancel';
      b.onclick = () => act('cancel');
      btns.appendChild(b);
    } else if (!isActive) {
      if (job.status === 'ready' && job.canSaveAgain) {
        const sb = document.createElement('button');
        sb.className = 'btn btn-primary btn-sm';
        sb.textContent = '⬇ Save Again';
        sb.onclick = () => act('save_again');
        btns.appendChild(sb);
      }
      if (job.canRetry && (job.status === 'error' || job.status === 'cancelled')) {
        const rb = document.createElement('button');
        rb.className = 'btn btn-primary btn-sm';
        rb.textContent = '↻ Resume';
        rb.onclick = () => act('retry');
        btns.appendChild(rb);

        if (job.engine === 'companion' && job.storageErrorCode) {
          const reloc = document.createElement('button');
          reloc.className = 'btn btn-amber btn-sm';
          reloc.textContent = '📁 Save Elsewhere';
          reloc.title = 'Restart download into your currently available folder (or Downloads)';
          reloc.onclick = () => act('retry_elsewhere');
          btns.appendChild(reloc);
        }
      }
      const b = document.createElement('button');
      b.className = 'btn btn-sm';
      b.textContent = 'Remove';
      b.onclick = () => act('remove');
      btns.appendChild(b);
    }
  }
}

const refreshClearHistory = setupClearHistory({
  button: $('mClearHistoryBtn'),
  confirmBox: $('mClearHistoryConfirm'),
  getJobs: () => jobs,
  onCleared: (left) => {
    jobs = left || [];
    renderJobs();
  },
  showToast,
});

function renderJobs() {
  refreshClearHistory();
  $('mJobsCount').textContent = `${jobs.length} job${jobs.length === 1 ? '' : 's'}`;
  const container = $('mJobsList');

  if (jobs.length === 0) {
    if (!container.querySelector('.empty-state')) {
      container.innerHTML = `
        <div class="empty-state">
          <h3>Queue is empty</h3>
          <p>Start a download from any tab via the StreamGrab toolbar icon, or paste a stream URL above.</p>
        </div>
      `;
    }
    return;
  }

  const emptyEl = container.querySelector('.empty-state');
  if (emptyEl) emptyEl.remove();

  const wantedIds = new Set(jobs.map((j) => j.jobId));
  const existing = new Map();
  for (const child of Array.from(container.children)) {
    const jid = child.dataset?.jobId;
    if (!jid || !wantedIds.has(jid)) child.remove();
    else existing.set(jid, child);
  }

  jobs.forEach((job, idx) => {
    let card = existing.get(job.jobId);
    if (card) updateManagerJobCard(card, job);
    else card = createManagerJobCard(job);
    const curr = container.children[idx];
    if (curr !== card) container.insertBefore(card, curr || null);
  });
}

async function renderSettings() {
  $('mPreferCompanion').checked = settings.preferCompanion !== false;
  $('mInstantClick').checked = Boolean(settings.instantClick);
  $('mConcurrency').value = String(settings.concurrency || 8);
  $('mConcVal').textContent = String(settings.concurrency || 8);
  $('mQuality').value = settings.preferredQuality || 'best';
  $('mMaxWasmMb').value = String(Number.isFinite(settings.maxWasmMb) ? settings.maxWasmMb : 300);
  const saveMode = settings.saveMode || 'auto';
  $('mSaveMode').value = saveMode;
  $('mSubfolderWrap').classList.toggle('hidden', saveMode === 'folder');
  $('mCustomFolderRow').classList.toggle('hidden', saveMode !== 'folder');
  $('mSubfolder').value = settings.subfolder || '';

  if (saveMode === 'folder') {
    if (companionOnline) {
      $('mFolderName').textContent = `📁 ${companionDir || 'Downloads'}`;
      $('mFolderPerm').textContent = 'Native companion disk folder active (works on any drive)';
      return;
    }
    if (typeof window.showDirectoryPicker !== 'function') {
      $('mFolderName').textContent = 'Direct folder access is turned off in this browser';
      $('mFolderPerm').textContent = 'Start the Native Companion (recommended). In Brave you can also enable brave://flags/#file-system-access-api.';
      return;
    }
    const handle = await getSavedDirHandle();
    if (handle) {
      const perm = await queryDirPermission(handle);
      $('mFolderName').textContent = `📁 ${handle.name}`;
      $('mFolderPerm').textContent = perm === 'granted'
        ? 'Direct disk write permission active'
        : 'Click Choose Folder or Download to re-authorize after browser restart';
    } else {
      $('mFolderName').textContent = 'No custom folder selected';
      $('mFolderPerm').textContent = 'Pick any folder on any drive for direct-to-disk saving';
    }
  }
}

async function refreshTabStreams() {
  if (!targetTabId) return;
  const res = await chrome.runtime.sendMessage({ type: 'UI_GET_TAB_STATE', tabId: targetTabId }).catch(() => null);
  if (!res?.ok) return;

  $('mTabSection').classList.remove('hidden');
  tabTitle = res.suggestedTitle || 'video';
  $('mTabTitle').textContent = `Tab Streams — ${res.pageTitle || res.pageUrl || 'Tab'}`;
  const list = $('mTabStreams');
  list.innerHTML = '';

  if (!res.streams?.length) {
    list.innerHTML = `<div class="job-sub">No direct/HLS/DASH URLs sniffed on this tab yet. You can use <strong>Capture MSE from Tab</strong> above for blob players.</div>`;
    return;
  }

  for (const s of res.streams) {
    const row = document.createElement('div');
    row.className = 'setting-row';
    const disabled = Boolean(s.hasDrm || (s.kind === 'dash' && s.isLive));
    const topTier = s.maxQualityTier || getQualityTier({ width: s.maxWidth || s.width, height: s.maxHeight || s.height });
    const qLabel = topTier > 0 ? formatBadgeQuality({ qualityTier: topTier }) : '';
    const qClass = topTier >= 2160 ? 'pill-uhd' : topTier >= 1440 ? 'pill-qhd' : 'pill-meta';
    const hasHdr = Boolean(s.variants?.some((v) => v.isHdr));

    row.innerHTML = `
      <div style="min-width:0; flex:1;">
        <div class="pills" style="margin-bottom:4px;">
          <span class="pill ${s.kind === 'hls' ? 'pill-hls' : s.kind === 'dash' ? 'pill-dash' : 'pill-direct'}">${escapeHtml(s.kind)}</span>
          ${qLabel ? `<span class="pill ${qClass}">${escapeHtml(qLabel)}</span>` : ''}
          ${hasHdr ? '<span class="pill pill-hdr">HDR</span>' : ''}
          ${s.duration ? `<span class="pill pill-meta">${formatDuration(s.duration)}</span>` : ''}
          ${s.hasDrm ? '<span class="pill pill-drm">DRM</span>' : ''}
        </div>
        ${s.isCurrentPage ? '' : `<div class="stream-page-title">Earlier: ${escapeHtml(s.title)}</div>`}
        <div class="stream-url">${escapeHtml(s.url)}</div>
      </div>
      <div class="m-stream-actions" style="display:flex; align-items:center; gap:6px; flex-shrink:0;"></div>
    `;
    const actions = row.querySelector('.m-stream-actions');
    let variantSel = null;
    if (s.variants && s.variants.length > 0) {
      variantSel = document.createElement('select');
      variantSel.className = 'select';
      variantSel.style.width = '185px';
      const picked = pickVariantByQualityPref(s.variants, settings.preferredQuality);
      s.variants.forEach((v, vi) => {
        const opt = document.createElement('option');
        opt.value = v.id;
        const fps = v.frameRate && v.frameRate >= 48 ? ` ${Math.round(v.frameRate)}fps` : '';
        const codec = v.codecLabel ? ` · ${v.codecLabel}` : '';
        const hdr = v.isHdr ? ' HDR' : '';
        opt.textContent = `${vi === 0 ? '★ ' : ''}${v.label}${fps}${hdr}${codec}`;
        if (picked && v.id === picked.id) opt.selected = true;
        variantSel.appendChild(opt);
      });
      actions.appendChild(variantSel);
    }
    const dlBtn = document.createElement('button');
    dlBtn.className = 'btn btn-primary btn-sm';
    dlBtn.disabled = disabled;
    dlBtn.textContent = '⬇ Download';
    dlBtn.onclick = async () => {
      // Request custom folder permission on Tab Download click too
      await ensureCustomFolderPerm();
      const r = await chrome.runtime.sendMessage({
        type: 'UI_START_DOWNLOAD',
        tabId: targetTabId,
        streamId: s.id,
        variantId: variantSel ? variantSel.value : null,
        title: s.isCurrentPage ? tabTitle : s.title || tabTitle,
      });
      if (r?.ok) showToast('Download started');
      else showToast(r?.error || 'Failed to start');
      refreshAll();
    };
    actions.appendChild(dlBtn);
    list.appendChild(row);
  }
}

const refreshConnect = setupConnectCompanion({
  box: $('mConnectBox'),
  text: $('mConnectText'),
  button: $('mConnectBtn'),
  onConnected: () => refreshAll(),
  showToast,
});

async function refreshAll() {
  // Run companion health check and jobs fetch in parallel
  const [comp, res] = await Promise.all([
    chrome.runtime.sendMessage({ type: 'UI_CHECK_COMPANION' }).catch(() => ({ online: false })),
    chrome.runtime.sendMessage({ type: 'UI_GET_JOBS' }).catch(() => null),
  ]);
  refreshConnect(comp);
  companionOnline = Boolean(comp?.online);
  companionDir = comp?.downloadsDir || '';
  companionFreeBytes = Number(comp?.freeBytes) || 0;
  companionStorageWarning = comp?.storageWarning || '';
  $('mCompanionDot').classList.toggle('online', companionOnline);
  const freeLabel = companionOnline && companionFreeBytes > 0 ? ` · ${formatBytes(companionFreeBytes)} free` : '';
  $('mCompanionText').textContent = companionOnline
    ? `Native Engine Online (${comp.ytdlpVersion || 'yt-dlp'}${comp.ffmpegInstalled ? ' + ffmpeg' : ''}${freeLabel})`
    : comp?.authRequired
      ? 'Companion not connected'
      : 'Companion Offline';
  if (companionOnline && companionStorageWarning) {
    $('mStorageWarnText').textContent = companionStorageWarning;
    $('mStorageWarnBanner').classList.remove('hidden');
  } else {
    $('mStorageWarnBanner').classList.add('hidden');
  }

  if (res?.ok) {
    jobs = res.jobs || [];
    settings = res.settings || settings;
    renderJobs();
    await renderSettings();
  }
}

$('manualStartBtn').onclick = async () => {
  const url = $('manualUrl').value.trim();
  if (!url) return showToast('Enter a stream URL first');
  await ensureCustomFolderPerm();
  const res = await chrome.runtime.sendMessage({
    type: 'UI_START_DOWNLOAD',
    manualUrl: url,
    manualKind: $('manualKind').value || null,
    manualReferer: $('manualReferer').value.trim(),
    title: $('manualTitle').value.trim() || 'video',
  });
  if (res?.ok) {
    showToast('Download started!');
    $('manualUrl').value = '';
    refreshAll();
  } else {
    showToast(res?.error || 'Could not start download');
  }
};

$('mTabMseBtn').onclick = async () => {
  if (!targetTabId) return;
  await ensureCustomFolderPerm();
  const res = await chrome.runtime.sendMessage({
    type: 'UI_START_MSE_CAPTURE',
    tabId: targetTabId,
    title: tabTitle,
    restartFromZero: true,
  });
  if (res?.ok) showToast('MSE capture started on tab');
  else showToast(res?.error || 'MSE capture failed');
  refreshAll();
};

const savePatch = (patch) => chrome.runtime.sendMessage({ type: 'UI_SAVE_SETTINGS', patch }).then((r) => {
  if (r?.ok) settings = r.settings;
});

$('mPreferCompanion').onchange = (e) => {
  savePatch({ preferCompanion: e.target.checked });
  showToast(e.target.checked ? 'Native Engine set as default' : 'Browser Engine set as default');
};
$('mInstantClick').onchange = (e) => {
  savePatch({ instantClick: e.target.checked });
  showToast(e.target.checked ? 'Instant 1-Click Mode ON' : 'Popup Mode ON');
};
$('mConcurrency').oninput = (e) => { $('mConcVal').textContent = e.target.value; };
$('mConcurrency').onchange = (e) => savePatch({ concurrency: parseInt(e.target.value, 10) || 8 });
$('mQuality').onchange = (e) => savePatch({ preferredQuality: e.target.value });
$('mMaxWasmMb').onchange = (e) => {
  savePatch({ maxWasmMb: parseInt(e.target.value, 10) });
  showToast('RAM guard updated');
};
$('mSaveMode').onchange = async (e) => {
  await savePatch({ saveMode: e.target.value });
  await renderSettings();
  showToast('Download location mode updated');
};
$('mPickFolderBtn').onclick = async () => {
  if (companionOnline) {
    const res = await chrome.runtime.sendMessage({ type: 'UI_PICK_COMPANION_FOLDER' }).catch(() => null);
    if (res?.ok && !res.cancelled && res.downloadsDir) {
      companionDir = res.downloadsDir;
      await savePatch({ saveMode: 'folder', customFolderName: res.downloadsDir });
      await refreshAll();
      showToast(`Direct download folder set to: ${res.downloadsDir}`);
    }
    return;
  }
  if (typeof window.showDirectoryPicker !== 'function') {
    return showToast('Start the Native Companion, or in Brave enable brave://flags/#file-system-access-api');
  }
  try {
    const dirHandle = await window.showDirectoryPicker({ mode: 'readwrite' });
    await saveDirHandle(dirHandle);
    await savePatch({ saveMode: 'folder', customFolderName: dirHandle.name });
    await renderSettings();
    showToast(`Direct download folder set to: ${dirHandle.name}`);
  } catch (err) {
    if (err?.name !== 'AbortError') showToast(err?.message || 'Could not pick folder');
  }
};
$('mClearFolderBtn').onclick = async () => {
  if (companionOnline) {
    const res = await chrome.runtime.sendMessage({ type: 'UI_RESET_COMPANION_FOLDER' }).catch(() => null);
    if (res?.downloadsDir) companionDir = res.downloadsDir;
  }
  await clearSavedDirHandle();
  await savePatch({ saveMode: 'auto', customFolderName: '' });
  await refreshAll();
  showToast('Reset to default Downloads folder');
};
$('mSubfolder').onchange = (e) => {
  savePatch({ subfolder: e.target.value.trim() });
  showToast('Subfolder saved');
};

chrome.runtime.onMessage.addListener((msg) => {
  if (!msg?.type) return;
  if (msg.type === 'JOBS_UPDATED' && Array.isArray(msg.jobs)) {
    jobs = msg.jobs;
    renderJobs();
  } else if (msg.type === 'JOB_PROGRESS' && msg.job) {
    const idx = jobs.findIndex((j) => j.jobId === msg.job.jobId);
    if (idx >= 0) {
      const prevStatus = jobs[idx].status;
      jobs[idx] = msg.job;
      if (prevStatus === msg.job.status) {
        const card = $('mJobsList')?.querySelector(`.job-card[data-job-id="${CSS.escape(msg.job.jobId)}"]`);
        if (card) {
          updateManagerJobCard(card, msg.job);
          return;
        }
      }
    } else {
      jobs.unshift(msg.job);
    }
    renderJobs();
  }
});

refreshAll().then(() => {
  if (params.get('pickFolder') === '1') {
    showToast('Click "Choose Folder…" to pick your save location');
    $('mCustomFolderRow').classList.remove('hidden');
  }
});
refreshTabStreams();
