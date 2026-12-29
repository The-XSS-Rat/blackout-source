import type { Dice } from '../src/rules/dice.ts';
import type { Balance, Content } from '../src/rules/types.ts';
import { loadContent } from '../src/content/load.ts';

// Returns the scripted values in order. Throws if the script runs out or a
// value falls outside the requested [min, max] range.
export function scriptedDice(values: number[]): Dice {
  let i = 0;
  return {
    int(min: number, max: number): number {
      if (i >= values.length) throw new Error('dice script exhausted');
      const v = values[i++]!;
      if (!Number.isInteger(v) || v < min || v > max) {
        throw new Error(`scripted value ${v} outside [${min}, ${max}]`);
      }
      return v;
    },
  };
}

export function testContent(): Content {
  // Rules tests run on the spec's literal balance, so tuning content/balance.yaml cannot break them.
  const c = loadContent('content');
  c.balance = testBalance();
  // Rules tests keep the flat 20 stars and full HP at small tables; the scaling table is tested in economy.test.ts.
  const sc = c.balance.scaling;
  sc.gmBudgetPerPlayerBelow5 = 0;
  sc.hpPctPerPlayerBelow5 = 0;
  for (const t of ['beginner', 'intermediate', 'advanced'] as const) sc.byDifficulty[t] = { gmBudgetPct: 100, hpPct: 100 };
  // Same for asset HP: tests keep the spec's base values per zone, not the tuned numbers in boards.yaml.
  const baseHp = { edge: 40, access: 50, distribution: 60, core: 80 } as const;
  for (const t of c.boards) for (const a of t.assets) a.baseHp = baseHp[a.zone];
  return c;
}

// The spec's starting values as a literal, so formula tests cannot be broken by
// balance tuning in content/balance.yaml.
export function testBalance(): Balance {
  return {
    playerStartStars: 4,
    playerStarGrowth: 1,
    playerStarMax: 8,
    playerStarCap: 10,
    handLimit: 7,
    openingHand: 3,
    drawPerTurn: 3,
    quizBonusDraw: 1,
    gmDraw: 5,
    gmHandLimit: 10,
    snagCap: 80,
    hitMin: 5,
    hitMax: 95,
    critHitBonus: 50,
    critDamageMult: 2,
    matchDamageMult: 1.25,
    offDomainSnagFactor: 0.5,
    tradeCost: 1,
    awayAfterSkips: 3,
    lateJoinUntilRotation: 3,
    probeFixPower: 10,
    scaling: {
      gmBudgetAt5: 20,
      gmBudgetPerPlayerBelow5: 4,
      gmBudgetPerPlayerAbove5: 3,
      hpPctPerPlayerBelow5: 12,
      hpPctPerPlayerAbove5: 15,
      byDifficulty: {
        beginner: { gmBudgetPct: 120, hpPct: 115 },
        intermediate: { gmBudgetPct: 100, hpPct: 100 },
        advanced: { gmBudgetPct: 90, hpPct: 90 },
      },
    },
  };
}

// The n-th hero of a side (wraps around), as a hero id.
export function testHero(side: 'player' | 'gm', n = 0): string {
  const ids = [...testContent().heroes.values()].filter((h) => h.side === side).map((h) => h.id);
  return ids[n % ids.length]!;
}

// The starter deck of a hero (default: the side's first hero), as card ids.
export function testDeck(side: 'player' | 'gm', hero: string = testHero(side)): string[] {
  return [...testContent().starters[side][hero]!];
}
