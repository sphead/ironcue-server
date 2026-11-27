-- Pro, checked with the store by the server. One row per store purchase token; a token belongs to one account.
CREATE TABLE entitlements (
  store TEXT NOT NULL CHECK (store IN ('google', 'apple')),
  token_hash TEXT NOT NULL,          -- SHA-256 of the purchase token (lookup key)
  token TEXT NOT NULL,               -- needed to re-check renewals with the store
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  product_id TEXT NOT NULL,
  state TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  auto_renew INTEGER NOT NULL DEFAULT 0,
  test INTEGER NOT NULL DEFAULT 0,   -- license-tester / sandbox purchase
  checked_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (store, token_hash)
);
CREATE INDEX entitlements_user ON entitlements(user_id);
