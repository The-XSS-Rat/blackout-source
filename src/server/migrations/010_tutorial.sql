-- The New players guide: one row per account and lesson. `game_id` is the lesson game in progress (or the last one played);
-- `done_at` is set when the lesson game ends or its final step is completed. Tutorial games are marked inside the game state
-- (config.tutorial), earn no points and do not count toward hero unlocks.
CREATE TABLE tutorial_progress (
  uid text NOT NULL REFERENCES accounts(uid) ON DELETE CASCADE,
  lesson smallint NOT NULL CHECK (lesson BETWEEN 1 AND 99),
  game_id uuid REFERENCES games(id) ON DELETE SET NULL,
  started_at timestamptz NOT NULL DEFAULT now(),
  done_at timestamptz,
  PRIMARY KEY (uid, lesson)
);
