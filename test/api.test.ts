// End-to-end tests of the API routes against a local D1 database (wrangler's getPlatformProxy).
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { getPlatformProxy } from "wrangler";
import { adminToken, handle, type Env } from "../src/router.ts";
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
  async getProduct(productId, t) {
    if (playDown) throw new Error("down");
    return playProducts.get(t) ? { ...playProducts.get(t)!, productId } : null;
  },
  async acknowledgeProduct(_p, t) {
    acked.push(t);
  },
};
const playProducts = new Map<string, PlaySubscription>();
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

type CrewJson = { id: string; ownerId: string; weeklyGoal: number; maxMembers: number; members: { id: string; name: string }[]; sync: { split: string; days: number[]; anchor: string; by: string } | null };
const signInAs = async (sub: string, name: string) =>
  (await (await call("POST", "/v1/auth/google", { body: { idToken: await sign({ ...claims(sub), name }) } })).json()) as { token: string; user: { id: string } };
const crewOf = async (token: string) => ((await (await call("GET", "/v1/crew", { token })).json()) as { crew: CrewJson | null }).crew;
const makePro = (userId: string) =>
  env.DB.prepare(
    `INSERT INTO entitlements (store, token_hash, token, user_id, product_id, state, expires_at, auto_renew, test, checked_at, created_at)
     VALUES ('google', ?1, ?1, ?2, 'ironcue_pro', 'SUBSCRIPTION_STATE_ACTIVE', ?3, 1, 1, ?4, ?4)`,
  ).bind(`tok-${userId}`, userId, Date.now() + 30 * 86_400_000, Date.now()).run();

test("terms acceptance is kept with the account", async () => {
  const first = await signInAs("terms-1", "T");
  const u0 = (first as unknown as { user: { termsVersion: string | null } }).user;
  assert.equal(u0.termsVersion, null);
  assert.equal((await call("PUT", "/v1/me/terms", { body: { version: "2026-12-05" } })).status, 401);
  assert.equal((await call("PUT", "/v1/me/terms", { token: first.token, body: { version: "soon" } })).status, 400);
  const r = await call("PUT", "/v1/me/terms", { token: first.token, body: { version: "2026-12-05" } });
  assert.equal(r.status, 200);
  // Signing in again (a reinstall) returns the accepted version.
  const again = (await (await call("POST", "/v1/auth/google", { body: { idToken: await sign({ ...claims("terms-1"), name: "T" }) } })).json()) as {
    user: { termsVersion: string; termsAcceptedAt: number };
  };
  assert.equal(again.user.termsVersion, "2026-12-05");
  assert.ok(again.user.termsAcceptedAt > 0);
  const me = (await (await call("GET", "/v1/me", { token: first.token })).json()) as { user: { termsVersion: string } };
  assert.equal(me.user.termsVersion, "2026-12-05");
});

test("crew: invite link, join, feed, goal, live, leave", async () => {
  const a = await signInAs("pa", "Seemant");
  const b = await signInAs("pb", "Priya");
  const c = await signInAs("pc", "Third");
  const d = await signInAs("pd", "Fourth");

  // Activity isn't stored without a crew.
  const summary = { startedAt: 1_790_000_000_000, finishedAt: 1_790_003_600_000, title: "Push", sets: 12, volumeKg: 4200, minutes: 55,
    exercises: [{ name: "Bench press", sets: 4, best: "80×5", extra: "dropped" }], records: ["Bench press: new best 80 kg"], secret: "x" };
  let r = await call("PUT", "/v1/activity", { token: a.token, body: summary });
  assert.equal(((await r.json()) as { stored: boolean }).stored, false);

  const inv = (await (await call("POST", "/v1/crew/invite", { token: a.token })).json()) as { code: string; url: string; maxMembers: number };
  assert.match(inv.code, /^[A-HJ-NP-Z2-9]{8}$/);
  assert.equal(inv.url, `https://ironcue.app/join/?c=${inv.code}`);
  assert.equal(inv.maxMembers, 3);
  assert.equal(((await (await call("POST", "/v1/crew/invite", { token: a.token })).json()) as { code: string }).code, inv.code, "same code reused");
  assert.equal(await crewOf(a.token), null, "a crew of one isn't shown yet");
  assert.equal((await call("POST", "/v1/crew/join", { token: a.token, body: { code: inv.code } })).status, 400, "own code");
  assert.equal((await call("POST", "/v1/crew/join", { token: b.token, body: { code: "ZZZZZZZZ" } })).status, 400);
  r = await call("POST", "/v1/crew/join", { token: b.token, body: { code: inv.code.toLowerCase().slice(0, 4) + "-" + inv.code.slice(4).toLowerCase() } });
  assert.equal(r.status, 200);
  assert.deepEqual(((await r.json()) as { crew: CrewJson }).crew.members.map((m) => m.name), ["Seemant", "Priya"]);
  assert.equal((await call("POST", "/v1/crew/join", { token: d.token, body: { code: inv.code } })).status, 200);
  assert.equal((await call("POST", "/v1/crew/join", { token: c.token, body: { code: inv.code } })).status, 409, "free crew is full at 3");
  assert.equal((await call("POST", "/v1/crew/invite", { token: b.token })).status, 409, "no room to invite");
  assert.equal((await call("POST", "/v1/crew/leave", { token: d.token })).status, 200);

  // A third person with their own code can't pull someone out of their crew.
  const invC = (await (await call("POST", "/v1/crew/invite", { token: c.token })).json()) as { code: string };
  assert.equal((await call("POST", "/v1/crew/join", { token: a.token, body: { code: invC.code } })).status, 409);

  const ca = (await crewOf(a.token))!;
  assert.equal(ca.ownerId, a.user.id);
  assert.equal(ca.weeklyGoal, 6);

  // Feed: summaries cleaned; the crew sees each other, outsiders see nothing.
  assert.equal((await call("PUT", "/v1/activity", { token: a.token, body: summary })).status, 200);
  const feedB = ((await (await call("GET", "/v1/feed", { token: b.token })).json()) as { items: Record<string, unknown>[] }).items;
  assert.equal(feedB.length, 1);
  assert.equal(feedB[0].userId, a.user.id);
  assert.equal(feedB[0].secret, undefined);
  assert.deepEqual(feedB[0].exercises, [{ name: "Bench press", sets: 4, best: "80×5" }]);
  assert.equal(((await (await call("GET", "/v1/feed", { token: c.token })).json()) as { items: unknown[] }).items.length, 0);

  // Crew goal
  assert.equal((await call("PUT", "/v1/crew/goal", { token: a.token, body: { weeklyGoal: 8 } })).status, 200);
  assert.equal((await call("PUT", "/v1/crew/goal", { token: c.token, body: { weeklyGoal: 8 } })).status, 404);
  assert.equal((await call("PUT", "/v1/crew/goal", { token: a.token, body: { weeklyGoal: 99 } })).status, 400);
  assert.equal((await crewOf(b.token))!.weeklyGoal, 8);

  // Live session: host creates, crew sees it as current, outsider can't connect.
  r = await call("POST", "/v1/live", { token: a.token, body: { title: "Legs", plan: [{ exercise: "Squat", sets: 4 }, { exercise: 5 }] } });
  const session = ((await r.json()) as { session: { id: string; plan: unknown[] } }).session;
  assert.equal(session.plan.length, 1);
  const cur = ((await (await call("GET", "/v1/live/current", { token: b.token })).json()) as { session: { id: string; hostName: string } }).session;
  assert.equal(cur.id, session.id);
  assert.equal(cur.hostName, "Seemant");
  assert.equal((await call("GET", `/v1/live/${session.id}/ws`, { token: c.token })).status, 404);
  assert.equal((await call("GET", `/v1/live/${session.id}/ws`, { token: b.token })).status, 426, "needs a websocket upgrade");
  assert.equal((await call("POST", "/v1/live", { token: c.token, body: {} })).status, 409, "no crew");

  // Delete activity; the owner leaves: crew of one closes, shared data is removed.
  assert.equal((await call("DELETE", "/v1/activity/1790000000000", { token: a.token })).status, 200);
  assert.equal(((await (await call("GET", "/v1/feed", { token: b.token })).json()) as { items: unknown[] }).items.length, 0);
  assert.equal((await call("PUT", "/v1/activity", { token: b.token, body: { ...summary, startedAt: 1_790_100_000_000 } })).status, 200);
  assert.equal((await call("POST", "/v1/crew/leave", { token: a.token })).status, 200);
  const leftover = await env.DB.prepare("SELECT COUNT(*) AS n FROM activity WHERE user_id IN (?, ?)").bind(a.user.id, b.user.id).first<{ n: number }>();
  assert.equal(leftover?.n, 0, "leaving removes shared summaries");
  assert.equal(await crewOf(b.token), null);
  assert.equal(((await (await call("GET", "/v1/live/current", { token: b.token })).json()) as { session: unknown }).session, null, "closing the crew ends live sessions");
  assert.equal((await call("POST", "/v1/crew/leave", { token: a.token })).status, 404);
});

test("crew: a Pro owner can have up to 6; members join free; owner can remove; ownership passes on", async () => {
  const people = await Promise.all(["Owner", "M1", "M2", "M3", "M4", "M5", "M6"].map((n, i) => signInAs(`pro-${i}`, n)));
  const [owner, ...rest] = people;
  await makePro(owner.user.id);
  const inv = (await (await call("POST", "/v1/crew/invite", { token: owner.token })).json()) as { code: string; maxMembers: number };
  assert.equal(inv.maxMembers, 6);
  for (const m of rest.slice(0, 5)) assert.equal((await call("POST", "/v1/crew/join", { token: m.token, body: { code: inv.code } })).status, 200);
  assert.equal((await call("POST", "/v1/crew/join", { token: rest[5].token, body: { code: inv.code } })).status, 409, "full at 6");
  assert.equal((await crewOf(rest[0].token))!.members.length, 6);

  // Only the owner can remove someone; not themselves.
  assert.equal((await call("DELETE", `/v1/crew/members/${rest[1].user.id}`, { token: rest[0].token })).status, 403);
  assert.equal((await call("DELETE", `/v1/crew/members/${owner.user.id}`, { token: owner.token })).status, 404);
  assert.equal((await call("DELETE", `/v1/crew/members/${rest[5].user.id}`, { token: owner.token })).status, 404, "not in the crew");
  assert.equal((await call("DELETE", `/v1/crew/members/${rest[4].user.id}`, { token: owner.token })).status, 200);
  assert.equal(await crewOf(rest[4].token), null);
  // Any member can share the invite while there's room.
  assert.equal((await call("POST", "/v1/crew/invite", { token: rest[0].token })).status, 200);

  // Owner leaves: the longest-standing member takes over; the crew carries on.
  assert.equal((await call("POST", "/v1/crew/leave", { token: owner.token })).status, 200);
  const c = (await crewOf(rest[1].token))!;
  assert.equal(c.ownerId, rest[0].user.id);
  assert.equal(c.members.length, 4);
  assert.equal(c.maxMembers, 3, "the new owner isn't Pro: no new places, nobody removed");
  assert.equal((await call("POST", "/v1/crew/invite", { token: rest[1].token })).status, 409);

  // Deleting an account leaves the crew cleanly.
  assert.equal((await call("DELETE", "/v1/account", { token: rest[0].token })).status, 200);
  assert.equal((await crewOf(rest[1].token))!.ownerId, rest[1].user.id);
});

test("crew: someone with only a code (crew of one) can join another crew", async () => {
  const a = await signInAs("solo-a", "A");
  const b = await signInAs("solo-b", "B");
  const c = await signInAs("solo-c", "C");
  const ia = (await (await call("POST", "/v1/crew/invite", { token: a.token })).json()) as { code: string };
  await call("POST", "/v1/crew/invite", { token: b.token });
  assert.equal((await call("POST", "/v1/crew/join", { token: b.token, body: { code: ia.code } })).status, 200);
  assert.equal((await call("POST", "/v1/crew/join", { token: c.token, body: { code: ia.code } })).status, 200);
  const fresh = (await (await call("POST", "/v1/crew/invite", { token: a.token, body: { fresh: true } })).json()) as { code?: string; error?: string };
  assert.equal(fresh.error, "crew_full");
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
    ["GET", "/v1/crew"], ["POST", "/v1/crew/invite", {}], ["POST", "/v1/crew/join", { code: "ABCDEFGH" }], ["POST", "/v1/crew/leave", {}],
    ["DELETE", `/v1/crew/members/${uuid}`], ["PUT", "/v1/crew/goal", { weeklyGoal: 3 }],
    ["PUT", "/v1/activity", { startedAt: 1_790_000_000_000 }], ["DELETE", "/v1/activity/1790000000000"], ["GET", "/v1/feed"],
    ["POST", "/v1/live", {}], ["GET", "/v1/live/current"], ["GET", `/v1/live/${uuid}/ws`], ["POST", `/v1/live/${uuid}/end`, {}],
    ["GET", "/v1/pro"], ["POST", "/v1/pro/google", { purchaseToken: "token-a-1234567890" }],
    ["PUT", "/v1/crew/sync", { split: null }], ["PUT", "/v1/scores", { period: "2026-11", pct: 1, lifts: 1, sessions: 1 }],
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
  const posts = ["/v1/auth/google", "/v1/auth/apple", "/v1/crew/join", "/v1/crew/invite", "/v1/live", "/v1/pro/google"];
  const puts = ["/v1/activity", "/v1/scores", "/v1/crew/goal", "/v1/crew/sync"];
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
  await env.DB.prepare("INSERT INTO crews (id, owner_id, created_at) VALUES ('00000000-0000-4000-8000-0000000000c1', ?, 1)").bind(me).run();
  await env.DB.prepare("INSERT INTO crew_invites (code, crew_id, created_by, created_at, expires_at) VALUES ('OLDCODE2', '00000000-0000-4000-8000-0000000000c1', ?, 1, 2)").bind(me).run();
  await cleanup(env);
  assert.equal((await env.DB.prepare("SELECT COUNT(*) AS n FROM sessions WHERE user_id = ?").bind(me).first<{ n: number }>())?.n, 0);
  assert.equal((await env.DB.prepare("SELECT COUNT(*) AS n FROM crew_invites WHERE code = 'OLDCODE2'").first<{ n: number }>())?.n, 0);
  assert.equal((await call("GET", "/v1/me", { token: last })).status, 401, "expired sign-in no longer works");
});

test("synced program and fair-fight scores in a crew", async () => {
  const signIn = async (sub_: string, name: string) =>
    (await (await call("POST", "/v1/auth/google", { body: { idToken: await sign({ ...claims(sub_), name }) } })).json()) as { token: string; user: { id: string } };
  const a = await signIn("sync-a", "Seemant");
  const b = await signIn("sync-b", "Priya");
  const c = await signIn("sync-c", "Other");
  const score = { period: "2026-11", pct: 4.83, lifts: 6, sessions: 12 };

  // Not linked yet: scores aren't kept, sync can't be set.
  assert.equal(((await (await call("PUT", "/v1/scores", { token: a.token, body: score })).json()) as { stored: boolean }).stored, false);
  assert.equal((await call("PUT", "/v1/crew/sync", { token: a.token, body: { split: "UPPER_LOWER", days: [1, 3, 5], anchor: "2026-11-23" } })).status, 404);

  const inv = (await (await call("POST", "/v1/crew/invite", { token: a.token })).json()) as { code: string };
  assert.equal((await call("POST", "/v1/crew/join", { token: b.token, body: { code: inv.code } })).status, 200);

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
  for (const body of bad) assert.equal((await call("PUT", "/v1/crew/sync", { token: a.token, body })).status, 400, JSON.stringify(body));
  const r = await call("PUT", "/v1/crew/sync", { token: a.token, body: { split: "UPPER_LOWER", days: [5, 1, 3, 3], anchor: "2026-11-23" } });
  assert.equal(r.status, 200);
  const pb = (await crewOf(b.token))!;
  assert.deepEqual([pb.sync!.split, pb.sync!.days, pb.sync!.anchor, pb.sync!.by], ["UPPER_LOWER", [1, 3, 5], "2026-11-23", a.user.id]);
  assert.equal((await call("PUT", "/v1/crew/sync", { token: c.token, body: { split: null } })).status, 404, "not in a crew");

  // Follow a program together: validated, both see it, it turns the synced split off
  for (const body of [{ programId: "Push Pull!", daysPerWeek: 3 }, { programId: "push_pull_legs", daysPerWeek: 0 }, { programId: "x", daysPerWeek: 3 }, {}]) {
    assert.equal((await call("PUT", "/v1/crew/program", { token: b.token, body })).status, 400, JSON.stringify(body));
  }
  const cp = await call("PUT", "/v1/crew/program", { token: b.token, body: { programId: "first_steps", daysPerWeek: 3 } });
  assert.equal(cp.status, 200);
  const pa = (await crewOf(a.token))!;
  assert.equal(pa.program!.id, "first_steps");
  assert.equal(pa.program!.daysPerWeek, 3);
  assert.equal(pa.program!.by, b.user.id);
  assert.ok(pa.program!.startedAt > 0);
  assert.equal(pa.sync, null);
  assert.equal((await call("PUT", "/v1/crew/program", { token: c.token, body: { programId: null } })).status, 404, "not in a crew");
  assert.equal((await call("PUT", "/v1/crew/program", { token: a.token, body: { programId: null } })).status, 200);
  assert.equal((await crewOf(b.token))!.program, null);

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
  assert.equal((await call("PUT", "/v1/crew/sync", { token: b.token, body: { split: null } })).status, 200);
  assert.equal((await crewOf(a.token))!.sync, null);
  assert.equal((await call("POST", "/v1/crew/leave", { token: a.token })).status, 200);
  const left = await env.DB.prepare("SELECT COUNT(*) AS n FROM fair_scores WHERE user_id IN (?, ?)").bind(a.user.id, b.user.id).first<{ n: number }>();
  assert.equal(left?.n, 0);
});

test("usage pings, crashes, forget and the private numbers page", async () => {
  const id = "0123456789abcdef0123456789abcdef";
  const post = (path: string, body: unknown) =>
    handle(new Request(`https://api.ironcue.app${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }), env, { googleKeys: keys, appleKeys: keys, play: null });
  assert.equal((await post("/v1/t/ping", { install: "nope", platform: "android" })).status, 400);
  assert.equal((await post("/v1/t/ping", { install: id, platform: "windows" })).status, 400);
  assert.equal((await post("/v1/t/ping", { install: id, platform: "android", version: "1.0 (67)" })).status, 200);
  assert.equal((await post("/v1/t/ping", { install: id, platform: "android", workouts: 1 })).status, 200);
  const day = await env.DB.prepare("SELECT workouts FROM install_days WHERE install = ?").bind(id).first<{ workouts: number }>();
  assert.equal(day?.workouts, 1);
  assert.equal((await post("/v1/t/crash", { install: id, platform: "android", message: "NullPointerException", stack: "at a.b(C.kt:1)" })).status, 200);
  assert.equal((await post("/v1/t/crash", { install: id, platform: "android" })).status, 400);

  const get = (path: string, e: Env) => handle(new Request(`https://api.ironcue.app${path}`), e, { googleKeys: keys, appleKeys: keys, play: null });
  const e2 = { ...env, STATS_KEY: "k".repeat(30) };
  const token = (await adminToken(e2.STATS_KEY))!;
  assert.match(token, /^[A-Za-z0-9_-]{43}$/);
  assert.ok(!token.includes("kkkk"), "the key never appears in the address");
  // No key configured, the old address, a wrong token: all the same 404 as any unknown path.
  const unknown = await (await get("/nothing-here", e2)).text();
  for (const [path, e] of [[`/a/${token}`, env], [`/v1/admin/stats?key=${"k".repeat(30)}`, e2], [`/a/${"A".repeat(43)}`, e2], ["/a/short", e2], [`/a/${token}x`, e2]] as const) {
    const r = await get(path, e);
    assert.equal(r.status, 404, path);
    assert.equal(await r.text(), unknown);
  }
  const page = await get(`/a/${token}`, e2);
  assert.equal(page.status, 200);
  assert.equal(page.headers.get("x-robots-tag"), "noindex, nofollow");
  const html = await page.text();
  assert.ok(html.includes("Ironcue numbers") && html.includes("NullPointerException"));
  // Moderation only by POST from the page's forms.
  assert.equal((await get(`/a/${token}/moderate?action=ban&report=1`, e2)).status, 404);
  const j = await get(`/a/${token}/json`, e2);
  const s = (await j.json()) as { installs: { android: number }; workouts: { last7: number }; retention: { installs: number; w4: number | null }[] };
  assert.equal(s.installs.android, 1);
  assert.equal(s.workouts.last7, 1);
  assert.equal(s.retention[0].installs, 1);
  assert.equal(s.retention[0].w4, null); // too early to tell

  assert.equal((await post("/v1/t/forget", { install: id })).status, 200);
  const left = await env.DB.prepare("SELECT (SELECT COUNT(*) FROM installs) + (SELECT COUNT(*) FROM crashes) + (SELECT COUNT(*) FROM install_days) AS n").first<{ n: number }>();
  assert.equal(left?.n, 0);
});


async function signIn(sub: string): Promise<string> {
  const r = await call("POST", "/v1/auth/google", { body: { idToken: await sign(claims(sub)) } });
  return ((await r.json()) as { token: string }).token;
}

test("public profile, posts, follow, like, block, report and moderation", async () => {
  const a = await signIn("soc-a"), b = await signIn("soc-b"), c = await signIn("soc-c"), d = await signIn("soc-d");
  const workout = { startedAt: Date.now() - 3_600_000, title: "Push day", minutes: 50, sets: 12, volumeKg: 4000, exercises: [{ name: "Bench", sets: 4, best: "80 kg × 5" }], records: [] };

  // Posting needs a public profile.
  assert.equal((await call("POST", "/v1/social/posts", { token: a, body: { summary: workout } })).status, 403);
  assert.equal((await call("PUT", "/v1/social/profile", { token: a, body: { username: "ab", displayName: "A", public: true } })).status, 400);
  assert.equal((await call("PUT", "/v1/social/profile", { token: a, body: { username: "admin", displayName: "A", public: true } })).status, 400);
  assert.equal((await call("PUT", "/v1/social/profile", { token: a, body: { username: "lifter_a", displayName: "sh1t head", public: true } })).status, 400);
  assert.equal((await call("PUT", "/v1/social/profile", { token: a, body: { username: "Lifter_A", displayName: "Alex", public: true } })).status, 200);
  assert.equal((await call("PUT", "/v1/social/profile", { token: b, body: { username: "lifter_a", displayName: "B", public: true } })).status, 409);
  for (const [t, u] of [[b, "lifter_b"], [c, "lifter_c"], [d, "lifter_d"]]) {
    assert.equal((await call("PUT", "/v1/social/profile", { token: t, body: { username: u, displayName: u, public: true } })).status, 200);
  }

  assert.equal((await call("POST", "/v1/social/posts", { token: a, body: { summary: workout, caption: "visit www.spam.com" } })).status, 400);
  assert.equal((await call("POST", "/v1/social/posts", { token: a, body: { summary: workout, caption: "fuck yeah" } })).status, 400);
  const posted = await call("POST", "/v1/social/posts", { token: a, body: { summary: workout, caption: "New bench record!" } });
  assert.equal(posted.status, 200);
  const postId = ((await posted.json()) as { id: string }).id;

  // Discover shows it to everyone; Following only after following.
  type Feed = { posts: { id: string; caption: string; likes: number; liked: boolean; username: string; mine: boolean }[] };
  const discover = (await (await call("GET", "/v1/social/feed?kind=discover", { token: b })).json()) as Feed;
  assert.ok(discover.posts.some((p) => p.id === postId && p.username === "lifter_a" && !p.mine));
  let following = (await (await call("GET", "/v1/social/feed", { token: b })).json()) as Feed;
  assert.ok(!following.posts.some((p) => p.id === postId));
  assert.equal((await call("POST", "/v1/social/follow", { token: b, body: { username: "lifter_a" } })).status, 200);
  following = (await (await call("GET", "/v1/social/feed", { token: b })).json()) as Feed;
  assert.ok(following.posts.some((p) => p.id === postId));

  assert.equal((await call("PUT", `/v1/social/likes/${postId}`, { token: b })).status, 200);
  following = (await (await call("GET", "/v1/social/feed", { token: b })).json()) as Feed;
  const mine = following.posts.find((p) => p.id === postId)!;
  assert.equal(mine.likes, 1);
  assert.equal(mine.liked, true);

  const page = (await (await call("GET", "/v1/social/users/lifter_a", { token: b })).json()) as { followers: number; isFollowing: boolean; posts: unknown[] };
  assert.equal(page.followers, 1);
  assert.equal(page.isFollowing, true);
  assert.equal(page.posts.length, 1);

  // Blocking hides both ways and removes the follow.
  assert.equal((await call("POST", "/v1/social/block", { token: a, body: { username: "lifter_b" } })).status, 200);
  assert.equal((await call("GET", "/v1/social/users/lifter_a", { token: b })).status, 404);
  const afterBlock = (await (await call("GET", "/v1/social/feed?kind=discover", { token: b })).json()) as Feed;
  assert.ok(!afterBlock.posts.some((p) => p.id === postId));
  const prof = (await (await call("GET", "/v1/social/profile", { token: a })).json()) as { blocked: string[] };
  assert.deepEqual(prof.blocked, ["lifter_b"]);
  assert.equal((await call("POST", "/v1/social/unblock", { token: a, body: { username: "lifter_b" } })).status, 200);

  // Three different reports hide the post until it's reviewed.
  for (const t of [b, c, d]) assert.equal((await call("POST", "/v1/social/report", { token: t, body: { postId, reason: "offensive" } })).status, 200);
  assert.equal((await call("POST", "/v1/social/report", { token: b, body: { postId, reason: "nonsense" } })).status, 400);
  const hidden = (await (await call("GET", "/v1/social/feed?kind=discover", { token: c })).json()) as Feed;
  assert.ok(!hidden.posts.some((p) => p.id === postId));

  const e2 = { ...env, STATS_KEY: "m".repeat(30) };
  const base = `https://api.ironcue.app/a/${(await adminToken(e2.STATS_KEY))!}`;
  const deps = { googleKeys: keys, appleKeys: keys, play: null };
  const html = await (await handle(new Request(base), e2, deps)).text();
  assert.ok(html.includes("Reports to review") && html.includes("lifter_a") && html.includes('method="post"'));
  const j = (await (await handle(new Request(`${base}/json`), e2, deps)).json()) as { reports: { id: number }[] };
  const form = new FormData();
  form.set("action", "dismiss");
  form.set("report", String(j.reports[0].id));
  const back = await handle(new Request(`${base}/moderate`, { method: "POST", body: form }), e2, deps);
  assert.equal(back.status, 303);
  assert.equal(back.headers.get("location"), new URL(base).pathname);
  const shown = (await (await call("GET", "/v1/social/feed?kind=discover", { token: c })).json()) as Feed;
  assert.ok(shown.posts.some((p) => p.id === postId), "dismissing the report shows the post again");

  // Turning the profile off removes posts; deleting the account removes everything social.
  assert.equal((await call("DELETE", "/v1/social/profile", { token: a })).status, 200);
  const gone = (await (await call("GET", "/v1/social/feed?kind=discover", { token: c })).json()) as Feed;
  assert.ok(!gone.posts.some((p) => p.id === postId));
  assert.equal((await call("DELETE", "/v1/account", { token: d })).status, 200);
  const left = await env.DB.prepare("SELECT COUNT(*) AS n FROM profiles WHERE username = 'lifter_d'").first<{ n: number }>();
  assert.equal(left?.n, 0);
});

test("share links for routines and programs", async () => {
  const t = await signIn("share-a");
  assert.equal((await call("POST", "/v1/share", { token: t, body: { kind: "routine", data: { name: "", items: [] } } })).status, 400);
  const r = await call("POST", "/v1/share", { token: t, body: { kind: "routine", data: { name: "Push day", items: [{ name: "Barbell Bench Press", sets: 3, reps: 10 }, { name: "Cable Pushdown", sets: 99, reps: 12 }] } } });
  assert.equal(r.status, 200);
  const { code, url } = (await r.json()) as { code: string; url: string };
  assert.match(code, /^[A-Z2-9]{8}$/);
  assert.equal(url, `https://ironcue.app/r/?c=${code}`);
  const again = (await (await call("POST", "/v1/share", { token: t, body: { kind: "routine", data: { name: "Push day", items: [{ name: "Barbell Bench Press", sets: 3, reps: 10 }, { name: "Cable Pushdown", sets: 99, reps: 12 }] } } })).json()) as { code: string };
  assert.equal(again.code, code, "same routine, same link");
  const got = await call("GET", `/v1/share/${code}`);
  assert.equal(got.status, 200);
  assert.equal(got.headers.get("access-control-allow-origin"), "https://ironcue.app");
  const s = (await got.json()) as { kind: string; data: { name: string; items: { sets: number }[] } };
  assert.equal(s.kind, "routine");
  assert.equal(s.data.items[1].sets, 10, "sets are capped");
  assert.equal((await call("GET", "/v1/share/ZZZZZZZZ")).status, 404);
  const p = await call("POST", "/v1/share", { token: t, body: { kind: "program", data: { id: "push_pull_legs", daysPerWeek: 3 } } });
  assert.equal(p.status, 200);
});

test("lifetime Pro (one-time purchase)", async () => {
  const t = await signIn("life-a");
  const me = (await (await call("GET", "/v1/me", { token: t })).json()) as { user: { id: string } };
  const { proAccountTag } = await import("../src/play.ts");
  playProducts.set("lifetime-token-123", {
    state: "LIFETIME", productId: "ironcue_pro_lifetime", expiresAt: 9_000_000_000_000, autoRenew: false, acknowledged: false,
    obfuscatedAccountId: await proAccountTag(me.user.id), test: true, linkedPurchaseToken: null,
  });
  const r = await call("POST", "/v1/pro/google", { token: t, body: { purchaseToken: "lifetime-token-123", productId: "ironcue_pro_lifetime" } });
  assert.equal(r.status, 200);
  const st = (await r.json()) as { pro: boolean; autoRenew: boolean };
  assert.equal(st.pro, true);
  assert.equal(st.autoRenew, false);
  assert.ok(acked.includes("lifetime-token-123"));
  assert.equal((await call("POST", "/v1/pro/google", { token: t, body: { purchaseToken: "lifetime-token-123", productId: "something_else" } })).status, 400);
});

test("community: search, suggestions, boards, challenges, privacy and validation", async () => {
  env.DATA_KEY = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64");
  const a = await signIn("com-a"), b = await signIn("com-b"), c = await signIn("com-c"), hidden = await signIn("com-h");
  const prof = (t: string, body: Record<string, unknown>) => call("PUT", "/v1/social/profile", { token: t, body: { public: true, ...body } });
  assert.equal((await prof(a, { username: "maya_r", displayName: "Maya", gym: "Downtown Fitness", onBoards: true })).status, 200);
  assert.equal((await prof(b, { username: "dev_k", displayName: "Dev", gym: "downtown  FITNESS!", onBoards: true })).status, 200);
  assert.equal((await prof(c, { username: "lea_p", displayName: "Léa‮evil", onBoards: false })).status, 200);
  assert.equal((await prof(hidden, { username: "secret_sam", displayName: "Sam", discoverable: false })).status, 200);
  // Gym names: no links, not empty after cleaning.
  assert.equal((await prof(c, { username: "lea_p", displayName: "Léa", gym: "www.gym.com" })).status, 400);
  assert.equal((await prof(c, { username: "lea_p", displayName: "Léa", gym: "!!" })).status, 400);

  // The gym is encrypted at rest, and the plain name is nowhere in the row.
  const row = await env.DB.prepare("SELECT gym_enc, gym_tag, display_name FROM profiles WHERE username = 'maya_r'").first<{ gym_enc: string; gym_tag: string }>();
  assert.ok(row!.gym_enc.startsWith("v1.") && !row!.gym_enc.toLowerCase().includes("downtown"));
  const rowB = await env.DB.prepare("SELECT gym_tag FROM profiles WHERE username = 'dev_k'").first<{ gym_tag: string }>();
  assert.equal(rowB!.gym_tag, row!.gym_tag, "same gym, written differently, matches");
  // Moving the sealed value to another account doesn't decrypt (bound to its owner).
  await env.DB.prepare("UPDATE profiles SET gym_enc = ? WHERE username = 'lea_p'").bind(row!.gym_enc).run();
  type Me = { profile: { gym: string | null; onBoards: boolean; discoverable: boolean } };
  assert.equal(((await (await call("GET", "/v1/social/profile", { token: c })).json()) as Me).profile.gym, null);
  assert.equal(((await (await call("GET", "/v1/social/profile", { token: a })).json()) as Me).profile.gym, "Downtown Fitness");
  // Display names lose direction-override characters.
  const lea = await env.DB.prepare("SELECT display_name FROM profiles WHERE username = 'lea_p'").first<{ display_name: string }>();
  assert.ok(!lea!.display_name.includes("‮"));

  // Search: people who chose to be findable only; never ids or emails; query is sanitized.
  type People = { people: Array<Record<string, unknown>> };
  const s1 = (await (await call("GET", "/v1/social/search?q=%40Maya", { token: b })).json()) as People;
  assert.deepEqual(s1.people.map((p) => p.username), ["maya_r"]);
  assert.deepEqual(Object.keys(s1.people[0]).sort(), ["displayName", "isFollowing", "level", "official", "username"]);
  const s2 = (await (await call("GET", "/v1/social/search?q=sam", { token: b })).json()) as People;
  assert.equal(s2.people.length, 0, "not findable = not in search");
  const s3 = (await (await call("GET", "/v1/social/search?q=%25", { token: b })).json()) as People;
  assert.equal(s3.people.length, 0, "wildcards are not a query");
  const s4 = (await (await call("GET", "/v1/social/search?q=downtown%20fitness", { token: c })).json()) as People;
  assert.deepEqual(s4.people.map((p) => p.username).sort(), ["dev_k", "maya_r"], "exact gym name finds people there");
  assert.equal((await call("GET", "/v1/social/search?q=maya")).status, 401);

  // No username probing: blocking or reporting a private or missing account answers the same.
  for (const u of ["secret_sam", "nobody_here"]) {
    assert.equal((await call("POST", "/v1/social/block", { token: a, body: { username: u } })).status, 200);
    assert.equal((await call("POST", "/v1/social/report", { token: a, body: { username: u, reason: "spam" } })).status, 200);
  }
  assert.equal((await call("GET", "/v1/social/users/secret_sam", { token: b })).status, 200, "not findable is still a public page");
  await call("POST", "/v1/social/unblock", { token: a, body: { username: "secret_sam" } });

  // Stats: validated, clamped, and stored only as far as allowed.
  const stats = (t: string, st: Record<string, unknown>, challenges?: Record<string, unknown>) =>
    call("PUT", "/v1/social/stats", { token: t, body: { stats: st, ...(challenges ? { challenges } : {}) } });
  const good = { level: 9, goal: 4, days: 0b0010101, streak: 30, improvePct: 12.5, workouts30: 14, experience: "intermediate", programId: "ppl" };
  assert.equal((await stats(a, { ...good, level: "9" })).status, 400, "strings are not numbers");
  assert.equal((await stats(a, { ...good, programId: "<script>" })).status, 400);
  assert.equal((await stats(a, { ...good, experience: "god" })).status, 200);
  assert.equal((await stats(a, good)).status, 200);
  assert.equal((await stats(b, { ...good, improvePct: 95, streak: 2, programId: "ppl", days: 0b0010110 })).status, 200);
  assert.equal((await stats(c, { ...good, programId: "ppl" })).status, 200);
  const sa = await env.DB.prepare("SELECT streak FROM social_stats s JOIN profiles p ON p.user_id = s.user_id WHERE p.username = 'maya_r'").first<{ streak: number }>();
  assert.equal(sa!.streak, 1, "a brand-new account can't claim a 30-week streak");
  const sc = await env.DB.prepare("SELECT streak, improve_pct FROM social_stats s JOIN profiles p ON p.user_id = s.user_id WHERE p.username = 'lea_p'").first<{ streak: number; improve_pct: number | null }>();
  assert.equal(sc!.streak, 0);
  assert.equal(sc!.improve_pct, null, "boards off = board numbers not kept");

  // Boards: only people who opted in; impossible improvements left out.
  type Board = { entries: Array<{ username: string; value: number }>; you: { rank: number } | null; onBoards: boolean };
  const bc = (await (await call("GET", "/v1/social/boards?kind=consistent", { token: c })).json()) as Board;
  assert.deepEqual(bc.entries.map((e) => e.username).sort(), ["dev_k", "maya_r"]);
  assert.equal(bc.you, null);
  const bi = (await (await call("GET", "/v1/social/boards?kind=improvers&scope=gym", { token: a })).json()) as Board;
  assert.deepEqual(bi.entries.map((e) => e.username), ["maya_r"], "95% in a month is not believable");
  assert.equal(bi.you?.rank, 1);
  // "Next to pass": the closest score above yours (a number and a rank, never a name).
  type You = { you: { rank: number; value: number; next: { rank: number; value: number } | null } | null };
  const ba = (await (await call("GET", "/v1/social/boards?kind=consistent", { token: a })).json()) as You;
  const bb = (await (await call("GET", "/v1/social/boards?kind=consistent", { token: b })).json()) as You;
  assert.equal(bb.you?.rank, 1);
  assert.equal(bb.you?.next, null, "nobody ahead of first place");
  // New accounts are capped at the same streak here, so they tie: a tie is not "ahead".
  assert.deepEqual(ba.you?.next, bb.you!.value > ba.you!.value ? { rank: 1, value: bb.you!.value } : null);
  await env.DB.prepare("UPDATE social_stats SET streak = 5 WHERE user_id = (SELECT user_id FROM profiles WHERE username = 'dev_k')").run();
  const ba2 = (await (await call("GET", "/v1/social/boards?kind=consistent", { token: a })).json()) as You;
  assert.deepEqual(ba2.you?.next, { rank: 1, value: 5 });
  assert.equal(ba2.you?.rank, 2);

  // Suggestions come with a reason and never repeat people you follow.
  type Sug = { people: Array<{ username: string; reason: string }> };
  const sug = (await (await call("GET", "/v1/social/suggestions", { token: b })).json()) as Sug;
  assert.ok(sug.people.some((p) => p.username === "maya_r" && p.reason === "program"));
  assert.ok(!sug.people.some((p) => p.username === "secret_sam"));
  await call("POST", "/v1/social/follow", { token: b, body: { username: "maya_r" } });
  const sug2 = (await (await call("GET", "/v1/social/suggestions", { token: b })).json()) as Sug;
  assert.ok(!sug2.people.some((p) => p.username === "maya_r"));

  // Turning boards off removes board numbers at once.
  assert.equal((await prof(b, { username: "dev_k", displayName: "Dev", onBoards: false })).status, 200);
  const sb = await env.DB.prepare("SELECT streak, improve_pct FROM social_stats s JOIN profiles p ON p.user_id = s.user_id WHERE p.username = 'dev_k'").first<{ streak: number; improve_pct: number | null }>();
  assert.equal(sb!.streak, 0);
  assert.equal(sb!.improve_pct, null);

  // Challenges: this month only, progress capped by the calendar, badge when done.
  type Ch = { month: string; challenges: Array<{ id: string; kind: string; joined: boolean; progress: number; members: number }>; badges: string[] };
  const ch = (await (await call("GET", "/v1/social/challenges", { token: a })).json()) as Ch;
  const w = ch.challenges.find((x) => x.kind === "workouts")!;
  assert.equal((await call("POST", "/v1/social/challenges/join", { token: a, body: { id: "1999-01-workouts" } })).status, 400);
  assert.equal((await call("POST", "/v1/social/challenges/join", { token: a, body: { id: w.id } })).status, 200);
  await call("PUT", "/v1/social/stats", { token: a, body: { challenges: { [w.id]: 9999, "1999-01-sets": 5 } } });
  const ch2 = (await (await call("GET", "/v1/social/challenges", { token: a })).json()) as Ch;
  const w2 = ch2.challenges.find((x) => x.kind === "workouts")!;
  const day = new Date().getUTCDate();
  assert.equal(w2.progress, Math.min(9999, 3 * day));
  assert.equal(w2.members, 1);
  assert.equal(ch2.badges.length, w2.progress >= 12 ? 1 : 0);

  // Copy workout needs reps: posts keep sets and reps per exercise.
  const workout = { startedAt: Date.now() - 3_600_000, title: "Push day", minutes: 50, sets: 12, volumeKg: 4000, exercises: [{ name: "Bench​ press", sets: 4, reps: 6, best: "80 kg × 5" }], records: [] };
  const posted = (await (await call("POST", "/v1/social/posts", { token: a, body: { summary: workout } })).json()) as { id: string };
  const page = (await (await call("GET", "/v1/social/users/maya_r", { token: b })).json()) as { gym: string; programId: string; streak: number; posts: Array<{ id: string; workout: { exercises: Array<{ name: string; reps: number }> } }> };
  const p = page.posts.find((x) => x.id === posted.id)!;
  assert.equal(p.workout.exercises[0].reps, 6);
  assert.equal(p.workout.exercises[0].name, "Bench press", "zero-width characters removed");
  assert.equal(page.gym, "Downtown Fitness");
  assert.equal(page.programId, "ppl");

  // Routine search finds shared routines of findable people only.
  await call("POST", "/v1/share", { token: a, body: { kind: "routine", data: { name: "Maya's Push", items: [{ name: "Bench", sets: 4, reps: 6 }] } } });
  await call("POST", "/v1/share", { token: hidden, body: { kind: "routine", data: { name: "Secret Push", items: [{ name: "Bench", sets: 4, reps: 6 }] } } });
  const rs = (await (await call("GET", "/v1/social/search?q=push&kind=routines", { token: c })).json()) as { routines: Array<{ name: string; by: string }> };
  assert.deepEqual(rs.routines.map((r) => r.by), ["maya_r"]);

  // Activity inbox: followers, likes grouped per post, badges, posts from people you follow; blocked people never appear.
  await call("PUT", `/v1/social/likes/${posted.id}`, { token: b });
  await call("PUT", `/v1/social/likes/${posted.id}`, { token: c });
  await call("POST", "/v1/social/follow", { token: c, body: { username: "maya_r" } });
  type Act = { items: Array<{ kind: string; username?: string; count?: number; names?: string[] }> };
  const act = (await (await call("GET", "/v1/social/activity", { token: a })).json()) as Act;
  const likesItem = act.items.find((i) => i.kind === "likes")!;
  assert.equal(likesItem.count, 2);
  assert.ok(act.items.some((i) => i.kind === "follow" && i.username === "lea_p"));
  assert.ok(!JSON.stringify(act).includes("user_id"));
  await call("POST", "/v1/social/block", { token: a, body: { username: "lea_p" } });
  const act2 = (await (await call("GET", "/v1/social/activity", { token: a })).json()) as Act;
  assert.ok(!act2.items.some((i) => i.username === "lea_p"));
  assert.equal(act2.items.find((i) => i.kind === "likes")!.count, 1, "a blocked person's like isn't shown");
  const fromB = (await (await call("GET", "/v1/social/activity", { token: b })).json()) as Act;
  assert.ok(fromB.items.some((i) => i.kind === "post" && i.username === "maya_r"));
  assert.equal((await call("GET", "/v1/social/activity")).status, 401);

  // "Let people copy my workouts" off: others get no reps and copyable=false; the owner still sees everything.
  type FeedPost = { id: string; copyable: boolean; workout: { exercises: Array<{ reps?: number }> } };
  const pageOf = async (t: string) => (await (await call("GET", "/v1/social/users/maya_r", { token: t })).json()) as { posts: FeedPost[] };
  assert.equal((await pageOf(b)).posts.find((x) => x.id === posted.id)!.copyable, true);
  assert.equal((await prof(a, { username: "maya_r", displayName: "Maya", gym: "Downtown Fitness", onBoards: true, allowCopy: false })).status, 200);
  const noCopy = (await pageOf(b)).posts.find((x) => x.id === posted.id)!;
  assert.equal(noCopy.copyable, false);
  assert.equal(noCopy.workout.exercises[0].reps, undefined, "reps are not sent when copying is off");
  assert.equal((await pageOf(a)).posts.find((x) => x.id === posted.id)!.workout.exercises[0].reps, 6, "the owner still sees them");
  await prof(a, { username: "maya_r", displayName: "Maya", gym: "Downtown Fitness", onBoards: true, allowCopy: true });

  // Discover only shows people who chose to be findable.
  await call("POST", "/v1/social/posts", { token: hidden, body: { summary: { ...workout, startedAt: Date.now() - 7_200_000 } } });
  type Feed2 = { posts: Array<{ username: string }> };
  const disc = (await (await call("GET", "/v1/social/feed?kind=discover", { token: b })).json()) as Feed2;
  assert.ok(!disc.posts.some((x) => x.username === "secret_sam"));

  // Deleting the workout in the app removes its post (and its likes) with the crew summary.
  assert.equal((await call("DELETE", `/v1/activity/${workout.startedAt}`, { token: a })).status, 200);
  assert.ok(!(await pageOf(b)).posts.some((x) => x.id === posted.id));
  const leftLikes = await env.DB.prepare("SELECT COUNT(*) AS n FROM likes WHERE post_id = ?").bind(posted.id).first<{ n: number }>();
  assert.equal(leftLikes!.n, 0);

  // Challenge badge goes away again if deleted workouts drop the count under the target this month.
  if (day >= 4) {
    await call("PUT", "/v1/social/stats", { token: a, body: { challenges: { [w.id]: 12 } } });
    assert.equal(((await (await call("GET", "/v1/social/challenges", { token: a })).json()) as Ch).badges.length, 1);
    await call("PUT", "/v1/social/stats", { token: a, body: { challenges: { [w.id]: 11 } } });
    assert.equal(((await (await call("GET", "/v1/social/challenges", { token: a })).json()) as Ch).badges.length, 0);
  }

  // Deleting the profile removes stats and challenge entries too.
  await call("DELETE", "/v1/social/profile", { token: a });
  const gone = await env.DB.prepare("SELECT (SELECT COUNT(*) FROM social_stats WHERE user_id = u.id) + (SELECT COUNT(*) FROM challenge_members WHERE user_id = u.id) AS n FROM users u JOIN identities i ON i.user_id = u.id WHERE i.subject = 'com-a'").first<{ n: number }>();
  assert.equal(gone!.n, 0);
  env.DATA_KEY = undefined;
});

test("top 3 lifts on a profile: opt-in, validated, hidden again", async () => {
  const a = await signIn("top-a"), b = await signIn("top-b");
  for (const [t, u] of [[a, "top_lifter_a"], [b, "top_lifter_b"]]) {
    assert.equal((await call("PUT", "/v1/social/profile", { token: t, body: { username: u, displayName: u, public: true } })).status, 200);
  }
  const at = Date.now() - 86_400_000;
  type Page = { topLifts: { name: string; kg: number; reps: number }[] | null };
  let page = (await (await call("GET", "/v1/social/users/top_lifter_a", { token: b })).json()) as Page;
  assert.equal(page.topLifts, null);
  // Bad input is refused.
  for (const lifts of [
    [{ name: "Bench", kg: 9999, reps: 5, at }],
    [{ name: "Bench", kg: 80, reps: 0, at }],
    [{ name: "Bench", kg: 80, reps: 5, at: Date.now() + 9e9 }],
    [{ name: "fuck", kg: 80, reps: 5, at }],
    [{ name: "www.spam.com", kg: 80, reps: 5, at }],
    [{ name: "Bench", kg: 80, reps: 5, at }, { name: "bench", kg: 80, reps: 5, at }],
    Array.from({ length: 4 }, (_, i) => ({ name: `Lift ${i}`, kg: 50, reps: 5, at })),
    "nope",
  ]) assert.equal((await call("PUT", "/v1/social/top-lifts", { token: a, body: { lifts } })).status, 400, JSON.stringify(lifts));
  assert.equal((await call("PUT", "/v1/social/top-lifts", { token: a, body: { lifts: [{ name: "Bench Press", kg: 72.5, reps: 6, at }, { name: "Back Squat", kg: 100, reps: 5, at }] } })).status, 200);
  page = (await (await call("GET", "/v1/social/users/top_lifter_a", { token: b })).json()) as Page;
  assert.deepEqual(page.topLifts?.map((l) => l.name), ["Bench Press", "Back Squat"]);
  assert.equal(page.topLifts?.[0].kg, 72.5);
  assert.equal((await call("PUT", "/v1/social/top-lifts", { token: a, body: { lifts: null } })).status, 200);
  page = (await (await call("GET", "/v1/social/users/top_lifter_a", { token: b })).json()) as Page;
  assert.equal(page.topLifts, null);
  assert.equal((await call("PUT", "/v1/social/top-lifts", { body: { lifts: null } })).status, 401);
});

test("community 2.0: audience, reactions, comments, mute, fake reports", async () => {
  const a = await signIn("c2-a"), b = await signIn("c2-b"), c = await signIn("c2-c"), d = await signIn("c2-d"), e = await signIn("c2-e");
  for (const [t, u] of [[a, "c2_a"], [b, "c2_b"], [c, "c2_c"], [d, "c2_d"], [e, "c2_e"]]) {
    assert.equal((await call("PUT", "/v1/social/profile", { token: t, body: { username: u, displayName: u, public: true } })).status, 200);
  }
  const w = (min: number) => ({ startedAt: Date.now() - min * 60_000, title: "Push", minutes: 40, sets: 10, volumeKg: 3000, exercises: [], records: ["Bench 80 kg × 5"],
    badges: [{ key: "streak_4", tier: 1 }, { key: "BAD KEY" }], live: false });
  type Post = { id: string; reactions: Record<string, number>; myReactions: string[]; comments: number; canComment: boolean; audience?: string; workout?: { badges?: unknown[]; live?: boolean } };
  type Feed = { posts: Post[] };
  // b follows a; c follows nobody.
  assert.equal((await call("POST", "/v1/social/follow", { token: b, body: { username: "c2_a" } })).status, 200);
  const pub = ((await (await call("POST", "/v1/social/posts", { token: a, body: { summary: w(300) } })).json()) as { id: string }).id;
  const fol = ((await (await call("POST", "/v1/social/posts", { token: a, body: { summary: w(200), audience: "followers", comments: "everyone" } })).json()) as { id: string }).id;
  const page = async (t: string) => ((await (await call("GET", "/v1/social/users/c2_a?v=2", { token: t })).json()) as Feed).posts;
  // Followers-only: b sees it, c doesn't (feed, profile, comments, reactions).
  assert.ok((await page(b)).some((p) => p.id === fol));
  assert.ok(!(await page(c)).some((p) => p.id === fol));
  const disc = ((await (await call("GET", "/v1/social/feed?kind=discover", { token: b })).json()) as Feed).posts;
  assert.ok(!disc.some((p) => p.id === fol));
  assert.equal((await call("GET", `/v1/social/posts/${fol}/comments`, { token: c })).status, 404);
  assert.equal((await call("PUT", `/v1/social/posts/${fol}/reactions/fire`, { token: c })).status, 404);
  // Badges kept (bad keys dropped); "added later" kept; the author sees the audience, others don't.
  const mineFol = (await page(a)).find((p) => p.id === fol)!;
  assert.equal(mineFol.audience, "followers");
  assert.deepEqual(mineFol.workout?.badges, [{ key: "streak_4", tier: 1 }]);
  assert.equal(mineFol.workout?.live, false);
  assert.equal((await page(b)).find((p) => p.id === fol)!.audience, undefined);

  // Reactions: not on your own post; counted once per person.
  assert.equal((await call("PUT", `/v1/social/posts/${pub}/reactions/fire`, { token: a })).status, 404);
  assert.equal((await call("PUT", `/v1/social/posts/${pub}/reactions/fire`, { token: b })).status, 200);
  assert.equal((await call("PUT", `/v1/social/posts/${pub}/reactions/fire`, { token: b })).status, 200);
  assert.equal((await call("PUT", `/v1/social/posts/${pub}/reactions/strong`, { token: c })).status, 200);
  let p = (await page(b)).find((x) => x.id === pub)!;
  assert.deepEqual(p.reactions, { strong: 1, fire: 1, clap: 0 });
  assert.deepEqual(p.myReactions, ["fire"]);

  // Comments: default "followers": c can't, b can; filter, links and length enforced.
  assert.equal((await call("POST", `/v1/social/posts/${pub}/comments`, { token: c, body: { text: "Nice!" } })).status, 403);
  assert.equal((await call("POST", `/v1/social/posts/${pub}/comments`, { token: b, body: { text: "you b1tch" } })).status, 400);
  assert.equal((await call("POST", `/v1/social/posts/${pub}/comments`, { token: b, body: { text: "see www.spam.com" } })).status, 400);
  assert.equal((await call("POST", `/v1/social/posts/${pub}/comments`, { token: b, body: { text: "   " } })).status, 400);
  const cm = await call("POST", `/v1/social/posts/${pub}/comments`, { token: b, body: { text: "Strong set! " + "x".repeat(400) } });
  assert.equal(cm.status, 200);
  const cid = ((await cm.json()) as { id: string }).id;
  type Comments = { comments: { id: string; text: string; canDelete: boolean; mine: boolean }[] };
  let list = ((await (await call("GET", `/v1/social/posts/${pub}/comments`, { token: a })).json()) as Comments).comments;
  assert.equal(list.length, 1);
  assert.equal(list[0].text.length, 300);
  assert.equal(list[0].canDelete, true);  // the author of the post
  assert.equal(((await (await call("GET", `/v1/social/posts/${pub}/comments`, { token: c })).json()) as Comments).comments[0].canDelete, false);
  // Everyone may comment on the second post; the owner turns comments off.
  assert.equal((await call("POST", `/v1/social/posts/${fol}/comments`, { token: b, body: { text: "Go!" } })).status, 200);
  assert.equal((await call("PUT", `/v1/social/posts/${fol}/settings`, { token: b, body: { comments: "off" } })).status, 404);
  assert.equal((await call("PUT", `/v1/social/posts/${fol}/settings`, { token: a, body: { comments: "off" } })).status, 200);
  assert.equal((await call("POST", `/v1/social/posts/${fol}/comments`, { token: b, body: { text: "Again" } })).status, 403);
  // Blocked people never see each other's comments.
  assert.equal((await call("POST", "/v1/social/block", { token: c, body: { username: "c2_b" } })).status, 200);
  assert.equal(((await (await call("GET", `/v1/social/posts/${pub}/comments`, { token: c })).json()) as Comments).comments.length, 0);
  // Delete: c can't, a (post owner) can.
  assert.equal((await call("DELETE", `/v1/social/comments/${cid}`, { token: c })).status, 404);
  assert.equal((await call("DELETE", `/v1/social/comments/${cid}`, { token: a })).status, 200);
  p = (await page(b)).find((x) => x.id === pub)!;
  assert.equal(p.comments, 0);

  // Mute: b no longer sees a in Following; a's profile still opens.
  assert.equal((await call("POST", "/v1/social/mute", { token: b, body: { username: "c2_a" } })).status, 200);
  const following = ((await (await call("GET", "/v1/social/feed", { token: b })).json()) as Feed).posts;
  assert.ok(!following.some((x) => x.id === pub));
  assert.ok((await page(b)).some((x) => x.id === pub));
  assert.deepEqual(((await (await call("GET", "/v1/social/muted", { token: b })).json()) as { muted: string[] }).muted, ["c2_a"]);
  assert.equal((await call("POST", "/v1/social/unmute", { token: b, body: { username: "c2_a" } })).status, 200);

  // Three "looks fake" reports from different people: quietly off the boards.
  for (const t of [c, d, e]) assert.equal((await call("POST", "/v1/social/report", { token: t, body: { postId: pub, reason: "fake" } })).status, 200);
  const held = await env.DB.prepare("SELECT boards_hold FROM profiles WHERE username = 'c2_a'").first<{ boards_hold: number }>();
  assert.equal(held?.boards_hold, 1);
  // Activity: a sees the comment; b sees a's record as a kudos item.
  type Act = { items: { kind: string }[] };
  assert.ok(((await (await call("GET", "/v1/social/activity", { token: b })).json()) as Act).items.some((i) => i.kind === "record"));
});

test("community 3: duels, who-can-duel, own challenges, compare radar", async () => {
  const a = await signIn("c3-a"), b = await signIn("c3-b"), c = await signIn("c3-c"), d = await signIn("c3-d");
  for (const [t, u] of [[a, "c3_a"], [b, "c3_b"], [c, "c3_c"], [d, "c3_d"]]) {
    assert.equal((await call("PUT", "/v1/social/profile", { token: t, body: { username: u, displayName: u, public: true } })).status, 200);
  }
  await call("POST", "/v1/social/follow", { token: a, body: { username: "c3_b" } });
  type Duel = { id: string; status: string; incoming: boolean; mine: number; theirs: number; result: string | null };
  const list = async (t: string) => ((await (await call("GET", "/v1/social/duels", { token: t })).json()) as { duels: Duel[]; setting: string });
  // Default: only followers can duel you. a follows b → ok; c doesn't → same 404 as an unknown name.
  assert.equal((await call("POST", "/v1/social/duels", { token: c, body: { username: "c3_b", metric: "workouts", days: 7 } })).status, 404);
  assert.equal((await call("POST", "/v1/social/duels", { token: c, body: { username: "nobody_here", metric: "workouts", days: 7 } })).status, 404);
  for (const body of [{ username: "c3_b", metric: "kg", days: 7 }, { username: "c3_b", metric: "sets", days: 5 }, { username: "c3_a", metric: "sets", days: 7 }]) {
    assert.ok([400, 404].includes((await call("POST", "/v1/social/duels", { token: a, body })).status), JSON.stringify(body));
  }
  const r = await call("POST", "/v1/social/duels", { token: a, body: { username: "c3_b", metric: "sets", days: 7 } });
  assert.equal(r.status, 200);
  const id = ((await r.json()) as { id: string }).id;
  assert.equal((await call("POST", "/v1/social/duels", { token: a, body: { username: "c3_b", metric: "workouts", days: 3 } })).status, 409);
  assert.ok((await list(b)).duels.some((x) => x.id === id && x.incoming && x.status === "pending"));
  // Only b can accept; a can only cancel.
  assert.equal((await call("POST", `/v1/social/duels/${id}/accept`, { token: a })).status, 404);
  assert.equal((await call("POST", `/v1/social/duels/${id}/accept`, { token: c })).status, 404);
  assert.equal((await call("POST", `/v1/social/duels/${id}/accept`, { token: b })).status, 200);
  // Progress is clamped to what's believable (90 sets a day).
  await call("PUT", "/v1/social/stats", { token: a, body: { duels: { [id]: 5000 } } });
  await call("PUT", "/v1/social/stats", { token: b, body: { duels: { [id]: 40 } } });
  let mine = (await list(a)).duels.find((x) => x.id === id)!;
  assert.equal(mine.status, "active");
  assert.equal(mine.mine, 90);
  assert.equal(mine.theirs, 40);
  // Finished: frozen and has a result.
  await env.DB.prepare("UPDATE duels SET ends_at = ? WHERE id = ?").bind(Date.now() - 1000, id).run();
  await call("PUT", "/v1/social/stats", { token: b, body: { duels: { [id]: 89 } } });
  mine = (await list(a)).duels.find((x) => x.id === id)!;
  assert.equal(mine.result, "won");
  assert.equal(mine.theirs, 40);
  // Who can duel: off withdraws invites; mutual needs both follows.
  const id2 = ((await (await call("POST", "/v1/social/duels", { token: a, body: { username: "c3_b", metric: "workouts", days: 3 } })).json()) as { id: string }).id;
  assert.equal((await call("PUT", "/v1/social/duel-setting", { token: b, body: { mode: "nope" } })).status, 400);
  assert.equal((await call("PUT", "/v1/social/duel-setting", { token: b, body: { mode: "off" } })).status, 200);
  assert.ok(!(await list(b)).duels.some((x) => x.id === id2));
  assert.equal((await list(b)).setting, "off");
  assert.equal((await call("POST", "/v1/social/duels", { token: a, body: { username: "c3_b", metric: "workouts", days: 3 } })).status, 404);
  await call("PUT", "/v1/social/duel-setting", { token: b, body: { mode: "mutual" } });
  assert.equal((await call("POST", "/v1/social/duels", { token: a, body: { username: "c3_b", metric: "workouts", days: 3 } })).status, 404);
  await call("POST", "/v1/social/follow", { token: b, body: { username: "c3_a" } });
  assert.equal((await call("POST", "/v1/social/duels", { token: a, body: { username: "c3_b", metric: "workouts", days: 3 } })).status, 200);
  // Blocking ends it: a blocked person can't be found.
  await call("PUT", "/v1/social/duel-setting", { token: d, body: { mode: "everyone" } });
  await call("POST", "/v1/social/block", { token: d, body: { username: "c3_c" } });
  assert.equal((await call("POST", "/v1/social/duels", { token: c, body: { username: "c3_d", metric: "workouts", days: 3 } })).status, 404);
  assert.equal((await call("GET", "/v1/social/compare/c3_d", { token: c })).status, 404);

  // Compare radar: same permission; muscles validated.
  const stats = (m: unknown) => ({ stats: { level: 3, goal: 3, days: 0, streak: 0, workouts30: 4, musclesWeek: m } });
  await call("PUT", "/v1/social/stats", { token: a, body: stats({ chest: 12, back: 9 }) });
  await call("PUT", "/v1/social/stats", { token: b, body: stats({ chest: 999 }) });
  await call("PUT", "/v1/social/stats", { token: b, body: stats({ legs: 14, chest: 6 }) });
  const cmp = (await (await call("GET", "/v1/social/compare/c3_b", { token: a })).json()) as { you: Record<string, number>; them: Record<string, number> };
  assert.deepEqual(cmp.you, { chest: 12, back: 9 });
  assert.deepEqual(cmp.them, { legs: 14, chest: 6 });

  // Own challenges.
  for (const body of [{ title: "x", metric: "workouts", target: 5, days: 7 }, { title: "Ten in ten", metric: "workouts", target: 999, days: 10 },
    { title: "Ten in ten", metric: "kg", target: 5, days: 7 }, { title: "fuck this", metric: "workouts", target: 5, days: 7 }, { title: "go to spam.com", metric: "workouts", target: 5, days: 7 }]) {
    assert.equal((await call("POST", "/v1/social/own-challenges", { token: a, body })).status, 400, JSON.stringify(body));
  }
  const oc = ((await (await call("POST", "/v1/social/own-challenges", { token: a, body: { title: "Ten in ten", metric: "workouts", target: 10, days: 10 } })).json()) as { id: string }).id;
  type Own = { challenges: { id: string; joined: boolean; progress: number; members: number; top: { username: string }[] }[] };
  const own = async (t: string) => ((await (await call("GET", "/v1/social/own-challenges", { token: t })).json()) as Own).challenges;
  assert.ok((await own(b)).some((x) => x.id === oc));            // b follows a
  assert.ok(!(await own(c)).some((x) => x.id === oc));           // c doesn't
  assert.equal((await call("POST", `/v1/social/own-challenges/${oc}/join`, { token: c })).status, 404);
  assert.equal((await call("POST", `/v1/social/own-challenges/${oc}/join`, { token: b })).status, 200);
  await call("PUT", "/v1/social/stats", { token: b, body: { own: { [oc]: 50 } } });
  const got = (await own(b)).find((x) => x.id === oc)!;
  assert.equal(got.progress, 3);
  assert.equal(got.members, 2);
  assert.equal((await call("DELETE", `/v1/social/own-challenges/${oc}`, { token: b })).status, 404);
  assert.equal((await call("POST", `/v1/social/own-challenges/${oc}/leave`, { token: a })).status, 404); // owner deletes instead
  assert.equal((await call("DELETE", `/v1/social/own-challenges/${oc}`, { token: a })).status, 200);
  assert.ok(!(await own(b)).some((x) => x.id === oc));
  for (let i = 0; i < 3; i++) await call("POST", "/v1/social/own-challenges", { token: a, body: { title: `Week ${i}`, metric: "sets", target: 50, days: 7 } });
  assert.equal((await call("POST", "/v1/social/own-challenges", { token: a, body: { title: "One more", metric: "sets", target: 50, days: 7 } })).status, 429);
  assert.equal((await call("GET", "/v1/social/duels")).status, 401);
});

test("community 3 hardening: a 'no' holds for a week, no invite-cancel loops, blocking ends duels and challenges", async () => {
  const a = await signIn("c3h-a"), b = await signIn("c3h-b"), c = await signIn("c3h-c");
  for (const [t, u] of [[a, "c3h_a"], [b, "c3h_b"], [c, "c3h_c"]]) {
    assert.equal((await call("PUT", "/v1/social/profile", { token: t, body: { username: u, displayName: u, public: true } })).status, 200);
  }
  for (const t of [a, b, c]) await call("PUT", "/v1/social/duel-setting", { token: t, body: { mode: "everyone" } });
  const start = async (t: string, u: string) => call("POST", "/v1/social/duels", { token: t, body: { username: u, metric: "workouts", days: 3 } });
  const idOf = async (r: Response) => ((await r.json()) as { id: string }).id;
  type D = { duels: { id: string }[] };
  const list = async (t: string) => ((await (await call("GET", "/v1/social/duels", { token: t })).json()) as D).duels;

  // b says no → a can't ask again this week (same 404 as "not allowed").
  const d1 = await idOf(await start(a, "c3h_b"));
  assert.equal((await call("POST", `/v1/social/duels/${d1}/decline`, { token: b })).status, 200);
  assert.equal((await start(a, "c3h_b")).status, 404);
  // c: invite, take back, invite, take back → the third ask is refused.
  for (let i = 0; i < 2; i++) {
    const id = await idOf(await start(a, "c3h_c"));
    assert.equal((await call("POST", `/v1/social/duels/${id}/cancel`, { token: a })).status, 200);
  }
  assert.equal((await start(a, "c3h_c")).status, 429);
  // An invite older than 3 days can't be accepted and isn't listed.
  const old = await idOf(await start(c, "c3h_b"));
  await env.DB.prepare("UPDATE duels SET created_at = ? WHERE id = ?").bind(Date.now() - 4 * 86_400_000, old).run();
  assert.ok(!(await list(b)).some((x) => x.id === old));
  assert.equal((await call("POST", `/v1/social/duels/${old}/accept`, { token: b })).status, 404);

  // Blocking: the active duel ends for both, and each leaves the other's challenges.
  const d2 = await idOf(await start(b, "c3h_c"));
  assert.equal((await call("POST", `/v1/social/duels/${d2}/accept`, { token: c })).status, 200);
  await call("POST", "/v1/social/follow", { token: c, body: { username: "c3h_b" } });
  const oc = await idOf(await call("POST", "/v1/social/own-challenges", { token: b, body: { title: "Three this week", metric: "workouts", target: 3, days: 7 } }));
  assert.equal((await call("POST", `/v1/social/own-challenges/${oc}/join`, { token: c })).status, 200);
  await call("POST", "/v1/social/block", { token: b, body: { username: "c3h_c" } });
  assert.ok(!(await list(b)).some((x) => x.id === d2));
  assert.ok(!(await list(c)).some((x) => x.id === d2));
  const ownC = ((await (await call("GET", "/v1/social/own-challenges", { token: c })).json()) as { challenges: { id: string }[] }).challenges;
  assert.ok(!ownC.some((x) => x.id === oc));
  assert.equal((await env.DB.prepare("SELECT COUNT(*) AS n FROM own_challenge_members WHERE challenge_id = ? AND user_id <> (SELECT owner_id FROM own_challenges WHERE id = ?)").bind(oc, oc).first<{ n: number }>())!.n, 0);
  await call("PUT", "/v1/social/stats", { token: c, body: { duels: { [d2]: 2 } } });
  assert.equal((await env.DB.prepare("SELECT o_progress FROM duels WHERE id = ?").bind(d2).first<{ o_progress: number }>())!.o_progress, 0);

  // Nightly clean-up deletes old ones.
  await env.DB.prepare("UPDATE duels SET created_at = ?, ends_at = ? WHERE id = ?").bind(Date.now() - 40 * 86_400_000, Date.now() - 35 * 86_400_000, d1).run();
  await cleanup(env);
  assert.equal(await env.DB.prepare("SELECT 1 AS x FROM duels WHERE id = ?").bind(d1).first(), null);
});
