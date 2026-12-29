-- Missed GM turns and timed-out turns per game (step 1.3). gm_missed counts GM turns in a row that ran out of time
-- (gm_missed_rot is the rotation of the last one, so a GM who plays in between resets the run); admins see it in the game list.
ALTER TABLE games ADD COLUMN gm_missed int NOT NULL DEFAULT 0;
ALTER TABLE games ADD COLUMN gm_missed_rot int;
ALTER TABLE games ADD COLUMN gm_timeouts int NOT NULL DEFAULT 0;
ALTER TABLE games ADD COLUMN player_timeouts int NOT NULL DEFAULT 0;
ALTER TABLE games ADD COLUMN gm_missed_notified_at timestamptz;
