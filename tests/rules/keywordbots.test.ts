// The built-in player bot plays keyword cards sensibly (Hop to go deeper, Bypass on the most-snagged asset),
// and across whole bot games every keyword fires at least once with no action refused.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { seededDice } from '../../src/rules/dice.ts';
import { applyAction } from '../../src/rules/actions.ts';
import type { Action, Actor } from '../../src/rules/actions.ts';
import { reachable } from '../../src/rules/board.ts';
import { playerBot } from '../../src/rules/bots.ts';
import { hasKeyword } from '../../src/rules/keywords.ts';
import { playerMoves } from '../../src/rules/moves.ts';
import { createGame } from '../../src/rules/state.ts';
import type { CardInstance, GameState } from '../../src/rules/state.ts';
import { runGame } from '../../sim/simulate.ts';
import { testContent, testDeck } from '../helpers.ts';

const content = testContent();
const SYS: Actor = { kind: 'system' };
const card = (iid: string, defId: string): CardInstance => ({ iid, defId });
function step(s: GameState, actor: Actor, a: Action, seed = 1): GameState {
  const r = applyAction(s, actor, a, content, seededDice(seed));
  assert.ok(r.ok, `expected ok, got ${r.ok ? '' : r.error} for ${JSON.stringify(a)}`);
  return r.state;
}
const cur = (s: GameState): number => s.turnOrder[s.turnIndex]!;
function begun(hero: string, hand: CardInstance[], stars = 10): GameState {
  let s = createGame({ type: 'open', maxSeats: 20, difficulty: 'beginner', roundCap: 10, gmHero: 'the-tangled-core', gmDeck: testDeck('gm', 'the-tangled-core') }, content);
  for (let i = 0; i < 2; i++) s = step(s, SYS, { t: 'join', hero, deck: testDeck('player', hero) });
  s = step(s, { kind: 'gm' }, { t: 'start' }, 7);
  s = step(s, { kind: 'player', seat: cur(s) }, { t: 'beginTurn', quizCorrect: false });
  s = structuredClone(s);
  s.seats[cur(s)]!.hand = hand;
  s.seats[cur(s)]!.stars = stars;
  return s;
}
const queued = (plan: Action[]) => plan.filter((a): a is Extract<Action, { t: 'queueFix' }> => a.t === 'queueFix');

test('the bot sends a Hop fix at the Gem it can only reach by hopping, and the engine accepts it', () => {
  const s = begun('network-operator', [card('p901', 'add-a-static-route')]);
  const access = s.assets.find((a) => a.zone === 'access')!;
  assert.ok(!reachable(s.assets, s.links).has(access.id));
  for (const a of s.assets) a.gem = a.id === access.id;
  s.checkKnown[access.id] = { gem: true };
  const plan = playerBot(s, cur(s), content, seededDice(3));
  const q = queued(plan);
  assert.equal(q.length, 1);
  assert.equal(q[0]!.target, access.id);
  step(s, { kind: 'player', seat: cur(s) }, q[0]!); // reachable only because of the keyword
});

test('the bot aims a Bypass at the most-snagged asset it can reach', () => {
  const s = begun('service-engineer', [card('p901', 'anycast-failover')]);
  const outside = s.assets.filter((a) => a.zone === 'edge');
  const guarded = outside[outside.length - 1]!;
  guarded.snags = [{ iid: 'g901', defId: 'cache-stampede', snagPower: [30, 40], domain: 'any', remaining: 2 }];
  const q = queued(playerBot(s, cur(s), content, seededDice(3)));
  assert.equal(q.length, 1);
  assert.equal(q[0]!.target, guarded.id);
});

test('AI move lists offer hop targets for a Hop card only, and name the keyword', () => {
  const s = begun('network-operator', [card('p901', 'add-a-static-route'), card('p902', 'clear-the-arp-table')]);
  const access = s.assets.find((a) => a.zone === 'access')!;
  const moves = playerMoves(s, cur(s), content).filter((m) => m.action.t === 'queueFix');
  const to = (iid: string) => moves.filter((m) => m.action.t === 'queueFix' && m.action.iid === iid && m.action.target === access.id);
  assert.equal(to('p901').length, 1);
  assert.match(to('p901')[0]!.text, /Hop/);
  assert.equal(to('p902').length, 0);
});

test('bot games: every keyword fires at least once, no action is refused', () => {
  const seen = { probe: 0, chain: 0, reclaim: 0, bypass: 0, hop: 0 };
  for (let seed = 1; seed <= 60; seed++) {
    let lastSeq = 0;
    runGame(content, {
      players: 3 + (seed % 3), difficulty: seed % 2 === 0 ? 'beginner' : 'advanced', seed, scenario: seed % 2 === 0 ? 'starter' : 'full', // starters hold no ultra, and Bypass is an advanced-tier card, so it needs the full-catalogue decks at advanced
      check: (s) => {
        for (const e of s.events) {
          if (e.seq <= lastSeq) continue;
          lastSeq = e.seq;
          if (e.type === 'fixResolved') for (const k of e.players.fired) seen[k as keyof typeof seen]++;
          // Queuing changes no asset, so reach right after the action is what the engine checked.
          if (e.type === 'fixQueued' && hasKeyword(content.cards.get(e.players.card)!, 'hop') && !reachable(s.assets, s.links).has(e.players.target)) seen.hop++;
        }
      },
    });
  }
  for (const k of ['probe', 'chain', 'reclaim', 'bypass', 'hop'] as const) assert.ok(seen[k] > 0, `${k} never fired: ${JSON.stringify(seen)}`);
});
