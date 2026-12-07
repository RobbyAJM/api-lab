-- Invitation codes become reusable: joining no longer flips status to
-- 'accepted'; each join is recorded here instead. 'pending' now means
-- "active". Rows already 'accepted' were single-use codes and stay closed
-- (shown as "used" in the admin history).
CREATE TABLE IF NOT EXISTS invitation_redemptions (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    invitation_id UUID NOT NULL REFERENCES invitations(id) ON DELETE CASCADE,
    user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    redeemed_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (invitation_id, user_id)
);

ALTER TABLE invitations ADD COLUMN IF NOT EXISTS revoked_at TIMESTAMPTZ;
ALTER TABLE invitations ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ;
