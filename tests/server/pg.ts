import { randomBytes } from 'node:crypto';
import { connect } from 'node:net';
import pg from 'pg';
import type { Pool } from 'pg';
import { createPool, migrate } from '../../src/server/db.ts';

const env = process.env;
const host = env.PGHOST ?? '127.0.0.1';
const port = Number(env.PGPORT ?? 55432);
const user = env.PGUSER ?? 'blackout';
const password = env.PGPASSWORD ?? 'blackouttest';

function adminUrl(db: string): string {
  return `postgres://${encodeURIComponent(user)}:${encodeURIComponent(password)}@${host}:${port}/${db}`;
}

export function pgReachable(): Promise<boolean> {
  return new Promise((resolve) => {
    const s = connect({ host, port, timeout: 1500 });
    s.on('connect', () => { s.end(); resolve(true); });
    s.on('error', () => resolve(false));
    s.on('timeout', () => { s.destroy(); resolve(false); });
  });
}

/** Node test option: pass as `{ skip: await skipReason() }`. Prints a loud message when Postgres is unreachable. */
export async function skipReason(): Promise<string | false> {
  if (await pgReachable()) return false;
  const msg = `Postgres NOT reachable at ${host}:${port}: SERVER TESTS SKIPPED (not passed). Start one, e.g. ` +
    `docker run -d -p 55432:5432 -e POSTGRES_USER=blackout -e POSTGRES_PASSWORD=blackouttest postgres:17 ` +
    `(or Homebrew postgresql@17), or set PGHOST/PGPORT/PGUSER/PGPASSWORD.`;
  if (env.REQUIRE_PG === '1') throw new Error(`REQUIRE_PG=1: ${msg}`);
  console.error(`\n!!! ${msg}\n`);
  return msg;
}

export async function testDb(): Promise<{ pool: Pool; url: string; drop(): Promise<void> }> {
  const name = `blackout_test_${randomBytes(6).toString('hex')}`;
  const admin = new pg.Client({ connectionString: adminUrl('postgres') });
  await admin.connect();
  await admin.query(`CREATE DATABASE ${name}`);
  await admin.end();
  const url = adminUrl(name);
  const pool = createPool(url);
  await migrate(pool);
  return {
    pool, url,
    async drop() {
      await pool.end();
      const a = new pg.Client({ connectionString: adminUrl('postgres') });
      await a.connect();
      try { await a.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`); } finally { await a.end(); }
    },
  };
}
