-- Real wall-clock start of each demo visitor session (used for pruning and the demo clock).
CREATE TABLE demo_sessions (
  user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  started_at TEXT NOT NULL
);
