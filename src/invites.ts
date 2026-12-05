// Invite a friend, and founding members.
//
// Everyone has a personal code. A NEW account can use one code; once that friend has finished 2 workouts on 2
// different days, each at least 20 minutes long (timed by this server, not the phone) with at least 6 sets, the
// friend gets a 2-week Pro code, and the inviter earns milestone rewards: 2 weeks for the 1st qualified friend,
// 1 month for the 3rd and 3 months for the 6th (friends after the 6th earn nothing more).
//
// Founding members: the first 100 accounts that finish 2 such workouts on 2 different days get a 3-month Pro code.
//
// Every reward is a store code for the person's own store (Apple offer code / Google Play promo code, redeemed in the
// store's own screen), taken from a pool per reward kind uploaded on the admin page: each kind is its own offer in the
// stores, because Apple lets a person redeem one code per offer.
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

/** Reward kinds and their length in days (each is a separate offer/promotion in the stores). */
export const REWARDS = { friend: 14, inviter1: 14, inviter3: 30, inviter6: 90, founder: 90 } as const;
export type RewardKind = keyof typeof REWARDS;
const KINDS = Object.keys(REWARDS) as RewardKind[];
/** The inviter's milestones: qualified friends -> reward. */
export const MILESTONES: ReadonlyArray<[number, RewardKind]> = [[1, "inviter1"], [3, "inviter3"], [6, "inviter6"]];
export const MAX_FRIENDS = 6;
export const FOUNDER_SPOTS = 100;
/** At most this many new accounts can use one person's code per day (a guard against fake accounts). */
export const CLAIMS_PER_DAY = 5;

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

export interface RewardView { kind: RewardKind; days: number; code: string | null; platform: string | null }

async function rewardsOf(env: Env, me: string): Promise<RewardView[]> {
  const rows = (await env.DB.prepare("SELECT kind, code, platform FROM rewards WHERE user_id = ? ORDER BY earned_at, kind").bind(me)
    .all<{ kind: RewardKind; code: string | null; platform: string | null }>()).results;
  return rows.filter((r) => r.kind in REWARDS).map((r) => ({ kind: r.kind, days: REWARDS[r.kind], code: r.code, platform: r.platform }));
}

async function founderOf(env: Env, me: string): Promise<number | null> {
  const r = await env.DB.prepare("SELECT number FROM founders WHERE user_id = ?").bind(me).first<{ number: number }>();
  return r?.number ?? null;
}

async function foundersTaken(env: Env): Promise<number> {
  return (await env.DB.prepare("SELECT COUNT(*) AS n FROM founders").first<{ n: number }>())?.n ?? 0;
}

/** Founding-member spots: how many are taken and left (public). */
export async function founderSpots(env: Env): Promise<{ total: number; taken: number; left: number }> {
  const taken = Math.min(await foundersTaken(env), FOUNDER_SPOTS);
  return { total: FOUNDER_SPOTS, taken, left: FOUNDER_SPOTS - taken };
}

/** Whether this account's workouts are still being timed for a founder spot. */
async function founderOpen(env: Env, me: string): Promise<boolean> {
  return (await founderOf(env, me)) === null && (await foundersTaken(env)) < FOUNDER_SPOTS;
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
  const friends = await env.DB.prepare(
    "SELECT COUNT(*) AS joined, SUM(CASE WHEN qualified_at IS NOT NULL THEN 1 ELSE 0 END) AS qualified FROM invite_claims WHERE inviter_id = ?",
  ).bind(me).first<{ joined: number; qualified: number | null }>();
  const claim = await env.DB.prepare("SELECT created_at, qualified_at FROM invite_claims WHERE friend_id = ?").bind(me)
    .first<{ created_at: number; qualified_at: number | null }>();
  const qualified = friends?.qualified ?? 0;
  const rewards = await rewardsOf(env, me);
  const number = await founderOf(env, me);
  const spots = await founderSpots(env);
  const founderPending = number === null && spots.left > 0;
  const next = MILESTONES.find(([n]) => n > qualified);
  return {
    code,
    url: INVITE_URL + code,
    friendsJoined: friends?.joined ?? 0,
    friendsQualified: qualified,
    inviterRewarded: rewards.some((r) => r.kind.startsWith("inviter")),
    milestones: MILESTONES.map(([friends, kind]) => ({ friends, days: REWARDS[kind], reached: qualified >= friends })),
    nextMilestone: next ? { friends: next[0], days: REWARDS[next[1]] } : null,
    maxFriends: MAX_FRIENDS,
    // Set when you joined with someone's code.
    joined: claim
      ? { progress: claim.qualified_at ? WORKOUTS_NEEDED : (await progress(env, me, claim.created_at)).count, needed: WORKOUTS_NEEDED, qualified: !!claim.qualified_at }
      : null,
    founder: {
      number,
      total: spots.total,
      left: spots.left,
      progress: number !== null ? WORKOUTS_NEEDED : founderPending ? (await progress(env, me, 0)).count : 0,
      needed: WORKOUTS_NEEDED,
    },
    // The app asks the server to time workouts while any of these is still open.
    timeWorkouts: (!!claim && !claim.qualified_at) || founderPending,
    rewards,
    // Older app versions show one reward: the first one still waiting for a code, else the newest.
    reward: rewards.find((r) => !r.code) ?? rewards[rewards.length - 1] ?? null,
  };
}

export type ClaimResult = "ok" | "invalid_code" | "own_code" | "not_new" | "already_joined" | "not_allowed" | "limit_reached";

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
  // A burst of brand-new accounts on one code looks like fake accounts: a few per day at most.
  const today = await env.DB.prepare("SELECT COUNT(*) AS n FROM invite_claims WHERE inviter_id = ? AND created_at > ?").bind(owner.user_id, now - DAY).first<{ n: number }>();
  if ((today?.n ?? 0) >= CLAIMS_PER_DAY) return "limit_reached";
  const r = await env.DB.prepare("INSERT OR IGNORE INTO invite_claims (friend_id, inviter_id, created_at) VALUES (?, ?, ?)").bind(me, owner.user_id, now).run();
  return (r.meta.changes ?? 0) === 1 ? "ok" : "already_joined";
}

/** The friend's app says a workout started: the server notes the time and hands back a one-time token. */
export async function startWorkout(env: Env, me: string, now = Date.now()): Promise<string | null> {
  const c = await env.DB.prepare("SELECT qualified_at FROM invite_claims WHERE friend_id = ?").bind(me).first<{ qualified_at: number | null }>();
  const claimOpen = !!c && !c.qualified_at;
  if (!claimOpen && !(await founderOpen(env, me))) return null;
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

export type FinishResult =
  | { ok: true; counted: boolean; progress: number; qualified: boolean; founder: number | null }
  | { ok: false; error: "bad_request" | "not_found" };

/**
 * The app says the workout finished, with its set count. It counts when the server saw at least 20 minutes (and at
 * most 6 hours) between start and finish and there were at least 6 sets. Two counted workouts on different days
 * qualify an invited friend (friend's reward + the inviter's milestone, if one is reached) and, while spots are
 * left, make the account a founding member.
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

  // Founding member: two counted workouts on different days, while spots are left.
  let founder = await founderOf(env, me);
  if (founder === null && (await progress(env, me, 0)).qualifies) founder = await makeFounder(env, me, now);

  const c = await env.DB.prepare("SELECT inviter_id, created_at, qualified_at FROM invite_claims WHERE friend_id = ?").bind(me)
    .first<{ inviter_id: string; created_at: number; qualified_at: number | null }>();
  if (!c) return { ok: true, counted, progress: founder !== null ? WORKOUTS_NEEDED : (await progress(env, me, 0)).count, qualified: false, founder };
  if (c.qualified_at) return { ok: true, counted, progress: WORKOUTS_NEEDED, qualified: true, founder };
  const p = await progress(env, me, c.created_at);
  if (!p.qualifies) return { ok: true, counted, progress: p.count, qualified: false, founder };
  const q = await env.DB.prepare("UPDATE invite_claims SET qualified_at = ? WHERE friend_id = ? AND qualified_at IS NULL").bind(now, me).run();
  if ((q.meta.changes ?? 0) === 1) {
    const stmts = [env.DB.prepare("INSERT OR IGNORE INTO rewards (user_id, kind, earned_at) VALUES (?, 'friend', ?)").bind(me, now)];
    // The inviter's milestone, if this friend reached one (counted only up to the 6th friend).
    const n = (await env.DB.prepare("SELECT COUNT(*) AS n FROM invite_claims WHERE inviter_id = ? AND qualified_at IS NOT NULL").bind(c.inviter_id).first<{ n: number }>())?.n ?? 0;
    for (const [friends, kind] of MILESTONES) {
      if (n >= friends) stmts.push(env.DB.prepare("INSERT OR IGNORE INTO rewards (user_id, kind, earned_at) VALUES (?, ?, ?)").bind(c.inviter_id, kind, now));
    }
    if (n >= 1) stmts.push(env.DB.prepare("UPDATE invite_codes SET rewarded_at = COALESCE(rewarded_at, ?) WHERE user_id = ?").bind(now, c.inviter_id));
    await env.DB.batch(stmts);
  }
  return { ok: true, counted, progress: WORKOUTS_NEEDED, qualified: true, founder };
}

/** Takes the next founding-member number if one is left (one statement, so two people can't get the same spot). */
async function makeFounder(env: Env, me: string, now: number): Promise<number | null> {
  const r = await env.DB.prepare(
    `INSERT OR IGNORE INTO founders (user_id, number, qualified_at)
       SELECT ?1, COALESCE(MAX(number), 0) + 1, ?2 FROM founders HAVING COUNT(*) < ?3`,
  ).bind(me, now, FOUNDER_SPOTS).run();
  const number = await founderOf(env, me);
  if ((r.meta.changes ?? 0) === 1 && number !== null) {
    await env.DB.prepare("INSERT OR IGNORE INTO rewards (user_id, kind, earned_at) VALUES (?, 'founder', ?)").bind(me, now).run();
  }
  return number;
}

export type RewardCodeResult =
  | { ok: true; code: string; platform: "ios" | "android"; kind: RewardKind; days: number }
  | { ok: false; error: "no_reward" | "no_codes" | "bad_request" };

/**
 * Your store code for one of your rewards (the first one without a code if no kind is named), handed out once from
 * that kind's uploaded pool (the same code every time after).
 */
export async function rewardCode(env: Env, me: string, platform: unknown, rawKind?: unknown, now = Date.now()): Promise<RewardCodeResult> {
  if (platform !== "ios" && platform !== "android") return { ok: false, error: "bad_request" };
  if (rawKind !== undefined && rawKind !== null && !(typeof rawKind === "string" && (KINDS as string[]).includes(rawKind))) return { ok: false, error: "bad_request" };
  const all = await rewardsOf(env, me);
  const r = rawKind ? all.find((x) => x.kind === rawKind) : all.find((x) => !x.code) ?? all[0];
  if (!r) return { ok: false, error: "no_reward" };
  const done = (code: string, p: string): RewardCodeResult => ({ ok: true, code, platform: p as "ios" | "android", kind: r.kind, days: r.days });
  if (r.code && (r.platform === "ios" || r.platform === "android")) return done(r.code, r.platform);
  // Codes uploaded before pools existed were 2-week codes in the "friend" pool: the first inviter reward may use
  // them too, unless this person already redeems one as a friend (one code per offer).
  const pools: RewardKind[] = r.kind === "inviter1" && !all.some((x) => x.kind === "friend") ? ["inviter1", "friend"] : [r.kind];
  for (const pool of pools) {
    for (let i = 0; i < 3; i++) {
      const free = await env.DB.prepare("SELECT code FROM reward_codes WHERE platform = ? AND kind = ? AND assigned_at IS NULL LIMIT 1").bind(platform, pool).first<{ code: string }>();
      if (!free) break;
      const take = await env.DB.prepare("UPDATE reward_codes SET user_id = ?, assigned_at = ? WHERE code = ? AND assigned_at IS NULL").bind(me, now, free.code).run();
      if ((take.meta.changes ?? 0) !== 1) continue;
      const set = await env.DB.prepare("UPDATE rewards SET code = ?, platform = ? WHERE user_id = ? AND kind = ? AND code IS NULL").bind(free.code, platform, me, r.kind).run();
      if ((set.meta.changes ?? 0) === 1) return done(free.code, platform);
      // Another request already gave this person a code: put this one back.
      await env.DB.prepare("UPDATE reward_codes SET user_id = NULL, assigned_at = NULL WHERE code = ?").bind(free.code).run();
      const again = (await rewardsOf(env, me)).find((x) => x.kind === r.kind);
      if (again?.code) return done(again.code, again.platform ?? platform);
    }
  }
  return { ok: false, error: "no_codes" };
}

/** Admin page: add codes (one per line). Returns how many were new. */
export async function addRewardCodes(env: Env, platform: string, text: string, kind = "friend"): Promise<number> {
  if (platform !== "ios" && platform !== "android") return 0;
  if (!(KINDS as string[]).includes(kind)) return 0;
  const codes = [...new Set(text.split(/[\s,;]+/).map((c) => c.trim()).filter((c) => /^[A-Za-z0-9-]{6,40}$/.test(c)))].slice(0, 2000);
  let added = 0;
  for (let i = 0; i < codes.length; i += 50) {
    const chunk = codes.slice(i, i + 50);
    const res = await env.DB.batch(chunk.map((c) => env.DB.prepare("INSERT OR IGNORE INTO reward_codes (code, platform, kind, created_at) VALUES (?, ?, ?, ?)").bind(c, platform, kind, Date.now())));
    added += res.reduce((n, r) => n + (r.meta.changes ?? 0), 0);
  }
  return added;
}

export async function inviteStats(env: Env) {
  const q = <T>(sql: string) => env.DB.prepare(sql).first<T>();
  const codes = (await env.DB.prepare(
    "SELECT platform, kind, SUM(CASE WHEN assigned_at IS NULL THEN 1 ELSE 0 END) AS free, COUNT(*) AS total FROM reward_codes GROUP BY platform, kind",
  ).all<{ platform: string; kind: string; free: number; total: number }>()).results;
  const claims = await q<{ joined: number; qualified: number | null }>(
    "SELECT COUNT(*) AS joined, SUM(CASE WHEN qualified_at IS NOT NULL THEN 1 ELSE 0 END) AS qualified FROM invite_claims",
  );
  const waiting = (await env.DB.prepare("SELECT kind, COUNT(*) AS n FROM rewards WHERE code IS NULL GROUP BY kind").all<{ kind: string; n: number }>()).results;
  return {
    // "ios:friend" -> counts
    codes: Object.fromEntries(codes.map((c) => [`${c.platform}:${c.kind}`, { free: c.free, total: c.total }])) as Record<string, { free: number; total: number }>,
    waitingByKind: Object.fromEntries(waiting.map((w) => [w.kind, w.n])) as Record<string, number>,
    founders: await foundersTaken(env),
    joined: claims?.joined ?? 0,
    qualified: claims?.qualified ?? 0,
    rewardsWaiting: waiting.reduce((n, w) => n + w.n, 0),
  };
}
