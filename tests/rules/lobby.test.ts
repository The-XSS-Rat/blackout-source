import { test } from 'node:test';
import assert from 'node:assert/strict';
import { seededDice } from '../../src/rules/dice.ts';
import { applyAction, applyActionInPlace } from '../../src/rules/actions.ts';
import type { Action, Actor, RuleError } from '../../src/rules/actions.ts';
import { createGame } from '../../src/rules/state.ts';
import type { GameConfig, GameState } from '../../src/rules/state.ts';
import type { Content } from '../../src/rules/types.ts';
import { testContent, testDeck, testHero } from '../helpers.ts';

const content = testContent();
const SYS: Actor = { kind: 'system' };
const GM: Actor = { kind: 'gm' };
const ADMIN: Actor = { kind: 'admin' };
const P = (seat: number): Actor => ({ kind: 'player', seat });

const base = (over: Partial<GameConfig> = {}): GameConfig =>
  ({ type: 'open', maxSeats: 20, difficulty: 'beginner', roundCap: 10, gmHero: testHero('gm'), gmDeck: testDeck('gm'), ...over });

function step(s: GameState, actor: Actor, a: Action, c: Content = content): GameState {
  const r = applyAction(s, actor, a, c, seededDice(3));
  assert.ok(r.ok, `expected ok, got ${r.ok ? '' : r.error}`);
  return r.state;
}
function lobby(players: number, over: Partial<GameConfig> = {}): GameState {
  let s = createGame(base(over), content);
  for (let i = 0; i < players; i++) s = step(s, SYS, { t: 'join', hero: testHero('player'), deck: testDeck('player') });
  return s;
}
// A rejected action must leave the state exactly as it was, even when applied in place.
function failsUnchanged(s: GameState, actor: Actor, a: Action, error: RuleError, c: Content = content): void {
  const before = JSON.stringify(s);
  const r = applyActionInPlace(s, actor, a, c, seededDice(3));
  assert.deepEqual(r.ok ? 'ok' : r.error, error);
  assert.equal(JSON.stringify(s), before, 'state changed by a rejected action');
}

test('createGame validates the config', () => {
  const bad = (over: Partial<GameConfig>): void => assert.throws(() => createGame(base(over), content), /bad_config/);
  bad({ maxSeats: 1 });
  bad({ maxSeats: 21 });
  bad({ maxSeats: 2.5 });
  bad({ maxSeats: Number.NaN });
  bad({ type: 'member', maxSeats: 6 });
  bad({ type: 'member', maxSeats: 1 });
  bad({ roundCap: 0 });
  bad({ roundCap: -3 });
  bad({ roundCap: 1.5 });
  bad({ type: 'other' as never });
  for (const over of [{ maxSeats: 2 }, { maxSeats: 20 }, { type: 'member' as const, maxSeats: 5 }, { roundCap: 1 }]) {
    assert.doesNotThrow(() => createGame(base(over), content));
  }
});

test('start with no template for the seat count: no_template, state unchanged', () => {
  const none: Content = { ...content, boards: [] };
  failsUnchanged(lobby(2), GM, { t: 'start' }, 'no_template', none);
});

test('createGame rejects gemZone edge and unknown zones', () => {
  assert.throws(() => createGame(base({ gemZone: 'edge' as never }), content), /bad_config/);
  assert.throws(() => createGame(base({ gemZone: 'moon' as never }), content), /bad_config/);
  for (const z of ['access', 'distribution', 'core'] as const) assert.doesNotThrow(() => createGame(base({ gemZone: z }), content));
});

test('start with a gemZone puts the Gem in that zone', () => {
  for (const z of ['access', 'distribution', 'core'] as const) {
    const s = step(lobby(3, { gemZone: z }), GM, { t: 'start' });
    assert.deepEqual(s.assets.filter((a) => a.gem).map((a) => a.zone), [z]);
  }
});

test('setGemZone: GM sets and clears the zone in the lobby', () => {
  let s = lobby(3);
  s = step(s, GM, { t: 'setGemZone', zone: 'core' });
  assert.equal(s.config.gemZone, 'core');
  const started = step(s, GM, { t: 'start' });
  assert.deepEqual(started.assets.filter((a) => a.gem).map((a) => a.id), ['grid']);
  s = step(s, GM, { t: 'setGemZone', zone: null });
  assert.equal(s.config.gemZone, undefined);
  assert.equal(step(s, GM, { t: 'start' }).phase, 'player_turn');
});

test('setGemZone works only in the lobby and only for the GM', () => {
  const lob = lobby(3);
  failsUnchanged(lob, P(0), { t: 'setGemZone', zone: 'core' }, 'not_allowed');
  failsUnchanged(lob, SYS, { t: 'setGemZone', zone: 'core' }, 'not_allowed');
  failsUnchanged(lob, ADMIN, { t: 'setGemZone', zone: 'core' }, 'not_allowed');
  failsUnchanged(lob, GM, { t: 'setGemZone', zone: 'edge' as never }, 'not_allowed');
  failsUnchanged(step(lob, GM, { t: 'start' }), GM, { t: 'setGemZone', zone: 'core' }, 'wrong_phase');
});

test('admin can end a stuck lobby; nobody else can', () => {
  const s = lobby(1);
  failsUnchanged(s, GM, { t: 'endGame' }, 'not_allowed');
  failsUnchanged(s, P(0), { t: 'endGame' }, 'not_allowed');
  const e = step(s, ADMIN, { t: 'endGame' });
  assert.equal(e.phase, 'ended');
  assert.equal(e.winner, null);
  assert.equal(e.events.at(-1)!.type, 'gameEnded');
});
