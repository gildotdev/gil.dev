CREATE TABLE address_submissions (
  id TEXT PRIMARY KEY NOT NULL,
  submitted_at TEXT NOT NULL,
  key_id TEXT NOT NULL,
  wrapped_key TEXT NOT NULL,
  iv TEXT NOT NULL,
  ciphertext TEXT NOT NULL
);
