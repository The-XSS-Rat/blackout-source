// The built-in bots use gear and infrastructure: they equip/install a card when a slot is free and stars allow, and never beyond the slots.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { seededDice } from '../../src/rules/dice.ts';
import { applyAction, GEAR_SLOTS } from '../../src/rules/actions.ts';
import type { Action, Actor } from '../../src/rules/actions.ts';
import { gmBot, playerBot } from '../../src/rules/bots.ts';
import { createGame } from '../../src/rules/state.ts';
import type { CardInstance, GameState } from '../../src/rules/state.ts';
import { testContent, testDeck, testHero } from '../helpers.ts';

const content = testContent();
const SYS: Actor = { kind: 'system' };
const card = (iid: string, defId: string): CardInstance => ({ iid, defId });
function step(s: GameState, actor: Actor, a: Action, seed = 1): GameState {
  const r = applyAction(s, actor, a, content, seededDice(seed));
  assert.ok(r.ok, `expected ok, got ${r.ok ? '' : r.error}`);
  return r.state;
}
function game(): GameState {
  let s = createGame({ type: 'open', maxSeats: 20, difficulty: 'beginner', roundCap: 10, gmHero: testHero('gm'), gmDeck: testDeck('gm') }, content);
  for (let i = 0; i < 2; i++) s = step(s, SYS, { t: 'join', hero: testHero('player'), deck: testDeck('player') });
  s = step(s, { kind: 'gm' }, { t: 'start' }, 7);
  return s;
}
const cur = (s: GameState): number => s.turnOrder[s.turnIndex]!;

test('the player bot equips a gear card when a slot is free, and the engine accepts the plan', () => {
  let s = game();
  s = step(s, { kind: 'player', seat: cur(s) }, { t: 'beginTurn', quizCorrect: false });
  s = structuredClone(s);
  const me = cur(s);
  s.seats[me]!.hand = [card('p901', 'field-engineers-toolkit')];
  s.seats[me]!.stars = 10;
  const plan = playerBot(s, me, content, seededDice(3));
  assert.deepEqual(plan[0], { t: 'equip', iid: 'p901' });
  let t = s;
  for (const a of plan) t = step(t, { kind: 'player', seat: me }, a);
  assert.deepEqual(t.seats[me]!.gear.map((c) => c.iid), ['p901']);
});

test('the player bot does not equip when the slots are full or stars are short', () => {
  let s = game();
  s = step(s, { kind: 'player', seat: cur(s) }, { t: 'beginTurn', quizCorrect: false });
  s = structuredClone(s);
  const me = cur(s);
  s.seats[me]!.hand = [card('p901', 'field-engineers-toolkit')];
  s.seats[me]!.stars = 10;
  s.seats[me]!.gear = Array.from({ length: GEAR_SLOTS }, (_, i) => card(`p80${i}`, 'field-engineers-toolkit'));
  assert.ok(!playerBot(s, me, content, seededDice(3)).some((a) => a.t === 'equip'));
  s.seats[me]!.gear = [];
  s.seats[me]!.stars = 0;
  assert.ok(!playerBot(s, me, content, seededDice(3)).some((a) => a.t === 'equip'));
});

test('the GM bot installs infrastructure when a slot is free, and the engine accepts the plan', () => {
  let s = structuredClone(game());
  s.phase = 'gm_turn';
  s.turnIndex = s.turnOrder.length;
  s.gm.stars = 20;
  s.gm.hand = [card('g901', 'flaky-power-supply')];
  const plan = gmBot(s, content, seededDice(3));
  assert.deepEqual(plan[0], { t: 'gmInstall', iid: 'g901' });
  let t = s;
  for (const a of plan) t = step(t, { kind: 'gm' }, a);
  assert.deepEqual(t.gm.infra.map((c) => c.iid), ['g901']);
  s.gm.infra = Array.from({ length: GEAR_SLOTS }, (_, i) => card(`g80${i}`, 'flaky-power-supply'));
  assert.ok(!gmBot(s, content, seededDice(3)).some((a) => a.t === 'gmInstall'));
});
