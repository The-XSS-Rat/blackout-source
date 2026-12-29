// End-to-end: /help works signed out (sections, the lessons button), shows no Claude section, and the sign-in screen links to it.
import { test, expect } from '@playwright/test';
import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { createServer } from 'node:net';
import { testDb } from '../server/pg.ts';

let server: ChildProcess | null = null;
let origin = '';
let drop: (() => Promise<void>) | null = null;

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = createServer();
    s.on('error', reject);
    s.listen(0, '127.0.0.1', () => { const p = (s.address() as { port: number }).port; s.close(() => resolve(p)); });
  });
}

test.beforeAll(async () => {
  const db = await testDb();
  drop = db.drop;
  const port = await freePort();
  origin = `http://127.0.0.1:${port}`;
  server = spawn('node', ['src/server/main.ts'], {
    env: { ...process.env, NODE_ENV: 'test', PORT: String(port), BLACKOUT_PUBLIC_ORIGIN: origin, DATABASE_URL: db.url, BLACKOUT_SESSION_KEY: randomBytes(32).toString('base64') },
    stdio: ['ignore', 'inherit', 'inherit'],
  });
  for (let i = 0; i < 100; i++) {
    try { if ((await fetch(`${origin}/healthz`)).ok) return; } catch { /* not up yet */ }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error('server did not start');
});

test.afterAll(async () => {
  if (server) { server.kill('SIGTERM'); await new Promise((r) => { server!.once('exit', r); setTimeout(r, 3000); }); }
  if (drop) await drop();
});

test('the help page is public: sections show, no Claude section, the lessons button is there', async ({ page }) => {
  await page.goto(`${origin}/help`);
  for (const id of ['first-game', 'board', 'cards', 'round', 'collection', 'host']) await expect(page.getByTestId(`help-${id}`)).toBeVisible();
  await expect(page.getByTestId('help-claude')).toHaveCount(0);
  await expect(page.getByRole('link', { name: 'Play the lessons' })).toHaveAttribute('href', '/tutorial');
  await expect(page).toHaveURL(`${origin}/help`);
  // the sign-in screen links here
  await page.goto(origin);
  await page.getByTestId('how-to-play').click();
  await expect(page.getByTestId('help')).toBeVisible();
});
