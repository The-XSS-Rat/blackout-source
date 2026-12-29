process.env.NODE_ENV = 'test';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { skipReason } from './pg.ts';
import { deps, setup } from './gameHarness.ts';
import { tick } from '../../src/server/scheduler.ts';

const skip = await skipReason();
type T = Awaited<ReturnType<typeof setup>>;
const H = 3600_000;
const gmOf = async (t: T, id: string) => (await t.db.pool.query('select gm_uid from games where id = $1', [id])).rows[0].gm_uid as string;
const audits = async (t: T, id: string, action: string) =>
  (await t.db.pool.query(`select actor, detail from audit_log where subject_type = 'game' and subject_id = $1 and action = $2`, [id, action])).rows;
const hand = (t: T, admin: Awaited<ReturnType<T['user']>>, id: string, callsign: unknown) => t.call(admin, `/api/admin/games/${id}/gm`, { callsign });

test('admin hands the GM seat to a coach: GM changes, audit row written, old GM loses access', { skip }, async () => {
  const t = await setup();
  try {
    const { gm, gameId } = await t.startedGame();
    const admin = await t.user('Admin1', ['admin']);
    const coach = await t.user('Coach9', ['coach']);
    const r = await hand(t, admin, gameId, 'coach9'); // callsigns match ignoring case
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(await gmOf(t, gameId), coach.uid);
    const a = await audits(t, gameId, 'game.gm.handover');
    assert.equal(a.length, 1);
    assert.equal(a[0].actor, admin.uid);
    assert.equal(a[0].detail.from, gm.uid);
    assert.equal(a[0].detail.to, coach.uid);
    const get = (u: typeof gm) => fetch(`${t.base}/api/games/${gameId}`, { headers: { cookie: u.cookie } });
    assert.equal((await get(coach)).status, 200);
    assert.equal((await get(gm)).status, 404);
  } finally { await t.close(); }
});

test('handover also works for an admin target and in a lobby', { skip }, async () => {
  const t = await setup();
  try {
    const gm = await t.user('CoachCarl', ['coach']);
    const g = await t.call(gm, '/api/games', { type: 'open', maxSeats: 4, difficulty: 'beginner', roundCap: 10, turnHours: 24, gmHero: 'the-tangled-core' });
    const gameId = g.body.gameId as string;
    const admin = await t.user('Admin1', ['admin']);
    const admin2 = await t.user('Admin2', ['admin']);
    assert.equal((await hand(t, admin, gameId, 'Admin2')).status, 200);
    assert.equal(await gmOf(t, gameId), admin2.uid);
  } finally { await t.close(); }
});

test('handover refusals: non-admin 403, unknown 404, bad body 400, free role 403, seated 409, current GM 409, viewed board 403', { skip }, async () => {
  const t = await setup();
  try {
    const { gm, players, gameId } = await t.startedGame();
    const admin = await t.user('Admin1', ['admin']);
    const coach = await t.user('Coach9', ['coach']);
    assert.equal((await hand(t, gm, gameId, 'Coach9')).status, 403, 'a coach (even the GM) cannot hand over');
    assert.equal((await hand(t, players[0]!, gameId, 'Coach9')).status, 403);
    assert.equal((await hand(t, admin, gameId, 'NoSuchPerson')).status, 404);
    assert.equal((await hand(t, admin, gameId, 42)).status, 400);
    assert.equal((await hand(t, admin, '00000000-0000-0000-0000-000000000000', 'Coach9')).status, 404);
    assert.equal((await hand(t, admin, gameId, 'Player1')).status, 403, 'a free account may not be GM');
    // a seated coach
    const seatedCoach = await t.user('Coach8', ['coach']);
    await t.db.pool.query(`insert into seats (game_id, seat, uid) values ($1, 9, $2)`, [gameId, seatedCoach.uid]);
    assert.equal((await hand(t, admin, gameId, 'Coach8')).status, 409);
    assert.equal((await hand(t, admin, gameId, 'CoachCarl')).status, 409, 'already the GM');
    // an admin who has viewed the board
    const peeker = await t.user('Peeker', ['admin']);
    assert.equal((await fetch(`${t.base}/api/admin/games/${gameId}`, { headers: { cookie: peeker.cookie } })).status, 200);
    assert.equal((await hand(t, admin, gameId, 'Peeker')).status, 403);
    assert.equal(await gmOf(t, gameId), gm.uid, 'nothing changed');
    assert.equal((await audits(t, gameId, 'game.gm.handover')).length, 0);
    void coach;
  } finally { await t.close(); }
});

test('handover of a finished game is refused', { skip }, async () => {
  const t = await setup();
  try {
    const { gameId } = await t.startedGame();
    const admin = await t.user('Admin1', ['admin']);
    await t.user('Coach9', ['coach']);
    assert.equal((await t.call(admin, `/api/games/${gameId}/end`, {})).status, 200);
    const r = await hand(t, admin, gameId, 'Coach9');
    assert.equal(r.status, 409, JSON.stringify(r.body));
  } finally { await t.close(); }
});

test('two racing handovers: one wins, one is refused or lands after it, never both seated wrong', { skip }, async () => {
  const t = await setup();
  try {
    const { gameId } = await t.startedGame();
    const admin = await t.user('Admin1', ['admin']);
    const c1 = await t.user('Coach1', ['coach']);
    const c2 = await t.user('Coach2', ['coach']);
    const rs = await Promise.all([hand(t, admin, gameId, 'Coach1'), hand(t, admin, gameId, 'Coach2')]);
    assert.deepEqual(rs.map((r) => r.status), [200, 200], 'serialised: both apply, one after the other');
    const gm = await gmOf(t, gameId);
    assert.ok(gm === c1.uid || gm === c2.uid);
    assert.equal((await audits(t, gameId, 'game.gm.handover')).length, 2);
  } finally { await t.close(); }
});

async function missGmTurn(t: T, gameId: string): Promise<void> {
  for (let i = 0; i < 10; i++) {
    const { state } = await t.stored(gameId);
    if (state.phase === 'gm_turn') break;
    await tick(t.db.pool, deps, new Date(Date.now() + 25 * H));
  }
  assert.equal((await t.stored(gameId)).state.phase, 'gm_turn');
  await tick(t.db.pool, deps, new Date(Date.now() + 25 * H));
}

test('scheduler counts missed GM turns and timed-out turns; admins are told after 2 in a row; handover resets', { skip }, async () => {
  const t = await setup();
  try {
    const { gameId } = await t.startedGame();
    const admin = await t.user('Admin1', ['admin']);
    await t.user('Coach9', ['coach']);
    const row = async () => (await t.db.pool.query('select gm_missed, gm_timeouts, player_timeouts, gm_missed_notified_at from games where id = $1', [gameId])).rows[0];
    const list = async () => (await (await fetch(`${t.base}/api/admin/games`, { headers: { cookie: admin.cookie } })).json() as any[]).find((g) => g.gameId === gameId);
    await missGmTurn(t, gameId);
    let r = await row();
    assert.equal(r.gm_missed, 1);
    assert.equal(r.gm_timeouts, 1);
    assert.ok(r.player_timeouts >= 2, 'both players timed out first');
    assert.equal(r.gm_missed_notified_at, null, 'one miss: no notice');
    assert.equal((await list()).gmMissed, 1);
    assert.equal((await audits(t, gameId, 'game.gm.missed')).length, 0);
    await missGmTurn(t, gameId);
    r = await row();
    assert.equal(r.gm_missed, 2);
    assert.notEqual(r.gm_missed_notified_at, null);
    assert.equal((await audits(t, gameId, 'game.gm.missed')).length, 1);
    const l = await list();
    assert.equal(l.gmMissed, 2);
    assert.equal(l.gmMissedAlert, true);
    assert.equal((await hand(t, admin, gameId, 'Coach9')).status, 200);
    r = await row();
    assert.equal(r.gm_missed, 0, 'a new GM starts clean');
    assert.equal(r.gm_missed_notified_at, null);
  } finally { await t.close(); }
});
