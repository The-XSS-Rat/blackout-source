-- Progress for the member hub (Rat Pack). `verified`: the server saw this lesson being played to its end, so it may be reported to the
-- hub. Until now a lesson was also ticked when its game was closed because the player started another one; those ticks stay on the
-- lesson list, but are not reported.
ALTER TABLE tutorial_progress ADD COLUMN verified boolean NOT NULL DEFAULT false;

-- Earlier rows: a fix resolved in the lesson game, and either the game was played to a winner or the finish and the closing of the
-- game are one transaction (the same now()), which only "Finish lesson" does.
UPDATE tutorial_progress p SET verified = true
  FROM game_state gs
 WHERE gs.game_id = p.game_id AND p.done_at IS NOT NULL
   AND EXISTS (SELECT 1 FROM game_events e WHERE e.game_id = p.game_id AND e.event->>'type' = 'fixResolved')
   AND (p.done_at = gs.updated_at
     OR EXISTS (SELECT 1 FROM game_events e WHERE e.game_id = p.game_id AND e.event->>'type' = 'gameEnded' AND e.event->'all'->>'winner' IS NOT NULL));
