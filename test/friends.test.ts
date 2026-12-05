// Training now with friends: visibility, request and accept, live connect, alerts (limits, quiet hours), cardio.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { getPlatformProxy } from "wrangler";
import { adminToken, cleanup, handle, type Env } from "../src/router.ts";
import type { Jwk } from "../src/google.ts";
import type { PushSender } from "../src/push.ts";
import { localTime, quiet } from "../src/push.ts";

let proxy: Awaited<ReturnType<typeof getPlatformProxy<Env>>>;
let env: Env;
let sign: (c: Record<string, unknown>) => Promise<string>;
let keys: (kid: string) => Promise<Jwk | undefined>;
const enc = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64url");

before(async () => {
  proxy = await getPlatformProxy<Env>({ persist: false });
  env = { ...proxy.env, RL_API: undefined, RL_AUTH: undefined, RL_SENSITIVE: undefined, RL_SEARCH: undefined, STATS_KEY: "k".repeat(32) };
  for (const f of readdirSync("migrations").sort()) {
    for (const stmt of readFileSync(`migrations/${f}`, "utf8").replace(/--.*$/gm, "").split(";").map((s) => s.trim()).filter(Boolean)) {
      await env.DB.prepare(stmt).run();
    }
  }
  const pair = (await crypto.subtle.generateKey(
    { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" }, true, ["sign", "verify"],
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

const nowS = () => Math.floor(Date.now() / 1000);
type Sent = { token: string; kind: string; name: string; data: Record<string, string> };
let sent: Sent[] = [];
const push: PushSender = async (t, m) => { sent.push({ token: t.token, kind: m.kind, name: m.name, data: m.data }); return t.token.startsWith("gone") ? "gone" : "ok"; };
const deps = () => ({ googleKeys: keys, appleKeys: keys, play: null, push });
const call = (method: string, path: string, opts: { token?: string; body?: unknown } = {}) =>
  handle(new Request(`https://api.ironcue.app${path}`, {
    method,
    headers: { ...(opts.body !== undefined ? { "content-type": "application/json" } : {}), ...(opts.token ? { authorization: `Bearer ${opts.token}` } : {}) },
    body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
  }), env, deps());
async function signIn(sub: string): Promise<{ token: string; id: string }> {
  const r = await call("POST", "/v1/auth/google", { body: { idToken: await sign({ iss: "accounts.google.com", aud: env.GOOGLE_CLIENT_ID, sub, email: `${sub}@x.com`, email_verified: true, name: sub, iat: nowS(), exp: nowS() + 600 }) } });
  const b = (await r.json()) as { token: string; user: { id: string } };
  return { token: b.token, id: b.user.id };
}
const profile = (token: string, username: string, pub = true) =>
  call("PUT", "/v1/social/profile", { token, body: { username, displayName: username, public: pub } });
const admin = async (path: string, form: Record<string, string>) => {
  const f = new FormData();
  for (const [k, v] of Object.entries(form)) f.set(k, v);
  return handle(new Request(`https://api.ironcue.app/a/${(await adminToken(env.STATS_KEY))!}${path}`, { method: "POST", body: f }), env, deps());
};


const follow = (token: string, username: string) => call("POST", "/v1/social/follow", { token, body: { username } });
async function person(sub: string) {
  const u = await signIn(sub);
  assert.equal((await profile(u.token, sub)).status, 200);
  return u;
}
type FriendsPage = {
  settings: { visibility: string; notify: boolean };
  friends: { id: string; name: string; username: string | null; close: boolean; crew: boolean; live: { id: string; status: string | null } | null }[];
  mine: { id: string; requests: { userId: string; status: string }[] } | null;
};
const page = async (token: string) => (await (await call("GET", "/v1/friends", { token })).json()) as FriendsPage;

test("quiet hours and local day", () => {
  assert.equal(quiet(22), true);
  assert.equal(quiet(6), true);
  assert.equal(quiet(7), false);
  const t = localTime("America/Toronto", Date.UTC(2026, 11, 5, 3, 0)); // 22:00 the day before in Toronto
  assert.deepEqual(t, { hour: 22, day: "2026-12-04" });
  assert.equal(localTime("Not/AZone", Date.UTC(2026, 0, 1, 12)).hour, 12);
});

test("friends live: off by default, mutual follows only, close friends, request and accept, connect, end", async () => {
  const a = await person("fl_host"), b = await person("fl_friend"), c = await person("fl_oneway"), d = await person("fl_close");
  // a and b follow each other; c follows a only; d is mutual too.
  for (const [x, y] of [[a, "fl_friend"], [b, "fl_host"], [c, "fl_host"], [a, "fl_close"], [d, "fl_host"]] as const) {
    assert.equal((await follow(x.token, y)).status, 200);
  }
  let p = await page(a.token);
  assert.deepEqual(p.settings, { visibility: "nobody", notify: false, closeAuto: false });
  assert.deepEqual(p.friends.map((f) => f.username).sort(), ["fl_close", "fl_friend"]);

  // Hidden by default: starting makes nothing.
  let r = await call("POST", "/v1/friends/live", { token: a.token, body: { title: "Push", plan: [{ exercise: "Bench", sets: 4 }, { exercise: 7 }] } });
  assert.equal(((await r.json()) as { session: unknown }).session, null);

  // Close friends only: d sees, b doesn't.
  assert.equal((await call("PUT", "/v1/friends/close", { token: a.token, body: { userId: d.id, close: true } })).status, 200);
  assert.equal((await call("PUT", "/v1/friends/close", { token: a.token, body: { userId: c.id, close: true } })).status, 400, "not a friend");
  assert.equal((await call("PUT", "/v1/friends/settings", { token: a.token, body: { visibility: "close" } })).status, 200);
  assert.equal((await call("PUT", "/v1/friends/settings", { token: a.token, body: { visibility: "everyone" } })).status, 400);
  r = await call("POST", "/v1/friends/live", { token: a.token, body: { title: "Push", plan: [{ exercise: "Bench", sets: 4 }, { exercise: 7 }] } });
  const s = ((await r.json()) as { session: { id: string; plan: unknown[] } }).session;
  assert.equal(s.plan.length, 1);
  assert.ok((await page(d.token)).friends.find((f) => f.id === a.id)?.live);
  assert.equal((await page(b.token)).friends.find((f) => f.id === a.id)?.live, null);
  assert.equal((await call("POST", `/v1/friends/live/${s.id}/join`, { token: b.token })).status, 404);
  assert.equal((await call("GET", `/v1/friends/live/${s.id}`, { token: c.token })).status, 404, "one-way follower sees nothing");

  // All friends: b asks, a gets a push, accepts; b may connect, c never.
  await call("PUT", "/v1/friends/settings", { token: a.token, body: { visibility: "all" } });
  await call("POST", "/v1/push/token", { token: a.token, body: { token: "hostphone-token-1234567890", platform: "android", tz: "America/Toronto" } });
  sent = [];
  r = await call("POST", `/v1/friends/live/${s.id}/join`, { token: b.token });
  assert.deepEqual(await r.json(), { status: "pending" });
  assert.deepEqual(sent.map((x) => [x.kind, x.token]), [["join_request", "hostphone-token-1234567890"]]);
  assert.equal((await call("GET", `/v1/live/${s.id}/ws`, { token: b.token })).status, 404, "not accepted yet");
  const host = (await (await call("GET", `/v1/friends/live/${s.id}`, { token: a.token })).json()) as { role: string; requests: { userId: string; status: string }[] };
  assert.equal(host.role, "host");
  assert.deepEqual(host.requests.map((q) => [q.userId, q.status]), [[b.id, "pending"]]);
  assert.equal((await call("POST", `/v1/friends/live/${s.id}/answer`, { token: b.token, body: { userId: b.id, accept: true } })).status, 404, "only the host answers");
  assert.equal((await call("POST", `/v1/friends/live/${s.id}/answer`, { token: a.token, body: { userId: b.id, accept: true } })).status, 200);
  assert.equal((await call("GET", `/v1/live/${s.id}/ws`, { token: b.token })).status, 426, "may connect (needs a websocket)");
  assert.equal((await call("GET", `/v1/live/${s.id}/ws`, { token: a.token })).status, 426);
  assert.equal((await call("GET", `/v1/live/${s.id}/ws`, { token: c.token })).status, 404);
  // A guest blocked by the host can't connect any more.
  assert.equal((await call("POST", "/v1/social/block", { token: a.token, body: { username: "fl_friend" } })).status, 200);
  assert.equal((await call("GET", `/v1/live/${s.id}/ws`, { token: b.token })).status, 404);
  await call("POST", "/v1/social/unblock", { token: a.token, body: { username: "fl_friend" } });

  // Declined: can't ask again in this session.
  const dj = await call("POST", `/v1/friends/live/${s.id}/join`, { token: d.token });
  assert.equal(dj.status, 200);
  await call("POST", `/v1/friends/live/${s.id}/answer`, { token: a.token, body: { userId: d.id, accept: false } });
  assert.equal((await call("POST", `/v1/friends/live/${s.id}/join`, { token: d.token })).status, 409);
  // Undo a no: back to waiting, and a second undo does nothing. Then no again, and "Let in" after the no.
  const ans = (body: Record<string, unknown>) => call("POST", `/v1/friends/live/${s.id}/answer`, { token: a.token, body: { userId: d.id, ...body } });
  assert.equal((await ans({ undo: true })).status, 200);
  assert.equal((await ans({ undo: true })).status, 404, "nothing to undo");
  const reqs = (await (await call("GET", `/v1/friends/live/${s.id}`, { token: a.token })).json()) as { requests: { userId: string; status: string; at: number }[] };
  const dq = reqs.requests.find((q) => q.userId === d.id)!;
  assert.equal(dq.status, "pending");
  assert.equal(typeof dq.at, "number");
  assert.equal((await ans({ accept: false })).status, 200);
  assert.equal((await ans({ accept: false })).status, 404, "can't say no twice");
  await call("POST", "/v1/push/token", { token: d.token, body: { token: "dphone-token-1234567890ab", platform: "ios", tz: "UTC" } });
  sent = [];
  assert.equal((await ans({ accept: true })).status, 200, "let in after a no");
  assert.deepEqual(sent.map((x) => x.kind), ["join_accepted"]);
  assert.equal((await ans({ accept: true })).status, 404, "already in");
  assert.equal((await ans({ undo: true })).status, 404, "can't undo someone who's in");
  assert.equal((await call("POST", `/v1/friends/live/${s.id}/answer`, { token: a.token, body: { userId: a.id, accept: true } })).status, 404, "not yourself");
  assert.equal((await call("POST", `/v1/friends/live/${s.id}/answer`, { token: a.token, body: { userId: d.id, accept: "yes" } })).status, 404);

  // Ending deletes the session: no history kept.
  assert.equal((await call("POST", `/v1/friends/live/${s.id}/end`, { token: b.token })).status, 200, "guest leaves");
  assert.equal((await call("POST", `/v1/friends/live/${s.id}/end`, { token: a.token })).status, 200);
  const left = await env.DB.prepare("SELECT (SELECT COUNT(*) FROM friend_live WHERE host_id = ?1) + (SELECT COUNT(*) FROM friend_live_members WHERE session_id = ?2) AS n").bind(a.id, s.id).first<{ n: number }>();
  assert.equal(left!.n, 0);
  // Going hidden ends a session in progress.
  r = await call("POST", "/v1/friends/live", { token: a.token, body: { title: "Legs" } });
  assert.ok(((await r.json()) as { session: unknown }).session);
  await call("PUT", "/v1/friends/settings", { token: a.token, body: { visibility: "nobody" } });
  assert.equal((await page(a.token)).mine, null);
});

test("alerts when a friend starts: opt-in, one per friend per day, not at night, gone tokens removed", async () => {
  const host = await person("al_host"), fan = await person("al_fan"), quietOne = await person("al_off");
  for (const [x, y] of [[host, "al_fan"], [fan, "al_host"], [host, "al_off"], [quietOne, "al_host"]] as const) await follow(x.token, y);
  await call("PUT", "/v1/friends/settings", { token: host.token, body: { visibility: "all" } });
  await call("PUT", "/v1/friends/settings", { token: fan.token, body: { notify: true } });
  // Pick a time zone where it's daytime now, so the test doesn't depend on when it runs.
  const zones = ["UTC", "Asia/Tokyo", "America/Los_Angeles", "Asia/Kolkata", "Pacific/Auckland"];
  const day = zones.find((z) => !quiet(localTime(z, Date.now()).hour))!;
  const night = zones.find((z) => quiet(localTime(z, Date.now()).hour));
  assert.equal((await call("POST", "/v1/push/token", { token: fan.token, body: { token: "fan-phone-token-1234567890", platform: "ios", tz: day } })).status, 200);
  assert.equal((await call("POST", "/v1/push/token", { token: fan.token, body: { token: "bad token!", platform: "ios" } })).status, 400);
  await call("POST", "/v1/push/token", { token: quietOne.token, body: { token: "off-phone-token-1234567890", platform: "android", tz: day } });
  sent = [];
  await call("POST", "/v1/friends/live", { token: host.token, body: { title: "Pull" } });
  assert.deepEqual(sent.map((x) => [x.kind, x.token, x.name]), [["friend_live", "fan-phone-token-1234567890", "al_host"]], "only the friend who turned alerts on");
  sent = [];
  await call("POST", "/v1/friends/live", { token: host.token, body: { title: "Pull again" } });
  assert.equal(sent.length, 0, "one per friend per day");
  if (night) {
    await env.DB.prepare("DELETE FROM push_sent").run();
    await call("POST", "/v1/push/token", { token: fan.token, body: { token: "fan-phone-token-1234567890", platform: "ios", tz: night } });
    await call("POST", "/v1/friends/live", { token: host.token, body: { title: "Late" } });
    assert.equal(sent.length, 0, "silent at night");
  }
  // A token the service says is gone is deleted.
  await env.DB.prepare("DELETE FROM push_sent").run();
  await call("POST", "/v1/push/token", { token: fan.token, body: { token: "gone-phone-token-1234567890", platform: "android", tz: day } });
  await call("POST", "/v1/push/token/delete", { token: fan.token, body: { token: "fan-phone-token-1234567890" } });
  await call("POST", "/v1/friends/live", { token: host.token, body: { title: "Again" } });
  assert.equal((await env.DB.prepare("SELECT COUNT(*) AS n FROM push_tokens WHERE user_id = ?").bind(fan.id).first<{ n: number }>())!.n, 0);
});

test("crew goals count runs and rides", async () => {
  const { cleanSummary } = await import("../src/partners.ts");
  const at = Date.now() - 3_600_000;
  const run = cleanSummary({ kind: "cardio", sport: "run", startedAt: at, minutes: 32, distanceKm: 5.234, title: "<b>" });
  assert.deepEqual([run?.kind, run?.title, run?.distanceKm, run?.minutes], ["cardio", "Run", 5.2, 32]);
  assert.equal(cleanSummary({ kind: "cardio", sport: "swim", startedAt: at, minutes: 30 }), null);
  assert.equal(cleanSummary({ kind: "cardio", sport: "ride", startedAt: at, minutes: 5 }), null, "too short");
});

test("let in after a no only while there's room", async () => {
  const host = await person("ro_host");
  const guests = [];
  for (let i = 0; i < 6; i++) {
    const g = await person(`ro_g${i}`);
    await follow(host.token, `ro_g${i}`);
    await follow(g.token, "ro_host");
    guests.push(g);
  }
  await call("PUT", "/v1/friends/settings", { token: host.token, body: { visibility: "all" } });
  const s = ((await (await call("POST", "/v1/friends/live", { token: host.token, body: { title: "Full" } })).json()) as { session: { id: string } }).session;
  const ans = (id: string, body: Record<string, unknown>) => call("POST", `/v1/friends/live/${s.id}/answer`, { token: host.token, body: { userId: id, ...body } });
  // The last one asks first and is told no; then five get in.
  assert.equal((await call("POST", `/v1/friends/live/${s.id}/join`, { token: guests[5].token })).status, 200);
  assert.equal((await ans(guests[5].id, { accept: false })).status, 200);
  for (const g of guests.slice(0, 5)) {
    assert.equal((await call("POST", `/v1/friends/live/${s.id}/join`, { token: g.token })).status, 200);
    assert.equal((await ans(g.id, { accept: true })).status, 200);
  }
  assert.equal((await ans(guests[5].id, { accept: true })).status, 404, "full");
  assert.equal((await call("POST", `/v1/friends/live/${s.id}/end`, { token: guests[0].token })).status, 200, "one leaves");
  assert.equal((await ans(guests[5].id, { accept: true })).status, 200, "room again");
});

test("close friends join without asking, when the host turns it on", async () => {
  const host = await person("ca_host"), close = await person("ca_close"), other = await person("ca_other");
  for (const [x, y] of [[host, "ca_close"], [close, "ca_host"], [host, "ca_other"], [other, "ca_host"]] as const) await follow(x.token, y);
  await call("PUT", "/v1/friends/settings", { token: host.token, body: { visibility: "all" } });
  await call("PUT", "/v1/friends/close", { token: host.token, body: { userId: close.id, close: true } });
  assert.equal((await call("PUT", "/v1/friends/settings", { token: host.token, body: { closeAuto: "yes" } })).status, 400);
  let s = ((await (await call("POST", "/v1/friends/live", { token: host.token, body: { title: "A" } })).json()) as { session: { id: string } }).session;
  assert.deepEqual(await (await call("POST", `/v1/friends/live/${s.id}/join`, { token: close.token })).json(), { status: "pending" }, "off by default");
  assert.equal((await call("PUT", "/v1/friends/settings", { token: host.token, body: { closeAuto: true } })).status, 200);
  const page = (await (await call("GET", "/v1/friends", { token: host.token })).json()) as { settings: { closeAuto: boolean; visibility: string } };
  assert.deepEqual(page.settings, { visibility: "all", notify: false, closeAuto: true });
  s = ((await (await call("POST", "/v1/friends/live", { token: host.token, body: { title: "B" } })).json()) as { session: { id: string } }).session;
  await call("POST", "/v1/push/token", { token: host.token, body: { token: "cahost-token-1234567890ab", platform: "android", tz: "UTC" } });
  sent = [];
  assert.deepEqual(await (await call("POST", `/v1/friends/live/${s.id}/join`, { token: close.token })).json(), { status: "accepted" });
  assert.deepEqual(sent.map((x) => x.kind), ["friend_joined"]);
  assert.deepEqual(await (await call("POST", `/v1/friends/live/${s.id}/join`, { token: other.token })).json(), { status: "pending" }, "not close: asks");
});
