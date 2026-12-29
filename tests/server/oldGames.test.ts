import { test } from 'node:test';
import assert from 'node:assert/strict';
import { skipReason } from './pg.ts';
import { deps, setup } from './gameHarness.ts';
import { tick } from '../../src/server/scheduler.ts';
import { endOldGames } from '../../src/server/oldGames.ts';

const skip = await skipReason();
type T = Awaited<ReturnType<typeof setup>>;
const old = (t: T, id: string) => t.db.pool.query(`update games set content_hash = 'old' where id = $1`, [id]);
const status = async (t: T, id: string) => (await t.db.pool.query('select status from games where id = $1', [id])).rows[0].status as string;
const count = async (t: T, table: string, id: string) => (await t.db.pool.query(`select count(*)::int n from ${table} where game_id = $1`, [id])).rows[0].n as number;

test('a running game and a lobby of an old card set end without a winner; a current game is left alone', { skip }, async () => {
  const t = await setup();
  try {
    const running = await t.startedGame();
    const current = await t.startedGame();
    const made = await t.call(await t.user('CoachLobby', ['coach']), '/api/games', { type: 'open', maxSeats: 4, difficulty: 'beginner', roundCap: 10, turnHours: 24, gmHero: 'the-tangled-core' });
    const lobby = made.body.gameId as string;
    await old(t, running.gameId);
    await old(t, lobby);
    const before = { events: await count(t, 'game_events', running.gameId), seats: await count(t, 'seats', running.gameId) };
    const points = (await t.db.pool.query('select count(*)::int n from points_ledger')).rows[0].n;

    assert.equal(await endOldGames(t.db.pool, deps), 2);
    assert.deepEqual([await status(t, running.gameId), await status(t, lobby), await status(t, current.gameId)], ['ended', 'ended', 'active']);
    assert.equal(await count(t, 'deadlines', running.gameId), 0);
    assert.ok(await count(t, 'deadlines', current.gameId) > 0);
    // nothing is deleted, nobody wins, no points are handed out
    assert.equal(await count(t, 'game_events', running.gameId), before.events + 1);
    assert.equal(await count(t, 'seats', running.gameId), before.seats);
    assert.equal((await t.db.pool.query('select count(*)::int n from points_ledger')).rows[0].n, points);

    // the player can still open it, and is told why it closed
    const seen = await fetch(`${t.base}/api/games/${running.gameId}`, { headers: { cookie: running.players[0]!.cookie } });
    assert.equal(seen.status, 200);
    const { view } = await seen.json() as { view: { phase: string; winner: string | null; events: { type: string; data: object }[] } };
    assert.deepEqual([view.phase, view.winner], ['ended', null]);
    const last = view.events.at(-1)!;
    assert.deepEqual([last.type, last.data], ['gameEnded', { winner: null, reason: 'cards_changed' }]);

    assert.equal(await endOldGames(t.db.pool, deps), 0, 'a second run finds nothing');
  } finally { await t.close(); }
});

test('the scheduler leaves an old game alone and logs no error, and still runs the others', { skip }, async () => {
  const t = await setup();
  const errors: unknown[] = [];
  const real = console.error;
  try {
    const stuck = await t.startedGame();
    const fine = await t.startedGame();
    await old(t, stuck.gameId);
    console.error = (...a: unknown[]) => { errors.push(a); };
    assert.equal(await tick(t.db.pool, deps, new Date(Date.now() + 25 * 3600_000)), 1);
    assert.deepEqual(errors, []);
    const timedOut = async (id: string) => (await t.db.pool.query(`select count(*)::int n from game_events where game_id = $1 and event->>'type' = 'turnTimedOut'`, [id])).rows[0].n;
    assert.deepEqual([await timedOut(stuck.gameId), await timedOut(fine.gameId)], [0, 1]);
  } finally { console.error = real; await t.close(); }
});

test('an admin can end a game of an old card set by hand', { skip }, async () => {
  const t = await setup();
  try {
    const { gameId } = await t.startedGame();
    await old(t, gameId);
    const admin = await t.user('AdminAda', ['admin']);
    assert.equal((await t.call(admin, `/api/games/${gameId}/end`, {})).status, 200);
    assert.equal(await status(t, gameId), 'ended');
  } finally { await t.close(); }
});
