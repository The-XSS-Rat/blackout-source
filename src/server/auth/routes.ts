import type { Pool } from 'pg';
import type { Config } from '../config.ts';
import { HttpError, Router, readJson, sendJson } from '../http.ts';
import type { Req, Res } from '../http.ts';
import { callsignValid, getCallsign, setCallsign, uidOf, upsertAccount } from '../accounts.ts';
import { Oidc, OidcError } from './oidc.ts';
import { AUTH_RATE, RateLimiter } from '../rateLimit.ts';
import { mailOff, mailOn } from '../mail.ts';
import { isPageNavigation, isSilentError, markerClearCookie, markerSetCookie, readMarker } from './silent.ts';
import {
  SESSION_DAYS, SIGN_IN, clearCookieHeader, cookieHeader, cookieNames, newSession, parseCookies,
  requireCsrf, requireRole, requireSession, seal, sealPurpose, unsealPurpose, verifyKeys,
} from './session.ts';

/** Same-origin absolute paths only. Anything else becomes "/". */
export function safeNext(v: string | null | undefined): string {
  if (typeof v !== 'string' || v.length > 256) return '/';
  if (!/^\/[A-Za-z0-9\-._~/?=&%]*$/.test(v) || v.startsWith('//')) return '/';
  // every percent-escape must be well-formed and decode to printable ASCII (no control, no UTF-8 lead/continuation bytes)
  for (const m of v.matchAll(/%(.{0,2})/g)) {
    if (!/^[0-9A-Fa-f]{2}$/.test(m[1]!)) return '/';
    const c = parseInt(m[1]!, 16);
    if (c < 0x20 || c >= 0x7f) return '/';
  }
  return v;
}

function redirect(res: Res, location: string, cookies: string[] = []): void {
  res.writeHead(302, { location, 'set-cookie': cookies, 'cache-control': 'no-store' });
  res.end();
}

export const DEV_ROLES = ['free', 'member', 'coach', 'admin'] as const;

/** `onSignIn` runs after the account row is written (starter decks, welcome gift); it must not throw. */
export function registerAuth(router: Router, cfg: Config, pool: Pool, oidcIn?: Oidc, onSignIn?: (uid: string, roles: string[]) => Promise<void>): void {
  const oidc = oidcIn ?? (cfg.oidc ? new Oidc(cfg.oidc) : null);
  const names = cookieNames(cfg);
  // Per-route budgets, keyed by the socket address (no trusted-proxy setting exists, so X-Forwarded-For is not read).
  const loginLimit = new RateLimiter(AUTH_RATE);
  const callbackLimit = new RateLimiter(AUTH_RATE);
  // Behind ingress-nginx every request comes from the ingress pod; with BLACKOUT_TRUST_PROXY=1 the
  // rightmost X-Forwarded-For entry (appended by the ingress itself, so not client-controlled) is the key.
  const trustProxy = process.env.BLACKOUT_TRUST_PROXY === '1';
  const clientKey = (req: { socket: { remoteAddress?: string }; headers?: Record<string, string | string[] | undefined> }): string => {
    const xff = trustProxy ? req.headers?.['x-forwarded-for'] : undefined;
    const last = (Array.isArray(xff) ? xff.join(',') : xff ?? '').split(',').map((v) => v.trim()).filter(Boolean).pop();
    return last ?? req.socket.remoteAddress ?? 'unknown';
  };
  const limited = (lim: RateLimiter, req: { socket: { remoteAddress?: string }; headers?: Record<string, string | string[] | undefined> }): void => {
    if (!lim.hit(clientKey(req))) throw new HttpError(429, 'rate_limited');
  };

  // Local development only (NODE_ENV=development and a localhost origin): sign in as a made-up account. Not mounted anywhere else.
  if (cfg.devLogin) {
    router.get('/auth/dev-login', async (req, res) => {
      const callsign = req.query?.get('callsign');
      if (!callsignValid(callsign, { allowReserved: (req.query?.get('roles') ?? '').split(',').map((r) => r.trim()).includes('admin') })) throw new HttpError(400, 'callsign_invalid');
      const roles = (req.query?.get('roles') ?? 'member').split(',').map((r) => r.trim()).filter(Boolean);
      if (roles.length === 0 || !roles.every((r) => (DEV_ROLES as readonly string[]).includes(r))) throw new HttpError(400, 'bad_roles');
      const uid = uidOf(`dev:${callsign}`);
      const epoch = await upsertAccount(pool, uid, roles);
      await onSignIn?.(uid, roles);
      const have = await getCallsign(pool, uid);
      if (have === null) {
        const set = await setCallsign(pool, uid, callsign);
        if (set === 'taken') throw new HttpError(409, 'callsign_taken');
        if (set !== 'ok') throw new HttpError(500, 'internal');
      }
      redirect(res, '/', [cookieHeader(names.session, seal(newSession(uid, roles, epoch), cfg.sessionKey), SESSION_DAYS * 86400, names.secure)]);
    });
  }

  // Silent sign-in (auth/silent.ts): a signed-out page load with no marker cookie goes once through
  // /auth/login?silent=1, which asks Keycloak with prompt=none. The marker is set before Keycloak answers, so an outage
  // or a refusal can never loop a visitor.
  if (oidc) {
    router.shellGate = async (req, res) => {
      if (!isPageNavigation(req.method, req.headers) || readMarker(cfg, req.headers.cookie)) return false;
      try { await requireSession(req, cfg, pool); return false; } catch (e) {
        if (!(e instanceof HttpError) || e.status !== 401) return false; // database trouble: just serve the page
      }
      redirect(res, `/auth/login?silent=1&next=${encodeURIComponent(safeNext(req.url))}`, [markerSetCookie(cfg, '1')]);
      return true;
    };
  }

  router.get('/auth/login', async (req, res) => {
    const next = safeNext(req.query?.get('next'));
    const silent = req.query?.get('silent') === '1';
    if (silent) {
      // Never an error page: anything in the way (signed out here on purpose, rate limit, Keycloak down) → back to the page.
      const out = readMarker(cfg, req.headers.cookie) === 'out';
      const quiet = (): void => redirect(res, next, out ? [] : [markerSetCookie(cfg, '1')]);
      if (out || !oidc || !loginLimit.hit(clientKey(req))) { quiet(); return; }
      let b;
      try { b = await oidc.begin({ silent: true }); } catch { quiet(); return; }
      const login = sealPurpose('login', { state: b.state, verifier: b.verifier, nonce: b.nonce, next, silent: true, exp: Date.now() + 600_000 }, cfg.sessionKey);
      redirect(res, b.url, [cookieHeader(names.login, login, 600, names.secure), markerSetCookie(cfg, '1')]);
      return;
    }
    limited(loginLimit, req);
    if (!oidc) throw new HttpError(503, 'identity_unavailable');
    let b;
    try { b = await oidc.begin(); } catch { throw new HttpError(502, 'identity_unavailable'); }
    // mail=on: the "E-mail me" button. Signing in again (instant while the Keycloak session lasts) is how the server learns the
    // Keycloak id it needs to look the address up at send time; the session itself only knows sha256(sub).
    const mail = req.query?.get('mail') === 'on' && cfg.mail !== null;
    const login = sealPurpose('login', { state: b.state, verifier: b.verifier, nonce: b.nonce, next, exp: Date.now() + 600_000, ...(mail ? { mail: true } : {}) }, cfg.sessionKey);
    // A click on "Sign in" clears the marker, so signing out here no longer blocks silent sign-in afterwards.
    redirect(res, b.url, [cookieHeader(names.login, login, 600, names.secure), markerClearCookie(cfg)]);
  });

  router.get('/auth/callback', async (req, res) => {
    const l = unsealPurpose('login', parseCookies(req.headers.cookie)[names.login], verifyKeys(cfg)) as
      { state?: string; verifier?: string; nonce?: string; next?: string; silent?: boolean; exp?: number; mail?: boolean } | null;
    const silent = l?.silent === true;
    // A silent round trip never shows an error: back to the page, signed out, the marker stops another probe.
    const quiet = (): void => redirect(res, safeNext(l?.next), [clearCookieHeader(names.login, names.secure), markerSetCookie(cfg, '1')]);
    // login_required & co. after prompt=none (also when the login cookie was lost: a second tab, an expiry).
    if (isSilentError(req.query?.get('error')) && (silent || !l)) { quiet(); return; }
    try {
      await finishSignIn(req, res, l);
    } catch (e) {
      if (silent && e instanceof HttpError) { quiet(); return; }
      throw e;
    }
  });

  async function finishSignIn(req: Req, res: Res, l: { state?: string; verifier?: string; nonce?: string; next?: string; exp?: number; mail?: boolean } | null): Promise<void> {
    limited(callbackLimit, req);
    if (!oidc) throw new HttpError(503, 'identity_unavailable');
    const state = req.query?.get('state'), code = req.query?.get('code');
    if (!l || typeof l.exp !== 'number' || l.exp <= Date.now() || typeof l.state !== 'string' || !state || state !== l.state) throw new HttpError(400, 'bad_state');
    if (!code || req.query?.get('error')) throw new HttpError(400, 'sign_in_refused');
    let id;
    try { id = await oidc.finish(code, l.verifier ?? '', l.nonce ?? ''); } catch (e) {
      if (e instanceof OidcError) throw new HttpError(401, 'bad_token');
      throw new HttpError(502, 'identity_unavailable');
    }
    const roles = id.roles.filter((r) => (SIGN_IN as readonly string[]).includes(r)); // store and serve only the four known roles
    if (roles.length === 0) throw new HttpError(403, 'no_access');
    const uid = uidOf(id.sub);
    const epoch = await upsertAccount(pool, uid, roles);
    await onSignIn?.(uid, roles);
    if (l.mail === true && cfg.mail) await mailOn(pool, uid, id.sub, cfg.dataKey); // opt-in to e-mail alerts (see mail.ts)
    const s = newSession(uid, roles, epoch);
    redirect(res, safeNext(l.next), [cookieHeader(names.session, seal(s, cfg.sessionKey), SESSION_DAYS * 86400, names.secure), clearCookieHeader(names.login, names.secure)]);
  }

  router.post('/auth/logout', async (req, res) => {
    let signedIn = true;
    try {
      const s = await requireSession(req, cfg, pool);
      requireCsrf(req, s, cfg);
    } catch (e) {
      if (!(e instanceof HttpError) || e.status !== 401) throw e; // a stale cookie is simply cleared
      signedIn = false;
    }
    // The "out" marker: no silent sign-in for 12 hours after signing out here, until a click on "Sign in".
    res.setHeader('set-cookie', [clearCookieHeader(names.session, names.secure), markerSetCookie(cfg, 'out')]);
    sendJson(res, 200, { ok: true, endSessionUrl: signedIn && oidc ? await oidc.endSessionUrl() : null });
  });

  router.get('/api/me', async (req, res) => {
    const s = await requireSession(req, cfg, pool);
    requireRole(s, SIGN_IN);
    const mail = (await pool.query<{ mail_alerts: boolean }>('SELECT mail_alerts FROM accounts WHERE uid = $1', [s.uid])).rows[0]?.mail_alerts === true;
    sendJson(res, 200, { callsign: await getCallsign(pool, s.uid), roles: s.roles, csrf: s.csrf, mailAlerts: mail, mailAvailable: cfg.mail !== null });
  });

  /** E-mail alerts off (on goes through /auth/login?mail=on). Forgets the Keycloak id and every alert still waiting. */
  router.post('/api/me/mail', async (req, res) => {
    const s = await requireSession(req, cfg, pool);
    requireCsrf(req, s, cfg);
    requireRole(s, SIGN_IN);
    const body = await readJson(req, 256);
    if (body.on !== false) throw new HttpError(400, 'bad_body');
    await mailOff(pool, s.uid);
    sendJson(res, 200, { ok: true });
  });

  router.post('/api/me/callsign', async (req, res) => {
    const s = await requireSession(req, cfg, pool);
    requireCsrf(req, s, cfg);
    requireRole(s, SIGN_IN);
    const body = await readJson(req, 2048);
    if (!callsignValid(body.callsign, { allowReserved: s.roles.includes('admin') })) throw new HttpError(400, 'callsign_invalid');
    // a seat in a game that is still going: the callsign is the name the table sees, so it cannot change mid-game (checked atomically)
    const set = await setCallsign(pool, s.uid, body.callsign, { lockedWhileSeated: true });
    if (set === 'locked') throw new HttpError(409, 'callsign_locked_in_game');
    if (set === 'taken') throw new HttpError(409, 'callsign_taken');
    if (set !== 'ok') throw new HttpError(401, 'not_signed_in'); // no account row: fail closed
    sendJson(res, 200, { ok: true });
  });
}
