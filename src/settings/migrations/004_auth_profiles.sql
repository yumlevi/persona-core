-- 004_auth_profiles.sql — per-profile credential & routing overrides (e.g. 'work').
--
-- Keeps non-personal profile credentials isolated from the generic `settings`
-- table so GET /api/settings and settings_read never expose raw profile secrets.
-- The 'personal' profile continues to use the standard host/plugin settings.

CREATE TABLE IF NOT EXISTS auth_profiles (
  name         TEXT PRIMARY KEY NOT NULL,
  config_json  TEXT NOT NULL DEFAULT '{}',
  updated_at   INTEGER NOT NULL,
  updated_by   TEXT
);
