/**
 * Sealing: AES-256-GCM over what WardMate keeps on the phone, with the key the app lock holds
 * (lib/native/store-key.ts). A fresh random nonce per sealing, kept beside the result — the
 * nonce is not a secret, only never to be reused with the same key.
 *
 * GCM also authenticates: a sealed value that has been altered, or sealed with a different
 * key, does not open at all rather than opening as garbage.
 */
export type Sealed = { iv: Uint8Array<ArrayBuffer>; data: ArrayBuffer };

export async function seal(key: CryptoKey, plain: BufferSource): Promise<Sealed> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  return { iv, data: await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, plain) };
}

/** Throws if it was not sealed with this key, or has been changed since. */
export function open(key: CryptoKey, sealed: Sealed): Promise<ArrayBuffer> {
  return crypto.subtle.decrypt({ name: "AES-GCM", iv: sealed.iv }, key, sealed.data);
}

export const sealJson = (key: CryptoKey, value: unknown) => seal(key, new TextEncoder().encode(JSON.stringify(value)));
export const openJson = async <T>(key: CryptoKey, sealed: Sealed) =>
  JSON.parse(new TextDecoder().decode(await open(key, sealed))) as T;

export type SealedBlob = Sealed & { type: string };
export const sealBlob = async (key: CryptoKey, blob: Blob): Promise<SealedBlob> => ({
  ...(await seal(key, await blob.arrayBuffer())),
  type: blob.type,
});
export const openBlob = async (key: CryptoKey, sealed: SealedBlob) =>
  new Blob([await open(key, sealed)], { type: sealed.type });

// For stores that only hold text (localStorage).
const toBase64 = (b: ArrayBuffer | Uint8Array) => {
  const u = b instanceof Uint8Array ? b : new Uint8Array(b);
  let s = "";
  for (let i = 0; i < u.length; i += 0x8000) s += String.fromCharCode(...u.subarray(i, i + 0x8000));
  return btoa(s);
};
const fromBase64 = (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));

export type SealedText = { iv: string; data: string };
export const sealJsonAsText = async (key: CryptoKey, value: unknown): Promise<SealedText> => {
  const s = await sealJson(key, value);
  return { iv: toBase64(s.iv), data: toBase64(s.data) };
};
export const openJsonFromText = <T>(key: CryptoKey, s: SealedText) =>
  openJson<T>(key, { iv: fromBase64(s.iv), data: fromBase64(s.data).buffer });
