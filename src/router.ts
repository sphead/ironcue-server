import { authenticate, createSession, deleteAccount, deleteSession, upsertUser, type User } from "./auth.ts";
import { within, type Limiter } from "./limits.ts";
import { googlePlay, type PlayApi } from "./play.ts";
import { linkGooglePurchase, proStatus } from "./pro.ts";
import { backupData, backupMeta, MAX_BACKUP_BYTES, putBackup } from "./backup.ts";
import { cleanCrewProgram, cleanScore, cleanSummary, cleanSync, createInvite, crewIdOf, crewOf, deleteActivity, feed, joinCrew, kick, leaveCrew, normalizeCode, putActivity, putScore, scores, setCrewProgram, setSync, setWeeklyGoal, type ProCheck } from "./partners.ts";
import { answerDuel, cleanupCommunity3, compare, createOwn, deleteOwn, duels, duelSetting, joinOwn, ownChallenges, putDuelProgress, putMuscles, putOwnProgress, setDuelSetting, startDuel } from "./community3.ts";
import { activity, board, challenges, cleanQuery, joinChallenge, putProgress, putStats, searchPeople, searchRoutines, suggestions, type BoardKind, type Scope } from "./community.ts";
import { addComment, deleteComment, listComments, mute, mutedList, react, setPostComments } from "./community2.ts";
import { block, blockedList, cleanShare, createPost, createShare, deletePost, deleteProfile, feedPosts, follow, getProfile, getShare, like, moderate, openReports, report, setProfile, setTopLifts, userPage } from "./social.ts";
import { cleanupTelemetry, crash, crashDetail, forget, ping, stats, statsPage, type AdminExtra } from "./telemetry.ts";
import { announce, makeOfficial, officialId, pin, removeOfficial, sequence, skipTip, tipsView, weekKey } from "./official.ts";
import { pushSender, savePushToken, deletePushToken, type PushSender } from "./push.ts";
import { answer, askToJoin, cleanupFriends, endOrLeave, friendsPage, mayConnect, notifyStart, sessionFor, setClose, setSettings, startLive } from "./friends.ts";
import { addRewardCodes, claim, finishWorkout, founderSpots, inviteInfo, inviteStats, rewardCode, startWorkout } from "./invites.ts";
import { TIPS_EN } from "./tips.ts";
import { appleKeys, googleKeys, TokenError, verifyAppleIdToken, verifyGoogleIdToken, type KeySource } from "./google.ts";

export interface Env {
  DB: D1Database;
  GOOGLE_CLIENT_ID: string;
  APPLE_BUNDLE_ID: string;
  LIVE: DurableObjectNamespace;
  PLAY_PACKAGE: string;
  /** Google service-account JSON key (Worker secret). Pro checks are off until it's set. */
  PLAY_SERVICE_ACCOUNT?: string;
  /** Per IP: everything under /v1 (protects the database from floods). */
  RL_API?: Limiter;
  /** Per IP: sign-in. */
  RL_AUTH?: Limiter;
  /** Per account: invite codes, purchases and uploads. */
  RL_SENSITIVE?: Limiter;
  /** Per account: search, suggestions, boards (typing searches, so a higher limit). */
  RL_SEARCH?: Limiter;
  /** 32+ random characters (Worker secret): encrypts gym names at rest. Gym features are off until it's set. */
  DATA_KEY?: string;
  /** Key for the private numbers page (Worker secret). The page is off until it's set. */
  STATS_KEY?: string;
  /** Push notifications (Worker secrets; push is off until set): Firebase service-account JSON for Android, */
  FCM_SERVICE_ACCOUNT?: string;
  /** and an Apple .p8 key (PEM text), its key id and the team id for iPhone. APNS_HOST = "sandbox" for development builds. */
  APNS_KEY?: string;
  APNS_KEY_ID?: string;
  APNS_TEAM_ID?: string;
  APNS_HOST?: string;
}

export interface Deps {
  googleKeys: KeySource;
  appleKeys: KeySource;
  /** undefined = build from env; null = not configured. */
  play?: PlayApi | null;
  /** undefined = build from env; null = push off. */
  push?: PushSender | null;
  /** Runs work after the response (notifications). Without it, the work is awaited. */
  waitUntil?: (p: Promise<unknown>) => void;
}

const VERSION = "0.8.0";
const JOIN_URL = "https://ironcue.app/join/?c=";
const LIVE_HOURS = 6;
const MAX_BODY = 16 * 1024;

const SECURITY_HEADERS: Record<string, string> = {
  "content-type": "application/json; charset=utf-8",
  "cache-control": "no-store",
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
  "strict-transport-security": "max-age=31536000; includeSubDomains",
  "content-security-policy": "default-src 'none'; frame-ancestors 'none'",
};

export function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: SECURITY_HEADERS });
}

const err = (code: string, status: number) => json({ error: code }, status);

async function readJson(request: Request): Promise<Record<string, unknown> | null> {
  if (!(request.headers.get("content-type") ?? "").toLowerCase().startsWith("application/json")) return null;
  const text = await request.text();
  if (text.length > MAX_BODY) return null;
  try {
    const v = JSON.parse(text);
    return v && typeof v === "object" && !Array.isArray(v) ? v : null;
  } catch {
    return null;
  }
}

const publicUser = (u: User) => ({
  id: u.id, name: u.display_name, email: u.email, createdAt: u.created_at,
  termsVersion: u.terms_version, termsAcceptedAt: u.terms_accepted_at,
});

export async function handle(request: Request, env: Env, deps: Partial<Deps> = {}): Promise<Response> {
  const keys = deps.googleKeys ?? googleKeys;
  const apple = deps.appleKeys ?? appleKeys;
  const play = deps.play !== undefined ? deps.play : googlePlay(env.PLAY_PACKAGE, env.PLAY_SERVICE_ACCOUNT);
  const url = new URL(request.url);
  const route = `${request.method} ${url.pathname}`;
  const ip = request.headers.get("cf-connecting-ip") ?? "local";

  if (url.pathname.startsWith("/v1/")) {
    if (!(await within(env.RL_API, ip))) return tooMany();
    if (url.pathname.startsWith("/v1/auth/") && request.method === "POST" && !(await within(env.RL_AUTH, ip))) return tooMany();
  }

  const live = /^\/v1\/live\/([0-9a-f-]{36})\/(ws|end)$/.exec(url.pathname);
  if (live) return liveRoute(request, env, live[1], live[2] as "ws" | "end");

  // ---- training now with friends: a session you may ask to join (paths with ids)
  const realPush = deps.push !== undefined ? deps.push : pushSender(env);
  const later = (p: Promise<unknown>) => {
    const safe = p.catch((e) => console.error("push", e instanceof Error ? e.message : String(e)));
    if (deps.waitUntil) deps.waitUntil(safe);
    return safe;
  };
  // Notifications go out after the response.
  const push: PushSender | null = realPush && deps.waitUntil
    ? (t, m) => {
      later(realPush(t, m).then(async (r) => {
        if (r === "gone") await env.DB.prepare("DELETE FROM push_tokens WHERE token = ?").bind(t.token).run();
      }));
      return Promise.resolve("ok");
    }
    : realPush;
  const friendLive = /^\/v1\/friends\/live\/([0-9a-f-]{36})(?:\/(join|answer|end))?$/.exec(url.pathname);
  if (friendLive) {
    const auth = await authenticate(env, request);
    if (!auth) return err("unauthorized", 401);
    const [, id, action] = friendLive;
    if (!action && request.method === "GET") {
      const v = await sessionFor(env, auth.user.id, id);
      return v ? json(v) : err("not_found", 404);
    }
    if (request.method !== "POST") return err("not_found", 404);
    if (!(await within(env.RL_SENSITIVE, `fl:${auth.user.id}`))) return tooMany();
    if (action === "join") {
      const r = await askToJoin(env, auth.user.id, auth.user.display_name, id, push);
      return r.ok ? json({ status: r.status }) : err(r.error, r.error === "not_found" ? 404 : 409);
    }
    if (action === "answer") {
      const body = await readJson(request);
      const ok = await answer(env, auth.user.id, auth.user.display_name, id, body?.userId, body?.accept, push, Date.now(), body?.undo);
      return ok ? json((await sessionFor(env, auth.user.id, id)) ?? { ok: true }) : err("not_found", 404);
    }
    if (action === "end") {
      const r = await endOrLeave(env, auth.user.id, id);
      if (r === "ended") {
        try {
          await env.LIVE.get(env.LIVE.idFromName(id)).fetch(new Request(`https://live/${id}/end`, { method: "POST" }));
        } catch {
          /* closes on its own timer anyway */
        }
      }
      return r === "not_found" ? err("not_found", 404) : json({ ok: true, ended: r === "ended" });
    }
    return err("not_found", 404);
  }
  const isPro: ProCheck = async (userId) => (await proStatus(env, play, userId)).pro;
  const kickPath = /^\/v1\/crew\/members\/([0-9a-f-]{36})$/.exec(url.pathname);
  if (kickPath && request.method === "DELETE") {
    const auth = await authenticate(env, request);
    if (!auth) return err("unauthorized", 401);
    const r = await kick(env, auth.user.id, kickPath[1]);
    return r === "ok" ? json({ crew: await crewOf(env, auth.user.id, isPro) }) : err(r, r === "not_owner" ? 403 : 404);
  }
  const activityPath = /^\/v1\/activity\/(\d{13})$/.exec(url.pathname);
  if (activityPath && request.method === "DELETE") {
    const auth = await authenticate(env, request);
    if (!auth) return err("unauthorized", 401);
    await deleteActivity(env, auth.user.id, activityPath[1]);
    return json({ ok: true });
  }

  // ---- private numbers and moderation page, at a secret address: /a/<token>[/json|/crash|/moderate]
  // token = base64url(HMAC-SHA-256(STATS_KEY, "ironcue-admin-v1")): 256 bits, can't be guessed or listed, and the key
  // itself never appears in a URL. Any wrong address gets the same 404 as every unknown path.
  const adminPath = /^\/a\/([A-Za-z0-9_-]{43})(\/json|\/crash|\/moderate|\/official|\/codes)?$/.exec(url.pathname);
  if (url.pathname.startsWith("/a/")) {
    if (!(await within(env.RL_AUTH, `admin:${ip}`))) return tooMany();
    const expected = await adminToken(env.STATS_KEY);
    if (!adminPath || !expected || !(await sameSecret(adminPath[1], expected))) return err("not_found", 404);
    return adminRoute(request, env, url, `/a/${expected}`, adminPath[2] ?? "");
  }

  // ---- social and share links (paths with ids)
  const sharePath = /^\/v1\/share\/([A-Z2-9]{8})$/.exec(url.pathname);
  if (sharePath && request.method === "GET") {
    const s = await getShare(env, sharePath[1]);
    const r = s ? json(s) : err("not_found", 404);
    // The ironcue.app/r page reads it from the browser.
    r.headers.set("access-control-allow-origin", "https://ironcue.app");
    return r;
  }
  // ---- Community 3: duels, own challenges, compare, who-can-duel
  const c3 = /^\/v1\/social\/(?:(duels)(?:\/([0-9a-f-]{36})\/(accept|decline|cancel))?|(own-challenges)(?:\/([0-9a-f-]{36})(?:\/(join|leave))?)?|compare\/([a-z0-9_.]{3,20})|(duel-setting))$/.exec(url.pathname);
  if (c3) {
    const auth = await authenticate(env, request);
    if (!auth) return err("unauthorized", 401);
    const [, duelsSeg, duelId, duelAction, ownSeg, ownId, ownAction, compareUser, settingSeg] = c3;
    const me = auth.user.id;
    const m = request.method;
    if (!(await within(env.RL_API, `c3:${me}`))) return tooMany();
    if (duelsSeg && !duelId && m === "GET") return json({ duels: await duels(env, me), setting: await duelSetting(env, me) });
    if (duelsSeg && !duelId && m === "POST") {
      if (!(await within(env.RL_SENSITIVE, `duel:${me}`))) return tooMany();
      const body = await readJson(request);
      if (!body) return err("bad_request", 400);
      const r = await startDuel(env, me, body);
      if (r.ok) return json({ id: r.id });
      return err(r.error, r.error === "not_found" ? 404 : r.error === "too_many" ? 429 : r.error === "exists" ? 409 : 400);
    }
    if (duelId && m === "POST") {
      if (!(await within(env.RL_SENSITIVE, `duel:${me}`))) return tooMany();
      return (await answerDuel(env, me, duelId, duelAction)) ? json({ duels: await duels(env, me) }) : err("not_found", 404);
    }
    if (ownSeg && !ownId && m === "GET") return json({ challenges: await ownChallenges(env, me) });
    if (ownSeg && !ownId && m === "POST") {
      if (!(await within(env.RL_SENSITIVE, `own:${me}`))) return tooMany();
      const body = await readJson(request);
      if (!body) return err("bad_request", 400);
      const r = await createOwn(env, me, body);
      if (r.ok) return json({ id: r.id });
      return err(r.error, r.error === "no_profile" ? 403 : r.error === "too_many" ? 429 : 400);
    }
    if (ownId && ownAction && m === "POST") {
      if (!(await within(env.RL_SENSITIVE, `own:${me}`))) return tooMany();
      return (await joinOwn(env, me, ownId, ownAction === "join")) ? json({ challenges: await ownChallenges(env, me) }) : err("not_found", 404);
    }
    if (ownId && !ownAction && m === "DELETE") return (await deleteOwn(env, me, ownId)) ? json({ ok: true }) : err("not_found", 404);
    if (compareUser && m === "GET") {
      if (!(await within(env.RL_SEARCH, `compare:${me}`))) return tooMany();
      const r = await compare(env, me, compareUser);
      return r ? json(r) : err("not_found", 404);
    }
    if (settingSeg && m === "PUT") {
      const body = await readJson(request);
      return body && (await setDuelSetting(env, me, body.mode)) ? json({ ok: true }) : err("bad_request", 400);
    }
    return err("not_found", 404);
  }

  // ---- Community 2.0: reactions, comments, post settings
  const c2 = /^\/v1\/social\/(?:posts\/([0-9a-f-]{36})\/(reactions\/(strong|fire|clap)|comments|settings)|comments\/([0-9a-f-]{36}))$/.exec(url.pathname);
  if (c2) {
    const auth = await authenticate(env, request);
    if (!auth) return err("unauthorized", 401);
    const [, postId, sub, emoji, commentId] = c2;
    const me = auth.user.id;
    if (!(await within(env.RL_API, `c2:${me}`))) return tooMany();
    if (emoji && (request.method === "PUT" || request.method === "DELETE")) {
      if (!(await within(env.RL_API, `react:${me}`))) return tooMany();
      return (await react(env, me, postId, emoji, request.method === "PUT")) ? json({ ok: true }) : err("not_found", 404);
    }
    if (sub === "comments" && request.method === "GET") {
      if (!(await within(env.RL_SEARCH, `comments:${me}`))) return tooMany();
      const list = await listComments(env, me, postId);
      return list ? json({ comments: list }) : err("not_found", 404);
    }
    if (sub === "comments" && request.method === "POST") {
      if (!(await within(env.RL_SENSITIVE, `comment:${me}`))) return tooMany();
      const body = await readJson(request);
      if (!body) return err("bad_request", 400);
      const r = await addComment(env, me, postId, body);
      if (r.ok) return json({ id: r.id });
      return err(r.error, r.error === "not_found" ? 404 : r.error === "closed" || r.error === "no_profile" ? 403 : r.error === "too_many" ? 429 : 400);
    }
    if (sub === "settings" && request.method === "PUT") {
      const body = await readJson(request);
      if (!body) return err("bad_request", 400);
      return (await setPostComments(env, me, postId, body.comments)) ? json({ ok: true }) : err("not_found", 404);
    }
    if (commentId && request.method === "DELETE") {
      return (await deleteComment(env, me, commentId)) ? json({ ok: true }) : err("not_found", 404);
    }
    return err("not_found", 404);
  }

  const socialPath = /^\/v1\/social\/(posts|users|likes)\/([A-Za-z0-9_.-]{3,40})$/.exec(url.pathname);
  if (socialPath) {
    const auth = await authenticate(env, request);
    if (!auth) return err("unauthorized", 401);
    const [, kind, id] = socialPath;
    if (kind === "posts" && request.method === "DELETE") {
      await deletePost(env, auth.user.id, id);
      return json({ ok: true });
    }
    if (kind === "users" && request.method === "GET") {
      if (!(await within(env.RL_SEARCH, `user:${auth.user.id}`))) return tooMany();
      const page = await userPage(env, auth.user.id, id, url.searchParams.get("v") === "2");
      return page ? json(page) : err("not_found", 404);
    }
    if (kind === "likes" && (request.method === "PUT" || request.method === "DELETE")) {
      return (await like(env, auth.user.id, id, request.method === "PUT")) ? json({ ok: true }) : err("not_found", 404);
    }
  }

  switch (route) {
    case "GET /":
      return json({ service: "ironcue-api", version: VERSION });

    case "GET /health": {
      const row = await env.DB.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table' AND name = 'users'").first<{ n: number }>();
      return json({ ok: row?.n === 1, service: "ironcue-api", version: VERSION });
    }

    // Sign in (or create an account) with a Google ID token from the app.
    case "POST /v1/auth/google": {
      const body = await readJson(request);
      if (!body || typeof body.idToken !== "string") return err("bad_request", 400);
      let id;
      try {
        id = await verifyGoogleIdToken(body.idToken, env.GOOGLE_CLIENT_ID, keys);
      } catch (e) {
        if (e instanceof TokenError) return err("invalid_token", 401);
        throw e;
      }
      const device = typeof body.device === "string" ? body.device : "";
      const { user, created } = await upsertUser(env, "google", id.sub, id.email, id.name);
      const session = await createSession(env, user.id, device);
      return json({ token: session.token, expiresAt: session.expiresAt, created, user: publicUser(user) });
    }

    // Sign in with Apple (iPhone). The name is sent by the app (Apple only shares it on the first sign-in).
    case "POST /v1/auth/apple": {
      const body = await readJson(request);
      if (!body || typeof body.idToken !== "string") return err("bad_request", 400);
      let id;
      try {
        id = await verifyAppleIdToken(body.idToken, env.APPLE_BUNDLE_ID, apple);
      } catch (e) {
        if (e instanceof TokenError) return err("invalid_token", 401);
        throw e;
      }
      const name = typeof body.name === "string" ? body.name.trim().slice(0, 80) : "";
      const device = typeof body.device === "string" ? body.device : "";
      const { user, created } = await upsertUser(env, "apple", id.sub, id.email, name);
      if (!created && name && !user.display_name) {
        await env.DB.prepare("UPDATE users SET display_name = ? WHERE id = ?").bind(name, user.id).run();
        user.display_name = name;
      }
      const session = await createSession(env, user.id, device);
      return json({ token: session.token, expiresAt: session.expiresAt, created, user: publicUser(user) });
    }

    case "GET /v1/me": {
      const auth = await authenticate(env, request);
      return auth ? json({ user: publicUser(auth.user) }) : err("unauthorized", 401);
    }

    // Records that this account accepted a version of the terms (e.g. "2026-12-05"). The time is the server's.
    case "PUT /v1/me/terms": {
      const auth = await authenticate(env, request);
      if (!auth) return err("unauthorized", 401);
      const body = await readJson(request);
      const version = body?.version;
      if (typeof version !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(version)) return err("bad_request", 400);
      const at = Date.now();
      await env.DB.prepare("UPDATE users SET terms_version = ?, terms_accepted_at = ? WHERE id = ?").bind(version, at, auth.user.id).run();
      return json({ user: publicUser({ ...auth.user, terms_version: version, terms_accepted_at: at }) });
    }

    case "POST /v1/auth/signout": {
      const auth = await authenticate(env, request);
      if (!auth) return err("unauthorized", 401);
      await deleteSession(env, auth.tokenHash);
      return json({ ok: true });
    }

    // Backup: metadata only (cheap check for "is there something newer?").
    case "GET /v1/backup/meta": {
      const auth = await authenticate(env, request);
      if (!auth) return err("unauthorized", 401);
      const meta = await backupMeta(env, auth.user.id);
      return json({ backup: meta });
    }

    case "GET /v1/backup": {
      const auth = await authenticate(env, request);
      if (!auth) return err("unauthorized", 401);
      const b = await backupData(env, auth.user.id);
      if (!b) return err("no_backup", 404);
      return new Response(b.data, {
        headers: { ...SECURITY_HEADERS, "content-type": "application/gzip", "x-backup-version": String(b.version) },
      });
    }

    // Upload: body is the gzip backup; header "x-backup-base" = the version it replaces (0 for the first).
    case "PUT /v1/backup": {
      const auth = await authenticate(env, request);
      if (!auth) return err("unauthorized", 401);
      if (!(await within(env.RL_SENSITIVE, `backup:${auth.user.id}`))) return tooMany();
      const base = Number(request.headers.get("x-backup-base"));
      if (!Number.isInteger(base) || base < 0) return err("bad_request", 400);
      const declared = Number(request.headers.get("content-length") ?? "0");
      if (declared > MAX_BACKUP_BYTES) return err("too_large", 413);
      const data = await request.arrayBuffer();
      if (data.byteLength > MAX_BACKUP_BYTES) return err("too_large", 413);
      const head = new Uint8Array(data, 0, Math.min(2, data.byteLength));
      if (data.byteLength < 20 || head[0] !== 0x1f || head[1] !== 0x8b) return err("bad_request", 400);
      const platform = (request.headers.get("x-platform") ?? "").slice(0, 10);
      const device = (request.headers.get("x-device") ?? "").slice(0, 60);
      const r = await putBackup(env, auth.user.id, base, data, platform, device);
      return r.ok ? json({ version: r.version }) : json({ error: "conflict", version: r.current }, 409);
    }

    // ---- crew (training partners: 2 people, or up to 6 when the owner has Pro)
    case "GET /v1/crew": {
      const auth = await authenticate(env, request);
      if (!auth) return err("unauthorized", 401);
      const crew = await crewOf(env, auth.user.id, isPro);
      return json({ crew: crew && crew.members.length > 1 ? crew : null, pending: crew && crew.members.length <= 1 ? crew.id : null });
    }

    // Get (or make) the crew's invite. Starts a crew if you don't have one.
    case "POST /v1/crew/invite": {
      const auth = await authenticate(env, request);
      if (!auth) return err("unauthorized", 401);
      if (!(await within(env.RL_SENSITIVE, `invite:${auth.user.id}`))) return tooMany();
      const body = await readJson(request);
      const r = await createInvite(env, auth.user.id, isPro, body?.fresh === true);
      if (!r.ok) return err(r.error, 409);
      return json({ code: r.code, expiresAt: r.expiresAt, url: JOIN_URL + r.code, maxMembers: r.crew.maxMembers, members: r.crew.members.length });
    }

    case "POST /v1/crew/join": {
      const auth = await authenticate(env, request);
      if (!auth) return err("unauthorized", 401);
      if (!(await within(env.RL_SENSITIVE, `code:${auth.user.id}`))) return tooMany();
      const body = await readJson(request);
      const code = normalizeCode(body?.code);
      if (!code) return err("invalid_code", 400);
      const r = await joinCrew(env, auth.user.id, code, isPro);
      return r.ok ? json({ crew: r.crew }) : err(r.error, r.error === "invalid_code" || r.error === "own_crew" ? 400 : 409);
    }

    case "POST /v1/crew/leave": {
      const auth = await authenticate(env, request);
      if (!auth) return err("unauthorized", 401);
      return (await leaveCrew(env, auth.user.id)) ? json({ ok: true }) : err("not_found", 404);
    }

    case "PUT /v1/crew/goal": {
      const auth = await authenticate(env, request);
      if (!auth) return err("unauthorized", 401);
      const body = await readJson(request);
      const g = body?.weeklyGoal;
      if (typeof g !== "number" || !Number.isInteger(g) || g < 1 || g > 42) return err("bad_request", 400);
      if (!(await inCrew(env, auth.user.id))) return err("not_found", 404);
      return (await setWeeklyGoal(env, auth.user.id, g)) ? json({ ok: true, weeklyGoal: g }) : err("not_found", 404);
    }

    case "PUT /v1/crew/sync": {
      const auth = await authenticate(env, request);
      if (!auth) return err("unauthorized", 401);
      const body = await readJson(request);
      const sync = body ? cleanSync(body) : undefined;
      if (sync === undefined) return err("bad_request", 400);
      if (!(await inCrew(env, auth.user.id))) return err("not_found", 404);
      return (await setSync(env, auth.user.id, sync)) ? json({ ok: true, sync }) : err("not_found", 404);
    }

    case "PUT /v1/crew/program": {
      const auth = await authenticate(env, request);
      if (!auth) return err("unauthorized", 401);
      const body = await readJson(request);
      const p = body ? cleanCrewProgram(body) : undefined;
      if (p === undefined) return err("bad_request", 400);
      if (!(await inCrew(env, auth.user.id))) return err("not_found", 404);
      const r = await setCrewProgram(env, auth.user.id, p);
      return r === false ? err("not_found", 404) : json({ ok: true, program: r });
    }

    // Finished-workout summaries shared with partners.
    case "PUT /v1/activity": {
      const auth = await authenticate(env, request);
      if (!auth) return err("unauthorized", 401);
      if (!(await within(env.RL_SENSITIVE, `activity:${auth.user.id}`))) return tooMany();
      const body = await readJson(request);
      const summary = body && cleanSummary(body);
      if (!summary) return err("bad_request", 400);
      // Only kept while you're in a crew: nothing to show otherwise.
      if (!(await inCrew(env, auth.user.id))) return json({ ok: true, stored: false });
      await putActivity(env, auth.user.id, summary);
      return json({ ok: true, stored: true });
    }

    case "GET /v1/feed": {
      const auth = await authenticate(env, request);
      if (!auth) return err("unauthorized", 401);
      return json({ items: await feed(env, auth.user.id), scores: await scores(env, auth.user.id) });
    }

    // Fair fight: your own monthly improvement score (worked out on your phone from your full history).
    case "PUT /v1/scores": {
      const auth = await authenticate(env, request);
      if (!auth) return err("unauthorized", 401);
      if (!(await within(env.RL_SENSITIVE, `score:${auth.user.id}`))) return tooMany();
      const body = await readJson(request);
      const s = body && cleanScore(body);
      if (!s) return err("bad_request", 400);
      if (!(await inCrew(env, auth.user.id))) return json({ ok: true, stored: false });
      await putScore(env, auth.user.id, s);
      return json({ ok: true, stored: true });
    }

    // ---- train together (live)
    case "POST /v1/live": {
      const auth = await authenticate(env, request);
      if (!auth) return err("unauthorized", 401);
      if (!(await within(env.RL_SENSITIVE, `live:${auth.user.id}`))) return tooMany();
      const crewId = await crewIdOf(env, auth.user.id);
      if (!crewId || !(await inCrew(env, auth.user.id))) return err("no_partner", 409);
      const body = await readJson(request);
      const plan = Array.isArray(body?.plan) ? body!.plan.slice(0, 20) : [];
      const cleanPlan = plan
        .filter((p): p is Record<string, unknown> => !!p && typeof p === "object" && typeof p.exercise === "string")
        .map((p) => ({ exercise: (p.exercise as string).slice(0, 60), sets: typeof p.sets === "number" ? Math.min(20, Math.max(1, Math.round(p.sets))) : 3 }));
      const title = typeof body?.title === "string" ? body.title.slice(0, 80) : "";
      const id = crypto.randomUUID();
      const now = Date.now();
      await env.DB.batch([
        env.DB.prepare("UPDATE crew_live SET ended_at = ? WHERE crew_id = ? AND ended_at IS NULL").bind(now, crewId),
        env.DB.prepare("INSERT INTO crew_live (id, crew_id, host_id, title, plan, created_at) VALUES (?, ?, ?, ?, ?, ?)")
          .bind(id, crewId, auth.user.id, title, JSON.stringify(cleanPlan), now),
      ]);
      return json({ session: { id, hostId: auth.user.id, hostName: auth.user.display_name, title, plan: cleanPlan, createdAt: now } });
    }

    case "GET /v1/live/current": {
      const auth = await authenticate(env, request);
      if (!auth) return err("unauthorized", 401);
      const row = await env.DB.prepare(
        `SELECT l.id, l.host_id, u.display_name AS host_name, l.title, l.plan, l.created_at
           FROM crew_live l JOIN crew_members m ON m.crew_id = l.crew_id AND m.user_id = ?1 JOIN users u ON u.id = l.host_id
          WHERE l.ended_at IS NULL AND l.created_at > ?2
          ORDER BY l.created_at DESC LIMIT 1`,
      )
        .bind(auth.user.id, Date.now() - LIVE_HOURS * 3_600_000)
        .first<{ id: string; host_id: string; host_name: string; title: string; plan: string; created_at: number }>();
      return json({
        session: row
          ? { id: row.id, hostId: row.host_id, hostName: row.host_name, title: row.title, plan: JSON.parse(row.plan), createdAt: row.created_at }
          : null,
      });
    }

    // ---- Pro (checked with the store by the server)
    case "GET /v1/pro": {
      const auth = await authenticate(env, request);
      if (!auth) return err("unauthorized", 401);
      return json(await proStatus(env, play, auth.user.id));
    }

    // The app sends its Google Play purchase token after buying or restoring.
    case "POST /v1/pro/google": {
      const auth = await authenticate(env, request);
      if (!auth) return err("unauthorized", 401);
      if (!(await within(env.RL_SENSITIVE, `pro:${auth.user.id}`))) return tooMany();
      const body = await readJson(request);
      const token = body?.purchaseToken;
      if (typeof token !== "string" || token.length < 10 || token.length > 4096 || !/^[\x21-\x7e]+$/.test(token)) return err("bad_request", 400);
      if (!play) return err("not_configured", 503);
      let r;
      try {
        const product = typeof body?.productId === "string" ? body.productId : undefined;
        r = await linkGooglePurchase(env, play, auth.user.id, token, product);
      } catch (e) {
        console.error("play check failed", e instanceof Error ? e.message : String(e));
        return err("store_unreachable", 502);
      }
      return r.ok ? json(r.status) : err(r.error, r.status);
    }

    // Required by Google Play and the App Store: delete the account and all its data.
    case "DELETE /v1/account": {
      const auth = await authenticate(env, request);
      if (!auth) return err("unauthorized", 401);
      await deleteAccount(env, auth.user.id);
      return json({ ok: true, deleted: true });
    }

    // ---- public profile and feed (opt-in)
    case "GET /v1/social/profile": {
      const auth = await authenticate(env, request);
      if (!auth) return err("unauthorized", 401);
      return json({ profile: await getProfile(env, auth.user.id), blocked: await blockedList(env, auth.user.id) });
    }
    case "PUT /v1/social/profile": {
      const auth = await authenticate(env, request);
      if (!auth) return err("unauthorized", 401);
      if (!(await within(env.RL_SENSITIVE, `profile:${auth.user.id}`))) return tooMany();
      const body = await readJson(request);
      if (!body) return err("bad_request", 400);
      const r = await setProfile(env, auth.user.id, body);
      return r.ok ? json({ profile: r.profile }) : err(r.error, r.error === "username_taken" ? 409 : r.error === "gym_unavailable" ? 503 : 400);
    }
    case "PUT /v1/social/top-lifts": {
      const auth = await authenticate(env, request);
      if (!auth) return err("unauthorized", 401);
      if (!(await within(env.RL_SENSITIVE, `toplifts:${auth.user.id}`))) return tooMany();
      const body = await readJson(request);
      if (!body) return err("bad_request", 400);
      return (await setTopLifts(env, auth.user.id, body)) ? json({ ok: true }) : err("bad_request", 400);
    }
    case "POST /v1/social/mute":
    case "POST /v1/social/unmute": {
      const auth = await authenticate(env, request);
      if (!auth) return err("unauthorized", 401);
      const body = await readJson(request);
      if (!body) return err("bad_request", 400);
      return (await mute(env, auth.user.id, body.username, route === "POST /v1/social/mute")) ? json({ ok: true }) : err("bad_request", 400);
    }
    case "GET /v1/social/muted": {
      const auth = await authenticate(env, request);
      if (!auth) return err("unauthorized", 401);
      return json({ muted: await mutedList(env, auth.user.id) });
    }
    case "DELETE /v1/social/profile": {
      const auth = await authenticate(env, request);
      if (!auth) return err("unauthorized", 401);
      await deleteProfile(env, auth.user.id);
      return json({ ok: true });
    }
    case "POST /v1/social/posts": {
      const auth = await authenticate(env, request);
      if (!auth) return err("unauthorized", 401);
      if (!(await within(env.RL_SENSITIVE, `post:${auth.user.id}`))) return tooMany();
      const body = await readJson(request);
      if (!body) return err("bad_request", 400);
      const r = await createPost(env, auth.user.id, body);
      return r.ok ? json({ id: r.id }) : err(r.error, r.error === "no_profile" ? 403 : 400);
    }
    case "GET /v1/social/feed": {
      const auth = await authenticate(env, request);
      if (!auth) return err("unauthorized", 401);
      const kind = url.searchParams.get("kind") === "discover" ? "discover" : "following";
      const before = Number(url.searchParams.get("before"));
      // v=2: the app shows official text and tip posts (older apps only get workouts).
      const allKinds = url.searchParams.get("v") === "2";
      return json({ posts: await feedPosts(env, auth.user.id, kind, Number.isFinite(before) && before > 0 ? before : null, allKinds) });
    }
    case "POST /v1/social/follow":
    case "POST /v1/social/unfollow":
    case "POST /v1/social/block":
    case "POST /v1/social/unblock": {
      const auth = await authenticate(env, request);
      if (!auth) return err("unauthorized", 401);
      if (!(await within(env.RL_SEARCH, `follow:${auth.user.id}`))) return tooMany();
      const body = await readJson(request);
      const on = route.endsWith("/follow") || route.endsWith("/block");
      const ok = route.includes("block") ? await block(env, auth.user.id, body?.username, on) : await follow(env, auth.user.id, body?.username, on);
      return ok ? json({ ok: true }) : err("not_found", 404);
    }
    // ---- community: search, suggestions, boards, challenges
    case "GET /v1/social/search": {
      const auth = await authenticate(env, request);
      if (!auth) return err("unauthorized", 401);
      if (!(await within(env.RL_SEARCH, `search:${auth.user.id}`))) return tooMany();
      const q = cleanQuery(url.searchParams.get("q"));
      if (!q) return json({ people: [], routines: [] });
      const kind = url.searchParams.get("kind");
      if (kind === "routines") return json({ people: [], routines: await searchRoutines(env, auth.user.id, q) });
      return json({ people: await searchPeople(env, auth.user.id, q), routines: [] });
    }
    case "GET /v1/social/suggestions": {
      const auth = await authenticate(env, request);
      if (!auth) return err("unauthorized", 401);
      if (!(await within(env.RL_SEARCH, `suggest:${auth.user.id}`))) return tooMany();
      return json({ people: await suggestions(env, auth.user.id) });
    }
    case "GET /v1/social/boards": {
      const auth = await authenticate(env, request);
      if (!auth) return err("unauthorized", 401);
      if (!(await within(env.RL_SEARCH, `boards:${auth.user.id}`))) return tooMany();
      const kind: BoardKind = url.searchParams.get("kind") === "improvers" ? "improvers" : "consistent";
      const sc = url.searchParams.get("scope");
      const scope: Scope = sc === "following" || sc === "gym" || sc === "level" ? sc : "everyone";
      return json(await board(env, auth.user.id, kind, scope));
    }
    case "GET /v1/social/activity": {
      const auth = await authenticate(env, request);
      if (!auth) return err("unauthorized", 401);
      if (!(await within(env.RL_SEARCH, `activity:${auth.user.id}`))) return tooMany();
      const since = Number(url.searchParams.get("since"));
      return json({ items: await activity(env, auth.user.id, Number.isFinite(since) && since > 0 ? since : null), now: Date.now() });
    }
    case "PUT /v1/social/stats": {
      const auth = await authenticate(env, request);
      if (!auth) return err("unauthorized", 401);
      if (!(await within(env.RL_SENSITIVE, `stats:${auth.user.id}`))) return tooMany();
      const body = await readJson(request);
      if (!body) return err("bad_request", 400);
      await putProgress(env, auth.user.id, body.challenges);
      await putDuelProgress(env, auth.user.id, body.duels);
      await putOwnProgress(env, auth.user.id, body.own);
      if (body.stats === undefined) return json({ ok: true, stats: false });
      const st = body.stats && typeof body.stats === "object" && !Array.isArray(body.stats) ? (body.stats as Record<string, unknown>) : null;
      if (!st) return err("bad_request", 400);
      const r = await putStats(env, auth.user.id, auth.user.created_at, st);
      if (r.ok) await putMuscles(env, auth.user.id, st.musclesWeek);
      if (!r.ok && r.error === "bad_request") return err("bad_request", 400);
      return json({ ok: true, stats: r.ok });
    }
    case "GET /v1/social/challenges": {
      const auth = await authenticate(env, request);
      if (!auth) return err("unauthorized", 401);
      return json(await challenges(env, auth.user.id));
    }
    case "POST /v1/social/challenges/join":
    case "POST /v1/social/challenges/leave": {
      const auth = await authenticate(env, request);
      if (!auth) return err("unauthorized", 401);
      if (!(await within(env.RL_SENSITIVE, `challenge:${auth.user.id}`))) return tooMany();
      const body = await readJson(request);
      if (!body || !(await joinChallenge(env, auth.user.id, body.id, route.endsWith("/join")))) return err("bad_request", 400);
      return json(await challenges(env, auth.user.id));
    }

    case "POST /v1/social/report": {
      const auth = await authenticate(env, request);
      if (!auth) return err("unauthorized", 401);
      if (!(await within(env.RL_SENSITIVE, `report:${auth.user.id}`))) return tooMany();
      const body = await readJson(request);
      return body && (await report(env, auth.user.id, body)) ? json({ ok: true }) : err("bad_request", 400);
    }

    // ---- the official account's own tools (only that account gets anything back)
    case "GET /v1/official": {
      const auth = await authenticate(env, request);
      if (!auth) return err("unauthorized", 401);
      const v = await tipsView(env, auth.user.id);
      return v ? json(v) : err("not_found", 404);
    }
    case "POST /v1/official/tips/skip": {
      const auth = await authenticate(env, request);
      if (!auth) return err("unauthorized", 401);
      const body = await readJson(request);
      if (!body || !(await skipTip(env, auth.user.id, body.tip, body.skip !== false))) return err("not_found", 404);
      return json((await tipsView(env, auth.user.id))!);
    }
    case "POST /v1/official/announce": {
      const auth = await authenticate(env, request);
      if (!auth) return err("unauthorized", 401);
      if (!(await within(env.RL_SENSITIVE, `post:${auth.user.id}`))) return tooMany();
      const body = await readJson(request);
      const r = await announce(env, auth.user.id, body?.text);
      return r.ok ? json({ id: r.id }) : err(r.error, r.error === "not_official" ? 404 : 400);
    }
    case "POST /v1/official/pin": {
      const auth = await authenticate(env, request);
      if (!auth) return err("unauthorized", 401);
      const body = await readJson(request);
      return body && (await pin(env, auth.user.id, body.postId ?? null)) ? json({ ok: true }) : err("not_found", 404);
    }

    // ---- training now with friends
    case "GET /v1/friends": {
      const auth = await authenticate(env, request);
      if (!auth) return err("unauthorized", 401);
      if (!(await within(env.RL_SEARCH, `friends:${auth.user.id}`))) return tooMany();
      return json(await friendsPage(env, auth.user.id));
    }
    case "PUT /v1/friends/settings": {
      const auth = await authenticate(env, request);
      if (!auth) return err("unauthorized", 401);
      const body = await readJson(request);
      return body && (await setSettings(env, auth.user.id, body)) ? json({ ok: true }) : err("bad_request", 400);
    }
    case "PUT /v1/friends/close": {
      const auth = await authenticate(env, request);
      if (!auth) return err("unauthorized", 401);
      const body = await readJson(request);
      return body && (await setClose(env, auth.user.id, body.userId, body.close)) ? json({ ok: true }) : err("bad_request", 400);
    }
    // A workout started: friends who may see you can ask to join (nothing is made when you're hidden).
    case "POST /v1/friends/live": {
      const auth = await authenticate(env, request);
      if (!auth) return err("unauthorized", 401);
      if (!(await within(env.RL_SENSITIVE, `fls:${auth.user.id}`))) return tooMany();
      const body = await readJson(request);
      const session = await startLive(env, auth.user.id, auth.user.display_name, body, null);
      if (session) {
        const p = later(notifyStart(env, auth.user.id, auth.user.display_name, session.id, realPush, Date.now()));
        if (!deps.waitUntil) await p;
      }
      return json({ session });
    }
    // This phone's push token (and time zone, for quiet hours).
    case "POST /v1/push/token": {
      const auth = await authenticate(env, request);
      if (!auth) return err("unauthorized", 401);
      if (!(await within(env.RL_SENSITIVE, `pt:${auth.user.id}`))) return tooMany();
      const body = await readJson(request);
      return body && (await savePushToken(env, auth.user.id, body.token, body.platform, body.tz)) ? json({ ok: true }) : err("bad_request", 400);
    }
    case "POST /v1/push/token/delete": {
      const auth = await authenticate(env, request);
      if (!auth) return err("unauthorized", 401);
      const body = await readJson(request);
      await deletePushToken(env, auth.user.id, body?.token);
      return json({ ok: true });
    }

    // ---- founding members: how many of the 100 spots are left (public, cached briefly)
    case "GET /v1/founders": {
      if (!(await within(env.RL_SENSITIVE, `founders:${ip}`))) return tooMany();
      return new Response(JSON.stringify(await founderSpots(env)), { status: 200, headers: { ...SECURITY_HEADERS, "cache-control": "public, max-age=60" } });
    }

    // ---- invite a friend (rewards: store codes)
    case "GET /v1/invite": {
      const auth = await authenticate(env, request);
      if (!auth) return err("unauthorized", 401);
      return json(await inviteInfo(env, auth.user.id));
    }
    case "POST /v1/invite/claim": {
      const auth = await authenticate(env, request);
      if (!auth) return err("unauthorized", 401);
      if (!(await within(env.RL_SENSITIVE, `code:${auth.user.id}`))) return tooMany();
      const body = await readJson(request);
      const r = await claim(env, auth.user.id, auth.user.created_at, body?.code);
      return r === "ok" ? json(await inviteInfo(env, auth.user.id)) : err(r, r === "invalid_code" ? 400 : r === "limit_reached" ? 429 : 409);
    }
    case "POST /v1/invite/start": {
      const auth = await authenticate(env, request);
      if (!auth) return err("unauthorized", 401);
      if (!(await within(env.RL_SENSITIVE, `iw:${auth.user.id}`))) return tooMany();
      const token = await startWorkout(env, auth.user.id);
      return token ? json({ token }) : json({ token: null });
    }
    case "POST /v1/invite/finish": {
      const auth = await authenticate(env, request);
      if (!auth) return err("unauthorized", 401);
      if (!(await within(env.RL_SENSITIVE, `iw:${auth.user.id}`))) return tooMany();
      const body = await readJson(request);
      const r = await finishWorkout(env, auth.user.id, body?.token, body?.sets);
      return r.ok ? json(r) : err(r.error, r.error === "bad_request" ? 400 : 404);
    }
    case "POST /v1/invite/reward": {
      const auth = await authenticate(env, request);
      if (!auth) return err("unauthorized", 401);
      if (!(await within(env.RL_SENSITIVE, `reward:${auth.user.id}`))) return tooMany();
      const body = await readJson(request);
      const r = await rewardCode(env, auth.user.id, body?.platform, body?.kind);
      return r.ok ? json(r) : err(r.error, r.error === "bad_request" ? 400 : r.error === "no_reward" ? 404 : 409);
    }

    // ---- share a routine or program: a short link anyone can open
    case "POST /v1/share": {
      const auth = await authenticate(env, request);
      if (!auth) return err("unauthorized", 401);
      if (!(await within(env.RL_SENSITIVE, `share:${auth.user.id}`))) return tooMany();
      const body = await readJson(request);
      const c = body && cleanShare(body.kind, body.data);
      if (!c) return err("bad_request", 400);
      const code = await createShare(env, auth.user.id, c.kind, c.data);
      return json({ code, url: `https://ironcue.app/r/?c=${code}` });
    }

    // Anonymous usage: "this install was used today" (+ workouts finished). No account, no IP stored.
    case "POST /v1/t/ping": {
      const body = await readJson(request);
      return body && (await ping(env, body)) ? json({ ok: true }) : err("bad_request", 400);
    }

    case "POST /v1/t/crash": {
      if (!(await within(env.RL_SENSITIVE, `crash:${ip}`))) return tooMany();
      const body = await readJson(request);
      return body && (await crash(env, body)) ? json({ ok: true }) : err("bad_request", 400);
    }

    // The app's "Share usage and crash reports" switch was turned off: delete what this install sent.
    case "POST /v1/t/forget": {
      const body = await readJson(request);
      if (!body || typeof body.install !== "string") return err("bad_request", 400);
      await forget(env, body.install);
      return json({ ok: true });
    }

  }
  return err("not_found", 404);
}

/** The secret page address for this key, or null when no key (24+ characters) is set. */
export async function adminToken(key: string | undefined): Promise<string | null> {
  if (!key || key.length < 24) return null;
  const k = await crypto.subtle.importKey("raw", new TextEncoder().encode(key), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = new Uint8Array(await crypto.subtle.sign("HMAC", k, new TextEncoder().encode("ironcue-admin-v1")));
  let b = "";
  for (const x of sig) b += String.fromCharCode(x);
  return btoa(b).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

const ADMIN_HEADERS = { "x-robots-tag": "noindex, nofollow", "cache-control": "no-store" };

async function adminRoute(request: Request, env: Env, url: URL, base: string, sub: string): Promise<Response> {
  if (sub === "/official" || sub === "/codes") {
    if (request.method !== "POST") return err("not_found", 404);
    const form = await request.formData().catch(() => null);
    let notice: string;
    if (sub === "/official") {
      const action = String(form?.get("action") ?? "");
      if (action === "make") {
        const r = await makeOfficial(env, String(form?.get("username") ?? ""));
        notice = { ok: "made", not_found: "notfound", already_one: "already", not_public: "notpublic" }[r];
      } else if (action === "remove") {
        notice = (await removeOfficial(env)) ? "removed" : "failed";
      } else notice = "failed";
    } else {
      const n = await addRewardCodes(env, String(form?.get("platform") ?? ""), String(form?.get("codes") ?? "").slice(0, 100_000), String(form?.get("kind") ?? "friend"));
      notice = `codes${n}`;
    }
    return new Response(null, { status: 303, headers: { ...ADMIN_HEADERS, location: `${base}?n=${encodeURIComponent(notice)}` } });
  }
  if (sub === "/moderate") {
    // A form POST from the page (never a GET link, so nothing changes by just opening a URL).
    if (request.method !== "POST") return err("not_found", 404);
    const form = await request.formData().catch(() => null);
    const action = String(form?.get("action") ?? "");
    const rid = Number(form?.get("report"));
    const ok = ["dismiss", "delete", "ban"].includes(action) && Number.isInteger(rid) && rid > 0 && (await moderate(env, action, rid));
    return new Response(null, { status: 303, headers: { ...ADMIN_HEADERS, location: `${base}${ok ? "" : "?failed=1"}` } });
  }
  if (request.method !== "GET") return err("not_found", 404);
  if (sub === "/crash") {
    const r = json({ reports: await crashDetail(env, url.searchParams.get("m") ?? "") });
    r.headers.set("x-robots-tag", "noindex, nofollow");
    return r;
  }
  const s = await stats(env);
  const reports = await openReports(env);
  if (sub === "/json") {
    const r = json({ ...s, reports });
    r.headers.set("x-robots-tag", "noindex, nofollow");
    return r;
  }
  return new Response(statsPage(s, reports, base, await adminExtra(env, url.searchParams.get("n"))), {
    headers: {
      ...SECURITY_HEADERS, ...ADMIN_HEADERS, "content-type": "text/html; charset=utf-8",
      "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'",
    },
  });
}

const NOTICES: Record<string, string> = {
  made: "Done: the profile is now the official @ironcue account.",
  notfound: "No public profile with that username.",
  already: "There is already an official account. Remove it first.",
  notpublic: "That profile isn't public yet. Turn on its public profile in the app first.",
  removed: "The official account is a normal profile again.",
  failed: "That didn't work. Try again.",
};

async function adminExtra(env: Env, n: string | null): Promise<AdminExtra> {
  const id = await officialId(env);
  const prof = id
    ? await env.DB.prepare("SELECT username, prev_username FROM profiles WHERE user_id = ?").bind(id).first<{ username: string; prev_username: string | null }>()
    : null;
  const last = await env.DB.prepare("SELECT tip_id FROM tip_weeks WHERE tip_id IS NOT NULL ORDER BY posted_at DESC LIMIT 1").first<{ tip_id: number }>();
  const skips = new Set((await env.DB.prepare("SELECT tip_id FROM tip_skips").all<{ tip_id: number }>()).results.map((r) => r.tip_id));
  const nextTip = sequence(last?.tip_id ?? 0, skips, 1)[0] ?? null;
  const week = await env.DB.prepare("SELECT slot_at, posted_at FROM tip_weeks WHERE week = ?").bind(weekKey(Date.now())).first<{ slot_at: number; posted_at: number | null }>();
  const codes = n?.startsWith("codes") ? `Added ${Number(n.slice(5)) || 0} new codes.` : undefined;
  return {
    official: prof ? { username: prof.username, previous: prof.prev_username } : null,
    tips: { nextTip, nextText: nextTip ? TIPS_EN[nextTip - 1] : null, nextAt: week && week.posted_at === null ? week.slot_at : null, lastPosted: last?.tip_id ?? null },
    invites: await inviteStats(env),
    notice: codes ?? (n ? NOTICES[n] : undefined),
  };
}

function tooMany(): Response {
  return new Response(JSON.stringify({ error: "rate_limited" }), { status: 429, headers: { ...SECURITY_HEADERS, "retry-after": "60" } });
}

/** Nightly: removes expired sign-ins, invite codes and old live sessions. */
export async function cleanup(env: Env, now = Date.now()): Promise<void> {
  await env.DB.batch([
    env.DB.prepare("DELETE FROM sessions WHERE expires_at < ?").bind(now),
    env.DB.prepare("DELETE FROM crew_invites WHERE expires_at < ?").bind(now),
    env.DB.prepare("DELETE FROM crew_live WHERE created_at < ?").bind(now - 2 * 86_400_000),
    // Invite workouts that were started but never finished.
    env.DB.prepare("DELETE FROM invite_workouts WHERE finished_at IS NULL AND started_at < ?").bind(now - 86_400_000),
    ...cleanupFriends(env, now),
    ...cleanupCommunity3(env, now),
  ]);
  await cleanupTelemetry(env);
  await purgeInactive(env, now);
}

export const INACTIVE_DAYS = 730;

/**
 * Deletes accounts not used for 2 years (as the privacy policy says), a few each night. Never an account with a
 * store subscription that is still active, nor the official account.
 */
export async function purgeInactive(env: Env, now = Date.now()): Promise<number> {
  const old = (await env.DB.prepare(
    `SELECT u.id FROM users u
      WHERE COALESCE(u.last_seen_at, u.created_at) < ?1
        AND NOT EXISTS (SELECT 1 FROM entitlements e WHERE e.user_id = u.id AND e.expires_at > ?2)
        AND NOT EXISTS (SELECT 1 FROM profiles p WHERE p.user_id = u.id AND p.official = 1)
      LIMIT 50`,
  ).bind(now - INACTIVE_DAYS * 86_400_000, now).all<{ id: string }>()).results;
  for (const u of old) await deleteAccount(env, u.id);
  return old.length;
}

/** Compares secrets without leaking how much matched (both hashed first, so lengths don't matter). */
async function sameSecret(a: string, b: string): Promise<boolean> {
  const h = async (x: string) => new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(x)));
  const [x, y] = await Promise.all([h(a), h(b)]);
  let d = 0;
  for (let i = 0; i < x.length; i++) d |= x[i] ^ y[i];
  return d === 0;
}

/** In a crew with at least one other person. */
async function inCrew(env: Env, userId: string): Promise<boolean> {
  const row = await env.DB.prepare(
    "SELECT COUNT(*) AS n FROM crew_members m2 JOIN crew_members m1 ON m1.crew_id = m2.crew_id WHERE m1.user_id = ?",
  )
    .bind(userId)
    .first<{ n: number }>();
  return (row?.n ?? 0) > 1;
}

async function liveRoute(request: Request, env: Env, id: string, action: "ws" | "end"): Promise<Response> {
  const auth = await authenticate(env, request);
  if (!auth) return err("unauthorized", 401);
  let row = await env.DB.prepare(
    "SELECT l.ended_at, l.created_at FROM crew_live l JOIN crew_members m ON m.crew_id = l.crew_id AND m.user_id = ? WHERE l.id = ?",
  )
    .bind(auth.user.id, id)
    .first<{ ended_at: number | null; created_at: number }>();
  if (!row) {
    // A friend session: its host and accepted guests may connect; ending goes through /v1/friends/live/{id}/end.
    if (action !== "ws" || !(await mayConnect(env, auth.user.id, id))) return err("not_found", 404);
    row = { ended_at: null, created_at: Date.now() };
  }
  if (action === "end") {
    if (request.method !== "POST") return err("not_found", 404);
    await env.DB.prepare("UPDATE crew_live SET ended_at = ? WHERE id = ? AND ended_at IS NULL").bind(Date.now(), id).run();
    try {
      const stub = env.LIVE.get(env.LIVE.idFromName(id));
      await stub.fetch(new Request(`https://live/${id}/end`, { method: "POST" }));
    } catch {
      /* the session closes on its own timer anyway */
    }
    return json({ ok: true });
  }
  if (request.method !== "GET") return err("not_found", 404);
  if (row.ended_at || row.created_at < Date.now() - LIVE_HOURS * 3_600_000) return err("ended", 410);
  if (request.headers.get("upgrade")?.toLowerCase() !== "websocket") return err("expected_websocket", 426);
  const headers = new Headers(request.headers);
  headers.delete("authorization");
  headers.set("x-user-id", auth.user.id);
  headers.set("x-user-name", auth.user.display_name);
  const stub = env.LIVE.get(env.LIVE.idFromName(id));
  return stub.fetch(new Request(request.url, { method: "GET", headers }));
}
