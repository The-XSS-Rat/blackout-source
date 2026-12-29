-- Server-wide secrets an admin enters in the app (the Claude API key). `box` is AES-256-GCM sealed with the
-- data key (iv | tag | ciphertext); `hint` is the last four characters, shown so an admin can tell keys apart.
CREATE TABLE app_secrets (
  name text PRIMARY KEY CHECK (name IN ('anthropic_api_key')),
  box bytea NOT NULL,
  hint text NOT NULL,
  updated_by text REFERENCES accounts(uid) ON DELETE SET NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);
