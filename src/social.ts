// Public profiles and feed (opt-in), follows, likes, blocks, reports; and share links for routines/programs.
// Posts are workout summaries plus an optional short caption: no photos, no comments, no links.
import { cleanSummary, newCode } from "./partners.ts";
import type { Env } from "./router.ts";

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

export interface Profile { username: string; displayName: string; public: boolean }

export async function getProfile(env: Env, userId: string): Promise<Profile | null> {
  const r = await env.DB.prepare("SELECT username, display_name, public FROM profiles WHERE user_id = ?").bind(userId)
    .first<{ username: string; display_name: string; public: number }>();
  return r ? { username: r.username, displayName: r.display_name, public: r.public === 1 } : null;
}

export type ProfileResult = { ok: true; profile: Profile } | { ok: false; error: "bad_username" | "username_taken" | "not_allowed" | "bad_name" };

export async function setProfile(env: Env, userId: string, body: Record<string, unknown>): Promise<ProfileResult> {
  const username = typeof body.username === "string" ? body.username.trim().toLowerCase() : "";
  const displayName = typeof body.displayName === "string" ? body.displayName.trim().replace(/\s+/g, " ").slice(0, 40) : "";
  const pub = body.public === true;
  if (!USERNAME.test(username) || RESERVED.has(username)) return { ok: false, error: "bad_username" };
  if (!isClean(username) || !isClean(displayName)) return { ok: false, error: "not_allowed" };
  if (displayName.length < 1 || LINK.test(displayName)) return { ok: false, error: "bad_name" };
  const banned = await env.DB.prepare("SELECT banned FROM profiles WHERE user_id = ?").bind(userId).first<{ banned: number }>();
  const taken = await env.DB.prepare("SELECT user_id FROM profiles WHERE username = ?").bind(username).first<{ user_id: string }>();
  if (taken && taken.user_id !== userId) return { ok: false, error: "username_taken" };
  await env.DB.prepare(
    "INSERT INTO profiles (user_id, username, display_name, public, created_at) VALUES (?1, ?2, ?3, ?4, ?5) " +
      "ON CONFLICT(user_id) DO UPDATE SET username = ?2, display_name = ?3, public = ?4",
  ).bind(userId, username, displayName, pub && !banned?.banned ? 1 : 0, Date.now()).run();
  return { ok: true, profile: { username, displayName, public: pub && !banned?.banned } };
}

/** Turning the public profile off removes it, your posts, likes and follows. */
export async function deleteProfile(env: Env, userId: string): Promise<void> {
  await env.DB.batch([
    env.DB.prepare("DELETE FROM likes WHERE user_id = ? OR post_id IN (SELECT id FROM posts WHERE user_id = ?)").bind(userId, userId),
    env.DB.prepare("DELETE FROM posts WHERE user_id = ?").bind(userId),
    env.DB.prepare("DELETE FROM follows WHERE follower_id = ? OR followee_id = ?").bind(userId, userId),
    env.DB.prepare("DELETE FROM profiles WHERE user_id = ? AND banned = 0").bind(userId),
  ]);
}

export type PostResult = { ok: true; id: string } | { ok: false; error: "no_profile" | "bad_request" | "not_allowed" | "no_links" };

export async function createPost(env: Env, userId: string, body: Record<string, unknown>): Promise<PostResult> {
  const p = await env.DB.prepare("SELECT public, banned FROM profiles WHERE user_id = ?").bind(userId).first<{ public: number; banned: number }>();
  if (!p || p.public !== 1 || p.banned === 1) return { ok: false, error: "no_profile" };
  const summary = body.summary && typeof body.summary === "object" ? cleanSummary(body.summary as Record<string, unknown>) : null;
  if (!summary) return { ok: false, error: "bad_request" };
  const caption = typeof body.caption === "string" ? body.caption.trim().replace(/\s+/g, " ").slice(0, 140) : "";
  const title = String(summary.title ?? "");
  if (!isClean(caption) || !isClean(title)) return { ok: false, error: "not_allowed" };
  if (LINK.test(caption) || LINK.test(title)) return { ok: false, error: "no_links" };
  const id = crypto.randomUUID();
  await env.DB.prepare(
    "INSERT INTO posts (id, user_id, started_at, data, caption, created_at) VALUES (?, ?, ?, ?, ?, ?) " +
      "ON CONFLICT(user_id, started_at) DO UPDATE SET data = excluded.data, caption = excluded.caption",
  ).bind(id, userId, summary.startedAt as number, JSON.stringify(summary), caption, Date.now()).run();
  const row = await env.DB.prepare("SELECT id FROM posts WHERE user_id = ? AND started_at = ?").bind(userId, summary.startedAt as number).first<{ id: string }>();
  return { ok: true, id: row!.id };
}

export async function deletePost(env: Env, userId: string, postId: string): Promise<void> {
  await env.DB.batch([
    env.DB.prepare("DELETE FROM likes WHERE post_id IN (SELECT id FROM posts WHERE id = ? AND user_id = ?)").bind(postId, userId),
    env.DB.prepare("DELETE FROM posts WHERE id = ? AND user_id = ?").bind(postId, userId),
  ]);
}

interface PostRow { id: string; user_id: string; username: string; display_name: string; data: string; caption: string; created_at: number; likes: number; liked: number }

function shape(r: PostRow, me: string) {
  return {
    id: r.id, username: r.username, displayName: r.display_name, mine: r.user_id === me,
    caption: r.caption, createdAt: r.created_at, likes: r.likes, liked: r.liked === 1, workout: JSON.parse(r.data),
  };
}

const POST_SELECT =
  "SELECT p.id, p.user_id, pr.username, pr.display_name, p.data, p.caption, p.created_at, " +
  "(SELECT COUNT(*) FROM likes l WHERE l.post_id = p.id) AS likes, " +
  "EXISTS(SELECT 1 FROM likes l WHERE l.post_id = p.id AND l.user_id = ?1) AS liked " +
  "FROM posts p JOIN profiles pr ON pr.user_id = p.user_id ";
const VISIBLE =
  "p.hidden = 0 AND pr.public = 1 AND pr.banned = 0 " +
  "AND NOT EXISTS(SELECT 1 FROM blocks b WHERE (b.blocker_id = ?1 AND b.blocked_id = p.user_id) OR (b.blocker_id = p.user_id AND b.blocked_id = ?1)) ";

/** Following: posts from people you follow (and your own). Discover: recent public posts from everyone. */
export async function feedPosts(env: Env, me: string, kind: "following" | "discover", before: number | null) {
  const cut = before ?? Date.now() + 1;
  const who = kind === "following"
    ? "AND (p.user_id = ?1 OR p.user_id IN (SELECT followee_id FROM follows WHERE follower_id = ?1)) "
    : "";
  const rows = (await env.DB.prepare(`${POST_SELECT} WHERE ${VISIBLE} ${who} AND p.created_at < ?2 ORDER BY p.created_at DESC LIMIT ${PAGE}`)
    .bind(me, cut).all<PostRow>()).results;
  return rows.map((r) => shape(r, me));
}

export async function userPage(env: Env, me: string, username: string) {
  const u = await env.DB.prepare("SELECT user_id, username, display_name, public, banned FROM profiles WHERE username = ?").bind(username.toLowerCase())
    .first<{ user_id: string; username: string; display_name: string; public: number; banned: number }>();
  if (!u || u.public !== 1 || u.banned === 1) return null;
  const blocked = await env.DB.prepare("SELECT 1 AS x FROM blocks WHERE (blocker_id = ?1 AND blocked_id = ?2) OR (blocker_id = ?2 AND blocked_id = ?1)")
    .bind(me, u.user_id).first();
  if (blocked) return null;
  const counts = await env.DB.prepare(
    "SELECT (SELECT COUNT(*) FROM follows WHERE followee_id = ?1) AS followers, (SELECT COUNT(*) FROM follows WHERE follower_id = ?1) AS following, " +
      "EXISTS(SELECT 1 FROM follows WHERE follower_id = ?2 AND followee_id = ?1) AS isFollowing",
  ).bind(u.user_id, me).first<{ followers: number; following: number; isFollowing: number }>();
  const posts = (await env.DB.prepare(`${POST_SELECT} WHERE ${VISIBLE} AND p.user_id = ?2 ORDER BY p.created_at DESC LIMIT ${PAGE}`)
    .bind(me, u.user_id).all<PostRow>()).results.map((r) => shape(r, me));
  return {
    username: u.username, displayName: u.display_name, mine: u.user_id === me,
    followers: counts?.followers ?? 0, following: counts?.following ?? 0, isFollowing: counts?.isFollowing === 1, posts,
  };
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
  const p = await env.DB.prepare(`SELECT p.id FROM posts p JOIN profiles pr ON pr.user_id = p.user_id WHERE p.id = ?2 AND ${VISIBLE}`).bind(me, postId).first();
  if (!p) return false;
  if (on) await env.DB.prepare("INSERT OR IGNORE INTO likes (post_id, user_id, created_at) VALUES (?, ?, ?)").bind(postId, me, Date.now()).run();
  else await env.DB.prepare("DELETE FROM likes WHERE post_id = ? AND user_id = ?").bind(postId, me).run();
  return true;
}

export async function block(env: Env, me: string, username: unknown, on: boolean): Promise<boolean> {
  const them = await userIdOf(env, username);
  if (!them || them === me) return false;
  if (on) {
    await env.DB.batch([
      env.DB.prepare("INSERT OR IGNORE INTO blocks (blocker_id, blocked_id, created_at) VALUES (?, ?, ?)").bind(me, them, Date.now()),
      env.DB.prepare("DELETE FROM follows WHERE (follower_id = ?1 AND followee_id = ?2) OR (follower_id = ?2 AND followee_id = ?1)").bind(me, them),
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

const REASONS = new Set(["spam", "offensive", "harassment", "unsafe", "other"]);

export async function report(env: Env, me: string, body: Record<string, unknown>): Promise<boolean> {
  const reason = typeof body.reason === "string" && REASONS.has(body.reason) ? body.reason : null;
  if (!reason) return false;
  let target: string | null = null;
  let postId: string | null = null;
  if (typeof body.postId === "string") {
    const p = await env.DB.prepare("SELECT user_id FROM posts WHERE id = ?").bind(body.postId).first<{ user_id: string }>();
    if (!p) return false;
    target = p.user_id;
    postId = body.postId;
  } else {
    target = await userIdOf(env, body.username);
  }
  if (!target || target === me) return false;
  await env.DB.prepare("INSERT OR IGNORE INTO reports (reporter_id, target_user_id, post_id, reason, created_at) VALUES (?, ?, ?, ?, ?)")
    .bind(me, target, postId, reason, Date.now()).run();
  if (postId) {
    const n = await env.DB.prepare("SELECT COUNT(DISTINCT reporter_id) AS n FROM reports WHERE post_id = ?").bind(postId).first<{ n: number }>();
    if ((n?.n ?? 0) >= HIDE_AFTER_REPORTS) await env.DB.prepare("UPDATE posts SET hidden = 1 WHERE id = ?").bind(postId).run();
  }
  return true;
}

// ---------------------------------------------------------------- moderation (private numbers page)

export async function openReports(env: Env) {
  return (await env.DB.prepare(
    "SELECT r.id, r.reason, r.created_at AS at, r.post_id AS postId, pr.username, p.caption, p.hidden, pr.banned, " +
      "(SELECT COUNT(*) FROM reports x WHERE x.target_user_id = r.target_user_id AND x.resolved = 0) AS openForUser " +
      "FROM reports r LEFT JOIN profiles pr ON pr.user_id = r.target_user_id LEFT JOIN posts p ON p.id = r.post_id " +
      "WHERE r.resolved = 0 ORDER BY r.created_at ASC LIMIT 50",
  ).all<{ id: number; reason: string; at: number; postId: string | null; username: string | null; caption: string | null; hidden: number | null; banned: number | null; openForUser: number }>()).results;
}

/** hide / show / delete a post, ban a user (hides their profile and posts), or dismiss a report. */
export async function moderate(env: Env, action: string, reportId: number): Promise<boolean> {
  const r = await env.DB.prepare("SELECT target_user_id, post_id FROM reports WHERE id = ?").bind(reportId).first<{ target_user_id: string; post_id: string | null }>();
  if (!r) return false;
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
    const name = typeof o.name === "string" ? o.name.trim().slice(0, 60) : "";
    const items = Array.isArray(o.items) ? o.items.slice(0, 30) : [];
    const clean = items.filter((i): i is Record<string, unknown> => !!i && typeof i === "object").map((i) => ({
      name: typeof i.name === "string" ? i.name.slice(0, 60) : "",
      sets: Number.isInteger(i.sets) ? Math.min(10, Math.max(1, i.sets as number)) : 3,
      reps: Number.isInteger(i.reps) ? Math.min(50, Math.max(1, i.reps as number)) : 10,
    })).filter((i) => i.name);
    if (!name || !clean.length || !isClean(name) || clean.some((i) => !isClean(i.name))) return null;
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
  await env.DB.prepare("INSERT INTO shares (code, user_id, kind, data, created_at) VALUES (?, ?, ?, ?, ?)").bind(code, userId, kind, text, Date.now()).run();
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
    env.DB.prepare("DELETE FROM posts WHERE user_id = ?").bind(userId),
    env.DB.prepare("DELETE FROM follows WHERE follower_id = ? OR followee_id = ?").bind(userId, userId),
    env.DB.prepare("DELETE FROM blocks WHERE blocker_id = ? OR blocked_id = ?").bind(userId, userId),
    env.DB.prepare("DELETE FROM reports WHERE reporter_id = ?").bind(userId),
    env.DB.prepare("DELETE FROM shares WHERE user_id = ?").bind(userId),
    env.DB.prepare("DELETE FROM profiles WHERE user_id = ?").bind(userId),
  ];
}
