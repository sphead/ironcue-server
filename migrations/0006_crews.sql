-- Crews replace one-to-one partners. A crew has 2 members (free) or up to 6 (the owner has Pro).
-- Each person is in at most one crew. Existing partner pairs become crews of two.
CREATE TABLE crews (
  id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at INTEGER NOT NULL,
  weekly_goal INTEGER NOT NULL DEFAULT 6,          -- sessions per week between all members
  goal_updated_at INTEGER,
  sync_split TEXT,                                 -- synced program, NULL = off
  sync_days TEXT,
  sync_anchor TEXT,
  sync_by TEXT,
  sync_updated_at INTEGER
);

CREATE TABLE crew_members (
  crew_id TEXT NOT NULL REFERENCES crews(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL UNIQUE REFERENCES users(id) ON DELETE CASCADE,
  joined_at INTEGER NOT NULL,
  PRIMARY KEY (crew_id, user_id)
);

-- Reusable for 7 days while the crew has room. One active code per crew.
CREATE TABLE crew_invites (
  code TEXT PRIMARY KEY,
  crew_id TEXT NOT NULL UNIQUE REFERENCES crews(id) ON DELETE CASCADE,
  created_by TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);

CREATE TABLE crew_live (
  id TEXT PRIMARY KEY,
  crew_id TEXT NOT NULL REFERENCES crews(id) ON DELETE CASCADE,
  host_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  plan TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  ended_at INTEGER
);
CREATE INDEX crew_live_crew ON crew_live(crew_id, created_at);

-- Move existing pairs over: user_a becomes the owner, and (as each person was in at most one pair)
-- user_a's id doubles as the crew id.
INSERT INTO crews (id, owner_id, created_at, weekly_goal, goal_updated_at, sync_split, sync_days, sync_anchor, sync_by, sync_updated_at)
  SELECT user_a, user_a, created_at, weekly_goal, goal_updated_at, sync_split, sync_days, sync_anchor, sync_by, sync_updated_at FROM partners;
INSERT INTO crew_members (crew_id, user_id, joined_at) SELECT user_a, user_a, created_at FROM partners;
INSERT INTO crew_members (crew_id, user_id, joined_at) SELECT user_a, user_b, created_at FROM partners;

DROP TABLE partner_invites;
DROP TABLE partners;
DROP TABLE live_sessions;
