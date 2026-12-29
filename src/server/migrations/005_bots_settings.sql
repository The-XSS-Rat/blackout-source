-- Bots (computer players and the computer Game Master) and per-game settings.
-- A bot is an account row with uid 'bot-<hex>' (never a sign-in subject: real uids are sha256 hex) and a seat flagged bot.
ALTER TABLE accounts ADD COLUMN bot boolean NOT NULL DEFAULT false;
ALTER TABLE seats ADD COLUMN bot boolean NOT NULL DEFAULT false;
-- settings: { gmMode: manual|auto|late, botSkill: easy|normal|hard, autopilot: bool, quiz: bool, botDelay: seconds }
ALTER TABLE games ADD COLUMN settings jsonb NOT NULL DEFAULT '{}';
-- Turn length in minutes; NULL keeps turn_hours (games created before this migration).
ALTER TABLE games ADD COLUMN turn_minutes int;
ALTER TABLE deadlines DROP CONSTRAINT deadlines_kind_check;
ALTER TABLE deadlines ADD CONSTRAINT deadlines_kind_check CHECK (kind IN ('turn', 'gm', 'stale', 'bot'));
