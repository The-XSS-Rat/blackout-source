export type Domain = 'web' | 'routing' | 'addressing' | 'wireless' | 'cloud' | 'cabling';
export type Tier = 'beginner' | 'intermediate' | 'advanced';
export type Zone = 'edge' | 'access' | 'distribution' | 'core';
export type Rarity = 'normal' | 'rare' | 'ultra';
export type Colour = Domain; // the six domains
export type Range = readonly [number, number]; // inclusive

export type Keyword =
  | { k: 'probe' } | { k: 'chain'; n: number } | { k: 'hop' } | { k: 'reclaim' } | { k: 'bypass' } // player fixes
  | { k: 'lockIn' } | { k: 'freeze' } | { k: 'redHerring' } | { k: 'lasting' }; // GM snags (lasting is print-only)

// Passive primitives: what a hero passive (and, later, gear or infrastructure) gives its owner.
export type Effect =
  | { e: 'fixPower'; n: number; domain?: Domain }
  | { e: 'dmg'; n: number; domain?: Domain }
  | { e: 'snagPower'; n: number; domain?: Domain }
  | { e: 'cost'; n: number; domain?: Domain; kind?: string }
  | { e: 'draw'; n: number }
  | { e: 'income'; n: number }
  | { e: 'handLimit'; n: number }
  | { e: 'duration'; n: number }
  | { e: 'heal'; n: number };

// Hero actives: one-shot effects.
export type Instant =
  | { e: 'boost'; n: number }
  | { e: 'giveStars'; n: number }
  | { e: 'drawNow'; n: number }
  | { e: 'scry'; n: number }
  | { e: 'fortify'; n: number }
  | { e: 'gainStars'; n: number };

// A hero is not a card: it never sits in a deck or hand and cannot be traded or discarded.
export interface HeroDef {
  id: string;
  name: string;
  side: 'player' | 'gm';
  kind: 'hero';
  colours: Domain[]; // 2 for a player hero, 3 for a GM hero
  passive: Effect[];
  active: { cost: number; text: string; instant: Instant };
  does: string;
  teaches: string;
  ref: string;
  concept: string;
  tier: 'beginner';
  rarity: 'normal';
  cost: 0;
}

interface CardBase {
  id: string;
  name: string;
  tier: Tier;
  rarity: Rarity;
  cost: number;
  keywords?: Keyword[];
  does: string;
  teaches: string;
  ref: string;
  concept: string;
}

export interface FixDef extends CardBase {
  side: 'player';
  kind: 'fix' | 'combo';
  domain: Domain;
  fixPower: Range;
  dmg: number;
  crit: number;
  why: { hit: string; miss: string };
}

export interface CheckDef extends CardBase {
  side: 'player';
  kind: 'check';
  reveals: 'snagPower' | 'gem';
}

// A utility card: a one-shot action that plays one of the instant effects a hero active has (draw, scry or give stars).
export type UtilityInstant = Extract<Instant, { e: 'drawNow' | 'scry' | 'giveStars' }>;
export interface UtilityDef extends CardBase {
  side: 'player';
  kind: 'utility';
  instant: UtilityInstant;
}

export interface PlayerResourceDef extends CardBase {
  side: 'player';
  kind: 'resource';
  gain: Range;
}

export interface SnagDef extends CardBase {
  side: 'gm';
  kind: 'snag';
  domain: Domain | 'any';
  snagPower: Range;
  duration: number;
}

export interface CounterDef extends CardBase {
  side: 'gm';
  kind: 'counter';
  fixMinus: number;
}

export interface RepairDef extends CardBase {
  side: 'gm';
  kind: 'repair';
  heal: number;
}

export interface GmResourceDef extends CardBase {
  side: 'gm';
  kind: 'resource';
  gain: number;
}

export interface GearDef extends CardBase {
  side: 'player';
  kind: 'gear';
  domain?: Domain;
  effects: Effect[];
}

export interface InfraDef extends CardBase {
  side: 'gm';
  kind: 'infrastructure';
  domain?: Domain;
  effects: Effect[];
}

// The GM's two action cards beyond counter and repair (spec 21.4): strip a queued fix's bonuses, or blind a probe.
export interface RollbackDef extends CardBase {
  side: 'gm';
  kind: 'rollback';
}

export interface BlindSpotDef extends CardBase {
  side: 'gm';
  kind: 'blindSpot';
}

export type CardDef =
  | RollbackDef
  | BlindSpotDef
  | GearDef
  | InfraDef
  | FixDef
  | CheckDef
  | UtilityDef
  | PlayerResourceDef
  | SnagDef
  | CounterDef
  | RepairDef
  | GmResourceDef;

// The colour a card belongs to: the domain of a fix, combo, snag, gear or infrastructure. 'any' or no domain
// (check, utility, resource, counter, repair) means colourless, so null.
export function colourOf(c: CardDef): Colour | null {
  if (c.kind === 'fix' || c.kind === 'combo' || c.kind === 'snag' || c.kind === 'gear' || c.kind === 'infrastructure') {
    return c.domain === undefined || c.domain === 'any' ? null : c.domain;
  }
  return null;
}

export interface Recipe {
  id: string;
  side: 'player' | 'gm';
  parts: string[];
  result: string;
}

export interface BoardAsset {
  id: string;
  zone: Zone;
  baseHp: number;
}

export interface BoardTemplate {
  id: string;
  minPlayers: number;
  maxPlayers: number;
  assets: BoardAsset[];
  links: [string, string][];
}

export interface Balance {
  playerStartStars: number;
  playerStarGrowth: number;
  playerStarMax: number;
  playerStarCap: number;
  handLimit: number;
  openingHand: number;
  drawPerTurn: number;
  quizBonusDraw: number;
  gmDraw: number;
  gmHandLimit: number;
  snagCap: number;
  hitMin: number;
  hitMax: number;
  critHitBonus: number;
  critDamageMult: number;
  matchDamageMult: number;
  offDomainSnagFactor: number;
  tradeCost: number;
  awayAfterSkips: number;
  lateJoinUntilRotation: number;
  probeFixPower: number; // +FIX on a fix against an asset that holds a probe
  scaling: Scaling;
}

export interface Scaling {
  gmBudgetAt5: number;
  gmBudgetPerPlayerBelow5: number;
  gmBudgetPerPlayerAbove5: number;
  hpPctPerPlayerBelow5: number;
  hpPctPerPlayerAbove5: number;
  byDifficulty: Record<Tier, { gmBudgetPct: number; hpPct: number }>;
}

export interface Content {
  cards: Map<string, CardDef>;
  recipes: Recipe[];
  boards: BoardTemplate[];
  assetNames: Record<Zone, Record<Domain, string[]>>;
  balance: Balance;
  heroes: Map<string, HeroDef>;
  starters: { player: Record<string, string[]>; gm: Record<string, string[]> };
}
