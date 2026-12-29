-- What the player brain learned from people: one row per pattern (mistake A, fix B), rebuilt from ended games.
-- Aggregates only: no uid, game id or callsign is stored (src/server/lessons.ts).
CREATE TABLE brain_lessons (
  pattern text PRIMARY KEY,
  advice text NOT NULL,
  mistake text NOT NULL,
  measure text NOT NULL,
  made_mistake int NOT NULL,
  improvers int NOT NULL,
  samples_before int NOT NULL,
  samples_after int NOT NULL,
  before real NOT NULL,
  after real NOT NULL,
  validated boolean NOT NULL,
  line text NOT NULL,
  games int NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);
