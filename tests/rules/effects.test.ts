import { test } from 'node:test';
import assert from 'node:assert/strict';
import { seededDice } from '../../src/rules/dice.ts';
import { applyAction } from '../../src/rules/actions.ts';
import type { Action, Actor } from '../../src/rules/actions.ts';
import { previewFix, resolveFix } from '../../src/rules/combat.ts';
import type { FixInput } from '../../src/rules/combat.ts';
import { costFor, gmPassives, passivesOf, seatPassives } from '../../src/rules/effects.ts';
import { createGame } from '../../src/rules/state.ts';
import type { CardInstance, GameState, Mod } from '../../src/rules/state.ts';
import { viewFor } from '../../src/rules/views.ts';
import type { FixDef, Content, Effect, RepairDef } from '../../src/rules/types.ts';
import { scriptedDice, testBalance, testContent, testDeck, testHero } from '../helpers.ts';

const content = testContent();
const SYS: Actor = { kind: 'system' };
const GM: Actor = { kind: 'gm' };
const P = (seat: number): Actor => ({ kind: 'player', seat });
const card = (iid: string, defId: string): CardInstance => ({ iid, defId });
const cur = (s: GameState): number => s.turnOrder[s.turnIndex]!;

function step(s: GameState, actor: Actor, a: Action, c: Content = content, seed = 1): GameState {
  const r = applyAction(s, actor, a, c, seededDice(seed));
  assert.ok(r.ok, `expected ok, got ${r.ok ? '' : r.error}`);
  return r.state;
}
function game(c: Content = content, gmHero = 'the-tangled-core'): GameState {
  let s = createGame({ type: 'open', maxSeats: 20, difficulty: 'beginner', roundCap: 10, gmHero, gmDeck: testDeck('gm', gmHero) }, c);
  for (const h of ['service-engineer', 'network-operator', 'mobility-engineer']) {
    s = step(s, SYS, { t: 'join', hero: h, deck: testDeck('player', h) }, c);
  }
  return step(s, GM, { t: 'start' }, c, 7);
}
const seatOf = (s: GameState, hero: string): number => s.seats.findIndex((x) => x.hero === hero);
// Gives the seat the turn, begun, with the given hand and plenty of stars.
function turnOf(s: GameState, seat: number, hand: CardInstance[], c: Content = content): GameState {
  const n = structuredClone(s);
  n.turnIndex = n.turnOrder.indexOf(seat);
  n.phase = 'player_turn';
  n.seats[seat]!.began = false;
  const b = step(n, P(seat), { t: 'beginTurn', quizCorrect: false }, c);
  b.seats[seat]!.hand = hand;
  b.seats[seat]!.stars = 8;
  return b;
}
const edge = (s: GameState): string => s.assets.find((a) => a.zone === 'edge')!.id;

function gmTurn(s: GameState): GameState {
  const n = structuredClone(s);
  n.phase = 'gm_turn';
  n.turnIndex = n.turnOrder.length;
  n.gm.stars = 20;
  return n;
}
function endWith(s: GameState, dice: ReturnType<typeof scriptedDice>) {
  const r = applyAction(s, GM, { t: 'gmEndTurn' }, content, dice);
  assert.ok(r.ok);
  return { state: r.state, events: r.events };
}

const syntheticMonitor = content.cards.get('synthetic-monitor') as FixDef;
function input(over: Partial<FixInput> = {}): FixInput {
  return { card: syntheticMonitor, assetDomain: 'web', snags: [], mods: [], balance: testBalance(), ...over };
}

test('seatPassives sums hero and gear by domain', () => {
  const s = game();
  const seat = seatOf(s, 'service-engineer');
  s.seats[seat]!.gear = [card('p990', 'field-engineers-toolkit')];
  const p = seatPassives(s, seat, content);
  assert.equal(p.fixPower('web'), 8); // hero 5 on web + gear 3 on everything
  assert.equal(p.fixPower('routing'), 3);
  assert.equal(p.dmg('web'), 0);
  const soc = seatPassives(s, seatOf(s, 'mobility-engineer'), content);
  assert.equal(soc.dmg('wireless'), 2);
  assert.equal(soc.dmg('web'), 0);
  assert.equal(soc.fixPower('web'), 0);
});

test('gmPassives reads the GM hero and installed infrastructure', () => {
  const s = game();
  assert.equal(gmPassives(s, content).snagPower('routing'), 3);
  assert.equal(gmPassives(s, content).snagPower('web'), 0);
  assert.equal(gmPassives(s, content).heal, 0);
  s.gm.infra = [card('g990', 'flaky-power-supply')];
  assert.equal(gmPassives(s, content).heal, 3);
});

test('cost reduction never goes below 0', () => {
  const s = game();
  const p = seatPassives(s, seatOf(s, 'network-operator'), content);
  const arp = content.cards.get('clear-the-arp-table')!; // routing, cost 1
  assert.equal(costFor(arp, p), 0);
  assert.equal(costFor(content.cards.get('bgp-traffic-engineering')!, p), 3);
  assert.equal(costFor(syntheticMonitor, p), syntheticMonitor.cost); // wrong domain: no discount
  assert.equal(costFor(arp, passivesOf([{ e: 'cost', n: 5 }])), 0);
  assert.equal(costFor({ ...arp, cost: 0 }, p), 0);
});

test('queueing pays the reduced cost', () => {
  const s = game();
  const seat = seatOf(s, 'network-operator');
  const t = turnOf(s, seat, [card('p900', 'bgp-traffic-engineering')]);
  const n = step(t, P(seat), { t: 'queueFix', iid: 'p900', target: edge(t) });
  assert.equal(n.seats[seat]!.stars, 8 - 3);
});

test('mods shift the FIX range and add damage', () => {
  const mods: Mod[] = [{ src: 'hero', fixPower: 5, dmg: 2 }, { src: 'counter', fixPower: -10 }];
  // syntheticMonitor FIX 30-60, shifted by -5 -> 25-55: 55 is the top, 56 is out of range.
  assert.throws(() => resolveFix(input({ mods }), scriptedDice([0, 56, 0, 1])), /outside/);
  assert.throws(() => resolveFix(input({ mods }), scriptedDice([0, 24, 0, 1])), /outside/);
  const lo = resolveFix(input({ mods }), scriptedDice([0, 25, 0, 1]));
  const hi = resolveFix(input({ mods }), scriptedDice([0, 55, 0, 1]));
  assert.equal(lo.rolls.fixPower, 25);
  assert.equal(hi.rolls.fixPower, 55);
  assert.equal(hi.attBonus, -5);
  assert.equal(hi.dmgBonus, 2);
  // (10 + 2) x good match 1.25 = 15
  assert.equal(hi.damage, 15);
});

test('mods never push damage or the FIX range below 0', () => {
  const r = resolveFix(input({ mods: [{ src: 'counter', fixPower: -500, dmg: -500 }] }), scriptedDice([0, 0, 0, 1]));
  assert.equal(r.rolls.fixPower, 0);
  assert.equal(r.damage, 0);
});

test('a counter is a mod with src counter', () => {
  const s = game();
  const g = gmTurn(s);
  g.queue.push({ qid: 'q1', seat: 0, card: card('p1', 'synthetic-monitor'), target: edge(g), mods: [{ src: 'hero', fixPower: 5 }] });
  g.gm.hand = [card('g901', 'false-alarm')];
  const c = step(g, GM, { t: 'gmCounter', iid: 'g901', qid: 'q1' });
  assert.deepEqual(c.queue[0]!.mods, [{ src: 'hero', fixPower: 5 }, { src: 'counter', fixPower: -20 }]);
});

test('the GM queue view shows its own counters but never hero or gear mods', () => {
  const s = gmTurn(game());
  s.queue.push({ qid: 'q1', seat: 0, card: card('p1', 'synthetic-monitor'), target: edge(s), mods: [{ src: 'hero', fixPower: 5 }, { src: 'gear', fixPower: 3, dmg: 1 }, { src: 'counter', fixPower: -20 }] });
  s.gmQueueOrder = ['q1'];
  assert.deepEqual(viewFor(s, { kind: 'gm' }).queue[0]!.mods, [{ src: 'counter', fixPower: -20 }]);
  assert.deepEqual(viewFor(s, { kind: 'admin' }).queue[0]!.mods, [{ src: 'counter', fixPower: -20 }]);
  assert.equal(viewFor(s, { kind: 'player', seat: 1 }).queue[0]!.mods.length, 3);
  assert.ok(!JSON.stringify(viewFor(s, { kind: 'gm' })).includes('"gear"'));
});

test('queue time freezes hero and gear mods; gear added later changes nothing', () => {
  const s = game();
  const seat = seatOf(s, 'service-engineer');
  const t = turnOf(s, seat, [card('p900', 'synthetic-monitor'), card('p901', 'synthetic-monitor')]);
  const target = edge(t);
  const a = step(t, P(seat), { t: 'queueFix', iid: 'p900', target });
  assert.deepEqual(a.queue[0]!.mods, [{ src: 'hero', fixPower: 5 }]);
  const geared = structuredClone(a);
  geared.seats[seat]!.gear = [card('p990', 'field-engineers-toolkit')];
  assert.deepEqual(geared.queue[0]!.mods, [{ src: 'hero', fixPower: 5 }]); // already queued: untouched
  const b = step(geared, P(seat), { t: 'queueFix', iid: 'p901', target });
  assert.deepEqual(b.queue[1]!.mods, [{ src: 'hero', fixPower: 5 }, { src: 'gear', fixPower: 3 }]);
  assert.deepEqual(b.queue[0]!.mods, [{ src: 'hero', fixPower: 5 }]);
});

test('a hero passive of another domain adds no mod', () => {
  const s = game();
  const seat = seatOf(s, 'mobility-engineer');
  const t = turnOf(s, seat, [card('p900', 'synthetic-monitor')]);
  const n = step(t, P(seat), { t: 'queueFix', iid: 'p900', target: edge(t) });
  assert.deepEqual(n.queue[0]!.mods, []);
});

test('GM passive def raises effective SNAG, still capped at 80', () => {
  const s = gmTurn(game());
  const vpn = s.assets.find((a) => a.zone === 'edge')!;
  vpn.domain = 'routing'; // the-tangled-core: +3 SNAG on routing assets
  s.queue.push({ qid: 'q1', seat: 0, card: card('p1', 'synthetic-monitor'), target: vpn.id, mods: [] });
  // No snags: SNAG is exactly the passive 3. The script checks the SNAG roll range [3, 3].
  assert.throws(() => endWith(s, scriptedDice([0, 50, 2, 1])), /outside/);
  const ok = endWith(s, scriptedDice([0, 50, 3, 1]));
  assert.equal(ok.events.find((e) => e.type === 'fixResolved')!.all!.rolls.snagPower, 3);
  // A 78-80 snag plus 3 would be 81-83: capped at 80 on both ends.
  const capped = structuredClone(s);
  capped.assets.find((a) => a.id === vpn.id)!.snags.push({ iid: 'g950', defId: 'broadcast-storm', snagPower: [78, 80], domain: 'any', remaining: 3 });
  assert.throws(() => endWith(capped, scriptedDice([0, 50, 79, 1])), /outside/);
  const c = endWith(capped, scriptedDice([0, 50, 80, 1]));
  assert.equal(c.events.find((e) => e.type === 'fixResolved')!.all!.rolls.snagPower, 80);
});

test('fixResolved: all part has totals only, players part has itemised mods', () => {
  const s = gmTurn(game());
  const mods: Mod[] = [{ src: 'hero', fixPower: 5 }, { src: 'gear', fixPower: 3, dmg: 1 }, { src: 'counter', fixPower: -2 }];
  s.queue.push({ qid: 'q1', seat: 1, card: card('p1', 'synthetic-monitor'), target: edge(s), mods });
  const { events } = endWith(s, scriptedDice([0, 50, 0, 1]));
  const ev = events.find((e) => e.type === 'fixResolved')!;
  assert.deepEqual(ev.all!.bonus, { fixPower: 6, dmg: 1 });
  assert.deepEqual(ev.players!.mods, mods);
  assert.ok(!('mods' in ev.all!));
  assert.ok(!JSON.stringify(ev.all).includes('hero'));
  assert.ok(!JSON.stringify(ev.all).includes('gear'));
  assert.equal(ev.gm, undefined);
  // The GM's own event view carries the totals but not the itemisation.
  const gmEvents = viewFor(structuredClone(s), { kind: 'gm' }).events;
  assert.ok(!JSON.stringify(gmEvents).includes('"mods"'));
});

test('preview matches resolve with mods (2,000 seeded rolls)', () => {
  const fix = input({
    card: { ...syntheticMonitor, fixPower: [30, 70], dmg: 7, crit: 5 },
    snags: [{ snagPower: [5, 15], domain: 'web' }, { snagPower: [10, 20], domain: 'wireless' }],
    mods: [{ src: 'hero', fixPower: 5, dmg: 3 }, { src: 'counter', fixPower: -12 }],
    snagBonus: 4,
  });
  const preview = previewFix(fix);
  const dice = seededDice(2026);
  for (let i = 0; i < 2000; i++) {
    const r = resolveFix(fix, dice);
    assert.ok(r.hitChance >= preview.hit[0] && r.hitChance <= preview.hit[1], `hit chance ${r.hitChance}`);
    if (r.hit) assert.ok(r.damage >= preview.damage[0] && r.damage <= preview.damage[1], `damage ${r.damage}`);
  }
});

// A content copy whose heroes carry extra passives, to exercise the flat effects.
function withPassives(player: Effect[], gm: Effect[]): Content {
  const heroes = new Map(content.heroes);
  for (const [id, h] of content.heroes) heroes.set(id, { ...h, passive: h.side === 'gm' ? gm : player });
  return { ...content, heroes };
}

test('beginTurn adds passive income and draw; hand limit grows with passive handLimit', () => {
  const c = withPassives([{ e: 'income', n: 2 }, { e: 'draw', n: 1 }, { e: 'handLimit', n: 2 }], []);
  const s = game(c);
  const seat = cur(s);
  const before = structuredClone(s.seats[seat]!);
  const t = step(s, P(seat), { t: 'beginTurn', quizCorrect: true }, c);
  const x = t.seats[seat]!;
  assert.equal(x.stars, Math.min(testBalance().playerStarCap, c.balance.playerStartStars + 2));
  assert.equal(x.hand.length, before.hand.length + c.balance.drawPerTurn + c.balance.quizBonusDraw + 1);
  // Hand limit 7 + 2: nine cards may end the turn, ten may not.
  const nine = structuredClone(t);
  nine.seats[seat]!.hand = Array.from({ length: c.balance.handLimit + 2 }, (_, i) => card(`p8${i}`, 'synthetic-monitor'));
  step(nine, P(seat), { t: 'endTurn' }, c);
  const ten = structuredClone(nine);
  ten.seats[seat]!.hand.push(card('p899', 'synthetic-monitor'));
  const r = applyAction(ten, P(seat), { t: 'endTurn' }, c, seededDice(1));
  assert.deepEqual(r.ok ? 'ok' : r.error, 'hand_over_limit');
  // A timeout discards down to the raised limit.
  const to = applyAction(ten, SYS, { t: 'timeout' }, c, seededDice(1));
  assert.ok(to.ok);
  if (to.ok) assert.equal(to.state.seats[seat]!.hand.length, c.balance.handLimit + 2);
});

test('GM turn adds passive income and draw; snags last longer; repairs heal more', () => {
  const c = withPassives([], [{ e: 'income', n: 3 }, { e: 'draw', n: 2 }, { e: 'duration', n: 1 }, { e: 'heal', n: 4 }]);
  const s = game(c);
  let g = s;
  while (g.phase === 'player_turn') {
    g = step(g, P(cur(g)), { t: 'beginTurn', quizCorrect: false }, c);
    g = structuredClone(g);
    g.seats[cur(g)]!.hand = [];
    g = step(g, P(cur(g)), { t: 'endTurn' }, c);
  }
  assert.equal(g.phase, 'gm_turn');
  assert.equal(g.gm.stars, 20 + 3);
  assert.equal(g.gm.hand.length, c.balance.gmDraw + 2);
  const target = edge(g);
  g.gm.hand = [card('g901', 'broadcast-storm')];
  const snagged = step(g, GM, { t: 'gmSnag', iid: 'g901', target }, c);
  const broadcastStorm = content.cards.get('broadcast-storm') as { duration: number };
  assert.equal(snagged.assets.find((a) => a.id === target)!.snags[0]!.remaining, broadcastStorm.duration + 1);
  const repairId = [...content.cards.values()].find((d): d is RepairDef => d.kind === 'repair')!;
  const hurt = structuredClone(snagged);
  hurt.gm.hand = [card('g903', repairId.id)];
  const a = hurt.assets.find((x) => x.id === target)!;
  a.hp = 1;
  const healed = step(hurt, GM, { t: 'gmRepair', iid: 'g903', target }, c);
  assert.equal(healed.assets.find((x) => x.id === target)!.hp, Math.min(a.maxHp, 1 + repairId.heal + 4));
});
