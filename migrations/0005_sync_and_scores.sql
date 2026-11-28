-- Synced program: the pair shares training weekdays and a split; each phone works out the day from these.
ALTER TABLE partners ADD COLUMN sync_split TEXT;          -- FULL_BODY | UPPER_LOWER | PUSH_PULL_LEGS, NULL = off
ALTER TABLE partners ADD COLUMN sync_days TEXT;           -- ISO weekdays "1,3,5" (1 = Monday)
ALTER TABLE partners ADD COLUMN sync_anchor TEXT;         -- YYYY-MM-DD, a Monday: where the rotation starts
ALTER TABLE partners ADD COLUMN sync_by TEXT;             -- who set it up / changed it last
ALTER TABLE partners ADD COLUMN sync_updated_at INTEGER;

-- Fair fight: each person's own improvement score for a month, worked out on their phone.
CREATE TABLE fair_scores (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  period TEXT NOT NULL,              -- YYYY-MM
  pct REAL,                          -- % improvement vs own baseline (NULL = not enough data yet)
  lifts INTEGER NOT NULL,
  sessions INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, period)
);
