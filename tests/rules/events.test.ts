import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { seededDice } from '../../src/rules/dice.ts';
import { applyAction } from '../../src/rules/actions.ts';
import type { Action, Actor } from '../../src/rules/actions.ts';
import { createGame } from '../../src/rules/state.ts';
import type { CardInstance, GameState } from '../../src/rules/state.ts';
import { EVENT_TYPES } from '../../src/rules/events.ts';
import { runGame } from '../../sim/simulate.ts';
import { testContent, testDeck, testHero } from '../helpers.ts';

const content = testContent();
const SYS: Actor = { kind: 'system' };
const GM: Actor = { kind: 'gm' };
const P = (seat: number): Actor => ({ kind: 'player', seat });

function step(s: GameState, actor: Actor, a: Action, seed = 1) {
  const r = applyAction(s, actor, a, content, seededDice(seed));
  assert.ok(r.ok, `expected ok, got ${r.ok ? '' : r.error}`);
  return r;
}

// The retired name is built from parts so this file does not contain it.
const RETIRED = new RegExp(['cr', 'own'].join(''), 'i');
const SKIP = new Set(['node_modules', 'docs', '.superpowers', 'balance', '.git']);

function walk(dir: string, out: string[]): string[] {
  for (const name of readdirSync(dir)) {
    if (SKIP.has(name)) continue;
    const p = join(dir, name);
    if (statSync(p).isDirectory()) walk(p, out); else out.push(p);
  }
  return out;
}

test('no source file mentions the retired name for the Gem', () => {
  const files = ['src', 'sim', 'tests', 'content'].flatMap((d) => walk(d, []));
  assert.ok(files.length > 10);
  const hits = files.filter((f) => RETIRED.test(readFileSync(f, 'utf8')) || RETIRED.test(f));
  assert.deepEqual(hits, []);
});

test('createGame sets version 2', () => {
  const s = createGame({ type: 'open', maxSeats: 20, difficulty: 'beginner', roundCap: 10, gmHero: testHero('gm'), gmDeck: testDeck('gm') }, content);
  assert.equal(s.version, 2);
});

test('proposer withdrawing emits tradeWithdrawn, recipient refusing emits tradeRefused', () => {
  let s = createGame({ type: 'open', maxSeats: 20, difficulty: 'beginner', roundCap: 10, gmHero: testHero('gm'), gmDeck: testDeck('gm') }, content);
  for (let i = 0; i < 3; i++) s = step(s, SYS, { t: 'join', hero: testHero('player'), deck: testDeck('player') }).state;
  s = step(s, GM, { t: 'start' }, 7).state;
  const hand = (iid: string, defId: string): CardInstance[] => [{ iid, defId }];
  s = structuredClone(s);
  s.seats[1]!.hand = hand('p1', 'synthetic-monitor');
  s.seats[2]!.hand = hand('p2', 'load-balancer-rebalance');
  const offer: Action = { t: 'proposeTrade', to: 2, give: ['p1'], take: ['p2'] };

  const proposed = step(s, P(1), offer, 5);
  const id = proposed.state.trades[0]!.id;
  const withdrawn = step(proposed.state, P(1), { t: 'refuseTrade', tradeId: id }, 5);
  assert.deepEqual(withdrawn.events.map((e) => e.type), ['tradeWithdrawn']);
  assert.equal(withdrawn.state.trades.length, 0);

  const refused = step(proposed.state, P(2), { t: 'refuseTrade', tradeId: id }, 5);
  assert.deepEqual(refused.events.map((e) => e.type), ['tradeRefused']);
});

test('every event a full bot game emits has a type from the catalogue', () => {
  const catalogue = new Set<string>(EVENT_TYPES);
  assert.equal(catalogue.size, EVENT_TYPES.length, 'names are unique');
  const seen = new Set<string>();
  let last = 0;
  runGame(content, {
    players: 3, difficulty: 'intermediate', seed: 11, scenario: 'full',
    check: (s) => { for (const e of s.events) if (e.seq > last) { seen.add(e.type); last = e.seq; } },
  });
  assert.ok(seen.size > 5);
  for (const t of seen) assert.ok(catalogue.has(t), `unknown event type ${t}`);
});
