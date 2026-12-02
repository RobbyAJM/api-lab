-- Soft delete support for workflow_runs so deleted/cleared/pruned runs remain auditable in PostgreSQL

ALTER TABLE workflow_runs
    ADD COLUMN IF NOT EXISTS deleted_at TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS deleted_by UUID REFERENCES users(id) ON DELETE SET NULL,
    ADD COLUMN IF NOT EXISTS delete_reason VARCHAR(32)
        CHECK (delete_reason IS NULL OR delete_reason IN ('deleted', 'cleared', 'pruned'));

CREATE INDEX IF NOT EXISTS idx_workflow_runs_workflow_active_started
    ON workflow_runs(workflow_id, started_at DESC)
    WHERE deleted_at IS NULL;
