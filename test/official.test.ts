// Official account, weekly tips (scheduling, no double posts, skips, loop) and invite rewards.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { getPlatformProxy } from "wrangler";
import { adminToken, cleanup, handle, type Env } from "../src/router.ts";
import type { Jwk } from "../src/google.ts";
import { nyToUtc, pickSlot, runTips, sequence, weekKey } from "../src/official.ts";
import { TIP_COUNT } from "../src/tips.ts";
import { claim, finishWorkout, startWorkout } from "../src/invites.ts";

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
const deps = () => ({ googleKeys: keys, appleKeys: keys, play: null });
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

// ---------------------------------------------------------------- scheduling maths

test("New York time, weeks and random slots", () => {
  // Winter (EST, UTC-5) and summer (EDT, UTC-4).
  assert.equal(nyToUtc(2026, 12, 1, 9, 0), Date.UTC(2026, 11, 1, 14, 0));
  assert.equal(nyToUtc(2026, 7, 1, 9, 0), Date.UTC(2026, 6, 1, 13, 0));
  // Monday-based weeks in New York: Sunday 23:00 New York is still last week, even though it's Monday in UTC.
  assert.equal(weekKey(Date.UTC(2026, 11, 7, 3, 0)), "2026-11-30");
  assert.equal(weekKey(Date.UTC(2026, 11, 7, 6, 0)), "2026-12-07");
  // Every slot is between 9:00 and 19:00 New York time, in that week, and never in the past.
  const monday = Date.UTC(2026, 11, 7, 5, 0); // 00:00 New York
  for (const r of [0, 0.25, 0.5, 0.999999]) {
    const t = pickSlot("2026-12-07", monday, () => r)!;
    const h = Number(new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", hourCycle: "h23", hour: "2-digit" }).format(new Date(t)));
    assert.ok(h >= 9 && h < 19, `hour ${h}`);
    assert.equal(weekKey(t), "2026-12-07");
  }
  // Late on Sunday there's no window left.
  assert.equal(pickSlot("2026-12-07", Date.UTC(2026, 11, 14, 1, 0), () => 0.5), null);
  // Tip order: loops after the last; skipped ones are left out; all skipped = plain order.
  assert.deepEqual(sequence(0, new Set(), 3), [1, 2, 3]);
  assert.deepEqual(sequence(TIP_COUNT - 1, new Set([TIP_COUNT]), 2), [1, 2]);
  assert.deepEqual(sequence(5, new Set(Array.from({ length: TIP_COUNT }, (_, i) => i + 1)), 2), [6, 7]);
});

// ---------------------------------------------------------------- official account and tips

test("official account: admin only, reserved name, tips once a week, skips, text posts, pin", async () => {
  const off = await signIn("off-1"), fan = await signIn("fan-1"), other = await signIn("other-1");
  // Nobody can pick the name.
  assert.equal((await profile(off.token, "ironcue")).status, 400);
  assert.equal((await profile(off.token, "ironcue_team", false)).status, 200);
  assert.equal((await profile(fan.token, "fan_one")).status, 200);
  assert.equal((await profile(other.token, "other_one")).status, 200);

  // The tools answer like an unknown path until the account is official.
  assert.equal((await call("GET", "/v1/official", { token: off.token })).status, 404);
  assert.equal((await call("POST", "/v1/official/announce", { token: off.token, body: { text: "Hello" } })).status, 404);
  // No official account: no tips.
  assert.deepEqual(await runTips(env, Date.now()), []);

  // Admin page: must be a public profile; then it becomes @ironcue. A second one is refused.
  let r = await admin("/official", { action: "make", username: "ironcue_team" });
  assert.equal(r.status, 303);
  assert.ok(r.headers.get("location")!.endsWith("?n=notpublic"));
  assert.equal((await profile(off.token, "ironcue_team")).status, 200);
  r = await admin("/official", { action: "make", username: "nobody_here" });
  assert.ok(r.headers.get("location")!.endsWith("?n=notfound"));
  r = await admin("/official", { action: "make", username: "ironcue_team" });
  assert.ok(r.headers.get("location")!.endsWith("?n=made"));
  r = await admin("/official", { action: "make", username: "other_one" });
  assert.ok(r.headers.get("location")!.endsWith("?n=already"));
  // The official account keeps its name whatever it sends.
  const p = (await (await profile(off.token, "something_else")).json()) as { profile: { username: string; official: boolean } };
  assert.equal(p.profile.username, "ironcue");
  assert.equal(p.profile.official, true);

  // Suggested first to new people, with the checkmark.
  const sug = (await (await call("GET", "/v1/social/suggestions", { token: fan.token })).json()) as { people: { username: string; reason: string; official?: boolean }[] };
  assert.equal(sug.people[0].username, "ironcue");
  assert.equal(sug.people[0].reason, "official");
  assert.equal(sug.people[0].official, true);
  assert.equal((await call("POST", "/v1/social/follow", { token: fan.token, body: { username: "ironcue" } })).status, 200);

  // Tips: Monday 08:00 New York plans a slot later that week; nothing before it; one post at it; never twice.
  const mon = nyToUtc(2026, 12, 7, 8, 0);
  assert.deepEqual(await runTips(env, mon, () => 0.5), []);
  const slot = (await env.DB.prepare("SELECT slot_at FROM tip_weeks WHERE week = '2026-12-07'").first<{ slot_at: number }>())!.slot_at;
  assert.ok(slot > mon);
  assert.deepEqual(await runTips(env, slot - 60_000), []);
  assert.deepEqual(await runTips(env, slot + 3_600_000), [1]);
  assert.deepEqual(await runTips(env, slot + 7_200_000), [], "no second post that week");

  // Older apps don't get tip posts; v=2 does, with the number only.
  type Feed = { posts: { kind: string; tip?: number; text?: string; official: boolean; username: string; copyable: boolean }[] };
  const old = (await (await call("GET", "/v1/social/feed", { token: fan.token })).json()) as Feed;
  assert.ok(!old.posts.some((x) => x.kind === "tip"));
  let feed = (await (await call("GET", "/v1/social/feed?v=2&before=9999999999999", { token: fan.token })).json()) as Feed;
  const tipPost = feed.posts.find((x) => x.kind === "tip")!;
  assert.equal(tipPost.tip, 1);
  assert.equal(tipPost.official, true);
  assert.equal(tipPost.copyable, false);

  // Skips: the official account skips tip 2, so next week posts tip 3 (and the skip is used up).
  const view = (await (await call("GET", "/v1/official", { token: off.token })).json()) as { upcoming: { tip: number }[]; lastPosted: number };
  assert.equal(view.lastPosted, 1);
  assert.equal(view.upcoming[0].tip, 2);
  assert.equal((await call("POST", "/v1/official/tips/skip", { token: fan.token, body: { tip: 2 } })).status, 404, "only the official account");
  assert.equal((await call("POST", "/v1/official/tips/skip", { token: off.token, body: { tip: 99 } })).status, 404);
  const skipped = (await (await call("POST", "/v1/official/tips/skip", { token: off.token, body: { tip: 2 } })).json()) as { upcoming: { tip: number }[]; skipped: number[] };
  assert.deepEqual(skipped.skipped, [2]);
  assert.equal(skipped.upcoming[0].tip, 3);
  const nextMon = nyToUtc(2026, 12, 14, 8, 0);
  await runTips(env, nextMon, () => 0);
  const slot2 = (await env.DB.prepare("SELECT slot_at FROM tip_weeks WHERE week = '2026-12-14'").first<{ slot_at: number }>())!.slot_at;
  assert.deepEqual(await runTips(env, slot2 + 1000), [3]);
  assert.equal((await env.DB.prepare("SELECT COUNT(*) AS n FROM tip_skips").first<{ n: number }>())!.n, 0);

  // Last week's tip missed by less than a day still goes out (Sunday 18:30 slot, worker back at Monday 01:00)...
  await env.DB.prepare("INSERT INTO tip_weeks (week, slot_at, created_at) VALUES ('2026-12-21', ?, ?)").bind(nyToUtc(2026, 12, 27, 18, 30), Date.now()).run();
  assert.deepEqual(await runTips(env, nyToUtc(2026, 12, 28, 1, 0), () => 0.5), [4]);
  // ...but one missed by more than a day is closed, never posted late.
  await env.DB.prepare("INSERT INTO tip_weeks (week, slot_at, created_at) VALUES ('2027-01-04', ?, ?)").bind(nyToUtc(2027, 1, 4, 10, 0), Date.now()).run();
  assert.deepEqual(await runTips(env, nyToUtc(2027, 1, 12, 8, 0), () => 0.99), []);
  assert.equal((await env.DB.prepare("SELECT posted_at FROM tip_weeks WHERE week = '2027-01-04'").first<{ posted_at: number }>())!.posted_at, -1);
  // Planned late on a Sunday with no window left: posts right away (catch up).
  assert.deepEqual(await runTips(env, nyToUtc(2027, 1, 24, 21, 0), () => 0.5), [5]);

  // Text announcements: no links, word filter, official only.
  assert.equal((await call("POST", "/v1/official/announce", { token: off.token, body: { text: "see www.example.com" } })).status, 400);
  assert.equal((await call("POST", "/v1/official/announce", { token: off.token, body: { text: "x" } })).status, 400);
  assert.equal((await call("POST", "/v1/official/announce", { token: fan.token, body: { text: "Hello all" } })).status, 404);
  const a = (await (await call("POST", "/v1/official/announce", { token: off.token, body: { text: "New exercises are here!" } })).json()) as { id: string };
  feed = (await (await call("GET", "/v1/social/feed?v=2&before=9999999999999", { token: fan.token })).json()) as Feed;
  assert.ok(feed.posts.some((x) => x.kind === "text" && x.text === "New exercises are here!"));

  // Pin: only its own posts; the page shows it (v=2) with the official flag.
  assert.equal((await call("POST", "/v1/official/pin", { token: off.token, body: { postId: "not-an-id" } })).status, 404);
  assert.equal((await call("POST", "/v1/official/pin", { token: off.token, body: { postId: a.id } })).status, 200);
  type Page = { official: boolean; pinned: { id: string } | null };
  const page = (await (await call("GET", "/v1/social/users/ironcue?v=2", { token: fan.token })).json()) as Page;
  assert.equal(page.official, true);
  assert.equal(page.pinned?.id, a.id);
  assert.equal(((await (await call("GET", "/v1/social/users/ironcue", { token: fan.token })).json()) as Page).pinned, null);
  assert.equal((await call("POST", "/v1/official/pin", { token: off.token, body: { postId: null } })).status, 200);

  // Search shows the checkmark.
  const s = (await (await call("GET", "/v1/social/search?q=ironcue", { token: fan.token })).json()) as { people: { username: string; official: boolean }[] };
  assert.ok(s.people.some((x) => x.username === "ironcue" && x.official));

  // Admin page shows it; removing gives the old name back.
  const html = await (await handle(new Request(`https://api.ironcue.app/a/${(await adminToken(env.STATS_KEY))!}?n=made`), env, deps())).text();
  assert.ok(html.includes("@ironcue") && html.includes("Remove official") && html.includes("Next tip"));
  r = await admin("/official", { action: "remove" });
  assert.ok(r.headers.get("location")!.endsWith("?n=removed"));
  const back = (await (await call("GET", "/v1/social/profile", { token: off.token })).json()) as { profile: { username: string; official: boolean } };
  assert.equal(back.profile.username, "ironcue_team");
  assert.equal(back.profile.official, false);
  assert.ok((await admin("/official", { action: "remove" })).headers.get("location")!.endsWith("?n=failed"));
  assert.ok((await admin("/official", { action: "nonsense" })).headers.get("location")!.endsWith("?n=failed"));
  assert.equal((await handle(new Request(`https://api.ironcue.app/a/${(await adminToken(env.STATS_KEY))!}/official`), env, deps())).status, 404);
});

// ---------------------------------------------------------------- invites

test("invite a friend: new accounts only, server-timed workouts on 2 days, one reward each, store codes", async () => {
  const inviter = await signIn("inv-a"), friend = await signIn("inv-b"), friend2 = await signIn("inv-c"), old = await signIn("inv-old");
  const info = (await (await call("GET", "/v1/invite", { token: inviter.token })).json()) as { code: string; url: string; joined: null; reward: null };
  assert.match(info.code, /^[A-Z2-9]{8}$/);
  assert.ok(info.url.endsWith(info.code));
  assert.equal(info.joined, null);
  // Same code every time.
  assert.equal(((await (await call("GET", "/v1/invite", { token: inviter.token })).json()) as { code: string }).code, info.code);

  // Bad, own and repeated codes; old accounts can't join.
  assert.equal((await call("POST", "/v1/invite/claim", { token: friend.token, body: { code: "nope" } })).status, 400);
  assert.equal((await call("POST", "/v1/invite/claim", { token: friend.token, body: { code: "ABCDEFGH" } })).status, 400);
  assert.equal((await call("POST", "/v1/invite/claim", { token: inviter.token, body: { code: info.code } })).status, 409);
  await env.DB.prepare("UPDATE users SET created_at = ? WHERE id = ?").bind(Date.now() - 30 * 86_400_000, old.id).run();
  assert.equal((await call("POST", "/v1/invite/claim", { token: old.token, body: { code: info.code } })).status, 409);
  const joined = await call("POST", "/v1/invite/claim", { token: friend.token, body: { code: info.code.toLowerCase() } });
  assert.equal(joined.status, 200);
  assert.equal(((await joined.json()) as { joined: { progress: number; needed: number } }).joined.needed, 2);
  assert.equal((await call("POST", "/v1/invite/claim", { token: friend.token, body: { code: info.code } })).status, 409);
  // No swapping: the inviter can't now join with the friend's code.
  const fcode = ((await (await call("GET", "/v1/invite", { token: friend.token })).json()) as { code: string }).code;
  assert.equal((await call("POST", "/v1/invite/claim", { token: inviter.token, body: { code: fcode } })).status, 409);

  // Someone who didn't join gets no token.
  assert.equal(((await (await call("POST", "/v1/invite/start", { token: inviter.token })).json()) as { token: string | null }).token, null);

  const t0 = Date.now();
  // Too short (server time), too few sets: not counted.
  let tok = (await startWorkout(env, friend.id, t0))!;
  let f = await finishWorkout(env, friend.id, tok, 12, t0 + 10 * 60_000);
  assert.deepEqual(f, { ok: true, counted: false, progress: 0, qualified: false });
  tok = (await startWorkout(env, friend.id, t0 + 3_600_000))!;
  f = await finishWorkout(env, friend.id, tok, 4, t0 + 3_600_000 + 30 * 60_000);
  assert.equal(f.ok && f.counted, false);
  // A token works once, and only for its owner; bad input is refused.
  assert.deepEqual(await finishWorkout(env, friend.id, tok, 10, t0 + 2 * 3_600_000), { ok: false, error: "not_found" });
  assert.deepEqual(await finishWorkout(env, friend.id, "short", 10), { ok: false, error: "bad_request" });
  assert.deepEqual(await finishWorkout(env, friend.id, tok, -1), { ok: false, error: "bad_request" });
  // Counted: 25 minutes, 8 sets.
  tok = (await startWorkout(env, friend.id, t0 + 4 * 3_600_000))!;
  f = await finishWorkout(env, friend.id, tok, 8, t0 + 4 * 3_600_000 + 25 * 60_000);
  assert.deepEqual(f, { ok: true, counted: true, progress: 1, qualified: false });
  // A second one the same day doesn't qualify.
  tok = (await startWorkout(env, friend.id, t0 + 5 * 3_600_000))!;
  f = await finishWorkout(env, friend.id, tok, 8, t0 + 5 * 3_600_000 + 25 * 60_000);
  assert.equal(f.ok && f.qualified, false);
  // Next day: qualifies. Both get a reward.
  const day2 = t0 + 30 * 3_600_000;
  tok = (await startWorkout(env, friend.id, day2))!;
  f = await finishWorkout(env, friend.id, tok, 7, day2 + 21 * 60_000);
  assert.deepEqual(f, { ok: true, counted: true, progress: 2, qualified: true });
  assert.equal(await startWorkout(env, friend.id, day2 + 3_600_000), null, "no more timing needed");

  // Codes: none uploaded yet.
  assert.equal((await call("POST", "/v1/invite/reward", { token: friend.token, body: { platform: "ios" } })).status, 409);
  assert.equal((await call("POST", "/v1/invite/reward", { token: friend.token, body: { platform: "pc" } })).status, 400);
  assert.equal((await call("POST", "/v1/invite/reward", { token: old.token, body: { platform: "ios" } })).status, 404);
  const added = await admin("/codes", { platform: "ios", codes: "IOSCODE0001\nIOSCODE0002\nIOSCODE0001\nbad code!" });
  assert.ok(added.headers.get("location")!.endsWith("?n=codes2"));
  await admin("/codes", { platform: "android", codes: "ANDROIDCODE1, ANDROIDCODE2" });
  const fr = (await (await call("POST", "/v1/invite/reward", { token: friend.token, body: { platform: "ios" } })).json()) as { code: string; platform: string };
  assert.equal(fr.platform, "ios");
  // Same code again, even if asked from another platform later.
  const again = (await (await call("POST", "/v1/invite/reward", { token: friend.token, body: { platform: "android" } })).json()) as { code: string; platform: string };
  assert.deepEqual(again, fr);
  const ir = (await (await call("POST", "/v1/invite/reward", { token: inviter.token, body: { platform: "android" } })).json()) as { code: string; platform: string };
  assert.equal(ir.platform, "android");
  assert.notEqual(ir.code, fr.code);

  // One reward per inviter: a second friend qualifying gets theirs, the inviter gets nothing new.
  assert.equal((await call("POST", "/v1/invite/claim", { token: friend2.token, body: { code: info.code } })).status, 200);
  const t1 = Date.now() + 1000;
  for (const [s, e] of [[t1, t1 + 30 * 60_000], [t1 + 30 * 3_600_000, t1 + 30 * 3_600_000 + 30 * 60_000]]) {
    const k = (await startWorkout(env, friend2.id, s))!;
    await finishWorkout(env, friend2.id, k, 10, e);
  }
  const inv = (await (await call("GET", "/v1/invite", { token: inviter.token })).json()) as { friendsJoined: number; friendsQualified: number; inviterRewarded: boolean; reward: { reason: string; code: string } };
  assert.equal(inv.friendsJoined, 2);
  assert.equal(inv.friendsQualified, 2);
  assert.equal(inv.inviterRewarded, true);
  assert.equal(inv.reward.code, ir.code);
  assert.equal((await env.DB.prepare("SELECT COUNT(*) AS n FROM rewards").first<{ n: number }>())!.n, 3);

  // Admin page shows the counts.
  const html = await (await handle(new Request(`https://api.ironcue.app/a/${(await adminToken(env.STATS_KEY))!}?n=codes2`), env, deps())).text();
  assert.ok(html.includes("iPhone codes left") && html.includes("Added 2 new codes."));

  // Unfinished starts are cleaned up; deleting an account removes its invite data.
  await startWorkout(env, friend2.id, Date.now() - 2 * 86_400_000);
  await cleanup(env);
  assert.equal((await env.DB.prepare("SELECT COUNT(*) AS n FROM invite_workouts WHERE finished_at IS NULL").first<{ n: number }>())!.n, 0);
  assert.equal((await call("DELETE", "/v1/account", { token: friend.token })).status, 200);
  assert.equal((await env.DB.prepare("SELECT COUNT(*) AS n FROM invite_claims WHERE friend_id = ?").bind(friend.id).first<{ n: number }>())!.n, 0);
  assert.equal((await env.DB.prepare("SELECT COUNT(*) AS n FROM rewards WHERE user_id = ?").bind(friend.id).first<{ n: number }>())!.n, 0);
  assert.equal(await claim(env, friend2.id, Date.now(), info.code), "already_joined");
});
