-- Training now with friends (mutual follows and crew members), alerts when friends start, and push tokens.
-- Off by default: nobody sees you train until you choose who can.

CREATE TABLE IF NOT EXISTS friend_settings (
  user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  visibility TEXT NOT NULL DEFAULT 'nobody' CHECK (visibility IN ('nobody', 'close', 'all')),
  notify INTEGER NOT NULL DEFAULT 0,          -- alert me when a friend starts training
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS close_friends (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  friend_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  PRIMARY KEY (user_id, friend_id)
);

-- A workout someone is doing right now that their friends may join. Deleted as soon as it ends (no history).
CREATE TABLE IF NOT EXISTS friend_live (
  id TEXT PRIMARY KEY,
  host_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  plan TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS friend_live_host ON friend_live(host_id);

-- Requests to join a session: pending until the host accepts or declines.
CREATE TABLE IF NOT EXISTS friend_live_members (
  session_id TEXT NOT NULL REFERENCES friend_live(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  status TEXT NOT NULL CHECK (status IN ('pending', 'accepted', 'declined')),
  created_at INTEGER NOT NULL,
  PRIMARY KEY (session_id, user_id)
);

-- Where to send push notifications (a phone's FCM / APNs token) and its time zone (for quiet hours).
CREATE TABLE IF NOT EXISTS push_tokens (
  token TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  platform TEXT NOT NULL CHECK (platform IN ('android', 'ios')),
  tz TEXT,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS push_tokens_user ON push_tokens(user_id);

-- "Friend started training" alerts already sent today (at most one per friend per day). Kept for 2 days.
CREATE TABLE IF NOT EXISTS push_sent (
  sender_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  recipient_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  day TEXT NOT NULL,
  PRIMARY KEY (sender_id, recipient_id, day)
);
