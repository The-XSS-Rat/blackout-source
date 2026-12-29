import type { FixDef, Balance, Domain, Range } from './types.ts';
import type { Dice } from './dice.ts';
import type { Mod } from './state.ts';
import { sumMods } from './effects.ts';

export interface SnagOnAsset {
  snagPower: Range;
  domain: Domain | 'any';
}

export interface FixInput {
  card: FixDef;
  assetDomain: Domain;
  snags: SnagOnAsset[];
  mods: Mod[];
  // The GM's passive SNAG on this asset, added to both ends of its effective SNAG range before the cap.
  snagBonus?: number;
  // Printed-keyword damage (Chain): added to the base damage like a bonus, but it is not a Mod.
  extraDmg?: number;
  // Lock-in: the asset's good match to the fix's domain is closed, so no good match multiplier.
  lockedIn?: boolean;
  balance: Balance;
}

export interface FixResult {
  rolls: { bonus: number; fixPower: number; snagPower: number; d100: number };
  crit: boolean;
  goodMatch: boolean;
  hitChance: number;
  hit: boolean;
  damage: number;
  attBonus: number; // totals of the mods applied
  dmgBonus: number;
}

const clamp = (v: number, lo: number, hi: number): number =>
  Math.min(hi, Math.max(lo, v));

// Half-up rounding for damage.
const roundHalfUp = (v: number): number => Math.floor(v + 0.5);

// Effective SNAG on an asset against a fix of the given domain.
// Off-domain snags count at offDomainSnagFactor (floored per end).
// Totals are capped at snagCap.
export function effectiveSnagRange(
  snags: SnagOnAsset[],
  fixDomain: Domain,
  b: Balance,
  bonus = 0,
): Range {
  let min = bonus;
  let max = bonus;
  for (const d of snags) {
    const onDomain = d.domain === 'any' || d.domain === fixDomain;
    const lo = onDomain ? d.snagPower[0] : Math.floor(d.snagPower[0] * b.offDomainSnagFactor);
    const hi = onDomain ? d.snagPower[1] : Math.floor(d.snagPower[1] * b.offDomainSnagFactor);
    min += lo;
    max += hi;
  }
  return [Math.min(min, b.snagCap), Math.min(max, b.snagCap)];
}

// FIX range shifted by the sum of the mods, ends floored at 0.
function attRange(input: FixInput, attBonus: number): Range {
  const lo = Math.max(0, input.card.fixPower[0] + attBonus);
  const hi = Math.max(0, input.card.fixPower[1] + attBonus);
  return [lo, hi];
}

export function resolveFix(input: FixInput, dice: Dice): FixResult {
  const { card, assetDomain, snags, balance: b } = input;
  const { fixPower: attBonus, dmg: dmgBonus } = sumMods(input.mods);
  const [fixMin, fixMax] = attRange(input, attBonus);
  const [snagMin, snagMax] = effectiveSnagRange(snags, card.domain, b, input.snagBonus ?? 0);

  // Roll order is fixed: bonus, fixPower, snagPower, d100. Always four calls.
  const bonus = dice.int(0, 9);
  const fixPower = dice.int(fixMin, fixMax);
  const snagPower = dice.int(snagMin, snagMax);
  const d100 = dice.int(1, 100);

  const crit = bonus >= card.crit;
  const goodMatch = card.domain === assetDomain && !input.lockedIn;
  const hitChance = clamp(
    fixPower - snagPower + (crit ? b.critHitBonus : 0),
    b.hitMin,
    b.hitMax,
  );
  const hit = d100 <= hitChance;
  const damage = hit
    ? Math.max(0, roundHalfUp(
        (card.dmg + dmgBonus + (input.extraDmg ?? 0)) * (crit ? b.critDamageMult : 1) * (goodMatch ? b.matchDamageMult : 1),
      ))
    : 0;

  return {
    rolls: { bonus, fixPower, snagPower, d100 },
    crit,
    goodMatch,
    hitChance,
    hit,
    damage,
    attBonus,
    dmgBonus,
  };
}

// Bracket of every outcome resolveFix can produce for this input.
export function previewFix(input: FixInput): {
  hit: Range;
  damage: Range;
} {
  const { card, assetDomain, balance: b } = input;
  const { fixPower: attBonus, dmg: dmgBonus } = sumMods(input.mods);
  const [fixMin, fixMax] = attRange(input, attBonus);
  const [snagMin, snagMax] = effectiveSnagRange(input.snags, card.domain, b, input.snagBonus ?? 0);
  const goodMatch = card.domain === assetDomain && !input.lockedIn;
  const matchMult = goodMatch ? b.matchDamageMult : 1;

  const hitLo = clamp(fixMin - snagMax, b.hitMin, b.hitMax);
  const hitHi = clamp(fixMax - snagMin + b.critHitBonus, b.hitMin, b.hitMax);

  const base = card.dmg + dmgBonus;
  const dmgLo = Math.max(0, roundHalfUp(base * matchMult));
  const dmgHi = Math.max(0, roundHalfUp(base * b.critDamageMult * matchMult));

  return {
    hit: [hitLo, hitHi],
    damage: [dmgLo, dmgHi],
  };
}
