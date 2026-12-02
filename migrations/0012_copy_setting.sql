-- "Let people copy my workouts" (on by default). Off: others get no sets × reps and no Copy button.
ALTER TABLE profiles ADD COLUMN allow_copy INTEGER NOT NULL DEFAULT 1;
CREATE INDEX IF NOT EXISTS posts_user_started ON posts(user_id, started_at);
