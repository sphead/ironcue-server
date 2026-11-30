import { authenticate, createSession, deleteAccount, deleteSession, upsertUser, type User } from "./auth.ts";
import { within, type Limiter } from "./limits.ts";
import { googlePlay, type PlayApi } from "./play.ts";
import { linkGooglePurchase, proStatus } from "./pro.ts";
import { backupData, backupMeta, MAX_BACKUP_BYTES, putBackup } from "./backup.ts";
import { cleanCrewProgram, cleanScore, cleanSummary, cleanSync, createInvite, crewIdOf, crewOf, deleteActivity, feed, joinCrew, kick, leaveCrew, normalizeCode, putActivity, putScore, scores, setCrewProgram, setSync, setWeeklyGoal, type ProCheck } from "./partners.ts";
import { cleanupTelemetry, crash, crashDetail, forget, ping, stats, statsPage } from "./telemetry.ts";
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
  /** Key for the private numbers page (Worker secret). The page is off until it's set. */
  STATS_KEY?: string;
}

export interface Deps {
  googleKeys: KeySource;
  appleKeys: KeySource;
  /** undefined = build from env; null = not configured. */
  play?: PlayApi | null;
}

const VERSION = "0.7.0";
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
        r = await linkGooglePurchase(env, play, auth.user.id, token);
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

    // Private numbers page: /v1/admin/stats?key=… (HTML) or with "authorization: Bearer …" (JSON).
    case "GET /v1/admin/stats": {
      const key = env.STATS_KEY;
      if (!key || key.length < 24) return err("not_found", 404);
      if (!(await within(env.RL_AUTH, `stats:${ip}`))) return tooMany();
      const given = url.searchParams.get("key") ?? (request.headers.get("authorization") ?? "").replace(/^Bearer /, "");
      if (!(await sameSecret(given, key))) return err("not_found", 404);
      const crashMsg = url.searchParams.get("crash");
      if (crashMsg) return json({ reports: await crashDetail(env, crashMsg) });
      const s = await stats(env);
      if (!url.searchParams.has("key")) return json(s);
      return new Response(statsPage(s), {
        headers: { ...SECURITY_HEADERS, "content-type": "text/html; charset=utf-8", "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'" },
      });
    }
  }
  return err("not_found", 404);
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
  ]);
  await cleanupTelemetry(env);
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
  const row = await env.DB.prepare(
    "SELECT l.ended_at, l.created_at FROM crew_live l JOIN crew_members m ON m.crew_id = l.crew_id AND m.user_id = ? WHERE l.id = ?",
  )
    .bind(auth.user.id, id)
    .first<{ ended_at: number | null; created_at: number }>();
  if (!row) return err("not_found", 404);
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
