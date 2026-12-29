import { test } from 'node:test';
import assert from 'node:assert/strict';
import { seededDice } from '../../src/rules/dice.ts';
import { applyAction } from '../../src/rules/actions.ts';
import type { Action, Actor, RuleError } from '../../src/rules/actions.ts';
import { reachable } from '../../src/rules/board.ts';
import { createGame } from '../../src/rules/state.ts';
import type { CardInstance, GameEvent, GameState, Mod } from '../../src/rules/state.ts';
import type { Domain } from '../../src/rules/types.ts';
import { chainDamage, hasKeyword, withoutStrongest } from '../../src/rules/keywords.ts';
import { eventsForViewer, viewFor } from '../../src/rules/views.ts';
import { scriptedDice, testContent, testDeck, testHero } from '../helpers.ts';

const content = testContent();
const SYS: Actor = { kind: 'system' };
const GM: Actor = { kind: 'gm' };
const P = (seat: number): Actor => ({ kind: 'player', seat });
const HIT = 1; // a d100 roll that hits whenever the hit chance is at least 5
const KEEP = 1; // shuffle roll that keeps a two-fix queue in order

function step(s: GameState, actor: Actor, a: Action, seed = 1): GameState {
  const r = applyAction(s, actor, a, content, seededDice(seed));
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
  return step(s, GM, { t: 'start' }, 7);
}
const card = (iid: string, defId: string): CardInstance => ({ iid, defId });
const asset = (s: GameState, id: string) => s.assets.find((a) => a.id === id)!;

// A hand-built GM turn with an empty queue and the old fixed domains (so the damage maths below stays put).
function gmTurn(): GameState {
  const s = structuredClone(started());
  s.phase = 'gm_turn';
  s.turnIndex = s.turnOrder.length;
  s.gm.stars = 20;
  const domains: Record<string, Domain> = { portal: 'web', mail: 'wireless', vpn: 'routing', api: 'cloud', directory: 'addressing', grid: 'cabling' };
  for (const a of s.assets) {
    a.gem = a.id === 'grid';
    if (domains[a.id]) a.domain = domains[a.id]!;
  }
  return s;
}
function queue(s: GameState, qid: string, seat: number, defId: string, target: string, mods: Mod[] = []): void {
  s.queue.push({ qid, seat, card: card(`p${qid}`, defId), target, mods });
}
function endWith(s: GameState, rolls: number[]): { state: GameState; events: GameEvent[] } {
  const r = applyAction(s, GM, { t: 'gmEndTurn' }, content, scriptedDice(rolls));
  assert.ok(r.ok, `expected ok, got ${r.ok ? '' : r.error}`);
  return { state: r.state, events: r.events };
}
const resolved = (events: GameEvent[]) => events.filter((e) => e.type === 'fixResolved');
const all = (e: GameEvent) => e.all as { hit: boolean; damage: number; hitChance: number; rolls: { fixPower: number; snagPower: number }; bonus: { fixPower: number; dmg: number } };
const players = (e: GameEvent) => e.players as { mods: Mod[]; fired: string[] };

// ---------------------------------------------------------------- Hop

test('reachable with hop adds assets one link beyond the reachable ones; without it they stay unreachable', () => {
  const s = started();
  assert.deepEqual([...reachable(s.assets, s.links)].sort(), ['mail', 'portal', 'vpn']);
  assert.deepEqual([...reachable(s.assets, s.links, { hop: true })].sort(), ['api', 'mail', 'portal', 'vpn']);
  assert.deepEqual([...reachable(s.assets, s.links, { hop: false })].sort(), ['mail', 'portal', 'vpn']);
});

test('hop reaches one link further, not two, and skips restored assets', () => {
  const s = structuredClone(started());
  asset(s, 'api').restored = true;
  assert.ok(!reachable(s.assets, s.links, { hop: true }).has('api'));
  assert.ok(reachable(s.assets, s.links, { hop: true }).has('directory')); // linked to the restored api
  assert.ok(reachable(s.assets, s.links, { hop: true }).has('grid')); // one link beyond directory
  const t = structuredClone(started());
  assert.ok(!reachable(t.assets, t.links, { hop: true }).has('directory')); // two links from the outside
});

test('a hop fix can target the access from the outside; the same fix without the keyword cannot', () => {
  let s = structuredClone(started());
  s = step(s, P(s.turnOrder[0]!), { t: 'beginTurn', quizCorrect: false });
  s = structuredClone(s);
  const seat = s.seats[s.turnOrder[0]!]!;
  seat.stars = 10;
  seat.hand = [card('x1', 'add-a-static-route'), card('x2', 'prune-the-vlans'), card('x3', 'add-a-static-route')];
  assert.ok(hasKeyword(content.cards.get('add-a-static-route')!, 'hop'));
  assert.ok(!hasKeyword(content.cards.get('prune-the-vlans')!, 'hop'));
  fails(s, P(seat.seat), { t: 'queueFix', iid: 'x2', target: 'api' }, 'unreachable');
  const ok = step(s, P(seat.seat), { t: 'queueFix', iid: 'x1', target: 'api' });
  assert.equal(ok.queue[0]!.target, 'api');
  fails(s, P(seat.seat), { t: 'queueFix', iid: 'x3', target: 'directory' }, 'unreachable'); // still two links away
});

// ---------------------------------------------------------------- Probe and probes

test('a probe hit that does not restore the asset sets a probe; a restoring hit does not', () => {
  const s = gmTurn();
  queue(s, 'q1', 1, 'synthetic-monitor', 'portal');
  const { state, events } = endWith(s, [0, 50, 0, HIT]);
  assert.equal(asset(state, 'portal').probe, true);
  assert.deepEqual(players(resolved(events)[0]!).fired, ['probe']);
  const fp = events.filter((e) => e.type === 'probePlaced');
  assert.equal(fp.length, 1);
  assert.deepEqual(fp[0]!.players, { seat: 1, target: 'portal' });

  const kill = gmTurn();
  asset(kill, 'portal').hp = 5;
  queue(kill, 'q1', 1, 'synthetic-monitor', 'portal');
  const r = endWith(kill, [0, 50, 0, HIT]);
  assert.equal(asset(r.state, 'portal').restored, true);
  assert.equal(asset(r.state, 'portal').probe, false);
  assert.equal(r.events.filter((e) => e.type === 'probePlaced').length, 0);
  assert.deepEqual(players(resolved(r.events)[0]!).fired, []);
});

test('a probe miss places no probe, and a second probe hit places only one', () => {
  const miss = gmTurn();
  queue(miss, 'q1', 1, 'synthetic-monitor', 'portal');
  assert.equal(asset(endWith(miss, [0, 50, 0, 100]).state, 'portal').probe, false);
  const twice = gmTurn();
  queue(twice, 'q1', 1, 'synthetic-monitor', 'portal');
  queue(twice, 'q2', 0, 'synthetic-monitor', 'portal');
  const r = endWith(twice, [KEEP, 0, 50, 0, HIT, 0, 60, 0, HIT]);
  assert.equal(r.events.filter((e) => e.type === 'probePlaced').length, 1);
  assert.equal(asset(r.state, 'portal').probe, true);
});

test('a probe gives +10 FIX to the next fix on that asset in the same resolution', () => {
  const s = gmTurn();
  queue(s, 'q1', 1, 'synthetic-monitor', 'portal'); // places the probe
  queue(s, 'q2', 0, 'synthetic-monitor', 'portal'); // syntheticMonitor is 30-60 FIX: 70 is only possible with the probe's +10
  const { events } = endWith(s, [KEEP, 0, 50, 0, HIT, 0, 70, 0, HIT]);
  const [first, second] = resolved(events);
  assert.equal(all(first!).bonus.fixPower, 0);
  assert.equal(all(second!).bonus.fixPower, 10); // the GM's total is one number with no source, so the rolled 70 fits it
  assert.equal(all(second!).rolls.fixPower, 70);
  assert.deepEqual(players(second!).mods, [{ src: 'probe', fixPower: 10 }]);
  assert.deepEqual(players(first!).mods, []);
});

test('an existing probe counts from the start of the resolution; without one the +10 is not there', () => {
  const s = gmTurn();
  asset(s, 'portal').probe = true;
  queue(s, 'q1', 1, 'synthetic-monitor', 'portal');
  assert.equal(all(resolved(endWith(s, [0, 70, 0, HIT]).events)[0]!).bonus.fixPower, 10); // 70 is only legal with the +10, and the GM's total carries it (a source-less number), so the roll gives nothing away
  const plain = gmTurn();
  queue(plain, 'q1', 1, 'synthetic-monitor', 'portal');
  assert.throws(() => endWith(plain, [0, 70, 0, HIT]), /outside/);
});

test('probePlaced has no all or gm part, so the GM and admin never read it; players do', () => {
  const s = gmTurn();
  queue(s, 'q1', 1, 'synthetic-monitor', 'portal');
  const { state, events } = endWith(s, [0, 50, 0, HIT]);
  const ev = events.find((e) => e.type === 'probePlaced')!;
  assert.equal(ev.all, undefined);
  assert.equal(ev.gm, undefined);
  assert.ok(ev.players);
  assert.ok(!eventsForViewer(state, { kind: 'gm' }).some((e) => e.type === 'probePlaced'));
  assert.ok(!eventsForViewer(state, { kind: 'admin' }).some((e) => e.type === 'probePlaced'));
  assert.ok(eventsForViewer(state, { kind: 'player', seat: 0 }).some((e) => e.type === 'probePlaced'));
  assert.ok(!JSON.stringify(viewFor(state, { kind: 'gm' })).includes('probe'));
  assert.equal(viewFor(state, { kind: 'player', seat: 0 }).assets.find((a) => a.id === 'portal')!.probe, true);
});

// ---------------------------------------------------------------- Chain

test('chain adds damage only after a same-domain hit on that asset in this resolution', () => {
  const chained = gmTurn();
  queue(chained, 'q1', 1, 'flush-the-dns-cache', 'directory'); // addressing, 9 dmg
  queue(chained, 'q2', 0, 'correct-the-subnet-mask', 'directory'); // addressing, chain +4
  const a = resolved(endWith(chained, [KEEP, 0, 40, 0, HIT, 0, 40, 0, HIT]).events);
  assert.equal(all(a[1]!).damage, 18); // (10 + 4) x 1.25 good match = 17.5 -> 18
  assert.deepEqual(players(a[1]!).fired, ['chain']);
  assert.deepEqual(all(a[1]!).bonus, { fixPower: 0, dmg: 0 }); // a printed keyword, not a mod

  const alone = gmTurn();
  queue(alone, 'q1', 0, 'correct-the-subnet-mask', 'directory');
  const b = resolved(endWith(alone, [0, 40, 0, HIT]).events);
  assert.equal(all(b[0]!).damage, 13); // no earlier hit: a no-op, not an error
  assert.deepEqual(players(b[0]!).fired, []);
});

test('chain needs the earlier fix to hit, to share the domain and to hit the same asset', () => {
  const missed = gmTurn();
  queue(missed, 'q1', 1, 'flush-the-dns-cache', 'directory');
  queue(missed, 'q2', 0, 'correct-the-subnet-mask', 'directory');
  assert.equal(all(resolved(endWith(missed, [KEEP, 0, 40, 0, 100, 0, 40, 0, HIT]).events)[1]!).damage, 13);
  const other = gmTurn();
  queue(other, 'q1', 1, 'synthetic-monitor', 'directory'); // web, not addressing
  queue(other, 'q2', 0, 'correct-the-subnet-mask', 'directory');
  assert.equal(all(resolved(endWith(other, [KEEP, 0, 40, 0, HIT, 0, 40, 0, HIT]).events)[1]!).damage, 13);
  const elsewhere = gmTurn();
  asset(elsewhere, 'mail').domain = 'addressing';
  queue(elsewhere, 'q1', 1, 'flush-the-dns-cache', 'mail');
  queue(elsewhere, 'q2', 0, 'correct-the-subnet-mask', 'directory');
  assert.equal(all(resolved(endWith(elsewhere, [KEEP, 0, 40, 0, HIT, 0, 40, 0, HIT]).events)[1]!).damage, 13);
});

test('chainDamage reads the keyword and is 0 without it', () => {
  assert.equal(chainDamage(content.cards.get('correct-the-subnet-mask')!), 4);
  assert.equal(chainDamage(content.cards.get('synthetic-monitor')!), 0);
});

// ---------------------------------------------------------------- Reclaim

test('reclaim adds 2 pending stars on a hit, none on a miss', () => {
  const hit = gmTurn();
  queue(hit, 'q1', 1, 'release-idle-addresses', 'api');
  const before = hit.seats[1]!.pendingStars;
  const h = endWith(hit, [0, 45, 0, HIT]);
  assert.equal(h.state.seats[1]!.pendingStars, before + 2);
  assert.deepEqual(players(resolved(h.events)[0]!).fired, ['reclaim']);
  const miss = gmTurn();
  queue(miss, 'q1', 1, 'release-idle-addresses', 'api');
  const m = endWith(miss, [0, 45, 0, 100]);
  assert.equal(m.state.seats[1]!.pendingStars, before);
  assert.deepEqual(players(resolved(m.events)[0]!).fired, []);
});

test('the reclaim stars arrive at the start of the seat\'s next turn', () => {
  const s = gmTurn();
  s.seats[1]!.stars = 0;
  queue(s, 'q1', 1, 'release-idle-addresses', 'api');
  let n = endWith(s, [0, 45, 0, HIT]).state;
  assert.equal(n.phase, 'player_turn');
  const turn = (): number => n.turnOrder[n.turnIndex]!;
  while (turn() !== 1) {
    n = step(n, P(turn()), { t: 'beginTurn', quizCorrect: false });
    n = structuredClone(n);
    n.seats[turn()]!.hand = [];
    n = step(n, P(turn()), { t: 'endTurn' });
  }
  n = step(n, P(1), { t: 'beginTurn', quizCorrect: false });
  assert.equal(n.seats[1]!.stars, content.balance.playerStartStars + content.balance.playerStarGrowth + 2);
});

// ---------------------------------------------------------------- Bypass

test('Bypass ignores the strongest snag on the target (highest top SNAG)', () => {
  const s = gmTurn();
  const d = (iid: string, snagPower: [number, number]) => ({ iid, defId: 'cache-stampede', snagPower, domain: 'any' as const, remaining: 2 });
  asset(s, 'portal').snags = [d('d1', [10, 20]), d('d2', [30, 40]), d('d3', [5, 15])];
  queue(s, 'q1', 1, 'anycast-failover', 'portal');
  // Remaining SNAG is 15-35; 36 would only be legal if the strongest were still counted.
  assert.throws(() => endWith(structuredClone(s), [0, 60, 36, HIT]), /outside/);
  const { events } = endWith(s, [0, 60, 35, HIT]);
  assert.equal(all(resolved(events)[0]!).hitChance, 25);
  assert.deepEqual(players(resolved(events)[0]!).fired, ['bypass']);
});

test('Bypass with no snags is a no-op, not an error; a normal fix still faces every snag', () => {
  const s = gmTurn();
  queue(s, 'q1', 1, 'anycast-failover', 'portal');
  const { events } = endWith(s, [0, 60, 0, HIT]);
  assert.deepEqual(players(resolved(events)[0]!).fired, []);
  assert.equal(all(resolved(events)[0]!).bonus.fixPower, 0);
  const n = gmTurn();
  asset(n, 'portal').snags = [{ iid: 'd1', defId: 'cache-stampede', snagPower: [30, 40], domain: 'any', remaining: 2 }];
  queue(n, 'q1', 1, 'synthetic-monitor', 'portal');
  assert.throws(() => endWith(n, [0, 50, 0, HIT]), /outside/); // SNAG is 30-40, so 0 is out of range
});

test('withoutStrongest drops one snag, the first on a tie', () => {
  const r = withoutStrongest([{ snagPower: [10, 20] as const, n: 1 }, { snagPower: [10, 20] as const, n: 2 }]);
  assert.deepEqual(r.rest.map((x) => x.n), [2]);
  assert.equal(withoutStrongest([]).ignored, false);
});

test('a probe, chain and Bypass on one fix all apply together', () => {
  const s = gmTurn();
  asset(s, 'portal').probe = true;
  asset(s, 'portal').snags = [{ iid: 'd1', defId: 'cache-stampede', snagPower: [40, 40], domain: 'any', remaining: 2 }];
  queue(s, 'q1', 1, 'anycast-failover', 'portal');
  const { events } = endWith(s, [0, 70, 0, HIT]);
  assert.equal(all(resolved(events)[0]!).bonus.fixPower, 10); // the probe's +10 is in the GM's total like any other bonus; the ignored SNAG is 0
  assert.equal(all(resolved(events)[0]!).rolls.snagPower, 0);
});

// ---------------------------------------------------------------- hidden information

test('the GM and admin never see which keywords fired or any probe mod; the aggregate bonus is one source-less total', () => {
  const s = gmTurn();
  asset(s, 'portal').probe = true;
  queue(s, 'q1', 1, 'synthetic-monitor', 'portal');
  const { state } = endWith(s, [0, 70, 0, HIT]);
  for (const v of [{ kind: 'gm' }, { kind: 'admin' }] as const) {
    const text = JSON.stringify(viewFor(state, v));
    assert.ok(!text.includes('fired'), v.kind);
    assert.ok(!text.includes('"probe"'), v.kind);
    const ev = eventsForViewer(state, v).find((e) => e.type === 'fixResolved');
    if (v.kind === 'gm') assert.deepEqual((ev!.data as { bonus: unknown }).bonus, { fixPower: 10, dmg: 0 }); // a probe's FIX is in the one total, which names no source
  }
  const mine = eventsForViewer(state, { kind: 'player', seat: 1 }).find((e) => e.type === 'fixResolved')!;
  assert.deepEqual((mine.data as { fired: string[] }).fired, []); // the probe was already there: nothing new placed
  assert.deepEqual((mine.data as { mods: Mod[] }).mods, [{ src: 'probe', fixPower: 10 }]);
});
