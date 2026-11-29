import { DurableObject } from "cloudflare:workers";
import { cleanEvent } from "./liveEvents.ts";
import type { Env } from "./router.ts";

const MAX_EVENTS = 3000;
/** Everything in a session is deleted this long after it starts. */
const KEEP_MS = 12 * 3_600_000;

/**
 * One live "train together" session. Both partners hold a WebSocket; each logged set is stored and
 * sent to both. Uses WebSocket hibernation, so an idle session costs nothing between sets.
 * The router has already checked the user belongs to this session and passes x-user-id / x-user-name.
 */
export class LiveSession extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS events (seq INTEGER PRIMARY KEY AUTOINCREMENT, data TEXT NOT NULL)");
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
  }

  async fetch(request: Request): Promise<Response> {
    // Session ended by a member: disconnect everyone now so their apps leave too.
    if (request.method === "POST" && new URL(request.url).pathname.endsWith("/end")) {
      await this.alarm();
      return new Response(null, { status: 204 });
    }
    if (request.headers.get("upgrade")?.toLowerCase() !== "websocket") return new Response("expected websocket", { status: 426 });
    const userId = request.headers.get("x-user-id");
    const name = request.headers.get("x-user-name") ?? "";
    if (!userId) return new Response("forbidden", { status: 403 });

    if ((await this.ctx.storage.getAlarm()) === null) await this.ctx.storage.setAlarm(Date.now() + KEEP_MS);

    // One connection per person: a reconnect replaces the old socket.
    for (const old of this.ctx.getWebSockets(userId)) old.close(4000, "replaced");

    const { 0: client, 1: server } = new WebSocketPair();
    this.ctx.acceptWebSocket(server, [userId]);
    server.serializeAttachment({ userId, name });

    const events = [...this.ctx.storage.sql.exec<{ data: string }>("SELECT data FROM events ORDER BY seq")].map((r) => JSON.parse(r.data));
    server.send(JSON.stringify({ type: "snapshot", events, online: this.online() }));
    this.broadcast({ type: "presence", online: this.online() });
    return new Response(null, { status: 101, webSocket: client });
  }

  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    if (typeof message !== "string" || message.length > 2000) return;
    const { userId, name } = ws.deserializeAttachment() as { userId: string; name: string };
    let raw: unknown;
    try {
      raw = JSON.parse(message);
    } catch {
      return;
    }
    const ev = cleanEvent(raw);
    if (!ev) return;
    const count = this.ctx.storage.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM events").one().n;
    if (count >= MAX_EVENTS) return;
    const full = { ...ev, userId, name, at: Date.now() };
    this.ctx.storage.sql.exec("INSERT INTO events (data) VALUES (?)", JSON.stringify(full));
    this.broadcast({ type: "event", event: full });
  }

  async webSocketClose(ws: WebSocket, code: number): Promise<void> {
    try {
      ws.close(code === 1005 ? 1000 : code, "closed");
    } catch {
      /* already closed */
    }
    this.broadcast({ type: "presence", online: this.online() });
  }

  /** Session over: disconnect everyone and erase what was stored. */
  async alarm(): Promise<void> {
    for (const w of this.ctx.getWebSockets()) {
      try {
        w.close(4001, "ended");
      } catch {
        /* already closed */
      }
    }
    await this.ctx.storage.deleteAll();
  }

  private online(): string[] {
    return [...new Set(this.ctx.getWebSockets().map((w) => (w.deserializeAttachment() as { userId: string }).userId))];
  }

  private broadcast(msg: unknown): void {
    const text = JSON.stringify(msg);
    for (const w of this.ctx.getWebSockets()) {
      try {
        w.send(text);
      } catch {
        /* closing */
      }
    }
  }
}
