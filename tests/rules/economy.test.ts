import { test } from 'node:test';
import assert from 'node:assert/strict';
import { gmBudget, scaledHp, turnStars } from '../../src/rules/economy.ts';
import { applyAction } from '../../src/rules/actions.ts';
import type { Actor } from '../../src/rules/actions.ts';
import { seededDice } from '../../src/rules/dice.ts';
import { createGame } from '../../src/rules/state.ts';
import type { GameState } from '../../src/rules/state.ts';
import { testBalance, testContent, testDeck, testHero } from '../helpers.ts';

test('gmBudget: equals gmBudgetAt5 at 5 players intermediate, whatever the per-player steps', () => {
  const b = testBalance();
  assert.equal(gmBudget(5, 'intermediate', b), 20);
  b.scaling.gmBudgetPerPlayerBelow5 = 9;
  b.scaling.gmBudgetPerPlayerAbove5 = 1;
  assert.equal(gmBudget(5, 'intermediate', b), 20);
});

test('gmBudget: steps below and above 5 players, difficulty percentage', () => {
  const b = testBalance();
  assert.equal(gmBudget(2, 'intermediate', b), 8);
  assert.equal(gmBudget(6, 'intermediate', b), 23);
  assert.equal(gmBudget(20, 'intermediate', b), 65);
  assert.equal(gmBudget(5, 'beginner', b), 24);
  assert.equal(gmBudget(5, 'advanced', b), 18);
});

test('gmBudget: never below 5', () => {
  const b = testBalance();
  b.scaling.gmBudgetPerPlayerBelow5 = 50;
  assert.equal(gmBudget(2, 'intermediate', b), 5);
  assert.equal(gmBudget(1, 'advanced', b), 5);
});

test('scaledHp: percentage per missing or extra player, difficulty percentage', () => {
  const b = testBalance();
  assert.equal(scaledHp(100, 5, 'intermediate', b), 100);
  assert.equal(scaledHp(100, 2, 'intermediate', b), 64);
  assert.equal(scaledHp(100, 20, 'intermediate', b), 325);
  assert.equal(scaledHp(100, 20, 'advanced', b), 293);
  assert.equal(scaledHp(100, 5, 'beginner', b), 115);
});

test('scaledHp: never below 1', () => {
  const b = testBalance();
  b.scaling.hpPctPerPlayerBelow5 = 90;
  assert.equal(scaledHp(1, 2, 'intermediate', b), 1);
});

test('late joiner in rotation 3 starts with that round\'s stars, at most the star maximum', () => {
  const c = testContent();
  const dice = seededDice(3);
  const SYS: Actor = { kind: 'system' };
  const mk = (): GameState => {
    let s = createGame({ type: 'open', maxSeats: 6, difficulty: 'intermediate', roundCap: 10, gmHero: testHero('gm'), gmDeck: testDeck('gm') }, c);
    for (let i = 0; i < 2; i++) {
      const r = applyAction(s, SYS, { t: 'join', hero: testHero('player', i), deck: testDeck('player', testHero('player', i)) }, c, dice);
      assert.ok(r.ok); s = r.state;
    }
    const st = applyAction(s, { kind: 'gm' }, { t: 'start' }, c, dice);
    assert.ok(st.ok);
    return st.state;
  };
  const s = mk();
  s.rotation = 3;
  const r = applyAction(s, SYS, { t: 'join', hero: testHero('player', 2), deck: testDeck('player', testHero('player', 2)) }, c, dice);
  assert.ok(r.ok);
  assert.equal(r.state.seats[2]!.stars, c.balance.playerStartStars + 2 * c.balance.playerStarGrowth);
  const capped = structuredClone(c);
  capped.balance.playerStarMax = 4;
  const r2 = applyAction(s, SYS, { t: 'join', hero: testHero('player', 2), deck: testDeck('player', testHero('player', 2)) }, capped, dice);
  assert.ok(r2.ok);
  assert.equal(r2.state.seats[2]!.stars, 4);
});

test('turnStars: grows every round up to the maximum; a lesson never goes below its floor', () => {
  const b = testBalance();
  assert.deepEqual([1, 2, 3, 4, 5, 6, 30].map((r) => turnStars(r, b)), [4, 5, 6, 7, 8, 8, 8]);
  assert.equal(turnStars(1, b, true), 7);
  assert.equal(turnStars(5, b, true), 8);
});
