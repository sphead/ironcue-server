// Community 2.0: quick reactions, comments, mute and per-post settings. Every rule is enforced here, not only in the apps.
import type { Env } from "./router.ts";
import { COMMENT_MODES, isClean, USERNAME, VISIBLE } from "./social.ts";
import { cleanText } from "./text.ts";

const POST_ID = /^[0-9a-f-]{36}$/;
const LINK = /(https?:\/\/|www\.|\b[a-z0-9-]+\.(com|net|org|io|app|co|me|ly|gg|tv|ca|fr|es|xyz)\b|@[a-z0-9_]{3,})/i;
export const EMOJIS = new Set(["strong", "fire", "clap"]);
export const COMMENT_MAX = 300;
/** Comments one person may write per hour, and per post. */
export const COMMENTS_PER_HOUR = 30;
export const COMMENTS_PER_POST = 20;

/** A post you may see (same rules as the feed: audience, blocks, bans, private profiles). */
async function visiblePost(env: Env, me: string, postId: string) {
  if (!POST_ID.test(postId)) return null;
  return env.DB.prepare(
    `SELECT p.id, p.user_id, p.comments_mode, p.data FROM posts p JOIN profiles pr ON pr.user_id = p.user_id WHERE p.id = ?2 AND ${VISIBLE}`,
  ).bind(me, postId).first<{ id: string; user_id: string; comments_mode: string; data: string }>();
}

async function canComment(env: Env, me: string, post: { user_id: string; comments_mode: string }): Promise<boolean> {
  if (post.user_id === me) return true;
  switch (post.comments_mode) {
    case "everyone": return true;
    case "followers": return !!(await env.DB.prepare("SELECT 1 AS x FROM follows WHERE follower_id = ? AND followee_id = ?").bind(me, post.user_id).first());
    case "close": return !!(await env.DB.prepare("SELECT 1 AS x FROM close_friends WHERE user_id = ? AND friend_id = ?").bind(post.user_id, me).first());
    default: return false;
  }
}

/** 💪 🔥 👏 on someone else's post. */
export async function react(env: Env, me: string, postId: string, emoji: string, on: boolean): Promise<boolean> {
  if (!EMOJIS.has(emoji)) return false;
  const p = await visiblePost(env, me, postId);
  if (!p || p.user_id === me) return false;
  if (on) await env.DB.prepare("INSERT OR IGNORE INTO reactions (post_id, user_id, emoji, created_at) VALUES (?, ?, ?, ?)").bind(postId, me, emoji, Date.now()).run();
  else await env.DB.prepare("DELETE FROM reactions WHERE post_id = ? AND user_id = ? AND emoji = ?").bind(postId, me, emoji).run();
  return true;
}

export interface CommentView { id: string; username: string; displayName: string; text: string; at: number; mine: boolean; canDelete: boolean }

/** Comments on a post you can see: oldest first; hidden, banned, private and blocked people left out. */
export async function listComments(env: Env, me: string, postId: string): Promise<CommentView[] | null> {
  const p = await visiblePost(env, me, postId);
  if (!p) return null;
  const rows = (await env.DB.prepare(
    "SELECT c.id, c.user_id, c.text, c.created_at, pr.username, pr.display_name FROM comments c JOIN profiles pr ON pr.user_id = c.user_id " +
      "WHERE c.post_id = ?2 AND c.hidden = 0 AND pr.public = 1 AND pr.banned = 0 " +
      "AND NOT EXISTS(SELECT 1 FROM blocks b WHERE (b.blocker_id = ?1 AND b.blocked_id = c.user_id) OR (b.blocker_id = c.user_id AND b.blocked_id = ?1)) " +
      "ORDER BY c.created_at ASC LIMIT 200",
  ).bind(me, postId).all<{ id: string; user_id: string; text: string; created_at: number; username: string; display_name: string }>()).results;
  return rows.map((r) => ({
    id: r.id, username: r.username, displayName: r.display_name, text: r.text, at: r.created_at,
    mine: r.user_id === me, canDelete: r.user_id === me || p.user_id === me,
  }));
}

export type CommentResult = { ok: true; id: string } | { ok: false; error: "not_found" | "closed" | "no_profile" | "bad_request" | "not_allowed" | "no_links" | "too_many" };

export async function addComment(env: Env, me: string, postId: string, body: Record<string, unknown>): Promise<CommentResult> {
  const p = await visiblePost(env, me, postId);
  if (!p) return { ok: false, error: "not_found" };
  // Only people with a public, unbanned profile can comment (so they can be reported and blocked).
  const prof = await env.DB.prepare("SELECT public, banned FROM profiles WHERE user_id = ?").bind(me).first<{ public: number; banned: number }>();
  if (!prof || prof.public !== 1 || prof.banned === 1) return { ok: false, error: "no_profile" };
  if (!(await canComment(env, me, p))) return { ok: false, error: "closed" };
  const text = cleanText(body.text, COMMENT_MAX);
  if (text.length < 1) return { ok: false, error: "bad_request" };
  if (!isClean(text)) return { ok: false, error: "not_allowed" };
  if (LINK.test(text)) return { ok: false, error: "no_links" };
  const now = Date.now();
  const recent = await env.DB.prepare(
    "SELECT (SELECT COUNT(*) FROM comments WHERE user_id = ?1 AND created_at > ?2) AS hour, (SELECT COUNT(*) FROM comments WHERE user_id = ?1 AND post_id = ?3) AS here",
  ).bind(me, now - 3_600_000, postId).first<{ hour: number; here: number }>();
  if ((recent?.hour ?? 0) >= COMMENTS_PER_HOUR || (recent?.here ?? 0) >= COMMENTS_PER_POST) return { ok: false, error: "too_many" };
  const id = crypto.randomUUID();
  await env.DB.prepare("INSERT INTO comments (id, post_id, user_id, text, created_at) VALUES (?, ?, ?, ?, ?)").bind(id, postId, me, text, now).run();
  return { ok: true, id };
}

/** The writer, or the post's author, can delete a comment. */
export async function deleteComment(env: Env, me: string, commentId: string): Promise<boolean> {
  if (!POST_ID.test(commentId)) return false;
  const r = await env.DB.prepare("DELETE FROM comments WHERE id = ?1 AND (user_id = ?2 OR post_id IN (SELECT id FROM posts WHERE user_id = ?2))")
    .bind(commentId, me).run();
  return (r.meta?.changes ?? 0) > 0;
}

/** Who can comment on your post (or turn comments off). */
export async function setPostComments(env: Env, me: string, postId: string, mode: unknown): Promise<boolean> {
  if (!POST_ID.test(postId) || typeof mode !== "string" || !COMMENT_MODES.has(mode)) return false;
  const r = await env.DB.prepare("UPDATE posts SET comments_mode = ? WHERE id = ? AND user_id = ?").bind(mode, postId, me).run();
  return (r.meta?.changes ?? 0) > 0;
}

/** Hide someone from your feeds without blocking them (they aren't told). Same answer whether or not they exist. */
export async function mute(env: Env, me: string, username: unknown, on: boolean): Promise<boolean> {
  if (typeof username !== "string" || !USERNAME.test(username.toLowerCase())) return false;
  const them = (await env.DB.prepare("SELECT user_id FROM profiles WHERE username = ?").bind(username.toLowerCase()).first<{ user_id: string }>())?.user_id;
  if (!them || them === me) return true;
  if (on) await env.DB.prepare("INSERT OR IGNORE INTO mutes (muter_id, muted_id, created_at) VALUES (?, ?, ?)").bind(me, them, Date.now()).run();
  else await env.DB.prepare("DELETE FROM mutes WHERE muter_id = ? AND muted_id = ?").bind(me, them).run();
  return true;
}

export async function mutedList(env: Env, me: string): Promise<string[]> {
  return (await env.DB.prepare("SELECT pr.username FROM mutes m JOIN profiles pr ON pr.user_id = m.muted_id WHERE m.muter_id = ? ORDER BY m.created_at DESC")
    .bind(me).all<{ username: string }>()).results.map((r) => r.username);
}
