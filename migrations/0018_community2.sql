-- Community 2.0: who sees each post, comments, quick reactions, mute, and a quiet hold on boards after "looks fake" reports.
ALTER TABLE posts ADD COLUMN audience TEXT NOT NULL DEFAULT 'everyone';        -- everyone | followers | close
ALTER TABLE posts ADD COLUMN comments_mode TEXT NOT NULL DEFAULT 'followers';  -- everyone | followers | close | off
ALTER TABLE profiles ADD COLUMN boards_hold INTEGER NOT NULL DEFAULT 0;        -- 1 = off the boards until reviewed
ALTER TABLE reports ADD COLUMN comment_id TEXT;

CREATE TABLE IF NOT EXISTS reactions (
  post_id TEXT NOT NULL REFERENCES posts(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  emoji TEXT NOT NULL CHECK (emoji IN ('strong', 'fire', 'clap')),
  created_at INTEGER NOT NULL,
  PRIMARY KEY (post_id, user_id, emoji)
);

CREATE TABLE IF NOT EXISTS comments (
  id TEXT PRIMARY KEY,
  post_id TEXT NOT NULL REFERENCES posts(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  text TEXT NOT NULL,
  hidden INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS comments_post ON comments(post_id, created_at);
CREATE INDEX IF NOT EXISTS comments_user ON comments(user_id, created_at);

CREATE TABLE IF NOT EXISTS mutes (
  muter_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  muted_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (muter_id, muted_id)
);
