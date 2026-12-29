CREATE TABLE accounts (
  uid text PRIMARY KEY,
  callsign text UNIQUE,
  roles text[] NOT NULL DEFAULT '{}',
  roles_at timestamptz,
  session_epoch int NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE games (
  id uuid PRIMARY KEY,
  type text NOT NULL CHECK (type IN ('open', 'member')),
  max_seats smallint NOT NULL,
  difficulty text NOT NULL,
  round_cap smallint NOT NULL DEFAULT 10,
  turn_hours smallint NOT NULL DEFAULT 24,
  gm_uid text REFERENCES accounts(uid),
  gm_hero text,
  status text NOT NULL DEFAULT 'lobby' CHECK (status IN ('lobby', 'active', 'paused', 'ended')),
  created_by text REFERENCES accounts(uid),
  created_at timestamptz NOT NULL DEFAULT now(),
  content_hash text NOT NULL
);

CREATE TABLE game_state (
  game_id uuid PRIMARY KEY REFERENCES games(id) ON DELETE CASCADE,
  version int NOT NULL DEFAULT 0,
  state jsonb NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- Raw engine events. Never sent to a client as stored.
CREATE TABLE game_events (
  game_id uuid NOT NULL REFERENCES games(id) ON DELETE CASCADE,
  pos int NOT NULL,
  event jsonb NOT NULL,
  PRIMARY KEY (game_id, pos)
);

CREATE TABLE seats (
  game_id uuid NOT NULL REFERENCES games(id) ON DELETE CASCADE,
  seat int NOT NULL,
  uid text NOT NULL REFERENCES accounts(uid),
  hero text,
  joined_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (game_id, seat),
  UNIQUE (game_id, uid)
);

CREATE TABLE invites (
  id uuid PRIMARY KEY,
  game_id uuid NOT NULL REFERENCES games(id) ON DELETE CASCADE,
  code_hash text NOT NULL UNIQUE,
  uses_left int NOT NULL DEFAULT 1,
  expires_at timestamptz,
  note text,
  created_by text REFERENCES accounts(uid),
  revoked boolean NOT NULL DEFAULT false
);

CREATE TABLE deadlines (
  game_id uuid NOT NULL REFERENCES games(id) ON DELETE CASCADE,
  kind text NOT NULL CHECK (kind IN ('turn', 'gm', 'stale')),
  turn_key text,
  due_at timestamptz NOT NULL,
  claimed_until timestamptz,
  PRIMARY KEY (game_id, kind)
);
CREATE INDEX deadlines_due ON deadlines (due_at);

CREATE TABLE quiz_served (
  game_id uuid NOT NULL REFERENCES games(id) ON DELETE CASCADE,
  turn_key text NOT NULL,
  seat int NOT NULL,
  question_id text NOT NULL,
  served_at timestamptz NOT NULL DEFAULT now(),
  answered_at timestamptz,
  correct boolean,
  PRIMARY KEY (game_id, turn_key)
);

CREATE TABLE chat (
  id bigserial PRIMARY KEY,
  game_id uuid NOT NULL REFERENCES games(id) ON DELETE CASCADE,
  uid text NOT NULL REFERENCES accounts(uid),
  body text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  hidden boolean NOT NULL DEFAULT false
);
CREATE INDEX chat_game ON chat (game_id, id);

CREATE TABLE action_keys (
  game_id uuid NOT NULL REFERENCES games(id) ON DELETE CASCADE,
  key text NOT NULL,
  result jsonb,
  PRIMARY KEY (game_id, key)
);
