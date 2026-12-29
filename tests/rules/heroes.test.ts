import { test } from 'node:test';
import assert from 'node:assert/strict';
import { seededDice } from '../../src/rules/dice.ts';
import { applyAction } from '../../src/rules/actions.ts';
import type { Action, Actor } from '../../src/rules/actions.ts';
import { createGame } from '../../src/rules/state.ts';
import type { GameState } from '../../src/rules/state.ts';
import { validateDeck } from '../../src/rules/decks.ts';
import { eventsForViewer, viewFor } from '../../src/rules/views.ts';
import type { Viewer } from '../../src/rules/views.ts';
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
function lobby(heroes: string[]): GameState {
  let s = createGame({ type: 'open', maxSeats: 20, difficulty: 'beginner', roundCap: 10, gmHero: testHero('gm'), gmDeck: testDeck('gm') }, content);
  for (const h of heroes) s = step(s, SYS, { t: 'join', hero: h, deck: testDeck('player', h) });
  return s;
}

const serviceEngineer = testHero('player', 0); // web + addressing
const some = (id: string) => content.cards.get(id)!;

test('deck with an off-colour card -> off_colour', () => {
  const deck = [...testDeck('player', serviceEngineer)];
  deck[0] = 'change-the-channel'; // wireless is not a Service Engineer colour
  assert.ok(some('change-the-channel'));
  assert.deepEqual(validateDeck(serviceEngineer, deck, 'player', content), ['off_colour']);
});

test('colourless cards are always allowed', () => {
  for (const hero of content.heroes.values()) {
    if (hero.side !== 'player') continue;
    const deck = testDeck('player', hero.id);
    assert.ok(deck.includes('ping-test') && deck.includes('rent-spare-bandwidth'));
    assert.deepEqual(validateDeck(hero.id, deck, 'player', content), []);
  }
  for (const hero of content.heroes.values()) {
    if (hero.side !== 'gm') continue;
    const deck = testDeck('gm', hero.id);
    assert.ok(deck.includes('approval-queue') && deck.includes('packet-loss')); // 'any' snag and counter
    assert.deepEqual(validateDeck(hero.id, deck, 'gm', content), []);
  }
});

test('GM deck may use three colours', () => {
  const h = content.heroes.get(testHero('gm'))!;
  assert.equal(h.colours.length, 3);
  const colours = new Set(testDeck('gm', h.id).flatMap((id) => {
    const c = some(id);
    return c.kind === 'snag' && c.domain !== 'any' ? [c.domain] : [];
  }));
  assert.deepEqual([...colours].sort(), [...h.colours].sort());
  assert.deepEqual(validateDeck(h.id, testDeck('gm', h.id), 'gm', content), []);
});

test('unknown hero -> unknown_hero; so is a hero of the other side', () => {
  assert.deepEqual(validateDeck('nobody', testDeck('player'), 'player', content), ['unknown_hero']);
  assert.deepEqual(validateDeck(testHero('gm'), testDeck('player'), 'player', content), ['unknown_hero']);
});

test('a hero id in a deck -> hero_in_deck', () => {
  const deck = [...testDeck('player', serviceEngineer)];
  deck[0] = serviceEngineer;
  assert.deepEqual(validateDeck(serviceEngineer, deck, 'player', content), ['hero_in_deck']);
});

test('heroes: every one has a starter deck, a passive and a 1-3 star active; the player heroes cover all six colours', () => {
  const all = [...content.heroes.values()];
  for (const side of ['player', 'gm'] as const) {
    const ids = all.filter((h) => h.side === side).map((h) => h.id);
    assert.ok(ids.length >= (side === 'player' ? 3 : 2));
    assert.deepEqual(Object.keys(content.starters[side]).sort(), [...ids].sort());
  }
  assert.deepEqual([...new Set(all.filter((h) => h.side === 'player').flatMap((h) => h.colours))].sort(),
    ['cloud', 'wireless', 'cabling', 'addressing', 'routing', 'web'].sort());
  for (const h of all) {
    assert.equal(h.colours.length, h.side === 'player' ? 2 : 3);
    assert.ok(h.passive.length >= 1);
    assert.ok(h.active.cost >= 1 && h.active.cost <= 3);
  }
});

test('join stores the hero and hides it from the all part', () => {
  const s = lobby([serviceEngineer, testHero('player', 1)]);
  assert.equal(s.seats[0]!.hero, serviceEngineer);
  assert.equal(s.seats[1]!.hero, testHero('player', 1));
  assert.deepEqual(s.seats[0]!.gear, []);
  assert.equal(s.seats[0]!.activeUsed, false);
  assert.equal(s.gm.hero, testHero('gm'));
  assert.deepEqual(s.gm.infra, []);
  assert.equal(s.gm.activeUsed, false);
  const joined = s.events.filter((e) => e.type === 'joined');
  assert.equal(joined.length, 2);
  for (const e of joined) {
    assert.ok(e.all && !JSON.stringify(e.all).includes('hero'));
    assert.equal(e.gm, undefined);
  }
  assert.deepEqual(joined[0]!.players, { hero: serviceEngineer });
});

test('a player hero reaches no GM or admin view; the GM hero is public', () => {
  const heroes = [serviceEngineer, testHero('player', 1), testHero('player', 2)];
  let s = lobby(heroes);
  s = step(s, GM, { t: 'start' }, 7);
  // Every other player hero must stay out of the GM and admin views too (none is seated, so none may appear).
  const unseated = [...content.heroes.values()].filter((h) => h.side === 'player' && !heroes.includes(h.id)).map((h) => h.id);
  for (const v of [{ kind: 'gm' }, { kind: 'admin' }] as Viewer[]) {
    const json = JSON.stringify(viewFor(s, v));
    for (const h of [...heroes, ...unseated]) assert.ok(!json.includes(h), `${v.kind} view mentions ${h}`);
    assert.ok(json.includes(testHero('gm')));
    assert.equal(viewFor(s, v).gm.hero, testHero('gm'));
    for (const e of eventsForViewer(s, v)) assert.ok(!JSON.stringify(e).includes('"hero"'));
  }
  const pv = viewFor(s, { kind: 'player', seat: 1 });
  assert.deepEqual(pv.seats.map((x) => x.hero), heroes);
  assert.equal(pv.gm.hero, testHero('gm'));
  assert.ok(eventsForViewer(s, { kind: 'player', seat: 1 }).some((e) => e.type === 'joined' && e.data.hero === serviceEngineer));
});

test('after the end the GM sees the heroes; the admin still does not', () => {
  let s = lobby([serviceEngineer, testHero('player', 1)]);
  s = step(s, GM, { t: 'start' }, 7);
  s = step(s, { kind: 'admin' }, { t: 'endGame' }, 9);
  assert.equal(viewFor(s, { kind: 'gm' }).seats[0]!.hero, serviceEngineer);
  assert.equal(viewFor(s, { kind: 'admin' }).seats[0]!.hero, undefined);
});

test('join with a bad hero or an off-colour deck -> illegal_deck; createGame throws illegal_gm_deck', () => {
  const s = lobby([]);
  for (const a of [
    { t: 'join', hero: 'nobody', deck: testDeck('player') },
    { t: 'join', hero: testHero('player', 1), deck: testDeck('player', serviceEngineer) },
    { t: 'join', hero: testHero('gm'), deck: testDeck('player') },
  ] as Action[]) {
    const r = applyAction(s, SYS, a, content, seededDice(1));
    assert.deepEqual(r.ok ? 'ok' : r.error, 'illegal_deck');
  }
  const cfg = { type: 'open', maxSeats: 5, difficulty: 'beginner', roundCap: 10 } as const;
  assert.throws(() => createGame({ ...cfg, gmHero: 'nobody', gmDeck: testDeck('gm') }, content), /illegal_gm_deck/);
  assert.throws(() => createGame({ ...cfg, gmHero: testHero('gm', 1), gmDeck: testDeck('gm', testHero('gm', 0)) }, content), /illegal_gm_deck/);
});

test('a traded off-colour fix can be queued', () => {
  let s = step(lobby([serviceEngineer, testHero('player', 1)]), GM, { t: 'start' }, 7);
  const me = s.turnOrder[s.turnIndex]!;
  const other = 1 - me;
  s = step(s, P(me), { t: 'beginTurn', quizCorrect: false });
  s = structuredClone(s);
  // Seat `me` holds an off-colour card (wireless) by trade: plays are not colour-restricted.
  const mine = s.seats[me]!;
  assert.ok(![...content.heroes.get(mine.hero)!.colours].includes('wireless'));
  mine.hand = [{ iid: 'p901', defId: 'change-the-channel' }];
  s.seats[other]!.hand = [];
  s = step(s, P(me), { t: 'queueFix', iid: 'p901', target: 'portal' }, 11);
  assert.equal(s.queue.length, 1);
  assert.equal(s.queue[0]!.card.defId, 'change-the-channel');
});
