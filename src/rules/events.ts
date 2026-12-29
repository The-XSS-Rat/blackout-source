// The typed event catalogue. Every event the engine emits is one member of GameEvent.
// Names are past tense and unique. Each event splits its payload into parts by audience:
// `all` (everyone, including the GM), `players` (players only) and `gm` (GM only, plus the end reveal).
// Views filter by part, never by name (spec §8); a field belongs in `all` only if the GM may see it.
import type { Range } from './types.ts';
import type { Mod } from './state.ts';

export interface FixRolls { bonus: number; fixPower: number; snagPower: number; d100: number }

export const EVENT_TYPES = [
  'joined', 'left', 'started', 'turnBegan', 'combined', 'fixQueued', 'gearEquipped', 'probePlaced', 'infraInstalled', 'heroActiveUsed', 'gmHeroActiveUsed', 'checkUsed', 'utilityUsed', 'resourceUsed', 'released',
  'turnEnded', 'turnTimedOut', 'seatBack', 'tradeProposed', 'tradeAccepted', 'tradeRefused', 'tradeWithdrawn',
  'gmTurnBegan', 'snagPlaced', 'redHerringRevealed', 'fixCountered', 'fixRolledBack', 'fixFrozen', 'blindSpotUsed', 'assetRepaired', 'gmResourceUsed', 'gmCombined',
  'gmReleased', 'gmTurnEnded', 'gmTimedOut', 'fixResolved', 'fixCancelled', 'paused', 'resumed', 'gameEnded',
] as const;

export type EventType = (typeof EVENT_TYPES)[number];

// One event member: its type plus the parts it carries; the parts it does not carry are absent.
type Parts = { all?: object; players?: object; gm?: object };
type Ev<T extends string, P extends Parts> =
  { type: T } & P & { [K in Exclude<keyof Parts, keyof P>]?: undefined };

export type GameEvent = { seq: number } & (
  | Ev<'joined', { all: { seat: number }; players: { hero: string }}>
  | Ev<'left', { all: { seat: number }}>
  | Ev<'started', { all: { players: number }}>
  | Ev<'turnBegan', { all: { seat: number }; players: { drew: number }}>
  | Ev<'combined', { players: { seat: number; recipe: string; result: string }}>
  | Ev<'fixQueued', { players: { seat: number; card: string; target: string; qid: string }}>
  | Ev<'gearEquipped', { players: { seat: number; card: string }}>
  // Players only: the GM never learns where a probe sits.
  | Ev<'probePlaced', { players: { seat: number; target: string }}>
  | Ev<'infraInstalled', { all: { card: string }}>
  // Players only: the GM never learns a player hero or that an active was used. No card order and no drawn cards are named.
  | Ev<'heroActiveUsed', { players: { seat: number; hero: string; instant: string; n: number; qid?: string; to?: number }}>
  | Ev<'gmHeroActiveUsed', { all: { hero: string; asset?: string }}>
  | Ev<'checkUsed', { players: { seat: number; target: string; result: { snagPower?: Range; gem?: boolean } }}>
  // Players only, like the hero active: the drawn and looked-at cards are never named.
  | Ev<'utilityUsed', { players: { seat: number; card: string; instant: string; n: number; to?: number }}>
  | Ev<'resourceUsed', { players: { seat: number; card: string }}>
  | Ev<'released', { players: { seat: number; count: number }}>
  | Ev<'turnEnded', { all: { seat: number }}>
  | Ev<'turnTimedOut', { all: { seat: number; away: boolean }}>
  | Ev<'seatBack', { all: { seat: number }}>
  | Ev<'tradeProposed', { players: { tradeId: string; from: number; to: number; give: string[]; take: string[] }}>
  | Ev<'tradeAccepted', { players: { tradeId: string; from: number; to: number; give: string[]; take: string[] }}>
  | Ev<'tradeRefused', { players: { tradeId: string; from: number; to: number }}>
  | Ev<'tradeWithdrawn', { players: { tradeId: string; from: number; to: number }}>
  | Ev<'gmTurnBegan', { all: { rotation: number }}>
  // The card is split by audience: a Red Herring snag shows players 'hidden' until the resolution after it has finished.
  | Ev<'snagPlaced', { all: { target: string }; players: { card: string }; gm: { card: string }}>
  | Ev<'redHerringRevealed', { players: { target: string; card: string }}>
  | Ev<'fixCountered', { all: { qid: string; card: string }}>
  | Ev<'fixRolledBack', { all: { qid: string }}>
  // Players see the fix that was frozen (it is cancelled, with no refund); the seat is players-only.
  | Ev<'fixFrozen', { all: { qid: string; card: string }; players: { seat: number }}>
  // The GM alone learns whether a probe was there; everyone sees where the Blind Spot looked.
  | Ev<'blindSpotUsed', { all: { target: string }; gm: { found: boolean }}>
  | Ev<'assetRepaired', { all: { target: string; card: string }}>
  | Ev<'gmResourceUsed', { all: { card: string }}>
  | Ev<'gmCombined', { all: { recipe: string; result: string }}>
  | Ev<'gmReleased', { all: { count: number }}>
  | Ev<'gmTurnEnded', { all: { rotation: number }}>
  | Ev<'gmTimedOut', { all: { missed: number }}>
  | Ev<'fixResolved', {
    all: {
      target: string; card: string; rolls: FixRolls; crit: boolean; goodMatch: boolean;
      hitChance: number; hit: boolean; damage: number; why: string;
      // One total of every mod, whatever its source (gear, hero, active, probe, redHerring, counter): the rolled FIX always fits it, and it names no source.
      bonus: { fixPower: number; dmg: number };
    };
    players: { seat: number; qid: string; mods: Mod[]; fired: string[]; rolledBack: boolean };
  }>
  | Ev<'fixCancelled', { all: { target: string; card: string }; players: { seat: number; qid: string }}>
  | Ev<'paused', { all: Record<string, never>}>
  | Ev<'resumed', { all: Record<string, never>}>
  | Ev<'gameEnded', { all: { winner: 'players' | 'gm' | null; reason?: 'cards_changed' }}>
);

// A distributive Omit, so the union survives removing seq.
type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;
export type NewEvent = DistributiveOmit<GameEvent, 'seq'>;
