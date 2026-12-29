// Silent sign-in (prompt=none) through the shared XSS Rat account: probe, fallback, loop guard, logout marker.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { request } from 'node:http';
import type { AddressInfo } from 'node:net';
import { loadConfig } from '../../src/server/config.ts';
import { createApp } from '../../src/server/main.ts';
import { isPageNavigation, isSilentError } from '../../src/server/auth/silent.ts';
import { testDb, skipReason } from './pg.ts';
import { startFakeIssuer } from './fakeIssuer.ts';

const skip = await skipReason();
const ORIGIN = 'https://blackout.example';
const BROWSER = {
  accept: 'text/html,application/xhtml+xml,*/*;q=0.8', 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'document',
  'user-agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15',
};
const SESSION = '__Host-bo_session', LOGIN = '__Host-bo_login', MARKER = '__Host-bo_sso';

async function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'bo-silent-'));
  writeFileSync(join(dir, 'index.html'), '<!doctype html><title>shell</title>');
  process.env.BLACKOUT_PUBLIC_DIR = dir;
  const db = await testDb();
  const iss = await startFakeIssuer();
  const cfg = loadConfig({
    BLACKOUT_PUBLIC_ORIGIN: ORIGIN, DATABASE_URL: db.url, BLACKOUT_SESSION_KEY: Buffer.alloc(32, 9).toString('base64'),
    BLACKOUT_OIDC_ISSUER: iss.issuer, BLACKOUT_OIDC_CLIENT_ID: iss.clientId, BLACKOUT_OIDC_CLIENT_SECRET: iss.clientSecret,
  });
  const server = createApp(db.pool, cfg);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const setCookie = (r: Response, name: string): string | undefined => r.headers.getSetCookie().find((c) => c.startsWith(`${name}=`));
  const valueOf = (r: Response, name: string): string | undefined => setCookie(r, name)?.split(';')[0]?.split('=').slice(1).join('=');
  // node:http, not fetch: fetch always sends its own Sec-Fetch-Mode (cors), and these tests need a browser's headers.
  const get = (path: string, headers: Record<string, string> = {}, method = 'GET') => new Promise<Response>((resolve, reject) => {
    const rq = request(base + path, { method, headers }, (rs) => {
      const chunks: Buffer[] = [];
      rs.on('data', (c: Buffer) => chunks.push(c));
      rs.on('end', () => {
        const h = new Headers();
        for (const [k, v] of Object.entries(rs.headers)) for (const x of Array.isArray(v) ? v : [v ?? '']) h.append(k, String(x));
        resolve(new Response(method === 'HEAD' ? null : Buffer.concat(chunks), { status: rs.statusCode, headers: h }));
      });
    });
    rq.on('error', reject);
    rq.end();
  });
  return { iss, base, get, setCookie, valueOf, async close() {
    await new Promise<void>((r) => { server.closeAllConnections(); server.close(() => r()); });
    await iss.close(); await db.drop(); rmSync(dir, { recursive: true, force: true });
  } };
}
type T = Awaited<ReturnType<typeof setup>>;

/** A signed-out browser opens `path`: probe → /auth/login?silent=1 → Keycloak URL (prompt=none). */
async function probe(t: T, path: string) {
  const p = await t.get(path, BROWSER);
  assert.equal(p.status, 302, `probe for ${path}`);
  assert.equal(p.headers.get('location'), `/auth/login?silent=1&next=${encodeURIComponent(path)}`);
  const marker = t.valueOf(p, MARKER);
  assert.equal(marker, '1');
  const l = await t.get(p.headers.get('location')!, { ...BROWSER, cookie: `${MARKER}=1` });
  assert.equal(l.status, 302);
  const kc = new URL(l.headers.get('location')!);
  return { p, l, kc, login: t.valueOf(l, LOGIN)! };
}

test('signed-out page load → one silent round trip with prompt=none and the normal state/nonce/PKCE', { skip }, async () => {
  const t = await setup();
  try {
    const { p, kc } = await probe(t, '/collection');
    const sc = t.setCookie(p, MARKER)!;
    for (const flag of [/; HttpOnly/, /; Secure/, /; SameSite=Lax/, /; Path=\//, /Max-Age=300/]) assert.match(sc, flag);
    assert.doesNotMatch(sc, /Domain=/i);
    assert.equal(kc.origin + kc.pathname, `${t.iss.issuer}/protocol/openid-connect/auth`);
    assert.equal(kc.searchParams.get('prompt'), 'none');
    assert.equal(kc.searchParams.get('code_challenge_method'), 'S256');
    assert.ok(kc.searchParams.get('state') && kc.searchParams.get('nonce') && kc.searchParams.get('code_challenge'));
    // the normal "Sign in" click never sends prompt=none, and clears the marker
    const click = await t.get('/auth/login?next=/collection', { cookie: `${MARKER}=out` });
    assert.equal(new URL(click.headers.get('location')!).searchParams.get('prompt'), null);
    assert.match(t.setCookie(click, MARKER)!, /Max-Age=0/);
  } finally { await t.close(); }
});

test('login_required / interaction_required / consent_required → back to the page signed out, no error, no loop', { skip }, async () => {
  const t = await setup();
  try {
    for (const error of ['login_required', 'interaction_required', 'consent_required']) {
      const { kc, login } = await probe(t, '/decks');
      const cb = await t.get(`/auth/callback?error=${error}&state=${kc.searchParams.get('state')}`, { cookie: `${LOGIN}=${login}; ${MARKER}=1` });
      assert.equal(cb.status, 302, error);
      assert.equal(cb.headers.get('location'), '/decks');
      assert.equal(t.valueOf(cb, SESSION), undefined);
      assert.match(t.setCookie(cb, LOGIN)!, /Max-Age=0/);
      assert.equal(t.valueOf(cb, MARKER), '1');
      // loop guard: with the marker the page is simply served
      const again = await t.get('/decks', { ...BROWSER, cookie: `${MARKER}=1` });
      assert.equal(again.status, 200);
      assert.match(await again.text(), /shell/);
    }
    // the login cookie got lost (another tab): still quiet
    const lost = await t.get('/auth/callback?error=login_required&state=x', BROWSER);
    assert.equal(lost.status, 302);
    assert.equal(lost.headers.get('location'), '/');
    // a normal (non-silent) sign-in that Keycloak refuses still shows the error as before
    const click = await t.get('/auth/login');
    const st = new URL(click.headers.get('location')!).searchParams.get('state');
    const refused = await t.get(`/auth/callback?error=access_denied&state=${st}`, { cookie: `${LOGIN}=${t.valueOf(click, LOGIN)}` });
    assert.equal(refused.status, 400);
  } finally { await t.close(); }
});

test('signed in at Keycloak → signed in here without a click, back on the page asked for', { skip }, async () => {
  const t = await setup();
  try {
    const { kc, login } = await probe(t, '/join/abc123');
    const code = t.iss.issueCode({ sub: 'kc-silent', roles: ['member'], nonce: kc.searchParams.get('nonce')!, challenge: kc.searchParams.get('code_challenge')! });
    const cb = await t.get(`/auth/callback?code=${code}&state=${kc.searchParams.get('state')}`, { cookie: `${LOGIN}=${login}; ${MARKER}=1` });
    assert.equal(cb.status, 302);
    assert.equal(cb.headers.get('location'), '/join/abc123');
    const session = t.valueOf(cb, SESSION)!;
    assert.ok(session);
    const me = await t.get('/api/me', { cookie: `${SESSION}=${session}` });
    assert.equal(me.status, 200);
    assert.deepEqual((await me.json() as { roles: string[] }).roles, ['member']);
    // signed in: no probe any more, even without the marker
    const page = await t.get('/', { ...BROWSER, cookie: `${SESSION}=${session}` });
    assert.equal(page.status, 200);
  } finally { await t.close(); }
});

test('silent failures stay quiet: wrong state, bad token, no roles → signed out on the page, never an error', { skip }, async () => {
  const t = await setup();
  try {
    const cases: Array<(kc: URL) => { code: string; state: string }> = [
      (kc) => ({ code: t.iss.issueCode({ sub: 's', nonce: kc.searchParams.get('nonce')!, challenge: kc.searchParams.get('code_challenge')! }), state: 'wrong' }),
      (kc) => ({ code: t.iss.issueCode({ sub: 's', nonce: 'not-mine', challenge: kc.searchParams.get('code_challenge')! }), state: kc.searchParams.get('state')! }),
      (kc) => ({ code: t.iss.issueCode({ sub: 's', roles: ['other'], nonce: kc.searchParams.get('nonce')!, challenge: kc.searchParams.get('code_challenge')! }), state: kc.searchParams.get('state')! }),
    ];
    for (const c of cases) {
      const { kc, login } = await probe(t, '/packs');
      const { code, state } = c(kc);
      const cb = await t.get(`/auth/callback?code=${code}&state=${state}`, { cookie: `${LOGIN}=${login}` });
      assert.equal(cb.status, 302);
      assert.equal(cb.headers.get('location'), '/packs');
      assert.equal(t.valueOf(cb, SESSION), undefined);
    }
  } finally { await t.close(); }
});

test('sign out sets the "out" marker: no silent sign-in until a click on Sign in', { skip }, async () => {
  const t = await setup();
  try {
    const { kc, login } = await probe(t, '/');
    const code = t.iss.issueCode({ sub: 'kc-out', roles: ['free'], nonce: kc.searchParams.get('nonce')!, challenge: kc.searchParams.get('code_challenge')! });
    const session = t.valueOf(await t.get(`/auth/callback?code=${code}&state=${kc.searchParams.get('state')}`, { cookie: `${LOGIN}=${login}` }), SESSION)!;
    const me = await (await t.get('/api/me', { cookie: `${SESSION}=${session}` })).json() as { csrf: string };
    const out = await fetch(`${t.base}/auth/logout`, { method: 'POST', headers: { cookie: `${SESSION}=${session}`, origin: ORIGIN, 'content-type': 'application/json', 'x-csrf-token': me.csrf } });
    assert.equal(out.status, 200);
    const sc = t.setCookie(out, MARKER)!;
    assert.match(sc, /^__Host-bo_sso=out;/);
    assert.match(sc, /Max-Age=43200/);
    assert.match(sc, /; HttpOnly/);
    // the shell is served, no probe
    assert.equal((await t.get('/', { ...BROWSER, cookie: `${MARKER}=out` })).status, 200);
    // a hand-made silent URL does not get around it either, and keeps the "out" marker
    const s = await t.get('/auth/login?silent=1&next=/decks', { ...BROWSER, cookie: `${MARKER}=out` });
    assert.equal(s.headers.get('location'), '/decks');
    assert.equal(t.setCookie(s, MARKER), undefined);
  } finally { await t.close(); }
});

test('only top-level page navigations by browsers are probed', { skip }, async () => {
  const t = await setup();
  try {
    const not = async (path: string, headers: Record<string, string>, label: string) => {
      const r = await t.get(path, headers);
      assert.notEqual(r.status, 302, label);
      assert.equal(t.setCookie(r, MARKER), undefined, label);
    };
    await not('/api/me', BROWSER, 'API');
    await not('/app.12345678.js', BROWSER, 'asset');
    await not('/', { ...BROWSER, 'sec-fetch-mode': 'cors', 'sec-fetch-dest': 'empty' }, 'XHR');
    await not('/', { ...BROWSER, accept: 'application/json' }, 'JSON accept');
    await not('/', { ...BROWSER, 'sec-purpose': 'prefetch' }, 'prefetch');
    await not('/', { ...BROWSER, 'user-agent': 'Googlebot/2.1 (+http://www.google.com/bot.html)' }, 'crawler');
    await not('/', { ...BROWSER, 'user-agent': 'curl/8.0' }, 'curl');
    await not('/', { accept: BROWSER.accept }, 'no user agent');
    await not('/', { ...BROWSER, cookie: `${MARKER}=1` }, 'marker');
    const head = await t.get('/', BROWSER, 'HEAD');
    assert.equal(head.status, 200, 'HEAD');
  } finally { await t.close(); }
});

test('isSilentError and isPageNavigation', () => {
  for (const e of ['login_required', 'interaction_required', 'consent_required', 'account_selection_required']) assert.ok(isSilentError(e));
  for (const e of ['access_denied', 'server_error', '', null, undefined]) assert.ok(!isSilentError(e));
  assert.ok(isPageNavigation('GET', BROWSER));
  assert.ok(!isPageNavigation('POST', BROWSER));
  assert.ok(!isPageNavigation('GET', { ...BROWSER, 'sec-fetch-dest': 'iframe' }));
});
