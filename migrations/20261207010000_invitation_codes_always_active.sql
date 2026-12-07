-- Invitation codes are active until they expire or are deleted (hard delete).
-- Codes closed by the old single-use flow ('accepted') become active again,
-- keeping the one join they already had as a legacy use.
ALTER TABLE invitations ADD COLUMN IF NOT EXISTS legacy_use_count INT NOT NULL DEFAULT 0;

UPDATE invitations
SET status = 'pending', legacy_use_count = 1
WHERE status = 'accepted';

-- Revoked codes were already unusable; with deletion now permanent there is
-- no "revoked" state left to show, so remove them.
DELETE FROM invitations WHERE status = 'revoked';
