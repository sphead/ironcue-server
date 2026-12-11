import { cleanText } from "./text.ts";
import type { Env } from "./router.ts";

const CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"; // no 0/O, 1/I
const INVITE_DAYS = 7;
const FEED_DAYS = 120;
/** Crew size: free crews are a pair; an owner with Pro can have up to 6. */
export const FREE_CREW = 3;
export const PRO_CREW = 6;

export interface CrewSync {
  split: string;
  days: number[];
  anchor: string;
  by: string | null;
  updatedAt: number | null;
}

export interface Member {
  id: string;
  name: string;
  since: number;
}

export interface Crew {
  id: string;
  ownerId: string;
  createdAt: number;
  weeklyGoal: number;
  /** Synced program (null = off). */
  sync: CrewSync | null;
  /** The Ironcue program the crew follows together (null = none). */
  program: CrewProgram | null;
  /** Everyone, you included, oldest member first. */
  members: Member[];
  maxMembers: number;
  /** The owner has Pro (bigger crew; members can follow Pro programs together). */
  ownerPro: boolean;
}

export interface CrewProgram {
  id: string;
  daysPerWeek: number;
  startedAt: number;
  by: string | null;
}

export const SPLITS = new Set(["FULL_BODY", "UPPER_LOWER", "PUSH_PULL_LEGS"]);

/** Is the user Pro right now? (Passed in so tests and the router decide how to check.) */
export type ProCheck = (userId: string) => Promise<boolean>;

export function newCode(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(8));
  return [...bytes].map((b) => CODE_ALPHABET[b % CODE_ALPHABET.length]).join("");
}

export function normalizeCode(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const c = raw.toUpperCase().replace(/[\s-]/g, "");
  return /^[A-HJ-NP-Z2-9]{8}$/.test(c) ? c : null;
}

export async function crewIdOf(env: Env, userId: string): Promise<string | null> {
  return (await env.DB.prepare("SELECT crew_id FROM crew_members WHERE user_id = ?").bind(userId).first<{ crew_id: string }>())?.crew_id ?? null;
}

/** The user's crew mates (not the user), for sharing checks. */
export async function crewMateIds(env: Env, userId: string): Promise<string[]> {
  const rows = await env.DB.prepare(
    "SELECT m2.user_id FROM crew_members m1 JOIN crew_members m2 ON m2.crew_id = m1.crew_id AND m2.user_id <> m1.user_id WHERE m1.user_id = ?",
  )
    .bind(userId)
    .all<{ user_id: string }>();
  return rows.results.map((r) => r.user_id);
}

export async function crewOf(env: Env, userId: string, isPro: ProCheck): Promise<Crew | null> {
  const c = await env.DB.prepare(
    `SELECT c.id, c.owner_id, c.created_at, c.weekly_goal, c.sync_split, c.sync_days, c.sync_anchor, c.sync_by, c.sync_updated_at,
            c.program_id, c.program_days, c.program_started_at, c.program_by
       FROM crews c JOIN crew_members m ON m.crew_id = c.id WHERE m.user_id = ?`,
  )
    .bind(userId)
    .first<{
      id: string; owner_id: string; created_at: number; weekly_goal: number;
      sync_split: string | null; sync_days: string | null; sync_anchor: string | null; sync_by: string | null; sync_updated_at: number | null;
      program_id: string | null; program_days: number | null; program_started_at: number | null; program_by: string | null;
    }>();
  if (!c) return null;
  const members = await env.DB.prepare(
    `SELECT u.id, u.display_name AS name, m.joined_at AS since FROM crew_members m JOIN users u ON u.id = m.user_id
      WHERE m.crew_id = ? AND u.deleted_at IS NULL ORDER BY m.joined_at, u.id`,
  )
    .bind(c.id)
    .all<{ id: string; name: string; since: number }>();
  return {
    id: c.id,
    ownerId: c.owner_id,
    createdAt: c.created_at,
    weeklyGoal: c.weekly_goal,
    sync:
      c.sync_split && c.sync_days && c.sync_anchor
        ? { split: c.sync_split, days: c.sync_days.split(",").map(Number), anchor: c.sync_anchor, by: c.sync_by, updatedAt: c.sync_updated_at }
        : null,
    program:
      c.program_id && c.program_days && c.program_started_at
        ? { id: c.program_id, daysPerWeek: c.program_days, startedAt: c.program_started_at, by: c.program_by }
        : null,
    members: members.results.map((m) => ({ id: m.id, name: m.name || "Member", since: m.since })),
    ...(await isPro(c.owner_id) ? { maxMembers: PRO_CREW, ownerPro: true } : { maxMembers: FREE_CREW, ownerPro: false }),
  };
}

export type InviteResult = { ok: true; code: string; expiresAt: number; crew: Crew } | { ok: false; error: "crew_full" };

/** The crew's invite code (made on first use; reused until it expires). Starts a crew if you don't have one. */
export async function createInvite(env: Env, userId: string, isPro: ProCheck, fresh = false): Promise<InviteResult> {
  const now = Date.now();
  let crewId = await crewIdOf(env, userId);
  if (!crewId) {
    crewId = crypto.randomUUID();
    await env.DB.batch([
      env.DB.prepare("INSERT INTO crews (id, owner_id, created_at) VALUES (?, ?, ?)").bind(crewId, userId, now),
      env.DB.prepare("INSERT INTO crew_members (crew_id, user_id, joined_at) VALUES (?, ?, ?)").bind(crewId, userId, now),
    ]);
  }
  const crew = (await crewOf(env, userId, isPro))!;
  if (crew.members.length >= crew.maxMembers) return { ok: false, error: "crew_full" };
  const existing = fresh
    ? null
    : await env.DB.prepare("SELECT code, expires_at FROM crew_invites WHERE crew_id = ? AND expires_at > ?").bind(crewId, now).first<{ code: string; expires_at: number }>();
  if (existing) return { ok: true, code: existing.code, expiresAt: existing.expires_at, crew };
  const code = newCode();
  const expiresAt = now + INVITE_DAYS * 86_400_000;
  await env.DB.batch([
    env.DB.prepare("DELETE FROM crew_invites WHERE crew_id = ? OR expires_at < ?").bind(crewId, now),
    env.DB.prepare("INSERT INTO crew_invites (code, crew_id, created_by, created_at, expires_at) VALUES (?, ?, ?, ?, ?)").bind(code, crewId, userId, now, expiresAt),
  ]);
  return { ok: true, code, expiresAt, crew };
}

export type JoinResult =
  | { ok: true; crew: Crew }
  | { ok: false; error: "invalid_code" | "own_crew" | "already_in_crew" | "crew_full" };

export async function joinCrew(env: Env, userId: string, code: string, isPro: ProCheck): Promise<JoinResult> {
  const now = Date.now();
  const inv = await env.DB.prepare("SELECT crew_id FROM crew_invites WHERE code = ? AND expires_at > ?").bind(code, now).first<{ crew_id: string }>();
  if (!inv) return { ok: false, error: "invalid_code" };
  const mine = await crewIdOf(env, userId);
  if (mine === inv.crew_id) return { ok: false, error: "own_crew" };
  if (mine) {
    // A crew of one (you only made a code) is dropped so you can join someone else's.
    const n = (await env.DB.prepare("SELECT COUNT(*) AS n FROM crew_members WHERE crew_id = ?").bind(mine).first<{ n: number }>())?.n ?? 0;
    if (n > 1) return { ok: false, error: "already_in_crew" };
    await env.DB.prepare("DELETE FROM crews WHERE id = ?").bind(mine).run();
    await env.DB.prepare("DELETE FROM crew_members WHERE crew_id = ?").bind(mine).run();
    await env.DB.prepare("DELETE FROM crew_invites WHERE crew_id = ?").bind(mine).run();
  }
  const owner = await env.DB.prepare("SELECT owner_id FROM crews WHERE id = ?").bind(inv.crew_id).first<{ owner_id: string }>();
  if (!owner) return { ok: false, error: "invalid_code" };
  const max = (await isPro(owner.owner_id)) ? PRO_CREW : FREE_CREW;
  // Insert only while there's room (checked in the same statement, so two people can't both take the last place).
  const r = await env.DB.prepare(
    `INSERT INTO crew_members (crew_id, user_id, joined_at)
       SELECT ?1, ?2, ?3 WHERE (SELECT COUNT(*) FROM crew_members WHERE crew_id = ?1) < ?4`,
  )
    .bind(inv.crew_id, userId, now, max)
    .run();
  if (r.meta.changes !== 1) return { ok: false, error: "crew_full" };
  return { ok: true, crew: (await crewOf(env, userId, isPro))! };
}

/** Leaving deletes what you shared. The owner's place passes to the longest member; a crew of one is closed. */
export async function leaveCrew(env: Env, userId: string): Promise<boolean> {
  const crewId = await crewIdOf(env, userId);
  if (!crewId) return false;
  await removeMember(env, crewId, userId);
  return true;
}

/** Owner only: remove someone from the crew. */
export async function kick(env: Env, ownerId: string, memberId: string): Promise<"ok" | "not_owner" | "not_found"> {
  const crewId = await crewIdOf(env, ownerId);
  if (!crewId) return "not_found";
  const crew = await env.DB.prepare("SELECT owner_id FROM crews WHERE id = ?").bind(crewId).first<{ owner_id: string }>();
  if (crew?.owner_id !== ownerId) return "not_owner";
  if (memberId === ownerId || (await crewIdOf(env, memberId)) !== crewId) return "not_found";
  await removeMember(env, crewId, memberId);
  return "ok";
}

async function removeMember(env: Env, crewId: string, userId: string): Promise<void> {
  const now = Date.now();
  await env.DB.batch([
    env.DB.prepare("DELETE FROM crew_members WHERE crew_id = ? AND user_id = ?").bind(crewId, userId),
    // Shared summaries and scores only exist for the crew to see.
    env.DB.prepare("DELETE FROM activity WHERE user_id = ?").bind(userId),
    env.DB.prepare("DELETE FROM fair_scores WHERE user_id = ?").bind(userId),
    env.DB.prepare("UPDATE crew_live SET ended_at = ? WHERE crew_id = ? AND host_id = ? AND ended_at IS NULL").bind(now, crewId, userId),
  ]);
  const left = await env.DB.prepare("SELECT user_id FROM crew_members WHERE crew_id = ? ORDER BY joined_at, user_id").bind(crewId).all<{ user_id: string }>();
  if (left.results.length <= 1) {
    const last = left.results[0]?.user_id;
    await env.DB.batch([
      env.DB.prepare("DELETE FROM crew_invites WHERE crew_id = ?").bind(crewId),
      env.DB.prepare("DELETE FROM crew_live WHERE crew_id = ?").bind(crewId),
      env.DB.prepare("DELETE FROM crew_members WHERE crew_id = ?").bind(crewId),
      env.DB.prepare("DELETE FROM crews WHERE id = ?").bind(crewId),
      env.DB.prepare("DELETE FROM activity WHERE user_id = ?").bind(last ?? ""),
      env.DB.prepare("DELETE FROM fair_scores WHERE user_id = ?").bind(last ?? ""),
    ]);
  } else {
    await env.DB.prepare("UPDATE crews SET owner_id = ? WHERE id = ? AND owner_id = ?").bind(left.results[0].user_id, crewId, userId).run();
  }
}

export async function setWeeklyGoal(env: Env, userId: string, goal: number): Promise<boolean> {
  const crewId = await crewIdOf(env, userId);
  if (!crewId) return false;
  await env.DB.prepare("UPDATE crews SET weekly_goal = ?, goal_updated_at = ? WHERE id = ?").bind(goal, Date.now(), crewId).run();
  return true;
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
  // A run or ride from Apple Health / Health Connect: counts toward the crew goal like a workout.
  if (raw.kind === "cardio") {
    if (raw.sport !== "run" && raw.sport !== "ride") return null;
    const minutes = Math.round(num(raw.minutes, 0, 1440));
    if (minutes < 10) return null;
    return {
      kind: "cardio", sport: raw.sport, startedAt,
      finishedAt: num(raw.finishedAt, 0, 9e15) || startedAt,
      title: raw.sport === "run" ? "Run" : "Ride",
      minutes, sets: 0, volumeKg: 0,
      distanceKm: Math.round(num(raw.distanceKm, 0, 1000) * 10) / 10,
      exercises: [], records: [], muscles: [],
    };
  }
  return {
    startedAt,
    finishedAt: num(raw.finishedAt, 0, 9e15) || startedAt,
    title: cleanText(raw.title, 80),
    minutes: Math.round(num(raw.minutes, 0, 600)),
    sets: Math.round(num(raw.sets, 0, 500)),
    volumeKg: Math.round(num(raw.volumeKg, 0, 1e6)),
    exercises: exercises
      .filter((e): e is Record<string, unknown> => !!e && typeof e === "object")
      .map((e) => {
        const reps = Math.round(num(e.reps, 0, 100));
        return { name: cleanText(e.name, 60), sets: Math.round(num(e.sets, 0, 50)), ...(reps > 0 ? { reps } : {}), best: cleanText(e.best, 24) };
      }),
    records: records.filter((r): r is string => typeof r === "string").map((r) => cleanText(r, 100)),
    // For the post's story line: change vs the last similar workout, and the main muscles (fixed keys only).
    ...(typeof raw.changePct === "number" && Number.isInteger(raw.changePct) && Math.abs(raw.changePct) <= 500 ? { changePct: raw.changePct } : {}),
    // Badges earned in this workout (keys from the app's own list; at most 5) and how it was logged.
    badges: (Array.isArray(raw.badges) ? raw.badges.slice(0, 5) : [])
      .filter((b): b is Record<string, unknown> => !!b && typeof b === "object" && typeof b.key === "string" && /^[a-z0-9_]{2,40}$/.test(b.key))
      .map((b) => ({ key: b.key as string, ...(typeof b.tier === "number" && Number.isInteger(b.tier) && b.tier >= 0 && b.tier <= 5 ? { tier: b.tier } : {}) })),
    ...(raw.live === false ? { live: false } : {}),
    ...(raw.watch === true ? { watch: true } : {}),
    muscles: (Array.isArray(raw.muscles) ? raw.muscles.slice(0, 6) : [])
      .filter((m): m is Record<string, unknown> => !!m && typeof m === "object" && typeof m.key === "string" && /^[a-z_]{2,20}$/.test(m.key))
      .map((m) => ({ key: m.key as string, sets: Math.round(num(m.sets, 0, 100)) }))
      .filter((m) => m.sets > 0),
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

/** A workout was deleted in the app: its crew summary and its public post (with its likes) go too. Reports stay for review. */
export async function deleteActivity(env: Env, userId: string, key: string): Promise<void> {
  const startedAt = Number(key);
  await env.DB.batch([
    env.DB.prepare("DELETE FROM activity WHERE user_id = ? AND key = ?").bind(userId, key),
    env.DB.prepare("DELETE FROM likes WHERE post_id IN (SELECT id FROM posts WHERE user_id = ? AND started_at = ?)").bind(userId, startedAt),
    env.DB.prepare("DELETE FROM posts WHERE user_id = ? AND started_at = ?").bind(userId, startedAt),
  ]);
}

/** Your own and your crew's summaries, newest first. */
export async function feed(env: Env, userId: string): Promise<Array<Record<string, unknown>>> {
  const ids = [userId, ...(await crewMateIds(env, userId))];
  const since = Date.now() - FEED_DAYS * 86_400_000;
  const rows = await env.DB.prepare(
    `SELECT user_id, data FROM activity WHERE user_id IN (${ids.map(() => "?").join(",")}) AND started_at > ? ORDER BY started_at DESC LIMIT 600`,
  )
    .bind(...ids, since)
    .all<{ user_id: string; data: string }>();
  return rows.results.map((r) => ({ userId: r.user_id, ...JSON.parse(r.data) }));
}

// ---------------------------------------------------------------- synced program

/** Validated sync settings, or null for "turn sync off". undefined = invalid input. */
export function cleanSync(raw: Record<string, unknown>): { split: string; days: number[]; anchor: string } | null | undefined {
  if (raw.split === null) return null;
  if (typeof raw.split !== "string" || !SPLITS.has(raw.split)) return undefined;
  if (!Array.isArray(raw.days) || raw.days.length < 1 || raw.days.length > 7) return undefined;
  const days = [...new Set(raw.days)];
  if (!days.every((d) => Number.isInteger(d) && (d as number) >= 1 && (d as number) <= 7)) return undefined;
  if (typeof raw.anchor !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(raw.anchor)) return undefined;
  const a = new Date(`${raw.anchor}T12:00:00Z`);
  if (Number.isNaN(a.getTime()) || a.getUTCDay() !== 1) return undefined; // must be a Monday
  return { split: raw.split, days: (days as number[]).sort((x, y) => x - y), anchor: raw.anchor };
}

export async function setSync(env: Env, userId: string, sync: { split: string; days: number[]; anchor: string } | null): Promise<boolean> {
  const crewId = await crewIdOf(env, userId);
  if (!crewId) return false;
  await env.DB.prepare("UPDATE crews SET sync_split = ?, sync_days = ?, sync_anchor = ?, sync_by = ?, sync_updated_at = ? WHERE id = ?")
    .bind(sync?.split ?? null, sync ? sync.days.join(",") : null, sync?.anchor ?? null, userId, Date.now(), crewId)
    .run();
  return true;
}

// ---------------------------------------------------------------- follow a program together

/** Validated crew program, null for "stop", undefined = invalid input. */
export function cleanCrewProgram(raw: Record<string, unknown>): { id: string; daysPerWeek: number } | null | undefined {
  if (raw.programId === null) return null;
  if (typeof raw.programId !== "string" || !/^[a-z0-9_]{2,40}$/.test(raw.programId)) return undefined;
  const d = raw.daysPerWeek;
  if (typeof d !== "number" || !Number.isInteger(d) || d < 1 || d > 7) return undefined;
  return { id: raw.programId, daysPerWeek: d };
}

/** Sets the crew's program (everyone starts at week 1 now). Turns the older synced split off. */
export async function setCrewProgram(env: Env, userId: string, p: { id: string; daysPerWeek: number } | null): Promise<CrewProgram | null | false> {
  const crewId = await crewIdOf(env, userId);
  if (!crewId) return false;
  const at = Date.now();
  await env.DB.prepare(
    `UPDATE crews SET program_id = ?, program_days = ?, program_started_at = ?, program_by = ?,
            sync_split = NULL, sync_days = NULL, sync_anchor = NULL WHERE id = ?`,
  )
    .bind(p?.id ?? null, p?.daysPerWeek ?? null, p ? at : null, p ? userId : null, crewId)
    .run();
  return p ? { id: p.id, daysPerWeek: p.daysPerWeek, startedAt: at, by: userId } : null;
}

// ---------------------------------------------------------------- fair fight scores

export interface ScoreRow {
  userId: string;
  period: string;
  pct: number | null;
  lifts: number;
  sessions: number;
}

export function cleanScore(raw: Record<string, unknown>): Omit<ScoreRow, "userId"> | null {
  if (typeof raw.period !== "string" || !/^\d{4}-(0[1-9]|1[0-2])$/.test(raw.period)) return null;
  const pct = raw.pct;
  if (!(pct === null || (typeof pct === "number" && Number.isFinite(pct) && pct >= -50 && pct <= 50))) return null;
  const lifts = raw.lifts, sessions = raw.sessions;
  if (typeof lifts !== "number" || !Number.isInteger(lifts) || lifts < 0 || lifts > 500) return null;
  if (typeof sessions !== "number" || !Number.isInteger(sessions) || sessions < 0 || sessions > 200) return null;
  return { period: raw.period, pct: pct === null ? null : Math.round((pct as number) * 10) / 10, lifts, sessions };
}

export async function putScore(env: Env, userId: string, s: Omit<ScoreRow, "userId">): Promise<void> {
  await env.DB.prepare(
    `INSERT INTO fair_scores (user_id, period, pct, lifts, sessions, updated_at) VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(user_id, period) DO UPDATE SET pct = excluded.pct, lifts = excluded.lifts, sessions = excluded.sessions, updated_at = excluded.updated_at`,
  )
    .bind(userId, s.period, s.pct, s.lifts, s.sessions, Date.now())
    .run();
}

/** Your and your crew's scores for the last few months. */
export async function scores(env: Env, userId: string): Promise<ScoreRow[]> {
  const ids = [userId, ...(await crewMateIds(env, userId))];
  const rows = await env.DB.prepare(
    `SELECT user_id, period, pct, lifts, sessions FROM fair_scores WHERE user_id IN (${ids.map(() => "?").join(",")}) ORDER BY period DESC LIMIT 72`,
  )
    .bind(...ids)
    .all<{ user_id: string; period: string; pct: number | null; lifts: number; sessions: number }>();
  return rows.results.map((r) => ({ userId: r.user_id, period: r.period, pct: r.pct, lifts: r.lifts, sessions: r.sessions }));
}
