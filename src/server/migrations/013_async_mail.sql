-- Async games: opt-in e-mail when it is your turn, and to the GM when the lobby is full.
-- No e-mail address is stored. kc_ref is the player's Keycloak id (the OIDC sub), sealed with the data key, kept only while
-- alerts are on; the address is asked from Keycloak at send time and lives in memory for that one send.
ALTER TABLE accounts ADD COLUMN mail_alerts boolean NOT NULL DEFAULT false;
ALTER TABLE accounts ADD COLUMN kc_ref bytea;
ALTER TABLE accounts ADD CONSTRAINT accounts_mail_ref CHECK (mail_alerts = (kc_ref IS NOT NULL));

-- One row per alert still to send. Deleted once sent, once out of date (the turn moved on, the lobby started) or after 5 tries.
CREATE TABLE mail_outbox (
  id bigserial PRIMARY KEY,
  uid text NOT NULL REFERENCES accounts(uid) ON DELETE CASCADE,
  game_id uuid NOT NULL REFERENCES games(id) ON DELETE CASCADE,
  kind text NOT NULL CHECK (kind IN ('turn', 'lobby_full')),
  turn_key text NOT NULL DEFAULT '',
  due_at timestamptz NOT NULL,
  claimed_until timestamptz,
  attempts int NOT NULL DEFAULT 0,
  UNIQUE (uid, game_id, kind, turn_key)
);
CREATE INDEX mail_outbox_due ON mail_outbox (due_at);
