process.env.NODE_ENV = 'test'; // the test-only tick route is mounted only under this; each test file runs in its own process
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { skipReason } from './pg.ts';
import { deps, setup } from './gameHarness.ts';
import type { User } from './gameHarness.ts';
import { tick } from '../../src/server/scheduler.ts';
import { setDeadlines } from '../../src/server/actions.ts';
import { createApp } from '../../src/server/main.ts';
import { tx } from '../../src/server/db.ts';
import { loadConfig } from '../../src/server/config.ts';
import { testDb } from './pg.ts';

const skip = await skipReason();
type T = Awaited<ReturnType<typeof setup>>;
const H = 3600_000;
let n = 0;
const key = () => `s-${++n}-${Math.random().toString(36).slice(2)}`;
const later = (ms: number) => new Date(Date.now() + ms);

async function beginTurn(t: T, gameId: string, p: User) {
  const q = await t.call(p, `/api/games/${gameId}/quiz`, {});
  assert.equal(q.status, 200, JSON.stringify(q.body));
  if (!q.body.questionId) return;
  const bank = deps.quiz.byId.get(q.body.questionId)!;
  const a = await t.call(p, `/api/games/${gameId}/quiz/answer`, { questionId: q.body.questionId, choice: q.body.options.indexOf(bank.options[bank.answer]) });
  assert.equal(a.status, 200, JSON.stringify(a.body));
}
const endTurn = (t: T, gameId: string, p: User, k = key()) => t.call(p, `/api/games/${gameId}/actions`, { key: k, action: { t: 'endTurn' } });
const rows = async (t: T, gameId: string) =>
  (await t.db.pool.query('select kind, turn_key, due_at from deadlines where game_id = $1 order by kind', [gameId])).rows as { kind: string; turn_key: string | null; due_at: Date }[];
const byKind = <R extends { kind: string }>(r: R[], k: string): R | undefined => r.find((x) => x.kind === k);

test('turn deadline set on start and moved on each turn', { skip }, async () => {
  const t = await setup();
  try {
    const { players, gameId } = await t.startedGame();
    const r1 = await rows(t, gameId);
    const turn1 = byKind(r1, 'turn')!;
    assert.match(turn1.turn_key!, /^\d+:player_turn:\d+$/);
    assert.ok(Math.abs(turn1.due_at.getTime() - (Date.now() + 24 * H)) < 60_000);
    assert.ok(byKind(r1, 'stale'), 'a stale row from the start');
    const on = await t.onTurnSeat(gameId);
    await beginTurn(t, gameId, players[on]!);
    assert.equal(byKind(await rows(t, gameId), 'turn')!.turn_key, turn1.turn_key, 'a mid-turn action leaves the key alone');
    assert.equal((await endTurn(t, gameId, players[on]!)).status, 200);
    const turn2 = byKind(await rows(t, gameId), 'turn')!;
    assert.notEqual(turn2.turn_key, turn1.turn_key);
    assert.ok(turn2.due_at.getTime() >= turn1.due_at.getTime());
  } finally { await t.close(); }
});

test('tick applies timeout when due', { skip }, async () => {
  const t = await setup();
  try {
    const { gameId } = await t.startedGame();
    assert.equal(await tick(t.db.pool, deps, later(23 * H)), 0, 'not due yet');
    const before = await t.onTurnSeat(gameId);
    assert.equal(await tick(t.db.pool, deps, later(25 * H)), 1);
    const { state } = await t.stored(gameId);
    assert.notEqual(state.turnOrder[state.turnIndex], before);
    assert.equal(state.seats[before].skips, 1);
    assert.equal((await t.db.pool.query(`select count(*)::int n from game_events where game_id = $1 and event->>'type' = 'turnTimedOut'`, [gameId])).rows[0].n, 1);
    assert.equal(await tick(t.db.pool, deps, later(2 * H)), 0, 'the new turn has a fresh deadline');
  } finally { await t.close(); }
});

test('Review Focus 3: player acts just before the timer: the later timeout is a no-op (turn key changed)', { skip }, async () => {
  const t = await setup();
  try {
    const { players, gameId } = await t.startedGame();
    const on = await t.onTurnSeat(gameId);
    // the timer row is due and claimed by a scheduler, but the player acts before the scheduler locks the game
    await t.db.pool.query(`update deadlines set due_at = now() - interval '1 second' where game_id = $1 and kind = 'turn'`, [gameId]);
    const claimed = (await t.db.pool.query(
      `update deadlines set claimed_until = now() + interval '90 seconds' where game_id = $1 and kind = 'turn' returning turn_key`, [gameId])).rows[0];
    await beginTurn(t, gameId, players[on]!);
    assert.equal((await endTurn(t, gameId, players[on]!)).status, 200);
    const mid = await t.stored(gameId);
    const newRow = byKind(await rows(t, gameId), 'turn')!;
    assert.notEqual(newRow.turn_key, claimed.turn_key);
    // the stale claim is acted on now: it must neither time out the next player nor remove their deadline
    assert.equal(await tick(t.db.pool, deps, later(25 * H)), 1, 'the next turn is itself due at +25h: one timeout, for the new turn');
    const after = await t.stored(gameId);
    assert.equal(after.state.seats[on].skips, 0, 'the player who acted was not timed out');
    assert.ok(after.version > mid.version);
    // and with a stale claim only (nothing due for the new turn) nothing applies
    const t2 = await t.startedGame();
    const on2 = await t.onTurnSeat(t2.gameId);
    await t.db.pool.query(`update deadlines set due_at = now() - interval '1 second', claimed_until = null where game_id = $1 and kind = 'turn'`, [t2.gameId]);
    const row0 = byKind(await rows(t, t2.gameId), 'turn')!;
    await beginTurn(t, t2.gameId, t2.players[on2]!);
    await endTurn(t, t2.gameId, t2.players[on2]!);
    const v = (await t.stored(t2.gameId)).version;
    assert.equal(await tick(t.db.pool, deps, later(1000)), 0);
    assert.equal((await t.stored(t2.gameId)).version, v);
    assert.notEqual(byKind(await rows(t, t2.gameId), 'turn')!.turn_key, row0.turn_key);
    assert.ok(byKind(await rows(t, t2.gameId), 'turn'), 'the new turn keeps its deadline');
  } finally { await t.close(); }
});

test('timeout and action racing in parallel: exactly one applies', { skip }, async () => {
  const t = await setup();
  try {
    for (let i = 0; i < 4; i++) {
      const { players, gameId } = await t.startedGame();
      const on = await t.onTurnSeat(gameId);
      await beginTurn(t, gameId, players[on]!);
      await t.db.pool.query(`update deadlines set due_at = now() - interval '1 second' where game_id = $1 and kind = 'turn'`, [gameId]);
      const [a, tk] = await Promise.all([endTurn(t, gameId, players[on]!), tick(t.db.pool, deps, later(1000))]);
      const { state } = await t.stored(gameId);
      const ended = (await t.db.pool.query(`select event->>'type' as ty from game_events where game_id = $1 and event->>'type' in ('turnEnded','turnTimedOut')`, [gameId])).rows.map((r) => r.ty);
      assert.equal(ended.length, 1, `exactly one of the two applied (${a.status}, tick ${tk}) -> ${ended}`);
      assert.equal(state.seats[on].skips, ended[0] === 'turnTimedOut' ? 1 : 0);
      assert.equal(a.status === 200, ended[0] === 'turnEnded');
      assert.equal(tk, ended[0] === 'turnTimedOut' ? 1 : 0);
    }
  } finally { await t.close(); }
});

test('gm timeout runs resolution', { skip }, async () => {
  const t = await setup();
  try {
    const { players, gameId } = await t.startedGame();
    for (let i = 0; i < 2; i++) {
      const on = await t.onTurnSeat(gameId);
      await beginTurn(t, gameId, players[on]!);
      assert.equal((await endTurn(t, gameId, players[on]!)).status, 200);
    }
    const s = (await t.stored(gameId)).state;
    assert.equal(s.phase, 'gm_turn');
    const r = await rows(t, gameId);
    assert.ok(byKind(r, 'gm') && !byKind(r, 'turn'));
    const rot = s.rotation;
    assert.equal(await tick(t.db.pool, deps, later(25 * H)), 1);
    const after = (await t.stored(gameId)).state;
    assert.equal(after.phase, 'player_turn');
    assert.equal(after.rotation, rot + 1);
    assert.equal((await t.db.pool.query(`select count(*)::int n from game_events where game_id = $1 and event->>'type' = 'gmTimedOut'`, [gameId])).rows[0].n, 1);
    const r2 = await rows(t, gameId);
    assert.ok(byKind(r2, 'turn') && !byKind(r2, 'gm'));
  } finally { await t.close(); }
});

test('paused game has no turn deadline', { skip }, async () => {
  const t = await setup();
  try {
    const { gameId } = await t.startedGame();
    assert.ok(byKind(await rows(t, gameId), 'turn'));
    const paused = { ...(await t.stored(gameId)).state, phase: 'paused' };
    await tx(t.db.pool, (c) => setDeadlines(c, gameId, paused));
    const r = await rows(t, gameId);
    assert.ok(!byKind(r, 'turn') && !byKind(r, 'gm'));
    assert.ok(byKind(r, 'stale'), 'the stale clock keeps running');
    assert.equal(await tick(t.db.pool, deps, later(48 * H)), 0);
  } finally { await t.close(); }
});

test('14 days without a player action ends the game', { skip }, async () => {
  const t = await setup();
  try {
    const { players, gameId } = await t.startedGame();
    const on = await t.onTurnSeat(gameId);
    await beginTurn(t, gameId, players[on]!);
    const stale = byKind(await rows(t, gameId), 'stale')!;
    assert.ok(Math.abs(stale.due_at.getTime() - (Date.now() + 14 * 24 * H)) < 60_000, 'pushed out 14 days by the player action');
    assert.equal(await tick(t.db.pool, deps, later(13 * 24 * H)), 1, 'only the turn timeout is due at 13 days');
    assert.equal((await t.stored(gameId)).state.phase, 'player_turn');
    // the timeout was not a player action: 14 days after the last player action the game ends
    assert.equal(await tick(t.db.pool, deps, later(14 * 24 * H + 60_000)), 1);
    const end = await t.stored(gameId);
    assert.equal(end.state.phase, 'ended');
    assert.equal((await t.db.pool.query('select status from games where id = $1', [gameId])).rows[0].status, 'ended');
    assert.equal((await rows(t, gameId)).length, 0);
  } finally { await t.close(); }
});

test('POST /api/test/tick exists under NODE_ENV=test and is a 404 otherwise', { skip }, async () => {
  const t = await setup();
  try {
    const { gameId } = await t.startedGame();
    const u = await t.user('Anyone', ['free']);
    const ok = await t.call(u, '/api/test/tick', { now: later(25 * H).toISOString() });
    assert.deepEqual([ok.status, ok.body], [200, { applied: 1 }]);
    assert.equal((await t.stored(gameId)).state.seats[0].skips + (await t.stored(gameId)).state.seats[1].skips, 1);
    assert.equal((await t.call(u, '/api/test/tick', { now: 'nonsense' })).status, 400);
    process.env.NODE_ENV = 'production';
    try {
      const db = await testDb();
      const cfg = loadConfig({
        BLACKOUT_PUBLIC_ORIGIN: 'https://blackout.example', DATABASE_URL: db.url, BLACKOUT_SESSION_KEY: Buffer.alloc(32, 7).toString('base64'),
        BLACKOUT_OIDC_ISSUER: 'http://127.0.0.1:1/realms/labs', BLACKOUT_OIDC_CLIENT_ID: 'blackout', BLACKOUT_OIDC_CLIENT_SECRET: 'x',
      });
      const server = createApp(db.pool, cfg, deps);
      await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
      const port = (server.address() as import('node:net').AddressInfo).port;
      const res = await fetch(`http://127.0.0.1:${port}/api/test/tick`, { method: 'POST', body: '{}', headers: { 'content-type': 'application/json' } });
      assert.equal(res.status, 404);
      server.closeAllConnections(); await new Promise<void>((r) => server.close(() => r())); await db.drop();
    } finally { process.env.NODE_ENV = 'test'; }
  } finally { await t.close(); }
});
