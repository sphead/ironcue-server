// End-to-end tests of the API routes against a local D1 database (wrangler's getPlatformProxy).
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { getPlatformProxy } from "wrangler";
import { handle, type Env } from "../src/router.ts";
import type { Jwk } from "../src/google.ts";

let proxy: Awaited<ReturnType<typeof getPlatformProxy<Env>>>;
let env: Env;
let sign: (c: Record<string, unknown>) => Promise<string>;
let keys: (kid: string) => Promise<Jwk | undefined>;

// A stand-in for Google Play: purchase tokens map to subscriptions the test sets up.
import type { PlayApi, PlaySubscription } from "../src/play.ts";
const playSubs = new Map<string, PlaySubscription>();
const acked: string[] = [];
let playDown = false;
const fakePlay: PlayApi = {
  async getSubscription(t) {
    if (playDown) throw new Error("down");
    return playSubs.get(t) ?? null;
  },
  async acknowledge(_p, t) {
    acked.push(t);
  },
};
const enc = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64url");

before(async () => {
  proxy = await getPlatformProxy<Env>({ persist: false });
  // Rate limits are tested separately with a fake limiter.
  env = { ...proxy.env, RL_API: undefined, RL_AUTH: undefined, RL_SENSITIVE: undefined };
  for (const f of readdirSync("migrations").sort()) {
    for (const stmt of readFileSync(`migrations/${f}`, "utf8").replace(/--.*$/gm, "").split(";").map((s) => s.trim()).filter(Boolean)) {
      await env.DB.prepare(stmt).run();
    }
  }
  const pair = (await crypto.subtle.generateKey(
    { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
    true,
    ["sign", "verify"],
  )) as CryptoKeyPair;
  const jwk = { ...(await crypto.subtle.exportKey("jwk", pair.publicKey)), kid: "k1" } as Jwk;
  keys = async (kid) => (kid === "k1" ? jwk : undefined);
  sign = async (claims) => {
    const data = `${enc({ alg: "RS256", kid: "k1" })}.${enc(claims)}`;
    const sig = Buffer.from(await crypto.subtle.sign("RSASSA-PKCS1-v1_5", pair.privateKey, new TextEncoder().encode(data))).toString("base64url");
    return `${data}.${sig}`;
  };
});
after(async () => proxy?.dispose());

const now = () => Math.floor(Date.now() / 1000);
const claims = (sub: string) => ({
  iss: "accounts.google.com", aud: env.GOOGLE_CLIENT_ID, sub, email: `${sub}@example.com`, email_verified: true, name: "Tester", iat: now(), exp: now() + 600,
});
import { gzipSync } from "node:zlib";

const put = (token: string, base: number, bytes: Uint8Array) =>
  handle(
    new Request("https://api.ironcue.app/v1/backup", {
      method: "PUT",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/gzip", "x-backup-base": String(base), "x-platform": "android", "x-device": "Pixel" },
      body: bytes,
    }),
    env,
    { googleKeys: keys, appleKeys: keys, play: fakePlay },
  );

const call = (method: string, path: string, opts: { token?: string; body?: unknown } = {}) =>
  handle(
    new Request(`https://api.ironcue.app${path}`, {
      method,
      headers: {
        ...(opts.body !== undefined ? { "content-type": "application/json" } : {}),
        ...(opts.token ? { authorization: `Bearer ${opts.token}` } : {}),
      },
      body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
    }),
    env,
    { googleKeys: keys, appleKeys: keys, play: fakePlay },
  );

test("health", async () => {
  const r = await call("GET", "/health");
  assert.equal(r.status, 200);
  assert.equal(((await r.json()) as { ok: boolean }).ok, true);
  assert.equal(r.headers.get("x-content-type-options"), "nosniff");
});

test("sign in, me, sign out", async () => {
  const r = await call("POST", "/v1/auth/google", { body: { idToken: await sign(claims("u1")), device: "Pixel" } });
  assert.equal(r.status, 200);
  const b = (await r.json()) as { token: string; created: boolean; user: { email: string } };
  assert.equal(b.created, true);
  assert.equal(b.user.email, "u1@example.com");

  const again = (await (await call("POST", "/v1/auth/google", { body: { idToken: await sign(claims("u1")) } })).json()) as { created: boolean };
  assert.equal(again.created, false, "same Google account maps to the same Ironcue account");

  assert.equal((await call("GET", "/v1/me", { token: b.token })).status, 200);
  assert.equal((await call("POST", "/v1/auth/signout", { token: b.token })).status, 200);
  assert.equal((await call("GET", "/v1/me", { token: b.token })).status, 401, "token stops working after sign out");
});

test("delete account removes everything", async () => {
  const b = (await (await call("POST", "/v1/auth/google", { body: { idToken: await sign(claims("u2")) } })).json()) as { token: string; user: { id: string } };
  assert.equal((await call("DELETE", "/v1/account", { token: b.token })).status, 200);
  assert.equal((await call("GET", "/v1/me", { token: b.token })).status, 401);
  for (const [table, col] of [["users", "id"], ["identities", "user_id"], ["sessions", "user_id"]]) {
    const row = await env.DB.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE ${col} = ?`).bind(b.user.id).first<{ n: number }>();
    assert.equal(row?.n, 0, `${table} cleared`);
  }
  const fresh = (await (await call("POST", "/v1/auth/google", { body: { idToken: await sign(claims("u2")) } })).json()) as { created: boolean };
  assert.equal(fresh.created, true, "signing in again after deletion starts a new account");
});

test("rejects bad input", async () => {
  assert.equal((await call("POST", "/v1/auth/google", { body: { idToken: "nope" } })).status, 401);
  assert.equal((await call("POST", "/v1/auth/google", { body: {} })).status, 400);
  assert.equal((await call("POST", "/v1/auth/google", { body: { idToken: await sign({ ...claims("u3"), aud: "other" }) } })).status, 401);
  assert.equal((await call("GET", "/v1/me")).status, 401);
  assert.equal((await call("GET", "/v1/me", { token: "x".repeat(43) })).status, 401);
  assert.equal((await call("DELETE", "/v1/account")).status, 401);
  assert.equal((await call("GET", "/admin")).status, 404);
});

test("backup: upload, conflict, download, delete with account", async () => {
  const { token } = (await (await call("POST", "/v1/auth/google", { body: { idToken: await sign(claims("b1")) } })).json()) as { token: string };
  assert.deepEqual(await (await call("GET", "/v1/backup/meta", { token })).json(), { backup: null });
  assert.equal((await call("GET", "/v1/backup", { token })).status, 404);

  const v1 = gzipSync(JSON.stringify({ format: "ironcue-backup", version: 1, workouts: [1] }));
  let r = await put(token, 0, v1);
  assert.equal(r.status, 200);
  assert.equal(((await r.json()) as { version: number }).version, 1);

  // A second phone that still thinks there's no backup must not overwrite it.
  r = await put(token, 0, gzipSync("{}"));
  assert.equal(r.status, 409);
  assert.equal(((await r.json()) as { version: number }).version, 1);

  const v2 = gzipSync(JSON.stringify({ format: "ironcue-backup", version: 1, workouts: [1, 2] }));
  assert.equal((await put(token, 1, v2)).status, 200);
  assert.equal((await put(token, 1, v2)).status, 409, "stale base version is rejected");

  const meta = ((await (await call("GET", "/v1/backup/meta", { token })).json()) as { backup: { version: number; size: number; platform: string } }).backup;
  assert.equal(meta.version, 2);
  assert.equal(meta.size, v2.byteLength);
  assert.equal(meta.platform, "android");

  const dl = await call("GET", "/v1/backup", { token });
  assert.equal(dl.headers.get("x-backup-version"), "2");
  assert.deepEqual(new Uint8Array(await dl.arrayBuffer()), new Uint8Array(v2));

  // Not gzip, too big, bad base, no auth
  assert.equal((await put(token, 2, new TextEncoder().encode("not gzip at all, plain text"))).status, 400);
  assert.equal((await put(token, 2, new Uint8Array(1_600_000).fill(0x1f))).status, 413);
  assert.equal((await put("x".repeat(43), 2, v2)).status, 401);

  // Someone else can't see it
  const other = (await (await call("POST", "/v1/auth/google", { body: { idToken: await sign(claims("b2")) } })).json()) as { token: string };
  assert.equal((await call("GET", "/v1/backup", { token: other.token })).status, 404);

  assert.equal((await call("DELETE", "/v1/account", { token })).status, 200);
  const left = await env.DB.prepare("SELECT COUNT(*) AS n FROM backups").first<{ n: number }>();
  assert.equal(left?.n, 0, "backup deleted with the account");
});

test("partners: invite, accept, feed, goal, unlink", async () => {
  const signIn = async (sub: string, name: string) =>
    (await (await call("POST", "/v1/auth/google", { body: { idToken: await sign({ ...claims(sub), name }) } })).json()) as { token: string; user: { id: string } };
  const a = await signIn("pa", "Seemant");
  const b = await signIn("pb", "Priya");
  const c = await signIn("pc", "Third");

  // Activity isn't stored without a partner.
  const summary = { startedAt: 1_790_000_000_000, finishedAt: 1_790_003_600_000, title: "Push", sets: 12, volumeKg: 4200, minutes: 55,
    exercises: [{ name: "Bench press", sets: 4, best: "80×5", extra: "dropped" }], records: ["Bench press: new best 80 kg"], secret: "x" };
  let r = await call("PUT", "/v1/activity", { token: a.token, body: summary });
  assert.equal(((await r.json()) as { stored: boolean }).stored, false);

  const inv = (await (await call("POST", "/v1/partners/invite", { token: a.token })).json()) as { code: string };
  assert.match(inv.code, /^[A-HJ-NP-Z2-9]{8}$/);
  assert.equal((await call("POST", "/v1/partners/accept", { token: a.token, body: { code: inv.code } })).status, 400, "own code");
  assert.equal((await call("POST", "/v1/partners/accept", { token: b.token, body: { code: "ZZZZZZZZ" } })).status, 400);
  r = await call("POST", "/v1/partners/accept", { token: b.token, body: { code: inv.code.toLowerCase().slice(0, 4) + "-" + inv.code.slice(4).toLowerCase() } });
  assert.equal(r.status, 200);
  assert.equal(((await r.json()) as { partner: { name: string } }).partner.name, "Seemant");
  assert.equal((await call("POST", "/v1/partners/accept", { token: c.token, body: { code: inv.code } })).status, 400, "code is single-use");

  // A third person can't link to someone who already has a partner.
  const invC = (await (await call("POST", "/v1/partners/invite", { token: c.token })).json()) as { code: string };
  assert.equal((await call("POST", "/v1/partners/accept", { token: a.token, body: { code: invC.code } })).status, 409);

  const pa = ((await (await call("GET", "/v1/partners", { token: a.token })).json()) as { partners: { id: string; name: string; weeklyGoal: number }[] }).partners;
  assert.deepEqual(pa.map((p) => p.name), ["Priya"]);
  assert.equal(pa[0].weeklyGoal, 6);

  // Feed: summaries cleaned; partners see each other, outsiders see nothing.
  assert.equal((await call("PUT", "/v1/activity", { token: a.token, body: summary })).status, 200);
  const feedB = ((await (await call("GET", "/v1/feed", { token: b.token })).json()) as { items: Record<string, unknown>[] }).items;
  assert.equal(feedB.length, 1);
  assert.equal(feedB[0].userId, a.user.id);
  assert.equal(feedB[0].secret, undefined);
  assert.deepEqual(feedB[0].exercises, [{ name: "Bench press", sets: 4, best: "80×5" }]);
  assert.equal(((await (await call("GET", "/v1/feed", { token: c.token })).json()) as { items: unknown[] }).items.length, 0);

  // Couple goal
  assert.equal((await call("PUT", `/v1/partners/${b.user.id}/goal`, { token: a.token, body: { weeklyGoal: 8 } })).status, 200);
  assert.equal((await call("PUT", `/v1/partners/${c.user.id}/goal`, { token: a.token, body: { weeklyGoal: 8 } })).status, 404);
  assert.equal((await call("PUT", `/v1/partners/${b.user.id}/goal`, { token: a.token, body: { weeklyGoal: 99 } })).status, 400);
  const pb = ((await (await call("GET", "/v1/partners", { token: b.token })).json()) as { partners: { weeklyGoal: number }[] }).partners;
  assert.equal(pb[0].weeklyGoal, 8);

  // Live session: host creates, guest sees it as current, outsider can't connect.
  r = await call("POST", "/v1/live", { token: a.token, body: { title: "Legs", plan: [{ exercise: "Squat", sets: 4 }, { exercise: 5 }] } });
  const session = ((await r.json()) as { session: { id: string; plan: unknown[] } }).session;
  assert.equal(session.plan.length, 1);
  const cur = ((await (await call("GET", "/v1/live/current", { token: b.token })).json()) as { session: { id: string; hostName: string } }).session;
  assert.equal(cur.id, session.id);
  assert.equal(cur.hostName, "Seemant");
  assert.equal((await call("GET", `/v1/live/${session.id}/ws`, { token: c.token })).status, 404);
  assert.equal((await call("GET", `/v1/live/${session.id}/ws`, { token: b.token })).status, 426, "needs a websocket upgrade");
  assert.equal((await call("POST", "/v1/live", { token: c.token, body: {} })).status, 409, "no partner");

  // Delete activity, unlink, partner's data disappears from my feed
  assert.equal((await call("DELETE", "/v1/activity/1790000000000", { token: a.token })).status, 200);
  assert.equal(((await (await call("GET", "/v1/feed", { token: b.token })).json()) as { items: unknown[] }).items.length, 0);
  assert.equal((await call("PUT", "/v1/activity", { token: b.token, body: { ...summary, startedAt: 1_790_100_000_000 } })).status, 200);
  assert.equal((await call("DELETE", `/v1/partners/${b.user.id}`, { token: a.token })).status, 200);
  const leftover = await env.DB.prepare("SELECT COUNT(*) AS n FROM activity WHERE user_id IN (?, ?)").bind(a.user.id, b.user.id).first<{ n: number }>();
  assert.equal(leftover?.n, 0, "unlinking removes shared summaries");
  assert.equal(((await (await call("GET", "/v1/partners", { token: b.token })).json()) as { partners: unknown[] }).partners.length, 0);
  assert.equal(((await (await call("GET", "/v1/live/current", { token: b.token })).json()) as { session: unknown }).session, null, "unlinking ends live sessions");
});

test("sign in with Apple", async () => {
  const appleClaims = { iss: "https://appleid.apple.com", aud: env.APPLE_BUNDLE_ID, sub: "001234.apple", email: "x@privaterelay.appleid.com", email_verified: "true", iat: now(), exp: now() + 600 };
  let r = await call("POST", "/v1/auth/apple", { body: { idToken: await sign(appleClaims), name: "Priya" } });
  assert.equal(r.status, 200);
  const b = (await r.json()) as { user: { name: string; email: string } };
  assert.equal(b.user.name, "Priya");
  assert.equal(b.user.email, "x@privaterelay.appleid.com");
  // A Google token can't be used on the Apple route, and vice versa.
  assert.equal((await call("POST", "/v1/auth/apple", { body: { idToken: await sign(claims("g1")) } })).status, 401);
  assert.equal((await call("POST", "/v1/auth/google", { body: { idToken: await sign(appleClaims) } })).status, 401);
  // Wrong app
  assert.equal((await call("POST", "/v1/auth/apple", { body: { idToken: await sign({ ...appleClaims, aud: "com.other.app" }) } })).status, 401);
});

// ---------------------------------------------------------------- Pro (server-checked)
import { proAccountTag } from "../src/play.ts";

const sub = (over: Partial<PlaySubscription> = {}): PlaySubscription => ({
  state: "SUBSCRIPTION_STATE_ACTIVE", productId: "ironcue_pro", expiresAt: Date.now() + 30 * 86_400_000, autoRenew: true,
  acknowledged: false, obfuscatedAccountId: null, test: true, linkedPurchaseToken: null, ...over,
});

test("pro: purchase is checked with Google and tied to one account", async () => {
  const signIn = async (sub_: string) =>
    (await (await call("POST", "/v1/auth/google", { body: { idToken: await sign(claims(sub_)) } })).json()) as { token: string; user: { id: string } };
  const a = await signIn("pro-a");
  const b = await signIn("pro-b");

  assert.deepEqual(await (await call("GET", "/v1/pro", { token: a.token })).json(), { pro: false, expiresAt: null, store: null, autoRenew: false });

  playSubs.set("token-a-1234567890", sub({ obfuscatedAccountId: await proAccountTag(a.user.id) }));
  let r = await call("POST", "/v1/pro/google", { token: a.token, body: { purchaseToken: "token-a-1234567890" } });
  assert.equal(r.status, 200);
  assert.equal(((await r.json()) as { pro: boolean }).pro, true);
  assert.ok(acked.includes("token-a-1234567890"), "unacknowledged purchase is acknowledged");
  assert.equal(((await (await call("GET", "/v1/pro", { token: a.token })).json()) as { pro: boolean }).pro, true);

  // Someone else can't claim the same purchase, and a purchase tagged for A can't go to B.
  assert.equal((await call("POST", "/v1/pro/google", { token: b.token, body: { purchaseToken: "token-a-1234567890" } })).status, 403);
  assert.equal(((await (await call("GET", "/v1/pro", { token: b.token })).json()) as { pro: boolean }).pro, false);

  // Untagged token already linked to A: B still can't take it.
  playSubs.set("token-untagged-123", sub());
  assert.equal((await call("POST", "/v1/pro/google", { token: a.token, body: { purchaseToken: "token-untagged-123" } })).status, 200);
  assert.equal((await call("POST", "/v1/pro/google", { token: b.token, body: { purchaseToken: "token-untagged-123" } })).status, 403);

  // Unknown token, wrong product, garbage
  assert.equal((await call("POST", "/v1/pro/google", { token: b.token, body: { purchaseToken: "made-up-token-000" } })).status, 400);
  playSubs.set("token-other-prod-1", sub({ productId: "something_else" }));
  assert.equal((await call("POST", "/v1/pro/google", { token: b.token, body: { purchaseToken: "token-other-prod-1" } })).status, 400);
  assert.equal((await call("POST", "/v1/pro/google", { token: b.token, body: { purchaseToken: "short" } })).status, 400);
  assert.equal((await call("POST", "/v1/pro/google", { token: b.token, body: { purchaseToken: "has spaces in it ok" } })).status, 400);
  assert.equal((await call("POST", "/v1/pro/google", { body: { purchaseToken: "token-a-1234567890" } })).status, 401);

  // Google down: 502, nothing changes
  playDown = true;
  playSubs.set("token-b-1234567890", sub());
  assert.equal((await call("POST", "/v1/pro/google", { token: b.token, body: { purchaseToken: "token-b-1234567890" } })).status, 502);
  playDown = false;
});

test("pro: expiry, cancel-with-time-left, renewal re-check, refund", async () => {
  const { token, user } = (await (await call("POST", "/v1/auth/google", { body: { idToken: await sign(claims("pro-c")) } })).json()) as { token: string; user: { id: string } };
  const t = "token-c-1234567890";
  playSubs.set(t, sub({ state: "SUBSCRIPTION_STATE_CANCELED", autoRenew: false }));
  assert.equal(((await (await call("POST", "/v1/pro/google", { token, body: { purchaseToken: t } })).json()) as { pro: boolean }).pro, true, "cancelled but paid time left = still Pro");

  // Lapsed in our records; Google says it renewed: the re-check picks it up.
  await env.DB.prepare("UPDATE entitlements SET expires_at = ?, auto_renew = 1, checked_at = ? WHERE user_id = ?").bind(Date.now() - 1000, Date.now() - 3_600_000, user.id).run();
  playSubs.set(t, sub());
  assert.equal(((await (await call("GET", "/v1/pro", { token })).json()) as { pro: boolean }).pro, true);

  // Refunded / revoked: Google no longer knows the token.
  await env.DB.prepare("UPDATE entitlements SET checked_at = 0 WHERE user_id = ?").bind(user.id).run();
  playSubs.delete(t);
  assert.equal(((await (await call("GET", "/v1/pro", { token })).json()) as { pro: boolean }).pro, false);

  // Expired
  playSubs.set(t, sub({ state: "SUBSCRIPTION_STATE_EXPIRED", expiresAt: Date.now() - 1000, autoRenew: false }));
  assert.equal(((await (await call("POST", "/v1/pro/google", { token, body: { purchaseToken: t } })).json()) as { pro: boolean }).pro, false);

  // Deleting the account removes the link (the purchase can then be linked again).
  assert.equal((await call("DELETE", "/v1/account", { token })).status, 200);
  const left = await env.DB.prepare("SELECT COUNT(*) AS n FROM entitlements WHERE user_id = ?").bind(user.id).first<{ n: number }>();
  assert.equal(left?.n, 0);
});

// ---------------------------------------------------------------- safety nets

test("every private route rejects requests without a valid sign-in", async () => {
  const uuid = "00000000-0000-4000-8000-000000000000";
  const routes: Array<[string, string, unknown?]> = [
    ["GET", "/v1/me"], ["POST", "/v1/auth/signout", {}], ["DELETE", "/v1/account"],
    ["GET", "/v1/backup/meta"], ["GET", "/v1/backup"],
    ["GET", "/v1/partners"], ["POST", "/v1/partners/invite", {}], ["POST", "/v1/partners/accept", { code: "ABCDEFGH" }],
    ["DELETE", `/v1/partners/${uuid}`], ["PUT", `/v1/partners/${uuid}/goal`, { weeklyGoal: 3 }],
    ["PUT", "/v1/activity", { startedAt: 1_790_000_000_000 }], ["DELETE", "/v1/activity/1790000000000"], ["GET", "/v1/feed"],
    ["POST", "/v1/live", {}], ["GET", "/v1/live/current"], ["GET", `/v1/live/${uuid}/ws`], ["POST", `/v1/live/${uuid}/end`, {}],
    ["GET", "/v1/pro"], ["POST", "/v1/pro/google", { purchaseToken: "token-a-1234567890" }],
    ["PUT", `/v1/partners/${uuid}/sync`, { split: null }], ["PUT", "/v1/scores", { period: "2026-11", pct: 1, lifts: 1, sessions: 1 }],
  ];
  for (const [m, p, body] of routes) {
    for (const token of [undefined, "x".repeat(43), "not a token!"]) {
      const r = await call(m, p, { token, body });
      assert.equal(r.status, 401, `${m} ${p} with ${token ? "bad" : "no"} token`);
    }
  }
  assert.equal((await put("x".repeat(43), 0, new Uint8Array([0x1f, 0x8b, ...new Uint8Array(30)]))).status, 401, "PUT /v1/backup");
});

test("random input never crashes the server", async () => {
  const { token } = (await (await call("POST", "/v1/auth/google", { body: { idToken: await sign(claims("fuzz")) } })).json()) as { token: string };
  let seed = 42;
  const rnd = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);
  const pick = <T,>(a: T[]) => a[Math.floor(rnd() * a.length)];
  const junk = (depth = 0): unknown => {
    const kinds = depth > 2 ? 5 : 7;
    switch (Math.floor(rnd() * kinds)) {
      case 0: return null;
      case 1: return rnd() * 1e15 - 5e14;
      case 2: return pick(["", "x".repeat(5000), "ABCD-EFGH", "🔥", "<script>", "'; DROP TABLE users;--", "1790000000000"]);
      case 3: return rnd() > 0.5;
      case 4: return Math.floor(rnd() * 100);
      case 5: return Array.from({ length: Math.floor(rnd() * 5) }, () => junk(depth + 1));
      default: {
        const o: Record<string, unknown> = {};
        for (const k of ["idToken", "code", "weeklyGoal", "startedAt", "plan", "title", "exercises", "records", "purchaseToken", "device", "name", "sets", "split", "days", "anchor", "period", "pct", "lifts", "sessions"]) {
          if (rnd() > 0.5) o[k] = junk(depth + 1);
        }
        return o;
      }
    }
  };
  const posts = ["/v1/auth/google", "/v1/auth/apple", "/v1/partners/accept", "/v1/live", "/v1/pro/google"];
  const puts = ["/v1/activity", "/v1/scores", "/v1/partners/00000000-0000-4000-8000-000000000000/goal", "/v1/partners/00000000-0000-4000-8000-000000000000/sync"];
  for (let i = 0; i < 300; i++) {
    const path = pick([...posts, ...puts]);
    const method = puts.includes(path) ? "PUT" : "POST";
    const r = await call(method, path, { token, body: junk() });
    assert.ok(r.status < 500, `${method} ${path} -> ${r.status}`);
  }
  // Not JSON at all
  const raw = await handle(new Request("https://api.ironcue.app/v1/live", { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: "{not json" }), env, { googleKeys: keys, appleKeys: keys, play: fakePlay });
  assert.ok(raw.status < 500);
});

test("rate limits answer 429", async () => {
  const counts = new Map<string, number>();
  const limiter = (max: number) => ({ async limit({ key }: { key: string }) { const n = (counts.get(key) ?? 0) + 1; counts.set(key, n); return { success: n <= max }; } });
  const limited = { ...env, RL_AUTH: limiter(3) };
  const req = () => handle(new Request("https://api.ironcue.app/v1/auth/google", { method: "POST", headers: { "content-type": "application/json", "cf-connecting-ip": "1.2.3.4" }, body: "{}" }), limited, { googleKeys: keys, appleKeys: keys, play: fakePlay });
  for (let i = 0; i < 3; i++) assert.equal((await req()).status, 400);
  const r = await req();
  assert.equal(r.status, 429);
  assert.equal(r.headers.get("retry-after"), "60");
});

import { cleanup } from "../src/router.ts";
test("sessions: capped at 20 per account; nightly clean-up removes expired data", async () => {
  let last = "";
  for (let i = 0; i < 23; i++) {
    last = ((await (await call("POST", "/v1/auth/google", { body: { idToken: await sign(claims("many")) } })).json()) as { token: string }).token;
  }
  const me = ((await (await call("GET", "/v1/me", { token: last })).json()) as { user: { id: string } }).user.id;
  const n = await env.DB.prepare("SELECT COUNT(*) AS n FROM sessions WHERE user_id = ?").bind(me).first<{ n: number }>();
  assert.equal(n?.n, 20);

  await env.DB.prepare("UPDATE sessions SET expires_at = 1 WHERE user_id = ?").bind(me).run();
  await env.DB.prepare("INSERT INTO partner_invites (code, user_id, created_at, expires_at) VALUES ('OLDCODE2', ?, 1, 2)").bind(me).run();
  await cleanup(env);
  assert.equal((await env.DB.prepare("SELECT COUNT(*) AS n FROM sessions WHERE user_id = ?").bind(me).first<{ n: number }>())?.n, 0);
  assert.equal((await env.DB.prepare("SELECT COUNT(*) AS n FROM partner_invites WHERE code = 'OLDCODE2'").first<{ n: number }>())?.n, 0);
  assert.equal((await call("GET", "/v1/me", { token: last })).status, 401, "expired sign-in no longer works");
});

test("synced program and fair-fight scores between partners", async () => {
  const signIn = async (sub_: string, name: string) =>
    (await (await call("POST", "/v1/auth/google", { body: { idToken: await sign({ ...claims(sub_), name }) } })).json()) as { token: string; user: { id: string } };
  const a = await signIn("sync-a", "Seemant");
  const b = await signIn("sync-b", "Priya");
  const c = await signIn("sync-c", "Other");
  const score = { period: "2026-11", pct: 4.83, lifts: 6, sessions: 12 };

  // Not linked yet: scores aren't kept, sync can't be set.
  assert.equal(((await (await call("PUT", "/v1/scores", { token: a.token, body: score })).json()) as { stored: boolean }).stored, false);
  assert.equal((await call("PUT", `/v1/partners/${b.user.id}/sync`, { token: a.token, body: { split: "UPPER_LOWER", days: [1, 3, 5], anchor: "2026-11-23" } })).status, 404);

  const inv = (await (await call("POST", "/v1/partners/invite", { token: a.token })).json()) as { code: string };
  assert.equal((await call("POST", "/v1/partners/accept", { token: b.token, body: { code: inv.code } })).status, 200);

  // Sync settings: validated, visible to both
  const bad = [
    { split: "BRO_SPLIT", days: [1], anchor: "2026-11-23" },
    { split: "UPPER_LOWER", days: [], anchor: "2026-11-23" },
    { split: "UPPER_LOWER", days: [0, 8], anchor: "2026-11-23" },
    { split: "UPPER_LOWER", days: [1.5], anchor: "2026-11-23" },
    { split: "UPPER_LOWER", days: [1, 3], anchor: "2026-11-24" },   // not a Monday
    { split: "UPPER_LOWER", days: [1, 3], anchor: "23/11/2026" },
    {},
  ];
  for (const body of bad) assert.equal((await call("PUT", `/v1/partners/${b.user.id}/sync`, { token: a.token, body })).status, 400, JSON.stringify(body));
  let r = await call("PUT", `/v1/partners/${b.user.id}/sync`, { token: a.token, body: { split: "UPPER_LOWER", days: [5, 1, 3, 3], anchor: "2026-11-23" } });
  assert.equal(r.status, 200);
  const pb = ((await (await call("GET", "/v1/partners", { token: b.token })).json()) as { partners: { sync: { split: string; days: number[]; anchor: string; by: string } }[] }).partners[0];
  assert.deepEqual([pb.sync.split, pb.sync.days, pb.sync.anchor, pb.sync.by], ["UPPER_LOWER", [1, 3, 5], "2026-11-23", a.user.id]);
  assert.equal((await call("PUT", `/v1/partners/${a.user.id}/sync`, { token: c.token, body: { split: null } })).status, 404, "not your partner");

  // Scores: cleaned, both see both, outsiders see nothing
  for (const body of [{ ...score, period: "2026-13" }, { ...score, pct: 99 }, { ...score, lifts: -1 }, { ...score, sessions: 1.5 }, { period: "2026-11" }]) {
    assert.equal((await call("PUT", "/v1/scores", { token: a.token, body })).status, 400, JSON.stringify(body));
  }
  assert.equal(((await (await call("PUT", "/v1/scores", { token: a.token, body: score })).json()) as { stored: boolean }).stored, true);
  assert.equal((await call("PUT", "/v1/scores", { token: b.token, body: { period: "2026-11", pct: null, lifts: 0, sessions: 2 } })).status, 200);
  assert.equal((await call("PUT", "/v1/scores", { token: a.token, body: { ...score, pct: 5.1 } })).status, 200, "updates the month");
  const fb = ((await (await call("GET", "/v1/feed", { token: b.token })).json()) as { scores: { userId: string; pct: number | null }[] }).scores;
  assert.equal(fb.length, 2);
  assert.equal(fb.find((x) => x.userId === a.user.id)?.pct, 5.1);
  assert.equal(fb.find((x) => x.userId === b.user.id)?.pct, null);
  assert.equal(((await (await call("GET", "/v1/feed", { token: c.token })).json()) as { scores: unknown[] }).scores.length, 0);

  // Turn sync off; unlinking removes scores
  assert.equal((await call("PUT", `/v1/partners/${a.user.id}/sync`, { token: b.token, body: { split: null } })).status, 200);
  const pa = ((await (await call("GET", "/v1/partners", { token: a.token })).json()) as { partners: { sync: unknown }[] }).partners[0];
  assert.equal(pa.sync, null);
  assert.equal((await call("DELETE", `/v1/partners/${b.user.id}`, { token: a.token })).status, 200);
  const left = await env.DB.prepare("SELECT COUNT(*) AS n FROM fair_scores WHERE user_id IN (?, ?)").bind(a.user.id, b.user.id).first<{ n: number }>();
  assert.equal(left?.n, 0);
});
