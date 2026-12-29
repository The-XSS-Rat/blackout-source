import type { AssetState } from './board.ts';
import type { GameEvent, NewEvent } from './events.ts';
import { deckForGame, validateDeck } from './decks.ts';
import type { BoardTemplate, Content, Range, Tier } from './types.ts';

export interface CardInstance { iid: string; defId: string }

export interface Seat {
  seat: number;
  hero: string;
  gear: CardInstance[];
  activeUsed: boolean;
  // A scry paid for but not yet ordered: how many cards from the top of the deck the player may reorder (cleared when the turn ends).
  scry?: number;
  stars: number;
  hand: CardInstance[];
  deck: CardInstance[];
  discard: CardInstance[];
  pendingStars: number;
  skips: number;
  away: boolean;
  began: boolean;
}

export interface Mod {
  src: 'counter' | 'gear' | 'hero' | 'active' | 'probe' | 'redHerring' | 'fortify';
  fixPower?: number;
  dmg?: number;
}

export interface QueuedFix {
  qid: string;
  seat: number;
  card: CardInstance;
  target: string;
  mods: Mod[];
  // Rollback: at resolution the gear, hero, active and probe mods are dropped (counters, fortify and redHerring stay).
  rolledBack?: boolean;
  // Stars paid at queue time, refunded if the target falls first (absent: the printed cost).
  paid?: number;
}

export interface Trade { id: string; from: number; to: number; give: string[]; take: string[] }

export interface GmState {
  hero: string;
  infra: CardInstance[];
  activeUsed: boolean;
  stars: number;
  hand: CardInstance[];
  pendingStars: number;
  missedTurns: number;
}

export type { GameEvent } from './events.ts';

export interface GameConfig {
  type: 'open' | 'member';
  maxSeats: number;
  difficulty: Tier;
  roundCap: number;
  gmHero: string;
  gmDeck: string[];
  gemZone?: 'access' | 'distribution' | 'core';
  // The New players guide: a fixed board, decks that are not shuffled or checked for size and colour, and a game that one person can start.
  // Only the server sets it, for tutorial games; such a game earns no points.
  tutorial?: { board: BoardTemplate };
}

export interface GameState {
  version: 2;
  config: GameConfig;
  phase: 'lobby' | 'player_turn' | 'gm_turn' | 'paused' | 'ended';
  rotation: number;
  turnOrder: number[];
  turnIndex: number;
  seats: Seat[];
  gm: GmState;
  assets: AssetState[];
  links: [string, string][];
  playersAtLastGmTurn: number;
  // Consecutive rotations that began with every seat away; two in a row pause the game (spec 3.1).
  allAwayRotations: number;
  gmDeck: CardInstance[];
  gmDiscard: CardInstance[];
  queue: QueuedFix[];
  gmQueueOrder: string[];
  trades: Trade[];
  checkKnown: Record<string, { snagPower?: Range; gem?: boolean }>;
  checkThisRotation: string[];
  // Separate counters: a shared one would let the GM infer hidden player activity from its own iids.
  nextPlayerIid: number;
  nextGmIid: number;
  nextSeq: number;
  winner: 'players' | 'gm' | null;
  events: GameEvent[];
}

export function createGame(config: GameConfig, content: Content): GameState {
  const seatsOk = Number.isInteger(config.maxSeats)
    && config.maxSeats >= 2 && config.maxSeats <= (config.type === 'open' ? 20 : 5);
  if ((config.type !== 'open' && config.type !== 'member') || !seatsOk
    || !Number.isInteger(config.roundCap) || config.roundCap < 1) throw new Error('bad_config');
  if (config.gemZone !== undefined && !['access', 'distribution', 'core'].includes(config.gemZone)) throw new Error('bad_config');
  let gmCards: { ok: true; cards: string[] } | { ok: false };
  if (config.tutorial) gmCards = config.gmDeck.every((id) => content.cards.get(id)?.side === 'gm') ? { ok: true, cards: [...config.gmDeck] } : { ok: false };
  else {
    if (validateDeck(config.gmHero, config.gmDeck, 'gm', content).length > 0) throw new Error('illegal_gm_deck');
    gmCards = deckForGame(config.gmDeck, config.difficulty, content);
  }
  if (!gmCards.ok) throw new Error('illegal_gm_deck');
  const s: GameState = {
    version: 2,
    config,
    phase: 'lobby',
    rotation: 0,
    turnOrder: [],
    turnIndex: 0,
    seats: [],
    gm: { hero: config.gmHero, infra: [], activeUsed: false, stars: 0, hand: [], pendingStars: 0, missedTurns: 0 },
    assets: [],
    links: [],
    playersAtLastGmTurn: 0,
    allAwayRotations: 0,
    gmDeck: [],
    gmDiscard: [],
    queue: [],
    gmQueueOrder: [],
    trades: [],
    checkKnown: {},
    checkThisRotation: [],
    nextPlayerIid: 1,
    nextGmIid: 1,
    nextSeq: 1,
    winner: null,
    events: [],
  };
  s.gmDeck = gmCards.cards.map((defId) => ({ iid: newIid(s, 'g'), defId }));
  return s;
}

export function newIid(s: GameState, prefix: 'p' | 'g'): string {
  return prefix === 'p' ? `p${s.nextPlayerIid++}` : `g${s.nextGmIid++}`;
}

export function pushEvent(s: GameState, out: GameEvent[], event: NewEvent): void {
  const e = { seq: s.nextSeq++, ...event } as GameEvent;
  s.events.push(e);
  out.push(e);
}

// Move to the next non-away seat in turn order, or into the GM turn after the last.
export function advance(s: GameState): void {
  for (let i = s.turnIndex + 1; i < s.turnOrder.length; i++) {
    const seat = s.seats[s.turnOrder[i]!]!;
    if (!seat.away) {
      s.turnIndex = i;
      s.phase = 'player_turn';
      return;
    }
  }
  s.turnIndex = s.turnOrder.length;
  s.phase = 'gm_turn';
}
