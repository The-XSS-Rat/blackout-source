import { test } from 'node:test';
import assert from 'node:assert/strict';
import { seededDice } from '../../src/rules/dice.ts';
import type { Dice } from '../../src/rules/dice.ts';
import { applyAction } from '../../src/rules/actions.ts';
import type { Action, Actor, RuleError } from '../../src/rules/actions.ts';
import { reachable } from '../../src/rules/board.ts';
import { createGame } from '../../src/rules/state.ts';
import type { CardInstance, GameConfig, GameEvent, GameState, Mod } from '../../src/rules/state.ts';
import type { Domain } from '../../src/rules/types.ts';
import { scriptedDice, testContent, testDeck, testHero } from '../helpers.ts';

const content = testContent();
const SYS: Actor = { kind: 'system' };
const GM: Actor = { kind: 'gm' };
const ADMIN: Actor = { kind: 'admin' };
const P = (seat: number): Actor => ({ kind: 'player', seat });

function step(s: GameState, actor: Actor, a: Action, seed = 1): GameState {
  const r = applyAction(s, actor, a, content, seededDice(seed));
  assert.ok(r.ok, `expected ok, got ${r.ok ? '' : r.error}`);
  return r.state;
}
function fails(s: GameState, actor: Actor, a: Action, error: RuleError): void {
  const r = applyAction(s, actor, a, content, seededDice(1));
  assert.deepEqual(r.ok ? 'ok' : r.error, error);
}
function lobby(players: number, over: Partial<GameConfig> = {}): GameState {
  let s = createGame({ type: 'open', maxSeats: 20, difficulty: 'beginner', roundCap: 10, gmHero: testHero('gm'), gmDeck: testDeck('gm'), ...over }, content);
  for (let i = 0; i < players; i++) s = step(s, SYS, { t: 'join', hero: testHero('player'), deck: testDeck('player') });
  return s;
}
function startedGame(players: number): GameState {
  return step(lobby(players), GM, { t: 'start' }, 7);
}
const cur = (s: GameState): number => s.turnOrder[s.turnIndex]!;
const card = (iid: string, defId: string): CardInstance => ({ iid, defId });

// Plays every player turn (empty hands so the limit never bites) until the GM turn.
function cycle(s: GameState): GameState {
  let n = s;
  while (n.phase === 'player_turn') {
    n = step(n, P(cur(n)), { t: 'beginTurn', quizCorrect: false });
    n = structuredClone(n);
    n.seats[cur(n)]!.hand = [];
    n = step(n, P(cur(n)), { t: 'endTurn' });
  }
  return n;
}
// A hand-built GM turn with an empty queue.
function gmTurn(players: number): GameState {
  const s = structuredClone(startedGame(players));
  s.phase = 'gm_turn';
  s.turnIndex = s.turnOrder.length;
  s.gm.stars = 20;
  // Boards now get random domains; pin the old fixed ones so the damage maths below stays put.
  const domains: Record<string, Domain> = { portal: 'web', mail: 'wireless', vpn: 'routing', api: 'cloud', directory: 'addressing', grid: 'cabling' };
  for (const a of s.assets) {
    a.gem = a.id === 'grid';
    if (domains[a.id]) a.domain = domains[a.id]!;
  }
  return s;
}
const asset = (s: GameState, id: string) => s.assets.find((a) => a.id === id)!;
function queue(s: GameState, qid: string, seat: number, defId: string, target: string, mods: Mod[] = []): void {
  s.queue.push({ qid, seat, card: card(`p${qid}`, defId), target, mods });
}
function counting(values: number[]): { dice: Dice; calls: () => number } {
  const inner = scriptedDice(values);
  let n = 0;
  return { dice: { int(min, max) { n++; return inner.int(min, max); } }, calls: () => n };
}
function endWith(s: GameState, dice: Dice): { state: GameState; events: GameEvent[] } {
  const r = applyAction(s, GM, { t: 'gmEndTurn' }, content, dice);
  assert.ok(r.ok, `expected ok, got ${r.ok ? '' : r.error}`);
  return { state: r.state, events: r.events };
}

test('GM budget 20 with 3 players, 26 with 7', () => {
  assert.equal(cycle(startedGame(3)).gm.stars, 20);
  assert.equal(cycle(startedGame(7)).gm.stars, 26);
});

test('GM draws 5', () => {
  const s0 = startedGame(2);
  const s = cycle(s0);
  assert.equal(s.phase, 'gm_turn');
  assert.equal(s.gm.hand.length, 5);
  assert.equal(s.gmDeck.length, s0.gmDeck.length - 5);
  assert.equal(s.gmQueueOrder.length, 0);
});

test('late joiner rescales HP without healing', () => {
  let s = structuredClone(startedGame(5));
  const a = asset(s, 'api');
  a.baseHp = 100; a.maxHp = 100; a.hp = 60;
  s = step(s, SYS, { t: 'join', hero: testHero('player'), deck: testDeck('player') });
  s = cycle(s);
  assert.equal(s.phase, 'gm_turn');
  assert.equal(asset(s, 'api').hp, 75);
  assert.equal(asset(s, 'api').maxHp, 115);
  assert.equal(s.playersAtLastGmTurn, 6);
});

test('snag expires after its duration', () => {
  let s = gmTurn(2);
  s.gm.hand = [card('g900', 'broadcast-storm')];
  s = step(s, GM, { t: 'gmSnag', iid: 'g900', target: 'vpn' });
  assert.equal(s.gm.stars, 18);
  assert.equal(asset(s, 'vpn').snags[0]!.remaining, 3);
  s = step(s, GM, { t: 'gmEndTurn' });
  assert.equal(asset(s, 'vpn').snags[0]!.remaining, 2);
  s = step(cycle(s), GM, { t: 'gmEndTurn' });
  assert.equal(asset(s, 'vpn').snags[0]!.remaining, 1);
  s = step(cycle(s), GM, { t: 'gmEndTurn' });
  assert.equal(asset(s, 'vpn').snags.length, 0);
  assert.ok(s.gmDiscard.some((c) => c.iid === 'g900'));
});

test('snag on a restored asset -> not_allowed', () => {
  const s = gmTurn(2);
  asset(s, 'vpn').restored = true;
  s.gm.hand = [card('g900', 'broadcast-storm')];
  fails(s, GM, { t: 'gmSnag', iid: 'g900', target: 'vpn' }, 'not_allowed');
});

test('repair caps at maxHp; repair on restored -> not_allowed', () => {
  const s = gmTurn(2);
  s.gm.hand = [card('g901', 'the-fault-returns')];
  asset(s, 'api').hp = 45;
  const a = step(s, GM, { t: 'gmRepair', iid: 'g901', target: 'api' });
  assert.equal(asset(a, 'api').hp, 50);
  assert.equal(a.gm.stars, 17);
  assert.ok(a.gmDiscard.some((c) => c.iid === 'g901'));
  asset(s, 'api').hp = 30;
  assert.equal(asset(step(s, GM, { t: 'gmRepair', iid: 'g901', target: 'api' }), 'api').hp, 50);
  asset(s, 'api').restored = true;
  asset(s, 'api').hp = 0;
  fails(s, GM, { t: 'gmRepair', iid: 'g901', target: 'api' }, 'not_allowed');
});

test('gmResource adds pending stars to next GM budget', () => {
  let s = gmTurn(2);
  s.gm.hand = [card('g902', 'traffic-surge')];
  s = step(s, GM, { t: 'gmResource', iid: 'g902' });
  assert.equal(s.gm.pendingStars, 5);
  s = cycle(step(s, GM, { t: 'gmEndTurn' }));
  assert.equal(s.gm.stars, 25);
  assert.equal(s.gm.pendingStars, 0);
});

test('gmCombine builds a combo from GM parts', () => {
  const s = gmTurn(2);
  s.gm.hand = [card('g1', 'broadcast-storm'), card('g2', 'shut-down-ports'), card('g3', 'stale-mac-table')];
  const r = step(s, GM, { t: 'gmCombine', recipe: 'switching-loop-meltdown', parts: ['g1', 'g2', 'g3'] });
  assert.deepEqual(r.gm.hand.map((c) => c.defId), ['switching-loop-meltdown']);
  assert.ok(r.gm.hand[0]!.iid.startsWith('g'));
  assert.equal(r.gmDiscard.length, 3);
  fails(s, GM, { t: 'gmCombine', recipe: 'end-to-end-service-restore', parts: ['g1', 'g2', 'g3'] }, 'unknown_recipe');
});

test('gmRelease is free', () => {
  const s = gmTurn(2);
  s.gm.hand = [card('g1', 'broadcast-storm'), card('g2', 'cache-stampede')];
  const r = step(s, GM, { t: 'gmRelease', iids: ['g1'] });
  assert.equal(r.gm.stars, 20);
  assert.deepEqual(r.gm.hand.map((c) => c.iid), ['g2']);
  assert.deepEqual(r.gmDiscard.map((c) => c.iid), ['g1']);
});

test('counter lowers the queued fix FIX', () => {
  const s = gmTurn(2);
  queue(s, 'q1', 0, 'synthetic-monitor', 'portal');
  s.gm.hand = [card('g903', 'false-alarm')];
  const c = step(s, GM, { t: 'gmCounter', iid: 'g903', qid: 'q1' });
  assert.deepEqual(c.queue[0]!.mods, [{ src: 'counter', fixPower: -20 }]);
  assert.equal(c.gm.stars, 17);
  // syntheticMonitor FIX 30-60 less 20 -> 10-40: 41 is out of range, 40 is the top.
  assert.throws(() => endWith(c, scriptedDice([0, 41, 0, 1])), /outside/);
  const { events } = endWith(c, scriptedDice([0, 40, 0, 41]));
  const ev = events.find((e) => e.type === 'fixResolved')!;
  assert.equal((ev.all as { hitChance: number }).hitChance, 40);
  assert.equal((ev.all as { hit: boolean }).hit, false);
  fails(s, GM, { t: 'gmCounter', iid: 'g903', qid: 'nope' }, 'unknown_target');
});

test('resolution events: card is a defId, no iid in all/gm, seat+qid for players', () => {
  const s = gmTurn(2);
  queue(s, 'q1', 1, 'synthetic-monitor', 'portal');
  const { events } = endWith(s, scriptedDice([0, 50, 0, 1]));
  const ev = events.find((e) => e.type === 'fixResolved')!;
  assert.deepEqual(Object.keys(ev.all!).sort(), ['bonus', 'card', 'crit', 'damage', 'hit', 'hitChance', 'rolls', 'target', 'goodMatch', 'why'].sort());
  assert.equal((ev.all as { card: string }).card, 'synthetic-monitor');
  assert.deepEqual(ev.players, { seat: 1, qid: 'q1', mods: [], fired: ['probe'], rolledBack: false });
  assert.equal(ev.gm, undefined);
  assert.ok(!JSON.stringify(ev.all).includes('pq1'));
  assert.equal((ev.all as { damage: number }).damage, 13);
});

test('fix on an asset restored earlier in the same resolution is cancelled and refunded', () => {
  const s = gmTurn(2);
  asset(s, 'portal').hp = 1;
  queue(s, 'q1', 0, 'synthetic-monitor', 'portal');
  queue(s, 'q2', 1, 'synthetic-monitor', 'portal');
  s.seats[1]!.stars = 0;
  const c = counting([1, 0, 50, 0, 1]); // shuffle keeps order, then q1's four rolls
  const { state, events } = endWith(s, c.dice);
  assert.equal(c.calls(), 5);
  assert.equal(asset(state, 'portal').restored, true);
  assert.equal(asset(state, 'portal').hp, 0);
  assert.equal(state.seats[1]!.pendingStars, 2, 'the refund waits for the next turn');
  assert.ok(events.some((e) => e.type === 'fixCancelled' && (e.players as { qid: string }).qid === 'q2'));
  assert.deepEqual(state.seats[0]!.discard.map((x) => x.iid), ['pq1']);
  assert.deepEqual(state.seats[1]!.discard.map((x) => x.iid), ['pq2']);
  assert.equal(state.queue.length, 0);
  assert.equal(state.phase, 'player_turn');
  assert.equal(state.rotation, 2);
});

test('refund is capped at 10 stars', () => {
  const s = gmTurn(2);
  asset(s, 'portal').restored = true;
  queue(s, 'q1', 1, 'synthetic-monitor', 'portal');
  s.seats[1]!.pendingStars = 10;
  assert.equal(endWith(s, seededDice(1)).state.seats[1]!.pendingStars, 10);
});

test('gem falls mid-resolution: later fixes not rolled, winner players', () => {
  const s = gmTurn(2);
  asset(s, 'grid').hp = 1;
  queue(s, 'q1', 0, 'synthetic-monitor', 'grid');
  queue(s, 'q2', 1, 'synthetic-monitor', 'portal');
  queue(s, 'q3', 0, 'synthetic-monitor', 'portal');
  const c = counting([2, 1, 0, 50, 0, 1]); // two shuffle calls, then q1's four rolls
  const { state, events } = endWith(s, c.dice);
  assert.equal(c.calls(), 6);
  assert.equal(state.winner, 'players');
  assert.equal(state.phase, 'ended');
  assert.equal(events.filter((e) => e.type === 'fixResolved').length, 1);
  assert.equal(asset(state, 'portal').hp, 40);
});

test('round cap reached -> winner gm', () => {
  const s = gmTurn(2);
  s.rotation = s.config.roundCap;
  const { state } = endWith(s, seededDice(1));
  assert.equal(state.winner, 'gm');
  assert.equal(state.phase, 'ended');
});

test('restoring an edge asset makes its access neighbour reachable next rotation', () => {
  const s = gmTurn(2);
  asset(s, 'portal').hp = 1;
  queue(s, 'q1', 0, 'synthetic-monitor', 'portal');
  assert.ok(!reachable(s.assets, s.links).has('api'));
  const { state } = endWith(s, scriptedDice([0, 50, 0, 1]));
  assert.ok(reachable(state.assets, state.links).has('api'));
  let n = step(state, P(cur(state)), { t: 'beginTurn', quizCorrect: false });
  n = structuredClone(n);
  n.seats[cur(n)]!.hand = [card('p900', 'synthetic-monitor')];
  n.seats[cur(n)]!.stars = 5;
  step(n, P(cur(n)), { t: 'queueFix', iid: 'p900', target: 'api' });
});

test('all players away: rotation goes to gm_turn without player turns', () => {
  const s = gmTurn(2);
  for (const x of s.seats) x.away = true;
  const { state, events } = endWith(s, seededDice(1));
  assert.equal(state.phase, 'gm_turn');
  assert.equal(state.rotation, 2);
  assert.equal(state.gm.hand.length, 5);
  assert.ok(!events.some((e) => e.type === 'turnBegan'));
});

test('next rotation starts at the first non-away seat, even after a late join', () => {
  const s = gmTurn(3);
  s.turnOrder = [2, 0, 1];
  s.seats[2]!.away = true;
  const { state } = endWith(s, seededDice(1));
  assert.equal(state.phase, 'player_turn');
  assert.equal(state.turnIndex, 1);
  assert.equal(cur(state), 0);
});

test('trades lapse after resolution', () => {
  const s = gmTurn(2);
  s.trades.push({ id: 't1', from: 0, to: 1, give: ['a'], take: ['b'] });
  assert.equal(endWith(s, seededDice(1)).state.trades.length, 0);
});

test('gmEndTurn needs a hand within 10 and resets missedTurns', () => {
  const s = gmTurn(2);
  s.gm.hand = Array.from({ length: 11 }, (_, i) => card(`g${i + 10}`, 'broadcast-storm'));
  fails(s, GM, { t: 'gmEndTurn' }, 'hand_over_limit');
  s.gm.hand.pop();
  s.gm.missedTurns = 2;
  assert.equal(step(s, GM, { t: 'gmEndTurn' }).gm.missedTurns, 0);
});

test('gmTimeout discards the newest cards over the limit and counts a miss', () => {
  const s = gmTurn(2);
  s.gm.hand = Array.from({ length: 12 }, (_, i) => card(`g${i + 10}`, 'broadcast-storm'));
  const r = step(s, SYS, { t: 'gmTimeout' });
  assert.equal(r.gm.missedTurns, 1);
  assert.deepEqual(r.gmDiscard.map((c) => c.iid), ['g21', 'g20']);
  assert.equal(r.phase, 'player_turn');
  fails(s, GM, { t: 'gmTimeout' }, 'not_allowed');
});

test('endGame -> ended, no winner', () => {
  const s = startedGame(2);
  const r = step(s, ADMIN, { t: 'endGame' });
  assert.equal(r.phase, 'ended');
  assert.equal(r.winner, null);
  fails(s, GM, { t: 'endGame' }, 'not_allowed');
});

test('GM actions: wrong actor -> not_allowed, wrong phase -> wrong_phase', () => {
  const s = gmTurn(2);
  s.gm.hand = [card('g1', 'broadcast-storm')];
  fails(s, P(0), { t: 'gmSnag', iid: 'g1', target: 'vpn' }, 'not_allowed');
  fails(s, SYS, { t: 'gmEndTurn' }, 'not_allowed');
  const p = startedGame(2);
  fails(p, GM, { t: 'gmSnag', iid: 'g1', target: 'vpn' }, 'wrong_phase');
  fails(p, SYS, { t: 'gmTimeout' }, 'wrong_phase');
  fails(s, GM, { t: 'gmSnag', iid: 'nope', target: 'vpn' }, 'not_in_hand');
  fails(s, GM, { t: 'gmSnag', iid: 'g1', target: 'nope' }, 'unknown_target');
  fails(s, GM, { t: 'gmRepair', iid: 'g1', target: 'vpn' }, 'wrong_card_kind');
  s.gm.stars = 0;
  fails(s, GM, { t: 'gmSnag', iid: 'g1', target: 'vpn' }, 'not_enough_stars');
});

// --- all-away stall rule (spec 3.1) ---
function pausedGame(): GameState {
  let s = gmTurn(2);
  for (const x of s.seats) x.away = true;
  s = endWith(s, seededDice(1)).state; // first all-away rotation: still gets a GM turn
  assert.equal(s.phase, 'gm_turn');
  assert.equal(s.allAwayRotations, 1);
  const r = endWith(s, seededDice(2));
  assert.ok(r.events.some((e) => e.type === 'paused' && JSON.stringify(e.all) === '{}'));
  return r.state;
}

test('two all-away rotations in a row pause the game instead of entering the GM turn', () => {
  const s = pausedGame();
  assert.equal(s.phase, 'paused');
  assert.equal(s.allAwayRotations, 2);
  assert.equal(s.rotation, 3);
  assert.ok(s.rotation <= s.config.roundCap);
});

test('a rotation with a seat present resets the all-away counter', () => {
  let s = gmTurn(2);
  for (const x of s.seats) x.away = true;
  s = endWith(s, seededDice(1)).state;
  assert.equal(s.allAwayRotations, 1);
  s.seats[0]!.away = false;
  s = endWith(s, seededDice(2)).state;
  assert.equal(s.phase, 'player_turn');
  assert.equal(s.allAwayRotations, 0);
});

test('back resumes a paused game at the first non-away seat and clears the counter', () => {
  const s = pausedGame();
  const r = applyAction(s, P(1), { t: 'back' }, content, seededDice(1));
  assert.ok(r.ok);
  if (!r.ok) return;
  assert.equal(r.state.phase, 'player_turn');
  assert.equal(r.state.allAwayRotations, 0);
  assert.equal(cur(r.state), 1);
  assert.equal(r.state.seats[1]!.away, false);
  assert.deepEqual(r.events.map((e) => e.type), ['seatBack', 'resumed']);
  assert.deepEqual(r.events[0]!.all, { seat: 1 });
  assert.deepEqual(r.events[1]!.all, {});
  // The resumed seat can play.
  step(r.state, P(1), { t: 'beginTurn', quizCorrect: false });
});

test('while paused everything but back and admin endGame is wrong_phase', () => {
  const s = pausedGame();
  fails(s, GM, { t: 'gmEndTurn' }, 'wrong_phase');
  fails(s, GM, { t: 'gmSnag', iid: 'g1', target: 'portal' }, 'wrong_phase');
  fails(s, SYS, { t: 'gmTimeout' }, 'wrong_phase');
  fails(s, SYS, { t: 'timeout' }, 'wrong_phase');
  fails(s, SYS, { t: 'join', hero: testHero('player'), deck: testDeck('player') }, 'wrong_phase');
  fails(s, GM, { t: 'start' }, 'wrong_phase');
  fails(s, P(0), { t: 'beginTurn', quizCorrect: false }, 'wrong_phase');
  fails(s, P(0), { t: 'proposeTrade', to: 1, give: ['a'], take: ['b'] }, 'wrong_phase');
  fails(s, P(0), { t: 'endTurn' }, 'wrong_phase');
  fails(s, GM, { t: 'back' }, 'not_allowed');
  fails(s, GM, { t: 'endGame' }, 'wrong_phase');
});

test('admin endGame works while paused', () => {
  const e = step(pausedGame(), ADMIN, { t: 'endGame' });
  assert.equal(e.phase, 'ended');
  assert.equal(e.winner, null);
});
