import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { loadConfig } from '../../src/server/config.ts';
import { createApp, loadGamesDeps } from '../../src/server/main.ts';
import { testDb, skipReason } from './pg.ts';

const skip = await skipReason();
const deps = loadGamesDeps('content');
const KEY = Buffer.alloc(32, 5).toString('base64');

async function boot(env: Record<string, string>) {
  const db = await testDb();
  const cfg = loadConfig({ DATABASE_URL: db.url, BLACKOUT_SESSION_KEY: KEY, ...env });
  const server = createApp(db.pool, cfg, deps);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return { db, cfg, base, async close() { await new Promise<void>((r) => { server.closeAllConnections(); server.close(() => r()); }); await db.drop(); } };
}

test('dev login is mounted in development on localhost without OIDC config: account keyed by sha256("dev:"+callsign), session, redirect to /', { skip }, async () => {
  const t = await boot({ NODE_ENV: 'development', BLACKOUT_PUBLIC_ORIGIN: 'http://localhost:8080' });
  try {
    assert.equal(t.cfg.oidc, null);
    const r = await fetch(`${t.base}/auth/dev-login?callsign=DevDana&roles=coach,member`, { redirect: 'manual' });
    assert.equal(r.status, 302);
    assert.equal(r.headers.get('location'), '/');
    const setCookie = r.headers.getSetCookie().find((c) => c.startsWith('bo_session='))!; // dev: no __Host- prefix, no Secure
    assert.doesNotMatch(setCookie, /Secure/);
    const cookie = setCookie.split(';')[0]!;
    const row = (await t.db.pool.query('select uid, callsign, roles from accounts')).rows;
    assert.deepEqual(row, [{ uid: createHash('sha256').update('dev:DevDana').digest('hex'), callsign: 'DevDana', roles: ['coach', 'member'] }]);
    const me = await (await fetch(`${t.base}/api/me`, { headers: { cookie } })).json() as { callsign: string; roles: string[] };
    assert.deepEqual([me.callsign, me.roles], ['DevDana', ['coach', 'member']]);
    // same callsign again → same account; unknown role or bad callsign → 400
    assert.equal((await fetch(`${t.base}/auth/dev-login?callsign=DevDana`, { redirect: 'manual' })).status, 302);
    assert.equal((await t.db.pool.query('select count(*)::int n from accounts')).rows[0].n, 1);
    assert.equal((await fetch(`${t.base}/auth/dev-login?callsign=DevDana&roles=superuser`, { redirect: 'manual' })).status, 400);
    assert.equal((await fetch(`${t.base}/auth/dev-login?callsign=x`, { redirect: 'manual' })).status, 400);
    assert.equal((await fetch(`${t.base}/auth/login`, { redirect: 'manual' })).status, 503);
  } finally { await t.close(); }
});

test('dev login is a 404 when NODE_ENV is production', { skip }, async () => {
  const t = await boot({
    NODE_ENV: 'production', BLACKOUT_PUBLIC_ORIGIN: 'http://localhost:8080',
    BLACKOUT_OIDC_ISSUER: 'http://127.0.0.1:1/r', BLACKOUT_OIDC_CLIENT_ID: 'b', BLACKOUT_OIDC_CLIENT_SECRET: 's',
  });
  try {
    assert.equal((await fetch(`${t.base}/auth/dev-login?callsign=DevDana`, { redirect: 'manual' })).status, 404);
    assert.equal((await t.db.pool.query('select count(*)::int n from accounts')).rows[0].n, 0);
  } finally { await t.close(); }
});

test('dev login is a 404 when the origin is not localhost, even in development', { skip }, async () => {
  const t = await boot({
    NODE_ENV: 'development', BLACKOUT_PUBLIC_ORIGIN: 'https://blackout.example',
    BLACKOUT_OIDC_ISSUER: 'http://127.0.0.1:1/r', BLACKOUT_OIDC_CLIENT_ID: 'b', BLACKOUT_OIDC_CLIENT_SECRET: 's',
  });
  try {
    assert.equal((await fetch(`${t.base}/auth/dev-login?callsign=DevDana`, { redirect: 'manual' })).status, 404);
  } finally { await t.close(); }
});

test('production config still requires the OIDC variables', () => {
  assert.throws(() => loadConfig({ NODE_ENV: 'production', BLACKOUT_PUBLIC_ORIGIN: 'https://x.example', DATABASE_URL: 'postgres://x', BLACKOUT_SESSION_KEY: KEY }), /OIDC/);
});

test('NODE_ENV=test mounts dev login on localhost only (the end-to-end run); a non-localhost origin gets 404', { skip }, async () => {
  const t = await boot({ NODE_ENV: 'test', BLACKOUT_PUBLIC_ORIGIN: 'http://127.0.0.1:8080' });
  try {
    assert.equal(t.cfg.oidc, null);
    assert.equal((await fetch(`${t.base}/auth/dev-login?callsign=TestTess&roles=member`, { redirect: 'manual' })).status, 302);
  } finally { await t.close(); }
  const u = await boot({
    NODE_ENV: 'test', BLACKOUT_PUBLIC_ORIGIN: 'https://blackout.example',
    BLACKOUT_OIDC_ISSUER: 'http://127.0.0.1:1/r', BLACKOUT_OIDC_CLIENT_ID: 'b', BLACKOUT_OIDC_CLIENT_SECRET: 's',
  });
  try {
    assert.equal((await fetch(`${u.base}/auth/dev-login?callsign=TestTess`, { redirect: 'manual' })).status, 404);
  } finally { await u.close(); }
});
