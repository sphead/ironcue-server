// Community: search, who-to-follow suggestions, boards and monthly challenges.
// Rules: everything is opt-in; nothing here returns account ids, emails or exact training days;
// private, banned and blocked (either way) people never appear; app-sent numbers are validated and clamped.
import { crewMateIds } from "./partners.ts";
import type { Env } from "./router.ts";
import { open, tag } from "./seal.ts";
import { int, searchKey } from "./text.ts";

const DAY = 86_400_000;
const WEEK = 7 * DAY;
const LIMIT = 20;
const EXPERIENCE = new Set(["beginner", "intermediate", "advanced"]);
const PROGRAM_ID = /^[a-z0-9_-]{2,40}$/;
/** Boards ignore stats older than this, and improvements outside this range (impossible or noise). */
const FRESH_MS = 14 * DAY;
const IMPROVE_MIN = 0.5;
const IMPROVE_MAX = 40;

const NOT_BLOCKED = (col: string) =>
  `NOT EXISTS(SELECT 1 FROM blocks b WHERE (b.blocker_id = ?1 AND b.blocked_id = ${col}) OR (b.blocker_id = ${col} AND b.blocked_id = ?1))`;
/** Someone ?1 may find: public, not banned, findable, not ?1, not blocked either way. */
const FINDABLE = `pr.public = 1 AND pr.banned = 0 AND pr.discoverable = 1 AND pr.user_id <> ?1 AND ${NOT_BLOCKED("pr.user_id")}`;

export function normalizeGym(v: string): string {
  return searchKey(v).replace(/[._]/g, " ").replace(/\s+/g, " ").trim();
}
export const gymTag = (env: Env, gym: string) => tag(env.DATA_KEY, normalizeGym(gym), "gym");
export const openGym = (env: Env, userId: string, sealed: string | null) => open(env.DATA_KEY, sealed, `gym:${userId}`);

// ---------------------------------------------------------------- stats the app reports

interface StatsRow { program_id: string | null; level: number; experience: string | null; days: number; goal: number; streak: number; improve_pct: number | null; workouts_30: number; updated_at: number }

export type StatsResult = { ok: true } | { ok: false; error: "bad_request" | "no_profile" };

/**
 * The app's small totals. Stored only as far as the person agreed: matching fields if findable,
 * board fields if "show me on boards". Implausible values are rejected or clamped.
 */
export async function putStats(env: Env, me: string, accountCreatedAt: number, body: Record<string, unknown>): Promise<StatsResult> {
  const level = int(body.level, 1, 500);
  const goal = int(body.goal, 1, 7);
  const days = int(body.days, 0, 127);
  const streak = int(body.streak, 0, 520);
  const workouts30 = int(body.workouts30, 0, 120);
  const experience = typeof body.experience === "string" && EXPERIENCE.has(body.experience) ? body.experience : null;
  const programId = body.programId == null ? null : typeof body.programId === "string" && PROGRAM_ID.test(body.programId) ? body.programId : undefined;
  const improve = body.improvePct == null ? null : typeof body.improvePct === "number" && Number.isFinite(body.improvePct) ? Math.max(-100, Math.min(100, body.improvePct)) : undefined;
  if (level === null || goal === null || days === null || streak === null || workouts30 === null || programId === undefined || improve === undefined) {
    return { ok: false, error: "bad_request" };
  }
  const p = await env.DB.prepare("SELECT public, banned, discoverable, on_boards FROM profiles WHERE user_id = ?").bind(me)
    .first<{ public: number; banned: number; discoverable: number; on_boards: number }>();
  if (!p || p.public !== 1 || p.banned === 1) return { ok: false, error: "no_profile" };
  const prev = await env.DB.prepare("SELECT * FROM social_stats WHERE user_id = ?").bind(me).first<StatsRow>();
  const now = Date.now();
  // A streak can't be longer than the account, nor grow faster than the calendar.
  const accountWeeks = Math.floor((now - accountCreatedAt) / WEEK) + 1;
  let safeStreak = Math.min(streak, accountWeeks);
  if (prev) safeStreak = Math.min(safeStreak, prev.streak + Math.floor((now - prev.updated_at) / WEEK) + 1);
  // Levels come from workouts; a big jump between two reports (other than a first history import) is not believable.
  const safeLevel = prev ? Math.min(level, prev.level + 10) : level;
  const findable = p.discoverable === 1;
  const boards = p.on_boards === 1;
  await env.DB.prepare(
    "INSERT INTO social_stats (user_id, program_id, level, experience, days, goal, streak, improve_pct, workouts_30, updated_at) " +
      "VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10) ON CONFLICT(user_id) DO UPDATE SET program_id = ?2, level = ?3, experience = ?4, days = ?5, " +
      "goal = ?6, streak = ?7, improve_pct = ?8, workouts_30 = ?9, updated_at = ?10",
  ).bind(
    me, findable ? programId : null, safeLevel, findable ? experience : null, findable ? days : 0,
    goal, boards ? safeStreak : 0, boards ? improve : null, workouts30, now,
  ).run();
  return { ok: true };
}

// ---------------------------------------------------------------- search

export interface PersonHit { username: string; displayName: string; level: number | null; isFollowing: boolean; official: boolean }

/** A search query: lowercase letters, digits, dot, underscore, space; leading @ dropped; 2–30 characters. */
export function cleanQuery(raw: string | null): string | null {
  if (!raw || raw.length > 60) return null;
  const q = searchKey(raw.replace(/^@+/, ""));
  return q.length >= 2 && q.length <= 30 ? q : null;
}

export async function searchPeople(env: Env, me: string, q: string): Promise<PersonHit[]> {
  // Exact gym name also matches (through its keyed hash; the name itself is never searched in the clear).
  const gt = (await gymTag(env, q)) ?? "";
  const rows = (await env.DB.prepare(
    "SELECT pr.username, pr.display_name, pr.official, s.level, EXISTS(SELECT 1 FROM follows f WHERE f.follower_id = ?1 AND f.followee_id = pr.user_id) AS following " +
      `FROM profiles pr LEFT JOIN social_stats s ON s.user_id = pr.user_id WHERE ${FINDABLE} ` +
      "AND (instr(lower(pr.username), ?2) > 0 OR instr(lower(pr.display_name), ?2) > 0 OR (?3 <> '' AND pr.gym_tag = ?3)) " +
      "ORDER BY (lower(pr.username) = ?2) DESC, (substr(lower(pr.username), 1, length(?2)) = ?2) DESC, pr.username LIMIT ?4",
  ).bind(me, q, gt, LIMIT).all<{ username: string; display_name: string; official: number; level: number | null; following: number }>()).results;
  return rows.map((r) => ({ username: r.username, displayName: r.display_name, level: r.level ?? null, isFollowing: r.following === 1, official: r.official === 1 }));
}

export async function searchRoutines(env: Env, me: string, q: string) {
  const rows = (await env.DB.prepare(
    "SELECT s.code, s.data, pr.username FROM shares s JOIN profiles pr ON pr.user_id = s.user_id " +
      `WHERE s.kind = 'routine' AND s.name_key IS NOT NULL AND instr(s.name_key, ?2) > 0 AND (${FINDABLE} OR pr.user_id = ?1) ` +
      "ORDER BY s.created_at DESC LIMIT ?3",
  ).bind(me, q, LIMIT).all<{ code: string; data: string; username: string }>()).results;
  return rows.map((r) => {
    const d = JSON.parse(r.data) as { name: string; items: unknown[] };
    return { code: r.code, name: d.name, exercises: d.items.length, by: r.username };
  });
}

// ---------------------------------------------------------------- suggestions

export type Reason = "official" | "crew" | "program" | "gym" | "friends" | "level" | "active";
export interface Suggestion { username: string; displayName: string; level: number | null; reason: Reason; programId?: string; count?: number; official?: boolean }

const bits = (n: number) => { let c = 0; for (let x = n; x; x &= x - 1) c++; return c; };

/** Who to follow, each with one reason. Crew first, then same program, same gym, friends of friends, similar level and days. */
export async function suggestions(env: Env, me: string): Promise<Suggestion[]> {
  const NEW = `${FINDABLE} AND NOT EXISTS(SELECT 1 FROM follows f WHERE f.follower_id = ?1 AND f.followee_id = pr.user_id)`;
  const SEL = "SELECT pr.user_id, pr.username, pr.display_name, s.level, s.program_id, s.experience, s.days FROM profiles pr LEFT JOIN social_stats s ON s.user_id = pr.user_id ";
  type Row = { user_id: string; username: string; display_name: string; level: number | null; program_id: string | null; experience: string | null; days: number | null; n?: number };
  const mine = await env.DB.prepare("SELECT s.program_id, s.level, s.experience, s.days, pr.gym_tag FROM profiles pr LEFT JOIN social_stats s ON s.user_id = pr.user_id WHERE pr.user_id = ?")
    .bind(me).first<{ program_id: string | null; level: number | null; experience: string | null; days: number | null; gym_tag: string | null }>();
  const out: Suggestion[] = [];
  const seen = new Set<string>();
  const add = (rows: Row[], reason: Reason) => {
    for (const r of rows) {
      if (seen.has(r.user_id) || out.length >= LIMIT) continue;
      seen.add(r.user_id);
      out.push({
        username: r.username, displayName: r.display_name, level: r.level ?? null, reason,
        ...(reason === "official" ? { official: true } : {}),
        ...(reason === "program" && r.program_id ? { programId: r.program_id } : {}),
        ...(reason === "friends" ? { count: r.n ?? 1 } : {}),
      });
    }
  };

  // The official Ironcue account first (weekly tips and news), if you don't follow it yet.
  add((await env.DB.prepare(`${SEL} WHERE ${NEW} AND pr.official = 1 LIMIT 1`).bind(me).all<Row>()).results, "official");
  const crew = (await crewMateIds(env, me)).slice(0, 50);
  if (crew.length) {
    add((await env.DB.prepare(`${SEL} WHERE ${NEW} AND pr.user_id IN (${crew.map((_, i) => `?${i + 2}`).join(",")}) LIMIT 10`)
      .bind(me, ...crew).all<Row>()).results, "crew");
  }
  if (mine?.program_id) {
    add((await env.DB.prepare(`${SEL} WHERE ${NEW} AND pr.show_program = 1 AND s.program_id = ?2 ORDER BY s.updated_at DESC LIMIT 10`)
      .bind(me, mine.program_id).all<Row>()).results, "program");
  }
  if (mine?.gym_tag) {
    add((await env.DB.prepare(`${SEL} WHERE ${NEW} AND pr.gym_tag = ?2 ORDER BY s.updated_at DESC LIMIT 10`)
      .bind(me, mine.gym_tag).all<Row>()).results, "gym");
  }
  // Friends of friends: only a count is shown, never who follows whom.
  add((await env.DB.prepare(
    `SELECT pr.user_id, pr.username, pr.display_name, s.level, COUNT(*) AS n FROM follows f1 JOIN follows f2 ON f2.follower_id = f1.followee_id ` +
      `JOIN profiles pr ON pr.user_id = f2.followee_id LEFT JOIN social_stats s ON s.user_id = pr.user_id WHERE f1.follower_id = ?1 AND ${NEW} ` +
      "GROUP BY pr.user_id ORDER BY n DESC LIMIT 10",
  ).bind(me).all<Row>()).results, "friends");
  if (mine?.experience && mine.level) {
    const rows = (await env.DB.prepare(
      `${SEL} WHERE ${NEW} AND s.experience = ?2 AND s.level BETWEEN ?3 AND ?4 AND s.updated_at > ?5 ORDER BY s.updated_at DESC LIMIT 40`,
    ).bind(me, mine.experience, mine.level - 3, mine.level + 3, Date.now() - 30 * DAY).all<Row>()).results;
    // Training days are matched here and never sent to anyone.
    add(rows.filter((r) => bits((r.days ?? 0) & (mine.days ?? 0)) >= 2), "level");
  }
  // Day one (nothing to match on yet): people who post often and others follow, so there's always someone to pick.
  if (out.length < 6) {
    add((await env.DB.prepare(
      `SELECT pr.user_id, pr.username, pr.display_name, s.level, (SELECT COUNT(*) FROM follows f WHERE f.followee_id = pr.user_id) AS n ` +
        `FROM profiles pr LEFT JOIN social_stats s ON s.user_id = pr.user_id WHERE ${NEW} ` +
        "AND EXISTS (SELECT 1 FROM posts p WHERE p.user_id = pr.user_id AND p.hidden = 0 AND p.created_at > ?2) ORDER BY n DESC, pr.created_at LIMIT 10",
    ).bind(me, Date.now() - 14 * DAY).all<Row>()).results, "active");
  }
  return out;
}

// ---------------------------------------------------------------- boards

export type BoardKind = "consistent" | "improvers";
export type Scope = "everyone" | "following" | "gym" | "level";

export async function board(env: Env, me: string, kind: BoardKind, scope: Scope) {
  const value = kind === "consistent" ? "s.streak" : "s.improve_pct";
  const valid = kind === "consistent"
    ? "s.streak > 0"
    : `s.improve_pct BETWEEN ${IMPROVE_MIN} AND ${IMPROVE_MAX} AND s.workouts_30 >= 4`;
  const scopeSql = {
    everyone: "",
    following: "AND (pr.user_id = ?1 OR pr.user_id IN (SELECT followee_id FROM follows WHERE follower_id = ?1))",
    gym: "AND pr.gym_tag IS NOT NULL AND pr.gym_tag = (SELECT gym_tag FROM profiles WHERE user_id = ?1)",
    level: "AND s.experience IS NOT NULL AND s.experience = (SELECT experience FROM social_stats WHERE user_id = ?1)",
  }[scope];
  const base = "FROM profiles pr JOIN social_stats s ON s.user_id = pr.user_id " +
    `WHERE pr.public = 1 AND pr.banned = 0 AND pr.on_boards = 1 AND pr.boards_hold = 0 AND s.updated_at > ?2 AND ${valid} AND (pr.user_id = ?1 OR ${NOT_BLOCKED("pr.user_id")}) ${scopeSql}`;
  const since = Date.now() - FRESH_MS;
  const top = (await env.DB.prepare(`SELECT pr.user_id, pr.username, pr.display_name, s.goal, ${value} AS v ${base} ORDER BY v DESC, s.updated_at ASC LIMIT ?3`)
    .bind(me, since, LIMIT).all<{ user_id: string; username: string; display_name: string; goal: number; v: number }>()).results;
  const entries: Array<{ rank: number; username: string; displayName: string; value: number; goal: number; mine: boolean }> = [];
  let rank = 0;
  let last: number | null = null;
  top.forEach((r, i) => {
    if (r.v !== last) { rank = i + 1; last = r.v; }
    entries.push({ rank, username: r.username, displayName: r.display_name, value: Math.round(r.v * 10) / 10, goal: r.goal, mine: r.user_id === me });
  });
  const mine = await env.DB.prepare(`SELECT ${value} AS v ${base} AND pr.user_id = ?1`).bind(me, since).first<{ v: number }>();
  let you: { rank: number; value: number; next: { rank: number; value: number } | null } | null = null;
  if (mine) {
    const ahead = await env.DB.prepare(`SELECT COUNT(*) AS n ${base} AND ${value} > ?3`).bind(me, since, mine.v).first<{ n: number }>();
    // The closest score above yours and its rank, for "1 more week to pass #13" (no names: just a number).
    const next = await env.DB.prepare(`SELECT MIN(${value}) AS v ${base} AND ${value} > ?3`).bind(me, since, mine.v).first<{ v: number | null }>();
    let nextOut: { rank: number; value: number } | null = null;
    if (next?.v != null) {
      const above = await env.DB.prepare(`SELECT COUNT(*) AS n ${base} AND ${value} > ?3`).bind(me, since, next.v).first<{ n: number }>();
      nextOut = { rank: (above?.n ?? 0) + 1, value: Math.round(next.v * 10) / 10 };
    }
    you = { rank: (ahead?.n ?? 0) + 1, value: Math.round(mine.v * 10) / 10, next: nextOut };
  }
  const onBoards = await env.DB.prepare("SELECT on_boards FROM profiles WHERE user_id = ?").bind(me).first<{ on_boards: number }>();
  return { kind, scope, entries, you, onBoards: onBoards?.on_boards === 1 };
}

// ---------------------------------------------------------------- monthly challenges

export const CHALLENGES = { workouts: 12, sets: 200, records: 3 } as const;
type ChallengeKind = keyof typeof CHALLENGES;
/** Most a person can add per day so far this month (anything above is not believable). */
const PER_DAY: Record<ChallengeKind, number> = { workouts: 3, sets: 90, records: 15 };

function monthOf(t: number) {
  const d = new Date(t);
  const start = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1);
  const end = Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1);
  return { key: `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}`, start, end, day: Math.floor((t - start) / DAY) + 1 };
}
function parseId(id: unknown, now = Date.now()): { kind: ChallengeKind } | null {
  if (typeof id !== "string") return null;
  const m = /^(\d{4}-\d{2})-(workouts|sets|records)$/.exec(id);
  if (!m || m[1] !== monthOf(now).key) return null;
  return { kind: m[2] as ChallengeKind };
}

export async function challenges(env: Env, me: string) {
  const now = Date.now();
  const m = monthOf(now);
  const list = [];
  for (const kind of Object.keys(CHALLENGES) as ChallengeKind[]) {
    const id = `${m.key}-${kind}`;
    const row = await env.DB.prepare(
      "SELECT (SELECT COUNT(*) FROM challenge_members WHERE challenge_id = ?2) AS members, " +
        "(SELECT progress FROM challenge_members WHERE challenge_id = ?2 AND user_id = ?1) AS progress, " +
        "(SELECT COUNT(*) FROM challenge_members c JOIN follows f ON f.followee_id = c.user_id AND f.follower_id = ?1 " +
        " JOIN profiles pr ON pr.user_id = c.user_id WHERE c.challenge_id = ?2 AND pr.public = 1 AND pr.banned = 0) AS following",
    ).bind(me, id).first<{ members: number; progress: number | null; following: number }>();
    list.push({
      id, kind, target: CHALLENGES[kind], endsAt: m.end, members: row?.members ?? 0,
      joined: row?.progress != null, progress: row?.progress ?? 0, following: row?.following ?? 0,
    });
  }
  const badges = (await env.DB.prepare("SELECT challenge_id FROM challenge_members WHERE user_id = ? AND done_at IS NOT NULL ORDER BY challenge_id DESC LIMIT 24")
    .bind(me).all<{ challenge_id: string }>()).results.map((r) => r.challenge_id);
  return { month: m.key, challenges: list, badges };
}

export async function joinChallenge(env: Env, me: string, id: unknown, on: boolean): Promise<boolean> {
  if (!parseId(id)) return false;
  if (on) {
    const now = Date.now();
    await env.DB.prepare("INSERT OR IGNORE INTO challenge_members (challenge_id, user_id, progress, joined_at, updated_at) VALUES (?, ?, 0, ?, ?)")
      .bind(id, me, now, now).run();
  } else {
    await env.DB.prepare("DELETE FROM challenge_members WHERE challenge_id = ? AND user_id = ? AND done_at IS NULL").bind(id, me).run();
  }
  return true;
}

/** Progress for joined challenges of this month: {id: count}. Unknown or unjoined ids are ignored. */
export async function putProgress(env: Env, me: string, raw: unknown): Promise<void> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return;
  const now = Date.now();
  const m = monthOf(now);
  for (const [id, v] of Object.entries(raw as Record<string, unknown>).slice(0, 6)) {
    const c = parseId(id, now);
    const n = int(v, 0, 100_000);
    if (!c || n === null) continue;
    const progress = Math.min(n, PER_DAY[c.kind] * m.day);
    await env.DB.prepare(
      // Deleting workouts can drop you back under the target: the badge waits until you reach it again.
      "UPDATE challenge_members SET progress = ?3, updated_at = ?4, done_at = CASE WHEN ?3 < ?5 THEN NULL WHEN done_at IS NULL THEN ?4 ELSE done_at END " +
        "WHERE challenge_id = ?1 AND user_id = ?2",
    ).bind(id, me, progress, now, CHALLENGES[c.kind]).run();
  }
}

// ---------------------------------------------------------------- activity inbox

export type ActivityItem =
  | { kind: "follow"; username: string; displayName: string; at: number }
  | { kind: "likes"; postId: string; title: string; count: number; names: string[]; at: number }
  | { kind: "badge"; challengeId: string; at: number }
  | { kind: "post" | "record" | "comment"; postId: string; username: string; displayName: string; title: string; at: number };

const ACTIVITY_DAYS = 30;

/**
 * What happened for you lately, newest first: new followers, likes on your posts (grouped per post),
 * challenge badges, and posts from people you follow (last 7 days). Built from existing data;
 * people who are private, banned or blocked either way never appear.
 */
export async function activity(env: Env, me: string, since: number | null): Promise<ActivityItem[]> {
  const now = Date.now();
  const from = Math.max(since ?? 0, now - ACTIVITY_DAYS * DAY);
  const visible = (col: string) => `pr.public = 1 AND pr.banned = 0 AND ${NOT_BLOCKED(col)}`;
  const out: ActivityItem[] = [];

  const follows = (await env.DB.prepare(
    `SELECT pr.username, pr.display_name, f.created_at FROM follows f JOIN profiles pr ON pr.user_id = f.follower_id ` +
      `WHERE f.followee_id = ?1 AND f.created_at > ?2 AND ${visible("f.follower_id")} ORDER BY f.created_at DESC LIMIT 30`,
  ).bind(me, from).all<{ username: string; display_name: string; created_at: number }>()).results;
  for (const r of follows) out.push({ kind: "follow", username: r.username, displayName: r.display_name, at: r.created_at });

  const likes = (await env.DB.prepare(
    `SELECT p.id, p.data, l.created_at, pr.display_name FROM likes l JOIN posts p ON p.id = l.post_id JOIN profiles pr ON pr.user_id = l.user_id ` +
      `WHERE p.user_id = ?1 AND l.user_id <> ?1 AND l.created_at > ?2 AND ${visible("l.user_id")} ORDER BY l.created_at DESC LIMIT 200`,
  ).bind(me, from).all<{ id: string; data: string; created_at: number; display_name: string }>()).results;
  const byPost = new Map<string, { title: string; count: number; names: string[]; at: number }>();
  for (const r of likes) {
    const g = byPost.get(r.id) ?? { title: String((JSON.parse(r.data) as { title?: unknown }).title ?? ""), count: 0, names: [], at: r.created_at };
    g.count++;
    if (g.names.length < 2) g.names.push(r.display_name);
    byPost.set(r.id, g);
  }
  for (const [postId, g] of byPost) out.push({ kind: "likes", postId, ...g });

  const badges = (await env.DB.prepare("SELECT challenge_id, done_at FROM challenge_members WHERE user_id = ? AND done_at > ? ORDER BY done_at DESC LIMIT 12")
    .bind(me, from).all<{ challenge_id: string; done_at: number }>()).results;
  for (const r of badges) out.push({ kind: "badge", challengeId: r.challenge_id, at: r.done_at });

  const posts = (await env.DB.prepare(
    `SELECT p.id, p.data, p.created_at, pr.username, pr.display_name FROM posts p JOIN profiles pr ON pr.user_id = p.user_id ` +
      `WHERE p.user_id IN (SELECT followee_id FROM follows WHERE follower_id = ?1) AND p.hidden = 0 AND p.created_at > ?2 AND ${visible("p.user_id")} ` +
      "ORDER BY p.created_at DESC LIMIT 20",
  ).bind(me, Math.max(from, now - 7 * DAY)).all<{ id: string; data: string; created_at: number; username: string; display_name: string }>()).results;
  for (const r of posts) {
    const d = JSON.parse(r.data) as { title?: unknown; records?: unknown };
    const recs = Array.isArray(d.records) ? d.records.filter((x): x is string => typeof x === "string") : [];
    // A friend set a record: one-tap kudos in the inbox.
    if (recs.length) out.push({ kind: "record", postId: r.id, username: r.username, displayName: r.display_name, title: recs[0].slice(0, 100), at: r.created_at });
    else out.push({ kind: "post", postId: r.id, username: r.username, displayName: r.display_name, title: String(d.title ?? ""), at: r.created_at });
  }

  // New comments on your posts.
  const comments = (await env.DB.prepare(
    `SELECT p.id, p.data, c.created_at, pr.username, pr.display_name FROM comments c JOIN posts p ON p.id = c.post_id JOIN profiles pr ON pr.user_id = c.user_id ` +
      `WHERE p.user_id = ?1 AND c.user_id <> ?1 AND c.hidden = 0 AND c.created_at > ?2 AND ${visible("c.user_id")} ORDER BY c.created_at DESC LIMIT 20`,
  ).bind(me, from).all<{ id: string; data: string; created_at: number; username: string; display_name: string }>()).results;
  for (const r of comments) {
    out.push({ kind: "comment", postId: r.id, username: r.username, displayName: r.display_name, title: String((JSON.parse(r.data) as { title?: unknown }).title ?? ""), at: r.created_at });
  }
  return out.sort((a, b) => b.at - a.at).slice(0, 60);
}
