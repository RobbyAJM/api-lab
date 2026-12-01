-- Workflows, 512 KB PostgreSQL BYTEA Blob File Storage, and Run History

CREATE TABLE IF NOT EXISTS workflows (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    workspace_id UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    name VARCHAR(255) NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    definition JSONB NOT NULL DEFAULT '{"schema_version":1,"nodes":[],"edges":[],"variables":[],"settings":{}}'::jsonb,
    sort_order INT NOT NULL DEFAULT 0,
    version INT NOT NULL DEFAULT 1,
    created_by UUID REFERENCES users(id) ON DELETE SET NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_workflows_workspace_sort
    ON workflows(workspace_id, sort_order ASC, name ASC);

CREATE TABLE IF NOT EXISTS workflow_files (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    workflow_id UUID NOT NULL REFERENCES workflows(id) ON DELETE CASCADE,
    workspace_id UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    name VARCHAR(255) NOT NULL,
    content_type VARCHAR(255) NOT NULL DEFAULT 'application/octet-stream',
    size_bytes INT NOT NULL CHECK (size_bytes > 0 AND size_bytes <= 524288),
    sha256 VARCHAR(64) NOT NULL,
    data BYTEA NOT NULL CHECK (octet_length(data) > 0 AND octet_length(data) <= 524288),
    created_by UUID REFERENCES users(id) ON DELETE SET NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_workflow_files_workflow
    ON workflow_files(workflow_id, created_at ASC);
CREATE INDEX IF NOT EXISTS idx_workflow_files_workspace
    ON workflow_files(workspace_id);

CREATE TABLE IF NOT EXISTS workflow_runs (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    workflow_id UUID NOT NULL REFERENCES workflows(id) ON DELETE CASCADE,
    workspace_id UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    triggered_by UUID REFERENCES users(id) ON DELETE SET NULL,
    mode VARCHAR(20) NOT NULL CHECK (mode IN ('test', 'live')),
    status VARCHAR(20) NOT NULL CHECK (status IN ('passed', 'failed', 'stopped', 'error')),
    total_steps INT NOT NULL DEFAULT 0,
    passed_assertions INT NOT NULL DEFAULT 0,
    failed_assertions INT NOT NULL DEFAULT 0,
    duration_ms INT NOT NULL DEFAULT 0,
    summary JSONB NOT NULL DEFAULT '{}'::jsonb,
    started_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    finished_at TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS idx_workflow_runs_workflow_started
    ON workflow_runs(workflow_id, started_at DESC);
CREATE INDEX IF NOT EXISTS idx_workflow_runs_workspace
    ON workflow_runs(workspace_id);
