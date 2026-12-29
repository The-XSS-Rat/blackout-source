// The built-in GM bot plays Rollback, Blind Spot, Lock-in, Freeze and Red Herring sensibly, from its own view only,
// and across whole bot games every tool is used at least once with no action refused.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { seededDice } from '../../src/rules/dice.ts';
import { applyAction } from '../../src/rules/actions.ts';
import type { Action, Actor } from '../../src/rules/actions.ts';
import { gmBot } from '../../src/rules/bots.ts';
import { gmMoves } from '../../src/rules/moves.ts';
import { createGame } from '../../src/rules/state.ts';
import type { CardInstance, GameState } from '../../src/rules/state.ts';
import { runGame } from '../../sim/simulate.ts';
import { testContent, testDeck } from '../helpers.ts';

const content = testContent();
const SYS: Actor = { kind: 'system' };
const GM: Actor = { kind: 'gm' };
const card = (iid: string, defId: string): CardInstance => ({ iid, defId });
function step(s: GameState, actor: Actor, a: Action, seed = 1): GameState {
  const r = applyAction(s, actor, a, content, seededDice(seed));
  assert.ok(r.ok, `expected ok, got ${r.ok ? '' : r.error} for ${JSON.stringify(a)}`);
  return r.state;
}
function gmTurn(hand: CardInstance[]): GameState {
  let s = createGame({ type: 'open', maxSeats: 20, difficulty: 'beginner', roundCap: 10, gmHero: 'the-tangled-core', gmDeck: testDeck('gm', 'the-tangled-core') }, content);
  for (let i = 0; i < 2; i++) s = step(s, SYS, { t: 'join', hero: 'service-engineer', deck: testDeck('player', 'service-engineer') });
  s = structuredClone(step(s, GM, { t: 'start' }, 7));
  s.phase = 'gm_turn';
  s.turnIndex = s.turnOrder.length;
  s.gm.hand = hand;
  s.gm.stars = 20;
  return s;
}
const of = (plan: Action[], t: Action['t']) => plan.filter((a) => a.t === t);
const queue = (s: GameState, qid: string, defId: string, target: string): void => { s.queue.push({ qid, seat: 0, card: card(`p${qid}`, defId), target, mods: [] }); s.gmQueueOrder.push(qid); };

test('the GM bot takes down the queued fix with the highest printed FIX x DMG', () => {
  const s = gmTurn([card('g901', 'change-rollback')]);
  const live = s.assets.filter((a) => a.zone === 'edge');
  queue(s, 'q1', 'bounce-the-port', live[0]!.id); // 9 dmg, 25-50
  queue(s, 'q2', 'load-balancer-rebalance', live[0]!.id); // 18 dmg, 40-70: the strongest
  const t = of(gmBot(s, content, seededDice(3)), 'gmRollback') as Extract<Action, { t: 'gmRollback' }>[];
  assert.equal(t.length, 1);
  assert.equal(t[0]!.qid, 'q2');
  step(s, GM, t[0]!);
});

test('the GM bot blind spots the asset that took the most hits last resolution', () => {
  const s = gmTurn([card('g901', 'monitoring-blind-spot')]);
  const [a, b] = s.assets.filter((x) => x.zone === 'edge');
  const ev = (target: string, hit: boolean) => ({ seq: s.nextSeq++, type: 'fixResolved' as const, all: { target, card: 'purge-the-cache', rolls: { bonus: 0, fixPower: 0, snagPower: 0, d100: 1 }, crit: false, goodMatch: false, hitChance: 50, hit, damage: 5, why: '', bonus: { fixPower: 0, dmg: 0 } }, players: { seat: 0, qid: 'x', mods: [], fired: [], rolledBack: false } });
  s.events.push({ seq: s.nextSeq++, type: 'gmTurnEnded', all: { rotation: 1 } }, ev(a!.id, true), ev(b!.id, true), ev(b!.id, true), ev(b!.id, false), { seq: s.nextSeq++, type: 'gmTurnBegan', all: { rotation: 2 } });
  const h = of(gmBot(s, content, seededDice(3)), 'gmBlindSpot') as Extract<Action, { t: 'gmBlindSpot' }>[];
  assert.equal(h.length, 1);
  assert.equal(h[0]!.target, b!.id);
  step(s, GM, h[0]!);
  // no hits last time: no blindSpot
  const quiet = gmTurn([card('g901', 'monitoring-blind-spot')]);
  assert.equal(of(gmBot(quiet, content, seededDice(3)), 'gmBlindSpot').length, 0);
});

test('the GM bot places Red Herring on an asset being fixed and Freeze after the counters, with every action accepted', () => {
  const s = gmTurn([card('g901', 'forgotten-dns-record'), card('g902', 'approval-queue'), card('g903', 'packet-loss')]);
  const target = s.assets.find((a) => a.zone === 'edge')!;
  for (const a of s.assets) a.gem = a.id === target.id;
  queue(s, 'q1', 'load-balancer-rebalance', target.id);
  const plan = gmBot(s, content, seededDice(3));
  const snags = of(plan, 'gmSnag') as Extract<Action, { t: 'gmSnag' }>[];
  assert.ok(snags.some((d) => d.iid === 'g901'), 'redHerring placed');
  const counter = plan.findIndex((a) => a.t === 'gmCounter');
  const freeze = plan.findIndex((a) => a.t === 'gmSnag' && a.iid === 'g902');
  if (counter >= 0 && freeze >= 0) assert.ok(counter < freeze, 'freeze comes after the counter');
  let t = s;
  for (const a of plan) t = step(t, GM, a, 5);
});

test('the GM bot locks in the good match of an asset whose domain matches the lock-in card', () => {
  const s = gmTurn([card('g901', 'hard-coded-address')]);
  const gem = s.assets.find((a) => a.zone !== 'edge')!;
  for (const a of s.assets) a.gem = a.id === gem.id;
  gem.domain = 'web';
  const plan = gmBot(s, content, seededDice(3));
  assert.ok((of(plan, 'gmSnag') as Extract<Action, { t: 'gmSnag' }>[]).some((d) => d.iid === 'g901' && d.target === gem.id));
  const t = step(s, GM, { t: 'gmSnag', iid: 'g901', target: gem.id });
  assert.deepEqual(t.assets.find((a) => a.id === gem.id)!.lockedIn, ['web']);
});

test('AI move lists offer rollback, Blind Spot and repair-for-probes and name snag keywords', () => {
  const s = gmTurn([card('g901', 'change-rollback'), card('g902', 'monitoring-blind-spot'), card('g903', 'forgotten-dns-record'), card('g904', 'the-fault-returns')]);
  queue(s, 'q1', 'purge-the-cache', s.assets.find((a) => a.zone === 'edge')!.id);
  const kinds = gmMoves(s, content).map((m) => m.action.t);
  for (const t of ['gmRollback', 'gmBlindSpot', 'gmSnag', 'gmRepair']) assert.ok(kinds.includes(t as never), t);
  assert.ok(gmMoves(s, content).some((m) => m.action.t === 'gmSnag' && /Red Herring/.test(m.text)));
  assert.ok(gmMoves(s, content).some((m) => m.action.t === 'gmRepair' && /probe/.test(m.text)));
});

test('bot games: every GM tool gets used at least once, no action is refused', () => {
  const seen = { rollback: 0, blindSpot: 0, lockIn: 0, freeze: 0, redHerring: 0, frozen: 0 };
  for (let seed = 1; seed <= 80; seed++) {
    let lastSeq = 0;
    runGame(content, {
      players: 2 + (seed % 4), difficulty: 'beginner', seed, scenario: 'starter',
      check: (s) => {
        for (const e of s.events) {
          if (e.seq <= lastSeq) continue;
          lastSeq = e.seq;
          if (e.type === 'fixRolledBack') seen.rollback++;
          if (e.type === 'blindSpotUsed') seen.blindSpot++;
          if (e.type === 'fixFrozen') seen.frozen++;
          if (e.type === 'snagPlaced') {
            const kws = (content.cards.get(e.gm.card)! as { keywords?: { k: string }[] }).keywords?.map((k) => k.k) ?? [];
            if (kws.includes('lockIn')) seen.lockIn++;
            if (kws.includes('freeze')) seen.freeze++;
            if (kws.includes('redHerring')) seen.redHerring++;
          }
        }
      },
    });
  }
  for (const k of ['rollback', 'blindSpot', 'lockIn', 'freeze', 'redHerring', 'frozen'] as const) assert.ok(seen[k] > 0, `${k} never used: ${JSON.stringify(seen)}`);
});
