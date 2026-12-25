ALTER TABLE goals ADD COLUMN plan_year INTEGER;
ALTER TABLE goals ADD COLUMN plan_quarter TEXT;
ALTER TABLE goals ADD COLUMN life_area TEXT;
ALTER TABLE goals ADD COLUMN success_measure TEXT;
ALTER TABLE goals ADD COLUMN review_cadence TEXT NOT NULL DEFAULT 'weekly';

CREATE TABLE IF NOT EXISTS year_plans (
 id TEXT PRIMARY KEY,
 user_id TEXT NOT NULL REFERENCES user(id) ON DELETE CASCADE,
 year INTEGER NOT NULL,
 vision TEXT,
 annual_theme TEXT,
 focus_areas TEXT NOT NULL DEFAULT '[]',
 created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
 updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
 UNIQUE(user_id,year)
);
CREATE TABLE IF NOT EXISTS planning_reviews (
 id TEXT PRIMARY KEY,
 user_id TEXT NOT NULL REFERENCES user(id) ON DELETE CASCADE,
 year INTEGER NOT NULL,
 review_type TEXT NOT NULL,
 period_start TEXT NOT NULL,
 period_end TEXT NOT NULL,
 summary TEXT,
 reflection TEXT,
 metrics_json TEXT NOT NULL DEFAULT '{}',
 created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS planning_reviews_period_idx ON planning_reviews(user_id,year,review_type,period_end);
CREATE TABLE IF NOT EXISTS planning_review_messages (
 id TEXT PRIMARY KEY,
 user_id TEXT NOT NULL REFERENCES user(id) ON DELETE CASCADE,
 review_id TEXT REFERENCES planning_reviews(id) ON DELETE CASCADE,
 role TEXT NOT NULL,
 content TEXT NOT NULL,
 created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS planning_review_messages_idx ON planning_review_messages(user_id,review_id,created_at);
