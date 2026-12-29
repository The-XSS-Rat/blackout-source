import { test } from 'node:test';
import assert from 'node:assert/strict';
import { applyActionInPlace, GEAR_SLOTS } from '../../src/rules/actions.ts';
import type { Action, Actor } from '../../src/rules/actions.ts';
import { seededDice } from '../../src/rules/dice.ts';
import { createGame } from '../../src/rules/state.ts';
import { gmBot, playerBot } from '../../sim/bots.ts';
import { runGame, runCell, bestDeck, heroIds } from '../../sim/simulate.ts';
import type { GameEvent } from '../../src/rules/events.ts';
import type { Scenario } from '../../sim/simulate.ts';
import { deckForGame, validateDeck } from '../../src/rules/decks.ts';
import type { GameState } from '../../src/rules/state.ts';
import type { Tier } from '../../src/rules/types.ts';
import { testContent, testDeck, testHero } from '../helpers.ts';

const content = testContent();
const resultIds = new Set(content.recipes.map((r) => r.result));
const TIERS: Tier[] = ['beginner', 'intermediate', 'advanced'];
const SCENARIOS: Scenario[] = ['starter', 'full', 'mixed'];

interface Held { defId: string; loc: string }

// Every card instance in the game, wherever it sits: iid -> defId and place. Throws on a duplicate iid.
// Places: hand:<seat>, hand:gm, gear:<seat>, infra:gm, deck, discard (both sides), queue, snag.
function inventory(s: GameState): Map<string, Held> {
  const m = new Map<string, Held>();
  const add = (iid: string, defId: string, loc: string): void => {
    assert.ok(!m.has(iid), `iid ${iid} appears twice`);
    m.set(iid, { defId, loc });
  };
  for (const seat of s.seats) {
    for (const c of seat.deck) add(c.iid, c.defId, `deck:${seat.seat}`);
    for (const c of seat.discard) add(c.iid, c.defId, `discard:${seat.seat}`);
    for (const c of seat.hand) add(c.iid, c.defId, `hand:${seat.seat}`);
    for (const c of seat.gear) add(c.iid, c.defId, `gear:${seat.seat}`);
  }
  for (const c of s.gmDeck) add(c.iid, c.defId, 'deck:gm');
  for (const c of s.gmDiscard) add(c.iid, c.defId, 'discard:gm');
  for (const c of s.gm.hand) add(c.iid, c.defId, 'hand:gm');
  for (const c of s.gm.infra) add(c.iid, c.defId, 'infra:gm');
  for (const q of s.queue) add(q.card.iid, q.card.defId, 'queue');
  for (const a of s.assets) for (const d of a.snags) add(d.iid, d.defId, 'snag');
  return m;
}

// Returns a check callback that explains every change in the card inventory between calls.
function makeChecker(roundCap: number): (s: GameState) => void {
  let prev: Map<string, Held> | null = null;
  let prevSeq = 1;
  let prevSeats = 0;
  return (s) => {
    for (const seat of s.seats) assert.ok(seat.stars >= 0 && seat.stars <= content.balance.playerStarCap, `seat ${seat.seat} stars ${seat.stars}`);
    assert.ok(s.gm.stars >= 0, `gm stars ${s.gm.stars}`);
    // The hero active resets the moment a seat's own turn opens.
    const last = s.events[s.events.length - 1];
    if (last?.type === 'turnBegan') assert.equal(s.seats[last.all.seat]!.activeUsed, false, `seat ${last.all.seat} activeUsed not reset`);
    for (const seat of s.seats) assert.ok(seat.gear.length <= GEAR_SLOTS, `seat ${seat.seat} gear ${seat.gear.length}`);
    assert.ok(s.gm.infra.length <= GEAR_SLOTS, `gm infra ${s.gm.infra.length}`);
    for (const a of s.assets) {
      assert.ok(a.hp >= 0 && a.hp <= a.maxHp, `asset ${a.id} hp ${a.hp}/${a.maxHp}`);
      assert.equal(a.restored, a.hp === 0, `asset ${a.id} restored/hp mismatch`);
      assert.ok(!(a.probe && a.restored), `asset ${a.id} holds a probe but is restored`);
    }
    assert.ok(s.rotation <= roundCap, `rotation ${s.rotation} beyond cap`);
    if (s.phase === 'player_turn') {
      assert.equal(s.seats[s.turnOrder[s.turnIndex]!]!.away, false, 'current seat is away');
    }
    assert.ok(s.allAwayRotations >= 0 && s.allAwayRotations <= 2, `allAwayRotations ${s.allAwayRotations}`);

    const now = inventory(s);
    if (prev) {
      // A seat that joined since the last check brings its whole deck (and opening hand) with it.
      const joinedSeat = (loc: string): boolean => /^(deck|discard|hand|gear):\d+$/.test(loc) && Number(loc.split(':')[1]) >= prevSeats;
      const added = [...now.keys()].filter((k) => !prev!.has(k) && !joinedSeat(now.get(k)!.loc));
      const removed = [...prev.keys()].filter((k) => !now.has(k));
      const combines = s.events.filter((e) => e.seq >= prevSeq && (e.type === 'combined' || e.type === 'gmCombined'));
      const results = combines.map((e) => ((e.players ?? e.all) as { result: string }).result);
      // New instances: exactly the results of combines since the last check.
      assert.deepEqual(added.map((k) => now.get(k)!.defId).sort(), [...results].sort(), `unexplained new cards ${added}`);
      // Cards that left the game: recipe results dropped at a reshuffle (from a deck or discard), nothing else.
      for (const k of removed) {
        const was: Held = prev.get(k)!;
        assert.ok(resultIds.has(was.defId), `card ${k} (${was.defId}) vanished`);
        assert.ok(/^(deck|discard):/.test(was.loc), `recipe result ${k} vanished from ${was.loc}, not a deck or discard`);
      }
      // After a combine, the parts are out of that hand (the recipe's defs left it, none of them still there).
      for (const e of combines) {
        const recipeId = ((e.players ?? e.all) as { recipe: string }).recipe;
        const recipe = content.recipes.find((r) => r.id === recipeId)!;
        const hand = e.type === 'gmCombined' ? 'hand:gm' : `hand:${((e.players as { seat: number }).seat)}`;
        const gone: string[] = [...prev.entries()].filter(([k, h]) => h.loc === hand && now.get(k)?.loc !== hand).map(([, h]) => h.defId);
        for (const part of recipe.parts) {
          const i: number = gone.indexOf(part);
          assert.ok(i >= 0, `combine ${recipeId}: part ${part} did not leave ${hand}`);
          gone.splice(i, 1);
        }
      }
    }
    prev = now;
    prevSeq = s.nextSeq;
    prevSeats = s.seats.length;
  };
}

test('300 seeded games across player counts, difficulties and all starter heroes finish with a winner and no rejected bot action; bots use gear, actives and every keyword', () => {
  // Big tables cost far more (every action clones the whole state), so they get fewer games.
  const mix: Array<[number, number]> = [[2, 60], [3, 60], [5, 70], [8, 60], [12, 36], [20, 14]];
  const counts = mix.flatMap(([n, times]) => Array<number>(times).fill(n));
  assert.equal(counts.length, 300);
  const playerHeroes = heroIds('player', content);
  const gmHeroes = heroIds('gm', content);
  const used = new Map<string, number>();
  const bump = (k: string): void => { used.set(k, (used.get(k) ?? 0) + 1); };
  const kw = (id: string | undefined, prefix: string): void => {
    for (const k of (id ? content.cards.get(id)?.keywords : undefined) ?? []) bump(`${prefix}:${k.k}`);
  };
  const onEvents = (evs: GameEvent[]): void => {
    for (const e of evs) {
      bump(e.type);
      if (e.type === 'fixQueued') kw(e.players.card, 'fix');
      if (e.type === 'snagPlaced') kw(e.gm.card, 'snagPower');
    }
  };
  const seenHeroes = new Set<string>();
  counts.forEach((players, i) => {
    const difficulty = TIERS[i % 3]!;
    // Bypass is an advanced-tier ultra that only the full-catalogue decks hold (one copy), so advanced games lean towards them.
    const scenario = difficulty === 'advanced' && i % 2 === 0 ? 'full' : SCENARIOS[Math.floor(i / 3) % 3]!;
    // Rotate the hero list so every starter hero sits at every kind of table.
    const heroes = [...playerHeroes.slice(i % playerHeroes.length), ...playerHeroes.slice(0, i % playerHeroes.length)];
    const gmHero = gmHeroes[i % gmHeroes.length]!;
    seenHeroes.add(gmHero);
    for (const h of heroes.slice(0, players)) seenHeroes.add(h);
    const r = runGame(content, { players, difficulty, seed: 1000 + i, scenario, heroes, gmHero, onEvents });
    assert.ok(r.winner === 'players' || r.winner === 'gm');
    assert.ok(r.rotations >= 1 && r.rotations <= 10);
  });
  assert.equal(seenHeroes.size, playerHeroes.length + gmHeroes.length, 'not every starter hero played');
  for (const k of ['gearEquipped', 'heroActiveUsed', 'gmHeroActiveUsed', 'infraInstalled', 'fixRolledBack', 'blindSpotUsed',
    'fix:probe', 'fix:chain', 'fix:hop', 'fix:reclaim', 'fix:bypass', 'snagPower:lockIn', 'snagPower:freeze', 'snagPower:redHerring']) {
    assert.ok((used.get(k) ?? 0) > 0, `bots never used ${k} (${JSON.stringify([...used]) })`);
  }
});

test('invariants hold after every action', () => {
  const counts = [2, 5, 8, 20];
  for (let i = 0; i < 24; i++) {
    const players = counts[i % counts.length]!;
    const difficulty = TIERS[i % 3]!;
    // Bypass is an advanced-tier ultra that only the full-catalogue decks hold (one copy), so advanced games lean towards them.
    const scenario = difficulty === 'advanced' && i % 2 === 0 ? 'full' : SCENARIOS[Math.floor(i / 3) % 3]!;
    runGame(content, { players, difficulty, seed: 50 + i, scenario, check: makeChecker(10) });
  }
});

test('same seed, same result', () => {
  for (let seed = 1; seed <= 20; seed++) {
    const opts = { players: 5, difficulty: 'beginner' as Tier, seed, scenario: 'mixed' as Scenario };
    assert.deepEqual(runGame(content, opts), runGame(content, opts));
  }
});

test('bestDeck is legal, in tier, has the slot kinds and differs from the starter', () => {
  const rank: Record<Tier, number> = { beginner: 0, intermediate: 1, advanced: 2 };
  for (const hero of content.heroes.values()) {
    const side = hero.side;
    for (const d of TIERS) {
      const deck = bestDeck(side, d, content, hero.id);
      assert.ok(deck.length >= 30 && deck.length <= 40);
      assert.deepEqual(validateDeck(hero.id, deck, side, content), []);
      assert.equal(deckForGame(deck, d, content).ok, true);
      const defs = deck.map((id) => content.cards.get(id)!);
      for (const c of defs) {
        assert.ok(rank[c.tier] <= rank[d], `${c.id} above ${d}`);
        assert.ok(!resultIds.has(c.id));
      }
      const n = (kind: string): number => defs.filter((c) => c.kind === kind).length;
      // Slot size, or what the catalogue offers at this tier (three copies per card).
      const slot = (kind: string, want: number): number => Math.min(want, 3 * [...content.cards.values()]
        .filter((c) => c.side === side && c.kind === kind && rank[c.tier] <= rank[d] && !resultIds.has(c.id)).length);
      if (side === 'player') {
        assert.equal(n('check'), slot('check', 4));
        assert.equal(n('resource'), slot('resource', 2));
        const reveals = new Set(defs.flatMap((c) => (c.kind === 'check' ? [c.reveals] : [])));
        assert.ok(reveals.has('gem') && reveals.has('snagPower'));
        assert.ok(n('fix') >= 20);
      } else {
        assert.equal(n('counter'), slot('counter', 4));
        assert.equal(n('repair'), slot('repair', 4));
        assert.equal(n('resource'), slot('resource', 2));
        const domains = new Set(defs.flatMap((c) => (c.kind === 'snag' ? [c.domain] : [])));
        for (const dom of hero.colours) {
          assert.ok(domains.has(dom as never), `no ${dom} snag at ${d} for ${hero.id}`);
        }
      }
      assert.notDeepEqual([...deck].sort(), [...testDeck(side, hero.id)].sort());
    }
  }
});

test('runCell reports a win rate and average length', () => {
  const r = runCell(content, 5, 'beginner', 'starter', 10, 7);
  assert.ok(r.winRate >= 0 && r.winRate <= 1);
  assert.ok(r.avgRotations >= 1 && r.avgRotations <= 10);
});

// Chaos: bots play, but between and inside turns the harness injects what a real table does:
// system timeouts (a turn cut short), a seat coming back, late joins, a GM timeout. A paused game
// is resumed by a seat coming back. Every game must still end and keep every invariant.
function chaosGame(players: number, seed: number): { rotations: number; sawPause: boolean; sawLateJoin: boolean } {
  const dice = seededDice(seed);
  const chaos = seededDice(seed * 7919 + 13); // separate stream so the game dice stay the game's own
  const check = makeChecker(10);
  let s = createGame({ type: 'open', maxSeats: players + 3, difficulty: 'beginner', roundCap: 10, gmHero: testHero('gm'), gmDeck: testDeck('gm') }, content);
  let sawPause = false;
  let sawLateJoin = false;
  // Every third game the whole table is absent for the first rotations, to drive the all-away stall rule.
  const absent = seed % 3 === 0;
  const apply = (actor: Actor, action: Action): void => {
    const r = applyActionInPlace(s, actor, action, content, dice);
    assert.ok(r.ok, `chaos action rejected: ${r.ok ? '' : r.error} (seed ${seed}, ${players}p, ${s.phase}, ${JSON.stringify(action)})`);
    s = r.state;
    if (s.phase !== 'lobby') check(s);
  };
  for (let i = 0; i < players; i++) apply({ kind: 'system' }, { t: 'join', hero: testHero('player'), deck: testDeck('player') });
  apply({ kind: 'gm' }, { t: 'start' });

  let guard = 0;
  while (s.phase !== 'ended') {
    assert.ok(++guard < 5000, `game did not end (seed ${seed}, ${players}p, rotation ${s.rotation}, ${s.phase})`);
    const roll = chaos.int(0, 99);
    if (s.phase === 'paused') {
      sawPause = true;
      apply({ kind: 'player', seat: chaos.int(0, s.seats.length - 1) }, { t: 'back' });
      continue;
    }
    // An away seat coming back, a late joiner.
    const away = s.seats.filter((x) => x.away);
    if (!absent && away.length > 0 && chaos.int(0, 99) < 6) {
      apply({ kind: 'player', seat: away[chaos.int(0, away.length - 1)]!.seat }, { t: 'back' });
    }
    if (!absent && s.rotation <= content.balance.lateJoinUntilRotation && s.seats.length < s.config.maxSeats && chaos.int(0, 99) < 5) {
      apply({ kind: 'system' }, { t: 'join', hero: testHero('player'), deck: testDeck('player') });
      sawLateJoin = true;
    }
    if (s.phase === 'player_turn') {
      const seat = s.turnOrder[s.turnIndex]!;
      // Mostly a long run of timeouts for some seats so they go away; sometimes a normal turn.
      const batch = playerBot(s, seat, content, dice);
      if (roll < 18 || (absent && s.rotation <= 4)) {
        const prefix = chaos.int(0, Math.max(0, batch.length - 1)); // a turn cut short part-way through
        for (const a of batch.slice(0, prefix)) apply({ kind: 'player', seat }, a);
        apply({ kind: 'system' }, { t: 'timeout' });
      } else {
        assert.ok(batch.length > 0, `player bot idle (seed ${seed})`);
        for (const a of batch) apply({ kind: 'player', seat }, a);
      }
    } else if (s.phase === 'gm_turn') {
      if (roll < 18) {
        apply({ kind: 'system' }, { t: 'gmTimeout' });
      } else {
        const batch = gmBot(s, content, dice);
        assert.ok(batch.length > 0, `gm bot idle (seed ${seed})`);
        for (const a of batch) apply({ kind: 'gm' }, a);
      }
    }
  }
  assert.ok(s.winner === 'players' || s.winner === 'gm');
  return { rotations: s.rotation, sawPause, sawLateJoin };
}

test('chaos: 60 games with timeouts, away/back, late joins, gm timeouts and pauses all end and hold the invariants', () => {
  let pauses = 0;
  let lateJoins = 0;
  const counts = [2, 3, 5, 8];
  for (let i = 0; i < 60; i++) {
    const r = chaosGame(counts[i % counts.length]!, 9000 + i);
    assert.ok(r.rotations >= 1 && r.rotations <= 10);
    if (r.sawPause) pauses++;
    if (r.sawLateJoin) lateJoins++;
  }
  assert.ok(lateJoins > 0, 'the chaos never produced a late join');
  assert.ok(pauses > 0, 'the chaos never produced a pause');
});
