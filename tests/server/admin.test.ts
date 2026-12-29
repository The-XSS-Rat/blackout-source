// I1: the admin view lives on its own route, is recorded, and bars the admin from playing in that game.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { skipReason } from './pg.ts';
import { setup } from './gameHarness.ts';
import type { User } from './gameHarness.ts';

const skip = await skipReason();
type T = Awaited<ReturnType<typeof setup>>;

const get = async (t: T, u: User, path: string) => {
  const r = await fetch(`${t.base}${path}`, { headers: { cookie: u.cookie } });
  return { status: r.status, body: await r.json() as any };
};
const views = async (t: T, gameId: string) => (await t.db.pool.query('SELECT uid, first_at FROM game_admin_views WHERE game_id = $1', [gameId])).rows as { uid: string; first_at: Date }[];

test('GET /api/games/:id serves only seated players and the GM; an admin gets 404 and nothing is recorded', { skip }, async () => {
  const t = await setup();
  try {
    const { gm, players, gameId } = await t.startedGame(2);
    const admin = await t.user('Admin1', ['admin']);
    const coach = await t.user('Coach2', ['coach']);
    assert.equal((await get(t, admin, `/api/games/${gameId}`)).status, 404);
    assert.equal((await get(t, coach, `/api/games/${gameId}`)).status, 404);
    assert.equal((await views(t, gameId)).length, 0);
    for (const u of [gm, ...players]) {
      const r = await get(t, u, `/api/games/${gameId}`);
      assert.equal(r.status, 200);
      assert.equal(r.body.gmName, 'CoachCarl');
      assert.deepEqual(r.body.seatNames, { 0: 'Player0', 1: 'Player1' });
    }
  } finally { await t.close(); }
});

test('GET /api/admin/games/:id: admin only, not for the GM or a seated admin, recorded once, no hands', { skip }, async () => {
  const t = await setup();
  try {
    const { gm, players, gameId } = await t.startedGame(2);
    const admin = await t.user('Admin1', ['admin']);
    const path = `/api/admin/games/${gameId}`;
    assert.equal((await get(t, gm, path)).status, 403);
    assert.equal((await get(t, players[0]!, path)).status, 403);
    assert.equal((await get(t, admin, `/api/admin/games/00000000-0000-0000-0000-000000000000`)).status, 404);
    assert.equal((await get(t, admin, `/api/admin/games/not-a-uuid`)).status, 404);
    assert.equal((await views(t, gameId)).length, 0);
    const r = await get(t, admin, path);
    assert.equal(r.status, 200);
    const text = JSON.stringify(r.body.view);
    assert.ok(!/"p\d+"/.test(text) && !text.includes('"hand"') && !text.includes('"trades"'));
    assert.deepEqual(r.body.seatNames, { 0: 'Player0', 1: 'Player1' });
    const first = await views(t, gameId);
    assert.deepEqual(first.map((x) => x.uid), [admin.uid]);
    await get(t, admin, path);
    const again = await views(t, gameId);
    assert.equal(again.length, 1);
    assert.equal(again[0]!.first_at.getTime(), first[0]!.first_at.getTime(), 'first_at is kept');
    // an admin who is the game's GM or holds a seat uses the normal route: 404 here, and nothing is recorded
    const gmAdmin = await t.user('GmAdmin', ['admin', 'coach']);
    const g = await t.call(gmAdmin, '/api/games', { type: 'open', maxSeats: 4, difficulty: 'beginner', roundCap: 5, turnHours: 24, gmHero: 'the-tangled-core' });
    assert.equal((await get(t, gmAdmin, `/api/admin/games/${g.body.gameId}`)).status, 404);
    assert.equal((await views(t, g.body.gameId)).length, 0);
  } finally { await t.close(); }
});

test('an admin who has used the admin view cannot join the game (403 admin_viewed); one who has not can', { skip }, async () => {
  const t = await setup();
  try {
    const gm = await t.user('CoachCarl', ['coach']);
    const g = await t.call(gm, '/api/games', { type: 'open', maxSeats: 4, difficulty: 'beginner', roundCap: 5, turnHours: 24, gmHero: 'the-tangled-core' });
    const gameId = g.body.gameId as string;
    const code = ((await t.call(gm, `/api/games/${gameId}/invites`, { uses: 5, expiresDays: 7 })).body.url as string).split('/join/')[1]!;
    const peeker = await t.user('Peeker', ['admin']);
    const other = await t.user('OtherAdmin', ['admin']);
    assert.equal((await get(t, peeker, `/api/admin/games/${gameId}`)).status, 200);
    const j = await t.call(peeker, `/api/invites/${code}/join`, { hero: 'service-engineer' });
    assert.deepEqual([j.status, j.body], [403, { error: 'admin_viewed' }]);
    assert.equal((await t.db.pool.query('SELECT 1 FROM seats WHERE game_id = $1 AND uid = $2', [gameId, peeker.uid])).rowCount, 0);
    assert.equal((await t.call(other, `/api/invites/${code}/join`, { hero: 'service-engineer' })).status, 200);
    // the admin cannot take the GM role either: the GM is fixed at creation and no route reassigns it
    const row = (await t.db.pool.query('SELECT gm_uid FROM games WHERE id = $1', [gameId])).rows[0];
    assert.equal(row.gm_uid, gm.uid);
  } finally { await t.close(); }
});
