-- An admin who has looked at a game's admin view may never take a seat or become its GM (A §3.5).
CREATE TABLE game_admin_views (
  game_id uuid NOT NULL REFERENCES games(id) ON DELETE CASCADE,
  uid text NOT NULL REFERENCES accounts(uid),
  first_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (game_id, uid)
);
