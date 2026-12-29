// End-to-end: every screen links back to Rat Pack, says which rung this is and what comes next, and the sign-in screen names the account.
import { test, expect } from '@playwright/test';
import type { Page } from '@playwright/test';
import { randomBytes } from 'node:crypto';
import { testDb } from '../server/pg.ts';
import { loadConfig } from '../../src/server/config.ts';
import { start } from '../../src/server/main.ts';

let origin = '';
let stop: (() => Promise<void>) | null = null;

test.beforeAll(async () => {
  const db = await testDb();
  const port = 20_000 + Math.floor(Math.random() * 20_000);
  origin = `http://127.0.0.1:${port}`;
  const app = await start(loadConfig({ NODE_ENV: 'test', PORT: String(port), BLACKOUT_PUBLIC_ORIGIN: origin, DATABASE_URL: db.url, BLACKOUT_SESSION_KEY: randomBytes(32).toString('base64') }));
  stop = async () => { await app.close(); await db.drop(); };
});
test.afterAll(async () => { await stop?.(); });

const hub = async (page: Page): Promise<void> => {
  await expect(page.locator('header').getByTestId('hub-link')).toHaveAttribute('href', 'https://me.thexssrat.com');
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
};
const rung = async (page: Page): Promise<void> => {
  const note = page.getByTestId('ladder-note');
  await expect(note).toContainText('Step 2 of 4: Practise');
  await expect(note.getByRole('link', { name: 'Labs' })).toHaveAttribute('href', 'https://labs.thexssrat.com');
};

for (const [name, width, height] of [['phone', 390, 844], ['desktop', 1280, 900]] as const) {
  test(`the ladder on every screen (${name})`, async ({ browser }, info) => {
    const page = await (await browser.newContext({ viewport: { width, height } })).newPage();
    const shot = (n: string) => page.screenshot({ path: info.outputPath(`${n}.png`), fullPage: true });
    await page.goto(origin);
    await hub(page); await rung(page); await shot('sign-in');
    await expect(page.getByTestId('login-help')).toContainText('Sign in with your XSS Rat account');
    await page.goto(`${origin}/help`);
    await hub(page); await rung(page);
    await expect(page.getByTestId('login-help')).toBeVisible();
    await page.goto(`${origin}/auth/dev-login?callsign=Ladder${name}&roles=member`);
    await page.getByRole('heading', { name: 'Pick your first hero' }).waitFor();
    await hub(page);
    await page.getByRole('button', { name: /^Choose / }).first().click();
    await page.getByTestId('lobby-screen').waitFor();
    await hub(page); await rung(page); await shot('home');
    await page.goto(`${origin}/tutorial`);
    await hub(page); await rung(page);
    for (const p of ['/collection', '/decks', '/packs', '/join/nope']) { await page.goto(origin + p); await hub(page); }
    await page.context().close();
  });
}
