// Invite a friend. Everyone has a personal code. A NEW account can use one code; once that friend has finished
// 2 workouts on 2 different days, each at least 20 minutes long (timed by this server, not the phone) with at least
// 6 sets, the friend and the inviter each get a 2-week Pro code for their own store (Apple offer code / Google Play
// promo code, redeemed in the store's own screen). One reward per person. The codes are uploaded on the admin page.
import { newCode } from "./partners.ts";
import type { Env } from "./router.ts";

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
/** A code can only be used by an account created this recently. */
export const CLAIM_WINDOW = 7 * DAY;
export const MIN_WORKOUT = 20 * MIN;
export const MAX_WORKOUT = 6 * HOUR;
export const MIN_SETS = 6;
export const WORKOUTS_NEEDED = 2;
/** The two counted workouts must be on different (UTC) days and at least this far apart. */
const APART = 12 * HOUR;
const CODE = /^[A-Z2-9]{8}$/;
const TOKEN = /^[A-Za-z0-9_-]{43}$/;

export const INVITE_URL = "https://ironcue.app/invite/?c=";

async function sha256(s: string): Promise<string> {
  const h = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s)));
  return [...h].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function randomToken(): string {
  const b = crypto.getRandomValues(new Uint8Array(32));
  let s = "";
  for (const x of b) s += String.fromCharCode(x);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** Your code (made on first use). */
async function codeOf(env: Env, me: string): Promise<string> {
  const have = await env.DB.prepare("SELECT code FROM invite_codes WHERE user_id = ?").bind(me).first<{ code: string }>();
  if (have) return have.code;
  for (let i = 0; i < 5; i++) {
    const code = newCode();
    const r = await env.DB.prepare("INSERT OR IGNORE INTO invite_codes (user_id, code, created_at) VALUES (?, ?, ?)").bind(me, code, Date.now()).run();
    if ((r.meta.changes ?? 0) === 1) return code;
    const again = await env.DB.prepare("SELECT code FROM invite_codes WHERE user_id = ?").bind(me).first<{ code: string }>();
    if (again) return again.code;
  }
  throw new Error("no_code");
}

export interface RewardView { reason: "inviter" | "friend"; code: string | null; platform: string | null }

async function rewardOf(env: Env, me: string): Promise<RewardView | null> {
  const r = await env.DB.prepare("SELECT reason, code, platform FROM rewards WHERE user_id = ?").bind(me)
    .first<{ reason: "inviter" | "friend"; code: string | null; platform: string | null }>();
  return r ? { reason: r.reason, code: r.code, platform: r.platform } : null;
}

/** Counted workouts so far (0, 1 or 2) for a friend's claim. */
async function progress(env: Env, me: string, since: number): Promise<{ count: number; qualifies: boolean }> {
  const rows = (await env.DB.prepare(
    "SELECT finished_at FROM invite_workouts WHERE friend_id = ? AND counted = 1 AND started_at >= ? ORDER BY finished_at",
  ).bind(me, since).all<{ finished_at: number }>()).results.map((r) => r.finished_at);
  if (!rows.length) return { count: 0, qualifies: false };
  // Two on different days: the first one, and any later one on another UTC day at least 12 hours after it.
  const first = rows[0];
  const second = rows.find((t) => t - first >= APART && Math.floor(t / DAY) !== Math.floor(first / DAY));
  return second ? { count: 2, qualifies: true } : { count: 1, qualifies: false };
}

export async function inviteInfo(env: Env, me: string) {
  const code = await codeOf(env, me);
  const mine = await env.DB.prepare("SELECT rewarded_at FROM invite_codes WHERE user_id = ?").bind(me).first<{ rewarded_at: number | null }>();
  const friends = await env.DB.prepare(
    "SELECT COUNT(*) AS joined, SUM(CASE WHEN qualified_at IS NOT NULL THEN 1 ELSE 0 END) AS qualified FROM invite_claims WHERE inviter_id = ?",
  ).bind(me).first<{ joined: number; qualified: number | null }>();
  const claim = await env.DB.prepare("SELECT created_at, qualified_at FROM invite_claims WHERE friend_id = ?").bind(me)
    .first<{ created_at: number; qualified_at: number | null }>();
  return {
    code,
    url: INVITE_URL + code,
    friendsJoined: friends?.joined ?? 0,
    friendsQualified: friends?.qualified ?? 0,
    inviterRewarded: !!mine?.rewarded_at,
    // Set when you joined with someone's code.
    joined: claim
      ? { progress: claim.qualified_at ? WORKOUTS_NEEDED : (await progress(env, me, claim.created_at)).count, needed: WORKOUTS_NEEDED, qualified: !!claim.qualified_at }
      : null,
    reward: await rewardOf(env, me),
  };
}

export type ClaimResult = "ok" | "invalid_code" | "own_code" | "not_new" | "already_joined" | "not_allowed";

/** A new account uses a friend's code (once). */
export async function claim(env: Env, me: string, accountCreatedAt: number, raw: unknown, now = Date.now()): Promise<ClaimResult> {
  const code = typeof raw === "string" ? raw.trim().toUpperCase().replace(/[^A-Z0-9]/g, "") : "";
  if (!CODE.test(code)) return "invalid_code";
  const owner = await env.DB.prepare("SELECT user_id FROM invite_codes WHERE code = ?").bind(code).first<{ user_id: string }>();
  if (!owner) return "invalid_code";
  if (owner.user_id === me) return "own_code";
  if (now - accountCreatedAt > CLAIM_WINDOW) return "not_new";
  if (await env.DB.prepare("SELECT 1 AS x FROM invite_claims WHERE friend_id = ?").bind(me).first()) return "already_joined";
  // No swapping codes: someone who joined with YOUR code can't be the one who invited you.
  if (await env.DB.prepare("SELECT 1 AS x FROM invite_claims WHERE friend_id = ? AND inviter_id = ?").bind(owner.user_id, me).first()) return "not_allowed";
  const r = await env.DB.prepare("INSERT OR IGNORE INTO invite_claims (friend_id, inviter_id, created_at) VALUES (?, ?, ?)").bind(me, owner.user_id, now).run();
  return (r.meta.changes ?? 0) === 1 ? "ok" : "already_joined";
}

/** The friend's app says a workout started: the server notes the time and hands back a one-time token. */
export async function startWorkout(env: Env, me: string, now = Date.now()): Promise<string | null> {
  const c = await env.DB.prepare("SELECT qualified_at FROM invite_claims WHERE friend_id = ?").bind(me).first<{ qualified_at: number | null }>();
  if (!c || c.qualified_at) return null;
  const token = randomToken();
  await env.DB.batch([
    // Unfinished starts expire; at most a handful are kept.
    env.DB.prepare("DELETE FROM invite_workouts WHERE friend_id = ? AND finished_at IS NULL AND started_at < ?").bind(me, now - MAX_WORKOUT),
    env.DB.prepare(
      "DELETE FROM invite_workouts WHERE token_hash IN (SELECT token_hash FROM invite_workouts WHERE friend_id = ?1 AND finished_at IS NULL ORDER BY started_at DESC LIMIT -1 OFFSET 4)",
    ).bind(me),
    env.DB.prepare("INSERT INTO invite_workouts (token_hash, friend_id, started_at) VALUES (?, ?, ?)").bind(await sha256(token), me, now),
  ]);
  return token;
}

export type FinishResult = { ok: true; counted: boolean; progress: number; qualified: boolean } | { ok: false; error: "bad_request" | "not_found" };

/**
 * The friend's app says the workout finished, with its set count. It counts when the server saw at least 20 minutes
 * (and at most 6 hours) between start and finish and there were at least 6 sets. Two counted workouts on different
 * days qualify: both people's rewards are created (the inviter's only once, ever).
 */
export async function finishWorkout(env: Env, me: string, rawToken: unknown, rawSets: unknown, now = Date.now()): Promise<FinishResult> {
  if (typeof rawToken !== "string" || !TOKEN.test(rawToken)) return { ok: false, error: "bad_request" };
  if (typeof rawSets !== "number" || !Number.isInteger(rawSets) || rawSets < 0 || rawSets > 500) return { ok: false, error: "bad_request" };
  const hash = await sha256(rawToken);
  const w = await env.DB.prepare("SELECT started_at, finished_at FROM invite_workouts WHERE token_hash = ? AND friend_id = ?").bind(hash, me)
    .first<{ started_at: number; finished_at: number | null }>();
  if (!w || w.finished_at !== null) return { ok: false, error: "not_found" };
  const length = now - w.started_at;
  const counted = length >= MIN_WORKOUT && length <= MAX_WORKOUT && rawSets >= MIN_SETS;
  await env.DB.prepare("UPDATE invite_workouts SET finished_at = ?, sets = ?, counted = ? WHERE token_hash = ? AND finished_at IS NULL")
    .bind(now, rawSets, counted ? 1 : 0, hash).run();
  const c = await env.DB.prepare("SELECT inviter_id, created_at, qualified_at FROM invite_claims WHERE friend_id = ?").bind(me)
    .first<{ inviter_id: string; created_at: number; qualified_at: number | null }>();
  if (!c) return { ok: false, error: "not_found" };
  if (c.qualified_at) return { ok: true, counted, progress: WORKOUTS_NEEDED, qualified: true };
  const p = await progress(env, me, c.created_at);
  if (!p.qualifies) return { ok: true, counted, progress: p.count, qualified: false };
  const q = await env.DB.prepare("UPDATE invite_claims SET qualified_at = ? WHERE friend_id = ? AND qualified_at IS NULL").bind(now, me).run();
  if ((q.meta.changes ?? 0) === 1) {
    // One reward per person: the friend's now; the inviter's only for their first qualified friend.
    const first = await env.DB.prepare("UPDATE invite_codes SET rewarded_at = ? WHERE user_id = ? AND rewarded_at IS NULL").bind(now, c.inviter_id).run();
    const stmts = [env.DB.prepare("INSERT OR IGNORE INTO rewards (user_id, reason, earned_at) VALUES (?, 'friend', ?)").bind(me, now)];
    if ((first.meta.changes ?? 0) === 1) {
      stmts.push(env.DB.prepare("INSERT OR IGNORE INTO rewards (user_id, reason, earned_at) VALUES (?, 'inviter', ?)").bind(c.inviter_id, now));
    }
    await env.DB.batch(stmts);
  }
  return { ok: true, counted, progress: WORKOUTS_NEEDED, qualified: true };
}

export type RewardCodeResult = { ok: true; code: string; platform: "ios" | "android" } | { ok: false; error: "no_reward" | "no_codes" | "bad_request" };

/** Your 2-week code for your store, handed out once from the uploaded batch (the same code every time after). */
export async function rewardCode(env: Env, me: string, platform: unknown, now = Date.now()): Promise<RewardCodeResult> {
  if (platform !== "ios" && platform !== "android") return { ok: false, error: "bad_request" };
  const r = await rewardOf(env, me);
  if (!r) return { ok: false, error: "no_reward" };
  if (r.code && (r.platform === "ios" || r.platform === "android")) return { ok: true, code: r.code, platform: r.platform };
  // Take one free code; the conditional update makes sure two requests can't get the same one.
  for (let i = 0; i < 3; i++) {
    const free = await env.DB.prepare("SELECT code FROM reward_codes WHERE platform = ? AND assigned_at IS NULL LIMIT 1").bind(platform).first<{ code: string }>();
    if (!free) return { ok: false, error: "no_codes" };
    const take = await env.DB.prepare("UPDATE reward_codes SET user_id = ?, assigned_at = ? WHERE code = ? AND assigned_at IS NULL").bind(me, now, free.code).run();
    if ((take.meta.changes ?? 0) !== 1) continue;
    const set = await env.DB.prepare("UPDATE rewards SET code = ?, platform = ? WHERE user_id = ? AND code IS NULL").bind(free.code, platform, me).run();
    if ((set.meta.changes ?? 0) === 1) return { ok: true, code: free.code, platform };
    // Another request already gave this person a code: put this one back.
    await env.DB.prepare("UPDATE reward_codes SET user_id = NULL, assigned_at = NULL WHERE code = ?").bind(free.code).run();
    const again = await rewardOf(env, me);
    if (again?.code) return { ok: true, code: again.code, platform: again.platform as "ios" | "android" };
  }
  return { ok: false, error: "no_codes" };
}

/** Admin page: add codes (one per line). Returns how many were new. */
export async function addRewardCodes(env: Env, platform: string, text: string): Promise<number> {
  if (platform !== "ios" && platform !== "android") return 0;
  const codes = [...new Set(text.split(/[\s,;]+/).map((c) => c.trim()).filter((c) => /^[A-Za-z0-9-]{6,40}$/.test(c)))].slice(0, 2000);
  let added = 0;
  for (let i = 0; i < codes.length; i += 50) {
    const chunk = codes.slice(i, i + 50);
    const res = await env.DB.batch(chunk.map((c) => env.DB.prepare("INSERT OR IGNORE INTO reward_codes (code, platform, created_at) VALUES (?, ?, ?)").bind(c, platform, Date.now())));
    added += res.reduce((n, r) => n + (r.meta.changes ?? 0), 0);
  }
  return added;
}

export async function inviteStats(env: Env) {
  const q = <T>(sql: string) => env.DB.prepare(sql).first<T>();
  const codes = (await env.DB.prepare(
    "SELECT platform, SUM(CASE WHEN assigned_at IS NULL THEN 1 ELSE 0 END) AS free, COUNT(*) AS total FROM reward_codes GROUP BY platform",
  ).all<{ platform: string; free: number; total: number }>()).results;
  const claims = await q<{ joined: number; qualified: number | null }>(
    "SELECT COUNT(*) AS joined, SUM(CASE WHEN qualified_at IS NOT NULL THEN 1 ELSE 0 END) AS qualified FROM invite_claims",
  );
  const waiting = await q<{ n: number }>("SELECT COUNT(*) AS n FROM rewards WHERE code IS NULL");
  return {
    codes: Object.fromEntries(codes.map((c) => [c.platform, { free: c.free, total: c.total }])) as Record<string, { free: number; total: number }>,
    joined: claims?.joined ?? 0,
    qualified: claims?.qualified ?? 0,
    rewardsWaiting: waiting?.n ?? 0,
  };
}
