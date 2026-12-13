ALTER TABLE profiles ADD COLUMN custom_name TEXT;
ALTER TABLE profiles ADD COLUMN atproto_name TEXT;
ALTER TABLE profiles ADD COLUMN atproto_handle TEXT;

CREATE TABLE profile_photos (
  profile_id TEXT PRIMARY KEY NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
  image BLOB NOT NULL CHECK (length(image) <= 32768),
  media_type TEXT NOT NULL CHECK (media_type IN ('image/jpeg', 'image/webp')),
  source TEXT NOT NULL CHECK (source IN ('bluesky', 'upload'))
);
