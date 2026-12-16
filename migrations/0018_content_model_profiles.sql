CREATE TABLE IF NOT EXISTS content_model_profiles (
  id TEXT PRIMARY KEY NOT NULL,
  name TEXT NOT NULL,
  base_url TEXT NOT NULL,
  model TEXT NOT NULL,
  encrypted_api_key TEXT,
  enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS content_model_profile_users (
  user_id TEXT PRIMARY KEY NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  profile_id TEXT NOT NULL REFERENCES content_model_profiles(id) ON DELETE CASCADE,
  assigned_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS content_model_profile_users_profile_id_idx
  ON content_model_profile_users(profile_id);
