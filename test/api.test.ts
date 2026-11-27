// End-to-end tests of the API routes against a local D1 database (wrangler's getPlatformProxy).
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { getPlatformProxy } from "wrangler";
import { handle, type Env } from "../src/index.ts";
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
