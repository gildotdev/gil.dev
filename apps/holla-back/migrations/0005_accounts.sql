ALTER TABLE profiles ADD COLUMN atproto_did TEXT;
CREATE UNIQUE INDEX profiles_atproto_did ON profiles (atproto_did) WHERE atproto_did IS NOT NULL;

CREATE TABLE profile_sessions (
  session_hash TEXT PRIMARY KEY NOT NULL,
  profile_id TEXT NOT NULL REFERENCES profiles(id),
  expires_at INTEGER NOT NULL
);
CREATE INDEX profile_sessions_expiration ON profile_sessions (expires_at);

CREATE TABLE oauth_attempts (
  state TEXT PRIMARY KEY NOT NULL,
  browser_hash TEXT NOT NULL,
  payload TEXT NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE INDEX oauth_attempts_expiration ON oauth_attempts (expires_at);
