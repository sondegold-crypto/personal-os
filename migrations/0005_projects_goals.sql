CREATE TABLE IF NOT EXISTS project_milestones (
 id TEXT PRIMARY KEY,
 user_id TEXT NOT NULL REFERENCES user(id) ON DELETE CASCADE,
 project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
 title TEXT NOT NULL,
 description TEXT,
 due_date TEXT,
 status TEXT NOT NULL DEFAULT 'not_started',
 sort_order INTEGER NOT NULL DEFAULT 0,
 completed_at TEXT,
 created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
 updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS project_milestones_project_idx ON project_milestones(user_id,project_id,sort_order,due_date);

CREATE TABLE IF NOT EXISTS project_updates (
 id TEXT PRIMARY KEY,
 user_id TEXT NOT NULL REFERENCES user(id) ON DELETE CASCADE,
 project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
 title TEXT NOT NULL,
 body TEXT,
 update_type TEXT NOT NULL DEFAULT 'update',
 created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS project_updates_project_idx ON project_updates(user_id,project_id,created_at);

CREATE TABLE IF NOT EXISTS goals (
 id TEXT PRIMARY KEY,
 user_id TEXT NOT NULL REFERENCES user(id) ON DELETE CASCADE,
 workspace_id TEXT REFERENCES workspaces(id) ON DELETE SET NULL,
 title TEXT NOT NULL,
 description TEXT,
 status TEXT NOT NULL DEFAULT 'active',
 target_date TEXT,
 target_value REAL,
 current_value REAL,
 unit TEXT,
 created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
 updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS goals_user_workspace_idx ON goals(user_id,workspace_id,status,target_date);
