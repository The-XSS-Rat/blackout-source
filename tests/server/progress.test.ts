// Progress for Rat Pack: who may ask, and that only what the server recorded is reported.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { skipReason } from './pg.ts';
import { deps, setup } from './gameHarness.ts';
import type { User } from './gameHarness.ts';
import { loadConfig } from '../../src/server/config.ts';
import { newSession, seal } from '../../src/server/auth/session.ts';
import { uidOf, upsertAccount } from '../../src/server/accounts.ts';
import { tick } from '../../src/server/scheduler.ts';
import { awardForEvents } from '../../src/server/collections.ts';
import { tx } from '../../src/server/db.ts';

const skip = await skipReason();
const TOKEN = 'p'.repeat(40);
type T = Awaited<ReturnType<typeof setup>>;

const ask = async (t: T, sub: string, token: string | null = TOKEN) => {
  const r = await fetch(`${t.base}/api/internal/progress?sub=${encodeURIComponent(sub)}`, { headers: token === null ? {} : { authorization: `Bearer ${token}` } });
  return { status: r.status, body: await r.json() as Record<string, any> };
};
async function member(t: T): Promise<{ sub: string; u: User }> {
  const sub = randomUUID(), uid = uidOf(sub);
  const s = newSession(uid, ['free'], await upsertAccount(t.db.pool, uid, ['free']));
  return { sub, u: { uid, csrf: s.csrf, cookie: `__Host-bo_session=${seal(s, Buffer.alloc(32, 7))}` } };
}
/** One queued fix and, with `resolve`, the bot GM's turn after it. */
async function fix(t: T, u: User, id: string, resolve: boolean): Promise<void> {
  const v = (await t.call(u, `/api/games/${id}/quiz`, {})).body.view;
  const target = v.assets.find((a: any) => a.zone === 'edge').id;
  assert.equal((await t.call(u, `/api/games/${id}/actions`, { key: 'a1', action: { t: 'queueFix', iid: v.seats[0].hand[0].iid, target } })).status, 200);
  if (!resolve) return;
  assert.equal((await t.call(u, `/api/games/${id}/actions`, { key: 'a2', action: { t: 'endTurn' } })).status, 200);
  for (let i = 1; i <= 6; i++) await tick(t.db.pool, deps, new Date(Date.now() + i * 60_000));
}

test('the feed is off without a token, and a short token is refused at start', { skip }, async () => {
  const t = await setup();
  try { assert.equal((await ask(t, randomUUID())).status, 503); } finally { await t.close(); }
  const env = { BLACKOUT_PUBLIC_ORIGIN: 'https://x.example', DATABASE_URL: 'postgres://x', BLACKOUT_SESSION_KEY: Buffer.alloc(32).toString('base64'), BLACKOUT_OIDC_ISSUER: 'https://k.example/realms/labs', BLACKOUT_OIDC_CLIENT_ID: 'b' };
  assert.throws(() => loadConfig({ ...env, BLACKOUT_PROGRESS_TOKEN: 'short' }), /BLACKOUT_PROGRESS_TOKEN/);
});

test('only the token opens the feed; a session cookie does not', { skip }, async () => {
  const t = await setup({ BLACKOUT_PROGRESS_TOKEN: TOKEN });
  try {
    const { sub, u } = await member(t);
    assert.equal((await ask(t, sub, null)).status, 401);
    assert.equal((await ask(t, sub, 'q'.repeat(40))).status, 401);
    assert.equal((await fetch(`${t.base}/api/internal/progress?sub=${sub}`, { headers: { cookie: u.cookie } })).status, 401);
    assert.equal((await ask(t, 'someone')).status, 400);
    assert.equal((await ask(t, randomUUID())).status, 404, 'never signed in');
    assert.deepEqual((await ask(t, sub)).body, { completed: [], unfinished: [], totals: { lessons_done: 0, lessons: 5, games_finished: 0, games_won: 0, quiz_correct: 0 } });
  } finally { await t.close(); }
});

test('a lesson is reported once a fix has resolved and it is finished, never on the browser\'s word alone', { skip }, async () => {
  const t = await setup({ BLACKOUT_PROGRESS_TOKEN: TOKEN });
  try {
    const { sub, u } = await member(t);
    // lesson 1 is started, then dropped for lesson 2: not a completion
    await t.call(u, '/api/tutorial/1/start', {});
    const id = (await t.call(u, '/api/tutorial/2/start', {})).body.gameId as string;
    let p = (await ask(t, sub)).body;
    assert.deepEqual(p.completed, []);
    assert.deepEqual(p.unfinished.map((x: any) => [x.id, x.last_active_at, x.url]), [['blackout:lesson:2', null, `${t.origin}/play/${id}`]]);
    // the browser claims it is done while the fix is only queued
    await fix(t, u, id, false);
    assert.equal((await t.call(u, '/api/tutorial/2/complete', {})).status, 409);
    assert.deepEqual((await ask(t, sub)).body.completed, []);
    const again = (await t.call(u, '/api/tutorial/2/start', {})).body.gameId as string;
    await fix(t, u, again, true);
    assert.deepEqual((await ask(t, sub)).body.completed, [], 'played but not finished');
    assert.equal((await t.call(u, '/api/tutorial/2/complete', {})).status, 200);
    p = (await ask(t, sub)).body;
    assert.deepEqual(p.completed.map((x: any) => [x.id, x.title]), [['blackout:lesson:2', `Lesson 2: ${deps.tutorial!.lessons[1]!.title}`]]);
    assert.deepEqual(p.unfinished, []);
    assert.equal(p.totals.lessons_done, 1);
    // a replay in progress keeps the first completion and its time
    await t.call(u, '/api/tutorial/2/start', {});
    assert.deepEqual((await ask(t, sub)).body, p);
  } finally { await t.close(); }
});

test('a finished game is reported from the points ledger, for that member only', { skip }, async () => {
  const t = await setup({ BLACKOUT_PROGRESS_TOKEN: TOKEN });
  try {
    const { sub, u } = await member(t);
    const other = await member(t);
    const { gameId } = await t.startedGame(2);
    await t.db.pool.query('UPDATE seats SET uid = $2 WHERE game_id = $1 AND seat = 0', [gameId, u.uid]);
    const { state } = await t.stored(gameId);
    await tx(t.db.pool, (c) => awardForEvents(c, gameId, state, [{ type: 'turnEnded', all: { seat: 0 } }, { type: 'gameEnded', all: { winner: 'players' } }] as any));
    const p = (await ask(t, sub)).body;
    assert.deepEqual(p.completed.map((x: any) => [x.id, x.title]), [[`blackout:game:${gameId}`, 'Won a game as a player']]);
    assert.deepEqual([p.totals.games_finished, p.totals.games_won], [1, 1]);
    assert.deepEqual((await ask(t, other.sub)).body.completed, []);
  } finally { await t.close(); }
});

test('migration 014 vouches for old lesson ticks only when the stored game proves them', { skip }, async () => {
  const t = await setup();
  try {
    const { u } = await member(t);
    const pool = t.db.pool;
    const sql = readFileSync('src/server/migrations/014_progress_feed.sql', 'utf8').split(';').find((s) => s.includes('UPDATE tutorial_progress'))!;
    const row = async (lesson: number, sameTime: boolean, events: unknown[]) => {
      const id = (await t.call(u, `/api/tutorial/${lesson}/start`, {})).body.gameId as string;
      for (const e of events) await pool.query('INSERT INTO game_events (game_id, pos, event) SELECT $1, max(pos) + 1, $2 FROM game_events WHERE game_id = $1', [id, JSON.stringify(e)]);
      return async () => { await pool.query(`UPDATE tutorial_progress p SET verified = false, done_at = gs.updated_at + $3 * interval '1 minute' FROM game_state gs WHERE gs.game_id = p.game_id AND p.uid = $1 AND p.lesson = $2`, [u.uid, lesson, sameTime ? 0 : 5]); };
    };
    const hit = { type: 'fixResolved' }, closed = { type: 'gameEnded', all: { winner: null } };
    const set = [await row(1, true, [hit, closed]), await row(2, false, [hit, closed]), await row(3, false, [hit, { type: 'gameEnded', all: { winner: 'gm' } }]), await row(4, true, [closed])];
    for (const f of set) await f(); // starting a lesson closes the one before it, so the times are set at the end
    await pool.query(sql);
    const r = await pool.query('SELECT lesson, verified, done_at IS NOT NULL AS done FROM tutorial_progress WHERE uid = $1 ORDER BY lesson', [u.uid]);
    assert.deepEqual(r.rows.map((x) => [x.verified, x.done]), [[true, true], [false, true], [true, true], [false, true]]);
  } finally { await t.close(); }
});
