-- One backup per account: the app's own data as gzip-compressed JSON ("ironcue-backup" format v1).
-- version goes up by one on every upload; uploads must name the version they replace (no silent overwrites).
CREATE TABLE backups (
  user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  version INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  size INTEGER NOT NULL,
  platform TEXT NOT NULL DEFAULT '',
  device TEXT NOT NULL DEFAULT '',
  data BLOB NOT NULL
);
