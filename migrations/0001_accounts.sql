-- Accounts. Sign-in is only through Apple or Google, so no passwords are stored.
CREATE TABLE users (
  id TEXT PRIMARY KEY,               -- random id, never the email
  display_name TEXT NOT NULL DEFAULT '',
  email TEXT,                        -- as given by Apple/Google (Apple may give a relay address)
  created_at INTEGER NOT NULL,
  deleted_at INTEGER
);

-- One row per sign-in provider linked to an account.
CREATE TABLE identities (
  provider TEXT NOT NULL CHECK (provider IN ('apple', 'google')),
  subject TEXT NOT NULL,             -- the provider's stable user id
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (provider, subject)
);
CREATE INDEX identities_user ON identities(user_id);

-- App sessions. Only a SHA-256 hash of each token is stored, so a database leak can't be used to sign in.
CREATE TABLE sessions (
  token_hash TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  device TEXT NOT NULL DEFAULT ''
);
CREATE INDEX sessions_user ON sessions(user_id);
