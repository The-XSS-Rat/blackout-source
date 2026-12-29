import { test } from 'node:test';
import assert from 'node:assert/strict';
import { seededDice } from '../../src/rules/dice.ts';
import { applyAction } from '../../src/rules/actions.ts';
import type { Action, Actor, RuleError } from '../../src/rules/actions.ts';
import { reachable } from '../../src/rules/board.ts';
import { GEAR_SLOTS } from '../../src/rules/actions.ts';
import { createGame } from '../../src/rules/state.ts';
import type { CardInstance, GameEvent, GameState } from '../../src/rules/state.ts';
import { eventsForViewer, viewFor } from '../../src/rules/views.ts';
import { testContent, testDeck, testHero } from '../helpers.ts';

const content = testContent();
const SYS: Actor = { kind: 'system' };
const GM: Actor = { kind: 'gm' };
const P = (seat: number): Actor => ({ kind: 'player', seat });

function run(s: GameState, actor: Actor, a: Action, seed = 1) {
  return applyAction(s, actor, a, content, seededDice(seed));
}
function step(s: GameState, actor: Actor, a: Action, seed = 1): GameState {
  const r = run(s, actor, a, seed);
  assert.ok(r.ok, `expected ok, got ${r.ok ? '' : r.error}`);
  return r.state;
}
function events(s: GameState, actor: Actor, a: Action): GameEvent[] {
  const r = run(s, actor, a);
  assert.ok(r.ok, `expected ok, got ${r.ok ? '' : r.error}`);
  return r.events;
}
function fails(s: GameState, actor: Actor, a: Action, error: RuleError): void {
  const r = run(s, actor, a);
  assert.deepEqual(r.ok ? 'ok' : r.error, error);
}
const card = (iid: string, defId: string): CardInstance => ({ iid, defId });
const cur = (s: GameState): number => s.turnOrder[s.turnIndex]!;

// service-engineer: web + addressing. A two-seat game with the current seat already begun, rich, with the given hand.
function playerTurn(hand: CardInstance[]): GameState {
  let s = createGame({ type: 'open', maxSeats: 20, difficulty: 'beginner', roundCap: 10, gmHero: testHero('gm'), gmDeck: testDeck('gm') }, content);
  for (let i = 0; i < 2; i++) s = step(s, SYS, { t: 'join', hero: testHero('player'), deck: testDeck('player') });
  s = step(s, GM, { t: 'start' }, 7);
  s = step(s, P(cur(s)), { t: 'beginTurn', quizCorrect: false });
  s = structuredClone(s);
  s.seats[cur(s)]!.hand = hand;
  s.seats[cur(s)]!.stars = 10;
  return s;
}
function gmTurn(hand: CardInstance[]): GameState {
  const s = structuredClone(playerTurn([]));
  s.phase = 'gm_turn';
  s.turnIndex = s.turnOrder.length;
  s.gm.stars = 20;
  s.gm.hand = hand;
  return s;
}
const seatOf = (s: GameState) => s.seats[cur(s)]!;

test('equip pays and moves the card', () => {
  const s = playerTurn([card('p901', 'field-engineers-toolkit'), card('p902', 'topology-discovery')]);
  const me = cur(s);
  const t = step(s, P(me), { t: 'equip', iid: 'p901' });
  const seat = t.seats[me]!;
  assert.deepEqual(seat.gear.map((c) => c.iid), ['p901']);
  assert.deepEqual(seat.hand.map((c) => c.iid), ['p902']);
  assert.equal(seat.stars, 10 - (content.cards.get('field-engineers-toolkit')!.cost));
});

test('equip needs the own turn, a begun turn and a gear card', () => {
  const s = playerTurn([card('p901', 'field-engineers-toolkit'), card('p902', 'topology-discovery')]);
  const me = cur(s);
  fails(s, P(1 - me), { t: 'equip', iid: 'p901' }, 'not_your_turn');
  fails(s, P(me), { t: 'equip', iid: 'p902' }, 'wrong_card_kind');
  fails(s, P(me), { t: 'equip', iid: 'p999' }, 'not_in_hand');
  const poor = structuredClone(s);
  poor.seats[me]!.stars = 0;
  fails(poor, P(me), { t: 'equip', iid: 'p901' }, 'not_enough_stars');
  const fresh = structuredClone(s);
  fresh.seats[me]!.began = false;
  fails(fresh, P(me), { t: 'equip', iid: 'p901' }, 'must_begin_turn');
});

test('Review Focus 1: a fourth gear without replace -> slots_full, nothing paid or moved', () => {
  const s = playerTurn([card('p904', 'field-engineers-toolkit')]);
  const me = cur(s);
  s.seats[me]!.gear = [card('p901', 'field-engineers-toolkit'), card('p902', 'field-engineers-toolkit'), card('p903', 'field-engineers-toolkit')];
  assert.equal(GEAR_SLOTS, 3);
  const r = run(s, P(me), { t: 'equip', iid: 'p904' });
  assert.deepEqual(r.ok ? 'ok' : r.error, 'slots_full');
  assert.equal(seatOf(s).stars, 10);
  assert.equal(seatOf(s).gear.length, 3);
  assert.deepEqual(seatOf(s).hand.map((c) => c.iid), ['p904']);
  assert.equal(seatOf(s).discard.length, 0);
});

test('replace discards the old gear', () => {
  const s = playerTurn([card('p904', 'field-engineers-toolkit')]);
  const me = cur(s);
  s.seats[me]!.gear = [card('p901', 'field-engineers-toolkit'), card('p902', 'field-engineers-toolkit'), card('p903', 'field-engineers-toolkit')];
  const before = s.seats[me]!.discard.length;
  const t = step(s, P(me), { t: 'equip', iid: 'p904', replace: 'p902' });
  const seat = t.seats[me]!;
  assert.deepEqual(seat.gear.map((c) => c.iid).sort(), ['p901', 'p903', 'p904']);
  assert.equal(seat.discard.length, before + 1);
  assert.equal(seat.discard.at(-1)!.iid, 'p902');
  assert.equal(seat.stars, 10 - content.cards.get('field-engineers-toolkit')!.cost);
  // naming something that is not equipped is refused and changes nothing
  fails(s, P(me), { t: 'equip', iid: 'p904', replace: 'p555' }, 'not_allowed');
});

test('off-colour gear (for example from a trade) -> off_colour, nothing paid or moved', () => {
  const s = playerTurn([card('p901', 'packet-capture-rig')]); // routing: not a service-engineer colour
  const me = cur(s);
  const r = run(s, P(me), { t: 'equip', iid: 'p901' });
  assert.deepEqual(r.ok ? 'ok' : r.error, 'off_colour');
  assert.equal(seatOf(s).stars, 10);
  assert.equal(seatOf(s).gear.length, 0);
  // in-colour and colourless gear are fine
  const ok = playerTurn([card('p901', 'browser-developer-tools'), card('p902', 'field-engineers-toolkit')]);
  step(ok, P(cur(ok)), { t: 'equip', iid: 'p901' });
  step(ok, P(cur(ok)), { t: 'equip', iid: 'p902' });
});

test('Review Focus 4: a trade naming equipped gear -> not_in_hand, nobody pays (propose and accept)', () => {
  const s = playerTurn([card('p901', 'field-engineers-toolkit'), card('p902', 'topology-discovery')]);
  const me = cur(s);
  const other = 1 - me;
  s.seats[other]!.hand = [card('p801', 'topology-discovery')];
  s.seats[other]!.stars = 5;
  const eq = step(s, P(me), { t: 'equip', iid: 'p901' });
  // propose: the equipped iid is not in the hand
  fails(eq, P(me), { t: 'proposeTrade', to: other, give: ['p901'], take: ['p801'] }, 'not_in_hand');
  fails(eq, P(other), { t: 'proposeTrade', to: me, give: ['p801'], take: ['p901'] }, 'not_in_hand');
  // accept: propose while in hand, equip, then the other side accepts
  const proposed = step(s, P(me), { t: 'proposeTrade', to: other, give: ['p901'], take: ['p801'] });
  const tradeId = proposed.trades[0]!.id;
  const equipped = step(proposed, P(me), { t: 'equip', iid: 'p901' });
  const starsBefore = equipped.seats.map((x) => x.stars);
  const r = run(equipped, P(other), { t: 'acceptTrade', tradeId });
  assert.deepEqual(r.ok ? 'ok' : r.error, 'not_in_hand');
  assert.deepEqual(equipped.seats.map((x) => x.stars), starsBefore);
  assert.deepEqual(equipped.seats[me]!.gear.map((c) => c.iid), ['p901']);
  // gear still in hand can be traded
  const hand = playerTurn([card('p901', 'field-engineers-toolkit')]);
  hand.seats[1 - cur(hand)]!.hand = [card('p801', 'topology-discovery')];
  const p = step(hand, P(cur(hand)), { t: 'proposeTrade', to: 1 - cur(hand), give: ['p901'], take: ['p801'] });
  step(p, P(1 - cur(hand)), { t: 'acceptTrade', tradeId: p.trades[0]!.id });
});

test('equipped gear does not count against the hand limit, and cannot be released', () => {
  const limit = content.balance.handLimit;
  const hand = Array.from({ length: limit }, (_, i) => card(`p${700 + i}`, 'topology-discovery'));
  const s = playerTurn([card('p901', 'field-engineers-toolkit'), ...hand]);
  const me = cur(s);
  assert.equal(s.seats[me]!.hand.length, limit + 1);
  fails(s, P(me), { t: 'endTurn' }, 'hand_over_limit');
  const t = step(s, P(me), { t: 'equip', iid: 'p901' });
  step(t, P(me), { t: 'endTurn' });
  fails(t, P(me), { t: 'release', iids: ['p901'] }, 'not_in_hand');
});

test('gearEquipped has no all or gm part, and the GM view and events do not change', () => {
  const s = playerTurn([card('p901', 'field-engineers-toolkit')]);
  const me = cur(s);
  const ev = events(s, P(me), { t: 'equip', iid: 'p901' });
  assert.equal(ev.length, 1);
  const e = ev[0]!;
  assert.equal(e.type, 'gearEquipped');
  assert.equal(e.all, undefined);
  assert.equal(e.gm, undefined);
  assert.deepEqual(e.players, { seat: me, card: 'field-engineers-toolkit' });
  const t = step(s, P(me), { t: 'equip', iid: 'p901' });
  // The GM learns nothing: identical view and events (stars are hidden from the GM too).
  assert.deepEqual(viewFor(t, { kind: 'gm' }), viewFor(s, { kind: 'gm' }));
  assert.deepEqual(eventsForViewer(t, { kind: 'gm' }), eventsForViewer(s, { kind: 'gm' }));
  assert.ok(!JSON.stringify(viewFor(t, { kind: 'admin' })).includes('field-engineers-toolkit')); // the admin never sees gear
  assert.ok(!JSON.stringify(viewFor(t, { kind: 'gm' })).includes('field-engineers-toolkit'));
  // Players see it, with the gear in the seat's view.
  assert.ok(eventsForViewer(t, { kind: 'player', seat: 1 - me }).some((x) => x.type === 'gearEquipped'));
  const mine = viewFor(t, { kind: 'player', seat: me }).seats[me]!;
  assert.deepEqual(mine.gear, [{ iid: 'p901', defId: 'field-engineers-toolkit' }]);
});

test('gear passive applies to fixes queued after equipping only', () => {
  const s = playerTurn([card('p901', 'field-engineers-toolkit'), card('p902', 'synthetic-monitor'), card('p903', 'synthetic-monitor')]);
  const me = cur(s);
  const target = [...reachable(s.assets, s.links)][0]!;
  const a = step(s, P(me), { t: 'queueFix', iid: 'p902', target });
  const b = step(a, P(me), { t: 'equip', iid: 'p901' });
  const c = step(b, P(me), { t: 'queueFix', iid: 'p903', target });
  const before = c.queue.find((q) => q.card.iid === 'p902')!;
  const after = c.queue.find((q) => q.card.iid === 'p903')!;
  assert.ok(!before.mods.some((m) => m.src === 'gear'));
  assert.deepEqual(after.mods.filter((m) => m.src === 'gear'), [{ src: 'gear', fixPower: 3 }]);
});

test('gmInstall pays, moves the card and is public', () => {
  const s = gmTurn([card('g901', 'flaky-power-supply'), card('g902', 'packet-loss')]);
  const ev = events(s, GM, { t: 'gmInstall', iid: 'g901' });
  assert.equal(ev.length, 1);
  assert.equal(ev[0]!.type, 'infraInstalled');
  assert.deepEqual(ev[0]!.all, { card: 'flaky-power-supply' });
  assert.equal(ev[0]!.players, undefined);
  assert.equal(ev[0]!.gm, undefined);
  const t = step(s, GM, { t: 'gmInstall', iid: 'g901' });
  assert.deepEqual(t.gm.infra.map((c) => c.iid), ['g901']);
  assert.deepEqual(t.gm.hand.map((c) => c.iid), ['g902']);
  assert.equal(t.gm.stars, 20 - content.cards.get('flaky-power-supply')!.cost);
  for (const v of [{ kind: 'gm' }, { kind: 'player', seat: 0 }, { kind: 'admin' }] as const) {
    assert.ok(eventsForViewer(t, v).some((x) => x.type === 'infraInstalled' && (x.data as { card: string }).card === 'flaky-power-supply'), v.kind);
    assert.deepEqual(viewFor(t, v).gm.infra, [{ iid: 'g901', defId: 'flaky-power-supply' }], v.kind);
  }
});

test('gmInstall: wrong card, wrong phase, off colour, slots_full, replace', () => {
  const s = gmTurn([card('g901', 'packet-loss'), card('g902', 'single-zone-design'), card('g903', 'flaky-power-supply')]);
  fails(s, GM, { t: 'gmInstall', iid: 'g901' }, 'wrong_card_kind');
  fails(s, GM, { t: 'gmInstall', iid: 'g999' }, 'not_in_hand');
  fails(s, P(0), { t: 'gmInstall', iid: 'g903' }, 'not_allowed');
  fails(playerTurn([]), GM, { t: 'gmInstall', iid: 'g903' }, 'wrong_phase');
  // the-tangled-core has no cloud colour
  const off = run(s, GM, { t: 'gmInstall', iid: 'g902' });
  assert.deepEqual(off.ok ? 'ok' : off.error, 'off_colour');
  assert.equal(s.gm.stars, 20);
  const full = structuredClone(s);
  full.gm.infra = [card('g801', 'flaky-power-supply'), card('g802', 'flaky-power-supply'), card('g803', 'flaky-power-supply')];
  const r = run(full, GM, { t: 'gmInstall', iid: 'g903' });
  assert.deepEqual(r.ok ? 'ok' : r.error, 'slots_full');
  assert.equal(full.gm.stars, 20);
  assert.equal(full.gm.infra.length, 3);
  const t = step(full, GM, { t: 'gmInstall', iid: 'g903', replace: 'g802' });
  assert.deepEqual(t.gm.infra.map((c) => c.iid).sort(), ['g801', 'g803', 'g903']);
  assert.equal(t.gmDiscard.at(-1)!.iid, 'g802');
  fails(full, GM, { t: 'gmInstall', iid: 'g903', replace: 'g555' }, 'not_allowed');
});

test('installed infrastructure takes effect on later GM actions', () => {
  const s = gmTurn([card('g901', 'flaky-power-supply'), card('g902', 'the-fault-returns')]);
  const t = step(s, GM, { t: 'gmInstall', iid: 'g901' });
  const asset = t.assets[0]!;
  asset.hp = 1;
  asset.maxHp = 100;
  const heal = (content.cards.get('the-fault-returns') as { heal: number }).heal;
  const u = step(t, GM, { t: 'gmRepair', iid: 'g902', target: asset.id });
  assert.equal(u.assets[0]!.hp, 1 + heal + 3); // flaky-power-supply: repairs heal 3 more
});

test('content: at least 7 gear (6 new) and 5 infrastructure (4 new), some in starter decks', () => {
  const gear = [...content.cards.values()].filter((c) => c.kind === 'gear');
  const infra = [...content.cards.values()].filter((c) => c.kind === 'infrastructure');
  assert.ok(gear.length >= 7);
  assert.ok(infra.length >= 5);
  const starters = [...Object.values(content.starters.player), ...Object.values(content.starters.gm)].flat();
  assert.ok(starters.some((id) => content.cards.get(id)!.kind === 'gear'));
  assert.ok(starters.some((id) => content.cards.get(id)!.kind === 'infrastructure'));
});
