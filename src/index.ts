import { authenticate, createSession, deleteAccount, deleteSession, upsertUser, type User } from "./auth.ts";
import { googleKeys, TokenError, verifyGoogleIdToken, type KeySource } from "./google.ts";

export interface Env {
  DB: D1Database;
  GOOGLE_CLIENT_ID: string;
}

const VERSION = "0.2.0";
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

const publicUser = (u: User) => ({ id: u.id, name: u.display_name, email: u.email, createdAt: u.created_at });

export async function handle(request: Request, env: Env, keys: KeySource = googleKeys): Promise<Response> {
  const url = new URL(request.url);
  const route = `${request.method} ${url.pathname}`;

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

    case "GET /v1/me": {
      const auth = await authenticate(env, request);
      return auth ? json({ user: publicUser(auth.user) }) : err("unauthorized", 401);
    }

    case "POST /v1/auth/signout": {
      const auth = await authenticate(env, request);
      if (!auth) return err("unauthorized", 401);
      await deleteSession(env, auth.tokenHash);
      return json({ ok: true });
    }

    // Required by Google Play and the App Store: delete the account and all its data.
    case "DELETE /v1/account": {
      const auth = await authenticate(env, request);
      if (!auth) return err("unauthorized", 401);
      await deleteAccount(env, auth.user.id);
      return json({ ok: true, deleted: true });
    }
  }
  return err("not_found", 404);
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    try {
      return await handle(request, env);
    } catch (e) {
      console.error("unhandled", e instanceof Error ? e.message : String(e));
      return err("server_error", 500);
    }
  },
} satisfies ExportedHandler<Env>;
