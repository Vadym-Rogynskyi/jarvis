-- Job search agent: the owner's resume/profile, and cover-note drafts linked to watch listings.
CREATE TABLE job_profiles (
  user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  resume_text TEXT NOT NULL,          -- pasted by the owner; never sent anywhere without a model being configured
  target_roles TEXT NOT NULL DEFAULT '[]',
  skills TEXT NOT NULL DEFAULT '[]',  -- extracted from the resume (owner can edit)
  preferred_states TEXT NOT NULL DEFAULT '[]',
  updated_at TEXT NOT NULL
);

CREATE TABLE job_cover_notes (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  watch_id TEXT NOT NULL REFERENCES watches(id) ON DELETE CASCADE,
  listing_key TEXT NOT NULL,
  draft_id TEXT NOT NULL REFERENCES drafts(id) ON DELETE CASCADE,
  created_at TEXT NOT NULL,
  PRIMARY KEY (user_id, watch_id, listing_key)
);
