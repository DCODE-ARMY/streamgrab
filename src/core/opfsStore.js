/**
 * Strictly RAM-bounded ordered binary stream writer backed by Origin Private File System (OPFS),
 * with transparent in-memory Blob fallback when OPFS is unavailable (e.g. incognito).
 *
 * Key memory safety guarantees:
 *  - Flushes completed segments sequentially straight to a single disk-backed OPFS file.
 *  - Enforces a hard sliding-window backpressure gate (maxPendingBytes = 24 MB & maxWindowGap)
 *    so fast worker threads automatically pause if an earlier segment stalls/retries.
 *  - Finalizes to a disk-backed File handle (0 bytes in JS RAM) that can be mounted directly
 *    by FFmpeg WORKERFS or passed straight to chrome.downloads.
 */

const ROOT_DIR_NAME = 'streamgrab_jobs';
const DEFAULT_MAX_PENDING_BYTES = 24 * 1024 * 1024; // 24 MB hard RAM cap per track

export async function getJobDir(jobId, create = true) {
  if (!navigator?.storage?.getDirectory) return null;
  try {
    const root = await navigator.storage.getDirectory();
    const jobsDir = await root.getDirectoryHandle(ROOT_DIR_NAME, { create });
    return await jobsDir.getDirectoryHandle(String(jobId), { create });
  } catch {
    return null;
  }
}

export async function getOpfsOutputFile(jobId, filename) {
  const dir = await getJobDir(jobId, false);
  if (!dir) return null;
  try {
    const handle = await dir.getFileHandle(filename, { create: false });
    return await handle.getFile();
  } catch {
    return null;
  }
}

export async function cleanupJobStorage(jobId) {
  if (!navigator?.storage?.getDirectory) return;
  try {
    const root = await navigator.storage.getDirectory();
    const jobsDir = await root.getDirectoryHandle(ROOT_DIR_NAME, { create: false });
    await jobsDir.removeEntry(String(jobId), { recursive: true });
  } catch {
    // Already cleaned or never created
  }
}

export async function cleanupAllStaleStorage(excludeJobIds = []) {
  if (!navigator?.storage?.getDirectory) return;
  try {
    const keep = new Set(Array.isArray(excludeJobIds) ? excludeJobIds.map(String) : []);
    const root = await navigator.storage.getDirectory();
    if (keep.size === 0) {
      await root.removeEntry(ROOT_DIR_NAME, { recursive: true });
      return;
    }
    const jobsDir = await root.getDirectoryHandle(ROOT_DIR_NAME, { create: false });
    for await (const [name] of jobsDir.entries()) {
      if (!keep.has(name)) {
        await jobsDir.removeEntry(name, { recursive: true }).catch(() => {});
      }
    }
  } catch {
    // Nothing to clean
  }
}

/**
 * Strips disguised fake image/garbage headers (PNG/GIF/JPG/BMP padding) that some
 * streaming CDNs prepend before MPEG-TS packets.
 * Scans the first 2 KB for the 0x47 MPEG-TS sync byte repeating every 188 bytes.
 * Returns a zero-copy subarray view.
 */
export function stripFakeTsPrefix(bytes) {
  if (!bytes || bytes.byteLength < 376) return bytes;
  const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  // Fast path: already starts with valid MPEG-TS sync packets
  if (u8[0] === 0x47 && u8[188] === 0x47) return u8;

  const scanLimit = Math.min(u8.byteLength - 376, 4096);
  for (let i = 1; i < scanLimit; i++) {
    if (u8[i] === 0x47 && u8[i + 188] === 0x47 && u8[i + 376] === 0x47) {
      return u8.subarray(i);
    }
  }
  return u8;
}

export class OrderedTrackWriter {
  constructor(jobId, trackName, { maxPendingBytes = DEFAULT_MAX_PENDING_BYTES, maxWindowGap = 16 } = {}) {
    this.jobId = String(jobId);
    this.trackName = trackName;
    this.maxPendingBytes = maxPendingBytes;
    this.baseWindowGap = Math.max(4, maxWindowGap);
    this.maxWindowGap = this.baseWindowGap;
    this.useOpfs = false;
    this.fileHandle = null;
    this.writable = null;
    this.memoryParts = [];
    this.pending = new Map();
    this.pendingBytes = 0;
    this.nextIndex = 0;
    this.totalBytes = 0;
    this.closed = false;
    this._flushPromise = Promise.resolve();
    this._windowWaiters = [];
  }

  async init() {
    const dir = await getJobDir(this.jobId, true);
    if (dir) {
      try {
        this.fileHandle = await dir.getFileHandle(`${this.trackName}.bin`, { create: true });
        this.writable = await this.fileHandle.createWritable();
        this.useOpfs = true;
        return;
      } catch {
        this.useOpfs = false;
      }
    }
    this.useOpfs = false;
  }

  /**
   * Sliding-window backpressure gate: prevents fast threads from racing far ahead of
   * a stalled segment and accumulating megabytes in RAM waiting to flush to disk.
   */
  async waitForWindow(index, signal = null) {
    while (
      !this.closed &&
      !signal?.aborted &&
      index > this.nextIndex &&
      (index - this.nextIndex >= this.maxWindowGap || this.pendingBytes >= this.maxPendingBytes)
    ) {
      await new Promise((resolve, reject) => {
        const onWake = () => {
          signal?.removeEventListener('abort', onAbort);
          resolve();
        };
        const onAbort = () => {
          const pos = this._windowWaiters.indexOf(onWake);
          if (pos >= 0) this._windowWaiters.splice(pos, 1);
          reject(new DOMException('Aborted', 'AbortError'));
        };
        this._windowWaiters.push(onWake);
        if (signal) signal.addEventListener('abort', onAbort, { once: true });
      });
    }
  }

  _wakeWindowWaiters() {
    if (this._windowWaiters.length === 0) return;
    const waiters = this._windowWaiters.splice(0);
    for (const wake of waiters) wake();
  }

  /**
   * Append bytes immediately straight to disk (for sequential Live/MSE streams or init segments).
   */
  async appendImmediate(bytes) {
    if (this.closed || !bytes || bytes.byteLength === 0) return;
    const arr = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    this.totalBytes += arr.byteLength;
    this._flushPromise = this._flushPromise.then(async () => {
      if (this.closed) return;
      if (this.useOpfs && this.writable) {
        await this.writable.write(arr);
      } else {
        this.memoryParts.push(arr);
      }
    });
    return this._flushPromise;
  }

  /**
   * Submit a chunk by its ordered index. Flushed to disk sequentially as gaps close.
   */
  async writeIndexed(index, bytes) {
    if (this.closed) return;
    const arr = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    this.pending.set(index, arr);
    this.pendingBytes += arr.byteLength;
    this._flushPromise = this._flushPromise.then(() => this._drainPending());
    return this._flushPromise;
  }

  /**
   * Mark an index as skipped (failed segment after retries) so disk flushing never stalls.
   */
  async skipIndex(index) {
    if (this.closed) return;
    this.pending.set(index, null);
    this._flushPromise = this._flushPromise.then(() => this._drainPending());
    return this._flushPromise;
  }

  async _drainPending() {
    let progressed = false;
    while (this.pending.has(this.nextIndex)) {
      const chunk = this.pending.get(this.nextIndex);
      this.pending.delete(this.nextIndex);
      this.nextIndex++;
      progressed = true;
      if (!chunk || chunk.byteLength === 0) continue;
      this.pendingBytes = Math.max(0, this.pendingBytes - chunk.byteLength);
      this.totalBytes += chunk.byteLength;
      if (this.useOpfs && this.writable) {
        await this.writable.write(chunk);
      } else {
        this.memoryParts.push(chunk);
      }
    }
    if (progressed) {
      // Adapt window gap to average segment size so 15-20 MB 4K segments stay RAM-bounded
      if (this.nextIndex > 0 && this.totalBytes > 0) {
        const avgSegBytes = this.totalBytes / this.nextIndex;
        if (avgSegBytes > 0) {
          this.maxWindowGap = Math.max(
            2,
            Math.min(this.baseWindowGap, Math.floor((64 * 1024 * 1024) / avgSegBytes))
          );
        }
      }
      this._wakeWindowWaiters();
    }
  }

  /**
   * Flush any remaining chunks and return a disk-backed File (OPFS) or Blob fallback.
   */
  async finalize(mimeType = 'application/octet-stream') {
    await this._flushPromise;

    if (this.pending.size > 0) {
      const remainingKeys = Array.from(this.pending.keys()).sort((a, b) => a - b);
      for (const k of remainingKeys) {
        const chunk = this.pending.get(k);
        this.pending.delete(k);
        if (!chunk || chunk.byteLength === 0) continue;
        this.pendingBytes = Math.max(0, this.pendingBytes - chunk.byteLength);
        this.totalBytes += chunk.byteLength;
        if (this.useOpfs && this.writable) {
          await this.writable.write(chunk);
        } else {
          this.memoryParts.push(chunk);
        }
      }
    }

    this.closed = true;
    this._wakeWindowWaiters();

    if (this.useOpfs && this.writable && this.fileHandle) {
      await this.writable.close();
      this.writable = null;
      return await this.fileHandle.getFile();
    }

    const blob = new Blob(this.memoryParts, { type: mimeType });
    this.memoryParts = [];
    return blob;
  }

  async abort() {
    this.closed = true;
    this.pending.clear();
    this.pendingBytes = 0;
    this.memoryParts = [];
    this._wakeWindowWaiters();
    if (this.writable) {
      try {
        await this.writable.abort();
      } catch {
        // Ignore abort errors
      }
      this.writable = null;
    }
  }
}
