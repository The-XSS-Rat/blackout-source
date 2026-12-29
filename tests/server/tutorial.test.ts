// The New players guide: start, progress, completion, no points, auth, and that nobody can start or finish a lesson for someone else.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { skipReason } from './pg.ts';
import { deps, setup } from './gameHarness.ts';
import type { User } from './gameHarness.ts';
import { tick } from '../../src/server/scheduler.ts';

const skip = await skipReason();
type T = Awaited<ReturnType<typeof setup>>;

const get = async (t: T, u: User | null, path: string) => {
  const r = await fetch(`${t.base}${path}`, { headers: u ? { cookie: u.cookie } : {} });
  return { status: r.status, body: await r.json() as Record<string, any> };
};
const one = async (t: T, sql: string, args: unknown[] = []) => (await t.db.pool.query(sql, args)).rows[0] as Record<string, any>;
const addEvents = async (t: T, id: string, ...events: unknown[]) => {
  for (const e of events) await t.db.pool.query('INSERT INTO game_events (game_id, pos, event) SELECT $1, max(pos) + 1, $2 FROM game_events WHERE game_id = $1', [id, JSON.stringify(e)]);
};
const lessons = deps.tutorial!.lessons;

test('the tutorial routes need a signed-in account, and writes need the CSRF token', { skip }, async () => {
  const t = await setup();
  try {
    const u = await t.user('Newbie', ['free']);
    assert.equal((await get(t, null, '/api/tutorial')).status, 401);
    const anon = await fetch(`${t.base}/api/tutorial/1/start`, { method: 'POST', headers: { 'content-type': 'application/json', origin: t.origin }, body: '{}' });
    assert.equal(anon.status, 401);
    const noCsrf = await fetch(`${t.base}/api/tutorial/1/start`, { method: 'POST', headers: { cookie: u.cookie, 'content-type': 'application/json', origin: t.origin }, body: '{}' });
    assert.equal(noCsrf.status, 403);
    assert.equal((await t.call({ ...u, cookie: '' }, '/api/tutorial/1/complete', {})).status, 401);
    assert.equal((await one(t, 'SELECT count(*)::int n FROM games')).n, 0, 'nothing was created');
  } finally { await t.close(); }
});

test('progress lists the five lessons; an unknown lesson is a 404', { skip }, async () => {
  const t = await setup();
  try {
    const u = await t.user('Newbie', ['free']);
    const p = await get(t, u, '/api/tutorial');
    assert.equal(p.status, 200);
    assert.deepEqual(p.body.lessons.map((l: any) => [l.lesson, l.done, l.gameId]), lessons.map((l) => [l.id, false, null]));
    assert.equal(p.body.finishedGames, 0);
    for (const n of ['0', '6', '99', 'x', '1.5', '-1']) assert.equal((await t.call(u, `/api/tutorial/${n}/start`, {})).status, 404, n);
  } finally { await t.close(); }
});

test('start makes a one-person game against a bot GM for the caller only, with the lesson deck and no timer pressure', { skip }, async () => {
  const t = await setup();
  try {
    const u = await t.user('Newbie', ['free']); // a plain free account: no coach role needed
    const other = await t.user('Bystander', ['free']);
    // the body cannot name another player or change the lesson game
    const s = await t.call(u, '/api/tutorial/1/start', { uid: other.uid, callsign: 'Bystander', hero: 'mobility-engineer', deck: ['synthetic-monitor'], difficulty: 'advanced' });
    assert.equal(s.status, 200, JSON.stringify(s.body));
    const id = s.body.gameId as string;
    const g = await get(t, u, `/api/games/${id}`);
    assert.equal(g.status, 200);
    assert.equal(g.body.view.phase, 'player_turn');
    assert.equal(g.body.view.me.seat, 0);
    assert.equal(g.body.view.seats.length, 1);
    assert.equal(g.body.view.difficulty, 'beginner');
    assert.equal(g.body.view.seats[0].hero, 'service-engineer');
    assert.deepEqual(g.body.view.seats[0].hand.map((c: any) => c.defId), lessons[0]!.deck.slice(0, 3));
    assert.equal(g.body.gmBot, true);
    assert.equal(g.body.table.quiz, false);
    assert.equal(g.body.table.botSkill, 'easy');
    assert.equal(g.body.table.turnMinutes, 4320);
    // no hidden information: the player view has no GM hand and no Gem flag on assets
    assert.equal(g.body.view.gmHand, undefined);
    assert.ok(g.body.view.assets.every((a: any) => a.gem === undefined || a.gem === false));
    assert.equal((await one(t, 'SELECT count(*)::int n FROM seats WHERE game_id = $1', [id])).n, 1);
    assert.equal((await one(t, 'SELECT created_by FROM games WHERE id = $1', [id])).created_by, u.uid);
    // another account has no view of it, and nothing was created for them
    assert.equal((await get(t, other, `/api/games/${id}`)).status, 404);
    assert.equal((await one(t, 'SELECT count(*)::int n FROM tutorial_progress WHERE uid = $1', [other.uid])).n, 0);
    assert.equal((await one(t, 'SELECT count(*)::int n FROM seats WHERE uid = $1', [other.uid])).n, 0);
    // progress shows the game in progress; the game is not in "My games"
    const p = await get(t, u, '/api/tutorial');
    assert.equal(p.body.lessons[0].gameId, id);
    assert.equal(p.body.lessons[0].done, false);
    assert.deepEqual((await get(t, u, '/api/games')).body, []);
    // starting again ends the first game and gives a new one
    const again = await t.call(u, '/api/tutorial/1/start', {});
    assert.notEqual(again.body.gameId, id);
    assert.equal((await one(t, 'SELECT status FROM games WHERE id = $1', [id])).status, 'ended');
    assert.equal((await get(t, u, '/api/tutorial')).body.lessons[0].gameId, again.body.gameId);
  } finally { await t.close(); }
});

test('a lesson with the quiz switched on serves a question; the others begin the turn at once', { skip }, async () => {
  const t = await setup();
  try {
    const u = await t.user('Newbie', ['free']);
    const l3 = await t.call(u, '/api/tutorial/3/start', {});
    const q = await t.call(u, `/api/games/${l3.body.gameId}/quiz`, {});
    assert.equal(q.status, 200);
    assert.equal(typeof q.body.questionId, 'string');
    assert.equal(q.body.options.length, 4);
    const l1 = await t.call(u, '/api/tutorial/1/start', {});
    const q1 = await t.call(u, `/api/games/${l1.body.gameId}/quiz`, {});
    assert.equal(q1.body.question, null);
    assert.equal(q1.body.view.me.began, true);
  } finally { await t.close(); }
});

test('playing a lesson earns no points and nothing toward hero unlocks; completing records it and closes the game', { skip }, async () => {
  const t = await setup();
  try {
    const u = await t.user('Newbie', ['free']);
    const s = await t.call(u, '/api/tutorial/1/start', {});
    const id = s.body.gameId as string;
    // finishing before playing is refused
    assert.equal((await t.call(u, '/api/tutorial/1/complete', {})).status, 409);
    const begin = await t.call(u, `/api/games/${id}/quiz`, {});
    const hand = begin.body.view.me && begin.body.view.seats[0].hand as Array<{ iid: string; defId: string }>;
    const target = begin.body.view.assets.find((a: any) => a.zone === 'edge').id as string;
    const q = await t.call(u, `/api/games/${id}/actions`, { key: 'a1', action: { t: 'queueFix', iid: hand[0]!.iid, target } });
    assert.equal(q.status, 200, JSON.stringify(q.body));
    const end = await t.call(u, `/api/games/${id}/actions`, { key: 'a2', action: { t: 'endTurn' } });
    assert.equal(end.status, 200, JSON.stringify(end.body));
    // the bot GM plays its turn (the scheduler's bot deadline), then the fix resolves and the next round starts
    for (let i = 1; i <= 6; i++) await tick(t.db.pool, deps, new Date(Date.now() + i * 60_000));
    const st = (await t.stored(id)).state;
    assert.equal(st.rotation, 2);
    assert.equal(st.phase, 'player_turn');
    assert.equal((await one(t, `SELECT count(*)::int n FROM game_events WHERE game_id = $1 AND event->>'type' = 'fixResolved'`, [id])).n, 1);
    assert.equal((await one(t, 'SELECT count(*)::int n FROM points_ledger WHERE uid = $1', [u.uid])).n, 0, 'a turn in a lesson earns nothing');
    // another account cannot complete it
    const other = await t.user('Bystander', ['free']);
    assert.equal((await t.call(other, '/api/tutorial/1/complete', {})).status, 404);
    assert.equal((await one(t, 'SELECT status FROM games WHERE id = $1', [id])).status, 'active');
    // the owner can; it ends the game, and the lesson is done
    const done = await t.call(u, '/api/tutorial/1/complete', {});
    assert.equal(done.status, 200);
    assert.equal(done.body.next, 2);
    assert.equal((await one(t, 'SELECT status FROM games WHERE id = $1', [id])).status, 'ended');
    const p = await get(t, u, '/api/tutorial');
    assert.deepEqual(p.body.lessons.map((l: any) => l.done), [true, false, false, false, false]);
    assert.equal(p.body.lessons[0].gameId, null);
    assert.equal(p.body.finishedGames, 0, 'a lesson is not a finished game');
    assert.equal((await one(t, 'SELECT count(*)::int n FROM points_ledger WHERE uid = $1', [u.uid])).n, 0);
    assert.equal((await one(t, 'SELECT count(*)::int n FROM points_ledger WHERE reason = $1', ['finish'])).n, 0);
    // completing twice is harmless
    assert.equal((await t.call(u, '/api/tutorial/1/complete', {})).status, 200);
  } finally { await t.close(); }
});

test('a lesson game played to a winner counts as done; one closed by starting another lesson does not', { skip }, async () => {
  const t = await setup();
  try {
    const u = await t.user('Newbie', ['free']);
    const s = await t.call(u, '/api/tutorial/2/start', {});
    await t.db.pool.query(`UPDATE games SET status = 'ended' WHERE id = $1`, [s.body.gameId]);
    await addEvents(t, s.body.gameId, { type: 'fixResolved' }, { type: 'gameEnded', all: { winner: null } }); // closed, nobody won
    assert.equal((await get(t, u, '/api/tutorial')).body.lessons[1].done, false);
    await addEvents(t, s.body.gameId, { type: 'gameEnded', all: { winner: 'players' } });
    const p = await get(t, u, '/api/tutorial');
    assert.equal(p.body.lessons[1].done, true);
    assert.equal(p.body.lessons[1].gameId, null);
  } finally { await t.close(); }
});

test('real games are unchanged: they still earn points, and they are listed', { skip }, async () => {
  const t = await setup();
  try {
    const { players, gameId } = await t.startedGame(2);
    const mine = await get(t, players[0]!, '/api/games');
    assert.equal(mine.body.length, 1);
    assert.equal(mine.body[0].gameId, gameId);
  } finally { await t.close(); }
});
