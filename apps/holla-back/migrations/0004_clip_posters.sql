ALTER TABLE storage_budget ADD COLUMN poster_bytes INTEGER NOT NULL DEFAULT 0;

CREATE TABLE clip_posters (
  room_id TEXT NOT NULL,
  clip_id TEXT NOT NULL,
  jpeg BLOB NOT NULL CHECK (length(jpeg) BETWEEN 5 AND 32000),
  PRIMARY KEY (room_id, clip_id),
  FOREIGN KEY (room_id, clip_id) REFERENCES clips (room_id, id) ON DELETE CASCADE
) STRICT;

CREATE TRIGGER reserve_poster_storage BEFORE INSERT ON clip_posters
WHEN (SELECT poster_bytes FROM storage_budget WHERE id = 1) + length(NEW.jpeg) > 64000000
BEGIN
  SELECT RAISE(ABORT, 'poster_storage_limit');
END;

CREATE TRIGGER record_poster_storage AFTER INSERT ON clip_posters BEGIN
  UPDATE storage_budget SET poster_bytes = poster_bytes + length(NEW.jpeg) WHERE id = 1;
END;

CREATE TRIGGER release_poster_storage AFTER DELETE ON clip_posters BEGIN
  UPDATE storage_budget SET poster_bytes = poster_bytes - length(OLD.jpeg) WHERE id = 1;
END;

CREATE TRIGGER remove_poster_with_clip AFTER UPDATE OF state ON clips
WHEN NEW.state = 'deleting' AND OLD.state <> 'deleting'
BEGIN
  DELETE FROM clip_posters WHERE room_id = NEW.room_id AND clip_id = NEW.id;
END;
