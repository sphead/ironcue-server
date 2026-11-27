-- Partner mode. A pair is stored once, with user_a < user_b.
CREATE TABLE partner_invites (
  code TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE INDEX partner_invites_user ON partner_invites(user_id);

CREATE TABLE partners (
  user_a TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  user_b TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at INTEGER NOT NULL,
  weekly_goal INTEGER NOT NULL DEFAULT 6,          -- couple goal: sessions per week between the two
  goal_updated_at INTEGER,
  PRIMARY KEY (user_a, user_b),
  CHECK (user_a < user_b)
);
CREATE INDEX partners_b ON partners(user_b);

-- What partners see of each other: one short summary per finished workout (no sets detail beyond bests).
CREATE TABLE activity (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  key TEXT NOT NULL,                 -- the workout's start time (ms) as text
  started_at INTEGER NOT NULL,
  data TEXT NOT NULL,                -- JSON summary
  created_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, key)
);
CREATE INDEX activity_time ON activity(user_id, started_at);

-- Live "train together" sessions (the live state itself is in the LiveSession Durable Object).
CREATE TABLE live_sessions (
  id TEXT PRIMARY KEY,
  host_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  guest_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  plan TEXT NOT NULL,                -- JSON [{exercise, sets}]
  created_at INTEGER NOT NULL,
  ended_at INTEGER
);
CREATE INDEX live_host ON live_sessions(host_id, created_at);
CREATE INDEX live_guest ON live_sessions(guest_id, created_at);
