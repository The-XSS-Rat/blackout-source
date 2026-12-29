// OpenID Connect against Keycloak: authorisation code + PKCE S256, confidential client (A §5.1).
// The ID token is verified here: RS256 against the issuer's JWKS, iss, aud/azp, exp (60 s skew), iat, nonce, sub.
// Only `sub` and `realm_access.roles` are ever read. Access and refresh tokens are discarded.
import { createHash, createPublicKey, verify as verifySig } from 'node:crypto';
import type { Config } from '../config.ts';
import { randomToken } from './session.ts';

export interface Discovery { issuer: string; authorization_endpoint: string; token_endpoint: string; jwks_uri: string; end_session_endpoint?: string }
export interface Identity { sub: string; roles: string[] }
interface Jwk { kty?: string; kid?: string; n?: string; e?: string; use?: string; alg?: string }

export class OidcError extends Error {}

const SKEW_SEC = 60;
const sha256url = (s: string): string => createHash('sha256').update(s).digest('base64url');

export class Oidc {
  private disc: { at: number; value: Discovery } | null = null;
  private keys: { at: number; list: Jwk[] } | null = null;
  private cfg: NonNullable<Config['oidc']>;

  constructor(cfg: NonNullable<Config['oidc']>) { this.cfg = cfg; }

  private async http(url: string, init?: RequestInit): Promise<unknown> {
    const r = await fetch(url, { ...init, signal: AbortSignal.timeout(6000), redirect: 'error' });
    if (!r.ok) throw new OidcError(`identity provider answered ${r.status}`);
    return r.json();
  }

  async discovery(): Promise<Discovery> {
    if (this.disc && Date.now() - this.disc.at < 600_000) return this.disc.value;
    const d = (await this.http(`${this.cfg.issuer}/.well-known/openid-configuration`)) as Discovery;
    if (!d || d.issuer !== this.cfg.issuer) throw new OidcError('identity provider reports a different issuer');
    for (const k of ['authorization_endpoint', 'token_endpoint', 'jwks_uri'] as const) {
      if (typeof d[k] !== 'string' || new URL(d[k]).origin !== new URL(this.cfg.issuer).origin) throw new OidcError(`${k} is on another host`);
    }
    this.disc = { at: Date.now(), value: d };
    return d;
  }

  /** Where to send the browser, and what to remember (sealed in the login cookie) until it comes back.
   *  `silent`: prompt=none, so Keycloak answers at once (signed in there, or login_required) and never shows a page. */
  async begin(opts: { silent?: boolean } = {}): Promise<{ url: string; state: string; verifier: string; nonce: string }> {
    const d = await this.discovery();
    const state = randomToken(), verifier = randomToken(48), nonce = randomToken();
    const q = new URLSearchParams({
      client_id: this.cfg.clientId, response_type: 'code', scope: 'openid', redirect_uri: this.cfg.redirectUri,
      state, nonce, code_challenge: sha256url(verifier), code_challenge_method: 'S256',
    });
    if (opts.silent) q.set('prompt', 'none');
    return { url: `${d.authorization_endpoint}?${q}`, state, verifier, nonce };
  }

  private async jwks(force: boolean): Promise<Jwk[]> {
    if (!force && this.keys && Date.now() - this.keys.at < 600_000) return this.keys.list;
    if (force && this.keys && Date.now() - this.keys.at < 30_000) return this.keys.list; // at most one refetch per 30 s
    const d = await this.discovery();
    const j = (await this.http(d.jwks_uri)) as { keys?: Jwk[] };
    this.keys = { at: Date.now(), list: Array.isArray(j.keys) ? j.keys : [] };
    return this.keys.list;
  }

  async finish(code: string, verifier: string, nonce: string): Promise<Identity> {
    const d = await this.discovery();
    const body = new URLSearchParams({
      grant_type: 'authorization_code', code, redirect_uri: this.cfg.redirectUri, code_verifier: verifier,
      client_id: this.cfg.clientId,
    });
    if (this.cfg.clientSecret) body.set('client_secret', this.cfg.clientSecret);
    const tok = (await this.http(d.token_endpoint, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body })) as { id_token?: unknown };
    if (typeof tok.id_token !== 'string') throw new OidcError('no id token came back');
    return this.verifyIdToken(tok.id_token, nonce);
  }

  async verifyIdToken(jwt: string, nonce: string, now = Date.now()): Promise<Identity> {
    const parts = jwt.split('.');
    if (parts.length !== 3 || jwt.length > 16384) throw new OidcError('id token is malformed');
    let header: { alg?: string; kid?: unknown }, p: Record<string, unknown>;
    try {
      header = JSON.parse(Buffer.from(parts[0]!, 'base64url').toString('utf8'));
      p = JSON.parse(Buffer.from(parts[1]!, 'base64url').toString('utf8'));
    } catch { throw new OidcError('id token is malformed'); }
    if (header.alg !== 'RS256') throw new OidcError('id token is not RS256'); // never "none", never HMAC
    if (typeof header.kid !== 'string' || !header.kid) throw new OidcError('id token has no key id');
    const find = (l: Jwk[]) => l.find((k) => k.kid === header.kid && k.kty === 'RSA'
      && (k.use === undefined || k.use === 'sig') && (k.alg === undefined || k.alg === 'RS256'));
    const key = find(await this.jwks(false)) ?? find(await this.jwks(true));
    if (!key) throw new OidcError('id token key is unknown');
    let ok = false;
    try {
      ok = verifySig('RSA-SHA256', Buffer.from(`${parts[0]}.${parts[1]}`), createPublicKey({ key: key as never, format: 'jwk' }), Buffer.from(parts[2]!, 'base64url'));
    } catch { ok = false; }
    if (!ok) throw new OidcError('id token signature is wrong');
    const sec = Math.floor(now / 1000);
    if (p.iss !== this.cfg.issuer) throw new OidcError('id token issuer is wrong');
    const aud = Array.isArray(p.aud) ? p.aud : [p.aud];
    if (!aud.includes(this.cfg.clientId)) throw new OidcError('id token audience is wrong');
    if (p.azp !== undefined && p.azp !== this.cfg.clientId) throw new OidcError('id token azp is wrong');
    if (aud.length > 1 && p.azp !== this.cfg.clientId) throw new OidcError('id token with several audiences needs our azp');
    if (p.typ !== undefined && p.typ !== 'ID') throw new OidcError('id token typ is wrong');
    if (typeof p.nbf === 'number' && p.nbf - SKEW_SEC > sec) throw new OidcError('id token is not valid yet');
    if (typeof p.exp !== 'number' || p.exp + SKEW_SEC < sec) throw new OidcError('id token has expired');
    if (typeof p.iat === 'number' && p.iat - SKEW_SEC > sec) throw new OidcError('id token is from the future');
    if (typeof p.nonce !== 'string' || p.nonce !== nonce) throw new OidcError('id token nonce is wrong');
    if (typeof p.sub !== 'string' || !p.sub) throw new OidcError('id token has no subject');
    const ra = p.realm_access as { roles?: unknown } | undefined;
    const roles = ra && Array.isArray(ra.roles) ? ra.roles.filter((r): r is string => typeof r === 'string') : [];
    return { sub: p.sub, roles };
  }

  /** Where to send the browser to end the Keycloak session too, or null when the issuer has no such endpoint. */
  async endSessionUrl(): Promise<string | null> {
    try {
      const d = await this.discovery();
      if (!d.end_session_endpoint) return null;
      const origin = new URL(this.cfg.redirectUri).origin;
      return `${d.end_session_endpoint}?${new URLSearchParams({ client_id: this.cfg.clientId, post_logout_redirect_uri: `${origin}/` })}`;
    } catch { return null; }
  }
}
