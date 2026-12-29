// Balance simulator: bots play whole games on seeded dice (spec 19.4 scenarios).
import { applyAction, applyActionInPlace } from '../src/rules/actions.ts';
import type { Action, Actor } from '../src/rules/actions.ts';
import { seededDice } from '../src/rules/dice.ts';
import { deckForGame, DECK_MAX, MAX_COPIES, MAX_RARES, MAX_ULTRAS, validateDeck } from '../src/rules/decks.ts';
import { createGame } from '../src/rules/state.ts';
import type { GameState } from '../src/rules/state.ts';
import { colourOf } from '../src/rules/types.ts';
import type { Content, Rarity, Tier } from '../src/rules/types.ts';
import type { GameEvent } from '../src/rules/events.ts';
import { gmBot, playerBot, tradeOffer, tradeResponses } from './bots.ts';
import { randomGmAction, randomPlayerAction } from './randomBot.ts';

export interface GameResult { winner: 'players' | 'gm'; rotations: number }
// starter: starter decks both sides; full: best decks both sides; mixed: starter players vs best GM.
export type Scenario = 'starter' | 'full' | 'mixed';
// Which brain plays a side: the heuristic bot or the uniform random baseline (bot-strength check).
export type Brain = 'heuristic' | 'random';

const RARITY_RANK: Record<Rarity, number> = { normal: 0, rare: 1, ultra: 2 };
const TIER_RANK: Record<Tier, number> = { beginner: 0, intermediate: 1, advanced: 2 };
const EVENT_WINDOW = 100;
export const MAX_ACTIONS_PER_ROTATION = 2000;

type Def = Content['cards'] extends Map<string, infer D> ? D : never;

const avg = (r: readonly [number, number]): number => (r[0] + r[1]) / 2;
// Higher rarity first, then the given strength (higher first), then id for a stable order.
function ranked(cards: Def[], strength: (c: Def) => number): Def[] {
  return [...cards].sort((a, b) => RARITY_RANK[b.rarity] - RARITY_RANK[a.rarity]
    || strength(b) - strength(a) || a.id.localeCompare(b.id));
}

// Up to n ids, three copies of a card at most, taken round-robin across the groups so each
// group is represented (a group is a list already ranked best first).
function takeAcross(groups: Def[][], n: number, deck: string[], content: Content): void {
  const copies = new Map<string, number>();
  const held: Record<Rarity, number> = { normal: 0, rare: 0, ultra: 0 };
  for (const id of deck) {
    copies.set(id, (copies.get(id) ?? 0) + 1);
    held[content.cards.get(id)!.rarity]++;
  }
  const room = (c: Def): boolean => (c.rarity === 'rare' ? held.rare < MAX_RARES : c.rarity === 'ultra' ? held.ultra < MAX_ULTRAS : true);
  const start = deck.length;
  let progressed = true;
  while (deck.length - start < n && progressed) {
    progressed = false;
    for (const g of groups) {
      if (deck.length - start >= n) break;
      const c = g.find((x) => (copies.get(x.id) ?? 0) < MAX_COPIES && room(x));
      if (!c) continue;
      deck.push(c.id);
      copies.set(c.id, (copies.get(c.id) ?? 0) + 1);
      held[c.rarity]++;
      progressed = true;
    }
  }
}

// The heroes of a side, in content order.
export const heroIds = (side: 'player' | 'gm', content: Content): string[] =>
  [...content.heroes.values()].filter((h) => h.side === side).map((h) => h.id);

// A legal deck of the strongest cards the difficulty allows, filled by slot so it can play:
// player = 4 check (both kinds), 2 resource, the rest fixes; GM = 4 counters, 4 repairs,
// 2 resource, the rest snags with every domain covered. Within a kind: highest rarity
// first, then strength. Three copies at most, never a recipe result.
export function bestDeck(side: 'player' | 'gm', difficulty: Tier, content: Content, hero: string = heroIds(side, content)[0]!): string[] {
  const results = new Set(content.recipes.map((r) => r.result));
  const colours = content.heroes.get(hero)?.colours ?? [];
  const pool = [...content.cards.values()]
    .filter((c) => c.side === side && !results.has(c.id) && TIER_RANK[c.tier] <= TIER_RANK[difficulty]
      && (colourOf(c) === null || colours.includes(colourOf(c)!)));
  const kind = (k: string): Def[] => pool.filter((c) => c.kind === k);
  const deck: string[] = [];
  if (side === 'player') {
    const check = kind('check');
    const byReveal = (r: string): Def[] => ranked(check.filter((c) => c.kind === 'check' && c.reveals === r), () => 0);
    takeAcross([byReveal('gem'), byReveal('snagPower')], 4, deck, content);
    takeAcross(ranked(kind('resource'), (c) => (c.kind === 'resource' && typeof c.gain !== 'number' ? avg(c.gain) : 0)).map((c) => [c]), 2, deck, content);
    const fixes = ranked(kind('fix'), (c) => (c.kind === 'fix' ? c.dmg * avg(c.fixPower) : 0));
    takeAcross(fixes.map((c) => [c]), DECK_MAX - deck.length, deck, content);
  } else {
    takeAcross(ranked(kind('counter'), (c) => (c.kind === 'counter' ? c.fixMinus : 0)).map((c) => [c]), 4, deck, content);
    takeAcross(ranked(kind('repair'), (c) => (c.kind === 'repair' ? c.heal : 0)).map((c) => [c]), 4, deck, content);
    takeAcross(ranked(kind('resource'), (c) => (c.kind === 'resource' && typeof c.gain === 'number' ? c.gain : 0)).map((c) => [c]), 2, deck, content);
    const defs = ranked(kind('snag'), (c) => (c.kind === 'snag' ? c.snagPower[1] : 0));
    const domains = [...new Set(defs.flatMap((c) => (c.kind === 'snag' ? [c.domain] : [])))];
    const perDomain = domains.map((dom) => defs.filter((c) => c.kind === 'snag' && c.domain === dom));
    takeAcross(perDomain.map((g) => g.slice(0, 1)), perDomain.length, deck, content);
    takeAcross(defs.map((c) => [c]), DECK_MAX - deck.length, deck, content);
  }
  if (validateDeck(hero, deck, side, content).length > 0 || !deckForGame(deck, difficulty, content).ok) {
    throw new Error(`no legal ${side} deck for ${difficulty}`);
  }
  return deck;
}

export function runGame(
  content: Content,
  opts: {
    players: number; difficulty: Tier; seed: number; scenario: Scenario; check?: (s: GameState) => void;
    /** Hero per seat (cycled when shorter than the table); default: the starter heroes round-robin. */
    heroes?: string[]; gmHero?: string; playerBrain?: Brain; gmBrain?: Brain;
    /** Called with the raw events of every accepted action. */
    onEvents?: (events: GameEvent[]) => void;
  },
): GameResult {
  const { players, difficulty, seed, scenario, check, onEvents } = opts;
  const playerBrain = opts.playerBrain ?? 'heuristic';
  const gmBrain = opts.gmBrain ?? 'heuristic';
  const dice = seededDice(seed);
  // Seats take the starter heroes round-robin; the GM takes the first GM hero.
  const gmHero = opts.gmHero ?? heroIds('gm', content)[0]!;
  const playerHeroes = opts.heroes && opts.heroes.length > 0 ? opts.heroes : heroIds('player', content);
  const gmDeck = scenario === 'starter' ? [...content.starters.gm[gmHero]!] : bestDeck('gm', difficulty, content, gmHero);
  const playerDeck = (hero: string): string[] =>
    (scenario === 'full' ? bestDeck('player', difficulty, content, hero) : [...content.starters.player[hero]!]);

  let s = createGame({ type: 'open', maxSeats: Math.max(players, 2), difficulty, roundCap: 10, gmHero, gmDeck }, content);
  let rotationActions = 0;
  let lastRotation = 0;
  const apply = (actor: Actor, action: Action): void => {
    const r = applyActionInPlace(s, actor, action, content, dice);
    if (!r.ok) {
      throw new Error(`bot action rejected: ${r.error} (seed ${seed}, ${players}p ${difficulty} ${scenario}, rotation ${s.rotation}, ${JSON.stringify(action)})`);
    }
    s = r.state;
    onEvents?.(r.events);
    // The event log grows without bound and views are built from it, so keep a window.
    // The engine never reads old events and the bots only look at the current turn.
    if (s.events.length > EVENT_WINDOW * 2) s.events = s.events.slice(-EVENT_WINDOW);
    if (s.rotation !== lastRotation) { lastRotation = s.rotation; rotationActions = 0; }
    if (++rotationActions > MAX_ACTIONS_PER_ROTATION) {
      throw new Error(`stalled: more than ${MAX_ACTIONS_PER_ROTATION} actions in rotation ${s.rotation} (seed ${seed})`);
    }
    if (s.phase !== 'lobby') check?.(s);
  };
  const answerTrades = (): void => {
    for (const t of [...s.trades]) {
      for (const a of tradeResponses(s, t.to, content)) apply({ kind: 'player', seat: t.to }, a);
    }
  };

  for (let i = 0; i < players; i++) {
    const hero = playerHeroes[i % playerHeroes.length]!;
    apply({ kind: 'system' }, { t: 'join', hero, deck: playerDeck(hero) });
  }
  apply({ kind: 'gm' }, { t: 'start' });

  let offeredFor = -1; // seat that already made its once-per-turn trade offer, keyed by rotation and seat
  while (s.phase !== 'ended') {
    if (s.phase === 'player_turn') {
      const seat = s.turnOrder[s.turnIndex]!;
      if (playerBrain === 'random') {
        const a = randomPlayerAction(s, seat, content, dice, (x) => applyAction(s, { kind: 'player', seat }, x, content, dice).ok);
        apply({ kind: 'player', seat }, a);
        continue;
      }
      const batch = playerBot(s, seat, content, dice);
      if (batch.length === 0) throw new Error(`player bot idle (seed ${seed}, seat ${seat})`);
      for (const a of batch) apply({ kind: 'player', seat }, a);
      const key = s.rotation * 1000 + seat;
      if (batch[0]!.t === 'beginTurn' && offeredFor !== key) {
        offeredFor = key;
        for (const a of tradeOffer(s, seat, content)) apply({ kind: 'player', seat }, a);
        answerTrades();
      }
    } else {
      if (gmBrain === 'random') {
        apply({ kind: 'gm' }, randomGmAction(s, content, dice, (x) => applyAction(s, { kind: 'gm' }, x, content, dice).ok));
        continue;
      }
      const batch = gmBot(s, content, dice);
      if (batch.length === 0) throw new Error(`gm bot idle (seed ${seed})`);
      for (const a of batch) apply({ kind: 'gm' }, a);
    }
  }
  if (s.winner === null) throw new Error(`game ended without a winner (seed ${seed})`);
  return { winner: s.winner, rotations: s.rotation };
}

export function runCell(
  content: Content, players: number, difficulty: Tier, scenario: Scenario, games: number, seed: number,
  brains: { playerBrain?: Brain; gmBrain?: Brain } = {},
): { winRate: number; avgRotations: number } {
  let wins = 0;
  let rotations = 0;
  for (let i = 0; i < games; i++) {
    const r = runGame(content, { players, difficulty, seed: seed + i, scenario, ...brains });
    if (r.winner === 'players') wins++;
    rotations += r.rotations;
  }
  return { winRate: wins / games, avgRotations: rotations / games };
}

// Bot strength (Plan 1b task 12): heuristic players against a random GM, and the heuristic GM against
// random players (5 players, intermediate, starter decks). `gm` is the GM's win rate. Both should be >= 0.70.
export const STRENGTH_MIN = 0.7;
export function botStrength(content: Content, games: number, seed: number): { players: number; gm: number } {
  const players = runCell(content, 5, 'intermediate', 'starter', games, seed, { gmBrain: 'random' }).winRate;
  const gm = 1 - runCell(content, 5, 'intermediate', 'starter', games, seed, { playerBrain: 'random' }).winRate;
  return { players, gm };
}
