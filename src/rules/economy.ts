import type { Balance, Tier } from './types.ts';

// GM budget: 20 stars at 5 players, a fixed step per missing or extra player, then the difficulty percentage.
// Never below 5 stars.
export function gmBudget(players: number, difficulty: Tier, b: Balance): number {
  const sc = b.scaling;
  const steps = players < 5 ? (players - 5) * sc.gmBudgetPerPlayerBelow5 : (players - 5) * sc.gmBudgetPerPlayerAbove5;
  const base = Math.round(sc.gmBudgetAt5 + steps);
  return Math.max(5, Math.round((base * sc.byDifficulty[difficulty].gmBudgetPct) / 100));
}

// Asset HP: a percentage per missing or extra player around 5 players, then the difficulty percentage.
// Never below 1.
export function scaledHp(baseHp: number, players: number, difficulty: Tier, b: Balance): number {
  const sc = b.scaling;
  const delta = players < 5 ? (players - 5) * sc.hpPctPerPlayerBelow5 : (players - 5) * sc.hpPctPerPlayerAbove5;
  return Math.max(1, Math.round((baseHp * (100 + delta) * sc.byDifficulty[difficulty].hpPct) / 10000));
}

// Lessons hand out scripted cards that must be affordable on turn 1, so they never refill below this.
export const TUTORIAL_MIN_STARS = 7;

// The stars a player refills to at the start of a turn in this round: it grows every round up to playerStarMax.
// Unspent stars do not carry over. Bonuses (gear, resource cards, gifts, refunds) come on top, up to playerStarCap.
export function turnStars(rotation: number, b: Balance, tutorial = false): number {
  const grown = Math.min(b.playerStarMax, b.playerStartStars + b.playerStarGrowth * (Math.max(1, rotation) - 1));
  return tutorial ? Math.max(TUTORIAL_MIN_STARS, grown) : grown;
}

// Stars that arrive outside a seat's own turn wait for its next turn, because the refill would wipe them.
export function addPendingStars(seat: { pendingStars: number }, n: number, b: Balance): void {
  seat.pendingStars = Math.min(b.playerStarCap, seat.pendingStars + n);
}
