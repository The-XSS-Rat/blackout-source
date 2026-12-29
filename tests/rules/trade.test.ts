import { test } from 'node:test';
import assert from 'node:assert/strict';
import { seededDice } from '../../src/rules/dice.ts';
import { applyAction } from '../../src/rules/actions.ts';
import type { Action, Actor, RuleError } from '../../src/rules/actions.ts';
import { createGame } from '../../src/rules/state.ts';
import type { CardInstance, GameConfig, GameState } from '../../src/rules/state.ts';
import { scriptedDice, testContent, testDeck, testHero } from '../helpers.ts';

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
// Replace hands by seat number; seats not named keep their hand.
function withHands(s: GameState, hands: Record<number, CardInstance[]>): GameState {
  const n = structuredClone(s);
  for (const [seat, hand] of Object.entries(hands)) n.seats[Number(seat)]!.hand = hand;
  return n;
}
// Seat that is not the current player, so a trade can be made off-turn.
const offTurn = (s: GameState): number => s.turnOrder.find((x) => x !== cur(s))!;

test('off-turn trade proposal allowed', () => {
  const base = startedGame(3);
  const from = offTurn(base);
  const to = [0, 1, 2].find((x) => x !== from && x !== cur(base))!;
  const s = withHands(base, { [from]: [card('p1', 'synthetic-monitor')], [to]: [card('p2', 'load-balancer-rebalance')] });
  const r = applyAction(s, P(from), { t: 'proposeTrade', to, give: ['p1'], take: ['p2'] }, content, seededDice(3));
  assert.ok(r.ok);
  if (!r.ok) return;
  assert.equal(r.state.trades.length, 1);
  assert.match(r.state.trades[0]!.id, /^[0-9a-f]{8}$/);
  assert.deepEqual(r.state.trades[0], { id: r.state.trades[0]!.id, from, to, give: ['p1'], take: ['p2'] });
  assert.equal(r.state.seats[from]!.stars, 4, 'proposing charges nothing');
});

test('accept swaps cards and charges proposer 1★', () => {
  const base = withHands(startedGame(3), { 1: [card('p1', 'synthetic-monitor'), card('p3', 'bgp-traffic-engineering')], 2: [card('p2', 'load-balancer-rebalance')] });
  const proposed = step(base, P(1), { t: 'proposeTrade', to: 2, give: ['p1'], take: ['p2'] }, 5);
  const id = proposed.trades[0]!.id;
  const r = applyAction(proposed, P(2), { t: 'acceptTrade', tradeId: id }, content, seededDice(5));
  assert.ok(r.ok);
  if (!r.ok) return;
  assert.deepEqual(r.state.seats[1]!.hand.map((c) => c.iid).sort(), ['p2', 'p3']);
  assert.deepEqual(r.state.seats[2]!.hand.map((c) => c.iid), ['p1']);
  assert.equal(r.state.seats[1]!.stars, 3);
  assert.equal(r.state.seats[2]!.stars, 4);
  assert.deepEqual(r.state.trades, []);
  assert.deepEqual(r.events.map((e) => e.type), ['tradeAccepted']);
});

test('only the recipient can accept', () => {
  const base = withHands(startedGame(3), { 1: [card('p1', 'synthetic-monitor')], 2: [card('p2', 'load-balancer-rebalance')] });
  const proposed = step(base, P(1), { t: 'proposeTrade', to: 2, give: ['p1'], take: ['p2'] }, 5);
  const id = proposed.trades[0]!.id;
  fails(proposed, P(1), { t: 'acceptTrade', tradeId: id }, 'not_allowed', 5);
  fails(proposed, P(0), { t: 'acceptTrade', tradeId: id }, 'not_allowed', 5);
  fails(proposed, GM, { t: 'acceptTrade', tradeId: id }, 'not_allowed', 5);
  fails(proposed, P(2), { t: 'acceptTrade', tradeId: 'deadbeef' }, 'not_allowed', 5);
});

test('accept after the card was released -> not_in_hand, no stars charged, trade still open', () => {
  // Proposer 1 is on turn so it can release its own card after proposing.
  let s = startedGame(3);
  const proposer = cur(s);
  const recipient = s.turnOrder.find((x) => x !== proposer)!;
  s = withHands(s, { [proposer]: [card('p1', 'synthetic-monitor')], [recipient]: [card('p2', 'load-balancer-rebalance')] });
  s = begun(s);
  const proposed = step(s, P(proposer), { t: 'proposeTrade', to: recipient, give: ['p1'], take: ['p2'] }, 5);
  const id = proposed.trades[0]!.id;
  const released = step(proposed, P(proposer), { t: 'release', iids: ['p1'] }, 5);
  const starsBefore = released.seats[proposer]!.stars;
  const recipientStars = released.seats[recipient]!.stars;
  const r = applyAction(released, P(recipient), { t: 'acceptTrade', tradeId: id }, content, seededDice(5));
  assert.deepEqual(r.ok ? 'ok' : r.error, 'not_in_hand');
  assert.equal(released.seats[proposer]!.stars, starsBefore);
  assert.equal(released.seats[recipient]!.stars, recipientStars);
  assert.equal(released.trades.length, 1);
  assert.equal(released.trades[0]!.id, id);
});

test('proposer with 0★ cannot propose', () => {
  const base = withHands(startedGame(3), { 1: [card('p1', 'synthetic-monitor')], 2: [card('p2', 'load-balancer-rebalance')] });
  const broke = structuredClone(base);
  broke.seats[1]!.stars = 0;
  fails(broke, P(1), { t: 'proposeTrade', to: 2, give: ['p1'], take: ['p2'] }, 'not_enough_stars', 5);
});

test('trade events have no gm part', () => {
  const base = withHands(startedGame(3), { 1: [card('p1', 'synthetic-monitor')], 2: [card('p2', 'load-balancer-rebalance')] });
  const proposed = applyAction(base, P(1), { t: 'proposeTrade', to: 2, give: ['p1'], take: ['p2'] }, content, seededDice(5));
  assert.ok(proposed.ok);
  if (!proposed.ok) return;
  const pe = proposed.events[0]!;
  assert.equal(pe.type, 'tradeProposed');
  assert.equal(pe.gm, undefined);
  assert.equal(pe.all, undefined);
  assert.deepEqual(pe.players, {
    tradeId: proposed.state.trades[0]!.id, from: 1, to: 2, give: ['p1'], take: ['p2'],
  });
  const id = proposed.state.trades[0]!.id;
  const accepted = applyAction(proposed.state, P(2), { t: 'acceptTrade', tradeId: id }, content, seededDice(5));
  assert.ok(accepted.ok);
  if (!accepted.ok) return;
  assert.equal(accepted.events[0]!.gm, undefined);
  assert.equal(accepted.events[0]!.all, undefined);
});

test('proposal validation: self, unknown seat, cards not in hand, non-player actor', () => {
  const base = withHands(startedGame(3), { 1: [card('p1', 'synthetic-monitor')], 2: [card('p2', 'load-balancer-rebalance')] });
  fails(base, P(1), { t: 'proposeTrade', to: 1, give: ['p1'], take: [] }, 'not_allowed', 5);
  fails(base, P(1), { t: 'proposeTrade', to: 9, give: ['p1'], take: ['p2'] }, 'not_allowed', 5);
  fails(base, P(1), { t: 'proposeTrade', to: 2, give: ['p2'], take: ['p2'] }, 'not_in_hand', 5);
  fails(base, P(1), { t: 'proposeTrade', to: 2, give: ['p1'], take: ['p1'] }, 'not_in_hand', 5);
  fails(base, P(1), { t: 'proposeTrade', to: 2, give: ['p1'], take: ['p9'] }, 'not_in_hand', 5);
  fails(base, GM, { t: 'proposeTrade', to: 2, give: ['p1'], take: ['p2'] }, 'not_allowed', 5);
  fails(base, SYS, { t: 'proposeTrade', to: 2, give: ['p1'], take: ['p2'] }, 'not_allowed', 5);
});

test('recipient refuses or proposer withdraws; third parties cannot', () => {
  const base = withHands(startedGame(3), { 1: [card('p1', 'synthetic-monitor')], 2: [card('p2', 'load-balancer-rebalance')] });
  const proposed = step(base, P(1), { t: 'proposeTrade', to: 2, give: ['p1'], take: ['p2'] }, 5);
  const id = proposed.trades[0]!.id;
  fails(proposed, P(0), { t: 'refuseTrade', tradeId: id }, 'not_allowed', 5);
  const withdrawn = step(proposed, P(1), { t: 'refuseTrade', tradeId: id }, 5);
  assert.deepEqual(withdrawn.trades, []);
  const refused = step(proposed, P(2), { t: 'refuseTrade', tradeId: id }, 5);
  assert.deepEqual(refused.trades, []);
  assert.deepEqual(refused.seats[1]!.hand.map((c) => c.iid), ['p1']);
  fails(proposed, P(2), { t: 'refuseTrade', tradeId: 'deadbeef' }, 'not_allowed', 5);
});

test('trades are refused outside player_turn and gm_turn', () => {
  const base = withHands(startedGame(3), { 1: [card('p1', 'synthetic-monitor')], 2: [card('p2', 'load-balancer-rebalance')] });
  fails(lobby(2), P(0), { t: 'proposeTrade', to: 1, give: [], take: [] }, 'wrong_phase', 5);
  fails({ ...structuredClone(base), phase: 'ended' }, P(1), { t: 'proposeTrade', to: 2, give: ['p1'], take: ['p2'] }, 'wrong_phase', 5);
  const gmTurn = { ...structuredClone(base), phase: 'gm_turn' as const };
  const r = applyAction(gmTurn, P(1), { t: 'proposeTrade', to: 2, give: ['p1'], take: ['p2'] }, content, seededDice(5));
  assert.ok(r.ok);
  if (!r.ok) return;
  const id = r.state.trades[0]!.id;
  const accepted = applyAction(r.state, P(2), { t: 'acceptTrade', tradeId: id }, content, seededDice(5));
  assert.ok(accepted.ok);
});

test('a trade needs at least one card on each side', () => {
  const base = withHands(startedGame(3), { 1: [card('p1', 'synthetic-monitor')], 2: [card('p2', 'load-balancer-rebalance')] });
  fails(base, P(1), { t: 'proposeTrade', to: 2, give: [], take: ['p2'] }, 'not_allowed', 5);
  fails(base, P(1), { t: 'proposeTrade', to: 2, give: ['p1'], take: [] }, 'not_allowed', 5);
  fails(base, P(1), { t: 'proposeTrade', to: 2, give: [], take: [] }, 'not_allowed', 5);
});

test('accept fails with not_enough_stars when the proposer spent down to 0★; trade stays open', () => {
  const base = withHands(startedGame(3), { 1: [card('p1', 'synthetic-monitor')], 2: [card('p2', 'load-balancer-rebalance')] });
  const proposed = step(base, P(1), { t: 'proposeTrade', to: 2, give: ['p1'], take: ['p2'] }, 5);
  const id = proposed.trades[0]!.id;
  const broke = structuredClone(proposed);
  broke.seats[1]!.stars = 0;
  const r = applyAction(broke, P(2), { t: 'acceptTrade', tradeId: id }, content, seededDice(5));
  assert.deepEqual(r.ok ? 'ok' : r.error, 'not_enough_stars');
  assert.equal(broke.trades.length, 1);
  assert.equal(broke.trades[0]!.id, id);
  assert.deepEqual(broke.seats[1]!.hand.map((c) => c.iid), ['p1']);
  assert.deepEqual(broke.seats[2]!.hand.map((c) => c.iid), ['p2']);
});

const allIids = (s: GameState): string[] =>
  s.seats.flatMap((x) => [...x.hand, ...x.deck, ...x.discard]).map((c) => c.iid).sort();

test('traded card discarded by its new holder goes to that holder\'s discard and reshuffles into their deck', () => {
  let s = startedGame(3);
  const b = cur(s);
  const a = s.turnOrder.find((x) => x !== b)!;
  s = withHands(s, { [a]: [card('p801', 'synthetic-monitor')], [b]: [card('p802', 'load-balancer-rebalance')] });
  s.seats[a]!.discard = [];
  s.seats[b]!.discard = [];
  s = step(s, P(a), { t: 'proposeTrade', to: b, give: ['p801'], take: ['p802'] }, 5);
  s = step(s, P(b), { t: 'acceptTrade', tradeId: s.trades[0]!.id }, 5);
  const total = allIids(s);
  s = begun(s);
  s = step(s, P(b), { t: 'release', iids: ['p801'] });
  assert.deepEqual(s.seats[b]!.discard.map((c) => c.iid), ['p801']);
  assert.ok(![...s.seats[a]!.hand, ...s.seats[a]!.deck, ...s.seats[a]!.discard].some((c) => c.iid === 'p801'));
  assert.equal(s.seats[a]!.discard.length, 0);
  // Force a reshuffle: B's deck is empty, so the draw pulls the discard back.
  const n = structuredClone(s);
  n.seats[b]!.deck = [];
  n.seats[b]!.began = false;
  const before = allIids(n);
  const after = step(n, P(b), { t: 'beginTurn', quizCorrect: false });
  assert.ok(after.seats[b]!.hand.some((c) => c.iid === 'p801'), 'p801 back in B\'s hand via B\'s own reshuffle');
  assert.equal(after.seats[b]!.discard.length, 0);
  assert.deepEqual(allIids(after), before);
  assert.equal(allIids(s).length, total.length);
  assert.deepEqual(allIids(s), total);
});

// An id draw that collides with an existing one is redrawn (scripted: 8 x 'a', then 8 x '1').
const COLLIDE = [...Array<number>(8).fill(10), ...Array<number>(8).fill(1)];

test('trade id collision is redrawn', () => {
  let s = withHands(startedGame(3), { 1: [card('p1', 'synthetic-monitor'), card('p3', 'bgp-traffic-engineering')], 2: [card('p2', 'load-balancer-rebalance'), card('p4', 'change-the-channel')] });
  s.trades.push({ id: 'aaaaaaaa', from: 2, to: 0, give: ['x'], take: ['y'] });
  const r = applyAction(s, P(1), { t: 'proposeTrade', to: 2, give: ['p1'], take: ['p2'] }, content, scriptedDice(COLLIDE));
  assert.ok(r.ok);
  if (!r.ok) return;
  assert.deepEqual(r.state.trades.map((t) => t.id), ['aaaaaaaa', '11111111']);
});

test('qid collision is redrawn', () => {
  let s = begun(startedGame(2));
  const web = s.assets.find((a) => a.zone === 'edge')!.id;
  s = structuredClone(s);
  s.seats[cur(s)]!.hand = [card('p900', 'synthetic-monitor')];
  s.queue.push({ qid: 'aaaaaaaa', seat: 1 - cur(s), card: card('p901', 'load-balancer-rebalance'), target: web, mods: [] });
  const r = applyAction(s, P(cur(s)), { t: 'queueFix', iid: 'p900', target: web }, content, scriptedDice(COLLIDE));
  assert.ok(r.ok);
  if (!r.ok) return;
  assert.deepEqual(r.state.queue.map((q) => q.qid), ['aaaaaaaa', '11111111']);
});
