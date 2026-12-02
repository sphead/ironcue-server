// Field encryption for personal text we must keep but never search by its plain value (the gym name).
// DATA_KEY (Worker secret: 32 random bytes in base64, or 32+ random characters) → two keys by HKDF: AES-256-GCM to seal, HMAC-SHA-256 to tag.
// The tag lets the server match "same gym" without storing the name in the clear.
const te = new TextEncoder();
const td = new TextDecoder();
const cache = new Map<string, { aes: CryptoKey; mac: CryptoKey }>();

function b64(bytes: Uint8Array): string {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
function unb64(s: string): Uint8Array {
  const t = atob(s.replace(/-/g, "+").replace(/_/g, "/"));
  return Uint8Array.from(t, (c) => c.charCodeAt(0));
}

async function keys(secret: string | undefined) {
  if (!secret) return null;
  const hit = cache.get(secret);
  if (hit) return hit;
  // 32 random bytes in base64, or any random text of 32+ characters (e.g. from a password manager).
  const t = secret.trim();
  let raw: Uint8Array | null = null;
  try {
    const b = unb64(t);
    if (b.length >= 32) raw = b;
  } catch {
    raw = null;
  }
  if (!raw) raw = t.length >= 32 ? te.encode(t) : null;
  if (!raw) return null;
  const base = await crypto.subtle.importKey("raw", raw, "HKDF", false, ["deriveKey"]);
  const derive = (info: string, alg: { name: string; length: number; hash?: string }, use: Array<"encrypt" | "decrypt" | "sign">) =>
    crypto.subtle.deriveKey({ name: "HKDF", hash: "SHA-256", salt: te.encode("ironcue-seal-v1"), info: te.encode(info) }, base, alg, false, use);
  const k = {
    aes: await derive("aes", { name: "AES-GCM", length: 256 }, ["encrypt", "decrypt"]),
    mac: await derive("mac", { name: "HMAC", hash: "SHA-256", length: 256 }, ["sign"]),
  };
  cache.set(secret, k);
  return k;
}

/** Encrypts text; null when no key is configured (the feature then stays off). */
export async function seal(secret: string | undefined, text: string, context: string): Promise<string | null> {
  const k = await keys(secret);
  if (!k) return null;
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: te.encode(context) }, k.aes, te.encode(text)));
  const out = new Uint8Array(iv.length + ct.length);
  out.set(iv);
  out.set(ct, iv.length);
  return `v1.${b64(out)}`;
}

/** Decrypts; null if missing, tampered with, or sealed for another context (e.g. another user's row). */
export async function open(secret: string | undefined, sealed: string | null | undefined, context: string): Promise<string | null> {
  if (!sealed || !sealed.startsWith("v1.")) return null;
  const k = await keys(secret);
  if (!k) return null;
  try {
    const raw = unb64(sealed.slice(3));
    const pt = await crypto.subtle.decrypt({ name: "AES-GCM", iv: raw.slice(0, 12), additionalData: te.encode(context) }, k.aes, raw.slice(12));
    return td.decode(pt);
  } catch {
    return null;
  }
}

/** A keyed hash for matching equal values without revealing them. */
export async function tag(secret: string | undefined, text: string, purpose: string): Promise<string | null> {
  const k = await keys(secret);
  if (!k) return null;
  return b64(new Uint8Array(await crypto.subtle.sign("HMAC", k.mac, te.encode(`${purpose}:${text}`))));
}
