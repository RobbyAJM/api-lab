-- Keep invitation codes readable by workspace admins after creation.
-- token_hash stays the lookup key; the code itself is stored AES-GCM encrypted
-- with the same key as sensitive environment variables. Rows created before
-- this migration have NULL here (only the hash was kept) and cannot be shown.
ALTER TABLE invitations ADD COLUMN IF NOT EXISTS token_encrypted TEXT;
