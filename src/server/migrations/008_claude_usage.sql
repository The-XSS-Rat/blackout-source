-- Claude budget (spec 22.4): one row per Claude call (or a reservation for one in flight) and the caps.
-- Money is in micro-euro (1 EUR = 1 000 000). Rows stay when a game is deleted, so the month total stays true.
CREATE TABLE claude_usage (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  game_id uuid NOT NULL,
  at timestamptz NOT NULL DEFAULT now(),
  input_tokens bigint NOT NULL DEFAULT 0,
  output_tokens bigint NOT NULL DEFAULT 0,
  cache_read_tokens bigint NOT NULL DEFAULT 0,
  cache_write_tokens bigint NOT NULL DEFAULT 0,
  cost_micro bigint NOT NULL DEFAULT 0 CHECK (cost_micro >= 0),
  -- true while the call is in flight: cost_micro then holds the reserved estimate
  pending boolean NOT NULL DEFAULT false
);
CREATE INDEX claude_usage_game ON claude_usage (game_id);
CREATE INDEX claude_usage_at ON claude_usage (at);

-- A single row (id 1): the caps and the last time a cap stopped Claude (shown to admins).
CREATE TABLE claude_budget (
  id smallint PRIMARY KEY CHECK (id = 1),
  game_cap_micro bigint NOT NULL DEFAULT 1000000 CHECK (game_cap_micro >= 0),
  month_cap_micro bigint NOT NULL DEFAULT 20000000 CHECK (month_cap_micro >= 0),
  last_hit_at timestamptz,
  last_hit_kind text CHECK (last_hit_kind IN ('game', 'month')),
  last_hit_game uuid
);
INSERT INTO claude_budget (id) VALUES (1);
