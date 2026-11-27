// Verifies Google ID tokens (from Sign in with Google on Android / iOS) with WebCrypto.
// Checks: RS256 signature against Google's published keys, issuer, audience (our Web client ID),
// expiry and issued-at with a little clock slack, and that Google verified the email.

export interface GoogleIdentity {
  sub: string;
  email: string | null;
  name: string;
}

export type Jwk = JsonWebKey & { kid: string; alg?: string };
export type KeySource = (kid: string) => Promise<Jwk | undefined>;

const ISSUERS = new Set(["accounts.google.com", "https://accounts.google.com"]);
const CERTS_URL = "https://www.googleapis.com/oauth2/v3/certs";
const SLACK_S = 300;

export class TokenError extends Error {}

function b64urlToBytes(s: string): Uint8Array {
  if (!/^[A-Za-z0-9_-]*$/.test(s)) throw new TokenError("bad encoding");
  const b64 = s.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((s.length + 3) % 4);
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function decodeJson(part: string): Record<string, unknown> {
  try {
    const v = JSON.parse(new TextDecoder().decode(b64urlToBytes(part)));
    if (v && typeof v === "object" && !Array.isArray(v)) return v as Record<string, unknown>;
  } catch {
    /* fall through */
  }
  throw new TokenError("bad json");
}

export async function verifyGoogleIdToken(
  token: string,
  audience: string,
  keys: KeySource,
  nowS: number = Math.floor(Date.now() / 1000),
): Promise<GoogleIdentity> {
  return verifyIdToken(token, audience, keys, ISSUERS, nowS);
}

const APPLE_ISSUERS = new Set(["https://appleid.apple.com"]);

/** Sign in with Apple identity token (from the iPhone app). Apple doesn't put the name in the token. */
export async function verifyAppleIdToken(
  token: string,
  audience: string,
  keys: KeySource,
  nowS: number = Math.floor(Date.now() / 1000),
): Promise<GoogleIdentity> {
  return verifyIdToken(token, audience, keys, APPLE_ISSUERS, nowS);
}

async function verifyIdToken(token: string, audience: string, keys: KeySource, issuers: Set<string>, nowS: number): Promise<GoogleIdentity> {
  if (typeof token !== "string" || token.length > 4096) throw new TokenError("bad token");
  const parts = token.split(".");
  if (parts.length !== 3) throw new TokenError("bad token");
  const [h, p, s] = parts;
  const header = decodeJson(h);
  if (header.alg !== "RS256" || typeof header.kid !== "string") throw new TokenError("bad header");

  const jwk = await keys(header.kid);
  if (!jwk) throw new TokenError("unknown key");
  const key = await crypto.subtle.importKey(
    "jwk",
    { kty: jwk.kty, n: jwk.n, e: jwk.e, alg: "RS256", ext: true },
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
    false,
    ["verify"],
  );
  const ok = await crypto.subtle.verify(
    "RSASSA-PKCS1-v1_5",
    key,
    b64urlToBytes(s),
    new TextEncoder().encode(`${h}.${p}`),
  );
  if (!ok) throw new TokenError("bad signature");

  const c = decodeJson(p);
  if (typeof c.iss !== "string" || !issuers.has(c.iss)) throw new TokenError("bad issuer");
  const aud = c.aud;
  if (!(aud === audience || (Array.isArray(aud) && aud.includes(audience)))) throw new TokenError("bad audience");
  if (typeof c.exp !== "number" || c.exp + SLACK_S < nowS) throw new TokenError("expired");
  if (typeof c.iat !== "number" || c.iat - SLACK_S > nowS) throw new TokenError("issued in the future");
  if (typeof c.sub !== "string" || c.sub.length === 0 || c.sub.length > 255) throw new TokenError("bad subject");

  // Google sends email_verified as a boolean, Apple as the string "true".
  const verified = c.email_verified === true || c.email_verified === "true";
  const email = typeof c.email === "string" && verified ? c.email.slice(0, 320) : null;
  const name = typeof c.name === "string" ? c.name.slice(0, 80) : "";
  return { sub: c.sub, email, name };
}

// Google's public keys, cached in memory for as long as Google says (Cache-Control max-age).
let cache: { keys: Jwk[]; until: number } | null = null;

export const googleKeys: KeySource = async (kid) => {
  const now = Date.now();
  if (!cache || cache.until < now || !cache.keys.some((k) => k.kid === kid)) {
    const res = await fetch(CERTS_URL);
    if (!res.ok) throw new Error(`google certs ${res.status}`);
    const body = (await res.json()) as { keys: Jwk[] };
    const maxAge = Number(/max-age=(\d+)/.exec(res.headers.get("cache-control") ?? "")?.[1] ?? 3600);
    cache = { keys: body.keys, until: now + Math.min(maxAge, 86400) * 1000 };
  }
  return cache.keys.find((k) => k.kid === kid);
};

let appleCache: { keys: Jwk[]; until: number } | null = null;

export const appleKeys: KeySource = async (kid) => {
  const now = Date.now();
  if (!appleCache || appleCache.until < now || !appleCache.keys.some((k) => k.kid === kid)) {
    const res = await fetch("https://appleid.apple.com/auth/keys");
    if (!res.ok) throw new Error(`apple keys ${res.status}`);
    appleCache = { keys: ((await res.json()) as { keys: Jwk[] }).keys, until: now + 3_600_000 };
  }
  return appleCache.keys.find((k) => k.kid === kid);
};
