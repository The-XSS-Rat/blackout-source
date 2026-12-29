// End-to-end smoke test: a coach runs a three-player game in real browsers, from invite link to the end screen.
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
let dbPool: { query: (sql: string, args?: unknown[]) => Promise<{ rows: Array<Record<string, any>> }> } | null = null;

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
  dbPool = db.pool;
  const port = await freePort();
  origin = `http://127.0.0.1:${port}`;
  server = spawn('node', ['src/server/main.ts'], {
    env: {
      ...process.env, NODE_ENV: 'test', PORT: String(port), BLACKOUT_PUBLIC_ORIGIN: origin, DATABASE_URL: db.url,
      BLACKOUT_SESSION_KEY: randomBytes(32).toString('base64'),
    },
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

async function signIn(browser: Browser, callsign: string, roles: string, viewport = { width: 1280, height: 1000 }): Promise<{ ctx: BrowserContext; page: Page }> {
  const ctx = await browser.newContext({ viewport });
  const page = await ctx.newPage();
  page.on('response', (r) => { if (r.status() >= 400 && !r.url().includes('/api/me')) console.log(`${callsign}: ${r.status()} ${r.request().method()} ${r.url().replace(origin, '')}`); });
  await page.goto(`${origin}/auth/dev-login?callsign=${callsign}&roles=${roles}`);
  // a new non-admin account first picks a hero (design §21.4)
  if (!roles.includes('admin')) { await expect(page.getByTestId('hero-pick-screen')).toBeVisible(); await page.getByTestId('hero-picker').locator('button.primary').first().click(); }
  await expect(page.getByTestId('lobby-screen')).toBeVisible();
  return { ctx, page };
}

/** Index of the page whose player may begin a turn now. */
async function whoseTurn(pages: Page[]): Promise<number> {
  const until = Date.now() + 60_000;
  while (Date.now() < until) {
    for (let i = 0; i < pages.length; i++) {
      if (await pages[i]!.getByTestId('start-turn').isVisible()) return i;
      if (await pages[i]!.getByTestId('end-screen').isVisible()) return -1;
    }
    await pages[0]!.waitForTimeout(250);
  }
  const seen = await Promise.all(pages.map((p) => p.getByTestId('turn-banner').innerText().then((t) => t + ' | ' + p.url().slice(-8) + ' | stars ' ).catch(() => '?')));
  throw new Error(`nobody is on turn:\n${seen.join('\n---\n')}`);
}

/** Discards (the ✕ on a card) until the hand is within its limit and the end button is enabled. */
async function discardDown(page: Page, handSel: string, limit: number, endSel: string): Promise<void> {
  const hand = page.getByTestId(handSel);
  for (let guard = 0; guard < 12; guard++) {
    const n = await hand.getByTestId('card').count();
    if (n <= limit) break;
    await hand.getByTestId('discard').first().click();
    await expect(hand.getByTestId('card')).toHaveCount(n - 1);
  }
  await expect(page.getByTestId(endSel)).toBeEnabled();
}

/** Closes the round-results overlay if it is up. */
async function closeOverlay(page: Page): Promise<void> {
  if (await page.getByTestId('results-overlay').count() > 0) await page.getByTestId('overlay-close').click();
  await expect(page.getByTestId('results-overlay')).toHaveCount(0);
}

/** Clicks a button until the banner stops saying "Your turn" (a push can replace the button under the click). */
async function clickUntilGone(page: Page, button: string, banner: string): Promise<void> {
  await expect(async () => {
    await page.getByTestId(button).click({ timeout: 2000 });
    await expect(page.getByTestId(banner)).not.toHaveText('Your turn', { timeout: 3000 });
  }).toPass({ timeout: 20_000 });
}

/** Deals gear cards and a Hop fix to every seat and an infrastructure card to the GM straight into the stored game (the deal is random otherwise). */
async function dealGear(gameId: string): Promise<void> {
  const r = await dbPool!.query('SELECT state FROM game_state WHERE game_id = $1', [gameId]);
  const st = r.rows[0]!.state as { seats: Array<{ hand: Array<{ iid: string; defId: string }>; pendingStars: number }>; gm: { hand: Array<{ iid: string; defId: string }>; pendingStars: number } };
  st.seats.forEach((seat, i) => {
    for (let k = 0; k < 4; k++) seat.hand.push({ iid: `e2e-g${i}-${k}`, defId: 'field-engineers-toolkit' });
    seat.hand.push({ iid: `e2e-k${i}`, defId: 'add-a-static-route' }); // carries the Hop keyword
    seat.pendingStars = 30; // stars refill at the start of a turn, so pay for the gear through the bonus
  });
  st.gm.hand.push({ iid: 'e2e-infra', defId: 'flaky-power-supply' });
  st.gm.pendingStars += 10; // the budget of a three-player table is 10: pay for the tools as well
  for (const [iid, defId] of [['e2e-take', 'change-rollback'], ['e2e-blindSpot', 'monitoring-blind-spot'], ['e2e-decoy', 'forgotten-dns-record']] as const) st.gm.hand.push({ iid, defId }); // the GM's tools
  await dbPool!.query('UPDATE game_state SET state = $2 WHERE game_id = $1', [gameId, JSON.stringify(st)]);
}

/** Equips three gear cards, then a fourth: the picker asks which card goes, and the slots stay at three. */
async function equipGear(page: Page): Promise<void> {
  const toolkit = page.locator('[data-testid="hand"] .card[data-card="field-engineers-toolkit"]');
  for (let n = 0; n < 3; n++) {
    await toolkit.first().click();
    await page.getByTestId('equip-card').click();
    await expect(page.getByTestId('gear-chip')).toHaveCount(n + 1);
    await expect(page.getByTestId('toast').filter({ hasText: /equipped Field Engineer's Toolkit/ }).first()).toBeVisible();
  }
  await toolkit.first().click();
  await page.getByTestId('equip-card').click();
  await expect(page.getByTestId('replace-modal')).toBeVisible();
  await page.getByTestId('replace-cancel').click();
  await expect(page.getByTestId('replace-modal')).toHaveCount(0);
  await page.getByTestId('equip-card').click(); // the card stays selected after Cancel
  await page.getByTestId('replace-pick').first().click();
  await expect(page.getByTestId('replace-modal')).toHaveCount(0);
  await expect(page.getByTestId('gear-chip')).toHaveCount(3);
  await expect(page.getByTestId('gear-chip').first()).toHaveAttribute('title', /Field Engineer's Toolkit \(normal\): \+3 FIX/);
}

/** Uses the hero's power (the three Set 1 player heroes differ: boost a queued fix, scry the deck, draw now) and checks the button, toast and feed. */
async function useHeroPower(page: Page): Promise<void> {
  const btn = page.getByTestId('hero-active');
  await expect(btn).toBeEnabled();
  const title = (await btn.getAttribute('title')) ?? '';
  await expect(btn).toContainText(/Power · \d ★/);
  const before = await page.getByTestId('hand').getByTestId('card').count();
  await btn.click();
  await expect(page.getByTestId('toast').filter({ hasText: / used / }).first()).toBeVisible();
  if (/top three cards/.test(title)) { // scry: the paid cards are shown; tap them in a new order, then put them back
    const modal = page.getByTestId('scry-modal');
    await expect(modal).toBeVisible();
    const cards = modal.getByTestId('card');
    const n = await cards.count();
    expect(n).toBeGreaterThan(0);
    await expect(modal.getByTestId('scry-done')).toBeDisabled();
    for (let k = n - 1; k >= 0; k--) await cards.nth(k).click();
    await modal.getByTestId('scry-done').click();
    await expect(modal).toHaveCount(0);
  }
  await expect(btn).toBeDisabled();
  await expect(btn).toContainText('Power used');
  if (/Draw two/.test(title)) await expect(page.getByTestId('hand').getByTestId('card')).toHaveCount(before + 2);
  // The queue lists every seat's fixes in the order they were queued, so look for the boosted chip rather than the first one.
  if (/queued fixes/.test(title)) await expect(page.locator('[data-testid="queued"][title*="(boosted)"]')).toHaveCount(1);
  await expect(page.getByTestId('log')).toBeAttached();
}

/** The keyword badge shows on the card with a tooltip; selecting the Hop card lights up the access zone (one link beyond the outside), which a plain fix cannot reach, and it can be queued there. */
async function hopFix(page: Page): Promise<void> {
  const hop = page.locator('[data-testid="hand"] .card[data-card="add-a-static-route"]').first();
  const badge = hop.getByTestId('kw-hop');
  await expect(badge).toBeVisible();
  await expect(badge).toHaveAttribute('title', /Hop: .*one link/);
  await page.locator('[data-testid="hand"] .card.k-fix[role=button]:not(.dim):not(:has([data-testid="kw-hop"]))').first().click();
  const plain = await page.getByTestId('asset-pick').count();
  await page.locator('[data-testid="hand"] .card.k-fix[role=button]:not(.dim):not(:has([data-testid="kw-hop"]))').first().click(); // deselect
  await hop.click();
  await expect(page.getByTestId('hint')).toContainText(/hop/i);
  await expect(page.getByTestId('asset-pick')).not.toHaveCount(plain);
  await page.locator('[data-testid="asset-pick"][data-asset="api"]').click(); // the access zone asset: out of reach without the keyword
  await expect(page.getByTestId('queued').first()).toBeVisible();
}

async function playTurn(page: Page, opts: { shots?: boolean; phone?: boolean; gear?: boolean; power?: boolean; hop?: boolean } = {}): Promise<void> {
  await closeOverlay(page);
  await page.getByTestId('start-turn').click();
  await expect(page.getByTestId('quiz-modal')).toBeVisible();
  await expect(page.getByTestId('quiz-text')).not.toBeEmpty();
  if (opts.shots) await page.screenshot({ path: `${SHOTS}/quiz.png` });
  await page.getByTestId('quiz-option-0').click();
  await expect(page.getByTestId('quiz-feedback')).toBeVisible();
  await page.getByTestId('quiz-close').click();
  await expect(page.getByTestId('quiz-modal')).toHaveCount(0);

  if (opts.phone) {
    await expect(page.getByTestId('hand')).toBeVisible();
    await expect(page.getByTestId('end-turn')).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    await page.screenshot({ path: `${SHOTS}/board-phone.png`, fullPage: true });
  }
  if (opts.gear) await equipGear(page);
  // tap a fix card: reachable targets glow with their odds; tap one and the fix is queued
  if (opts.hop) await hopFix(page);
  else {
    await page.locator('[data-testid="hand"] .card.k-fix[role=button]:not(.dim)').first().click();
    await expect(page.getByTestId('odds').first()).toContainText('%');
    if (opts.shots) await page.screenshot({ path: `${SHOTS}/board-player.png` });
    await page.locator('[data-testid="asset-pick"]').first().click();
    await expect(page.getByTestId('queued').first()).toBeVisible();
  }
  if (opts.power) await useHeroPower(page);
  await discardDown(page, 'hand', 7, 'end-turn');
  await clickUntilGone(page, 'end-turn', 'turn-banner');
}

/** The Game Master's hero power: fortify asks for an asset on the board, the others work at once. */
async function useGmPower(gm: Page): Promise<void> {
  const btn = gm.getByTestId('gm-hero-active');
  await expect(btn).toBeEnabled();
  const title = (await btn.getAttribute('title')) ?? '';
  await btn.click();
  if (/SNAG/.test(title)) {
    await expect(gm.getByTestId('hint')).toContainText('tap a site to make it harder to fix');
    await gm.locator('[data-testid="asset-pick"]').first().click();
  }
  await expect(gm.getByTestId('toast').filter({ hasText: /The Game Master used / }).first()).toBeVisible();
  await expect(gm.getByTestId('gm-hero-active')).toBeDisabled();
  await expect(gm.getByTestId('gm-hero-active')).toContainText('Power used');
}

/** The GM uses its tools: a hidden decoy, a rollback of the first incoming fix and a Blind Spot. The Blind Spot's result reaches only the GM. */
async function useGmTools(gm: Page): Promise<void> {
  const card = (id: string) => gm.locator(`[data-testid="gm-hand"] .card[data-card="${id}"]`).first(); // the deal may hold a second copy
  await expect(card('forgotten-dns-record').getByTestId('kw-redHerring')).toHaveAttribute('title', /Red Herring: .*15 FIX/);
  await card('forgotten-dns-record').click();
  await gm.locator('[data-testid="asset-pick"]').first().click();
  await expect(gm.locator('[data-testid="gm-hand"] .card.sel')).toHaveCount(0);
  await card('change-rollback').click();
  await expect(gm.getByTestId('hint')).toContainText(/strip its gear/);
  await gm.getByTestId('queue-pick').first().click();
  await expect(gm.getByTestId('gm-queue-row').first()).toContainText('rolled back');
  await expect(gm.getByTestId('toast').filter({ hasText: /The GM rolled back/ }).first()).toBeVisible();
  await card('monitoring-blind-spot').click();
  await expect(gm.getByTestId('hint')).toContainText(/search it for a probe/);
  await gm.locator('[data-testid="asset-pick"]').first().click();
  await expect(gm.getByTestId('toast').filter({ hasText: /Blind spot on .*(found and removed|no probe there)/ }).first()).toBeVisible();
}

async function gmTurn(gm: Page, opts: { shots?: boolean; install?: boolean; power?: boolean; tools?: boolean } = {}): Promise<void> {
  await expect(gm.getByTestId('turn-banner')).toHaveText('Your turn as Game Master');
  await expect(gm.getByTestId('gm-queue-row').first()).toBeVisible();
  if (opts.tools) await useGmTools(gm);
  // not a Freeze snag: it may cancel a queued fix, which then has no line in the results
  const snag = gm.locator('[data-testid="gm-hand"] .card.k-snag[role=button]:not(.dim):not(:has([data-testid="kw-freeze"]))').first();
  if (await snag.count() > 0) {
    await snag.click();
    await gm.locator('[data-testid="asset-pick"]').first().click();
    await expect(gm.getByTestId('gm-hand').locator('[data-testid="card"].sel')).toHaveCount(0);
  }
  if (opts.install) {
    await gm.locator('[data-testid="gm-hand"] .card[data-card="flaky-power-supply"]').click();
    await gm.getByTestId('install-card').click();
    await expect(gm.getByTestId('infra-row').getByTestId('gear-chip')).toHaveCount(1);
    await expect(gm.getByTestId('toast').filter({ hasText: /root cause: Flaky Power Supply/ }).first()).toBeVisible();
  }
  if (opts.power) await useGmPower(gm);
  if (opts.shots) await gm.screenshot({ path: `${SHOTS}/gm.png` });
  await discardDown(gm, 'gm-hand', 10, 'gm-end-turn');
  await expect(async () => {
    await gm.getByTestId('gm-end-turn').click({ timeout: 2000 });
    await expect(gm.getByTestId('turn-banner')).not.toHaveText('Your turn as Game Master', { timeout: 3000 });
  }).toPass({ timeout: 20_000 });
}

/** Sets a number field on the new-game form (the form redraws on change). */
async function setNumber(page: Page, testid: string, value: string): Promise<void> {
  const el = page.getByTestId(testid);
  await el.fill(value);
  await el.dispatchEvent('change');
  await expect(page.getByTestId(testid)).toHaveValue(value);
}

test('a coach runs a three-player game from invite link to the end screen', async ({ browser }) => {
  mkdirSync(SHOTS, { recursive: true });
  // coach creates a game (round cap 2) and an invite link
  const coach = await signIn(browser, 'Warden', 'coach,member');
  const cp = coach.page;
  await cp.getByTestId('home-new').click();
  await cp.getByTestId('mode-host').click();
  await setNumber(cp, 'ng-seats', '3');
  await setNumber(cp, 'ng-bots', '0');
  await setNumber(cp, 'ng-cap', '2');
  await cp.getByTestId('ng-more-toggle').click();
  await setNumber(cp, 'ng-hours', '24');
  await cp.getByTestId('ng-create').click();
  await expect(cp).toHaveURL(/\/play\/[0-9a-f-]{36}$/);
  await cp.getByTestId('invite-open').click();
  await cp.getByTestId('invite-create').click();
  const inviteUrl = await cp.getByTestId('invite-url').inputValue();
  expect(inviteUrl).toMatch(/\/join\/[A-Za-z0-9_-]{20,}$/);

  // three players join in separate browser contexts, each with a different hero; the third is a phone
  const names = ['Kestrel', 'Nimbus', 'Marlin'];
  const players: { ctx: BrowserContext; page: Page }[] = [];
  for (let i = 0; i < 3; i++) {
    const p = await signIn(browser, names[i]!, 'member', i === 2 ? { width: 390, height: 844 } : undefined);
    await p.page.goto(inviteUrl);
    await expect(p.page.getByTestId('join-info')).toContainText('Warden');
    const picks = p.page.locator('[data-testid^="pick-"]');
    expect(await picks.count()).toBeGreaterThanOrEqual(3);
    await picks.nth(i).click();
    await p.page.getByTestId('join-button').click();
    await expect(p.page).toHaveURL(/\/play\//);
    await expect(p.page.getByTestId('lobby')).toBeVisible();
    players.push(p);
  }
  const heroes = await Promise.all(players.map((p) => p.page.locator('[data-testid^="hero-"]').first().getAttribute('data-testid')));
  expect(new Set(heroes).size).toBe(3);

  // the GM starts: joins reach the lobby at once (pushed, no 3 s polling) and the lobby lists callsigns, not seat numbers
  await expect(cp.getByTestId('lobby-count')).toContainText('3 players', { timeout: 2000 });
  for (const n of names) await expect(cp.getByTestId('lobby-players')).toContainText(n);
  await cp.getByTestId('start-game').click();
  await expect(cp.getByTestId('gm-view')).toHaveAttribute('data-phase', 'player_turn', { timeout: 2000 });
  const pages = players.map((p) => p.page);
  const gameId = cp.url().split('/').pop()!;
  await dealGear(gameId);
  // the public turn order shows callsigns on every screen, and the seat after the first is told it is up next
  for (const pg of [cp, ...pages]) {
    await expect(pg.getByTestId('turn-order-seat')).toHaveCount(3);
    for (const n of names) await expect(pg.getByTestId('turn-order')).toContainText(n);
    await expect(pg.getByTestId('turn-banner')).not.toContainText(/Seat \d/);
  }
  await expect(async () => {
    const counts = await Promise.all(pages.map((pg) => pg.getByTestId('hint').getByText("You're up next").count()));
    expect(counts.reduce((a, c) => a + c, 0)).toBeGreaterThanOrEqual(1);
  }).toPass({ timeout: 5000 });

  // rotation 1: each player answers the quiz, queues a fix and ends the turn
  let shots = true;
  for (let n = 0; n < 3; n++) {
    const i = await whoseTurn(pages);
    expect(i).toBeGreaterThanOrEqual(0);
    await playTurn(pages[i]!, { shots, phone: i === 2, gear: n === 0, power: true, hop: n === 1 });
    shots = false;
  }

  // the GM places a snag and ends the turn; everyone sees the results
  // the GM never learns a player's hero power: no feed line or toast names a player hero
  for (const hero of ['Service Engineer', 'Network Operator', 'Mobility Engineer']) {
    await expect(cp.getByTestId('toast').filter({ hasText: hero })).toHaveCount(0);
    await expect(cp.getByTestId('log')).not.toContainText(hero);
  }
  await gmTurn(cp, { shots: true, install: true, power: true, tools: true });
  // the players see the GM's power in their feed
  for (const p of pages) await expect(p.getByTestId('log')).toContainText('The Game Master used');
  // GM tools: players saw the rollback and where the Blind Spot looked, never the decoy's name before the round or the Blind Spot's result;
  // once the round has resolved they are told what the hidden snag was
  for (const p of pages) {
    await expect(p.getByTestId('log')).toContainText('was rolled back');
    await expect(p.getByTestId('log')).toContainText('looked for a probe');
    await expect(p.getByTestId('log')).not.toContainText(/found nothing|found one/);
    await expect(p.getByTestId('log')).toContainText('was a red herring (Forgotten DNS Record)');
  }
  await expect(cp.getByTestId('log')).toContainText(/found (nothing|one)/);
  await expect(cp.getByTestId('log')).not.toContainText('was a red herring');
  // gear is public: every player sees the first player's gear chips and the GM's infrastructure, the GM sees the infrastructure
  for (const p of pages) await expect(p.getByTestId('infra-row').getByTestId('gear-chip')).toHaveCount(1);
  for (const p of [...pages, cp]) {
    await expect(p.getByTestId('results-overlay')).toBeVisible();
    await expect(p.getByTestId('results-overlay').getByTestId('result')).toHaveCount(3);
    await expect(p.getByTestId('results-overlay').getByTestId('result').first()).toContainText(/FIXED|NO FIX|cancelled/i);
  }
  await pages[0]!.screenshot({ path: `${SHOTS}/results.png` });
  for (const p of [...pages, cp]) await closeOverlay(p);

  // rotation 2: the first player's turn times out (the scheduler is ticked with a clock a day ahead)
  const first = await whoseTurn(pages);
  expect(first).toBeGreaterThanOrEqual(0);
  const r = await fetch(`${origin}/api/test/tick`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ now: Date.now() + 25 * 3600_000 }) });
  expect(r.ok).toBe(true);
  await expect(pages[first]!.getByTestId('start-turn')).toHaveCount(0);
  await expect(pages[first]!.getByTestId('log')).toContainText('ran out of time');
  await expect(pages[first]!.getByTestId('log')).toContainText(new RegExp(`${names[first]}.*ran out of time`));
  await expect(pages[first]!.getByTestId('log')).not.toContainText(/Seat \d/);

  // the other two play; the GM ends the last rotation
  for (let n = 0; n < 2; n++) {
    const i = await whoseTurn(pages);
    if (i < 0) break; // the Gem fell early: the end screen is already up
    console.log(`rotation 2 turn ${n}: player ${i}, first=${first}`);
    await playTurn(pages[i]!);
  }
  if (await cp.getByTestId('end-screen').count() === 0) await gmTurn(cp);

  // the game ends at the round cap (or earlier if the Gem fell)
  for (const p of [cp, ...pages]) {
    await expect(p.getByTestId('end-screen')).toBeVisible();
    await expect(p.getByTestId('gem-reveal')).toBeVisible();
    await expect(p.getByTestId('reveal-row')).toHaveCount(3);
  }
  await cp.screenshot({ path: `${SHOTS}/end.png`, fullPage: true });

  for (const c of [coach.ctx, ...players.map((p) => p.ctx)]) await c.close();
});
