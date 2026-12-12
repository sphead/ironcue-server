// Community 3: duels, your own challenges, the you-vs-friend radar and the who-can-duel setting.
// Every rule is enforced here. Unknown, private, blocked and not-allowed people all answer the same "not_found",
// so these endpoints can't be used to find out who has an account or who blocked you.
import type { Env } from "./router.ts";
import { isClean, USERNAME } from "./social.ts";
import { cleanText, int } from "./text.ts";

const DAY = 86_400_000;
const ID = /^[0-9a-f-]{36}$/;
const LINK = /(https?:\/\/|www\.|\b[a-z0-9-]+\.(com|net|org|io|app|co|me|ly|gg|tv|ca|fr|es|xyz)\b|@[a-z0-9_]{3,})/i;
export const DUEL_MODES = ["everyone", "followers", "mutual", "off"] as const;
export const METRICS = ["workouts", "sets"] as const;
type Metric = (typeof METRICS)[number];
/** Most anyone can believably add per day (higher reports are clamped). */
export const PER_DAY: Record<Metric, number> = { workouts: 3, sets: 90 };
export const DUEL_DAYS = [3, 7, 14];
export const OPEN_DUELS_MAX = 3;          // pending + active duels you started
export const PENDING_MS = 3 * DAY;        // an unanswered invite lapses
export const REINVITE_MS = 7 * DAY;       // after a "no", the same person can't be asked again for a week
export const CANCELS_PER_WEEK = 2;        // invites you took back from one person per week (stops invite-cancel-invite loops)
export const OWN_ACTIVE_MAX = 3;          // challenges you run at once
export const OWN_MEMBERS_MAX = 50;
export const MUSCLE_KEY = /^[a-z_]{2,20}$/;
const MUSCLES_FRESH = 8 * DAY;

const BLOCKED = "EXISTS(SELECT 1 FROM blocks b WHERE (b.blocker_id = ?1 AND b.blocked_id = ?2) OR (b.blocker_id = ?2 AND b.blocked_id = ?1))";

async function publicProfile(env: Env, userId: string) {
  return env.DB.prepare("SELECT username, display_name, duel_mode FROM profiles WHERE user_id = ? AND public = 1 AND banned = 0")
    .bind(userId).first<{ username: string; display_name: string; duel_mode: string }>();
}

/** The person behind @username, if `me` may duel or compare with them (their setting, follows, blocks). */
async function reachable(env: Env, me: string, username: unknown) {
  if (typeof username !== "string" || !USERNAME.test(username)) return null;
  if (!(await publicProfile(env, me))) return null;
  const t = await env.DB.prepare("SELECT user_id, username, display_name, duel_mode FROM profiles WHERE username = ? AND public = 1 AND banned = 0")
    .bind(username).first<{ user_id: string; username: string; display_name: string; duel_mode: string }>();
  if (!t || t.user_id === me) return null;
  const r = await env.DB.prepare(
    `SELECT ${BLOCKED} AS blocked, EXISTS(SELECT 1 FROM follows WHERE follower_id = ?1 AND followee_id = ?2) AS ifollow, ` +
      "EXISTS(SELECT 1 FROM follows WHERE follower_id = ?2 AND followee_id = ?1) AS theyfollow",
  ).bind(me, t.user_id).first<{ blocked: number; ifollow: number; theyfollow: number }>();
  if (!r || r.blocked) return null;
  const ok = t.duel_mode === "everyone" || (t.duel_mode === "followers" && r.ifollow === 1) || (t.duel_mode === "mutual" && r.ifollow === 1 && r.theyfollow === 1);
  return ok ? t : null;
}

export async function duelSetting(env: Env, me: string): Promise<string> {
  return (await env.DB.prepare("SELECT duel_mode FROM profiles WHERE user_id = ?").bind(me).first<{ duel_mode: string }>())?.duel_mode ?? "followers";
}
export async function setDuelSetting(env: Env, me: string, mode: unknown): Promise<boolean> {
  if (typeof mode !== "string" || !(DUEL_MODES as readonly string[]).includes(mode)) return false;
  const r = await env.DB.prepare("UPDATE profiles SET duel_mode = ? WHERE user_id = ?").bind(mode, me).run();
  if (mode === "off") {
    // Turning duels off also withdraws invites waiting for you.
    await env.DB.prepare("UPDATE duels SET status = 'withdrawn' WHERE opponent_id = ? AND status = 'pending'").bind(me).run();
  }
  return (r.meta.changes ?? 0) > 0;
}

// ---------------------------------------------------------------- duels

export type DuelResult = { ok: true; id: string } | { ok: false; error: "not_found" | "bad_request" | "too_many" | "exists" };

export async function startDuel(env: Env, me: string, body: Record<string, unknown>): Promise<DuelResult> {
  const metric = body.metric;
  const days = int(body.days, 1, 31);
  if (typeof metric !== "string" || !(METRICS as readonly string[]).includes(metric) || days === null || !DUEL_DAYS.includes(days)) return { ok: false, error: "bad_request" };
  const them = await reachable(env, me, body.username);
  if (!them) return { ok: false, error: "not_found" };
  const now = Date.now();
  const recent = await env.DB.prepare(
    "SELECT COALESCE(SUM(status = 'cancelled'), 0) AS sent, COALESCE(SUM(status = 'declined'), 0) AS said_no FROM duels WHERE challenger_id = ?1 AND opponent_id = ?2 AND created_at > ?3",
  ).bind(me, them.user_id, now - REINVITE_MS).first<{ sent: number; said_no: number }>();
  // Same answer as "not allowed": a declined person isn't told apart from someone who switched duels off.
  if ((recent?.said_no ?? 0) > 0) return { ok: false, error: "not_found" };
  if ((recent?.sent ?? 0) >= CANCELS_PER_WEEK) return { ok: false, error: "too_many" };
  const open = await env.DB.prepare(
    "SELECT (SELECT COUNT(*) FROM duels WHERE challenger_id = ?1 AND ((status = 'pending' AND created_at > ?4) OR (status = 'active' AND ends_at > ?3))) AS mine, " +
      "(SELECT COUNT(*) FROM duels WHERE ((challenger_id = ?1 AND opponent_id = ?2) OR (challenger_id = ?2 AND opponent_id = ?1)) " +
      " AND ((status = 'pending' AND created_at > ?4) OR (status = 'active' AND ends_at > ?3))) AS pair",
  ).bind(me, them.user_id, now, now - PENDING_MS).first<{ mine: number; pair: number }>();
  if ((open?.pair ?? 0) > 0) return { ok: false, error: "exists" };
  if ((open?.mine ?? 0) >= OPEN_DUELS_MAX) return { ok: false, error: "too_many" };
  const id = crypto.randomUUID();
  await env.DB.prepare("INSERT INTO duels (id, challenger_id, opponent_id, metric, days, status, created_at) VALUES (?, ?, ?, ?, ?, 'pending', ?)")
    .bind(id, me, them.user_id, metric, days, now).run();
  return { ok: true, id };
}

/** Nightly: unanswered invites lapse (not counted as a "no"); old duels and challenges are deleted (keep only what's needed). */
export function cleanupCommunity3(env: Env, now: number): D1PreparedStatement[] {
  const keep = now - 30 * DAY;
  return [
    env.DB.prepare("UPDATE duels SET status = 'lapsed' WHERE status = 'pending' AND created_at < ?").bind(now - PENDING_MS),
    env.DB.prepare("DELETE FROM duels WHERE (status = 'active' AND ends_at < ?1) OR (status IN ('declined', 'cancelled', 'lapsed', 'withdrawn') AND created_at < ?1)").bind(keep),
    env.DB.prepare("DELETE FROM own_challenge_members WHERE challenge_id IN (SELECT id FROM own_challenges WHERE ends_at < ?)").bind(keep),
    env.DB.prepare("DELETE FROM own_challenges WHERE ends_at < ?").bind(keep),
  ];
}

/** Blocking ends duels between the two and takes each out of the other's challenges. */
export function blockCommunity3Statements(env: Env, me: string, them: string): D1PreparedStatement[] {
  return [
    env.DB.prepare("UPDATE duels SET status = 'cancelled' WHERE status IN ('pending', 'active') AND ((challenger_id = ?1 AND opponent_id = ?2) OR (challenger_id = ?2 AND opponent_id = ?1))").bind(me, them),
    env.DB.prepare("DELETE FROM own_challenge_members WHERE (user_id = ?2 AND challenge_id IN (SELECT id FROM own_challenges WHERE owner_id = ?1)) " +
      "OR (user_id = ?1 AND challenge_id IN (SELECT id FROM own_challenges WHERE owner_id = ?2))").bind(me, them),
  ];
}

/** accept / decline (the invited person) or cancel (the sender, while pending). */
export async function answerDuel(env: Env, me: string, id: string, action: string): Promise<boolean> {
  if (!ID.test(id)) return false;
  const now = Date.now();
  const d = await env.DB.prepare("SELECT challenger_id, opponent_id, days, status, created_at FROM duels WHERE id = ?").bind(id)
    .first<{ challenger_id: string; opponent_id: string; days: number; status: string; created_at: number }>();
  if (!d || d.status !== "pending" || d.created_at <= now - PENDING_MS) return false;
  if (action === "cancel") {
    if (d.challenger_id !== me) return false;
    await env.DB.prepare("UPDATE duels SET status = 'cancelled' WHERE id = ? AND status = 'pending'").bind(id).run();
    return true;
  }
  if (d.opponent_id !== me || (action !== "accept" && action !== "decline")) return false;
  if (action === "decline") {
    await env.DB.prepare("UPDATE duels SET status = 'declined' WHERE id = ? AND status = 'pending'").bind(id).run();
    return true;
  }
  // Still allowed? (blocks or a profile change since the invite.)
  const blocked = await env.DB.prepare(`SELECT ${BLOCKED} AS x`).bind(me, d.challenger_id).first<{ x: number }>();
  if (blocked?.x || !(await publicProfile(env, d.challenger_id)) || !(await publicProfile(env, me))) return false;
  const r = await env.DB.prepare("UPDATE duels SET status = 'active', starts_at = ?2, ends_at = ?3 WHERE id = ?1 AND status = 'pending'")
    .bind(id, now, now + d.days * DAY).run();
  return (r.meta.changes ?? 0) > 0;
}

export interface DuelView {
  id: string; metric: Metric; days: number; status: "pending" | "active" | "done";
  incoming: boolean; username: string; displayName: string;
  startsAt: number | null; endsAt: number | null; mine: number; theirs: number; result: "won" | "lost" | "tie" | null;
}

/** Your duels: pending (both ways), active, and finished in the last 14 days. */
export async function duels(env: Env, me: string): Promise<DuelView[]> {
  const now = Date.now();
  const rows = (await env.DB.prepare(
    "SELECT d.*, pr.username, pr.display_name FROM duels d JOIN profiles pr ON pr.user_id = CASE WHEN d.challenger_id = ?1 THEN d.opponent_id ELSE d.challenger_id END " +
      "WHERE (d.challenger_id = ?1 OR d.opponent_id = ?1) AND pr.public = 1 AND pr.banned = 0 " +
      "AND NOT EXISTS(SELECT 1 FROM blocks b WHERE (b.blocker_id = ?1 AND b.blocked_id = pr.user_id) OR (b.blocker_id = pr.user_id AND b.blocked_id = ?1)) " +
      "AND ((d.status = 'pending' AND d.created_at > ?3) OR (d.status = 'active' AND d.ends_at > ?2)) ORDER BY d.created_at DESC LIMIT 30",
  ).bind(me, now - 14 * DAY, now - PENDING_MS).all<{
    id: string; challenger_id: string; metric: Metric; days: number; status: string; starts_at: number | null; ends_at: number | null;
    c_progress: number; o_progress: number; username: string; display_name: string;
  }>()).results;
  return rows.map((d) => {
    const mineIsC = d.challenger_id === me;
    const mine = mineIsC ? d.c_progress : d.o_progress;
    const theirs = mineIsC ? d.o_progress : d.c_progress;
    const done = d.status === "active" && d.ends_at != null && d.ends_at <= now;
    return {
      id: d.id, metric: d.metric, days: d.days, status: d.status === "pending" ? "pending" : done ? "done" : "active",
      incoming: d.status === "pending" && !mineIsC, username: d.username, displayName: d.display_name,
      startsAt: d.starts_at, endsAt: d.ends_at, mine, theirs,
      result: done ? (mine > theirs ? "won" : mine < theirs ? "lost" : "tie") : null,
    };
  });
}

/** Clamp a reported count to what's believable for the time that passed. */
function believable(metric: Metric, n: number, startsAt: number, now: number) {
  const days = Math.max(1, Math.ceil((Math.min(now, Number.MAX_SAFE_INTEGER) - startsAt) / DAY));
  return Math.min(n, PER_DAY[metric] * days);
}

/** {duelId: count since it started}. Only for active duels you're in; finished ones are frozen. */
export async function putDuelProgress(env: Env, me: string, raw: unknown): Promise<void> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return;
  const now = Date.now();
  for (const [id, v] of Object.entries(raw as Record<string, unknown>).slice(0, 6)) {
    const n = int(v, 0, 100_000);
    if (!ID.test(id) || n === null) continue;
    const d = await env.DB.prepare("SELECT challenger_id, opponent_id, metric, starts_at FROM duels WHERE id = ? AND status = 'active' AND ends_at > ? AND starts_at IS NOT NULL")
      .bind(id, now).first<{ challenger_id: string; opponent_id: string; metric: Metric; starts_at: number }>();
    if (!d) continue;
    const col = d.challenger_id === me ? "c_progress" : d.opponent_id === me ? "o_progress" : null;
    if (!col) continue;
    await env.DB.prepare(`UPDATE duels SET ${col} = ? WHERE id = ?`).bind(believable(d.metric, n, d.starts_at, now), id).run();
  }
}

// ---------------------------------------------------------------- your own challenges

export type OwnResult = { ok: true; id: string } | { ok: false; error: "no_profile" | "bad_request" | "not_allowed" | "no_links" | "too_many" };

export async function createOwn(env: Env, me: string, body: Record<string, unknown>): Promise<OwnResult> {
  if (!(await publicProfile(env, me))) return { ok: false, error: "no_profile" };
  const title = cleanText(body.title, 40);
  const metric = body.metric;
  const days = int(body.days, 3, 31);
  const target = int(body.target, 1, 5000);
  if (title.length < 3 || typeof metric !== "string" || !(METRICS as readonly string[]).includes(metric) || days === null || target === null) {
    return { ok: false, error: "bad_request" };
  }
  if (target > PER_DAY[metric as Metric] * days) return { ok: false, error: "bad_request" };
  if (!isClean(title)) return { ok: false, error: "not_allowed" };
  if (LINK.test(title)) return { ok: false, error: "no_links" };
  const now = Date.now();
  const active = await env.DB.prepare("SELECT COUNT(*) AS n FROM own_challenges WHERE owner_id = ? AND ends_at > ?").bind(me, now).first<{ n: number }>();
  if ((active?.n ?? 0) >= OWN_ACTIVE_MAX) return { ok: false, error: "too_many" };
  const id = crypto.randomUUID();
  await env.DB.batch([
    env.DB.prepare("INSERT INTO own_challenges (id, owner_id, title, metric, target, starts_at, ends_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
      .bind(id, me, title, metric, target, now, now + days * DAY, now),
    env.DB.prepare("INSERT INTO own_challenge_members (challenge_id, user_id, progress, joined_at, updated_at) VALUES (?, ?, 0, ?, ?)").bind(id, me, now, now),
  ]);
  return { ok: true, id };
}

/** A challenge `me` may see: own, joined, or run by someone they follow (not blocked, profile public). */
const OWN_VISIBLE =
  "pr.public = 1 AND pr.banned = 0 " +
  "AND NOT EXISTS(SELECT 1 FROM blocks b WHERE (b.blocker_id = ?1 AND b.blocked_id = c.owner_id) OR (b.blocker_id = c.owner_id AND b.blocked_id = ?1)) " +
  "AND (c.owner_id = ?1 OR EXISTS(SELECT 1 FROM own_challenge_members m2 WHERE m2.challenge_id = c.id AND m2.user_id = ?1) " +
  "OR EXISTS(SELECT 1 FROM follows f WHERE f.follower_id = ?1 AND f.followee_id = c.owner_id))";

export async function ownChallenges(env: Env, me: string) {
  const now = Date.now();
  const rows = (await env.DB.prepare(
    "SELECT c.id, c.title, c.metric, c.target, c.starts_at, c.ends_at, c.owner_id, pr.username, pr.display_name, " +
      "(SELECT COUNT(*) FROM own_challenge_members m WHERE m.challenge_id = c.id) AS members, " +
      "(SELECT progress FROM own_challenge_members m WHERE m.challenge_id = c.id AND m.user_id = ?1) AS progress " +
      `FROM own_challenges c JOIN profiles pr ON pr.user_id = c.owner_id WHERE c.ends_at > ?2 AND ${OWN_VISIBLE} ORDER BY c.ends_at ASC LIMIT 20`,
  ).bind(me, now).all<{
    id: string; title: string; metric: Metric; target: number; starts_at: number; ends_at: number; owner_id: string;
    username: string; display_name: string; members: number; progress: number | null;
  }>()).results;
  const out = [];
  for (const r of rows) {
    const top = (await env.DB.prepare(
      "SELECT pr.username, pr.display_name, m.progress, m.user_id FROM own_challenge_members m JOIN profiles pr ON pr.user_id = m.user_id " +
        "WHERE m.challenge_id = ?2 AND pr.public = 1 AND pr.banned = 0 " +
        "AND (m.user_id = ?1 OR NOT EXISTS(SELECT 1 FROM blocks b WHERE (b.blocker_id = ?1 AND b.blocked_id = m.user_id) OR (b.blocker_id = m.user_id AND b.blocked_id = ?1))) " +
        "ORDER BY m.progress DESC, m.updated_at ASC LIMIT 10",
    ).bind(me, r.id).all<{ username: string; display_name: string; progress: number; user_id: string }>()).results;
    out.push({
      id: r.id, title: r.title, metric: r.metric, target: r.target, startsAt: r.starts_at, endsAt: r.ends_at,
      owner: { username: r.username, displayName: r.display_name }, mine: r.owner_id === me, members: r.members,
      joined: r.progress != null, progress: r.progress ?? 0,
      top: top.map((t) => ({ username: t.username, displayName: t.display_name, progress: t.progress, you: t.user_id === me })),
    });
  }
  return out;
}

export async function joinOwn(env: Env, me: string, id: string, on: boolean): Promise<boolean> {
  if (!ID.test(id)) return false;
  const now = Date.now();
  if (!on) {
    // The owner can't leave their own challenge; they delete it instead.
    const r = await env.DB.prepare("DELETE FROM own_challenge_members WHERE challenge_id = ? AND user_id = ? AND user_id <> (SELECT owner_id FROM own_challenges WHERE id = ?)")
      .bind(id, me, id).run();
    return (r.meta.changes ?? 0) > 0;
  }
  if (!(await publicProfile(env, me))) return false;
  const c = await env.DB.prepare(
    `SELECT c.id, (SELECT COUNT(*) FROM own_challenge_members m WHERE m.challenge_id = c.id) AS members FROM own_challenges c JOIN profiles pr ON pr.user_id = c.owner_id ` +
      `WHERE c.id = ?2 AND c.ends_at > ?3 AND ${OWN_VISIBLE}`,
  ).bind(me, id, now).first<{ id: string; members: number }>();
  if (!c || c.members >= OWN_MEMBERS_MAX) return false;
  await env.DB.prepare("INSERT OR IGNORE INTO own_challenge_members (challenge_id, user_id, progress, joined_at, updated_at) VALUES (?, ?, 0, ?, ?)")
    .bind(id, me, now, now).run();
  return true;
}

export async function deleteOwn(env: Env, me: string, id: string): Promise<boolean> {
  if (!ID.test(id)) return false;
  const c = await env.DB.prepare("SELECT 1 AS x FROM own_challenges WHERE id = ? AND owner_id = ?").bind(id, me).first();
  if (!c) return false;
  await env.DB.batch([
    env.DB.prepare("DELETE FROM own_challenge_members WHERE challenge_id = ?").bind(id),
    env.DB.prepare("DELETE FROM own_challenges WHERE id = ?").bind(id),
  ]);
  return true;
}

/** {challengeId: count since it started}, for running challenges you joined. */
export async function putOwnProgress(env: Env, me: string, raw: unknown): Promise<void> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return;
  const now = Date.now();
  for (const [id, v] of Object.entries(raw as Record<string, unknown>).slice(0, 10)) {
    const n = int(v, 0, 100_000);
    if (!ID.test(id) || n === null) continue;
    const c = await env.DB.prepare(
      "SELECT c.metric, c.starts_at, c.target, m.joined_at FROM own_challenges c JOIN own_challenge_members m ON m.challenge_id = c.id AND m.user_id = ?2 WHERE c.id = ?1 AND c.ends_at > ?3",
    ).bind(id, me, now).first<{ metric: Metric; starts_at: number; target: number; joined_at: number }>();
    if (!c) continue;
    const p = believable(c.metric, n, c.starts_at, now);
    await env.DB.prepare(
      "UPDATE own_challenge_members SET progress = ?3, updated_at = ?4, done_at = CASE WHEN ?3 < ?5 THEN NULL WHEN done_at IS NULL THEN ?4 ELSE done_at END WHERE challenge_id = ?1 AND user_id = ?2",
    ).bind(id, me, p, now, c.target).run();
  }
}

// ---------------------------------------------------------------- you vs friend radar

/** {muscle: sets this week}: known-shape keys, small integers, at most 12. Anything else → null (ignored). */
export function cleanMuscles(raw: unknown): Record<string, number> | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const out: Record<string, number> = {};
  const entries = Object.entries(raw as Record<string, unknown>);
  if (entries.length > 12) return null;
  for (const [k, v] of entries) {
    const n = int(v, 0, 80);
    if (!MUSCLE_KEY.test(k) || n === null) return null;
    out[k] = n;
  }
  return out;
}

export async function putMuscles(env: Env, me: string, raw: unknown): Promise<void> {
  const m = cleanMuscles(raw);
  if (!m) return;
  await env.DB.prepare("UPDATE social_stats SET muscles_week = ?, muscles_at = ? WHERE user_id = ?").bind(JSON.stringify(m), Date.now(), me).run();
}

export async function compare(env: Env, me: string, username: string) {
  const them = await reachable(env, me, username);
  if (!them) return null;
  const since = Date.now() - MUSCLES_FRESH;
  const read = async (id: string) => {
    const r = await env.DB.prepare("SELECT muscles_week FROM social_stats WHERE user_id = ? AND muscles_at > ?").bind(id, since).first<{ muscles_week: string | null }>();
    try { return r?.muscles_week ? (JSON.parse(r.muscles_week) as Record<string, number>) : {}; } catch { return {}; }
  };
  return { username: them.username, displayName: them.display_name, you: await read(me), them: await read(them.user_id) };
}

/** Account or profile deletion. */
export function deleteCommunity3Statements(env: Env, userId: string): D1PreparedStatement[] {
  return [
    env.DB.prepare("DELETE FROM duels WHERE challenger_id = ? OR opponent_id = ?").bind(userId, userId),
    env.DB.prepare("DELETE FROM own_challenge_members WHERE user_id = ? OR challenge_id IN (SELECT id FROM own_challenges WHERE owner_id = ?)").bind(userId, userId),
    env.DB.prepare("DELETE FROM own_challenges WHERE owner_id = ?").bind(userId),
  ];
}
