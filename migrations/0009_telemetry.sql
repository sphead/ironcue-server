-- Privacy-friendly usage numbers and crash reports.
-- No accounts, names, emails, ad IDs or IP addresses: just a random install id the app makes (and can reset).
CREATE TABLE IF NOT EXISTS installs (
  install TEXT PRIMARY KEY,
  platform TEXT NOT NULL,
  first_day INTEGER NOT NULL,   -- days since 1970-01-01 (UTC)
  last_day INTEGER NOT NULL,
  app_version TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS installs_first ON installs(first_day);

-- One row per install per day it was used: opened, and how many workouts were finished.
CREATE TABLE IF NOT EXISTS install_days (
  install TEXT NOT NULL,
  day INTEGER NOT NULL,
  workouts INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (install, day)
);
CREATE INDEX IF NOT EXISTS install_days_day ON install_days(day);

CREATE TABLE IF NOT EXISTS crashes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  at INTEGER NOT NULL,
  install TEXT NOT NULL,
  platform TEXT NOT NULL,
  app_version TEXT NOT NULL,
  os TEXT NOT NULL,
  device TEXT NOT NULL,
  kind TEXT NOT NULL,
  message TEXT NOT NULL,
  stack TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS crashes_at ON crashes(at);
