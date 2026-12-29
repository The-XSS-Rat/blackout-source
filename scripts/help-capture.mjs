// Records the help-page media from a running dev server and writes the web files the /help page uses.
//   node scripts/dev-local.ts                       (in one shell; or a copy with another PORT / BLACKOUT_PUBLIC_ORIGIN)
//   BASE=http://localhost:8080 node scripts/help-capture.mjs [session ...]
// Sessions: stills-member (hero pick, lessons, collection, decks, packs, gear, hero power), stills-turn (new game, board, quiz, results,
// team, home), stills-host (lobby, GM view, phone, GM tools, settings), stills-admin (GM handover, Claude panel, budget caps),
// clip-first-turn, clip-host, clip-claude. No session = all of them.
// Env: BASE (server), HELP_RAW (scratch dir for raw PNG/WebM, not committed), HELP_DEST (default src/client/static/help),
//      PW_CHROMIUM (browser binary), FFMPEG (default ffmpeg).
// Output: stills as WebP (1600 px wide, q80), clips as H.264 MP4 (720p, crf 30, no audio, faststart) plus a poster WebP.
// Selectors are for 0.4.0 + Set 1 (data-testid values in src/client/*.ts). Claude screens use a dummy key that is removed again.
import { createRequire } from 'node:module';
import { mkdirSync, rmSync, existsSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
const { chromium } = createRequire(import.meta.url)('playwright');
const O = process.env.BASE ?? 'http://localhost:8080';
const RAW = process.env.HELP_RAW ?? 'help-capture';
const DEST = process.env.HELP_DEST ?? 'src/client/static/help';
const FFMPEG = process.env.FFMPEG ?? 'ffmpeg';
mkdirSync(`${RAW}/png`, { recursive: true }); mkdirSync(`${RAW}/vid`, { recursive: true }); mkdirSync(DEST, { recursive: true });
const VP = { width: 1280, height: 980 }; // stills (captured at 2x)
const VP720 = { width: 1280, height: 720 }; // clips
const b = await chromium.launch(process.env.PW_CHROMIUM ? { executablePath: process.env.PW_CHROMIUM } : {});
const want = process.argv.slice(2);
const DUMMY_KEY = 'sk-ant-api03-EXAMPLEONLY-dummy-not-a-real-key-0000';

// A visible cursor + click ripple, so the clips show where to tap.
const cursor = () => {
  addEventListener('DOMContentLoaded', () => {
    const s = document.createElement('style');
    s.textContent = `#__c{position:fixed;z-index:2147483647;width:22px;height:22px;margin:-11px 0 0 -11px;border-radius:50%;background:rgba(255,214,10,.55);border:2px solid #fff;box-shadow:0 0 0 2px rgba(0,0,0,.35);pointer-events:none;transition:left .25s ease,top .25s ease;left:-40px;top:-40px}
    .__r{position:fixed;z-index:2147483646;width:16px;height:16px;margin:-8px 0 0 -8px;border-radius:50%;border:3px solid #ffd60a;pointer-events:none;animation:__r .6s ease-out forwards}
    @keyframes __r{to{transform:scale(4);opacity:0}}`;
    document.head.append(s);
    const c = document.createElement('div'); c.id = '__c'; document.body.append(c);
    addEventListener('mousemove', (e) => { c.style.left = e.clientX + 'px'; c.style.top = e.clientY + 'px'; }, true);
    addEventListener('mousedown', (e) => { const r = document.createElement('div'); r.className = '__r'; r.style.left = e.clientX + 'px'; r.style.top = e.clientY + 'px'; document.body.append(r); setTimeout(() => r.remove(), 700); }, true);
  });
};

const ff = (...args) => execFileSync(FFMPEG, ['-y', '-v', 'error', ...args]);
const web = (n, width = 1600) => ff('-i', `${RAW}/png/${n}.png`, '-vf', `scale=${width}:-2:flags=lanczos`, '-c:v', 'libwebp', '-quality', '80', `${DEST}/${n}.webp`);

async function session(name, fn, { clip = false, mobile = false } = {}) {
  if (want.length && !want.includes(name)) return;
  const ctx = await b.newContext(clip
    ? { viewport: VP720, deviceScaleFactor: 1, recordVideo: { dir: `${RAW}/vid`, size: VP720 } }
    : { viewport: VP, deviceScaleFactor: 2 });
  if (clip) await ctx.addInitScript(cursor);
  const p = await ctx.newPage();
  p.on('pageerror', (e) => console.log(name, 'PAGEERR', e.message));
  const pause = (ms = 900) => p.waitForTimeout(ms);
  const click = async (loc, ms = 900) => { const l = typeof loc === 'string' ? p.getByTestId(loc) : loc; await l.first().scrollIntoViewIfNeeded(); await l.first().hover(); await pause(clip ? 350 : 100); await l.first().click(); await pause(ms); };
  const shot = async (n, opts = {}) => { if (!opts.keepScroll) await p.evaluate(() => scrollTo(0, 0)); await p.screenshot({ path: `${RAW}/png/${n}.png`, ...opts }); web(n, opts.width); };
  let failed = false;
  try { await fn(p, { pause, click, shot, ctx }); } catch (e) { failed = true; console.log(name, 'FAILED', e.message.split('\n')[0]); await p.screenshot({ path: `${RAW}/png/_fail-${name}.png` }).catch(() => {}); }
  const v = p.video();
  await ctx.close();
  if (v) {
    const src = await v.path(); const base = name.replace(/^clip-/, '');
    ff('-i', src, '-an', '-vf', 'scale=1280:720', '-c:v', 'libx264', '-crf', '30', '-preset', 'slow', '-pix_fmt', 'yuv420p', '-movflags', '+faststart', `${DEST}/${base}.mp4`);
    ff('-ss', '4', '-i', `${DEST}/${base}.mp4`, '-frames:v', '1', '-c:v', 'libwebp', '-quality', '80', `${DEST}/${base}.webp`);
    rmSync(src);
  }
  console.log(failed ? 'PARTIAL' : 'done', name);
}
let n = 0;
const login = (p, who, roles) => p.goto(`${O}/auth/dev-login?callsign=${who}${(Date.now() + n++) % 10000}&roles=${roles}`);
const ready = (p) => p.waitForSelector('[data-testid=lobby-screen]');
const waitPlay = async (p) => { await p.waitForURL(/\/play\//); await p.waitForSelector('[data-testid=start-turn]', { timeout: 40000 }); };

// Plays one fix: first usable fix card, then the first glowing asset.
async function fixOnce(p, { pause, click, shot }, name) {
  const c = p.locator('[data-testid=hand] .card.k-fix:not(.dim)').first();
  if (!(await c.count())) return false;
  await click(c, 1000);
  if (await p.locator('[data-testid=asset-pick]').count()) {
    if (name) await shot(name);
    await click(p.locator('[data-testid=asset-pick]'), 1200);
    return true;
  }
  if (await p.getByTestId('cancel').count()) await click('cancel', 400);
  return false;
}

// Starts a turn; answers the quiz when there is one (wrong or right, the first option).
async function beginTurn(p, h, names = {}) {
  await h.click('start-turn', 1500);
  if (await p.getByTestId('quiz-modal').count()) {
    if (names.quiz) await h.shot(names.quiz);
    await h.pause(1200);
    await h.click(p.getByTestId('quiz-option-0'), 1200);
    if (names.answer) await h.shot(names.answer);
    await h.click('quiz-close', 900);
  }
}

// ---------------------------------------------------------------- stills: a new player (member)
await session('stills-member', async (p, h) => {
  const { pause, click, shot } = h;
  await login(p, 'Ada', 'member');
  await p.waitForSelector('[data-testid=hero-pick-screen]'); await pause(1200);
  await shot('hero-pick', { fullPage: true });
  await click(p.locator('[data-testid^=pick-]').first(), 1500);
  await ready(p); await pause(800);
  await p.goto(`${O}/tutorial`); await p.waitForSelector('[data-testid=lessons] [data-testid=lesson]'); await pause(800);
  await shot('lessons');
  await p.goto(`${O}/collection`); await p.waitForSelector('[data-testid=coll-grid]'); await pause(1200);
  await shot('collection', { fullPage: true });
  await p.goto(`${O}/decks`); await p.waitForSelector('[data-testid=decks-screen]'); await pause(600);
  await click('deck-new-player', 800);
  await click('deck-from-starter', 600);
  await shot('deck-builder', { fullPage: true });
  await p.goto(`${O}/packs`); await p.waitForSelector('[data-testid=points-panel]'); await pause(1200);
  if (await p.getByTestId('pack-open').count()) { await shot('packs', { fullPage: true }); }
  else await shot('packs', { fullPage: true });
  // Lesson 4: gear and hero power (the deck is fixed: the first card of the hand is the gear card)
  await p.goto(`${O}/tutorial`); await p.waitForSelector('[data-testid=lesson-start-4]');
  await click('lesson-start-4', 1500);
  await p.waitForSelector('[data-testid=start-turn]', { timeout: 40000 });
  await click('start-turn', 1500);
  const gear = p.locator('[data-testid=hand] .card.k-gear').first();
  await click(gear, 900);
  await click('equip-card', 1500);
  await shot('gear');
  await fixOnce(p, h);
  await pause(800);
  if (await p.getByTestId('hero-active').count() && await p.getByTestId('hero-active').isEnabled()) { await p.getByTestId('hero-active').hover(); await pause(400); }
  await shot('hero-power');
  if (await p.getByTestId('hero-active').count() && await p.getByTestId('hero-active').isEnabled()) { await click('hero-active', 1200); await shot('hero-power-used'); }
});

// ---------------------------------------------------------------- stills: a first turn vs bots (admin)
await session('stills-turn', async (p, h) => {
  const { pause, click, shot } = h;
  await login(p, 'Neo', 'admin'); await ready(p); await pause(1000);
  await click('home-new', 1200);
  await shot('new-game', { fullPage: true });
  await click('ng-create', 2000);
  await waitPlay(p); await pause(1500);
  await shot('board');
  await beginTurn(p, h, { quiz: 'quiz', answer: 'quiz-answer' });
  await fixOnce(p, h, 'pick-target');
  await fixOnce(p, h);
  while (await p.getByTestId('discard').count() && !(await p.getByTestId('end-turn').isEnabled())) await click(p.getByTestId('discard').first(), 400);
  await click('end-turn', 1500);
  await p.waitForSelector('[data-testid=results-overlay]', { timeout: 60000 }).catch(() => {});
  await pause(3500);
  await shot('results');
  if (await p.getByTestId('overlay-close').count()) await click('overlay-close', 1200);
  await p.getByTestId('tab-team').click().catch(() => {}); await pause(800);
  await shot('team');
  await p.getByTestId('open-settings').click().catch(() => {}); await pause(800);
  await shot('settings');
  await p.goto(`${O}/`); await ready(p); await pause(1500);
  await shot('home');
});

// ---------------------------------------------------------------- GM deck with the GM tool cards (admins own every card)
async function gmToolsDeck(p, h, name) {
  const { pause, click } = h;
  await p.goto(`${O}/decks`); await p.waitForSelector('[data-testid=decks-screen]');
  await click('deck-new-gm', 800);
  await p.getByTestId('deck-name-input').fill(name);
  await click('deck-from-starter', 500);
  for (let i = 0; i < 10; i++) await p.getByTestId('deck-card-remove').first().click(); // the starter deck is full: make room
  for (const q of ['rollback', 'blind spot', 'lock-in', 'freeze', 'red herring']) {
    await p.getByTestId('pool-search').fill(q); await pause(400);
    const add = p.getByTestId('pool-add').first();
    if (await add.count()) { for (let k = 0; k < 3; k++) await add.click({ timeout: 1500 }).catch(() => {}); }
  }
  await p.getByTestId('pool-search').fill(''); await pause(300);
  const legal = await p.getByTestId('deck-legal').count();
  await click('deck-save', 1000);
  return legal > 0;
}

// ---------------------------------------------------------------- stills: hosting (lobby, GM view, phone, GM tools)
await session('stills-host', async (p, h) => {
  const { pause, click, shot, ctx } = h;
  await login(p, 'Grace', 'admin'); await ready(p);
  const legal = await gmToolsDeck(p, h, 'GM tools demo');
  console.log('gm deck legal:', legal);
  await p.goto(`${O}/`); await ready(p);
  await click('home-new', 800);
  await click('mode-host', 1000);
  await click('ng-more-toggle', 600);
  await click('ng-gm-starter-false', 600);
  await p.getByTestId('ng-gm-deck').selectOption({ label: await p.locator('[data-testid=ng-gm-deck] option', { hasText: 'GM tools demo' }).first().textContent() });
  await pause(500);
  await click('ng-difficulty-advanced', 500);
  await shot('host-new', { fullPage: true });
  await click('ng-create', 1800);
  await p.waitForURL(/\/play\//); await pause(1200);
  for (let i = 0; i < 3; i++) await click(p.getByTestId('add-bot'), 700);
  await pause(600);
  await p.getByTestId('settings').scrollIntoViewIfNeeded();
  await shot('lobby');
  await click('start-game', 3000);
  await shot('gm-view');
  const url = p.url();
  const m = await ctx.newPage(); await m.setViewportSize({ width: 390, height: 844 });
  await m.goto(url); await m.waitForTimeout(1800);
  await m.screenshot({ path: `${RAW}/png/phone.png` }); web('phone', 780);
  await m.close();
  // GM turn: wait for it, then select a tool card so the hint line explains it
  await p.waitForSelector('[data-testid=gm-end-turn]', { timeout: 120000 });
  await pause(1500);
  const kinds = ['rollback', 'blindSpot', 'repair', 'k-rollback', 'k-blindSpot', 'k-repair'];
  const tool = p.locator(['rollback', 'blindSpot', 'repair'].map((k) => `[data-testid=gm-hand] .card.k-${k}`).join(', ')).first();
  void kinds;
  if (await tool.count()) { await click(tool, 900); }
  await shot('gm-tools');
});

// ---------------------------------------------------------------- stills: admin (handover, Claude panel, budget)
await session('stills-admin', async (p, h) => {
  const { pause, click, shot } = h;
  await login(p, 'Ops', 'admin'); await ready(p);
  await click('home-new', 800); await click('ng-create', 2500); await p.waitForURL(/\/play\//);
  await p.goto(`${O}/`); await ready(p);
  await click('home-all', 1500);
  await p.waitForSelector('[data-testid=claude-panel] [data-testid=claude-save]'); await p.waitForSelector('[data-testid=claude-budget] [data-testid=claude-cap-game]'); await pause(800);
  if (await p.getByTestId('claude-remove').count()) await click('claude-remove', 1000);
  await p.getByTestId('claude-panel').scrollIntoViewIfNeeded(); await pause(400);
  await shot('claude-budget');
  const row = p.getByTestId('admin-game').first(); await row.scrollIntoViewIfNeeded();
  await p.getByTestId('admin-gm-callsign').first().fill('Ada'); await pause(300);
  await shot('gm-handover');
  await p.getByTestId('claude-key').fill(DUMMY_KEY);
  await click('claude-save', 1500);
  await p.getByTestId('claude-panel').scrollIntoViewIfNeeded(); await pause(400);
  await shot('claude-saved');
  await click('claude-remove', 800); // leave no dummy key behind
});

// ---------------------------------------------------------------- clips
await session('clip-first-turn', async (p, h) => {
  const { pause, click } = h;
  await login(p, 'Neo', 'admin'); await ready(p); await pause(1500);
  await click('home-new', 1000);
  await click('ng-create', 2000);
  await waitPlay(p); await pause(1500);
  await beginTurn(p, h);
  await fixOnce(p, h);
  while (await p.getByTestId('discard').count() && !(await p.getByTestId('end-turn').isEnabled())) await click(p.getByTestId('discard').first(), 400);
  await click('end-turn', 1500);
  await p.waitForSelector('[data-testid=results-overlay]', { timeout: 60000 }).catch(() => {});
  await pause(2500);
  if (await p.getByTestId('overlay-close').count()) await click('overlay-close', 1500);
}, { clip: true });

await session('clip-host', async (p, h) => {
  const { pause, click } = h;
  await login(p, 'Host', 'admin'); await ready(p); await pause(1000);
  await click('home-new', 1000);
  await click('mode-host', 1200);
  await click('ng-more-toggle', 1200);
  await click('ng-quiz-false', 800);
  await click('ng-create', 1800);
  await p.waitForURL(/\/play\//); await pause(1200);
  for (let i = 0; i < 3; i++) await click(p.getByTestId('add-bot'), 700);
  await pause(800);
  await click('start-game', 5000);
}, { clip: true });

await session('clip-claude', async (p, h) => {
  const { pause, click } = h;
  await login(p, 'Boss', 'admin'); await ready(p); await pause(800);
  await click('home-all', 1500);
  await p.waitForSelector('[data-testid=claude-panel] [data-testid=claude-save]'); await p.waitForSelector('[data-testid=claude-budget] [data-testid=claude-cap-game]'); await pause(1000);
  if (await p.getByTestId('claude-remove').count()) await click('claude-remove', 1000);
  await p.getByTestId('claude-panel').scrollIntoViewIfNeeded(); await pause(800);
  await click('claude-key', 300);
  await p.getByTestId('claude-key').pressSequentially(DUMMY_KEY, { delay: 25 });
  await pause(500);
  await click('claude-save', 1500);
  await p.getByTestId('claude-cap-game').fill('1.00'); await p.getByTestId('claude-cap-month').fill('20.00'); await pause(600);
  await click('claude-caps-save', 1500);
  await click('home-new', 1200);
  await p.waitForSelector('[data-testid=ng-claude]');
  await p.getByTestId('ng-claude').scrollIntoViewIfNeeded(); await pause(600);
  await click('ng-claude-gm-true', 700);
  await click('ng-claude-players-true', 1200);
  // leave no dummy key behind
  await click('home-all', 1200); await p.waitForSelector('[data-testid=claude-remove]');
  await p.getByTestId('claude-panel').scrollIntoViewIfNeeded(); await click('claude-remove', 1000);
}, { clip: true });

await b.close();
