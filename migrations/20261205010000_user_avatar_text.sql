-- DiceBear 11 avatars are stored as a JSON config (style + render options),
-- which can exceed 255 characters. Size is capped in the API (8 KB).
ALTER TABLE users ALTER COLUMN avatar TYPE TEXT;
