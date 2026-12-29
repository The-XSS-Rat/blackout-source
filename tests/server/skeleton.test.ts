import { test } from 'node:test';
import { readdirSync } from 'node:fs';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { loadConfig } from '../../src/server/config.ts';
import { tx, migrate } from '../../src/server/db.ts';
import { createApp } from '../../src/server/main.ts';
import { testDb, skipReason } from './pg.ts';

const skip = await skipReason();

const goodEnv = {
  BLACKOUT_PUBLIC_ORIGIN: 'https://blackout.example',
  DATABASE_URL: 'postgres://x',
  BLACKOUT_SESSION_KEY: Buffer.alloc(32, 7).toString('base64'),
  BLACKOUT_OIDC_ISSUER: 'https://sso.example/realms/labs',
  BLACKOUT_OIDC_CLIENT_ID: 'blackout',
  BLACKOUT_OIDC_CLIENT_SECRET: 'super-secret-value',
};

test('loadConfig accepts a full environment', () => {
  const c = loadConfig(goodEnv);
  assert.equal(c.port, 8080);
  assert.equal(c.oidc?.redirectUri, 'https://blackout.example/auth/callback');
  assert.equal(c.sessionKey.length, 32);
});

test('loadConfig names the missing variable and not its value', () => {
  for (const name of Object.keys(goodEnv).filter((n) => n !== 'BLACKOUT_OIDC_CLIENT_SECRET')) {
    const env: Record<string, string> = { ...goodEnv };
    delete env[name];
    assert.throws(() => loadConfig(env), (e: Error) => e.message === `config: ${name} missing`);
  }
  // a bad value is reported by name only
  assert.throws(() => loadConfig({ ...goodEnv, BLACKOUT_SESSION_KEY: 'c2VjcmV0' }),
    (e: Error) => e.message.includes('BLACKOUT_SESSION_KEY') && !e.message.includes('c2VjcmV0'));
  // the client secret is optional: a public client (PKCE) has none
  assert.equal(loadConfig({ ...goodEnv, BLACKOUT_OIDC_CLIENT_SECRET: '' }).oidc?.clientSecret, null);
});

test('migrate is idempotent', { skip }, async () => {
  const db = await testDb(); // already migrated once
  try {
    await migrate(db.pool);
    await migrate(db.pool);
    const t = await db.pool.query(`select count(*)::int n from information_schema.tables where table_schema='public' and table_name in
      ('accounts','games','game_state','game_events','seats','invites','deadlines','quiz_served','chat','action_keys','schema_migrations','game_admin_views')`);
    assert.equal(t.rows[0].n, 12);
    const m = await db.pool.query('select count(*)::int n from schema_migrations');
    assert.equal(m.rows[0].n, readdirSync('src/server/migrations').filter((f) => f.endsWith('.sql')).length);
  } finally { await db.drop(); }
});

test('tx commits on success and rolls back on throw', { skip }, async () => {
  const db = await testDb();
  try {
    await tx(db.pool, (c) => c.query(`insert into accounts(uid) values ('ok')`));
    await assert.rejects(tx(db.pool, async (c) => {
      await c.query(`insert into accounts(uid) values ('gone')`);
      throw new Error('boom');
    }), /boom/);
    const r = await db.pool.query('select uid from accounts order by uid');
    assert.deepEqual(r.rows.map((x) => x.uid), ['ok']);
  } finally { await db.drop(); }
});

test('healthz, readyz and 404 over a real server', { skip }, async () => {
  const db = await testDb();
  const server = createApp(db.pool);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    let r = await fetch(`${base}/healthz`);
    assert.equal(r.status, 200);
    assert.deepEqual(await r.json(), { ok: true });
    r = await fetch(`${base}/readyz`);
    assert.equal(r.status, 200);
    r = await fetch(`${base}/nope`);
    assert.equal(r.status, 404);
    assert.deepEqual(await r.json(), { error: 'not_found' });
    r = await fetch(`${base}/healthz`, { method: 'POST' });
    assert.equal(r.status, 405);
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
    await db.drop();
  }
});

test('healthz works and readyz is 503 when the database is gone', async () => {
  const { createPool } = await import('../../src/server/db.ts');
  const pool = createPool('postgres://nobody:x@127.0.0.1:1/none');
  const server = createApp(pool);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    assert.equal((await fetch(`${base}/healthz`)).status, 200);
    const r = await fetch(`${base}/readyz`);
    assert.equal(r.status, 503);
    assert.deepEqual(await r.json(), { error: 'not_ready' });
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
    await pool.end();
  }
});
