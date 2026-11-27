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
const enc = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64url");

before(async () => {
  proxy = await getPlatformProxy<Env>({ persist: false });
  env = proxy.env;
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
    keys,
    keys,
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
    keys,
    keys,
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
