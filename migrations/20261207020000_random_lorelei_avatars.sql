-- New accounts get a lorelei avatar with a random 8-character alphanumeric
-- seed (see rust_core::crypto::generate_default_avatar). Accounts still on the
-- old shared default ('bottts:api-lab') or with no avatar get one too, and the
-- column default follows the same rule for any insert that omits `avatar`.

-- VOLATILE so every call (and every row) draws a fresh seed.
CREATE OR REPLACE FUNCTION generate_avatar_seed() RETURNS TEXT
LANGUAGE sql VOLATILE AS $$
    SELECT string_agg(
        substr('ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789',
               1 + floor(random() * 62)::int, 1),
        '')
    FROM generate_series(1, 8)
$$;

-- Same compact JSON shape the server writes and the desktop client parses.
CREATE OR REPLACE FUNCTION generate_default_avatar() RETURNS TEXT
LANGUAGE sql VOLATILE AS $$
    SELECT '{"v":1,"style":"lorelei","options":{"seed":"' || generate_avatar_seed() || '"}}'
$$;

ALTER TABLE users ALTER COLUMN avatar SET DEFAULT generate_default_avatar();

UPDATE users
SET avatar = generate_default_avatar()
WHERE avatar = 'bottts:api-lab' OR btrim(avatar) = '';
