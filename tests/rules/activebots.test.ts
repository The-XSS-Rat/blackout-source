// The built-in bots use their hero's active when it is sensible, over as many calls as the active needs, and the engine accepts every action.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { seededDice } from '../../src/rules/dice.ts';
import { applyAction } from '../../src/rules/actions.ts';
import type { Action, Actor } from '../../src/rules/actions.ts';
import { gmBot, playerBot } from '../../src/rules/bots.ts';
import { gmMoves, playerMoves } from '../../src/rules/moves.ts';
import { createGame } from '../../src/rules/state.ts';
import type { CardInstance, GameState } from '../../src/rules/state.ts';
import { testContent, testDeck } from '../helpers.ts';

const content = testContent();
const SYS: Actor = { kind: 'system' };
const card = (iid: string, defId: string): CardInstance => ({ iid, defId });
function step(s: GameState, actor: Actor, a: Action, seed = 1): GameState {
  const r = applyAction(s, actor, a, content, seededDice(seed));
  assert.ok(r.ok, `expected ok, got ${r.ok ? '' : r.error} for ${JSON.stringify(a)}`);
  return r.state;
}
function game(hero: string, gmHero = 'the-tangled-core'): GameState {
  let s = createGame({ type: 'open', maxSeats: 20, difficulty: 'beginner', roundCap: 10, gmHero, gmDeck: testDeck('gm', gmHero) }, content);
  for (let i = 0; i < 2; i++) s = step(s, SYS, { t: 'join', hero, deck: testDeck('player', hero) });
  return step(s, { kind: 'gm' }, { t: 'start' }, 7);
}
const cur = (s: GameState): number => s.turnOrder[s.turnIndex]!;
function begun(hero: string, hand: CardInstance[], stars = 10): GameState {
  let s = game(hero);
  s = step(s, { kind: 'player', seat: cur(s) }, { t: 'beginTurn', quizCorrect: false });
  s = structuredClone(s);
  s.seats[cur(s)]!.hand = hand;
  s.seats[cur(s)]!.stars = stars;
  return s;
}
// Runs the bot's batches until the seat's turn ends; returns every action it sent and the final state.
function playTurn(s: GameState): { actions: Action[]; state: GameState } {
  const me = cur(s);
  const actions: Action[] = [];
  for (let i = 0; i < 8 && s.phase === 'player_turn' && cur(s) === me; i++) {
    const plan = playerBot(s, me, content, seededDice(3 + i));
    assert.ok(plan.length > 0);
    for (const a of plan) { s = step(s, { kind: 'player', seat: me }, a); actions.push(a); }
  }
  return { actions, state: s };
}

test('boost hero: fixes first, then the boost on a queued fix, then the turn ends', () => {
  const s = begun('service-engineer', [card('p901', 'synthetic-monitor'), card('p902', 'synthetic-monitor')]);
  const me = cur(s);
  const { actions, state } = playTurn(s);
  const iBoost = actions.findIndex((a) => a.t === 'heroActive');
  assert.ok(iBoost > 0, JSON.stringify(actions));
  assert.ok(actions.slice(0, iBoost).some((a) => a.t === 'queueFix'));
  const boost = actions[iBoost] as Extract<Action, { t: 'heroActive' }>;
  assert.ok(boost.qid);
  assert.equal(actions.filter((a) => a.t === 'heroActive').length, 1);
  assert.equal(actions.at(-1)!.t, 'endTurn');
  assert.notEqual(cur(state), me);
});

test('boost hero with nothing to fix with does not hold stars back or boost', () => {
  const s = begun('service-engineer', [card('p901', 'topology-discovery')]);
  const { actions } = playTurn(s);
  assert.ok(!actions.some((a) => a.t === 'heroActive'));
});

test('drawNow hero draws when the hand has few fixes', () => {
  const s = begun('mobility-engineer', [card('p901', 'topology-discovery')]);
  const me = cur(s);
  const { actions, state } = playTurn(s);
  assert.equal(actions[0]!.t, 'heroActive');
  assert.equal(state.seats[me]!.activeUsed, true);
});

test('scry hero uses leftover stars at the end of the turn: pay, then order, then end', () => {
  const s = begun('network-operator', [card('p901', 'topology-discovery')]);
  const me = cur(s);
  const { actions, state } = playTurn(s);
  const used = actions.filter((a) => a.t === 'heroActive') as Extract<Action, { t: 'heroActive' }>[];
  assert.equal(used.length, 2);
  assert.equal(used[0]!.order, undefined);
  assert.equal(used[1]!.order?.length, 3);
  assert.equal(actions.at(-1)!.t, 'endTurn');
  assert.equal(state.seats[me]!.scry, undefined);
});

test('the player bot never uses an active it cannot pay for', () => {
  const s = begun('service-engineer', [card('p901', 'synthetic-monitor')], 1);
  const { actions } = playTurn(s);
  assert.ok(!actions.some((a) => a.t === 'heroActive'));
});

function gmTurn(hero: string): GameState {
  let s = structuredClone(game('service-engineer', hero));
  s.phase = 'gm_turn';
  s.turnIndex = s.turnOrder.length;
  s.gm.stars = 12;
  s.gm.hand = [];
  s.gm.activeUsed = false;
  return s;
}

test('the GM bot with gainStars uses it first and the engine accepts the plan', () => {
  const s = gmTurn('the-perfect-storm');
  const plan = gmBot(s, content, seededDice(3));
  assert.deepEqual(plan[0], { t: 'gmHeroActive' });
  let t = s;
  for (const a of plan) t = step(t, { kind: 'gm' }, a);
  assert.equal(t.gm.activeUsed, true);
});

test('the GM bot with fortify uses it on a atRisk asset only', () => {
  const s = gmTurn('the-tangled-core');
  assert.ok(!gmBot(s, content, seededDice(3)).some((a) => a.t === 'gmHeroActive'), 'no fixes, no fortify');
  const target = s.assets.find((a) => a.zone === 'edge')!.id;
  for (let i = 0; i < 3; i++) s.queue.push({ qid: `q${i}`, seat: 0, card: card(`p95${i}`, 'synthetic-monitor'), target, mods: [], paid: 1 });
  s.gmQueueOrder = s.queue.map((q) => q.qid);
  const plan = gmBot(s, content, seededDice(3));
  const act = plan.find((a) => a.t === 'gmHeroActive') as Extract<Action, { t: 'gmHeroActive' }>;
  assert.equal(act?.asset, target);
  let t = s;
  for (const a of plan) t = step(t, { kind: 'gm' }, a);
  assert.equal(t.assets.find((a) => a.id === target)!.fortify, 0, 'resolved and cleared');
});

test('Claude move lists offer the hero active, and the engine accepts them', () => {
  const s = begun('service-engineer', [card('p901', 'synthetic-monitor')]);
  const me = cur(s);
  assert.ok(!playerMoves(s, me, content).some((m) => m.action.t === 'heroActive'), 'a boost needs a queued fix');
  const q = step(s, { kind: 'player', seat: me }, { t: 'queueFix', iid: 'p901', target: s.assets.find((a) => a.zone === 'edge')!.id });
  const moves = playerMoves(q, me, content).filter((m) => m.action.t === 'heroActive');
  assert.equal(moves.length, 1);
  assert.ok(moves[0]!.text.includes('stars'));
  step(q, { kind: 'player', seat: me }, moves[0]!.action);
  const o = begun('network-operator', []);
  const m1 = playerMoves(o, cur(o), content).find((m) => m.action.t === 'heroActive')!;
  const o2 = step(o, { kind: 'player', seat: cur(o) }, m1.action);
  const m2 = playerMoves(o2, cur(o2), content).find((m) => m.action.t === 'heroActive')!;
  assert.ok(m2.text.startsWith('Put your top'));
  step(o2, { kind: 'player', seat: cur(o2) }, m2.action);
  const g = gmTurn('the-tangled-core');
  const gm = gmMoves(g, content).filter((m) => m.action.t === 'gmHeroActive');
  assert.ok(gm.length > 0);
  step(g, { kind: 'gm' }, gm[0]!.action);
});
