// End-to-end: collection, deck builder, packs (admin gift, opening reveal, buying with points) and decks in games.
import { test, expect } from '@playwright/test';
import type { Browser, BrowserContext, Page } from '@playwright/test';
import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { createServer } from 'node:net';
import { mkdirSync } from 'node:fs';
import { testDb } from '../server/pg.ts';

const SHOTS = 'docs/screens';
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

/** Picks the option of a deck select whose text contains `name` (selectOption does not take a pattern). */
async function pickDeck(page: Page, testid: string, name: string): Promise<void> {
  const value = await page.getByTestId(testid).locator('option', { hasText: name }).getAttribute('value');
  await page.getByTestId(testid).selectOption(value!);
}

async function signIn(browser: Browser, callsign: string, roles: string): Promise<{ ctx: BrowserContext; page: Page }> {
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 1000 } });
  const page = await ctx.newPage();
  await page.goto(`${origin}/auth/dev-login?callsign=${callsign}&roles=${roles}`);
  // a new non-admin account first picks a hero (design §21.4)
  if (!roles.includes('admin')) { await expect(page.getByTestId('hero-pick-screen')).toBeVisible(); await page.getByTestId('hero-picker').locator('button.primary').first().click(); }
  await expect(page.getByTestId('lobby-screen')).toBeVisible();
  return { ctx, page };
}

/** Builds a legal deck from the starter deck of the first hero and saves it under a name. */
async function makeDeck(page: Page, name: string, side: 'player' | 'gm' = 'player'): Promise<void> {
  await page.getByTestId('nav-decks').click();
  await page.getByTestId(`deck-new-${side}`).click();
  await expect(page.getByTestId('deck-editor')).toBeVisible();
  await page.getByTestId('deck-name-input').fill(name);
  await page.getByTestId('deck-from-starter').click();
  await expect(page.getByTestId('deck-legal')).toBeVisible();
  await page.getByTestId('deck-save').click();
  await expect(page.getByTestId('deck-editor')).toHaveCount(0);
  await expect(page.locator('[data-testid="deck-row"]', { hasText: name })).toContainText('Legal');
}

test('a member browses the collection and builds, drafts and deletes decks', async ({ browser }) => {
  mkdirSync(SHOTS, { recursive: true });
  const { ctx, page } = await signIn(browser, 'Rookie', 'member');
  await expect(page.getByTestId('points-badge')).toContainText('0');
  // the collection shows the starter cards with counts, and filters by rarity and colour
  await page.getByTestId('nav-collection').click();
  await expect(page.getByTestId('collection-screen')).toBeVisible();
  const cards = page.getByTestId('coll-card');
  await expect(cards.first()).toBeVisible();
  expect(await cards.count()).toBeGreaterThanOrEqual(15);
  await expect(page.getByTestId('copies').first()).toHaveText(/^×\d$/);
  await expect(page.getByTestId('coll-side')).toHaveCount(0); // a member has no Game Master side
  const all = await page.getByTestId('coll-card').count();
  await page.getByTestId('coll-rarity-ultra').click();
  await expect(page.getByTestId('coll-card')).not.toHaveCount(all); // a starter collection holds no ultra
  expect(await page.getByTestId('coll-card').count()).toBeLessThan(all);
  await page.getByTestId('coll-rarity-normal').click();
  const normal = await page.getByTestId('coll-card').count();
  expect(normal).toBeGreaterThanOrEqual(15);
  await page.getByTestId('coll-colour-web').click();
  const web = await page.getByTestId('coll-card').count();
  expect(web).toBeLessThan(normal);
  await page.screenshot({ path: `${SHOTS}/collection.png` });

  // decks: the starter deck is read-only; a copy of it saves as a legal deck
  await page.getByTestId('nav-decks').click();
  await expect(page.getByTestId('deck-starter')).toBeVisible();
  await expect(page.getByTestId('deck-edit')).toHaveCount(0);
  await makeDeck(page, 'E2E Rush');
  await page.screenshot({ path: `${SHOTS}/decks.png` });

  // a second deck: the UI respects copy limits, goes to a draft below 30 cards and shows what is wrong
  await page.getByTestId('deck-new-player').click();
  await page.getByTestId('deck-name-input').fill('E2E Draft');
  await page.getByTestId('deck-from-starter').click();
  await expect(page.getByTestId('deck-count')).toHaveText(/^\d+ \/ 30–40 cards$/);
  const full = page.locator('[data-testid="pool-item"]', { has: page.locator('[data-testid="pool-num"]', { hasText: /^3\/3$/ }) }).first();
  if (await full.count() > 0) await expect(full.getByTestId('pool-add')).toBeDisabled();
  for (let i = 0; i < 12; i++) await page.getByTestId('deck-card-remove').first().click();
  await expect(page.getByTestId('deck-count')).toHaveClass(/bad/);
  await expect(page.getByTestId('deck-problems')).toContainText('30 to 40');
  await page.getByTestId('deck-save').click();
  const draft = page.locator('[data-testid="deck-row"]', { hasText: 'E2E Draft' });
  await expect(draft).toContainText('Draft');
  await expect(draft.getByTestId('deck-errors')).toContainText('30 to 40');
  page.once('dialog', (d) => { void d.accept(); });
  await draft.getByTestId('deck-delete').click();
  await expect(page.locator('[data-testid="deck-row"]', { hasText: 'E2E Draft' })).toHaveCount(0);

  // the welcome packs: points are at 0, so buying is off; an unopened welcome pack opens with five cards
  await page.getByTestId('nav-packs').click();
  await expect(page.getByTestId('buy-player')).toBeDisabled();
  await expect(page.getByTestId('balance-player')).toHaveText('0 points');
  await expect(page.getByTestId('buy-gm')).toHaveCount(0);
  await page.getByTestId('pack-open').first().click();
  await expect(page.getByTestId('reveal-card')).toHaveCount(5);
  await page.getByTestId('reveal-done').click();
  await expect(page.getByTestId('pack-reveal')).toHaveCount(0);
  await expect(page.getByTestId('opened-pack')).toHaveCount(1);
  await ctx.close();
});

test('an admin gifts a pack, opens it, gifts points and buys a pack with them', async ({ browser }) => {
  const { ctx, page } = await signIn(browser, 'Gifter', 'admin');
  await page.getByTestId('nav-collection').click();
  await expect(page.getByTestId('owns-all')).toBeVisible();
  await expect(page.getByTestId('coll-side')).toBeVisible();
  await page.getByTestId('nav-packs').click();
  await expect(page.getByTestId('gift-form')).toBeVisible();
  await expect(page.getByTestId('no-packs')).toBeVisible(); // an admin gets no welcome gift
  await expect(page.getByTestId('buy-player')).toBeDisabled();

  await page.getByTestId('gift-target').fill('Gifter');
  await page.getByTestId('gift-amount').fill('1');
  await page.getByTestId('gift-note').fill('e2e test gift');
  await page.getByTestId('gift-send').click();
  await expect(page.getByTestId('toast').filter({ hasText: 'Gift sent' }).first()).toBeVisible();
  await expect(page.getByTestId('pack-row')).toHaveCount(1);

  await page.getByTestId('pack-open').click();
  const faces = page.getByTestId('reveal-card');
  await expect(faces).toHaveCount(5);
  await expect(page.locator('[data-testid="reveal-card"].revealed')).toHaveCount(5, { timeout: 20_000 }); // they flip in one by one
  await expect(page.getByTestId('reveal-status')).toContainText('All 5 cards revealed');
  await expect(page.locator('[data-testid="reveal-card"][data-rarity="rare"], [data-testid="reveal-card"][data-rarity="ultra"]').first()).toBeVisible(); // a single pack always holds a rare slot
  await expect(page.getByTestId('rarity-tag').first()).toBeVisible();
  await page.screenshot({ path: `${SHOTS}/pack-opening.png` });
  await page.getByTestId('reveal-done').click();
  await expect(page.getByTestId('pack-row')).toHaveCount(0);
  await expect(page.getByTestId('opened-pack')).toHaveCount(1);
  await page.getByTestId('opened-pack').locator('summary').click();
  await expect(page.getByTestId('opened-card')).toHaveCount(5);

  // points: a gift of 1,500 enables the buy button; buying costs 1,000 and shows in the ledger
  await page.getByTestId('gift-kind-points').click();
  await page.getByTestId('gift-target').fill('Gifter');
  await page.getByTestId('gift-amount').fill('1500');
  await page.getByTestId('gift-note').fill('e2e points');
  await page.getByTestId('gift-send').click();
  await expect(page.getByTestId('balance-player')).toHaveText('1,500 points');
  await expect(page.getByTestId('points-player')).toHaveText('1,500');
  await expect(page.getByTestId('buy-player')).toBeEnabled();
  await page.getByTestId('buy-player').click();
  await expect(page.getByTestId('balance-player')).toHaveText('500 points');
  await expect(page.getByTestId('buy-player')).toBeDisabled();
  await expect(page.getByTestId('pack-row')).toHaveCount(1);
  await expect(page.getByTestId('ledger-row').first()).toContainText('Bought a pack');
  await expect(page.getByTestId('ledger-delta').first()).toHaveText('−1,000');
  await expect(page.getByTestId('points-player')).toHaveText('500');
  await ctx.close();
});

test('a coach plays with their own deck and a member joins with theirs', async ({ browser }) => {
  const coach = await signIn(browser, 'Warden2', 'coach,member');
  const cp = coach.page;
  await expect(cp.getByTestId('points-gm')).toBeVisible(); // coaches have a Game Master balance too
  await makeDeck(cp, 'Coach Deck');
  await cp.getByTestId('nav-games').click();
  await cp.getByTestId('home-new').click();
  await cp.getByTestId('mode-play').click();
  await expect(cp.getByTestId('ng-deck').locator('option')).toHaveCount(2); // the starter deck and Coach Deck
  await pickDeck(cp, 'ng-deck', 'Coach Deck');
  const reqs: string[] = [];
  cp.on('request', (r) => { if (r.url().endsWith('/api/games') && r.method() === 'POST') reqs.push(r.postData() ?? ''); });
  await cp.getByTestId('ng-create').click();
  await expect(cp).toHaveURL(/\/play\/[0-9a-f-]{36}$/);
  expect(reqs[0]).toContain('"deckId"');
  expect(reqs[0]).not.toContain('"hero"');

  // host a game, invite, and a member joins with the deck they built
  await cp.goto(origin + '/');
  await cp.getByTestId('home-new').click();
  await cp.getByTestId('mode-host').click();
  await cp.getByTestId('ng-more-toggle').click();
  await expect(cp.getByTestId('ng-gm-deck')).toHaveCount(0); // open games default to "GM uses the starter deck"
  await cp.getByTestId('ng-gm-starter-false').click();
  await expect(cp.getByTestId('ng-gm-deck')).toBeVisible();
  await cp.getByTestId('ng-create').click();
  await expect(cp).toHaveURL(/\/play\/[0-9a-f-]{36}$/);
  await cp.getByTestId('invite-open').click();
  await cp.getByTestId('invite-create').click();
  const inviteUrl = await cp.getByTestId('invite-url').inputValue();

  const m = await signIn(browser, 'Rookie2', 'member');
  await makeDeck(m.page, 'Join Deck');
  await m.page.goto(inviteUrl);
  await expect(m.page.getByTestId('join-info')).toContainText('Warden2');
  await expect(m.page.getByTestId('join-button')).toBeDisabled();
  await pickDeck(m.page, 'join-deck', 'Join Deck');
  await expect(m.page.getByTestId('join-button')).toContainText('Join with Join Deck');
  await m.page.getByTestId('join-button').click();
  await expect(m.page).toHaveURL(/\/play\//);
  await expect(m.page.getByTestId('lobby')).toBeVisible();
  await m.ctx.close();
  await coach.ctx.close();
});
