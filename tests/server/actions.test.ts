import { test } from 'node:test';
import assert from 'node:assert/strict';
import { skipReason } from './pg.ts';
import { deps, setup } from './gameHarness.ts';
import type { User } from './gameHarness.ts';

const skip = await skipReason();
type T = Awaited<ReturnType<typeof setup>>;

/** The seat on turn answers its quiz (rightly) so its turn has begun. */
async function beginTurn(t: T, gameId: string, p: User, correct = true) {
  const q = await t.call(p, `/api/games/${gameId}/quiz`, {});
  assert.equal(q.status, 200, JSON.stringify(q.body));
  let choice = 0;
  if (q.body.questionId) {
    const bank = deps.quiz.byId.get(q.body.questionId)!;
    const right = bank.options[bank.answer];
    choice = q.body.options.indexOf(right);
    if (!correct) choice = (choice + 1) % 4;
    const a = await t.call(p, `/api/games/${gameId}/quiz/answer`, { questionId: q.body.questionId, choice });
    assert.equal(a.status, 200, JSON.stringify(a.body));
    return a.body;
  }
  return q.body;
}
let n = 0;
const key = () => `k-${++n}-${Math.random().toString(36).slice(2)}`;

test('actor comes from the seat, not the request', { skip }, async () => {
  const t = await setup();
  try {
    const { gm, players, gameId } = await t.startedGame();
    const on = await t.onTurnSeat(gameId);
    const me = players[on]!, other = players[1 - on]!;
    // a body that names an actor is ignored: the seat on turn is still just that player, so a GM action is refused
    const sneaky = await t.call(me, `/api/games/${gameId}/actions`, { key: key(), actor: { kind: 'gm' }, action: { t: 'gmEndTurn' } });
    assert.deepEqual([sneaky.status, sneaky.body], [400, { error: 'bad_action' }]);
    // "actor" nested in the action is refused by the strict schema
    const nested = await t.call(me, `/api/games/${gameId}/actions`, { key: key(), action: { t: 'endTurn', actor: { kind: 'player', seat: on } } });
    assert.equal(nested.status, 400);
    // another seat claiming the turn gets the engine's answer
    const wrong = await t.call(other, `/api/games/${gameId}/actions`, { key: key(), actor: { kind: 'player', seat: on }, seat: on, action: { t: 'endTurn' } });
    assert.deepEqual([wrong.status, wrong.body], [422, { error: 'not_your_turn' }]);
    // the GM account sends a player action: it is the GM actor, which the engine refuses
    const gmSends = await t.call(gm, `/api/games/${gameId}/actions`, { key: key(), action: { t: 'endTurn' } });
    assert.equal(gmSends.status, 400);
    // client may not send beginTurn, join, timeout or endGame
    for (const a of [{ t: 'beginTurn', quizCorrect: true }, { t: 'join', hero: 'service-engineer', deck: [] }, { t: 'timeout' }, { t: 'endGame' }, { t: 'back' }]) {
      assert.equal((await t.call(me, `/api/games/${gameId}/actions`, { key: key(), action: a })).status, 400, a.t);
    }
    // an account with no seat: 404
    const stranger = await t.user('Stranger', ['free']);
    assert.equal((await t.call(stranger, `/api/games/${gameId}/actions`, { key: key(), action: { t: 'endTurn' } })).status, 404);
  } finally { await t.close(); }
});

test('Review Focus 1: duplicate key returns the first result and applies once', { skip }, async () => {
  const t = await setup();
  try {
    const { players, gameId } = await t.startedGame();
    const on = await t.onTurnSeat(gameId);
    await beginTurn(t, gameId, players[on]!);
    const k = key();
    const first = await t.call(players[on]!, `/api/games/${gameId}/actions`, { key: k, action: { t: 'endTurn' } });
    assert.equal(first.status, 200, JSON.stringify(first.body));
    const v1 = (await t.stored(gameId)).version, e1 = await t.eventCount(gameId);
    const again = await t.call(players[on]!, `/api/games/${gameId}/actions`, { key: k, action: { t: 'endTurn' } });
    assert.equal(again.status, 200); // re-applied it would be not_your_turn
    assert.equal(again.body.ok, true);
    assert.equal((await t.stored(gameId)).version, v1);
    assert.equal(await t.eventCount(gameId), e1);
    assert.equal((await t.db.pool.query('select count(*)::int n from action_keys')).rows[0].n, 1);
  } finally { await t.close(); }
});

test('two concurrent actions on one game serialise', { skip }, async () => {
  const t = await setup();
  try {
    const seqRun = await t.startedGame();
    const parRun = await t.startedGame();
    const run = async (g: typeof seqRun, parallel: boolean) => {
      const on = await t.onTurnSeat(g.gameId);
      await beginTurn(t, g.gameId, g.players[on]!);
      const send = (p: User) => t.call(p, `/api/games/${g.gameId}/actions`, { key: key(), action: { t: 'endTurn' } });
      const res = parallel
        ? await Promise.all([send(g.players[on]!), send(g.players[on]!), send(g.players[1 - on]!)])
        : [await send(g.players[on]!), await send(g.players[on]!), await send(g.players[1 - on]!)];
      return { res, st: await t.stored(g.gameId), events: await t.eventCount(g.gameId) };
    };
    const s = await run(seqRun, false), p = await run(parRun, true);
    assert.deepEqual(p.res.map((r) => r.status).sort(), [200, 422, 422]);
    assert.deepEqual(s.res.map((r) => r.status).sort(), [200, 422, 422]);
    assert.equal(p.st.version, s.st.version);
    assert.equal(p.events, s.events);
    const strip = (x: any) => ({ turnIndex: x.turnIndex, rotation: x.rotation, phase: x.phase, began: x.seats.map((q: any) => q.began), nextSeq: x.nextSeq });
    assert.deepEqual(strip(p.st.state), strip(s.st.state));
    const pos = (await t.db.pool.query('select pos from game_events where game_id = $1 order by pos', [parRun.gameId])).rows.map((r) => r.pos);
    assert.deepEqual(pos, pos.map((_, i) => i)); // no gaps, no doubles
  } finally { await t.close(); }
});

test('rule error writes nothing', { skip }, async () => {
  const t = await setup();
  try {
    const { players, gameId } = await t.startedGame();
    const on = await t.onTurnSeat(gameId);
    const before = await t.stored(gameId), e0 = await t.eventCount(gameId);
    const r = await t.call(players[on]!, `/api/games/${gameId}/actions`, { key: 'k-fail', action: { t: 'endTurn' } }); // turn not begun
    assert.deepEqual([r.status, r.body], [422, { error: 'must_begin_turn' }]);
    const bad = await t.call(players[on]!, `/api/games/${gameId}/actions`, { key: 'k-fail2', action: { t: 'queueFix', iid: 'p999', target: 'nowhere' } });
    assert.equal(bad.status, 422);
    const after = await t.stored(gameId);
    assert.equal(after.version, before.version);
    assert.deepEqual(after.state, before.state);
    assert.equal(await t.eventCount(gameId), e0);
    assert.equal((await t.db.pool.query('select count(*)::int n from action_keys')).rows[0].n, 0);
    // the key is still free: the same key can be used for a valid action
    await beginTurn(t, gameId, players[on]!);
    assert.equal((await t.call(players[on]!, `/api/games/${gameId}/actions`, { key: 'k-fail', action: { t: 'endTurn' } })).status, 200);
  } finally { await t.close(); }
});

test('response view is the caller\'s own view (GM gets the GM view)', { skip }, async () => {
  const t = await setup();
  try {
    const { gm, players, gameId } = await t.startedGame();
    for (let i = 0; i < 2; i++) {
      const on = await t.onTurnSeat(gameId);
      const body = await beginTurn(t, gameId, players[on]!);
      const v = body.view;
      assert.equal(v.me.seat, on);
      assert.equal(v.me.began, true);
      assert.ok(v.seats[on].hand.length > 0);
      assert.deepEqual(v.events, []);
      const end = await t.call(players[on]!, `/api/games/${gameId}/actions`, { key: key(), action: { t: 'endTurn' } });
      assert.equal(end.status, 200, JSON.stringify(end.body));
    }
    const { state } = await t.stored(gameId);
    assert.equal(state.phase, 'gm_turn');
    const r = await t.call(gm, `/api/games/${gameId}/actions`, { key: key(), action: { t: 'gmEndTurn' } });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const text = JSON.stringify(r.body.view);
    assert.equal(r.body.view.me, undefined);
    assert.ok(r.body.view.gmHand);
    for (const s of r.body.view.seats) { assert.equal(s.hand, undefined); assert.equal(s.hero, undefined); }
    assert.ok(!/"p\d+"/.test(text), 'no player card id in the GM view');
  } finally { await t.close(); }
});

test('deadlines follow the phase: turn row set, and moved only when the turn changes', { skip }, async () => {
  const t = await setup();
  try {
    const { players, gameId } = await t.startedGame();
    const row = async () => (await t.db.pool.query(`select kind, turn_key, due_at from deadlines where game_id = $1 order by kind`, [gameId])).rows;
    const r0 = (await row()).filter((r) => r.kind === 'turn');
    assert.equal(r0.length, 1); // the stale row (from start, Task 6) is checked elsewhere
    const on = await t.onTurnSeat(gameId);
    await beginTurn(t, gameId, players[on]!);
    const r1 = await row();
    assert.equal(r1.find((r) => r.kind === 'turn')!.due_at.getTime(), r0[0].due_at.getTime()); // an action in the same turn does not extend it
    await t.call(players[on]!, `/api/games/${gameId}/actions`, { key: key(), action: { t: 'endTurn' } });
    const r2 = await row();
    assert.notEqual(r2.find((r) => r.kind === 'turn')!.turn_key, r0[0].turn_key);
    assert.ok(r2.some((r) => r.kind === 'stale'));
  } finally { await t.close(); }
});

test('proposeTrade.to is an integer seat: propose then accept works; strings and names are 400; self-trade is 422', { skip }, async () => {
  const t = await setup();
  try {
    const { players, gameId } = await t.startedGame();
    const on = await t.onTurnSeat(gameId);
    await beginTurn(t, gameId, players[on]!);
    const other = 1 - on;
    const hands = (await t.stored(gameId)).state.seats;
    const give = [hands[on].hand[0].iid], take = [hands[other].hand[0].iid];
    const send = (u: User, to: unknown, g = give, tk = take) => t.call(u, `/api/games/${gameId}/actions`, { key: key(), action: { t: 'proposeTrade', to, give: g, take: tk } });
    for (const bad of ['1', 'constructor', '__proto__', 1.5, -1, 20, null, [1]]) {
      const r = await send(players[on]!, bad);
      assert.equal(r.status, 400, `to=${JSON.stringify(bad)} -> ${r.status}`);
      assert.deepEqual(r.body, { error: 'bad_action' });
    }
    const self = await send(players[on]!, on);
    assert.equal(self.status, 422, JSON.stringify(self.body));
    const ok = await send(players[on]!, other);
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    const trades = (await t.stored(gameId)).state.trades;
    assert.equal(trades.length, 1);
    const acc = await t.call(players[other]!, `/api/games/${gameId}/actions`, { key: key(), action: { t: 'acceptTrade', tradeId: trades[0].id } });
    assert.equal(acc.status, 200, JSON.stringify(acc.body));
    assert.equal((await t.stored(gameId)).state.trades.length, 0);
  } finally { await t.close(); }
});

test('an away seat comes back through its own route; the GM cannot use it', { skip }, async () => {
  const t = await setup();
  try {
    const { gm, players, gameId } = await t.startedGame();
    await t.db.pool.query(`update game_state set state = jsonb_set(state, '{seats,1,away}', 'true') where game_id = $1`, [gameId]);
    assert.equal((await t.stored(gameId)).state.seats[1].away, true);
    assert.equal((await t.call(gm, `/api/games/${gameId}/back`, {})).status, 422);
    const back = await t.call(players[1]!, `/api/games/${gameId}/back`, {});
    assert.equal(back.status, 200, JSON.stringify(back.body));
    assert.equal((await t.stored(gameId)).state.seats[1].away, false);
    // already present: a no-op
    assert.equal((await t.call(players[0]!, `/api/games/${gameId}/back`, {})).status, 200);
  } finally { await t.close(); }
});

test('equip and gmInstall are accepted over the wire: optional replace, strict fields', { skip }, async () => {
  const t = await setup();
  try {
    const { gm, players, gameId } = await t.startedGame();
    const on = await t.onTurnSeat(gameId);
    const me = players[on]!;
    await beginTurn(t, gameId, me);
    // put a gear card in the hand of the seat on turn (the deal is random)
    await t.db.pool.query(
      `UPDATE game_state SET state = jsonb_set(jsonb_set(state, '{seats,${on},hand}', (state->'seats'->${on}->'hand') || '[{"iid":"wire-g1","defId":"field-engineers-toolkit"}]'::jsonb), '{seats,${on},stars}', '10') WHERE game_id = $1`, [gameId]);
    const send = (u: User, action: unknown) => t.call(u, `/api/games/${gameId}/actions`, { key: key(), action });
    assert.deepEqual((await send(me, { t: 'equip', iid: 'wire-g1', extra: 1 })).body, { error: 'bad_action' });
    assert.deepEqual((await send(me, { t: 'equip', iid: 'wire-g1', replace: 5 })).body, { error: 'bad_action' });
    assert.deepEqual((await send(me, { t: 'equip' })).body, { error: 'bad_action' });
    assert.deepEqual((await send(me, { t: 'equip', iid: 'wire-g1', replace: 'nope' })).body, { error: 'not_allowed' });
    const ok = await send(me, { t: 'equip', iid: 'wire-g1' });
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    assert.deepEqual((await t.stored(gameId)).state.seats[on].gear.map((c: { iid: string }) => c.iid), ['wire-g1']);
    // the GM's install is a GM-only action: not_in_hand shows it passed the strict check and reached the engine
    assert.deepEqual((await send(gm, { t: 'gmInstall', iid: 'nope', replace: 'x' })).status, 422);
    assert.deepEqual((await send(me, { t: 'gmInstall', iid: 'wire-g1' })).body, { error: 'bad_action' });
  } finally { await t.close(); }
});

test('heroActive and gmHeroActive are accepted over the wire: optional qid, seat, order, asset; strict fields', { skip }, async () => {
  const t = await setup();
  try {
    const { gm, players, gameId } = await t.startedGame();
    const on = await t.onTurnSeat(gameId);
    const me = players[on]!;
    await beginTurn(t, gameId, me);
    const send = (u: User, action: unknown) => t.call(u, `/api/games/${gameId}/actions`, { key: key(), action });
    // strict shape: unknown field, wrong types, out-of-range seat
    assert.deepEqual((await send(me, { t: 'heroActive', extra: 1 })).body, { error: 'bad_action' });
    assert.deepEqual((await send(me, { t: 'heroActive', qid: 5 })).body, { error: 'bad_action' });
    assert.deepEqual((await send(me, { t: 'heroActive', seat: 'x' })).body, { error: 'bad_action' });
    assert.deepEqual((await send(me, { t: 'heroActive', seat: -1 })).body, { error: 'bad_action' });
    assert.deepEqual((await send(me, { t: 'heroActive', order: 'a' })).body, { error: 'bad_action' });
    assert.deepEqual((await send(me, { t: 'heroActive', order: [1] })).body, { error: 'bad_action' });
    // well-formed reaches the engine: boost and scry refuse the made-up target or order (422 bad_target); drawNow ignores them and works
    const hero = (await t.stored(gameId)).state.seats[on].hero as string;
    const instant = deps.content.heroes.get(hero)!.active.instant.e;
    const bare = await send(me, { t: 'heroActive', qid: 'nope', seat: 1, order: ['nope'] });
    if (instant === 'drawNow') assert.equal(bare.status, 200, JSON.stringify(bare.body));
    else assert.deepEqual([bare.status, bare.body], [422, { error: 'bad_target' }], `${hero}/${instant}`);
    // the GM action is GM-only and strict
    assert.deepEqual((await send(me, { t: 'gmHeroActive' })).body, { error: 'bad_action' });
    assert.deepEqual((await send(gm, { t: 'gmHeroActive', asset: 5 })).body, { error: 'bad_action' });
    assert.deepEqual((await send(gm, { t: 'gmHeroActive', extra: 1 })).body, { error: 'bad_action' });
    assert.equal((await send(gm, { t: 'gmHeroActive' })).status, 422); // wrong phase: it is a player turn, but the action was accepted by the whitelist
  } finally { await t.close(); }
});

test('gmRollback and gmBlindSpot are accepted over the wire: exact fields, GM only', { skip }, async () => {
  const t = await setup();
  try {
    const { gm, players, gameId } = await t.startedGame();
    const send = (u: User, action: unknown) => t.call(u, `/api/games/${gameId}/actions`, { key: key(), action });
    // strict shape
    assert.deepEqual((await send(gm, { t: 'gmRollback', iid: 'x' })).body, { error: 'bad_action' });
    assert.deepEqual((await send(gm, { t: 'gmRollback', iid: 'x', qid: 5 })).body, { error: 'bad_action' });
    assert.deepEqual((await send(gm, { t: 'gmRollback', iid: 'x', qid: 'q', extra: 1 })).body, { error: 'bad_action' });
    assert.deepEqual((await send(gm, { t: 'gmBlindSpot', iid: 'x' })).body, { error: 'bad_action' });
    assert.deepEqual((await send(gm, { t: 'gmBlindSpot', iid: 'x', target: 5 })).body, { error: 'bad_action' });
    assert.deepEqual((await send(gm, { t: 'gmBlindSpot', iid: 'x', target: 'a', replace: 'b' })).body, { error: 'bad_action' });
    // GM only
    assert.deepEqual((await send(players[0]!, { t: 'gmRollback', iid: 'x', qid: 'q' })).body, { error: 'bad_action' });
    assert.deepEqual((await send(players[0]!, { t: 'gmBlindSpot', iid: 'x', target: 'a' })).body, { error: 'bad_action' });
    // well-formed reaches the engine (it is a player turn, so the engine says wrong_phase)
    assert.deepEqual(await send(gm, { t: 'gmRollback', iid: 'x', qid: 'q' }).then((r) => [r.status, r.body]), [422, { error: 'wrong_phase' }]);
    assert.deepEqual(await send(gm, { t: 'gmBlindSpot', iid: 'x', target: 'a' }).then((r) => [r.status, r.body]), [422, { error: 'wrong_phase' }]);
  } finally { await t.close(); }
});
