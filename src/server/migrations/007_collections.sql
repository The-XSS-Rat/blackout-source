-- Collections, decks, packs, points, gifts and the audit log (design §19, arch §2.5 and §7).
-- Account columns: the welcome gift is granted once and never again, even if `member` is removed and re-granted.
ALTER TABLE accounts ADD COLUMN welcome_gift_at timestamptz;

-- Owned copies per card. An account with realm role admin owns everything by role: no rows (arch §2.5).
CREATE TABLE collection_cards (
  uid text NOT NULL REFERENCES accounts(uid) ON DELETE CASCADE,
  card_id text NOT NULL,
  side text NOT NULL CHECK (side IN ('player', 'gm')),
  copies int NOT NULL CHECK (copies >= 1),
  PRIMARY KEY (uid, card_id)
);

-- Heroes owned: slot 1 from the first sign-in, slots 2 and 3 unlock at 3 and 8 finished games (per side).
CREATE TABLE heroes_owned (
  uid text NOT NULL REFERENCES accounts(uid) ON DELETE CASCADE,
  hero_id text NOT NULL,
  side text NOT NULL CHECK (side IN ('player', 'gm')),
  slot smallint NOT NULL CHECK (slot BETWEEN 1 AND 3),
  source text NOT NULL CHECK (source IN ('first', 'unlock_3', 'unlock_8')),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (uid, hero_id),
  UNIQUE (uid, side, slot)
);

CREATE TABLE decks (
  id uuid PRIMARY KEY,
  uid text NOT NULL REFERENCES accounts(uid) ON DELETE CASCADE,
  side text NOT NULL CHECK (side IN ('player', 'gm')),
  name text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 40),
  hero text NOT NULL,
  cards jsonb NOT NULL,
  is_starter boolean NOT NULL DEFAULT false,
  valid boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz
);
CREATE INDEX decks_owner ON decks (uid, side) WHERE deleted_at IS NULL;

-- Admin gifts (packs or points), one row per gift action.
CREATE TABLE gifts (
  id uuid PRIMARY KEY,
  kind text NOT NULL CHECK (kind IN ('packs', 'points')),
  target text NOT NULL CHECK (target IN ('account', 'game')),
  target_uid text,
  game_id uuid,
  side text NOT NULL CHECK (side IN ('player', 'gm')),
  pack_kind text,
  qty int NOT NULL CHECK (qty >= 1),
  note text NOT NULL CHECK (char_length(note) BETWEEN 1 AND 200),
  created_by text NOT NULL,
  idem_key text,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX gifts_idem ON gifts (created_by, idem_key) WHERE idem_key IS NOT NULL;

-- Why packs exist. One row per grant (one account), many packs rows.
CREATE TABLE pack_grants (
  id uuid PRIMARY KEY,
  uid text NOT NULL REFERENCES accounts(uid) ON DELETE CASCADE,
  source text NOT NULL CHECK (source IN ('purchase', 'points', 'gift', 'welcome')),
  gift_id uuid REFERENCES gifts(id),
  side text NOT NULL CHECK (side IN ('player', 'gm')),
  kind text NOT NULL,
  qty int NOT NULL CHECK (qty >= 1),
  note text,
  created_at timestamptz NOT NULL DEFAULT now()
);
-- "Never twice per account": a database fact.
CREATE UNIQUE INDEX pack_grants_welcome_once ON pack_grants (uid) WHERE source = 'welcome';

-- One row per pack. Rolled at open time with node:crypto; the full result and every draw are stored for audit.
CREATE TABLE packs (
  id uuid PRIMARY KEY,
  uid text NOT NULL REFERENCES accounts(uid) ON DELETE CASCADE,
  side text NOT NULL CHECK (side IN ('player', 'gm')),
  kind text NOT NULL CHECK (kind IN ('single', 'rare', 'ultra', 'welcome5')),
  grant_id uuid NOT NULL REFERENCES pack_grants(id),
  state text NOT NULL DEFAULT 'unopened' CHECK (state IN ('unopened', 'opened', 'frozen', 'revoked')),
  created_at timestamptz NOT NULL DEFAULT now(),
  opened_at timestamptz,
  content_version text,
  contents jsonb,
  rolls jsonb
);
CREATE INDEX packs_owner ON packs (uid, state);

-- Points: the ledger is the truth, the balance a locked running total that can never go negative.
CREATE TABLE points_ledger (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  uid text NOT NULL REFERENCES accounts(uid) ON DELETE CASCADE,
  pool text NOT NULL CHECK (pool IN ('player', 'gm')),
  delta int NOT NULL CHECK (delta <> 0),
  reason text NOT NULL CHECK (reason IN ('turn', 'quiz', 'finish', 'win', 'spend_pack', 'admin_grant', 'reversal')),
  game_id uuid,
  ref text NOT NULL DEFAULT '',
  created_by text,
  note text,
  created_at timestamptz NOT NULL DEFAULT now()
);
-- A game event can pay only once, however often the transaction is retried.
CREATE UNIQUE INDEX points_ledger_once ON points_ledger (uid, pool, reason, game_id, ref) WHERE game_id IS NOT NULL;
CREATE INDEX points_ledger_uid ON points_ledger (uid, id DESC);

CREATE TABLE points_balances (
  uid text NOT NULL REFERENCES accounts(uid) ON DELETE CASCADE,
  pool text NOT NULL CHECK (pool IN ('player', 'gm')),
  balance int NOT NULL DEFAULT 0 CHECK (balance >= 0),
  PRIMARY KEY (uid, pool)
);

-- Append only: no route updates or deletes it.
CREATE TABLE audit_log (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  at timestamptz NOT NULL DEFAULT now(),
  actor text NOT NULL,
  action text NOT NULL,
  subject_type text NOT NULL,
  subject_id text NOT NULL,
  detail jsonb NOT NULL DEFAULT '{}'
);
CREATE INDEX audit_subject ON audit_log (subject_type, subject_id);
CREATE INDEX audit_at ON audit_log (at);
