import type { Env } from "./router.ts";

const CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"; // no 0/O, 1/I
const INVITE_HOURS = 24;
const FEED_DAYS = 120;

export interface Partner {
  id: string;
  name: string;
  since: number;
  weeklyGoal: number;
}

const pair = (a: string, b: string): [string, string] => (a < b ? [a, b] : [b, a]);

export function newCode(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(8));
  return [...bytes].map((b) => CODE_ALPHABET[b % CODE_ALPHABET.length]).join("");
}

export function normalizeCode(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const c = raw.toUpperCase().replace(/[\s-]/g, "");
  return /^[A-HJ-NP-Z2-9]{8}$/.test(c) ? c : null;
}

export async function partnersOf(env: Env, userId: string): Promise<Partner[]> {
  const rows = await env.DB.prepare(
    `SELECT u.id, u.display_name AS name, p.created_at AS since, p.weekly_goal AS goal
       FROM partners p JOIN users u ON u.id = CASE WHEN p.user_a = ?1 THEN p.user_b ELSE p.user_a END
      WHERE (p.user_a = ?1 OR p.user_b = ?1) AND u.deleted_at IS NULL`,
  )
    .bind(userId)
    .all<{ id: string; name: string; since: number; goal: number }>();
  return rows.results.map((r) => ({ id: r.id, name: r.name || "Partner", since: r.since, weeklyGoal: r.goal }));
}

export async function isPartner(env: Env, a: string, b: string): Promise<boolean> {
  const [x, y] = pair(a, b);
  return !!(await env.DB.prepare("SELECT 1 AS ok FROM partners WHERE user_a = ? AND user_b = ?").bind(x, y).first());
}

/** A fresh invite code (replaces any earlier one from this user). */
export async function createInvite(env: Env, userId: string): Promise<{ code: string; expiresAt: number }> {
  const now = Date.now();
  const code = newCode();
  const expiresAt = now + INVITE_HOURS * 3_600_000;
  await env.DB.batch([
    env.DB.prepare("DELETE FROM partner_invites WHERE user_id = ? OR expires_at < ?").bind(userId, now),
    env.DB.prepare("INSERT INTO partner_invites (code, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)").bind(code, userId, now, expiresAt),
  ]);
  return { code, expiresAt };
}

export type AcceptResult = { ok: true; partner: Partner } | { ok: false; error: "invalid_code" | "own_code" | "already_linked" };

/** One partner at a time for now (training groups can come later). */
export async function acceptInvite(env: Env, userId: string, code: string): Promise<AcceptResult> {
  const now = Date.now();
  const inv = await env.DB.prepare("SELECT user_id FROM partner_invites WHERE code = ? AND expires_at > ?").bind(code, now).first<{ user_id: string }>();
  if (!inv) return { ok: false, error: "invalid_code" };
  if (inv.user_id === userId) return { ok: false, error: "own_code" };
  if ((await partnersOf(env, userId)).length > 0 || (await partnersOf(env, inv.user_id)).length > 0) return { ok: false, error: "already_linked" };
  const [a, b] = pair(userId, inv.user_id);
  await env.DB.batch([
    env.DB.prepare("INSERT OR IGNORE INTO partners (user_a, user_b, created_at) VALUES (?, ?, ?)").bind(a, b, now),
    env.DB.prepare("DELETE FROM partner_invites WHERE code = ? OR user_id = ? OR user_id = ?").bind(code, userId, inv.user_id),
  ]);
  const partner = (await partnersOf(env, userId)).find((p) => p.id === inv.user_id);
  return partner ? { ok: true, partner } : { ok: false, error: "invalid_code" };
}

export async function unlink(env: Env, userId: string, partnerId: string): Promise<boolean> {
  const [a, b] = pair(userId, partnerId);
  const r = await env.DB.prepare("DELETE FROM partners WHERE user_a = ? AND user_b = ?").bind(a, b).run();
  // Shared summaries only exist for the partner to see: remove both people's.
  await env.DB.prepare("DELETE FROM activity WHERE user_id IN (?, ?)").bind(a, b).run();
  await env.DB.prepare("UPDATE live_sessions SET ended_at = ? WHERE ended_at IS NULL AND ((host_id = ? AND guest_id = ?) OR (host_id = ? AND guest_id = ?))")
    .bind(Date.now(), userId, partnerId, partnerId, userId)
    .run();
  return r.meta.changes === 1;
}

export async function setWeeklyGoal(env: Env, userId: string, partnerId: string, goal: number): Promise<boolean> {
  const [a, b] = pair(userId, partnerId);
  const r = await env.DB.prepare("UPDATE partners SET weekly_goal = ?, goal_updated_at = ? WHERE user_a = ? AND user_b = ?")
    .bind(goal, Date.now(), a, b)
    .run();
  return r.meta.changes === 1;
}

// ---------------------------------------------------------------- activity (finished-workout summaries)

const str = (v: unknown, max: number) => (typeof v === "string" ? v.slice(0, max) : "");
const num = (v: unknown, min: number, max: number) => (typeof v === "number" && Number.isFinite(v) ? Math.min(max, Math.max(min, v)) : 0);

/** Rebuilds the summary from known fields only, with limits. */
export function cleanSummary(raw: Record<string, unknown>): Record<string, unknown> | null {
  const startedAt = raw.startedAt;
  if (typeof startedAt !== "number" || !Number.isInteger(startedAt) || startedAt < 1.5e12 || startedAt > Date.now() + 86_400_000) return null;
  const exercises = Array.isArray(raw.exercises) ? raw.exercises.slice(0, 20) : [];
  const records = Array.isArray(raw.records) ? raw.records.slice(0, 10) : [];
  return {
    startedAt,
    finishedAt: num(raw.finishedAt, 0, 9e15) || startedAt,
    title: str(raw.title, 80),
    minutes: Math.round(num(raw.minutes, 0, 600)),
    sets: Math.round(num(raw.sets, 0, 500)),
    volumeKg: Math.round(num(raw.volumeKg, 0, 1e6)),
    exercises: exercises
      .filter((e): e is Record<string, unknown> => !!e && typeof e === "object")
      .map((e) => ({ name: str(e.name, 60), sets: Math.round(num(e.sets, 0, 50)), best: str(e.best, 24) })),
    records: records.filter((r): r is string => typeof r === "string").map((r) => r.slice(0, 100)),
  };
}

export async function putActivity(env: Env, userId: string, summary: Record<string, unknown>): Promise<void> {
  const startedAt = summary.startedAt as number;
  await env.DB.prepare(
    "INSERT INTO activity (user_id, key, started_at, data, created_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT(user_id, key) DO UPDATE SET data = excluded.data",
  )
    .bind(userId, String(startedAt), startedAt, JSON.stringify(summary), Date.now())
    .run();
}

export async function deleteActivity(env: Env, userId: string, key: string): Promise<void> {
  await env.DB.prepare("DELETE FROM activity WHERE user_id = ? AND key = ?").bind(userId, key).run();
}

/** The user's own and their partners' summaries, newest first. */
export async function feed(env: Env, userId: string): Promise<Array<Record<string, unknown>>> {
  const ids = [userId, ...(await partnersOf(env, userId)).map((p) => p.id)];
  const since = Date.now() - FEED_DAYS * 86_400_000;
  const rows = await env.DB.prepare(
    `SELECT user_id, data FROM activity WHERE user_id IN (${ids.map(() => "?").join(",")}) AND started_at > ? ORDER BY started_at DESC LIMIT 400`,
  )
    .bind(...ids, since)
    .all<{ user_id: string; data: string }>();
  return rows.results.map((r) => ({ userId: r.user_id, ...JSON.parse(r.data) }));
}
