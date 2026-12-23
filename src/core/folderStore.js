/**
 * Persists a user-selected FileSystemDirectoryHandle in IndexedDB (shared across
 * popup.html, manager.html, and offscreen.html on the same extension origin)
 * and streams finished OPFS files directly into any folder on any drive.
 */

const DB_NAME = 'streamgrab_fs';
const STORE_NAME = 'handles';
const DIR_KEY = 'downloadDir';

function openDb() {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === 'undefined') {
      return reject(new Error('IndexedDB unavailable'));
    }
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE_NAME)) {
        db.createObjectStore(STORE_NAME);
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error || new Error('Failed to open IndexedDB'));
  });
}

export async function saveDirHandle(handle) {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, 'readwrite');
    tx.objectStore(STORE_NAME).put(handle, DIR_KEY);
    tx.oncomplete = () => { db.close(); resolve(); };
    tx.onerror = () => { db.close(); reject(tx.error); };
  });
}

export async function getSavedDirHandle() {
  try {
    const db = await openDb();
    return await new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readonly');
      const req = tx.objectStore(STORE_NAME).get(DIR_KEY);
      req.onsuccess = () => { db.close(); resolve(req.result || null); };
      req.onerror = () => { db.close(); reject(req.error); };
    });
  } catch {
    return null;
  }
}

export async function clearSavedDirHandle() {
  try {
    const db = await openDb();
    await new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      tx.objectStore(STORE_NAME).delete(DIR_KEY);
      tx.oncomplete = () => { db.close(); resolve(); };
      tx.onerror = () => { db.close(); reject(tx.error); };
    });
  } catch {
    // Ignore
  }
}

export async function queryDirPermission(handle) {
  if (!handle?.queryPermission) return 'denied';
  try {
    return await handle.queryPermission({ mode: 'readwrite' });
  } catch {
    return 'denied';
  }
}

export async function requestDirPermission(handle) {
  if (!handle?.requestPermission) return 'denied';
  try {
    return await handle.requestPermission({ mode: 'readwrite' });
  } catch {
    return 'denied';
  }
}

async function resolveUniqueFileHandle(dirHandle, baseFilename) {
  const dot = baseFilename.lastIndexOf('.');
  const stem = dot > 0 ? baseFilename.slice(0, dot) : baseFilename;
  const ext = dot > 0 ? baseFilename.slice(dot) : '';

  for (let n = 0; n < 1000; n++) {
    const candidate = n === 0 ? baseFilename : `${stem} (${n})${ext}`;
    try {
      await dirHandle.getFileHandle(candidate, { create: false });
      // Exists already — try next suffix
    } catch (err) {
      if (err?.name === 'NotFoundError') {
        const handle = await dirHandle.getFileHandle(candidate, { create: true });
        return { handle, finalName: candidate };
      }
      throw err;
    }
  }
  const fallback = `${stem}_${Date.now()}${ext}`;
  const handle = await dirHandle.getFileHandle(fallback, { create: true });
  return { handle, finalName: fallback };
}

/**
 * Streams a Blob/File directly into the user-picked folder (disk-to-disk via Streams API).
 */
export async function streamBlobToDirectory(dirHandle, filename, blob) {
  const perm = await queryDirPermission(dirHandle);
  if (perm !== 'granted') {
    throw new Error('Folder write permission not active');
  }

  const { handle, finalName } = await resolveUniqueFileHandle(dirHandle, filename);
  const writable = await handle.createWritable();
  try {
    if (typeof blob.stream === 'function') {
      await blob.stream().pipeTo(writable);
    } else {
      await writable.write(blob);
      await writable.close();
    }
    return {
      folderName: dirHandle.name || 'Custom Folder',
      filename: finalName,
    };
  } catch (err) {
    await writable.abort().catch(() => {});
    throw err;
  }
}
