CREATE TABLE IF NOT EXISTS workspace_profiles (
  workspace_id TEXT PRIMARY KEY REFERENCES workspaces(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES user(id) ON DELETE CASCADE,
  template TEXT NOT NULL DEFAULT 'blank',
  home_modules TEXT NOT NULL DEFAULT '["attention","upcoming","projects","knowledge"]',
  nav_order TEXT NOT NULL DEFAULT '["Home","Plan","Knowledge","Records"]',
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS workspace_profiles_user_idx ON workspace_profiles(user_id);
