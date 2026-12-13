ALTER TABLE members ADD COLUMN video_seen_at INTEGER NOT NULL DEFAULT 0;
UPDATE members SET video_seen_at = CAST(strftime('%s', 'now') AS INTEGER) * 1000 + 999;
CREATE INDEX ready_clips_by_room_and_time ON clips (room_id, updated_at) WHERE state = 'ready';
ALTER TABLE email_signin_attempts ADD COLUMN notification_box TEXT;

CREATE TABLE video_email_subscriptions (
  profile_id TEXT PRIMARY KEY NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
  address_box TEXT NOT NULL,
  cursor INTEGER NOT NULL,
  attempted_at INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE video_push_subscriptions (
  endpoint TEXT PRIMARY KEY NOT NULL,
  profile_id TEXT NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
  session_hash TEXT NOT NULL REFERENCES profile_sessions(session_hash) ON DELETE CASCADE,
  cursor INTEGER NOT NULL,
  attempted_at INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX video_push_by_profile ON video_push_subscriptions (profile_id);
CREATE INDEX video_push_by_session ON video_push_subscriptions (session_hash);

CREATE TABLE video_email_budget (
  day INTEGER PRIMARY KEY,
  used INTEGER NOT NULL
);
