// Local play on this Mac: `npm run dev:local`. Development mode, http://localhost:8080, a fresh session key per start,
// database blackout_dev on the local test Postgres (created if missing, migrated on start). Sign in at
// /auth/dev-login?callsign=<name>&roles=coach,member . Nothing here touches a cluster or a real identity provider.
import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import pg from 'pg';

const host = process.env.PGHOST ?? '127.0.0.1';
const port = Number(process.env.PGPORT ?? 55432);
const user = process.env.PGUSER ?? 'blackout';
const password = process.env.PGPASSWORD ?? 'blackouttest';
const url = (db: string): string => `postgres://${encodeURIComponent(user)}:${encodeURIComponent(password)}@${host}:${port}/${db}`;

const admin = new pg.Client({ connectionString: url('postgres') });
await admin.connect();
const have = await admin.query('SELECT 1 FROM pg_database WHERE datname = $1', ['blackout_dev']);
if (have.rowCount === 0) await admin.query('CREATE DATABASE blackout_dev');
await admin.end();

const env = process.env as Record<string, string | undefined>;
env.NODE_ENV = 'development';
env.BLACKOUT_PUBLIC_ORIGIN = 'http://localhost:8080';
env.PORT = '8080';
env.DATABASE_URL = url('blackout_dev');
env.BLACKOUT_SESSION_KEY = randomBytes(32).toString('base64');
// A stable data key (kept in .dev-data-key, git-ignored) so a Claude key saved in the admin screen survives restarts.
if (!env.BLACKOUT_DATA_KEY) {
  if (!existsSync('.dev-data-key')) writeFileSync('.dev-data-key', randomBytes(32).toString('base64'), { mode: 0o600 });
  env.BLACKOUT_DATA_KEY = readFileSync('.dev-data-key', 'utf8').trim();
}
for (const n of ['BLACKOUT_OIDC_ISSUER', 'BLACKOUT_OIDC_CLIENT_ID', 'BLACKOUT_OIDC_CLIENT_SECRET']) delete env[n];

const { loadConfig } = await import('../src/server/config.ts');
const { start, loadGamesDeps } = await import('../src/server/main.ts');
const config = loadConfig(env);
const app = await start(config, loadGamesDeps());
const stop = (): void => { void app.close().then(() => process.exit(0)); };
process.on('SIGTERM', stop);
process.on('SIGINT', stop);
console.log('blackout (development) on http://localhost:8080 ; sign in at /auth/dev-login?callsign=YourName&roles=coach,member');
