import { test } from 'node:test';
import assert from 'node:assert/strict';
import { applyAction, applyActionInPlace } from '../../src/rules/actions.ts';
import type { Action, Actor } from '../../src/rules/actions.ts';
import { seededDice } from '../../src/rules/dice.ts';
import { createGame } from '../../src/rules/state.ts';
import { testContent, testDeck, testHero } from '../helpers.ts';

const content = testContent();

// The same action sequence through both entry points must give identical states and events.
test('applyActionInPlace matches applyAction over a sequence of actions', () => {
  const deck = testDeck('player');
  const steps: Array<[Actor, Action]> = [
    [{ kind: 'system' }, { t: 'join', hero: testHero('player'), deck }],
    [{ kind: 'system' }, { t: 'join', hero: testHero('player'), deck }],
    [{ kind: 'gm' }, { t: 'start' }],
    [{ kind: 'player', seat: 99 }, { t: 'endTurn' }], // rejected
  ];
  let a = createGame({ type: 'open', maxSeats: 2, difficulty: 'beginner', roundCap: 10, gmHero: testHero('gm'), gmDeck: testDeck('gm') }, content);
  const b = structuredClone(a);
  const da = seededDice(7);
  const db = seededDice(7);
  for (const [actor, action] of steps) {
    const r = applyAction(a, actor, action, content, da);
    const e = applyActionInPlace(b, actor, action, content, db);
    assert.equal(r.ok, e.ok);
    if (r.ok && e.ok) {
      a = r.state;
      assert.deepEqual(e.events, r.events);
      assert.equal(e.state, b, 'in place returns the very object it was given');
    } else if (!r.ok && !e.ok) {
      assert.equal(e.error, r.error);
    }
    assert.deepEqual(b, a);
  }
  // Play the first seat's turn through both paths too.
  const seat = a.turnOrder[a.turnIndex]!;
  for (const action of [{ t: 'beginTurn', quizCorrect: false }, { t: 'endTurn' }] as Action[]) {
    const r = applyAction(a, { kind: 'player', seat }, action, content, da);
    const e = applyActionInPlace(b, { kind: 'player', seat }, action, content, db);
    assert.ok(r.ok && e.ok);
    if (r.ok) a = r.state;
    assert.deepEqual(b, a);
  }
});

test('applyAction still leaves its input untouched', () => {
  const s = createGame({ type: 'open', maxSeats: 2, difficulty: 'beginner', roundCap: 10, gmHero: testHero('gm'), gmDeck: testDeck('gm') }, content);
  const before = structuredClone(s);
  applyAction(s, { kind: 'system' }, { t: 'join', hero: testHero('player'), deck: testDeck('player') }, content, seededDice(1));
  assert.deepEqual(s, before);
});
