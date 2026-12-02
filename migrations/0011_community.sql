-- Community: search, suggestions, boards and monthly challenges. Everything here is opt-in.
ALTER TABLE profiles ADD COLUMN discoverable INTEGER NOT NULL DEFAULT 1;  -- show up in search and suggestions
ALTER TABLE profiles ADD COLUMN on_boards INTEGER NOT NULL DEFAULT 0;     -- show me on boards (off by default)
ALTER TABLE profiles ADD COLUMN show_program INTEGER NOT NULL DEFAULT 1;  -- show my program (and match on it)
ALTER TABLE profiles ADD COLUMN gym_enc TEXT;                            -- gym name, AES-GCM encrypted
ALTER TABLE profiles ADD COLUMN gym_tag TEXT;                            -- keyed hash of the normalized gym name, for matching only
CREATE INDEX IF NOT EXISTS profiles_gym ON profiles(gym_tag);

-- Small totals the app sends (never the workout log). Validated and clamped by the server.
CREATE TABLE IF NOT EXISTS social_stats (
  user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  program_id TEXT,
  level INTEGER NOT NULL DEFAULT 1,
  experience TEXT,
  days INTEGER NOT NULL DEFAULT 0,        -- training weekdays as bits; used for matching, never shown
  goal INTEGER NOT NULL DEFAULT 3,
  streak INTEGER NOT NULL DEFAULT 0,      -- weeks in a row on goal
  improve_pct REAL,                       -- strength change over 30 days, %
  workouts_30 INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS social_stats_streak ON social_stats(streak DESC);
CREATE INDEX IF NOT EXISTS social_stats_improve ON social_stats(improve_pct DESC);
CREATE INDEX IF NOT EXISTS social_stats_program ON social_stats(program_id);

CREATE TABLE IF NOT EXISTS challenge_members (
  challenge_id TEXT NOT NULL,             -- e.g. 2026-12-workouts
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  progress INTEGER NOT NULL DEFAULT 0,
  joined_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  done_at INTEGER,
  PRIMARY KEY (challenge_id, user_id)
);
CREATE INDEX IF NOT EXISTS challenge_members_user ON challenge_members(user_id);

-- Shared routines become searchable by name (only for people with a public, findable profile).
ALTER TABLE shares ADD COLUMN name_key TEXT;
