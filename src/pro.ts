import { sha256Hex } from "./auth.ts";
import { isEntitled, LIFETIME_PRODUCT_ID, PRO_PRODUCT_ID, proAccountTag, type PlayApi, type PlaySubscription } from "./play.ts";
import type { Env } from "./router.ts";

const RECHECK_MS = 12 * 3_600_000;

export interface ProStatus {
  pro: boolean;
  expiresAt: number | null;
  store: string | null;
  autoRenew: boolean;
}

export type LinkResult =
  | { ok: true; status: ProStatus }
  | { ok: false; error: "invalid_purchase" | "other_account" | "wrong_product"; status: number };

async function save(env: Env, userId: string, token: string, s: PlaySubscription): Promise<void> {
  const now = Date.now();
  await env.DB.prepare(
    `INSERT INTO entitlements (store, token_hash, token, user_id, product_id, state, expires_at, auto_renew, test, checked_at, created_at)
     VALUES ('google', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(store, token_hash) DO UPDATE SET product_id = excluded.product_id, state = excluded.state,
       expires_at = excluded.expires_at, auto_renew = excluded.auto_renew, test = excluded.test, checked_at = excluded.checked_at
     WHERE entitlements.user_id = excluded.user_id`,
  )
    .bind(await sha256Hex(token), token, userId, s.productId, s.state, s.expiresAt, s.autoRenew ? 1 : 0, s.test ? 1 : 0, now, now)
    .run();
}

/** Checks a Google Play purchase with Google and links it to this account. */
export async function linkGooglePurchase(env: Env, play: PlayApi, userId: string, token: string, productId = PRO_PRODUCT_ID): Promise<LinkResult> {
  const lifetime = productId === LIFETIME_PRODUCT_ID;
  if (!lifetime && productId !== PRO_PRODUCT_ID) return { ok: false, error: "wrong_product", status: 400 };
  const sub = lifetime ? (play.getProduct ? await play.getProduct(productId, token) : null) : await play.getSubscription(token);
  if (!sub) return { ok: false, error: "invalid_purchase", status: 400 };
  if (sub.productId !== productId) return { ok: false, error: "wrong_product", status: 400 };
  // Bought while signed in to another Ironcue account (the app tags each purchase with the account).
  if (sub.obfuscatedAccountId && sub.obfuscatedAccountId !== (await proAccountTag(userId))) {
    return { ok: false, error: "other_account", status: 403 };
  }
  // A purchase token belongs to the first account that linked it.
  const owner = await env.DB.prepare("SELECT user_id FROM entitlements WHERE store = 'google' AND token_hash = ?")
    .bind(await sha256Hex(token))
    .first<{ user_id: string }>();
  if (owner && owner.user_id !== userId) return { ok: false, error: "other_account", status: 403 };

  await save(env, userId, token, sub);
  if (sub.linkedPurchaseToken) {
    // Resubscribe / plan change: the old token is replaced by this one.
    await env.DB.prepare("DELETE FROM entitlements WHERE store = 'google' AND token_hash = ? AND user_id = ?")
      .bind(await sha256Hex(sub.linkedPurchaseToken), userId)
      .run();
  }
  if (!sub.acknowledged && isEntitled(sub, Date.now())) {
    try {
      if (lifetime) await play.acknowledgeProduct?.(sub.productId, token);
      else await play.acknowledge(sub.productId, token);
    } catch {
      /* the app acknowledges too */
    }
  }
  return { ok: true, status: await proStatus(env, play, userId) };
}

/** The account's Pro status. Re-checks with Google when a subscription has lapsed or wasn't checked lately. */
export async function proStatus(env: Env, play: PlayApi | null, userId: string): Promise<ProStatus> {
  const now = Date.now();
  const rows = (
    await env.DB.prepare(
      "SELECT store, token, product_id, state, expires_at, auto_renew, checked_at FROM entitlements WHERE user_id = ? ORDER BY expires_at DESC LIMIT 10",
    )
      .bind(userId)
      .all<{ store: string; token: string; product_id: string; state: string; expires_at: number; auto_renew: number; checked_at: number }>()
  ).results;

  let checks = 0;
  for (const r of rows) {
    const stale = r.checked_at < now - RECHECK_MS || (r.expires_at < now && r.auto_renew === 1 && r.checked_at < now - 600_000);
    if (play && r.store === "google" && stale && checks < 3) {
      checks++;
      try {
        const sub = r.product_id === LIFETIME_PRODUCT_ID
          ? (play.getProduct ? await play.getProduct(r.product_id, r.token) : null)
          : await play.getSubscription(r.token);
        if (sub) {
          await save(env, userId, r.token, sub);
          Object.assign(r, { product_id: sub.productId, state: sub.state, expires_at: sub.expiresAt, auto_renew: sub.autoRenew ? 1 : 0 });
        } else {
          await env.DB.prepare("DELETE FROM entitlements WHERE store = 'google' AND token_hash = ?").bind(await sha256Hex(r.token)).run();
          r.state = "SUBSCRIPTION_STATE_EXPIRED";
        }
      } catch {
        /* Google unreachable: keep the last known state */
      }
    }
  }
  const active = rows.filter((r) => isEntitled({ state: r.state, expiresAt: r.expires_at, productId: r.product_id }, now));
  const best = active.sort((a, b) => b.expires_at - a.expires_at)[0];
  return { pro: !!best, expiresAt: best?.expires_at ?? null, store: best?.store ?? null, autoRenew: best ? best.auto_renew === 1 : false };
}
