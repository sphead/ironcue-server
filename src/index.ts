import { cleanup, handle, json, type Env } from "./router.ts";
export { LiveSession } from "./live.ts";

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    try {
      return await handle(request, env);
    } catch (e) {
      console.error("unhandled", e instanceof Error ? e.message : String(e));
      return json({ error: "server_error" }, 500);
    }
  },

  async scheduled(_event: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
    ctx.waitUntil(cleanup(env));
  },
} satisfies ExportedHandler<Env>;
