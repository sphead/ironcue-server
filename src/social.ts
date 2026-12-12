import { blockCommunity3Statements, deleteCommunity3Statements } from "./community3.ts";
// Public profiles and feed (opt-in), follows, likes, blocks, reports; and share links for routines/programs.
// Posts are workout summaries plus an optional short caption: no photos, no comments, no links.
import { cleanSummary, newCode } from "./partners.ts";
import type { Env } from "./router.ts";
import { gymTag, normalizeGym, openGym } from "./community.ts";
import { seal } from "./seal.ts";
import { cleanText, searchKey } from "./text.ts";
import { OFFICIAL_USERNAME } from "./official.ts";

export const USERNAME = /^[a-z0-9_.]{3,20}$/;
const RESERVED = new Set(["admin", "ironcue", "support", "help", "moderator", "official", "staff", "root", "system", "null", "undefined"]);
/** Auto-hide a post once this many different people report it (moderation still reviews it). */
export const HIDE_AFTER_REPORTS = 3;
const PAGE = 30;

// A small, deliberately conservative word filter (Apple guideline 1.2: filter objectionable content).
// Matches whole words and simple obfuscations; moderation and reports catch the rest.
const BANNED = [
  "fuck", "shit", "bitch", "cunt", "dick", "pussy", "whore", "slut", "nigger", "nigga", "faggot", "fag", "retard",
  "kys", "rape", "rapist", "nazi", "porn", "nude", "nudes", "onlyfans", "cock", "asshole", "bastard", "dyke", "tranny", "spic", "chink",
  "putain", "salope", "connard", "connasse", "enculé", "encule", "pute", "pédé", "pede", "nègre",
  "puta", "puto", "pendejo", "maricón", "maricon", "zorra", "coño", "cabrón", "cabron", "verga",
];
function normalize(s: string): string {
  return s.toLowerCase()
    .normalize("NFKD").replace(/[̀-ͯ]/g, "")
    .replace(/[0@]/g, "o").replace(/[1!|]/g, "i").replace(/3/g, "e").replace(/4/g, "a").replace(/5|\$/g, "s").replace(/7/g, "t");
}
const BANNED_NORM = BANNED.map((w) => normalize(w));
export function isClean(text: string): boolean {
  const t = normalize(text);
  const squashed = t.replace(/[^a-z]/g, "");
  return !BANNED_NORM.some((w) => new RegExp(`(^|[^a-z])${w}([^a-z]|$)`).test(t) || (w.length >= 5 && squashed.includes(w)));
}
const LINK = /(https?:\/\/|www\.|\b[a-z0-9-]+\.(com|net|org|io|app|co|me|ly|gg|tv|ca|fr|es|xyz)\b|@[a-z0-9_]{3,})/i;

export interface Profile {
  username: string; displayName: string; public: boolean;
  discoverable: boolean; onBoards: boolean; showProgram: boolean; allowCopy: boolean; gym: string | null;
  /** The official Ironcue account (set only from the admin page). */
  official: boolean;
  /** Founding member number (1-100), or null. */
  founder: number | null;
}

export async function getProfile(env: Env, userId: string): Promise<Profile | null> {
  const r = await env.DB.prepare("SELECT username, display_name, public, discoverable, on_boards, show_program, allow_copy, gym_enc, official, (SELECT number FROM founders f WHERE f.user_id = profiles.user_id) AS founder FROM profiles WHERE user_id = ?").bind(userId)
    .first<{ username: string; display_name: string; public: number; discoverable: number; on_boards: number; show_program: number; allow_copy: number; gym_enc: string | null; official: number; founder: number | null }>();
  if (!r) return null;
  return {
    username: r.username, displayName: r.display_name, public: r.public === 1,
    discoverable: r.discoverable === 1, onBoards: r.on_boards === 1, showProgram: r.show_program === 1, allowCopy: r.allow_copy === 1,
    gym: await openGym(env, userId, r.gym_enc), official: r.official === 1, founder: r.founder ?? null,
  };
}

export type ProfileResult =
  | { ok: true; profile: Profile }
  | { ok: false; error: "bad_username" | "username_taken" | "not_allowed" | "bad_name" | "bad_gym" | "gym_unavailable" };

const bool = (v: unknown, fallback: boolean) => (typeof v === "boolean" ? v : fallback);

export async function setProfile(env: Env, userId: string, body: Record<string, unknown>): Promise<ProfileResult> {
  const official = !!(await env.DB.prepare("SELECT 1 AS x FROM profiles WHERE user_id = ? AND official = 1").bind(userId).first());
  // The official account keeps its name; nobody else can take it (or any other reserved name).
  const username = official ? OFFICIAL_USERNAME : typeof body.username === "string" ? body.username.trim().toLowerCase() : "";
  const displayName = cleanText(body.displayName, 40);
  const pub = body.public === true;
  if (!USERNAME.test(username) || (!official && RESERVED.has(username))) return { ok: false, error: "bad_username" };
  if (!isClean(username) || !isClean(displayName)) return { ok: false, error: "not_allowed" };
  if (displayName.length < 1 || LINK.test(displayName)) return { ok: false, error: "bad_name" };
  // Gym: optional free text, sealed at rest; only a keyed hash is kept for matching.
  let gymEnc: string | null = null;
  let gymHash: string | null = null;
  const gym = cleanText(body.gym, 40);
  if (gym) {
    if (gym.length < 2 || normalizeGym(gym).length < 2) return { ok: false, error: "bad_gym" };
    if (!isClean(gym)) return { ok: false, error: "not_allowed" };
    if (LINK.test(gym)) return { ok: false, error: "bad_gym" };
    gymEnc = await seal(env.DATA_KEY, gym, `gym:${userId}`);
    gymHash = await gymTag(env, gym);
    if (!gymEnc || !gymHash) return { ok: false, error: "gym_unavailable" };
  }
  const prev = await env.DB.prepare("SELECT banned, discoverable, on_boards, show_program, allow_copy FROM profiles WHERE user_id = ?").bind(userId)
    .first<{ banned: number; discoverable: number; on_boards: number; show_program: number; allow_copy: number }>();
  const discoverable = bool(body.discoverable, prev ? prev.discoverable === 1 : true);
  const onBoards = bool(body.onBoards, prev ? prev.on_boards === 1 : false);
  const showProgram = bool(body.showProgram, prev ? prev.show_program === 1 : true);
  const allowCopy = bool(body.allowCopy, prev ? prev.allow_copy === 1 : true);
  const taken = await env.DB.prepare("SELECT user_id FROM profiles WHERE username = ?").bind(username).first<{ user_id: string }>();
  if (taken && taken.user_id !== userId) return { ok: false, error: "username_taken" };
  const isPublic = pub && !prev?.banned;
  await env.DB.batch([
    env.DB.prepare(
      "INSERT INTO profiles (user_id, username, display_name, public, created_at, discoverable, on_boards, show_program, gym_enc, gym_tag, allow_copy) " +
        "VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11) ON CONFLICT(user_id) DO UPDATE SET username = ?2, display_name = ?3, public = ?4, " +
        "discoverable = ?6, on_boards = ?7, show_program = ?8, gym_enc = ?9, gym_tag = ?10, allow_copy = ?11",
    ).bind(userId, username, displayName, isPublic ? 1 : 0, Date.now(), discoverable ? 1 : 0, onBoards ? 1 : 0, showProgram ? 1 : 0, gymEnc, gymHash, allowCopy ? 1 : 0),
    // Turning a choice off removes what it allowed, right away.
    env.DB.prepare(
      "UPDATE social_stats SET streak = CASE WHEN ?2 THEN streak ELSE 0 END, improve_pct = CASE WHEN ?2 THEN improve_pct ELSE NULL END, " +
        "program_id = CASE WHEN ?3 THEN program_id ELSE NULL END, experience = CASE WHEN ?3 THEN experience ELSE NULL END, days = CASE WHEN ?3 THEN days ELSE 0 END " +
        "WHERE user_id = ?1",
    ).bind(userId, onBoards ? 1 : 0, discoverable ? 1 : 0),
  ]);
  return { ok: true, profile: { username, displayName, public: isPublic, discoverable, onBoards, showProgram, allowCopy, gym: gym || null, official,
    founder: (await env.DB.prepare("SELECT number FROM founders WHERE user_id = ?").bind(userId).first<{ number: number }>())?.number ?? null } };
}

/** Turning the public profile off removes it, your posts, likes and follows. */
export async function deleteProfile(env: Env, userId: string): Promise<void> {
  await env.DB.batch([
    env.DB.prepare("DELETE FROM likes WHERE user_id = ? OR post_id IN (SELECT id FROM posts WHERE user_id = ?)").bind(userId, userId),
    env.DB.prepare("DELETE FROM reactions WHERE user_id = ? OR post_id IN (SELECT id FROM posts WHERE user_id = ?)").bind(userId, userId),
    env.DB.prepare("DELETE FROM comments WHERE user_id = ? OR post_id IN (SELECT id FROM posts WHERE user_id = ?)").bind(userId, userId),
    env.DB.prepare("DELETE FROM mutes WHERE muter_id = ? OR muted_id = ?").bind(userId, userId),
    ...deleteCommunity3Statements(env, userId),
    env.DB.prepare("DELETE FROM posts WHERE user_id = ?").bind(userId),
    env.DB.prepare("DELETE FROM follows WHERE follower_id = ? OR followee_id = ?").bind(userId, userId),
    env.DB.prepare("DELETE FROM social_stats WHERE user_id = ?").bind(userId),
    env.DB.prepare("DELETE FROM challenge_members WHERE user_id = ?").bind(userId),
    env.DB.prepare("DELETE FROM profiles WHERE user_id = ? AND banned = 0").bind(userId),
  ]);
}

export type PostResult = { ok: true; id: string } | { ok: false; error: "no_profile" | "bad_request" | "not_allowed" | "no_links" };

export const AUDIENCES = new Set(["everyone", "followers", "close"]);
export const COMMENT_MODES = new Set(["everyone", "followers", "close", "off"]);

export async function createPost(env: Env, userId: string, body: Record<string, unknown>): Promise<PostResult> {
  const p = await env.DB.prepare("SELECT public, banned FROM profiles WHERE user_id = ?").bind(userId).first<{ public: number; banned: number }>();
  if (!p || p.public !== 1 || p.banned === 1) return { ok: false, error: "no_profile" };
  const summary = body.summary && typeof body.summary === "object" ? cleanSummary(body.summary as Record<string, unknown>) : null;
  if (!summary) return { ok: false, error: "bad_request" };
  const caption = cleanText(body.caption, 140);
  const title = String(summary.title ?? "");
  const audience = AUDIENCES.has(body.audience as string) ? (body.audience as string) : "everyone";
  const commentsMode = COMMENT_MODES.has(body.comments as string) ? (body.comments as string) : "followers";
  if (!isClean(caption) || !isClean(title)) return { ok: false, error: "not_allowed" };
  if (LINK.test(caption) || LINK.test(title)) return { ok: false, error: "no_links" };
  const id = crypto.randomUUID();
  await env.DB.prepare(
    "INSERT INTO posts (id, user_id, started_at, data, caption, created_at, audience, comments_mode) VALUES (?, ?, ?, ?, ?, ?, ?, ?) " +
      "ON CONFLICT(user_id, started_at) DO UPDATE SET data = excluded.data, caption = excluded.caption, audience = excluded.audience, comments_mode = excluded.comments_mode",
  ).bind(id, userId, summary.startedAt as number, JSON.stringify(summary), caption, Date.now(), audience, commentsMode).run();
  const row = await env.DB.prepare("SELECT id FROM posts WHERE user_id = ? AND started_at = ?").bind(userId, summary.startedAt as number).first<{ id: string }>();
  return { ok: true, id: row!.id };
}

export async function deletePost(env: Env, userId: string, postId: string): Promise<void> {
  await env.DB.batch([
    env.DB.prepare("DELETE FROM likes WHERE post_id IN (SELECT id FROM posts WHERE id = ? AND user_id = ?)").bind(postId, userId),
    env.DB.prepare("DELETE FROM posts WHERE id = ? AND user_id = ?").bind(postId, userId),
  ]);
}

interface PostRow {
  id: string; user_id: string; username: string; display_name: string; data: string; caption: string; created_at: number;
  likes: number; liked: number; allow_copy: number; kind: string; official: number;
  audience?: string; comments_mode?: string; reacts?: string | null; my_reacts?: string | null; comment_count?: number; can_comment?: number;
}

const EMOJIS = ["strong", "fire", "clap"] as const;

export function shape(r: PostRow, me: string) {
  const mine = r.user_id === me;
  const counts: Record<string, number> = { strong: 0, fire: 0, clap: 0 };
  for (const part of (r.reacts ?? "").split(",")) {
    const [e, n] = part.split(":");
    if ((EMOJIS as readonly string[]).includes(e)) counts[e] = Number(n) || 0;
  }
  const myReacts = (r.my_reacts ?? "").split(",").filter((e) => (EMOJIS as readonly string[]).includes(e));
  const base = {
    id: r.id, username: r.username, displayName: r.display_name, mine, official: r.official === 1,
    caption: r.caption, createdAt: r.created_at, likes: r.likes, liked: r.liked === 1,
    reactions: counts, myReactions: myReacts, comments: r.comment_count ?? 0,
    canComment: r.comments_mode !== "off" && r.can_comment === 1,
    // Only the author sees who it's for and the comment setting.
    ...(mine ? { audience: r.audience ?? "everyone", commentsMode: r.comments_mode ?? "followers" } : {}),
  };
  // Official text announcements and weekly tips (tip = its number; the app shows it in the reader's language).
  if (r.kind === "text") return { ...base, kind: "text", copyable: false, text: String((JSON.parse(r.data) as { text?: unknown }).text ?? "") };
  if (r.kind === "tip") return { ...base, kind: "tip", copyable: false, tip: Number((JSON.parse(r.data) as { tip?: unknown }).tip) || 0 };
  const workout = JSON.parse(r.data) as { exercises?: Array<Record<string, unknown>> };
  // Copying off: others never receive the sets × reps a copy would need (enforced here, not just hidden in the app).
  const copyable = mine || r.allow_copy === 1;
  if (!copyable && Array.isArray(workout.exercises)) workout.exercises = workout.exercises.map(({ reps: _reps, ...e }) => e);
  return { ...base, kind: "workout", copyable: copyable && !mine, workout };
}

const POST_SELECT =
  "SELECT p.id, p.user_id, pr.username, pr.display_name, pr.allow_copy, pr.official, p.kind, p.data, p.caption, p.created_at, " +
  "(SELECT COUNT(*) FROM likes l WHERE l.post_id = p.id) AS likes, " +
  "EXISTS(SELECT 1 FROM likes l WHERE l.post_id = p.id AND l.user_id = ?1) AS liked, " +
  "p.audience, p.comments_mode, " +
  "(SELECT group_concat(rx.emoji || ':' || rx.n) FROM (SELECT emoji, COUNT(*) AS n FROM reactions r WHERE r.post_id = p.id GROUP BY emoji) rx) AS reacts, " +
  "(SELECT group_concat(emoji) FROM reactions r WHERE r.post_id = p.id AND r.user_id = ?1) AS my_reacts, " +
  "(SELECT COUNT(*) FROM comments c JOIN profiles cp ON cp.user_id = c.user_id WHERE c.post_id = p.id AND c.hidden = 0 AND cp.public = 1 AND cp.banned = 0 " +
  "AND NOT EXISTS(SELECT 1 FROM blocks cb WHERE (cb.blocker_id = ?1 AND cb.blocked_id = c.user_id) OR (cb.blocker_id = c.user_id AND cb.blocked_id = ?1))) AS comment_count, " +
  "(p.user_id = ?1 OR p.comments_mode = 'everyone' " +
  "OR (p.comments_mode = 'followers' AND EXISTS(SELECT 1 FROM follows fc WHERE fc.follower_id = ?1 AND fc.followee_id = p.user_id)) " +
  "OR (p.comments_mode = 'close' AND EXISTS(SELECT 1 FROM close_friends cc WHERE cc.user_id = p.user_id AND cc.friend_id = ?1))) AS can_comment " +
  "FROM posts p JOIN profiles pr ON pr.user_id = p.user_id ";
export const VISIBLE =
  "p.hidden = 0 AND pr.public = 1 AND pr.banned = 0 " +
  "AND NOT EXISTS(SELECT 1 FROM blocks b WHERE (b.blocker_id = ?1 AND b.blocked_id = p.user_id) OR (b.blocker_id = p.user_id AND b.blocked_id = ?1)) " +
  // Who the author chose: everyone, their followers, or their close friends (the author always sees their own).
  "AND (p.user_id = ?1 OR p.audience = 'everyone' " +
  "OR (p.audience = 'followers' AND EXISTS(SELECT 1 FROM follows fa WHERE fa.follower_id = ?1 AND fa.followee_id = p.user_id)) " +
  "OR (p.audience = 'close' AND EXISTS(SELECT 1 FROM close_friends ca WHERE ca.user_id = p.user_id AND ca.friend_id = ?1))) ";
/** Feeds skip people you muted (they don't know). */
const NOT_MUTED = "AND NOT EXISTS(SELECT 1 FROM mutes mu WHERE mu.muter_id = ?1 AND mu.muted_id = p.user_id) ";

/**
 * Following: posts from people you follow (and your own). Discover: recent public posts from everyone.
 * [allKinds]: the app understands text and tip posts (older apps only get workouts).
 */
export async function feedPosts(env: Env, me: string, kind: "following" | "discover", before: number | null, allKinds = false) {
  const cut = before ?? Date.now() + 1;
  const kinds = allKinds ? "" : "AND p.kind = 'workout' ";
  const who = kind === "following"
    ? "AND (p.user_id = ?1 OR p.user_id IN (SELECT followee_id FROM follows WHERE follower_id = ?1)) "
    // Discover is for finding people: only those who chose to be findable (and yourself), and only posts for everyone.
    : "AND (p.user_id = ?1 OR (pr.discoverable = 1 AND p.audience = 'everyone')) ";
  const rows = (await env.DB.prepare(`${POST_SELECT} WHERE ${VISIBLE} ${NOT_MUTED} ${who} ${kinds} AND p.created_at < ?2 ORDER BY p.created_at DESC LIMIT ${PAGE}`)
    .bind(me, cut).all<PostRow>()).results;
  return rows.map((r) => shape(r, me));
}

export async function userPage(env: Env, me: string, username: string, allKinds = false) {
  const u = await env.DB.prepare("SELECT user_id, username, display_name, public, banned, official, pinned_post, (SELECT number FROM founders f WHERE f.user_id = profiles.user_id) AS founder FROM profiles WHERE username = ?").bind(username.toLowerCase())
    .first<{ user_id: string; username: string; display_name: string; public: number; banned: number; official: number; pinned_post: string | null; founder: number | null }>();
  if (!u || u.public !== 1 || u.banned === 1) return null;
  const blocked = await env.DB.prepare("SELECT 1 AS x FROM blocks WHERE (blocker_id = ?1 AND blocked_id = ?2) OR (blocker_id = ?2 AND blocked_id = ?1)")
    .bind(me, u.user_id).first();
  if (blocked) return null;
  const extra = await env.DB.prepare(
    "SELECT pr.show_program, pr.on_boards, pr.gym_enc, pr.top_lifts, s.program_id, s.level, s.streak FROM profiles pr LEFT JOIN social_stats s ON s.user_id = pr.user_id WHERE pr.user_id = ?",
  ).bind(u.user_id).first<{ show_program: number; on_boards: number; gym_enc: string | null; top_lifts: string | null; program_id: string | null; level: number | null; streak: number | null }>();
  const counts = await env.DB.prepare(
    "SELECT (SELECT COUNT(*) FROM follows WHERE followee_id = ?1) AS followers, (SELECT COUNT(*) FROM follows WHERE follower_id = ?1) AS following, " +
      "EXISTS(SELECT 1 FROM follows WHERE follower_id = ?2 AND followee_id = ?1) AS isFollowing",
  ).bind(u.user_id, me).first<{ followers: number; following: number; isFollowing: number }>();
  const kinds = allKinds ? "" : "AND p.kind = 'workout' ";
  const posts = (await env.DB.prepare(`${POST_SELECT} WHERE ${VISIBLE} AND p.user_id = ?2 ${kinds} ORDER BY p.created_at DESC LIMIT ${PAGE}`)
    .bind(me, u.user_id).all<PostRow>()).results.map((r) => shape(r, me));
  const pinnedRow = u.official === 1 && u.pinned_post && allKinds
    ? await env.DB.prepare(`${POST_SELECT} WHERE ${VISIBLE} AND p.id = ?2`).bind(me, u.pinned_post).first<PostRow>()
    : null;
  return {
    username: u.username, displayName: u.display_name, mine: u.user_id === me, official: u.official === 1, founder: u.founder ?? null,
    pinned: pinnedRow ? shape(pinnedRow, me) : null,
    followers: counts?.followers ?? 0, following: counts?.following ?? 0, isFollowing: counts?.isFollowing === 1, posts,
    level: extra?.level ?? null,
    programId: extra?.show_program === 1 ? extra.program_id : null,
    streak: extra?.on_boards === 1 ? extra.streak : null,
    gym: await openGym(env, u.user_id, extra?.gym_enc ?? null),
    topLifts: readTopLifts(extra?.top_lifts ?? null),
  };
}

export interface TopLift { name: string; kg: number; reps: number; at: number }

/** Checks a top-3 list from the app: at most 3, short clean names, realistic numbers. Null = invalid. */
export function cleanTopLifts(v: unknown, now = Date.now()): TopLift[] | null {
  if (!Array.isArray(v) || v.length > 3) return null;
  const out: TopLift[] = [];
  for (const x of v) {
    if (!x || typeof x !== "object") return null;
    const o = x as Record<string, unknown>;
    const name = cleanText(o.name, 40);
    const kg = typeof o.kg === "number" && Number.isFinite(o.kg) ? Math.round(o.kg * 100) / 100 : NaN;
    const reps = typeof o.reps === "number" && Number.isInteger(o.reps) ? o.reps : NaN;
    const at = typeof o.at === "number" && Number.isInteger(o.at) ? o.at : NaN;
    if (name.length < 2 || !isClean(name) || LINK.test(name)) return null;
    // Same hard limits as the app's typo check: nothing heavier than 450 kg or more than 100 reps.
    if (!(kg >= 0 && kg <= 450) || !(reps >= 1 && reps <= 100)) return null;
    if (!(at > 1_600_000_000_000 && at <= now + 86_400_000)) return null;
    if (out.some((l) => l.name.toLowerCase() === name.toLowerCase())) return null;
    out.push({ name, kg, reps, at });
  }
  return out;
}

/** Shows (or hides, with null or []) your top 3 lifts on your public profile. */
export async function setTopLifts(env: Env, userId: string, body: Record<string, unknown>): Promise<boolean> {
  if (body.lifts === null || (Array.isArray(body.lifts) && body.lifts.length === 0)) {
    await env.DB.prepare("UPDATE profiles SET top_lifts = NULL WHERE user_id = ?").bind(userId).run();
    return true;
  }
  const lifts = cleanTopLifts(body.lifts);
  if (!lifts) return false;
  const r = await env.DB.prepare("UPDATE profiles SET top_lifts = ? WHERE user_id = ?").bind(JSON.stringify(lifts), userId).run();
  return (r.meta?.changes ?? 0) > 0;
}

function readTopLifts(raw: string | null): TopLift[] | null {
  if (!raw) return null;
  try { return cleanTopLifts(JSON.parse(raw), Number.MAX_SAFE_INTEGER); } catch { return null; }
}

async function userIdOf(env: Env, username: unknown): Promise<string | null> {
  if (typeof username !== "string" || !USERNAME.test(username.toLowerCase())) return null;
  const r = await env.DB.prepare("SELECT user_id FROM profiles WHERE username = ?").bind(username.toLowerCase()).first<{ user_id: string }>();
  return r?.user_id ?? null;
}

export async function follow(env: Env, me: string, username: unknown, on: boolean): Promise<boolean> {
  const them = await userIdOf(env, username);
  if (!them || them === me) return false;
  if (on) {
    const ok = await env.DB.prepare(
      "SELECT 1 AS x FROM profiles WHERE user_id = ?1 AND public = 1 AND banned = 0 AND NOT EXISTS(SELECT 1 FROM blocks WHERE (blocker_id = ?1 AND blocked_id = ?2) OR (blocker_id = ?2 AND blocked_id = ?1))",
    ).bind(them, me).first();
    if (!ok) return false;
    await env.DB.prepare("INSERT OR IGNORE INTO follows (follower_id, followee_id, created_at) VALUES (?, ?, ?)").bind(me, them, Date.now()).run();
  } else {
    await env.DB.prepare("DELETE FROM follows WHERE follower_id = ? AND followee_id = ?").bind(me, them).run();
  }
  return true;
}

export async function like(env: Env, me: string, postId: string, on: boolean): Promise<boolean> {
  // You can't like your own post (the apps hide the button; the server enforces it).
  const p = await env.DB.prepare(`SELECT p.id FROM posts p JOIN profiles pr ON pr.user_id = p.user_id WHERE p.id = ?2 AND p.user_id <> ?1 AND ${VISIBLE}`).bind(me, postId).first();
  if (!p) return false;
  if (on) await env.DB.prepare("INSERT OR IGNORE INTO likes (post_id, user_id, created_at) VALUES (?, ?, ?)").bind(postId, me, Date.now()).run();
  else await env.DB.prepare("DELETE FROM likes WHERE post_id = ? AND user_id = ?").bind(postId, me).run();
  return true;
}

/** Always "true" for a well-formed username: the answer must not reveal whether a private account exists. */
export async function block(env: Env, me: string, username: unknown, on: boolean): Promise<boolean> {
  if (typeof username !== "string" || !USERNAME.test(username.toLowerCase())) return false;
  const them = await userIdOf(env, username);
  if (!them || them === me) return true;
  if (on) {
    await env.DB.batch([
      env.DB.prepare("INSERT OR IGNORE INTO blocks (blocker_id, blocked_id, created_at) VALUES (?, ?, ?)").bind(me, them, Date.now()),
      env.DB.prepare("DELETE FROM follows WHERE (follower_id = ?1 AND followee_id = ?2) OR (follower_id = ?2 AND followee_id = ?1)").bind(me, them),
      ...blockCommunity3Statements(env, me, them),
    ]);
  } else {
    await env.DB.prepare("DELETE FROM blocks WHERE blocker_id = ? AND blocked_id = ?").bind(me, them).run();
  }
  return true;
}

export async function blockedList(env: Env, me: string): Promise<string[]> {
  return (await env.DB.prepare("SELECT pr.username FROM blocks b JOIN profiles pr ON pr.user_id = b.blocked_id WHERE b.blocker_id = ? ORDER BY b.created_at DESC")
    .bind(me).all<{ username: string }>()).results.map((r) => r.username);
}

const REASONS = new Set(["spam", "offensive", "harassment", "unsafe", "fake", "other"]);
/** After this many different people say someone's workouts look fake, they quietly leave the boards until reviewed. */
export const FAKE_HOLD_AFTER = 3;

export async function report(env: Env, me: string, body: Record<string, unknown>): Promise<boolean> {
  const reason = typeof body.reason === "string" && REASONS.has(body.reason) ? body.reason : null;
  if (!reason) return false;
  let target: string | null = null;
  let postId: string | null = null;
  let commentId: string | null = null;
  if (typeof body.commentId === "string") {
    if (!/^[0-9a-f-]{36}$/.test(body.commentId)) return false;
    const c = await env.DB.prepare("SELECT user_id FROM comments WHERE id = ?").bind(body.commentId).first<{ user_id: string }>();
    if (!c) return true;
    target = c.user_id;
    commentId = body.commentId;
    // Kept apart from post reports ("c:" + id) so one person's report of a post and of a comment don't collide.
    postId = `c:${commentId}`;
  } else if (typeof body.postId === "string") {
    if (!/^[0-9a-f-]{36}$/.test(body.postId)) return false;
    const p = await env.DB.prepare("SELECT user_id FROM posts WHERE id = ?").bind(body.postId).first<{ user_id: string }>();
    if (!p) return true;
    target = p.user_id;
    postId = body.postId;
  } else {
    if (typeof body.username !== "string" || !USERNAME.test(body.username.toLowerCase())) return false;
    target = await userIdOf(env, body.username);
    // Same answer whether or not the account exists (no username probing through reports).
    if (!target || target === me) return true;
  }
  if (!target || target === me) return false;
  await env.DB.prepare("INSERT OR IGNORE INTO reports (reporter_id, target_user_id, post_id, reason, created_at, comment_id) VALUES (?, ?, ?, ?, ?, ?)")
    .bind(me, target, postId, reason, Date.now(), commentId).run();
  if (commentId) {
    const n = await env.DB.prepare("SELECT COUNT(DISTINCT reporter_id) AS n FROM reports WHERE comment_id = ?").bind(commentId).first<{ n: number }>();
    if ((n?.n ?? 0) >= HIDE_AFTER_REPORTS) await env.DB.prepare("UPDATE comments SET hidden = 1 WHERE id = ?").bind(commentId).run();
  } else if (postId) {
    const n = await env.DB.prepare("SELECT COUNT(DISTINCT reporter_id) AS n FROM reports WHERE post_id = ?").bind(postId).first<{ n: number }>();
    if ((n?.n ?? 0) >= HIDE_AFTER_REPORTS) await env.DB.prepare("UPDATE posts SET hidden = 1 WHERE id = ?").bind(postId).run();
  }
  // "Looks fake" from several different people: quietly off the boards until moderation looks (no public accusation).
  if (reason === "fake") {
    const n = await env.DB.prepare("SELECT COUNT(DISTINCT reporter_id) AS n FROM reports WHERE target_user_id = ? AND reason = 'fake' AND resolved = 0")
      .bind(target).first<{ n: number }>();
    if ((n?.n ?? 0) >= FAKE_HOLD_AFTER) await env.DB.prepare("UPDATE profiles SET boards_hold = 1 WHERE user_id = ?").bind(target).run();
  }
  return true;
}

// ---------------------------------------------------------------- moderation (private numbers page)

export async function openReports(env: Env) {
  return (await env.DB.prepare(
    "SELECT r.id, r.reason, r.created_at AS at, CASE WHEN r.comment_id IS NULL THEN r.post_id END AS postId, r.comment_id AS commentId, pr.username, " +
      "COALESCE(c.text, p.caption) AS caption, COALESCE(c.hidden, p.hidden) AS hidden, pr.banned, " +
      "(SELECT COUNT(*) FROM reports x WHERE x.target_user_id = r.target_user_id AND x.resolved = 0) AS openForUser " +
      "FROM reports r LEFT JOIN profiles pr ON pr.user_id = r.target_user_id LEFT JOIN posts p ON p.id = r.post_id LEFT JOIN comments c ON c.id = r.comment_id " +
      "WHERE r.resolved = 0 ORDER BY r.created_at ASC LIMIT 50",
  ).all<{ id: number; reason: string; at: number; postId: string | null; commentId: string | null; username: string | null; caption: string | null; hidden: number | null; banned: number | null; openForUser: number }>()).results;
}

/** hide / show / delete a post, ban a user (hides their profile and posts), or dismiss a report. */
export async function moderate(env: Env, action: string, reportId: number): Promise<boolean> {
  const r = await env.DB.prepare("SELECT target_user_id, post_id, comment_id, reason FROM reports WHERE id = ?").bind(reportId)
    .first<{ target_user_id: string; post_id: string | null; comment_id: string | null; reason: string }>();
  if (!r) return false;
  if (r.comment_id) {
    const doneC = env.DB.prepare("UPDATE reports SET resolved = 1 WHERE comment_id = ?").bind(r.comment_id);
    if (action === "dismiss") { await env.DB.batch([env.DB.prepare("UPDATE comments SET hidden = 0 WHERE id = ?").bind(r.comment_id), doneC]); return true; }
    if (action === "delete") { await env.DB.batch([env.DB.prepare("DELETE FROM comments WHERE id = ?").bind(r.comment_id), doneC]); return true; }
  }
  // Dismissing a "looks fake" report lifts the quiet hold on the boards.
  if (action === "dismiss" && r.reason === "fake") {
    await env.DB.prepare("UPDATE reports SET resolved = 1 WHERE target_user_id = ? AND reason = 'fake'").bind(r.target_user_id).run();
    await env.DB.prepare("UPDATE profiles SET boards_hold = 0 WHERE user_id = ?").bind(r.target_user_id).run();
  }
  const done = env.DB.prepare("UPDATE reports SET resolved = 1 WHERE id = ? OR (?2 IS NOT NULL AND post_id = ?2)").bind(reportId, r.post_id);
  switch (action) {
    case "dismiss":
      if (r.post_id) await env.DB.batch([env.DB.prepare("UPDATE posts SET hidden = 0 WHERE id = ?").bind(r.post_id), done]);
      else await done.run();
      return true;
    case "delete":
      if (!r.post_id) return false;
      await env.DB.batch([env.DB.prepare("DELETE FROM likes WHERE post_id = ?").bind(r.post_id), env.DB.prepare("DELETE FROM posts WHERE id = ?").bind(r.post_id), done]);
      return true;
    case "ban":
      await env.DB.batch([
        env.DB.prepare("UPDATE profiles SET banned = 1, public = 0 WHERE user_id = ?").bind(r.target_user_id),
        env.DB.prepare("UPDATE posts SET hidden = 1 WHERE user_id = ?").bind(r.target_user_id),
        env.DB.prepare("DELETE FROM follows WHERE follower_id = ?1 OR followee_id = ?1").bind(r.target_user_id),
        env.DB.prepare("UPDATE reports SET resolved = 1 WHERE target_user_id = ?").bind(r.target_user_id),
      ]);
      return true;
  }
  return false;
}

// ---------------------------------------------------------------- share links

const MAX_SHARE = 16_000;

/** A routine: {name, items:[{name, sets, reps}]}. A program: {id, daysPerWeek}. Rebuilt from known fields only. */
export function cleanShare(kind: unknown, raw: unknown): { kind: "routine" | "program"; data: Record<string, unknown> } | null {
  if (!raw || typeof raw !== "object") return null;
  const o = raw as Record<string, unknown>;
  if (kind === "routine") {
    const name = cleanText(o.name, 60);
    const items = Array.isArray(o.items) ? o.items.slice(0, 30) : [];
    const clean = items.filter((i): i is Record<string, unknown> => !!i && typeof i === "object").map((i) => ({
      name: cleanText(i.name, 60),
      sets: Number.isInteger(i.sets) ? Math.min(10, Math.max(1, i.sets as number)) : 3,
      reps: Number.isInteger(i.reps) ? Math.min(50, Math.max(1, i.reps as number)) : 10,
    })).filter((i) => i.name);
    if (!name || !clean.length || !isClean(name) || LINK.test(name) || clean.some((i) => !isClean(i.name) || LINK.test(i.name))) return null;
    return { kind, data: { name, items: clean } };
  }
  if (kind === "program") {
    const id = typeof o.id === "string" && /^[a-z0-9_]{2,40}$/.test(o.id) ? o.id : null;
    const days = Number.isInteger(o.daysPerWeek) ? Math.min(7, Math.max(1, o.daysPerWeek as number)) : null;
    if (!id || !days) return null;
    return { kind, data: { id, daysPerWeek: days } };
  }
  return null;
}

export async function createShare(env: Env, userId: string, kind: "routine" | "program", data: Record<string, unknown>): Promise<string> {
  const text = JSON.stringify(data);
  if (text.length > MAX_SHARE) throw new Error("too_big");
  // Same thing shared again → same link.
  const same = await env.DB.prepare("SELECT code FROM shares WHERE user_id = ? AND kind = ? AND data = ?").bind(userId, kind, text).first<{ code: string }>();
  if (same) return same.code;
  const code = newCode();
  const nameKey = kind === "routine" ? searchKey(String(data.name ?? "")) || null : null;
  await env.DB.prepare("INSERT INTO shares (code, user_id, kind, data, created_at, name_key) VALUES (?, ?, ?, ?, ?, ?)").bind(code, userId, kind, text, Date.now(), nameKey).run();
  return code;
}

export async function getShare(env: Env, code: string) {
  const r = await env.DB.prepare(
    "SELECT s.kind, s.data, s.created_at, COALESCE(pr.display_name, '') AS byName FROM shares s LEFT JOIN profiles pr ON pr.user_id = s.user_id AND pr.public = 1 WHERE s.code = ?",
  ).bind(code).first<{ kind: string; data: string; created_at: number; byName: string }>();
  return r ? { kind: r.kind, data: JSON.parse(r.data), createdAt: r.created_at, by: r.byName || null } : null;
}

/** Account deletion: everything social, including share links. */
export function deleteSocialStatements(env: Env, userId: string): D1PreparedStatement[] {
  return [
    env.DB.prepare("DELETE FROM likes WHERE user_id = ? OR post_id IN (SELECT id FROM posts WHERE user_id = ?)").bind(userId, userId),
    env.DB.prepare("DELETE FROM reactions WHERE user_id = ? OR post_id IN (SELECT id FROM posts WHERE user_id = ?)").bind(userId, userId),
    env.DB.prepare("DELETE FROM comments WHERE user_id = ? OR post_id IN (SELECT id FROM posts WHERE user_id = ?)").bind(userId, userId),
    env.DB.prepare("DELETE FROM mutes WHERE muter_id = ? OR muted_id = ?").bind(userId, userId),
    ...deleteCommunity3Statements(env, userId),
    env.DB.prepare("DELETE FROM posts WHERE user_id = ?").bind(userId),
    env.DB.prepare("DELETE FROM follows WHERE follower_id = ? OR followee_id = ?").bind(userId, userId),
    env.DB.prepare("DELETE FROM blocks WHERE blocker_id = ? OR blocked_id = ?").bind(userId, userId),
    env.DB.prepare("DELETE FROM reports WHERE reporter_id = ?").bind(userId),
    env.DB.prepare("DELETE FROM shares WHERE user_id = ?").bind(userId),
    env.DB.prepare("DELETE FROM social_stats WHERE user_id = ?").bind(userId),
    env.DB.prepare("DELETE FROM challenge_members WHERE user_id = ?").bind(userId),
    env.DB.prepare("DELETE FROM profiles WHERE user_id = ?").bind(userId),
  ];
}
