import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import type { Pool as PoolT, PoolClient } from 'pg';

export function createPool(url: string): PoolT {
  const pool = new pg.Pool({ connectionString: url, max: 10 });
  pool.on('error', () => {}); // idle-client errors must not crash the process
  return pool;
}

export async function tx<T>(pool: PoolT, fn: (c: PoolClient) => Promise<T>): Promise<T> {
  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    const out = await fn(c);
    await c.query('COMMIT');
    return out;
  } catch (e) {
    try { await c.query('ROLLBACK'); } catch { /* connection already broken */ }
    throw e;
  } finally {
    c.release();
  }
}

// Bundled server: migrations are inlined by build.mjs into globalThis.__BLACKOUT_MIGRATIONS__.
function migrationFiles(): { name: string; sql: string }[] {
  const inlined = (globalThis as { __BLACKOUT_MIGRATIONS__?: { name: string; sql: string }[] }).__BLACKOUT_MIGRATIONS__;
  if (inlined) return inlined;
  const dir = join(dirname(fileURLToPath(import.meta.url)), 'migrations');
  return readdirSync(dir).filter((f) => f.endsWith('.sql')).sort()
    .map((name) => ({ name, sql: readFileSync(join(dir, name), 'utf8') }));
}

export async function migrate(pool: PoolT): Promise<void> {
  const files = migrationFiles();
  await tx(pool, async (c) => {
    await c.query('SELECT pg_advisory_xact_lock(7243001)'); // two pods starting together
    await c.query('CREATE TABLE IF NOT EXISTS schema_migrations (name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())');
    const done = new Set((await c.query<{ name: string }>('SELECT name FROM schema_migrations')).rows.map((r) => r.name));
    for (const f of files) {
      if (done.has(f.name)) continue;
      await c.query(f.sql);
      await c.query('INSERT INTO schema_migrations (name) VALUES ($1)', [f.name]);
    }
  });
}
