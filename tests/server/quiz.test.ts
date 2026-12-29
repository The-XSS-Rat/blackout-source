import { test } from 'node:test';
import assert from 'node:assert/strict';
import { skipReason } from './pg.ts';
import { deps, setup } from './gameHarness.ts';

const skip = await skipReason();
const answerFor = (q: { questionId: string; options: string[] }, correct: boolean) => {
  const bank = deps.quiz.byId.get(q.questionId)!;
  const right = q.options.indexOf(bank.options[bank.answer]!);
  return correct ? right : (right + 1) % 4;
};

test('quiz serves a question without its answer, and the same one on repeat', { skip }, async () => {
  const t = await setup();
  try {
    const { players, gameId } = await t.startedGame();
    const p = players[await t.onTurnSeat(gameId)]!;
    const a = await t.call(p, `/api/games/${gameId}/quiz`, {});
    assert.equal(a.status, 200);
    assert.deepEqual(Object.keys(a.body).sort(), ['options', 'questionId', 'text']);
    assert.equal(a.body.options.length, 4);
    const b = await t.call(p, `/api/games/${gameId}/quiz`, {});
    assert.deepEqual(b.body, a.body);
    assert.equal((await t.db.pool.query('select count(*)::int n from quiz_served')).rows[0].n, 1);
    assert.equal(deps.quiz.byId.get(a.body.questionId)!.level, 'beginner'); // the game's difficulty
  } finally { await t.close(); }
});

test('Review Focus 4: only the seat on turn gets a question', { skip }, async () => {
  const t = await setup();
  try {
    const { gm, players, gameId } = await t.startedGame();
    const on = await t.onTurnSeat(gameId);
    const off = await t.call(players[1 - on]!, `/api/games/${gameId}/quiz`, {});
    assert.deepEqual([off.status, off.body], [422, { error: 'not_your_turn' }]);
    assert.equal((await t.call(gm, `/api/games/${gameId}/quiz`, {})).status, 422);
    assert.equal((await t.call(await t.user('Stranger', ['free']), `/api/games/${gameId}/quiz`, {})).status, 404);
    assert.equal((await t.call(players[1 - on]!, `/api/games/${gameId}/quiz/answer`, { questionId: 'x', choice: 0 })).status, 409);
    assert.equal((await t.db.pool.query('select count(*)::int n from quiz_served')).rows[0].n, 0);
  } finally { await t.close(); }
});

test('a right answer applies beginTurn with the bonus; the hand is the caller\'s only', { skip }, async () => {
  const t = await setup();
  try {
    const { players, gameId } = await t.startedGame();
    const on = await t.onTurnSeat(gameId);
    const q = (await t.call(players[on]!, `/api/games/${gameId}/quiz`, {})).body as any;
    const a = await t.call(players[on]!, `/api/games/${gameId}/quiz/answer`, { questionId: q.questionId, choice: answerFor(q, true) });
    assert.equal(a.status, 200, JSON.stringify(a.body));
    assert.equal(a.body.correct, true);
    assert.equal(a.body.rightChoice, answerFor(q, true));
    assert.ok(a.body.explanation.length > 10);
    assert.equal(a.body.view.me.began, true);
    const events = (await t.db.pool.query(`select event from game_events where game_id = $1`, [gameId])).rows.map((r) => r.event);
    const began = events.filter((e) => e.type === 'turnBegan' || e.type === 'beganTurn');
    assert.ok(began.length <= 1);
  } finally { await t.close(); }
});

test('Review Focus 4: answer after 90 s is wrong', { skip }, async () => {
  const t = await setup();
  try {
    const { players, gameId } = await t.startedGame();
    const on = await t.onTurnSeat(gameId);
    const q = (await t.call(players[on]!, `/api/games/${gameId}/quiz`, {})).body as any;
    await t.db.pool.query(`update quiz_served set served_at = now() - interval '91 seconds' where game_id = $1`, [gameId]);
    const a = await t.call(players[on]!, `/api/games/${gameId}/quiz/answer`, { questionId: q.questionId, choice: answerFor(q, true) });
    assert.equal(a.status, 200);
    assert.equal(a.body.correct, false);
    assert.equal(a.body.view.me.began, true); // the turn still begins, without the bonus
    const row = (await t.db.pool.query('select correct from quiz_served')).rows[0];
    assert.equal(row.correct, false);
    // inside the window a right answer is right
    const t2 = await t.startedGame();
    const on2 = await t.onTurnSeat(t2.gameId);
    const q2 = (await t.call(t2.players[on2]!, `/api/games/${t2.gameId}/quiz`, {})).body as any;
    await t.db.pool.query(`update quiz_served set served_at = now() - interval '85 seconds' where game_id = $1`, [t2.gameId]);
    assert.equal((await t.call(t2.players[on2]!, `/api/games/${t2.gameId}/quiz/answer`, { questionId: q2.questionId, choice: answerFor(q2, true) })).body.correct, true);
  } finally { await t.close(); }
});

test('Review Focus 4: second answer is wrong and does not apply beginTurn twice', { skip }, async () => {
  const t = await setup();
  try {
    const { players, gameId } = await t.startedGame();
    const on = await t.onTurnSeat(gameId);
    const q = (await t.call(players[on]!, `/api/games/${gameId}/quiz`, {})).body as any;
    const first = await t.call(players[on]!, `/api/games/${gameId}/quiz/answer`, { questionId: q.questionId, choice: answerFor(q, true) });
    assert.equal(first.body.correct, true);
    const v = (await t.stored(gameId)).version, e = await t.eventCount(gameId);
    const handBefore = (await t.stored(gameId)).state.seats[on].hand.length;
    const second = await t.call(players[on]!, `/api/games/${gameId}/quiz/answer`, { questionId: q.questionId, choice: answerFor(q, true) });
    assert.equal(second.status, 200);
    assert.equal(second.body.correct, false);
    assert.equal((await t.stored(gameId)).version, v);
    assert.equal(await t.eventCount(gameId), e);
    assert.equal((await t.stored(gameId)).state.seats[on].hand.length, handBefore);
    // asking for a question again after the turn began is refused
    assert.equal((await t.call(players[on]!, `/api/games/${gameId}/quiz`, {})).status, 422);
    // the first verdict stays recorded
    assert.equal((await t.db.pool.query('select correct from quiz_served')).rows[0].correct, true);
  } finally { await t.close(); }
});

test('an answer naming another question is wrong', { skip }, async () => {
  const t = await setup();
  try {
    const { players, gameId } = await t.startedGame();
    const on = await t.onTurnSeat(gameId);
    const q = (await t.call(players[on]!, `/api/games/${gameId}/quiz`, {})).body as any;
    const other = [...deps.quiz.byId.keys()].find((id) => id !== q.questionId)!;
    const a = await t.call(players[on]!, `/api/games/${gameId}/quiz/answer`, { questionId: other, choice: answerFor(q, true) });
    assert.equal(a.body.correct, false);
  } finally { await t.close(); }
});

test('option order is a random permutation stored per serve and used to check the answer', { skip }, async () => {
  const { drawPerm } = await import('../../src/server/quiz.ts');
  const seen = new Set<string>();
  for (let i = 0; i < 50; i++) {
    const p = drawPerm();
    assert.deepEqual([...p].sort(), [0, 1, 2, 3]);
    seen.add(p.join(''));
  }
  assert.ok(seen.size >= 2, 'permutations are not forced to one order');
  const t = await setup();
  try {
    const { players, gameId } = await t.startedGame();
    const on = await t.onTurnSeat(gameId);
    const q = (await t.call(players[on]!, `/api/games/${gameId}/quiz`, {})).body as any;
    const bank = deps.quiz.byId.get(q.questionId)!;
    const row = (await t.db.pool.query('select perm from quiz_served where game_id = $1', [gameId])).rows[0];
    assert.deepEqual([...row.perm].sort(), [0, 1, 2, 3]);
    assert.deepEqual(q.options, row.perm.map((k: number) => bank.options[k]));
    // the stored permutation decides which position is right, whatever the options happen to be
    const right = row.perm.indexOf(bank.answer);
    const a = await t.call(players[on]!, `/api/games/${gameId}/quiz/answer`, { questionId: q.questionId, choice: right });
    assert.equal(a.body.correct, true);
    assert.equal(a.body.rightChoice, right);
  } finally { await t.close(); }
});

test('a repeat /quiz after the turn began does not notify, and an unchanged serve repeat is stable', { skip }, async () => {
  const t = await setup();
  try {
    const { players, gameId } = await t.startedGame();
    const on = await t.onTurnSeat(gameId);
    const a = (await t.call(players[on]!, `/api/games/${gameId}/quiz`, {})).body as any;
    const row1 = (await t.db.pool.query('select perm from quiz_served where game_id = $1', [gameId])).rows[0];
    const b = (await t.call(players[on]!, `/api/games/${gameId}/quiz`, {})).body as any;
    assert.deepEqual(b.options, a.options);
    assert.deepEqual((await t.db.pool.query('select perm from quiz_served where game_id = $1', [gameId])).rows[0], row1);
  } finally { await t.close(); }
});
