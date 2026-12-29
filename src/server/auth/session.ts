// Sealed session cookie (A §1.4, §4.2). Stateless: base64url(JSON) "." HMAC-SHA256, with the purpose mixed into the key
// so a login cookie can never be replayed as a session cookie. The `epoch` is checked against accounts.session_epoch.
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import type { Pool } from 'pg';
import type { Config } from '../config.ts';
import { HttpError } from '../http.ts';
import type { Req } from '../http.ts';

export interface SessionData { uid: string; roles: string[]; rolesAt: number; epoch: number; csrf: string; exp: number } // rolesAt, exp: ms since epoch

export const SESSION_COOKIE = '__Host-bo_session';
export const LOGIN_COOKIE = '__Host-bo_login';

/** Cookie names and the Secure flag. Only NODE_ENV=development on a localhost origin (cfg.devLogin) drops __Host- and Secure,
 *  because Safari may refuse Secure cookies on plain http. Everywhere else: __Host-, Secure. */
export function cookieNames(cfg: Pick<Config, 'devLogin'>): { session: string; login: string; secure: boolean } {
  return cfg.devLogin ? { session: 'bo_session', login: 'bo_login', secure: false } : { session: SESSION_COOKIE, login: LOGIN_COOKIE, secure: true };
}

/** Keys to verify with, current first, then the previous one while a rotation is in progress. Sealing always uses cfg.sessionKey. */
export const verifyKeys = (cfg: Pick<Config, 'sessionKey' | 'sessionKeyPrevious'>): Buffer[] =>
  cfg.sessionKeyPrevious ? [cfg.sessionKey, cfg.sessionKeyPrevious] : [cfg.sessionKey];
export const SESSION_DAYS = 30;
export const ROLES_TRUST_MS = 12 * 3600_000;

export const SIGN_IN = ['free', 'member', 'coach', 'admin'] as const;

const b64 = (b: Buffer | string): string => Buffer.from(b).toString('base64url');

function mac(key: Buffer, purpose: string, body: string): Buffer {
  const sub = createHmac('sha256', key).update('blackout-cookie\n' + purpose).digest();
  return createHmac('sha256', sub).update(body).digest();
}

export function sealPurpose(purpose: string, value: object, key: Buffer): string {
  const body = b64(JSON.stringify(value));
  return `${body}.${b64(mac(key, purpose, body))}`;
}

/** The parsed JSON of a sealed value, or null when forged, for another purpose or malformed. Expiry is the caller's check. */
export function unsealPurpose(purpose: string, v: string | undefined, keys: Buffer | readonly Buffer[]): unknown {
  if (!v || v.length > 4096) return null;
  const dot = v.indexOf('.');
  if (dot < 1 || dot !== v.lastIndexOf('.')) return null;
  const body = v.slice(0, dot);
  const tag = v.slice(dot + 1);
  if (!/^[A-Za-z0-9_-]{43}$/.test(tag)) return null; // exactly a SHA-256 MAC in base64url, no padding
  const given = Buffer.from(tag, 'base64url');
  if (given.toString('base64url') !== tag) return null; // canonical encoding only (the last character has spare bits)
  let ok = false;
  for (const key of Array.isArray(keys) ? keys : [keys as Buffer]) {
    if (timingSafeEqual(given, mac(key, purpose, body))) ok = true; // no early exit: both keys are always tried
  }
  if (!ok) return null;
  try { return JSON.parse(Buffer.from(body, 'base64url').toString('utf8')); } catch { return null; }
}

export function seal(data: SessionData, key: Buffer): string { return sealPurpose('session', data, key); }

export function unseal(v: string, key: Buffer | readonly Buffer[], now = Date.now()): SessionData | null {
  const d = unsealPurpose('session', v, key) as Partial<SessionData> | null;
  if (!d || typeof d !== 'object') return null;
  if (typeof d.uid !== 'string' || !Array.isArray(d.roles) || !d.roles.every((r) => typeof r === 'string')
    || typeof d.rolesAt !== 'number' || !Number.isInteger(d.epoch) || typeof d.csrf !== 'string'
    || typeof d.exp !== 'number' || d.exp <= now) return null;
  return d as SessionData;
}

export function parseCookies(header: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!header || header.length > 8192) return out;
  for (const part of header.split(';')) {
    const i = part.indexOf('=');
    if (i < 1) continue;
    const k = part.slice(0, i).trim();
    if (!(k in out)) out[k] = part.slice(i + 1).trim();
  }
  return out;
}

/** __Host- cookies: Secure, Path=/, no Domain. */
export function cookieHeader(name: string, value: string, maxAgeSeconds: number, secure = true): string {
  return `${name}=${value}; Path=/; HttpOnly; SameSite=Lax;${secure ? ' Secure;' : ''} Max-Age=${maxAgeSeconds}`;
}
export const clearCookieHeader = (name: string, secure = true): string => cookieHeader(name, '', 0, secure);

export const randomToken = (bytes = 24): string => randomBytes(bytes).toString('base64url');

export function newSession(uid: string, roles: string[], epoch: number, now = Date.now()): SessionData {
  return { uid, roles, rolesAt: now, epoch, csrf: randomToken(), exp: now + SESSION_DAYS * 86400_000 };
}

export async function requireSession(req: Req, cfg: Config, pool: Pool): Promise<SessionData> {
  const raw = parseCookies(req.headers.cookie)[cookieNames(cfg).session];
  const s = raw ? unseal(raw, verifyKeys(cfg)) : null;
  if (!s) throw new HttpError(401, 'not_signed_in');
  const r = await pool.query<{ session_epoch: number }>('SELECT session_epoch FROM accounts WHERE uid = $1', [s.uid]);
  if (r.rows.length === 0 || r.rows[0]!.session_epoch !== s.epoch) throw new HttpError(401, 'not_signed_in');
  return s;
}

function safeEqual(a: string, b: string): boolean {
  const x = Buffer.from(a), y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

/** Everything that changes state: exact Origin, the session's CSRF token, JSON content type. GET and HEAD pass. */
export function requireCsrf(req: Req, s: SessionData, cfg: Config): void {
  if (req.method === 'GET' || req.method === 'HEAD') return;
  if (req.headers.origin !== cfg.publicOrigin) throw new HttpError(403, 'bad_origin');
  const h = req.headers['x-csrf-token'] ?? req.headers['x-csrf'];
  if (typeof h !== 'string' || !safeEqual(h, s.csrf)) throw new HttpError(403, 'bad_csrf');
  if (!/^application\/json\s*(;|$)/i.test(req.headers['content-type'] ?? '')) throw new HttpError(415, 'bad_content_type');
}

/** Every check lists the roles it accepts; there is no "at least member". */
export function requireRole(s: SessionData, accepted: readonly string[]): void {
  if (!s.roles.some((r) => accepted.includes(r))) throw new HttpError(403, 'forbidden');
}

/** Routes that depend on a realm role: the roles in the cookie are trusted for 12 hours (A §1.4). */
export function requireFreshRoles(s: SessionData, now = Date.now()): void {
  if (now - s.rolesAt > ROLES_TRUST_MS) throw new HttpError(401, 'reauth_required');
}
