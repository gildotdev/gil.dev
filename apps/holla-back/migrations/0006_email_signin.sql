ALTER TABLE profiles ADD COLUMN email_hash TEXT;
CREATE UNIQUE INDEX profiles_email_hash ON profiles (email_hash) WHERE email_hash IS NOT NULL;

CREATE TABLE email_signin_attempts (
  token_hash TEXT PRIMARY KEY NOT NULL,
  email_hash TEXT NOT NULL,
  display_name TEXT NOT NULL,
  profile_id TEXT,
  browser_hash TEXT,
  invite_hash TEXT,
  public_room TEXT,
  requested_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  used INTEGER NOT NULL DEFAULT 0 CHECK (used IN (0, 1))
);
CREATE INDEX email_attempts_by_recipient ON email_signin_attempts (email_hash, requested_at);
CREATE INDEX email_attempts_by_time ON email_signin_attempts (requested_at);

CREATE TRIGGER limit_email_signin_attempts BEFORE INSERT ON email_signin_attempts BEGIN
  SELECT CASE
    WHEN EXISTS (
      SELECT 1 FROM email_signin_attempts WHERE email_hash = NEW.email_hash AND requested_at > NEW.requested_at - 900000
      LIMIT 1 OFFSET 1
    ) THEN RAISE(ABORT, 'email_signin_rate_limit')
    WHEN EXISTS (
      SELECT 1 FROM email_signin_attempts WHERE requested_at > NEW.requested_at - 86400000
      LIMIT 1 OFFSET 59
    ) THEN RAISE(ABORT, 'email_signin_rate_limit')
  END;
END;
