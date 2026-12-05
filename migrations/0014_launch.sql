-- Launch round: last activity (to delete long-inactive accounts), founding members, and invite rewards that can be
-- earned more than once per person (milestones), with one store-code pool per reward kind.

-- When the account was last used (updated at most once a day). Existing accounts start counting from now.
ALTER TABLE users ADD COLUMN last_seen_at INTEGER;
UPDATE users SET last_seen_at = CAST(strftime('%s', 'now') AS INTEGER) * 1000 WHERE last_seen_at IS NULL;

-- Founding members: the first 100 accounts that finish 2 server-timed workouts on 2 different days. Not linked to
-- users on purpose: a deleted account keeps its spot taken (only a random id remains), so there are never more than
-- 100 founders and deleting an account can't be used to free a spot.
CREATE TABLE IF NOT EXISTS founders (
  user_id TEXT PRIMARY KEY,
  number INTEGER NOT NULL UNIQUE,   -- 1..100, in the order they qualified
  qualified_at INTEGER NOT NULL
);

-- Rewards: now one row per person per kind (friend, inviter1, inviter3, inviter6, founder).
CREATE TABLE rewards_v2 (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('friend', 'inviter1', 'inviter3', 'inviter6', 'founder')),
  earned_at INTEGER NOT NULL,
  code TEXT,
  platform TEXT,
  PRIMARY KEY (user_id, kind)
);
INSERT INTO rewards_v2 (user_id, kind, earned_at, code, platform)
  SELECT user_id, CASE reason WHEN 'inviter' THEN 'inviter1' ELSE 'friend' END, earned_at, code, platform FROM rewards;
DROP TABLE rewards;
ALTER TABLE rewards_v2 RENAME TO rewards;

-- Each kind is a separate offer in the stores (Apple lets a person redeem one code per offer), so codes are pooled by
-- kind. Codes uploaded before this were 2-week codes: they serve the friend's reward and the first inviter reward.
ALTER TABLE reward_codes ADD COLUMN kind TEXT NOT NULL DEFAULT 'friend';
CREATE INDEX IF NOT EXISTS reward_codes_pool ON reward_codes(platform, kind, assigned_at);
