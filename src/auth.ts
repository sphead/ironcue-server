import { deleteSocialStatements } from "./social.ts";
import type { Env } from "./router.ts";
import { leaveCrew } from "./partners.ts";

const SESSION_DAYS = 180;

function b64url(bytes: Uint8Array): string {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export async function sha256Hex(text: string): Promise<string> {
  const d = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)));
  return [...d].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export interface User {
  id: string;
  display_name: string;
  email: string | null;
  created_at: number;
  terms_version: string | null;
  terms_accepted_at: number | null;
  last_seen_at?: number | null;
}

const DAY = 86_400_000;

/** Finds the account linked to this provider identity, or creates one. */
export async function upsertUser(
  env: Env,
  provider: "google" | "apple",
  subject: string,
  email: string | null,
  name: string,
): Promise<{ user: User; created: boolean }> {
  const now = Date.now();
  const existing = await env.DB.prepare(
    "SELECT u.id, u.display_name, u.email, u.created_at, u.terms_version, u.terms_accepted_at FROM identities i JOIN users u ON u.id = i.user_id WHERE i.provider = ? AND i.subject = ? AND u.deleted_at IS NULL",
  )
    .bind(provider, subject)
    .first<User>();
  if (existing) {
    // Keep the email current (people change it on Google); keep a name the user may have set.
    if (email && email !== existing.email) existing.email = email;
    await env.DB.prepare("UPDATE users SET email = ?, last_seen_at = ? WHERE id = ?").bind(existing.email, now, existing.id).run();
    return { user: existing, created: false };
  }
  const id = crypto.randomUUID();
  await env.DB.batch([
    env.DB.prepare("INSERT INTO users (id, display_name, email, created_at, last_seen_at) VALUES (?, ?, ?, ?, ?)").bind(id, name, email, now, now),
    env.DB.prepare("INSERT INTO identities (provider, subject, user_id, created_at) VALUES (?, ?, ?, ?)").bind(provider, subject, id, now),
  ]);
  return { user: { id, display_name: name, email, created_at: now, terms_version: null, terms_accepted_at: null }, created: true };
}

export async function createSession(env: Env, userId: string, device: string): Promise<{ token: string; expiresAt: number }> {
  const token = b64url(crypto.getRandomValues(new Uint8Array(32)));
  const now = Date.now();
  const expiresAt = now + SESSION_DAYS * 86_400_000;
  await env.DB.prepare("INSERT INTO sessions (token_hash, user_id, created_at, expires_at, device) VALUES (?, ?, ?, ?, ?)")
    .bind(await sha256Hex(token), userId, now, expiresAt, device.slice(0, 60))
    .run();
  // At most 20 signed-in devices per account: the oldest sign-ins are ended.
  await env.DB.prepare(
    "DELETE FROM sessions WHERE user_id = ?1 AND token_hash NOT IN (SELECT token_hash FROM sessions WHERE user_id = ?1 ORDER BY created_at DESC LIMIT 20)",
  )
    .bind(userId)
    .run();
  return { token, expiresAt };
}

/** The signed-in user for a request's "Authorization: Bearer <token>", or null. */
export async function authenticate(env: Env, request: Request): Promise<{ user: User; tokenHash: string } | null> {
  const m = /^Bearer ([A-Za-z0-9_-]{20,100})$/.exec(request.headers.get("authorization") ?? "");
  if (!m) return null;
  const tokenHash = await sha256Hex(m[1]);
  const user = await env.DB.prepare(
    "SELECT u.id, u.display_name, u.email, u.created_at, u.terms_version, u.terms_accepted_at, u.last_seen_at FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token_hash = ? AND s.expires_at > ? AND u.deleted_at IS NULL",
  )
    .bind(tokenHash, Date.now())
    .first<User>();
  if (!user) return null;
  // Last use, at most one write a day (long-inactive accounts are deleted after 2 years).
  const now = Date.now();
  if (!user.last_seen_at || user.last_seen_at < now - DAY) {
    await env.DB.prepare("UPDATE users SET last_seen_at = ? WHERE id = ?").bind(now, user.id).run();
    user.last_seen_at = now;
  }
  return { user, tokenHash };
}

export async function deleteSession(env: Env, tokenHash: string): Promise<void> {
  await env.DB.prepare("DELETE FROM sessions WHERE token_hash = ?").bind(tokenHash).run();
}

/** Permanently deletes the account and everything linked to it. */
export async function deleteAccount(env: Env, userId: string): Promise<void> {
  // Leave the crew first, so ownership passes on (or the crew closes) properly.
  await leaveCrew(env, userId);
  await env.DB.batch([
    ...deleteSocialStatements(env, userId),
    env.DB.prepare("DELETE FROM backups WHERE user_id = ?").bind(userId),
    env.DB.prepare("DELETE FROM entitlements WHERE user_id = ?").bind(userId),
    env.DB.prepare("DELETE FROM activity WHERE user_id = ?").bind(userId),
    env.DB.prepare("DELETE FROM fair_scores WHERE user_id = ?").bind(userId),
    env.DB.prepare("DELETE FROM crew_live WHERE host_id = ?").bind(userId),
    env.DB.prepare("DELETE FROM sessions WHERE user_id = ?").bind(userId),
    env.DB.prepare("DELETE FROM identities WHERE user_id = ?").bind(userId),
    env.DB.prepare("DELETE FROM users WHERE id = ?").bind(userId),
  ]);
}
