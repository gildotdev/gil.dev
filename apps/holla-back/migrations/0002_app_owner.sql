CREATE TABLE app_owner (
  singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
  profile_id TEXT NOT NULL REFERENCES profiles(id)
);
