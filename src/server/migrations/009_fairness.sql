-- New-player fairness (design §19.4, §21.4): finished-game counters drive hero-slot unlocks (arch §7.2),
-- instead of counting points_ledger 'finish' rows.
ALTER TABLE accounts ADD COLUMN finished_player int NOT NULL DEFAULT 0;
ALTER TABLE accounts ADD COLUMN finished_gm int NOT NULL DEFAULT 0;
UPDATE accounts a SET
  finished_player = coalesce((SELECT count(*) FROM points_ledger l WHERE l.uid = a.uid AND l.pool = 'player' AND l.reason = 'finish'), 0),
  finished_gm = coalesce((SELECT count(*) FROM points_ledger l WHERE l.uid = a.uid AND l.pool = 'gm' AND l.reason = 'finish'), 0);
