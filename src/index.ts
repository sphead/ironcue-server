export interface Env {
  DB: D1Database;
}

const VERSION = "0.1.0";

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

export async function handle(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);

  if (request.method === "GET" && url.pathname === "/health") {
    // Also checks the database is reachable and migrated.
    const row = await env.DB.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table' AND name = 'users'").first<{ n: number }>();
    return json({ ok: row?.n === 1, service: "ironcue-api", version: VERSION });
  }

  if (request.method === "GET" && url.pathname === "/") {
    return json({ service: "ironcue-api", version: VERSION });
  }

  return json({ error: "not_found" }, 404);
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    try {
      return await handle(request, env);
    } catch (e) {
      console.error("unhandled", e instanceof Error ? e.message : String(e));
      return json({ error: "server_error" }, 500);
    }
  },
} satisfies ExportedHandler<Env>;
