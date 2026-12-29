// A local fake OpenID provider: discovery, JWKS and a token endpoint, signing with an RSA key generated at test start.
// No key is ever written to disk.
import { createHash, createSign, generateKeyPairSync } from 'node:crypto';
import { createServer } from 'node:http';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';

export interface CodeSpec {
  sub: string; roles?: string[]; nonce: string; challenge: string;
  email?: string; name?: string;
  aud?: string; iss?: string; expOffsetSec?: number; badSignature?: boolean; wrongKey?: boolean; alg?: string;
  /** null leaves the header kid out. */
  kid?: string | null;
  /** Payload `typ` claim. */
  typ?: string;
  /** A multi-valued aud. */
  audList?: string[];
  /** null leaves azp out. */
  azp?: string | null;
  nbfOffsetSec?: number;
  /** Extra roles claim value replacing realm_access.roles. */
  rawRoles?: string[];
}

const b64 = (b: Buffer | string): string => Buffer.from(b).toString('base64url');

export interface FakeIssuer {
  issuer: string; clientId: string; clientSecret: string;
  /** Registers an authorisation code the token endpoint will honour once, returning the id token it will hand out. */
  issueCode(spec: CodeSpec): string;
  close(): Promise<void>;
}

export async function startFakeIssuer(clientId = 'blackout', clientSecret = 'test-client-secret', jwkExtra: Record<string, unknown> = {}): Promise<FakeIssuer> {
  const keys = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const other = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const jwk = { ...keys.publicKey.export({ format: 'jwk' }), kid: 'k1', use: 'sig', alg: 'RS256', ...jwkExtra };
  const codes = new Map<string, CodeSpec>();
  let n = 0;
  let issuer = '';

  const sign = (spec: CodeSpec): string => {
    const now = Math.floor(Date.now() / 1000);
    const header = b64(JSON.stringify({ alg: spec.alg ?? 'RS256', ...(spec.kid === null ? {} : { kid: spec.kid ?? 'k1' }), typ: 'JWT' }));
    const payload = b64(JSON.stringify({
      iss: spec.iss ?? issuer, aud: spec.audList ?? spec.aud ?? clientId, ...(spec.azp === null ? {} : { azp: spec.azp ?? spec.aud ?? clientId }), sub: spec.sub, iat: now,
      ...(spec.typ ? { typ: spec.typ } : {}), ...(spec.nbfOffsetSec !== undefined ? { nbf: now + spec.nbfOffsetSec } : {}),
      exp: now + (spec.expOffsetSec ?? 300), nonce: spec.nonce, realm_access: { roles: spec.roles ?? ['free'] },
      ...(spec.email ? { email: spec.email } : {}), ...(spec.name ? { name: spec.name } : {}),
    }));
    const signer = createSign('RSA-SHA256').update(`${header}.${payload}`);
    let sig = signer.sign(spec.wrongKey ? other.privateKey : keys.privateKey);
    if (spec.badSignature) sig = Buffer.from(sig.map((x, i) => (i === 5 ? x ^ 1 : x)));
    return `${header}.${payload}.${b64(sig)}`;
  };

  const server: Server = createServer((req, res) => {
    const json = (status: number, body: unknown) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
    if (req.url === '/realms/labs/.well-known/openid-configuration') {
      return json(200, {
        issuer, authorization_endpoint: `${issuer}/protocol/openid-connect/auth`, token_endpoint: `${issuer}/protocol/openid-connect/token`,
        jwks_uri: `${issuer}/protocol/openid-connect/certs`, end_session_endpoint: `${issuer}/protocol/openid-connect/logout`,
      });
    }
    if (req.url === '/realms/labs/protocol/openid-connect/certs') return json(200, { keys: [jwk] });
    if (req.url === '/realms/labs/protocol/openid-connect/token' && req.method === 'POST') {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        const f = new URLSearchParams(Buffer.concat(chunks).toString('utf8'));
        const spec = codes.get(f.get('code') ?? '');
        if (!spec) return json(400, { error: 'invalid_grant' });
        codes.delete(f.get('code')!);
        if (f.get('client_id') !== clientId || f.get('client_secret') !== clientSecret) return json(401, { error: 'invalid_client' });
        const v = f.get('code_verifier') ?? '';
        if (createHash('sha256').update(v).digest('base64url') !== spec.challenge) return json(400, { error: 'invalid_grant', hint: 'pkce' });
        json(200, { id_token: sign(spec), access_token: 'discarded', refresh_token: 'discarded', token_type: 'Bearer' });
      });
      return;
    }
    json(404, { error: 'nope' });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  issuer = `http://127.0.0.1:${(server.address() as AddressInfo).port}/realms/labs`;
  return {
    issuer, clientId, clientSecret,
    issueCode(spec) { const c = `code${++n}`; codes.set(c, spec); return c; },
    close: () => new Promise((r) => { server.closeAllConnections(); server.close(() => r()); }),
  };
}
