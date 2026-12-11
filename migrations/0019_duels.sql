-- Community: duels, your own challenges, you-vs-friend radar.
ALTER TABLE profiles ADD COLUMN duel_mode TEXT NOT NULL DEFAULT 'followers'; -- who can duel or compare with me: everyone|followers|mutual|off
ALTER TABLE social_stats ADD COLUMN muscles_week TEXT;                         -- {"chest":12,...} hard sets this week (radar only)
ALTER TABLE social_stats ADD COLUMN muscles_at INTEGER;

CREATE TABLE IF NOT EXISTS duels (
  id TEXT PRIMARY KEY,
  challenger_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  opponent_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  metric TEXT NOT NULL,            -- workouts | sets
  days INTEGER NOT NULL,
  status TEXT NOT NULL,            -- pending | active | declined | cancelled
  created_at INTEGER NOT NULL,
  starts_at INTEGER,
  ends_at INTEGER,
  c_progress INTEGER NOT NULL DEFAULT 0,
  o_progress INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS duels_challenger ON duels(challenger_id, status);
CREATE INDEX IF NOT EXISTS duels_opponent ON duels(opponent_id, status);

CREATE TABLE IF NOT EXISTS own_challenges (
  id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  metric TEXT NOT NULL,            -- workouts | sets
  target INTEGER NOT NULL,
  starts_at INTEGER NOT NULL,
  ends_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS own_challenges_owner ON own_challenges(owner_id, ends_at);
CREATE TABLE IF NOT EXISTS own_challenge_members (
  challenge_id TEXT NOT NULL REFERENCES own_challenges(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  progress INTEGER NOT NULL DEFAULT 0,
  joined_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  done_at INTEGER,
  PRIMARY KEY (challenge_id, user_id)
);
CREATE INDEX IF NOT EXISTS own_challenge_members_user ON own_challenge_members(user_id);
