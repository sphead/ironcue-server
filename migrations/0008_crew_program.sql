-- "Follow a program together": the Ironcue program a crew follows (replaces the synced split for new crews).
-- program_id is a catalog id from the apps (e.g. "push_pull_legs"); NULL = none.
ALTER TABLE crews ADD COLUMN program_id TEXT;
ALTER TABLE crews ADD COLUMN program_days INTEGER;
ALTER TABLE crews ADD COLUMN program_started_at INTEGER;
ALTER TABLE crews ADD COLUMN program_by TEXT;
