import { test } from 'node:test';
import assert from 'node:assert/strict';
import { seededDice } from '../../src/rules/dice.ts';
import { applyAction } from '../../src/rules/actions.ts';
import type { Action, Actor, RuleError } from '../../src/rules/actions.ts';
import { createGame } from '../../src/rules/state.ts';
import type { CardInstance, GameEvent, GameState, Mod } from '../../src/rules/state.ts';
import type { Domain } from '../../src/rules/types.ts';
import { eventsForViewer, viewFor } from '../../src/rules/views.ts';
import { scriptedDice, testContent, testDeck, testHero } from '../helpers.ts';

const content = testContent();
const SYS: Actor = { kind: 'system' };
const GM: Actor = { kind: 'gm' };
const P = (seat: number): Actor => ({ kind: 'player', seat });
const HIT = 1; // a d100 roll that hits whenever the hit chance is at least 5
const KEEP = 1; // shuffle roll that keeps a two-fix queue in order

function step(s: GameState, actor: Actor, a: Action, dice = seededDice(1)): GameState {
  const r = applyAction(s, actor, a, content, dice);
  assert.ok(r.ok, `expected ok, got ${r.ok ? '' : r.error}`);
  return r.state;
}
function fails(s: GameState, actor: Actor, a: Action, error: RuleError): void {
  const r = applyAction(s, actor, a, content, seededDice(1));
  assert.deepEqual(r.ok ? 'ok' : r.error, error);
}
function started(players = 2): GameState {
  let s = createGame({ type: 'open', maxSeats: 20, difficulty: 'beginner', roundCap: 10, gmHero: testHero('gm'), gmDeck: testDeck('gm') }, content);
  for (let i = 0; i < players; i++) s = step(s, SYS, { t: 'join', hero: testHero('player'), deck: testDeck('player') });
  return step(s, GM, { t: 'start' }, seededDice(7));
}
const card = (iid: string, defId: string): CardInstance => ({ iid, defId });
const asset = (s: GameState, id: string) => s.assets.find((a) => a.id === id)!;

// A hand-built GM turn with an empty queue and the old fixed domains.
function gmTurn(): GameState {
  const s = structuredClone(started());
  s.phase = 'gm_turn';
  s.turnIndex = s.turnOrder.length;
  s.gm.stars = 20;
  s.gm.hand = [];
  const domains: Record<string, Domain> = { portal: 'web', mail: 'wireless', vpn: 'routing', api: 'cloud', directory: 'addressing', grid: 'cabling' };
  for (const a of s.assets) {
    a.gem = a.id === 'grid';
    if (domains[a.id]) a.domain = domains[a.id]!;
  }
  return s;
}
function queue(s: GameState, qid: string, seat: number, defId: string, target: string, mods: Mod[] = []): void {
  s.queue.push({ qid, seat, card: card(`p${qid}`, defId), target, mods });
  s.gmQueueOrder.push(qid);
}
const give = (s: GameState, iid: string, defId: string): void => { s.gm.hand.push(card(iid, defId)); };
function endWith(s: GameState, rolls: number[]): { state: GameState; events: GameEvent[] } {
  const r = applyAction(s, GM, { t: 'gmEndTurn' }, content, scriptedDice(rolls));
  assert.ok(r.ok, `expected ok, got ${r.ok ? '' : r.error}`);
  return { state: r.state, events: r.events };
}
const resolved = (events: GameEvent[]) => events.filter((e) => e.type === 'fixResolved');
const all = (e: GameEvent) => e.all as { hit: boolean; damage: number; goodMatch: boolean; hitChance: number; rolls: { fixPower: number; snagPower: number }; bonus: { fixPower: number; dmg: number } };
const players = (e: GameEvent) => e.players as { mods: Mod[]; fired: string[] };

// ---------------------------------------------------------------- Rollback

test('rollback strips gear, hero and active mods and keeps counters', () => {
  const s = gmTurn();
  const mods: Mod[] = [{ src: 'gear', fixPower: 10 }, { src: 'hero', fixPower: 5, dmg: 2 }, { src: 'active', fixPower: 10 }, { src: 'counter', fixPower: -10 }];
  queue(s, 'q1', 1, 'purge-the-cache', 'portal', mods); // 30-55 FIX; with the counter alone 20-45
  give(s, 'g901', 'change-rollback');
  const t = step(s, GM, { t: 'gmRollback', iid: 'g901', qid: 'q1' });
  assert.equal(t.gm.stars, 18);
  assert.equal(t.queue[0]!.rolledBack, true);
  assert.ok(t.gmDiscard.some((c) => c.iid === 'g901'));
  const { events } = endWith(t, [0, 45, 0, HIT]);
  assert.deepEqual(players(resolved(events)[0]!).mods, [{ src: 'counter', fixPower: -10 }]);
  assert.deepEqual(all(resolved(events)[0]!).bonus, { fixPower: -10, dmg: 0 });
  assert.equal(all(resolved(events)[0]!).damage, 13); // 10 x 1.25 good match = 12.5 -> 13, no hero +2
  assert.throws(() => endWith(t, [0, 46, 0, HIT]), /outside/); // 55 - 10 = 45 is the top, so the gear and active bonuses are gone
  const events2 = eventsForViewer(t, { kind: 'gm' }).filter((e) => e.type === 'fixRolledBack');
  assert.deepEqual(events2.map((e) => e.data), [{ qid: 'q1' }]);
});

test('rollback also blocks a probe bonus created earlier in the same resolution', () => {
  const s = gmTurn();
  queue(s, 'q1', 1, 'synthetic-monitor', 'portal'); // probe: leaves a probe
  queue(s, 'q2', 0, 'purge-the-cache', 'portal');
  give(s, 'g901', 'change-rollback');
  const t = step(s, GM, { t: 'gmRollback', iid: 'g901', qid: 'q2' });
  const { state, events } = endWith(t, [KEEP, 0, 50, 0, HIT, 0, 55, 0, HIT]);
  const [first, second] = resolved(events);
  assert.deepEqual(players(first!).mods, []);
  assert.deepEqual(players(second!).mods, []); // no probe mod on the taken-down fix
  assert.equal(all(second!).bonus.fixPower, 0);
  assert.equal(asset(state, 'portal').probe, true);
  assert.throws(() => endWith(t, [KEEP, 0, 50, 0, HIT, 0, 56, 0, HIT]), /outside/); // purge-the-cache tops out at 55 without the probe's +10
});

test('rollback keeps chain and redHerring', () => {
  const s = gmTurn();
  queue(s, 'q1', 1, 'flush-the-dns-cache', 'directory');
  queue(s, 'q2', 0, 'correct-the-subnet-mask', 'directory', [{ src: 'gear', fixPower: 20 }]); // chain +4
  give(s, 'g901', 'change-rollback');
  give(s, 'g902', 'forgotten-dns-record');
  let t = step(s, GM, { t: 'gmRollback', iid: 'g901', qid: 'q2' });
  t = step(t, GM, { t: 'gmSnag', iid: 'g902', target: 'directory' });
  const { events } = endWith(t, [KEEP, 0, 30, 5, HIT, 0, 30, 5, HIT]);
  const [, second] = resolved(events);
  assert.deepEqual(players(second!).fired, ['chain']);
  assert.deepEqual(players(second!).mods, [{ src: 'redHerring', fixPower: -15 }]);
  assert.equal(all(second!).damage, 18); // (10 + 4) x 1.25 good match
});

test('rollback stacks with counters, cannot be repeated on one fix and needs a queued fix', () => {
  const s = gmTurn();
  queue(s, 'q1', 1, 'purge-the-cache', 'portal');
  give(s, 'g901', 'change-rollback');
  give(s, 'g902', 'change-rollback');
  give(s, 'g903', 'packet-loss');
  fails(s, GM, { t: 'gmRollback', iid: 'g901', qid: 'nope' }, 'unknown_target');
  fails(s, GM, { t: 'gmRollback', iid: 'g903', qid: 'q1' }, 'wrong_card_kind');
  fails(s, GM, { t: 'gmRollback', iid: 'zz', qid: 'q1' }, 'not_in_hand');
  let t = step(s, GM, { t: 'gmRollback', iid: 'g901', qid: 'q1' });
  fails(t, GM, { t: 'gmRollback', iid: 'g902', qid: 'q1' }, 'not_allowed');
  t = step(t, GM, { t: 'gmCounter', iid: 'g903', qid: 'q1' });
  assert.equal(t.queue[0]!.rolledBack, true);
  assert.deepEqual(t.queue[0]!.mods, [{ src: 'counter', fixPower: -10 }]);
  const poor = structuredClone(s);
  poor.gm.stars = 1;
  fails(poor, GM, { t: 'gmRollback', iid: 'g901', qid: 'q1' }, 'not_enough_stars');
});

test('probe still works through a rollback', () => {
  const s = gmTurn();
  queue(s, 'q1', 1, 'synthetic-monitor', 'portal');
  give(s, 'g901', 'change-rollback');
  const t = step(s, GM, { t: 'gmRollback', iid: 'g901', qid: 'q1' });
  const { state, events } = endWith(t, [0, 50, 0, HIT]);
  assert.equal(asset(state, 'portal').probe, true);
  assert.deepEqual(players(resolved(events)[0]!).fired, ['probe']);
});

test('a taken-down fix on an asset that falls first is cancelled and refunded as usual', () => {
  const s = gmTurn();
  asset(s, 'portal').hp = 5;
  queue(s, 'q1', 1, 'purge-the-cache', 'portal');
  queue(s, 'q2', 0, 'synthetic-monitor', 'portal');
  s.seats[0]!.stars = 4;
  give(s, 'g901', 'change-rollback');
  const t = step(s, GM, { t: 'gmRollback', iid: 'g901', qid: 'q2' });
  const { state, events } = endWith(t, [KEEP, 0, 50, 0, HIT]);
  assert.equal(asset(state, 'portal').restored, true);
  assert.ok(events.some((e) => e.type === 'fixCancelled'));
  assert.equal(state.seats[0]!.pendingStars, 2); // syntheticMonitor costs 2
  assert.equal(state.gmDiscard.filter((c) => c.iid === 'g901').length, 1);
});

// ---------------------------------------------------------------- Blind Spot

test('Blind Spot removes the probe and tells only the GM whether one was found', () => {
  const s = gmTurn();
  asset(s, 'portal').probe = true;
  give(s, 'g901', 'monitoring-blind-spot');
  give(s, 'g902', 'monitoring-blind-spot');
  const found = step(s, GM, { t: 'gmBlindSpot', iid: 'g901', target: 'portal' });
  assert.equal(asset(found, 'portal').probe, false);
  assert.equal(found.gm.stars, 18);
  const none = step(found, GM, { t: 'gmBlindSpot', iid: 'g902', target: 'mail' });
  const ev = none.events.filter((e) => e.type === 'blindSpotUsed');
  assert.deepEqual(ev.map((e) => e.gm), [{ found: true }, { found: false }]);
  assert.deepEqual(ev.map((e) => e.all), [{ target: 'portal' }, { target: 'mail' }]);
  const gmEv = eventsForViewer(none, { kind: 'gm' }).filter((e) => e.type === 'blindSpotUsed');
  assert.deepEqual(gmEv.map((e) => e.data), [{ target: 'portal', found: true }, { target: 'mail', found: false }]);
  for (const seat of [0, 1]) {
    const pe = eventsForViewer(none, { kind: 'player', seat }).filter((e) => e.type === 'blindSpotUsed');
    assert.deepEqual(pe.map((e) => e.data), [{ target: 'portal' }, { target: 'mail' }]);
  }
  // the players' own view just loses the probe marker
  const before = structuredClone(s);
  assert.equal(viewFor(before, { kind: 'player', seat: 0 }).assets.find((a) => a.id === 'portal')!.probe, true);
  assert.equal(viewFor(found, { kind: 'player', seat: 0 }).assets.find((a) => a.id === 'portal')!.probe, undefined);
});

test('Blind Spot needs a live asset, the right card and the stars', () => {
  const s = gmTurn();
  give(s, 'g901', 'monitoring-blind-spot');
  give(s, 'g902', 'change-rollback');
  asset(s, 'mail').restored = true;
  fails(s, GM, { t: 'gmBlindSpot', iid: 'g901', target: 'nope' }, 'unknown_target');
  fails(s, GM, { t: 'gmBlindSpot', iid: 'g901', target: 'mail' }, 'not_allowed');
  fails(s, GM, { t: 'gmBlindSpot', iid: 'g902', target: 'portal' }, 'wrong_card_kind');
  fails(s, GM, { t: 'gmBlindSpot', iid: 'zz', target: 'portal' }, 'not_in_hand');
  s.gm.stars = 1;
  fails(s, GM, { t: 'gmBlindSpot', iid: 'g901', target: 'portal' }, 'not_enough_stars');
});

test('repair clears a probe silently, also at full HP', () => {
  const s = gmTurn();
  asset(s, 'portal').probe = true;
  assert.equal(asset(s, 'portal').hp, asset(s, 'portal').maxHp);
  give(s, 'g901', 'the-fault-returns');
  const t = step(s, GM, { t: 'gmRepair', iid: 'g901', target: 'portal' });
  assert.equal(asset(t, 'portal').probe, false);
  const ev = t.events.filter((e) => e.type === 'assetRepaired');
  assert.deepEqual(ev.map((e) => e.all), [{ target: 'portal', card: 'the-fault-returns' }]);
  assert.equal(ev[0]!.gm, undefined);
  assert.equal(ev[0]!.players, undefined);
  // identical event whether or not a probe was there
  const plain = gmTurn();
  give(plain, 'g901', 'the-fault-returns');
  const u = step(plain, GM, { t: 'gmRepair', iid: 'g901', target: 'portal' });
  assert.deepEqual(u.events.filter((e) => e.type === 'assetRepaired').map(({ seq: _, ...e }) => e), ev.map(({ seq: _, ...e }) => e));
});

// ---------------------------------------------------------------- Lock-in

test('lock-in removes good match for its domain permanently, even after the snag expires', () => {
  const s = gmTurn();
  give(s, 'g901', 'hard-coded-address'); // web, lock-in
  const t = step(s, GM, { t: 'gmSnag', iid: 'g901', target: 'portal' });
  assert.deepEqual(asset(t, 'portal').lockedIn, ['web']);
  assert.deepEqual(viewFor(t, { kind: 'player', seat: 0 }).assets.find((a) => a.id === 'portal')!.lockedIn, ['web']);
  asset(t, 'portal').snags[0]!.remaining = 1; // expires at the end of this resolution
  queue(t, 'q1', 1, 'purge-the-cache', 'portal'); // web on a web asset: normally a good match
  const first = endWith(t, [0, 55, 5, HIT]);
  assert.equal(all(resolved(first.events)[0]!).goodMatch, false);
  assert.equal(all(resolved(first.events)[0]!).damage, 10);
  assert.equal(asset(first.state, 'portal').snags.length, 0); // gone
  assert.deepEqual(asset(first.state, 'portal').lockedIn, ['web']); // but the lock-in stays
  const again = structuredClone(first.state);
  again.phase = 'gm_turn';
  again.turnIndex = again.turnOrder.length;
  again.queue = [];
  queue(again, 'q2', 1, 'purge-the-cache', 'portal');
  const second = endWith(again, [0, 50, 0, HIT]);
  assert.equal(all(resolved(second.events)[0]!).goodMatch, false);
  assert.equal(all(resolved(second.events)[0]!).damage, 10);
  const plain = gmTurn();
  queue(plain, 'q1', 1, 'purge-the-cache', 'portal');
  const base = endWith(plain, [0, 50, 0, HIT]);
  assert.equal(all(resolved(base.events)[0]!).goodMatch, true);
  assert.equal(all(resolved(base.events)[0]!).damage, 13);
});

test('lock-in only closes the good match of its own domain', () => {
  const s = gmTurn();
  give(s, 'g901', 'hard-coded-address');
  const t = step(s, GM, { t: 'gmSnag', iid: 'g901', target: 'portal' });
  queue(t, 'q1', 1, 'bounce-the-port', 'portal'); // routing on a web asset: never a good match
  queue(t, 'q2', 0, 'load-balancer-rebalance', 'portal'); // web: lockedIn
  const { events } = endWith(t, [KEEP, 0, 50, 5, HIT, 0, 60, 5, HIT]);
  assert.deepEqual(resolved(events).map((e) => all(e).goodMatch), [false, false]);
});

// ---------------------------------------------------------------- Freeze

test('freeze cancels the cheapest queued fix on that asset, no refund', () => {
  const s = gmTurn();
  queue(s, 'q1', 1, 'load-balancer-rebalance', 'portal'); // cost 3
  queue(s, 'q2', 0, 'bounce-the-port', 'portal'); // cost 1: the cheapest
  queue(s, 'q3', 0, 'synthetic-monitor', 'portal'); // cost 2
  queue(s, 'q4', 1, 'bounce-the-port', 'vpn'); // cheaper still, but on another asset
  s.seats[0]!.stars = 5;
  give(s, 'g901', 'approval-queue'); // freeze
  const t = step(s, GM, { t: 'gmSnag', iid: 'g901', target: 'portal' });
  assert.deepEqual(t.queue.map((q) => q.qid), ['q1', 'q3', 'q4']);
  assert.deepEqual(t.gmQueueOrder, ['q1', 'q3', 'q4']);
  assert.equal(t.seats[0]!.stars, 5); // no refund
  assert.ok(t.seats[0]!.discard.some((c) => c.iid === 'pq2'));
  const ev = t.events.filter((e) => e.type === 'fixFrozen');
  assert.deepEqual(ev.map((e) => ({ ...e.all, ...e.players })), [{ qid: 'q2', card: 'bounce-the-port', seat: 0 }]);
  const gmEv = eventsForViewer(t, { kind: 'gm' }).filter((e) => e.type === 'fixFrozen');
  assert.deepEqual(gmEv.map((e) => e.data), [{ qid: 'q2', card: 'bounce-the-port' }]); // no seat for the GM
});

test('freeze breaks a cost tie with the dice and does nothing with no fix on the asset', () => {
  const s = gmTurn();
  queue(s, 'q1', 1, 'synthetic-monitor', 'portal'); // cost 2
  queue(s, 'q2', 0, 'purge-the-cache', 'portal'); // cost 2
  give(s, 'g901', 'approval-queue');
  const first = step(s, GM, { t: 'gmSnag', iid: 'g901', target: 'portal' }, scriptedDice([0]));
  assert.deepEqual(first.queue.map((q) => q.qid), ['q2']);
  const second = step(s, GM, { t: 'gmSnag', iid: 'g901', target: 'portal' }, scriptedDice([1]));
  assert.deepEqual(second.queue.map((q) => q.qid), ['q1']);
  const none = step(s, GM, { t: 'gmSnag', iid: 'g901', target: 'mail' });
  assert.equal(none.queue.length, 2);
  assert.ok(!none.events.some((e) => e.type === 'fixFrozen'));
});

// ---------------------------------------------------------------- Red Herring

test('redHerring gives -15 FIX to every fix on the asset this resolution only', () => {
  const s = gmTurn();
  give(s, 'g901', 'forgotten-dns-record'); // addressing, redHerring
  const t = step(s, GM, { t: 'gmSnag', iid: 'g901', target: 'directory' });
  queue(t, 'q1', 1, 'flush-the-dns-cache', 'directory'); // 20-50
  queue(t, 'q2', 0, 'flush-the-dns-cache', 'directory');
  asset(t, 'directory').snags[0]!.remaining = 3;
  const first = endWith(t, [KEEP, 0, 35, 5, HIT, 0, 35, 5, HIT]);
  for (const e of resolved(first.events)) {
    assert.deepEqual(players(e).mods, [{ src: 'redHerring', fixPower: -15 }]);
    assert.deepEqual(all(e).bonus, { fixPower: -15, dmg: 0 });
  }
  assert.throws(() => endWith(t, [KEEP, 0, 36, 5, HIT, 0, 36, 5, HIT]), /outside/); // 50 - 15 = 35 is the top
  // the snag itself stays for later rounds; the decoy effect does not
  const next = structuredClone(first.state);
  next.phase = 'gm_turn';
  next.turnIndex = next.turnOrder.length;
  next.queue = [];
  queue(next, 'q3', 1, 'flush-the-dns-cache', 'directory');
  const later = endWith(next, [0, 45, 5, HIT]);
  assert.deepEqual(players(resolved(later.events)[0]!).mods, []);
  assert.equal(asset(first.state, 'directory').snags.length, 1);
});

test('a redHerring snag stays hidden from players until the resolution has finished', () => {
  const s = gmTurn();
  give(s, 'g901', 'forgotten-dns-record');
  const t = step(s, GM, { t: 'gmSnag', iid: 'g901', target: 'directory' });
  const row = (st: GameState, v: Parameters<typeof viewFor>[1]) => viewFor(st, v).assets.find((a) => a.id === 'directory')!.snags[0]!;
  assert.equal(row(t, { kind: 'player', seat: 0 }).defId, 'hidden');
  assert.deepEqual(row(t, { kind: 'player', seat: 0 }).snagPower, [0, 0]);
  assert.equal(row(t, { kind: 'gm' }).defId, 'forgotten-dns-record');
  assert.equal(row(t, { kind: 'admin' }).defId, 'forgotten-dns-record');
  const placed = (st: GameState, v: Parameters<typeof viewFor>[1]) => eventsForViewer(st, v).filter((e) => e.type === 'snagPlaced').map((e) => e.data);
  assert.deepEqual(placed(t, { kind: 'player', seat: 0 }), [{ target: 'directory', card: 'hidden' }]);
  assert.deepEqual(placed(t, { kind: 'gm' }), [{ target: 'directory', card: 'forgotten-dns-record' }]);
  assert.ok(!JSON.stringify(viewFor(t, { kind: 'player', seat: 1 })).includes('forgotten-dns-record'));
  // after the resolution the players see it
  const { state, events } = endWith(t, []);
  assert.equal(row(state, { kind: 'player', seat: 0 }).defId, 'forgotten-dns-record');
  assert.deepEqual(events.filter((e) => e.type === 'redHerringRevealed').map((e) => e.players), [{ target: 'directory', card: 'forgotten-dns-record' }]);
  assert.deepEqual(eventsForViewer(state, { kind: 'player', seat: 0 }).filter((e) => e.type === 'redHerringRevealed').map((e) => e.data), [{ target: 'directory', card: 'forgotten-dns-record' }]);
  assert.ok(!eventsForViewer(state, { kind: 'gm' }).some((e) => e.type === 'redHerringRevealed'));
  // an ordinary snag is never hidden
  const plain = gmTurn();
  give(plain, 'g901', 'approval-queue');
  const u = step(plain, GM, { t: 'gmSnag', iid: 'g901', target: 'directory' });
  assert.equal(row(u, { kind: 'player', seat: 0 }).defId, 'approval-queue');
});

test('nothing here changes what the GM reveals about players: queue rows carry rolledBack only', () => {
  const s = gmTurn();
  queue(s, 'q1', 1, 'purge-the-cache', 'portal', [{ src: 'gear', fixPower: 10 }]);
  give(s, 'g901', 'change-rollback');
  const t = step(s, GM, { t: 'gmRollback', iid: 'g901', qid: 'q1' });
  const row = viewFor(t, { kind: 'gm' }).queue[0]!;
  assert.equal(row.rolledBack, true);
  assert.deepEqual(row.mods, []);
  assert.equal(row.seat, undefined);
  assert.equal(viewFor(t, { kind: 'player', seat: 0 }).queue[0]!.rolledBack, true);
});
