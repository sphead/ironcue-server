// Training now with friends. A friend is someone you follow who follows you back (both with public profiles), or
// someone in your crew. Nobody sees you train until you choose who can (all friends or close friends only); a friend
// asks to join and you accept or decline. No location, gym or history: a session row exists only while you train.

import type { Env } from "./router.ts";
import { localTime, quiet, sendToUsers, type PushSender } from "./push.ts";

export const LIVE_MS = 6 * 3_600_000;
/** Guests per session (besides the host). */
export const MAX_GUESTS = 5;
const ID = /^[0-9a-f-]{36}$/;

export type Visibility = "nobody" | "close" | "all";
export interface Friend { id: string; name: string; username: string | null; close: boolean; crew: boolean }
export interface LiveSessionView { id: string; hostId: string; hostName: string; title: string; plan: unknown[]; createdAt: number }

/** Everyone who is your friend: mutual follows (public, not banned) and crew members, minus blocks either way. */
export async function friendsOf(env: Env, me: string): Promise<Friend[]> {
  const rows = (await env.DB.prepare(
    `SELECT p.user_id AS id, p.display_name AS name, p.username AS username, 0 AS crew
       FROM follows f1
       JOIN follows f2 ON f2.follower_id = f1.followee_id AND f2.followee_id = f1.follower_id
       JOIN profiles p ON p.user_id = f1.followee_id AND p.public = 1 AND p.banned = 0
       JOIN profiles mine ON mine.user_id = ?1 AND mine.public = 1 AND mine.banned = 0
      WHERE f1.follower_id = ?1
     UNION ALL
     SELECT u.id AS id, u.display_name AS name, (SELECT username FROM profiles WHERE user_id = u.id AND public = 1 AND banned = 0) AS username, 1 AS crew
       FROM crew_members m1
       JOIN crew_members m2 ON m2.crew_id = m1.crew_id AND m2.user_id <> ?1
       JOIN users u ON u.id = m2.user_id
      WHERE m1.user_id = ?1
      LIMIT 1000`,
  ).bind(me).all<{ id: string; name: string; username: string | null; crew: number }>()).results;
  if (rows.length === 0) return [];
  const blocked = new Set((await env.DB.prepare("SELECT blocked_id AS id FROM blocks WHERE blocker_id = ?1 UNION SELECT blocker_id AS id FROM blocks WHERE blocked_id = ?1")
    .bind(me).all<{ id: string }>()).results.map((r) => r.id));
  const close = new Set((await env.DB.prepare("SELECT friend_id AS id FROM close_friends WHERE user_id = ?").bind(me).all<{ id: string }>()).results.map((r) => r.id));
  const out = new Map<string, Friend>();
  for (const r of rows) {
    if (blocked.has(r.id)) continue;
    const prev = out.get(r.id);
    out.set(r.id, {
      id: r.id, name: r.name || "Friend", username: r.username ?? prev?.username ?? null,
      close: close.has(r.id), crew: r.crew === 1 || (prev?.crew ?? false),
    });
  }
  return [...out.values()].sort((a, b) => a.name.localeCompare(b.name));
}

export async function isFriend(env: Env, a: string, b: string): Promise<boolean> {
  if (a === b) return false;
  return (await friendsOf(env, a)).some((f) => f.id === b);
}

export interface FriendSettings { visibility: Visibility; notify: boolean; closeAuto: boolean }

export async function settingsOf(env: Env, me: string): Promise<FriendSettings> {
  const r = await env.DB.prepare("SELECT visibility, notify, close_auto FROM friend_settings WHERE user_id = ?").bind(me)
    .first<{ visibility: Visibility; notify: number; close_auto: number }>();
  return { visibility: r?.visibility ?? "nobody", notify: r?.notify === 1, closeAuto: r?.close_auto === 1 };
}

export async function setSettings(env: Env, me: string, raw: Record<string, unknown>): Promise<boolean> {
  const cur = await settingsOf(env, me);
  const visibility = raw.visibility === undefined ? cur.visibility : raw.visibility;
  const notify = raw.notify === undefined ? cur.notify : raw.notify;
  const closeAuto = raw.closeAuto === undefined ? cur.closeAuto : raw.closeAuto;
  if (visibility !== "nobody" && visibility !== "close" && visibility !== "all") return false;
  if (typeof notify !== "boolean" || typeof closeAuto !== "boolean") return false;
  const stmts = [env.DB.prepare(
    `INSERT INTO friend_settings (user_id, visibility, notify, close_auto, updated_at) VALUES (?1, ?2, ?3, ?4, ?5)
     ON CONFLICT(user_id) DO UPDATE SET visibility = ?2, notify = ?3, close_auto = ?4, updated_at = ?5`,
  ).bind(me, visibility, notify ? 1 : 0, closeAuto ? 1 : 0, Date.now())];
  // Hiding while training ends your session right away.
  if (visibility === "nobody") stmts.push(env.DB.prepare("DELETE FROM friend_live WHERE host_id = ?").bind(me));
  await env.DB.batch(stmts);
  return true;
}

/** Marks a friend as close (or not). Only your friends can be close friends. */
export async function setClose(env: Env, me: string, rawId: unknown, rawClose: unknown): Promise<boolean> {
  if (typeof rawId !== "string" || !ID.test(rawId) || typeof rawClose !== "boolean") return false;
  if (rawClose) {
    if (!(await isFriend(env, me, rawId))) return false;
    await env.DB.prepare("INSERT OR IGNORE INTO close_friends (user_id, friend_id) VALUES (?, ?)").bind(me, rawId).run();
  } else {
    await env.DB.prepare("DELETE FROM close_friends WHERE user_id = ? AND friend_id = ?").bind(me, rawId).run();
  }
  return true;
}

/** Whether `viewer` may see `host` training (the host's choice, friendship and blocks). */
export async function canSee(env: Env, host: string, viewer: string): Promise<boolean> {
  if (host === viewer) return false;
  const s = await settingsOf(env, host);
  if (s.visibility === "nobody") return false;
  const f = (await friendsOf(env, host)).find((x) => x.id === viewer);
  if (!f) return false;
  return s.visibility === "all" || f.close;
}

type Row = { id: string; host_id: string; host_name: string; title: string; plan: string; created_at: number };
const view = (r: Row): LiveSessionView => ({ id: r.id, hostId: r.host_id, hostName: r.host_name, title: r.title, plan: JSON.parse(r.plan), createdAt: r.created_at });

async function sessionRow(env: Env, id: string, now: number): Promise<Row | null> {
  if (!ID.test(id)) return null;
  return env.DB.prepare(
    "SELECT l.id, l.host_id, u.display_name AS host_name, l.title, l.plan, l.created_at FROM friend_live l JOIN users u ON u.id = l.host_id WHERE l.id = ? AND l.created_at > ?",
  ).bind(id, now - LIVE_MS).first<Row>();
}

/** Your friends, who of them is training now (that you may see), your settings and your own session. */
export async function friendsPage(env: Env, me: string, now = Date.now()) {
  const friends = await friendsOf(env, me);
  const ids = friends.map((f) => f.id);
  const live: Record<string, LiveSessionView & { status: string | null }> = {};
  if (ids.length) {
    const rows = (await env.DB.prepare(
      `SELECT l.id, l.host_id, u.display_name AS host_name, l.title, l.plan, l.created_at
         FROM friend_live l JOIN users u ON u.id = l.host_id
        WHERE l.created_at > ? AND l.host_id IN (${ids.map(() => "?").join(",")})`,
    ).bind(now - LIVE_MS, ...ids).all<Row>()).results;
    for (const r of rows) {
      if (!(await canSee(env, r.host_id, me))) continue;
      const m = await env.DB.prepare("SELECT status FROM friend_live_members WHERE session_id = ? AND user_id = ?").bind(r.id, me).first<{ status: string }>();
      live[r.host_id] = { ...view(r), status: m?.status ?? null };
    }
  }
  const mineRow = await env.DB.prepare(
    "SELECT l.id, l.host_id, u.display_name AS host_name, l.title, l.plan, l.created_at FROM friend_live l JOIN users u ON u.id = l.host_id WHERE l.host_id = ? AND l.created_at > ? ORDER BY l.created_at DESC LIMIT 1",
  ).bind(me, now - LIVE_MS).first<Row>();
  return {
    settings: await settingsOf(env, me),
    friends: friends.map((f) => ({ ...f, live: live[f.id] ?? null })),
    mine: mineRow ? { ...view(mineRow), requests: await requestsOf(env, mineRow.id) } : null,
  };
}

async function requestsOf(env: Env, sessionId: string) {
  return (await env.DB.prepare(
    "SELECT m.user_id AS userId, u.display_name AS name, m.status, m.created_at AS at FROM friend_live_members m JOIN users u ON u.id = m.user_id WHERE m.session_id = ? ORDER BY m.created_at",
  ).bind(sessionId).all<{ userId: string; name: string; status: string; at: number }>()).results;
}

export function cleanPlan(raw: unknown): { exercise: string; sets: number }[] {
  const plan = Array.isArray(raw) ? raw.slice(0, 20) : [];
  return plan
    .filter((p): p is Record<string, unknown> => !!p && typeof p === "object" && typeof (p as Record<string, unknown>).exercise === "string")
    .map((p) => ({
      exercise: (p.exercise as string).trim().slice(0, 60),
      sets: typeof p.sets === "number" && Number.isFinite(p.sets) ? Math.min(20, Math.max(1, Math.round(p.sets))) : 3,
    }))
    .filter((p) => p.exercise.length > 0);
}

/**
 * You started a workout: friends who may see you can now ask to join. Nothing is made when you're hidden. Friends who
 * turned alerts on get one (at most one per friend per day, never at night in their time zone).
 */
export async function startLive(
  env: Env, me: string, myName: string, raw: Record<string, unknown> | null, sender: PushSender | null, now = Date.now(),
): Promise<LiveSessionView | null> {
  const s = await settingsOf(env, me);
  if (s.visibility === "nobody") return null;
  const id = crypto.randomUUID();
  const title = typeof raw?.title === "string" ? raw.title.trim().slice(0, 80) : "";
  const plan = cleanPlan(raw?.plan);
  await env.DB.batch([
    env.DB.prepare("DELETE FROM friend_live WHERE host_id = ?").bind(me),
    env.DB.prepare("INSERT INTO friend_live (id, host_id, title, plan, created_at) VALUES (?, ?, ?, ?, ?)").bind(id, me, title, JSON.stringify(plan), now),
  ]);
  await notifyStart(env, me, myName, id, sender, now);
  return { id, hostId: me, hostName: myName, title, plan, createdAt: now };
}

export async function notifyStart(env: Env, host: string, name: string, sessionId: string, sender: PushSender | null, now: number): Promise<void> {
  if (!sender) return;
  const vis = (await settingsOf(env, host)).visibility;
  if (vis === "nobody") return;
  for (const f of await friendsOf(env, host)) {
    if (vis === "close" && !f.close) continue;
    if (!(await settingsOf(env, f.id)).notify) continue;
    const tz = (await env.DB.prepare("SELECT tz FROM push_tokens WHERE user_id = ? ORDER BY updated_at DESC LIMIT 1").bind(f.id).first<{ tz: string | null }>());
    if (!tz) continue; // no phone to notify
    const t = localTime(tz.tz, now);
    if (quiet(t.hour)) continue;
    const r = await env.DB.prepare("INSERT OR IGNORE INTO push_sent (sender_id, recipient_id, day) VALUES (?, ?, ?)").bind(host, f.id, t.day).run();
    if ((r.meta.changes ?? 0) !== 1) continue;
    await sendToUsers(env, sender, [f.id], { kind: "friend_live", name, data: { session: sessionId, tag: `live-${host}` } });
  }
}

export type JoinResult = { ok: true; status: "pending" | "accepted" } | { ok: false; error: "not_found" | "declined" | "full" };

/** Ask to join a friend's session. The host is notified and accepts or declines. */
export async function askToJoin(env: Env, me: string, myName: string, id: string, sender: PushSender | null, now = Date.now()): Promise<JoinResult> {
  const r = await sessionRow(env, id, now);
  if (!r || !(await canSee(env, r.host_id, me))) return { ok: false, error: "not_found" };
  const cur = await env.DB.prepare("SELECT status FROM friend_live_members WHERE session_id = ? AND user_id = ?").bind(id, me).first<{ status: string }>();
  if (cur?.status === "declined") return { ok: false, error: "declined" };
  if (cur) return { ok: true, status: cur.status as "pending" | "accepted" };
  const n = (await env.DB.prepare("SELECT COUNT(*) AS n FROM friend_live_members WHERE session_id = ? AND status <> 'declined'").bind(id).first<{ n: number }>())?.n ?? 0;
  if (n >= MAX_GUESTS) return { ok: false, error: "full" };
  // A close friend of a host who lets close friends in without asking: accepted right away (the host is told).
  const host = await settingsOf(env, r.host_id);
  const auto = host.closeAuto && !!(await env.DB.prepare("SELECT 1 AS x FROM close_friends WHERE user_id = ? AND friend_id = ?").bind(r.host_id, me).first());
  const status = auto ? "accepted" : "pending";
  const ins = await env.DB.prepare("INSERT OR IGNORE INTO friend_live_members (session_id, user_id, status, created_at) VALUES (?, ?, ?, ?)").bind(id, me, status, now).run();
  if ((ins.meta.changes ?? 0) !== 1) {
    const again = await env.DB.prepare("SELECT status FROM friend_live_members WHERE session_id = ? AND user_id = ?").bind(id, me).first<{ status: string }>();
    return again?.status === "declined" || !again ? { ok: false, error: "declined" } : { ok: true, status: again.status as "pending" | "accepted" };
  }
  await sendToUsers(env, sender, [r.host_id], { kind: auto ? "friend_joined" : "join_request", name: myName, data: { session: id, tag: `req-${id}` } });
  return { ok: true, status };
}

/**
 * The host answers someone: accept (also someone they said no to earlier in this workout: "Let in"), decline (only
 * while they're waiting), or undo a no (back to waiting). Someone blocked since asking can't be let in, and a session
 * never gets more than MAX_GUESTS guests.
 */
export async function answer(
  env: Env, me: string, myName: string, id: string, rawUser: unknown, rawAccept: unknown, sender: PushSender | null, now = Date.now(),
  rawUndo: unknown = false,
): Promise<boolean> {
  if (typeof rawUser !== "string" || !ID.test(rawUser) || rawUser === me) return false;
  const undo = rawUndo === true;
  if (!undo && typeof rawAccept !== "boolean") return false;
  const r = await sessionRow(env, id, now);
  if (!r || r.host_id !== me) return false;
  if (undo) {
    const u = await env.DB.prepare("UPDATE friend_live_members SET status = 'pending' WHERE session_id = ? AND user_id = ? AND status = 'declined'").bind(id, rawUser).run();
    return (u.meta.changes ?? 0) === 1;
  }
  if (rawAccept) {
    if (!(await isFriend(env, me, rawUser))) return false;
    // One statement: let in only while there's room (counting everyone else who isn't declined).
    const u = await env.DB.prepare(
      `UPDATE friend_live_members SET status = 'accepted'
        WHERE session_id = ?1 AND user_id = ?2 AND status IN ('pending', 'declined')
          AND (status = 'pending' OR (SELECT COUNT(*) FROM friend_live_members WHERE session_id = ?1 AND user_id <> ?2 AND status <> 'declined') < ?3)`,
    ).bind(id, rawUser, MAX_GUESTS).run();
    if ((u.meta.changes ?? 0) !== 1) return false;
    await sendToUsers(env, sender, [rawUser], { kind: "join_accepted", name: myName, data: { session: id, tag: `req-${id}` } });
    return true;
  }
  const u = await env.DB.prepare("UPDATE friend_live_members SET status = 'declined' WHERE session_id = ? AND user_id = ? AND status = 'pending'").bind(id, rawUser).run();
  return (u.meta.changes ?? 0) === 1;
}

/** One session as you may see it: the host gets the requests, a guest their own status. */
export async function sessionFor(env: Env, me: string, id: string, now = Date.now()) {
  const r = await sessionRow(env, id, now);
  if (!r) return null;
  if (r.host_id === me) return { session: view(r), role: "host" as const, status: "accepted", requests: await requestsOf(env, id) };
  const m = await env.DB.prepare("SELECT status FROM friend_live_members WHERE session_id = ? AND user_id = ?").bind(id, me).first<{ status: string }>();
  if (m?.status === "accepted") return { session: view(r), role: "guest" as const, status: m.status, requests: [] };
  if (!(await canSee(env, r.host_id, me))) return null;
  return { session: view(r), role: "guest" as const, status: m?.status ?? null, requests: [] };
}

/** Host or accepted guest of an active session (who may connect to its live channel). */
export async function mayConnect(env: Env, me: string, id: string, now = Date.now()): Promise<boolean> {
  const r = await sessionRow(env, id, now);
  if (!r) return false;
  if (r.host_id === me) return true;
  const m = await env.DB.prepare("SELECT status FROM friend_live_members WHERE session_id = ? AND user_id = ?").bind(id, me).first<{ status: string }>();
  return m?.status === "accepted" && (await isFriend(env, r.host_id, me));
}

/** The host ends it (the row is deleted: no history), or a guest leaves. Returns true when the whole session ended. */
export async function endOrLeave(env: Env, me: string, id: string, now = Date.now()): Promise<"ended" | "left" | "not_found"> {
  const r = await sessionRow(env, id, now);
  if (!r) return "not_found";
  if (r.host_id === me) {
    await env.DB.prepare("DELETE FROM friend_live WHERE id = ?").bind(id).run();
    return "ended";
  }
  // A guest leaves, or takes back a request that wasn't answered yet.
  const d = await env.DB.prepare("DELETE FROM friend_live_members WHERE session_id = ? AND user_id = ? AND status IN ('accepted', 'pending')").bind(id, me).run();
  return (d.meta.changes ?? 0) === 1 ? "left" : "not_found";
}

export function cleanupFriends(env: Env, now: number) {
  return [
    env.DB.prepare("DELETE FROM friend_live WHERE created_at < ?").bind(now - LIVE_MS),
    env.DB.prepare("DELETE FROM push_sent WHERE day < ?").bind(new Date(now - 2 * 86_400_000).toISOString().slice(0, 10)),
  ];
}
