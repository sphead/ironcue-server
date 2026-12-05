// Push notifications: Firebase Cloud Messaging (Android) and Apple Push Notification service (iPhone).
// Off until the secrets are set: FCM_SERVICE_ACCOUNT (Firebase service-account JSON) and APNS_KEY / APNS_KEY_ID /
// APNS_TEAM_ID (an Apple .p8 key). Messages carry no workout data: a short text and what to open.

import type { Env } from "./router.ts";

/** What happened. The phone shows it in its own language (Android builds the notification; iPhone uses loc keys). */
export type PushKind = "friend_live" | "join_request" | "join_accepted" | "friend_joined";

export interface PushMessage {
  kind: PushKind;
  /** The friend's display name. */
  name: string;
  /** Small string values the app uses to open the right screen (session id). */
  data: Record<string, string>;
}

/** English fallback text (shown if a phone has no translation). */
export function englishText(m: PushMessage): { title: string; body: string } {
  switch (m.kind) {
    case "friend_live": return { title: `${m.name} is training now`, body: "Tap to ask to join them." };
    case "join_request": return { title: `${m.name} wants to train with you`, body: "Open Ironcue to accept or decline." };
    case "join_accepted": return { title: `${m.name} said yes`, body: "Tap to start training together." };
    case "friend_joined": return { title: `${m.name} joined your workout`, body: "You're training together now." };
  }
}

const LOC_KEYS: Record<PushKind, [string, string]> = {
  friend_live: ["PUSH_FRIEND_LIVE_TITLE", "PUSH_FRIEND_LIVE_BODY"],
  join_request: ["PUSH_JOIN_REQUEST_TITLE", "PUSH_JOIN_REQUEST_BODY"],
  join_accepted: ["PUSH_JOIN_ACCEPTED_TITLE", "PUSH_JOIN_ACCEPTED_BODY"],
  friend_joined: ["PUSH_FRIEND_JOINED_TITLE", "PUSH_FRIEND_JOINED_BODY"],
};

export interface PushTarget { token: string; platform: "android" | "ios" }

/** Sends one message to one phone. "gone" = the token is no longer valid (the app was removed). */
export type PushSender = (target: PushTarget, msg: PushMessage) => Promise<"ok" | "gone" | "failed">;

function b64url(bytes: Uint8Array | string): string {
  const b = typeof bytes === "string" ? new TextEncoder().encode(bytes) : bytes;
  let s = "";
  for (const x of b) s += String.fromCharCode(x);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function pemBody(pem: string): Uint8Array {
  const body = pem.replace(/-----[^-]+-----/g, "").replace(/\s+/g, "");
  return Uint8Array.from(atob(body), (c) => c.charCodeAt(0));
}

let fcmToken: { token: string; until: number } | null = null;
let apnsJwt: { jwt: string; until: number } | null = null;

async function fcmAccess(sa: { client_email: string; private_key: string; token_uri?: string }): Promise<string> {
  if (fcmToken && fcmToken.until > Date.now() + 60_000) return fcmToken.token;
  const aud = sa.token_uri ?? "https://oauth2.googleapis.com/token";
  const now = Math.floor(Date.now() / 1000);
  const unsigned = `${b64url(JSON.stringify({ alg: "RS256", typ: "JWT" }))}.${b64url(
    JSON.stringify({ iss: sa.client_email, scope: "https://www.googleapis.com/auth/firebase.messaging", aud, iat: now, exp: now + 3600 }),
  )}`;
  const key = await crypto.subtle.importKey("pkcs8", pemBody(sa.private_key), { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["sign"]);
  const sig = new Uint8Array(await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key, new TextEncoder().encode(unsigned)));
  const res = await fetch(aud, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion: `${unsigned}.${b64url(sig)}` }),
  });
  if (!res.ok) throw new Error(`fcm oauth ${res.status}`);
  const t = (await res.json()) as { access_token: string; expires_in: number };
  fcmToken = { token: t.access_token, until: Date.now() + t.expires_in * 1000 };
  return t.access_token;
}

async function apnsToken(env: Env): Promise<string> {
  // Apple accepts a token for up to an hour; make a new one every 40 minutes.
  if (apnsJwt && apnsJwt.until > Date.now()) return apnsJwt.jwt;
  const unsigned = `${b64url(JSON.stringify({ alg: "ES256", kid: env.APNS_KEY_ID }))}.${b64url(
    JSON.stringify({ iss: env.APNS_TEAM_ID, iat: Math.floor(Date.now() / 1000) }),
  )}`;
  const key = await crypto.subtle.importKey("pkcs8", pemBody(env.APNS_KEY!), { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"]);
  const sig = new Uint8Array(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, key, new TextEncoder().encode(unsigned)));
  apnsJwt = { jwt: `${unsigned}.${b64url(sig)}`, until: Date.now() + 40 * 60_000 };
  return apnsJwt.jwt;
}

/** The real sender, or null when neither service is configured. */
export function pushSender(env: Env): PushSender | null {
  let sa: { client_email: string; private_key: string; token_uri?: string; project_id: string } | null = null;
  try {
    if (env.FCM_SERVICE_ACCOUNT) sa = JSON.parse(env.FCM_SERVICE_ACCOUNT);
    if (sa && (!sa.client_email || !sa.private_key || !sa.project_id)) sa = null;
  } catch {
    sa = null;
  }
  const apns = !!(env.APNS_KEY && env.APNS_KEY_ID && env.APNS_TEAM_ID);
  if (!sa && !apns) return null;
  return async (t, msg) => {
    try {
      if (t.platform === "android") {
        if (!sa) return "failed";
        const res = await fetch(`https://fcm.googleapis.com/v1/projects/${encodeURIComponent(sa.project_id)}/messages:send`, {
          method: "POST",
          headers: { authorization: `Bearer ${await fcmAccess(sa)}`, "content-type": "application/json" },
          body: JSON.stringify({
            // Data only: the app builds the notification in the phone's language.
            message: { token: t.token, data: { ...msg.data, kind: msg.kind, name: msg.name.slice(0, 40) }, android: { priority: "high" } },
          }),
        });
        if (res.status === 404 || res.status === 400) return "gone";
        return res.ok ? "ok" : "failed";
      }
      if (!apns) return "failed";
      const host = env.APNS_HOST === "sandbox" ? "api.sandbox.push.apple.com" : "api.push.apple.com";
      const res = await fetch(`https://${host}/3/device/${encodeURIComponent(t.token)}`, {
        method: "POST",
        headers: {
          authorization: `bearer ${await apnsToken(env)}`,
          "apns-topic": env.APPLE_BUNDLE_ID,
          "apns-push-type": "alert",
          "apns-priority": "10",
          ...(msg.data.tag ? { "apns-collapse-id": msg.data.tag.slice(0, 64) } : {}),
          "content-type": "application/json",
        },
        body: JSON.stringify({
          aps: {
            alert: { ...englishText(msg), "title-loc-key": LOC_KEYS[msg.kind][0], "title-loc-args": [msg.name.slice(0, 40)], "loc-key": LOC_KEYS[msg.kind][1] },
            sound: "default",
          },
          ...msg.data, kind: msg.kind,
        }),
      });
      if (res.status === 410 || res.status === 400) return "gone";
      return res.ok ? "ok" : "failed";
    } catch {
      return "failed";
    }
  };
}

const TOKEN = /^[A-Za-z0-9:_\-.]{20,300}$/;
const TZ = /^[A-Za-z_]+(\/[A-Za-z0-9_+\-]+){0,2}$/;

/** Saves a phone's push token for this account (moving it from any other account that had it). */
export async function savePushToken(env: Env, userId: string, rawToken: unknown, rawPlatform: unknown, rawTz: unknown): Promise<boolean> {
  if (typeof rawToken !== "string" || !TOKEN.test(rawToken)) return false;
  if (rawPlatform !== "android" && rawPlatform !== "ios") return false;
  const tz = typeof rawTz === "string" && TZ.test(rawTz) && validTz(rawTz) ? rawTz : null;
  await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO push_tokens (token, user_id, platform, tz, updated_at) VALUES (?1, ?2, ?3, ?4, ?5)
       ON CONFLICT(token) DO UPDATE SET user_id = ?2, platform = ?3, tz = ?4, updated_at = ?5`,
    ).bind(rawToken, userId, rawPlatform, tz, Date.now()),
    // At most 10 phones per account: the oldest tokens go.
    env.DB.prepare(
      "DELETE FROM push_tokens WHERE user_id = ?1 AND token NOT IN (SELECT token FROM push_tokens WHERE user_id = ?1 ORDER BY updated_at DESC LIMIT 10)",
    ).bind(userId),
  ]);
  return true;
}

export async function deletePushToken(env: Env, userId: string, rawToken: unknown): Promise<void> {
  if (typeof rawToken !== "string" || !TOKEN.test(rawToken)) return;
  await env.DB.prepare("DELETE FROM push_tokens WHERE token = ? AND user_id = ?").bind(rawToken, userId).run();
}

export function validTz(tz: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

/** Local hour (0-23) and day (YYYY-MM-DD) in a time zone; UTC when unknown. */
export function localTime(tz: string | null, now: number): { hour: number; day: string } {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: tz && validTz(tz) ? tz : "UTC", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", hourCycle: "h23",
  }).formatToParts(new Date(now));
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? "00";
  return { hour: Number(get("hour")) % 24, day: `${get("year")}-${get("month")}-${get("day")}` };
}

/** Quiet hours: nothing is sent from 22:00 to 7:00 local time. */
export const quiet = (hour: number) => hour >= 22 || hour < 7;

/** Sends to every phone of these accounts; drops tokens that are gone. */
export async function sendToUsers(env: Env, sender: PushSender | null, userIds: string[], msg: PushMessage): Promise<number> {
  if (!sender || userIds.length === 0) return 0;
  const rows = (await env.DB.prepare(`SELECT token, platform FROM push_tokens WHERE user_id IN (${userIds.map(() => "?").join(",")}) LIMIT 200`)
    .bind(...userIds).all<PushTarget>()).results;
  let sent = 0;
  for (const r of rows) {
    const res = await sender(r, msg);
    if (res === "ok") sent++;
    if (res === "gone") await env.DB.prepare("DELETE FROM push_tokens WHERE token = ?").bind(r.token).run();
  }
  return sent;
}
