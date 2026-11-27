import { test } from "node:test";
import assert from "node:assert/strict";
import { googlePlay, isEntitled, parseSubscription, proAccountTag } from "../src/play.ts";

test("parses a Play subscription", () => {
  const s = parseSubscription({
    subscriptionState: "SUBSCRIPTION_STATE_ACTIVE",
    acknowledgementState: "ACKNOWLEDGEMENT_STATE_ACKNOWLEDGED",
    externalAccountIdentifiers: { obfuscatedExternalAccountId: "abc" },
    testPurchase: {},
    lineItems: [
      { productId: "ironcue_pro", expiryTime: "2027-01-15T10:00:00Z", autoRenewingPlan: { autoRenewEnabled: true } },
      { productId: "ironcue_pro", expiryTime: "2026-12-15T10:00:00Z" },
    ],
  });
  assert.equal(s.expiresAt, Date.parse("2027-01-15T10:00:00Z"));
  assert.equal(s.productId, "ironcue_pro");
  assert.equal(s.autoRenew, true);
  assert.equal(s.acknowledged, true);
  assert.equal(s.obfuscatedAccountId, "abc");
  assert.equal(s.test, true);
  const empty = parseSubscription({});
  assert.equal(empty.expiresAt, 0);
  assert.equal(isEntitled(empty, 0), false);
});

test("entitlement rules", () => {
  const now = Date.now();
  const s = { productId: "ironcue_pro", expiresAt: now + 1000 };
  for (const st of ["SUBSCRIPTION_STATE_ACTIVE", "SUBSCRIPTION_STATE_IN_GRACE_PERIOD", "SUBSCRIPTION_STATE_CANCELED"]) assert.equal(isEntitled({ ...s, state: st }, now), true, st);
  for (const st of ["SUBSCRIPTION_STATE_ON_HOLD", "SUBSCRIPTION_STATE_PAUSED", "SUBSCRIPTION_STATE_EXPIRED", "SUBSCRIPTION_STATE_PENDING"]) assert.equal(isEntitled({ ...s, state: st }, now), false, st);
  assert.equal(isEntitled({ ...s, state: "SUBSCRIPTION_STATE_ACTIVE", expiresAt: now - 1 }, now), false);
  assert.equal(isEntitled({ ...s, state: "SUBSCRIPTION_STATE_ACTIVE", productId: "other" }, now), false);
});

test("account tag is stable, 64 hex chars", async () => {
  const t = await proAccountTag("user-1");
  assert.match(t, /^[0-9a-f]{64}$/);
  assert.equal(t, await proAccountTag("user-1"));
  assert.notEqual(t, await proAccountTag("user-2"));
});

test("Play client: signs a service-account JWT, calls the right URLs", async () => {
  assert.equal(googlePlay("com.ironcue.app", undefined), null);
  assert.equal(googlePlay("com.ironcue.app", "not json"), null);
  const pair = (await crypto.subtle.generateKey({ name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" }, true, ["sign", "verify"])) as CryptoKeyPair;
  const pkcs8 = Buffer.from(await crypto.subtle.exportKey("pkcs8", pair.privateKey)).toString("base64");
  const pem = `-----BEGIN PRIVATE KEY-----\n${pkcs8.match(/.{1,64}/g)!.join("\n")}\n-----END PRIVATE KEY-----\n`;
  const play = googlePlay("com.ironcue.app", JSON.stringify({ client_email: "svc@x.iam.gserviceaccount.com", private_key: pem }))!;

  const calls: string[] = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    calls.push(`${init?.method ?? "GET"} ${url}`);
    if (url === "https://oauth2.googleapis.com/token") {
      const assertion = new URLSearchParams(String(init?.body)).get("assertion")!;
      const [h, p, s] = assertion.split(".");
      const ok = await crypto.subtle.verify("RSASSA-PKCS1-v1_5", pair.publicKey, Buffer.from(s, "base64url"), new TextEncoder().encode(`${h}.${p}`));
      assert.equal(ok, true, "JWT signed with the service account key");
      const claims = JSON.parse(Buffer.from(p, "base64url").toString());
      assert.equal(claims.iss, "svc@x.iam.gserviceaccount.com");
      assert.equal(claims.scope, "https://www.googleapis.com/auth/androidpublisher");
      return new Response(JSON.stringify({ access_token: "at-1", expires_in: 3600 }));
    }
    if (url.includes("/subscriptionsv2/tokens/good")) {
      assert.equal(new Headers(init?.headers).get("authorization"), "Bearer at-1");
      return new Response(JSON.stringify({ subscriptionState: "SUBSCRIPTION_STATE_ACTIVE", lineItems: [{ productId: "ironcue_pro", expiryTime: "2030-01-01T00:00:00Z" }] }));
    }
    if (url.includes("/subscriptionsv2/tokens/")) return new Response("{}", { status: 404 });
    return new Response("{}");
  }) as typeof fetch;
  try {
    const s = await play.getSubscription("good");
    assert.equal(s?.state, "SUBSCRIPTION_STATE_ACTIVE");
    assert.equal(await play.getSubscription("unknown"), null);
    await play.acknowledge("ironcue_pro", "good");
  } finally {
    globalThis.fetch = realFetch;
  }
  assert.ok(calls.some((c) => c.startsWith("GET https://androidpublisher.googleapis.com/androidpublisher/v3/applications/com.ironcue.app/purchases/subscriptionsv2/tokens/good")));
  assert.ok(calls.some((c) => c === "POST https://androidpublisher.googleapis.com/androidpublisher/v3/applications/com.ironcue.app/purchases/subscriptions/ironcue_pro/tokens/good:acknowledge"));
  assert.equal(calls.filter((c) => c.includes("oauth2")).length, 1, "access token is cached");
});
