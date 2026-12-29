import { hkdfSync } from 'node:crypto';
export interface Config {
  port: number;
  publicOrigin: string;
  databaseUrl: string;
  sessionKey: Buffer;
  /** Optional BLACKOUT_SESSION_KEY_PREVIOUS: still accepted for verifying cookies while the key is rotated; never used to seal. */
  sessionKeyPrevious: Buffer | null;
  /** Seals secrets stored in the database (the Claude API key): BLACKOUT_DATA_KEY, else derived from the session key. */
  dataKey: Buffer;
  /** ANTHROPIC_API_KEY from the environment: the Claude key used when an admin has not saved one. */
  anthropicKey: string | null;
  /** null only in development (sign-in through Keycloak is then unavailable). */
  oidc: { issuer: string; clientId: string; clientSecret: string | null; redirectUri: string } | null;
  /** /auth/dev-login exists only when NODE_ENV is development or test and the public origin is localhost or 127.0.0.1. */
  devLogin: boolean;
  /** E-mail alerts for async games (all optional; off unless every part is set). SMTP: BLACKOUT_SMTP_HOST, _PORT (2525),
   *  _USER, _PASSWORD, BLACKOUT_MAIL_FROM. The address is looked up in Keycloak at send time with a separate confidential
   *  client that has a service account (BLACKOUT_KC_ADMIN_CLIENT_ID, _SECRET); no address is ever stored. */
  mail: MailConfig | null;
  /** BLACKOUT_PROGRESS_TOKEN: the bearer Rat Pack presents to GET /api/internal/progress. Missing: the feed is off. */
  progressToken?: string | null;
}

export interface MailConfig {
  smtp: { host: string; port: number; user: string | null; password: string | null; from: string };
  /** Keycloak's admin API: base like https://kc.example/admin/realms/labs, token endpoint from the issuer's discovery. */
  directory: { issuer: string; adminBase: string; clientId: string; clientSecret: string };
}

/** null when any part is missing: the feature is then off and the opt-in is not offered. */
export function loadMailConfig(env: NodeJS.ProcessEnv, issuer: string | null): MailConfig | null {
  const host = env.BLACKOUT_SMTP_HOST, from = env.BLACKOUT_MAIL_FROM;
  const clientId = env.BLACKOUT_KC_ADMIN_CLIENT_ID, clientSecret = env.BLACKOUT_KC_ADMIN_CLIENT_SECRET;
  if (!host || !from || !clientId || !clientSecret || !issuer) return null;
  if (!/^[A-Za-z0-9.-]{1,253}$/.test(host)) throw new Error('config: BLACKOUT_SMTP_HOST invalid');
  if (!/^[^\s<>@,;:"]+@[A-Za-z0-9.-]+$/.test(from)) throw new Error('config: BLACKOUT_MAIL_FROM invalid');
  const port = Number(env.BLACKOUT_SMTP_PORT ?? '2525');
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('config: BLACKOUT_SMTP_PORT invalid');
  const m = /^(https?:\/\/[^/]+)\/realms\/([A-Za-z0-9_-]+)$/.exec(issuer);
  if (!m) throw new Error('config: BLACKOUT_OIDC_ISSUER is not a Keycloak realm URL');
  return {
    smtp: { host, port, user: env.BLACKOUT_SMTP_USER || null, password: env.BLACKOUT_SMTP_PASSWORD || null, from },
    directory: { issuer, adminBase: `${m[1]}/admin/realms/${m[2]}`, clientId, clientSecret },
  };
}

function need(env: NodeJS.ProcessEnv, name: string): string {
  const v = env[name];
  if (v === undefined || v === '') throw new Error(`config: ${name} missing`);
  return v;
}

export function loadConfig(env: NodeJS.ProcessEnv): Config {
  const portRaw = env.PORT ?? '8080';
  const port = Number(portRaw);
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('config: PORT invalid');
  const publicOrigin = need(env, 'BLACKOUT_PUBLIC_ORIGIN').replace(/\/+$/, '');
  const databaseUrl = need(env, 'DATABASE_URL');
  const keyRaw = need(env, 'BLACKOUT_SESSION_KEY');
  const sessionKey = Buffer.from(keyRaw, 'base64');
  if (sessionKey.length < 32) throw new Error('config: BLACKOUT_SESSION_KEY too short');
  let sessionKeyPrevious: Buffer | null = null;
  const prevRaw = env.BLACKOUT_SESSION_KEY_PREVIOUS;
  if (prevRaw !== undefined && prevRaw !== '') {
    if (!/^[A-Za-z0-9+/]+={0,2}$/.test(prevRaw)) throw new Error('config: BLACKOUT_SESSION_KEY_PREVIOUS invalid');
    sessionKeyPrevious = Buffer.from(prevRaw, 'base64');
    if (sessionKeyPrevious.length < 32) throw new Error('config: BLACKOUT_SESSION_KEY_PREVIOUS too short');
  }
  let dataKey: Buffer;
  const dataRaw = env.BLACKOUT_DATA_KEY;
  if (dataRaw !== undefined && dataRaw !== '') {
    dataKey = Buffer.from(dataRaw, 'base64');
    if (dataKey.length < 32) throw new Error('config: BLACKOUT_DATA_KEY too short');
    dataKey = dataKey.subarray(0, 32);
  } else {
    dataKey = Buffer.from(hkdfSync('sha256', sessionKey, 'blackout', 'data-key', 32));
  }
  const anthropicKey = env.ANTHROPIC_API_KEY ? env.ANTHROPIC_API_KEY : null;
  const progressToken = env.BLACKOUT_PROGRESS_TOKEN || null;
  if (progressToken !== null && !/^\S{32,}$/.test(progressToken)) throw new Error('config: BLACKOUT_PROGRESS_TOKEN too short');
  const dev = env.NODE_ENV === 'development' || env.NODE_ENV === 'test'; // test = the end-to-end run (same localhost guard)
  let host = '';
  try { host = new URL(publicOrigin).hostname; } catch { throw new Error('config: BLACKOUT_PUBLIC_ORIGIN invalid'); }
  const devLogin = dev && (host === 'localhost' || host === '127.0.0.1');
  const oidcVars = ['BLACKOUT_OIDC_ISSUER', 'BLACKOUT_OIDC_CLIENT_ID'];
  const oidcAbsent = oidcVars.every((n) => env[n] === undefined || env[n] === '');
  if (dev && oidcAbsent) {
    return { port, publicOrigin, databaseUrl, sessionKey, sessionKeyPrevious, dataKey, anthropicKey, oidc: null, devLogin, mail: null, progressToken };
  }
  const issuer = need(env, 'BLACKOUT_OIDC_ISSUER');
  const clientId = need(env, 'BLACKOUT_OIDC_CLIENT_ID');
  // Optional: a public client (PKCE S256) has no secret; a confidential one sets it.
  const clientSecret = env.BLACKOUT_OIDC_CLIENT_SECRET ? env.BLACKOUT_OIDC_CLIENT_SECRET : null;
  return {
    port,
    publicOrigin,
    databaseUrl,
    sessionKey,
    sessionKeyPrevious,
    dataKey,
    anthropicKey,
    oidc: { issuer, clientId, clientSecret, redirectUri: env.BLACKOUT_OIDC_REDIRECT_URI ?? `${publicOrigin}/auth/callback` },
    devLogin,
    mail: loadMailConfig(env, issuer),
    progressToken,
  };
}
