-- Enrich workflow run history with version, draft indicator, environment snapshot, and client version

ALTER TABLE workflow_runs
    ADD COLUMN IF NOT EXISTS workflow_version INT,
    ADD COLUMN IF NOT EXISTS workflow_is_draft BOOLEAN NOT NULL DEFAULT FALSE,
    ADD COLUMN IF NOT EXISTS environment_id UUID REFERENCES environments(id) ON DELETE SET NULL,
    ADD COLUMN IF NOT EXISTS environment_name VARCHAR(255),
    ADD COLUMN IF NOT EXISTS client_version VARCHAR(64);
