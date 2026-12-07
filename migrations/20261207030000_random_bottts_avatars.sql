-- The default avatar style is bottts again; only the seed is random.
-- 20261207020000 gave new accounts (and everyone still on 'bottts:api-lab')
-- a lorelei avatar with a random 8-character seed. Those auto-generated
-- avatars switch to bottts and keep their seed; avatars users customised
-- (any other style, extra options, or a seed the editor picked) are untouched.

CREATE OR REPLACE FUNCTION generate_default_avatar() RETURNS TEXT
LANGUAGE sql VOLATILE AS $$
    SELECT '{"v":1,"style":"bottts","options":{"seed":"' || generate_avatar_seed() || '"}}'
$$;

UPDATE users
SET avatar = replace(avatar, '"style":"lorelei"', '"style":"bottts"')
WHERE avatar ~ '^\{"v":1,"style":"lorelei","options":\{"seed":"[A-Za-z0-9]{8}"\}\}$';
