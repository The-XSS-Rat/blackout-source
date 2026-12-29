#!/usr/bin/env bash
# Start a throwaway Postgres for the test suite in a cloud/dev container without Docker.
# Idempotent: initialises once, starts if stopped, creates the test role.
# Matches tests/server/pg.ts defaults: 127.0.0.1:55432, user blackout / blackouttest.
set -euo pipefail
DIR="${PGDIR:-/var/tmp/pgb}"
PORT="${PGPORT:-55432}"
BIN="$(ls -d /usr/lib/postgresql/*/bin 2>/dev/null | sort -V | tail -1 || true)"
if [ -z "$BIN" ]; then
  apt-get update -qq && apt-get install -y -qq postgresql >/dev/null
  BIN="$(ls -d /usr/lib/postgresql/*/bin | sort -V | tail -1)"
fi
as_pg() { su postgres -s /bin/bash -c "$1"; }
mkdir -p "$DIR" && chown postgres:postgres "$DIR"
if [ ! -f "$DIR/data/PG_VERSION" ]; then
  as_pg "$BIN/initdb -D $DIR/data -U postgres -A trust >/dev/null"
fi
if ! "$BIN/pg_isready" -q -h 127.0.0.1 -p "$PORT"; then
  as_pg "$BIN/pg_ctl -D $DIR/data -o '-p $PORT -k $DIR -c listen_addresses=127.0.0.1' -l $DIR/log -w start" >/dev/null
fi
PGPASSWORD=blackouttest "$BIN/psql" -h 127.0.0.1 -p "$PORT" -U blackout -d postgres -tAc 'SELECT 1' >/dev/null 2>&1 ||
  as_pg "$BIN/psql -h $DIR -p $PORT -U postgres -qc \"CREATE ROLE blackout LOGIN SUPERUSER PASSWORD 'blackouttest'\""
echo "postgres ready on 127.0.0.1:$PORT (user blackout)"
