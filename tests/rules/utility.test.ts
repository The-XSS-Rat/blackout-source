import { test } from 'node:test';
import assert from 'node:assert/strict';
import { seededDice } from '../../src/rules/dice.ts';
import { applyAction } from '../../src/rules/actions.ts';
import type { Action, Actor, RuleError } from '../../src/rules/actions.ts';
import { createGame } from '../../src/rules/state.ts';
import type { CardInstance, GameState } from '../../src/rules/state.ts';
import { eventsForViewer, viewFor } from '../../src/rules/views.ts';
import { playerMoves } from '../../src/rules/moves.ts';
import { playerBot } from '../../src/rules/bots.ts';
import { checkCard } from '../../src/content/schema.ts';
import { testContent, testDeck, testHero } from '../helpers.ts';

const c = testContent();
const SYS: Actor = { kind: 'system' };
const GM: Actor = { kind: 'gm' };
const P = (seat: number): Actor => ({ kind: 'player', seat });
const HERO = 'service-engineer';
const cur = (s: GameState): number => s.turnOrder[s.turnIndex]!;
const card = (iid: string, defId: string): CardInstance => ({ iid, defId });

function run(s: GameState, actor: Actor, a: Action, seed = 1) { return applyAction(s, actor, a, c, seededDice(seed)); }
function step(s: GameState, actor: Actor, a: Action): GameState {
  const r = run(s, actor, a);
  assert.ok(r.ok, `expected ok, got ${r.ok ? '' : r.error}`);
  return r.state;
}
function fails(s: GameState, actor: Actor, a: Action, error: RuleError): void {
  const r = run(s, actor, a);
  assert.deepEqual(r.ok ? 'ok' : r.error, error);
}

// Two seats, started, the current seat begun and rich, holding the three utility cards.
function turn(): GameState {
  let s = createGame({ type: 'open', maxSeats: 20, difficulty: 'beginner', roundCap: 10, gmHero: testHero('gm'), gmDeck: testDeck('gm') }, c);
  for (let i = 0; i < 2; i++) s = step(s, SYS, { t: 'join', hero: HERO, deck: testDeck('player', HERO) });
  s = step(s, GM, { t: 'start' });
  s = step(s, P(cur(s)), { t: 'beginTurn', quizCorrect: false });
  s = structuredClone(s);
  const me = s.seats[cur(s)]!;
  me.hand = [card('p901', 'vendor-knowledge-base'), card('p902', 'runbook-review'), card('p903', 'shared-spares-depot'), card('p904', 'synthetic-monitor')];
  me.stars = 10;
  return s;
}
const mate = (s: GameState): number => s.seats.find((x) => x.seat !== cur(s))!.seat;

test('the three utility cards load, are colourless and carry their instant', () => {
  const d = (id: string) => c.cards.get(id)!;
  assert.deepEqual([d('vendor-knowledge-base').kind, d('vendor-knowledge-base').cost], ['utility', 2]);
  assert.deepEqual((d('vendor-knowledge-base') as { instant: unknown }).instant, { e: 'drawNow', n: 2 });
  assert.deepEqual((d('runbook-review') as { instant: unknown }).instant, { e: 'scry', n: 3 });
  assert.deepEqual((d('shared-spares-depot') as { instant: unknown }).instant, { e: 'giveStars', n: 2 });
  assert.equal(d('shared-spares-depot').rarity, 'rare');
});

test('content validation refuses a utility card with a missing, unknown or non-utility instant', () => {
  const raw = { ...c.cards.get('vendor-knowledge-base')! } as Record<string, unknown>;
  const errs = (card: Record<string, unknown>): number => { const e: string[] = []; checkCard(card, 0, e); return e.filter((x) => /instant/.test(x)).length; };
  assert.equal(errs(raw), 0);
  assert.ok(errs({ ...raw, instant: undefined }) > 0);
  assert.ok(errs({ ...raw, instant: { e: 'boost', n: 3 } }) > 0);
  assert.ok(errs({ ...raw, instant: { e: 'fortify', n: 3 } }) > 0);
  assert.ok(errs({ ...raw, instant: { e: 'drawNow', n: 0 } }) > 0);
});

test('draw: pays the cost, discards the card and draws N now', () => {
  const s = turn();
  const me = cur(s);
  s.seats[me]!.deck = ['a1', 'a2', 'a3'].map((i) => card(i, 'synthetic-monitor'));
  const n = step(s, P(me), { t: 'utility', iid: 'p901' });
  const seat = n.seats[me]!;
  assert.equal(seat.stars, 8);
  assert.ok(!seat.hand.some((x) => x.iid === 'p901'));
  assert.ok(seat.discard.some((x) => x.iid === 'p901'));
  assert.deepEqual(seat.hand.map((x) => x.iid), ['p902', 'p903', 'p904', 'a1', 'a2']);
  assert.equal(seat.activeUsed, false); // not the hero's once-per-turn power
});

test('draw: usable more than once, and with no hero power spent', () => {
  let s = turn();
  const me = cur(s);
  s.seats[me]!.hand.push(card('p905', 'vendor-knowledge-base'));
  s = step(s, P(me), { t: 'utility', iid: 'p901' });
  s = step(s, P(me), { t: 'utility', iid: 'p905' });
  assert.equal(s.seats[me]!.stars, 6);
});

test('give stars: N wait for the next turn of the chosen teammate, capped, and pays the cost', () => {
  const s = turn();
  const me = cur(s), to = mate(s);
  s.seats[to]!.stars = 4;
  const n = step(s, P(me), { t: 'utility', iid: 'p903', seat: to });
  assert.equal(n.seats[me]!.stars, 9);
  assert.equal(n.seats[to]!.stars, 4);
  assert.equal(n.seats[to]!.pendingStars, 2);
  assert.ok(n.seats[me]!.discard.some((x) => x.iid === 'p903'));
  const capped = structuredClone(s);
  capped.seats[to]!.pendingStars = 9;
  assert.equal(step(capped, P(me), { t: 'utility', iid: 'p903', seat: to }).seats[to]!.pendingStars, c.balance.playerStarCap);
});

test('give stars: self, a missing seat or an unknown seat is refused and nothing is paid', () => {
  const s = turn();
  const me = cur(s);
  for (const bad of [me, undefined, 7, -1, 1.5]) {
    const r = run(s, P(me), { t: 'utility', iid: 'p903', ...(bad === undefined ? {} : { seat: bad }) });
    assert.deepEqual(r.ok ? 'ok' : r.error, 'bad_target', String(bad));
  }
  assert.equal(s.seats[me]!.stars, 10);
});

test('scry: one step with an order reorders the top cards', () => {
  const s = turn();
  const me = cur(s);
  s.seats[me]!.deck = ['a1', 'a2', 'a3', 'a4'].map((i) => card(i, 'synthetic-monitor'));
  const n = step(s, P(me), { t: 'utility', iid: 'p902', order: ['a3', 'a1', 'a2'] });
  assert.deepEqual(n.seats[me]!.deck.map((x) => x.iid), ['a3', 'a1', 'a2', 'a4']);
  assert.equal(n.seats[me]!.stars, 9);
  assert.equal(n.seats[me]!.scry, undefined);
});

test('scry: two steps. The first pays and shows the cards, the second puts them back', () => {
  const s = turn();
  const me = cur(s);
  s.seats[me]!.deck = ['a1', 'a2', 'a3', 'a4'].map((i) => card(i, 'synthetic-monitor'));
  const paid = step(s, P(me), { t: 'utility', iid: 'p902' });
  assert.equal(paid.seats[me]!.stars, 9);
  assert.deepEqual(viewFor(paid, { kind: 'player', seat: me }).me!.scry!.map((x) => x.iid), ['a1', 'a2', 'a3']);
  fails(paid, P(me), { t: 'utility', iid: 'p901' }, 'not_allowed'); // finish the scry first
  fails(paid, P(me), { t: 'heroActive', order: ['a1', 'a2'] }, 'bad_target');
  const done = step(paid, P(me), { t: 'heroActive', order: ['a2', 'a3', 'a1'] });
  assert.deepEqual(done.seats[me]!.deck.map((x) => x.iid), ['a2', 'a3', 'a1', 'a4']);
  assert.equal(done.seats[me]!.scry, undefined);
  assert.equal(done.seats[me]!.activeUsed, false);
});

test('scry: a wrong order in one step is refused before anything is paid', () => {
  const s = turn();
  const me = cur(s);
  s.seats[me]!.deck = ['a1', 'a2', 'a3', 'a4'].map((i) => card(i, 'synthetic-monitor'));
  for (const order of [['a1', 'a2'], ['a1', 'a2', 'a4'], ['a1', 'a1', 'a2'], [] as string[]]) fails(s, P(me), { t: 'utility', iid: 'p902', order }, 'bad_target');
  assert.equal(s.seats[me]!.stars, 10);
  assert.ok(s.seats[me]!.hand.some((x) => x.iid === 'p902'));
});

test('cost is paid: not enough stars is refused and the card stays in hand', () => {
  const s = turn();
  const me = cur(s);
  s.seats[me]!.stars = 1;
  fails(s, P(me), { t: 'utility', iid: 'p901' }, 'not_enough_stars');
  assert.equal(step(s, P(me), { t: 'utility', iid: 'p902', order: s.seats[me]!.deck.slice(0, 3).map((x) => x.iid) }).seats[me]!.stars, 0);
});

test('refused: a card not in hand, a non-utility card, the wrong turn, before beginning the turn', () => {
  const s = turn();
  const me = cur(s);
  fails(s, P(me), { t: 'utility', iid: 'nope' }, 'not_in_hand');
  fails(s, P(me), { t: 'utility', iid: 'p904' }, 'wrong_card_kind');
  fails(s, P(mate(s)), { t: 'utility', iid: 'p901' }, 'not_your_turn');
  fails(s, GM, { t: 'utility', iid: 'p901' } as Action, 'not_allowed');
});

test('hidden information: the event names the card but never the cards drawn or seen, and the GM never sees it', () => {
  const s = turn();
  const me = cur(s), to = mate(s);
  const n = step(step(s, P(me), { t: 'utility', iid: 'p903', seat: to }), P(me), { t: 'utility', iid: 'p902' });
  const mine = eventsForViewer(n, { kind: 'player', seat: me }).filter((e) => e.type === 'utilityUsed');
  assert.equal(mine.length, 2);
  assert.deepEqual(mine[0]!.data, { seat: me, card: 'shared-spares-depot', instant: 'giveStars', n: 2, to });
  assert.deepEqual(mine[1]!.data, { seat: me, card: 'runbook-review', instant: 'scry', n: 3 });
  assert.ok(!JSON.stringify(mine).includes('"a1"'));
  assert.ok(!eventsForViewer(n, { kind: 'gm' }).some((e) => e.type === 'utilityUsed'));
  // the scry result is in the player's own view only
  assert.ok(viewFor(n, { kind: 'player', seat: me }).me!.scry);
  assert.equal(viewFor(n, { kind: 'player', seat: to }).me!.scry, undefined);
  assert.ok(!JSON.stringify(viewFor(n, { kind: 'gm' })).includes(n.seats[me]!.deck[0]!.iid));
});

test('move list offers each utility card (one per teammate for give stars) and the offered actions are legal', () => {
  const s = turn();
  const me = cur(s);
  const moves = playerMoves(s, me, c).filter((m) => m.action.t === 'utility');
  assert.equal(moves.length, 3);
  for (const m of moves) assert.ok(run(s, P(me), m.action).ok, m.text);
});

test('built-in bot plays a utility card sensibly and every action it returns is legal', () => {
  const s = turn();
  const me = cur(s);
  s.seats[me]!.hand = [card('p901', 'vendor-knowledge-base'), card('p903', 'shared-spares-depot')];
  const plan = playerBot(s, me, c, seededDice(3));
  assert.ok(plan.some((a) => a.t === 'utility' && a.iid === 'p901'), 'draws when the hand has room');
  assert.ok(plan.some((a) => a.t === 'utility' && a.iid === 'p903' && a.seat === mate(s)), 'gives stars to a teammate');
  let t = s;
  for (const a of plan) t = step(t, P(me), a);
  // a full hand does not draw more
  const full = turn();
  full.seats[cur(full)]!.hand = [card('p901', 'vendor-knowledge-base'), ...Array.from({ length: 6 }, (_, i) => card(`q${i}`, 'synthetic-monitor'))];
  assert.ok(!playerBot(full, cur(full), c, seededDice(3)).some((a) => a.t === 'utility'));
});

test('built-in bot finishes a paid scry by putting the order back', () => {
  const s = turn();
  const me = cur(s);
  s.seats[me]!.hand = [card('p902', 'runbook-review')];
  const first = playerBot(s, me, c, seededDice(3));
  assert.deepEqual(first.at(-1), { t: 'utility', iid: 'p902' });
  let t = s;
  for (const a of first) t = step(t, P(me), a);
  const second = playerBot(t, me, c, seededDice(3));
  assert.equal(second.length, 1);
  assert.equal(second[0]!.t, 'heroActive');
  step(t, P(me), second[0]!);
});

test('scry with an empty deck and discard leaves no second step open, so the next play still works', () => {
  let s = turn();
  const me = cur(s);
  s.seats[me]!.deck = [];
  s.seats[me]!.discard = [];
  const n = step(s, P(me), { t: 'utility', iid: 'p902' });
  assert.equal(n.seats[me]!.scry, undefined);
  step(n, P(me), { t: 'utility', iid: 'p901' }); // was refused with not_allowed before the fix
});
