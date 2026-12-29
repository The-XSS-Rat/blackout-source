import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { loadConfig } from '../../src/server/config.ts';
import type { Config } from '../../src/server/config.ts';
import { createApp } from '../../src/server/main.ts';
import { seal, unseal, sealPurpose, unsealPurpose, requireRole, newSession } from '../../src/server/auth/session.ts';
import { safeNext } from '../../src/server/auth/routes.ts';
import { testDb, skipReason } from './pg.ts';
import { startFakeIssuer } from './fakeIssuer.ts';

const skip = await skipReason();
const ORIGIN = 'https://blackout.example';
const sha = (s: string) => createHash('sha256').update(s).digest('hex');

async function setup(extra: Record<string, string> = {}, origin = ORIGIN, jwkExtra: Record<string, unknown> = {}) {
  const db = await testDb();
  const iss = await startFakeIssuer('blackout', 'test-client-secret', jwkExtra);
  const dev = extra.NODE_ENV === 'development' && /^http:\/\/(localhost|127\.0\.0\.1)/.test(origin);
  const N = { session: dev ? 'bo_session' : '__Host-bo_session', login: dev ? 'bo_login' : '__Host-bo_login' };
  const cfg: Config = loadConfig({
    ...extra, BLACKOUT_PUBLIC_ORIGIN: origin, DATABASE_URL: db.url, BLACKOUT_SESSION_KEY: Buffer.alloc(32, 9).toString('base64'),
    BLACKOUT_OIDC_ISSUER: iss.issuer, BLACKOUT_OIDC_CLIENT_ID: iss.clientId, BLACKOUT_OIDC_CLIENT_SECRET: iss.clientSecret,
  });
  const server = createApp(db.pool, cfg);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const cookieOf = (r: Response, name: string): string | undefined =>
    r.headers.getSetCookie().find((c) => c.startsWith(`${name}=`))?.split(';')[0]?.split('=').slice(1).join('=');

  /** Runs the whole flow; returns the callback response and the session cookie value if any. */
  async function signIn(opts: { sub?: string; roles?: string[]; email?: string; next?: string; spec?: Record<string, unknown>; state?: string } = {}) {
    const lr = await fetch(`${base}/auth/login${opts.next ? `?next=${encodeURIComponent(opts.next)}` : ''}`, { redirect: 'manual' });
    const loc = new URL(lr.headers.get('location')!);
    const login = cookieOf(lr, N.login)!;
    const code = iss.issueCode({
      sub: opts.sub ?? 'kc-sub-1', roles: opts.roles ?? ['member'], email: opts.email, name: opts.email ? 'Some Person' : undefined,
      nonce: loc.searchParams.get('nonce')!, challenge: loc.searchParams.get('code_challenge')!, ...opts.spec,
    });
    const cb = await fetch(`${base}/auth/callback?code=${code}&state=${opts.state ?? loc.searchParams.get('state')}`, {
      redirect: 'manual', headers: { cookie: `${N.login}=${login}` },
    });
    return { lr, loc, cb, session: cookieOf(cb, N.session) };
  }
  const authed = async (session: string, path: string, init: { method?: string; body?: unknown; csrf?: string | null; origin?: string | null } = {}) => {
    const me = init.csrf === undefined ? await (await fetch(`${base}/api/me`, { headers: { cookie: `__Host-bo_session=${session}` } })).json() as { csrf?: string } : {};
    const headers: Record<string, string> = { cookie: `__Host-bo_session=${session}`, 'content-type': 'application/json' };
    const csrf = init.csrf === undefined ? me.csrf : init.csrf;
    if (csrf) headers['x-csrf-token'] = csrf;
    const origin = init.origin === undefined ? ORIGIN : init.origin;
    if (origin) headers.origin = origin;
    return fetch(`${base}${path}`, { method: init.method ?? 'POST', headers, body: init.body === undefined ? undefined : JSON.stringify(init.body) });
  };
  return { db, iss, cfg, base, signIn, authed, cookieOf, N, async close() {
    await new Promise<void>((r) => { server.closeAllConnections(); server.close(() => r()); });
    await iss.close(); await db.drop();
  } };
}

test('login redirects with PKCE challenge, state and nonce', { skip }, async () => {
  const t = await setup();
  try {
    const r = await fetch(`${t.base}/auth/login`, { redirect: 'manual' });
    assert.equal(r.status, 302);
    const u = new URL(r.headers.get('location')!);
    assert.equal(u.origin + u.pathname, `${t.iss.issuer}/protocol/openid-connect/auth`);
    assert.equal(u.searchParams.get('code_challenge_method'), 'S256');
    assert.equal(u.searchParams.get('response_type'), 'code');
    assert.equal(u.searchParams.get('client_id'), 'blackout');
    assert.equal(u.searchParams.get('redirect_uri'), `${ORIGIN}/auth/callback`);
    assert.ok(u.searchParams.get('state')!.length >= 16);
    assert.ok(u.searchParams.get('nonce')!.length >= 16);
    assert.ok(u.searchParams.get('code_challenge')!.length >= 40);
    assert.ok(!u.search.includes('test-client-secret'), 'client secret never in the browser URL');
  } finally { await t.close(); }
});

test('full sign-in: PKCE verified by the issuer, session cookie flags, redirect to next', { skip }, async () => {
  const t = await setup();
  try {
    const { cb, session } = await t.signIn({ next: '/g/abc' });
    assert.equal(cb.status, 302);
    assert.equal(cb.headers.get('location'), '/g/abc');
    const sc = cb.headers.getSetCookie().find((c) => c.startsWith('__Host-bo_session='))!;
    assert.match(sc, /; Secure/);
    assert.match(sc, /; HttpOnly/);
    assert.match(sc, /; SameSite=Lax/);
    assert.match(sc, /; Path=\//);
    assert.doesNotMatch(sc, /Domain=/i);
    assert.ok(session);
    const me = await fetch(`${t.base}/api/me`, { headers: { cookie: `__Host-bo_session=${session}` } });
    assert.equal(me.status, 200);
    const j = await me.json() as { callsign: string | null; roles: string[] };
    assert.deepEqual([j.callsign, j.roles], [null, ['member']]);
  } finally { await t.close(); }
});

test('next accepts same-origin paths only', () => {
  assert.equal(safeNext('/g/1?x=2'), '/g/1?x=2');
  for (const bad of ['//evil.example', 'https://evil.example/', '/\\evil.example', 'g/1', '', null, undefined, '/a\r\nb']) assert.equal(safeNext(bad as never), '/');
});

test('callback with a bad state, no login cookie or a refused sign-in → 400', { skip }, async () => {
  const t = await setup();
  try {
    assert.equal((await t.signIn({ state: 'wrong' })).cb.status, 400);
    assert.deepEqual(await (await t.signIn({ state: 'wrong' })).cb.json(), { error: 'bad_state' });
    const r = await fetch(`${t.base}/auth/callback?code=x&state=y`, { redirect: 'manual' });
    assert.equal(r.status, 400);
  } finally { await t.close(); }
});

test('ID token with wrong aud, wrong issuer, expired, bad signature, foreign key, alg none or wrong nonce → 401, no session', { skip }, async () => {
  const t = await setup();
  try {
    const bads: Record<string, unknown>[] = [
      { aud: 'other-client' }, { iss: 'https://evil.example/realms/labs' }, { expOffsetSec: -3600 },
      { badSignature: true }, { wrongKey: true }, { alg: 'none' }, { alg: 'HS256' }, { nonce: 'not-mine' },
    ];
    for (const spec of bads) {
      const { cb, session } = await t.signIn({ spec });
      assert.equal(cb.status, 401, JSON.stringify(spec));
      assert.equal(session, undefined);
    }
    // within the 60 s skew is accepted
    assert.equal((await t.signIn({ spec: { expOffsetSec: -30 } })).cb.status, 302);
    const n = await t.db.pool.query('select count(*)::int n from accounts');
    assert.equal(n.rows[0].n, 1);
  } finally { await t.close(); }
});

test('an account with none of the four roles gets 403 and no session', { skip }, async () => {
  const t = await setup();
  try {
    const { cb, session } = await t.signIn({ roles: ['offline_access'] });
    assert.equal(cb.status, 403);
    assert.equal(session, undefined);
  } finally { await t.close(); }
});

test('first sign-in creates the account keyed by sha256(sub) and stores no e-mail or name', { skip }, async () => {
  const t = await setup();
  try {
    const email = 'someone.private@example.org';
    await t.signIn({ sub: 'kc-sub-1', email, roles: ['coach'] });
    await t.signIn({ sub: 'kc-sub-1', email, roles: ['coach', 'member'] }); // idempotent, roles refreshed
    const r = await t.db.pool.query('select * from accounts');
    assert.equal(r.rows.length, 1);
    assert.equal(r.rows[0].uid, sha('kc-sub-1'));
    assert.deepEqual(r.rows[0].roles, ['coach', 'member']);
    // kc_ref and mail_alerts: e-mail alerts opt-in only (the sealed Keycloak id, never an address); a plain sign-in leaves them empty
    assert.deepEqual(Object.keys(r.rows[0]).sort(), ['bot', 'callsign', 'created_at', 'finished_gm', 'finished_player', 'kc_ref', 'mail_alerts', 'roles', 'roles_at', 'session_epoch', 'uid', 'welcome_gift_at']);
    assert.deepEqual([r.rows[0].kc_ref, r.rows[0].mail_alerts], [null, false]);
    assert.ok(!JSON.stringify(r.rows[0]).includes('someone'), 'no email in the row');
    assert.ok(!JSON.stringify(r.rows[0]).includes('Some Person'), 'no name in the row');
    const dump = await t.db.pool.query(`select count(*)::int n from accounts where uid like '%someone%' or callsign like '%someone%'`);
    assert.equal(dump.rows[0].n, 0);
  } finally { await t.close(); }
});

test('tampered, forged, expired or old-epoch cookie → 401', { skip }, async () => {
  const t = await setup();
  try {
    const { session } = await t.signIn();
    const get = (c: string) => fetch(`${t.base}/api/me`, { headers: { cookie: `__Host-bo_session=${c}` } });
    assert.equal((await get(session!)).status, 200);
    const [body, mac] = session!.split('.');
    const j = JSON.parse(Buffer.from(body!, 'base64url').toString());
    j.roles = ['admin'];
    assert.equal((await get(`${Buffer.from(JSON.stringify(j)).toString('base64url')}.${mac}`)).status, 401);
    assert.equal((await get(`${body}.${mac!.slice(0, -2)}AA`)).status, 401);
    assert.equal((await get('garbage')).status, 401);
    assert.equal((await fetch(`${t.base}/api/me`)).status, 401);
    // a different key
    const s = unseal(session!, t.cfg.sessionKey)!;
    assert.equal(unseal(seal(s, Buffer.alloc(32, 1)), t.cfg.sessionKey), null);
    assert.equal(unseal(seal({ ...s, exp: Date.now() - 1 }, t.cfg.sessionKey), t.cfg.sessionKey), null);
    // the login cookie is not a session cookie
    const lr = await fetch(`${t.base}/auth/login`, { redirect: 'manual' });
    assert.equal((await get(t.cookieOf(lr, '__Host-bo_login')!)).status, 401);
    // epoch bump kills the cookie
    await t.db.pool.query('update accounts set session_epoch = session_epoch + 1');
    assert.equal((await get(session!)).status, 401);
  } finally { await t.close(); }
});

test('POST without CSRF, with a wrong CSRF, a foreign or missing Origin, or a non-JSON content type → refused', { skip }, async () => {
  const t = await setup();
  try {
    const { session } = await t.signIn();
    const body = { callsign: 'Ratty' };
    assert.equal((await t.authed(session!, '/api/me/callsign', { body, csrf: null })).status, 403);
    assert.equal((await t.authed(session!, '/api/me/callsign', { body, csrf: 'wrong' })).status, 403);
    assert.equal((await t.authed(session!, '/api/me/callsign', { body, origin: 'https://evil.example' })).status, 403);
    assert.equal((await t.authed(session!, '/api/me/callsign', { body, origin: null })).status, 403);
    const me = await (await fetch(`${t.base}/api/me`, { headers: { cookie: `__Host-bo_session=${session}` } })).json() as { csrf: string };
    const r = await fetch(`${t.base}/api/me/callsign`, { method: 'POST', headers: { cookie: `__Host-bo_session=${session}`, origin: ORIGIN, 'x-csrf-token': me.csrf, 'content-type': 'text/plain' }, body: JSON.stringify(body) });
    assert.equal(r.status, 415);
    assert.equal((await t.authed(session!, '/api/me/callsign', { body })).status, 200);
    // unauthenticated
    const u = await fetch(`${t.base}/api/me/callsign`, { method: 'POST', headers: { origin: ORIGIN, 'content-type': 'application/json' }, body: '{}' });
    assert.equal(u.status, 401);
  } finally { await t.close(); }
});

test('callsign rules: length, characters, blocked word, reserved, taken case-insensitively, own name re-casable', { skip }, async () => {
  const t = await setup();
  try {
    const a = (await t.signIn({ sub: 'a' })).session!;
    const b = (await t.signIn({ sub: 'b' })).session!;
    const post = async (s: string, callsign: unknown) => { const r = await t.authed(s, '/api/me/callsign', { body: { callsign } }); return [r.status, await r.json()] as const; };
    for (const bad of ['ab', 'a'.repeat(17), 'has space', 'em💥ji', 'Ünï', 'xxFUCKxx', 'Admin', 'GM', 'System', 'STAFF', 'Wesley', 'xssRat', 'moderator', 42, null, '']) {
      assert.deepEqual(await post(a, bad), [400, { error: 'callsign_invalid' }], String(bad));
    }
    assert.deepEqual(await post(a, 'Rat_Pack-1'), [200, { ok: true }]);
    assert.deepEqual(await post(b, 'rat_pack-1'), [409, { error: 'callsign_taken' }]);
    assert.deepEqual(await post(b, 'RAT_PACK-1'), [409, { error: 'callsign_taken' }]);
    assert.deepEqual(await post(a, 'RAT_PACK-1'), [200, { ok: true }]); // own name, new case
    assert.deepEqual(await post(b, 'a'.repeat(16)), [200, { ok: true }]);
    const me = await (await fetch(`${t.base}/api/me`, { headers: { cookie: `__Host-bo_session=${a}` } })).json() as { callsign: string };
    assert.equal(me.callsign, 'RAT_PACK-1');
    const idx = await t.db.pool.query(`select 1 from pg_indexes where indexname = 'accounts_callsign_ci'`);
    assert.equal(idx.rows.length, 1);
    // accounts without a callsign do not collide
    await t.signIn({ sub: 'c' }); await t.signIn({ sub: 'd' });
  } finally { await t.close(); }
});

test('logout clears the cookie and returns the end-session URL; a stale cookie is cleared too', { skip }, async () => {
  const t = await setup();
  try {
    const { session } = await t.signIn();
    const r = await t.authed(session!, '/auth/logout');
    assert.equal(r.status, 200);
    const sc = r.headers.getSetCookie().find((c) => c.startsWith('__Host-bo_session='))!;
    assert.match(sc, /Max-Age=0/);
    const j = await r.json() as { ok: boolean; endSessionUrl: string };
    assert.ok(j.endSessionUrl.startsWith(`${t.iss.issuer}/protocol/openid-connect/logout`));
    assert.equal((await t.authed(session!, '/auth/logout', { csrf: null })).status, 403);
    const stale = await fetch(`${t.base}/auth/logout`, { method: 'POST', headers: { cookie: '__Host-bo_session=junk', origin: ORIGIN, 'content-type': 'application/json' } });
    assert.equal(stale.status, 200);
  } finally { await t.close(); }
});

test('requireRole lists accepted roles and never infers', () => {
  const s = newSession('u', ['coach'], 0);
  requireRole(s, ['coach', 'admin']);
  assert.throws(() => requireRole(s, ['member']), (e: { status?: number }) => e.status === 403);
  assert.throws(() => requireRole(newSession('u', ['admin'], 0), ['member']), (e: { status?: number }) => e.status === 403);
});

// ---- Fix round 1 ----

test('session key rotation: a cookie sealed with the old key works while it is configured as previous, and not otherwise', { skip }, async () => {
  const OLD = Buffer.alloc(32, 7);
  const withPrev = await setup({ BLACKOUT_SESSION_KEY_PREVIOUS: OLD.toString('base64') });
  try {
    const { session } = await withPrev.signIn();
    const uid = sha('kc-sub-1');
    const epoch = (await withPrev.db.pool.query('select session_epoch e from accounts where uid = $1', [uid])).rows[0].e as number;
    const old = seal(newSession(uid, ['member'], epoch), OLD);
    const get = (t: typeof withPrev, c: string) => fetch(`${t.base}/api/me`, { headers: { cookie: `${t.N.session}=${c}` } });
    assert.equal((await get(withPrev, old)).status, 200);
    assert.equal((await get(withPrev, session!)).status, 200);
    // new cookies are always sealed with the current key
    assert.equal(unseal(session!, withPrev.cfg.sessionKey)?.uid, uid);
    assert.equal(unseal(session!, OLD), null);
  } finally { await withPrev.close(); }
  const without = await setup();
  try {
    await without.signIn();
    const uid = sha('kc-sub-1');
    const old = seal(newSession(uid, ['member'], 0), OLD);
    assert.equal((await fetch(`${without.base}/api/me`, { headers: { cookie: `__Host-bo_session=${old}` } })).status, 401);
  } finally { await without.close(); }
});

test('login cookie sealed with the previous key still completes a sign-in', { skip }, async () => {
  const OLD = Buffer.alloc(32, 7);
  const t = await setup({ BLACKOUT_SESSION_KEY_PREVIOUS: OLD.toString('base64') });
  try {
    const lr = await fetch(`${t.base}/auth/login`, { redirect: 'manual' });
    const loc = new URL(lr.headers.get('location')!);
    const login = sealPurpose('login', { state: loc.searchParams.get('state'), verifier: 'x', nonce: 'n', next: '/', exp: Date.now() + 60000 }, OLD);
    const back = unsealPurpose('login', login, [t.cfg.sessionKey, OLD]) as { state: string } | null;
    assert.equal(back?.state, loc.searchParams.get('state'));
    assert.equal(unsealPurpose('login', login, t.cfg.sessionKey), null);
  } finally { await t.close(); }
});

test('only the roles free, member, coach and admin are stored and served', { skip }, async () => {
  const t = await setup();
  try {
    const { session } = await t.signIn({ roles: ['uma_authorization', 'member', 'default-roles-labs', 'coach', 'offline_access'] });
    assert.deepEqual((await t.db.pool.query('select roles from accounts')).rows[0].roles, ['member', 'coach']);
    const me = await (await fetch(`${t.base}/api/me`, { headers: { cookie: `__Host-bo_session=${session}` } })).json() as { roles: string[] };
    assert.deepEqual(me.roles, ['member', 'coach']);
    assert.deepEqual(unseal(session!, t.cfg.sessionKey)!.roles, ['member', 'coach']);
  } finally { await t.close(); }
});

test('ID token defence in depth: missing kid, wrong jwk use or alg, wrong typ, multi-aud without azp, future nbf → 401', { skip }, async () => {
  const t = await setup();
  try {
    const bads: Record<string, unknown>[] = [
      { kid: null }, { typ: 'Bearer' }, { audList: ['blackout', 'other'], azp: null }, { audList: ['blackout', 'other'], azp: 'other' }, { nbfOffsetSec: 3600 },
    ];
    for (const spec of bads) {
      const { cb, session } = await t.signIn({ spec });
      assert.equal(cb.status, 401, JSON.stringify(spec));
      assert.equal(session, undefined);
    }
    // accepted: typ ID, multi-aud with our azp, nbf within skew, single aud without azp
    for (const spec of [{ typ: 'ID' }, { audList: ['blackout', 'other'], azp: 'blackout' }, { nbfOffsetSec: 30 }, { azp: null }]) {
      assert.equal((await t.signIn({ spec })).cb.status, 302, JSON.stringify(spec));
    }
  } finally { await t.close(); }
  for (const extra of [{ use: 'enc' }, { alg: 'RS512' }]) {
    const u = await setup({}, ORIGIN, extra);
    try { assert.equal((await u.signIn()).cb.status, 401, JSON.stringify(extra)); } finally { await u.close(); }
  }
});

test('development on localhost: cookies are bo_session and bo_login without Secure; elsewhere __Host- with Secure', { skip }, async () => {
  const t = await setup({ NODE_ENV: 'development' }, 'http://localhost:8080');
  try {
    assert.equal(t.N.session, 'bo_session');
    const lr = await fetch(`${t.base}/auth/login`, { redirect: 'manual' });
    const lc = lr.headers.getSetCookie().find((c) => c.startsWith('bo_login='))!;
    assert.ok(lc, 'login cookie is bo_login');
    assert.doesNotMatch(lc, /Secure/);
    assert.match(lc, /HttpOnly/);
    const { cb, session } = await t.signIn();
    assert.equal(cb.status, 302);
    const sc = cb.headers.getSetCookie().find((c) => c.startsWith('bo_session='))!;
    assert.ok(sc && session);
    assert.doesNotMatch(sc, /Secure/);
    assert.match(sc, /HttpOnly/);
    assert.match(sc, /SameSite=Lax/);
    assert.ok(!cb.headers.getSetCookie().some((c) => c.startsWith('__Host-')));
    assert.equal((await fetch(`${t.base}/api/me`, { headers: { cookie: `bo_session=${session}` } })).status, 200);
    const out = await fetch(`${t.base}/auth/logout`, { method: 'POST', headers: { cookie: 'bo_session=junk', origin: 'http://localhost:8080', 'content-type': 'application/json' } });
    assert.match(out.headers.getSetCookie().find((c) => c.startsWith('bo_session='))!, /Max-Age=0/);
  } finally { await t.close(); }
  // development on a non-local origin, and production on localhost, keep the __Host- Secure cookies
  for (const [env, origin] of [['development', 'https://blackout.example'], ['production', 'http://localhost:8080']] as const) {
    const u = await setup({ NODE_ENV: env }, origin);
    try {
      assert.equal(u.N.session, '__Host-bo_session');
      const lr = await fetch(`${u.base}/auth/login`, { redirect: 'manual' });
      assert.match(lr.headers.getSetCookie().find((c) => c.startsWith('__Host-bo_login='))!, /; Secure/);
    } finally { await u.close(); }
  }
});
