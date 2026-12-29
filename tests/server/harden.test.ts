import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, request } from 'node:http';
import type { AddressInfo } from 'node:net';
import { randomUUID } from 'node:crypto';
import type { Pool } from 'pg';
import { loadConfig } from '../../src/server/config.ts';
import { uidOf } from '../../src/server/accounts.ts';
import { Router } from '../../src/server/http.ts';
import { registerAuth } from '../../src/server/auth/routes.ts';
import { createApp } from '../../src/server/main.ts';
import { RateLimiter } from '../../src/server/rateLimit.ts';
import { testDb, skipReason } from './pg.ts';

const skip = await skipReason();
const ORIGIN = 'http://localhost:8080';

async function serve(router: Router) {
  const server = createServer((q, s) => { void router.handle(q, s); });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return { base: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, close: () => new Promise<void>((r) => { server.closeAllConnections(); server.close(() => r()); }) };
}

/** A config with the dev login but no OIDC issuer: /auth/login answers 503 once it is past the rate limit. */
function devConfig(databaseUrl = 'postgres://unused') {
  return loadConfig({
    NODE_ENV: 'test', BLACKOUT_PUBLIC_ORIGIN: ORIGIN, DATABASE_URL: databaseUrl,
    BLACKOUT_SESSION_KEY: Buffer.alloc(32, 3).toString('base64'),
  });
}

test('the server sets request, header and keep-alive timeouts where it is created', () => {
  const server = createApp({} as Pool);
  assert.equal(server.requestTimeout, 30_000);
  assert.equal(server.headersTimeout, 15_000);
  assert.equal(server.keepAliveTimeout, 5_000);
});

test('a malformed percent-escape in the path is 400, never 404 or 500', async () => {
  const router = new Router();
  router.get('/x/:code', async (_req, res) => { res.writeHead(200); res.end('ok'); });
  const s = await serve(router);
  try {
    for (const path of ['/x/%ZZ', '/x/%E0%A4%A', '/%', '/x/%C3']) {
      const r = await fetch(`${s.base}${path}`);
      assert.equal(r.status, 400, path);
      assert.equal(await r.text(), '{"error":"bad_request"}', path);
    }
    assert.equal((await fetch(`${s.base}/x/%41`)).status, 200, 'well-formed escapes still route');
  } finally { await s.close(); }
});

test('a request target that is not a valid URL is 400, never 500', async () => {
  const origErr = console.error;
  const logged: unknown[] = [];
  console.error = (...a: unknown[]) => { logged.push(a); };
  const router = new Router();
  router.get('/healthz', async (_req, res) => { res.writeHead(200); res.end('ok'); });
  const s = await serve(router);
  try {
    const status = await new Promise<number>((resolve, reject) => {
      const req = request({ host: '127.0.0.1', port: new URL(s.base).port, path: 'http://[bad' }, (res) => { res.resume(); resolve(res.statusCode ?? 0); });
      req.on('error', reject);
      req.end();
    });
    assert.equal(status, 400);
    assert.equal(logged.length, 0, 'a bad request is not a server error and is not logged as one');
  } finally { console.error = origErr; await s.close(); }
});

test('rate limiter: 20 hits per key per window, then refused until the window passes', () => {
  const lim = new RateLimiter({ limit: 20, windowMs: 60_000, maxKeys: 100 });
  for (let i = 0; i < 20; i++) assert.equal(lim.hit('1.2.3.4', 1_000), true, `hit ${i + 1}`);
  assert.equal(lim.hit('1.2.3.4', 1_500), false);
  assert.equal(lim.hit('5.6.7.8', 1_500), true, 'another address has its own budget');
  assert.equal(lim.hit('1.2.3.4', 60_999), false, 'still inside the window that started at 1000');
  assert.equal(lim.hit('1.2.3.4', 61_000 + 1), true, 'a window that has passed restarts');
});

test('rate limiter: memory is bounded by maxKeys, expired windows go first', () => {
  const lim = new RateLimiter({ limit: 1, windowMs: 1_000, maxKeys: 3 });
  lim.hit('a', 0); lim.hit('b', 0); lim.hit('c', 900);
  assert.equal(lim.size, 3);
  lim.hit('d', 1_500); // a and b have expired; c has not
  assert.equal(lim.size, 2);
  for (let i = 0; i < 1000; i++) lim.hit(`ip-${i}`, 1_500); // all live: oldest keys are dropped to stay at the bound
  assert.equal(lim.size, 3);
});

test('/auth/login is 429 after 20 requests from one address in a minute', async () => {
  const router = new Router();
  registerAuth(router, devConfig(), {} as Pool);
  const s = await serve(router);
  try {
    const codes: number[] = [];
    for (let i = 0; i < 21; i++) codes.push((await fetch(`${s.base}/auth/login`, { redirect: 'manual' })).status);
    assert.deepEqual(codes.slice(0, 20), Array(20).fill(503), 'no OIDC issuer in this config: 503 while under the limit');
    assert.equal(codes[20], 429);
    const body = await (await fetch(`${s.base}/auth/login`, { redirect: 'manual' })).json() as { error: string };
    assert.equal(body.error, 'rate_limited');
  } finally { await s.close(); }
});

test('/auth/callback has its own budget: 429 after 20 requests, login budget unaffected', async () => {
  const router = new Router();
  registerAuth(router, devConfig(), {} as Pool);
  const s = await serve(router);
  try {
    const codes: number[] = [];
    for (let i = 0; i < 21; i++) codes.push((await fetch(`${s.base}/auth/callback?state=x`, { redirect: 'manual' })).status);
    assert.deepEqual(codes.slice(0, 20), Array(20).fill(503), 'no OIDC issuer in this config: 503 while under the limit');
    assert.equal(codes[20], 429);
    assert.equal((await fetch(`${s.base}/auth/login`, { redirect: 'manual' })).status, 503, 'the login route still has its own budget');
  } finally { await s.close(); }
});

test('callsign change is 409 while seated in an active or paused game, allowed once the game ends', { skip }, async () => {
  const db = await testDb();
  const router = new Router();
  registerAuth(router, devConfig(db.url), db.pool);
  const s = await serve(router);
  try {
    const login = await fetch(`${s.base}/auth/dev-login?callsign=Alice&roles=member`, { redirect: 'manual' });
    const cookie = login.headers.getSetCookie().find((c) => c.startsWith('bo_session='))!.split(';')[0]!;
    const me = await (await fetch(`${s.base}/api/me`, { headers: { cookie } })).json() as { csrf: string };
    const change = (callsign: string) => fetch(`${s.base}/api/me/callsign`, {
      method: 'POST', headers: { cookie, origin: ORIGIN, 'x-csrf-token': me.csrf, 'content-type': 'application/json' },
      body: JSON.stringify({ callsign }),
    });

    const uid = uidOf('dev:Alice');
    const gameId = randomUUID();
    await db.pool.query(`insert into games (id, type, max_seats, difficulty, gm_uid, status, content_hash) values ($1, 'open', 4, 'normal', null, 'active', 'h')`, [gameId]);
    await db.pool.query(`insert into seats (game_id, seat, uid) values ($1, 0, $2)`, [gameId, uid]);

    assert.equal((await change('Ratty')).status, 409, 'active game');
    await db.pool.query(`update games set status = 'paused' where id = $1`, [gameId]);
    assert.equal((await change('Ratty')).status, 409, 'paused game');
    await db.pool.query(`update games set status = 'ended' where id = $1`, [gameId]);
    assert.equal((await change('Ratty')).status, 200, 'ended game');
  } finally { await s.close(); await db.drop(); }
});
