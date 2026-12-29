// Validation of heroes, and of the Effect and Instant primitives they are built from.
import type { HeroDef } from '../rules/types.ts';
import { DOMAINS, isInt, isObj, nonEmpty, REF_RE } from './schema-util.ts';
import type { Obj } from './schema-util.ts';

// Passive effects: name -> extra optional fields they accept.
const EFFECTS: Record<string, string[]> = {
  fixPower: ['domain'], dmg: ['domain'], snagPower: ['domain'], cost: ['domain', 'kind'],
  draw: [], income: [], handLimit: [], duration: [], heal: [],
};
const INSTANTS = ['boost', 'giveStars', 'drawNow', 'scry', 'fortify', 'gainStars'];
const PLAYER_INSTANTS = ['boost', 'giveStars', 'drawNow', 'scry'];
export const UTILITY_INSTANTS = ['giveStars', 'drawNow', 'scry'];
const GM_INSTANTS = ['fortify', 'gainStars'];
const GM_EFFECTS = ['snagPower', 'income', 'duration', 'heal', 'cost'];
const PLAYER_EFFECTS = ['fixPower', 'dmg', 'cost', 'draw', 'income', 'handLimit'];

// Returns a problem text or null.
export function effectProblem(v: unknown): string | null {
  if (!isObj(v) || typeof v.e !== 'string') return 'must be an object with an e name';
  const extra = Object.hasOwn(EFFECTS, v.e) ? EFFECTS[v.e] : undefined;
  if (!extra) return `unknown effect '${v.e}'`;
  if (!isInt(v.n) || v.n < 1) return `effect '${v.e}' needs n, an integer >= 1`;
  for (const k of Object.keys(v)) {
    if (k !== 'e' && k !== 'n' && !extra.includes(k)) return `effect '${v.e}' does not take '${k}'`;
  }
  if ('domain' in v && !DOMAINS.includes(v.domain as string)) return `effect '${v.e}' has an unknown domain`;
  if ('kind' in v && !nonEmpty(v.kind)) return `effect '${v.e}' kind must be a non-empty string`;
  return null;
}

export function instantProblem(v: unknown): string | null {
  if (!isObj(v) || typeof v.e !== 'string') return 'must be an object with an e name';
  if (!INSTANTS.includes(v.e)) return `unknown instant '${v.e}'`;
  if (!isInt(v.n) || v.n < 1) return `instant '${v.e}' needs n, an integer >= 1`;
  for (const k of Object.keys(v)) if (k !== 'e' && k !== 'n') return `instant '${v.e}' does not take '${k}'`;
  return null;
}

export function checkHero(raw: unknown, index: number, errors: string[]): HeroDef | null {
  const id = isObj(raw) && nonEmpty(raw.id) ? raw.id : `heroes[${index}]`;
  const err = (m: string) => errors.push(`hero ${id}: ${m}`);
  if (!isObj(raw)) {
    err('must be an object');
    return null;
  }
  const before = errors.length;
  const h: Obj = raw;
  if (!nonEmpty(h.id)) err('id must be a non-empty string');
  if (!nonEmpty(h.name)) err('name must be a non-empty string');
  if (h.kind !== 'hero') err("kind must be 'hero'");
  if (h.side !== 'player' && h.side !== 'gm') err("side must be 'player' or 'gm'");
  if (h.tier !== 'beginner') err("tier must be 'beginner'");
  if (h.rarity !== 'normal') err("rarity must be 'normal'");
  if (h.cost !== 0) err('cost must be 0');
  for (const k of ['does', 'teaches', 'ref', 'concept'] as const) {
    if (!nonEmpty(h[k])) err(`${k} must be a non-empty string`);
  }
  if (nonEmpty(h.ref) && !REF_RE.test(h.ref)) err(`ref '${h.ref}' is not a known networking standard (RFC, IEEE, ITU, TIA, ISO, IEC, MEF, W3C or 3GPP)`);
  const want = h.side === 'gm' ? 3 : 2;
  if (!Array.isArray(h.colours) || h.colours.length !== want || !h.colours.every((c) => DOMAINS.includes(c as string))
    || new Set(h.colours).size !== want) {
    err(`colours must be ${want} distinct domains for a ${String(h.side)} hero`);
  }
  if (!Array.isArray(h.passive) || h.passive.length < 1) err('passive must be a list of at least one effect');
  else {
    const allowed = h.side === 'gm' ? GM_EFFECTS : PLAYER_EFFECTS;
    for (const e of h.passive) {
      const p = effectProblem(e);
      if (p) err(`passive ${p}`);
      else if (!allowed.includes((e as Obj).e as string)) err(`passive effect '${String((e as Obj).e)}' is not for a ${String(h.side)} hero`);
    }
  }
  const a = h.active;
  if (!isObj(a)) err('active must be an object with cost, text and instant');
  else {
    if (!isInt(a.cost) || a.cost < 1 || a.cost > 3) err('active cost must be an integer 1-3');
    if (!nonEmpty(a.text)) err('active text must be a non-empty string');
    const p = instantProblem(a.instant);
    if (p) err(`active ${p}`);
    else if (!(h.side === 'gm' ? GM_INSTANTS : PLAYER_INSTANTS).includes((a.instant as Obj).e as string)) {
      err(`active instant '${String((a.instant as Obj).e)}' is not for a ${String(h.side)} hero`);
    }
  }
  return errors.length === before ? (raw as unknown as HeroDef) : null;
}

// Gear (player) and infrastructure (GM) cards carry a list of passive effects, and an optional colour.
export function checkEffectCard(raw: Obj, err: (m: string) => void): void {
  if ('domain' in raw && raw.domain !== undefined && !DOMAINS.includes(raw.domain as string)) {
    err(`domain must be one of ${DOMAINS.join(', ')} (or left out for a colourless card)`);
  }
  if (!Array.isArray(raw.effects) || raw.effects.length < 1) return err('effects must be a list of at least one effect');
  const allowed = raw.kind === 'infrastructure' ? GM_EFFECTS : PLAYER_EFFECTS;
  for (const e of raw.effects) {
    const p = effectProblem(e);
    if (p) err(`effects ${p}`);
    else if (!allowed.includes((e as Obj).e as string)) err(`effect '${String((e as Obj).e)}' is not for a ${String(raw.kind)} card`);
  }
}
