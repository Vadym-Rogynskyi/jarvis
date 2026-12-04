-- Bill & deadline watcher: short summaries of bill-like emails (never full message bodies).
CREATE TABLE bill_items (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  bill_key TEXT NOT NULL,             -- vendor + due date + amount, so reminder emails for one bill merge
  kind TEXT NOT NULL CHECK (kind IN ('bill','renewal','deadline')),
  vendor TEXT NOT NULL,
  subject TEXT NOT NULL,
  amount_cents INTEGER,               -- NULL when the email states no amount
  due_date TEXT,                      -- YYYY-MM-DD in the owner's timezone; NULL when not stated
  past_due INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','paid','dismissed')),
  status_note TEXT,                   -- e.g. "Payment confirmation email on Apr 15"
  message_ids TEXT NOT NULL DEFAULT '[]',
  source_from TEXT,
  source_date TEXT,
  snippet TEXT,                       -- at most 200 characters
  link TEXT,
  reasons TEXT NOT NULL DEFAULT '[]', -- why Jarvis thinks this is a bill
  first_seen_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (user_id, bill_key)
);
CREATE INDEX bill_items_due ON bill_items (user_id, status, due_date);

CREATE TABLE bill_scans (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  trigger TEXT NOT NULL,              -- manual|schedule
  started_at TEXT NOT NULL,
  finished_at TEXT,
  status TEXT NOT NULL CHECK (status IN ('running','succeeded','failed')),
  messages_checked INTEGER NOT NULL DEFAULT 0,
  new_items INTEGER NOT NULL DEFAULT 0,
  updated_items INTEGER NOT NULL DEFAULT 0,
  auto_paid INTEGER NOT NULL DEFAULT 0,
  error TEXT
);
CREATE INDEX bill_scans_user ON bill_scans (user_id, started_at);
