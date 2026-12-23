/**
 * Low-RAM serialized wrapper around ffmpeg-worker.js.
 *
 *  - A finished download is never lost: if the worker crashes or times out, the original file is used.
 *  - Cancelling during a remux terminates the worker at once.
 *  - Remuxes run one at a time so parallel downloads never stack WASM heaps. The default 300 MB limit
 *    peaks at about 600 MB with MEMFS growth.
 */

import { getOpfsOutputFile } from './opfsStore.js';

export const DEFAULT_MAX_WASM_BYTES = 300 * 1024 * 1024; // 300 MB default safe guard

let remuxTail = Promise.resolve();

function enqueueRemux(signal, fn) {
  const run = async () => {
    if (signal?.aborted) throw new DOMException('Cancelled', 'AbortError');
    return await fn();
  };
  const next = remuxTail.then(run, run);
  // Keep chain alive regardless of individual job error
  remuxTail = next.catch(() => {});
  return next;
}

export async function remuxMedia(options) {
  return enqueueRemux(options?.signal || null, () => executeRemux(options));
}

async function executeRemux({
  jobId = null,
  videoBlob,
  videoExt = 'ts',
  audioBlob = null,
  audioExt = 'm4a',
  outputExt = 'mp4',
  preserveTimestamps = false,
  maxWasmBytes = DEFAULT_MAX_WASM_BYTES,
  signal = null,
  onProgress = () => {},
}) {
  if (signal?.aborted) {
    throw new DOMException('Cancelled', 'AbortError');
  }

  const totalBytes = (videoBlob?.size || 0) + (audioBlob?.size || 0);
  if (totalBytes === 0) {
    throw new Error('No media data available to remux');
  }

  const makeFallback = (reason, logs = []) => ({
    fallback: true,
    reason,
    logs,
    blob: videoBlob,
    ext: videoExt === 'fmp4' ? 'mp4' : videoExt,
    secondaryAudioBlob: audioBlob || null,
    secondaryAudioExt: audioExt === 'fmp4' ? 'm4a' : audioExt,
  });

  if (maxWasmBytes <= 0 || totalBytes > maxWasmBytes) {
    return makeFallback(
      `Saved directly from disk (${Math.round(totalBytes / (1024 * 1024))} MB > ${Math.round(maxWasmBytes / (1024 * 1024))} MB RAM guard)`
    );
  }

  const workerUrl = typeof chrome !== 'undefined' && chrome.runtime?.getURL
    ? chrome.runtime.getURL('ffmpeg-worker.js')
    : './ffmpeg-worker.js';

  const worker = new Worker(workerUrl);
  const id = `mux_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;

  try {
    const result = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        cleanup();
        resolve({ ok: false, error: 'FFmpeg remux timed out; saved raw stream from disk' });
      }, 6 * 60 * 1000);

      const onAbort = () => {
        cleanup();
        worker.terminate();
        reject(new DOMException('Cancelled', 'AbortError'));
      };

      const cleanup = () => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
      };

      if (signal) {
        if (signal.aborted) return onAbort();
        signal.addEventListener('abort', onAbort, { once: true });
      }

      worker.onmessage = (e) => {
        const msg = e.data;
        if (!msg || msg.id !== id) return;
        if (msg.type === 'progress') {
          onProgress(msg.progress);
        } else if (msg.type === 'done') {
          cleanup();
          resolve(msg);
        }
      };

      worker.onerror = (err) => {
        cleanup();
        // Do NOT discard downloaded video if worker crashes — fall back cleanly
        resolve({ ok: false, error: err?.message || 'FFmpeg worker crashed; saved raw stream from disk' });
      };

      worker.postMessage({
        id,
        jobId,
        videoBlob,
        videoExt: videoExt === 'fmp4' ? 'mp4' : videoExt,
        audioBlob,
        audioExt: audioExt === 'fmp4' ? 'm4a' : audioExt,
        outputExt,
        preserveTimestamps: Boolean(preserveTimestamps),
      });
    });

    if (signal?.aborted) {
      throw new DOMException('Cancelled', 'AbortError');
    }

    if (!result.ok) {
      return makeFallback(result.error || 'FFmpeg remux failed; saved raw stream from disk', result.logs || []);
    }

    if (result.opfsFilename && jobId) {
      const opfsFile = await getOpfsOutputFile(jobId, result.opfsFilename);
      if (opfsFile && opfsFile.size > 0) {
        return {
          fallback: false,
          blob: opfsFile,
          ext: result.outputExt,
          logs: result.logs || [],
        };
      }
    }

    const mime =
      result.outputExt === 'webm' ? 'video/webm' :
      result.outputExt === 'mkv' ? 'video/x-matroska' :
      'video/mp4';

    return {
      fallback: false,
      blob: new Blob([result.outputBuffer], { type: mime }),
      ext: result.outputExt,
      logs: result.logs || [],
    };
  } finally {
    worker.terminate();
  }
}
