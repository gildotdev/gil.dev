ALTER TABLE rooms ADD COLUMN is_public INTEGER NOT NULL DEFAULT 0 CHECK (is_public IN (0, 1));
ALTER TABLE members ADD COLUMN public_only INTEGER NOT NULL DEFAULT 0 CHECK (public_only IN (0, 1));

CREATE INDEX public_rooms_by_date ON rooms (created_at DESC, id) WHERE is_public = 1;
CREATE INDEX public_members_by_room ON members (room_id) WHERE public_only = 1;
CREATE INDEX clips_daily_by_author ON clips (author_id, created_at);
CREATE INDEX clips_daily_by_room ON clips (room_id, created_at);
CREATE INDEX clips_daily ON clips (created_at);

CREATE TRIGGER limit_daily_clip_uploads BEFORE INSERT ON clips
WHEN NOT EXISTS (SELECT 1 FROM clips WHERE room_id = NEW.room_id AND id = NEW.id)
BEGIN
  SELECT CASE
    WHEN EXISTS (
      SELECT 1 FROM clips WHERE author_id = NEW.author_id AND created_at > NEW.created_at - 86400000
      LIMIT 1 OFFSET 19
    ) THEN RAISE(ABORT, 'author_daily_upload_limit')
    WHEN EXISTS (
      SELECT 1 FROM clips WHERE room_id = NEW.room_id AND created_at > NEW.created_at - 86400000
      LIMIT 1 OFFSET 74
    ) THEN RAISE(ABORT, 'room_daily_upload_limit')
    WHEN EXISTS (
      SELECT 1 FROM clips WHERE created_at > NEW.created_at - 86400000
      LIMIT 1 OFFSET 249
    ) THEN RAISE(ABORT, 'app_daily_upload_limit')
  END;
END;
