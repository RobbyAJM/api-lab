-- Per-user "local value" overrides for environment variables.
-- A row exists = the user has set a local value (it may be the empty string);
-- no row = the user falls back to the shared value. The value follows the parent
-- variable's is_sensitive flag: AES-GCM encrypted when sensitive, plain otherwise.
CREATE TABLE IF NOT EXISTS environment_variable_local_values (
    variable_id     UUID NOT NULL REFERENCES environment_variables(id) ON DELETE CASCADE,
    user_id         UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    value_encrypted TEXT NOT NULL DEFAULT '',
    created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (variable_id, user_id)
);
CREATE INDEX IF NOT EXISTS idx_env_var_local_user ON environment_variable_local_values(user_id);
