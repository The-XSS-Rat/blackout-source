import type {
  Balance,
  BoardTemplate,
  CardDef,
  Content,
  HeroDef,
  Recipe,
  Tier,
} from '../rules/types.ts';
import { deckForGame, validateDeck } from '../rules/decks.ts';
import { checkEffectCard, checkHero, instantProblem, UTILITY_INSTANTS } from './schema-heroes.ts';
import { checkAssetNames, checkBoard } from './schema-boards.ts';
import { checkKeywords } from './schema-keywords.ts';
import { DOMAINS, idOf, isInt, isObj, nonEmpty, REF_RE } from './schema-util.ts';
import type { Obj } from './schema-util.ts';

export interface RawContent {
  cards: unknown[];
  heroes: unknown[];
  recipes: unknown[];
  boards: unknown[];
  assetNames: unknown;
  balance: unknown;
  starters: unknown;
}

export type ValidationResult = { ok: true; content: Content } | { ok: false; errors: string[] };

const TIERS = ['beginner', 'intermediate', 'advanced'];
const RARITIES = ['normal', 'rare', 'ultra'];
const RARITY_STEP: Record<string, number> = { normal: 0, rare: 1, ultra: 2 };

const BALANCE_KEYS: (keyof Balance)[] = [
  'playerStartStars', 'playerStarGrowth', 'playerStarMax', 'playerStarCap', 'handLimit', 'openingHand',
  'drawPerTurn', 'quizBonusDraw', 'gmDraw',
  'gmHandLimit', 'snagCap', 'hitMin', 'hitMax', 'critHitBonus',
  'critDamageMult', 'matchDamageMult', 'offDomainSnagFactor', 'tradeCost', 'awayAfterSkips',
  'lateJoinUntilRotation', 'probeFixPower',
];

// The only balance values that may be fractions; everything else feeds dice and must be whole.
const DECIMAL_BALANCE_KEYS: (keyof Balance)[] = ['matchDamageMult', 'critDamageMult', 'offDomainSnagFactor'];

const isNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);

// Checks a [min, max] pair of numbers; returns an error text or null.
function rangeProblem(v: unknown, lo: number, hi: number): string | null {
  if (!Array.isArray(v) || v.length !== 2 || !isInt(v[0]) || !isInt(v[1])) {
    return 'must be a [min, max] pair of integers';
  }
  if (v[0] > v[1]) return `has min ${v[0]} greater than max ${v[1]}`;
  if (v[0] < lo || v[1] > hi) return `must stay within ${lo}-${hi}`;
  return null;
}

const SCALING_INTS = ['gmBudgetAt5', 'gmBudgetPerPlayerBelow5', 'gmBudgetPerPlayerAbove5', 'hpPctPerPlayerBelow5', 'hpPctPerPlayerAbove5'];

// The scaling table: whole numbers, GM budget at 5 players between 5 and 60, intermediate pinned at 100/100.
function checkScaling(raw: unknown, errors: string[]): void {
  if (!isObj(raw)) { errors.push('balance scaling must be an object'); return; }
  for (const k of SCALING_INTS) if (!isInt(raw[k])) errors.push(`balance scaling ${k}: must be an integer`);
  if (isInt(raw.gmBudgetAt5) && (raw.gmBudgetAt5 < 5 || raw.gmBudgetAt5 > 60)) errors.push('balance scaling gmBudgetAt5: must be between 5 and 60');
  if (!isObj(raw.byDifficulty)) { errors.push('balance scaling byDifficulty must be an object'); return; }
  for (const t of TIERS) {
    const d = raw.byDifficulty[t];
    if (!isObj(d) || !isInt(d.gmBudgetPct) || !isInt(d.hpPct) || d.gmBudgetPct <= 0 || d.hpPct <= 0) {
      errors.push(`balance scaling byDifficulty ${t}: needs positive integer gmBudgetPct and hpPct`);
    } else if (t === 'intermediate' && (d.gmBudgetPct !== 100 || d.hpPct !== 100)) {
      errors.push('balance scaling byDifficulty intermediate: must be 100/100 (pinned)');
    }
  }
}

export function checkCard(raw: unknown, index: number, errors: string[]): CardDef | null {
  const id = idOf(raw, `cards[${index}]`);
  const err = (m: string) => errors.push(`card ${id}: ${m}`);
  if (!isObj(raw)) {
    err('must be an object');
    return null;
  }
  const before = errors.length;
  if (!nonEmpty(raw.id)) err('id must be a non-empty string');
  if (!nonEmpty(raw.name)) err('name must be a non-empty string');
  if (raw.side !== 'player' && raw.side !== 'gm') err("side must be 'player' or 'gm'");
  if (!TIERS.includes(raw.tier as string)) err(`tier must be one of ${TIERS.join(', ')}`);
  if (!RARITIES.includes(raw.rarity as string)) err(`rarity must be one of ${RARITIES.join(', ')}`);
  if (!isInt(raw.cost) || (raw.cost as number) < 0) err('cost must be an integer >= 0');
  if ('copies' in raw) err('copies is no longer a card field (decks allow three copies of any card)');
  for (const k of ['does', 'teaches', 'ref', 'concept'] as const) {
    if (!nonEmpty(raw[k])) err(`${k} must be a non-empty string`);
  }
  if (nonEmpty(raw.ref) && !REF_RE.test(raw.ref)) {
    err(`ref '${raw.ref}' is not a known networking standard (RFC, IEEE, ITU, TIA, ISO, IEC, MEF, W3C or 3GPP)`);
  }
  const kind = raw.kind;
  const side = raw.side;
  const sideKinds: Record<string, string[]> = {
    player: ['fix', 'combo', 'check', 'utility', 'resource', 'gear'],
    gm: ['snag', 'counter', 'repair', 'resource', 'infrastructure', 'rollback', 'blindSpot'],
  };
  if (typeof side === 'string' && Object.hasOwn(sideKinds, side) && !sideKinds[side]!.includes(kind as string)) {
    err(`kind '${String(kind)}' is not valid for side '${side}'`);
  }
  if (kind === 'fix' || kind === 'combo') {
    if (!DOMAINS.includes(raw.domain as string)) err(`domain must be one of ${DOMAINS.join(', ')}`);
    const p = rangeProblem(raw.fixPower, 0, 100);
    if (p) err(`fixPower ${p}`);
    if (!isInt(raw.dmg) || (raw.dmg as number) <= 0) err('dmg must be an integer > 0');
    if (!isInt(raw.crit) || (raw.crit as number) < 0 || (raw.crit as number) > 9) {
      err('crit must be an integer 0-9');
    }
    const why = raw.why;
    if (!isObj(why) || !nonEmpty(why.hit) || !nonEmpty(why.miss)) {
      err('why.hit and why.miss must be non-empty strings');
    }
  } else if (kind === 'gear' || kind === 'infrastructure') {
    checkEffectCard(raw, err);
  } else if (kind === 'check') {
    if (raw.reveals !== 'snagPower' && raw.reveals !== 'gem') err("reveals must be 'snagPower' or 'gem'");
  } else if (kind === 'utility') {
    const p = instantProblem(raw.instant);
    if (p) err(`instant ${p}`);
    else if (!UTILITY_INSTANTS.includes((raw.instant as Obj).e as string)) err(`instant '${String((raw.instant as Obj).e)}' is not for a utility card`);
  } else if (kind === 'snag') {
    if (raw.domain !== 'any' && !DOMAINS.includes(raw.domain as string)) {
      err(`domain must be 'any' or one of ${DOMAINS.join(', ')}`);
    }
    const p = rangeProblem(raw.snagPower, 0, 100);
    if (p) err(`def ${p}`);
    if (!isInt(raw.duration) || (raw.duration as number) < 1) err('duration must be an integer >= 1');
  } else if (kind === 'counter') {
    if (!isInt(raw.fixMinus) || (raw.fixMinus as number) <= 0) err('fixMinus must be an integer > 0');
  } else if (kind === 'rollback' || kind === 'blindSpot') {
    // Action cards with no numbers of their own: the engine gives them their effect.
  } else if (kind === 'repair') {
    if (!isInt(raw.heal) || (raw.heal as number) <= 0) err('heal must be an integer > 0');
  } else if (kind === 'resource') {
    if (side === 'player') {
      const p = rangeProblem(raw.gain, 0, Infinity);
      if (p) err(`gain ${p}`);
    } else if (!isInt(raw.gain) || (raw.gain as number) <= 0) {
      err('gain must be an integer > 0');
    }
  } else {
    err(`unknown kind '${String(kind)}'`);
  }
  if ('keywords' in raw && raw.keywords !== undefined) checkKeywords(raw, err);
  // Lock-in closes the good match of one domain, so the snag must have one.
  if (kind === 'snag' && raw.domain === 'any' && Array.isArray(raw.keywords) && raw.keywords.some((k) => isObj(k) && k.k === 'lockIn')) err("keyword 'lockIn' needs a snag with a domain, not 'any'");
  return errors.length === before ? (raw as unknown as CardDef) : null;
}

// Rarity power cap: per tier and kind, a rare (k = 1) or ultra (k = 2) card may add at most
// 10k FIX/SNAG and 25k% damage over that group's best normal card.
// Recipe results are exempt.
function checkRarityCaps(cards: Map<string, CardDef>, results: Set<string>, errors: string[]): void {
  const groups = new Map<string, CardDef[]>();
  for (const c of cards.values()) {
    if (results.has(c.id) || !(c.kind === 'fix' || c.kind === 'combo' || c.kind === 'snag')) continue;
    const key = `${c.tier}/${c.kind}`;
    groups.set(key, [...(groups.get(key) ?? []), c]);
  }
  for (const [key, group] of groups) {
    const commons = group.filter((c) => c.rarity === 'normal');
    if (commons.length === 0) {
      if (group.length > 0) errors.push(`rarity: ${key.split('/')[0]} ${key.split('/')[1]} cards have no normal card to set the baseline`);
      continue;
    }
    const power = (c: CardDef): number => (c.kind === 'snag' ? c.snagPower[1] : c.kind === 'fix' || c.kind === 'combo' ? c.fixPower[1] : 0);
    const dmg = (c: CardDef): number => (c.kind === 'fix' || c.kind === 'combo' ? c.dmg : 0);
    const basePower = Math.max(...commons.map(power));
    const baseDmg = Math.max(...commons.map(dmg));
    for (const c of group) {
      const k = RARITY_STEP[c.rarity] ?? 0;
      if (power(c) > basePower + 10 * k) {
        errors.push(`card ${c.id}: ${c.rarity} rarity allows at most ${basePower + 10 * k} ${c.kind === 'snag' ? 'SNAG' : 'FIX'} (normal baseline ${basePower}), has ${power(c)}`);
      }
      if (dmg(c) > baseDmg * (1 + 0.25 * k) + 1e-9) {
        errors.push(`card ${c.id}: ${c.rarity} rarity allows at most ${baseDmg * (1 + 0.25 * k)} dmg (normal baseline ${baseDmg}), has ${dmg(c)}`);
      }
    }
  }
}

// Combo cards exist only as recipe results: each must be built by exactly one recipe, and a
// player recipe must produce a combo.
function checkComboRecipes(cards: Map<string, CardDef>, recipes: Recipe[], errors: string[]): void {
  const built = new Map<string, number>();
  for (const r of recipes) built.set(r.result, (built.get(r.result) ?? 0) + 1);
  for (const c of cards.values()) {
    if (c.kind !== 'combo') continue;
    const n = built.get(c.id) ?? 0;
    if (n !== 1) errors.push(`card ${c.id}: kind combo must be the result of exactly one recipe, found ${n}`);
  }
  for (const r of recipes) {
    const res = cards.get(r.result);
    if (r.side === 'player' && res && res.kind !== 'combo') {
      errors.push(`recipe ${r.id}: player recipe result '${r.result}' must have kind combo, has '${res.kind}'`);
    }
  }
}

function checkRecipe(
  raw: unknown,
  index: number,
  cards: Map<string, CardDef>,
  errors: string[],
): Recipe | null {
  const id = idOf(raw, `recipes[${index}]`);
  const err = (m: string) => errors.push(`recipe ${id}: ${m}`);
  if (!isObj(raw)) {
    err('must be an object');
    return null;
  }
  const before = errors.length;
  if (!nonEmpty(raw.id)) err('id must be a non-empty string');
  if (raw.side !== 'player' && raw.side !== 'gm') err("side must be 'player' or 'gm'");
  if (!Array.isArray(raw.parts) || raw.parts.length < 2 || !raw.parts.every(nonEmpty)) {
    err('parts must be a list of at least two card ids');
    return null;
  }
  if (!nonEmpty(raw.result)) {
    err('result must be a card id');
    return null;
  }
  let partsCost = 0;
  for (const p of raw.parts as string[]) {
    const c = cards.get(p);
    if (!c) err(`unknown part '${p}'`);
    else {
      if (c.side !== raw.side) err(`part '${p}' is on side '${c.side}', not '${String(raw.side)}'`);
      partsCost += c.cost;
    }
  }
  const res = cards.get(raw.result);
  if (!res) err(`unknown result '${raw.result}'`);
  else {
    if (res.side !== raw.side) err(`result '${raw.result}' is on side '${res.side}', not '${String(raw.side)}'`);
    if (errors.length === before && res.cost >= partsCost) {
      err(`result cost ${res.cost} must be less than the parts' total ${partsCost}`);
    }
  }
  return errors.length === before ? (raw as unknown as Recipe) : null;
}

// starters: { player: { <heroId>: [cardId...] }, gm: { ... } }. Deck legality is checked later,
// once the content exists.
function checkStarters(raw: unknown, heroes: Map<string, HeroDef>, errors: string[]): Content['starters'] | null {
  if (!isObj(raw)) {
    errors.push('starters must be an object with player and gm maps of hero id to card list');
    return null;
  }
  let ok = true;
  for (const side of ['player', 'gm'] as const) {
    const v = raw[side];
    if (!isObj(v)) {
      errors.push(`starters.${side}: must be a map of hero id to a list of card ids`);
      ok = false;
      continue;
    }
    for (const [hid, list] of Object.entries(v)) {
      if (!Array.isArray(list) || !list.every(nonEmpty)) {
        errors.push(`starters.${side}.${hid}: must be a list of card ids`);
        ok = false;
      } else if (heroes.get(hid)?.side !== side) {
        errors.push(`starters.${side}.${hid}: no ${side} hero with that id`);
        ok = false;
      }
    }
    for (const h of heroes.values()) {
      if (h.side === side && !(h.id in v)) {
        errors.push(`starters.${side}: hero '${h.id}' has no starter deck`);
        ok = false;
      }
    }
  }
  return ok ? (raw as unknown as Content['starters']) : null;
}

export function validateContent(raw: RawContent): ValidationResult {
  const errors: string[] = [];

  const cards = new Map<string, CardDef>();
  const seen = new Set<string>();
  (Array.isArray(raw.cards) ? raw.cards : (errors.push('cards must be a list'), [])).forEach((c, i) => {
    const id = idOf(c, '');
    if (id && seen.has(id)) errors.push(`card ${id}: duplicate id`);
    if (id) seen.add(id);
    const ok = checkCard(c, i, errors);
    if (ok && !cards.has(ok.id)) cards.set(ok.id, ok);
  });

  const heroes = new Map<string, HeroDef>();
  (Array.isArray(raw.heroes) ? raw.heroes : (errors.push('heroes must be a list'), [])).forEach((h, i) => {
    const id = idOf(h, '');
    if (id && (heroes.has(id) || cards.has(id))) errors.push(`hero ${id}: duplicate id`);
    const ok = checkHero(h, i, errors);
    if (ok && !heroes.has(ok.id)) heroes.set(ok.id, ok);
  });

  const recipes: Recipe[] = [];
  const recipeIds = new Set<string>();
  (Array.isArray(raw.recipes) ? raw.recipes : (errors.push('recipes must be a list'), [])).forEach((r, i) => {
    const id = idOf(r, '');
    if (id && recipeIds.has(id)) errors.push(`recipe ${id}: duplicate id`);
    if (id) recipeIds.add(id);
    const ok = checkRecipe(r, i, cards, errors);
    if (ok) recipes.push(ok);
  });

  checkComboRecipes(cards, recipes, errors);
  checkRarityCaps(cards, new Set(recipes.map((r) => r.result)), errors);

  const boards: BoardTemplate[] = [];
  const boardIds = new Set<string>();
  (Array.isArray(raw.boards) ? raw.boards : (errors.push('boards must be a list'), [])).forEach((b, i) => {
    const id = idOf(b, '');
    if (id && boardIds.has(id)) errors.push(`board ${id}: duplicate id`);
    if (id) boardIds.add(id);
    const ok = checkBoard(b, i, errors);
    if (ok) boards.push(ok);
  });
  if (Array.isArray(raw.boards)) {
    for (let n = 2; n <= 20; n++) {
      const covered = raw.boards.some(
        (b) => isObj(b) && isInt(b.minPlayers) && isInt(b.maxPlayers) && b.minPlayers <= n && n <= b.maxPlayers,
      );
      if (!covered) errors.push(`boards: player count ${n} is not covered by any template`);
    }
  }

  const assetNames = checkAssetNames(raw.assetNames, errors);

  let balance: Balance | null = null;
  if (!isObj(raw.balance)) errors.push('balance must be an object');
  else {
    const before = errors.length;
    for (const k of BALANCE_KEYS) {
      if (DECIMAL_BALANCE_KEYS.includes(k)) {
        if (!isNum(raw.balance[k])) errors.push(`balance ${k}: must be a number`);
      } else if (!isInt(raw.balance[k])) errors.push(`balance ${k}: must be an integer`);
    }
    checkScaling(raw.balance.scaling, errors);
    if (errors.length === before) balance = raw.balance as unknown as Balance;
  }

  const starters = checkStarters(raw.starters, heroes, errors);
  if (errors.length > 0 || !balance || !starters || !assetNames) return { ok: false, errors };
  const content: Content = { cards, recipes, boards, assetNames, balance, heroes, starters };
  for (const side of ['player', 'gm'] as const) {
    for (const [hero, deck] of Object.entries(starters[side])) {
      const problems = validateDeck(hero, deck, side, content);
      for (const p of problems) errors.push(`starters.${side}.${hero}: ${p}`);
      for (const id of deck) if (!cards.has(id) && !heroes.has(id)) errors.push(`starters.${side}.${hero}: unknown card '${id}'`);
      if (problems.length === 0) {
        for (const d of ['beginner', 'intermediate', 'advanced'] as Tier[]) {
          const r = deckForGame(deck, d, content);
          if (!r.ok) errors.push(`starters.${side}.${hero}: ${r.error} on ${d} difficulty`);
        }
      }
    }
  }
  if (errors.length > 0) return { ok: false, errors };
  return { ok: true, content };
}
