-- Structured workspace record metadata for dated events, decisions, opportunities and references.
ALTER TABLE workspace_records ADD COLUMN event_date TEXT;
ALTER TABLE workspace_records ADD COLUMN start_time TEXT;
ALTER TABLE workspace_records ADD COLUMN end_time TEXT;
ALTER TABLE workspace_records ADD COLUMN location TEXT;
ALTER TABLE workspace_records ADD COLUMN status TEXT;
ALTER TABLE workspace_records ADD COLUMN url TEXT;
ALTER TABLE workspace_records ADD COLUMN source_note_id TEXT REFERENCES jotter_notes(id) ON DELETE SET NULL;
CREATE INDEX IF NOT EXISTS workspace_records_event_date_idx ON workspace_records(user_id,workspace_id,event_date);
CREATE TABLE IF NOT EXISTS workspace_record_links (
 id TEXT PRIMARY KEY,
 user_id TEXT NOT NULL REFERENCES user(id) ON DELETE CASCADE,
 record_id TEXT NOT NULL REFERENCES workspace_records(id) ON DELETE CASCADE,
 related_type TEXT NOT NULL,
 related_id TEXT NOT NULL,
 label TEXT NOT NULL DEFAULT '',
 created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
 UNIQUE(user_id,record_id,related_type,related_id)
);
