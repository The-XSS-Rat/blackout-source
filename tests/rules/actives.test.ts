import { test } from 'node:test';
import assert from 'node:assert/strict';
import { seededDice } from '../../src/rules/dice.ts';
import { applyAction } from '../../src/rules/actions.ts';
import type { Action, Actor, RuleError } from '../../src/rules/actions.ts';
import { createGame } from '../../src/rules/state.ts';
import type { CardInstance, GameEvent, GameState } from '../../src/rules/state.ts';
import { eventsForViewer, viewFor } from '../../src/rules/views.ts';
import type { Content, Instant } from '../../src/rules/types.ts';
import { testContent, testDeck, testHero } from '../helpers.ts';

const base = testContent();
const SYS: Actor = { kind: 'system' };
const GM: Actor = { kind: 'gm' };
const P = (seat: number): Actor => ({ kind: 'player', seat });
const SERVICE = 'service-engineer'; // boost 10, cost 2
const OPERATOR = 'network-operator'; // scry 3, cost 1
const SOCIAL = 'mobility-engineer'; // drawNow 2, cost 2
const BLUE = 'the-tangled-core'; // fortify 15, cost 2
const RESILIENCE = 'the-perfect-storm'; // gainStars 4, cost 2

// A content copy where one hero's active is swapped for another instant (for instants no shipped hero has).
function withInstant(hero: string, instant: Instant): Content {
  const heroes = new Map(base.heroes);
  const h = heroes.get(hero)!;
  heroes.set(hero, { ...h, active: { ...h.active, instant } });
  return { ...base, heroes };
}

function run(c: Content, s: GameState, actor: Actor, a: Action, seed = 1) {
  return applyAction(s, actor, a, c, seededDice(seed));
}
function step(c: Content, s: GameState, actor: Actor, a: Action, seed = 1): GameState {
  const r = run(c, s, actor, a, seed);
  assert.ok(r.ok, `expected ok, got ${r.ok ? '' : r.error}`);
  return r.state;
}
function fails(c: Content, s: GameState, actor: Actor, a: Action, error: RuleError): void {
  const r = run(c, s, actor, a);
  assert.deepEqual(r.ok ? 'ok' : r.error, error);
}
const card = (iid: string, defId: string): CardInstance => ({ iid, defId });
const cur = (s: GameState): number => s.turnOrder[s.turnIndex]!;

// Two seats with the given hero, started, the current seat begun and rich.
function playerTurn(hero: string, c: Content = base): GameState {
  let s = createGame({ type: 'open', maxSeats: 20, difficulty: 'beginner', roundCap: 10, gmHero: testHero('gm'), gmDeck: testDeck('gm') }, c);
  for (let i = 0; i < 2; i++) s = step(c, s, SYS, { t: 'join', hero, deck: testDeck('player', hero) });
  s = step(c, s, GM, { t: 'start' }, 7);
  s = step(c, s, P(cur(s)), { t: 'beginTurn', quizCorrect: false });
  s = structuredClone(s);
  s.seats[cur(s)]!.hand = [card('p901', 'synthetic-monitor'), card('p902', 'synthetic-monitor')];
  s.seats[cur(s)]!.stars = 10;
  return s;
}
function gmTurn(hero: string): GameState {
  let s = createGame({ type: 'open', maxSeats: 20, difficulty: 'beginner', roundCap: 10, gmHero: hero, gmDeck: testDeck('gm', hero) }, base);
  for (let i = 0; i < 2; i++) s = step(base, s, SYS, { t: 'join', hero: SERVICE, deck: testDeck('player', SERVICE) });
  s = step(base, s, GM, { t: 'start' }, 7);
  s = structuredClone(s);
  s.phase = 'gm_turn';
  s.turnIndex = s.turnOrder.length;
  s.gm.stars = 20;
  s.gm.activeUsed = false;
  return s;
}
const reachableTarget = (s: GameState): string => s.assets.find((a) => a.zone === 'edge')!.id;
function queueOne(s: GameState, iid = 'p901'): GameState {
  return step(base, s, P(cur(s)), { t: 'queueFix', iid, target: reachableTarget(s) });
}

test('boost: +n FIX on one of your queued fixes, cost paid, active marked used', () => {
  const s = queueOne(playerTurn(SERVICE));
  const me = cur(s);
  const q = s.queue[0]!;
  const t = step(base, s, P(me), { t: 'heroActive', qid: q.qid });
  assert.equal(t.seats[me]!.stars, s.seats[me]!.stars - 2);
  assert.equal(t.seats[me]!.activeUsed, true);
  assert.deepEqual(t.queue[0]!.mods.filter((m) => m.src === 'active'), [{ src: 'active', fixPower: 10 }]);
});

test('boost needs qid of your own queued fix, else bad_target and nothing changes', () => {
  let s = queueOne(playerTurn(SERVICE));
  const me = cur(s);
  fails(base, s, P(me), { t: 'heroActive' }, 'bad_target');
  fails(base, s, P(me), { t: 'heroActive', qid: 'nope' }, 'bad_target');
  s = structuredClone(s);
  s.queue.push({ qid: 'other', seat: 1 - me, card: card('p990', 'synthetic-monitor'), target: reachableTarget(s), mods: [] });
  fails(base, s, P(me), { t: 'heroActive', qid: 'other' }, 'bad_target');
  assert.equal(s.seats[me]!.activeUsed, false);
});

test('a boost is fixed when used and applied at resolution', () => {
  const s = queueOne(playerTurn(SERVICE));
  const me = cur(s);
  const t = step(base, s, P(me), { t: 'heroActive', qid: s.queue[0]!.qid });
  const u = structuredClone(t);
  u.phase = 'gm_turn';
  u.turnIndex = u.turnOrder.length;
  const r = run(base, u, GM, { t: 'gmEndTurn' });
  assert.ok(r.ok);
  const e = r.events.find((x) => x.type === 'fixResolved') as Extract<GameEvent, { type: 'fixResolved' }>;
  assert.ok(e.players.mods.some((m) => m.src === 'active' && m.fixPower === 10));
  assert.equal(e.all.bonus.fixPower, e.players.mods.reduce((n, m) => n + (m.fixPower ?? 0), 0)); // the GM sees the sum only
  assert.ok(e.all.bonus.fixPower >= 10);
});

test('giveStars: n stars for the next turn of a teammate, capped at the star cap, not yourself', () => {
  const c = withInstant(SERVICE, { e: 'giveStars', n: 4 });
  const s = playerTurn(SERVICE, c);
  const me = cur(s);
  const them = 1 - me;
  const t0 = structuredClone(s);
  t0.seats[them]!.stars = 3;
  const t = step(c, t0, P(me), { t: 'heroActive', seat: them });
  assert.equal(t.seats[them]!.stars, 3); // the refill would wipe stars given now
  assert.equal(t.seats[them]!.pendingStars, 4);
  assert.equal(t.seats[me]!.stars, 8);
  const t1 = structuredClone(s);
  t1.seats[them]!.pendingStars = 9;
  assert.equal(step(c, t1, P(me), { t: 'heroActive', seat: them }).seats[them]!.pendingStars, 10);
  fails(c, s, P(me), { t: 'heroActive', seat: me }, 'bad_target');
  fails(c, s, P(me), { t: 'heroActive' }, 'bad_target');
  fails(c, s, P(me), { t: 'heroActive', seat: 9 }, 'bad_target');
});

test('drawNow draws n cards now', () => {
  const s = playerTurn(SOCIAL);
  const me = cur(s);
  const t = step(base, s, P(me), { t: 'heroActive' });
  assert.equal(t.seats[me]!.hand.length, s.seats[me]!.hand.length + 2);
  assert.equal(t.seats[me]!.deck.length, s.seats[me]!.deck.length - 2);
  assert.equal(t.seats[me]!.stars, 8);
});

test('scry in one step puts the top cards back in the given order', () => {
  const s = playerTurn(OPERATOR);
  const me = cur(s);
  const top = s.seats[me]!.deck.slice(0, 3).map((x) => x.iid);
  const order = [top[2]!, top[0]!, top[1]!];
  const t = step(base, s, P(me), { t: 'heroActive', order });
  assert.deepEqual(t.seats[me]!.deck.slice(0, 3).map((x) => x.iid), order);
  assert.equal(t.seats[me]!.deck.length, s.seats[me]!.deck.length);
  assert.equal(t.seats[me]!.stars, 9);
  assert.equal(t.seats[me]!.scry, undefined);
});

test('scry with a wrong permutation -> bad_target, nothing changes', () => {
  const s = playerTurn(OPERATOR);
  const me = cur(s);
  const top = s.seats[me]!.deck.slice(0, 4).map((x) => x.iid);
  for (const order of [[top[0]!, top[1]!], [top[0]!, top[1]!, top[3]!], [top[0]!, top[0]!, top[1]!], [], ['zz', 'yy', 'xx']]) {
    const r = run(base, s, P(me), { t: 'heroActive', order });
    assert.deepEqual(r.ok ? 'ok' : r.error, 'bad_target');
  }
  assert.equal(s.seats[me]!.activeUsed, false);
  assert.equal(s.seats[me]!.stars, 10);
});

test('scry in two steps: pay and see the cards, then order them', () => {
  const s = playerTurn(OPERATOR);
  const me = cur(s);
  const top = s.seats[me]!.deck.slice(0, 3);
  const a = step(base, s, P(me), { t: 'heroActive' });
  assert.equal(a.seats[me]!.stars, 9);
  assert.equal(a.seats[me]!.activeUsed, true);
  assert.deepEqual(viewFor(a, { kind: 'player', seat: me }).me!.scry, top); // only now are the cards visible
  assert.equal(viewFor(s, { kind: 'player', seat: me }).me!.scry, undefined);
  assert.equal(JSON.stringify(viewFor(a, { kind: 'player', seat: 1 - me })).includes(top[0]!.iid), false);
  fails(base, a, P(me), { t: 'heroActive', order: [top[0]!.iid] }, 'bad_target');
  const order = [top[1]!.iid, top[2]!.iid, top[0]!.iid];
  const b = step(base, a, P(me), { t: 'heroActive', order });
  assert.deepEqual(b.seats[me]!.deck.slice(0, 3).map((x) => x.iid), order);
  assert.equal(b.seats[me]!.stars, 9); // the second step is free
  assert.equal(viewFor(b, { kind: 'player', seat: me }).me!.scry, undefined);
  fails(base, b, P(me), { t: 'heroActive', order }, 'active_used');
});

test('scry on a short deck is a permutation of what is there', () => {
  const s = structuredClone(playerTurn(OPERATOR));
  const me = cur(s);
  s.seats[me]!.deck = s.seats[me]!.deck.slice(0, 2);
  const [x, y] = s.seats[me]!.deck;
  const t = step(base, s, P(me), { t: 'heroActive', order: [y!.iid, x!.iid] });
  assert.deepEqual(t.seats[me]!.deck.map((c) => c.iid), [y!.iid, x!.iid]);
  s.seats[me]!.deck = [];
  assert.ok(run(base, s, P(me), { t: 'heroActive', order: [] }).ok);
});

test('not enough stars -> not_enough_stars, nothing changes', () => {
  const s = structuredClone(queueOne(playerTurn(SERVICE)));
  const me = cur(s);
  s.seats[me]!.stars = 1;
  fails(base, s, P(me), { t: 'heroActive', qid: s.queue[0]!.qid }, 'not_enough_stars');
});

test('Review Focus 3: a second use in one turn -> active_used; after a timeout the next turn can use it again', () => {
  let s = queueOne(playerTurn(SERVICE));
  const me = cur(s);
  s = step(base, s, P(me), { t: 'heroActive', qid: s.queue[0]!.qid });
  fails(base, s, P(me), { t: 'heroActive', qid: s.queue[0]!.qid }, 'active_used');
  s = step(base, s, SYS, { t: 'timeout' });
  assert.equal(s.seats[me]!.activeUsed, true); // the flag survives the timeout until the seat's own next turn
  // play on until the seat is next on turn
  for (let guard = 0; guard < 6 && !(s.phase === 'player_turn' && cur(s) === me); guard++) {
    if (s.phase === 'gm_turn') s = step(base, s, GM, { t: 'gmEndTurn' });
    else { s = step(base, s, P(cur(s)), { t: 'beginTurn', quizCorrect: false }); s = step(base, s, P(cur(s)), { t: 'endTurn' }); }
  }
  assert.equal(cur(s), me);
  assert.equal(s.phase, 'player_turn');
  s = step(base, s, P(me), { t: 'beginTurn', quizCorrect: false });
  assert.equal(s.seats[me]!.activeUsed, false);
  const t = structuredClone(s);
  t.seats[me]!.stars = 5;
  t.seats[me]!.hand = [card('p905', 'synthetic-monitor')];
  const u = step(base, t, P(me), { t: 'queueFix', iid: 'p905', target: reachableTarget(t) });
  assert.ok(run(base, u, P(me), { t: 'heroActive', qid: u.queue.find((q) => q.card.iid === 'p905')!.qid }).ok);
});

test('off-turn use -> not_your_turn; before beginTurn -> must_begin_turn; the GM and a bystander are not allowed', () => {
  const s = queueOne(playerTurn(SERVICE));
  const me = cur(s);
  fails(base, s, P(1 - me), { t: 'heroActive', qid: s.queue[0]!.qid }, 'not_your_turn');
  const t = structuredClone(s);
  t.seats[me]!.began = false;
  fails(base, t, P(me), { t: 'heroActive', qid: s.queue[0]!.qid }, 'must_begin_turn');
  fails(base, s, GM, { t: 'heroActive', qid: s.queue[0]!.qid }, 'not_allowed');
  fails(base, s, SYS, { t: 'heroActive', qid: s.queue[0]!.qid }, 'not_allowed');
  const g = gmTurn(BLUE);
  fails(base, g, P(0), { t: 'heroActive' }, 'wrong_phase');
});

test('heroActiveUsed has only a players part; the GM view and events do not change', () => {
  const s = queueOne(playerTurn(SERVICE));
  const me = cur(s);
  const r = run(base, s, P(me), { t: 'heroActive', qid: s.queue[0]!.qid });
  assert.ok(r.ok);
  assert.equal(r.events.length, 1);
  const e = r.events[0]!;
  assert.equal(e.type, 'heroActiveUsed');
  assert.equal(e.all, undefined);
  assert.equal(e.gm, undefined);
  assert.deepEqual(e.players, { seat: me, hero: SERVICE, instant: 'boost', n: 10, qid: s.queue[0]!.qid });
  const t = r.state;
  for (const v of [{ kind: 'gm' }, { kind: 'admin' }] as const) {
    assert.deepEqual(eventsForViewer(t, v), eventsForViewer(s, v), v.kind);
    assert.ok(!JSON.stringify(viewFor(t, v)).includes(SERVICE), v.kind);
  }
  assert.deepEqual(viewFor(t, { kind: 'gm' }), viewFor(s, { kind: 'gm' }));
  assert.ok(eventsForViewer(t, { kind: 'player', seat: 1 - me }).some((x) => x.type === 'heroActiveUsed'));
  assert.equal(viewFor(t, { kind: 'player', seat: me }).me!.activeUsed, true);
});

test('gm fortify: +n SNAG on the asset for this resolution only', () => {
  let s = gmTurn(BLUE);
  const target = s.assets.find((a) => a.zone === 'edge')!.id;
  s.queue = [{ qid: 'q1', seat: 0, card: card('p950', 'synthetic-monitor'), target, mods: [], paid: 1 }];
  const ev = run(base, s, GM, { t: 'gmHeroActive', asset: target });
  assert.ok(ev.ok);
  assert.equal(ev.events.length, 1);
  assert.equal(ev.events[0]!.type, 'gmHeroActiveUsed');
  assert.deepEqual(ev.events[0]!.all, { hero: BLUE, asset: target });
  assert.equal(ev.events[0]!.players, undefined);
  s = ev.state;
  assert.equal(s.gm.stars, 18);
  assert.equal(s.gm.activeUsed, true);
  assert.equal(s.assets.find((a) => a.id === target)!.fortify, 15);
  fails(base, s, GM, { t: 'gmHeroActive', asset: target }, 'active_used');
  const r = run(base, s, GM, { t: 'gmEndTurn' });
  assert.ok(r.ok);
  const e = r.events.find((x) => x.type === 'fixResolved') as Extract<GameEvent, { type: 'fixResolved' }>;
  const passive = s.assets.find((a) => a.id === target)!.domain === 'routing' ? 3 : 0; // The Tangled Core: +3 SNAG on routing assets
  assert.equal(e.all.rolls.snagPower, 15 + passive);
  assert.equal(r.state.assets.find((a) => a.id === target)!.fortify, 0);
});

test('gm fortify needs a live asset: bad_target otherwise, nothing paid', () => {
  const s = gmTurn(BLUE);
  fails(base, s, GM, { t: 'gmHeroActive' }, 'bad_target');
  fails(base, s, GM, { t: 'gmHeroActive', asset: 'nope' }, 'bad_target');
  const t = structuredClone(s);
  t.assets[0]!.restored = true;
  fails(base, t, GM, { t: 'gmHeroActive', asset: t.assets[0]!.id }, 'bad_target');
  const low = structuredClone(s);
  low.gm.stars = 1;
  fails(base, low, GM, { t: 'gmHeroActive', asset: low.assets[0]!.id }, 'not_enough_stars');
});

test('gm gainStars adds n now; the flag resets next GM turn', () => {
  let s = gmTurn(RESILIENCE);
  s = step(base, s, GM, { t: 'gmHeroActive' });
  assert.equal(s.gm.stars, 22);
  assert.equal(s.gm.activeUsed, true);
  fails(base, s, GM, { t: 'gmHeroActive' }, 'active_used');
  s = step(base, s, GM, { t: 'gmEndTurn' });
  for (let guard = 0; guard < 6 && s.phase !== 'gm_turn'; guard++) {
    s = step(base, s, P(cur(s)), { t: 'beginTurn', quizCorrect: false });
    s = step(base, s, P(cur(s)), { t: 'endTurn' });
  }
  assert.equal(s.phase, 'gm_turn');
  assert.equal(s.gm.activeUsed, false);
});

test('gm active off the GM turn or by a non-GM -> errors', () => {
  const s = playerTurn(SERVICE);
  fails(base, s, GM, { t: 'gmHeroActive' }, 'wrong_phase');
  const g = gmTurn(RESILIENCE);
  fails(base, g, P(0), { t: 'gmHeroActive' }, 'not_allowed');
});

test('gm drawNow instant draws from the GM deck', () => {
  const c = withInstant(RESILIENCE, { e: 'drawNow', n: 2 });
  let s = createGame({ type: 'open', maxSeats: 20, difficulty: 'beginner', roundCap: 10, gmHero: RESILIENCE, gmDeck: testDeck('gm', RESILIENCE) }, c);
  for (let i = 0; i < 2; i++) s = step(c, s, SYS, { t: 'join', hero: SERVICE, deck: testDeck('player', SERVICE) });
  s = structuredClone(step(c, s, GM, { t: 'start' }, 7));
  s.phase = 'gm_turn';
  s.turnIndex = s.turnOrder.length;
  s.gm.stars = 10;
  const t = step(c, s, GM, { t: 'gmHeroActive' });
  assert.equal(t.gm.hand.length, s.gm.hand.length + 2);
  assert.equal(t.gm.stars, 8);
});

test('scry and drawNow stay invisible to the GM and the admin (views and events identical)', () => {
  for (const hero of [OPERATOR, SOCIAL]) {
    const s = playerTurn(hero);
    const me = cur(s);
    const top = s.seats[me]!.deck.slice(0, 3).map((x) => x.iid);
    const t = step(base, s, P(me), hero === OPERATOR ? { t: 'heroActive', order: [top[1]!, top[0]!, top[2]!] } : { t: 'heroActive' });
    for (const v of [{ kind: 'gm' }, { kind: 'admin' }] as const) {
      if (v.kind === 'gm') assert.deepEqual(viewFor(t, v), viewFor(s, v), hero); // the admin does see star totals, as always
      assert.deepEqual(eventsForViewer(t, v), eventsForViewer(s, v), `${hero} ${v.kind}`);
      assert.ok(!JSON.stringify(viewFor(t, v)).includes(hero), `${hero} ${v.kind}`);
    }
  }
});
