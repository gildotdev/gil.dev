CREATE TABLE profiles (
  id TEXT PRIMARY KEY,
  session_hash TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL
);

CREATE TABLE rooms (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  owner_id TEXT NOT NULL REFERENCES profiles(id),
  invite_hash TEXT NOT NULL UNIQUE,
  invite_expires INTEGER NOT NULL,
  stored_bytes INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);

CREATE TABLE members (
  profile_id TEXT NOT NULL REFERENCES profiles(id),
  room_id TEXT NOT NULL REFERENCES rooms(id),
  PRIMARY KEY (profile_id, room_id)
);

CREATE TABLE clips (
  room_id TEXT NOT NULL REFERENCES rooms(id),
  id TEXT NOT NULL,
  author_id TEXT NOT NULL REFERENCES profiles(id),
  caption TEXT NOT NULL,
  media_type TEXT NOT NULL,
  size INTEGER NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('uploading', 'ready', 'deleting', 'deleted')),
  updated_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (room_id, id)
);
CREATE INDEX clips_by_room ON clips (room_id, state, created_at DESC, id DESC);
CREATE INDEX clips_by_cleanup ON clips (state, updated_at);

CREATE TABLE storage_budget (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  stored_bytes INTEGER NOT NULL
);
INSERT INTO storage_budget VALUES (1, 0);

CREATE TRIGGER reserve_clip_storage BEFORE INSERT ON clips BEGIN
  SELECT CASE
    WHEN (SELECT stored_bytes FROM storage_budget WHERE id = 1) + NEW.size > 5000000000
      THEN RAISE(ABORT, 'app_storage_limit')
    WHEN (SELECT stored_bytes FROM rooms WHERE id = NEW.room_id) + NEW.size > 250000000
      THEN RAISE(ABORT, 'room_storage_limit')
  END;
  UPDATE storage_budget SET stored_bytes = stored_bytes + NEW.size WHERE id = 1;
  UPDATE rooms SET stored_bytes = stored_bytes + NEW.size WHERE id = NEW.room_id;
END;

CREATE TRIGGER release_clip_storage AFTER UPDATE OF state ON clips
WHEN NEW.state = 'deleted' AND OLD.state = 'deleting' BEGIN
  UPDATE storage_budget SET stored_bytes = stored_bytes - OLD.size WHERE id = 1;
  UPDATE rooms SET stored_bytes = stored_bytes - OLD.size WHERE id = OLD.room_id;
END;
