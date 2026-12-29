import { test } from 'node:test';
import assert from 'node:assert/strict';
import { seededDice } from '../../src/rules/dice.ts';
import { applyAction } from '../../src/rules/actions.ts';
import type { Action, Actor, RuleError } from '../../src/rules/actions.ts';
import { createGame } from '../../src/rules/state.ts';
import type { CardInstance, GameConfig, GameState } from '../../src/rules/state.ts';
import { gmPassives, nextTurnStars } from '../../src/rules/effects.ts';
import { viewFor } from '../../src/rules/views.ts';
import { testContent, testDeck, testHero } from '../helpers.ts';

const content = testContent();
const SYS: Actor = { kind: 'system' };
const GM: Actor = { kind: 'gm' };
const P = (seat: number): Actor => ({ kind: 'player', seat });

function step(s: GameState, actor: Actor, a: Action, seed = 1): GameState {
  const r = applyAction(s, actor, a, content, seededDice(seed));
  assert.ok(r.ok, `expected ok, got ${r.ok ? '' : r.error}`);
  return r.state;
}
function fails(s: GameState, actor: Actor, a: Action, error: RuleError, seed = 1): void {
  const r = applyAction(s, actor, a, content, seededDice(seed));
  assert.deepEqual(r.ok ? 'ok' : r.error, error);
}
function lobby(players: number, over: Partial<GameConfig> = {}): GameState {
  let s = createGame({ type: 'open', maxSeats: 20, difficulty: 'beginner', roundCap: 10, gmHero: testHero('gm'), gmDeck: testDeck('gm'), ...over }, content);
  for (let i = 0; i < players; i++) s = step(s, SYS, { t: 'join', hero: testHero('player'), deck: testDeck('player') });
  return s;
}
function startedGame(players: number, seed = 7): GameState {
  return step(lobby(players), GM, { t: 'start' }, seed);
}
const cur = (s: GameState): number => s.turnOrder[s.turnIndex]!;
function card(iid: string, defId: string): CardInstance { return { iid, defId }; }
function begun(s: GameState): GameState { return step(s, P(cur(s)), { t: 'beginTurn', quizCorrect: false }); }
function withHand(s: GameState, hand: CardInstance[]): GameState {
  const n = structuredClone(s);
  n.seats[cur(n)]!.hand = hand;
  return n;
}

test('start needs two players', () => {
  fails(lobby(1), GM, { t: 'start' }, 'not_enough_players');
});

test('member game full at 5', () => {
  const s = lobby(5, { type: 'member', maxSeats: 5 });
  fails(s, SYS, { t: 'join', hero: testHero('player'), deck: testDeck('player') }, 'game_full');
});

test('late join allowed in rotation 3, refused in rotation 4', () => {
  const s = startedGame(3);
  const r3 = { ...structuredClone(s), rotation: 3 };
  const joined = applyAction(r3, SYS, { t: 'join', hero: testHero('player'), deck: testDeck('player') }, content, seededDice(2));
  assert.ok(joined.ok);
  if (joined.ok) {
    const ev = joined.events[0]!;
    assert.equal(ev.type, 'joined');
    assert.deepEqual(ev.all, { seat: 3 });
    assert.equal(joined.state.turnOrder.at(-1), 3);
    assert.equal(joined.state.seats[3]!.stars, content.balance.playerStartStars + 2 * content.balance.playerStarGrowth);
    assert.equal(joined.state.seats[3]!.hand.length, 3);
  }
  fails({ ...structuredClone(s), rotation: 4 }, SYS, { t: 'join', hero: testHero('player'), deck: testDeck('player') }, 'join_closed');
});

test('member games refuse late join', () => {
  const s = step(lobby(3, { type: 'member', maxSeats: 5 }), GM, { t: 'start' });
  fails(s, SYS, { t: 'join', hero: testHero('player'), deck: testDeck('player') }, 'join_closed');
});

test('start deals 3 cards and the round 1 stars to everyone', () => {
  const s = startedGame(4);
  assert.equal(s.phase, 'player_turn');
  assert.equal(s.rotation, 1);
  assert.equal(s.playersAtLastGmTurn, 4);
  for (const seat of s.seats) {
    assert.equal(seat.hand.length, 3);
    assert.equal(seat.stars, 4);
  }
  assert.deepEqual([...s.turnOrder].sort(), [0, 1, 2, 3]);
  const ids = s.seats.flatMap((x) => [...x.hand, ...x.deck]).concat(s.gmDeck).map((c) => c.iid);
  assert.equal(new Set(ids).size, ids.length);
  assert.ok(s.seats.every((x) => x.deck.every((c) => c.iid.startsWith('p'))));
  assert.ok(s.gmDeck.every((c) => c.iid.startsWith('g')));
});

test('beginTurn: stars refill, +3 cards; quizCorrect gives +4', () => {
  const s = startedGame(2);
  const a = step(s, P(cur(s)), { t: 'beginTurn', quizCorrect: false });
  assert.equal(a.seats[cur(s)]!.stars, 4);
  assert.equal(a.seats[cur(s)]!.hand.length, 6);
  const b = step(s, P(cur(s)), { t: 'beginTurn', quizCorrect: true });
  assert.equal(b.seats[cur(s)]!.hand.length, 7);
  fails(a, P(cur(a)), { t: 'beginTurn', quizCorrect: false }, 'already_began');
});

test('stars refill to a maximum that grows each round, whatever was left over', () => {
  for (const left of [0, 3, 9]) for (const [rotation, want] of [[1, 4], [2, 5], [3, 6], [9, 8]] as const) {
    const s = startedGame(2);
    s.rotation = rotation;
    s.seats[cur(s)]!.stars = left;
    assert.equal(begun(s).seats[cur(s)]!.stars, want);
  }
});

test('the view tells a player what their next turn starts with', () => {
  const s = startedGame(2);
  const me = cur(s);
  const next = (x: GameState): number => nextTurnStars(viewFor(x, { kind: 'player', seat: me }), content);
  assert.equal(next(s), 4); // this round's turn has not begun
  const b = begun(s);
  assert.equal(next(b), 5);
  b.seats[me]!.pendingStars = 2;
  assert.equal(next(b), 7);
  const e = step({ ...b, seats: b.seats.map((x) => ({ ...x, hand: [] })) }, P(me), { t: 'endTurn' });
  assert.equal(next(e), 7); // the turn has passed, so still next round's
});

test('bonus stars come on top of the refill, up to the cap of 10', () => {
  const s = startedGame(2);
  s.seats[cur(s)]!.pendingStars = 9;
  assert.equal(begun(s).seats[cur(s)]!.stars, 10);
  assert.equal(begun(s).seats[cur(s)]!.pendingStars, 0);
});

test('out-of-turn action -> not_your_turn; action before beginTurn -> must_begin_turn', () => {
  const s = startedGame(3);
  const other = s.turnOrder[1]!;
  fails(s, P(other), { t: 'beginTurn', quizCorrect: false }, 'not_your_turn');
  fails(s, P(other), { t: 'endTurn' }, 'not_your_turn');
  fails(s, P(cur(s)), { t: 'endTurn' }, 'must_begin_turn');
  fails(s, P(cur(s)), { t: 'release', iids: [] }, 'must_begin_turn');
});

test('actions outside their phase', () => {
  fails(lobby(2), P(0), { t: 'beginTurn', quizCorrect: false }, 'wrong_phase');
  const s = startedGame(2);
  fails(s, GM, { t: 'start' }, 'wrong_phase');
  fails(s, GM, { t: 'gmEndTurn' }, 'wrong_phase');
  fails({ ...structuredClone(s), phase: 'ended' }, SYS, { t: 'join', hero: testHero('player'), deck: testDeck('player') }, 'wrong_phase');
});

test('queueFix on a distribution asset at start -> unreachable; without stars -> not_enough_stars', () => {
  let s = begun(startedGame(2));
  const distribution = s.assets.find((a) => a.zone === 'distribution')!.id;
  const web = s.assets.find((a) => a.zone === 'edge')!.id;
  s = withHand(s, [card('p900', 'load-balancer-rebalance')]);
  fails(s, P(cur(s)), { t: 'queueFix', iid: 'p900', target: distribution }, 'unreachable');
  fails(s, P(cur(s)), { t: 'queueFix', iid: 'p900', target: 'nope' }, 'unknown_target');
  fails(s, P(cur(s)), { t: 'queueFix', iid: 'p1', target: web }, 'not_in_hand');
  s.seats[cur(s)]!.stars = 0;
  fails(s, P(cur(s)), { t: 'queueFix', iid: 'p900', target: web }, 'not_enough_stars');
});

test('queueFix pays, queues, and the event has only a players part', () => {
  let s = begun(startedGame(2));
  const web = s.assets.find((a) => a.zone === 'edge')!.id;
  s = withHand(s, [card('p900', 'load-balancer-rebalance')]);
  const r = applyAction(s, P(cur(s)), { t: 'queueFix', iid: 'p900', target: web }, content, seededDice(3));
  assert.ok(r.ok);
  if (!r.ok) return;
  const seat = r.state.seats[cur(s)]!;
  assert.equal(seat.hand.length, 0);
  assert.equal(seat.stars, 4 - 3);
  assert.equal(r.state.queue.length, 1);
  assert.match(r.state.queue[0]!.qid, /^[0-9a-f]{8}$/);
  const ev = r.events[0]!;
  assert.equal(ev.all, undefined);
  assert.equal(ev.gm, undefined);
  assert.deepEqual(ev.players, { seat: cur(s), card: 'load-balancer-rebalance', target: web, qid: r.state.queue[0]!.qid });
});

test('combine loadBalancerRebalance + reverse-lookup-repair + syntheticMonitor -> end-to-end-service-restore in hand, parts in discard', () => {
  let s = begun(startedGame(2));
  s = withHand(s, [card('p901', 'load-balancer-rebalance'), card('p902', 'reverse-lookup-repair'), card('p903', 'synthetic-monitor'), card('p904', 'synthetic-monitor')]);
  fails(s, P(cur(s)), { t: 'combine', recipe: 'end-to-end-service-restore', parts: ['p901', 'p902', 'p904', 'p903'] }, 'unknown_recipe');
  fails(s, P(cur(s)), { t: 'combine', recipe: 'end-to-end-service-restore', parts: ['p901', 'p902', 'p999'] }, 'not_in_hand');
  fails(s, P(cur(s)), { t: 'combine', recipe: 'switching-loop-meltdown', parts: ['p901'] }, 'unknown_recipe');
  const n = step(s, P(cur(s)), { t: 'combine', recipe: 'end-to-end-service-restore', parts: ['p901', 'p902', 'p903'] });
  const seat = n.seats[cur(s)]!;
  assert.deepEqual(seat.hand.map((c) => c.defId), ['synthetic-monitor', 'end-to-end-service-restore']);
  assert.deepEqual(n.seats[cur(s)]!.discard.map((c) => c.iid), ['p901', 'p902', 'p903']);
  assert.equal(seat.stars, 4);
});

test('check gem writes checkKnown for players; check def writes the SNAG range', () => {
  let s = begun(startedGame(2));
  const gem = s.assets.find((a) => a.gem)!.id;
  s = withHand(s, [card('p910', 'topology-discovery'), card('p911', 'ping-test')]);
  const r = applyAction(s, P(cur(s)), { t: 'check', iid: 'p910', target: gem }, content, seededDice(1));
  assert.ok(r.ok);
  if (!r.ok) return;
  assert.deepEqual(r.state.checkKnown[gem], { gem: true });
  assert.deepEqual(r.events[0]!.players, { seat: cur(s), target: gem, result: { gem: true } });
  assert.equal(r.events[0]!.gm, undefined);
  assert.equal(r.events[0]!.all, undefined);
  assert.equal(r.state.seats[cur(s)]!.discard.length, 1);
  const d = step(r.state, P(cur(s)), { t: 'check', iid: 'p911', target: gem });
  // The GM hero's passive SNAG counts on every asset of its domain, snagged or not.
  const bonus = gmPassives(r.state, content).snagPower(r.state.assets.find((a) => a.id === gem)!.domain);
  assert.deepEqual(d.checkKnown[gem], { gem: true, snagPower: [bonus, bonus] });
});

test('resource adds pending stars for next turn', () => {
  let s = begun(startedGame(2));
  s = withHand(s, [card('p920', 'rent-spare-bandwidth')]);
  const n = step(s, P(cur(s)), { t: 'resource', iid: 'p920' });
  const seat = n.seats[cur(s)]!;
  assert.equal(seat.stars, 3);
  assert.ok(seat.pendingStars >= 2 && seat.pendingStars <= 4);
});

test('release is free and moves cards to discard', () => {
  let s = begun(startedGame(2));
  const iids = s.seats[cur(s)]!.hand.slice(0, 2).map((c) => c.iid);
  const n = step(s, P(cur(s)), { t: 'release', iids });
  assert.equal(n.seats[cur(s)]!.hand.length, 4);
  assert.equal(n.seats[cur(s)]!.stars, 4);
  assert.equal(n.seats[cur(s)]!.discard.length, 2);
});

test('endTurn with 8 cards -> hand_over_limit; with 7 it advances and enters GM turn after the last seat', () => {
  let s = begun(startedGame(2));
  s = withHand(s, Array.from({ length: 8 }, (_, i) => card(`p${950 + i}`, 'synthetic-monitor')));
  fails(s, P(cur(s)), { t: 'endTurn' }, 'hand_over_limit');
  s.seats[cur(s)]!.hand.pop();
  const first = cur(s);
  let n = step(s, P(first), { t: 'endTurn' });
  assert.equal(n.phase, 'player_turn');
  assert.notEqual(cur(n), first);
  n = step(begun(n), P(cur(n)), { t: 'endTurn' });
  assert.equal(n.phase, 'gm_turn');
});

test('Review Focus 1: timeout with 9 cards discards the 2 newest and ends the turn', () => {
  let s = begun(startedGame(2));
  s = withHand(s, Array.from({ length: 9 }, (_, i) => card(`p${960 + i}`, 'synthetic-monitor')));
  const first = cur(s);
  fails(s, P(first), { t: 'timeout' }, 'not_allowed');
  const n = step(s, SYS, { t: 'timeout' });
  assert.equal(n.seats[first]!.hand.length, 7);
  assert.deepEqual(n.seats[first]!.discard.map((c) => c.iid), ['p968', 'p967']);
  assert.equal(n.seats[first]!.skips, 1);
  assert.equal(n.seats[first]!.began, false);
  assert.notEqual(cur(n), first);
});

test('timeout keeps already-queued fixes queued', () => {
  let s = begun(startedGame(2));
  const web = s.assets.find((a) => a.zone === 'edge')!.id;
  s = withHand(s, [card('p900', 'synthetic-monitor')]);
  s = step(s, P(cur(s)), { t: 'queueFix', iid: 'p900', target: web });
  assert.equal(step(s, SYS, { t: 'timeout' }).queue.length, 1);
});

test('3 timeouts in a row make the seat away; back clears it; away seats are skipped', () => {
  let s = startedGame(2);
  const target = cur(s);
  const other = s.turnOrder.find((x) => x !== target)!;
  for (let round = 0; round < 3; round++) {
    s = { ...structuredClone(s), phase: 'player_turn', turnIndex: s.turnOrder.indexOf(target) };
    s = step(s, SYS, { t: 'timeout' });
  }
  assert.equal(s.seats[target]!.skips, 3);
  assert.equal(s.seats[target]!.away, true);
  const back = step(s, P(target), { t: 'back' });
  assert.equal(back.seats[target]!.away, false);
  assert.equal(back.seats[target]!.skips, 0);
  // away skipping
  const u = structuredClone(s);
  u.phase = 'player_turn';
  u.turnOrder = [other, target];
  u.turnIndex = 0;
  const adv = step(begun(u), P(other), { t: 'endTurn' });
  assert.equal(adv.phase, 'gm_turn');
});

test('Review Focus 4: empty deck reshuffles discard; both empty draws what there is', () => {
  let s = startedGame(2);
  const me = cur(s);
  s.seats[me]!.deck = [card('p800', 'synthetic-monitor')];
  s.seats[me]!.discard = Array.from({ length: 4 }, (_, i) => card(`p${801 + i}`, 'load-balancer-rebalance'));
  let n = begun(s);
  assert.equal(n.seats[me]!.hand.length, 6);
  assert.equal(n.seats[me]!.hand[3]!.iid, 'p800');
  assert.equal(n.seats[me]!.deck.length, 2);
  assert.equal(n.seats[me]!.discard.length, 0);

  s = startedGame(2);
  s.seats[me]!.deck = [card('p800', 'synthetic-monitor')];
  s.seats[me]!.discard = [];
  n = begun(s);
  assert.equal(n.seats[me]!.hand.length, 4);
  assert.equal(n.seats[me]!.deck.length, 0);
});

test('reshuffle drops recipe results', () => {
  const s = startedGame(2);
  const me = cur(s);
  s.seats[me]!.deck = [card('p800', 'synthetic-monitor')];
  s.seats[me]!.discard = [card('p801', 'end-to-end-service-restore'), card('p802', 'load-balancer-rebalance'), card('p803', 'full-radio-retune'), card('p804', 'load-balancer-rebalance')];
  const n = begun(s);
  const drawn = n.seats[me]!.hand.slice(3).map((c) => c.iid).sort();
  assert.deepEqual(drawn, ['p800', 'p802', 'p804']);
  assert.equal(n.seats[me]!.deck.length, 0);
  assert.equal(n.seats[me]!.discard.length, 0);
});

test('join with an illegal deck -> illegal_deck', () => {
  const s = lobby(1);
  fails(s, SYS, { t: 'join', hero: testHero('player'), deck: testDeck('player').slice(0, 29) }, 'illegal_deck');
  fails(s, SYS, { t: 'join', hero: testHero('player'), deck: testDeck('gm') }, 'illegal_deck');
  // Legal, but too few cards left once a beginner game drops the harder ones.
  const advancedHeavy = ['bgp-traffic-engineering', 'transit-gateway-redesign', 'splice-the-fibre'].flatMap((id) => [id, id, id]);
  const filler = testDeck('player').filter((id) => content.cards.get(id)!.tier !== 'advanced').slice(0, 21);
  fails(s, SYS, { t: 'join', hero: testHero('player'), deck: [...advancedHeavy, ...filler] }, 'illegal_deck');
});

test('each seat draws only from its own deck', () => {
  const s = startedGame(3);
  const me = cur(s);
  const before = s.seats.map((x) => [...x.deck].map((c) => c.iid));
  const hands = s.seats.map((x) => x.hand.map((c) => c.iid));
  const n = begun(s);
  for (const seat of n.seats) {
    if (seat.seat === me) {
      assert.deepEqual(seat.deck.map((c) => c.iid), before[me]!.slice(3));
      assert.deepEqual(seat.hand.map((c) => c.iid), [...hands[me]!, ...before[me]!.slice(0, 3)]);
    } else {
      assert.deepEqual(seat.deck.map((c) => c.iid), before[seat.seat]);
      assert.deepEqual(seat.hand.map((c) => c.iid), hands[seat.seat]);
    }
  }
  const allIds = n.seats.flatMap((x) => [...x.hand, ...x.deck]).map((c) => c.iid);
  assert.equal(new Set(allIds).size, allIds.length);
});

test('createGame rejects an illegal GM deck', () => {
  assert.throws(
    () => createGame({ type: 'open', maxSeats: 5, difficulty: 'beginner', roundCap: 10, gmHero: testHero('gm'), gmDeck: testDeck('gm').slice(0, 10) }, content),
    /illegal_gm_deck/,
  );
  const s = lobby(2);
  assert.ok(s.gmDeck.every((c) => c.iid.startsWith('g')));
  assert.ok(s.gmDeck.length >= 30);
});

test('applyAction never mutates its input', () => {
  const s = startedGame(3);
  const snap = structuredClone(s);
  applyAction(s, P(cur(s)), { t: 'beginTurn', quizCorrect: true }, content, seededDice(5));
  applyAction(s, SYS, { t: 'timeout' }, content, seededDice(5));
  applyAction(s, SYS, { t: 'join', hero: testHero('player'), deck: testDeck('player') }, content, seededDice(5));
  assert.deepEqual(s, snap);
});
