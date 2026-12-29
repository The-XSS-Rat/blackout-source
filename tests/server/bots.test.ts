// Bots: admins add computer players, a bot can be the Game Master, settings change how bots and timers behave.
process.env.NODE_ENV = 'test';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { skipReason } from './pg.ts';
import { deps, setup } from './gameHarness.ts';
import { tick } from '../../src/server/scheduler.ts';

const skip = await skipReason();
type T = Awaited<ReturnType<typeof setup>>;
const later = (ms: number) => new Date(Date.now() + ms);
const H = 3600_000;

/** Ticks the scheduler (clock moved past every bot delay) until nothing applies or `max` ticks. */
async function drive(t: T, max = 400): Promise<number> {
  let total = 0;
  for (let i = 0; i < max; i++) {
    const n = await tick(t.db.pool, deps, later(60_000));
    if (n === 0) break;
    total += n;
  }
  return total;
}

test('a game of bots plays itself to the end: bot players and the auto GM', { skip }, async () => {
  const t = await setup();
  try {
    const admin = await t.user('AdminAda', ['admin']);
    const g = await t.call(admin, '/api/games', {
      type: 'open', maxSeats: 4, difficulty: 'beginner', roundCap: 3, turnMinutes: 10, gmHero: 'the-tangled-core',
      bots: 3, settings: { gmMode: 'auto', botDelay: 0 }, start: true,
    });
    assert.equal(g.status, 200, JSON.stringify(g.body));
    const id = g.body.gameId as string;
    const st0 = await t.stored(id);
    assert.equal(st0.state.phase, 'player_turn');
    assert.equal(st0.state.seats.length, 3);
    const seats = (await t.db.pool.query('select seat, bot from seats where game_id = $1 order by seat', [id])).rows;
    assert.deepEqual(seats.map((r) => r.bot), [true, true, true]);
    await drive(t);
    const end = await t.stored(id);
    assert.equal(end.state.phase, 'ended', `phase ${end.state.phase} rotation ${end.state.rotation}`);
    assert.ok(end.state.winner === 'players' || end.state.winner === 'gm');
    const gmEvents = (await t.db.pool.query(`select count(*)::int n from game_events where game_id = $1 and event->>'type' = 'gmTurnEnded'`, [id])).rows[0].n;
    assert.ok(gmEvents >= 1, 'the auto GM ended its turns');
  } finally { await t.close(); }
});

test('play vs bots: a bot is the GM, the creator holds seat 0 and never sees the Gem', { skip }, async () => {
  const t = await setup();
  try {
    const coach = await t.user('CoachCora', ['coach']);
    const g = await t.call(coach, '/api/games', {
      mode: 'play', hero: 'service-engineer', type: 'open', maxSeats: 3, difficulty: 'beginner', roundCap: 2, turnMinutes: 5,
      gmHero: 'the-tangled-core', gemZone: 'core', bots: 2, start: true,
    });
    assert.equal(g.status, 200, JSON.stringify(g.body));
    const id = g.body.gameId as string;
    const st = await t.stored(id);
    assert.equal(st.state.seats.length, 3);
    assert.equal(st.state.config.gemZone, undefined, 'a seated creator cannot place the Gem');
    const r = await fetch(`${t.base}/api/games/${id}`, { headers: { cookie: coach.cookie } });
    const body = await r.json() as Record<string, any>;
    assert.equal(r.status, 200);
    assert.ok(body.view.me, 'the creator gets a player view');
    assert.equal(body.gmBot, true);
    assert.equal(body.hostSeat, 0);
    assert.deepEqual(body.bots, [1, 2]);
    assert.ok(body.view.assets.every((a: Record<string, unknown>) => !('gem' in a)), 'no Gem in the player view');
    // listed in the creator's games
    const list = await (await fetch(`${t.base}/api/games`, { headers: { cookie: coach.cookie } })).json() as Array<Record<string, unknown>>;
    assert.equal(list.find((x) => x.gameId === id)?.role, 'player');
  } finally { await t.close(); }
});

test('add and remove bots in the lobby; only bot seats can be removed; settings validate', { skip }, async () => {
  const t = await setup();
  try {
    const gm = await t.user('CoachCal', ['coach']);
    const g = await t.call(gm, '/api/games', { type: 'open', maxSeats: 4, difficulty: 'beginner', roundCap: 5, turnHours: 24, gmHero: 'the-tangled-core' });
    const id = g.body.gameId as string;
    assert.equal((await t.call(gm, `/api/games/${id}/bots`, { count: 2 })).status, 200);
    const inv = await t.call(gm, `/api/games/${id}/invites`, { uses: 5, expiresDays: 7 });
    const p = await t.user('Human1', ['free']);
    assert.equal((await t.call(p, `/api/invites/${inv.body.url.split('/join/')[1]}/join`, { hero: 'service-engineer' })).status, 200);
    assert.equal((await t.call(gm, `/api/games/${id}/bots/remove`, { seat: 2 })).status, 422, 'a person is not a bot');
    assert.equal((await t.call(p, `/api/games/${id}/bots/remove`, { seat: 0 })).status, 403, 'a free player cannot');
    assert.equal((await t.call(gm, `/api/games/${id}/bots/remove`, { seat: 0 })).status, 200);
    const seats = (await t.db.pool.query('select seat, bot, uid from seats where game_id = $1 order by seat', [id])).rows;
    assert.deepEqual(seats.map((r) => [r.seat, r.bot]), [[0, true], [1, false]]);
    assert.equal(seats[1].uid, p.uid);
    const st = await t.stored(id);
    assert.deepEqual(st.state.seats.map((x: { seat: number }) => x.seat), [0, 1]);
    // settings
    assert.equal((await t.call(gm, `/api/games/${id}/settings`, { gmMode: 'robot' })).status, 400);
    assert.equal((await t.call(gm, `/api/games/${id}/settings`, { evil: true })).status, 400);
    assert.equal((await t.call(gm, `/api/games/${id}/settings`, { gmMode: 'late', autopilot: true, quiz: false, turnMinutes: 3, botSkill: 'hard' })).status, 200);
    const row = (await t.db.pool.query('select settings, turn_minutes from games where id = $1', [id])).rows[0];
    assert.equal(row.turn_minutes, 3);
    assert.deepEqual([row.settings.gmMode, row.settings.autopilot, row.settings.quiz, row.settings.botSkill], ['late', true, false, 'hard']);
    // admin list
    const admin = await t.user('AdminAl', ['admin']);
    const list = await (await fetch(`${t.base}/api/admin/games`, { headers: { cookie: admin.cookie } })).json() as Array<Record<string, any>>;
    const mine = list.find((x) => x.gameId === id)!;
    assert.equal(mine.bots, 1);
    assert.equal(mine.seats, 2);
    assert.equal((await fetch(`${t.base}/api/admin/games`, { headers: { cookie: gm.cookie } })).status, 403);
  } finally { await t.close(); }
});

test('quiz off begins the turn at once; autopilot plays a late turn; late GM mode plays an expired GM turn', { skip }, async () => {
  const t = await setup();
  try {
    const { gm, players, gameId } = await t.startedGame(2);
    assert.equal((await t.call(gm, `/api/games/${gameId}/settings`, { quiz: false, autopilot: true, gmMode: 'late' })).status, 200);
    const on = await t.onTurnSeat(gameId);
    const q = await t.call(players[on]!, `/api/games/${gameId}/quiz`, {});
    assert.equal(q.status, 200);
    assert.equal(q.body.question, null);
    assert.equal((await t.stored(gameId)).state.seats[on].began, true);
    // the first player's timer runs out: autopilot plays the turn instead of skipping it
    assert.equal(await tick(t.db.pool, deps, later(25 * H)), 1);
    const s1 = await t.stored(gameId);
    assert.equal(s1.state.seats[on].skips, 0, 'not counted as a skip');
    assert.notEqual(s1.state.turnOrder[s1.state.turnIndex], on);
    // the second also runs out, then the GM: the bot plays the GM turn
    await tick(t.db.pool, deps, later(50 * H));
    await tick(t.db.pool, deps, later(75 * H));
    const s2 = await t.stored(gameId);
    assert.equal(s2.state.rotation, 2, `phase ${s2.state.phase}`);
    const timedOut = (await t.db.pool.query(`select count(*)::int n from game_events where game_id = $1 and event->>'type' = 'gmTimedOut'`, [gameId])).rows[0].n;
    assert.equal(timedOut, 0);
  } finally { await t.close(); }
});
