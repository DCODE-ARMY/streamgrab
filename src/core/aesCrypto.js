/**
 * RFC 8216 AES-128-CBC decryption for standard HLS segments via Web Crypto API.
 * Works identically in Chrome/Brave Extension pages, Offscreen Docs, Workers, and Node 22+.
 */

export function sequenceToIv(mediaSequence) {
  const iv = new Uint8Array(16);
  let seq = BigInt(Math.max(0, Math.floor(mediaSequence || 0)));
  for (let i = 15; i >= 0 && seq > 0n; i--) {
    iv[i] = Number(seq & 0xffn);
    seq >>= 8n;
  }
  return iv;
}

export function parseHexIv(ivString) {
  if (!ivString || typeof ivString !== 'string') return null;
  let hex = ivString.trim().replace(/^0x/i, '');
  if (!/^[0-9a-f]+$/i.test(hex)) return null;
  hex = hex.padStart(32, '0').slice(-32);
  const out = new Uint8Array(16);
  for (let i = 0; i < 16; i++) {
    out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

export function resolveSegmentIv(keyInfo, mediaSequence) {
  if (keyInfo && keyInfo.iv) {
    const parsed = parseHexIv(keyInfo.iv);
    if (parsed) return parsed;
  }
  return sequenceToIv(mediaSequence);
}

export async function decryptAes128Cbc(encryptedData, keyBytes, ivBytes) {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) {
    throw new Error('Web Crypto API is unavailable for AES-128 decryption');
  }

  const keyArr = keyBytes instanceof Uint8Array ? keyBytes : new Uint8Array(keyBytes);
  if (keyArr.byteLength !== 16) {
    throw new Error(`Invalid AES-128 key length: expected 16 bytes, got ${keyArr.byteLength}`);
  }

  const cryptoKey = await subtle.importKey(
    'raw',
    keyArr,
    { name: 'AES-CBC' },
    false,
    ['decrypt']
  );

  const decrypted = await subtle.decrypt(
    { name: 'AES-CBC', iv: ivBytes },
    cryptoKey,
    encryptedData
  );

  return new Uint8Array(decrypted);
}
