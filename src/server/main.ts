import { createServer } from 'node:http';
import type { Server } from 'node:http';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import type { Pool } from 'pg';
import { loadConfig } from './config.ts';
import type { Config } from './config.ts';
import { createPool, migrate } from './db.ts';
import { HttpError, readJson, Router, sendJson } from './http.ts';
import { registerAuth } from './auth/routes.ts';
import { contentHash, registerGames } from './games.ts';
import type { GamesDeps } from './games.ts';
import { loadContent } from '../content/load.ts';
import { loadQuiz } from '../content/quiz.ts';
import { loadTutorial } from '../content/tutorial.ts';
import { registerTutorial } from './tutorial.ts';
import { registerProgress } from './progress.ts';
import { registerActions } from './actions.ts';
import { registerChat } from './chat.ts';
import { registerCollections, signInHook } from './collections.ts';
import { registerViews } from './viewRoutes.ts';
import { attachHub } from './hub.ts';
import { claudeDeps } from './claude.ts';
import { startScheduler, tick } from './scheduler.ts';
import { startOldGames } from './oldGames.ts';
import { registerLessons, startLessons } from './lessons.ts';
import { keycloakDirectory, smtpMailer, startMailer } from './mail.ts';

/** Content is read once at boot; its hash is stored per game. */
export function loadGamesDeps(dir = process.env.BLACKOUT_CONTENT_DIR ?? 'content'): GamesDeps {
  const content = loadContent(dir);
  return { content, contentHash: contentHash(dir), quiz: loadQuiz(dir), tutorial: existsSync(join(dir, 'tutorial.yaml')) ? loadTutorial(dir, content) : undefined };
}

export function buildRouter(pool: Pool, config?: Config, deps?: GamesDeps): Router {
  const router = new Router();
  if (config) {
    const d = deps ?? loadGamesDeps();
    registerAuth(router, config, pool, undefined, signInHook(pool, d));
    d.claude ??= claudeDeps(config.dataKey, config.anthropicKey);
    registerGames(router, config, pool, d);
    registerActions(router, config, pool, d);
    registerChat(router, config, pool);
    registerCollections(router, config, pool, d);
    registerTutorial(router, config, pool, d);
    if (d.tutorial) registerProgress(router, config, pool, d.tutorial);
    registerViews(router, config, pool);
    registerLessons(router, config, pool);
    if (process.env.NODE_ENV === 'test') { // test-only: lets the e2e suite run one scheduler tick with a fake clock
      router.post('/api/test/tick', async (req, res) => {
        const b = await readJson(req, 256);
        const now = b.now === undefined ? new Date() : new Date(b.now as string | number);
        if (Number.isNaN(now.getTime())) throw new HttpError(400, 'bad_body');
        sendJson(res, 200, { applied: await tick(pool, d, now) });
      });
    }
  }
  router.get('/healthz', async (_req, res) => sendJson(res, 200, { ok: true }));
  router.get('/readyz', async (_req, res) => {
    try {
      await pool.query('select 1');
      sendJson(res, 200, { ok: true });
    } catch {
      sendJson(res, 503, { error: 'not_ready' });
    }
  });
  return router;
}

export function createApp(pool: Pool, config?: Config, deps?: GamesDeps): Server {
  const router = buildRouter(pool, config, deps);
  const server = createServer((req, res) => { void router.handle(req, res); });
  // slowloris and idle-connection limits: a request must finish in 30 s, its headers in 15 s, an idle keep-alive is dropped after 5 s
  server.requestTimeout = 30_000;
  server.headersTimeout = 15_000;
  server.keepAliveTimeout = 5_000;
  if (config) attachHub(server, pool, config);
  return server;
}

export async function start(config: Config, deps?: GamesDeps): Promise<{ server: Server; pool: Pool; close(): Promise<void> }> {
  const pool = createPool(config.databaseUrl);
  await migrate(pool);
  const d = deps ?? loadGamesDeps();
  const server = createApp(pool, config, d);
  await new Promise<void>((resolve) => server.listen(config.port, resolve));
  const stopScheduler = startScheduler(pool, d); // every 5 s
  const stopOldGames = startOldGames(pool, d); // games an earlier card set left behind
  const stopLessons = startLessons(pool); // the player brain's lessons from people, rebuilt every few hours
  // E-mail alerts for async games, when the SMTP relay and the Keycloak directory client are configured
  const stopMailer = config.mail
    ? startMailer(pool, { mailer: smtpMailer(config.mail.smtp), directory: keycloakDirectory(config.mail.directory), dataKey: config.dataKey, publicOrigin: config.publicOrigin })
    : () => {};
  return {
    server, pool,
    async close() {
      stopScheduler();
      stopOldGames();
      stopLessons();
      stopMailer();
      await new Promise<void>((r) => server.close(() => r()));
      await pool.end();
    },
  };
}

async function main(): Promise<void> {
  const config = loadConfig(process.env);
  const app = await start(config);
  const stop = () => { void app.close().then(() => process.exit(0)); };
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
  console.log(`blackout server listening on :${config.port}`);
}

if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href || process.env.BLACKOUT_BUNDLED === '1') {
  main().catch((e) => { console.error(e instanceof Error ? e.message : 'fatal'); process.exit(1); });
}
