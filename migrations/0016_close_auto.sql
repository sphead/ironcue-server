-- Close friends may join without asking (off by default): their request is accepted right away while there's room.
ALTER TABLE friend_settings ADD COLUMN close_auto INTEGER NOT NULL DEFAULT 0;
