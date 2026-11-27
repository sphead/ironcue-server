import { test } from "node:test";
import assert from "node:assert/strict";
import { verifyGoogleIdToken, TokenError, type Jwk } from "../src/google.ts";

const AUD = "web-client.apps.googleusercontent.com";
const NOW = 1_800_000_000;

const enc = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64url");

async function setup() {
  const pair = (await crypto.subtle.generateKey(
    { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
    true,
    ["sign", "verify"],
  )) as CryptoKeyPair;
  const jwk = { ...(await crypto.subtle.exportKey("jwk", pair.publicKey)), kid: "k1" } as Jwk;
  const sign = async (claims: Record<string, unknown>, header: Record<string, unknown> = { alg: "RS256", kid: "k1", typ: "JWT" }) => {
    const data = `${enc(header)}.${enc(claims)}`;
    const sig = Buffer.from(await crypto.subtle.sign("RSASSA-PKCS1-v1_5", pair.privateKey, new TextEncoder().encode(data))).toString("base64url");
    return `${data}.${sig}`;
  };
  const keys = async (kid: string) => (kid === "k1" ? jwk : undefined);
  return { sign, keys };
}

const good = { iss: "https://accounts.google.com", aud: AUD, sub: "1234", email: "a@b.c", email_verified: true, name: "Sam", iat: NOW - 10, exp: NOW + 3000 };

test("accepts a valid token", async () => {
  const { sign, keys } = await setup();
  const id = await verifyGoogleIdToken(await sign(good), AUD, keys, NOW);
  assert.deepEqual(id, { sub: "1234", email: "a@b.c", name: "Sam" });
});

test("drops an unverified email", async () => {
  const { sign, keys } = await setup();
  const id = await verifyGoogleIdToken(await sign({ ...good, email_verified: false }), AUD, keys, NOW);
  assert.equal(id.email, null);
});

const rejects = async (claims: Record<string, unknown>, header?: Record<string, unknown>, mutate?: (t: string) => string) => {
  const { sign, keys } = await setup();
  let t = await sign(claims, header);
  if (mutate) t = mutate(t);
  await assert.rejects(verifyGoogleIdToken(t, AUD, keys, NOW), TokenError);
};

test("rejects wrong audience", () => rejects({ ...good, aud: "someone-else" }));
test("rejects wrong issuer", () => rejects({ ...good, iss: "https://evil.example" }));
test("rejects expired", () => rejects({ ...good, exp: NOW - 1000 }));
test("rejects issued in the future", () => rejects({ ...good, iat: NOW + 1000 }));
test("rejects missing subject", () => rejects({ ...good, sub: "" }));
test("rejects alg none", () => rejects(good, { alg: "none", kid: "k1" }));
test("rejects HS256", () => rejects(good, { alg: "HS256", kid: "k1" }));
test("rejects unknown key", () => rejects(good, { alg: "RS256", kid: "k2" }));
test("rejects tampered payload", () =>
  rejects(good, undefined, (t) => {
    const [h, , s] = t.split(".");
    return `${h}.${enc({ ...good, sub: "attacker" })}.${s}`;
  }));
test("rejects garbage", async () => {
  const { keys } = await setup();
  for (const t of ["", "a.b", "a.b.c.d", "!!.!!.!!", "x".repeat(5000)]) {
    await assert.rejects(verifyGoogleIdToken(t, AUD, keys, NOW), TokenError);
  }
});
