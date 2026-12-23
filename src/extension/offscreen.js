/**
 * Invisible MV3 offscreen engine (runs at tabId = -1).
 *
 * Runs browser-side downloads and MSE captures, remuxes them, and delivers the finished file to the
 * companion, the chosen folder or the browser's downloads. Closes itself after 45 idle seconds.
 */

import { DownloadController, MseCaptureSession } from '../core/downloaderEngine.js';
import { cleanupJobStorage, cleanupAllStaleStorage } from '../core/opfsStore.js';
import { getSavedDirHandle, queryDirPermission, streamBlobToDirectory } from '../core/folderStore.js';
import { sanitizeFilename } from '../core/titleCleaner.js';

const IDLE_CLOSE_MS = 45 * 1000;

const activeJobs = new Map();      // jobId -> DownloadController
const activeMse = new Map();       // jobId -> MseCaptureSession
const liveBlobUrls = new Map();    // blobUrl -> jobId
const undelivered = new Map();     // jobId -> { jobMeta, result } kept for "Save Again"
const jobBlobRefCount = new Map(); // jobId -> active blobUrl count

let inFlightFinalizations = 0;     // Keep offscreen alive during long MSE remux/save
let bgPort = null;
let idleTimer = null;

function isEngineBusy() {
  return activeJobs.size > 0 || activeMse.size > 0 || liveBlobUrls.size > 0 || inFlightFinalizations > 0;
}

function resetIdleTimer() {
  clearTimeout(idleTimer);
  if (isEngineBusy()) return;
  idleTimer = setTimeout(() => {
    if (!isEngineBusy()) {
      try { bgPort?.disconnect(); } catch { /* ignore */ }
      window.close();
    }
  }, IDLE_CLOSE_MS);
}

function trackBlobUrl(jobId, blob) {
  const url = URL.createObjectURL(blob);
  liveBlobUrls.set(url, jobId);
  jobBlobRefCount.set(jobId, (jobBlobRefCount.get(jobId) || 0) + 1);
  clearTimeout(idleTimer);
  return url;
}

function releaseBlobUrl(blobUrl, jobId) {
  try { URL.revokeObjectURL(blobUrl); } catch { /* ignore */ }
  liveBlobUrls.delete(blobUrl);
  if (!jobId) return;
  const remaining = Math.max(0, (jobBlobRefCount.get(jobId) || 1) - 1);
  if (remaining > 0) {
    jobBlobRefCount.set(jobId, remaining);
    return;
  }
  jobBlobRefCount.delete(jobId);
  undelivered.delete(jobId);
  cleanupJobStorage(jobId).catch(() => {});
}

function base64ToUint8(b64) {
  const bin = atob(b64);
  const len = bin.length;
  const out = new Uint8Array(len);
  for (let i = 0; i < len; i++) {
    out[i] = bin.charCodeAt(i);
  }
  return out;
}

function connectPort() {
  try {
    bgPort = chrome.runtime.connect({ name: 'offscreen-engine' });
    bgPort.onDisconnect.addListener(() => {
      bgPort = null;
      if (isEngineBusy()) {
        setTimeout(connectPort, 600);
      }
    });
  } catch {
    if (isEngineBusy()) {
      setTimeout(connectPort, 1000);
    }
  }
}

function notifyBackground(payload) {
  try {
    if (bgPort) {
      bgPort.postMessage(payload);
    } else {
      chrome.runtime.sendMessage(payload).catch(() => {});
    }
  } catch {
    chrome.runtime.sendMessage(payload).catch(() => {});
  }
}

connectPort();
// Skip cleaning any OPFS jobs still kept in session as ready-to-save
chrome.storage?.session?.get('sg_jobs')
  .then((data) => {
    const keepIds = (data?.sg_jobs || [])
      .filter((j) => j.status === 'ready' || j.status === 'downloading' || j.status === 'paused')
      .map((j) => j.jobId);
    return cleanupAllStaleStorage(keepIds);
  })
  .catch(() => cleanupAllStaleStorage());
resetIdleTimer();

// Accept mse-capture ports directly in offscreen so chunks aren't double-serialized through SW
chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== 'mse-capture') return;
  port.onMessage.addListener((msg) => {
    if (msg?.type === 'MSE_CHUNK' && msg.captureId && msg.base64) {
      const session = activeMse.get(msg.captureId);
      if (session) {
        session.appendChunk({
          kind: msg.kind,
          mimeType: msg.mimeType,
          bytes: base64ToUint8(msg.base64),
        }).catch(() => {});
      }
    }
  });
});

async function hasActiveCustomFolderGrant() {
  const dirHandle = await getSavedDirHandle();
  if (!dirHandle) return false;
  return (await queryDirPermission(dirHandle)) === 'granted';
}

/**
 * The companion writes to the folder picked in its own dialog, which this page has no handle for.
 * Resolves to null when there is no companion that can take a finished file.
 */
async function resolveCompanionTarget(saveMode) {
  if (saveMode === 'ask') return null;
  return await chrome.runtime
    .sendMessage({ type: 'OFFSCREEN_RESOLVE_COMPANION_TARGET', saveMode })
    .catch(() => null);
}

async function saveViaCompanion(target, { jobId, title, blob, ext, secondaryAudioBlob, secondaryAudioExt }) {
  const send = async (name, extension, body) => {
    const q = new URLSearchParams({ title: name, ext: extension, subfolder: target.subfolder || '' });
    const res = await fetch(`${target.url}/import?${q}`, {
      method: 'POST',
      headers: { ...target.headers, 'Content-Type': 'application/octet-stream' },
      body, // OPFS-backed File: streamed from disk, not loaded into memory
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.ok) throw new Error(data.error || `Companion returned HTTP ${res.status}`);
    return data;
  };
  const stem = sanitizeFilename(title || 'video', 'video');
  const main = await send(stem, ext || 'mp4', blob);
  if (secondaryAudioBlob?.size > 0) await send(`${stem}_audio`, secondaryAudioExt || 'm4a', secondaryAudioBlob);
  await cleanupJobStorage(jobId);
  return { saved: true, folderName: main.folderName, filename: main.filename };
}

/** Deliver a finished file without any dialog, or report why that was not possible. */
async function trySaveSilently(file) {
  const target = await resolveCompanionTarget(file.saveMode);
  let companionError = '';
  const viaCompanion = async () => {
    try {
      return await saveViaCompanion(target, file);
    } catch (err) {
      companionError = `Companion could not save the file (${err?.message || 'error'})`;
      return null;
    }
  };

  if (target?.hasChosenFolder || (target && file.saveMode === 'auto')) {
    const res = await viaCompanion();
    if (res) return res;
  }
  const direct = await trySaveToCustomFolder(file);
  if (direct.saved) return direct;
  if (target && !companionError) {
    const res = await viaCompanion();
    if (res) return res;
  }
  return { saved: false, fallbackNote: companionError || direct.fallbackNote };
}

async function trySaveToCustomFolder({ jobId, title, saveMode, blob, ext, secondaryAudioBlob, secondaryAudioExt }) {
  if (saveMode !== 'folder') return { saved: false, fallbackNote: '' };
  const dirHandle = await getSavedDirHandle();
  if (!dirHandle) {
    return { saved: false, fallbackNote: 'No custom folder set — saved to Brave Downloads' };
  }
  const perm = await queryDirPermission(dirHandle);
  if (perm !== 'granted') {
    return { saved: false, fallbackNote: 'Custom folder permission expired — saved to Brave Downloads' };
  }

  const cleanStem = sanitizeFilename(title || 'video', 'video');
  const cleanExt = String(ext || 'mp4').replace(/^\.+/, '').toLowerCase() || 'mp4';
  const mainSaved = await streamBlobToDirectory(dirHandle, `${cleanStem}.${cleanExt}`, blob);

  let audioSaved = null;
  if (secondaryAudioBlob && secondaryAudioBlob.size > 0) {
    const aExt = String(secondaryAudioExt || 'm4a').replace(/^\.+/, '').toLowerCase() || 'm4a';
    audioSaved = await streamBlobToDirectory(dirHandle, `${cleanStem}_audio.${aExt}`, secondaryAudioBlob);
  }

  await cleanupJobStorage(jobId);
  return {
    saved: true,
    folderName: mainSaved.folderName,
    filename: mainSaved.filename,
    audioFilename: audioSaved?.filename || '',
  };
}

function notifySaved(jobMeta, result, saved) {
  notifyBackground({
    type: 'OFFSCREEN_JOB_SAVED_DIRECTLY',
    jobId: jobMeta.jobId,
    folderName: saved.folderName,
    filename: saved.filename,
    size: result.blob.size + (result.secondaryAudioBlob?.size || 0),
    remuxNote: result.remuxNote || '',
  });
}

async function deliverJobResult(jobMeta, result) {
  let folderFallbackNote = '';
  try {
    const directRes = await trySaveSilently({
      jobId: jobMeta.jobId,
      title: jobMeta.title,
      saveMode: jobMeta.saveMode,
      blob: result.blob,
      ext: result.ext || 'mp4',
      secondaryAudioBlob: result.secondaryAudioBlob || null,
      secondaryAudioExt: result.secondaryAudioExt || 'm4a',
    });

    if (directRes.saved) {
      notifySaved(jobMeta, result, directRes);
      resetIdleTimer();
      return;
    }
    folderFallbackNote = directRes.fallbackNote || '';
  } catch (err) {
    const msg = String(err?.message || err?.name || 'error');
    const isDriveIssue = /NotFoundError|InvalidStateError|QuotaExceeded|not allowed|disconnected|space/i.test(msg);
    folderFallbackNote = isDriveIssue
      ? `External folder unavailable or full (${err?.name || 'error'}) — kept finished video; saving via Brave Downloads`
      : `Custom folder write failed (${msg}) — saved to Brave Downloads`;
  }

  undelivered.set(jobMeta.jobId, { jobMeta, result });
  const blobUrl = trackBlobUrl(jobMeta.jobId, result.blob);
  const audioBlobUrl = result.secondaryAudioBlob ? trackBlobUrl(jobMeta.jobId, result.secondaryAudioBlob) : null;
  const combinedNote = [result.remuxNote, folderFallbackNote].filter(Boolean).join('; ');

  notifyBackground({
    type: 'OFFSCREEN_JOB_READY',
    jobId: jobMeta.jobId,
    blobUrl,
    ext: result.ext || 'mp4',
    size: result.blob.size + (result.secondaryAudioBlob?.size || 0),
    audioBlobUrl,
    audioExt: result.secondaryAudioExt || 'm4a',
    remuxFallback: Boolean(result.remuxFallback),
    remuxNote: combinedNote,
  });
}

async function runDownloadJob(job) {
  clearTimeout(idleTimer);
  if (!bgPort) connectPort();

  const controller = new DownloadController(
    job.jobId,
    (update) => {
      notifyBackground({ type: 'OFFSCREEN_JOB_PROGRESS', ...update });
    },
    {
      onBeforeFetchUrls: async (urls) => {
        if (!urls || !urls.length) return;
        try {
          await chrome.runtime.sendMessage({
            type: 'OFFSCREEN_EXTEND_DNR_HOSTS',
            jobId: job.jobId,
            urls,
          });
        } catch {
          // Ignore
        }
      },
      maxWasmBytes: typeof job.maxWasmBytes === 'number' ? job.maxWasmBytes : undefined,
    }
  );
  activeJobs.set(job.jobId, controller);

  try {
    let result;
    if (job.kind === 'hls') {
      result = await controller.runHlsJob({
        variantUrl: job.variantUrl || job.url,
        baseUrl: job.baseUrl || '',
        audioUrl: job.audioUrl || null,
        manifestText: job.manifestText || null,
        concurrency: job.concurrency || 8,
      });
    } else if (job.kind === 'dash') {
      result = await controller.runDashJob({
        manifestUrl: job.url,
        baseUrl: job.baseUrl || '',
        manifestText: job.manifestText || null,
        videoTrackId: job.videoTrackId || null,
        audioTrackId: job.audioTrackId || null,
        concurrency: job.concurrency || 8,
      });
    } else if (job.kind === 'direct') {
      const preferStreamForFolder = job.saveMode === 'folder' &&
        (await hasActiveCustomFolderGrant() || Boolean(await resolveCompanionTarget(job.saveMode)));
      result = await controller.runDirectJob({
        url: job.url,
        ext: job.ext || 'mp4',
        knownSize: job.knownSize || 0,
        concurrency: job.concurrency || 6,
        preferStreamForFolder,
      });
    } else {
      throw new Error(`Unknown job kind: ${job.kind}`);
    }

    if (controller.userCancelled) {
      throw new DOMException('Cancelled', 'AbortError');
    }

    if (result.useNativeDownload) {
      await cleanupJobStorage(job.jobId);
      notifyBackground({
        type: 'OFFSCREEN_JOB_NATIVE_HANDOFF',
        jobId: job.jobId,
        url: result.url,
        ext: result.ext,
      });
      return;
    }

    await deliverJobResult(job, result);
  } catch (err) {
    await cleanupJobStorage(job.jobId);
    // Only report Cancelled when user explicitly clicked Cancel (NOT on fatal 403/disk/range errors)
    const cancelled = Boolean(controller.userCancelled);
    notifyBackground({
      type: 'OFFSCREEN_JOB_ERROR',
      jobId: job.jobId,
      cancelled,
      error: cancelled ? 'Cancelled' : (err?.message || String(err)),
    });
  } finally {
    activeJobs.delete(job.jobId);
    resetIdleTimer();
  }
}

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (!msg || msg.target !== 'offscreen') return;

  if (msg.type === 'START_DOWNLOAD') {
    runDownloadJob(msg.job);
    sendResponse({ ok: true });
    return true;
  }

  if (msg.type === 'PAUSE_JOB') {
    activeJobs.get(msg.jobId)?.pause();
    sendResponse({ ok: true });
    return true;
  }

  if (msg.type === 'RESUME_JOB') {
    activeJobs.get(msg.jobId)?.resume();
    sendResponse({ ok: true });
    return true;
  }

  if (msg.type === 'STOP_JOB') {
    const ctrl = activeJobs.get(msg.jobId);
    if (ctrl) {
      ctrl.requestGracefulStop();
      sendResponse({ ok: true });
      return true;
    }
    const mse = activeMse.get(msg.jobId);
    if (mse) {
      activeMse.delete(msg.jobId);
      // Hold inFlightFinalizations until remux + delivery finish so idle timer never closes offscreen
      inFlightFinalizations++;
      clearTimeout(idleTimer);
      mse.finalizeAndRemux()
        .then((result) => deliverJobResult({ jobId: msg.jobId, title: mse.title, saveMode: mse.saveMode }, result))
        .catch(async (err) => {
          await cleanupJobStorage(msg.jobId);
          const cancelled = Boolean(mse.userCancelled);
          notifyBackground({
            type: 'OFFSCREEN_JOB_ERROR',
            jobId: msg.jobId,
            cancelled,
            error: cancelled ? 'Cancelled' : (err?.message || String(err)),
          });
        })
        .finally(() => {
          inFlightFinalizations = Math.max(0, inFlightFinalizations - 1);
          resetIdleTimer();
        });
      sendResponse({ ok: true });
      return true;
    }
    sendResponse({ ok: false });
    return true;
  }

  if (msg.type === 'CANCEL_JOB') {
    const ctrl = activeJobs.get(msg.jobId);
    if (ctrl) ctrl.cancel();
    const mse = activeMse.get(msg.jobId);
    if (mse) {
      activeMse.delete(msg.jobId);
      mse.abort().catch(() => {});
      notifyBackground({
        type: 'OFFSCREEN_JOB_ERROR',
        jobId: msg.jobId,
        cancelled: true,
        error: 'Cancelled',
      });
    }
    resetIdleTimer();
    sendResponse({ ok: true });
    return true;
  }

  if (msg.type === 'START_MSE_SESSION') {
    clearTimeout(idleTimer);
    if (!bgPort) connectPort();
    const session = new MseCaptureSession(
      msg.jobId,
      {
        tabId: msg.tabId,
        frameId: msg.frameId,
        title: msg.title,
        maxWasmBytes: typeof msg.maxWasmBytes === 'number' ? msg.maxWasmBytes : undefined,
      },
      (update) => notifyBackground({ type: 'OFFSCREEN_JOB_PROGRESS', ...update })
    );
    session.saveMode = msg.saveMode || 'auto';
    activeMse.set(msg.jobId, session);
    sendResponse({ ok: true });
    return true;
  }

  if (msg.type === 'APPEND_MSE_CHUNK') {
    const session = activeMse.get(msg.jobId);
    if (session && msg.base64) {
      session.appendChunk({
        kind: msg.kind,
        mimeType: msg.mimeType,
        bytes: base64ToUint8(msg.base64),
      }).catch(() => {});
    }
    sendResponse({ ok: true });
    return true;
  }

  if (msg.type === 'RETRY_FOLDER_SAVE') {
    const kept = undelivered.get(msg.jobId);
    if (!kept) {
      sendResponse({ saved: false });
      return true;
    }
    const { jobMeta, result } = kept;
    trySaveSilently({ ...jobMeta, ...result, saveMode: 'folder' })
      .then((res) => {
        if (res.saved) {
          for (const [url, id] of liveBlobUrls) {
            if (id === msg.jobId) releaseBlobUrl(url, id);
          }
          notifySaved(jobMeta, result, res);
          resetIdleTimer();
        }
        sendResponse({ saved: res.saved });
      })
      .catch(() => sendResponse({ saved: false }));
    return true;
  }

  if (msg.type === 'REVOKE_BLOB') {
    if (msg.blobUrl) {
      releaseBlobUrl(msg.blobUrl, liveBlobUrls.get(msg.blobUrl) || msg.jobId);
    }
    resetIdleTimer();
    sendResponse({ ok: true });
    return true;
  }
});
