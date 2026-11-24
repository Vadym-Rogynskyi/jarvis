-- Jarvis schema v1. All timestamps are ISO-8601 UTC strings ("...Z").
-- Every private row carries user_id; repositories always filter by it.

CREATE TABLE users (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('owner','demo_visitor')),
  email TEXT UNIQUE,
  password_hash TEXT,
  display_name TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE preferences (
  user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  timezone TEXT NOT NULL DEFAULT 'America/New_York',
  working_start TEXT NOT NULL DEFAULT '09:00',
  working_end TEXT NOT NULL DEFAULT '18:00',
  quiet_start TEXT NOT NULL DEFAULT '22:00',
  quiet_end TEXT NOT NULL DEFAULT '07:00',
  buffer_minutes INTEGER NOT NULL DEFAULT 0,
  briefing_time TEXT NOT NULL DEFAULT '07:30',
  briefing_days TEXT NOT NULL DEFAULT 'MO,TU,WE,TH,FR',
  topics TEXT NOT NULL DEFAULT '[]',
  answer_length TEXT NOT NULL DEFAULT 'short' CHECK (answer_length IN ('short','medium','detailed')),
  language TEXT NOT NULL DEFAULT 'en' CHECK (language IN ('en','uk','ru')),
  notification_channel TEXT NOT NULL DEFAULT 'inbox' CHECK (notification_channel IN ('inbox','email','both')),
  verified_email TEXT,
  muted_until TEXT,
  batch_notifications INTEGER NOT NULL DEFAULT 1,
  onboarded_at TEXT,
  updated_at TEXT NOT NULL
);

CREATE TABLE budgets (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  day TEXT NOT NULL,                 -- local date YYYY-MM-DD
  lane TEXT NOT NULL CHECK (lane IN ('interactive','scheduled')),
  model_calls INTEGER NOT NULL DEFAULT 0,
  search_calls INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (user_id, day, lane)
);

CREATE TABLE conversations (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  deleted_at TEXT
);
CREATE INDEX conversations_user ON conversations(user_id, updated_at);

CREATE TABLE messages (
  id TEXT PRIMARY KEY,
  conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role TEXT NOT NULL CHECK (role IN ('user','assistant')),
  content TEXT NOT NULL,
  payload TEXT,                      -- structured answer JSON (items, numbers, citations, memories used)
  status TEXT NOT NULL DEFAULT 'complete' CHECK (status IN ('complete','interrupted','failed')),
  created_at TEXT NOT NULL
);
CREATE INDEX messages_conv ON messages(conversation_id, created_at);

CREATE TABLE tasks (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  notes TEXT,
  due_at TEXT,
  duration_minutes INTEGER,
  priority INTEGER NOT NULL DEFAULT 2 CHECK (priority BETWEEN 1 AND 3), -- 1 high
  consequence TEXT,
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','done')),
  recurrence_rule TEXT,              -- e.g. FREQ=WEEKLY;BYDAY=MO,WE
  recurrence_tz TEXT,
  source_kind TEXT,                  -- briefing_item|document|watch|conversation|manual
  source_ref TEXT,
  idempotency_key TEXT,
  completed_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (user_id, idempotency_key)
);
CREATE INDEX tasks_user ON tasks(user_id, status, due_at);

CREATE TABLE task_dependencies (
  task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  depends_on_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  PRIMARY KEY (task_id, depends_on_id),
  CHECK (task_id <> depends_on_id)
);

CREATE TABLE connections (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  provider TEXT NOT NULL,            -- google_calendar|anthropic_search|resend_email|gmail_send
  status TEXT NOT NULL CHECK (status IN ('not_connected','connected','revoked','error')),
  account_label TEXT,
  scopes TEXT,
  token_ciphertext TEXT,             -- AES-GCM encrypted JSON; never logged
  last_attempt_at TEXT,
  last_success_at TEXT,
  last_error TEXT,
  sync_cursor TEXT,
  updated_at TEXT NOT NULL,
  UNIQUE (user_id, provider)
);

CREATE TABLE events (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  calendar_id TEXT NOT NULL,         -- 'local' or provider calendar id
  calendar_label TEXT NOT NULL,
  provider_event_id TEXT,
  title TEXT NOT NULL,
  start_at TEXT NOT NULL,
  end_at TEXT NOT NULL,
  timezone TEXT NOT NULL,
  location TEXT,
  attendees TEXT,                    -- JSON array
  description TEXT,
  created_by_jarvis INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'confirmed',
  previous_start_at TEXT,            -- for "moved" change detection
  updated_at TEXT NOT NULL,
  UNIQUE (user_id, calendar_id, provider_event_id)
);
CREATE INDEX events_user_time ON events(user_id, start_at);

CREATE TABLE briefings (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('on_demand','morning','weekly')),
  local_date TEXT NOT NULL,
  timezone TEXT NOT NULL,
  generated_at TEXT NOT NULL,
  successful INTEGER NOT NULL,
  snapshot TEXT NOT NULL,            -- state fingerprint for "changes since"
  payload TEXT NOT NULL              -- full briefing JSON as shown
);
CREATE INDEX briefings_user ON briefings(user_id, generated_at);

CREATE TABLE documents (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  filename TEXT NOT NULL,
  mime TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('pdf','markdown','text','csv')),
  size_bytes INTEGER NOT NULL,
  sha256 TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('processing','ready','empty','failed')),
  status_detail TEXT,
  tags TEXT NOT NULL DEFAULT '[]',
  columns TEXT,                      -- CSV header JSON
  page_count INTEGER,
  created_at TEXT NOT NULL,
  UNIQUE (user_id, sha256)
);

CREATE TABLE document_chunks (
  id TEXT PRIMARY KEY,
  document_id TEXT NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  ordinal INTEGER NOT NULL,
  ref_label TEXT NOT NULL,           -- "Page 2", "§ Deliverables", "Rows 2–6"
  page INTEGER,
  section TEXT,
  row_start INTEGER,
  row_end INTEGER,
  text TEXT NOT NULL
);
CREATE INDEX chunks_doc ON document_chunks(document_id, ordinal);
CREATE VIRTUAL TABLE chunk_fts USING fts5(chunk_id UNINDEXED, user_id UNINDEXED, text);

CREATE TABLE retrieval_cache (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  query_hash TEXT NOT NULL,
  document_ids TEXT NOT NULL,        -- JSON array, used for purge on delete
  result TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (user_id, query_hash)
);

CREATE TABLE memories (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  topic TEXT NOT NULL,               -- normalized key, e.g. "practice time"
  value TEXT NOT NULL,
  scope TEXT,                        -- project scope or NULL for global
  source TEXT NOT NULL,              -- "Conversation: <title>" etc.
  source_message_id TEXT,
  status TEXT NOT NULL CHECK (status IN ('proposed','active','superseded','forgotten')),
  supersedes_id TEXT REFERENCES memories(id),
  expires_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX memories_user ON memories(user_id, status, topic);

CREATE TABLE research_reports (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  question TEXT NOT NULL,
  depth TEXT NOT NULL CHECK (depth IN ('quick','detailed')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE research_revisions (
  id TEXT PRIMARY KEY,
  report_id TEXT NOT NULL REFERENCES research_reports(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  revision INTEGER NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('complete','partial','failed')),
  answer TEXT NOT NULL,              -- JSON: claims with citation ids
  unanswered TEXT NOT NULL,          -- JSON array
  gap_note TEXT,
  change_summary TEXT,
  provider TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE (report_id, revision)
);
CREATE TABLE research_sources (
  id TEXT PRIMARY KEY,
  revision_id TEXT NOT NULL REFERENCES research_revisions(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  publisher TEXT,
  title TEXT NOT NULL,
  url TEXT NOT NULL,
  published_at TEXT,
  retrieved_at TEXT NOT NULL,
  excerpt TEXT,
  is_official INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE watches (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  spec TEXT NOT NULL,                -- JSON WatchSpec (query, geography, rules, sources, threshold, channel)
  schedule_rule TEXT NOT NULL,       -- FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR;BYHOUR=7;BYMINUTE=0
  timezone TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('draft','active','paused')),
  spec_version INTEGER NOT NULL DEFAULT 1,
  next_run_at TEXT,
  last_attempt_at TEXT,
  last_success_at TEXT,
  last_error TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE watch_runs (
  id TEXT PRIMARY KEY,               -- stable: hash(watch_id, scheduled_for)
  watch_id TEXT NOT NULL REFERENCES watches(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  scheduled_for TEXT NOT NULL,
  trigger TEXT NOT NULL CHECK (trigger IN ('schedule','manual','baseline')),
  status TEXT NOT NULL CHECK (status IN ('running','succeeded','partial','failed')),
  spec_version INTEGER NOT NULL,
  started_at TEXT NOT NULL,
  finished_at TEXT,
  sources_ok INTEGER NOT NULL DEFAULT 0,
  sources_failed INTEGER NOT NULL DEFAULT 0,
  summary TEXT,
  error TEXT
);
CREATE INDEX watch_runs_watch ON watch_runs(watch_id, started_at);

-- Current known state per listing (what Jarvis believes exists).
CREATE TABLE watch_listings (
  watch_id TEXT NOT NULL REFERENCES watches(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  listing_key TEXT NOT NULL,         -- normalized org+title+location
  title TEXT NOT NULL,
  organization TEXT,
  location TEXT,
  description TEXT,
  url TEXT NOT NULL,
  alt_urls TEXT NOT NULL DEFAULT '[]',
  source_id TEXT NOT NULL,
  deadline TEXT,
  published_at TEXT,
  first_seen_at TEXT NOT NULL,
  last_seen_at TEXT NOT NULL,
  missed_runs INTEGER NOT NULL DEFAULT 0,
  state TEXT NOT NULL CHECK (state IN ('active','missing','removed')),
  match_reasons TEXT NOT NULL,
  PRIMARY KEY (watch_id, listing_key)
);

CREATE TABLE watch_observations (
  id TEXT PRIMARY KEY,               -- hash(run_id, listing_key, change_type)
  run_id TEXT NOT NULL REFERENCES watch_runs(id) ON DELETE CASCADE,
  watch_id TEXT NOT NULL REFERENCES watches(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  listing_key TEXT NOT NULL,
  change_type TEXT NOT NULL CHECK (change_type IN ('baseline','new','deadline_changed','removed','repost','unchanged')),
  old_value TEXT,
  new_value TEXT,
  source_url TEXT,
  detail TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE jobs (
  id TEXT PRIMARY KEY,               -- stable id per (kind, subject, scheduled_for)
  user_id TEXT REFERENCES users(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('watch_run','morning_brief','deliver_notifications')),
  subject_id TEXT,
  run_at TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('queued','running','succeeded','failed','dead')),
  attempts INTEGER NOT NULL DEFAULT 0,
  max_attempts INTEGER NOT NULL DEFAULT 3,
  lease_owner TEXT,
  lease_until TEXT,
  last_error TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX jobs_due ON jobs(status, run_at);

CREATE TABLE worker_heartbeats (
  worker_id TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('worker','cron')),
  last_beat_at TEXT NOT NULL,
  info TEXT
);

CREATE TABLE notifications (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  dedupe_key TEXT NOT NULL,
  kind TEXT NOT NULL,                -- watch_change|briefing|system
  title TEXT NOT NULL,
  body TEXT NOT NULL,
  link TEXT,
  payload TEXT,
  created_at TEXT NOT NULL,          -- when the change was found
  deliver_after TEXT NOT NULL,       -- quiet hours / batching
  delivered_at TEXT,                 -- when it reached the inbox
  read_at TEXT,
  UNIQUE (user_id, dedupe_key)
);
CREATE INDEX notifications_user ON notifications(user_id, delivered_at);

CREATE TABLE deliveries (
  id TEXT PRIMARY KEY,               -- hash(notification_id, channel)
  notification_id TEXT NOT NULL REFERENCES notifications(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  channel TEXT NOT NULL CHECK (channel IN ('inbox','email')),
  status TEXT NOT NULL CHECK (status IN ('pending','delivered','failed','skipped','unknown')),
  provider_receipt TEXT,
  attempts INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  updated_at TEXT NOT NULL
);

CREATE TABLE proposals (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('calendar_blocks','email_send','task_batch','memory_save')),
  title TEXT NOT NULL,
  revision INTEGER NOT NULL DEFAULT 1,
  payload TEXT NOT NULL,             -- normalized JSON of what will happen
  payload_hash TEXT NOT NULL,
  target TEXT NOT NULL,              -- human label: which calendar / recipient
  status TEXT NOT NULL CHECK (status IN ('pending','approved','completed','failed','partial','unknown','dismissed','superseded')),
  conversation_id TEXT,
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE proposal_revisions (
  proposal_id TEXT NOT NULL REFERENCES proposals(id) ON DELETE CASCADE,
  revision INTEGER NOT NULL,
  payload TEXT NOT NULL,
  payload_hash TEXT NOT NULL,
  reason TEXT,
  created_at TEXT NOT NULL,
  PRIMARY KEY (proposal_id, revision)
);

CREATE TABLE approvals (
  id TEXT PRIMARY KEY,
  proposal_id TEXT NOT NULL REFERENCES proposals(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  revision INTEGER NOT NULL,
  payload_hash TEXT NOT NULL,
  approved_via TEXT NOT NULL CHECK (approved_via IN ('ui_click','keyboard')),
  expires_at TEXT NOT NULL,
  consumed_at TEXT,
  created_at TEXT NOT NULL,
  UNIQUE (proposal_id, revision)
);

CREATE TABLE action_receipts (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  proposal_id TEXT REFERENCES proposals(id) ON DELETE SET NULL,
  idempotency_key TEXT NOT NULL,
  action TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending','approved','completed','failed','partial','unknown')),
  affected TEXT NOT NULL DEFAULT '[]',   -- JSON [{kind,id,label,status}]
  provider_receipt TEXT,
  undo TEXT,                         -- JSON describing reversible local change, or NULL
  undone_at TEXT,
  message TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (user_id, idempotency_key)
);

CREATE TABLE drafts (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('email','post','notes')),
  revision INTEGER NOT NULL DEFAULT 1,
  recipients TEXT NOT NULL DEFAULT '[]',
  subject TEXT,
  body TEXT NOT NULL,
  attachments TEXT NOT NULL DEFAULT '[]',
  grounding TEXT NOT NULL DEFAULT '[]',  -- facts used, each with source
  send_status TEXT NOT NULL DEFAULT 'draft' CHECK (send_status IN ('draft','sending','sent','failed','unknown')),
  provider_message_id TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE activity (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  at TEXT NOT NULL,
  kind TEXT NOT NULL,
  summary TEXT NOT NULL,
  status TEXT NOT NULL,
  ref_kind TEXT,
  ref_id TEXT
);
CREATE INDEX activity_user ON activity(user_id, at);

CREATE TABLE agent_runs (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  conversation_id TEXT,
  prompt_version TEXT NOT NULL,
  engine TEXT NOT NULL,              -- anthropic|scripted
  request TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('running','completed','failed','cancelled','budget_stopped')),
  iterations INTEGER NOT NULL DEFAULT 0,
  started_at TEXT NOT NULL,
  finished_at TEXT,
  error TEXT
);
CREATE TABLE tool_calls (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES agent_runs(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  tool TEXT NOT NULL,
  input TEXT NOT NULL,
  output_summary TEXT,
  status TEXT NOT NULL CHECK (status IN ('ok','error','denied')),
  started_at TEXT NOT NULL,
  finished_at TEXT
);

CREATE TABLE opportunities (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  organization TEXT NOT NULL,
  location TEXT,
  benefits TEXT,
  duties TEXT,
  deadline TEXT,
  url TEXT,
  stage TEXT NOT NULL CHECK (stage IN ('saved','applied','interview','follow_up','closed')),
  schedule_fit TEXT,
  source_listing_key TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
