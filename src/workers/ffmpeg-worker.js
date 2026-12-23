/**
 * Dedicated classic Web Worker hosting the local @ffmpeg/core WASM.
 *
 *  - The WASM URL is passed base64-encoded in mainScriptUrlOrBlob because @ffmpeg/core's bundled
 *    _locateFile overwrites Module.locateFile.
 *  - Inputs are mounted from disk with WORKERFS, and output is written to OPFS in 4 MB chunks via
 *    createSyncAccessHandle(), so neither is held in RAM.
 */

/* global importScripts, createFFmpegCore */

importScripts('./ffmpeg/ffmpeg-core.js');

const ROOT_DIR_NAME = 'streamgrab_jobs';
const MOUNT_DIR = '/in';
const WRITE_SLICE_BYTES = 4 * 1024 * 1024; // 4 MB slices to OPFS

let ffmpegPromise = null;

function getFFmpeg() {
  if (!ffmpegPromise) {
    const wasmURL = new URL('./ffmpeg/ffmpeg-core.wasm', self.location.href).href;
    // @ffmpeg/core's internal _locateFile parses wasmURL from mainScriptUrlOrBlob's '#' fragment
    const mainScriptUrlOrBlob = `#${btoa(JSON.stringify({ wasmURL }))}`;
    ffmpegPromise = createFFmpegCore({ mainScriptUrlOrBlob });
  }
  return ffmpegPromise;
}

function safeUnlink(FS, filename) {
  try {
    FS.unlink(filename);
  } catch {
    // Not present
  }
}

function safeUnmount(FS, dir) {
  try {
    FS.unmount(dir);
  } catch {
    // Not mounted
  }
}

function buildCandidates({ vPath, aPath, videoExt, audioExt, outputExt, preserveTimestamps = false }) {
  const attempts = [];
  const tsFlags = preserveTimestamps ? ['-copyts'] : [];

  if (vPath && aPath) {
    if (outputExt === 'webm') {
      attempts.push({
        outExt: 'webm',
        args: [...tsFlags, '-i', vPath, '-i', aPath, '-c', 'copy', '-map', '0:v:0', '-map', '1:a:0', '/out.webm'],
      });
      attempts.push({
        outExt: 'mkv',
        args: [...tsFlags, '-i', vPath, '-i', aPath, '-c', 'copy', '-map', '0:v:0', '-map', '1:a:0', '/out.mkv'],
      });
      return attempts;
    }

    if (audioExt === 'aac' || audioExt === 'ts') {
      attempts.push({
        outExt: 'mp4',
        args: [
          ...tsFlags,
          '-fflags', '+discardcorrupt',
          '-i', vPath, '-i', aPath,
          '-c', 'copy', '-map', '0:v:0', '-map', '1:a:0',
          '-bsf:a', 'aac_adtstoasc',
          '-movflags', '+faststart',
          '/out.mp4',
        ],
      });
    }
    attempts.push({
      outExt: 'mp4',
      args: [
        ...tsFlags,
        '-fflags', '+discardcorrupt',
        '-i', vPath, '-i', aPath,
        '-c', 'copy', '-map', '0:v:0', '-map', '1:a:0',
        '-movflags', '+faststart',
        '/out.mp4',
      ],
    });
    attempts.push({
      outExt: 'mkv',
      args: [...tsFlags, '-i', vPath, '-i', aPath, '-c', 'copy', '-map', '0:v:0', '-map', '1:a:0', '/out.mkv'],
    });
    return attempts;
  }

  // Single stream remux
  if (videoExt === 'ts') {
    attempts.push({
      outExt: 'mp4',
      args: [
        '-fflags', '+discardcorrupt',
        '-i', vPath,
        '-c', 'copy',
        '-bsf:a', 'aac_adtstoasc',
        '-movflags', '+faststart',
        '/out.mp4',
      ],
    });
    attempts.push({
      outExt: 'mp4',
      args: [
        '-fflags', '+discardcorrupt',
        '-i', vPath,
        '-c', 'copy',
        '-movflags', '+faststart',
        '/out.mp4',
      ],
    });
    attempts.push({
      outExt: 'mkv',
      args: ['-fflags', '+discardcorrupt', '-i', vPath, '-c', 'copy', '/out.mkv'],
    });
  } else if (outputExt === 'webm' || videoExt === 'webm') {
    attempts.push({ outExt: 'webm', args: ['-i', vPath, '-c', 'copy', '/out.webm'] });
    attempts.push({ outExt: 'mkv', args: ['-i', vPath, '-c', 'copy', '/out.mkv'] });
  } else {
    attempts.push({ outExt: 'mp4', args: ['-i', vPath, '-c', 'copy', '-movflags', '+faststart', '/out.mp4'] });
    attempts.push({ outExt: 'mkv', args: ['-i', vPath, '-c', 'copy', '/out.mkv'] });
  }

  return attempts;
}

async function streamMemfsToOpfs(FS, memfsPath, jobId, outFilename) {
  if (!jobId || !self.navigator?.storage?.getDirectory) return null;
  let stat;
  try {
    stat = FS.stat(memfsPath);
  } catch {
    return null;
  }
  const totalSize = stat?.size || 0;
  if (totalSize <= 1024) return null;

  try {
    const root = await self.navigator.storage.getDirectory();
    const jobsDir = await root.getDirectoryHandle(ROOT_DIR_NAME, { create: true });
    const jobDir = await jobsDir.getDirectoryHandle(String(jobId), { create: true });
    const outHandle = await jobDir.getFileHandle(outFilename, { create: true });

    const stream = FS.open(memfsPath, 'r');
    const sliceBuf = new Uint8Array(Math.min(WRITE_SLICE_BYTES, totalSize));

    try {
      if (typeof outHandle.createSyncAccessHandle === 'function') {
        const access = await outHandle.createSyncAccessHandle();
        try {
          access.truncate(0);
          let pos = 0;
          while (pos < totalSize) {
            const toRead = Math.min(sliceBuf.byteLength, totalSize - pos);
            const bytesRead = FS.read(stream, sliceBuf, 0, toRead, pos);
            if (bytesRead <= 0) break;
            access.write(sliceBuf.subarray(0, bytesRead), { at: pos });
            pos += bytesRead;
          }
          access.flush();
          return { opfsFilename: outFilename, size: pos };
        } finally {
          access.close();
        }
      } else {
        const writable = await outHandle.createWritable();
        try {
          let pos = 0;
          while (pos < totalSize) {
            const toRead = Math.min(sliceBuf.byteLength, totalSize - pos);
            const bytesRead = FS.read(stream, sliceBuf, 0, toRead, pos);
            if (bytesRead <= 0) break;
            await writable.write(sliceBuf.slice(0, bytesRead));
            pos += bytesRead;
          }
          await writable.close();
          return { opfsFilename: outFilename, size: pos };
        } catch (err) {
          await writable.abort().catch(() => {});
          throw err;
        }
      }
    } finally {
      FS.close(stream);
    }
  } catch {
    return null;
  }
}

self.onmessage = async (event) => {
  const {
    id,
    jobId,
    videoBlob = null,
    videoExt = 'ts',
    audioBlob = null,
    audioExt = 'm4a',
    outputExt = 'mp4',
    preserveTimestamps = false,
  } = event.data;

  const logs = [];
  let mountedWorkerFs = false;
  let ffmpeg = null;

  try {
    ffmpeg = await getFFmpeg();
    ffmpeg.setLogger(({ message }) => {
      if (message && logs.length < 200) logs.push(message);
    });
    ffmpeg.setProgress(({ progress }) => {
      if (Number.isFinite(progress) && progress >= 0 && progress <= 1) {
        self.postMessage({ id, type: 'progress', progress });
      }
    });

    const vName = videoBlob ? `in_v.${videoExt}` : null;
    const aName = audioBlob ? `in_a.${audioExt}` : null;

    let vPath = null;
    let aPath = null;

    if (ffmpeg.FS.filesystems?.WORKERFS) {
      try {
        ffmpeg.FS.mkdir(MOUNT_DIR);
      } catch {
        // Already exists
      }
      safeUnmount(ffmpeg.FS, MOUNT_DIR);
      const blobs = [];
      if (videoBlob) {
        blobs.push({ name: vName, data: videoBlob });
        vPath = `${MOUNT_DIR}/${vName}`;
      }
      if (audioBlob) {
        blobs.push({ name: aName, data: audioBlob });
        aPath = `${MOUNT_DIR}/${aName}`;
      }
      ffmpeg.FS.mount(ffmpeg.FS.filesystems.WORKERFS, { blobs }, MOUNT_DIR);
      mountedWorkerFs = true;
    } else {
      if (videoBlob) {
        vPath = `/${vName}`;
        ffmpeg.FS.writeFile(vPath, new Uint8Array(await videoBlob.arrayBuffer()));
      }
      if (audioBlob) {
        aPath = `/${aName}`;
        ffmpeg.FS.writeFile(aPath, new Uint8Array(await audioBlob.arrayBuffer()));
      }
    }

    const attempts = buildCandidates({ vPath, aPath, videoExt, audioExt, outputExt, preserveTimestamps });
    let succeededExt = null;
    let succeededOutPath = null;

    for (const attempt of attempts) {
      const outPath = `/out.${attempt.outExt}`;
      safeUnlink(ffmpeg.FS, outPath);
      ffmpeg.reset();
      const ret = ffmpeg.exec(...attempt.args);
      if (ret === 0) {
        try {
          const st = ffmpeg.FS.stat(outPath);
          if (st && st.size > 1024) {
            succeededExt = attempt.outExt;
            succeededOutPath = outPath;
            break;
          }
        } catch {
          // Try next attempt
        }
      }
      safeUnlink(ffmpeg.FS, outPath);
    }

    if (mountedWorkerFs) {
      safeUnmount(ffmpeg.FS, MOUNT_DIR);
    } else {
      if (vPath) safeUnlink(ffmpeg.FS, vPath);
      if (aPath) safeUnlink(ffmpeg.FS, aPath);
    }

    if (!succeededOutPath) {
      self.postMessage({
        id,
        type: 'done',
        ok: false,
        error: 'FFmpeg remux returned empty output',
        logs: logs.slice(-25),
      });
      return;
    }

    const opfsOutName = `remuxed_${id}.${succeededExt}`;
    const opfsRes = await streamMemfsToOpfs(ffmpeg.FS, succeededOutPath, jobId, opfsOutName);

    if (opfsRes) {
      safeUnlink(ffmpeg.FS, succeededOutPath);
      self.postMessage({
        id,
        type: 'done',
        ok: true,
        opfsFilename: opfsRes.opfsFilename,
        outputSize: opfsRes.size,
        outputExt: succeededExt,
        logs: logs.slice(-15),
      });
      return;
    }

    // Incognito / non-OPFS fallback
    const data = ffmpeg.FS.readFile(succeededOutPath);
    safeUnlink(ffmpeg.FS, succeededOutPath);
    const outCopy = new Uint8Array(data.byteLength);
    outCopy.set(data);

    self.postMessage(
      {
        id,
        type: 'done',
        ok: true,
        outputBuffer: outCopy.buffer,
        outputSize: outCopy.byteLength,
        outputExt: succeededExt,
        logs: logs.slice(-15),
      },
      [outCopy.buffer]
    );
  } catch (err) {
    if (ffmpeg && mountedWorkerFs) safeUnmount(ffmpeg.FS, MOUNT_DIR);
    self.postMessage({
      id,
      type: 'done',
      ok: false,
      error: err?.message || String(err),
      logs: logs.slice(-25),
    });
  }
};
