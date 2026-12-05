import { cleanup, handle, json, type Env } from "./router.ts";
import { runTips } from "./official.ts";

const NIGHTLY = "23 7 * * *";
export { LiveSession } from "./live.ts";

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    try {
      return await handle(request, env, { waitUntil: (p) => ctx.waitUntil(p) });
    } catch (e) {
      console.error("unhandled", e instanceof Error ? e.message : String(e));
      return json({ error: "server_error" }, 500);
    }
  },

  async scheduled(event: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
    // Nightly clean-up; the hourly run posts the official account's weekly tip when its time comes.
    if (event.cron === NIGHTLY) ctx.waitUntil(cleanup(env));
    else ctx.waitUntil(runTips(env).then(() => undefined).catch((e) => console.error("tips", e instanceof Error ? e.message : String(e))));
  },
} satisfies ExportedHandler<Env>;
