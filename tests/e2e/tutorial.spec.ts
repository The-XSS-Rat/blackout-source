// End-to-end: a new player opens the New players guide from the home screen, starts lesson 1 and the coach steps advance
// as they play (phone-sized screen, as most new players will be on one).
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

test('a new player opens the guide, starts lesson 1, and the coach follows their moves', async ({ browser }) => {
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const page = await ctx.newPage();
  try {
    await page.goto(`${origin}/auth/dev-login?callsign=Rookie&roles=member`);
    // a brand-new account picks its first hero, then lands on home
    await page.getByRole('heading', { name: 'Pick your first hero' }).waitFor();
    await page.getByRole('button', { name: /^Choose / }).first().click();
    // home: the guide button is there and highlighted for a player with no finished games
    const button = page.getByTestId('guide-button');
    await expect(button).toBeVisible();
    await expect(button).toHaveClass(/new/);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    await button.click();
    await expect(page.getByTestId('tutorial-screen')).toBeVisible();
    await expect(page.getByTestId('lesson')).toHaveCount(5);
    await page.getByTestId('lesson-start-1').click();

    // step 1: start the turn
    await expect(page).toHaveURL(/\/play\//);
    const coach = page.getByTestId('coach-text');
    await expect(page.getByTestId('coach')).toContainText('Lesson 1');
    await expect(coach).toContainText('Start turn');
    await expect(page.getByTestId('start-turn')).toHaveClass(/coach-hl/);
    await page.getByTestId('start-turn').click();

    // step 2: pick a fix card (a tap, no event)
    await expect(coach).toContainText('Fix card');
    const fixCard = page.locator('[data-testid="hand"] .card.k-fix[role=button]:not(.dim)').first();
    await expect(fixCard).toHaveClass(/coach-hl/);
    await fixCard.click();

    // step 3: pick a target; the step advances when the fix is queued (the server's fixQueued event)
    await expect(coach).toContainText('glowing site');
    await page.getByTestId('asset-pick').first().click();
    await expect(coach).toContainText('Queued');
    await expect(page.getByTestId('queued').first()).toBeVisible();

    // step 4 -> 5: end the turn, the bot GM plays, the fix resolves, and the coach explains the result
    await expect(page.getByTestId('end-turn')).toHaveClass(/coach-hl/);
    await page.getByTestId('end-turn').click();
    await expect(coach).toContainText(/FIXED|NO FIX/, { timeout: 60_000 });
    await expect(page.getByTestId('coach-ack')).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    await page.getByTestId('coach-ack').click();
    await expect(coach).toContainText(/ONLINE|online/);

    // skip a step, then leave the guide: the lesson stays in progress on the list
    await page.getByTestId('coach-skip').click();
    await expect(page.getByTestId('coach')).toBeVisible();
    await page.getByTestId('coach-exit').click();
    await expect(page.getByTestId('tutorial-screen')).toBeVisible();
    await expect(page.getByTestId('lesson-resume')).toHaveCount(1);
  } finally {
    await ctx.close();
  }
});
