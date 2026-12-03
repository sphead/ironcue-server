-- Official Ironcue account, text and tip posts, the weekly tip schedule, and invite rewards.

-- The official account: set only from the private admin page ("Make official"). One at a time.
ALTER TABLE profiles ADD COLUMN official INTEGER NOT NULL DEFAULT 0;
ALTER TABLE profiles ADD COLUMN pinned_post TEXT;            -- a post of the official account shown at the top of its page
ALTER TABLE profiles ADD COLUMN prev_username TEXT;          -- the name it had before it became "ironcue"

-- workout (default) | text (official announcements) | tip (official weekly tips; data = {"tip": n})
ALTER TABLE posts ADD COLUMN kind TEXT NOT NULL DEFAULT 'workout';

-- One row per week (Monday date in New York time). The slot is a random time between 9:00 and 19:00 New York time.
CREATE TABLE IF NOT EXISTS tip_weeks (
  week TEXT PRIMARY KEY,           -- "2026-11-30"
  slot_at INTEGER NOT NULL,        -- when to post (ms, UTC)
  tip_id INTEGER,                  -- set when posted
  post_id TEXT,
  posted_at INTEGER,               -- set when claimed for posting (prevents a second post that week)
  created_at INTEGER NOT NULL
);

-- Upcoming tips the official account chose to skip (used once, when the turn of that tip comes).
CREATE TABLE IF NOT EXISTS tip_skips (
  tip_id INTEGER PRIMARY KEY,
  created_at INTEGER NOT NULL
);

-- Invite a friend: one personal code per person.
CREATE TABLE IF NOT EXISTS invite_codes (
  user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  code TEXT NOT NULL UNIQUE,
  rewarded_at INTEGER,             -- the inviter's one reward was earned
  created_at INTEGER NOT NULL
);

-- A new account that used someone's code. Qualifies after 2 server-timed workouts on 2 different days.
CREATE TABLE IF NOT EXISTS invite_claims (
  friend_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  inviter_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at INTEGER NOT NULL,
  qualified_at INTEGER
);
CREATE INDEX IF NOT EXISTS invite_claims_inviter ON invite_claims(inviter_id);

-- Workouts timed by the server for the invite check: started (token) and finished (with the set count).
CREATE TABLE IF NOT EXISTS invite_workouts (
  token_hash TEXT PRIMARY KEY,
  friend_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  started_at INTEGER NOT NULL,     -- server time
  finished_at INTEGER,             -- server time
  sets INTEGER,
  counted INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS invite_workouts_friend ON invite_workouts(friend_id, started_at);

-- 2-week codes from App Store Connect (offer codes) and Google Play (promo codes), uploaded on the admin page.
CREATE TABLE IF NOT EXISTS reward_codes (
  code TEXT PRIMARY KEY,
  platform TEXT NOT NULL CHECK (platform IN ('ios', 'android')),
  user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  assigned_at INTEGER,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS reward_codes_free ON reward_codes(platform, assigned_at);

-- Rewards earned (one per person): who, why, and the code once one is handed out.
CREATE TABLE IF NOT EXISTS rewards (
  user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  reason TEXT NOT NULL CHECK (reason IN ('inviter', 'friend')),
  earned_at INTEGER NOT NULL,
  code TEXT,
  platform TEXT
);
