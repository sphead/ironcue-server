// Google Play subscription checks with the Play Developer API (purchases.subscriptionsv2), using a
// service account whose JSON key is the Worker secret PLAY_SERVICE_ACCOUNT.

export const PRO_PRODUCT_ID = "ironcue_pro";
/** One-time purchase: Pro for life (a Play "in-app product", not a subscription). */
export const LIFETIME_PRODUCT_ID = "ironcue_pro_lifetime";
/** Stored expiry for lifetime purchases (year 2255). */
export const LIFETIME_EXPIRES = 9_000_000_000_000;

export interface PlaySubscription {
  state: string;                      // SUBSCRIPTION_STATE_*
  productId: string;
  expiresAt: number;                  // ms; latest expiry across line items
  autoRenew: boolean;
  acknowledged: boolean;
  obfuscatedAccountId: string | null; // set by the app at purchase: proAccountTag(userId)
  test: boolean;
  linkedPurchaseToken: string | null; // an earlier purchase this one replaces
}

export interface PlayApi {
  /** null = Google doesn't know this token (invalid, or for another app). Throws if Google can't be reached. */
  getSubscription(purchaseToken: string): Promise<PlaySubscription | null>;
  acknowledge(productId: string, purchaseToken: string): Promise<void>;
  /** A one-time product purchase; null = unknown token. Throws if Google can't be reached. */
  getProduct?(productId: string, purchaseToken: string): Promise<PlaySubscription | null>;
  acknowledgeProduct?(productId: string, purchaseToken: string): Promise<void>;
}

/** purchases.products → the same shape as a subscription (bought = active "for life"; refunded/cancelled = expired). */
export function parseProduct(productId: string, o: Record<string, unknown>): PlaySubscription {
  const bought = o.purchaseState === 0;
  return {
    state: bought ? "LIFETIME" : o.purchaseState === 2 ? "PENDING" : "REVOKED",
    productId,
    expiresAt: bought ? LIFETIME_EXPIRES : 0,
    autoRenew: false,
    acknowledged: o.acknowledgementState === 1,
    obfuscatedAccountId: typeof o.obfuscatedExternalAccountId === "string" ? o.obfuscatedExternalAccountId : null,
    test: o.purchaseType === 0,
    linkedPurchaseToken: null,
  };
}

/** States in which the buyer still has Pro (CANCELED = won't renew, but paid time remains). */
const ENTITLED_STATES = new Set(["SUBSCRIPTION_STATE_ACTIVE", "SUBSCRIPTION_STATE_IN_GRACE_PERIOD", "SUBSCRIPTION_STATE_CANCELED"]);

export function isEntitled(s: { state: string; expiresAt: number; productId: string }, now: number): boolean {
  if (s.productId === LIFETIME_PRODUCT_ID) return s.state === "LIFETIME";
  return s.productId === PRO_PRODUCT_ID && ENTITLED_STATES.has(s.state) && s.expiresAt > now;
}

/** What the app passes to Play as the obfuscated account id: ties a purchase to one Ironcue account. */
export async function proAccountTag(userId: string): Promise<string> {
  const d = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`ironcue:${userId}`)));
  return [...d].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export function parseSubscription(o: Record<string, unknown>): PlaySubscription {
  const items = Array.isArray(o.lineItems) ? (o.lineItems as Array<Record<string, unknown>>) : [];
  const expiries = items.map((li) => Date.parse(String(li.expiryTime ?? ""))).filter((n) => Number.isFinite(n));
  const ext = (o.externalAccountIdentifiers ?? {}) as Record<string, unknown>;
  return {
    state: String(o.subscriptionState ?? "SUBSCRIPTION_STATE_UNSPECIFIED"),
    productId: String(items[0]?.productId ?? ""),
    expiresAt: expiries.length ? Math.max(...expiries) : 0,
    autoRenew: items.some((li) => (li.autoRenewingPlan as Record<string, unknown> | undefined)?.autoRenewEnabled === true),
    acknowledged: o.acknowledgementState === "ACKNOWLEDGEMENT_STATE_ACKNOWLEDGED",
    obfuscatedAccountId: typeof ext.obfuscatedExternalAccountId === "string" ? ext.obfuscatedExternalAccountId : null,
    test: o.testPurchase != null,
    linkedPurchaseToken: typeof o.linkedPurchaseToken === "string" ? o.linkedPurchaseToken : null,
  };
}

interface ServiceAccount {
  client_email: string;
  private_key: string;
  token_uri?: string;
}

function b64url(bytes: Uint8Array | string): string {
  const b = typeof bytes === "string" ? new TextEncoder().encode(bytes) : bytes;
  let s = "";
  for (const x of b) s += String.fromCharCode(x);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

async function importKey(pem: string): Promise<CryptoKey> {
  const body = pem.replace(/-----[^-]+-----/g, "").replace(/\s+/g, "");
  const der = Uint8Array.from(atob(body), (c) => c.charCodeAt(0));
  return crypto.subtle.importKey("pkcs8", der, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["sign"]);
}

let tokenCache: { token: string; until: number } | null = null;

/** The real Play API, or null when the service account secret isn't set yet. */
export function googlePlay(packageName: string, serviceAccountJson: string | undefined): PlayApi | null {
  if (!serviceAccountJson) return null;
  let sa: ServiceAccount;
  try {
    sa = JSON.parse(serviceAccountJson);
    if (!sa.client_email || !sa.private_key) return null;
  } catch {
    return null;
  }
  const tokenUri = sa.token_uri ?? "https://oauth2.googleapis.com/token";

  async function accessToken(): Promise<string> {
    if (tokenCache && tokenCache.until > Date.now() + 60_000) return tokenCache.token;
    const now = Math.floor(Date.now() / 1000);
    const unsigned = `${b64url(JSON.stringify({ alg: "RS256", typ: "JWT" }))}.${b64url(
      JSON.stringify({ iss: sa.client_email, scope: "https://www.googleapis.com/auth/androidpublisher", aud: tokenUri, iat: now, exp: now + 3600 }),
    )}`;
    const sig = new Uint8Array(await crypto.subtle.sign("RSASSA-PKCS1-v1_5", await importKey(sa.private_key), new TextEncoder().encode(unsigned)));
    const res = await fetch(tokenUri, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion: `${unsigned}.${b64url(sig)}` }),
    });
    if (!res.ok) throw new Error(`google oauth ${res.status}`);
    const t = (await res.json()) as { access_token: string; expires_in: number };
    tokenCache = { token: t.access_token, until: Date.now() + t.expires_in * 1000 };
    return t.access_token;
  }

  const base = `https://androidpublisher.googleapis.com/androidpublisher/v3/applications/${encodeURIComponent(packageName)}/purchases`;
  return {
    async getSubscription(purchaseToken) {
      const res = await fetch(`${base}/subscriptionsv2/tokens/${encodeURIComponent(purchaseToken)}`, {
        headers: { authorization: `Bearer ${await accessToken()}` },
      });
      if (res.status === 404 || res.status === 410 || res.status === 400) return null;
      if (!res.ok) throw new Error(`play ${res.status}`);
      return parseSubscription((await res.json()) as Record<string, unknown>);
    },
    async getProduct(productId, purchaseToken) {
      const res = await fetch(`${base}/products/${encodeURIComponent(productId)}/tokens/${encodeURIComponent(purchaseToken)}`, {
        headers: { authorization: `Bearer ${await accessToken()}` },
      });
      if (res.status === 404 || res.status === 410 || res.status === 400) return null;
      if (!res.ok) throw new Error(`play ${res.status}`);
      return parseProduct(productId, (await res.json()) as Record<string, unknown>);
    },
    async acknowledgeProduct(productId, purchaseToken) {
      await fetch(`${base}/products/${encodeURIComponent(productId)}/tokens/${encodeURIComponent(purchaseToken)}:acknowledge`, {
        method: "POST",
        headers: { authorization: `Bearer ${await accessToken()}`, "content-type": "application/json" },
        body: "{}",
      });
    },
    async acknowledge(productId, purchaseToken) {
      await fetch(`${base}/subscriptions/${encodeURIComponent(productId)}/tokens/${encodeURIComponent(purchaseToken)}:acknowledge`, {
        method: "POST",
        headers: { authorization: `Bearer ${await accessToken()}`, "content-type": "application/json" },
        body: "{}",
      });
    },
  };
}
